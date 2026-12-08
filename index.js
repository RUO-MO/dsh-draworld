/**
 * @xenra/dsh-draworld — DSH 里的一块真画布。
 *
 * 为什么自己做：控制外部绘画软件时，笔迹只能靠合成输入，压感打不通、也没法结构化校验。
 * 自己持有画布后，一切变成数据：文档是 JSON，笔迹是点序列，渲染在前端，
 * 于是压感、粗细变化、撤销、导出、量化检查全都可控。
 *
 * 分工：
 *   - 宿主（本文件）：持有文档、落盘、广播版本、提供绘图工具、收前端渲染结果；
 *   - 前端（client.js）：把文档画到 <canvas>，接收鼠标绘制，并把渲染结果回传。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, cpSync, rmSync, statSync, readdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

export const name = "@xenra/dsh-draworld";

const SECTION_NAME = "canvas-paint";
const SECTION_ORDER = 61;

const DEFAULT_LAYER_NAME = "图层 1";
const UPDATE_REPO = "RUO-MO/dsh-draworld";
const BRUSH_IDS = [
  // 常规
  'round', 'hard', 'softround', 'ballpoint', 'marker', 'flat',
  // 勾线
  'liner', 'gpen', 'ink', 'outline', 'willow',
  // 铅笔 / 素描
  'pencil', 'sketch', 'charcoal', 'charcoalStick', 'chalk',
  // 水彩
  'watercolor', 'wash', 'wetedge', 'blender',
  // 水墨
  'inkbrush', 'hairbrush', 'drybrush',
  // 油画 / 厚涂
  'oil', 'impasto', 'palette',
  // 喷枪
  'airbrush', 'airhard', 'airnoise',
  // 特效
  'halftone', 'glow', 'sparkle',
];

const DEFAULT_DOC = {
  version: 3,
  width: 1024,
  height: 1024,
  background: "#ffffff",
  activeLayer: "l1",
  seq: 0,
  groups: [],
  layers: [
    { id: "l1", name: DEFAULT_LAYER_NAME, visible: true, opacity: 1, blend: "normal", role: "base", groupId: "g_color", strokes: [] },
  ],
  redo: [],
};

// ---- 图层栈（v3）：组 → role → 层；顺序常量是渲染与插入位置的唯一依据 ----
// 组顺序 = 绘制顺序（底 → 顶）。
// 线稿组必须排在色稿组**之后**：0.1.76 之前所有层都塞在 g_color 里靠追加顺序让线稿最后画，
// 一旦按语义分组，线稿组会跑到色稿下面被色块整片盖掉（实测边缘召回 0.491→0.438）。
// 线稿用 multiply，压在最上面正好保留结构，也不遮色稿。
const GROUP_ORDER = ["ref", "sketch", "color", "final", "lineart"];
const ROLE_ORDER = {
  sketch: ["sketch", "perspective"],
  lineart: ["line", "lineColor", "occlusion"],
  color: ["base", "shadow1", "shadow2", "lightblock"],
  final: ["texture", "highlight", "iridescent", "atmosphere", "grade"],
};
const ROLES = ["ref", ...Object.values(ROLE_ORDER).flat()];
const ROLE_GROUP = {
  ref: "ref",
  sketch: "sketch", perspective: "sketch",
  line: "lineart", lineColor: "lineart", occlusion: "lineart",
  base: "color", shadow1: "color", shadow2: "color", lightblock: "color",
  texture: "final", highlight: "final", iridescent: "final", atmosphere: "final", grade: "final",
};
const ROLE_BLEND = {
  line: "multiply", lineColor: "normal", occlusion: "multiply",
  shadow1: "multiply", shadow2: "multiply", lightblock: "overlay",
  highlight: "screen", iridescent: "linear-dodge", atmosphere: "overlay",
};
const BLEND_MODES = ["normal", "multiply", "screen", "overlay", "soft-light", "linear-dodge"];
const ROLE_LABELS = {
  sketch: "构图草稿", perspective: "透视辅助", line: "精线稿", lineColor: "线稿上色", occlusion: "闭塞线",
  base: "固有色平铺", shadow1: "一级暗部", shadow2: "二级暗部", lightblock: "铺光大关系",
  texture: "材质纹理", highlight: "高光", iridescent: "镭射反光", atmosphere: "氛围光效", grade: "调色调整",
};
const GROUP_LABELS = { ref: "参考", sketch: "草图", lineart: "线稿", color: "色稿", final: "成稿" };
const LEGACY_ROLE = {
  "铺底": "base", "固有色": "base", "色块": "base", "底稿": "base",
  "塑形": "shadow1", "暗部": "shadow1",
  "过渡": "shadow2", "闭塞": "shadow2",
  "收边": "line", "线稿": "line", "粗线": "line",
  "点睛": "highlight", "高光": "highlight",
  "笔触": "base", "绘画": "base",
};
const GROUP_TINT = "#8aa0b8";

/** 5 个语义组是图层栈的骨架：永远存在、id 固定、顺序即 GROUP_ORDER。 */
function defaultGroups() {
  return GROUP_ORDER.map((kind) => ({
    id: `g_${kind}`,
    name: GROUP_LABELS[kind],
    kind,
    visible: true,
    locked: false,
    opacity: 1,
    collapsed: false,
    color: GROUP_TINT,
  }));
}

/**
 * 组唯一化 + 补齐 5 个骨架组；自定义组（kind=custom）保留在原位置。
 * 同一 kind 出现多次时，第一个当骨架，其余降级成自定义组——不丢用户数据。
 */
function normalizeGroups(raw) {
  const list = [];
  const seen = new Set();
  const take = (input, forceKind) => {
    if (!input || typeof input !== "object") return;
    const kind = forceKind || (GROUP_ORDER.includes(input.kind) ? input.kind : "custom");
    let id = String(input.id || "").trim();
    if (!id || seen.has(id)) id = `g_${kind === "custom" ? "c" : kind}${list.length}${Math.random().toString(36).slice(2, 4)}`;
    seen.add(id);
    const label = kind === "custom" ? "图层组" : GROUP_LABELS[kind];
    list.push({
      id,
      name: String(input.name || label).trim().slice(0, 30) || label,
      kind,
      visible: input.visible !== false,
      locked: input.locked === true,
      opacity: clamp01(input.opacity),
      collapsed: input.collapsed === true,
      color: typeof input.color === "string" ? input.color : GROUP_TINT,
    });
  };
  (Array.isArray(raw) ? raw : []).forEach((g) => {
    if (g && GROUP_ORDER.includes(g.kind) && list.some((x) => x.kind === g.kind)) take(g, "custom");
    else take(g);
  });
  for (const kind of GROUP_ORDER) {
    if (list.some((g) => g.kind === kind)) continue;
    const prev = GROUP_ORDER[GROUP_ORDER.indexOf(kind) - 1];
    const at = prev ? list.findIndex((g) => g.kind === prev) : -1;
    const def = defaultGroups().find((g) => g.kind === kind);
    let id = def.id;
    let n = 2;
    while (seen.has(id)) {
      id = `${def.id}_${n}`;
      n += 1;
    }
    seen.add(id);
    list.splice(at + 1, 0, { ...def, id });
  }
  // 骨架组顺序必须跟着 GROUP_ORDER 走：它同时是面板顺序和渲染 z 序。
  // 老文档里五组的顺序是旧的（lineart 排在 color 前面），只补不排的话
  // 升级后组序还是错的，线稿会继续被色稿盖住。
  const skeletonRank = new Map(GROUP_ORDER.map((k, i) => [k, i]));
  const isSkeleton = (g) => skeletonRank.has(g.kind);
  const skeletons = list.filter(isSkeleton).sort((a, b) => skeletonRank.get(a.kind) - skeletonRank.get(b.kind));
  // 自定义组保持相对位置：把骨架组按新顺序依次写回它们原来占的槽位
  let si = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (isSkeleton(list[i])) {
      list[i] = skeletons[si];
      si += 1;
    }
  }
  return list;
}

/** layers[] 是唯一 z 顺序，且同组必须连续；按组顺序稳定重排，组内相对顺序不动。 */
function orderLayers(layers, groups) {
  const order = new Map((groups || []).map((g, i) => [g.id, i]));
  return layers
    .map((layer, i) => ({ layer, i, g: order.has(layer.groupId) ? order.get(layer.groupId) : -1 }))
    .sort((a, b) => (a.g - b.g) || (a.i - b.i))
    .map((x) => x.layer);
}

const roleOfName = (name) => LEGACY_ROLE[String(name || "").trim()] || null;
const groupOfRole = (role) => ROLE_GROUP[role] || "color";
const roleIndex = (role) => {
  const group = groupOfRole(role);
  const g = GROUP_ORDER.indexOf(group);
  const r = (ROLE_ORDER[group] || []).indexOf(role);
  return (g < 0 ? 99 : g) * 100 + (r < 0 ? 99 : r);
};
const blendOfRole = (role) => ROLE_BLEND[role] || "normal";
// paint 五步 → v3 图层栈
const PAINT_STAGE_ROLE = {
  base: "base", block: "shadow1", block1: "shadow1", block2: "shadow1", block3: "shadow1", blend: "shadow2", edge: "line", accent: "highlight",
  sketch: "sketch", lineColor: "lineColor", occlusion: "occlusion", lightblock: "lightblock",
  texture: "texture", iridescent: "iridescent", atmosphere: "atmosphere", grade: "grade",
  // 闭环管线（paintClosedLoop）的 stage key 不在上面这张表里，原来全都落到默认值 "base"，
  // 于是 15 个层全被塞进「色稿」组，成稿/线稿/草图组永远是空的（面板上就是这么显示的）。
  // 这里按它们的语义补上，角色决定的不只是分组，还有 z 高度和默认混合模式。
  draft: "sketch",            // 草稿 → 草图组
  line: "line",               // 线稿 → 线稿组
  // 闭环的成稿/结构暗脊用 g_final / g_lineart 组，role 必须属于对应组，
  // 否则 insertOrdered 里 roleIndex 查不到会返回 -1、组内顺序乱掉（实测 SSIM 0.497→0.462）。
  // 这几个 role 的默认 blend 不是 normal，所以下面统一用 stage.blend 覆盖回 normal，
  // 保证「只改分组、不改渲染」。
  ridge: "occlusion",         // 结构暗脊 → 线稿组
  finish1: "texture",         // 成稿-大关系
  finish2: "texture",         // 成稿-中间调
  finish3: "texture",         // 成稿-暗部
  finish4: "texture",         // 成稿-收形
  finish5: "highlight",       // 成稿-高光
};
// 光靠 role 推不出组：ROLE_GROUP 把 shadow1/shadow2/lightblock 都算「色稿」，
// 于是「成稿-中间调/暗部/大关系」会留在色稿组里，面板上看着就是「没有按这个分组」。
// 闭环这几个阶段本来就属于成稿，这里显式指定组，不再靠 role 猜。
const PAINT_STAGE_GROUP = {
  ridge: "g_lineart",
  finish1: "g_final", finish2: "g_final", finish3: "g_final",
  finish4: "g_final", finish5: "g_final",
};
// 闭环这几个阶段一律 normal 混合：它们的 role 只是为了落对组，
// 不能顺带把 blend 也改掉（否则渲染结果变了，指标会掉）。
const PAINT_STAGE_BLEND = {
  ridge: "normal",
  finish1: "normal", finish2: "normal", finish3: "normal",
  finish4: "normal", finish5: "normal",
};
const PAINT_STAGE_NAME = {
  base: "固有色平铺", block: "一级暗部", block1: "一级暗部-浅", block2: "一级暗部-中", block3: "一级暗部-深", blend: "二级暗部", edge: "精线稿", accent: "高光",
  sketch: "构图草稿", lineColor: "线稿上色", occlusion: "闭塞线", lightblock: "铺光大关系",
  texture: "材质纹理", iridescent: "镭射反光", atmosphere: "氛围光效", grade: "调色调整",
};

/** 压回 0~1，非数字按 1 处理。 */
function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(1, n));
}

/**
 * 只看文件头就认出 PNG / JPEG / WebP / GIF 并读出像素尺寸，不引图片解码库。
 * 认不出来就返回 null（宁可拒绝，也不要存一张渲染不出来的图）。
 */
function probeImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  // PNG：IHDR 宽高在 16..23 字节，大端
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width && height) return { ext: "png", mime: "image/png", width, height };
  }
  // JPEG：扫到 SOFn 就拿尺寸
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const len = buf.readUInt16BE(off + 2);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = buf.readUInt16BE(off + 5);
        const width = buf.readUInt16BE(off + 7);
        if (width && height) return { ext: "jpg", mime: "image/jpeg", width, height };
      }
      off += 2 + len;
    }
  }
  // WebP：三种块各自带尺寸
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      if (width && height) return { ext: "webp", mime: "image/webp", width, height };
    }
    if (chunk === "VP8 " && buf.length > 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width && height) return { ext: "webp", mime: "image/webp", width, height };
    }
    if (chunk === "VP8L" && buf.length > 24) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width && height) return { ext: "webp", mime: "image/webp", width, height };
    }
  }
  // GIF：宽高在 6..9 字节，小端
  if (buf.toString("ascii", 0, 3) === "GIF") {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width && height) return { ext: "gif", mime: "image/gif", width, height };
  }
  return null;
}

/** 由扩展名反推 MIME，图片路由用。 */
function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

/**
 * 把任何版本的文档规整成 v2：顶层 strokes（v1）搬进第一层，
 * 顺手给缺 seq 的老笔迹补上递增序号，redo 栈没有就补空数组。
 */
function migrateDoc(parsed = {}) {
  const width = Math.max(16, Math.min(4096, Number(parsed.width) || DEFAULT_DOC.width));
  const height = Math.max(16, Math.min(4096, Number(parsed.height) || DEFAULT_DOC.height));
  const background = typeof parsed.background === "string" && /^#[0-9a-fA-F]{6}$/.test(parsed.background)
    ? parsed.background.toLowerCase()
    : DEFAULT_DOC.background;

  let counter = 0;
  const groups = normalizeGroups(parsed.groups);
  const groupIds = new Set(groups.map((g) => g.id));
  const normalizeLayer = (layer, index) => {
    const strokes = Array.isArray(layer.strokes) ? layer.strokes : [];
    for (const s of strokes) {
      if (typeof s.seq === "number") {
        counter = Math.max(counter, s.seq);
      } else {
        counter += 1;
        s.seq = counter;
      }
      if (!s.id) s.id = `s${s.seq}`;
    }
    const hasImage = layer.image && typeof layer.image.file === "string";
    const namedRole = roleOfName(layer.name);
    const role = ROLES.includes(layer.role)
      ? layer.role
      : (hasImage ? "ref" : (namedRole || "base"));
    const wantGroup = String(layer.groupId || "").trim();
    const groupId = groupIds.has(wantGroup)
      ? wantGroup
      : (groups.find((g) => g.kind === wantGroup || g.name === wantGroup) || {}).id || `g_${groupOfRole(role)}`;
    // 旧文档的 paint 层按名字映射 role 时，normal 换成该 role 的默认混合模式
    const blend = BLEND_MODES.includes(layer.blend) && !(namedRole && layer.blend === "normal" && !ROLES.includes(layer.role))
      ? layer.blend
      : blendOfRole(role);
    const hueNum = Number(layer.hue);
    return {
      id: String(layer.id || `l${index + 1}`),
      name: String(layer.name || `图层 ${index + 1}`),
      role,
      groupId,
      visible: layer.visible !== false,
      opacity: clamp01(layer.opacity),
      blend,
      clipTo: typeof layer.clipTo === "string" && layer.clipTo ? layer.clipTo : null,
      lockAlpha: layer.lockAlpha === true,
      approx: layer.approx === true,
      hue: Number.isFinite(hueNum) ? Math.max(-180, Math.min(180, Math.round(hueNum))) : 0,
      grade: layer.grade && typeof layer.grade === "object"
        ? {
          brightness: Math.max(-1, Math.min(1, Number(layer.grade.brightness) || 0)),
          contrast: Math.max(0, Math.min(3, Number(layer.grade.contrast) === undefined ? 1 : Number(layer.grade.contrast))),
          saturation: Math.max(0, Math.min(3, Number(layer.grade.saturation) === undefined ? 1 : Number(layer.grade.saturation))),
          hue: Math.max(-180, Math.min(180, Number(layer.grade.hue) || 0)),
        }
        : undefined,
      locked: layer.locked === true,
      strokes,
      // 图片层：file 相对缓存目录（images/xxx.png），x/y/w/h 是它在画布上的落位
      image: hasImage
        ? {
          file: String(layer.image.file).slice(0, 200),
          x: Number(layer.image.x) || 0,
          y: Number(layer.image.y) || 0,
          w: Math.max(1, Number(layer.image.w) || 1),
          h: Math.max(1, Number(layer.image.h) || 1),
        }
        : undefined,
    };
  };

  const rawLayers = Array.isArray(parsed.layers) && parsed.layers.length > 0
    ? parsed.layers
    : [{ id: "l1", name: DEFAULT_LAYER_NAME, strokes: Array.isArray(parsed.strokes) ? parsed.strokes : [] }];
  // v3 已存组内顺序：尊重它，只按组切块；老文档：先按 role 归位一次再切块
  const normalized = rawLayers.map(normalizeLayer);
  const layers = parsed.version >= 3 && Array.isArray(parsed.groups) && parsed.groups.length
    ? orderLayers(normalized, groups)
    : orderLayers(normalized.sort((a, b) => roleIndex(a.role) - roleIndex(b.role)), groups);
  if (layers.length === 0) layers.push(normalizeLayer({ id: "l1", name: DEFAULT_LAYER_NAME }, 0));

  const redo = Array.isArray(parsed.redo)
    ? parsed.redo.filter((entry) => entry && entry.stroke).slice(-200)
    : [];

  // 选区：有的文档没有这个字段；不合法就当没有选区
  let selection = null;
  if (parsed.selection && typeof parsed.selection === "object") {
    const kind = parsed.selection.type === "lasso" ? "lasso" : "rect";
    if (kind === "rect") {
      const r = parsed.selection.rect || {};
      const x = Math.max(0, Math.round(Number(r.x) || 0));
      const y = Math.max(0, Math.round(Number(r.y) || 0));
      const w = Math.min(width - x, Math.max(1, Math.round(Number(r.w) || width)));
      const h = Math.min(height - y, Math.max(1, Math.round(Number(r.h) || height)));
      selection = { type: "rect", rect: { x, y, w, h } };
    } else if (Array.isArray(parsed.selection.points) && parsed.selection.points.length >= 3) {
      selection = {
        type: "lasso",
        points: parsed.selection.points
          .map((p) => [Math.round(Number(p[0])), Math.round(Number(p[1]))])
          .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])),
      };
    }
  }

  return {
    version: 3,
    width,
    height,
    background,
    activeLayer: layers.some((l) => l.id === parsed.activeLayer) ? parsed.activeLayer : layers[layers.length - 1].id,
    seq: counter,
    groups,
    layers,
    redo,
    selection,
    // whiteMask 是 paint 记下的「参考图纯白」RLE 字符串，rasterDoc/docToSvg 靠它
    // 把白底挡掉。**必须在这里透传**：migrateDoc 是重建文档的唯一入口，
    // 漏掉它的话 restore（以及任何加载路径）之后白底遮罩就没了，
    // 画面上白底会被重新画出来。只在尺寸没变时保留，避免和旧掩码错位。
    ...(typeof parsed.whiteMask === "string" && parsed.whiteMask.startsWith(`rle:${width}x${height}:`)
      ? { whiteMask: parsed.whiteMask }
      : (parsed.whiteMask && typeof parsed.whiteMask === "object"
        && parsed.width === width && parsed.height === height
        ? { whiteMask: parsed.whiteMask }
        : {})),
  };
}

const PROTOCOL = `**要复刻一张图，第一条命令就用它，不要自己拼 copy / trace / compare / fix：**

\`paint_canvas action=replicate path="D:\\ref\\xxx.png"\`

它一次做完：按图建画布 → 把参考图压成最底图片层 → 判型（白底线稿→lineart、平涂→flat、其余→paint 15 层栈）→ 跑对应管线 → 关层自检 → 出 diff 覆盖率，返回 \`style / detect / layers / metrics / check / next\`。
要改精度只动两个数：\`paintStep\`（笔距，默认 10，越小越密）、\`maxStrokes\`（总笔数，默认 8000，paint 才生效）。
要它自己跑到达标：\`target=0.95 maxRounds=3\`（按相对墨迹覆盖率，自动加笔/缩 step 重跑）；\`rect=[x,y,w,h]\` 只复刻局部。
\`style=paint|flat|lineart\` 可强制不走判型；\`autoFix=true\` 让线稿/平涂自动补漏；\`autoCheck=false\` 跳过自检省时间。
导出要分层：\`action=export format=svg|pngs|psd|all\`（SVG 矢量、逐层 PNG、分层 PSD）；面板没开也能导。
只有它跑完还觉得不够，才用下面的手工手段（view / ref / pick / trace / fill / compare / snapshot）。

---

你可以用 \`paint_canvas\` 在界面里的一块真画布上作画，用户也能在同一块画布上画。

画布是**数据**而不是像素截图：文档由**图层**组成，每层是若干笔迹，每笔是一串带压感的点。
所以可以精确撤销/重做、可以分层编辑、可以让用户接着改。

工作方式（像人类画师那样）：
1. \`paint_canvas action=doc\` 先看画布尺寸、图层、已有笔迹和内容范围，别盲目落笔。
2. 分阶段画：草稿（大而淡）→ 铺色 → 细化 → 细节。阶段之间换图层更清楚，
   用 \`action=draw\` 带 \`layer="线稿"\` 这样的名字，图层不存在会自动建。
3. \`action=draw\` 提交一笔：points 给**稀疏控制点**即可（一条曲线 3~5 个点），
   每个点可选第三项作为压感 0~1；压感会让笔迹自然变粗变细，别自己塞几十个等压感的点。
   \`brush\` 可换笔刷（照画世界Pro 画笔库分八类，共 32 支）：常规 round/hard/softround/ballpoint/marker/flat；
   勾线 liner/gpen/ink/outline/willow；铅笔素描 pencil/sketch/charcoal/charcoalStick/chalk；
   水彩 watercolor/wash/wetedge/blender；水墨 inkbrush/hairbrush/drybrush；油画 oil/impasto/palette；
   喷枪 airbrush/airhard/airnoise；特效 halftone/glow/sparkle。\`taper=true\` 起收笔渐细，
   \`minSize\` 是最小笔宽比例（默认按笔刷给，0~1）。
   用法：描线用 liner/gpen/ink + taper，草稿用 pencil/sketch，排线用 charcoal，上色铺底用 wash/watercolor，
   大块厚涂用 oil/impasto，渐变和光晕用 airbrush/airnoise/glow，明确要画网点才用 halftone。
4. 每画几笔用 \`action=view\` 看一眼渲染结果（返回 PNG 路径、每层的包围盒与覆盖率），不要假设画对了。
   要贴脸看细节就带 \`rect=[x,y,w,h]\` 与 \`zoom=2~4\`；只看某一层就带 \`layer="线稿"\`。
5. 画错用 \`action=undo\` 撤掉最近一笔，撤多了用 \`action=redo\` 回来；要整幅重来才用 \`action=clear\`。
6. 图层不只是画布边界：\`action=layer layerOp=add name="上色"\` 建层，\`layerOp=set\` 改名字/显隐/\`layerOpacity\`/\`blend\`/\`locked\`/\`role\`/\`clipTo\`/\`lockAlpha\`/\`hue\`，
   \`layerOp=select\` 切成当前层，\`layerOp=list\` 看全部（含每层的 role、blend、图片信息和笔迹数）。
   **一次只画一层**；v3 图层栈由 role 决定 z 高度与默认混合模式：line/shadow1/shadow2=multiply，highlight=screen，lightblock/atmosphere=overlay，iridescent=linear-dodge，其余 normal。
   不要再自己算"先画哪层"——建层时给 \`role\`，位置会自动插对。\`clipTo\` 指向显式层 id（跨组也成立），\`lockAlpha=true\` 锁透明像素，\`hue\` 只转本层色相。
   想让某层淡一点就 \`layerOpacity=0.4\`，想做叠加效果就 \`blend=multiply\`；把参考图那一层 \`locked=true\` 就盖不上去也擦不掉。
7. 图片当底稿：\`action=import path="D:\\\\ref\\\\pose.png"\` 会把图存进缓存目录的 images/ 并压成**最底层**（图层 1），
   默认 contain（整张居中放进画布）；之后正常 draw 就是描图。导入后图层里带 \`image\` 字段。
8. 画布本身也能改：\`action=canvas width=… height=… background=#rrggbb\`；\`action=export\` 把当前渲染另存成 PNG。

**最省事的复刻就两条命令**（不需要自己估坐标、算配色、找缺口）：
- \`action=copy style=anime\`（或 lineart / flat / paint）：自动抽轮廓、按区域配主色、建「色块 / 线稿」两层，描线默认走三次贝塞尔拟合（长弧一条曲线走完，比磨圆更像手画），每根线按量出来的原线宽落笔，并顺带跑一次 compare，直接给出覆盖率；要粗细分层加 \`splitLines=true\`；
  \`style=paint\` 走**闭环四阶段**（0.1.59 起，按画师顺序，不是先铺色再补草图）：① **草稿**（主体轮廓降采样描 3~5 条粗线 + 色阶边界抽 28 条长结构线 + 主体主轴重心 gesture，铅笔低透明带起收）→ ② **色稿**（按部件拆 \`色稿-头发/上装/下装/道具/手/面部阴影/脸\` **七层**，只铺固有色、故意画平；其中「面部阴影」是从脸里按亮度拆出来的暗块，排在脸层下面、用 normal 混合——删掉它会让脸区的暗部结构消失）→ ③ **线稿**（按部件自适应：脸/发小窗低阈值、衣料大窗高阈值，窗口内梯度均值/标准差 + 暗部增益 + 双阈值滞后提结构线，断线按同部件/端点/方向合并成一笔并带压感；线色按局部底色自动压暗；不再用全图 top 7%）→ ④ **成稿**（**六轮**「渲染-做差-补笔」：大关系全画面、中间调优先中间亮度、暗部优先暗区、收形全画面、高光优先亮部、结构暗脊专画暗部脊线；误差大的点按降序取上限、用顺方向场的长笔补，补完再算误差，不降就停）。总笔数默认 8000（12000/16000 提 SSIM，代价是耗时翻倍以上），\`paintColors\`/\`paintBlocks\` 调色稿密度，\`paintStep\` 调方向场与取样步长。回报 \`computedBy=host\`、\`paintStats\`（含 \`mode: closed-loop\`、**六轮**误差进出 \`rounds\`、\`meanErr\`）和 \`paintLayers\`。想看单层用 \`action=view layer="色稿-脸" rect=[x,y,w,h] zoom=2\`。显式给 \`paintStages\` 才会退回旧的 14 层五步管线，正常别传。fix 的墨迹补漏不适用于彩稿；用 \`action=check\` 做关层自检和色稿覆盖率检查。
- \`action=fix target=90 maxRounds=3\`：只看最漏的几块自动补描，到达标或没得补就停，返回每轮数字；落在色块洞里（高光）的缺口会跳过，不会把高光涂掉。
- \`action=fill x=… y=…\`：点一片区域就按 palette 填色（边界来自已有笔迹，也能手动给 color），不用一笔笔涂；区域里的洞（高光、瞳孔）会按轮廓嵌套挖掉不涂；
- \`action=select rect=[x,y,w,h]\` 或 \`points=[[x,y]…]\`（套索）把落笔限制在选区里，\`clearSelection=true\` 取消；
  改局部之前先设选区，就不会糊到整幅。
- \`action=trace mode="center"\` 走骨架中心线，适合线稿/细线参考图（默认 edge 沿墨迹边界）；\`smooth=0~3\` 控制磨圆遍数（默认 1），线还在抖就给 3。

**复刻一张图**照这个闭环走，不要凭缩略图估坐标：
- \`action=ref rect=[x,y,w,h] zoom=2\` → read_image 看参考图那块细节；整张就用 \`action=ref\`（返回原图路径）。
- \`action=pick x=… y=…\` → 读参考图某点的颜色与透明度：\`ink=true\` 说明这点在线条上，\`ink=false\` 就是空白。
- \`action=trace\` → 参考图抽轮廓：返回一串折线 \`paths\`（画布坐标），每段直接当 \`draw\` 的 points，
  不用自己估坐标。\`threshold\` 调深浅（照片给 0.3~0.5）、\`tolerance\` 调概括程度（默认 2.5）。
- \`action=palette k=6\` → 参考图主色和占比，配色别猜 hex。
- \`action=view layer="线稿" rect=… zoom=2\` → 看自己画的那一块对不对。
- \`action=compare\` → 差分图（品红=参考有而你没画，青=你画多了）+ 数值（\`coveragePct\`、\`extraPct\`、\`meanColorDiff\`、\`ssim\`、\`topGaps\` 最漏的几块）。**看 \`ssim\` 而不是 \`coveragePct\`**——覆盖率 68% 不代表画得像，这个项目最大的教训就是「填满了但不像」。\`ssim\` 只在参考有内容的区域算（约 64% 画布），所以通常高于全图口径的 SSIM。
- 一笔要多处对称就用 \`mirror="x"\` 或 \`"y"\`；一次补很多笔用 \`batches=[…]\`。
- 大面积改写前先 \`action=snapshot label="上色前"\`，画崩了 \`action=restore\` 整幅回退（比逐笔 undo 干净）。

**像素任务走哪条路**：裁切/取色/差分/主色/描线这些会在「浏览器面板」和「宿主 pixelops.js」之间自动选；\`copy style=paint\` 与 \`posterize\` 固定走宿主（两边只保留一份实现，避免结果不一致）。回报里的 \`computedBy\` 写 \`host\` 或 \`panel\`；想强制宿主排查就给 \`forceHeadless=true\`。宿主侧需要画布上有**图片层**当参考图，别把参考层删了。

用户也可能同时在画布上画，所以落笔前先 doc 看一眼版本，必要时以最新内容为准。`;

