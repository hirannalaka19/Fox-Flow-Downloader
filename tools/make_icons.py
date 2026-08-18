#!/usr/bin/env python
"""
FoX Google Flow Easy — icon generator.

Draws a flat geometric fox head and writes every size the extension needs.
Everything is defined in normalised (0..1) coordinates and rendered at 8x
before downscaling, so the edges come out clean at 16 px.

    python tools/make_icons.py

Writes: extension/icons/icon16.png, icon48.png, icon128.png, logo-mark.png
"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'extension', 'icons')

# ── Palette ──────────────────────────────────────────────────────────
TOP     = (255, 166, 94)     # head gradient, top
BOTTOM  = (238,  92,  22)    # head gradient, bottom
EAR_IN  = (140,  58,  18)    # inner ear
MUZZLE  = (255, 226, 202)    # snout patch
DARK    = (14,  15,  19)     # eyes + nose

# ── Shape, in normalised coordinates ─────────────────────────────────
HEAD = [
    (0.070, 0.065),   # left ear tip
    (0.252, 0.245),   # left ear base
    (0.500, 0.322),   # forehead dip
    (0.748, 0.245),   # right ear base
    (0.930, 0.065),   # right ear tip
    (0.918, 0.402),   # right temple
    (0.792, 0.663),   # right cheek
    (0.500, 0.945),   # chin
    (0.208, 0.663),   # left cheek
    (0.082, 0.402),   # left temple
]

EAR_L = [(0.118, 0.158), (0.240, 0.276), (0.140, 0.356)]
EAR_R = [(0.882, 0.158), (0.760, 0.276), (0.860, 0.356)]

EYE_L = [(0.258, 0.474), (0.416, 0.508), (0.332, 0.580), (0.254, 0.542)]
EYE_R = [(0.742, 0.474), (0.584, 0.508), (0.668, 0.580), (0.746, 0.542)]

SNOUT = [(0.392, 0.678), (0.608, 0.678), (0.500, 0.945)]
NOSE  = [(0.450, 0.836), (0.550, 0.836), (0.500, 0.932)]

# Simplified feature set for tiny renders: fewer, bigger shapes read better
# at 16 px than a faithful shrink of the full drawing.
EYE_L_S = [(0.212, 0.442), (0.452, 0.500), (0.452, 0.606), (0.212, 0.560)]
EYE_R_S = [(0.788, 0.442), (0.548, 0.500), (0.548, 0.606), (0.788, 0.560)]
SNOUT_S = [(0.398, 0.690), (0.602, 0.690), (0.500, 0.930)]


def scale(points, size):
    return [(x * size, y * size) for x, y in points]


def gradient(size, top, bottom):
    """Vertical two-stop gradient as an RGB image."""
    g = Image.new('RGB', (1, size))
    px = g.load()
    for y in range(size):
        f = y / max(1, size - 1)
        px[0, y] = tuple(int(round(top[i] + (bottom[i] - top[i]) * f)) for i in range(3))
    return g.resize((size, size), Image.NEAREST)


def render(px, simple=False):
    """Render the mark at `px` pixels, supersampled 8x."""
    ss = px * 8
    canvas = Image.new('RGBA', (ss, ss), (0, 0, 0, 0))

    # Head: gradient clipped to the silhouette.
    mask = Image.new('L', (ss, ss), 0)
    ImageDraw.Draw(mask).polygon(scale(HEAD, ss), fill=255)
    head = gradient(ss, TOP, BOTTOM).convert('RGBA')
    canvas.paste(head, (0, 0), mask)

    d = ImageDraw.Draw(canvas)
    d.polygon(scale(EAR_L, ss), fill=EAR_IN)
    d.polygon(scale(EAR_R, ss), fill=EAR_IN)

    if not simple:
        d.polygon(scale(SNOUT, ss), fill=MUZZLE)
        d.polygon(scale(NOSE, ss),  fill=DARK)
        d.polygon(scale(EYE_L, ss), fill=DARK)
        d.polygon(scale(EYE_R, ss), fill=DARK)
    else:
        # 16 px: two heavy eye bars and a chin wedge. The nose disappears at
        # this size anyway and only smears the snout, so it is left out.
        d.polygon(scale(SNOUT_S, ss), fill=MUZZLE)
        d.polygon(scale(EYE_L_S, ss), fill=DARK)
        d.polygon(scale(EYE_R_S, ss), fill=DARK)

    return canvas.resize((px, px), Image.LANCZOS)


def main():
    os.makedirs(OUT, exist_ok=True)
    jobs = [('icon16.png', 16, True),
            ('icon48.png', 48, False),
            ('icon128.png', 128, False),
            ('logo-mark.png', 128, False)]
    for name, px, simple in jobs:
        img = render(px, simple=simple)
        path = os.path.join(OUT, name)
        img.save(path, 'PNG', optimize=True)
        print('wrote %-16s %3dx%-3d  %5d bytes' % (name, px, px, os.path.getsize(path)))


if __name__ == '__main__':
    main()
