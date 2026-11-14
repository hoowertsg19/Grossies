"""Deterministic procedural PNG texture generator for Grossie HQ Blender assets.

Generates printed ABS construction-figure faces (expressions) and role/UI decals
into blender/textures/ without external Python dependencies (uses stdlib zlib + struct).
"""

from __future__ import annotations

import math
import os
import struct
import zlib
from pathlib import Path
from typing import Callable


def _chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", crc)


def write_png(path: Path, width: int, height: int, rgba_bytes: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0
        start = y * stride
        raw.extend(rgba_bytes[start : start + stride])
    ihdr = struct.pack("!IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    png_data = (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", idat)
        + _chunk(b"IEND", b"")
    )
    path.write_bytes(png_data)


class CanvasRGBA:
    def __init__(self, width: int, height: int, bg: tuple[int, int, int, int]) -> None:
        self.width = width
        self.height = height
        self.buf = bytearray(bg * (width * height))

    def blend_pixel(self, x: int, y: int, color: tuple[int, int, int, int]) -> None:
        if x < 0 or y < 0 or x >= self.width or y >= self.height:
            return
        idx = (y * self.width + x) * 4
        sr, sg, sb, sa = color
        if sa <= 0:
            return
        if sa >= 255:
            self.buf[idx : idx + 4] = bytes((sr, sg, sb, 255))
            return
        alpha = sa / 255.0
        inv = 1.0 - alpha
        dr, dg, db, da = self.buf[idx : idx + 4]
        self.buf[idx] = int(sr * alpha + dr * inv)
        self.buf[idx + 1] = int(sg * alpha + dg * inv)
        self.buf[idx + 2] = int(sb * alpha + db * inv)
        self.buf[idx + 3] = min(255, int(sa + da * inv))

    def fill_circle(
        self, cx: float, cy: float, r: float, color: tuple[int, int, int, int]
    ) -> None:
        x0 = max(0, int(math.floor(cx - r - 1)))
        x1 = min(self.width - 1, int(math.ceil(cx + r + 1)))
        y0 = max(0, int(math.floor(cy - r - 1)))
        y1 = min(self.height - 1, int(math.ceil(cy + r + 1)))
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                d = math.hypot(x - cx, y - cy)
                if d <= r - 0.5:
                    self.blend_pixel(x, y, color)
                elif d < r + 0.5:
                    cov = max(0.0, min(1.0, r + 0.5 - d))
                    self.blend_pixel(x, y, (color[0], color[1], color[2], int(color[3] * cov)))

    def fill_capsule(
        self,
        x0: float,
        y0: float,
        x1: float,
        y1: float,
        r: float,
        color: tuple[int, int, int, int],
    ) -> None:
        min_x = max(0, int(math.floor(min(x0, x1) - r - 1)))
        max_x = min(self.width - 1, int(math.ceil(max(x0, x1) + r + 1)))
        min_y = max(0, int(math.floor(min(y0, y1) - r - 1)))
        max_y = min(self.height - 1, int(math.ceil(max(y0, y1) + r + 1)))
        dx = x1 - x0
        dy = y1 - y0
        len_sq = dx * dx + dy * dy
        for y in range(min_y, max_y + 1):
            for x in range(min_x, max_x + 1):
                if len_sq <= 1e-6:
                    t = 0.0
                else:
                    t = max(0.0, min(1.0, ((x - x0) * dx + (y - y0) * dy) / len_sq))
                px = x0 + t * dx
                py = y0 + t * dy
                d = math.hypot(x - px, y - py)
                if d <= r - 0.5:
                    self.blend_pixel(x, y, color)
                elif d < r + 0.5:
                    cov = max(0.0, min(1.0, r + 0.5 - d))
                    self.blend_pixel(x, y, (color[0], color[1], color[2], int(color[3] * cov)))

    def fill_arc(
        self,
        cx: float,
        cy: float,
        r: float,
        a0: float,
        a1: float,
        thickness: float,
        color: tuple[int, int, int, int],
        steps: int = 24,
    ) -> None:
        prev_x = cx + math.cos(a0) * r
        prev_y = cy + math.sin(a0) * r
        for i in range(1, steps + 1):
            a = a0 + (a1 - a0) * (i / steps)
            nx = cx + math.cos(a) * r
            ny = cy + math.sin(a) * r
            self.fill_capsule(prev_x, prev_y, nx, ny, thickness, color)
            prev_x, prev_y = nx, ny

    def fill_rect(
        self, x0: int, y0: int, x1: int, y1: int, color: tuple[int, int, int, int]
    ) -> None:
        for y in range(max(0, y0), min(self.height, y1)):
            for x in range(max(0, x0), min(self.width, x1)):
                self.blend_pixel(x, y, color)


