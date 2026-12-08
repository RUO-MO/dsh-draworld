/**
 * 宿主侧像素任务实现：crop / ref / pick / palette / trace / copy / fill / compare。
 * 依赖 ./pixels.js（纯 JS 解码、光栅化、折线、聚类）；不依赖浏览器。
 */
import path from "node:path";
import {
  loadImage, inkMask, blurMask, marchingSquares, stitchSegments, rdp, traceInk,
  kmeansColors, polygonArea, pointInPolygon, pathWidths, rasterDoc, cropSurface, zoomSurface,
  encodePng, makeSurface, toHex, inkDistance, pathPointWidths, posterizeFills, renderOps,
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
  { key: "base", name: "固有色平铺", kind: "fill" },
  { key: "block", name: "一级暗部", kind: "brush", brush: "hard" },
  { key: "blend", name: "二级暗部", kind: "brush", brush: "softround" },
  { key: "edge", name: "精线稿", kind: "brush", brush: "liner" },
  { key: "accent", name: "高光", kind: "brush", brush: "glow" },
  { key: "sketch", name: "构图草稿", kind: "brush", brush: "pencil" },
  { key: "lineColor", name: "线稿上色", kind: "brush", brush: "liner" },
  { key: "occlusion", name: "闭塞线", kind: "brush", brush: "hard" },
  { key: "lightblock", name: "铺光大关系", kind: "brush", brush: "softround" },
  { key: "texture", name: "材质纹理", kind: "brush", brush: "pencil" },
  { key: "iridescent", name: "镭射反光", kind: "brush", brush: "glow" },
  { key: "atmosphere", name: "氛围光效", kind: "brush", brush: "airbrush" },
  { key: "grade", name: "调色调整", kind: "grade" },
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

/** 颜色色度（两条对立色轴）：两条颜色只差色相时 ΔL 很小，但 Δchroma 会明显。 */
function chromaOf(r, g, b) {
  return [r - g, (r + g) / 2 - b];
}

/** "base,block,edge" → Set；空值给全部五步。 */
function parsePaintStages(value) {
  const raw = Array.isArray(value) ? value.join(",") : String(value || "");
  const words = raw.toLowerCase().split(/[,\s|]+/).filter(Boolean);
  if (words.length === 0) return new Set(PAINT_STAGE_KEYS);
  const aliases = {
    under: "base", base: "base", fill: "base",
    block: "block", shape: "block", shadow1: "block",
    blend: "blend", transition: "blend", shadow2: "blend",
    edge: "edge", line: "edge", outline: "edge",
    accent: "accent", highlight: "accent", light: "accent",
    sketch: "sketch", draft: "sketch",
    linecolor: "lineColor", colorline: "lineColor",
    occlusion: "occlusion", ao: "occlusion",
    lightblock: "lightblock", lighting: "lightblock",
    texture: "texture", grain: "texture",
    iridescent: "iridescent", rainbow: "iridescent",
    atmosphere: "atmosphere", ambient: "atmosphere",
    grade: "grade", tone: "grade",
  };
  const out = new Set();
  for (const word of words) {
    const key = aliases[word] || word;
    if (PAINT_STAGE_KEYS.includes(key)) out.add(key);
  }
  return out.size ? out : new Set(PAINT_STAGE_KEYS);
}

/**
 * 按「空间分桶 + 桶内按分数」抽稀：重要区域（脸、手、飘带）不会被整体稀释，
 * 同时保证每个分桶至少留 2 笔，不会出现整块空白。
 */
function pickWeighted(cands, cap, w, h, cols = 8, rows = 8) {
  if (cands.length <= cap) return cands;
  const buckets = Array.from({ length: cols * rows }, () => []);
  for (const c of cands) {
    const bx = Math.max(0, Math.min(cols - 1, Math.floor((c.x / w) * cols)));
    const by = Math.max(0, Math.min(rows - 1, Math.floor((c.y / h) * rows)));
    buckets[by * cols + bx].push(c);
  }
  const weights = buckets.map((list) => {
    let sum = 0;
    for (const c of list) sum += c.score;
    return sum + list.length * 0.5;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  const quotas = weights.map((wt, i) => {
    const ceil = Math.min(buckets[i].length, 2);
    return Math.max(ceil, Math.round((cap * wt) / totalWeight));
  });
  const out = [];
  for (let i = 0; i < buckets.length; i += 1) {
    if (buckets[i].length === 0) continue;
    buckets[i].sort((a, b) => b.score - a.score);
    out.push(...buckets[i].slice(0, Math.min(quotas[i], buckets[i].length)));
  }
  if (out.length > cap) {
    out.sort((a, b) => b.score - a.score);
    out.length = cap;
  } else if (out.length < cap) {
    const chosen = new Set(out);
    const rest = cands.filter((c) => !chosen.has(c)).sort((a, b) => b.score - a.score);
    out.push(...rest.slice(0, cap - out.length));
  }
  return out;
}

/** 把落笔在局部坐标里的笔迹两端、落在纯白背景上的点剪掉。 */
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

const toCanvas = (points, rect) => points.map((p) => [
  Math.round(rect.x + p[0]),
  Math.round(rect.y + p[1]),
  p[2] === undefined ? undefined : Number(p[2].toFixed(3)),
]);

/**
 * 取一格：白占比、非白主色（量化众数，不用均值——均值会把明暗混成泥）、
 * 最亮/最暗像素、局部对比。stride 最大 2，避免细结构被跳采。
 */
function paintSample(d, w, h, cx, cy, size, whiteCut) {
  const half = Math.max(1, Math.round(size / 2));
  const stride = size >= 24 ? 2 : 1;
  const buckets = new Map();
  let n = 0, white = 0, lumSum = 0;
  let maxLum = -1, minLum = 256, inkMaxLum = -1;
  let bright = [255, 255, 255], dark = [0, 0, 0], inkBright = [255, 255, 255];
  let meanR = 0, meanG = 0, meanB = 0;
  for (let y = Math.round(cy) - half; y <= Math.round(cy) + half; y += stride) {
    for (let x = Math.round(cx) - half; x <= Math.round(cx) + half; x += stride) {
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const i = (y * w + x) * 4;
      if (d[i + 3] < 16) continue;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const l = rgbLum(r, g, b);
      n += 1;
      lumSum += l;
      meanR += r; meanG += g; meanB += b;
      if (l > maxLum) {
        maxLum = l;
        bright = [r, g, b];
      }
      if (l < minLum) {
        minLum = l;
        dark = [r, g, b];
      }
      if (l >= whiteCut) {
        white += 1;
        continue;
      }
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const bucket = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0 };
      bucket.r += r; bucket.g += g; bucket.b += b; bucket.n += 1;
      buckets.set(key, bucket);
      if (l > inkMaxLum) {
        inkMaxLum = l;
        inkBright = [r, g, b];
      }
    }
  }
  if (n === 0) return null;
  let top = null;
  for (const bucket of buckets.values()) {
    if (!top || bucket.n > top.n) top = bucket;
  }
  const inkN = top ? top.n : 0;
  const inkRgb = top ? [top.r / top.n, top.g / top.n, top.b / top.n] : [meanR / n, meanG / n, meanB / n];
  return {
    rgb: [meanR / n, meanG / n, meanB / n],
    hex: rgbHex(meanR / n, meanG / n, meanB / n),
    inkRgb,
    inkHex: rgbHex(inkRgb[0], inkRgb[1], inkRgb[2]),
    inkN,
    inkFrac: inkN / n,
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
 * 结构张量方向场：对 R/G/B 三个通道分别求梯度再累加 J，
 * 这样白袍/皮肤这种「亮度平、色相差」的地方也有方向信号，不会 mag≈0。
 * 方向按轴存储（cos2θ/sin2θ），插值时不会在 α 与 α+π 之间塌成零向量。
 */
function buildDirectionField(cut, grid) {
  const { w, h, data } = cut;
  const channels = [0, 1, 2].map(() => new Float32Array(w * h));
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    if (data[i + 3] < 16) {
      channels[0][p] = 255;
      channels[1][p] = 255;
      channels[2][p] = 255;
    } else {
      channels[0][p] = data[i];
      channels[1][p] = data[i + 1];
      channels[2][p] = data[i + 2];
    }
  }
  const boxBlur = (src) => {
    const out = new Float32Array(src.length);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let sum = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            sum += src[yy * w + xx];
            cnt += 1;
          }
        }
        out[y * w + x] = sum / cnt;
      }
    }
    return out;
  };
  for (let c = 0; c < 3; c += 1) {
    let smooth = channels[c];
    for (let pass = 0; pass < 2; pass += 1) smooth = boxBlur(smooth);
    channels[c] = smooth;
  }

  const gw = Math.max(1, Math.ceil(w / grid));
  const gh = Math.max(1, Math.ceil(h / grid));
  const txx = new Float32Array(gw * gh);
  const txy = new Float32Array(gw * gh);
  const tyy = new Float32Array(gw * gh);
  const px = (c, x, y) => channels[c][Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))];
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
          for (let c = 0; c < 3; c += 1) {
            const gxv = (px(c, x + 1, y) - px(c, x - 1, y)) / 2;
            const gyv = (px(c, x, y + 1) - px(c, x, y - 1)) / 2;
            xx += gxv * gxv;
            xy += gxv * gyv;
            yy += gyv * gyv;
          }
          n += 1;
        }
      }
      const idx = gy * gw + gx;
      txx[idx] = n ? xx / (n * 3) : 0;
      txy[idx] = n ? xy / (n * 3) : 0;
      tyy[idx] = n ? yy / (n * 3) : 0;
    }
  }
  const smoothTensor = (src) => {
    const out = new Float32Array(src.length);
    for (let gy = 0; gy < gh; gy += 1) {
      for (let gx = 0; gx < gw; gx += 1) {
        let sum = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const yy = gy + dy;
          if (yy < 0 || yy >= gh) continue;
          for (let dx = -1; dx <= 1; dx += 1) {
            const xx = gx + dx;
            if (xx < 0 || xx >= gw) continue;
            sum += src[yy * gw + xx];
            cnt += 1;
          }
        }
        out[gy * gw + gx] = sum / cnt;
      }
    }
    return out;
  };
  for (let pass = 0; pass < 2; pass += 1) {
    txx.set(smoothTensor(txx));
    txy.set(smoothTensor(txy));
    tyy.set(smoothTensor(tyy));
  }
  const cos2 = new Float32Array(gw * gh);
  const sin2 = new Float32Array(gw * gh);
  const mag = new Float32Array(gw * gh);
  const coh = new Float32Array(gw * gh);
  let magSum = 0;
  let cohSum = 0;
  let cells = 0;
  for (let i = 0; i < gw * gh; i += 1) {
    const xx = txx[i];
    const xy = txy[i];
    const yy = tyy[i];
    const tr = xx + yy;
    const diff = xx - yy;
    const disc = Math.sqrt(diff * diff + 4 * xy * xy);
    // 主轴 = 梯度主方向；等色线方向 = 主轴 + 90°
    const phi = 0.5 * Math.atan2(2 * xy, diff);
    const edge = phi + Math.PI / 2;
    cos2[i] = Math.cos(2 * edge);
    sin2[i] = Math.sin(2 * edge);
    mag[i] = Math.sqrt(tr);
    coh[i] = tr > 1e-6 ? disc / (tr + 1e-6) : 0;
    magSum += mag[i];
    cohSum += coh[i];
    cells += 1;
  }
  return { gw, gh, grid, cos2, sin2, mag, coh, avgMag: magSum / Math.max(1, cells), avgCoh: cohSum / Math.max(1, cells) };
}

/** 双线性取方向场：插值 cos2θ/sin2θ，再 atan2/2 还原成轴方向。 */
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
  const c = field.cos2[i00] * w00 + field.cos2[i10] * w10 + field.cos2[i01] * w01 + field.cos2[i11] * w11;
  const s = field.sin2[i00] * w00 + field.sin2[i10] * w10 + field.sin2[i01] * w01 + field.sin2[i11] * w11;
  return {
    angle: 0.5 * Math.atan2(s, c),
    mag: field.mag[i00] * w00 + field.mag[i10] * w10 + field.mag[i01] * w01 + field.mag[i11] * w11,
    coh: field.coh[i00] * w00 + field.coh[i10] * w10 + field.coh[i01] * w01 + field.coh[i11] * w11,
  };
}

function blendAngle(a, b, t) {
  const d = ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  return a + d * t;
}

function clampTurn(a, b, maxTurn) {
  const d = ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  return a + Math.max(-maxTurn, Math.min(maxTurn, d));
}

/** 让新笔从上一笔的收笔附近起笔：独立采样之外补一点「压着前一笔起笔」的连贯。 */
function linkStrokes(strokes, maxGap = 48) {
  if (strokes.length < 2) return 0;
  const cell = Math.max(24, Math.round(maxGap));
  const grid = new Map();
  let linked = 0;
  for (const stroke of strokes) {
    const pts = stroke.points;
    if (!pts || pts.length < 2) continue;
    const [sx, sy] = pts[0];
    let best = null;
    let bestD = maxGap;
    const gx = Math.floor(sx / cell);
    const gy = Math.floor(sy / cell);
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const arr = grid.get(`${gx + dx},${gy + dy}`);
        if (!arr) continue;
        for (const end of arr) {
          const d = Math.hypot(end[0] - sx, end[1] - sy);
          if (d < bestD) {
            bestD = d;
            best = end;
          }
        }
      }
    }
    if (best) {
      pts[0] = [best[0], best[1], best[2] === undefined ? pts[0][2] : best[2]];
      linked += 1;
    }
    const last = pts[pts.length - 1];
    const key = `${Math.floor(last[0] / cell)},${Math.floor(last[1] / cell)}`;
    const arr = grid.get(key) || [];
    arr.push(last);
    grid.set(key, arr);
  }
  return linked;
}

/**
 * 单向一刷：从起笔点沿方向场走到收笔点，带逐点压感（起 0.95 → 收 0.35），
 * 不再「中心向两端对称」，所以笔触有起收、有方向。
 */
function paintFlowPath(field, w, h, x, y, length, angle, count) {
  const seg = length / Math.max(1, count - 1);
  // 短笔可以更弯，长笔更直
  const maxTurn = Math.max(0.05, Math.min(0.4, 9 / Math.max(12, length)));
  let px = x - Math.cos(angle) * (length / 2);
  let py = y - Math.sin(angle) * (length / 2);
  let a = angle;
  const pts = [];
  for (let i = 0; i < count; i += 1) {
    const t = count <= 1 ? 0 : i / (count - 1);
    pts.push([
      Math.max(0, Math.min(w - 1, px)),
      Math.max(0, Math.min(h - 1, py)),
      Number((0.95 - 0.6 * t).toFixed(3)),
    ]);
    const f = sampleField(field, px, py);
    if (f.coh >= 0.15) {
      a = clampTurn(a, blendAngle(a, f.angle, 0.12 + 0.55 * f.coh), maxTurn);
    }
    px += Math.cos(a) * seg;
    py += Math.sin(a) * seg;
  }
  return pts;
}

/**
 * 真正的「刷一笔」：从 (sx,sy) 顺着方向场走，一次一步，
 * 走到「色差超阈值 / 出主体 / 出画」才收笔，颜色取全程平均。
 * 和 paintFlowPath 的区别：长度不是给定的，是走出来的；一根笔不跨色区。
 */
function traceFlowStroke(cut, field, bgMask, sx, sy, opts = {}) {
  const { w, h, data } = cut;
  const stepLen = Math.max(1.5, Number(opts.stepLen) || 3);
  const maxLen = Math.max(12, Number(opts.maxLen) || 200);
  const minLen = Math.max(6, Number(opts.minLen) || 16);
  const tol = opts.tol === undefined ? 24 : Number(opts.tol);
  const maxTurn = opts.maxTurn === undefined ? 0.2 : Number(opts.maxTurn);
  const cohCut = opts.coherenceCut === undefined ? 0.12 : Number(opts.coherenceCut);

  const px = (x, y) => {
    const xi = Math.max(0, Math.min(w - 1, Math.round(x)));
    const yi = Math.max(0, Math.min(h - 1, Math.round(y)));
    return (yi * w + xi) * 4;
  };
  const isBg = (x, y) => {
    const i = px(x, y);
    return data[i + 3] < 24 || bgMask[(i / 4) | 0] === 1;
  };
  // 3×3 均值，压掉噪点导致的误收笔
  const sample = (x, y) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const i = px(x + dx, y + dy);
        if (data[i + 3] < 24) continue;
        r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1;
      }
    }
    return n ? [r / n, g / n, b / n] : null;
  };

  if (isBg(sx, sy)) return null;
  const first = sample(sx, sy);
  if (!first) return null;
  const f0 = sampleField(field, sx, sy);
  let angle = Number.isFinite(opts.angle) ? opts.angle : f0.coh >= cohCut ? f0.angle : Number(opts.fallbackAngle) || 0;
  const anchor = first.slice();
  const pts = [[sx, sy]];
  const colors = [first];
  let x = sx;
  let y = sy;
  let len = 0;
  let turnSum = 0;
  while (len < maxLen) {
    const f = sampleField(field, x, y);
    if (f.coh >= cohCut) {
      const next = clampTurn(angle, f.angle, maxTurn);
      turnSum += Math.abs(((next - angle + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI);
      angle = next;
    }
    x += Math.cos(angle) * stepLen;
    y += Math.sin(angle) * stepLen;
    len += stepLen;
    if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) break;
    if (isBg(x, y)) break;
    // 走出本档明暗就收笔：不然会一路刷到交界上，把两种颜色平均成灰
    if (opts.toneAt && opts.toneMin !== undefined) {
      const t = opts.toneAt(x, y) + (Number(opts.toneBias) || 0);
      if (t < opts.toneMin || t >= opts.toneMax) break;
    }
    const c = sample(x, y);
    if (!c) break;
    const d = Math.abs(c[0] - anchor[0]) + Math.abs(c[1] - anchor[1]) + Math.abs(c[2] - anchor[2]);
    if (d > tol) break;
    pts.push([x, y]);
    colors.push(c);
    // 锚色慢速跟随：允许在一根笔里渐变，但不允许突变
    anchor[0] += (c[0] - anchor[0]) * 0.1;
    anchor[1] += (c[1] - anchor[1]) * 0.1;
    anchor[2] += (c[2] - anchor[2]) * 0.1;
  }
  const actual = (pts.length - 1) * stepLen;
  if (actual < minLen) return null;
  // 转太多次的是绕圈，不是刷
  if (turnSum > Math.PI * 1.6) return null;
  const acc = [0, 0, 0];
  for (const c of colors) {
    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
  }
  const avg = [acc[0] / colors.length, acc[1] / colors.length, acc[2] / colors.length];
  // 压感：起笔轻、中段实、收笔提起来
  const n = pts.length;
  const points = pts.map((p, i) => {
    const t = n <= 1 ? 0.5 : i / (n - 1);
    const taper = 0.34 + 0.66 * Math.sin(Math.min(1, t * 1.12) * Math.PI * 0.94);
    return [Math.round(p[0]), Math.round(p[1]), Number(taper.toFixed(3))];
  });
  return { points, avg, length: actual };
}

/**
 * 长笔铺一层：撒种子 → 顺着形走 → 记下已覆盖，避免同一块反复刷。
 * 笔不排成网格，落点由覆盖率决定，所以没有行列感。
 */
