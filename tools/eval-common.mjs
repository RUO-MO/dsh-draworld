// 评测脚本共用的「合成到白底」工具。
//
// 为什么必须有：复刻导出的 PNG 是**透明底**，`blitImage` 之后透明像素的 RGB 仍是 0（黑）。
// 不合成的话，任何「留透明 / 挖白洞」的改动都会被评测当成「画了一堆黑」——
// SSIM 崩、色差暴涨。这个坑在交接文档 §7.5 记过一次（当时实测出 46 万个幽灵黑像素），
// 但当时只修了临时脚本，`tools/eval-*.mjs` 这些正式评测工具一直漏着，
// 导致 0.1.8x 期间所有评测口径都偏向「填满像素」的版本。
//
// 用法：import { compositeWhiteInPlace } from './eval-common.mjs';
//       compositeWhiteInPlace(surface);

/** 把 surface 就地合成到不透明白底上（alpha 混合）。 */
export function compositeWhiteInPlace(surf) {
  const d = surf.data;
  const n = surf.w * surf.h;
  for (let p = 0, i = 0; p < n; p += 1, i += 4) {
    const a = d[i + 3] / 255;
    if (a >= 0.999) { d[i + 3] = 255; continue; }
    d[i] = Math.round(d[i] * a + 255 * (1 - a));
    d[i + 1] = Math.round(d[i + 1] * a + 255 * (1 - a));
    d[i + 2] = Math.round(d[i + 2] * a + 255 * (1 - a));
    d[i + 3] = 255;
  }
  return surf;
}
