"""用 psd-tools 真解析一遍导出的 PSD：层名、尺寸、混合模式、合成能否出图。

PSD 是自己手写的（4 通道 + RLE + 层记录），结构对不对不能只看头 26 字节，
让第三方解析器完整跑一遍才算验过。

用法：python tools/psd-check.py <文件.psd>
"""
import sys
from psd_tools import PSDImage

path = sys.argv[1]
psd = PSDImage.open(path)
print(f"文件      {path}")
print(f"画布      {psd.width}x{psd.height}  channels={psd.channels} depth={psd.depth} mode={psd.color_mode}")
layers = list(psd)
print(f"顶层层数  {len(layers)}")
for layer in layers:
    print(f"  - {layer.name!r:22} kind={layer.kind:8} visible={layer.visible} blend={layer.blend_mode} opacity={layer.opacity} bbox={layer.bbox}")

total = 0
stack = list(layers)
while stack:
    item = stack.pop()
    total += 1
    if item.is_group():
        stack.extend(list(item))
print(f"含组合计  {total}")

comp = psd.composite()
if comp is None:
    print("合成      None（解析器不出图）")
else:
    extrema = comp.convert("RGB").getextrema()
    print(f"合成      {comp.size} {comp.mode} extrema={extrema}")
print("PSD 解析通过" if comp is not None else "PSD 解析失败")