function flowPaintLayer(cut, field, bgMask, opts = {}) {
  const { w, h } = cut;
  const width = Math.max(1.5, Number(opts.width) || 10);
  const rnd = opts.rnd || Math.random;
  const target = Math.max(1, Math.round(Number(opts.target) || 300));
  const maxLen = Math.max(20, Number(opts.maxLen) || Math.round(Math.min(w, h) * 0.2));
  const minLen = Math.max(8, Number(opts.minLen) || width * 1.2);
  const tol = opts.tol === undefined ? 24 : Number(opts.tol);
  const toneAt = opts.toneAt || (() => 0);
  const toneMin = opts.toneMin === undefined ? -1e9 : Number(opts.toneMin);
  const toneMax = opts.toneMax === undefined ? 1e9 : Number(opts.toneMax);
  const toneBias = Number(opts.toneBias) || 0;
  const accept = opts.accept;

  // 覆盖图：半径按笔宽，笔与笔之间留一点透气的缝
  // 传了 sharedCover 就复用它——几档暗部共用一张图，同一块只刷一遍，不会叠成灰
  const cover = opts.sharedCover || new Uint8Array(w * h);
  const mark = (pts, radius) => {
    const r = Math.max(1.2, radius);
    const rr = Math.ceil(r);
    const r2 = r * r;
    for (const p of pts) {
      const cx = Math.round(p[0]);
      const cy = Math.round(p[1]);
      for (let dy = -rr; dy <= rr; dy += 1) {
        const yy = cy + dy;
        if (yy < 0 || yy >= h) continue;
        const row = yy * w;
        for (let dx = -rr; dx <= rr; dx += 1) {
          if (dx * dx + dy * dy > r2) continue;
          const xx = cx + dx;
          if (xx < 0 || xx >= w) continue;
          cover[row + xx] = 1;
        }
      }
    }
  };
  const isCovered = (x, y) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= w || yi >= h) return true;
    return cover[yi * w + xi] === 1;
  };

  const strokes = [];
  // 种子尝试太多次说明这块已经刷满了，提前收
  const attempts = Math.max(200, target * 40);
  for (let tries = 0; tries < attempts && strokes.length < target; tries += 1) {
    const sx = rnd() * w;
    const sy = rnd() * h;
    const xi = Math.min(w - 1, Math.round(sx));
    const yi = Math.min(h - 1, Math.round(sy));
    if (bgMask[yi * w + xi]) continue;
    if (isCovered(sx, sy)) continue;
    const tone = toneAt(sx, sy) + toneBias;
    if (tone < toneMin || tone >= toneMax) continue;
    if (accept && !accept(sx, sy)) continue;
    const traced = traceFlowStroke(cut, field, bgMask, sx, sy, {
      stepLen: Math.max(1.5, width * 0.35),
      maxLen,
      minLen,
      tol,
      toneAt,
      toneMin,
      toneMax,
      toneBias,
    });
    if (!traced) continue;
    // 短笔本身不是问题，「落在已经刷过的地方」才是——那会变成一个孤立胶囊脏点。
    // 所以按「这根笔有多少落在空白上」判断：补缝的留，重复的丢。
    let hit = 0;
    for (const p of traced.points) if (isCovered(p[0], p[1])) hit += 1;
    if (hit / traced.points.length > 0.55) continue;
    strokes.push(traced);
    mark(traced.points, width * 0.42);
  }
  return strokes;
}

function hexToRgb(hex) {
  const s = String(hex || "").replace("#", "");
  return [parseInt(s.slice(0, 2), 16) || 0, parseInt(s.slice(2, 4), 16) || 0, parseInt(s.slice(4, 6), 16) || 0];
}

/** 每个像素相对「所属色阶」亮多少/暗多少：负=暗部，正=亮部。 */
function buildToneMap(cut, paletteHex) {
  const { w, h, data } = cut;
  const tone = new Int16Array(w * h);
  const pal = (paletteHex || []).map(hexToRgb);
  if (pal.length === 0) return tone;
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    if (data[i + 3] < 16) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    let best = 0;
    let bestD = Infinity;
    for (let k = 0; k < pal.length; k += 1) {
      const d = (r - pal[k][0]) ** 2 + (g - pal[k][1]) ** 2 + (b - pal[k][2]) ** 2;
      if (d < bestD) {
        bestD = d;
        best = k;
      }
    }
    tone[p] = Math.round(rgbLum(r, g, b) - rgbLum(pal[best][0], pal[best][1], pal[best][2]));
  }
  return tone;
}

/** 肤色连通域：脸取上半身最大的暖色块，手取其余中块；给 06 部件分割用。 */
function skinComponents(cut) {
  const { w, h, data } = cut;
  const skin = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    if (data[i + 3] < 16) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const lum = rgbLum(r, g, b);
    if (lum < 45 || r < 55) continue;
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (cr >= 132 && cr <= 182 && cb >= 72 && cb <= 136 && chroma > 10 && r > g && r > b) skin[p] = 1;
  }
  const seen = new Uint8Array(w * h);
  const comps = [];
  const stack = new Int32Array(w * h);
  for (let p = 0; p < w * h; p += 1) {
    if (!skin[p] || seen[p]) continue;
    let top = 1;
    stack[0] = p;
    seen[p] = 1;
    const pixels = [p];
    let x0 = w, y0 = h, x1 = -1, y1 = -1, sx = 0, sy = 0;
    while (top > 0) {
      top -= 1;
      const q = stack[top];
      const x = q % w;
      const y = (q - x) / w;
      sx += x; sy += y;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      const cand = [x > 0 ? q - 1 : -1, x < w - 1 ? q + 1 : -1, y > 0 ? q - w : -1, y < h - 1 ? q + w : -1];
      for (const nq of cand) {
        if (nq < 0 || seen[nq] || !skin[nq]) continue;
        seen[nq] = 1;
        stack[top] = nq;
        top += 1;
        pixels.push(nq);
      }
    }
    if (pixels.length >= 120) {
      comps.push({
        pixels,
        area: pixels.length,
        cx: sx / pixels.length,
        cy: sy / pixels.length,
        bbox: { x0, y0, x1, y1 },
      });
    }
  }
  comps.sort((a, b) => b.area - a.area);
  const faceMask = new Uint8Array(w * h);
  const handMask = new Uint8Array(w * h);
  // 选「脸」不能只按面积取第一个：外圈火焰的橙色也落在肤色 YCbCr 范围里，
  // 而且它是最~大~的连通域（实测 67458 像素、bbox 657×569、横跨 61% 画宽），
  // 于是 `comps.find(...)` 一上来就把火焰当成脸，真脸（约 2.4 万像素）根本没被选中。
  // 加两条形状约束：脸是**紧凑**的一块，火焰是细长弧形。
  //   - 填充率（面积/外框面积）：脸通常 > 0.45，火焰只有 0.18
  //   - 外框宽度：脸不会横跨超过半个画宽，火焰 657px 超了
  const faceLike = comps.filter((c) => {
    const bw = c.bbox.x1 - c.bbox.x0 + 1;
    const bh = c.bbox.y1 - c.bbox.y0 + 1;
    const fill = c.area / Math.max(1, bw * bh);
    const aspect = bw / Math.max(1, bh);
    return c.area >= 300
      && c.cy < h * 0.52
      && c.cx > w * 0.2 && c.cx < w * 0.8
      && fill >= 0.45
      && bw <= w * 0.5
      && aspect >= 0.35 && aspect <= 2.6;
  });
  const face = faceLike[0] || comps[0] || null;
  if (face) for (const p of face.pixels) faceMask[p] = 1;
  // 手不是「面积最大的两个肤色连通域」：脸色/火焰也落在肤色范围里，
  // 而真实的手被掌纹、阴影切成很多碎块——实测那只伸出的手碎成
  // 1215/750/181/166/134… 十几个连通域，最大一块只有 1215 像素，排不进前二，
  // 名额全被火焰占走（可视化上「手」是横跨 [180,96]~[935,1052] 的怪块，
  // 右边那只手完全没盖到）。
  // 改法：先把非脸的肤色块按质心距离聚成簇，再按簇总面积取最大两簇。
  const handClusters = (() => {
    const cand = comps.filter((c) => c !== face && c.area >= 60 && c.area < w * h * 0.12);
    const linkR = Math.max(40, Math.round(Math.min(w, h) * 0.12));
    const clusters = cand.map((c) => ({ parts: [c], area: c.area, cx: c.cx, cy: c.cy }));
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < clusters.length && !merged; i += 1) {
        for (let j = i + 1; j < clusters.length; j += 1) {
          if (Math.hypot(clusters[i].cx - clusters[j].cx, clusters[i].cy - clusters[j].cy) > linkR) continue;
          const a = clusters[i];
          const b = clusters[j];
          const total = a.area + b.area;
          a.cx = (a.cx * a.area + b.cx * b.area) / total;
          a.cy = (a.cy * a.area + b.cy * b.area) / total;
          a.area = total;
          a.parts.push(...b.parts);
          clusters.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
    return clusters.sort((p, q) => q.area - p.area).slice(0, 2);
  })();
  const hands = handClusters.map((c) => {
    const pixels = [];
    for (const part of c.parts) pixels.push(...part.pixels);
    return { pixels, area: c.area, cx: c.cx, cy: c.cy };
  });
  for (const hand of hands) for (const p of hand.pixels) handMask[p] = 1;
  return { faceMask, handMask, face, hands };
}

/**
 * 06 部件分割：皮肤用连通域定脸/手，其余用「暗色+相对头部位置+上下半身+边缘」分头发/上装/下装/道具。
 * 仍是经典 CV 的近似，不保证语义完全正确；10/11/12 都 clip 到 role:base 兜底。
 */
function splitFillParts(fills, cut) {
  const { w, h } = cut;
  const { faceMask, handMask, face, hands } = skinComponents(cut);
  const total = w * h;
  // 头部区域：脸 bbox 左右扩 25%、下扩 18%，限制“头发”不要把肩部深色衣料算进去
  const head = face ? {
    x0: face.bbox.x0 - w * 0.25,
    x1: face.bbox.x1 + w * 0.25,
    y0: Math.max(0, face.bbox.y0 - h * 0.25),
    y1: face.bbox.y1 + h * 0.05,
  } : null;
  const parts = { face: [], hair: [], top: [], bottom: [], hand: [], prop: [] };
  const maskShare = (mask, pts) => {
    if (!mask) return 0;
    let on = 0;
    let n = 0;
    for (const p of pts) {
      const x = Math.max(0, Math.min(w - 1, Math.round(p[0])));
      const y = Math.max(0, Math.min(h - 1, Math.round(p[1])));
      if (!pointInPolygon(x, y, pts)) continue;
      n += 1;
      if (mask[y * w + x]) on += 1;
    }
    return n ? on / n : 0;
  };
  for (const fill of fills) {
    const [r, g, b] = hexToRgb(fill.color);
    const [cx, cy] = polygonCentroid(fill.points);
    const x = cx / w;
    const y = cy / h;
    const lum = rgbLum(r, g, b);
    // 5 个内部采样点：质心 + bbox 内四个 1/4 点（超出多边形的跳过）
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of fill.points) {
      x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
      y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
    }
    const samples = [
      [cx, cy],
      [x0 + (x1 - x0) * 0.3, y0 + (y1 - y0) * 0.3],
      [x1 - (x1 - x0) * 0.3, y0 + (y1 - y0) * 0.3],
      [x0 + (x1 - x0) * 0.3, y1 - (y1 - y0) * 0.3],
      [x1 - (x1 - x0) * 0.3, y1 - (y1 - y0) * 0.3],
    ].filter((p) => pointInPolygon(p[0], p[1], fill.points));
    const faceShare = maskShare(faceMask, samples);
    const handShare = maskShare(handMask, samples);
    const inHead = head && cx >= head.x0 && cx <= head.x1 && cy >= head.y0 && cy <= head.y1;
    // 五官（眼线/眉/鼻影/唇线）是「头部里的暗色块」，原来一律被下面的 hair 规则吃掉：
    // 判据只有 `inHead && lum < 100`，眼睛眉毛唇线全满足，于是脸区几乎没有暗色部件，
    // 后面所有「按部件分配预算」（结构暗脊的保底名额、色稿分块）都落不到皮肤上。
    // 实测脸框里 82 笔暗脊只有 7 笔落在皮肤上，就是这条规则的锅。
    // 修法：暗色块只要「贴着皮肤」（离最近的皮肤连通域很近）就算脸，不看面积份额
    // ——五官本身很小，maskShare 永远凑不到 0.5。
    let nearSkin = false;
    if (inHead && lum < 100) {
      // 只给「五官尺度」的暗块开这个口子。`nearSkin` 是 0.1.75 为眼线/眉毛/唇线加的，
      // 原意是「又小又贴皮肤的暗块」，但没限大小——于是**大片头发**（也黑、也贴着脸）
      // 全被拉进脸层：实测「色稿-脸」里最大的三块是 #1c171a / #1e191c / #211c1f（近黑），
      // 只有第四块 #b68a7a 才是真肤色，整层参考均亮度被拉到 48、暗部占比 78%。
      // 五官通常只占脸框的百分之几，这里用「色块面积 <= 脸外框 18%」拦住头发，
      // 被拦下的暗块会落到下面的 hair 规则，正好把头发补回去。
      const faceBoxArea = face ? (face.bbox.x1 - face.bbox.x0 + 1) * (face.bbox.y1 - face.bbox.y0 + 1) : w * h * 0.05;
      if (fill.area <= faceBoxArea * 0.18) {
        const reach = Math.max(10, Math.round(Math.min(w, h) * 0.022));
        for (let y2 = Math.max(0, Math.round(cy) - reach); y2 <= Math.min(h - 1, Math.round(cy) + reach) && !nearSkin; y2 += 2) {
          for (let x2 = Math.max(0, Math.round(cx) - reach); x2 <= Math.min(w - 1, Math.round(cx) + reach); x2 += 2) {
            if (faceMask[y2 * w + x2]) { nearSkin = true; break; }
          }
        }
      }
    }
    let key;
    if (faceShare >= 0.5 || nearSkin) key = "face";
    else if (handShare >= 0.5) key = "hand";
    // hair 原来只收「头部区域内 + 很暗」或「画面最上 36% + 很暗」的块。
    // 上一轮把 nearSkin 限到五官尺度后，那些被拦下来的**贴脸的大片头发**需要有个去处，
    // 否则会掉进上装。这里把头部区域的深色块（lum<120）也算头发——
    // 头附近不可能有「深色的上装」，只有头发和发饰。
    else if ((inHead && lum < 120) || (lum < 70 && y < 0.36)) key = "hair";
    else if (y > 0.62) key = "bottom";
    else if (x < 0.08 || x > 0.92 || (fill.area < total * 0.002 && y < 0.3)) key = "prop";
    else key = "top";
    parts[key].push(fill);
  }
  // 皮肤连通域找到了、但色块没落进去：按位置把暖色块补回脸/手
  // 原来只在「一块都没有」时才补，实际经常是只分到 3~4 块（脸被画成 3 个色块，肤色就直接错了），
  // 所以改成「块数明显不够就补」
  const faceWanted = Math.max(6, Math.round(fills.length * 0.06));
  if (face && parts.face.length < faceWanted) {
    // 补回条件原来只有「偏红 + 上半身 + 横向居中」，结果**外圈火焰整片被塞进脸**
    // （火焰是橙色、y<0.55、横向居中，三条全满足）。可视化上一眼就能看到
    // 「色稿-脸」把火环整个吃掉。
    // 再加一条：色块必须**贴着真实肤色连通域**（离 faceMask 不超过画布短边的 3%），
    // 火焰离脸很远，自然被挡在外面。
    const reach = Math.max(12, Math.round(Math.min(w, h) * 0.03));
    const touchesSkin = (fill) => {
      const [fx, fy] = polygonCentroid(fill.points);
      const fxi = Math.round(fx);
      const fyi = Math.round(fy);
      for (let y2 = Math.max(0, fyi - reach); y2 <= Math.min(h - 1, fyi + reach); y2 += 3) {
        for (let x2 = Math.max(0, fxi - reach); x2 <= Math.min(w - 1, fxi + reach); x2 += 3) {
          if (faceMask[y2 * w + x2]) return true;
        }
      }
      return false;
    };
    for (const fill of [...parts.top, ...parts.hair, ...parts.prop]) {
      if (parts.face.length >= faceWanted) break;
      const [r, , b] = hexToRgb(fill.color);
      const [cx, cy] = polygonCentroid(fill.points);
      if (r - b > 14 && cy / h < 0.55 && Math.abs(cx / w - 0.5) < 0.32 && touchesSkin(fill)) {
        parts.face.push(fill);
        parts.top = parts.top.filter((f) => f !== fill);
        parts.hair = parts.hair.filter((f) => f !== fill);
        parts.prop = parts.prop.filter((f) => f !== fill);
      }
    }
  }
  const labels = { face: "脸", hair: "头发", top: "上装", bottom: "下装", hand: "手", prop: "道具" };
  return Object.keys(parts)
    .filter((k) => parts[k].length > 0)
    .map((k) => ({ key: k, name: labels[k], fills: parts[k] }));
}

/** 二值形态学闭运算：把部件内部的小白洞（高光/反光）补上，大洞（背景）保留。 */
function closeMask(mask, w, h, radius) {
  let cur = mask;
  for (let it = 0; it < radius; it += 1) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const q = y * w + x;
        if (cur[q] || (x > 0 && cur[q - 1]) || (x < w - 1 && cur[q + 1]) || (y > 0 && cur[q - w]) || (y < h - 1 && cur[q + w])) next[q] = 1;
      }
    }
    cur = next;
  }
  for (let it = 0; it < radius; it += 1) {
    const next = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const q = y * w + x;
        if (!cur[q]) continue;
        if (x === 0 || x === w - 1 || y === 0 || y === h - 1) continue;
        if (cur[q - 1] && cur[q + 1] && cur[q - w] && cur[q + w]) next[q] = 1;
      }
    }
    cur = next;
  }
  return cur;
}

/**
 * 部件级 underlay：先用 400 个色块把主体像素标成部件，再向未覆盖的缝隙做多源 BFS 生长，
 * 每个部件得到完整区域；区域里「色块没盖到」的像素按局部平均色补 underlay，
 * 最后把整块部件的平均色差按面积再分配给 underlay，避免整块偏色。
 */
