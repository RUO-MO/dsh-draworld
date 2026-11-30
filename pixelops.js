/**
 * 宿主侧像素任务实现：crop / ref / pick / palette / trace / copy / fill / compare。
 * 依赖 ./pixels.js（纯 JS 解码、光栅化、折线、聚类）；不依赖浏览器。
 */
import path from "node:path";
import {
  loadImage, inkMask, blurMask, marchingSquares, stitchSegments, rdp, traceInk,
  kmeansColors, polygonArea, pointInPolygon, pathWidths, rasterDoc, cropSurface, zoomSurface,
  encodePng, makeSurface, toHex, inkDistance, pathPointWidths, posterizeFills,
} from "./pixels.js";

const dataUrlOf = (surf) => `data:image/png;base64,${encodePng(surf.data, surf.w, surf.h).toString("base64")}`;

/** 某点的亮度（0~255），越界就夹回边缘。 */
function lumAt(data, w, h, x, y) {
  const xi = Math.max(0, Math.min(w - 1, Math.round(x)));
  const yi = Math.max(0, Math.min(h - 1, Math.round(y)));
  const i = (yi * w + xi) * 4;
  return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
}

// ------------------------------------------------------------------ 笔触复刻管线
/**
 * 复刻的五步（0.1.42）：不再是「按网格采样、每格铺一根短线」，而是按画师的次序分层。
 *
 *   ① 铺底：k-means 把参考图并成 4~6 个大色区，用**大色块 fill** 铺满剪影
 *           （十几个多边形，不是几千笔）——先有「画完七成」的骨架，也彻底堵住白底露缝。
 *   ② 塑形：沿**结构张量**方向场铺中大笔触，跨 2~4 格、宽而半透明，
 *           笔迹顺着形体走向弯，而不是沿像素网格横平竖直地扫。
 *   ③ 过渡：只在梯度带（明暗交界）补中间色，冷暖两色都从原图采，隔格交替。
 *   ④ 收边：拿色阶边界 trace 出的轮廓落**短线**，短、硬、沿切线方向——这一步决定画面干不干净。
 *   ⑤ 点睛：只在最亮、对比最强的地方点极小的高光笔，笔数少但视觉权重最大。
 *
 * 五步各成一层（可单独显隐/重跑），笔刷由大到小。方向场是结构张量的主轴旋转 90°：
 * 张量主轴在边缘处垂直于边缘，旋转后正好平行于边缘；在平缓的渐变区给出形体的流动方向。
 * 它不是亮度梯度本身，所以不会在明暗交界处横着甩笔。
 */

const PAINT_STAGES = [
  { key: "base", name: "铺底", kind: "fill" },
  { key: "block", name: "塑形", kind: "brush", brush: "flat" },
  { key: "blend", name: "过渡", kind: "brush", brush: "softround" },
  { key: "edge", name: "收边", kind: "brush", brush: "liner" },
  { key: "accent", name: "点睛", kind: "brush", brush: "glow" },
];
const PAINT_STAGE_KEYS = PAINT_STAGES.map((s) => s.key);

const hex2 = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
const rgbLum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
const rgbHex = (r, g, b) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;

function hexLum(hex) {
  const s = String(hex || "").replace("#", "");
  if (s.length < 6) return 255;
  return rgbLum(parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16));
}

/** 把颜色往 target 混 t（0~1），压暗轮廓线用。 */
function mixToward(rgb, target, t) {
  return rgb.map((v, i) => Math.round(v + (target[i] - v) * t));
}

/** "base,block,edge" → Set；空值给全部五步。 */
function parsePaintStages(value) {
  const raw = Array.isArray(value) ? value.join(",") : String(value || "");
  const words = raw.toLowerCase().split(/[,\s|]+/).filter(Boolean);
  if (words.length === 0) return new Set(PAINT_STAGE_KEYS);
  const aliases = {
    under: "base", base: "base", fill: "base",
    block: "block", shape: "block",
    blend: "blend", transition: "blend",
    edge: "edge", line: "edge", outline: "edge",
    accent: "accent", highlight: "accent", light: "accent",
  };
  const out = new Set();
  for (const word of words) {
    const key = aliases[word] || word;
    if (PAINT_STAGE_KEYS.includes(key)) out.add(key);
  }
  return out.size ? out : new Set(PAINT_STAGE_KEYS);
}

/** 候选笔触等比抽稀：总量封顶时整幅一起稀，而不是从上往下画满就停。 */
function subsample(list, cap) {
  if (list.length <= cap) return list;
  const out = [];
  const stepN = list.length / cap;
  for (let i = 0; i < cap; i += 1) out.push(list[Math.floor(i * stepN)]);
  return out;
}

/** 把笔迹两端落在纯白背景上的点剪掉，只保留落在形体上的那一段。 */
function trimOnWhite(points, d, w, h, cut = 248) {
  const onWhite = points.map((p) => lumAt(d, w, h, p[0], p[1]) >= cut);
  let bestStart = -1;
  let bestLen = 0;
  let start = -1;
  for (let i = 0; i <= points.length; i += 1) {
    const solid = i < points.length && !onWhite[i];
    if (solid && start < 0) start = i;
    if (!solid && start >= 0) {
      const len = i - start;
      if (len > bestLen) {
        bestLen = len;
        bestStart = start;
      }
      start = -1;
    }
  }
  return bestLen >= 2 ? points.slice(bestStart, bestStart + bestLen) : [];
}

/**
 * 在 (cx,cy) 周围取一格：均色、白占比（判断背景/留白）、最亮与最暗像素。
 * stride 间隔取样，整幅复刻时不能逐像素读。
 */