/** 轻量字符串哈希：按层分文件时判断这层笔迹有没有变，没变就不重写。 */
function hashString(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i += 1) h = ((h << 5) + h) ^ str.charCodeAt(i);
  return (h >>> 0).toString(16);
}

/** 每个缓存目录只留一份内存文档（见 Document.forDir）。挂在 globalThis 上，插件被重新加载也能复用。 */
const DOC_REGISTRY = globalThis.__xenraDraworldDocs || new Map();
globalThis.__xenraDraworldDocs = DOC_REGISTRY;

/** 文档读写：单一 JSON 文件，写入用临时文件替换，避免半截文件。 */
class Document {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, "doc.json");
    this.layersDir = path.join(dir, "layers");
    this.layerHashes = new Map();
    this.preview = path.join(dir, "preview.png");
    this.previewAlpha = path.join(dir, "preview-alpha.png");
    this.doc = null;
    this.revision = 0;
    this.writtenAt = 0;
    this.snapshots = [];
    this.snapSeq = 0;
    this.load();
    this.loadSnapshots();
  }

  /** 快照目录：模型动手前存一版，画崩了整幅回退（比逐笔 undo 干净）。 */
  get snapshotDir() {
    return path.join(this.dir, "snapshots");
  }

  loadSnapshots() {
    try {
      const listDir = this.snapshotDir;
      if (!existsSync(listDir)) return;
      const files = readdirSync(listDir).filter((f) => f.endsWith(".json")).sort();
      for (const f of files.slice(-6)) {
        const raw = JSON.parse(readFileSync(path.join(listDir, f), "utf8"));
        if (raw && raw.doc) {
          this.snapshots.push({ id: raw.id || f.replace(/\.json$/, ""), at: raw.at || 0, label: raw.label || "", revision: raw.revision || 0, doc: raw.doc, file: path.join(listDir, f) });
          this.snapSeq = Math.max(this.snapSeq, Number(String(raw.id || "").replace(/\D/g, "")) || 0);
        }
      }
    } catch {
      /* 快照坏了不影响画 */
    }
  }

  /** 存一版整幅快照：内存留一份，同时落盘（进程重启后还在）。 */
  snapshot(label) {
    this.snapSeq += 1;
    const id = `s${this.snapSeq}`;
    this.snapshots.push({ id, at: Date.now(), label: String(label || ""), revision: this.revision, doc: JSON.parse(JSON.stringify(this.doc)) });
    while (this.snapshots.length > 12) {
      const dropped = this.snapshots.shift();
      if (dropped && dropped.file) {
        try {
          rmSync(dropped.file, { force: true });
        } catch {
          /* 删不掉就算了 */
        }
      }
    }
    try {
      mkdirSync(this.snapshotDir, { recursive: true });
      const file = path.join(this.snapshotDir, `${id}.json`);
      writeFileSync(file, JSON.stringify({ id, at: Date.now(), label: String(label || ""), revision: this.revision, doc: this.doc }));
      this.snapshots[this.snapshots.length - 1].file = file;
    } catch {
      /* 落盘失败仍能用内存那份 */
    }
    return this.snapshots[this.snapshots.length - 1];
  }

  /** 整幅回到某一版快照（不给 id 就回最近一版）。 */
  restore(id) {
    const list = this.snapshots || [];
    if (list.length === 0) throw new Error("还没有快照：先 action=snapshot");
    const key = String(id || "").trim();
    const entry = key ? list.find((s) => s.id === key) : list[list.length - 1];
    if (!entry) throw new Error(`没有这版快照：${key}（现有 ${list.map((s) => s.id).join(" / ")}）`);
    this.doc = migrateDoc(JSON.parse(JSON.stringify(entry.doc)));
    this.bump();
    return entry;
  }

  /**
   * 同一个目录只保留一个实例：
   * 插件被重复加载（停用再启用、热重载）时，两个 Document 会各持一份内存文档，
   * 界面上读的是旧那份、模型画的是新那份，看起来就是「画了但界面不更新」。
   */
  static forDir(dir) {
    const key = path.resolve(dir);
    let rec = DOC_REGISTRY.get(key);
    if (!rec) {
      rec = new Document(key);
      DOC_REGISTRY.set(key, rec);
    }
    return rec;
  }

  /**
   * 磁盘上的 doc.json 比内存新（另一个进程/窗口刚画过）就整份接过来，
   * 保证落笔、撤销都发生在最新那份文档上。
   */
  syncFromDisk() {
    try {
      const st = statSync(this.file);
      if (st.mtimeMs <= this.writtenAt + 2) return false;
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      const rev = Number(parsed && parsed.revision) || 0;
      if (!parsed || rev <= this.revision) {
        this.writtenAt = st.mtimeMs;
        return false;
      }
      this.doc = migrateDoc(parsed);
      this.revision = rev;
      this.writtenAt = st.mtimeMs;
      return true;
    } catch {
      return false;
    }
  }

  /** 按层分文件后，主 doc.json 只存元数据；加载时把 layers/*.json 的笔迹并回内存。 */
  hydrate(parsed) {
    if (!parsed || !Array.isArray(parsed.layers)) return parsed;
    for (const layer of parsed.layers) {
      if (!layer.file || (Array.isArray(layer.strokes) && layer.strokes.length > 0)) {
        delete layer.file;
        continue;
      }
      const rel = String(layer.file).replace(/\\/g, "/");
      if (rel.includes("..")) { delete layer.file; continue; }
      try {
        const part = JSON.parse(readFileSync(path.resolve(this.dir, rel), "utf8"));
        layer.strokes = Array.isArray(part.strokes) ? part.strokes : [];
      } catch {
        layer.strokes = [];
      }
      delete layer.file;
    }
    return parsed;
  }

  load() {
    try {
      const raw = readFileSync(this.file, "utf8");
      const parsed = this.hydrate(JSON.parse(raw));
      if (parsed && (Array.isArray(parsed.layers) || Array.isArray(parsed.strokes))) {
        this.doc = migrateDoc(parsed);
        this.revision = Number(parsed.revision) || 1;
        this.save(); // v1 文档读进来就立刻按 v2 落盘
        return;
      }
    } catch {
      /* 首次运行或文件损坏：重建 */
    }
    this.doc = migrateDoc({});
    this.revision = 1;
    this.save();
  }

  /** 把画布搬到另一个目录：新目录已有文档就读它，没有就把当前这份搬过去。 */
  relocate(nextDir) {
    const next = path.resolve(nextDir);
    if (next === this.dir) return false;
    const prevPreview = this.preview;
    const prevAlpha = this.previewAlpha;
    mkdirSync(next, { recursive: true });
    this.dir = next;
    this.layerHashes.clear();
    this.file = path.join(next, "doc.json");
    this.layersDir = path.join(next, "layers");
    this.layerHashes = new Map();
    this.preview = path.join(next, "preview.png");
    this.previewAlpha = path.join(next, "preview-alpha.png");
    if (existsSync(this.file)) {
      this.load();
      this.bump();
      return true;
    }
    // 新目录还没有画布：沿用当前文档，别把画丢了
    this.bump();
    try {
      if (existsSync(prevPreview)) copyFileSync(prevPreview, this.preview);
      if (existsSync(prevAlpha)) copyFileSync(prevAlpha, this.previewAlpha);
    } catch {
      /* 预览图搬不过去不影响画布本身 */
    }
    // 图片层引用的素材跟着文档一起搬，否则换个缓存目录就全是空白图
    try {
      const prevImages = path.join(path.dirname(prevPreview), "images");
      if (existsSync(prevImages)) cpSync(prevImages, this.imagesDir, { recursive: true });
    } catch {
      /* 素材没搬过去时，渲染会画不出图片，但文档本身不坏 */
    }
    // 按层分文件的笔迹也一起搬
    try {
      const prevLayers = path.join(path.dirname(prevPreview), "layers");
      if (existsSync(prevLayers)) cpSync(prevLayers, this.layersDir, { recursive: true });
    } catch {
      /* 层文件搬不过去时，主文档仍有元数据，但笔迹会缺 */
    }
    return true;
  }

  save() {
    try {
      mkdirSync(this.dir, { recursive: true });
      mkdirSync(this.layersDir, { recursive: true });
      const layerCopies = [];
      const used = new Set();
      for (const layer of this.doc.layers || []) {
        const copy = { ...layer };
        const strokes = Array.isArray(layer.strokes) ? layer.strokes : [];
        if (strokes.length > 0) {
          const safeId = String(layer.id || "layer").replace(/[^A-Za-z0-9_.-]/g, "_");
          const rel = `layers/${safeId}.json`;
          const full = path.join(this.dir, rel);
          const payload = JSON.stringify({ id: layer.id, name: layer.name, strokes });
          const hash = hashString(payload);
          if (this.layerHashes.get(layer.id) !== hash || !existsSync(full)) {
            writeFileSync(full, payload, "utf8");
            this.layerHashes.set(layer.id, hash);
          }
          copy.strokes = [];
          copy.file = rel;
          used.add(rel);
        } else {
          copy.strokes = [];
          delete copy.file;
        }
        layerCopies.push(copy);
      }
      // 删掉已被删除/清空层的旧文件
      try {
        for (const name of readdirSync(this.layersDir)) {
          const rel = `layers/${name}`;
          if (name.endsWith(".json") && !used.has(rel)) rmSync(path.join(this.layersDir, name), { force: true });
        }
      } catch {
        /* 清理失败不影响主文档 */
      }
      const payload = JSON.stringify({ ...this.doc, layers: layerCopies, revision: this.revision });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, payload, "utf8");
      writeFileSync(this.file, payload, "utf8");
      try {
        this.writtenAt = statSync(this.file).mtimeMs;
      } catch {
        this.writtenAt = Date.now();
      }
    } catch {
      /* 落盘失败不阻塞绘制 */
    }
  }

  bump() {
    this.revision += 1;
    this.save();
  }

  /** 按 id、名字、或「组/层」路径找一层（组可用 id、kind 或名字）。 */
  layer(idOrName) {
    const key = String(idOrName || "").trim();
    if (!key) return null;
    const exact = this.doc.layers.find((l) => l.id === key) || this.doc.layers.find((l) => l.name === key);
    if (exact) return exact;
    for (const sep of ["/", ":"]) {
      const at = key.lastIndexOf(sep);
      if (at <= 0) continue;
      const group = this.group(key.slice(0, at).trim());
      if (!group) continue;
      const name = key.slice(at + 1).trim();
      const hit = this.doc.layers.find((l) => l.groupId === group.id && l.name === name);
      if (hit) return hit;
    }
    return null;
  }

  active() {
    return this.layer(this.doc.activeLayer) || this.doc.layers[this.doc.layers.length - 1];
  }

  /** 取一层；不给或没有就建同名层（模型按名字落笔时用）。支持「组/层」直接建进该组。 */
  ensureLayer(idOrName) {
    const key = String(idOrName || "").trim();
    if (!key) return this.active();
    const found = this.layer(key);
    if (found) return found;
    let group = null;
    let layerName = key;
    for (const sep of ["/", ":"]) {
      const at = key.lastIndexOf(sep);
      if (at <= 0) continue;
      const g = this.group(key.slice(0, at).trim());
      if (g) {
        group = g;
        layerName = key.slice(at + 1).trim() || "图层";
        break;
      }
    }
    const role = roleOfName(layerName) || "base";
    const groupId = group ? group.id : `g_${groupOfRole(role)}`;
    const layer = {
      id: `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      name: layerName.slice(0, 40),
      role,
      groupId,
      visible: true,
      opacity: 1,
      blend: blendOfRole(role),
      clipTo: null,
      lockAlpha: false,
      hue: 0,
      locked: false,
      strokes: [],
    };
    this.insertOrdered(layer);
    this.doc.activeLayer = layer.id;
    return layer;
  }

  /** 清空重开一幅：只保留画布尺寸和背景，图层回到一张空白。 */
  reset(input = {}) {
    const prevWidth = this.doc ? this.doc.width : DEFAULT_DOC.width;
    const prevHeight = this.doc ? this.doc.height : DEFAULT_DOC.height;
    const prevBackground = this.doc ? this.doc.background : DEFAULT_DOC.background;
    const clamp = (v, fallback) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(16, Math.min(4096, Math.round(n)));
    };
    this.doc = migrateDoc({
      width: clamp(input.width, prevWidth),
      height: clamp(input.height, prevHeight),
      background: input.background || prevBackground,
    });
    this.revision += 1;
    this.save();
    // 旧的渲染结果作废，否则 export / view 会拿到上一幅画
    for (const stale of [this.preview, this.previewAlpha]) {
      try {
        rmSync(stale, { force: true });
      } catch {
        /* 删不掉就算了，客户端下一帧会覆盖 */
      }
    }
    return this.doc;
  }

  /** 图片素材目录，跟着缓存目录走。 */
  get imagesDir() {
    return path.join(this.dir, "images");
  }

  /**
   * 把一张图片收进素材目录，并压成最底下的一层（相当于画世界里的「图层 1」）。
   * fit: contain（默认，整张放进画布并居中）| cover（铺满、超出部分裁掉）| stretch（拉满变形）。
   */
  importImage(input = {}) {
    const buf = Buffer.isBuffer(input.buffer) ? input.buffer : null;
    if (!buf || buf.length < 16) throw new Error("图片内容为空或不是本地文件");
    if (buf.length > 24 * 1024 * 1024) throw new Error("图片太大（上限 24MB）");
    const info = probeImage(buf);
    if (!info) throw new Error("只认 PNG / JPEG / WebP / GIF");
    mkdirSync(this.imagesDir, { recursive: true });
    const stamp = Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 6);
    const fileName = `img-${stamp}-${rand}.${info.ext}`;
    writeFileSync(path.join(this.imagesDir, fileName), buf);

    const docW = this.doc.width;
    const docH = this.doc.height;
    const fit = input.fit === "cover" || input.fit === "stretch" ? input.fit : "contain";
    let w = docW;
    let h = docH;
    let x = 0;
    let y = 0;
    if (fit === "contain") {
      const scale = Math.min(docW / info.width, docH / info.height);
      w = Math.max(1, Math.round(info.width * scale));
      h = Math.max(1, Math.round(info.height * scale));
      x = Math.round((docW - w) / 2);
      y = Math.round((docH - h) / 2);
    } else if (fit === "cover") {
      const scale = Math.max(docW / info.width, docH / info.height);
      w = Math.max(1, Math.round(info.width * scale));
      h = Math.max(1, Math.round(info.height * scale));
      x = Math.round((docW - w) / 2);
      y = Math.round((docH - h) / 2);
    }

    const layer = {
      id: `l${stamp}${rand}`,
      name: String(input.name || "").trim().slice(0, 40) || "图片 1",
      role: "ref",
      groupId: "g_ref",
      visible: true,
      opacity: clamp01(input.opacity),
      blend: "normal",
      clipTo: null,
      lockAlpha: false,
      hue: 0,
      locked: false,
      strokes: [],
      image: { file: path.posix.join("images", fileName), x, y, w, h },
    };
    this.doc.layers.unshift(layer); // 最底层
    this.doc.activeLayer = layer.id;
    this.bump();
    return {
      layer,
      image: { ...layer.image, sourceWidth: info.width, sourceHeight: info.height, mime: info.mime },
    };
  }

  /** 插到目标组的连续块里：组内按 role 高度找位置，组块本身不能被打散。 */
  insertOrdered(layer) {
    const layers = this.doc.layers;
    const groups = this.doc.groups || [];
    const want = layer.groupId;
    const gAt = groups.findIndex((g) => g.id === want);
    let start = layers.findIndex((l) => l.groupId === want);
    if (start < 0) {
      // 这一组还没有层：插在该组顺序对应的块起点（保持组块连续）
      if (gAt < 0) {
        layers.push(layer);
        return;
      }
      const next = layers.findIndex((l) => {
        const gi = groups.findIndex((g) => g.id === l.groupId);
        return gi > gAt;
      });
      if (next < 0) layers.push(layer);
      else layers.splice(next, 0, layer);
      return;
    }
    let end = start;
    while (end < layers.length && layers[end].groupId === want) end += 1;
    for (let i = start; i < end; i += 1) {
      if (roleIndex(layers[i].role) > roleIndex(layer.role)) {
        layers.splice(i, 0, layer);
        return;
      }
    }
    layers.splice(end, 0, layer);
  }

  /** 组既能用 id、kind、名字找。 */
  group(ref) {
    const key = String(ref || "").trim();
    if (!key) return null;
    const list = this.doc.groups || [];
    return list.find((g) => g.id === key) || list.find((g) => g.kind === key) || list.find((g) => g.name === key) || null;
  }

  addGroup(input = {}) {
    const groups = this.doc.groups || (this.doc.groups = []);
    const list = groups;
    const layerList = this.doc.layers || [];
    const kind = GROUP_ORDER.includes(input.kind) ? input.kind : "custom";
    if (kind !== "custom" && list.some((g) => g.kind === kind)) throw new Error(`已经有 ${GROUP_LABELS[kind]} 组了`);
    let id = String(input.id || "").trim();
    if (!id || list.some((g) => g.id === id)) id = `g_c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`;
    const group = {
      id,
      name: String(input.name || (kind === "custom" ? "图层组" : GROUP_LABELS[kind])).trim().slice(0, 30) || "图层组",
      kind,
      visible: input.visible !== false,
      locked: input.locked === true,
      opacity: input.opacity === undefined ? 1 : clamp01(input.opacity),
      collapsed: input.collapsed === true,
      color: typeof input.color === "string" ? input.color : GROUP_TINT,
    };
    // 位置：after 指定的组之后；默认压最顶（即 layers 的最上面）
    const afterRef = input.after !== undefined ? input.after : input.afterId;
    const after = afterRef !== undefined ? this.group(afterRef) : null;
    if (after) list.splice(list.indexOf(after) + 1, 0, group);
    else list.push(group);
    // layers 里也要留出这个组的空块：按组顺序重排即可（该组暂无层，天然为空）
    this.doc.layers = orderLayers(layerList, list);
    this.bump();
    return group;
  }

  updateGroup(ref, patch = {}) {
    const group = this.group(ref);
    if (!group) throw new Error(`没有这个组：${ref}`);
    if (typeof patch.name === "string" && patch.name.trim()) group.name = patch.name.trim().slice(0, 30);
    if (patch.visible !== undefined) group.visible = patch.visible !== false;
    if (patch.locked !== undefined) group.locked = patch.locked === true;
    if (patch.opacity !== undefined) group.opacity = clamp01(patch.opacity);
    if (patch.collapsed !== undefined) group.collapsed = patch.collapsed === true;
    if (typeof patch.color === "string") group.color = patch.color;
    this.bump();
    return group;
  }

  /** 组上移/下移一格（layers 同步重排，保证组块顺序跟 groups[] 一致）。 */
  moveGroup(ref, offset) {
    const groups = this.doc.groups || [];
    const group = this.group(ref);
    if (!group) throw new Error(`没有这个组：${ref}`);
    const from = groups.indexOf(group);
    const to = Math.max(0, Math.min(groups.length - 1, from + (Number(offset) || 0)));
    if (to !== from) {
      groups.splice(from, 1);
      groups.splice(to, 0, group);
      this.doc.layers = orderLayers(this.doc.layers, groups);
      this.bump();
    }
    return { group, index: to };
  }

  /** 删组：默认只删空组；force=true 时组内层挪到相邻组，再删。 */
  removeGroup(ref, opts = {}) {
    const groups = this.doc.groups || [];
    const group = this.group(ref);
    if (!group) throw new Error(`没有这个组：${ref}`);
    if (group.kind !== "custom" && !opts.force) throw new Error(`「${group.name}」是图层栈骨架组，不能删`);
    if (groups.length <= 1) throw new Error("至少留一组");
    const inside = this.doc.layers.filter((l) => l.groupId === group.id);
    if (inside.length && !opts.force) throw new Error(`「${group.name}」里还有 ${inside.length} 层：先用 force 把层并到相邻组`);
    if (inside.length) {
      const at = groups.indexOf(group);
      const fallback = groups[at - 1] || groups[at + 1];
      if (!fallback) throw new Error("没有相邻组可以接收这些层");
      for (const layer of inside) layer.groupId = fallback.id;
    }
    groups.splice(groups.indexOf(group), 1);
    this.doc.layers = orderLayers(this.doc.layers, groups);
    this.bump();
    return { id: group.id, moved: inside.length };
  }

  /** 层跨组移动：落到目标组块内（index 指定组内位置，缺省按 role 找位置）。 */
  moveLayerToGroup(layerRef, groupRef, index) {
    const layer = this.layer(layerRef);
    if (!layer) throw new Error(`没有这一层：${layerRef}`);
    const group = this.group(groupRef);
    if (!group) throw new Error(`没有这个组：${groupRef}`);
    this.doc.layers = this.doc.layers.filter((l) => l !== layer);
    layer.groupId = group.id;
    const start = this.doc.layers.findIndex((l) => l.groupId === group.id);
    if (start < 0) {
      // 这一组还是空的：按组序落位，别甩到数组末尾
      this.insertOrdered(layer);
    } else {
      let end = start;
      while (end < this.doc.layers.length && this.doc.layers[end].groupId === group.id) end += 1;
      const want = Number(index);
      const at = Number.isFinite(want) ? Math.max(start, Math.min(end, start + Math.round(want))) : end;
      this.doc.layers.splice(at, 0, layer);
    }
    this.bump();
    return layer;
  }

  /** 层在当前组内上移/下移（不跨组）。 */
  moveLayer(ref, offset) {
    const layer = this.layer(ref);
    if (!layer) throw new Error(`没有这一层：${ref}`);
    const layers = this.doc.layers;
    const start = layers.findIndex((l) => l.groupId === layer.groupId);
    let end = start;
    while (end < layers.length && layers[end].groupId === layer.groupId) end += 1;
    const from = layers.indexOf(layer);
    const to = Math.max(start, Math.min(end - 1, from + (Number(offset) || 0)));
    if (to !== from) {
      layers.splice(from, 1);
      layers.splice(to, 0, layer);
      this.bump();
    }
    return { layer, index: to - start };
  }

  addLayer(name, opts = {}) {
    const role = ROLES.includes(opts.role) ? opts.role : (roleOfName(name) || "base");
    const named = this.group(opts.groupId);
    const groupId = named ? named.id : `g_${groupOfRole(role)}`;
    const blend = BLEND_MODES.includes(opts.blend) ? opts.blend : blendOfRole(role);
    const hueNum = Number(opts.hue);
    const layer = {
      id: `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      name: String(name || ROLE_LABELS[role] || `图层 ${this.doc.layers.length + 1}`).trim().slice(0, 40) || `图层 ${this.doc.layers.length + 1}`,
      role,
      groupId,
      visible: true,
      opacity: opts.opacity === undefined ? 1 : clamp01(opts.opacity),
      blend,
      clipTo: typeof opts.clipTo === "string" && opts.clipTo ? opts.clipTo : null,
      lockAlpha: opts.lockAlpha === true,
      hue: Number.isFinite(hueNum) ? Math.max(-180, Math.min(180, Math.round(hueNum))) : 0,
      grade: opts.grade && typeof opts.grade === "object" ? opts.grade : undefined,
      approx: opts.approx === true,
      locked: opts.locked === true,
      strokes: [],
    };
    this.insertOrdered(layer);
    // index 给的是组内第几位（0=组内最底），把默认的 role 落位覆盖掉
    if (opts.index !== undefined && opts.index !== null && Number.isFinite(Number(opts.index))) {
      const layers = this.doc.layers;
      const start = layers.findIndex((l) => l.groupId === layer.groupId);
      let end = start;
      while (end < layers.length && layers[end].groupId === layer.groupId) end += 1;
      layers.splice(layers.indexOf(layer), 1);
      const at = Math.max(start, Math.min(end - 1, start + Math.max(0, Math.round(Number(opts.index)))));
      layers.splice(at, 0, layer);
    }
    this.doc.activeLayer = layer.id;
    this.bump();
    return layer;
  }

  updateLayer(idRef, patch = {}) {
    const layer = this.layer(idRef);
    if (!layer) throw new Error(`没有这一层：${idRef}`);
    if (typeof patch.name === "string" && patch.name.trim()) layer.name = patch.name.trim().slice(0, 40);
    if (patch.visible !== undefined) layer.visible = patch.visible !== false;
    if (patch.opacity !== undefined) layer.opacity = clamp01(patch.opacity);
    if (patch.blend !== undefined) layer.blend = BLEND_MODES.includes(patch.blend) ? patch.blend : "normal";
    if (patch.locked !== undefined) layer.locked = patch.locked === true;
    if (patch.role !== undefined && ROLES.includes(patch.role)) {
      layer.role = patch.role;
      // 骨架组跟着 role 走；自定义组是用户自己归的类，不被 role 顶掉
      const current = this.group(layer.groupId);
      if (!current || current.kind !== "custom") layer.groupId = `g_${groupOfRole(patch.role)}`;
      this.doc.layers = this.doc.layers.filter((l) => l !== layer);
      this.insertOrdered(layer);
    }
    if (patch.groupId !== undefined) {
      const target = this.group(patch.groupId);
      if (target && target.id !== layer.groupId) {
        this.doc.layers = this.doc.layers.filter((l) => l !== layer);
        layer.groupId = target.id;
        this.insertOrdered(layer);
      }
    }
    if (patch.clipTo !== undefined) layer.clipTo = typeof patch.clipTo === "string" && patch.clipTo ? patch.clipTo : null;
    if (patch.lockAlpha !== undefined) layer.lockAlpha = patch.lockAlpha === true;
    if (patch.grade !== undefined && patch.grade && typeof patch.grade === "object") layer.grade = patch.grade;
    if (patch.approx !== undefined) layer.approx = patch.approx === true;
    if (patch.hue !== undefined) {
      const hueNum = Number(patch.hue);
      layer.hue = Number.isFinite(hueNum) ? Math.max(-180, Math.min(180, Math.round(hueNum))) : 0;
    }
    if (patch.active === true) this.doc.activeLayer = layer.id;
    this.bump();
    return layer;
  }

  removeLayer(idRef) {
    if (this.doc.layers.length <= 1) throw new Error("至少留一层");
    const layer = this.layer(idRef);
    if (!layer) throw new Error(`没有这一层：${idRef}`);
    this.doc.layers = this.doc.layers.filter((l) => l !== layer);
    if (this.doc.activeLayer === layer.id) this.doc.activeLayer = this.doc.layers[this.doc.layers.length - 1].id;
    this.bump();
    return layer.id;
  }

  append(strokes, layerRef) {
    const layer = layerRef ? this.ensureLayer(layerRef) : this.active();
    if (layer.locked === true) throw new Error(`图层「${layer.name}」被锁定，画不上去；要动它先 action=layer layerOp=set locked=false`);
    // 锁定透明像素：裁剪基线 = 落笔前的层内容（不能用落笔后的 alpha，会自举扩张）
    const baseline = layer.lockAlpha === true ? layer.strokes.slice() : null;
    if (baseline && baseline.length === 0 && strokes.length > 0) {
      throw new Error(`图层「${layer.name}」锁定了透明像素但本来就没有内容：先关掉 lockAlpha，铺一层底色再锁`);
    }
    const sel = this.doc.selection || null;
    let added = 0;
    for (const s of strokes) {
      // 有选区就只保留框内的点，一笔越界会被切成几段
      let parts = sel && s.mode !== "fill" ? clipPoints(s.points || [], sel) : [s.points];
      if (baseline) {
        if (s.mode === "fill") {
          const solid = (s.points || []).every((p) => pointInBaseline(baseline, Number(p[0]), Number(p[1])));
          parts = solid ? parts : [];
        } else {
          parts = parts.flatMap((points) => clipToBaseline(points || [], baseline));
        }
      }
      for (const points of parts) {
        if (!points || points.length < 2) continue;
        this.doc.seq += 1;
        added += 1;
        layer.strokes.push({
          id: `s${this.doc.seq}`,
          seq: this.doc.seq,
          color: s.color || "#111111",
          size: Number(s.size) || 8,
          opacity: s.opacity === undefined ? 1 : Number(s.opacity),
          mode: s.mode === "eraser" ? "eraser" : (s.mode === "fill" ? "fill" : "brush"),
          brush: BRUSH_IDS.includes(s.brush) ? s.brush : "round",
          taper: s.taper === true,
          minSize: s.minSize === undefined ? 0.3 : Math.max(0, Math.min(1, Number(s.minSize) || 0)),
          points,
          holes: Array.isArray(s.holes) ? s.holes : undefined,
        });
      }
    }
    this.doc.redo = [];
    this.lastAdded = added;
    this.bump();
    return layer;
  }

  /**
   * 变换一层的笔迹：矢量变换，不是重新采样。
   *
   * 因为画的是点序列而不是像素，移动/缩放/旋转/翻转全都能精确落在乘式上，
   * 反复变换也不会像"栅格化再变换"那样越来越糊。
   * 中心默认取这层内容的外框中心——不然"往右挪 10px"会看起来整层飞走。
   */
  transformLayer(idRef, opts = {}) {
    const layer = this.ensureLayer(idRef);
    if (layer.locked === true) throw new Error(`图层「${layer.name}」被锁定，改不了；先解锁`);
    const strokes = layer.strokes || [];
    if (strokes.length === 0) throw new Error(`图层「${layer.name}」还没有笔迹`);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of strokes) {
      for (const p of s.points || []) {
        const x = Number(p[0]);
        const y = Number(p[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (!Number.isFinite(minX)) throw new Error("这层没有可用坐标");

    const cx = Array.isArray(opts.pivot) ? Number(opts.pivot[0]) : (minX + maxX) / 2;
    const cy = Array.isArray(opts.pivot) ? Number(opts.pivot[1]) : (minY + maxY) / 2;
    const scale = opts.scale === undefined ? 1 : Number(opts.scale);
    const kx = (Number.isFinite(scale) ? scale : 1) * (opts.flipX === true ? -1 : 1);
    const ky = (opts.scaleY === undefined ? (Number.isFinite(scale) ? scale : 1) : Number(opts.scaleY)) * (opts.flipY === true ? -1 : 1);
    const rad = ((Number(opts.rotate) || 0) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = Number(opts.dx) || 0;
    const dy = Number(opts.dy) || 0;
    const r2 = (v) => Math.round(v * 100) / 100;
    const mapPt = (p) => {
      const x = Number(p[0]) - cx;
      const y = Number(p[1]) - cy;
      const rx = (x * cos - y * sin) * kx;
      const ry = (x * sin + y * cos) * ky;
      return [r2(rx + cx + dx), r2(ry + cy + dy)];
    };

    for (const s of strokes) {
      s.points = (s.points || []).map((p) => {
        const q = mapPt(p);
        return p.length > 2 ? [q[0], q[1], p[2]] : q;
      });
      if (Array.isArray(s.holes)) {
        s.holes = s.holes.map((hole) => hole.map(mapPt));
      }
    }
    this.bump();
    return {
      ok: true,
      layer: { id: layer.id, name: layer.name },
      strokes: strokes.length,
      bbox: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
      pivot: [r2(cx), r2(cy)],
    };
  }

  /** 整份换掉文档（打开工程用）：图片先由调用方落回 images/，这里只管结构。 */
  replaceDoc(next) {
    this.doc = migrateDoc(this.hydrate(JSON.parse(JSON.stringify(next))));
    this.doc.seq = Number(this.doc.seq) || 1;
    this.bump();
    this.save();
    return this.doc;
  }

  /** 设/清选区：rect 或 lasso；不给就是全画布（等于清掉）。 */
  setSelection(sel) {    if (!sel) {
      this.doc.selection = null;
      this.bump();
      return null;
    }
    this.doc.selection = sel;
    this.bump();
    return sel;
  }


  /** 清空：给层就只清那层，不给就整幅清空。 */
  clear(layerRef) {
    if (layerRef) {
      const layer = this.layer(layerRef);
      if (!layer) throw new Error(`没有这一层：${layerRef}`);
      layer.strokes = [];
    } else {
      for (const l of this.doc.layers) l.strokes = [];
    }
    this.doc.redo = [];
    this.bump();
  }

  /** 撤销：按全局 seq 找最后一笔，撤掉并压进 redo 栈。 */
  undo(n = 1) {
    let removed = 0;
    for (let i = 0; i < n; i += 1) {
      let best = null;
      for (const layer of this.doc.layers) {
        for (const s of layer.strokes) {
          if (!best || (s.seq || 0) > (best.stroke.seq || 0)) best = { layer, stroke: s };
        }
      }
      if (!best) break;
      best.layer.strokes = best.layer.strokes.filter((s) => s !== best.stroke);
      this.doc.redo = [...(this.doc.redo || []), { layerId: best.layer.id, stroke: best.stroke }].slice(-200);
      removed += 1;
    }
    if (removed > 0) this.bump();
    return removed;
  }

  redo(n = 1) {
    let done = 0;
    for (let i = 0; i < n; i += 1) {
      const entry = (this.doc.redo || []).pop();
      if (!entry) break;
      const layer = this.layer(entry.layerId) || this.active();
      layer.strokes.push(entry.stroke);
      layer.strokes.sort((a, b) => (a.seq || 0) - (b.seq || 0));
      done += 1;
    }
    if (done > 0) this.bump();
    return done;
  }

  /** 内容范围（画布坐标系），用于回答"画到哪了"。 */
  bounds() {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let points = 0;
    for (const layer of this.doc.layers) {
      for (const s of layer.strokes) {
        const r = (s.size || 8) / 2;
        for (const p of s.points || []) {
          points += 1;
          const x = Number(p[0]);
          const y = Number(p[1]);
          if (x - r < minX) minX = x - r;
          if (y - r < minY) minY = y - r;
          if (x + r > maxX) maxX = x + r;
          if (y + r > maxY) maxY = y + r;
        }
      }
    }
    if (!Number.isFinite(minX)) return null;
    return {
      x: Math.round(minX),
      y: Math.round(minY),
      w: Math.round(maxX - minX),
      h: Math.round(maxY - minY),
      points,
    };
  }

  /** 改画布尺寸/背景：只动画布本身，已有笔迹的坐标原样保留。 */
  configure(patch = {}) {
    const clamp = (v, lo, hi, fallback) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(lo, Math.min(hi, Math.round(n)));
    };
    let changed = false;
    if (patch.width !== undefined) {
      const w = clamp(patch.width, 16, 4096, this.doc.width);
      if (w !== this.doc.width) {
        this.doc.width = w;
        changed = true;
      }
    }
    if (patch.height !== undefined) {
      const h = clamp(patch.height, 16, 4096, this.doc.height);
      if (h !== this.doc.height) {
        this.doc.height = h;
        changed = true;
      }
    }
    if (typeof patch.background === 'string' && /^#[0-9a-fA-F]{6}$/.test(patch.background)) {
      const bg = patch.background.toLowerCase();
      if (bg !== this.doc.background) {
        this.doc.background = bg;
        changed = true;
      }
    }
    if (changed) this.bump();
    return changed;
  }

  summary() {
    const colors = new Set();
    let strokes = 0;
    let points = 0;
    const groups = (this.doc.groups || []).map((g) => ({
      id: g.id,
      name: g.name,
      kind: g.kind,
      visible: g.visible !== false,
      locked: g.locked === true,
      opacity: g.opacity === undefined ? 1 : g.opacity,
      collapsed: g.collapsed === true,
    }));
    const layers = this.doc.layers.map((l) => {
      strokes += l.strokes.length;
      points += l.strokes.reduce((n, s) => n + (s.points ? s.points.length : 0), 0);
      for (const s of l.strokes) colors.add(s.color);
      const ready = l.strokes.length > 0 || Boolean(l.image);
      return {
        id: l.id,
        name: l.name,
        role: l.role || "base",
        groupId: l.groupId || null,
        visible: l.visible !== false,
        opacity: l.opacity,
        blend: l.blend || "normal",
        clipTo: l.clipTo || null,
        lockAlpha: l.lockAlpha === true,
        hue: l.hue || 0,
        grade: l.grade || null,
        approx: l.approx === true,
        locked: l.locked === true,
        ready,
        strokes: l.strokes.length,
        image: l.image ? { file: l.image.file, x: l.image.x, y: l.image.y, w: l.image.w, h: l.image.h } : null,
      };
    });
    return {
      version: this.doc.version || 3,
      width: this.doc.width,
      height: this.doc.height,
      background: this.doc.background,
      revision: this.revision,
      activeLayer: this.doc.activeLayer,
      strokes,
      points,
      colors: [...colors].slice(0, 12),
      bounds: this.bounds(),
      groups,
      layers,
      selection: this.doc.selection || null,
      redo: (this.doc.redo || []).length,
      preview: existsSync(this.preview) ? this.preview : null,
      previewAlpha: existsSync(this.previewAlpha) ? this.previewAlpha : null,
    };
  }
}

/** 路径设置：缓存目录（画布工作区）与保存目录（导出 PNG），存在 rootDir/settings.json。 */
class PathSettings {
  constructor(rootDir) {
    this.rootDir = rootDir;
    this.file = path.join(rootDir, "settings.json");
    // saveDir 为 null 表示「跟随缓存目录」，即 <cacheDir>/exports
    this.values = { cacheDir: rootDir, saveDir: null };
    this.load();
  }

  /** 实际生效的保存目录。 */
  saveDir() {
    return this.values.saveDir || path.join(this.values.cacheDir, "exports");
  }

  /** 默认值（设置页「恢复默认」用）。 */
  defaults() {
    return {
      cacheDir: this.rootDir,
      saveDir: path.join(this.rootDir, "exports"),
    };
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      if (raw && typeof raw === "object") {
        if (typeof raw.cacheDir === "string" && path.isAbsolute(raw.cacheDir)) this.values.cacheDir = raw.cacheDir;
        if (typeof raw.saveDir === "string" && path.isAbsolute(raw.saveDir)) this.values.saveDir = raw.saveDir;
      }
    } catch {
      /* 首次运行或文件损坏：用默认值 */
    }
  }

  save() {
    try {
      mkdirSync(this.rootDir, { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.values, null, 2), "utf8");
    } catch {
      /* 落盘失败不阻塞绘制 */
    }
  }

  /** 改路径：只接受绝对路径，先全部校验再建目录，失败抛错交给调用方。 */
  set(patch = {}) {
    const next = {};
    if (patch.cacheDir !== undefined) {
      const input = String(patch.cacheDir).trim();
      if (!input) throw new Error("cacheDir 不能为空");
      if (!path.isAbsolute(input)) throw new Error("cacheDir 需要绝对路径，例如 D:\\画布");
      next.cacheDir = path.resolve(input);
    }
    if (patch.saveDir !== undefined) {
      const input = String(patch.saveDir).trim();
      // 清空即回到默认：跟着缓存目录走
      if (!input) next.saveDir = null;
      else {
        if (!path.isAbsolute(input)) throw new Error("saveDir 需要绝对路径，例如 D:\\画布\\成品");
        next.saveDir = path.resolve(input);
      }
    }
    for (const value of Object.values(next)) if (value) mkdirSync(value, { recursive: true });
    Object.assign(this.values, next);
    if (Object.keys(next).length > 0) this.save();
    return next;
  }
}

/** 时间戳后缀：文件名用它排序，比毫秒数字好认。 */
function stampNow() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 插件自己的版本号：读同目录 package.json（插件被复制到 node_modules 后同样适用）。 */
function readLocalVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const raw = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
    return String(raw.version || "").trim();
  } catch {
    return "";
  }
}