function buildPartUnderlays(parts, cut, bg, inset = 1.2) {
  const { w, h, data } = cut;
  const subject = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    if (data[i + 3] >= 16 && !bg[p]) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const chroma = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
      if (lum < 235 || (chroma > 22 && lum < 252)) subject[p] = 1;
    }
  }
  const covered = new Uint8Array(w * h);
  const label = new Int16Array(w * h).fill(-1);
  for (let pi = 0; pi < parts.length; pi += 1) {
    for (const fill of parts[pi].fills) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of fill.points) {
        x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
        y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
      }
      const coveredPts = inset > 0 ? shrinkPolygon(fill.points, inset) : fill.points;
      for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(h - 1, Math.ceil(y1)); y += 1) {
        for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(w - 1, Math.ceil(x1)); x += 1) {
          const q = y * w + x;
          if (!subject[q]) continue;
          if (label[q] < 0 && pointInPolygon(x, y, fill.points)) {
            if (!(fill.holes || []).some((hole) => pointInPolygon(x, y, hole))) label[q] = pi;
          }
          if (!covered[q] && pointInPolygon(x, y, coveredPts)) {
            if (!(fill.holes || []).some((hole) => pointInPolygon(x, y, hole))) covered[q] = 1;
          }
        }
      }
    }
  }
  // 多源 BFS：色块之间的缝隙归最近的部件
  const queue = new Int32Array(w * h);
  let qh = 0;
  let qt = 0;
  for (let p = 0; p < w * h; p += 1) if (subject[p] && label[p] >= 0) queue[qt++] = p;
  while (qh < qt) {
    const q = queue[qh++];
    const l = label[q];
    const x = q % w;
    const y = (q - x) / w;
    const nb = [x > 0 ? q - 1 : -1, x < w - 1 ? q + 1 : -1, y > 0 ? q - w : -1, y < h - 1 ? q + w : -1];
    for (const nq of nb) {
      if (nq < 0 || !subject[nq] || label[nq] >= 0) continue;
      label[nq] = l;
      queue[qt++] = nq;
    }
  }
  const out = {};
  for (let pi = 0; pi < parts.length; pi += 1) {
    const part = parts[pi];
    const partMask = new Uint8Array(w * h);
    let refR = 0, refG = 0, refB = 0, refN = 0;
    for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
      if (label[p] !== pi) continue;
      partMask[p] = 1;
      refR += data[i]; refG += data[i + 1]; refB += data[i + 2]; refN += 1;
    }
    if (refN === 0) continue;
    // 闭运算补掉部件内部的小白洞（高光/反光），大洞（背景）保留
    const closed = closeMask(partMask, w, h, part.key === "hand" ? 7 : 5);
    const mask = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p += 1) if (closed[p] && !covered[p]) mask[p] = 1;
    const refAvg = [refR / refN, refG / refN, refB / refN];
    let underMaskArea = 0;
    for (let p = 0; p < w * h; p += 1) if (mask[p]) underMaskArea += 1;
    const under = maskToFills(mask, w, h, rgbHex(...refAvg), 12, 0.9).map((f) => {
      let sr = 0, sg = 0, sb = 0, sn = 0;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of f.points) {
        x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
        y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
      }
      for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(h - 1, Math.ceil(y1)); y += 3) {
        for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(w - 1, Math.ceil(x1)); x += 3) {
          const q = y * w + x;
          if (!subject[q] || covered[q]) continue; // 只取色块没盖到的缝
          if (!pointInPolygon(x, y, f.points)) continue;
          if (f.holes.some((hole) => pointInPolygon(x, y, hole))) continue;
          const i = q * 4;
          sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; sn += 1;
        }
      }
      return {
        color: sn ? rgbHex(sr / sn, sg / sn, sb / sn) : rgbHex(...refAvg),
        points: f.points,
        // 小手洞（高光/白斑）用部件色补掉；大洞是背景，保留
        holes: f.holes.filter((h) => Math.abs(polygonArea(h)) > Math.max(300, underMaskArea * 0.02)),
        area: f.area,
      };
    });
    // 色差再分配：整块部件（色块 + underlay）按面积算平均，和参考均值差多少就补到 underlay 上
    let fillArea = 0, fillR = 0, fillG = 0, fillB = 0;
    for (const fill of part.fills) {
      const [r, g, b] = hexToRgb(fill.color);
      fillArea += fill.area;
      fillR += r * fill.area; fillG += g * fill.area; fillB += b * fill.area;
    }
    const underArea = under.reduce((n, f) => n + f.area, 0);
    const totalArea = fillArea + underArea;
    if (totalArea > 0) {
      let outR = 0, outG = 0, outB = 0;
      for (const f of under) {
        const [r, g, b] = hexToRgb(f.color);
        outR += r * f.area; outG += g * f.area; outB += b * f.area;
      }
      const meanR = (fillR + outR) / totalArea;
      const meanG = (fillG + outG) / totalArea;
      const meanB = (fillB + outB) / totalArea;
      const clamp = (v) => Math.max(-14, Math.min(14, v));
      const dR = clamp(refAvg[0] - meanR);
      const dG = clamp(refAvg[1] - meanG);
      const dB = clamp(refAvg[2] - meanB);
      for (const f of under) {
        const [r, g, b] = hexToRgb(f.color);
        f.color = rgbHex(r + dR, g + dG, b + dB);
      }
    }
    out[part.key] = under;
  }
  return { underlays: out, labels: label, keys: parts.map((p) => p.key) };
}
function shiftHueHex(hex, degrees) {
  const [r0, g0, b0] = hexToRgb(hex).map((v) => v / 255);
  const max = Math.max(r0, g0, b0);
  const min = Math.min(r0, g0, b0);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r0) h = (g0 - b0) / d + (g0 < b0 ? 6 : 0);
    else if (max === g0) h = (b0 - r0) / d + 2;
    else h = (r0 - g0) / d + 4;
    h /= 6;
  }
  h = (h + degrees / 360 + 1) % 1;
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const rgb = [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)];
  return rgbHex(rgb[0] * 255, rgb[1] * 255, rgb[2] * 255);
}

/** 多边形整体向质心缩 inset 像素：给下面的线稿让出 1px 缝。 */
function shrinkPolygon(points, inset) {
  if (!(inset > 0)) return points;
  const [cx, cy] = polygonCentroid(points);
  return points.map((p) => {
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    const len = Math.hypot(dx, dy) || 1;
    const k = Math.max(0, len - inset) / len;
    return [cx + dx * k, cy + dy * k];
  });
}

/** 主体 mask → 带洞的填色多边形（铺底 underlay，保证 06 覆盖到剪影）。 */
function maskToFills(mask, w, h, color, minArea = 40, simplifyTol = 1.5) {
  const loops = stitchSegments(marchingSquares(mask, w, h)).map((raw) => {
    const pts = raw.map((p) => [p[0] / 2, p[1] / 2]);
    if (pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1.5) pts.pop();
    const simplified = rdp(pts, simplifyTol);
    return { pts: simplified, area: polygonArea(simplified) };
  }).filter((v) => v.pts.length >= 3 && v.area > minArea).sort((a, b) => b.area - a.area);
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
  const depth = loops.map((_, i) => {
    let d = 0;
    let p = parents[i];
    while (p !== -1 && d < 8) { d += 1; p = parents[p]; }
    return d;
  });
  const fills = [];
  for (let i = 0; i < loops.length; i += 1) {
    if (depth[i] % 2 !== 0) continue;
    const holes = loops.filter((_, j) => parents[j] === i && depth[j] % 2 === 1).slice(0, 12);
    fills.push({
      color,
      points: loops[i].pts.map((p) => [p[0], p[1]]),
      holes: holes.map((hh) => hh.pts.map((p) => [p[0], p[1]])),
      area: loops[i].area,
    });
  }
  return fills;
}
function whiteBackgroundMask(cut) {
  const { w, h, data } = cut;
  const mask = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let top = 0;
  const isWhite = (p) => {
    const i = p * 4;
    if (data[i + 3] < 16) return true;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const lum = rgbLum(r, g, b);
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    return lum >= 250 && chroma <= 8;
  };
  const seed = (p) => {
    if (mask[p] || !isWhite(p)) return;
    mask[p] = 1;
    stack[top] = p;
    top += 1;
  };
  for (let x = 0; x < w; x += 1) {
    seed(x);
    seed((h - 1) * w + x);
  }
  for (let y = 0; y < h; y += 1) {
    seed(y * w);
    seed(y * w + w - 1);
  }
  while (top > 0) {
    top -= 1;
    const p = stack[top];
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) seed(p - 1);
    if (x < w - 1) seed(p + 1);
    if (y > 0) seed(p - w);
    if (y < h - 1) seed(p + w);
  }
  return mask;
}

function polygonCentroid(points) {
  let x = 0;
  let y = 0;
  for (const p of points) {
    x += p[0];
    y += p[1];
  }
  return [x / Math.max(1, points.length), y / Math.max(1, points.length)];
}

function scaleRgb(rgb, k) {
  return rgb.map((v) => Math.max(0, Math.min(255, Math.round(v * k))));
}

/** 往白里提亮 t：multiply 层用局部色直接乘会把暗部压死，提亮后再压才接近原图。 */
function lightenHex(hex, t) {
  const [r, g, b] = hexToRgb(hex);
  return rgbHex(r + (255 - r) * t, g + (255 - g) * t, b + (255 - b) * t);
}

/**
 * 铺底层：色阶量化后的**大色块 fill**。
 * 白背景按「四边连通的纯白域」整块剔除（不再靠面积比例），
 * 每个色块再补一圈同色 2px 描边，堵住相邻色阶之间 1px 的白缝。
 */
function paintBaseFromBitmap(cut, rect, opts) {
  const { w, h, data } = cut;
  // 默认色数 12 → 16：分层之后亮部从 3 档变 4 档（#fffefe/#d3b6a7/#fbe4c7/#f8af61），
  // 亮部偏差 -22.9→-20.5、色差 21.0→19.3、SSIM 0.518→0.524；
  // 第二张图 SSIM 0.667→0.690、色差 14.7→13.1。
  // 代价是细节量（1.444→1.355）和脸区（0.622→0.602）小降——
  // 色阶变多后相邻色块被并成一块的数量下降，边界反而更「平」。
  // 色数上限 16 → 32（之前 24/32 都被 `Math.min(16,...)` 钳住，调高是空操作），
  // 但**默认仍保持 16**：实测把默认提到 24，SSIM 0.541→0.545、色差 18.8→18.5，
  // 代价是边缘召回 0.525→**0.493**、细节量 0.621→**0.598**——两项核心结构指标各掉 0.02~0.03，
  // 换 0.004 的 SSIM 不划算。想更细腻可以自己传 paintColors=24。
  const colorCount = Math.max(3, Math.min(32, Math.round(Number(opts.baseColors) || 16)));
  // 默认先取 220 块；不够 95% 覆盖率就按面积继续补。
  // 上限原来是死写 800：把 paintBaseMinArea 调细时色块能到 1100~3000 个，
  // 全被 800 截掉，等于「更细的色稿」这个参数根本没生效（试过 minArea=60/30/8
  // 出图逐字节相同，就是这个原因）。现在上限放到 4000，留一个防爆位。
  const requestedFills = Math.round(Number(opts.baseFills) || 220);
  const initialFills = Math.max(8, Math.min(4000, requestedFills));
  const hardCap = Math.max(initialFills, Math.min(4000, requestedFills * 8));
  // 默认色块最小面积：原来是 w*h/12000（1080×1440 约 130px），眼睛、嘴唇、花钿、
  // 发丝分叉这种小结构直接判成噪点丢掉，整张脸只剩几块大色团。
  // 量过：同一张参考图把 minArea 从 130 降到 8，SSIM 0.506→0.522、边缘召回
  // 0.403→0.484、细节量 0.533→0.607、脸区 0.367→0.407，笔数几乎不变
  // （7500→7483），代价约 +0.7s。小图（<0.5MP）用 w*h/40000 免得碎成点。
  const minArea = Math.max(8, Math.round(Number(opts.baseMinArea) || Math.min(24, (w * h) / 40000)));
  // 色块多边形内缩量：原来是 1.2px（「给下面的线稿让出 1px 缝」）。
  // 但量过误差分布：主体内部平均误差 39.7，边缘带（2px 内有白底）高达 184.5，
  // **4.65 倍**——SSIM 的损失几乎全在边缘那一圈。内缩 1.2px 正是那圈漏白的来源。
  // 扫过 0 / 0.4 / 0.8 / 1.2：
  //   1.2（旧默认）SSIM .496 边缘召回 .492 脸 .376 手 .562
  //   0.8          .503        .500       .382     .577
  //   0.4          .509        .505       .390     .582   ← 最优
  //   0            .500        .490       .386     .572   （完全不缩反而回退：接缝没给线稿留位）
  // 第二张图同样全面上升（SSIM .647→.662、边缘召回 .619→.625、脸 .604→.624）。
  const inset = Math.max(0, opts.inset === undefined ? 0.4 : (Number(opts.inset) || 0));
  const bg = opts.bgMask || whiteBackgroundMask(cut);
  const res = posterizeFills(cut.data, w, h, {
    colors: colorCount,
    minArea,
    tolerance: Math.max(0.5, Number(opts.baseTolerance) || 1.4),
    maxFills: hardCap,
    denoise: 2,
    thinKeep: 24,
    lines: opts.wantEdge === true,
    minLength: Number(opts.edgeMinLength) || 24,
    maxLines: Math.max(1, Number(opts.edgeMaxLines) || 1800),
    // 白底不参与调色板聚类，否则会占走色位、并把灰阶混成灰紫
    bgMask: bg,
  });
  const isBackgroundFill = (fill) => {
    // 只看位置：调色板已经不含白，背景像素会被并到最亮的那个色，
    // 再靠颜色阈值判断就漏了，所以按「质心/顶点是否落在背景 mask 上」判。
    const [cx, cy] = polygonCentroid(fill.points);
    const at = (x, y) => bg[Math.max(0, Math.min(h - 1, Math.round(y))) * w + Math.max(0, Math.min(w - 1, Math.round(x)))];
    if (at(cx, cy)) return true;
    let onBg = 0;
    for (const p of fill.points) if (at(p[0], p[1])) onBg += 1;
    return onBg / Math.max(1, fill.points.length) > 0.6;
  };
  let subjectPixels = 0;
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    if (data[i + 3] >= 16 && !bg[p]) subjectPixels += 1;
  }
  const candidates = (res.fills || []).filter((fill) => !isBackgroundFill(fill));
  const chosen = candidates.slice(0, initialFills);
  let coveredArea = chosen.reduce((n, f) => n + f.area, 0);
  let coverage = subjectPixels ? (coveredArea / subjectPixels) * 100 : 100;
  // 按覆盖率贪心补：默认 120 块不够 95% 就继续加，直到 400 或补够
  for (let i = chosen.length; i < candidates.length && coverage < 95 && chosen.length < hardCap; i += 1) {
    chosen.push(candidates[i]);
    coveredArea += candidates[i].area;
    coverage = subjectPixels ? (coveredArea / subjectPixels) * 100 : 100;
  }
  const shift = (points) => points.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]);
  const makeFill = (f) => ({
    color: f.color,
    points: shift(shrinkPolygon(f.points, inset)),
    holes: [],
    area: f.area,
  });
  const outlineOf = (f) => ({
    color: f.color,
    size: 2.4,
    opacity: 1,
    points: f.points.concat([f.points[0]]),
  });
  const fills = chosen.map(makeFill);
  const outlines = fills.map((f) => ({
    color: f.color,
    size: 2.4,
    opacity: 1,
    points: f.points.concat([f.points[0]]),
  }));
  // 06 部件级 underlay：每个部件先补满自己的区域，色差按面积再分配
  const rawParts = splitFillParts(chosen, cut);
  const partBuild = buildPartUnderlays(rawParts, cut, bg, inset);
  const partUnderlays = partBuild.underlays;
  const parts = rawParts.map((part) => {
    const under = (partUnderlays[part.key] || []).map((f) => ({
      ...f,
      points: shift(f.points),
      holes: f.holes.map((hole) => shift(hole)),
    }));
    return {
      key: part.key,
      name: part.name,
      underlay: under.length,
      fills: under.concat(part.fills.map(makeFill)),
      outlines: part.fills.map((f) => outlineOf(makeFill(f))),
    };
  });
  // 脸和手放最上层：部件分割是启发式的，头发/衣料偶尔会分到大块压在脸上
  const zOrder = { hair: 0, top: 1, bottom: 2, prop: 3, hand: 4, face: 5 };
  parts.sort((a, b) => (zOrder[a.key] === undefined ? 9 : zOrder[a.key]) - (zOrder[b.key] === undefined ? 9 : zOrder[b.key]));
  // 06a–06e：按颜色 + 位置把铺底拆部件（拆错不致命，上层 clip 到 role:base 兜底）
  return {
    fills,
    outlines,
    parts,
    partLabels: partBuild.labels,
    partKeys: partBuild.keys,
    paths: res.paths || [],
    stats: {
      colorCount,
      minArea,
      fills: fills.length,
      parts: parts.map((p) => ({ key: p.key, name: p.name, fills: p.fills.length, underlay: p.underlay })),
      requestedFills: initialFills,
      candidateFills: candidates.length,
      droppedFills: (res.fills || []).length - fills.length,
      subjectPixels,
      coveragePct: Number(Math.min(100, coverage).toFixed(1)),
      palette: res.stats ? res.stats.palette : null,
    },
  };
}

/** 给算完的五步估一个「非白区域被笔迹/填色盖住多少」的覆盖率。 */
function estimateCoverage(cut, stages) {
  const { w, h, data } = cut;
  const cell = 8;
  const cw = Math.ceil(w / cell);
  const ch = Math.ceil(h / cell);
  const subject = new Uint8Array(cw * ch);
  const cover = new Uint8Array(cw * ch);
  let subjectCells = 0;
  for (let y = 0; y < h; y += cell) {
    for (let x = 0; x < w; x += cell) {
      const i = (y * w + x) * 4;
      const gx = Math.min(cw - 1, x / cell | 0);
      const gy = Math.min(ch - 1, y / cell | 0);
      if (data[i + 3] < 16) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (rgbLum(r, g, b) < 250 || Math.max(r, g, b) - Math.min(r, g, b) > 8) {
        subject[gy * cw + gx] = 1;
        subjectCells += 1;
      }
    }
  }
  const markPolygon = (points) => {
    if (!points || points.length < 3) return;
    let y0 = Infinity, y1 = -Infinity;
    for (const p of points) {
      y0 = Math.min(y0, p[1]);
      y1 = Math.max(y1, p[1]);
    }
    y0 = Math.max(0, Math.floor(y0 / cell));
    y1 = Math.min(ch - 1, Math.ceil(y1 / cell));
    for (let gy = y0; gy <= y1; gy += 1) {
      const yy = gy * cell + cell / 2;
      const xs = [];
      for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
        const a = points[j], b = points[i];
        if ((a[1] > yy) !== (b[1] > yy)) {
          xs.push(a[0] + ((yy - a[1]) * (b[0] - a[0])) / (b[1] - a[1] || 1e-9));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const gx0 = Math.max(0, Math.floor(xs[k] / cell));
        const gx1 = Math.min(cw - 1, Math.floor(xs[k + 1] / cell));
        for (let gx = gx0; gx <= gx1; gx += 1) cover[gy * cw + gx] = 1;
      }
    }
  };
  const markStroke = (points, size) => {
    const r = Math.max(1, (size || 2) / 2);
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1], b = points[i];
      const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(1, Math.ceil(dist / cell));
      for (let k = 0; k <= steps; k += 1) {
        const x = a[0] + ((b[0] - a[0]) * k) / steps;
        const y = a[1] + ((b[1] - a[1]) * k) / steps;
        const gx0 = Math.max(0, Math.floor((x - r) / cell));
        const gx1 = Math.min(cw - 1, Math.floor((x + r) / cell));
        const gy0 = Math.max(0, Math.floor((y - r) / cell));
        const gy1 = Math.min(ch - 1, Math.floor((y + r) / cell));
        for (let gy = gy0; gy <= gy1; gy += 1) {
          for (let gx = gx0; gx <= gx1; gx += 1) cover[gy * cw + gx] = 1;
        }
      }
    }
  };
  for (const stage of stages) {
    if (stage.kind === "fill") for (const f of stage.fills || []) markPolygon(f.points);
    else for (const s of stage.strokes || []) markStroke(s.points, s.size);
  }
  let covered = 0;
  for (let i = 0; i < subject.length; i += 1) if (subject[i] && cover[i]) covered += 1;
  return {
    subjectCells,
    coveredCells: covered,
    coveragePct: subjectCells ? Number(((covered / subjectCells) * 100).toFixed(1)) : 0,
  };
}