function paintSample(d, w, h, cx, cy, size, whiteCut) {
  const half = Math.max(1, Math.round(size / 2));
  const stride = Math.max(1, Math.round(size / 10));
  let r = 0, g = 0, b = 0, n = 0, white = 0, lumSum = 0;
  let ir = 0, ig = 0, ib = 0, ink = 0;
  let maxLum = -1, minLum = 256, inkMaxLum = -1;
  let bright = [255, 255, 255], dark = [0, 0, 0], inkBright = [255, 255, 255];
  for (let y = Math.round(cy) - half; y <= Math.round(cy) + half; y += stride) {
    for (let x = Math.round(cx) - half; x <= Math.round(cx) + half; x += stride) {
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const i = (y * w + x) * 4;
      if (d[i + 3] < 16) continue;
      const l = rgbLum(d[i], d[i + 1], d[i + 2]);
      r += d[i]; g += d[i + 1]; b += d[i + 2];
      n += 1;
      lumSum += l;
      if (l >= whiteCut) white += 1;
      else {
        // 非白像素单独平均：浅色衣袍的格子里混进大量白底，混着平均会整片发灰
        ir += d[i]; ig += d[i + 1]; ib += d[i + 2];
        ink += 1;
        if (l > inkMaxLum) {
          inkMaxLum = l;
          inkBright = [d[i], d[i + 1], d[i + 2]];
        }
      }
      if (l > maxLum) {
        maxLum = l;
        bright = [d[i], d[i + 1], d[i + 2]];
      }
      if (l < minLum) {
        minLum = l;
        dark = [d[i], d[i + 1], d[i + 2]];
      }
    }
  }
  if (n === 0) return null;
  return {
    rgb: [r / n, g / n, b / n],
    hex: rgbHex(r / n, g / n, b / n),
    // 落笔优先用这个（不含白底）
    inkRgb: ink ? [ir / ink, ig / ink, ib / ink] : [r / n, g / n, b / n],
    inkHex: ink ? rgbHex(ir / ink, ig / ink, ib / ink) : rgbHex(r / n, g / n, b / n),
    inkN: ink,
    inkFrac: ink / n,
    inkMaxLum,
    inkBright,
    lum: lumSum / n,
    whiteFrac: white / n,
    maxLum,
    minLum,
    bright,
    dark,
  };
}

/**
 * 结构张量方向场：对亮度求梯度，累加 J = [[Ix²,IxIy],[IxIy,Iy²]] 并平滑，
 * 取最大特征向量的角度 φ，再旋 90° 得到等色线/形体走向。
 * 返回按 grid 采样的方向向量、梯度强度 mag 与相干度 coh。
 */
function buildDirectionField(cut, grid) {
  const { w, h, data } = cut;
  const lum = new Float32Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    lum[p] = data[i + 3] < 16 ? 255 : rgbLum(data[i], data[i + 1], data[i + 2]);
  }
  const boxBlur = (src) => {
    const out = new Float32Array(src.length);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            sum += src[yy * w + xx];
            n += 1;
          }
        }
        out[y * w + x] = sum / n;
      }
    }
    return out;
  };
  let smooth = lum;
  for (let pass = 0; pass < 2; pass += 1) smooth = boxBlur(smooth);

  const gw = Math.max(1, Math.ceil(w / grid));
  const gh = Math.max(1, Math.ceil(h / grid));
  const txx = new Float32Array(gw * gh);
  const txy = new Float32Array(gw * gh);
  const tyy = new Float32Array(gw * gh);
  const at = (x, y) => smooth[Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))];
  for (let gy = 0; gy < gh; gy += 1) {
    for (let gx = 0; gx < gw; gx += 1) {
      const cx = gx * grid + grid / 2;
      const cy = gy * grid + grid / 2;
      const span = Math.max(2, Math.round(grid / 2) + 2);
      let xx = 0, xy = 0, yy = 0, n = 0;
      for (let dy = -span; dy <= span; dy += 2) {
        for (let dx = -span; dx <= span; dx += 2) {
          const x = Math.round(cx + dx);
          const y = Math.round(cy + dy);
          if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
          const gxv = (at(x + 1, y) - at(x - 1, y)) / 2;
          const gyv = (at(x, y + 1) - at(x, y - 1)) / 2;
          xx += gxv * gxv;
          xy += gxv * gyv;
          yy += gyv * gyv;
          n += 1;
        }
      }
      const idx = gy * gw + gx;
      txx[idx] = n ? xx / n : 0;
      txy[idx] = n ? xy / n : 0;
      tyy[idx] = n ? yy / n : 0;
    }
  }
  // 张量场再平滑两遍：方向才连成片，不会一笔一个方向
  const smoothTensor = (src) => {
    const out = new Float32Array(src.length);
    for (let gy = 0; gy < gh; gy += 1) {
      for (let gx = 0; gx < gw; gx += 1) {
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const yy = gy + dy;
          if (yy < 0 || yy >= gh) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            const xx = gx + dx;
            if (xx < 0 || xx >= gw) continue;
            sum += src[yy * gw + xx];
            n += 1;
          }
        }
        out[gy * gw + gx] = sum / n;
      }
    }
    return out;
  };
  for (let pass = 0; pass < 2; pass += 1) {
    txx.set(smoothTensor(txx));
    txy.set(smoothTensor(txy));
    tyy.set(smoothTensor(tyy));
  }
  const dirX = new Float32Array(gw * gh);
  const dirY = new Float32Array(gw * gh);
  const mag = new Float32Array(gw * gh);
  const coh = new Float32Array(gw * gh);
  for (let i = 0; i < gw * gh; i += 1) {
    const xx = txx[i];
    const xy = txy[i];
    const yy = tyy[i];
    const tr = xx + yy;
    const diff = xx - yy;
    const disc = Math.sqrt(diff * diff + 4 * xy * xy);
    const phi = 0.5 * Math.atan2(2 * xy, diff);
    dirX[i] = Math.cos(phi + Math.PI / 2);
    dirY[i] = Math.sin(phi + Math.PI / 2);
    mag[i] = Math.sqrt(tr);
    coh[i] = tr > 1e-6 ? disc / (tr + 1e-6) : 0;
  }
  return { gw, gh, grid, dx: dirX, dy: dirY, mag, coh };
}

/** 双线性取方向场：方向按向量插值，避免 ±π 跳变。 */
function sampleField(field, x, y) {
  const fx = x / field.grid - 0.5;
  const fy = y / field.grid - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const cell = (gx, gy) => {
    const cx = Math.max(0, Math.min(field.gw - 1, gx));
    const cy = Math.max(0, Math.min(field.gh - 1, gy));
    return cy * field.gw + cx;
  };
  const i00 = cell(x0, y0);
  const i10 = cell(x0 + 1, y0);
  const i01 = cell(x0, y0 + 1);
  const i11 = cell(x0 + 1, y0 + 1);
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  const vx = field.dx[i00] * w00 + field.dx[i10] * w10 + field.dx[i01] * w01 + field.dx[i11] * w11;
  const vy = field.dy[i00] * w00 + field.dy[i10] * w10 + field.dy[i01] * w01 + field.dy[i11] * w11;
  const len = Math.hypot(vx, vy) || 1;
  return {
    angle: Math.atan2(vy, vx),
    dx: vx / len,
    dy: vy / len,
    mag: field.mag[i00] * w00 + field.mag[i10] * w10 + field.mag[i01] * w01 + field.mag[i11] * w11,
    coh: field.coh[i00] * w00 + field.coh[i10] * w10 + field.coh[i01] * w01 + field.coh[i11] * w11,
  };
}

