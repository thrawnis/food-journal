#!/usr/bin/env python3
"""Regenerate the home-screen / app icons from the logo in favicon.svg.

The logo (a map pin with a star cut out) is drawn white on the brand colour,
with the star in the brand colour, the same way the navbar shows it. Outputs,
all into tracker/static/icons/:

  icon-192.png, icon-512.png       manifest "any" icons (full-bleed square)
  icon-maskable-192.png, -512.png  manifest "maskable" icons: the pin sits
                                   inside the central 80% safe zone so
                                   Android's circle/squircle masks never clip it
  apple-touch-icon.png             180x180, no transparency (iOS fills any
                                   transparent pixels with black)

Needs only Pillow (already in requirements.txt). The logo's two paths are read
straight from favicon.svg and flattened to polygons here, so the icons always
match the logo:

    python scripts/generate_icons.py

Run it again whenever favicon.svg changes, and commit the PNGs it writes.
Supports the path commands the logo uses (M L H V C S Z, absolute and
relative); it exits with an error on anything else rather than guess.
"""
import re
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ICONS = Path(__file__).resolve().parent.parent / "tracker" / "static" / "icons"
LOGO = ICONS / "favicon.svg"

BRAND = (0x63, 0x66, 0xF1)   # #6366f1
WHITE = (0xFF, 0xFF, 0xFF)
SUPERSAMPLE = 4               # draw 4x larger, then downscale = smooth edges
CURVE_STEPS = 24


def logo_paths():
    """The pin and star path data, read from favicon.svg (pin first)."""
    paths = re.findall(r'<path[^>]*\sd="([^"]+)"', LOGO.read_text())
    if len(paths) != 2:
        sys.exit(f"Expected 2 paths (pin, star) in {LOGO}, found {len(paths)}")
    return paths


def flatten(d):
    """SVG path data -> list of polygons (lists of (x, y)), curves sampled."""
    tokens = re.findall(r"[MmLlHhVvCcSsZz]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?", d)
    polys, poly = [], []
    x = y = 0.0
    start = (0.0, 0.0)
    last_ctrl = None
    cmd = None
    i = 0

    def num():
        nonlocal i
        v = float(tokens[i])
        i += 1
        return v

    def cubic(p0, p1, p2, p3):
        for s in range(1, CURVE_STEPS + 1):
            t = s / CURVE_STEPS
            mt = 1 - t
            poly.append((
                mt**3 * p0[0] + 3 * mt**2 * t * p1[0] + 3 * mt * t**2 * p2[0] + t**3 * p3[0],
                mt**3 * p0[1] + 3 * mt**2 * t * p1[1] + 3 * mt * t**2 * p2[1] + t**3 * p3[1],
            ))

    while i < len(tokens):
        if re.match(r"[A-Za-z]", tokens[i]):
            cmd = tokens[i]
            i += 1
            if cmd in "Zz":
                if poly:
                    polys.append(poly)
                poly, (x, y), last_ctrl = [], start, None
                continue
        if cmd is None:
            sys.exit("Path data must start with a command")
        rel = cmd.islower()
        c = cmd.upper()
        ox, oy = (x, y) if rel else (0.0, 0.0)
        if c == "M":
            if poly:
                polys.append(poly)
            x, y = ox + num(), oy + num()
            start, poly, last_ctrl = (x, y), [(x, y)], None
            cmd = "l" if rel else "L"   # implicit lineto after the first pair
        elif c == "L":
            x, y = ox + num(), oy + num()
            poly.append((x, y))
            last_ctrl = None
        elif c == "H":
            x = ox + num()
            poly.append((x, y))
            last_ctrl = None
        elif c == "V":
            y = oy + num()
            poly.append((x, y))
            last_ctrl = None
        elif c == "C":
            p1 = (ox + num(), oy + num())
            p2 = (ox + num(), oy + num())
            p3 = (ox + num(), oy + num())
            cubic((x, y), p1, p2, p3)
            last_ctrl, (x, y) = p2, p3
        elif c == "S":
            p1 = (2 * x - last_ctrl[0], 2 * y - last_ctrl[1]) if last_ctrl else (x, y)
            p2 = (ox + num(), oy + num())
            p3 = (ox + num(), oy + num())
            cubic((x, y), p1, p2, p3)
            last_ctrl, (x, y) = p2, p3
        else:
            sys.exit(f"Unsupported path command {cmd!r} in favicon.svg")
    if poly:
        polys.append(poly)
    return polys


def bbox(polys):
    xs = [p[0] for poly in polys for p in poly]
    ys = [p[1] for poly in polys for p in poly]
    return min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)


def render(size, pin_height_fraction, name):
    """A square icon: brand background, white pin, brand-coloured star, the pin
    scaled to `pin_height_fraction` of the icon's height and centred."""
    pin_d, star_d = logo_paths()
    pin, star = flatten(pin_d), flatten(star_d)
    bx, by, bw, bh = bbox(pin)
    big = size * SUPERSAMPLE
    scale = big * pin_height_fraction / bh
    tx = (big - bw * scale) / 2 - bx * scale
    ty = (big - bh * scale) / 2 - by * scale

    def tf(poly):
        return [(tx + px * scale, ty + py * scale) for px, py in poly]

    img = Image.new("RGB", (big, big), BRAND)   # RGB: never any transparency
    draw = ImageDraw.Draw(img)
    for poly in pin:
        draw.polygon(tf(poly), fill=WHITE)
    for poly in star:
        draw.polygon(tf(poly), fill=BRAND)
    img.resize((size, size), Image.LANCZOS).save(ICONS / name, optimize=True)
    print(f"wrote {name} ({size}x{size})")


def main():
    # "any": the pin fills ~62% of the height, like the earlier icons did.
    # iOS rounds the corners of the apple-touch-icon itself and shows the
    # whole square, so it gets the same proportions.
    render(192, 0.62, "icon-192.png")
    render(512, 0.62, "icon-512.png")
    render(180, 0.62, "apple-touch-icon.png")
    # "maskable": the safe zone is a centred circle of radius 40% of the size.
    # A pin 52% tall (~36% wide) stays inside it with room to spare.
    render(192, 0.52, "icon-maskable-192.png")
    render(512, 0.52, "icon-maskable-512.png")


if __name__ == "__main__":
    main()