// ---------------------------------------------------------------- 闭环四阶段
// 草稿 → 线稿 → 色稿 → 成稿（渲染-做差-补笔）。
// 和旧管线的根本区别：每一阶段都基于「上一阶段已经画出来的画面」，而不是各自从原图重算一遍。
// 成稿阶段不再猜明暗，而是把当前画面真的渲染出来，和原图做差，只在差大的地方补笔。

const CLOSED_PARTS = [
  ["face", "色稿-脸"],
  ["hair", "色稿-头发"],
  ["top", "色稿-上装"],
  ["bottom", "色稿-下装"],
  ["hand", "色稿-手"],
  ["prop", "色稿-道具"],
];

function closedSubjectMask(cut, bgMask) {
  const { w, h, data } = cut;
  const mask = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    if (data[i + 3] < 16 || bgMask[p]) continue;
    const lum = rgbLum(data[i], data[i + 1], data[i + 2]);
    const chroma = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
    if (lum < 235 || (chroma > 22 && lum < 252)) mask[p] = 1;
  }
  return mask;
}

/** ① 草稿：主体剪影降采样取轮廓。只负责位置和比例，不负责像。 */
function closedDraftStage(cut, subject, rect, guidePaths) {
  const { w, h } = cut;
  let jseed = 20261201;
  const rndJitter = () => {
    jseed = (jseed * 1103515245 + 12345) % 2147483648;
    return jseed / 2147483648;
  };
  const ds = Math.max(6, Math.round(Math.min(w, h) / 180));
  const sw = Math.ceil(w / ds);
  const sh = Math.ceil(h / ds);
  const small = new Uint8Array(sw * sh);
  for (let y = 0; y < h; y += 1) {
    const sy = (y / ds) | 0;
    for (let x = 0; x < w; x += 1) {
      if (subject[y * w + x]) small[sy * sw + ((x / ds) | 0)] = 1;
    }
  }
  const lines = [];
  for (const raw of stitchSegments(marchingSquares(small, sw, sh))) {
    if (raw.length < 8) continue;
    const pts = rdp(raw.map((p) => [p[0] / 2 * ds, p[1] / 2 * ds]), ds * 2.5);
    if (pts.length < 5) continue;
    let len = 0;
    for (let i = 1; i < pts.length; i += 1) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (len < Math.min(w, h) * 0.1) continue;
    lines.push({ pts, len });
  }
  lines.sort((a, b) => b.len - a.len);
  const kept = lines.slice(0, 5);
  const canvasStrokes = kept.map((l) => ({
    color: "#8c8994",
    size: Number((Math.min(w, h) / 150).toFixed(1)),
    opacity: 0.16,
    points: l.pts.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]),
  }));
  // 人类草稿不是只有外轮廓：从色阶边界抽一批长线做构图/结构辅助线，低透明度铅笔
  const guides = [];
  for (const path of guidePaths || []) {
    if (guides.length >= 28) break;
    let len = 0;
    for (let i = 1; i < path.length; i += 1) len += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    if (len < Math.min(w, h) * 0.055) continue;
    const stride = Math.max(1, Math.floor(path.length / 6));
    const pts = path.filter((_, i) => i % stride === 0 || i === path.length - 1)
      .map((p) => [Math.round(rect.x + p[0] + (rndJitter() - 0.5) * 4), Math.round(rect.y + p[1] + (rndJitter() - 0.5) * 4)]);
    if (pts.length < 2) continue;
    guides.push({ color: "#8c8994", size: Number((Math.min(w, h) / 240).toFixed(1)), opacity: 0.13, points: pts });
  }
  // 重心/主轴 gesture：一条穿过主体的长线，定动态和重心
  let gsx = 0, gsy = 0, gxx = 0, gyy = 0, gxy = 0, gn = 0;
  let gx0 = w, gy0 = h, gx1 = 0, gy1 = 0;
  for (let y = 0; y < h; y += 3) {
    for (let x = 0; x < w; x += 3) {
      if (!subject[y * w + x]) continue;
      gsx += x; gsy += y; gxx += x * x; gyy += y * y; gxy += x * y; gn += 1;
      gx0 = Math.min(gx0, x); gy0 = Math.min(gy0, y); gx1 = Math.max(gx1, x); gy1 = Math.max(gy1, y);
    }
  }
  let gesture = null;
  if (gn > 30) {
    const cx = gsx / gn;
    const cy = gsy / gn;
    const ang = 0.5 * Math.atan2(2 * (gxy / gn - cx * cy), gxx / gn - cx * cx - (gyy / gn - cy * cy));
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    let t0 = Infinity, t1 = -Infinity;
    for (const [x, y] of [[gx0, gy0], [gx1, gy0], [gx0, gy1], [gx1, gy1]]) {
      const t = (x - cx) * dx + (y - cy) * dy;
      t0 = Math.min(t0, t); t1 = Math.max(t1, t);
    }
    if (t1 - t0 > Math.min(w, h) * 0.3) {
      const px = -dy;
      const py = dx;
      const midOff = (t1 - t0) * 0.035;
      const pts = [
        [cx + dx * t0, cy + dy * t0],
        [cx + dx * (t0 + t1) / 2 + px * midOff, cy + dy * (t0 + t1) / 2 + py * midOff],
        [cx + dx * t1, cy + dy * t1],
      ].map(([x, y]) => [Math.round(rect.x + x), Math.round(rect.y + y)]);
      gesture = { color: "#8c8994", size: Number((Math.min(w, h) / 200).toFixed(1)), opacity: 0.055, points: pts };
    }
  }
  const allStrokes = canvasStrokes.concat(guides);
  if (gesture) allStrokes.push(gesture);
  return {
    stage: {
      key: "draft",
      name: "草稿",
      kind: "brush",
      brush: "pencil",
      taper: true,
      minSize: 0.3,
      strokes: allStrokes,
      stats: { items: allStrokes.length, strokes: allStrokes.length, loops: lines.length, guides: guides.length, gesture: gesture ? 1 : 0 },
    },
    ops: [
      ...kept.map((l) => ({
        kind: "stroke",
        color: "#8c8994",
        size: Number((Math.min(w, h) / 150).toFixed(1)),
        opacity: 0.16,
        taper: true,
        points: l.pts,
      })),
      ...guides.map((g) => ({
        kind: "stroke",
        color: g.color,
        size: g.size,
        opacity: g.opacity,
        taper: true,
        points: g.points.map((p) => [p[0] - rect.x, p[1] - rect.y]),
      })),
      ...(gesture ? [{
        kind: "stroke",
        color: gesture.color,
        size: gesture.size,
        opacity: gesture.opacity,
        taper: true,
        points: gesture.points.map((p) => [p[0] - rect.x, p[1] - rect.y]),
      }] : []),
    ],
  };
}

/**
 * 把骨架断线接成「一笔」：同部件、端点接近、方向接近的线段合并，
 * 再按弧长给压感（起收细、中间粗），更接近画师连续勾线。
 */
function mergeLineSegments(segments, partLabels, partKeys, w) {
  const items = segments.map((s, i) => ({ ...s, id: i, used: false, pts: s.points.map((p) => [p[0], p[1]]) }));
  const angleAt = (pts, end) => {
    const a = end ? pts[pts.length - 2] : pts[1];
    const b = end ? pts[pts.length - 1] : pts[0];
    return Math.atan2(b[1] - a[1], b[0] - a[0]);
  };
  const partOf = (p) => {
    if (!partLabels || !partKeys) return "";
    const x = Math.max(0, Math.min(w - 1, Math.round(p[0])));
    const key = partLabels[Math.round(p[1]) * w + x];
    return key === undefined || key < 0 ? "" : partKeys[key] || "";
  };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  // 相邻部件允许跨接（发梢搭脸、飘带压肩），但端点/方向要求更严
  const ADJ = new Set(["face|hair", "hair|face", "hair|top", "top|hair", "face|hand", "hand|face", "hand|top", "top|hand", "prop|top", "top|prop", "prop|bottom", "bottom|prop", "hair|prop", "prop|hair"]);
  const adjacent = (a, b) => Boolean(a && b && ADJ.has(`${a}|${b}`));
  const chains = [];
  for (const item of items) {
    if (item.used) continue;
    item.used = true;
    const chain = { pts: [...item.pts], color: item.color, size: item.size, part: partOf(item.pts[Math.floor(item.pts.length / 2)]) };
    let grew = true;
    while (grew) {
      grew = false;
      for (const end of [true, false]) {
        if (!end) {
          // 反向后再从另一端接，等于向起笔方向延伸
          chain.pts.reverse();
        }
        const tip = chain.pts[chain.pts.length - 1];
        const base = chain.pts[Math.max(0, chain.pts.length - 2)];
        const dir = Math.atan2(tip[1] - base[1], tip[0] - base[0]);
        let best = null;
        let bestScore = Infinity;
        for (const other of items) {
          if (other.used) continue;
          const ds = dist(tip, other.pts[0]);
          const de = dist(tip, other.pts[other.pts.length - 1]);
          const reversed = de < ds;
          const gap = Math.min(ds, de);
          const opart = partOf(reversed ? other.pts[other.pts.length - 1] : other.pts[0]);
          const samePart = !chain.part || !opart || chain.part === opart;
          if (gap > (samePart ? 26 : 22)) continue;
          const op = reversed ? other.pts[other.pts.length - 1] : other.pts[0];
          const ang = Math.atan2(op[1] - tip[1], op[0] - tip[0]);
          let diff = Math.abs(ang - dir);
          if (diff > Math.PI) diff = 2 * Math.PI - diff;
          if (diff > (samePart ? 0.85 : 0.55)) continue;
          if (chain.part && opart && chain.part !== opart && !adjacent(chain.part, opart)) continue;
          const score = gap + diff * 8;
          if (score < bestScore) { bestScore = score; best = { other, reversed }; }
        }
        if (best) {
          const pts = best.reversed ? [...best.other.pts].reverse() : best.other.pts;
          // 去掉重叠端点，避免笔迹回勾
          if (dist(chain.pts[chain.pts.length - 1], pts[0]) < 1) pts.shift();
          chain.pts.push(...pts);
          best.other.used = true;
          if (!chain.part) chain.part = partOf(pts[Math.floor(pts.length / 2)]);
          grew = true;
          break;
        }
        if (!end) chain.pts.reverse();
      }
    }
    if (chain.pts.length >= 6) chains.push(chain);
  }
  const result = chains.map((chain) => {
    const n = chain.pts.length;
    let len = 0;
    for (let i = 1; i < n; i += 1) len += Math.hypot(chain.pts[i][0] - chain.pts[i - 1][0], chain.pts[i][1] - chain.pts[i - 1][1]);
    const pts = chain.pts.map((p, i) => {
      const t = n <= 2 ? 0.5 : i / (n - 1);
      const pressure = Number((0.32 + 0.58 * Math.sin(Math.PI * t)).toFixed(2));
      return [Math.round(p[0]), Math.round(p[1]), pressure];
    });
    // 大结构线先落、线更粗；细节短笔后压，接近画师先长线后收拾的顺序
    const base = chain.part === "face" ? 1.5 : chain.part === "hair" ? 1.7 : 2.0;
    const size = Number((base + Math.min(0.7, len / 520)).toFixed(2));
    return { color: chain.color, size, opacity: 0.9, len, points: pts };
  });
  result.sort((a, b) => b.len - a.len);
  return result.map(({ len, ...rest }) => rest);
}