/** 角度插值（走短弧），让笔迹顺着方向场慢慢弯。 */
function blendAngle(a, b, t) {
  const d = ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  return a + d * t;
}

/** 单步转角上限：方向场在噪声处会 180° 翻转，不夹住就会画出「之」字。 */
function clampTurn(a, b, maxTurn) {
  const d = ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  return a + Math.max(-maxTurn, Math.min(maxTurn, d));
}

/** 从 (x,y) 出发沿方向场走一条有弧度的笔迹（中心向两端走）。 */
function paintFlowPath(field, w, h, x, y, length, angle, count) {
  const seg = length / Math.max(1, count - 1);
  const half = Math.max(1, Math.round(count / 2));
  const maxTurn = 0.18;
  const forward = [[x, y]];
  let px = x;
  let py = y;
  let a = angle;
  for (let i = 1; i <= half; i += 1) {
    const f = sampleField(field, px, py);
    // 相干度低（平缓区）就少拐弯，相干度高（边缘/褶皱）才跟着方向场走；单步最多转 0.18 rad
    a = clampTurn(a, blendAngle(a, f.angle, 0.1 + 0.5 * f.coh), maxTurn);
    px += Math.cos(a) * seg;
    py += Math.sin(a) * seg;
    forward.push([px, py]);
  }
  const back = [];
  px = x;
  py = y;
  a = angle + Math.PI;
  for (let i = 1; i < half; i += 1) {
    const f = sampleField(field, px, py);
    a = clampTurn(a, blendAngle(a, f.angle + Math.PI, 0.1 + 0.5 * f.coh), maxTurn);
    px += Math.cos(a) * seg;
    py += Math.sin(a) * seg;
    back.push([px, py]);
  }
  const all = back.reverse().concat(forward).map((p) => [
    Math.max(0, Math.min(w - 1, Math.round(p[0]))),
    Math.max(0, Math.min(h - 1, Math.round(p[1]))),
  ]);
  // 去掉相邻重复点（draw 会丢掉少于 2 点的笔）
  return all.filter((p, i) => i === 0 || p[0] !== all[i - 1][0] || p[1] !== all[i - 1][1]);
}

/**
 * 铺底层：色阶量化后的色块（大色块 fill），不是笔触。
 * 背景白（面积很大且接近纯白）跳过，白衣服/白发的小块保留。
 */
function paintBaseFromBitmap(cut, rect, opts) {
  const { w, h } = cut;
  const res = posterizeFills(cut.data, w, h, {
    colors: Math.max(3, Math.min(8, Math.round(Number(opts.baseColors) || 6))),
    minArea: Math.max(40, Math.round(Number(opts.baseMinArea) || (w * h) / 1500)),
    tolerance: Math.max(0.5, Number(opts.baseTolerance) || 1.4),
    maxFills: Math.max(4, Math.min(48, Math.round(Number(opts.baseFills) || 18))),
    denoise: 1,
    thinKeep: 60,
    // 收边层要用的色阶边界
    lines: opts.wantEdge === true,
    minLength: Number(opts.edgeMinLength) || 24,
    maxLines: Math.max(1, Number(opts.edgeMaxLines) || 1800),
  });
  const limit = Math.max(1, Math.min(48, Math.round(Number(opts.baseFills) || 18)));
  const fills = res.fills
    .filter((f) => !(hexLum(f.color) > 246 && f.area > w * h * 0.4))
    .slice(0, limit)
    .map((f) => ({
      color: f.color,
      points: f.points.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]),
      holes: [],
      area: f.area,
    }));
  return { fills, paths: res.paths || [], stats: res.stats || null };
}

/**
 * 五步复刻主函数（宿主侧；有面板时也优先走这里，保证两条路径同一结果）。
 * 返回 { stages, total, stats }：
 *   stages[i] = { key, name, kind:"fill"|"brush", brush, fills|strokes, stats }
 * 坐标已经是画布坐标。
 */