/** 语义化版本比较：a>b 返回 1，相等 0，a<b 返回 -1；容忍 v 前缀与非数字段。 */
function compareVersion(a, b) {  const pa = String(a || "").replace(/^v/i, "").split(/[.\-+]/).map((v) => Number(v) || 0);
  const pb = String(b || "").replace(/^v/i, "").split(/[.\-+]/).map((v) => Number(v) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/** 用 git 查最新的 v* tag：绕过 Node fetch 的 TLS 信任问题（公司网络里很常见）。 */
function latestTagViaGit() {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["ls-remote", "--tags", `https://github.com/${UPDATE_REPO}.git`],
      { timeout: 8000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          reject(new Error(`git ls-remote 失败：${(err && err.message) || err}`));
          return;
        }
        const tags = String(stdout || "")
          .split(/\r?\n/)
          .map((line) => (line.split("\t")[1] || "").trim())
          .filter((ref) => ref.startsWith("refs/tags/"))
          .map((ref) => ref.replace("refs/tags/", ""))
          .filter((tag) => !tag.endsWith("^{}") && /^v?\d/.test(tag));
        if (tags.length === 0) {
          reject(new Error("仓库里还没有 tag"));
          return;
        }
        tags.sort(compareVersion);
        resolve(tags[tags.length - 1]);
      },
    );
  });
}

/**
 * 判参考图该走哪条复刻路，不用用户/模型去猜：
 * 白底 + 色少 + 墨线多 → lineart；色阶少且平（梯度弱）→ flat；其余 → paint。
 * 采样上限 20 万点，一张 1080×1440 大约 30ms。
 */
function detectRefStyle(img) {
  const W = img.width;
  const H = img.height;
  const data = img.data;
  const total = Math.max(1, W * H);
  const step = Math.max(1, Math.floor(Math.sqrt(total / 200000)));
  const buckets = new Map();
  let n = 0;
  let white = 0;
  let ink = 0;
  let colored = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4;
      if (data[i + 3] < 32) continue;
      n += 1;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum > 236) white += 1;
      else if (lum < 90) ink += 1;
      // 彩色像素：明度够、且 max-min 有明显差（线稿只有灰度抗锯齿，不算彩）
      const hi = Math.max(r, g, b);
      const lo = Math.min(r, g, b);
      if (hi > 24 && (hi - lo) / hi > 0.15) colored += 1;
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
  }
  let edges = 0;
  let strong = 0;
  for (let y = 0; y + step < H; y += step) {
    for (let x = 0; x + step < W; x += step) {
      const i = (y * W + x) * 4;
      const j = (y * W + x + step) * 4;
      const k = ((y + step) * W + x) * 4;
      edges += 1;
      const d = Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2])
        + Math.abs(data[i] - data[k]) + Math.abs(data[i + 1] - data[k + 1]) + Math.abs(data[i + 2] - data[k + 2]);
      if (d > 60) strong += 1;
    }
  }
  const m = Math.max(1, n);
  const whiteFrac = white / m;
  const inkFrac = ink / m;
  const colorFrac = colored / m;
  const edgeDensity = edges ? strong / edges : 0;
  const colorCount = [...buckets.values()].filter((c) => c / m >= 0.004).length;
  let style = "paint";
  // 几乎没有彩色 = 线稿（白底黑线/灰线，抖动和抗锯齿都还是灰阶）
  if (colorFrac < 0.06 && whiteFrac > 0.35) style = "lineart";
  // 彩色但色阶少、画面平（梯度弱）= 平涂
  else if (colorCount <= 14 && edgeDensity < 0.14) style = "flat";
  return {
    style,
    colorCount,
    whiteFrac: Number(whiteFrac.toFixed(3)),
    inkFrac: Number(inkFrac.toFixed(3)),
    colorFrac: Number(colorFrac.toFixed(3)),
    edgeDensity: Number(edgeDensity.toFixed(3)),
  };
}

/** 分层 SVG：保留层名/顺序/混合/透明度；笔迹与填色是矢量，图片层内嵌 base64。 */
function docToSvg(doc, opts = {}) {
  const esc = (s) => String(s === undefined || s === null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const W = doc.width || 1024;
  const H = doc.height || 1024;
  const bg = String(doc.background || "#ffffff");
  const blendCss = {
    multiply: "multiply", screen: "screen", overlay: "overlay", "soft-light": "soft-light", "linear-dodge": "plus-lighter",
  };
  const groups = new Map((doc.groups || []).map((g) => [g.id, g]));
  const parts = [];
  // 白底遮罩：paint 会在 doc.whiteMask 上记一张「参考图纯白」的像素图，
  // rasterDoc 合成时按它把像素置透明（PNG / 面板走这条路）。
  // **SVG 是矢量导出、逐形状输出，天然不吃像素遮罩**——同一份文档导 PNG 和导 SVG
  // 会不一致（实测 48374 像素 / 3.1% 的区域：PNG 是白底，SVG 会把色块画出来）。
  // 这里把 whiteMask 转成 SVG <mask>（白色可见、黑色透明），套在一个
  // <g> 上包住所有图层内容，让两条导出路径对齐。
  const wmRaw = doc.whiteMask;
  // whiteMask 现在存成 "rle:WxH:len,len,..." 紧凑格式（首段是 0 的个数，交替），
  // 也兼容老的 Uint8Array / 逐像素对象。
  let wmGet = null;
  if (typeof wmRaw === "string" && wmRaw.startsWith("rle:")) {
    const m = wmRaw.match(/^rle:(\d+)x(\d+):(.*)$/);
    if (m && Number(m[1]) === W && Number(m[2]) === H) {
      const runs = m[3].split(",").map(Number);
      const buf = new Uint8Array(W * H);
      let p = 0;
      let val = 0;
      for (const len of runs) {
        if (val) buf.fill(1, p, Math.min(W * H, p + len));
        p += len;
        val ^= 1;
      }
      wmGet = (i) => buf[i];
    }
  }
  if (!wmGet && wmRaw && typeof wmRaw === "object") wmGet = (i) => (typeof wmRaw[i] === "number" ? wmRaw[i] : 0);
  const hasMask = Boolean(wmGet);
  if (hasMask) {
    const rects = [];
    for (let y = 0; y < H; y += 1) {
      let runStart = -1;
      for (let x = 0; x <= W; x += 1) {
        const inside = x < W && !wmGet(y * W + x);
        if (inside && runStart < 0) runStart = x;
        else if (!inside && runStart >= 0) {
          rects.push(`<rect x="${runStart}" y="${y}" width="${x - runStart}" height="1"/>`);
          runStart = -1;
        }
      }
    }
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
    if (!opts.transparent) parts.push(`<rect width="${W}" height="${H}" fill="${esc(bg)}"/>`);
    parts.push(`<mask id="wm" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="black"/>${rects.join("")}</mask>`);
    parts.push(`<g mask="url(#wm)">`);
  } else {
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
    if (!opts.transparent) parts.push(`<rect width="${W}" height="${H}" fill="${esc(bg)}"/>`);
  }
  for (const layer of doc.layers || []) {
    if (layer.visible === false) continue;
    const group = layer.groupId ? groups.get(layer.groupId) : null;
    if (group && group.visible === false) continue;
    const op = (layer.opacity === undefined ? 1 : Number(layer.opacity)) * (group && group.opacity !== undefined ? Number(group.opacity) : 1);
    const attrs = [`id="layer-${esc(layer.id)}"`, `data-name="${esc(layer.name)}"`, `data-role="${esc(layer.role || "")}"`];
    if (op !== 1) attrs.push(`opacity="${Math.max(0, Math.min(1, op)).toFixed(3)}"`);
    const styleParts = [];
    const mix = blendCss[layer.blend];
    if (mix) styleParts.push(`mix-blend-mode:${mix}`);
    if (layer.hue) styleParts.push(`filter:hue-rotate(${Number(layer.hue)}deg)`);
    if (styleParts.length) attrs.push(`style="${styleParts.join(";")}"`);
    if (layer.clipTo) attrs.push(`data-clip-to="${esc(layer.clipTo)}"`);
    parts.push(`<g ${attrs.join(" ")}>`);
    if (layer.image && layer.image.file) {
      const file = path.resolve(opts.dir || process.cwd(), layer.image.file);
      if (existsSync(file)) {
        const ext = path.extname(file).toLowerCase();
        const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : (ext === ".webp" ? "image/webp" : "image/png");
        const b64 = readFileSync(file).toString("base64");
        parts.push(`<image x="${layer.image.x || 0}" y="${layer.image.y || 0}" width="${layer.image.w || W}" height="${layer.image.h || H}" href="data:${mime};base64,${b64}"/>`);
      }
    }
    for (const s of layer.strokes || []) {
      if (!s.points || s.points.length < 2 || s.mode === "eraser") continue;
      if (s.mode === "fill") {
        const rings = [s.points, ...(s.holes || [])];
        const d = rings.map((ring) => `M${ring.map((p) => `${Math.round(p[0])},${Math.round(p[1])}`).join("L")}Z`).join(" ");
        parts.push(`<path d="${d}" fill="${esc(s.color)}" fill-rule="evenodd" opacity="${Number(s.opacity === undefined ? 1 : s.opacity)}"/>`);
      } else {
        const pts = s.points.map((p) => `${Math.round(p[0])},${Math.round(p[1])}`).join(" ");
        parts.push(`<polyline points="${pts}" fill="none" stroke="${esc(s.color)}" stroke-width="${Math.max(0.2, Number(s.size) || 1)}" stroke-opacity="${Number(s.opacity === undefined ? 1 : s.opacity)}" stroke-linecap="round" stroke-linejoin="round"/>`);
      }
    }
    parts.push("</g>");
  }
  if (hasMask) parts.push("</g>");
  parts.push("</svg>");
  return parts.join("\n");
}

/** 最小分层 PSD：4 通道、RLE、normal/multiply/screen/overlay/soft-light/linear-dodge。 */
async function buildPsd(mod, doc, baseDir, transparent) {
  const W = doc.width || 1024;
  const H = doc.height || 1024;
  const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xffff); return b; };
  const i16 = (v) => { const b = Buffer.alloc(2); b.writeInt16BE(v); return b; };
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; };
  // 层记录的 bbox 是 4 个 int32（top/left/bottom/right），不是 int16——
  // 之前按 int16 写，每个层记录少 8 字节，整份层信息错位，psd-tools 一读就炸。
  const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v | 0); return b; };
  const packRow = (row) => {
    const out = [];
    let i = 0;
    while (i < row.length) {
      let run = 1;
      while (i + run < row.length && row[i + run] === row[i] && run < 128) run += 1;
      if (run >= 3) {
        out.push(257 - run, row[i]);
        i += run;
        continue;
      }
      let j = i;
      while (j < row.length && j - i < 128) {
        let r = 1;
        while (j + r < row.length && row[j + r] === row[j] && r < 3) r += 1;
        if (r >= 3) break;
        j += 1;
      }
      if (j === i) j = i + 1;
      out.push(j - i - 1, ...row.slice(i, j));
      i = j;
    }
    return out;
  };
  const rleChannel = (data, offset, stride) => {
    const rows = [];
    let totalRows = 0;
    for (let y = 0; y < H; y += 1) {
      const row = new Uint8Array(W);
      for (let x = 0; x < W; x += 1) row[x] = data[offset + y * stride + x * 4];
      const packed = packRow(row);
      rows.push(packed);
      totalRows += packed.length;
    }
    const parts = [u16(1)];
    for (const r of rows) parts.push(u16(r.length));
    for (const r of rows) parts.push(Buffer.from(r));
    return Buffer.concat(parts);
  };
  const blendKey = {
    normal: "norm", multiply: "mul ", screen: "scrn", overlay: "over", "soft-light": "sLit", "linear-dodge": "lddg",
  };
  const groups = new Map((doc.groups || []).map((g) => [g.id, g]));
  const items = [];
  for (const layer of doc.layers || []) {
    if (layer.visible === false) continue;
    if (!(layer.strokes || []).length && !layer.image) continue;
    if (layer.role === "grade") continue;
    const group = layer.groupId ? groups.get(layer.groupId) : null;
    if (group && group.visible === false) continue;
    const surf = await mod.rasterDoc({ ...doc, layers: [{ ...layer, visible: true, blend: "normal", clipTo: null, hue: 0, opacity: 1 }] }, { resolve: (f) => path.resolve(baseDir, f) });
    const groupOp = group && group.opacity !== undefined ? Number(group.opacity) : 1;
    const opacity = Math.max(0, Math.min(255, Math.round((layer.opacity === undefined ? 1 : Number(layer.opacity)) * groupOp * 255)));
    items.push({ layer, surf, opacity, key: blendKey[layer.blend] || "norm" });
  }
  const layerBuffers = [];
  for (const item of items) {
    const channels = [rleChannel(item.surf.data, 0, W * 4), rleChannel(item.surf.data, 1, W * 4), rleChannel(item.surf.data, 2, W * 4), rleChannel(item.surf.data, 3, W * 4)];
    const rawName = String(item.layer.name || "layer");
    // Pascal 名字段在 PSD 里是单字节编码，中文写进去必乱码：ASCII 位放安全名，
    // 真名走附加块 'luni'（Unicode Layer Name，UTF-16BE）。
    const asciiName = rawName.replace(/[^\x20-\x7e]/g, "?").slice(0, 255);
    const name = Buffer.from(asciiName, "ascii");
    const namePad = Buffer.concat([Buffer.from([name.length]), name, Buffer.alloc((4 - ((name.length + 1) % 4)) % 4)]);
    const uni = Buffer.from(rawName, "utf16le");
    if (uni.length >= 2 && uni.length % 2 === 0) uni.swap16();
    let luni = Buffer.concat([
      Buffer.from("8BIM", "ascii"), Buffer.from("luni", "ascii"),
      u32(4 + uni.length), u32(rawName.length), uni,
    ]);
    while (luni.length % 4 !== 0) luni = Buffer.concat([luni, Buffer.alloc(1)]);
    const extra = Buffer.concat([u32(0), u32(0), namePad, luni]);
    const recParts = [i32(0), i32(0), i32(H), i32(W), u16(4)];
    for (let c = 0; c < 4; c += 1) recParts.push(i16(c === 3 ? -1 : c), u32(channels[c].length));
    recParts.push(Buffer.from("8BIM", "ascii"), Buffer.from(item.key.padEnd(4, " ").slice(0, 4), "ascii"), Buffer.from([item.opacity, 0, 0, 0]), u32(extra.length), extra);
    layerBuffers.push({ record: Buffer.concat(recParts), channels });
  }
  const layerInfoBody = [u16(layerBuffers.length)];
  for (const lb of layerBuffers) layerInfoBody.push(lb.record);
  for (const lb of layerBuffers) for (const c of lb.channels) layerInfoBody.push(c);
  const layerInfo = Buffer.concat(layerInfoBody);
  const layerMask = Buffer.concat([u32(layerInfo.length + 8), u32(layerInfo.length), layerInfo, u32(0)]);
  // 合成图：Image Data 段。规范要求先把「全部通道」的行长度表依次写完，再写通道数据；
  // 之前是每个通道「长度表+数据」交替，解析器从第二个通道起就错位（蓝通道读成 0）。
  // header 声明 4 通道，这里就必须写满 4 个（A 全 255）。
  const full = await mod.rasterDoc(doc, { resolve: (f) => path.resolve(baseDir, f) });
  const comp = Buffer.alloc(W * H * 4, 255);
  for (let i = 0; i < W * H; i += 1) {
    const a = full.data[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c += 1) comp[i * 4 + c] = Math.round(full.data[i * 4 + c] * a + 255 * (1 - a));
    comp[i * 4 + 3] = 255;
  }
  const compRows = [];
  for (let c = 0; c < 4; c += 1) {
    const rows = [];
    for (let y = 0; y < H; y += 1) {
      const row = new Uint8Array(W);
      for (let x = 0; x < W; x += 1) row[x] = comp[(y * W + x) * 4 + c];
      rows.push(packRow(row));
    }
    compRows.push(rows);
  }
  const compParts = [u16(1)];
  for (const rows of compRows) for (const r of rows) compParts.push(u16(r.length));
  for (const rows of compRows) for (const r of rows) compParts.push(Buffer.from(r));
  const header = Buffer.concat([
    Buffer.from("8BPS", "ascii"), u16(1), Buffer.alloc(6), u16(4), u32(H), u32(W), u16(8), u16(3),
    u32(0), u32(0), layerMask, Buffer.concat(compParts),
  ]);
  if (transparent) return header;
  return header;
}