/** 扫描线填充局部 mask（比逐像素 pointInPolygon 快一个量级）。 */
function rasterRingLocal(ring, bw, bh, x0, y0, out, value) {
  const n = ring.length;
  for (let y = 0; y < bh; y += 1) {
    const yc = y0 + y + 0.5;
    const xs = [];
    for (let i = 0; i < n; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % n];
      if ((a[1] <= yc && b[1] > yc) || (b[1] <= yc && a[1] > yc)) {
        xs.push(a[0] + ((yc - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.ceil(xs[k] - x0));
      const xb = Math.min(bw - 1, Math.floor(xs[k + 1] - x0));
      for (let x = xa; x <= xb; x += 1) out[y * bw + x] = value;
    }
  }
}

/** 把一个色块按线稿切开：只保留线稿没有盖到的连通块，色稿不再跨线。 */
function splitFillByLine(fill, lineMask, w, h, lineSum, iw, data) {
  if (fill.area < w * h * 0.0025) return [fill];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of fill.points) {
    x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
    y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
  }
  x0 = Math.max(0, Math.floor(x0) - 1);
  y0 = Math.max(0, Math.floor(y0) - 1);
  x1 = Math.min(w - 1, Math.ceil(x1) + 1);
  y1 = Math.min(h - 1, Math.ceil(y1) + 1);
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  if (bw < 4 || bh < 4) return [fill];
  const onLine = lineSum[(y1 + 1) * iw + (x1 + 1)] - lineSum[y0 * iw + (x1 + 1)] - lineSum[(y1 + 1) * iw + x0] + lineSum[y0 * iw + x0];
  if (onLine < 1) return [fill];
  const local = new Uint8Array(bw * bh);
  rasterRingLocal(fill.points, bw, bh, x0, y0, local, 1);
  for (const hole of fill.holes || []) rasterRingLocal(hole, bw, bh, x0, y0, local, 0);
  for (let y = 0; y < bh; y += 1) {
    for (let x = 0; x < bw; x += 1) {
      if (local[y * bw + x] && lineMask[(y0 + y) * w + x0 + x]) local[y * bw + x] = 0;
    }
  }
  const seen = new Uint8Array(bw * bh);
  const stack = new Int32Array(bw * bh);
  const parts = [];
  for (let p = 0; p < bw * bh; p += 1) {
    if (!local[p] || seen[p]) continue;
    let top = 1;
    stack[0] = p;
    seen[p] = 1;
    const pixels = [p];
    while (top > 0) {
      top -= 1;
      const q = stack[top];
      const x = q % bw;
      const y = (q - x) / bw;
      const nb = [x > 0 ? q - 1 : -1, x < bw - 1 ? q + 1 : -1, y > 0 ? q - bw : -1, y < bh - 1 ? q + bw : -1];
      for (const nq of nb) {
        if (nq < 0 || seen[nq] || !local[nq]) continue;
        seen[nq] = 1;
        stack[top] = nq;
        top += 1;
        pixels.push(nq);
      }
    }
    if (pixels.length >= 12) parts.push(pixels);
  }
  if (parts.length <= 1 || parts.length > 60) return [fill];
  const out = [];
  for (const pixels of parts) {
    const comp = new Uint8Array(bw * bh);
    let sr = 0, sg = 0, sb = 0, sn = 0;
    for (const q of pixels) {
      comp[q] = 1;
      const px = x0 + (q % bw);
      const py = y0 + Math.floor(q / bw);
      const i = (py * w + px) * 4;
      if (data[i + 3] < 16) continue;
      sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; sn += 1;
    }
    // 每个线稿单元按参考图局部平均取色；太小的单元沿用原色块，避免噪点
    const color = sn >= 24 ? rgbHex(sr / sn, sg / sn, sb / sn) : fill.color;
    for (const f of maskToFills(comp, bw, bh, color, 8, 0.9)) {
      out.push({
        color,
        points: f.points.map((p) => [Math.round(p[0] + x0), Math.round(p[1] + y0)]),
        holes: [],
        area: f.area,
      });
    }
  }
  return out.length ? out : [fill];
}

/** ② 线稿：Sobel 强边 → 抽中心线。它划定边界，后面的色块和补笔都不许越线。 */
function closedLineStage(cut, subject, rect, partLabels, partKeys) {
  const { w, h, data } = cut;
  const lum = new Float32Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) lum[p] = rgbLum(data[i], data[i + 1], data[i + 2]);
  const mag = new Float32Array(w * h);
  const score = new Float32Array(w * h);
  const thrMap = new Float32Array(w * h);
  let total = 0;
  for (let p = 0; p < w * h; p += 1) if (subject[p]) total += 1;
  for (let y = 1; y < h - 1; y += 1) {
    const row = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const p = row + x;
      if (!subject[p]) continue;
      const gx = (lum[p - w + 1] + 2 * lum[p + 1] + lum[p + w + 1]) - (lum[p - w - 1] + 2 * lum[p - 1] + lum[p + w - 1]);
      const gy = (lum[p + w - 1] + 2 * lum[p + w] + lum[p + w + 1]) - (lum[p - w - 1] + 2 * lum[p - w] + lum[p - w + 1]);
      mag[p] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  // 按部件给不同窗口/阈值：脸/发用小窗更敏感，衣料用大窗压纹理噪点
  const PART_CFG = {
    face: { r: 8, k: 0.2, min: 3.5, dark: 0.28 },
    hair: { r: 9, k: 0.24, min: 4, dark: 0.55 },
    hand: { r: 9, k: 0.24, min: 4, dark: 0.35 },
    prop: { r: 8, k: 0.26, min: 4, dark: 0.55 },
    top: { r: 18, k: 0.42, min: 5.5, dark: 0.4 },
    bottom: { r: 18, k: 0.42, min: 5.5, dark: 0.4 },
  };
  const DEF_CFG = { r: 14, k: 0.35, min: 5, dark: 0.45 };
  const cfgAt = (p) => {
    if (!partLabels || !partKeys) return DEF_CFG;
    const idx = partLabels[p];
    const key = idx >= 0 ? partKeys[idx] : null;
    return PART_CFG[key] || DEF_CFG;
  };
  const maxRadius = 18;
  const iw = w + 1;
  const cntI = new Float64Array(iw * (h + 1));
  const lumI = new Float64Array(iw * (h + 1));
  const magI = new Float64Array(iw * (h + 1));
  const mag2I = new Float64Array(iw * (h + 1));
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = y * w + x;
      const k = (y + 1) * iw + (x + 1);
      const on = subject[p] ? 1 : 0;
      const m = mag[p];
      cntI[k] = cntI[k - 1] + cntI[k - iw] - cntI[k - iw - 1] + on;
      lumI[k] = lumI[k - 1] + lumI[k - iw] - lumI[k - iw - 1] + (on ? lum[p] : 0);
      magI[k] = magI[k - 1] + magI[k - iw] - magI[k - iw - 1] + (on ? m : 0);
      mag2I[k] = mag2I[k - 1] + mag2I[k - iw] - mag2I[k - iw - 1] + (on ? m * m : 0);
    }
  }
  const boxSum = (I, x0, y0, x1, y1) => I[(y1 + 1) * iw + (x1 + 1)] - I[y0 * iw + (x1 + 1)] - I[(y1 + 1) * iw + x0] + I[y0 * iw + x0];
  const hist = new Uint32Array(128);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = y * w + x;
      if (!subject[p]) continue;
      const cfg = cfgAt(p);
      const radius = Math.min(maxRadius, Math.max(5, cfg.r));
      const x0 = Math.max(0, x - radius);
      const y0 = Math.max(0, y - radius);
      const x1 = Math.min(w - 1, x + radius);
      const y1 = Math.min(h - 1, y + radius);
      const n = Math.max(1, boxSum(cntI, x0, y0, x1, y1));
      const meanMag = boxSum(magI, x0, y0, x1, y1) / n;
      const meanMag2 = boxSum(mag2I, x0, y0, x1, y1) / n;
      const stdMag = Math.sqrt(Math.max(0, meanMag2 - meanMag * meanMag));
      const meanLum = boxSum(lumI, x0, y0, x1, y1) / n;
      // 暗部增益：深色密集处梯度绝对值小，但相对对比更重要
      const boost = 0.55 + 0.9 * (1 - Math.min(255, Math.max(0, meanLum)) / 255);
      // 结构线通常是「比周围暗的脊」：梯度 + 局部暗差，深色衣褶/发丝才不会被吞
      const dark = Math.max(0, meanLum - lum[p]);
      const s = mag[p] * boost + dark * cfg.dark;
      score[p] = s;
      thrMap[p] = Math.max(cfg.min, (meanMag + cfg.k * stdMag) * boost);
      hist[Math.min(127, s / 4 | 0)] += 1;
    }
  }
  // 双阈值滞后：强种子 + 弱连通，把断开的衣褶/发丝接成连续线
  const queue = new Int32Array(w * h);
  let qh = 0;
  let qt = 0;
  for (let p = 0; p < w * h; p += 1) {
    if (subject[p] && score[p] >= thrMap[p] * 1.55) {
      queue[qt++] = p;
    }
  }
  const onMask = new Uint8Array(w * h);
  while (qh < qt) {
    const p = queue[qh++];
    if (onMask[p]) continue;
    onMask[p] = 1;
    const x = p % w;
    const y = (p - x) / w;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (!dx && !dy) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const nq = ny * w + nx;
        if (onMask[nq] || !subject[nq]) continue;
        if (score[nq] >= thrMap[nq] * 0.72) queue[qt++] = nq;
      }
    }
  }
  // 只做上限保护：滞后选出的点超过 15% 时再按全局分数收一次
  let onCount = 0;
  let adaptive = 0;
  for (let p = 0; p < w * h; p += 1) {
    if (!onMask[p]) continue;
    onCount += 1;
    adaptive += thrMap[p];
  }
  let capThr = 0;
  if (total > 0 && onCount > total * 0.15) {
    let acc = 0;
    for (let i = 127; i >= 0; i -= 1) {
      acc += hist[i];
      if (acc >= total * 0.15) { capThr = i * 4; break; }
    }
  }
  const thr = onCount > 0 ? adaptive / onCount : 8;
  const ink = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p += 1) {
    const on = onMask[p] && score[p] >= capThr;
    const i = p * 4;
    ink[i] = on ? 0 : 255;
    ink[i + 1] = on ? 0 : 255;
    ink[i + 2] = on ? 0 : 255;
    ink[i + 3] = 255;
  }
  const traced = traceInk(ink, w, h, {
    mode: "center",
    threshold: 0.5,
    minLength: Math.max(8, Math.round(Math.min(w, h) * 0.008)),
    maxLines: 1200,
    tolerance: 1.2,
    smooth: 2,
    fit: true,
  });
  const inner = [];
  const lineParts = {};
  for (const path of traced.paths || []) {
    if (path.length < 3) continue;
    // 断掉的边缘会被连线成一条横穿画面的直线，那种「点很少、跨度极大」的路径一律丢掉
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    let glen = 0;
    let gsum = 0;
    let ltSum = 0;
    let weak = 0;
    for (let i = 0; i < path.length; i += 1) {
      const p = path[i];
      if (p[0] < x0) x0 = p[0];
      if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[1] > y1) y1 = p[1];
      if (i) glen += Math.hypot(p[0] - path[i - 1][0], p[1] - path[i - 1][1]);
      const px = Math.max(0, Math.min(w - 1, Math.round(p[0])));
      const py = Math.max(0, Math.min(h - 1, Math.round(p[1])));
      const q = py * w + px;
      const inSubject = subject[q] === 1;
      const s2 = inSubject ? score[q] : 0;
      const lt = inSubject ? thrMap[q] : 1;
      gsum += s2;
      ltSum += lt;
      if (!inSubject || s2 < lt * 0.72) weak += 1;
    }
    const diag = Math.hypot(x1 - x0, y1 - y0);
    if (diag > Math.min(w, h) * 0.42) continue;
    if (path.length < 8 && glen > Math.max(w, h) * 0.12) continue;
    if (gsum / path.length < (ltSum / path.length) * 0.9) continue;
    // 一条线只要有两成以上落在平滑渐变区，就是「把断边连起来」的伪线，直接丢
    if (weak / path.length > 0.26) continue;
    // 长线必须几乎全程有局部对比，跨过空背景的直线不要
    if (glen > Math.min(w, h) * 0.16 && weak / path.length > 0.1) continue;
    // 再抽 16 个点验支撑：骨架把断边连起来时，中段会落在平滑区
    let support = 0;
    let samples = 0;
    const sampleStep = Math.max(1, Math.floor(path.length / 16));
    for (let i = 0; i < path.length; i += sampleStep) {
      const p = path[i];
      const px = Math.max(0, Math.min(w - 1, Math.round(p[0])));
      const py = Math.max(0, Math.min(h - 1, Math.round(p[1])));
      const q = py * w + px;
      samples += 1;
      if (subject[q] && score[q] >= thrMap[q] * 0.62) support += 1;
    }
    if (samples >= 8 && support / samples < 0.55) continue;
    let bestL = 999;
    let best = null;
    for (const p of path) {
      const px = Math.max(0, Math.min(w - 1, Math.round(p[0])));
      const py = Math.max(0, Math.min(h - 1, Math.round(p[1])));
      const i = (py * w + px) * 4;
      const l = rgbLum(data[i], data[i + 1], data[i + 2]);
      if (l < bestL) { bestL = l; best = [data[i], data[i + 1], data[i + 2]]; }
    }
    if (!best) continue;
    // 线色按局部底色自动压暗：浅色衣服上的线不再是浅灰
    const mid = path[Math.floor(path.length / 2)];
    const mx = Math.max(0, Math.min(w - 1, Math.round(mid[0])));
    const my = Math.max(0, Math.min(h - 1, Math.round(mid[1])));
    const lr = 10;
    const lx0 = Math.max(0, mx - lr);
    const ly0 = Math.max(0, my - lr);
    const lx1 = Math.min(w - 1, mx + lr);
    const ly1 = Math.min(h - 1, my + lr);
    const ln = Math.max(1, boxSum(cntI, lx0, ly0, lx1, ly1));
    const baseLum = boxSum(lumI, lx0, ly0, lx1, ly1) / ln;
    const partIdx = partLabels ? partLabels[my * w + mx] : -1;
    const partKey = partIdx >= 0 && partKeys ? partKeys[partIdx] : "";
    const targetLum = Math.max(25, Math.min(108, baseLum * (partKey === "face" ? 0.36 : partKey === "hair" ? 0.4 : 0.44)));
    const scale = Math.max(0.2, Math.min(1, targetLum / Math.max(10, bestL)));
    lineParts[partKey || "unknown"] = (lineParts[partKey || "unknown"] || 0) + 1;
    inner.push({
      color: rgbHex(best[0] * scale, best[1] * scale, best[2] * scale),
      size: 2,
      opacity: 0.9,
      points: path.map((p) => [Math.round(p[0]), Math.round(p[1])]),
    });
  }
  const merged = mergeLineSegments(inner, partLabels, partKeys, w);
  return {
    stage: {
      key: "line",
      name: "线稿",
      kind: "brush",
      brush: "liner",
      taper: true,
      minSize: 0.3,
      strokes: merged.map((s) => ({ ...s, points: s.points.map((p) => [p[0] + rect.x, p[1] + rect.y, p[2]]) })),
      stats: { items: merged.length, strokes: merged.length, segments: inner.length, threshold: Math.round(thr), adaptive: true, partAware: true, parts: lineParts, localWindow: maxRadius, inkPct: total ? Math.round((onCount / total) * 1000) / 10 : 0 },
    },
    ops: merged.map((s) => ({ kind: "stroke", ...s, taper: true, minSize: 0.3 })),
  };
}

/** ④ 成稿：渲染 → 做差 → 补笔，一轮比一轮细。 */
function closedRefineStages(cut, subject, bgMask, field, rect, rnd, baseOps, baseSurf, opts) {
  if (opts.refine === false || opts.closedRounds === 0) return { stages: [], surf: baseSurf, meanErr: 0 };
  const { w, h, data } = cut;
  // 四轮不只按误差，还给人类画师的语义：大关系 → 中间调 → 暗部 → 收形
  const baseRounds = [
    { key: "finish1", name: "成稿-大关系", gap: 15, thr: 40, cap: 240, size: 13, opacity: 0.55, tone: [0, 255] },
    { key: "finish2", name: "成稿-中间调", gap: 9, thr: 28, cap: 420, size: 8.5, opacity: 0.58, tone: [55, 215] },
    { key: "finish3", name: "成稿-暗部", gap: 6, thr: 20, cap: 640, size: 5.5, opacity: 0.62, tone: [0, 140] },
    { key: "finish4", name: "成稿-收形", gap: 4, thr: 14, cap: 860, size: 3.5, opacity: 0.66, tone: [0, 255] },
    { key: "finish5", name: "成稿-高光", gap: 3, thr: 16, cap: 320, size: 2.4, opacity: 0.6, tone: [185, 255], blend: "normal" },
  ];
  const budget = Math.max(600, Math.min(40000, Number(opts.maxStrokes) || 8000));
  // maxStrokes 要真的是参数：以前五轮上限硬编码合计 2480，预算恒大于它，
  // 所以 maxStrokes=4000 和 12000 出图逐字节相同（工具却回显「已加到 12000」）。
  // 这里按预算给每轮上限和取样间距同时缩放：预算 <= 4000 时 scale=1，
  // 行为与旧版完全一致（不为了「参数更严」反而降质）；给得更多才把笔拆得更细、
  // 取样更密，笔数才真的会涨。
  const budgetScale = Math.max(1, budget / 4000);
  const rounds = baseRounds.map((r) => ({
    ...r,
    cap: Math.max(24, Math.round(r.cap * budgetScale)),
    gap: Math.max(2, Math.round(r.gap / Math.sqrt(budgetScale))),
    size: Math.max(1.2, r.size / Math.sqrt(Math.sqrt(budgetScale))),
  }));
  let surf = baseSurf;
  const stages = [];
  const errOf = (x, y) => {
    const i = (y * w + x) * 4;
    return Math.abs(surf.data[i] - data[i]) + Math.abs(surf.data[i + 1] - data[i + 1]) + Math.abs(surf.data[i + 2] - data[i + 2]);
  };
  const meanErr = (on) => {
    const src = on || surf;
    let sum = 0;
    let n = 0;
    for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
      if (!subject[p]) continue;
      sum += Math.abs(src.data[i] - data[i]) + Math.abs(src.data[i + 1] - data[i + 1]) + Math.abs(src.data[i + 2] - data[i + 2]);
      n += 1;
    }
    return n ? sum / n : 0;
  };
  let prevErr = meanErr();
  let used = 0;
  for (const round of rounds) {
    const cap = Math.max(40, Math.min(round.cap, budget - used));
    if (cap <= 40) break;
    const cands = [];
    for (let y = round.gap / 2; y < h; y += round.gap) {
      for (let x = round.gap / 2; x < w; x += round.gap) {
        const xi = Math.round(x);
        const yi = Math.round(y);
        if (xi < 2 || yi < 2 || xi >= w - 2 || yi >= h - 2) continue;
        if (!subject[yi * w + xi] || bgMask[yi * w + xi]) continue;
        const e = errOf(xi, yi);
        if (e < round.thr) continue;
        const L = rgbLum(data[yi * w + xi], data[yi * w + xi + 1], data[yi * w + xi + 2]);
        // 语义是偏好不是硬门槛：中间调/暗部/高光优先，但不放弃范围外的高误差点
        const prefer = round.key === "finish2" || round.key === "finish3" || round.key === "finish5";
        const inTone = L >= round.tone[0] && L <= round.tone[1];
        const toneBoost = round.key === "finish5" ? 1.3 : 1.25;
        const toneFall = round.key === "finish5" ? 0.45 : 0.72;
        const score = prefer ? e * (inTone ? toneBoost : toneFall) : e;
        cands.push({ x: xi, y: yi, e, score });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    const chosen = [];
    const strokes = [];
    const ops = [];
    // 间距去重原来是 chosen.some(...) 的 O(n²)：笔数一多（预算放大后几千笔）就卡成几十秒。
    // 换成格子哈希，判定等价，复杂度降到 O(1) 摊还。
    const minDist = round.gap * 1.6;
    const cellOf = Math.max(4, minDist);
    const grid = new Map();
    const tooClose = (x, y) => {
      const gx = Math.floor(x / cellOf);
      const gy = Math.floor(y / cellOf);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const arr = grid.get((gy + dy) * 100003 + (gx + dx));
          if (!arr) continue;
          for (const q of arr) if (Math.hypot(q[0] - x, q[1] - y) < minDist) return true;
        }
      }
      return false;
    };
    const mark = (x, y) => {
      const key = Math.floor(y / cellOf) * 100003 + Math.floor(x / cellOf);
      const arr = grid.get(key);
      if (arr) arr.push([x, y]); else grid.set(key, [[x, y]]);
    };
    for (const c of cands) {
      if (strokes.length >= cap) break;
      if (tooClose(c.x, c.y)) continue;
      const traced = traceFlowStroke(cut, field, bgMask, c.x, c.y, {
        stepLen: Math.max(2, round.size * 0.32),
        maxLen: Math.min(w, h) * 0.09,
        minLen: Math.max(round.size * 1.8, 8),
        tol: 14,
      });
      if (!traced) continue;
      chosen.push(c);
      mark(c.x, c.y);
      const color = rgbHex(traced.avg[0], traced.avg[1], traced.avg[2]);
      strokes.push({
        color,
        size: Number((round.size * (0.85 + 0.3 * rnd())).toFixed(2)),
        opacity: round.opacity,
        points: toCanvas(traced.points, rect),
      });
      ops.push({
        kind: "stroke",
        color,
        size: round.size,
        opacity: round.opacity,
        taper: true,
        points: traced.points.map((p) => [p[0], p[1], p[2]]),
      });
    }
    if (!strokes.length) continue;
    surf = renderOps(w, h, ops, surf);
    const err = meanErr();
    stages.push({
      key: round.key,
      name: round.name,
      kind: "brush",
      brush: "hard",
      blend: round.blend || "normal",
      taper: true,
      minSize: 0.3,
      strokes,
      stats: {
        items: strokes.length,
        strokes: strokes.length,
        gap: round.gap,
        threshold: round.thr,
        tone: round.tone,
        meanErrBefore: Number(prevErr.toFixed(2)),
        meanErrAfter: Number(err.toFixed(2)),
      },
    });
    used += strokes.length;
    // 这一轮几乎没改善就收手，剩下的交给下一轮更细的笔
    if (err > prevErr * 0.995) {
      prevErr = err;
      break;
    }
    prevErr = err;
  }
  // ⑤ 结构暗脊：前五轮是「按误差降序取点 + 顺方向场长笔 + 取笔上平均色」，
  // 本质上是在铺平均色，天生会把眼睛轮廓、唇线、鼻影这类「细而比周围暗的脊」
  // 抹平——这就是脸区打分一直上不去的原因。
  // 用一个 oracle 实验量过：只把参考图脸区 5408 个真实暗脊像素贴到成品上，
  // 脸区 SSIM 就从 0.366 跳到 0.498（整体 0.486→0.493）。说明缺的不是颜色、
  // 是这些暗脊本身。所以再加一轮专门画它们：取局部暗脊点，用细笔、按脊色落笔。
  if (budget - used > 200) {
    const dark = [];
    const dr = 4;
    for (let y = dr; y < h - dr; y += 2) {
      for (let x = dr; x < w - dr; x += 2) {
        const p = y * w + x;
        if (!subject[p] || bgMask[p]) continue;
        const i = p * 4;
        const L = rgbLum(data[i], data[i + 1], data[i + 2]);
        if (L > 205) continue;
        let sum = 0;
        let cnt = 0;
        for (let dy = -dr; dy <= dr; dy += 2) {
          for (let dx = -dr; dx <= dr; dx += 2) {
            const q = (y + dy) * w + (x + dx);
            sum += rgbLum(data[q * 4], data[q * 4 + 1], data[q * 4 + 2]);
            cnt += 1;
          }
        }
        const drop = sum / cnt - L;
        // 暗脊：明显比 4px 邻域暗，且自身已经偏暗（排除白底边缘）
        if (drop < 20) continue;
        // 试过按 drop / 局部亮度 的「相对对比」排序，想把皮肤上的浅脊提到头发前面，
        // 结果 SSIM 0.489→0.488、脸 0.365→0.362，更差，所以仍用绝对 drop。
        dark.push({ x, y, drop, i });
      }
    }
    dark.sort((a, b) => b.drop - a.drop);
    const capDark = Math.max(60, Math.min(2200, Math.round(budget - used)));
    const picked = [];
    const grid2 = new Map();
    const cell2 = 5;
    const near = (x, y) => {
      const gx = Math.floor(x / cell2);
      const gy = Math.floor(y / cell2);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const arr = grid2.get((gy + dy) * 100003 + (gx + dx));
          if (arr && arr.some((q) => Math.hypot(q[0] - x, q[1] - y) < 5)) return true;
        }
      }
      return false;
    };
    const mark2 = (x, y) => {
      const key = Math.floor(y / cell2) * 100003 + Math.floor(x / cell2);
      const arr = grid2.get(key);
      if (arr) arr.push([x, y]); else grid2.set(key, [[x, y]]);
    };
    const strokes2 = [];
    const ops2 = [];
    for (const c of dark) {
      if (strokes2.length >= capDark) break;
      if (near(c.x, c.y)) continue;
      // 沿方向场追一小段，让暗脊连成线而不是一个个点
      const traced = traceFlowStroke(cut, field, bgMask, c.x, c.y, {
        stepLen: 1.6,
        maxLen: Math.min(w, h) * 0.035,
        minLen: 3,
        tol: 22,
      });
      // 追踪失败不等于这个暗脊不存在：五官（眼线/眉毛/唇线/鼻影）本来就是
      // 又细又短的短脊，方向场在那里几乎没有连贯性，`traceFlowStroke` 的
      // minLen/tol 会直接把它判成「没东西」。实测五官区有 162 个皮肤上的暗脊候选，
      // 但这一轮只画出了 7 笔——绝大部分就死在这里。
      // 所以补一条兜底：追踪失败时就把这个点本身落成一小段短笔（沿最暗方向，
      // 长度 2~3px），让它至少能把「这一小块比周围暗」这个事实留在画面上。
      let pts = traced ? traced.points : null;
      if (!pts) {
        // 用 4 邻域里最暗的方向定一小段；都没明显更暗就照着水平方向
        let bestDir = 0;
        let bestL = Infinity;
        for (let a = 0; a < 8; a += 1) {
          const th = (a / 8) * Math.PI * 2;
          const sx = c.x + Math.cos(th) * 2;
          const sy = c.y + Math.sin(th) * 2;
          if (sx < 1 || sy < 1 || sx >= w - 1 || sy >= h - 1) continue;
          const si = (Math.round(sy) * w + Math.round(sx)) * 4;
          const sl = rgbLum(data[si], data[si + 1], data[si + 2]);
          if (sl < bestL) { bestL = sl; bestDir = th; }
        }
        const half = 2.2;
        const a = [c.x - Math.cos(bestDir) * half, c.y - Math.sin(bestDir) * half];
        const b = [c.x + Math.cos(bestDir) * half, c.y + Math.sin(bestDir) * half];
        pts = [
          [Math.round(a[0]), Math.round(a[1]), 0.45],
          [Math.round(c.x), Math.round(c.y), 0.9],
          [Math.round(b[0]), Math.round(b[1]), 0.45],
        ];
      }
      mark2(c.x, c.y);
      // 用脊本身的颜色（比邻域暗），不用笔上平均色——平均色会把脊洗淡
      const color = rgbHex(data[c.i], data[c.i + 1], data[c.i + 2]);
      const size = 1.5;
      strokes2.push({
        color,
        size,
        opacity: 0.75,
        points: toCanvas(pts, rect),
      });
      ops2.push({
        kind: "stroke",
        color,
        size,
        opacity: 0.75,
        taper: true,
        points: pts.map((p) => [p[0], p[1], p[2]]),
      });
    }
    if (strokes2.length) {
      const beforeErr = prevErr;
      // 先画到副本上再决定收不收：直接画进 surf 的话，回退时得整幅重建
      const trial = makeSurface(w, h);
      trial.data.set(surf.data);
      const trialSurf = renderOps(w, h, ops2, trial);
      const afterErr = meanErr(trialSurf);
      // 只在这一轮真的不亏时才收（结构层可能让误差指标略升，但观感更好，
      // 所以这里放宽到 1.02，只挡住明显变差的）
      if (afterErr < beforeErr * 1.02) {
        surf = trialSurf;
        stages.push({
          key: "ridge",
          name: "成稿-结构暗脊",
          kind: "brush",
          brush: "liner",
          blend: "normal",
          taper: true,
          minSize: 0.4,
          strokes: strokes2,
          stats: {
            items: strokes2.length,
            strokes: strokes2.length,
            meanErrBefore: Number(beforeErr.toFixed(2)),
            meanErrAfter: Number(afterErr.toFixed(2)),
          },
        });
        used += strokes2.length;
        prevErr = afterErr;
      }
    }
  }
  return { stages, surf, meanErr: prevErr };
}