function paintStrokesFromBitmap(cut, rect, palette, opts = {}) {
  const { w, h, data } = cut;
  const enabled = parsePaintStages(opts.stages);
  const step = Math.max(6, Math.min(30, Math.round(Number(opts.step) || 12)));
  const maxStrokes = Math.max(300, Math.min(20000, Number(opts.maxStrokes) || 3000));
  const whiteCut = Math.min(252, Math.max(225, opts.minLum === undefined ? 244 : Number(opts.minLum)));
  let seed = 20261130;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const field = buildDirectionField(cut, Math.max(8, Math.round(step * 1.0)));
  const stages = [];
  // 各阶段预算先分好，不能按顺序「先到先得」——否则最后一层点睛永远拿 0。
  const caps = {
    block: Math.min(200, Math.round(maxStrokes * 0.12)),
    blend: Math.min(320, Math.round(maxStrokes * 0.16)),
    edge: Math.min(420, Math.round(maxStrokes * 0.16)),
    accent: Math.min(80, Math.round(maxStrokes * 0.05)),
  };

  const needQuant = enabled.has("base") || enabled.has("edge");
  const quant = needQuant ? paintBaseFromBitmap(cut, rect, { ...opts, wantEdge: enabled.has("edge") }) : null;

  // ① 铺底
  if (enabled.has("base")) {
    const fills = quant ? quant.fills : [];
    stages.push({
      key: "base",
      name: "铺底",
      kind: "fill",
      brush: null,
      fills,
      stats: { items: fills.length, fills: fills.length, colorCount: quant && quant.stats ? quant.stats.colorCount : null },
    });
  }

  // ② 塑形：中大笔，沿方向场，跨 2~4 格。先收全部候选，再整幅等比抽稀，
  //    否则顶层扫满就停，画面会变成「上半身有笔、下半身只有铺底」。
  if (enabled.has("block")) {
    const cap = caps.block;
    const gap = Math.max(20, Math.round(step * 2.8));
    const cands = [];
    for (let y = gap * 0.5; y < h; y += gap) {
      for (let x = gap * 0.5; x < w; x += gap) {
        const px = x + (rnd() - 0.5) * gap * 0.35;
        const py = y + (rnd() - 0.5) * gap * 0.35;
        const s = paintSample(data, w, h, px, py, gap * 0.8, whiteCut);
        // 一半以上是白底的格子不落笔（白袍靠铺底/收边，不靠白笔）
        if (!s || s.whiteFrac > 0.45 || s.inkN === 0) continue;
        if (hexLum(s.inkHex) > 236) continue;
        cands.push({ x: px, y: py, s, f: sampleField(field, px, py) });
      }
    }
    const picked = subsample(cands, cap);
    const strokes = picked.map((c) => {
      const len = gap * (2.0 + 0.8 * rnd());
      const width = Math.max(8, gap * (0.6 + 0.2 * rnd()));
      const points = trimOnWhite(paintFlowPath(field, w, h, c.x, c.y, len, c.f.angle, 7), data, w, h);
      if (points.length < 2) return null;
      return {
        color: c.s.inkHex,
        size: Number(width.toFixed(2)),
        opacity: Number((0.24 + 0.12 * rnd()).toFixed(2)),
        points,
      };
    }).filter(Boolean);
    // 同一层里也从浅到深落笔，浅色先铺、深色后压
    strokes.sort((a, b) => hexLum(a.color) - hexLum(b.color));
    stages.push({ key: "block", name: "塑形", kind: "brush", brush: "flat", taper: true, minSize: 0.35, strokes, stats: { items: strokes.length, strokes: strokes.length, candidates: cands.length } });
  }

  // ③ 过渡：只在梯度带，冷暖两色从原图采、隔格交替
  if (enabled.has("blend")) {
    const cap = caps.blend;
    const gap = Math.max(7, Math.round(step * 1.2));
    const cands = [];
    for (let y = gap * 0.5; y < h; y += gap) {
      for (let x = gap * 0.5; x < w; x += gap) {
        const px = x + (rnd() - 0.5) * gap * 0.5;
        const py = y + (rnd() - 0.5) * gap * 0.5;
        const s = paintSample(data, w, h, px, py, gap * 0.8, whiteCut);
        if (!s || s.whiteFrac > 0.5 || s.inkN === 0) continue;
        if (hexLum(s.inkHex) > 236) continue;
        const f = sampleField(field, px, py);
        if (f.mag < 9) continue; // 只补明暗交界/结构转折
        // 沿走向前后各采一次原图色，隔格换冷暖
        const ox = Math.cos(f.angle) * gap * 1.4;
        const oy = Math.sin(f.angle) * gap * 1.4;
        const flip = ((x / gap | 0) + (y / gap | 0)) % 2 === 0;
        const s2 = paintSample(data, w, h, px + (flip ? ox : -ox), py + (flip ? oy : -oy), gap * 0.65, whiteCut);
        const warm = s2 && s2.inkN > 0 && s2.whiteFrac < 0.9 ? s2 : s;
        cands.push({ x: px, y: py, s: flip ? s : warm, f });
      }
    }
    const picked = subsample(cands, cap);
    const strokes = picked.map((c) => {
      const len = gap * (1.6 + 0.9 * rnd());
      const width = Math.max(3, gap * (0.45 + 0.2 * rnd()));
      const points = trimOnWhite(paintFlowPath(field, w, h, c.x, c.y, len, c.f.angle, 6), data, w, h);
      if (points.length < 2) return null;
      return {
        color: c.s.inkHex,
        size: Number(width.toFixed(2)),
        opacity: Number((0.45 + 0.18 * rnd()).toFixed(2)),
        points,
      };
    }).filter(Boolean);
    strokes.sort((a, b) => hexLum(a.color) - hexLum(b.color));
    stages.push({ key: "blend", name: "过渡", kind: "brush", brush: "softround", taper: true, minSize: 0.45, strokes, stats: { items: strokes.length, strokes: strokes.length, candidates: cands.length } });
  }

  // ④ 收边：色阶边界折线 → 沿切线的短硬笔。
  //    只留「两侧真有色差」的边界（轮廓与强转折），平滑渐变里的色阶接缝不描，
  //    否则整幅会糊上一层碎线。候选也整幅抽稀，避免只描到上半身。
  if (enabled.has("edge") && quant && quant.paths.length) {
    const cap = caps.edge;
    const gap = Math.max(6, Math.round(step * 0.9));
    // 按「整条轮廓」收集，而不是打散成点：收边要的是连续的线，不是虚线。
    const paths = [];
    for (const path of quant.paths) {
      const items = [];
      let carry = 0;
      for (let i = 1; i < path.length; i += 1) {
        const ax = path[i - 1][0];
        const ay = path[i - 1][1];
        const bx = path[i][0];
        const by = path[i][1];
        const segLen = Math.hypot(bx - ax, by - ay);
        if (segLen < 0.01) continue;
        while (carry <= segLen) {
          const t = carry / segLen;
          const lx = ax + (bx - ax) * t;
          const ly = ay + (by - ay) * t;
          const angle = Math.atan2(by - ay, bx - ax);
          const s = paintSample(data, w, h, lx, ly, 3, whiteCut);
          if (s && s.inkN > 0) {
            // 垂直于轮廓各取一点：两侧颜色差太小说明只是渐变里的色阶接缝
            const perp = angle + Math.PI / 2;
            const ox = Math.cos(perp) * 4;
            const oy = Math.sin(perp) * 4;
            const a = paintSample(data, w, h, lx + ox, ly + oy, 2, whiteCut);
            const b = paintSample(data, w, h, lx - ox, ly - oy, 2, whiteCut);
            const diff = a && b
              ? Math.hypot(a.rgb[0] - b.rgb[0], a.rgb[1] - b.rgb[1], a.rgb[2] - b.rgb[2])
              : 0;
            if (diff >= 40) items.push({ lx, ly, angle, s, diff });
          }
          carry += gap;
        }
        carry -= segLen;
      }
      if (items.length) paths.push({ items, score: items.reduce((n, it) => n + it.diff, 0) });
    }
    paths.sort((a, b) => b.score - a.score);
    const strokes = [];
    for (const path of paths) {
      if (strokes.length >= cap) break;
      for (const c of path.items) {
        if (strokes.length >= cap) break;
        const dark = mixToward(c.s.dark, [20, 20, 20], 0.45);
        const len = 9 + rnd() * 7;
        const half = len / 2;
        const jitter = (rnd() - 0.5) * 0.14;
        const ca = Math.cos(c.angle + jitter);
        const sa = Math.sin(c.angle + jitter);
        strokes.push({
          color: rgbHex(dark[0], dark[1], dark[2]),
          size: Number((1.5 + rnd() * 1).toFixed(2)),
          opacity: Number((0.72 + 0.18 * rnd()).toFixed(2)),
          points: [
            [Math.round(rect.x + c.lx - ca * half), Math.round(rect.y + c.ly - sa * half)],
            [Math.round(rect.x + c.lx + ca * half), Math.round(rect.y + c.ly + sa * half)],
          ],
        });
      }
    }
    strokes.sort((a, b) => hexLum(a.color) - hexLum(b.color));
    stages.push({ key: "edge", name: "收边", kind: "brush", brush: "liner", taper: false, strokes, stats: { items: strokes.length, strokes: strokes.length, paths: paths.length } });
  }

  // ⑤ 点睛：最亮、对比最强的点，小笔高光（用非白像素里最亮的那颗，白底不算）
  if (enabled.has("accent")) {
    const cap = caps.accent;
    const gap = Math.max(6, Math.round(step * 0.8));
    const cands = [];
    for (let y = gap * 0.5; y < h; y += gap) {
      for (let x = gap * 0.5; x < w; x += gap) {
        const s = paintSample(data, w, h, x, y, gap * 0.9, whiteCut);
        if (!s || s.inkN === 0 || s.whiteFrac > 0.8) continue;
        const contrast = s.inkMaxLum - s.minLum;
        const score = s.inkMaxLum - 150 + contrast * 0.5;
        if (s.inkMaxLum < 170 || contrast < 40 || score < 40) continue;
        cands.push({ x, y, s, score });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    const minDist = Math.max(14, step * 1.4);
    const chosen = [];
    const strokes = [];
    for (const cand of cands) {
      if (strokes.length >= cap) break;
      if (chosen.some((c) => Math.hypot(c.x - cand.x, c.y - cand.y) < minDist)) continue;
      const f = sampleField(field, cand.x, cand.y);
      const points = paintFlowPath(field, w, h, cand.x, cand.y, 3 + rnd() * 4, f.angle, 3);
      if (points.length < 2) continue;
      chosen.push(cand);
      strokes.push({
        color: rgbHex(cand.s.inkBright[0], cand.s.inkBright[1], cand.s.inkBright[2]),
        size: Number((1.6 + rnd() * 1.8).toFixed(2)),
        opacity: Number((0.8 + 0.15 * rnd()).toFixed(2)),
        points,
      });
    }
    stages.push({ key: "accent", name: "点睛", kind: "brush", brush: "glow", taper: true, minSize: 0.5, strokes, stats: { items: strokes.length, strokes: strokes.length, candidates: cands.length } });
  }

  const total = stages.reduce((n, s) => n + (s.kind === "fill" ? s.fills.length : s.strokes.length), 0);
  return {
    stages,
    total,
    stats: {
      step,
      maxStrokes,
      field: { grid: field.grid, cells: field.gw * field.gh },
      stages: stages.map((s) => ({
        key: s.key,
        name: s.name,
        kind: s.kind,
        items: s.kind === "fill" ? s.fills.length : s.strokes.length,
        points: s.kind === "fill" ? 0 : s.strokes.reduce((n, x) => n + x.points.length, 0),
      })),
      total,
      capped: stages.reduce((n, s) => n + (s.kind === "fill" ? s.fills.length : s.strokes.length), 0) >= maxStrokes,
      disabled: PAINT_STAGE_KEYS.filter((k) => !enabled.has(k)),
    },
  };
}

function refLayer(doc, wanted) {
  const layers = (doc.layers || []).filter((l) => l.image);
  if (wanted) return layers.find((l) => l.id === wanted || l.name === wanted) || null;
  return layers.find((l) => l.visible !== false) || layers[0] || null;
}

function clampRect(rect, w, h) {
  const r = rect || {};
  const x = Math.max(0, Math.min(w - 1, Math.round(Number(r.x) || 0)));
  const y = Math.max(0, Math.min(h - 1, Math.round(Number(r.y) || 0)));
  const cw = Math.max(1, Math.min(w - x, Math.round(Number(r.w) || w)));
  const ch = Math.max(1, Math.min(h - y, Math.round(Number(r.h) || h)));
  return { x, y, w: cw, h: ch };
}

/** 只画参考图那一层，得到整幅位图。 */
async function refSurface(doc, resolve, params) {
  const layer = refLayer(doc, params.layer);
  if (!layer) throw new Error("画布上没有可用的参考图：先 import 一张");
  const img = await loadImage(resolve(layer.image.file));
  const surf = makeSurface(doc.width || 1024, doc.height || 1024);
  const { blitImage } = await import("./pixels.js");
  blitImage(surf, img, layer.image.x || 0, layer.image.y || 0, layer.image.w || img.width, layer.image.h || img.height);
  return surf;
}

export async function runHeadless(kind, params, doc, resolve) {
  const W = doc.width || 1024;
  const H = doc.height || 1024;
  if (kind === "crop") {
    const rect = clampRect(params.rect, W, H);
    const zoom = Math.max(1, Math.min(8, Math.round(Number(params.zoom) || 1)));
    let surf;
    if (params.layer) {
      const one = { ...doc, layers: (doc.layers || []).filter((l) => l.id === params.layer || l.name === params.layer) };
      surf = await rasterDoc(one, { resolve });
    } else {
      surf = await rasterDoc(doc, { resolve });
    }
    const cut = cropSurface(surf, rect);
    const zoomed = zoomSurface(cut, zoom);
    return { ok: true, dataUrl: dataUrlOf(zoomed), rect, zoom, layer: params.layer || null, width: zoomed.w, height: zoomed.h, headless: true };
  }
  if (kind === "ref") {
    const layer = refLayer(doc, params.layer);
    if (!layer) throw new Error(params.layer ? `没有这个图片层：${params.layer}` : "画布上还没有图片层，先 action=import");
    const img = await loadImage(resolve(layer.image.file));
    const surf = makeSurface(img.width, img.height);
    const { blitImage } = await import("./pixels.js");
    blitImage(surf, img, 0, 0, img.width, img.height);
    const rect = clampRect(params.rect || { x: 0, y: 0, w: img.width, h: img.height }, img.width, img.height);
    const cut = cropSurface(surf, rect);
    const zoomed = zoomSurface(cut, Math.max(1, Math.min(8, Math.round(Number(params.zoom) || 1))));
    return { ok: true, dataUrl: dataUrlOf(zoomed), rect, zoom: Number(params.zoom) || 1, width: zoomed.w, height: zoomed.h, headless: true };
  }
  if (kind === "pick") {
    const x = Math.round(Number(params.x));
    const y = Math.round(Number(params.y));
    const surf = params.on === "canvas" ? await rasterDoc(doc, { resolve }) : await refSurface(doc, resolve, params);
    if (x < 0 || y < 0 || x >= surf.w || y >= surf.h) throw new Error("坐标超出画布");
    const i = (y * surf.w + x) * 4;
    const data = surf.data;
    return {
      ok: true,
      x, y,
      hex: toHex(data[i], data[i + 1], data[i + 2]),
      rgb: [data[i], data[i + 1], data[i + 2]],
      alpha: data[i + 3] / 255,
      ink: data[i + 3] > 12 && (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) < 128,
      headless: true,
    };
  }
  if (kind === "palette") {
    const surf = await refSurface(doc, resolve, params);
    const rect = clampRect(params.rect, surf.w, surf.h);
    const cut = cropSurface(surf, rect);
    const k = Math.max(2, Math.min(8, Math.round(Number(params.k) || 6)));
    const colors = kmeansColors(cut.data, k);
    return { ok: true, colors, sampled: Math.round((rect.w * rect.h) / 2), rect, method: "kmeans", headless: true };
  }
  if (kind === "trace") {
    const surf = await refSurface(doc, resolve, params);
    const rect = clampRect(params.rect, surf.w, surf.h);
    const cut = cropSurface(surf, rect);
    const t = traceInk(cut.data, cut.w, cut.h, {
      mode: params.mode === "center" ? "center" : "edge",
      smooth: params.smooth,
      fit: params.fit === true,
      fitStep: params.fitStep,
      threshold: params.threshold,
      tolerance: params.tolerance,
      minLength: params.minLength,
      maxLines: params.maxLines,
    });
    const paths = t.paths.map((line) => line.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]));
    // 调 THRESHOLD/TOLERANCE/STEP 时得有反馈：给线宽分布和墨迹占比，
    // 不然只能肉眼反复试（0.1.38 之前 trace 只回 lines/points/dropped）。
    const mask = inkMask(cut.data, cut.w, cut.h, params.threshold);
    let inkPx = 0;
    for (let i = 0; i < mask.length; i += 1) inkPx += mask[i];
    const widths = pathWidths(mask, cut.w, cut.h, t.paths);
    const widthAvg = widths.length ? Number((widths.reduce((a, b) => a + b, 0) / widths.length).toFixed(2)) : null;
    const stats = {
      inkRatio: Number((inkPx / (cut.w * cut.h)).toFixed(4)),
      widthAvg,
      widthMin: widths.length ? Number(Math.min(...widths).toFixed(2)) : null,
      widthMax: widths.length ? Number(Math.max(...widths).toFixed(2)) : null,
      pointsPerLine: t.lines ? Number((t.points / t.lines).toFixed(1)) : null,
      droppedPct: t.lines + t.dropped > 0 ? Number((t.dropped / (t.lines + t.dropped) * 100).toFixed(1)) : null,
    };

    // widths=true：折线带上逐点压力（第 3 个数），让笔迹自己长成原图的粗细，
    // 而不是一条从头到尾同宽的「硬线」。pressure = 局部线宽 / p90 线宽，配合 size=sizeHint、minSize=0 用。
    let pathsWidth = null;
    let sizeHint = null;
    if (params.widths) {
      const dist = inkDistance(mask, cut.w, cut.h);
      const perPath = t.paths.map((line) => pathPointWidths(mask, cut.w, cut.h, line, dist));
      const all = perPath.reduce((acc, arr) => acc.concat(arr), []);
      all.sort((a, b) => a - b);
      const p90 = all.length ? all[Math.floor(all.length * 0.9)] : 1;
      sizeHint = Math.max(2, Math.round(p90));
      pathsWidth = t.paths.map((line, li) => line.map((p, k) => [
        Math.round(rect.x + p[0]),
        Math.round(rect.y + p[1]),
        Number(Math.min(1, Math.max(0.05, perPath[li][k] / sizeHint)).toFixed(3)),
      ]));
      stats.sizeHint = sizeHint;
      stats.widthP90 = Number(p90.toFixed(2));
    }

    return {
      ok: true, rect, paths, lines: t.lines, points: t.points, dropped: t.dropped,
      tolerance: t.tolerance, smooth: t.smooth, fit: t.fit, mode: t.mode, headless: true, stats,
      ...(pathsWidth ? { pathsWidth, sizeHint } : {}),
    };
  }
  if (kind === "copy") {
    const surf = await refSurface(doc, resolve, params);
    const rect = clampRect(params.rect, surf.w, surf.h);
    const cut = cropSurface(surf, rect);
    const mask = inkMask(cut.data, cut.w, cut.h, params.threshold);
    let inkPx = 0;
    for (let i = 0; i < mask.length; i += 1) inkPx += mask[i];
    const inkRatio = Number((inkPx / (cut.w * cut.h)).toFixed(3));
    const mode = params.mode === "center" || params.mode === "edge" ? params.mode : (inkRatio < 0.13 ? "center" : "edge");
    const t = traceInk(cut.data, cut.w, cut.h, {
      mode,
      smooth: params.smooth === undefined ? 2 : params.smooth,
      fit: params.fit === undefined ? true : params.fit,
      fitStep: params.fitStep || 3,
      threshold: params.threshold,
      tolerance: params.tolerance,
      minLength: params.minLength === undefined ? 16 : params.minLength,
      maxLines: params.maxLines || 160,
      maxPointsPerLine: params.maxPointsPerLine || 120,
    });
    const palette = kmeansColors(cut.data, Math.max(2, Math.min(8, Number(params.colors) || 6)));
    const paths = t.paths.map((line) => line.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]));
    const widths = pathWidths(inkMask(cut.data, cut.w, cut.h, params.threshold), cut.w, cut.h, t.paths);
    const lineWidth = widths.length ? Number((widths.reduce((a, b) => a + b, 0) / widths.length).toFixed(2)) : null;
    const wantFill = params.style === "flat" || params.style === "anime";
    const wantPaint = params.style === "paint";
    // 色块必须靠闭合轮廓；中心线模式下的路径是骨架，不闭合，所以填色另跑一遍边界追踪
    let edgeTrace = t;
    if (wantFill && mode === "center") {
      edgeTrace = traceInk(cut.data, cut.w, cut.h, {
        mode: "edge",
        smooth: params.smooth === undefined ? 2 : params.smooth,
        fit: false,
        threshold: params.threshold,
        tolerance: params.tolerance,
        minLength: params.minLength === undefined ? 16 : params.minLength,
        maxLines: params.maxLines || 160,
        maxPointsPerLine: params.maxPointsPerLine || 120,
      });
    }
    const fills = wantFill
      ? regionFillsFromBitmap(cut, edgeTrace, palette, { minFill: params.minFill, maxFills: params.maxFills || 40, rect })
      : [];
    const paint = wantPaint
      ? paintStrokesFromBitmap(cut, rect, palette, {
        step: params.paintStep,
        maxStrokes: params.maxStrokes,
        minLum: params.paintMinLum,
        stages: params.paintStages,
        baseColors: params.paintColors,
        baseFills: params.paintBlocks,
        baseMinArea: params.paintBaseMinArea,
        edgeMinLength: params.paintEdgeMinLength,
        edgeMaxLines: params.paintEdgeMaxLines,
      })
      : null;
    return {
      ok: true, rect, paths, widths, lineWidth, closed: t.closed, fills, palette, mode,
      smooth: t.smooth, fit: t.fit, inkRatio, lines: t.lines, points: t.points, dropped: t.dropped, headless: true,
      ...(paint ? { paint: paint.total, paintStages: paint.stages, paintStats: paint.stats } : {}),
    };
  }
  if (kind === "posterize") {
    const surf = await refSurface(doc, resolve, params);
    const rect = clampRect(params.rect, surf.w, surf.h);
    const cut = cropSurface(surf, rect);
    const res = posterizeFills(cut.data, cut.w, cut.h, {
      colors: params.colors,
      minArea: params.minArea,
      tolerance: params.tolerance,
      maxFills: params.maxFills,
      lines: params.lines === true,
      minLength: params.minLength,
      maxLines: params.maxLines,
    });
    const shift = (pts) => pts.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]);
    const fills = res.fills.map((f) => ({ color: f.color, points: shift(f.points), holes: (f.holes || []).map(shift), area: f.area }));
    const paths = res.paths.map(shift);
    return { ok: true, rect, fills, paths, stats: res.stats, headless: true };
  }
  if (kind === "fill") {
    const sx = Math.round(Number(params.x));
    const sy = Math.round(Number(params.y));
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx < 0 || sy < 0 || sx >= W || sy >= H) throw new Error("fill 的种子点超出画布");
    // 屏障只认笔迹（不含色块），否则第二次填会被自己的色块挡住
    const barrierDoc = { ...doc, layers: (doc.layers || []).map((l) => ({ ...l, image: null, strokes: (l.strokes || []).filter((s) => s.mode !== "fill") })) };
    const drawn = await rasterDoc(barrierDoc, { resolve, withImages: false });
    const barrier = new Uint8Array(W * H);
    for (let i = 0, p = 0; p < W * H; p += 1, i += 4) barrier[p] = drawn.data[i + 3] > 24 ? 1 : 0;
    if (barrier[sy * W + sx]) throw new Error("这个点落在线上：换一个区域内部的点");
    const rect = clampRect(params.rect, W, H);
    const region = new Uint8Array(W * H);
    const stack = [sy * W + sx];
    let count = 0;
    while (stack.length) {
      const q = stack.pop();
      if (region[q] || barrier[q]) continue;
      const x = q % W;
      const y = (q - x) / W;
      if (x < rect.x || y < rect.y || x >= rect.x + rect.w || y >= rect.y + rect.h) continue;
      region[q] = 1;
      count += 1;
      if (x > 0) stack.push(q - 1);
      if (x < W - 1) stack.push(q + 1);
      if (y > 0) stack.push(q - W);
      if (y < H - 1) stack.push(q + W);
    }
    if (count === 0) throw new Error("这个种子点没围出可填的区域");
    if (count > W * H * 0.62) throw new Error("这块区域连到了整片背景（超过画布 62%）：先有线稿，或者用 rect 缩小范围");
    const loops = stitchSegments(marchingSquares(region, W, H))
      .map((raw) => {
        const pts = raw.map((p) => [p[0] / 2, p[1] / 2]);
        // stitch 会把首点重复接在末尾；rdp 对首尾同点的折线会直接塌成两点
        if (pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1.5) pts.pop();
        return { pts: rdp(pts, 1.5) };
      })
      .map((v) => ({ ...v, area: polygonArea(v.pts) }))
      .filter((v) => v.area > 40)
      .sort((a, b) => b.area - a.area)
      .slice(0, 40);
    const parents = loops.map(() => -1);
    for (let i = 0; i < loops.length; i += 1) {
      const p0 = loops[i].pts[0];
      let best = -1;
      for (let j = 0; j < i; j += 1) {
        if (loops[j].area <= loops[i].area) continue;
        if (!pointInPolygon(p0[0], p0[1], loops[j].pts)) continue;
        if (best === -1 || loops[j].area < loops[best].area) best = j;
      }
      parents[i] = best;
    }
    const depths = loops.map((_, i) => {
      let d = 0;
      let p = parents[i];
      while (p !== -1 && d < 8) {
        d += 1;
        p = parents[p];
      }
      return d;
    });
    const polys = [];
    for (let i = 0; i < loops.length; i += 1) {
      if (depths[i] % 2 !== 0) continue;
      const holes = loops.filter((_, j) => parents[j] === i).slice(0, 10).map((hh) => hh.pts.map((p) => [Math.round(p[0]), Math.round(p[1])]));
      polys.push({ points: loops[i].pts.map((p) => [Math.round(p[0]), Math.round(p[1])]), holes, area: Math.round(loops[i].area) });
      if (polys.length >= 12) break;
    }
    let color = params.color || null;
    if (!color) {
      const ref = await refSurface(doc, resolve, params);
      const pal = kmeansColors(ref.data, 6, 4);
      const i = (sy * W + sx) * 4;
      const rgb = [ref.data[i], ref.data[i + 1], ref.data[i + 2]];
      let best = pal[0];
      let bestD = Infinity;
      for (const c of pal) {
        const d = (c.rgb[0] - rgb[0]) ** 2 + (c.rgb[1] - rgb[1]) ** 2 + (c.rgb[2] - rgb[2]) ** 2;
        if (d < bestD) { bestD = d; best = c; }
      }
      color = best ? best.hex : toHex(rgb[0], rgb[1], rgb[2]);
    }
    return { ok: true, seed: [sx, sy], area: count, color, polygons: polys, headless: true };
  }
  if (kind === "compare") {
    const rect = clampRect(params.rect, W, H);
    const ref = await refSurface(doc, resolve, params);
    const drawn = await rasterDoc({ ...doc, layers: (doc.layers || []).map((l) => ({ ...l, image: null })) }, { resolve, withImages: false });
    return compareSurfaces(ref, drawn, rect);
  }
  throw new Error(`无界面模式不支持这个像素任务：${kind}`);
}

