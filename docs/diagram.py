#!/usr/bin/env python3
"""Draws docs/how-it-works-{light,dark}.png, the diagram in the README.

    python3 docs/diagram.py

Needs Pillow, the Inter font and DejaVu Sans Mono. Set NODE_X_FONT_DIR if
Inter isn't in /usr/share/fonts/opentype/inter.
"""
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent
S = 2  # pixels per point, so the PNG stays sharp on retina screens
W, H = 880, 440

INTER = Path(os.environ.get('NODE_X_FONT_DIR', '/usr/share/fonts/opentype/inter'))
MONO = '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf'


def font(name, size):
    return ImageFont.truetype(str(INTER / name) if not name.startswith('/') else name, size * S)


THEMES = {
    'light': dict(
        bg='#ffffff', box='#f6f8fa', line='#d0d7de', title='#1f2328', sub='#59636e',
        arrow='#8c959f', label='#59636e', accent='#1a7f37', accent_box='#dafbe1',
        code_bg='#f6f8fa', code='#1f2328', code_dim='#6e7781', code_str='#0a3069',
    ),
    'dark': dict(
        bg='#0d1117', box='#161b22', line='#30363d', title='#e6edf3', sub='#9198a1',
        arrow='#6e7681', label='#9198a1', accent='#3fb950', accent_box='#0f2a1a',
        code_bg='#161b22', code='#e6edf3', code_dim='#7d8590', code_str='#a5d6ff',
    ),
}


def draw(theme):
    t = THEMES[theme]
    img = Image.new('RGB', (W * S, H * S), t['bg'])
    d = ImageDraw.Draw(img)
    f_title = font('Inter-SemiBold.otf', 16)
    f_sub = font('Inter-Regular.otf', 13)
    f_label = font('Inter-Medium.otf', 12)
    f_code = font(MONO, 12)

    def rect(x, y, w, h, fill, outline, r=12, width=1):
        d.rounded_rectangle([x * S, y * S, (x + w) * S, (y + h) * S], r * S, fill=fill, outline=outline, width=width * S)

    def box(x, y, w, h, title, sub, accent=False):
        rect(x, y, w, h, t['accent_box'] if accent else t['box'], t['accent'] if accent else t['line'],
             width=2 if accent else 1)
        cy = y + h / 2
        d.text(((x + w / 2) * S, (cy - 10) * S), title, font=f_title, fill=t['accent'] if accent else t['title'], anchor='mm')
        d.text(((x + w / 2) * S, (cy + 12) * S), sub, font=f_sub, fill=t['sub'], anchor='mm')

    def arrow(points, label=None, at=None, anchor='mm'):
        pts = [(x * S, y * S) for x, y in points]
        d.line(pts, fill=t['arrow'], width=2 * S, joint='curve')
        (x1, y1), (x2, y2) = points[-2], points[-1]
        dx, dy = x2 - x1, y2 - y1
        n = (dx * dx + dy * dy) ** 0.5
        ux, uy = dx / n, dy / n
        k = 8
        tip = (x2, y2)
        left = (x2 - ux * k - uy * k * 0.6, y2 - uy * k + ux * k * 0.6)
        right = (x2 - ux * k + uy * k * 0.6, y2 - uy * k - ux * k * 0.6)
        d.polygon([(p[0] * S, p[1] * S) for p in (tip, left, right)], fill=t['arrow'])
        if label:
            lx, ly = at
            d.text((lx * S, ly * S), label, font=f_label, fill=t['label'], anchor=anchor)

    # The script.
    fx, fy, fw, fh = 24, 150, 250, 140
    rect(fx, fy, fw, fh, t['code_bg'], t['line'])
    d.text(((fx + 16) * S, (fy + 16) * S), 'hello.ts', font=f_title, fill=t['title'])
    d.line([(fx * S, (fy + 46) * S), ((fx + fw) * S, (fy + 46) * S)], fill=t['line'], width=S)
    lines = [
        [('#!/usr/bin/env -S node-x', t['code_dim'])],
        [('import chalk from', t['code'])],
        [("  'npm:chalk@6.0.1'", t['code_str'])],
        [('…', t['code_dim'])],
    ]
    for i, parts in enumerate(lines):
        x = fx + 16
        for text, color in parts:
            d.text((x * S, (fy + 60 + i * 18) * S), text, font=f_code, fill=color)
            x += d.textlength(text, font=f_code) / S

    # Right side: what runs, the cache, the editor.
    cx, cw = 380, 196
    hx, hw = 640, 216
    box(cx, 40, cw, 64, 'node-x', 'a ~2 MB binary', accent=True)
    box(hx, 40, hw, 64, 'node + a resolver hook', 'npm:chalk@6.0.1 → cache')
    box(cx, 188, hx + hw - cx, 64, 'shared cache', 'packages, Node builds, Node’s types, TypeScript')
    box(cx, 336, hx + hw - cx, 64, 'your editor', 'TypeScript from the cache + one node-x plugin')

    # The script goes two ways.
    arrow([(fx + fw, 200), (322, 200), (322, 72), (cx - 4, 72)], 'run it', (330, 136), 'lm')
    arrow([(fx + fw, 240), (322, 240), (322, 368), (cx - 4, 368)], 'open it', (330, 304), 'lm')
    # Running it.
    arrow([(cx + cw, 72), (hx - 4, 72)], 'starts', ((cx + cw + hx) / 2, 60), 'mm')
    arrow([(cx + cw / 2, 104), (cx + cw / 2, 184)], 'npm install', (cx + cw / 2 + 10, 144), 'lm')
    arrow([(hx + hw / 2, 104), (hx + hw / 2, 184)], 'loads from', (hx + hw / 2 + 10, 144), 'lm')
    # The editor reads the same cache.
    arrow([((cx + hx + hw) / 2, 336), ((cx + hx + hw) / 2, 256)], 'TypeScript, types and versions', ((cx + hx + hw) / 2 + 10, 296), 'lm')

    img.save(OUT / f'how-it-works-{theme}.png', optimize=True)


for name in THEMES:
    draw(name)