/**
 * 闭环版复刻主函数。返回结构和旧版一致，宿主不用改。
 */
function paintClosedLoop(cut, rect, palette, opts = {}) {
  const { w, h, data } = cut;
  const step = Math.max(5, Math.min(40, Math.round(Number(opts.step) || 10)));
  const maxStrokes = Math.max(200, Math.min(40000, Number(opts.maxStrokes) || 8000));
  let seed = 20261201;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const field = buildDirectionField(cut, Math.max(8, Math.round(step)));
  const bgMask = whiteBackgroundMask(cut);
  const subject = closedSubjectMask(cut, bgMask);
  // 「所有纯白像素」掩码（含内部白洞）。bgMask 来自 whiteBackgroundMask——从画布边界
  // flood fill，只覆盖**连通**白底；火焰之间被围住的白缝是内部白洞（15.9 万像素），
  // 它一个都不含。给色块挖白底孔洞要用这张（见 whiteHoles）。
  const pureWhite = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    if (data[i + 3] < 16) continue;
    const pr = data[i];
    const pg = data[i + 1];
    const pb = data[i + 2];
    const pl = 0.299 * pr + 0.587 * pg + 0.114 * pb;
    const pc = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
    if (pl >= 250 && pc <= 8) pureWhite[p] = 1;
  }
  const stages = [];
  const allOps = [];
  const processLog = [];

  // 先做色阶分析（不是可见阶段），供草稿辅助线和线稿部件标签使用
  const quant = paintBaseFromBitmap(cut, rect, {
    ...opts,
    // 调色板采样要用「含内部白洞」的掩码：bgMask 只含连通到画布边缘的白底，
    // 而火焰之间被围住的白缝它不含——于是纯白被采进了调色板（实测 16 色里
    // 有一档 #fffefe / L=254），再被分给脸上本该是暗色的区域，
    // 成品脸上出现纯白色块（参考处是 #6c6266、#745c5a 这种暗色）。
    // pureWhiteMask 把内部白洞也算进去，白就不会被当成调色板的一档。
    bgMask: pureWhite,
    wantEdge: true,
    baseTolerance: opts.baseTolerance === undefined ? 0.95 : opts.baseTolerance,
  });

  // ① 草稿
  const draft = closedDraftStage(cut, subject, rect, quant && quant.paths);
  if (draft.stage.strokes.length) {
    stages.push(draft.stage);
    allOps.push(...draft.ops);
    processLog.push(draft.stage.name);
  }

  // ② 线稿：人类流程里先勾线，再铺色；线稿最终仍在最上层
  const line = closedLineStage(cut, subject, rect, quant && quant.partLabels, quant && quant.partKeys);
  if (line.stage.strokes.length) {
    stages.push(line.stage);
    allOps.push(...line.ops);
    processLog.push(line.stage.name);
  }

  // 从已勾的线稿生成 barrier：色稿只在线的缝里铺，不跨线
  const lineSurf = renderOps(w, h, line.ops);
  const lineMask = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p += 1) if (lineSurf.data[p * 4 + 3] > 16) lineMask[p] = 1;
  const lineDil = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = y * w + x;
      if (lineMask[p] || (x > 0 && lineMask[p - 1]) || (x < w - 1 && lineMask[p + 1]) || (y > 0 && lineMask[p - w]) || (y < h - 1 && lineMask[p + w])) lineDil[p] = 1;
    }
  }
  const lineIW = w + 1;
  const lineSum = new Float64Array(lineIW * (h + 1));
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const k = (y + 1) * lineIW + (x + 1);
      lineSum[k] = lineSum[k - 1] + lineSum[k - lineIW] - lineSum[k - lineIW - 1] + (lineDil[y * w + x] ? 1 : 0);
    }
  }
  const used = new Set();
  let lineClippedFills = 0;
  const pushFlat = (key, name, fills) => {
    if (!fills || !fills.length) return;
    stages.push({
      key: `flat-${key}`,
      name,
      kind: "fill",
      brush: null,
      fills,
      outlines: [],
      parts: [],
      stats: { items: fills.length, fills: fills.length },
    });
    processLog.push(name);
    for (const f of fills) {
      used.add(f);
      allOps.push({ kind: "fill", color: f.color, points: f.points, holes: f.holes || [], alpha: 1 });
    }
  };
  // quant.parts 是数组（[{key,name,fills}]），不是 map；顺序也要按画师习惯：头发→上装→下装→道具→手→脸
  const partByKey = new Map(((quant && quant.parts) || []).map((p) => [p.key, p]));
  // 白底不落笔：整块落在背景上的白色/近白色块（手臂与身体之间那种被围住的空白）要剔掉，
  // 否则会在深色衣服上压出一块白斑
  const bgShareOf = (f) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of f.points) {
      if (p[0] < x0) x0 = p[0];
      if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[1] > y1) y1 = p[1];
    }
    let on = 0;
    let n = 0;
    for (let gy = 0; gy < 6; gy += 1) {
      for (let gx = 0; gx < 6; gx += 1) {
        const x = x0 + (x1 - x0) * ((gx + 0.5) / 6);
        const y = y0 + (y1 - y0) * ((gy + 0.5) / 6);
        if (!pointInPolygon(x, y, f.points)) continue;
        n += 1;
        const pi = Math.round(y) * w + Math.round(x);
        if (pi >= 0 && pi < bgMask.length && bgMask[pi]) on += 1;
      }
    }
    return n ? on / n : 1;
  };
  const keepFill = (f) => bgShareOf(f) < 0.6;
  const partZ = { hair: 0, top: 1, bottom: 2, prop: 3, hand: 4, face: 5 };
  // 「搬家」而不是「删除」：脸部件的色块按亮度拆成两层。
  // 实测脸层里 76% 的面积是 L<100 的暗块——它们不是画错的，是**面部阴影**
  // （鼻影/眼窝/下颌/头发投影），删掉会让脸部 SSIM 从 0.415 暴跌到 0.330。
  // 但它们全挂在「脸」名下又让语义变脏（整层参考均亮度只有 68，皮肤应该 150+）。
  // 正确做法是原样保留这些笔迹、只换层归属：
  //   暗块 → 色稿-面部阴影（先画，在下）
  //   亮块 → 色稿-脸（后画，在上，会盖住部分阴影——这正是原来混合的结果）
  // 顺序很关键：反过来（阴影在上）会压暗脸，实测脸区 0.411→0.384。
  const lumOfFill = (f) => {
    const c = String(f.color || "#000000").replace("#", "");
    const r = parseInt(c.slice(0, 2), 16) || 0;
    const g = parseInt(c.slice(2, 4), 16) || 0;
    const b = parseInt(c.slice(4, 6), 16) || 0;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  };
  const FACE_SHADOW_LUM = 100;
  for (const [key, name] of [...CLOSED_PARTS].sort((a, b) => (partZ[a[0]] ?? 9) - (partZ[b[0]] ?? 9))) {
    const part = partByKey.get(key);
    if (part) {
      const prepared = part.fills.filter(keepFill);
      const clipped = prepared.flatMap((f) => splitFillByLine(f, lineDil, w, h, lineSum, lineIW, data));
      lineClippedFills += Math.max(0, clipped.length - prepared.length);
      // 给色块挖「白底孔洞」：色块多边形会跨过参考图里的纯白区（火焰之间、手臂与身体之间）。
      // 实测「色稿-上装」26.3% 的落笔点在纯白上、全图合计 18.3 万像素。
      // 用 holes 而不是「把色块切成碎块」——碎块会引入大量新边界（0.1.87 实测 SSIM 降 0.008）。
      // holes 只挖内部、外轮廓一条不变。
      const whiteHoles = (f) => {
        if (!pureWhite || !pureWhite.length) return f;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of f.points) {
          if (p[0] < x0) x0 = p[0];
          if (p[0] > x1) x1 = p[0];
          if (p[1] < y0) y0 = p[1];
          if (p[1] > y1) y1 = p[1];
        }
        x0 = Math.max(0, Math.floor(x0));
        y0 = Math.max(0, Math.floor(y0));
        x1 = Math.min(w - 1, Math.ceil(x1));
        y1 = Math.min(h - 1, Math.ceil(y1));
        const bw = x1 - x0 + 1;
        const bh = y1 - y0 + 1;
        if (bw < 4 || bh < 4) return f;
        const mask = new Uint8Array(bw * bh);
        let any = false;
        for (let y = 0; y < bh; y += 1) {
          for (let x = 0; x < bw; x += 1) {
            const gx = x0 + x;
            const gy = y0 + y;
            if (!pureWhite[gy * w + gx]) continue;
            if (!pointInPolygon(gx, gy, f.points)) continue;
            mask[y * bw + x] = 1;
            any = true;
          }
        }
        if (!any) return f;
        const holes = maskToFills(mask, bw, bh, "#ffffff", Math.max(16, Math.round(bw * bh * 0.008)), 1.4)
          .map((hh) => hh.points.map((q) => [Math.round(q[0] + x0), Math.round(q[1] + y0)]))
          .filter((hh) => hh.length >= 3);
        if (!holes.length) return f;
        return { ...f, holes: [...(f.holes || []), ...holes] };
      };
      const holed = clipped.map(whiteHoles);
      if (key === "face") {
        const bright = holed.filter((f) => lumOfFill(f) >= FACE_SHADOW_LUM);
        const shadow = holed.filter((f) => lumOfFill(f) < FACE_SHADOW_LUM);
        // 阴影先入 stages（在下），脸后入（在上）
        if (shadow.length) {
          stages.push({
            key: "flat-face-shadow",
            name: "色稿-面部阴影",
            kind: "fill",
            brush: null,
            fills: shadow,
            outlines: [],
            parts: [],
            role: "occlusion",
            blend: "normal",
            stats: { items: shadow.length, fills: shadow.length },
          });
          processLog.push("色稿-面部阴影");
          for (const f of shadow) {
            used.add(f);
            allOps.push({ kind: "fill", color: f.color, points: f.points, holes: f.holes || [], alpha: 1 });
          }
        }
        pushFlat("face", name, bright);
      } else {
        pushFlat(key, name, holed);
      }
    }
  }
  // 部件拆分必然覆盖全部色块；只有拆分为空（极端情况）才整块兜底，避免重复铺
  if (!used.size) pushFlat("rest", "色稿-其余", (quant && quant.fills) || []);
  if (process.env.DSH_DEBUG_FILLS) {
    // DSH_DEBUG_FILLS="x0,y0,x1,y1" 自定义窗口；默认沿用白发仙人腰带那块
    const win = String(process.env.DSH_DEBUG_FILLS).split(",").map(Number);
    const [wx0, wy0, wx1, wy1] = win.length === 4 && win.every((v) => Number.isFinite(v)) ? win : [800, 1020, 900, 1120];
    for (const f of (quant && quant.fills) || []) {
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const p of f.points) {
        if (p[0] < x0) x0 = p[0];
        if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1];
        if (p[1] > y1) y1 = p[1];
      }
      if (x0 < wx1 && x1 > wx0 && y0 < wy1 && y1 > wy0) {
        console.log("DBG fill", f.color, Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1), "pts", f.points.length, "area", f.area);
      }
    }
  }

  // ④ 成稿：从「已经画出来的画面」出发做差
  const baseSurf = renderOps(w, h, allOps);
  const refine = process.env.DSH_NO_REFINE === "1"
    ? { stages: [], surf: baseSurf, meanErr: 0 }
    : closedRefineStages(cut, subject, bgMask, field, rect, rnd, allOps, baseSurf, { ...opts, maxStrokes });
  stages.push(...refine.stages);
  for (const s of refine.stages) processLog.push(s.name);

  // 线稿最后落：成稿补笔是宽笔，会把线盖掉；把线层提到最上面才保得住结构
  const lineIdx = stages.indexOf(line.stage);
  if (lineIdx >= 0) {
    stages.splice(lineIdx, 1);
    stages.push(line.stage);
  }
  const total = stages.reduce((n, s) => n + (s.kind === "fill" ? s.fills.length : (s.strokes ? s.strokes.length : 0)), 0);
  const strokeTotal = stages.reduce((n, s) => n + (s.strokes ? s.strokes.length : 0), 0);
  const coverage = estimateCoverage(cut, stages);
  return {
    stages,
    total,
    // 合成后统一挡白底用的遮罩（pixels.js rasterDoc 读 doc.whiteMask）
    // 合成后统一挡白底用的遮罩（pixels.js rasterDoc 读 doc.whiteMask）。
    // **存成 RLE 字符串而不是 Uint8Array**：直接塞 Uint8Array 的话，JSON 序列化会
    // 变成 {"0":1,"1":1,...} 这种逐像素键值对——实测 1555200 个条目、doc.json 涨到 16.7MB，
    // 每次存盘/加载都要处理一百多万个键。RLE 后只有 31195 个 run（50 倍压缩）。
    whiteMask: (() => {
      // RLE 编码，**第一段固定是「0 的个数」**（可能为 0），之后 0/1 交替。
      // 必须显式写这个前导 0 段：如果 mask 以 1 开头而编码器省略前导 0，
      // 解码时会把第一段当成 0 的长度，整条掩码错位
      // （实测这种 bug 会让 SSIM 从 0.548 崩到 0.255）。
      const runs = [0];
      let prev = 0;
      for (let p = 0; p < w * h; p += 1) {
        const v = pureWhite[p] ? 1 : 0;
        if (v === prev) { runs[runs.length - 1] += 1; continue; }
        runs.push(1);
        prev = v;
      }
      return `rle:${w}x${h}:${runs.join(",")}`;
    })(),
    stats: {
      mode: "closed-loop",
      process: processLog,
      step,
      maxStrokes,
      coveragePct: coverage.coveragePct,
      subjectCells: coverage.subjectCells,
      coveredCells: coverage.coveredCells,
      baseCoveragePct: quant && quant.stats ? quant.stats.coveragePct : null,
      lineClippedFills,
      strokeTotal,
      meanErr: Number(refine.meanErr.toFixed(2)),
      rounds: refine.stages.map((s) => ({ name: s.name, strokes: s.strokes.length, before: s.stats.meanErrBefore, after: s.stats.meanErrAfter })),
      stages: stages.map((s) => ({
        key: s.key,
        name: s.name,
        kind: s.kind,
        items: s.kind === "fill" ? s.fills.length : s.strokes.length,
        points: s.kind === "fill" ? 0 : s.strokes.reduce((n, x) => n + x.points.length, 0),
      })),
      total,
      disabled: [],
    },
  };
}

/**
 * 五步复刻主函数（宿主侧；有面板时也优先走这里，保证两条路径同一结果）。
 * 返回 { stages, total, stats }。
 */