/** 参考图 vs 当前画面：品红=漏画、青=多画，给出覆盖率与最漏的几块。 */
export function compareSurfaces(ref, drawn, rect) {
  const rd = ref.data;
  const dd = drawn.data;
  const diff = makeSurface(rect.w, rect.h);
  const out = diff.data;
  let refInk = 0;
  let drawInk = 0;
  let covered = 0;
  let extra = 0;
  let sumDiff = 0;
  const GRID = 32;
  const cells = new Map();
  for (let y = 0; y < rect.h; y += 1) {
    for (let x = 0; x < rect.w; x += 1) {
      const si = ((rect.y + y) * ref.w + (rect.x + x)) * 4;
      const di = (y * rect.w + x) * 4;
      const ra = rd[si + 3];
      const da = dd[si + 3];
      const isRef = ra > 12;
      const isDraw = da > 12;
      if (isRef) refInk += 1;
      if (isDraw) drawInk += 1;
      if (isRef && isDraw) {
        covered += 1;
        sumDiff += (Math.abs(rd[si] - dd[si]) + Math.abs(rd[si + 1] - dd[si + 1]) + Math.abs(rd[si + 2] - dd[si + 2])) / 3;
        out[di] = Math.round((rd[si] + dd[si]) / 2);
        out[di + 1] = Math.round((rd[si + 1] + dd[si + 1]) / 2);
        out[di + 2] = Math.round((rd[si + 2] + dd[si + 2]) / 2);
        out[di + 3] = 140;
      } else if (isRef) {
        out[di] = 255;
        out[di + 1] = 0;
        out[di + 2] = 255;
        out[di + 3] = 235;
        const key = `${Math.floor((x / rect.w) * GRID)},${Math.floor((y / rect.h) * GRID)}`;
        const cell = cells.get(key) || { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, n: 0 };
        cell.n += 1;
        if (rect.x + x < cell.x0) cell.x0 = rect.x + x;
        if (rect.y + y < cell.y0) cell.y0 = rect.y + y;
        if (rect.x + x > cell.x1) cell.x1 = rect.x + x;
        if (rect.y + y > cell.y1) cell.y1 = rect.y + y;
        cells.set(key, cell);
      } else if (isDraw) {
        out[di] = 0;
        out[di + 1] = 210;
        out[di + 2] = 255;
        out[di + 3] = 200;
        extra += 1;
      }
    }
  }
  const gaps = [...cells.values()].sort((a, b) => b.n - a.n).slice(0, 4).map((c) => ({
    x: Math.round(c.x0), y: Math.round(c.y0), w: Math.round(c.x1 - c.x0) + 1, h: Math.round(c.y1 - c.y0) + 1, missed: c.n,
  }));
  return {
    ok: true,
    dataUrl: dataUrlOf(diff),
    rect,
    metrics: {
      rect,
      refInkPixels: refInk,
      drawnInkPixels: drawInk,
      coveredPixels: covered,
      extraPixels: extra,
      coveragePct: refInk ? Number(((covered / refInk) * 100).toFixed(1)) : 100,
      extraPct: drawInk ? Number(((extra / drawInk) * 100).toFixed(1)) : 0,
      meanColorDiff: covered ? Number((sumDiff / covered).toFixed(1)) : null,
      topGaps: gaps,
    },
    headless: true,
  };
}