/** rect 参数统一成分数形式：接受 [x,y,w,h] 或 {x,y,w,h}，缺省即整幅。 */
function parseRect(input, width, height) {
  let src = null;
  if (Array.isArray(input) && input.length >= 4) src = { x: input[0], y: input[1], w: input[2], h: input[3] };
  else if (input && typeof input === "object") src = input;
  const num = (v, fallback) => {
    if (v === null || v === undefined || v === "") return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const x = Math.max(0, Math.round(num(src && src.x, 0)));
  const y = Math.max(0, Math.round(num(src && src.y, 0)));
  const w = Math.max(1, Math.round(num(src && (src.w !== undefined ? src.w : src.width), width - x)));
  const h = Math.max(1, Math.round(num(src && (src.h !== undefined ? src.h : src.height), height - y)));
  return {
    x,
    y,
    w: Math.min(w, width - x),
    h: Math.min(h, height - y),
  };
}

/** 点在选区内？rect 直接比范围，lasso 用射线法。 */
function pointInSelection(x, y, sel) {
  if (!sel) return true;
  if (sel.type === "rect") {
    const r = sel.rect || {};
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  }
  const pts = sel.points || [];
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi) inside = !inside;
  }
  return inside;
}

/** 按选区把一笔切成几段：选区外的点丢掉，落笔就「只画框内」。 */
function clipPoints(points, sel) {
  if (!sel) return [points];
  const runs = [];
  let cur = [];
  for (const p of points) {
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (pointInSelection(x, y, sel)) cur.push(p);
    else if (cur.length >= 2) {
      runs.push(cur);
      cur = [];
    } else {
      cur = [];
    }
  }
  if (cur.length >= 2) runs.push(cur);
  return runs;
}

/** 点是否落在多边形内（射线法）。 */
function pointInPoly(x, y, pts) {
  if (!Array.isArray(pts) || pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi) inside = !inside;
  }
  return inside;
}

/** 点在一条笔迹的几何范围内（锁定透明像素时的近似裁剪）。 */
function pointInStrokeGeometry(stroke, x, y) {
  if (!Array.isArray(stroke.points) || stroke.points.length === 0) return false;
  if (stroke.mode === "fill") {
    if (!pointInPoly(x, y, stroke.points)) return false;
    for (const hole of stroke.holes || []) if (pointInPoly(x, y, hole)) return false;
    return true;
  }
  const r = Math.max(1, (Number(stroke.size) || 8) / 2) + 1;
  const pts = stroke.points;
  if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) <= r;
  for (let i = 1; i < pts.length; i += 1) {
    const ax = Number(pts[i - 1][0]);
    const ay = Number(pts[i - 1][1]);
    const bx = Number(pts[i][0]);
    const by = Number(pts[i][1]);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
    if (Math.hypot(x - (ax + dx * t), y - (ay + dy * t)) <= r) return true;
  }
  return false;
}

function pointInBaseline(baseline, x, y) {
  for (const stroke of baseline) if (pointInStrokeGeometry(stroke, x, y)) return true;
  return false;
}

/** 把点序列裁成「落在基线笔迹里」的连续段。 */
function clipToBaseline(points, baseline) {
  const runs = [];
  let cur = [];
  for (const p of points) {
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (pointInBaseline(baseline, x, y)) cur.push(p);
    else {
      if (cur.length >= 2) runs.push(cur);
      cur = [];
    }
  }
  if (cur.length >= 2) runs.push(cur);
  return runs;
}

/** 这点是不是落在某块色块挖的洞里（洞是参考图的高光，不该往上涂）。 */
function inFillHole(doc, x, y) {
  for (const layer of doc.layers || []) {
    for (const s of layer.strokes || []) {
      if (s.mode !== "fill" || !Array.isArray(s.holes)) continue;
      for (const hole of s.holes) if (pointInPoly(x, y, hole)) return true;
    }
  }
  return false;
}