function paintStrokesFromBitmap(cut, rect, palette, opts = {}) {
  // 默认走闭环四阶段；显式给了 paintStages 的调试路径仍走老的五步管线。
  const asked = opts.stages === undefined ? "" : String(opts.stages || "").trim();
  if (!asked) return paintClosedLoop(cut, rect, palette, opts);
  const { w, h, data } = cut;
  const enabled = parsePaintStages(opts.stages);
  const step = Math.max(5, Math.min(40, Math.round(Number(opts.step) || 10)));
  const maxStrokes = Math.max(200, Math.min(40000, Number(opts.maxStrokes) || 8000));
  const whiteCut = Math.min(252, Math.max(225, opts.minLum === undefined ? 246 : Number(opts.minLum)));
  let seed = 20261130;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const field = buildDirectionField(cut, Math.max(8, Math.round(step * 1.0)));
  const bgMask = whiteBackgroundMask(cut);
  // 暗部/过渡共用一张覆盖图：同一块地方只刷一遍，multiply 不会叠成灰
  const paintCover = new Uint8Array(w * h);
  // 笔数上限要真是参数：笔给得多就把笔变细，覆盖图才塞得进更多笔。
  // 以前宽度固定，空间刷满就再也加不进去，maxStrokes 8000 和 4000 出图几乎一样。
  const density = Math.max(0.5, Math.min(1.4, Math.sqrt(4000 / maxStrokes)));
  const stages = [];
  // 预算真正跟着 maxStrokes 走（不再有常量硬顶）
  const caps = {
    block: Math.round(maxStrokes * 0.28),
    blend: Math.round(maxStrokes * 0.15),
    edge: Math.round(maxStrokes * 0.12),
    accent: Math.round(maxStrokes * 0.03),
    occlusion: Math.round(maxStrokes * 0.05),
    lightblock: Math.round(maxStrokes * 0.04),
    texture: Math.round(maxStrokes * 0.1),
    iridescent: Math.round(maxStrokes * 0.015),
    atmosphere: Math.round(maxStrokes * 0.015),
  };

  const quant = paintBaseFromBitmap(cut, rect, { ...opts, bgMask, wantEdge: true });
  const toneMap = quant && quant.stats && quant.stats.palette ? buildToneMap(cut, quant.stats.palette) : null;
  const toneAt = (x, y) => (toneMap ? toneMap[Math.max(0, Math.min(h - 1, Math.round(y))) * w + Math.max(0, Math.min(w - 1, Math.round(x)))] : 0);

  // ① 铺底（06a–06e 部件）
  if (enabled.has("base")) {
    const fills = quant ? quant.fills : [];
    const outlines = quant ? quant.outlines : [];
    stages.push({
      key: "base",
      name: "固有色平铺",
      kind: "fill",
      brush: null,
      fills,
      outlines,
      parts: quant ? quant.parts : [],
      stats: {
        items: fills.length,
        fills: fills.length,
        outlines: outlines.length,
        parts: quant && quant.stats ? quant.stats.parts : null,
        droppedFills: quant && quant.stats ? quant.stats.droppedFills : 0,
        colorCount: quant && quant.stats ? quant.stats.colorCount : null,
        posterizeCoveragePct: quant && quant.stats ? quant.stats.coveragePct : null,
      },
    });
  }

  // ② 一级暗部：按 tone map 拆 3 级；每级落「沿形体长刷」，不再铺网格短棒
  //    三档 + 过渡共用一张覆盖图：一块地方只刷一遍，避免 multiply 叠四层把颜色叠灰
  if (enabled.has("block")) {
    const minSide = Math.min(w, h);
    // tone 是「像素比它最近的色板色暗多少」。色板一密，绝大多数像素的 tone 只在个位数，
    // 所以三档按 -4/-13/-28 切本来就偏空；但试过把区间放宽、把笔内 tone 校验去掉，
    // 笔会跑到亮面和白底上，满图胶囊。这里保持窄档 + 笔内校验，暗部交给色块和线稿。
    const bands = [
      { key: "block1", name: "一级暗部-浅", from: -4, to: -13, weight: 0.36, wMul: 1.15, lift: 0.26, opacity: [0.26, 0.12], minSize: 0.35, len: 0.24 },
      { key: "block2", name: "一级暗部-中", from: -13, to: -28, weight: 0.36, wMul: 1.0, lift: 0.18, opacity: [0.34, 0.13], minSize: 0.35, len: 0.22 },
      { key: "block3", name: "一级暗部-深", from: -28, to: -999, weight: 0.28, wMul: 0.78, lift: 0.1, opacity: [0.46, 0.16], minSize: 0.3, len: 0.18 },
    ];
    for (const band of bands) {
      const width = Math.max(2.5, (minSide / 110) * band.wMul * density);
      const traced = flowPaintLayer(cut, field, bgMask, {
        width,
        target: Math.max(24, Math.round(caps.block * band.weight * 0.6)),
        maxLen: minSide * band.len,
        // 短到只剩一个胶囊的笔在均匀区就是脏点，按笔宽 4 倍卡掉
        minLen: width * 4,
        tol: 30,
        toneAt,
        toneMin: band.to,
        toneMax: band.from,
        sharedCover: paintCover,
        rnd,
      });
      // 这一档被上一档占满时，补一个空层会让面板多出一行没笔的组，直接跳过
      if (!traced.length) continue;
      const strokes = traced.map((t) => ({
        color: lightenHex(rgbHex(t.avg[0], t.avg[1], t.avg[2]), band.lift),
        size: Number((width * (0.9 + 0.2 * rnd())).toFixed(2)),
        opacity: Number((band.opacity[0] + band.opacity[1] * rnd()).toFixed(2)),
        points: toCanvas(t.points, rect),
      }));
      strokes.sort((a, b) => hexLum(b.color) - hexLum(a.color));
      stages.push({
        key: band.key,
        name: band.name,
        kind: "brush",
        brush: "hard",
        taper: true,
        minSize: band.minSize,
        strokes,
        stats: {
          items: strokes.length,
          strokes: strokes.length,
          from: band.from,
          to: band.to,
          width: Number(width.toFixed(1)),
          avgLen: Math.round(traced.reduce((n, t) => n + t.length, 0) / Math.max(1, traced.length)),
        },
      });
    }
  }

  // ③ 过渡：沿形体刷中间色，冷暖都从原图取
  if (enabled.has("blend")) {
    const minSide = Math.min(w, h);
    const width = Math.max(2, step * 0.45 * density);
    const traced = flowPaintLayer(cut, field, bgMask, {
      width,
      target: Math.max(30, Math.round(caps.blend * 0.7)),
      maxLen: minSide * 0.16,
      minLen: width * 3.5,
      tol: 22,
      toneAt,
      toneMax: -8,
      sharedCover: paintCover,
      rnd,
    });
    const strokes = traced.map((t) => ({
      color: lightenHex(rgbHex(t.avg[0], t.avg[1], t.avg[2]), 0.18),
      size: Number(width.toFixed(2)),
      opacity: Number((0.38 + 0.16 * rnd()).toFixed(2)),
      points: toCanvas(t.points, rect),
    }));
    strokes.sort((a, b) => hexLum(b.color) - hexLum(a.color));
    stages.push({
      key: "blend",
      name: "二级暗部",
      kind: "brush",
      brush: "softround",
      taper: true,
      minSize: 0.45,
      strokes,
      stats: { items: strokes.length, strokes: strokes.length, avgLen: Math.round(traced.reduce((n, t) => n + t.length, 0) / Math.max(1, traced.length)) },
    });
  }

  // ④ 收边：色阶边界 → 沿切线的短硬笔；ΔL 或 Δchroma 任一过线就描
  if (enabled.has("edge") && quant && quant.paths.length) {
    const cap = caps.edge;
    const gap = Math.max(4, Math.round(step * 0.5));
    const paths = [];
    for (const path of quant.paths) {
      const items = [];
      let length = 0;
      let carry = 0;
      for (let i = 1; i < path.length; i += 1) {
        const ax = path[i - 1][0];
        const ay = path[i - 1][1];
        const bx = path[i][0];
        const by = path[i][1];
        const segLen = Math.hypot(bx - ax, by - ay);
        if (segLen < 0.01) continue;
        length += segLen;
        while (carry <= segLen) {
          const t = carry / segLen;
          const lx = ax + (bx - ax) * t;
          const ly = ay + (by - ay) * t;
          const angle = Math.atan2(by - ay, bx - ax);
          const nx = -Math.sin(angle);
          const ny = Math.cos(angle);
          // 法向取 5 个点，选「非白像素最多」的那个，跨白缝时线不断
          let s = null;
          for (let k = -2; k <= 2; k += 1) {
            const cand = paintSample(data, w, h, lx + nx * k * 1.5, ly + ny * k * 1.5, 2, whiteCut);
            if (cand && (!s || cand.inkN > s.inkN || (cand.inkN === s.inkN && cand.whiteFrac < s.whiteFrac))) s = cand;
          }
          if (s && s.inkN > 0) {
            const a = paintSample(data, w, h, lx + nx * 4, ly + ny * 4, 2, whiteCut);
            const b = paintSample(data, w, h, lx - nx * 4, ly - ny * 4, 2, whiteCut);
            if (a && b) {
              const dL = Math.abs(a.lum - b.lum);
              const ca = chromaOf(a.rgb[0], a.rgb[1], a.rgb[2]);
              const cb = chromaOf(b.rgb[0], b.rgb[1], b.rgb[2]);
              const dC = Math.hypot(ca[0] - cb[0], ca[1] - cb[1]);
              // 两侧都是亮面（发光、白布内部）不描线：那不是形体边界，是亮度渐变
              const glow = a.lum > 232 && b.lum > 232;
              // 强边界画实线，弱边界补一条细淡的结构线——五官、衣褶的过渡全靠这档，
              // 只画强边界的话脸会糊成一整块。
              const strong = dL >= 10 || dC >= 13;
              const soft = dL >= 6 || dC >= 8;
              if (!glow && soft) items.push({ lx, ly, angle, s, a, b, strong });
            }
          }
          carry += gap;
        }
        carry -= segLen;
      }
      if (items.length) paths.push({ items, length });
    }
    // 配额按 path 长度比例分配，内部结构不会全被外轮廓挤掉
    const totalLength = paths.reduce((n, p) => n + p.length, 0) || 1;
    const strokes = [];
    for (const path of paths) {
      const quota = Math.max(2, Math.round((cap * path.length) / totalLength));
      const stepN = Math.max(1, Math.floor(path.items.length / quota));
      for (let i = 0; i < path.items.length && strokes.length < cap; i += stepN) {
        const it = path.items[i];
        const dark = it.a.lum <= it.b.lum ? it.a : it.b;
        const color = scaleRgb(dark.inkRgb, 0.7);
        const len = 8 + rnd() * 6;
        const half = len / 2;
        const jitter = (rnd() - 0.5) * 0.14;
        const ca = Math.cos(it.angle + jitter);
        const sa = Math.sin(it.angle + jitter);
        strokes.push({
          color: rgbHex(color[0], color[1], color[2]),
          size: it.strong ? Number((1.1 + rnd() * 0.8).toFixed(2)) : Number((0.7 + rnd() * 0.4).toFixed(2)),
          opacity: it.strong ? Number((0.7 + 0.2 * rnd()).toFixed(2)) : Number((0.3 + 0.16 * rnd()).toFixed(2)),
          points: [
            [Math.round(rect.x + it.lx - ca * half), Math.round(rect.y + it.ly - sa * half)],
            [Math.round(rect.x + it.lx + ca * half), Math.round(rect.y + it.ly + sa * half)],
          ],
        });
      }
    }
    strokes.sort((a, b) => hexLum(b.color) - hexLum(a.color));
    stages.push({ key: "edge", name: "精线稿", kind: "brush", brush: "liner", taper: false, strokes, stats: { items: strokes.length, strokes: strokes.length, paths: paths.length } });
  }

  // ⑤ 点睛：最亮、对比最强的点
  if (enabled.has("accent")) {
    const cap = caps.accent;
    const gap = Math.max(6, Math.round(step * 0.8));
    const cands = [];
    for (let y = gap * 0.5; y < h; y += gap) {
      for (let x = gap * 0.5; x < w; x += gap) {
        const s = paintSample(data, w, h, x, y, gap * 0.9, whiteCut);
        if (!s || s.inkFrac < 0.15) continue;
        if (bgMask[Math.max(0, Math.min(h - 1, Math.round(y))) * w + Math.max(0, Math.min(w - 1, Math.round(x)))]) continue;
        if (s.whiteFrac > 0.9) continue;
        const contrast = s.inkMaxLum - s.minLum;
        const score = s.inkMaxLum - 140 + contrast * 0.6;
        if (s.inkMaxLum < 170 || contrast < 30 || score < 40) continue;
        // 已经在纯白上的地方不再叠高光，screen 会把整块烧成一坨死白
        if (s.inkBright && s.inkBright[0] > 252 && s.inkBright[1] > 252 && s.inkBright[2] > 252 && s.inkFrac > 0.5) continue;
        if (toneAt(x, y) < 6) continue; // 高光只点比固有色亮的地方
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
      const pts = trimOnWhite(paintFlowPath(field, w, h, cand.x, cand.y, 3 + rnd() * 5, f.angle, 3), data, w, h);
      if (pts.length < 2) continue;
      chosen.push(cand);
      strokes.push({
        color: rgbHex(cand.s.inkBright[0], cand.s.inkBright[1], cand.s.inkBright[2]),
        size: Number((1.4 + rnd() * 1.4).toFixed(2)),
        opacity: Number((0.5 + 0.2 * rnd()).toFixed(2)),
        points: toCanvas(pts, rect),
      });
    }
    stages.push({ key: "accent", name: "高光", kind: "brush", brush: "glow", taper: true, minSize: 0.5, strokes, stats: { items: strokes.length, strokes: strokes.length, candidates: cands.length } });
  }

  const edgeStage = stages.find((s) => s.key === "edge");
  const accentStage = stages.find((s) => s.key === "accent");

  // 01 构图草稿：色阶边界的粗折线，低不透明度、锁定
  if (enabled.has("sketch")) {
    const strokes = [];
    for (const path of quant && quant.paths ? quant.paths : []) {
      if (strokes.length >= 120) break;
      let length = 0;
      for (let i = 1; i < path.length; i += 1) length += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
      if (length < 40) continue;
      const pts = path.filter((_, i) => i % 3 === 0 || i === path.length - 1).map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]);
      if (pts.length < 2) continue;
      strokes.push({ color: "#6b7280", size: 1.8, opacity: 0.5, points: pts });
    }
    stages.push({ key: "sketch", name: "构图草稿", kind: "brush", brush: "pencil", opacity: 0.35, locked: true, strokes, stats: { items: strokes.length, strokes: strokes.length } });
  }

  // 04 线稿上色：复用 03 的线形，颜色取原图；渲染时 clip 到 03、锁定透明像素
  if (enabled.has("lineColor") && edgeStage && edgeStage.strokes.length > 0) {
    const strokes = [];
    for (const line of edgeStage.strokes) {
      if (strokes.length >= 600) break;
      const mid = line.points[Math.floor(line.points.length / 2)];
      const samp = paintSample(data, w, h, mid[0] - rect.x, mid[1] - rect.y, 3, whiteCut);
      // 取到白就别描——白线在亮面上只会变成一撮米粒
      if (!samp || samp.lum > 236) continue;
      strokes.push({
        color: samp.inkHex,
        size: Number((line.size * 1.5 + 1).toFixed(2)),
        opacity: 0.9,
        points: line.points,
      });
    }
    stages.push({ key: "lineColor", name: "线稿上色", kind: "brush", brush: "liner", clipTo: "role:line", lockAlpha: true, strokes, stats: { items: strokes.length, strokes: strokes.length } });
  }

  // 05 闭塞线：比固有色暗很多的窄缝/交界
  if (enabled.has("occlusion")) {
    const cap = caps.occlusion;
    const gap = Math.max(5, Math.round(step * 0.6));
    const strokes = [];
    for (let y = gap * 0.5; y < h && strokes.length < cap; y += gap) {
      for (let x = gap * 0.5; x < w && strokes.length < cap; x += gap) {
        if (bgMask[Math.min(h - 1, Math.round(y)) * w + Math.min(w - 1, Math.round(x))]) continue;
        if (toneAt(x, y) > -35) continue;
        const s = paintSample(data, w, h, x, y, gap * 0.8, whiteCut);
        if (!s || s.inkN === 0) continue;
        const f = sampleField(field, x, y);
        const len = 5 + rnd() * 6;
        const pts = trimOnWhite(paintFlowPath(field, w, h, x, y, len, f.angle, 3), data, w, h);
        if (pts.length < 2) continue;
        const dark = scaleRgb(s.dark, 0.45);
        strokes.push({ color: rgbHex(dark[0], dark[1], dark[2]), size: Number((1.2 + rnd() * 1.2).toFixed(2)), opacity: 0.55, points: toCanvas(pts, rect) });
      }
    }
    linkStrokes(strokes, 28);
    stages.push({ key: "occlusion", name: "闭塞线", kind: "brush", brush: "hard", strokes, stats: { items: strokes.length, strokes: strokes.length } });
  }

  // 09 铺光大关系：比固有色亮的区域，宽而低透明度
  if (enabled.has("lightblock")) {
    const cap = caps.lightblock;
    const gap = Math.max(18, Math.round(step * 2));
    const strokes = [];
    for (let y = gap * 0.5; y < h && strokes.length < cap; y += gap) {
      for (let x = gap * 0.5; x < w && strokes.length < cap; x += gap) {
        if (bgMask[Math.min(h - 1, Math.round(y)) * w + Math.min(w - 1, Math.round(x))]) continue;
        if (toneAt(x, y) < 8) continue;
        const s = paintSample(data, w, h, x, y, gap * 0.9, whiteCut);
        if (!s || s.inkN === 0) continue;
        const f = sampleField(field, x, y);
        const width = gap * (0.8 + 0.3 * rnd());
        const pts = trimOnWhite(paintFlowPath(field, w, h, x, y, width * 2.2, f.angle, 5), data, w, h);
        if (pts.length < 2) continue;
        strokes.push({ color: s.inkHex, size: Number(width.toFixed(2)), opacity: Number((0.08 + 0.08 * rnd()).toFixed(2)), points: toCanvas(pts, rect) });
      }
    }
    linkStrokes(strokes, 72);
    stages.push({ key: "lightblock", name: "铺光大关系", approx: true, kind: "brush", brush: "softround", taper: true, minSize: 0.3, strokes, stats: { items: strokes.length, strokes: strokes.length } });
  }

  // 10 材质纹理：程序化纸纹/碎笔，渲染时 clip 到 role:base
  if (enabled.has("texture")) {
    const cap = caps.texture;
    const gap = Math.max(5, Math.round(step * 0.7));
    const strokes = [];
    for (let y = gap * 0.5; y < h && strokes.length < cap; y += gap) {
      for (let x = gap * 0.5; x < w && strokes.length < cap; x += gap) {
        if (rnd() < 0.45) continue;
        if (bgMask[Math.min(h - 1, Math.round(y)) * w + Math.min(w - 1, Math.round(x))]) continue;
        const s = paintSample(data, w, h, x, y, gap * 0.7, whiteCut);
        if (!s || s.inkFrac < 0.1) continue;
        const f = sampleField(field, x, y);
        const len = 2 + rnd() * 5;
        const pts = toCanvas(paintFlowPath(field, w, h, x, y, len, f.angle, 2), rect);
        if (pts.length < 2) continue;
        strokes.push({ color: s.inkHex, size: Number((0.8 + rnd() * 0.8).toFixed(2)), opacity: Number((0.025 + 0.035 * rnd()).toFixed(2)), points: pts });
      }
    }
    stages.push({ key: "texture", name: "材质纹理", approx: true, kind: "brush", brush: "pencil", clipTo: "role:base", strokes, stats: { items: strokes.length, strokes: strokes.length } });
  }

  // 12 镭射反光：沿 11 的高光位置铺色相渐变
  if (enabled.has("iridescent") && accentStage && accentStage.strokes.length > 0) {
    const strokes = accentStage.strokes.slice(0, 90).map((line) => {
      const x = line.points[0][0];
      const color = shiftHueHex(line.color, ((x / w) - 0.5) * 200);
      return { color, size: Number((line.size * 1.1).toFixed(2)), opacity: 0.18, points: line.points };
    });
    stages.push({ key: "iridescent", name: "镭射反光", approx: true, kind: "brush", brush: "glow", clipTo: "role:highlight", strokes, stats: { items: strokes.length, strokes: strokes.length } });
  }

  // 13 氛围光效：画面边缘的大范围色光，overlay 很淡
  if (enabled.has("atmosphere")) {
    const cap = caps.atmosphere;
    const stride = Math.max(30, Math.round(Math.min(w, h) / 12));
    const strokes = [];
    for (let y = stride * 0.5; y < h && strokes.length < cap; y += stride) {
      for (let x = stride * 0.5; x < w && strokes.length < cap; x += stride) {
        const edge = x < w * 0.18 || x > w * 0.82 || y < h * 0.18 || y > h * 0.9;
        if (!edge) continue;
        const s = paintSample(data, w, h, x, y, stride * 0.8, whiteCut);
        if (!s) continue;
        const f = sampleField(field, x, y);
        const width = stride * (1.2 + 0.6 * rnd());
        const pts = paintFlowPath(field, w, h, x, y, width * 2, f.angle, 4);
        if (pts.length < 2) continue;
        strokes.push({ color: s.inkHex, size: Number(width.toFixed(2)), opacity: Number((0.03 + 0.03 * rnd()).toFixed(2)), points: toCanvas(pts, rect) });
      }
    }
    linkStrokes(strokes, 90);
    stages.push({ key: "atmosphere", name: "氛围光效", approx: true, kind: "brush", brush: "airbrush", strokes, stats: { items: strokes.length, strokes: strokes.length } });
  }

  // 14 调色调整：参数化，不产生笔迹；宿主建一个 grade 层
  if (enabled.has("grade")) {
    stages.push({ key: "grade", name: "调色调整", kind: "grade", brush: null, grade: { brightness: 0, contrast: 1, saturation: 1, hue: 0 }, strokes: [], stats: { items: 0 } });
  }

  const total = stages.reduce((n, s) => n + (s.kind === "fill" ? s.fills.length : (s.kind === "grade" ? 0 : s.strokes.length)), 0);
  const strokeTotal = stages.reduce((n, s) => n + (s.kind === "fill" || s.kind === "grade" ? 0 : s.strokes.length), 0);
  const coverage = estimateCoverage(cut, stages);
  return {
    stages,
    total,
    stats: {
      step,
      maxStrokes,
      caps,
      field: { grid: field.grid, cells: field.gw * field.gh, avgMag: Number(field.avgMag.toFixed(2)), avgCoh: Number(field.avgCoh.toFixed(3)) },
      coveragePct: coverage.coveragePct,
      subjectCells: coverage.subjectCells,
      coveredCells: coverage.coveredCells,
      baseCoveragePct: quant && quant.stats ? quant.stats.coveragePct : null,
      droppedFills: quant && quant.stats ? quant.stats.droppedFills : 0,
      strokeTotal,
      stages: stages.map((s) => ({
        key: s.key,
        name: s.name,
        kind: s.kind,
        items: s.kind === "fill" ? s.fills.length : s.strokes.length,
        points: s.kind === "fill" ? 0 : s.strokes.reduce((n, x) => n + x.points.length, 0),
      })),
      total,
      capped: strokeTotal >= maxStrokes,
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
    // hideRef：只看自己画的，不叠参考图层。
    // view 默认显示参考图（作画对照需要），但评估画得如何时它会漏出来
    // （实测影响 20456 个像素 / 2.05%），容易高估自己的画。
    const baseDoc = params.hideRef ? { ...doc, layers: (doc.layers || []).filter((l) => !l.image) } : doc;
    let surf;
    if (params.layer) {
      const one = { ...baseDoc, layers: (baseDoc.layers || []).filter((l) => l.id === params.layer || l.name === params.layer) };
      surf = await rasterDoc(one, { resolve });
    } else {
      surf = await rasterDoc(baseDoc, { resolve });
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
    const wantPaint = params.style === "paint";
    // paint 五步管线不用描线/k-means；这里直接返回，省掉 2~3 秒的死计算
    if (wantPaint) {
      const paint = paintStrokesFromBitmap(cut, rect, null, {
        step: params.paintStep,
        maxStrokes: params.maxStrokes,
        minLum: params.paintMinLum,
        stages: params.paintStages,
        baseColors: params.paintColors,
        baseFills: params.paintBlocks,
        baseMinArea: params.paintBaseMinArea,
        edgeMinLength: params.paintEdgeMinLength,
        edgeMaxLines: params.paintEdgeMaxLines,
      });
      return {
        ok: true, rect, paths: [], widths: [], lineWidth: null, closed: [], fills: [], palette: [],
        mode: "paint", smooth: null, fit: null, inkRatio: null, lines: 0, points: 0, dropped: 0, headless: true,
        paint: paint.total, paintStages: paint.stages, paintStats: paint.stats,
        // 合成后要用的白底遮罩（见 pixels.js rasterDoc 里的 doc.whiteMask）
        whiteMask: paint.whiteMask || null,
      };
    }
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
      minLength: params.minLength === undefined ? 8 : params.minLength,
      // 160 条只够画个记号：1080×1440 的线稿本来就上千段，默认给足
      maxLines: params.maxLines || 2400,
      maxPointsPerLine: params.maxPointsPerLine || 120,
    });
    const palette = kmeansColors(cut.data, Math.max(2, Math.min(8, Number(params.colors) || 6)));
    const paths = t.paths.map((line) => line.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]));
    const widths = pathWidths(inkMask(cut.data, cut.w, cut.h, params.threshold), cut.w, cut.h, t.paths);
    const lineWidth = widths.length ? Number((widths.reduce((a, b) => a + b, 0) / widths.length).toFixed(2)) : null;
    const wantFill = params.style === "flat" || params.style === "anime";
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
    // flat 用色阶连通域直接出块（不依赖描线闭合；线稿交给 lineart/anime）
    let flatFills = null;
    if (params.style === "flat" || params.style === "anime") {
      const pf = posterizeFills(cut.data, cut.w, cut.h, {
        colors: Math.max(2, Math.min(12, Number(params.colors) || 6)),
        minArea: Math.max(30, Number(params.minFill) || 200),
        tolerance: params.tolerance === undefined ? 2 : params.tolerance,
        maxFills: params.maxFills || 60,
        lines: false,
      });
      flatFills = pf.fills.map((f) => ({
        color: f.color,
        points: f.points.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])]),
        holes: (f.holes || []).map((hole) => hole.map((p) => [Math.round(rect.x + p[0]), Math.round(rect.y + p[1])])),
        area: f.area,
      }));
    }
    const fills = flatFills || (wantFill
      ? regionFillsFromBitmap(cut, edgeTrace, palette, { minFill: params.minFill, maxFills: params.maxFills || 200, rect })
      : []);
    // 线色按局部底色压暗，而不是一律用 #111111。
    // 实测 anime 的暗像素占比 59.1%、平均色差 34.8，而 flat 只有 35.2% / 19.0——
    // 差的就是「纯黑线整片盖在色块上」。参考图里线条是跟着底色走的
    // （浅色衣袍上的线是深灰，不是纯黑），paint 管线早就是这么做的
    // （见 closedLineStage 的「线色按局部底色自动压暗」）。
    // 这里给每条线算它沿途的平均底色，再压暗到 45%，最暗不超过 #1a1a1a。
    const lineColors = paths.map((line) => {
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (const pt of line) {
        const lx = Math.round(pt[0] - rect.x);
        const ly = Math.round(pt[1] - rect.y);
        if (lx < 0 || ly < 0 || lx >= cut.w || ly >= cut.h) continue;
        const i = (ly * cut.w + lx) * 4;
        if (cut.data[i + 3] < 32) continue;
        r += cut.data[i];
        g += cut.data[i + 1];
        b += cut.data[i + 2];
        n += 1;
      }
      if (!n) return "#111111";
      const k = 0.45;
      const hex = (v) => Math.max(0, Math.min(255, Math.round(v * k))).toString(16).padStart(2, "0");
      return `#${hex(r / n)}${hex(g / n)}${hex(b / n)}`;
    });
    return {
      ok: true, rect, paths, widths, lineWidth, closed: t.closed, fills, palette, mode, lineColors,
      smooth: t.smooth, fit: t.fit, inkRatio, lines: t.lines, points: t.points, dropped: t.dropped, headless: true,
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
    if (params.paint === true) return comparePaintSurfaces(ref, drawn, rect);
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
  let refInkAll = 0;
  let drawInk = 0;
  let covered = 0;
  let extra = 0;
  let sumDiff = 0;
  // 和 comparePaintSurfaces 同款的 SSIM + 不透明率自检。
  // action=compare 默认走这个函数（不是 paint 那条），所以两边都要有——
  // 只加一边的话，用户用 compare 依然看不到「像不像」。
  const SSIM_BLOCK = 8;
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const blockAcc = new Map();
  let alphaSum = 0;
  let alphaN = 0;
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
      alphaSum += da;
      alphaN += 1;
      // 参考图是不透明白底 PNG，白背景的 alpha 也是 255。把它当成「该画」的话，
      // 覆盖率会被白底稀释，topGaps 也会全落在空白处（全是没用的噪声）。
      const refWhite = rd[si] > 244 && rd[si + 1] > 244 && rd[si + 2] > 244;
      const isRefInk = isRef && !refWhite;
      if (isRef) refInkAll += 1;
      if (isRefInk) {
        refInk += 1;
        // SSIM 采样：只统计参考真正有内容的像素所在的块（和工具口径一致）
        const bk = `${Math.floor((rect.y + y) / SSIM_BLOCK)},${Math.floor((rect.x + x) / SSIM_BLOCK)}`;
        let acc = blockAcc.get(bk);
        if (!acc) { acc = { n: 0, sa: 0, sb: 0, saa: 0, sbb: 0, sab: 0 }; blockAcc.set(bk, acc); }
        const la = 0.299 * rd[si] + 0.587 * rd[si + 1] + 0.114 * rd[si + 2];
        // 成品先合成到白底（透明处 RGB=0，直接当黑会把 SSIM 拉偏）
        const aa = dd[si + 3] / 255;
        const lb = (0.299 * dd[si] + 0.587 * dd[si + 1] + 0.114 * dd[si + 2]) * aa + 255 * (1 - aa);
        acc.n += 1; acc.sa += la; acc.sb += lb;
        acc.saa += la * la; acc.sbb += lb * lb; acc.sab += la * lb;
      }
      if (isDraw) drawInk += 1;
      if (isRefInk && isDraw) {
        covered += 1;
        sumDiff += (Math.abs(rd[si] - dd[si]) + Math.abs(rd[si + 1] - dd[si + 1]) + Math.abs(rd[si + 2] - dd[si + 2])) / 3;
        out[di] = Math.round((rd[si] + dd[si]) / 2);
        out[di + 1] = Math.round((rd[si + 1] + dd[si + 1]) / 2);
        out[di + 2] = Math.round((rd[si + 2] + dd[si + 2]) / 2);
        out[di + 3] = 140;
      } else if (isRefInk) {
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
  // SSIM（8×8 块）
  let ssimSum = 0;
  let ssimN = 0;
  const blockArea = SSIM_BLOCK * SSIM_BLOCK;
  for (const acc of blockAcc.values()) {
    if (acc.n < blockArea * 0.5) continue;
    const n = acc.n;
    const ma = acc.sa / n;
    const mb = acc.sb / n;
    const va = acc.saa / n - ma * ma;
    const vb = acc.sbb / n - mb * mb;
    const cov = acc.sab / n - ma * mb;
    ssimSum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
    ssimN += 1;
  }
  const ssim = ssimN ? Number((ssimSum / ssimN).toFixed(3)) : null;
  const alphaCoveragePct = alphaN ? Number((alphaSum / alphaN / 255 * 100).toFixed(1)) : 0;
  const warnings = [];
  if (alphaN > 0 && alphaCoveragePct < 5) {
    warnings.push(`成品几乎全透明（不透明率 ${alphaCoveragePct}%）：确认比较前是否把透明底合成成了白底，否则指标会被「透明当黑」拉低。`);
  }
  return {
    ok: true,
    dataUrl: dataUrlOf(diff),
    rect,
    metrics: {
      rect,
      refInkPixels: refInk,
      refInkAllPixels: refInkAll,
      drawnInkPixels: drawInk,
      coveredPixels: covered,
      extraPixels: extra,
      // coveragePct 保持老口径（相对全部参考像素，含白底），外面还有按白底占比换算的用法；
      // inkCoveragePct 是相对真正有内容的区域，白底不再参与
      coveragePct: refInkAll ? Number(((covered / refInkAll) * 100).toFixed(1)) : 100,
      inkCoveragePct: refInk ? Number(((covered / refInk) * 100).toFixed(1)) : 100,
      extraPct: drawInk ? Number(((extra / drawInk) * 100).toFixed(1)) : 0,
      meanColorDiff: covered ? Number((sumDiff / covered).toFixed(1)) : null,
      // 结构相似度：这才是「像不像」。覆盖率 68% 不代表画得像。
      ssim,
      ssimBlocks: ssimN,
      alphaCoveragePct,
      topGaps: gaps,
      ...(warnings.length ? { warnings } : {}),
    },
    headless: true,
  };
}

/** 彩稿验收：按「实际覆盖 + RGB 色差」而不是墨迹掩码算，topGaps 里带色差大的格子。 */
export function comparePaintSurfaces(ref, drawn, rect) {
  const rd = ref.data;
  const dd = drawn.data;
  const diff = makeSurface(rect.w, rect.h);
  const out = diff.data;
  let refPx = 0;
  let drawnPx = 0;
  let covered = 0;
  let extra = 0;
  // 运行时自检：统计成品的不透明率。
  // 「透明当黑」这个坑已经踩过两次（0.1.88 的四个评测脚本、0.2.5 新写的 SSIM 逻辑），
  // 每次表现都是「指标突然掉一大截，但代码看着没错」。与其靠人记住，
  // 不如在这里直接判定——成品不透明率异常低时把警告带回去。
  let drawnAlphaSum = 0;
  let drawnAlphaN = 0;
  let colorSum = 0;
  let colorN = 0;
  // SSIM 用的累加器（8×8 块，均值/方差/协方差）。
  // 加这个是因为：用户跑完 replicate 只看到 coveragePct / meanColorDiff，
  // 不知道「像不像」。而这个项目最大的教训就是「覆盖率 68% 不代表画得像」——
  // tools/eval-quality.mjs 里早有 SSIM，但工具回报里没有，用户看不到。
  const SSIM_BLOCK = 8;
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const lumOf = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  const blockAcc = new Map();
  const GRID = 32;
  const cells = new Map();
  for (let y = 0; y < rect.h; y += 1) {
    for (let x = 0; x < rect.w; x += 1) {
      const si = ((rect.y + y) * ref.w + (rect.x + x)) * 4;
      const di = (y * rect.w + x) * 4;
      const ra = rd[si + 3];
      const da = dd[di + 3];
      const isRef = ra > 16;
      const isDraw = da > 16;
      if (isRef) refPx += 1;
      if (isDraw) drawnPx += 1;
      drawnAlphaSum += da;
      drawnAlphaN += 1;
      // SSIM 采样：只统计「参考有内容」的块（和 eval-quality.mjs 同口径）
      if (isRef) {
        const bk = `${Math.floor((rect.y + y) / SSIM_BLOCK)},${Math.floor((rect.x + x) / SSIM_BLOCK)}`;
        let acc = blockAcc.get(bk);
        if (!acc) { acc = { n: 0, sa: 0, sb: 0, saa: 0, sbb: 0, sab: 0 }; blockAcc.set(bk, acc); }
        const la = lumOf(rd, si);
        // 成品要**先合成到白底**再算亮度：导出/画布是透明底，透明处 RGB=0（黑），
        // 直接把 0 当亮度会把 SSIM 拉到 0.32 这种离谱值（0.1.88 修过同一个坑）。
        const da2 = dd[di + 3] / 255;
        const lb = (0.299 * dd[di] + 0.587 * dd[di + 1] + 0.114 * dd[di + 2]) * da2 + 255 * (1 - da2);
        acc.n += 1; acc.sa += la; acc.sb += lb;
        acc.saa += la * la; acc.sbb += lb * lb; acc.sab += la * lb;
      }
      if (isRef && isDraw) {
        covered += 1;
        const dist = (Math.abs(rd[si] - dd[di]) + Math.abs(rd[si + 1] - dd[di + 1]) + Math.abs(rd[si + 2] - dd[di + 2])) / 3;
        colorSum += dist;
        colorN += 1;
        out[di] = Math.round((rd[si] + dd[di]) / 2);
        out[di + 1] = Math.round((rd[si + 1] + dd[di + 1]) / 2);
        out[di + 2] = Math.round((rd[si + 2] + dd[di + 2]) / 2);
        out[di + 3] = 140;
        if (dist >= 50) {
          const key = `${Math.floor((x / rect.w) * GRID)},${Math.floor((y / rect.h) * GRID)}`;
          const cell = cells.get(key) || { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, n: 0 };
          cell.n += 1;
          cell.x0 = Math.min(cell.x0, rect.x + x);
          cell.y0 = Math.min(cell.y0, rect.y + y);
          cell.x1 = Math.max(cell.x1, rect.x + x);
          cell.y1 = Math.max(cell.y1, rect.y + y);
          cells.set(key, cell);
        }
      } else if (isRef) {
        // 参考图有色而画布没有：漏画
        out[di] = 255;
        out[di + 1] = 0;
        out[di + 2] = 255;
        out[di + 3] = 235;
        const key = `${Math.floor((x / rect.w) * GRID)},${Math.floor((y / rect.h) * GRID)}`;
        const cell = cells.get(key) || { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, n: 0 };
        cell.n += 1;
        cell.x0 = Math.min(cell.x0, rect.x + x);
        cell.y0 = Math.min(cell.y0, rect.y + y);
        cell.x1 = Math.max(cell.x1, rect.x + x);
        cell.y1 = Math.max(cell.y1, rect.y + y);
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
  // 算 SSIM：只取「块内样本足够」的块（>= 50% 满），和 eval-quality.mjs 同口径
  let ssimSum = 0;
  let ssimN = 0;
  const blockArea = SSIM_BLOCK * SSIM_BLOCK;
  for (const acc of blockAcc.values()) {
    if (acc.n < blockArea * 0.5) continue;
    const n = acc.n;
    const ma = acc.sa / n;
    const mb = acc.sb / n;
    const va = acc.saa / n - ma * ma;
    const vb = acc.sbb / n - mb * mb;
    const cov = acc.sab / n - ma * mb;
    const s = ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
    ssimSum += s;
    ssimN += 1;
  }
  const ssim = ssimN ? Number((ssimSum / ssimN).toFixed(3)) : null;
  // 自检：正常出图的不透明覆盖率不会低到离谱。低于 5% 基本只有两种可能——
  // 要么真的什么都没画，要么比较时把透明当黑/把通道读错了。
  const alphaCoveragePct = drawnAlphaN ? Number((drawnAlphaSum / drawnAlphaN / 255 * 100).toFixed(1)) : 0;
  const warnings = [];
  if (drawnAlphaN > 0 && alphaCoveragePct < 5) {
    warnings.push(`成品几乎全透明（不透明率 ${alphaCoveragePct}%）：确认比较前是否把透明底合成成了白底，否则 SSIM/色差会被「透明当黑」拉低。`);
  }
  if (ssim !== null && ssim < 0.15 && alphaCoveragePct > 40) {
    warnings.push(`SSIM 只有 ${ssim} 但成品有内容：检查是否两侧亮度口径不一致（参考可能是 sRGB、成品是线性，或反了）。`);
  }
  return {
    ok: true,
    dataUrl: dataUrlOf(diff),
    rect,
    metrics: {
      rect,
      refPixels: refPx,
      drawnPixels: drawnPx,
      coveredPixels: covered,
      extraPixels: extra,
      coveragePct: refPx ? Number(((covered / refPx) * 100).toFixed(1)) : 100,
      extraPct: drawnPx ? Number(((extra / drawnPx) * 100).toFixed(1)) : 0,
      meanColorDiff: colorN ? Number((colorSum / colorN).toFixed(1)) : null,
      meanDeltaE: colorN ? Number((((colorSum / colorN) / 255) * 100).toFixed(1)) : null,
      // SSIM 才是「像不像」的指标。覆盖率 68% 不代表画得像——
      // 这是这个项目最大的一条教训，之前工具回报里只有覆盖率和色差，用户看不到。
      ssim,
      ssimBlocks: ssimN,
      alphaCoveragePct,
      topGaps: gaps,
      ...(warnings.length ? { warnings } : {}),
    },
    headless: true,
  };
}

/** 闭合轮廓取内部主色（宿主版：按点在多边形内采样，不依赖 canvas 遮罩）。 */
function regionFillsFromBitmap(cut, traced, palette, opts = {}) {
  const minFill = Math.max(20, Number(opts.minFill) || 100);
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