def generate_face_texture(path: Path, expression: str = "neutral") -> Path:
    """Create a 512x256 cylindrical-wrap printed face texture (yellow ABS base)."""
    w, h = 512, 256
    skin = (250, 206, 72, 255)
    ink = (28, 25, 31, 255)
    white = (255, 255, 255, 255)
    brow = (68, 44, 28, 255)
    cheek = (242, 145, 95, 110)

    c = CanvasRGBA(w, h, skin)
    # Front face sits around u = 0.5 (x = 256)
    lx = 224
    rx = 288
    ey = 122

    # Subtle rosy cheeks for toy warmth
    c.fill_circle(lx - 20, ey + 28, 10, cheek)
    c.fill_circle(rx + 20, ey + 28, 10, cheek)

    if expression == "celebrating":
        # Joyful curved happy eyes + wide grin
        c.fill_arc(lx, ey + 4, 13, math.pi * 1.15, math.pi * 1.85, 4.2, ink)
        c.fill_arc(rx, ey + 4, 13, math.pi * 1.15, math.pi * 1.85, 4.2, ink)
        c.fill_arc(lx, ey - 18, 16, math.pi * 1.15, math.pi * 1.85, 3.0, brow)
        c.fill_arc(rx, ey - 18, 16, math.pi * 1.15, math.pi * 1.85, 3.0, brow)
        c.fill_arc(256, 152, 26, math.pi * 0.15, math.pi * 0.85, 4.5, ink)
    elif expression == "error":
        # X/squint eyes + wavy frown
        c.fill_capsule(lx - 9, ey - 9, lx + 9, ey + 9, 3.5, ink)
        c.fill_capsule(lx - 9, ey + 9, lx + 9, ey - 9, 3.5, ink)
        c.fill_capsule(rx - 9, ey - 9, rx + 9, ey + 9, 3.5, ink)
        c.fill_capsule(rx - 9, ey + 9, rx + 9, ey - 9, 3.5, ink)
        c.fill_capsule(lx - 14, ey - 20, lx + 12, ey - 14, 3.0, brow)
        c.fill_capsule(rx - 12, ey - 14, rx + 14, ey - 20, 3.0, brow)
        c.fill_arc(256, 178, 22, math.pi * 1.2, math.pi * 1.8, 3.8, ink)
    elif expression == "alert":
        # Wide eyes + surprised O mouth
        c.fill_circle(lx, ey, 11.5, ink)
        c.fill_circle(rx, ey, 11.5, ink)
        c.fill_circle(lx - 3, ey - 4, 3.5, white)
        c.fill_circle(rx - 3, ey - 4, 3.5, white)
        c.fill_arc(lx, ey - 20, 14, math.pi * 1.2, math.pi * 1.8, 3.0, brow)
        c.fill_arc(rx, ey - 20, 14, math.pi * 1.2, math.pi * 1.8, 3.0, brow)
        c.fill_circle(256, 162, 8.5, ink)
    elif expression == "focused":
        # Determined eyebrows + slight confident smirk
        c.fill_circle(lx, ey, 10.0, ink)
        c.fill_circle(rx, ey, 10.0, ink)
        c.fill_circle(lx - 3, ey - 3, 3.2, white)
        c.fill_circle(rx - 3, ey - 3, 3.2, white)
        c.fill_capsule(lx - 13, ey - 18, lx + 12, ey - 13, 3.2, brow)
        c.fill_capsule(rx - 12, ey - 13, rx + 13, ey - 18, 3.2, brow)
        c.fill_capsule(242, 160, 272, 156, 3.4, ink)
    else:
        # Classic friendly construction toy expression
        c.fill_circle(lx, ey, 10.2, ink)
        c.fill_circle(rx, ey, 10.2, ink)
        c.fill_circle(lx - 3, ey - 3, 3.3, white)
        c.fill_circle(rx - 3, ey - 3, 3.3, white)
        c.fill_arc(lx, ey - 16, 14, math.pi * 1.18, math.pi * 1.82, 2.8, brow)
        c.fill_arc(rx, ey - 16, 14, math.pi * 1.18, math.pi * 1.82, 2.8, brow)
        c.fill_arc(256, 150, 23, math.pi * 0.22, math.pi * 0.78, 3.8, ink)

    write_png(path, w, h, bytes(c.buf))
    return path


def generate_keyboard_texture(path: Path) -> Path:
    """Create a 256x128 printed brick keyboard tile texture."""
    w, h = 256, 128
    c = CanvasRGBA(w, h, (34, 42, 58, 255))
    key_col = (72, 88, 114, 255)
    accent = (100, 190, 255, 255)
    rows = 4
    cols = 11
    pad_x = 16
    pad_y = 18
    kw = (w - pad_x * 2) // cols
    kh = (h - pad_y * 2) // rows
    for r in range(rows):
        for col in range(cols):
            if r == rows - 1 and 3 <= col <= 6:
                if col == 3:
                    c.fill_rect(
                        pad_x + col * kw + 2,
                        pad_y + r * kh + 3,
                        pad_x + 7 * kw - 2,
                        pad_y + (r + 1) * kh - 3,
                        accent,
                    )
                continue
            col_fill = accent if (r == 0 and col == cols - 1) else key_col
            c.fill_rect(
                pad_x + col * kw + 2,
                pad_y + r * kh + 3,
                pad_x + (col + 1) * kw - 2,
                pad_y + (r + 1) * kh - 3,
                col_fill,
            )
    write_png(path, w, h, bytes(c.buf))
    return path


def generate_all_textures(textures_dir: Path) -> dict[str, Path]:
    textures_dir.mkdir(parents=True, exist_ok=True)
    out: dict[str, Path] = {}
    for expr in ("neutral", "focused", "alert", "celebrating", "error"):
        out[f"face_{expr}"] = generate_face_texture(textures_dir / f"face_{expr}.png", expr)
    out["keyboard_tile"] = generate_keyboard_texture(textures_dir / "keyboard_tile.png")
    return out


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent / "textures"
    generated = generate_all_textures(root)
    print("Generated textures:", {k: str(v) for k, v in generated.items()})