/** 颜色亮度：挑「最像墨」的那一档当线色。支持 {rgb} 或 {hex}。 */
function lumOf(c) {
  if (!c) return 999;
  if (Array.isArray(c.rgb)) return 0.299 * c.rgb[0] + 0.587 * c.rgb[1] + 0.114 * c.rgb[2];
  const hex = String(c.hex || "").replace("#", "");
  if (hex.length < 6) return 999;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** 每层的包围盒与「占了多少画布」，用来回答"哪块还没画"。 */
function layerDetails(docx) {
  const width = docx.width || 1024;
  const height = docx.height || 1024;
  const area = width * height;
  let images = 0;
  const layers = [];
  for (const layer of docx.layers) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let ink = 0;
    for (const s of layer.strokes || []) {
      const r = (Number(s.size) || 8) / 2;
      const pts = s.points || [];
      for (let i = 0; i < pts.length; i += 1) {
        const x = Number(pts[i][0]);
        const y = Number(pts[i][1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x - r < minX) minX = x - r;
        if (y - r < minY) minY = y - r;
        if (x + r > maxX) maxX = x + r;
        if (y + r > maxY) maxY = y + r;
        // 粗估涂到的面积：相邻点距离 × 笔宽
        if (i > 0) {
          const px = Number(pts[i - 1][0]);
          const py = Number(pts[i - 1][1]);
          if (Number.isFinite(px) && Number.isFinite(py)) ink += Math.hypot(x - px, y - py) * (r * 2);
        } else {
          ink += Math.PI * r * r;
        }
      }
    }
    if (layer.image && layer.image.w && layer.image.h) {
      const im = layer.image;
      minX = Math.min(minX, im.x);
      minY = Math.min(minY, im.y);
      maxX = Math.max(maxX, im.x + im.w);
      maxY = Math.max(maxY, im.y + im.h);
      ink += im.w * im.h;
      images += 1;
    }
    const has = Number.isFinite(minX);
    layers.push({
      id: layer.id,
      name: layer.name,
      role: layer.role || "base",
      groupId: layer.groupId || null,
      kind: layer.image ? "image" : "draw",
      visible: layer.visible !== false,
      opacity: layer.opacity === undefined ? 1 : layer.opacity,
      blend: layer.blend || "normal",
      clipTo: layer.clipTo || null,
      lockAlpha: layer.lockAlpha === true,
      hue: layer.hue || 0,
      grade: layer.grade || null,
      approx: layer.approx === true,
      locked: layer.locked === true,
      strokes: (layer.strokes || []).length,
      bbox: has ? { x: Math.round(minX), y: Math.round(minY), w: Math.round(maxX - minX), h: Math.round(maxY - minY) } : null,
      inkPct: has ? Number(((Math.min(ink, area) / area) * 100).toFixed(1)) : 0,
      image: layer.image ? { file: layer.image.file, x: layer.image.x, y: layer.image.y, w: layer.image.w, h: layer.image.h } : null,
    });
  }
  return { width, height, images, layers, coveragePct: Number((layers.filter((l) => l.kind === "draw").reduce((n, l) => n + l.inkPct, 0)).toFixed(1)) };
}

/** 镜像一笔：x 轴镜像（左右对称）/ y 轴镜像（上下对称），坐标口径与画布一致。 */
function mirrorPoints(points, axis, width, height) {
  return points.map((p) => {
    const x = Number(p[0]);
    const y = Number(p[1]);
    return [axis === "x" ? Math.round(width - x) : Math.round(x), axis === "y" ? Math.round(height - y) : Math.round(y), p[2]];
  });
}

/**
 * 工具返回值必须是「无损 JSON」：DSH 会拒绝 undefined、NaN/Infinity、-0、类实例。
 * 画布坐标用 Math.round 时，-0.4 会变成 -0（JSON.stringify 又写成 0），
 * 于是 action=doc/view 这种纯读动作也会报「value is not lossless JSON」。
 * 这里在工具出口统一洗一遍，别让模型以为操作没发生。
 */
function jsonSafe(value, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "number") {
    if (Object.is(value, -0)) return 0;
    return Number.isFinite(value) ? value : null;
  }
  if (type === "string" || type === "boolean") return value;
  if (type === "undefined" || type === "function" || type === "symbol") return undefined;
  if (type === "bigint") return value.toString();
  if (type !== "object") return null;
  if (seen.has(value)) return null;
  if (Array.isArray(value)) {
    seen.add(value);
    const out = value.map((item) => {
      const safe = jsonSafe(item, seen);
      return safe === undefined ? null : safe;
    });
    seen.delete(value);
    return out;
  }
  if (value instanceof Date) return value.toISOString();
  if (ArrayBuffer.isView(value)) return Array.from(value);
  seen.add(value);
  const out = {};
  for (const key of Object.keys(value)) {
    const safe = jsonSafe(value[key], seen);
    if (safe !== undefined) out[key] = safe;
  }
  seen.delete(value);
  return out;
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** 规范化点序列：[[x,y],[x,y,p]] → [{x,y,p}]，顺手挡掉明显越界的点。 */
function normalizePoints(points, width, height) {
  if (!Array.isArray(points) || points.length < 2) throw new Error("stroke 至少需要 2 个点");
  if (points.length > 4000) throw new Error("点太多：给稀疏控制点即可（3~8 个）");
  return points.map((p) => {
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("点含非法坐标");
    const pressure = p.length > 2 ? Math.max(0.01, Math.min(1, Number(p[2]))) : 0.75;
    return [Math.round(x), Math.round(y), Number(pressure.toFixed(3))];
  });
}

/** 形状 → 点序列：和前端画线/矩形/椭圆用的是同一套几何（矩形、椭圆按折线闭合）。 */
function shapeToPoints(shape, points) {
  if (!Array.isArray(points) || points.length < 2) throw new Error("形状需要起止两个点");
  const a = [Number(points[0][0]), Number(points[0][1])];
  const last = points[points.length - 1];
  const b = [Number(last[0]), Number(last[1])];
  if (!Number.isFinite(a[0]) || !Number.isFinite(a[1]) || !Number.isFinite(b[0]) || !Number.isFinite(b[1])) {
    throw new Error("点含非法坐标");
  }
  const p = (x, y, pr = 0.9) => [Math.round(x), Math.round(y), pr];
  if (shape === "line") return [p(a[0], a[1]), p(b[0], b[1])];
  if (shape === "rect") {
    const x1 = Math.min(a[0], b[0]);
    const y1 = Math.min(a[1], b[1]);
    const x2 = Math.max(a[0], b[0]);
    const y2 = Math.max(a[1], b[1]);
    return [p(x1, y1), p(x2, y1), p(x2, y2), p(x1, y2), p(x1, y1)];
  }
  if (shape === "ellipse") {
    const cx = (a[0] + b[0]) / 2;
    const cy = (a[1] + b[1]) / 2;
    const rx = Math.abs(b[0] - a[0]) / 2;
    const ry = Math.abs(b[1] - a[1]) / 2;
    const out = [];
    const steps = 48;
    for (let i = 0; i <= steps; i += 1) {
      const ang = (Math.PI * 2 * i) / steps;
      out.push(p(cx + rx * Math.cos(ang), cy + ry * Math.sin(ang)));
    }
    return out;
  }
  throw new Error(`未知形状: ${shape}`);
}

export function apply(ctx, config = {}) {
  // 服务不能在 apply 时直接 get：DSH 的 cordis 容器是按需注入的，
  // ctx.get("tools") 在插件加载那一刻经常还是 undefined（0.1.39 前一直因此挂不上工具）。
  // 先在 get 里碰碰运气，真正的来源走下面的 ctx.inject([...])。
  let tool = ctx.get ? ctx.get("tools") : ctx.tools;
  let prompt = ctx.get ? ctx.get("systemPrompt") : ctx.systemPrompt;
  let agents = ctx.get ? ctx.get("agents") : ctx.agents;
  let webServer = ctx.get ? ctx.get("webServer") : ctx.webServer;
  const rootDir = path.resolve(config.dir || path.join(process.cwd(), ".dsh-draworld"));
  const paths = new PathSettings(rootDir);
  let dir = paths.values.cacheDir;
  const docs = Document.forDir(dir);
  const disposers = [];
  const state = {
    toolOk: false,
    toolError: null,
    routeError: null,
    origin: null,
    // 默认按会话绑定：只有打开过画界的那个会话才看得见 paint_canvas。
    // 想退回旧行为（所有会话都有）就在插件配置里写 toolScope: "global"。
    // 默认全局：以前默认按会话绑定，导致新会话里 paint_canvas 根本不可见，
    // 模型只能靠读目录/找端口去猜"画界是什么"，一次启动要好几分钟。
    // 想退回会话绑定就在插件配置里写 toolScope: "session"。
    scope: config.toolScope === "session" ? "session" : "global",
    // 会话补绑 20 秒还没成功，会退回全局注册并把原因记在这（诊断里可见）
    scopeFallback: null,
    // 各服务到没到位：诊断里直接列出来，省得靠 bound:false 猜
    services: { tools: false, systemPrompt: false, agents: false, webServer: false },
    // 最近一次绑定失败的原因（resolveAgent 找不到 / register 抛错）
    bindError: null,
    // 端点信息：GUI 端口每次重启都可能变，写进 endpoint.json 给脚本用
    endpoint: null,
    // 正在大批落笔时的进度（/doc 里带出去，侧边面板据此画进度条，不用等全部写完才看见）
    painting: null,
    // 版本自检：插件自己去 GitHub 看有没有新 Release，界面上给个提示
    update: { checkedAt: null, latest: null, hasUpdate: false, url: null, error: null, enabled: config.updateCheck !== false },
  };

  // ---- 像素任务队列 -----------------------------------------------------
  // 裁切、取色、差分这些活必须由前端算：浏览器早就把参考图解码进 <canvas> 了，
  // 宿主这边没有图像解码依赖，硬塞 @napi-rs/canvas 会让安装变重。
  // 流程：工具 execute 把任务塞进队列 → 前端 700ms 轮询取走 → 算完 POST 回来 → 这里转成工具输出。
  const PIXEL_TIMEOUT_MS = Math.max(1500, Number(config.pixelTimeout || 5000));
  // 整幅（1080×1440 这种）做骨架细化+折线拼接是重活，5 秒根本不够：
  // 给这几类单独一档超时，默认 30 秒，可用 heavyTimeout 调。
  const HEAVY_KINDS = new Set(["trace", "copy", "posterize", "fill", "compare", "palette"]);
  const HEAVY_TIMEOUT_MS = Math.max(PIXEL_TIMEOUT_MS, Number(config.heavyTimeout || 30000));
  const timeoutFor = (kind) => (HEAVY_KINDS.has(kind) ? HEAVY_TIMEOUT_MS : PIXEL_TIMEOUT_MS);
  const jobs = new Map();
  let jobSeq = 0;
  const jobStats = { done: 0, timeout: 0, failed: 0, queued: 0, headless: 0, last: null };

  // 面板在不在：前端每 700ms 轮询一次 /jobs，2.5 秒没动静就当作没有面板 → 宿主机自己算
  const panelLive = () => Date.now() - (state.panelAt || 0) < 2500;
  const HEADLESS_KINDS = new Set(["crop", "ref", "pick", "palette", "trace", "copy", "posterize", "fill", "compare"]);

  const runHeadlessPixel = async (kind, params) => {
    try {
      const mod = await import("./pixelops.js");
      const out = await mod.runHeadless(kind, params, docs.doc, (file) => path.resolve(dir, file));
      jobStats.done += 1;
      jobStats.headless += 1;
      jobStats.last = { kind, at: Date.now(), mode: "host" };
      return { ...out, computedBy: "host" };
    } catch (err) {
      jobStats.failed += 1;
      return { ok: false, error: `宿主侧算 ${kind} 失败：${(err && err.message) || err}`, headless: true };
    }
  };

  /** 让出一次事件循环：大批笔迹分块落盘时，前端 700ms 轮询才看得到中间状态。 */
  const yieldTick = () => new Promise((resolve) => setImmediate(resolve));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * 分块追加：一次 append 2000 笔会在最后一次性 bump，界面上就是「卡住 → 突然全出来」。
   * 这里按 120 笔一段写，每段都 bump 一次，并把自己的进度记进 state.painting（/doc 里带出去）。
   *
   * 有人开着面板时还要慢放：只 yieldTick 的话 1 万笔在几十毫秒内就全落完，
   * 700ms 的轮询只能看到最终态，等于没过程。所以按「整批放完约 2 秒」反算每块之间的停顿，
   * 单块 15~180ms；没人看就全速，不白等。
   */
  const appendInChunks = async (strokes, layerRef, chunkSize = 120) => {
    const total = strokes.length;
    const chunks = Math.ceil(total / chunkSize);
    const showProgress = total > chunkSize;
    const pause = showProgress && panelLive()
      ? Math.max(15, Math.min(180, Math.round(2000 / chunks)))
      : 0;
    let layer = null;
    let done = 0;
    for (let i = 0; i < total; i += chunkSize) {
      const part = strokes.slice(i, i + chunkSize);
      layer = docs.append(part, layer ? layer.id : layerRef);
      done += part.length;
      state.painting = showProgress
        ? { action: "append", done, total, layer: layer.name, at: Date.now() }
        : null;
      if (showProgress) {
        if (pause > 0) await sleep(pause);
        else await yieldTick();
      }
    }
    state.painting = null;
    return layer;
  };

  const runPixelJob = (kind, params = {}, timeoutMs, forceHeadless = false) => new Promise((resolve) => {
    if (forceHeadless) {
      // paint / posterize 这类新管线只在宿主侧有一份实现：不交给浏览器，避免两套算法不一致
      runHeadlessPixel(kind, params).then(resolve);
      return;
    }
    if (config.headless !== false && HEADLESS_KINDS.has(kind) && !panelLive()) {
      // 没有面板 → 直接宿主侧算，不再干等 5 秒超时
      runHeadlessPixel(kind, params).then((out) => {
        if (out && out.ok) resolve(out);
        else enqueue();
      });
      return;
    }
    enqueue();

    function enqueue() {
    jobSeq += 1;
    const id = `j${jobSeq}`;
    const limit = Math.max(1500, Number(timeoutMs) || timeoutFor(kind));
    const timer = setTimeout(() => {
      if (!jobs.has(id)) return;
      jobs.delete(id);
      jobStats.timeout += 1;
      resolve({
        ok: false,
        error: `像素任务超时（${Math.round(limit / 1000)} 秒）：${kind}。宿主侧没算成、浏览器里的画界面板又没接任务——打开画界，或者去掉插件配置里的 headless:false`,
      });
    }, limit);
    jobs.set(id, {
      id,
      kind,
      params,
      at: Date.now(),
      settle: (payload) => {
        clearTimeout(timer);
        jobs.delete(id);
        resolve(payload);
      },
    });
    jobStats.queued += 1;
    }
  });

  /** 前端来取任务：返回所有还没回结果的（前端自己按 id 去重）。 */
  const pendingJobs = () => [...jobs.values()].map((j) => ({ id: j.id, kind: j.kind, params: j.params, at: j.at }));

  const settleJob = (id, payload) => {
    const job = jobs.get(String(id || ""));
    if (!job) return false;
    if (payload && payload.ok) jobStats.done += 1;
    else if (payload && payload.error === "timeout") jobStats.timeout += 1;
    else jobStats.failed += 1;
    jobStats.last = { id: job.id, kind: job.kind, at: Date.now(), mode: "panel" };
    const result = payload || { ok: false, error: "前端没有回结果" };
    if (result.ok && !result.computedBy) result.computedBy = "panel";
    job.settle(result);
    return true;
  };

  /**
   * 关层自检：逐层隐藏后和全图比，变化最大的层可能是「承载太多」；
   * 同时看 06 固有色覆盖率——没铺到 85% 就提示先别进成稿。
   */
  const checkLayers = async () => {
    const { rasterDoc, loadImage } = await import("./pixels.js");
    const resolve = (file) => path.resolve(dir, file);
    const doc = docs.doc;
    const artDoc = { ...doc, layers: (doc.layers || []).filter((l) => !l.image) };
    const total = (doc.width || 1024) * (doc.height || 1024);
    const full = await rasterDoc(artDoc, { resolve });
    const rows = [];
    for (const layer of artDoc.layers || []) {
      if (layer.visible === false) continue;
      if (!(layer.strokes || []).length) continue;
      const alone = await rasterDoc({ ...artDoc, layers: [{ ...layer }] }, { resolve });
      let alphaPx = 0;
      for (let i = 3; i < alone.data.length; i += 4) if (alone.data[i] > 16) alphaPx += 1;
      const areaPct = Number(((alphaPx / total) * 100).toFixed(1));
      let impactPct = areaPct;
      if (areaPct >= 2) {
        const hidden = await rasterDoc({ ...artDoc, layers: artDoc.layers.map((l) => (l.id === layer.id ? { ...l, visible: false } : l)) }, { resolve });
        let diff = 0;
        for (let i = 0; i < full.data.length; i += 4) {
          if (Math.abs(full.data[i] - hidden.data[i]) + Math.abs(full.data[i + 1] - hidden.data[i + 1]) + Math.abs(full.data[i + 2] - hidden.data[i + 2]) + Math.abs(full.data[i + 3] - hidden.data[i + 3]) > 12) diff += 1;
        }
        impactPct = Number(((diff / total) * 100).toFixed(1));
      }
      rows.push({ id: layer.id, name: layer.name, role: layer.role || "base", areaPct, impactPct });
    }
    rows.sort((a, b) => b.impactPct - a.impactPct);
    const baseLayers = (artDoc.layers || []).filter((l) => l.role === "base" && l.visible !== false);
    let basePct = 0;
    if (baseLayers.length) {
      const baseSurf = await rasterDoc({ ...artDoc, layers: baseLayers }, { resolve });
      // 覆盖率的正确分母是参考图主体（非白像素），不是整幅画布/所有笔迹
      const imgLayer = (doc.layers || []).find((l) => l.image && l.image.file);
      let subjectPx = 0;
      let hit = 0;
      if (imgLayer) {
        try {
          const img = await loadImage(path.resolve(dir, imgLayer.image.file));
          if (img) {
            for (let y = 0; y < baseSurf.h; y += 1) {
              const sy = Math.min(img.height - 1, Math.floor((y / baseSurf.h) * img.height));
              for (let x = 0; x < baseSurf.w; x += 1) {
                const sx = Math.min(img.width - 1, Math.floor((x / baseSurf.w) * img.width));
                const i = (sy * img.width + sx) * 4;
                if (img.data[i + 3] < 32) continue;
                const lum = 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
                if (lum > 245) continue;
                subjectPx += 1;
                if (baseSurf.data[(y * baseSurf.w + x) * 4 + 3] > 16) hit += 1;
              }
            }
          }
        } catch {
          subjectPx = 0;
        }
      }
      if (subjectPx > 0) {
        basePct = Number(((hit / subjectPx) * 100).toFixed(1));
      } else {
        let basePx = 0;
        for (let i = 3; i < full.data.length; i += 4) if (full.data[i] > 16) basePx += 1;
        let covered = 0;
        for (let i = 3; i < baseSurf.data.length; i += 4) if (baseSurf.data[i] > 16) covered += 1;
        basePct = basePx ? Number(((covered / basePx) * 100).toFixed(1)) : 0;
      }
    }
    const warnings = [];
    for (const row of rows) if (row.impactPct > 35) warnings.push(`「${row.name}」关掉后画面变化 ${row.impactPct}%：这层承载太多，建议拆`);
    if (basePct > 0 && basePct < 85) warnings.push(`固有色只盖住 ${basePct}% 的画面：先补 06，再进高光/纹理`);
    if (rows.length > 0 && rows[0].impactPct > 60) warnings.push(`「${rows[0].name}」是画面主体，删/关前先 snapshot`);
    return { ok: true, baseCoveragePct: basePct, layers: rows, warnings };
  };

  /** 前端回传的 PNG dataURL 落盘，返回可给 read_image 的绝对路径。 */
  const writePng = (dataUrl, prefix) => {
    const m = /^data:image\/png;base64,(.+)$/.exec(String(dataUrl || ""));
    if (!m) throw new Error("前端回传的不是 PNG dataURL");
    const outDir = path.join(dir, "views");
    mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `${prefix}-${stampNow()}-${jobSeq}.png`);
    writeFileSync(file, Buffer.from(m[1], "base64"));
    return file;
  };

  // ---- 版本自检 ---------------------------------------------------------
  const currentLocalVersion = () => String(config.version || "").trim() || readLocalVersion() || "";
  let updateTimer = null;

  const checkUpdate = async () => {
    if (state.update.enabled === false) return state.update;
    let latest = null;
    let error = null;
    // 先问 git（不依赖 TLS 信任链，公司网络里 Node 的 fetch 常被中间证书拦掉）；
    // git 不可用时再退到 GitHub API。
    try {
      latest = await latestTagViaGit();
    } catch (gitErr) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 6000);
        const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
          signal: ctrl.signal,
          headers: { Accept: "application/vnd.github+json", "User-Agent": "@xenra/dsh-draworld" },
        });
        clearTimeout(t);
        if (!res.ok) throw new Error(`GitHub ${res.status}`);
        const body = await res.json();
        latest = String(body.tag_name || "").replace(/^v/, "").trim() || null;
      } catch (err) {
        error = `${(gitErr && gitErr.message) || gitErr} / ${(err && err.message) || err}`;
      }
    }
    if (!latest) {
      state.update = { ...state.update, checkedAt: Date.now(), error: error || "没拿到版本信息" };
      return state.update;
    }
    const clean = String(latest).replace(/^v/, "").trim();
    state.update = {
      checkedAt: Date.now(),
      latest: clean,
      hasUpdate: Boolean(clean && currentLocalVersion() && compareVersion(clean, currentLocalVersion()) > 0),
      url: `https://github.com/${UPDATE_REPO}/releases/tag/v${clean}`,
      error: null,
      enabled: true,
      local: currentLocalVersion(),
    };
    return state.update;
  };

  /**
   * 一键更新：git 安装没有版本清单可列，但宿主暴露了 pluginManager（listBundles / updateBundle），
   * 照 xenra-superagent 的做法按 tag 钉一个 spec 交给它重装，就不用等插件管理器发版。
   */
  const applyUpdate = async () => {
    const info = await checkUpdate();
    if (!info || !info.latest) throw new Error(info && info.error ? info.error : "没拿到新版本号");
    const cmp = compareVersion(info.latest, currentLocalVersion());
    if (cmp <= 0) return { upToDate: true, local: currentLocalVersion(), latest: info.latest };
    const pm = ctx.get ? ctx.get("pluginManager") : ctx.pluginManager;
    if (!pm || (typeof pm.updateBundle !== "function" && typeof pm.installBundle !== "function")) {
      throw new Error("宿主没有暴露 pluginManager（只在 DSH Desktop 里可用）；这条就先去 Release 手动下载安装");
    }
    const spec = `git+https://github.com/${UPDATE_REPO}.git#v${info.latest}`;
    const requestId = `draworld-${Date.now().toString(36)}`;
    let result = null;
    let step = null;
    if (typeof pm.updateBundle === "function") {
      const out = await pm.updateBundle(name, info.latest, { spec, requestId });
      step = out && out.step ? out.step : null;
      result = out && out.result ? out.result : out;
    } else {
      result = await pm.installBundle(spec, { enabled: true, saveExact: false });
    }
    const application = result && result.application ? result.application : null;
    const failed = application === "failed" || application === "cancelled";
    const restartRequired = Boolean(result && result.restartRequired) || application === "restart-required";
    const message = failed
      ? `更新到 v${info.latest} 失败（${step || application}）：${JSON.stringify((result && result.error) || null)}`
      : `已装到 v${info.latest}${restartRequired ? "，重启 DSH 后生效" : ""}`;
    state.update = {
      ...state.update,
      hasUpdate: failed,
      lastApply: { at: Date.now(), to: info.latest, from: currentLocalVersion(), application, step, restartRequired, message },
    };
    if (failed) throw new Error(message);
    return { upToDate: false, local: currentLocalVersion(), latest: info.latest, application, step, restartRequired, message };
  };

  const scheduleUpdateCheck = () => {
    if (state.update.enabled === false) return;
    setTimeout(() => {
      checkUpdate().catch(() => {});
    }, 3000);
    // 30 分钟一次：发版后最多等半小时就能在界面上看到，不用重启
    updateTimer = setInterval(() => {
      checkUpdate().catch(() => {});
    }, 30 * 60 * 1000);
    if (updateTimer && typeof updateTimer.unref === "function") updateTimer.unref();
  };

  // ---- 会话绑定 ---------------------------------------------------------
  // DSH 的 agent 有自己的 ctx：把工具和提示词挂到 agent.ctx 上，就只影响那一个会话，
  // 不会像应用级 ctx 那样把「画布协议」塞进正在写代码的会话。
  let definition = null;
  const bound = new Map(); // sessionId -> { agent, disposers: [] }
  const wanted = new Set(); // 打开过画界的会话 id
  const detachTimers = new Map();
  const bindRetries = new Map(); // sessionId -> 已重试次数

  /** 兜底把工具挂到插件全局：会话补绑失败时至少还能用（诊断里会标 scopeFallback）。 */
  const enableGlobalFallback = (reason) => {
    if (state.scope === "global" && state.toolOk) return false;
    state.scope = "global";
    state.scopeFallback = String(reason || "attach-pending");
    if (prompt) {
      try {
        disposers.push(prompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: PROTOCOL }));
      } catch (err) {
        state.toolError = `section: ${(err && err.message) || err}`;
      }
    }
    if (tool) {
      try {
        disposers.push(tool.register(definition));
        state.toolOk = true;
      } catch (err) {
        state.toolError = `register: ${(err && err.message) || err}`;
      }
    }
    return true;
  };

  /** 按 id 找 agent：先 get，再从可能的列表里翻（不同宿主版本的 agents 结构不一样）。 */
  const resolveAgent = (id) => {
    if (!id) return null;
    try {
      const one = agents && typeof agents.get === "function" ? agents.get(id) : null;
      if (one && one.ctx) return one;
    } catch {
      /* get 不认识这个 id，继续翻列表 */
    }
    const pools = [];
    try {
      if (agents && typeof agents.list === "function") pools.push(agents.list());
      if (agents && typeof agents.all === "function") pools.push(agents.all());
      if (agents && agents.agents instanceof Map) pools.push(agents.agents);
      if (agents instanceof Map) pools.push(agents);
    } catch {
      /* 拿不到列表就算了 */
    }
    for (const pool of pools) {
      const items = pool instanceof Map ? [...pool.values()] : Array.isArray(pool) ? pool : [];
      for (const a of items) {
        if (!a || !a.ctx) continue;
        if (a.id === id || a.sessionId === id || a.conversationId === id) return a;
      }
    }
    return null;
  };

  const bindAgent = (agent) => {
    if (!agent || !agent.ctx || bound.has(agent.id)) return false;
    const list = [];
    try {
      if (agent.ctx.systemPrompt && typeof agent.ctx.systemPrompt.section === "function") {
        list.push(agent.ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: PROTOCOL }));
      }
    } catch (err) {
      state.toolError = `section: ${(err && err.message) || err}`;
    }
    try {
      if (definition && agent.ctx.tools && typeof agent.ctx.tools.register === "function") {
        list.push(agent.ctx.tools.register(definition));
      }
    } catch (err) {
      state.toolError = `register: ${(err && err.message) || err}`;
    }
    bound.set(agent.id, { agent, disposers: list });
    state.toolOk = list.length > 0;
    if (list.length === 0) {
      state.bindError = "agent.ctx 上没有 tools/systemPrompt 的注册口（宿主版本不同？）";
    } else {
      state.bindError = null;
    }
    return true;
  };

  const unbindAgent = (sessionId) => {
    const rec = bound.get(sessionId);
    if (!rec) return false;
    for (const d of rec.disposers.reverse()) {
      try {
        d();
      } catch {
        /* 已经失效的注册不用管 */
      }
    }
    bound.delete(sessionId);
    state.toolOk = bound.size > 0;
    return true;
  };

  /** 前端打开画界时调用：把这个会话接上画布能力。 */
  const attachSession = (sessionId, meta = {}) => {
    const id = String(sessionId || "").trim();
    if (!id) return { ok: false, error: "需要 sessionId" };
    const timer = detachTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      detachTimers.delete(id);
    }
    wanted.add(id);
    const agent = resolveAgent(id);
    const didBind = agent ? bindAgent(agent) : false;
    if (!didBind) state.bindError = `找不到会话 ${id} 的 agent（agents 服务未就绪或 id 不是 agent id）`;
    if (!didBind) {
      // 会话在 attach 之前就建好了、又拿不到 agent：定时重试，20 秒还没成再退到全局
      if (!bindRetries.has(id)) {
        bindRetries.set(id, 0);
        const tick = setInterval(() => {
          if (bound.has(id)) {
            clearInterval(tick);
            bindRetries.delete(id);
            return;
          }
          if (!wanted.has(id)) {
            clearInterval(tick);
            bindRetries.delete(id);
            return;
          }
          const n = (bindRetries.get(id) || 0) + 1;
          bindRetries.set(id, n);
          const found = resolveAgent(id);
          if (found) {
            bindAgent(found);
            clearInterval(tick);
            bindRetries.delete(id);
            return;
          }
          if (n >= 20) {
            clearInterval(tick);
            bindRetries.delete(id);
            enableGlobalFallback("attach-pending");
          }
        }, 1000);
        if (typeof tick.unref === "function") tick.unref();
      }
    }
    return {
      ok: true,
      sessionId: id,
      bound: didBind,
      pending: !didBind,
      variant: meta.variant || null,
      note: didBind
        ? "已绑定：paint_canvas 会出现在**下一轮**工具表里（运行中的 agent 不会动态拿到新工具）。这一轮如果还看不见，继续用 /canvas-api/*，或让用户再发一条消息。"
        : "还没绑定：先看 /diagnostics 的 scope.bound 与 tools.bindError，期间用 /canvas-api/* 顶一下。",
    };
  };

  /** 前端关掉画界时调用：留 15 秒宽限，切标签时不会来回解绑/重绑。 */
  const detachSession = (sessionId) => {
    const id = String(sessionId || "").trim();
    if (!id) return { ok: false, error: "需要 sessionId" };
    wanted.delete(id);
    const timer = detachTimers.get(id);
    if (timer) clearTimeout(timer);
    detachTimers.set(id, setTimeout(() => {
      detachTimers.delete(id);
      if (!wanted.has(id)) unbindAgent(id);
    }, 15000));
    return { ok: true, sessionId: id, pendingDetach: true };
  };

  try {
    if (typeof ctx.on === "function") {
      const offCreated = ctx.on("agent/created", (payload) => {
        const agent = payload && payload.agent;
        if (agent && wanted.has(agent.id)) bindAgent(agent);
      });
      if (typeof offCreated === "function") disposers.push(offCreated);
      const offDisposed = ctx.on("agent/disposed", (payload) => {
        const agent = payload && payload.agent;
        if (agent) unbindAgent(agent.id);
      });
      if (typeof offDisposed === "function") disposers.push(offDisposed);
    }
  } catch (err) {
    state.toolError = `events: ${(err && err.message) || err}`;
  }

  // ---- 路由 -------------------------------------------------------------
  const mount = () => {
    if (!webServer) {
      state.routeError = "webServer 不可用";
      return;
    }
    try {
      state.origin = webServer.getOrigin();
    } catch (err) {
      state.routeError = `getOrigin 失败: ${(err && err.message) || err}`;
      return;
    }
    // 端口每个进程都可能变（59311 → 54578 这种）：把端点写进数据目录，
    // 外部脚本读 endpoint.json 就行，不用再去猜端口。
    try {
      const info = {
        ok: true,
        api: 3,
        plugin: name,
        version: readLocalVersion(),
        origin: state.origin,
        port: Number((String(state.origin).match(/:(\d+)/) || [])[1] || 0),
        pid: process.pid,
        dataDir: dir,
        updatedAt: Date.now(),
      };
      state.endpoint = info;
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "endpoint.json"), JSON.stringify(info, null, 2), "utf8");
    } catch {
      /* 写不了就只留在内存里，诊断还能看到 */
    }
    try {
      const dispose = webServer.register({
        kind: "prefix",
        path: "/canvas-api",
        handler: async (req, res) => {
          const url = new URL(req.url, "http://127.0.0.1");
          const route = url.pathname.replace(/^\/canvas-api/, "") || "/";
          // 别的窗口/进程刚画过就把内存换成磁盘上更新的那份（否则会拿旧文档覆盖新画）
          docs.syncFromDisk();

          if (route === "/attach" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              json(res, 200, { ok: true, ...attachSession(body.sessionId, body), scope: state.scope });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          if (route === "/detach" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              json(res, 200, { ok: true, ...detachSession(body.sessionId) });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }

          // 端点：脚本先问这里（或者直接读 <数据目录>/endpoint.json），别去猜端口
          if (route === "/endpoint" && req.method === "GET") {
            json(res, 200, { ok: true, ...(state.endpoint || { origin: state.origin, dataDir: dir }) });
            return;
          }
          if (route === "/diagnostics" && req.method === "GET") {
            json(res, 200, {
              ok: true,
              api: 3,
              plugin: "@xenra/dsh-draworld",
              brushes: BRUSH_IDS.length,
              tools: { service: Boolean(tool), ok: state.toolOk, error: state.toolError, bindError: state.bindError },
              hint: state.toolOk
                ? "paint_canvas 已全局注册，任何会话都能直接调。"
                : (!tool
                  ? "tools 服务还没注入（插件可能刚加载，等 1~2 秒再读一次）。"
                  : (state.scope === "session"
                    ? "工具按会话绑定，但没有任何会话 attach 过画界面板，所以 paint_canvas 不可见。要么先在右栏打开「画界」，要么把插件配置改成 toolScope: \"global\"。"
                    : "tools 服务在，但 register() 没成功，看 error 字段。")),
              services: state.services,
              scope: { mode: state.scope, fallback: state.scopeFallback, attached: [...wanted], bound: [...bound.keys()], retries: [...bindRetries.entries()] },
              routes: { error: state.routeError, origin: state.origin },
              endpoint: state.endpoint,
              timeouts: { light: PIXEL_TIMEOUT_MS, heavy: HEAVY_TIMEOUT_MS },
              doc: {
                dir,
                revision: docs.revision,
                strokes: docs.summary().strokes,
                layers: docs.doc.layers.length,
              },
              preview: existsSync(docs.preview) ? docs.preview : null,
              previewAlpha: existsSync(docs.previewAlpha) ? docs.previewAlpha : null,
              jobs: { ...jobStats, pending: jobs.size, panel: panelLive() ? "live" : "absent", headlessAuto: config.headless !== false },
              update: state.update,
            });
            return;
          }

          // 前端来取像素任务（裁切/取色/差分/主色），算完 POST 回 /job
          if (route === "/jobs" && req.method === "GET") {
            state.panelAt = Date.now();
            json(res, 200, { ok: true, revision: docs.revision, jobs: pendingJobs() });
            return;
          }
          if (route === "/job" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              const known = settleJob(body.id, body.result || body);
              json(res, known ? 200 : 404, { ok: known, error: known ? undefined : "没有这个任务（可能已经超时）" });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          // 主动查一次新版本（界面上点「检查更新」走这里）；body 里 apply:true 就直接更新
          if (route === "/update" && (req.method === "GET" || req.method === "POST")) {
            try {
              const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
              if (req.method === "POST" && body.apply) {
                const applied = await applyUpdate();
                json(res, 200, { ok: true, local: currentLocalVersion(), ...state.update, apply: applied });
                return;
              }
              const force = url.searchParams.get("force") === "1" || req.method === "POST";
              const result = force ? await checkUpdate() : state.update;
              json(res, 200, { ok: true, local: currentLocalVersion(), ...result });
            } catch (err) {
              json(res, 500, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          // 关层自检：逐层隐藏 diff + 06 覆盖率，结果给面板/工具
          if (route === "/check" && req.method === "GET") {
            try {
              const result = await checkLayers();
              json(res, 200, result);
            } catch (err) {
              json(res, 500, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          // 绕过工具层直接跑宿主像素引擎（工具这一轮还没挂上时用；返回结果，不落画布）。
          // POST {kind:"copy", params:{style:"paint", ...}} / {kind:"posterize", ...}
          if (route === "/pixel" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              const kind = String(body.kind || "").trim();
              if (!HEADLESS_KINDS.has(kind)) {
                json(res, 400, { ok: false, error: `不支持的像素任务：${kind || "(空)"}（可用：${[...HEADLESS_KINDS].join(" / ")}）` });
                return;
              }
              const out = await runHeadlessPixel(kind, body.params || body.args || {});
              json(res, 200, { ok: Boolean(out && out.ok), ...(out || {}) });
            } catch (err) {
              json(res, 500, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          if (route === "/doc" && req.method === "GET") {
            json(res, 200, {
              ok: true,
              api: 3,
              brushes: BRUSH_IDS.length,
              revision: docs.revision,
              doc: { ...docs.doc, revision: docs.revision },
              update: state.update,
              painting: state.painting,
              version: currentLocalVersion(),
              pixelJobs: jobs.size,
            });
            return;
          }
          if (route === "/summary" && req.method === "GET") {
            // brushes 让前端能认出「宿主还是旧进程、笔刷没生效」这件事故（客户端刷新不换宿主）
            json(res, 200, { ok: true, ...docs.summary(), brushes: BRUSH_IDS.length, api: 3 });
            return;
          }
          // 设置页读的画布参数：尺寸、背景、缓存目录、保存目录
          if (route === "/config" && req.method === "GET") {
            json(res, 200, {
              ok: true,
              width: docs.doc.width,
              height: docs.doc.height,
              background: docs.doc.background,
              revision: docs.revision,
              cacheDir: dir,
              saveDir: paths.saveDir(),
              rootDir,
              followSaveDir: paths.values.saveDir === null,
              headless: config.headless !== false,
              defaults: {
                width: DEFAULT_DOC.width,
                height: DEFAULT_DOC.height,
                background: DEFAULT_DOC.background,
                cacheDir: paths.defaults().cacheDir,
                saveDir: paths.defaults().saveDir,
              },
            });
            return;
          }
          if (route === "/config" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              if (body.headless !== undefined) {
                config.headless = body.headless === true || body.headless === 1 || body.headless === "1" || body.headless === "true";
              }
              const moved = paths.set({ cacheDir: body.cacheDir, saveDir: body.saveDir });
              if (moved.cacheDir !== undefined) {
                docs.relocate(moved.cacheDir);
                dir = docs.dir;
              }
              const changed = docs.configure(body);
              json(res, 200, {
                ok: true,
                changed,
                relocated: moved.cacheDir !== undefined,
                width: docs.doc.width,
                height: docs.doc.height,
                background: docs.doc.background,
                revision: docs.revision,
                cacheDir: dir,
                saveDir: paths.saveDir(),
              });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          // 把最近一次渲染另存到保存目录（可以要透明底那份）
          // 工程文件：.dwor.json，图片以 base64 内嵌，拷到别的机器也能打开。
          if (route === "/project" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              if (body.op === "save") {
                const now = new Date();
                const pad = (n) => String(n).padStart(2, "0");
                const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
                const saveDir = body.dir ? path.resolve(String(body.dir)) : paths.saveDir();
                mkdirSync(saveDir, { recursive: true });
                const stem = String(body.name || "画界工程").replace(/[\\/:*?"<>|\r\n]/g, "").trim().slice(0, 60) || "画界工程";
                const file = path.join(saveDir, `${stem}-${stamp}.dwor.json`);
                const doc = JSON.parse(JSON.stringify(docs.doc));
                let embedded = 0;
                for (const layer of doc.layers || []) {
                  if (!layer.image || !layer.image.file) continue;
                  const src = path.resolve(dir, String(layer.image.file).replace(/^[/\\]+/, ""));
                  if (!existsSync(src)) continue;
                  layer.image.data = `data:image/png;base64,${readFileSync(src).toString("base64")}`;
                  embedded += 1;
                }
                writeFileSync(file, JSON.stringify({ kind: "draworld-project", version: 1, savedAt: now.toISOString(), doc }, null, 1));
                json(res, 200, { ok: true, path: file, saveDir, layers: (doc.layers || []).length, embedded });
                return;
              }
              if (body.op === "open") {
                const file = path.resolve(String(body.path || "").trim());
                if (!file || !existsSync(file)) throw new Error(`找不到工程文件：${file || "(空)"}`);
                const parsed = JSON.parse(readFileSync(file, "utf8"));
                const doc = parsed && parsed.doc ? parsed.doc : parsed;
                if (!doc || (!Array.isArray(doc.layers) && !Array.isArray(doc.strokes))) throw new Error("这不是画界的工程文件");
                mkdirSync(docs.imagesDir, { recursive: true });
                for (const layer of doc.layers || []) {
                  if (!layer.image || !layer.image.data) continue;
                  const m = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(String(layer.image.data));
                  if (m) {
                    const buffer = Buffer.from(m[1], "base64");
                    const info = probeImage(buffer);
                    const base = path.basename(String(layer.image.file || `${layer.id}.png`));
                    writeFileSync(path.join(docs.imagesDir, base), buffer);
                    layer.image.file = `images/${base}`;
                    if (info) {
                      layer.image.w = layer.image.w || info.width;
                      layer.image.h = layer.image.h || info.height;
                    }
                  }
                  delete layer.image.data;
                }
                docs.replaceDoc(doc);
                json(res, 200, {
                  ok: true,
                  path: file,
                  revision: docs.revision,
                  width: docs.doc.width,
                  height: docs.doc.height,
                  layers: (docs.doc.layers || []).length,
                  strokes: (docs.doc.layers || []).reduce((a, l) => a + (l.strokes || []).length, 0),
                });
                return;
              }
              json(res, 400, { ok: false, error: "op 只支持 save / open" });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          // 存图：前端把当前文档渲染成 PNG dataURL 传过来，直接落盘。
          // 和 /export 的区别是不依赖 preview.png（那张要等前端回传一帧，时序上会落后一拍）。
          if (route === "/save-image" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              const m = /^data:image\/(?:png|jpeg);base64,(.+)$/.exec(String(body.dataUrl || ""));
              if (!m) {
                json(res, 400, { ok: false, error: "需要 PNG 的 dataURL（data:image/png;base64,...）" });
                return;
              }
              const now = new Date();
              const pad = (n) => String(n).padStart(2, "0");
              const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
              const saveDir = body.dir ? path.resolve(String(body.dir)) : paths.saveDir();
              mkdirSync(saveDir, { recursive: true });
              const stem = String(body.name || "画界").replace(/[\\/:*?"<>|\r\n]/g, "").trim().slice(0, 60) || "画界";
              const file = path.join(saveDir, body.overwrite === true ? `${stem}.png` : `${stem}-${stamp}.png`);
              writeFileSync(file, Buffer.from(m[1], "base64"));
              json(res, 200, { ok: true, path: file, saveDir });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          if (route === "/export" && req.method === "POST") {
            try {
              let transparent = false;
              try {
                const body = JSON.parse((await readBody(req)) || "{}");
                transparent = body.transparent === true;
              } catch {
                /* 空 body 就按带背景导出 */
              }
              const source = transparent ? docs.previewAlpha : docs.preview;
              if (!existsSync(source)) {
                json(res, 400, {
                  ok: false,
                  error: transparent
                    ? "还没有透明底的渲染结果：在右栏打开「画界」等一下渲染回传"
                    : "还没有渲染结果：先在右栏打开「画界」画一笔，渲染后会自动回传",
                });
                return;
              }
              const now = new Date();
              const pad = (n) => String(n).padStart(2, "0");
              const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
              const saveDir = paths.saveDir();
              mkdirSync(saveDir, { recursive: true });
              const target = path.join(saveDir, `画界-${stamp}${transparent ? "-alpha" : ""}.png`);
              copyFileSync(source, target);
              json(res, 200, { ok: true, path: target, saveDir, transparent });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          if (route === "/stroke" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              const strokes = Array.isArray(body.strokes) ? body.strokes : [body];
              const normalized = strokes.map((s) => ({
                color: typeof s.color === "string" ? s.color : "#111111",
                size: Math.max(1, Math.min(400, Number(s.size) || 8)),
                opacity: s.opacity === undefined ? 1 : Math.max(0.02, Math.min(1, Number(s.opacity))),
                mode: s.mode === "eraser" ? "eraser" : (s.mode === "fill" ? "fill" : "brush"),
                brush: s.brush,
                taper: s.taper === true,
                minSize: s.minSize,
                points: normalizePoints(s.points, docs.doc.width, docs.doc.height),
                holes: Array.isArray(s.holes) && s.holes.length
                  ? s.holes.map((hole) => normalizePoints(hole, docs.doc.width, docs.doc.height))
                  : undefined,
              }));
              const layer = docs.append(normalized, body.layer);
              json(res, 200, {
                ok: true,
                revision: docs.revision,
                added: normalized.length,
                layer: { id: layer.id, name: layer.name },
              });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          if (route === "/op" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              let result = null;
              if (body.op === "clear") {
                docs.clear(body.layer);
              } else if (body.op === "undo") {
                result = docs.undo(Math.max(1, Math.round(Number(body.count) || 1)));
              } else if (body.op === "redo") {
                result = docs.redo(Math.max(1, Math.round(Number(body.count) || 1)));
              } else if (body.op === "layer.add") {
                result = docs.addLayer(body.name, body);
              } else if (body.op === "layer.set") {
                result = docs.updateLayer(body.id, body.patch || body);
              } else if (body.op === "layer.group") {
                result = docs.updateGroup(body.groupId || body.id, {
                  visible: body.visible,
                  opacity: body.opacity,
                  name: body.name,
                  collapsed: body.collapsed,
                  locked: body.locked,
                  color: body.color,
                });
              } else if (body.op === "group.add") {
                result = docs.addGroup(body);
              } else if (body.op === "group.remove") {
                result = docs.removeGroup(body.groupId || body.id, { force: body.force === true });
              } else if (body.op === "group.move") {
                result = docs.moveGroup(body.groupId || body.id, body.offset === undefined ? 1 : body.offset);
              } else if (body.op === "group.moveLayer") {
                result = docs.moveLayerToGroup(body.layer || body.layerId, body.groupId, body.index);
              } else if (body.op === "layer.move") {
                result = docs.moveLayer(body.layer || body.id, body.offset);
              } else if (body.op === "layer.remove") {
                result = docs.removeLayer(body.id);
              } else if (body.op === "layer.transform") {
                // 矢量变换：前端「变换」按钮和选区位移都走这条
                result = docs.transformLayer(body.layer || body.id, {
                  dx: body.dx,
                  dy: body.dy,
                  scale: body.scale,
                  scaleY: body.scaleY,
                  rotate: body.rotate,
                  flipX: body.flipX === true,
                  flipY: body.flipY === true,
                  pivot: body.pivot,
                });
              } else if (body.op === "select") {
                // 选区只影响之后落笔（append 里按选区裁点），不毁已有内容
                if (body.clear === true || (!body.rect && !Array.isArray(body.points))) {
                  result = docs.setSelection(null);
                } else if (body.rect && typeof body.rect === "object") {
                  const W = docs.doc.width;
                  const H = docs.doc.height;
                  const x = Math.max(0, Math.min(W - 1, Math.round(Number(body.rect.x) || 0)));
                  const y = Math.max(0, Math.min(H - 1, Math.round(Number(body.rect.y) || 0)));
                  const w = Math.max(1, Math.min(W - x, Math.round(Number(body.rect.w) || 0)));
                  const h = Math.max(1, Math.min(H - y, Math.round(Number(body.rect.h) || 0)));
                  result = docs.setSelection({ type: "rect", rect: { x, y, w, h } });
                } else {
                  const points = body.points
                    .map((p) => [Math.round(Number(p[0])), Math.round(Number(p[1]))])
                    .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
                  result = points.length >= 3 ? docs.setSelection({ type: "lasso", points }) : docs.setSelection(null);
                }
              } else if (body.op === "replicate") {
                // 不经过模型、但写进**当前这块画布**的复刻入口。
                // 和 CLI 的区别：CLI 起临时目录跑完吐 PNG（离线），这里落到用户眼前的文档里，
                // 人和模型之后都能继续改、继续撤销。
                if (!definition || typeof definition.execute !== "function") {
                  json(res, 503, { ok: false, error: "paint_canvas 还没注册好，稍等一秒再试" });
                  return;
                }
                result = await definition.execute({
                  action: "replicate",
                  path: body.path,
                  style: body.style,
                  maxStrokes: body.maxStrokes,
                  paintStep: body.paintStep,
                  target: body.target,
                  maxRounds: body.maxRounds,
                  rect: body.rect,
                  autoCheck: body.autoCheck,
                  autoFix: body.autoFix,
                });
              } else {
                json(res, 400, { ok: false, error: `未知操作: ${body.op}` });
                return;
              }
              json(res, 200, { ok: true, revision: docs.revision, result });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          // 图片层素材：前端按 doc.json 里的 file 取原图，二进制直出
          if (route.startsWith("/image/") && req.method === "GET") {
            try {
              const rel = decodeURIComponent(route.slice("/image/".length));
              const safe = path.normalize(rel).replace(/^[/\\]+/, "");
              if (safe.includes("..") || path.isAbsolute(safe)) throw new Error("非法路径");
              const file = path.join(dir, safe);
              if (!existsSync(file)) {
                json(res, 404, { ok: false, error: `没有这张图：${safe}` });
                return;
              }
              const buf = readFileSync(file);
              res.writeHead(200, {
                "Content-Type": mimeOf(file),
                "Cache-Control": "no-store",
                "Content-Length": buf.length,
              });
              res.end(buf);
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }

          // 新开一幅：先把当前渲染存成 PNG（可选），再重置画布；给图片就用图片尺寸建画布
          if (route === "/new" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              let savedPath = null;
              if (body.save === true) {
                if (!existsSync(docs.preview)) {
                  json(res, 400, {
                    ok: false,
                    error: "当前这幅还没有渲染结果，没法保存：先在界面里打开画界等一帧回传",
                  });
                  return;
                }
                const now = new Date();
                const pad = (n) => String(n).padStart(2, "0");
                const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
                const saveDir = paths.saveDir();
                mkdirSync(saveDir, { recursive: true });
                savedPath = path.join(saveDir, `画界-${stamp}.png`);
                copyFileSync(docs.preview, savedPath);
              }
              let buffer = null;
              if (typeof body.path === "string" && body.path.trim()) {
                const file = path.resolve(body.path.trim());
                if (!existsSync(file)) throw new Error(`找不到文件：${file}`);
                buffer = readFileSync(file);
              } else if (typeof body.dataUrl === "string") {
                const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(body.dataUrl);
                if (!m) throw new Error("需要图片 dataURL");
                buffer = Buffer.from(m[1], "base64");
              }
              let info = null;
              if (buffer) {
                info = probeImage(buffer);
                if (!info) throw new Error("只认 PNG / JPEG / WebP / GIF");
              }
              const width = info ? Math.max(16, Math.min(4096, info.width)) : body.width;
              const height = info ? Math.max(16, Math.min(4096, info.height)) : body.height;
              docs.reset({ width, height, background: body.background });
              let picture = null;
              if (buffer) {
                const imp = docs.importImage({ buffer, name: body.name || "图片 1", fit: "contain" });
                // 空白那层改名成「绘画」并设为当前层，省掉一张空层
                const top = docs.layer("图层 1") || docs.addLayer("绘画");
                docs.updateLayer(top.id, { name: "绘画", active: true });
                picture = { imageLayer: imp.layer.name, drawLayer: "绘画" };
              }
              json(res, 200, {
                ok: true,
                revision: docs.revision,
                savedPath,
                width: docs.doc.width,
                height: docs.doc.height,
                background: docs.doc.background,
                picture,
                ...docs.summary(),
              });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }

          // 导入图片作为最底层（图层 1）：可以给 path，也可以给 dataUrl（前端选文件走这条）
          if (route === "/import" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              let buffer = null;
              if (typeof body.path === "string" && body.path.trim()) {
                const file = path.resolve(body.path.trim());
                if (!existsSync(file)) throw new Error(`找不到文件：${file}`);
                buffer = readFileSync(file);
              } else if (typeof body.dataUrl === "string") {
                const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(body.dataUrl);
                if (!m) throw new Error("需要图片 dataURL");
                buffer = Buffer.from(m[1], "base64");
              }
              if (!buffer) throw new Error("要么给 path（本机绝对路径），要么给 dataUrl");
              const fallbackName = typeof body.path === "string" && body.path.trim()
                ? path.basename(body.path, path.extname(body.path))
                : "";
              const result = docs.importImage({
                buffer,
                name: body.name || fallbackName,
                fit: body.fit,
                opacity: body.opacity,
              });
              json(res, 200, {
                ok: true,
                revision: docs.revision,
                layer: { id: result.layer.id, name: result.layer.name, opacity: result.layer.opacity },
                image: result.image,
                width: docs.doc.width,
                height: docs.doc.height,
              });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }

          // 前端把渲染结果回传：不用截屏、不依赖任何外部窗口
          if (route === "/preview" && req.method === "POST") {
            try {
              const body = JSON.parse((await readBody(req)) || "{}");
              const m = /^data:image\/png;base64,(.+)$/.exec(body.dataUrl || "");
              if (!m) {
                json(res, 400, { ok: false, error: "需要 PNG dataURL" });
                return;
              }
              mkdirSync(dir, { recursive: true });
              writeFileSync(docs.preview, Buffer.from(m[1], "base64"));
              // 透明底那份可选：同一帧渲染两遍，省一次往返
              const alpha = /^data:image\/png;base64,(.+)$/.exec(body.alphaDataUrl || "");
              let alphaPath = null;
              if (alpha) {
                writeFileSync(docs.previewAlpha, Buffer.from(alpha[1], "base64"));
                alphaPath = docs.previewAlpha;
              }
              json(res, 200, { ok: true, path: docs.preview, alphaPath });
            } catch (err) {
              json(res, 400, { ok: false, error: String((err && err.message) || err) });
            }
            return;
          }
          json(res, 404, { ok: false, error: "no such canvas route" });
        },
      });
      if (typeof dispose === "function") disposers.push(dispose);
    } catch (err) {
      state.routeError = `注册 canvas-api 失败: ${(err && err.message) || err}`;
    }
  };

  // ---- 工具 -------------------------------------------------------------
  definition = {
    name: "paint_canvas",
    description:
      "在 DSH 界面里的真画布上作画。画布由分层数据构成（每层是带压感的点序列，或一张导入的图片），用户可以同时在同一块画布上画。" +
      "action=doc 看画布摘要；draw 提交一笔（layer 指定图层，不存在会自动建；shape 可画直线/矩形/椭圆，batches 一次多笔）；" +
      "view 取最新渲染结果（rect 裁切、zoom 放大、layer 只看单层，并给每层的包围盒与覆盖率）；" +
      "ref 把参考图（或它的一块裁切）导出成 PNG，用 read_image 直接看；pick 读某点的颜色/透明度；" +
      "compare 出「当前画面 vs 参考图」的差分图和数值；palette 提参考图主色；" +
      "copy 按阈值描线复刻（线稿/平涂/两者）；posterize 把彩图按色阶分区复刻成可编辑色块（可顺带描边界线稿），彩稿用这个而不是 copy；" +
      "snapshot / restore 整幅存档与回退；undo / redo 撤销重做；clear 清空（给 layer 只清那层）；" +
      "layer 增删改图层（name/visible/layerOpacity/blend/locked）；" +
      "import 把本机图片导入成最底下的图片层（path 或 dataUrl）；canvas 改画布尺寸和背景；" +
      "export 把当前渲染另存成 PNG（面板没开时宿主自己光栅化，不依赖前端回传）。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["doc", "check", "copy", "replicate", "posterize", "fix", "fill", "draw", "view", "ref", "trace", "pick", "compare", "palette", "select", "snapshot", "restore", "undo", "redo", "clear", "layer", "group", "import", "canvas", "export", "new"],
          description: "要执行的动作。**复刻一张图只用 replicate**（给 path 就全自动：建画布→导入参考层→判型→跑管线→自检→diff，一条命令出成品）。new 是另起一幅；group 管图层组。",
        },
        points: {
          type: "array",
          description: "draw: 画布像素控制点 [[x,y],[x,y,pressure0to1],…]，给稀疏控制点即可（3~8 个）；shape 模式下只取首尾两点作为起止。",
          items: { type: "array", items: { type: "number" } },
        },
        shape: {
          type: "string",
          enum: ["line", "rect", "ellipse"],
          description: "draw: 画直线/矩形/椭圆，points 只给两个对角点即可。",
        },
        color: { type: "string", description: "draw: 颜色，#rrggbb，默认 #111111。" },
        size: { type: "number", description: "draw: 笔宽（画布像素），默认 8。压感会在此基础上缩放。" },
        opacity: { type: "number", description: "draw: 这一笔的不透明度 0.02..1，默认 1。" },
        brush: {
          type: "string",
          enum: BRUSH_IDS,
          description:
            "draw: 笔刷 id，照画世界Pro 的画笔库分八类："
            + "常规 round 圆头 / hard 硬边圆 / softround 软边圆 / ballpoint 圆珠笔 / marker 马克笔 / flat 平头；"
            + "勾线 liner 勾线笔 / gpen G笔 / ink 墨水笔 / outline 描边笔 / willow 柳叶笔；"
            + "铅笔素描 pencil 铅笔 / sketch 素描铅笔 / charcoal 炭笔 / charcoalStick 炭条 / chalk 粉笔；"
            + "水彩 watercolor 水彩笔 / wash 铺色 / wetedge 湿边 / blender 晕染；"
            + "水墨 inkbrush 水墨毛笔 / hairbrush 尖锋毛笔 / drybrush 干笔；"
            + "油画 oil 油画笔 / impasto 厚涂 / palette 刮刀；"
            + "喷枪 airbrush 软喷枪 / airhard 硬喷枪 / airnoise 噪点喷枪；"
            + "特效 halftone 漫画网点 / glow 光效 / sparkle 粒子。默认 round。",
        },
        taper: { type: "boolean", description: "draw: 起收笔渐细（手绘感），默认 false。" },
        widths: {
          type: "boolean",
          description: "trace: 回一份 pathsWidth（每个点带第 3 个压力值），配合 size=sizeHint、minSize=0 让笔迹按原图局部线宽变粗变细。",
        },
        sizeHint: { type: "number", description: "trace widths=true 时返回的建议笔刷 size（≈ 原图 p90 线宽）。" },
        minSize: {
          type: "number",
          description: "draw: 最小笔宽占 size 的比例 0..1，默认 0.3；压力最轻时也不会细成一条线。",
        },
        eraser: { type: "boolean", description: "draw: 用橡皮（在图层上擦成透明，露出下层）。" },
        layer: {
          type: "string",
          description: "draw / clear / layer: 图层 id 或名字，比如「线稿」「上色」。不填就是当前图层。",
        },
        layerOp: {
          type: "string",
          enum: ["list", "add", "select", "set", "remove", "group"],
          description: "layer: list 列图层（默认）；add 新建；select 设为当前；set 改属性；remove 删掉；group 改组（配合 groupId/visible/layerOpacity/name）。",
        },
        name: {
          type: "string",
          description: "layer.add：新层名字；layer.set：改名；import：图片层名字（默认「图片 1」）。",
        },
        visible: { type: "boolean", description: "layer.set：这层显不显示。" },
        layerOpacity: {
          type: "number",
          description: "layer.set / import：图层不透明度 0..1（1 不透明，0.3 很淡）。",
        },
        blend: {
          type: "string",
          enum: BLEND_MODES,
          description: "layer.set / layer.add：混合模式 normal / multiply / screen / overlay / soft-light / linear-dodge。按 role 有默认值（shadow1/2、line=multiply、highlight=screen）。",
        },
        role: {
          type: "string",
          enum: ROLES,
          description: "layer.add / set：图层语义（v3 图层栈）。决定插入高度与默认混合模式；不填按层名猜。",
        },
        groupId: { type: "string", description: "layer.add / set：归到哪个组（g_ref/g_sketch/g_lineart/g_color/g_final），不填按 role。" },
        clipTo: { type: "string", description: "layer.set：剪贴到哪个层 id（显式 id，跨组也成立）；渲染时用目标层 alpha 做掩码。" },
        lockAlpha: { type: "boolean", description: "layer.set：锁定透明像素（落笔不超出本层已有 alpha；追加笔迹时按基线裁剪）。" },
        hue: { type: "number", description: "layer.set：该层色相偏移 -180~180 度，只影响这一层。" },
        grade: { type: "object", additionalProperties: true, description: "layer.set（role=grade）：调色参数 {brightness -1..1, contrast 0..3, saturation 0..3, hue -180..180}。" },
        collapsed: { type: "boolean", description: "layer group：组是否折叠显示。" },
        groupOp: {
          type: "string",
          enum: ["list", "add", "set", "remove", "move", "moveLayer"],
          description: "group: list 列组（默认）；add 新建组；set 改组属性；remove 删组；move 组上移/下移；moveLayer 把层移进组（配 layer + groupId + index）。",
        },
        kind: {
          type: "string",
          description: "group.add：组类型 ref/sketch/lineart/color/final 之一，留空就是自定义组。",
        },
        index: {
          type: "number",
          description: "group.moveLayer / layer.add：组内第几位，0 是组内最底。",
        },
        offset: {
          type: "number",
          description: "group.move：+1 上移（更靠面）、-1 下移（更靠底）。",
        },
        force: {
          type: "boolean",
          description: "group.remove：组里还有层时，先把层并到相邻组再删。",
        },
        after: {
          type: "string",
          description: "group.add：插到这个组之后；不填就压最顶。",
        },
        path: {
          type: "string",
          description: "import: 本机图片的绝对路径（PNG/JPEG/WebP/GIF）。replicate: 参考图绝对路径——给了就按它建画布、导入、判型、一路画完。",
        },
        autoCheck: {
          type: "boolean",
          description: "replicate: 画完自动跑一次关层自检（默认 true）；嫌慢给 false。",
        },
        autoFix: {
          type: "boolean",
          description: "replicate: 线稿/平涂覆盖率低于 92% 时自动 fix 补漏（默认 false）。",
        },
        dataUrl: { type: "string", description: "import: 图片 dataURL，和 path 二选一。" },
        width: { type: "number", description: "canvas: 新宽度 16~4096。" },
        height: { type: "number", description: "canvas: 新高度 16~4096。" },
        background: { type: "string", description: "canvas: 背景色 #rrggbb。" },
        transparent: { type: "boolean", description: "export: 导出透明底那份（PNG/PNG 序列；PSD 合成层放白底）。" },
        includeRef: { type: "boolean", description: "export: 默认不导出参考图/图片层（那是作画对照，不是作品）。需要连参考图一起导（做对比图）就传 true。" },
        format: { type: "string", description: "export: png（默认）/ svg（分层矢量）/ pngs（逐层 PNG 序列）/ all。psd 仅显式兼容、不验证也不含在 all 里。" },
        formats: { type: "array", items: { type: "string" }, description: "export: 一次导出多种，如 [\"png\",\"svg\",\"psd\"]。" },
        outDir: { type: "string", description: "export: pngs 的输出目录；path 在单格式时也可直接当目录。" },
        save: {
          type: "boolean",
          description: "new: 先把当前这幅保存成 PNG（落到保存路径），再重置画布。",
        },
        count: { type: "number", description: "undo / redo: 处理几笔，默认 1。" },
        rect: {
          type: "array",
          description: "view / ref / pick / compare / palette: 关注的区域 [x,y,w,h]（画布像素）。不给就是整幅；复刻时用它能贴脸看五官、转角、衣褶。",
          items: { type: "number" },
        },
        zoom: {
          type: "number",
          description: "view / ref: 裁切后放大到多少倍（1=原像素，2=看见像素块），默认 1，上限 8。配合 rect 用。",
        },
        batches: {
          type: "array",
          description: "draw: 一次提交多笔 [[{points,color,size,brush,…},…]]，省往返；每笔字段和单笔 draw 一样。",
          items: { type: "object", additionalProperties: true },
        },
        mirror: {
          type: "string",
          enum: ["x", "y"],
          description: "draw: 同时镜像画一笔，x=左右对称、y=上下对称（复刻人像/建筑用）。",
        },
        x: { type: "number", description: "pick: 要读颜色的点 x（画布像素）。" },
        y: { type: "number", description: "pick: 要读颜色的点 y（画布像素）。" },
        on: {
          type: "string",
          enum: ["ref", "canvas"],
          description: "pick / compare / palette: 读参考图（默认，第一个图片层）还是读当前画面。",
        },
        threshold: {
          type: "number",
          description: "trace: 墨迹阈值 0~1（越大越只抓深色），默认 0.45。照片类参考图给 0.3~0.5。",
        },
        tolerance: {
          type: "number",
          description: "trace: 折线简化容差（像素），默认 2.5。大一点更概括，小一点更贴边。",
        },
        minLength: { type: "number", description: "trace: 丢掉的短线段长度下限（像素），默认 12（copy 默认 16），用来滤掉噪点。" },
        maxLines: { type: "number", description: "trace / posterize: 最多返回几条折线，trace 默认 80，posterize 描边界时默认 1600。" },
        minArea: {
          type: "number",
          description: "posterize: 小于多少像素的色块丢掉，默认画布面积/4000（1080×1440 约 389）。小一点细节多但笔迹暴增。",
        },
        maxFills: { type: "number", description: "posterize: 最多铺几块色，默认 3000。" },
        lines: {
          type: "boolean",
          description: "posterize: 顺手把色块之间的边界描成线稿层（默认 false，只要色块）。",
        },
        placement: {
          type: "string",
          enum: ["contain", "cover", "stretch"],
          description: "import: 落位方式，默认 contain（整张居中放进画布）。",
        },
        smooth: {
          type: "number",
          description: "trace / copy: 描线后磨圆几遍 0~3，默认 trace 1、copy 2。觉得线还是抖就给 3；要贴原图硬边就给 0。",
        },
        fit: {
          type: "boolean",
          description: "trace / copy: 用三次贝塞尔拟合折线（copy 默认 true，trace 默认 false）。长弧会一条曲线走完，比磨圆更像手画的。",
        },
        fitStep: { type: "number", description: "trace / copy: 拟合后采样间距（像素），默认 3。小一点更贴原线，点也更多。" },
        style: {
          type: "string",
          enum: ["auto", "lineart", "flat", "anime", "paint"],
          description: "copy: 复刻风格。lineart 只出线稿；flat 只出区域色块；anime 出线稿+色块（copy 的默认值）；paint 走**闭环四阶段**，产出 15 层内容层——草稿 / 色稿-头发/上装/下装/道具/手/面部阴影/脸 / 成稿-大关系/中间调/暗部/收形/高光/结构暗脊 / 线稿，role 自动排 z 序与 blend；只在宿主侧算，有面板也一样。给了 paintStages 才退回旧五步管线。**注意 `auto` 只在 `replicate` 里真的做判型**（白底线稿→lineart、平涂→flat、其余→paint）；`copy` 的 `auto` 等同不传，走 anime。",
        },
        paintStep: { type: "number", description: "copy style=paint: 取样与笔距的基准（像素），默认 10。越小笔触越密，但塑形/过渡层会多。" },
        maxStrokes: { type: "number", description: "copy style=paint: 总笔数上限，默认 8000。按一级暗部/二级暗部/线稿/高光/闭塞/铺光/纹理/镭射/氛围等权重分，改大就是真变多。" },
        paintStages: { type: "string", description: "copy style=paint: 走**旧五步管线**才用。给了它就不走闭环四阶段，只跑其中几步，逗号分隔 base,block,blend,edge,accent,sketch,lineColor,occlusion,lightblock,texture,iridescent,atmosphere,grade。闭环是默认路径，想看单层用 action=view layer=..." },
        paintColors: { type: "number", description: "copy style=paint: 色稿并成几档大色，默认 16（3~32）。中间调多给几档，脸/手/腰带才不会被并掉；给到 24 时颜色更准但边缘召回会掉。" },
        paintBlocks: { type: "number", description: "copy style=paint: 色稿初始块数，默认 220。不足覆盖率会按面积自动补，最多到 `paintBlocks × 8`（默认 1760，硬上限 4000）；整块落在白背景上的色块会被剔除。" },
        paintBaseMinArea: { type: "number", description: "copy style=paint: 色稿最小色块像素，默认 `min(24, 画布面积/40000)`（1080×1440 会被钳到 24）；脸、手、腰带纹样这些中小色块要留下来。" },
        paintEdgeMinLength: { type: "number", description: "copy style=paint: 收边用色阶边界折线的最短长度，默认 24。" },
        paintEdgeMaxLines: { type: "number", description: "copy style=paint: 收边最多取几条色阶边界折线，默认 1800。" },
        paintPasses: { type: "number", description: "旧参数，已被 paintStages 取代：1 等价于 paintStages=\"base,block\"；保留兼容。" },
        paintMinLum: { type: "number", description: "copy style=paint: 亮度达到这个值就当白底，默认 246。浅色衣袍调低一点（236）。" },
        lineart: { type: "boolean", description: "旧参数，paint 的「收边」已经是独立一层，不再额外叠线稿；保留兼容。" },
        colors: { type: "number", description: "copy / posterize / palette: 主色档数（copy 2~12 默认 6；posterize 2~32 默认 8）。彩稿要火、金、肤这些颜色都出来，给 10~12。" },
        minFill: { type: "number", description: "copy: 小于多少像素的闭合区域不填色，默认 320。" },
        target: { type: "number", description: "fix: 目标覆盖率百分比，默认 90；replicate: 收敛目标（0.95 或 95），会自动加笔数/缩 step 重跑到达标。" },
        maxRounds: { type: "number", description: "fix / replicate: 最多迭代几轮，默认 3（上限 5）。" },
        refLayer: { type: "string", description: "copy / fix: 用哪一个图片层当参考图，默认第一张可见图片层。" },
        forceHeadless: { type: "boolean", description: "像素任务强制走宿主侧引擎（copy style=paint / posterize 本来就固定走宿主）。回报里的 computedBy 写 host 或 panel，两条路径行为不一致时用这个对比排查。" },
        hideRef: { type: "boolean", description: "view: 默认显示参考图层（作画时对照用）。要看「只有自己画的」就传 true——参考图会漏出来干扰判断，实测影响约 2% 的像素。" },
        mode: {
          type: "string",
          enum: ["edge", "center"],
          description: "edge 沿墨迹边界（默认，照片/色块用）；center 取骨架中心线（线稿/细线用，描出来更贴原线宽）。copy 也认这个参数：不传则自动判断（墨迹占比 <13% 判线稿走 center，否则 edge），回报里有 mode 与 inkRatio。",
        },
        splitLines: {
          type: "boolean",
          description: "copy: 按线宽把细线、粗线分到「线稿」「粗线」两层，默认 false（同一层按各自线宽落笔）。",
        },
        clearSelection: {
          type: "boolean",
          description: "select: 清掉选区，恢复整幅可画。",
        },
        k: { type: "number", description: "palette: 要几档主色，默认 6（上限 12）。" },
        snapshotId: { type: "string", description: "restore: 回退到哪一版快照（snapshot 返回的 id）；不给回最近一版。" },
        label: { type: "string", description: "snapshot: 这版备注，比如「上色前」。" },
        locked: { type: "boolean", description: "layer.set：锁定这层（参考图锁住，模型就盖不上去，也不会被误擦）。" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      docs.syncFromDisk();
      try {
        return jsonSafe(await (async () => {
        const action = args && args.action;
        switch (action) {
          case "new": {
            let savedPath = null;
            if (args.save === true) {
              if (!existsSync(docs.preview)) {
                throw new Error("当前这幅还没有渲染结果，没法保存：先在界面里打开画界等一帧回传");
              }
              const now = new Date();
              const pad = (n) => String(n).padStart(2, "0");
              const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
              const saveDir = paths.saveDir();
              mkdirSync(saveDir, { recursive: true });
              savedPath = path.join(saveDir, `画界-${stamp}.png`);
              copyFileSync(docs.preview, savedPath);
            }
            let buffer = null;
            if (typeof args.path === "string" && args.path.trim()) {
              const file = path.resolve(args.path.trim());
              if (!existsSync(file)) throw new Error(`找不到文件：${file}`);
              buffer = readFileSync(file);
            } else if (typeof args.dataUrl === "string") {
              const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(args.dataUrl);
              if (!m) throw new Error("需要图片 dataURL");
              buffer = Buffer.from(m[1], "base64");
            }
            let info = null;
            if (buffer) {
              info = probeImage(buffer);
              if (!info) throw new Error("只认 PNG / JPEG / WebP / GIF");
            }
            const width = info ? Math.max(16, Math.min(4096, info.width)) : args.width;
            const height = info ? Math.max(16, Math.min(4096, info.height)) : args.height;
            docs.reset({ width, height, background: args.background });
            let picture = null;
            if (buffer) {
              const imp = docs.importImage({ buffer, name: args.name || "图片 1", fit: "contain" });
              const top = docs.layer("图层 1") || docs.addLayer("绘画");
              docs.updateLayer(top.id, { name: "绘画", active: true });
              picture = { imageLayer: imp.layer.name, drawLayer: "绘画" };
            }
            return {
              ok: true,
              revision: docs.revision,
              savedPath,
              picture,
              ...docs.summary(),
              hint: picture
                ? "新画布按图片尺寸建好，图片在最底层，上面「绘画」是当前层，直接 draw 就是描图。"
                : "空白画布已经开好，直接 draw 落笔。",
            };
          }
          case "doc":
            return { ok: true, ...docs.summary(), dir };
          case "check":
            return { ...(await checkLayers()), revision: docs.revision };
          case "draw": {
            const W = docs.doc.width;
            const H = docs.doc.height;
            const batch = Array.isArray(args.batches) ? args.batches : null;
            const list = [];
            if (batch) {
              if (batch.length === 0) throw new Error("batches 是空的");
              if (batch.length > 200) throw new Error("一次最多 200 笔，多了分几次");
              for (const item of batch) {
                const src = item && item.shape ? shapeToPoints(item.shape, item.points) : (item && item.points);
                const points = normalizePoints(src, W, H);
                list.push({
                  color: item.color || args.color || "#111111",
                  size: item.size || args.size || 8,
                  opacity: item.opacity === undefined ? (args.opacity === undefined ? 1 : args.opacity) : item.opacity,
                  mode: (item.eraser === true || args.eraser) ? "eraser" : "brush",
                  brush: item.brush || args.brush,
                  taper: item.taper === undefined ? args.taper === true : item.taper === true,
                  minSize: item.minSize === undefined ? args.minSize : item.minSize,
                  points,
                });
              }
            } else {
              const source = args.shape ? shapeToPoints(args.shape, args.points) : args.points;
              const points = normalizePoints(source, W, H);
              list.push({
                color: args.color || "#111111",
                size: args.size || 8,
                opacity: args.opacity === undefined ? 1 : args.opacity,
                mode: args.eraser ? "eraser" : "brush",
                brush: args.brush,
                taper: args.taper === true,
                minSize: args.minSize,
                points,
              });
            }
            // 镜像：一笔画两边（对称复刻人像/建筑）
            const axis = args.mirror === "x" || args.mirror === "y" ? args.mirror : null;
            const strokes = axis ? list.concat(list.map((s) => ({ ...s, points: mirrorPoints(s.points, axis, W, H) }))) : list;
            const layer = await appendInChunks(strokes, args.layer);
            return {
              ok: true,
              revision: docs.revision,
              layer: { id: layer.id, name: layer.name },
              added: strokes.length,
              ...docs.summary(),
            };
          }
          case "layer": {
            const op = args.layerOp || "list";
            // 层既能用 id 也能用名字：模型常把 add 返回的 id 直接塞回来，这里都认
            const target = args.layer !== undefined ? args.layer : (args.layerId !== undefined ? args.layerId : args.id);
            if (op === "list") {
              return { ok: true, revision: docs.revision, active: docs.doc.activeLayer, layers: docs.summary().layers };
            }
            if (op === "add") {
              const layer = docs.addLayer(args.name, {
                role: args.role,
                groupId: args.groupId,
                blend: args.blend,
                clipTo: args.clipTo,
                lockAlpha: args.lockAlpha,
                hue: args.hue,
                opacity: args.layerOpacity,
                locked: args.locked,
                index: args.index,
              });
              return { ok: true, revision: docs.revision, layer: { id: layer.id, name: layer.name, role: layer.role, groupId: layer.groupId, blend: layer.blend }, layers: docs.summary().layers };
            }
            if (op === "select") {
              const layer = docs.layer(target);
              if (!layer) throw new Error(`没有这一层：${target}`);
              docs.doc.activeLayer = layer.id;
              docs.bump();
              return { ok: true, revision: docs.revision, active: layer.id, layers: docs.summary().layers };
            }
            if (op === "set") {
              const patch = {};
              if (args.name !== undefined) patch.name = args.name;
              if (args.visible !== undefined) patch.visible = args.visible;
              if (args.layerOpacity !== undefined) patch.opacity = args.layerOpacity;
              if (args.blend !== undefined) patch.blend = args.blend;
              if (args.locked !== undefined) patch.locked = args.locked === true;
              if (args.role !== undefined) patch.role = args.role;
              if (args.groupId !== undefined) patch.groupId = args.groupId;
              if (args.clipTo !== undefined) patch.clipTo = args.clipTo;
              if (args.lockAlpha !== undefined) patch.lockAlpha = args.lockAlpha === true;
              if (args.hue !== undefined) patch.hue = args.hue;
              const layer = docs.updateLayer(target, patch);
              return {
                ok: true,
                revision: docs.revision,
                layer: {
                  id: layer.id,
                  name: layer.name,
                  role: layer.role,
                  groupId: layer.groupId,
                  visible: layer.visible,
                  opacity: layer.opacity,
                  blend: layer.blend,
                  clipTo: layer.clipTo,
                  lockAlpha: layer.lockAlpha,
                  hue: layer.hue,
                  locked: layer.locked === true,
                },
                layers: docs.summary().layers,
              };
            }
            if (op === "group") {
              const want = args.groupId || args.id || args.layer;
              const group = docs.updateGroup(want, {
                visible: args.visible,
                opacity: args.layerOpacity,
                name: args.name,
                collapsed: args.collapsed,
                locked: args.locked,
              });
              return { ok: true, revision: docs.revision, group, groups: docs.summary().groups, layers: docs.summary().layers };
            }
            if (op === "remove") {
              const removed = docs.removeLayer(target);
              return { ok: true, revision: docs.revision, removed, layers: docs.summary().layers };
            }
            throw new Error(`未知 layerOp: ${op}`);
          }
          case "group": {
            const op = args.groupOp || "list";
            if (op === "list") {
              return {
                ok: true,
                revision: docs.revision,
                groups: docs.summary().groups.map((g) => ({
                  ...g,
                  layers: docs.doc.layers.filter((l) => l.groupId === g.id).map((l) => ({ id: l.id, name: l.name, role: l.role })),
                })),
                layers: docs.summary().layers,
              };
            }
            if (op === "add") {
              const group = docs.addGroup({
                name: args.name,
                kind: args.kind,
                color: args.color,
                after: args.after !== undefined ? args.after : args.groupId,
                opacity: args.opacity !== undefined ? args.opacity : args.layerOpacity,
                visible: args.visible,
                locked: args.locked,
              });
              return { ok: true, revision: docs.revision, group, groups: docs.summary().groups };
            }
            if (op === "set") {
              const group = docs.updateGroup(args.groupId || args.id || args.name, {
                name: args.name,
                visible: args.visible,
                opacity: args.opacity !== undefined ? args.opacity : args.layerOpacity,
                locked: args.locked,
                collapsed: args.collapsed,
                color: args.color,
              });
              return { ok: true, revision: docs.revision, group, groups: docs.summary().groups };
            }
            if (op === "remove") {
              const removed = docs.removeGroup(args.groupId || args.id || args.name, { force: args.force === true });
              return { ok: true, revision: docs.revision, ...removed, groups: docs.summary().groups, layers: docs.summary().layers };
            }
            if (op === "move") {
              const moved = docs.moveGroup(args.groupId || args.id || args.name, args.offset === undefined ? 1 : args.offset);
              return { ok: true, revision: docs.revision, ...moved, groups: docs.summary().groups, layers: docs.summary().layers };
            }
            if (op === "moveLayer") {
              const moved = docs.moveLayerToGroup(
                args.layer !== undefined ? args.layer : args.id,
                args.groupId || args.name,
                args.index,
              );
              return {
                ok: true,
                revision: docs.revision,
                layer: { id: moved.id, name: moved.name, groupId: moved.groupId },
                groups: docs.summary().groups,
                layers: docs.summary().layers,
              };
            }
            throw new Error(`未知 groupOp: ${op}`);
          }
          case "import": {
            let buffer = null;
            if (typeof args.path === "string" && args.path.trim()) {
              const file = path.resolve(args.path.trim());
              if (!existsSync(file)) throw new Error(`找不到文件：${file}`);
              buffer = readFileSync(file);
            } else if (typeof args.dataUrl === "string") {
              const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/.exec(args.dataUrl);
              if (!m) throw new Error("需要图片 dataURL");
              buffer = Buffer.from(m[1], "base64");
            }
            if (!buffer) throw new Error("import 需要 path（本机绝对路径）或 dataUrl");
            const fallbackName = args.path
              ? path.basename(String(args.path), path.extname(String(args.path)))
              : "";
            const result = docs.importImage({
              buffer,
              name: args.name || fallbackName,
              fit: args.placement || (typeof args.fit === "string" ? args.fit : undefined),
              opacity: args.layerOpacity,
            });
            return {
              ok: true,
              revision: docs.revision,
              layer: { id: result.layer.id, name: result.layer.name },
              image: result.image,
              ...docs.summary(),
              hint: "图片已经压成最底层（图层 1）；之后 draw 落到的默认图层在它上面，直接画就是描图效果。",
            };
          }
          case "canvas": {
            const changed = docs.configure({ width: args.width, height: args.height, background: args.background });
            return {
              ok: true,
              revision: docs.revision,
              changed,
              width: docs.doc.width,
              height: docs.doc.height,
              background: docs.doc.background,
            };
          }
          case "export": {
            const now = new Date();
            const pad = (n) => String(n).padStart(2, "0");
            const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
            const saveDir = paths.saveDir();
            mkdirSync(saveDir, { recursive: true });
            const rawFormats = args.format !== undefined ? args.format : args.formats;
            const formats = (Array.isArray(rawFormats) ? rawFormats : String(rawFormats || "png").split(","))
              .map((s) => String(s).trim().toLowerCase())
              .filter((s) => ["png", "svg", "pngs", "psd", "all"].includes(s));
            if (formats.includes("all")) formats.splice(0, formats.length, "png", "svg", "pngs");
            if (formats.length === 0) formats.push("png");
            const mod = await import("./pixels.js");
            const renderHost = async () => {
              // 导出默认**不包含参考图/图片层**：那是作画时的对照底稿，
              // 不是作品的一部分。实测导出的 PNG 里参考图层 opacity=1、blend=normal，
              // 会直接露出原图（14,134 个像素），拿去当成品用就是「把参考图也导出来了」。
              // 需要连参考图一起导（比如做对比图）显式给 includeRef=true。
              const layersForExport = args.includeRef
                ? (docs.doc.layers || [])
                : (docs.doc.layers || []).filter((l) => !l.image);
              const docSurf = await mod.rasterDoc({ ...docs.doc, layers: layersForExport }, { resolve: (f) => path.resolve(dir, f) });
              let out = docSurf;
              if (!args.transparent) {
                const hex = String(docs.doc.background || "#ffffff").replace("#", "");
                const rgb = [0, 1, 2].map((k) => {
                  const v = parseInt(hex.slice(k * 2, k * 2 + 2), 16);
                  return Number.isFinite(v) ? v : 255;
                });
                const bg = mod.makeSurface(docSurf.w, docSurf.h);
                for (let i = 0; i < bg.data.length; i += 4) {
                  bg.data[i] = rgb[0];
                  bg.data[i + 1] = rgb[1];
                  bg.data[i + 2] = rgb[2];
                  bg.data[i + 3] = 255;
                }
                mod.blitImage(bg, { data: docSurf.data, width: docSurf.w, height: docSurf.h }, 0, 0, docSurf.w, docSurf.h);
                out = bg;
              }
              return out;
            };
            const files = [];
            if (formats.includes("png")) {
              const target = args.path && formats.length === 1
                ? path.resolve(String(args.path))
                : path.join(saveDir, `画界-${stamp}${args.transparent ? "-alpha" : ""}.png`);
              if (formats.length === 1 && existsSync(docs.preview) && !args.path) {
                copyFileSync(args.transparent ? docs.previewAlpha : docs.preview, target);
              } else {
                const out = await renderHost();
                mkdirSync(path.dirname(target), { recursive: true });
                writeFileSync(target, mod.encodePng(out.data, out.w, out.h));
              }
              files.push({ format: "png", path: target });
            }
            if (formats.includes("svg")) {
              const target = path.join(saveDir, `画界-${stamp}.svg`);
              writeFileSync(target, docToSvg(docs.doc, { dir, transparent: Boolean(args.transparent) }));
              files.push({ format: "svg", path: target });
            }
            if (formats.includes("pngs")) {
              const layerDir = args.outDir
                ? path.resolve(String(args.outDir))
                : (args.path && formats.length === 1
                  ? path.resolve(String(args.path))
                  : path.join(saveDir, `画界-${stamp}-layers`));
              mkdirSync(layerDir, { recursive: true });
              const composite = await renderHost();
              writeFileSync(path.join(layerDir, "00-composite.png"), mod.encodePng(composite.data, composite.w, composite.h));
              const safeName = (s) => String(s || "layer").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 48);
              let n = 0;
              for (const layer of docs.doc.layers || []) {
                if (layer.visible === false) continue;
                if (!(layer.strokes || []).length && !layer.image) continue;
                n += 1;
                const only = await mod.rasterDoc({ ...docs.doc, layers: [{ ...layer, visible: true }] }, { resolve: (f) => path.resolve(dir, f) });
                const name = `${String(n).padStart(2, "0")}-${String(layer.role || "layer")}-${safeName(layer.name)}.png`;
                writeFileSync(path.join(layerDir, name), mod.encodePng(only.data, only.w, only.h));
              }
              files.push({ format: "pngs", path: layerDir, count: n });
            }
            if (formats.includes("psd")) {
              const target = path.join(saveDir, `画界-${stamp}.psd`);
              // 和 PNG/SVG 保持一致：默认不包含参考图层。
              // buildPsd 自己的条件是 `!(layer.strokes||[]).length && !layer.image`，
              // 图片层因为有 image 会被放进去——三条导出路径口径不一致。
              // 同样支持 includeRef 显式要参考图。
              const psdDoc = args.includeRef
                ? docs.doc
                : { ...docs.doc, layers: (docs.doc.layers || []).filter((l) => !l.image) };
              const psd = await buildPsd(mod, psdDoc, dir, Boolean(args.transparent));
              writeFileSync(target, psd);
              files.push({ format: "psd", path: target });
            }
            const primary = files.find((f) => f.format === "png") || files[0];
            return {
              ok: true,
              path: primary ? primary.path : null,
              files,
              formats,
              saveDir,
              transparent: Boolean(args.transparent),
              rendered: "host",
            };
          }
          case "undo":
            docs.undo(Math.max(1, Math.round(Number(args.count) || 1)));
            return { ok: true, revision: docs.revision, ...docs.summary() };
          case "redo":
            docs.redo(Math.max(1, Math.round(Number(args.count) || 1)));
            return { ok: true, revision: docs.revision, ...docs.summary() };
          case "clear":
            // layer 给 id/名字就只清那层；给 all/* 或干脆不给就整幅清空
            docs.clear(args.layer && args.layer !== "all" && args.layer !== "*" ? args.layer : undefined);
            return { ok: true, revision: docs.revision, ...docs.summary() };
          case "view": {
            const s = docs.summary();
            const detail = layerDetails(docs.doc);
            const rect = parseRect(args.rect, docs.doc.width, docs.doc.height);
            const wantCrop = Boolean(args.rect || args.layer || (args.zoom && args.zoom !== 1));
            if (!wantCrop) {
              return {
                ok: true,
                revision: docs.revision,
                preview: s.preview,
                previewAlpha: s.previewAlpha,
                hasPreview: Boolean(s.preview),
                width: docs.doc.width,
                height: docs.doc.height,
                strokes: s.strokes,
                points: s.points,
                bounds: s.bounds,
                layers: detail.layers,
                layersSummary: s.layers,
                hint: s.preview
                  ? "用 read_image 看这个 PNG；要贴脸看细节就带 rect=[x,y,w,h] 与 zoom=2~4，只看某一层就带 layer=\"线稿\"。"
                  : "还没有渲染结果：在界面里打开「画界」标签页后，渲染会自动回传。",
              };
            }
            const job = await runPixelJob("crop", {
              rect,
              zoom: args.zoom === undefined ? 1 : Number(args.zoom),
              layer: args.layer === undefined ? null : args.layer,
              // view 默认**显示参考图层**（作画时要对照），但评估自己画得怎么样时
              // 参考图会漏出来干扰判断——实测影响 20456 像素（2.05%）。
              // 传 hideRef=true 看「只有自己画的」。
              hideRef: args.hideRef === true,
            }, undefined, args.forceHeadless === true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            const file = writePng(job.dataUrl, "view");
            return {
              ok: true,
              revision: docs.revision,
              path: file,
              rect,
              zoom: job.zoom,
              layer: job.layer,
              width: job.width,
              height: job.height,
              layers: detail.layers,
              hint: "用 read_image 看这个 PNG；它就是这块区域按 " + job.zoom + " 倍渲染的样子。",
            };
          }
          case "ref": {
            const detail = layerDetails(docs.doc);
            const wanted = args.layer !== undefined ? args.layer : null;
            const target = wanted
              ? detail.layers.find((l) => l.kind === "image" && (l.id === wanted || l.name === wanted))
              : detail.layers.find((l) => l.kind === "image" && l.visible);
            if (!target) throw new Error(wanted ? `没有这个图片层：${wanted}` : "画布上还没有图片层，先 action=import");
            const copy = path.resolve(dir, target.image.file);
            if (!existsSync(copy)) throw new Error(`参考图文件不在了：${copy}`);
            const rect = parseRect(args.rect, docs.doc.width, docs.doc.height);
            const wantCrop = Boolean(args.rect || (args.zoom && args.zoom !== 1));
            if (!wantCrop) {
              // read_image 只吃 PNG：JPEG/WebP 原文件先转一份同名 PNG 放 views/，原文件仍然保留
              let viewPath = copy;
              let converted = false;
              if (!copy.toLowerCase().endsWith(".png")) {
                try {
                  const { loadImage, encodePng } = await import("./pixels.js");
                  const img = await loadImage(copy);
                  const outDir = path.join(dir, "views");
                  mkdirSync(outDir, { recursive: true });
                  const baseName = path.basename(copy, path.extname(copy)).replace(/[^0-9a-zA-Z_-]/g, "-").slice(0, 40) || "ref";
                  const mtime = Math.round(statSync(copy).mtimeMs);
                  viewPath = path.join(outDir, `ref-${baseName}-${mtime}.png`);
                  if (!existsSync(viewPath)) writeFileSync(viewPath, encodePng(img.data, img.width, img.height));
                  converted = true;
                } catch (err) {
                  viewPath = copy;
                }
              }
              return {
                ok: true,
                revision: docs.revision,
                path: viewPath,
                source: copy,
                converted,
                layer: { id: target.id, name: target.name },
                placement: target.image,
                size: { width: Math.round(target.image.w), height: Math.round(target.image.h) },
                hint: converted
                  ? "原图不是 PNG，这里给的是转好的 PNG 副本（views/ 下，按 mtime 复用）；要贴脸看细节就带 rect=[x,y,w,h] 与 zoom=2~4。"
                  : "这就是参考图原文件，用 read_image 直接看；要看某一块就带 rect=[x,y,w,h]。",
              };
            }
            const job = await runPixelJob("ref", { rect, zoom: args.zoom === undefined ? 1 : Number(args.zoom), layer: target.id }, undefined, args.forceHeadless === true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            const file = writePng(job.dataUrl, "ref");
            return {
              ok: true,
              revision: docs.revision,
              path: file,
              rect,
              zoom: job.zoom,
              layer: { id: target.id, name: target.name },
              width: job.width,
              height: job.height,
              hint: "参考图的这块裁切，用 read_image 看。",
            };
          }
          case "fill": {
            if (args.x === undefined || args.y === undefined) throw new Error("fill 需要 x、y：区域内部的一个种子点");
            const rect = parseRect(args.rect, docs.doc.width, docs.doc.height);
            const job = await runPixelJob("fill", {
              x: Math.round(Number(args.x)),
              y: Math.round(Number(args.y)),
              rect,
              color: args.color || null,
            }, PIXEL_TIMEOUT_MS * 3, args.forceHeadless === true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            if (!job.polygons || job.polygons.length === 0) throw new Error("这个种子点没围出可填的区域：先有线稿边界，或者换一个点");
            const want = String(args.fillLayer || args.layer || "色块").trim();
            const found = docs.layer(want);
            const target = found && !found.locked && !found.image ? found : docs.addLayer(want);
            docs.append(
              job.polygons.map((p) => ({ mode: "fill", color: job.color, size: 1, opacity: args.opacity === undefined ? 1 : args.opacity, points: p.points, holes: p.holes })),
              target.id,
            );
            return {
              ok: true,
              revision: docs.revision,
              layer: { id: target.id, name: target.name },
              color: job.color,
              area: job.area,
              polygons: job.polygons.length,
              seed: job.seed,
              hint: `填了 ${job.area} 像素，用 ${job.color}；换一个点还能接着填。`,
            };
          }
          case "select": {
            if (args.clearSelection === true || args.clear === true) {
              docs.setSelection(null);
              return { ok: true, revision: docs.revision, selection: null, hint: "选区已清掉，整幅都能画了。" };
            }
            if (Array.isArray(args.rect) && args.rect.length >= 4) {
              const rect = parseRect(args.rect, docs.doc.width, docs.doc.height);
              docs.setSelection({ type: "rect", rect });
              return { ok: true, revision: docs.revision, selection: docs.doc.selection, hint: `矩形选区 ${rect.w}×${rect.h}：之后落笔只保留框内的点。` };
            }
            if (Array.isArray(args.points) && args.points.length >= 3) {
              const points = args.points
                .map((p) => [Math.round(Number(p[0])), Math.round(Number(p[1]))])
                .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
              if (points.length < 3) throw new Error("套索至少要 3 个点");
              docs.setSelection({ type: "lasso", points });
              return { ok: true, revision: docs.revision, selection: docs.doc.selection, hint: `套索选区 ${points.length} 个点：之后落笔只保留圈内的点。` };
            }
            throw new Error("select 需要 rect=[x,y,w,h]、points=[[x,y]…]（套索），或 clearSelection=true 清掉");
          }
          case "replicate": {
            // 一句话复刻：给参考图路径 → 建画布 → 导入 → 判型 → 跑管线 → 自检 → 出报告。
            const started = Date.now();
            const wantStyle = ["auto", "paint", "flat", "lineart", "anime"].includes(args.style) ? args.style : "auto";
            let refFile = null;
            let refMeta = null;
            if (typeof args.path === "string" && args.path.trim()) {
              const src = path.resolve(args.path.trim());
              if (!existsSync(src)) throw new Error(`找不到参考图：${src}`);
              const buffer = readFileSync(src);
              const info = probeImage(buffer);
              if (!info) throw new Error("认不出这张图（只支持 PNG / JPEG / WebP / GIF）");
              if (docs.doc.layers.some((l) => (l.strokes || []).length > 0)) docs.snapshot("replicate 前");
              const W = Math.max(16, Math.min(4096, Math.round(Number(args.width) || info.width)));
              const H = Math.max(16, Math.min(4096, Math.round(Number(args.height) || info.height)));
              docs.reset({ width: W, height: H, background: args.background || "#ffffff" });
              const imported = docs.importImage({ buffer, name: args.name || "参考图", opacity: 1 });
              refFile = path.join(dir, imported.layer.image.file);
              refMeta = { name: imported.layer.name, sourceWidth: info.width, sourceHeight: info.height };
            } else {
              const layer = docs.doc.layers.find((l) => l.image && l.image.file);
              if (!layer) throw new Error('画布上没有参考图：给 path="本机图片绝对路径"，或先 action=import');
              refFile = path.join(dir, layer.image.file);
              refMeta = { name: layer.name, sourceWidth: layer.image.w, sourceHeight: layer.image.h };
            }
            // 判型：白底线稿 / 平涂色块 / 厚涂，三选一（也可以 style= 强制覆盖）
            const { loadImage } = await import("./pixels.js");
            const surface = await loadImage(refFile);
            const detect = detectRefStyle(surface);
            const style = wantStyle === "auto" ? detect.style : wantStyle;
            const copyStyle = style === "lineart" ? "lineart" : (style === "flat" ? "flat" : (style === "anime" ? "anime" : "paint"));
            // paint* 参数一律透传：之前这里手写枚举，漏了 paintBaseMinArea，
            // 传进去既不报错也不生效（schema 里却写着支持），属于最难查的那类 bug。
            // 以后加参数只改这张表。
            const PAINT_PASSTHROUGH = [
              "paintStages", "paintColors", "paintBlocks", "paintBaseMinArea",
              "paintEdgeMinLength", "paintEdgeMaxLines", "paintPasses", "paintMinLum",
            ];
            const runCopy = (more, finer) => {
              const passthrough = {};
              for (const k of PAINT_PASSTHROUGH) if (args[k] !== undefined) passthrough[k] = args[k];
              return definition.execute({
                action: "copy",
                style: copyStyle,
                maxStrokes: more,
                paintStep: finer,
                colors: args.colors,
                rect: args.rect,
                ...passthrough,
              });
            };
            const baseStrokes = Number(args.maxStrokes) || 8000;
            const baseStep = Number(args.paintStep) || 10;
            let copied = await runCopy(baseStrokes, baseStep);
            if (!copied || copied.ok === false) {
              return { ok: false, error: (copied && copied.error) || "copy 失败", revision: docs.revision };
            }
            // 相对墨迹覆盖率：优先用 compare 算好的 inkCoveragePct（白底已经剔除），
            // 老结果没有这个字段时再按白底占比反推
            const inkShare = Math.max(0.02, 1 - detect.whiteFrac);
            const coverageOf = (m) => {
              if (!m) return null;
              if (m.inkCoveragePct !== undefined && m.inkCoveragePct !== null) return Number(m.inkCoveragePct);
              if (m.coveragePct === undefined || m.coveragePct === null) return null;
              return Math.min(100, Math.round((Number(m.coveragePct) / inkShare) * 10) / 10);
            };
            let coveragePct = coverageOf(copied.metrics);
            const targetRaw = args.target === undefined ? 0 : Number(args.target);
            const target = Math.max(0, Math.min(1, targetRaw > 1 ? targetRaw / 100 : targetRaw));
            const maxRounds = Math.max(1, Math.min(5, Math.round(Number(args.maxRounds) || 3)));
            // 收敛按**整幅**覆盖率判：相对墨迹覆盖率在高调图上几乎恒等于 100%，
            // 拿它判达标就会报「已达标」而整幅只有 69%。
            const fullOf = (m) => (m && m.coveragePct !== undefined && m.coveragePct !== null ? Number(m.coveragePct) : null);
            // 可画上限用 compare 实际数出来的非白像素占比，不再用判型时估的 whiteFrac——
            // 两套阈值（>248 vs >244）对不齐会出现「覆盖 67% 却说上限 61%」这种自相矛盾
            const inkLimitOf = (m) => {
              const r = m && m.rect;
              if (m && m.refInkPixels !== undefined && r && r.w && r.h) {
                return Math.round((m.refInkPixels / (r.w * r.h)) * 1000) / 10;
              }
              return Math.round(inkShare * 1000) / 10;
            };
            const inkLimitPct = inkLimitOf(copied.metrics); // 白底不吃笔，整幅最多到这个数
            const wantFullPct = target * 100;
            const aimFullPct = Math.min(wantFullPct, inkLimitPct); // 要的超过可画上限，就按上限追
            const overAim = wantFullPct > inkLimitPct + 0.05;
            let rounds = 1;
            let fixed = null;
            let fullPct = fullOf(copied.metrics);
            while (aimFullPct > 0 && fullPct !== null && fullPct < aimFullPct - 0.05 && rounds < maxRounds) {
              rounds += 1;
              const more = Math.round(baseStrokes * 1.7 ** (rounds - 1));
              const finer = Math.max(4, Math.round(baseStep * 0.85 ** (rounds - 1)));
              const rerun = await runCopy(more, finer);
              if (!rerun || rerun.ok === false) break;
              copied = rerun;
              fullPct = fullOf(copied.metrics);
              coveragePct = coverageOf(copied.metrics);
            }
            if (target > 0 && style !== "paint" && args.autoFix !== false && coveragePct !== null && coveragePct < target * 100) {
              try {
                fixed = await definition.execute({ action: "fix", target: Math.min(99, Math.round(target * 100)), maxRounds: 2 });
                if (fixed && fixed.metrics && fixed.metrics.coveragePct !== undefined) {
                  coveragePct = Math.min(100, Math.round((Number(fixed.metrics.coveragePct) / inkShare) * 10) / 10);
                }
              } catch {
                fixed = null;
              }
            }
            let checked = null;
            if (args.autoCheck !== false) {
              try {
                checked = await definition.execute({ action: "check" });
              } catch {
                checked = null;
              }
            }
            // 闭环四阶段的关键数字（mode / 补笔收敛误差 / 每轮进出）在 paintStats 里，
            // 原来只透传 paintStats 本体，next 建议就看不出走的是哪条管线，只能瞎猜
            const paintStats = copied.paintStats || null;
            const metrics = {
              ...(copied.metrics || {}),
              ...(paintStats
                ? { mode: paintStats.mode, meanErr: paintStats.meanErr, rounds: paintStats.rounds, roundsDetail: paintStats.rounds }
                : {}),
            };
            const inkCoveragePct = coveragePct;
            if (fullPct === null && metrics && metrics.coveragePct !== undefined) fullPct = Number(metrics.coveragePct);
            const nextSteps = [];
            if (fullPct !== null && fullPct < 80) {
              // 建议跟着这一轮的实际参数走：原来无论传了什么都说「加到 6000~8000」，
              // 用户已经给 8000 了还在劝 8000，纯属噪音。
              const suggestStrokes = Math.min(20000, Math.max(Math.round(baseStrokes * 1.8), 6000));
              const suggestStep = Math.max(4, Math.round(baseStep) - 2);
              // 闭环四阶段：覆盖率主要由色块密度决定，但成稿补笔的预算也真的跟 maxStrokes 走了
              // （0.1.72 之前 maxStrokes 在闭环里完全失效，这里说「不看 maxStrokes」是错的）
              if (metrics && metrics.mode === "closed-loop") {
                nextSteps.push(baseStrokes < 12000
                  ? `整幅覆盖 ${fullPct}%：先试 maxStrokes=${Math.max(12000, Math.round(baseStrokes * 2))}（让成稿补笔更密），再调 paintBlocks=320、paintBaseMinArea=600 让色稿分得更碎`
                  : `整幅覆盖 ${fullPct}%：本轮 maxStrokes=${baseStrokes} 已较密；再往上主要靠色块密度，试 paintBlocks=320、paintBaseMinArea=600`);
              } else {
                nextSteps.push(style === "paint"
                  ? `整幅覆盖 ${fullPct}%：本轮 maxStrokes=${baseStrokes}、paintStep=${baseStep}；再密一档可试 maxStrokes=${suggestStrokes}、paintStep=${suggestStep}`
                  : `覆盖率偏低：action=fix target=92 maxRounds=3 补漏`);
              }
            }
            if (checked && Array.isArray(checked.warnings)) nextSteps.push(...checked.warnings);
            const approxNames = (copied.paintLayers || []).filter((l) => l.approx).map((l) => l.name);
            if (approxNames.length) nextSteps.push(`近似层：${approxNames.join(' / ')}（程序纹理/色相镭射/氛围，不是真花纹；要纯净可用 paintStages 关掉）`);
            if (style === "paint") {
              // 闭环四阶段和旧五步管线的参数是两套，别拿 maxStrokes/paintStages 去劝闭环
              const rounds = metrics && Array.isArray(metrics.rounds) ? metrics.rounds : null;
              if (rounds && rounds.length) {
                const stuck = rounds.slice(-2).every((r) => r.after >= r.before - 0.02);
                // meanErr 是 RGB 三通道绝对差之和，不冒充 ΔE，直接说原值
                nextSteps.push(stuck
                  ? `成稿补笔已收敛（末轮误差 ${Math.round(rounds[rounds.length - 1].after * 10) / 10}，再跑不降）：要更细只能让色稿分得更碎，调 paintBlocks=320、paintBaseMinArea=600 后重跑`
                  : `成稿补笔还有余量（误差 ${Math.round(rounds[0].before * 10) / 10} → ${Math.round(rounds[rounds.length - 1].after * 10) / 10}），可再跑一次让补笔从当前画面接着收`);
                const flatLayer = (copied.paintLayers || []).find((l) => /脸/.test(l.name || '')) || (copied.paintLayers || []).find((l) => /色稿/.test(l.name || ''));
                if (flatLayer) nextSteps.push(`逐层验：action=view layer="${flatLayer.name}" rect=[x,y,w,h] zoom=2`);
              } else {
                nextSteps.push('逐层验：action=view layer="一级暗部" rect=[x,y,w,h] zoom=2；只补某几步给 paintStages');
              }
            }
            return {
              ok: true,
              revision: docs.revision,
              style,
              styleSource: wantStyle === "auto" ? "detected" : "manual",
              detect,
              canvas: { width: docs.doc.width, height: docs.doc.height },
              ref: { ...refMeta, width: surface.width, height: surface.height },
              layers: copied.paintLayers || copied.created || [],
              strokes: docs.summary().strokes,
              metrics,
              inkCoveragePct,
              process: (copied.paintStats && copied.paintStats.process) || null,
              convergence: target > 0
                ? {
                  target: Math.round(wantFullPct) / 100,
                  // 白底不落笔，整幅覆盖率的天花板就是非白区占比；目标高过它就按上限追，
                  // 并在 overAim 里认账，不再用「相对墨迹 100%」假装达标
                  aimFullPct: Math.round(aimFullPct * 10) / 10,
                  rounds,
                  inkCoveragePct,
                  fullCoveragePct: fullPct,
                  blankPct: Math.round((1 - inkShare) * 1000) / 10,
                  overAim,
                  reached: fullPct !== null && fullPct >= aimFullPct - 0.05,
                }
                : null,
              check: checked ? { baseCoveragePct: checked.baseCoveragePct, warnings: checked.warnings || [] } : null,
              fixed,
              ms: Date.now() - started,
              next: nextSteps,
              hint: `一条命令完成复刻（${style}${wantStyle === "auto" ? "，自动判型" : ""}）：${(copied.created || []).length} 个图层、${docs.summary().strokes} 笔${fullPct !== null ? `，整幅覆盖 ${fullPct}%` : ""}${target > 0 ? `（目标 ${Math.round(wantFullPct)}%${overAim ? `，超过可画上限 ${inkLimitPct}%，本图白底 ${Math.round((1 - inkShare) * 1000) / 10}% 不吃笔，按 ${Math.round(aimFullPct * 10) / 10}% 追` : ""}，${rounds} 轮）` : ""}。参考图留在最底层的图片层里，可 locked=true 钉住；不满意就调 paintStep / maxStrokes 或给 target 重跑。`,
            };
          }
          case "copy": {
            const style = args.style === "lineart" || args.style === "flat" || args.style === "paint" ? args.style : "anime";
            const rect = parseRect(args.rect, docs.doc.width, docs.doc.height);
            const isPaint = style === "paint";
            // paint 是五步管线，只在宿主侧算：有面板也走宿主，保证「有面板/没面板」同一套层数和笔法。
            const paintStages = isPaint
              ? (typeof args.paintStages === "string" && args.paintStages.trim()
                ? args.paintStages
                : (args.paintPasses === 1 ? "base,block" : undefined))
              : undefined;
            const job = await runPixelJob("copy", {
              rect,
              style,
              layer: args.refLayer === undefined ? null : args.refLayer,
              threshold: args.threshold,
              tolerance: args.tolerance,
              minLength: args.minLength,
              maxLines: args.maxLines,
              colors: args.colors,
              minFill: args.minFill,
              // maxFills 之前只传给 posterize，没传给 copy——而 anime 色块正是走 copy 的
              // regionFillsFromBitmap，默认硬编码 40 块，导致 anime 覆盖率只有 14%
              // （paint 是 63%）。这是本项目第五次「参数在 schema 里、就是不生效」。
              maxFills: args.maxFills,
              smooth: args.smooth,
              fit: args.fit === undefined ? true : args.fit === true,
              fitStep: args.fitStep,
              mode: args.mode,
              paintStep: args.paintStep,
              maxStrokes: args.maxStrokes,
              paintPasses: args.paintPasses,
              paintMinLum: args.paintMinLum,
              paintStages,
              paintColors: args.paintColors,
              paintBlocks: args.paintBlocks,
              paintBaseMinArea: args.paintBaseMinArea,
              paintEdgeMinLength: args.paintEdgeMinLength,
              paintEdgeMaxLines: args.paintEdgeMaxLines,
            }, PIXEL_TIMEOUT_MS * 3, isPaint);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            const created = [];
            // 同名空层直接复用，避免反复 copy 堆出一串「线稿 2」「色块 3」
            const pickLayer = (name) => {
              const want = String(name || "").trim();
              const found = want ? docs.layer(want) : null;
              if (found && !found.locked && !found.image && (found.strokes || []).length === 0) return found;
              return docs.addLayer(want || undefined);
            };
            // paint 五步 → v3 图层栈：按 role 找/建层，blend 由 role 决定；重跑先 snapshot 再清空
            const hasLine = Array.isArray(job.paintStages) && job.paintStages.some((s) => s.key === "edge");
            const pickStageLayer = (stage, nameOverride) => {
              const role = PAINT_STAGE_ROLE[stage.key] || "base";
              const wantGroup = PAINT_STAGE_GROUP[stage.key];
              const wantBlend = PAINT_STAGE_BLEND[stage.key] || stage.blend || blendOfRole(role);
              const want = nameOverride || PAINT_STAGE_NAME[stage.key] || stage.name || "图层";
              const legacy = [stage.name, "铺底", "塑形", "过渡", "收边", "点睛"].filter(Boolean);
              if (stage.key === "block1") legacy.push("一级暗部");
              const found = docs.doc.layers.find((l) => !l.image && l.role === role && (l.name === want || legacy.includes(l.name)));
              if (found) {
                if ((found.strokes || []).length > 0) {
                  docs.snapshot(`重跑 ${want}`);
                  docs.clear(found.id);
                }
                // 草稿/线色这类层可能是锁的，重跑前临时解锁
                docs.updateLayer(found.id, { role, name: want, blend: wantBlend, locked: false, clipTo: stage.clipTo || null, opacity: stage.opacity === undefined ? 1 : stage.opacity, lockAlpha: false, approx: stage.approx === true });
                // 老文档里这几个层可能落在色稿组，顺手挪回成稿组
                if (wantGroup && found.groupId !== wantGroup) {
                  try { docs.moveLayerToGroup(found.id, wantGroup); } catch { /* 组不存在就留在原地 */ }
                }
                return found;
              }
              return docs.addLayer(want, { role, groupId: wantGroup, blend: wantBlend, clipTo: stage.clipTo || null, opacity: stage.opacity, approx: stage.approx === true });
            };
            // 13 步管线：role 决定 z 高度与 blend
            if (isPaint && Array.isArray(job.paintStages)) {
              // 白底遮罩：彩稿色块会跨过参考图的纯白区（火焰之间、手臂与身体之间的白缝）。
              // 挖 holes 只能管色块那一层，成稿补笔和线稿还会画回来——实测合成后仍有
              // 51404 个像素落在纯白上。把这个遮罩存进 doc，rasterDoc 合成完统一过滤。
              // oracle（新口径）：边缘召回 0.522→0.601、细节量 0.618→0.715。
              if (job.whiteMask) {
                if (typeof job.whiteMask === "string") {
                  docs.doc.whiteMask = job.whiteMask;
                } else if (job.whiteMask.length === docs.doc.width * docs.doc.height) {
                  docs.doc.whiteMask = job.whiteMask;
                }
              }
              for (const stage of job.paintStages) {
                const role = PAINT_STAGE_ROLE[stage.key] || "base";
                if (stage.kind === "grade") {
                  const layer = pickStageLayer(stage);
                  docs.updateLayer(layer.id, { grade: stage.grade || { brightness: 0, contrast: 1, saturation: 1, hue: 0 } });
                  created.push({ name: layer.name, role, kind: "grade", items: 0, stage: stage.key });
                  continue;
                }
                if (stage.kind === "fill") {
                  const parts = Array.isArray(stage.parts) && stage.parts.length
                    ? stage.parts
                    : [{ key: "all", name: "", fills: stage.fills || [], outlines: stage.outlines || [] }];
                  for (const part of parts) {
                    if (!Array.isArray(part.fills) || part.fills.length === 0) continue;
                    // 闭环四阶段的色稿层自带名字（色稿-脸 / 色稿-头发…），别被硬编码盖掉
                    const layerName = part.key === "all"
                      ? (stage.name || "固有色平铺")
                      : `固有色-${part.name}`;
                    const layer = pickStageLayer(stage, layerName);
                    await appendInChunks(
                      part.fills.map((f) => ({ mode: "fill", color: f.color, size: 1, opacity: 1, points: f.points, holes: f.holes || [] })),
                      layer.id,
                    );
                    if (!hasLine && Array.isArray(part.outlines) && part.outlines.length > 0) {
                      await appendInChunks(
                        part.outlines.map((o) => ({ mode: "brush", color: o.color, size: o.size, opacity: o.opacity, brush: "hard", points: o.points })),
                        layer.id,
                      );
                    }
                    created.push({ name: layer.name, role, part: part.key, approx: stage.approx === true, kind: "fill", items: part.fills.length, outlines: hasLine ? 0 : (part.outlines ? part.outlines.length : 0), stage: stage.key });
                  }
                } else {
                  if (!Array.isArray(stage.strokes) || stage.strokes.length === 0) continue;
                  const layer = pickStageLayer(stage);
                  const brush = BRUSH_IDS.includes(stage.brush) ? stage.brush : "round";
                  await appendInChunks(
                    stage.strokes.map((s) => ({
                      mode: "brush",
                      color: s.color,
                      size: s.size,
                      opacity: s.opacity,
                      brush,
                      taper: s.taper === true || stage.taper === true,
                      minSize: s.minSize === undefined ? stage.minSize : s.minSize,
                      points: s.points,
                    })),
                    layer.id,
                  );
                  if (stage.lockAlpha === true) docs.updateLayer(layer.id, { lockAlpha: true });
                  if (stage.locked === true) docs.updateLayer(layer.id, { locked: true });
                  created.push({ name: layer.name, role, blend: stage.blend || blendOfRole(role), clipTo: stage.clipTo || null, approx: stage.approx === true, kind: "paint", items: stage.strokes.length, stage: stage.key });
                }
              }
            } else if (isPaint && Array.isArray(job.paint) && job.paint.length > 0) {
              // 兼容旧宿主：只回 job.paint 的单层笔触
              const layer = pickLayer(args.fillLayer || "笔触");
              await appendInChunks(
                job.paint.map((p) => ({
                  mode: "brush",
                  color: p.color,
                  size: p.size,
                  opacity: p.opacity,
                  brush: "hard",
                  points: p.points,
                })),
                layer.id,
              );
              created.push({ name: layer.name, kind: "paint", items: job.paint.length });
            }
            if (!isPaint && style !== "lineart" && Array.isArray(job.fills) && job.fills.length > 0) {
              const layer = pickLayer(args.fillLayer || "色块");
              await appendInChunks(
                job.fills.map((f) => ({ mode: "fill", color: f.color, size: 1, opacity: 1, points: f.points, holes: f.holes })),
                layer.id,
              );
              created.push({ name: layer.name, role: "base", kind: "fill", items: job.fills.length });
            }
            // 非 paint：厚涂图没有清晰墨线，默认不描线；要就显式 lineart=true
            if (!isPaint && style !== "flat" && Array.isArray(job.paths) && job.paths.length > 0) {
              const palette = job.palette || [];
              const darkest = palette.length
                ? palette.reduce((a, b) => (lumOf(a) <= lumOf(b) ? a : b))
                : null;
              const brush = BRUSH_IDS.includes(args.brush) ? args.brush : "liner";
              const base = Math.max(1, Number(args.size) || 3);
              // 线色：显式 args.color > 按局部底色算的 lineColors > 调色板最暗 > #111111。
              // 只用「调色板最暗」会把整片画面压暗——实测 anime 暗像素占比 59.1%、
              // 平均色差 34.8，而 flat 只有 35.2% / 19.0，差的就是这个。
              // 参考图里线条是跟着底色走的（浅色衣袍上的线是深灰，不是纯黑）。
              const lc = Array.isArray(job.lineColors) ? job.lineColors : null;
              const colorOf = (i) => args.color || (lc && lc[i]) || (darkest && darkest.hex) || "#111111";
              // 前端量出的每根线的墨宽（像素）：有就按原线宽落笔，不再是全场一个 size
              const widths = Array.isArray(job.widths) ? job.widths : null;
              const sizeOf = (i) => (widths && Number(widths[i]) > 0 ? Math.max(1, Math.min(16, Number(widths[i]))) : base);
              const pairs = job.paths
                .map((points, i) => ({ points, size: Number(sizeOf(i).toFixed(2)), color: colorOf(i) }))
                .filter((p) => p.points && p.points.length >= 2);
              const strokeOf = (p) => ({ color: p.color, size: p.size, brush, opacity: 1, points: p.points });
              // splitLines：按线宽把细线、粗线分到两层，上色/改稿时互不牵连
              const wantSplit = args.splitLines === true && widths && pairs.length >= 4;
              if (wantSplit) {
                const avg = pairs.reduce((n, p) => n + p.size, 0) / pairs.length;
                const thin = pairs.filter((p) => p.size < avg * 0.8);
                const thick = pairs.filter((p) => p.size >= avg * 0.8);
                if (thin.length === 0 || thick.length === 0) {
                  const layer = pickLayer(args.layer || "线稿");
                  await appendInChunks(pairs.map(strokeOf), layer.id);
                  created.push({ name: layer.name, role: "line", kind: "line", items: pairs.length });
                } else {
                  const lineLayer = pickLayer(args.layer || "线稿");
                  await appendInChunks(thin.map(strokeOf), lineLayer.id);
                  created.push({ name: lineLayer.name, role: "line", kind: "line", items: thin.length });
                  const heavyLayer = pickLayer("粗线");
                  await appendInChunks(thick.map(strokeOf), heavyLayer.id);
                  created.push({ name: heavyLayer.name, role: "line", kind: "line", items: thick.length });
                }
              } else {
                const layer = pickLayer(args.layer || "线稿");
                await appendInChunks(pairs.map(strokeOf), layer.id);
                created.push({ name: layer.name, role: "line", kind: "line", items: pairs.length });
              }
            }
            // 自动验收，让模型不用再问一次
            const cmp = await runPixelJob("compare", { rect: job.rect, paint: isPaint }, PIXEL_TIMEOUT_MS * 2, isPaint);
            const summary = created.map((c) => `${c.name}(${c.items})`).join(" + ") || "没有可画的内容";
            return {
              ok: true,
              revision: docs.revision,
              style,
              rect: job.rect,
              mode: job.mode || null,
              smooth: job.smooth === undefined ? null : job.smooth,
              fit: job.fit === undefined ? null : job.fit,
              inkRatio: job.inkRatio === undefined ? null : job.inkRatio,
              lineWidth: job.lineWidth === undefined ? null : job.lineWidth,
              widths: Array.isArray(job.widths) ? job.widths : null,
              // 线色按局部底色算出来的结果（和 paths 一一对应）。
              // 之前只写进了文档却没透传，调用方看不到「每条线用了什么颜色」。
              lineColors: Array.isArray(job.lineColors) ? job.lineColors : null,
              created,
              palette: job.palette,
              lines: job.lines,
              fills: Array.isArray(job.fills) ? job.fills.length : 0,
              paint: isPaint ? (job.paint || 0) : 0,
              paintLayers: isPaint ? created.map((c) => ({ name: c.name, role: c.role || null, kind: c.kind, items: c.items, blend: c.blend || null, clipTo: c.clipTo || null, approx: c.approx === true })) : null,
              paintStats: job.paintStats || null,
              points: job.points,
              computedBy: job.computedBy || null,
              metrics: cmp.ok ? cmp.metrics : null,
              hint: (isPaint
                ? `15 层复刻完成：${summary}；估算覆盖率 ${job.paintStats ? job.paintStats.coveragePct : "?"}%。每层可单独显隐、改 blend/clipTo/hue；只重跑某几步给 paintStages（如 "base,block"），重跑前会自动 snapshot；action=check 可做关层自检。`
                : `已按 ${style} 复刻：${summary}。`)
                + (cmp.ok
                  ? `验收覆盖率 ${cmp.metrics.coveragePct}%，多画 ${cmp.metrics.extraPct}%${cmp.metrics.meanColorDiff === null || cmp.metrics.meanColorDiff === undefined ? "" : `，平均色差 ${cmp.metrics.meanColorDiff}`}${cmp.metrics.meanDeltaE === undefined ? "" : `（ΔE≈${cmp.metrics.meanDeltaE}）`}${cmp.metrics.ssim === null || cmp.metrics.ssim === undefined ? "" : `，**结构相似度 SSIM ${cmp.metrics.ssim}**（只在参考有内容的区域算，是「像不像」最该看的数）`}。`
                  : "（验收没跑成，稍后 action=compare 再看）")
                + (isPaint ? "想更细就给更小的 paintStep 或更大的 maxStrokes；fix 的墨迹补漏不适用于彩稿。" : "想补差距就 action=fix。"),
            };
          }
          case "posterize": {
            // 彩图复刻成图：按色阶分区，每块是一个可编辑填色（不是黑线），
            // 需要线稿再 lines=true 描色块边界。
            const rect = parseRect(args.rect, docs.doc.width, docs.doc.height);
            const job = await runPixelJob("posterize", {
              rect,
              layer: args.refLayer === undefined ? null : args.refLayer,
              colors: args.colors,
              minArea: args.minArea,
              tolerance: args.tolerance,
              maxFills: args.maxFills,
              lines: args.lines === true,
              minLength: args.minLength,
              maxLines: args.maxLines,
            }, PIXEL_TIMEOUT_MS * 3, true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            const created = [];
            const pickLayer = (name) => {
              const want = String(name || "").trim();
              const found = want ? docs.layer(want) : null;
              if (found && !found.locked && !found.image && (found.strokes || []).length === 0) return found;
              return docs.addLayer(want || undefined);
            };
            if (Array.isArray(job.fills) && job.fills.length > 0) {
              const layer = pickLayer(args.fillLayer || "色块");
              docs.append(
                job.fills.map((f) => ({ mode: "fill", color: f.color, size: 1, opacity: 1, points: f.points, holes: f.holes || [] })),
                layer.id,
              );
              created.push({ name: layer.name, role: "base", kind: "fill", items: job.fills.length });
            }
            if (Array.isArray(job.paths) && job.paths.length > 0) {
              const layer = pickLayer(args.layer || "线稿");
              const brush = BRUSH_IDS.includes(args.brush) ? args.brush : "liner";
              const base = Math.max(1, Number(args.size) || 2);
              // 线色优先用 args.color；没显式给就用 pixelops 按局部底色算出来的 lineColors。
              // 一律 #111111 会把画面压暗（实测 anime 暗像素占比 59.1% vs flat 35.2%）。
              const lc = Array.isArray(job.lineColors) ? job.lineColors : [];
              docs.append(
                job.paths.filter((p) => p && p.length >= 2).map((points, idx) => ({
                  color: args.color || lc[idx] || "#111111",
                  size: base,
                  brush,
                  opacity: 1,
                  points,
                })),
                layer.id,
              );
              created.push({ name: layer.name, role: "line", kind: "line", items: job.paths.length });
            }
            const cmp = await runPixelJob("compare", { rect }, PIXEL_TIMEOUT_MS * 2, true);
            return {
              ok: true,
              revision: docs.revision,
              rect,
              created,
              palette: job.stats && job.stats.palette,
              stats: job.stats,
              computedBy: job.computedBy || null,
              metrics: cmp.ok ? cmp.metrics : null,
              hint: `已按 ${job.stats ? job.stats.colorCount : "?"} 色阶分区复刻：${created.map((c) => `${c.name}(${c.items})`).join(" + ") || "没有可画的内容"}。`
                + (cmp.ok ? `覆盖率 ${cmp.metrics.coveragePct}%，多画 ${cmp.metrics.extraPct}%，色差 ${cmp.metrics.meanColorDiff}。` : "")
                + "要更像原图就调 colors（色阶数）/ minArea（细节门槛），或者 lines=true 补边界线稿。",
            };
          }
          case "fix": {
            // paint 全栈画布的「缺口」是彩稿覆盖/色差，不是墨迹漏描；
            // 用 trace 往 5 层里补黑线只会画脏，直接让调用方去重跑对应层。
            //
            // 判据必须看**整套层**而不是单个层名：原来只匹配「线稿 / 草稿 / 成稿」这些名字，
            // 结果 anime 画布（层名只有 图片 / 绘画 / 色块 / 线稿）里的「线稿」也会命中，
            // 于是 fix 在 anime 上被整块拒绝——实测确实如此（§3.42）。
            // 改成：**同时**有「色稿-*」或「成稿-*」才算 paint 全栈，
            // 这两个前缀只有闭环四阶段才会产出，anime/flat/lineart 都不会有。
            const isPaintStack = docs.doc.layers.some((l) => /^色稿-/.test(l.name))
              || docs.doc.layers.some((l) => /^成稿-/.test(l.name));
            if (args.layer === undefined && isPaintStack) {
              return {
                ok: false,
                revision: docs.revision,
                error: "这是 paint 全栈画布：fix 的墨迹补漏不适合彩稿。用 copy style=paint rect=... 局部重跑，或 action=check 看层/覆盖率。",
              };
            }
            const rect = parseRect(args.rect, docs.doc.width, docs.doc.height);
            const maxRounds = Math.max(1, Math.min(5, Math.round(Number(args.maxRounds) || 3)));
            const target = Math.max(30, Math.min(99, Number(args.target) || 90));
            const rounds = [];
            let last = null;
            for (let i = 0; i < maxRounds; i += 1) {
              const cmp = await runPixelJob("compare", { rect }, PIXEL_TIMEOUT_MS * 2, args.forceHeadless === true);
              if (!cmp.ok) return { ok: false, error: cmp.error, rounds, revision: docs.revision };
              last = cmp.metrics;
              const entry = {
                round: i + 1,
                coveragePct: cmp.metrics.coveragePct,
                extraPct: cmp.metrics.extraPct,
                gaps: (cmp.metrics.topGaps || []).length,
              };
              rounds.push(entry);
              if (cmp.metrics.coveragePct >= target) break;
              // 落在色块洞里的「缺口」是参考图的高光，补上去反而画脏，直接跳过
              const allGaps = cmp.metrics.topGaps || [];
              const gaps = allGaps
                .filter((g) => !inFillHole(docs.doc, g.x + g.w / 2, g.y + g.h / 2))
                .slice(0, 2);
              entry.skippedHoles = allGaps.length - gaps.length;
              if (gaps.length === 0) break;
              let added = 0;
              for (const g of gaps) {
                const x = Math.max(0, Math.round(g.x) - 6);
                const y = Math.max(0, Math.round(g.y) - 6);
                const w = Math.min(docs.doc.width - x, Math.round(g.w) + 12);
                const h = Math.min(docs.doc.height - y, Math.round(g.h) + 12);
                if (w < 4 || h < 4) continue;
                const tr = await runPixelJob("trace", {
                  rect: [x, y, w, h],
                  layer: args.refLayer === undefined ? null : args.refLayer,
                  threshold: args.threshold === undefined ? 0.5 : args.threshold,
                  tolerance: Math.min(2, Number(args.tolerance) || 2),
                  minLength: 6,
                  maxLines: 30,
                }, PIXEL_TIMEOUT_MS * 2, args.forceHeadless === true);
                if (!tr.ok || !tr.paths.length) continue;
                const brush = BRUSH_IDS.includes(args.brush) ? args.brush : "liner";
                const strokes = tr.paths
                  .filter((p) => p.length >= 2)
                  .map((points) => ({ color: args.color || "#111111", size: Math.max(1, Number(args.size) || 3), brush, points }));
                if (strokes.length === 0) continue;
                docs.append(strokes, args.layer || "线稿");
                added += strokes.length;
              }
              entry.addedStrokes = added;
              if (added === 0) break;
            }
            // 收尾再验收一次，数字才是补完后的
            const final = await runPixelJob("compare", { rect }, PIXEL_TIMEOUT_MS * 2, args.forceHeadless === true);
            return {
              ok: true,
              revision: docs.revision,
              rounds,
              metrics: final.ok ? final.metrics : last,
              target,
              hint: final.ok
                ? `补了 ${rounds.reduce((n, r) => n + (r.addedStrokes || 0), 0)} 笔，覆盖率 ${final.metrics.coveragePct}%（目标 ${target}%）。`
                : "补完了但验收没跑成，稍后 action=compare 看。",
            };
          }
          case "trace": {
            const job = await runPixelJob("trace", {
              rect: parseRect(args.rect, docs.doc.width, docs.doc.height),
              layer: args.layer === undefined ? null : args.layer,
              threshold: args.threshold,
              tolerance: args.tolerance,
              minLength: args.minLength,
              maxLines: args.maxLines,
              smooth: args.smooth,
              fit: args.fit === true,
              fitStep: args.fitStep,
              widths: args.widths === true,
              mode: args.mode === "center" ? "center" : "edge",
            }, undefined, args.forceHeadless === true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            return {
              ok: true,
              revision: docs.revision,
              rect: job.rect,
              lines: job.lines,
              points: job.points,
              dropped: job.dropped,
              tolerance: job.tolerance,
              threshold: job.threshold,
              smooth: job.smooth === undefined ? null : job.smooth,
              fit: job.fit === undefined ? null : job.fit,
              paths: job.paths,
              stats: job.stats,
              ...(job.pathsWidth ? { pathsWidth: job.pathsWidth, sizeHint: job.sizeHint } : {}),
              hint: "paths 是从参考图抽出的轮廓折线（画布坐标），每段直接当 draw 的 points 用；长图可分批 batches=[…]。"
                + (job.pathsWidth
                  ? ` width=true 时用 pathsWidth（点带第 3 个压力值，sizeHint=${job.sizeHint}）：draw 时 size=sizeHint、minSize=0，笔迹就会按原图局部线宽自己变粗变细。`
                  : " 想要粗细跟着原图走，加 widths=true，会多回一份带逐点压力的 pathsWidth。")
                + "stats 给的是 inkRatio/widthAvg/widthMin/widthMax/droppedPct，调 threshold/tolerance/fitStep 时看这几个数，不用只靠肉眼。"
                + "描完用 view rect+zoom 对照，再用 compare 看 coveragePct。",
            };
          }
          case "pick": {            if (args.x === undefined || args.y === undefined) throw new Error("pick 需要 x 和 y（画布像素）");
            const job = await runPixelJob("pick", {
              x: Math.round(Number(args.x)),
              y: Math.round(Number(args.y)),
              layer: args.layer === undefined ? null : args.layer,
              on: args.on === "canvas" ? "canvas" : "ref",
            }, undefined, args.forceHeadless === true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            return { ok: true, revision: docs.revision, ...job };
          }
          case "compare": {
            const job = await runPixelJob("compare", {
              rect: parseRect(args.rect, docs.doc.width, docs.doc.height),
              layer: args.layer === undefined ? null : args.layer,
            }, undefined, args.forceHeadless === true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            const file = writePng(job.dataUrl, "compare");
            return {
              ok: true,
              revision: docs.revision,
              path: file,
              rect: job.rect,
              metrics: job.metrics,
              hint: "read_image 看差分图（品红=参考有而你没画，青=你画多了），metrics 里是覆盖率与色差。",
            };
          }
          case "palette": {
            const k = Math.max(2, Math.min(8, Math.round(Number(args.k) || 6)));
            const job = await runPixelJob("palette", { k, rect: parseRect(args.rect, docs.doc.width, docs.doc.height), layer: args.layer === undefined ? null : args.layer }, undefined, args.forceHeadless === true);
            if (!job.ok) return { ok: false, error: job.error, revision: docs.revision };
            return { ok: true, revision: docs.revision, ...job };
          }
          case "snapshot": {
            const entry = docs.snapshot(args.label);
            return {
              ok: true,
              revision: docs.revision,
              id: entry.id,
              label: entry.label,
              snapshots: docs.snapshots.map((s) => ({ id: s.id, label: s.label, at: s.at, revision: s.revision })),
            };
          }
          case "restore": {
            const entry = docs.restore(args.snapshotId || args.id);
            return {
              ok: true,
              revision: docs.revision,
              restored: entry.id,
              label: entry.label,
              ...docs.summary(),
            };
          }
          default:
            return { ok: false, error: `未知 action: ${action}` };
        }
        })());
      } catch (err) {
        return jsonSafe({ ok: false, error: String((err && err.message) || err) });
      }
    },
    isConcurrencySafe: () => false,
  };

  let globalRegistered = false;

  /** 服务到位后统一收口：刷新诊断字段、把等着绑的会话重绑一遍、必要时补全局注册。 */
  const onServicesReady = () => {
    state.services.tools = Boolean(tool);
    state.services.systemPrompt = Boolean(prompt);
    state.services.agents = Boolean(agents);
    state.services.webServer = Boolean(webServer);
    for (const id of wanted) {
      if (bound.has(id)) continue;
      const agent = resolveAgent(id);
      if (agent) bindAgent(agent);
    }
    if (state.scope === "global" && tool && !globalRegistered) {
      if (prompt) {
        try {
          disposers.push(prompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: PROTOCOL }));
        } catch (err) {
          state.toolError = `section: ${(err && err.message) || err}`;
        }
      }
      try {
        disposers.push(tool.register(definition));
        state.toolOk = true;
        globalRegistered = true;
        state.bindError = null;
      } catch (err) {
        state.toolError = `register: ${(err && err.message) || err}`;
      }
    }
  };

  // cordis 的服务是懒注入的：ctx.get 在 apply 那一刻常常拿不到，
  // 必须用 ctx.inject 等回调（回调就是「该服务可用」的时刻）。
  if (typeof ctx.inject === "function") {
    ctx.inject(["tools"], (scope) => {
      tool = (scope && scope.tools) || (scope && scope.get ? scope.get("tools") : null);
      onServicesReady();
    });
    ctx.inject(["systemPrompt"], (scope) => {
      prompt = (scope && scope.systemPrompt) || (scope && scope.get ? scope.get("systemPrompt") : null);
      onServicesReady();
    });
    ctx.inject(["agents"], (scope) => {
      agents = (scope && scope.agents) || (scope && scope.get ? scope.get("agents") : null);
      onServicesReady();
    });
  }
  onServicesReady();


  if (webServer) mount();
  else if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (scope) => {
      webServer = scope.webServer || (scope.get ? scope.get("webServer") : null);
      if (webServer) {
        state.routeError = null;
        mount();
      }
    });
  }


  scheduleUpdateCheck();

  // 诊断并进了 /canvas-api 的 prefix 路由里（宿主的 register 只认 prefix/exact 两种，
  // 单独注册 exact 在部分版本上不生效，之前这个接口一直 404）

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        /* ignore */
      }
    }
  };
}