/** 闭合轮廓取内部主色（宿主版：按点在多边形内采样，不依赖 canvas 遮罩）。 */
function regionFillsFromBitmap(cut, traced, palette, opts = {}) {
  const minFill = Math.max(20, Number(opts.minFill) || 320);
  const maxFills = Math.max(1, Number(opts.maxFills) || 60);
  const cands = traced.paths
    .map((p, i) => ({ pts: p, closed: Boolean(traced.closed && traced.closed[i]), area: polygonArea(p) }))
    .filter((c) => c.closed && c.area >= minFill)
    .sort((a, b) => b.area - a.area);
  const parents = cands.map(() => -1);
  for (let i = 0; i < cands.length; i += 1) {
    const p0 = cands[i].pts[0];
    let best = -1;
    for (let j = 0; j < i; j += 1) {
      if (cands[j].area <= cands[i].area) continue;
      if (!pointInPolygon(p0[0], p0[1], cands[j].pts)) continue;
      if (best === -1 || cands[j].area < cands[best].area) best = j;
    }
    parents[i] = best;
  }
  const depths = cands.map((_, i) => {
    let d = 0;
    let p = parents[i];
    while (p !== -1 && d < 8) { d += 1; p = parents[p]; }
    return d;
  });
  const fills = [];
  for (const [ci, cand] of cands.entries()) {
    if (fills.length >= maxFills) break;
    if (depths[ci] % 2 !== 0) continue;
    const holes = cands.filter((_, j) => parents[j] === ci).slice(0, 10);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of cand.pts) {
      if (p[0] < x0) x0 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0];
      if (p[1] > y1) y1 = p[1];
    }
    if ((x1 - x0) * (y1 - y0) > cut.w * cut.h * 0.82) continue;
    const buckets = new Map();
    const step = 3;
    for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(cut.h - 1, Math.ceil(y1)); y += step) {
      for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(cut.w - 1, Math.ceil(x1)); x += step) {
        if (!pointInPolygon(x, y, cand.pts)) continue;
        if (holes.some((hh) => pointInPolygon(x, y, hh.pts))) continue;
        const i = (y * cut.w + x) * 4;
        if (cut.data[i + 3] < 32) continue;
        const key = ((cut.data[i] >> 3) << 10) | ((cut.data[i + 1] >> 3) << 5) | (cut.data[i + 2] >> 3);
        const cur = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0 };
        cur.r += cut.data[i];
        cur.g += cut.data[i + 1];
        cur.b += cut.data[i + 2];
        cur.n += 1;
        buckets.set(key, cur);
      }
    }
    if (buckets.size === 0) continue;
    const top = [...buckets.values()].sort((a, b) => b.n - a.n)[0];
    const rgb = [top.r / top.n, top.g / top.n, top.b / top.n];
    let best = palette[0];
    let bestD = Infinity;
    for (const c of palette) {
      const d = (c.rgb[0] - rgb[0]) ** 2 + (c.rgb[1] - rgb[1]) ** 2 + (c.rgb[2] - rgb[2]) ** 2;
      if (d < bestD) { bestD = d; best = c; }
    }
    const rect = opts.rect || { x: 0, y: 0 };
    fills.push({
      points: cand.pts.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]),
      holes: holes.map((hh) => hh.pts.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])])),
      color: best ? best.hex : toHex(Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])),
      area: Math.round(cand.area),
    });
  }
  return fills;
}

export { inkMask, blurMask, marchingSquares, stitchSegments, rdp };
