# 五步管线的「带收笔」预览：Pillow 把每条笔迹画成粗细渐变的带状多边形，
# 比 pixels.js 的等宽胶囊更接近面板里的真实笔刷。仅用于肉眼验笔法。
import json
import math
import sys
from PIL import Image, ImageDraw

data = json.load(open('tools/lab-stages.json', encoding='utf-8'))
W, H = data['width'], data['height']
canvas = Image.new('RGBA', (W, H), (255, 255, 255, 255))


def rgb_of(c):
    c = c.lstrip('#')
    return tuple(int(c[i:i + 2], 16) for i in (0, 2, 4))


def norm(dx, dy):
    d = math.hypot(dx, dy) or 1.0
    return dx / d, dy / d


only = sys.argv[1] if len(sys.argv) > 1 else None
for stage in data['stages']:
    if only and stage['key'] != only:
        continue
    if stage['kind'] == 'fill':
        layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        for f in stage['fills'] or []:
            pts = [(p[0], p[1]) for p in f['points']]
            if len(pts) >= 3:
                d.polygon(pts, fill=rgb_of(f['color']) + (255,))
        canvas.alpha_composite(layer)
        continue

    for s in stage['strokes'] or []:
        pts = s['points']
        if len(pts) < 2:
            continue
        size = float(s['size'])
        alpha = int(max(0.0, min(1.0, float(s['opacity']))) * 255)
        color = rgb_of(s['color'])
        taper = bool(stage.get('taper'))
        min_size = float(stage.get('minSize') or 0.5)
        n = len(pts)
        margins = size
        x0 = max(0, int(min(p[0] for p in pts) - margins))
        y0 = max(0, int(min(p[1] for p in pts) - margins))
        x1 = min(W, int(max(p[0] for p in pts) + margins) + 1)
        y1 = min(H, int(max(p[1] for p in pts) + margins) + 1)
        if x1 <= x0 or y1 <= y0:
            continue
        tile = Image.new('RGBA', (x1 - x0, y1 - y0), (0, 0, 0, 0))
        td = ImageDraw.Draw(tile)
        left, right = [], []
        for i, p in enumerate(pts):
            if i == 0:
                tx, ty = norm(pts[1][0] - p[0], pts[1][1] - p[1])
            elif i == n - 1:
                tx, ty = norm(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1])
            else:
                ax, ay = norm(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1])
                bx, by = norm(pts[i + 1][0] - p[0], pts[i + 1][1] - p[1])
                tx, ty = norm(ax + bx, ay + by)
            nx, ny = -ty, tx
            t = i / (n - 1)
            w = size * (min_size + (1 - min_size) * math.sin(math.pi * t)) if taper else size
            r = w / 2
            left.append((p[0] - x0 + nx * r, p[1] - y0 + ny * r))
            right.append((p[0] - x0 - nx * r, p[1] - y0 - ny * r))
        td.polygon(left + right[::-1], fill=color + (alpha,))
        # 端点补圆，免得收笔像被切断
        for p in (pts[0], pts[-1]):
            t = 0 if p is pts[0] else 1
            w = size * (min_size + (1 - min_size) * math.sin(math.pi * t)) if taper else size
            r = w / 2
            td.ellipse((p[0] - x0 - r, p[1] - y0 - r, p[0] - x0 + r, p[1] - y0 + r), fill=color + (alpha,))
        canvas.alpha_composite(tile, (x0, y0))

canvas.convert('RGB').save(f'tools/lab-taper-{only}.png' if only else 'tools/lab-taper.png')
print('tools/lab-taper-' + (only or 'all') + '.png')  # 无参数时实际写 lab-taper.png
