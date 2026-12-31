#!/usr/bin/env python3
"""Render docs/demo-repair.gif/.cast: asciinema-style replay of the
repair loop, using the documented examples/strings.ts run from the
README (24/26 passed, one repair round fixed 2, 26/26, 100% lines).
Requires Pillow: pip install pillow"""
import json
from PIL import Image, ImageDraw, ImageFont

CMD = "npx assertloom generate examples/strings.ts"
LINES = [
    ("Generating tests for examples/strings.ts with openai (gpt-5.4-mini)...", "#c9d1d9"),
    ("\u2713 Generated 26 test cases", "#3fb950"),
    ("! Ran Jest: 24 passed, 2 failed (bundled Jest, network blocked)", "#d29922"),
    ("-> Repair round 1: fixing the 2 failing tests...", "#58a6ff"),
    ("\u2713 Ran Jest: 26 passed, 0 failed (bundled Jest, network blocked)", "#3fb950"),
    ("\u2713 Coverage: 100% lines", "#3fb950"),
    ("", "#c9d1d9"),
    ("Tests saved to examples/strings.test.ts", "#c9d1d9"),
]
W, H, PAD, LH = 980, 340, 24, 30
try:
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 19)
except OSError:
    font = ImageFont.load_default()

def frame(shown_cmd, shown_lines):
    img = Image.new("RGB", (W, H), "#0d1117")
    d = ImageDraw.Draw(img)
    d.ellipse([PAD, 16, PAD + 12, 28], fill="#f85149")
    d.ellipse([PAD + 20, 16, PAD + 32, 28], fill="#d29922")
    d.ellipse([PAD + 40, 16, PAD + 52, 28], fill="#3fb950")
    y = 52
    d.text((PAD, y), "$ " + shown_cmd, font=font, fill="#e6edf3")
    for text, color in shown_lines:
        y += LH
        d.text((PAD, y), text, font=font, fill=color)
    return img

frames, durations = [], []
for i in range(0, len(CMD) + 1, 3):
    frames.append(frame(CMD[:i], []))
    durations.append(90)
durations[-1] = 700
for i in range(1, len(LINES) + 1):
    frames.append(frame(CMD, LINES[:i]))
    durations.append(1100 if i in (3, 4) else 800)
frames.append(frame(CMD, LINES))
durations.append(2600)
frames[0].save("docs/demo-repair.gif", save_all=True, append_images=frames[1:], duration=durations, loop=0)

cast = [{"version": 2, "width": 100, "height": 14, "title": CMD}]
t = 0.3
for i in range(1, len(CMD) + 1):
    cast.append([round(t, 2), "o", CMD[i - 1]])
    t += 0.04
cast.append([round(t + 0.4, 2), "o", "\r\n"])
t += 1.2
for text, _ in LINES:
    cast.append([round(t, 2), "o", text + "\r\n"])
    t += 1.0
with open("docs/demo-repair.cast", "w") as f:
    for row in cast:
        f.write(json.dumps(row) + "\n")
print("wrote docs/demo-repair.gif and docs/demo-repair.cast")
