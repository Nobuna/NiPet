"""生成托盘图标与窗口图标。

⚠️⚠️ 注意：会**覆盖** assets/ 下的三个图标文件 ⚠️⚠️

    2026-11-05 起，assets/ 里的图标已经换成用户提供的**插画 logo**
    （一只浅发戴眼镜的角色），不再是这里画的橘猫。
    跑这个脚本 = 把 logo 换回橘猫。

    要换 logo 请用 `python tools/import_icon.py <图片或ico>`，
    别跑这个。留在这里只是因为橘猫那版的设计取舍有参考价值。

设计原则（2026-11-04 重做）：这个图标 90% 的时间出现在 16–20px 的托盘里，
所以按「小尺寸先成立」来画——只留三大色块，任何细节都必须能撑过 16px：

    橙色猫头（椭圆脸 + 两只宽三角耳）
    暖黑屏幕（眼罩区域）
    两只琥珀方块眼

100 单位设计空间里换算：16px 时 1 单位 = 0.16px，所以
  橙环厚度 ≥ 12 单位（≥2px）
  眼睛 ≥ 17 单位（≥2.7px）
  耳朵 V 形缺口 ≥ 22 单位（≥3.5px）
否则小尺寸会糊成一块。之前那版用了细弯弧眼、粉色内耳、白肚皮，
在 16px 全部退化成噪点，所以这一版把这些细节全砍掉了。

耳朵是参数化的：耳根的两个点严格落在椭圆边界上（用 ell_y 算），
这样耳朵与头是一块连续轮廓，不会在接缝处冒出小台阶。

用法:
    python tools/make_icons.py            # 生成 assets/ 下的三个文件
    python tools/make_icons.py --proof    # 另出一张验收图到 .tmp/icons/
"""

import math
import os
import sys

from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "assets")
PROOF = os.path.join(ROOT, ".tmp", "icons")

MASTER = 512  # 主图边长

# ---- 构图（100 单位坐标系）----
HEAD = (50.0, 61.0, 50.0, 39.0)   # 椭圆脸：cx, cy, rx, ry → 纵向 22..100
EAR_TIP_X = 21.0                  # 耳尖的 x（另一侧镜像）
EAR_BASE = (9.0, 46.0)            # 耳根两个点的 x，y 由椭圆的边界算出
SCREEN = (14.0, 35.0, 86.0, 88.0)  # 暖黑屏幕
SCREEN_R = 23.0
EYES = (((24.0, 50.0), (45.0, 68.0)), ((55.0, 50.0), (76.0, 68.0)))
EYE_R = 7.0

# ---- 配色（暖橘，避免纯饱和橙在深色任务栏上过刺眼）----
FUR_HI = (250, 183, 96, 255)    # 头顶受光
FUR_LO = (228, 140, 42, 255)    # 下巴
SHELL = (34, 24, 18, 255)       # 暖黑屏幕
GLOW = (255, 202, 96, 255)      # 琥珀眼

ICO_SIZES = [(16, 16), (20, 20), (24, 24), (32, 32),
             (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)]


def _ell_y(x, head=HEAD):
    """椭圆上边界在 x 处的 y（耳根必须落在这条线上）。"""
    cx, cy, rx, ry = head
    k = max(0.0, 1 - ((x - cx) / rx) ** 2)
    return cy - ry * math.sqrt(k)


def _vgrad(size, top, bottom):
    """竖直渐变（上亮下暗，给扁平色块一点体积感）。"""
    strip = Image.new("RGBA", (1, size))
    for y in range(size):
        t = y / max(1, size - 1)
        strip.putpixel((0, y), tuple(
            int(top[i] + (bottom[i] - top[i]) * t) for i in range(4)))
    return strip.resize((size, size), Image.BILINEAR)


def _fill(mask, color):
    """把纯色或渐变套进蒙版，返回 RGBA 层。"""
    out = Image.new("RGBA", mask.size, (0, 0, 0, 0))
    src = color if isinstance(color, Image.Image) else Image.new("RGBA", mask.size, color)
    out.paste(src, (0, 0), mask)
    return out


def _stack(layers):
    base = Image.new("RGBA", layers[0].size, (0, 0, 0, 0))
    for layer in layers:
        base = Image.alpha_composite(base, layer)
    return base


def draw_icon(size=MASTER):
    """画一张 size×size 的图标（RGBA）。小于 64 时先画 512 主图再降采样。"""
    S = MASTER if size < 64 else size
    u = S / 100.0

    # ---- 1. 猫头：两只耳朵 + 椭圆脸，同一个蒙版 → 轮廓连续 ----
    head_mask = Image.new("L", (S, S), 0)
    hm = ImageDraw.Draw(head_mask)
    for sign in (1, -1):
        def fx(x):  # 右耳镜像
            return x if sign == 1 else 100.0 - x
        tri = [
            (fx(EAR_BASE[0]), _ell_y(EAR_BASE[0])),   # 外侧耳根（贴在椭圆边上）
            (fx(EAR_TIP_X), 0.0),                     # 耳尖
            (fx(EAR_BASE[1]), _ell_y(EAR_BASE[1])),   # 内侧耳根
        ]
        hm.polygon([(x * u, y * u) for x, y in tri], fill=255)

    cx, cy, rx, ry = HEAD
    hm.ellipse([(cx - rx) * u, (cy - ry) * u, (cx + rx) * u, (cy + ry) * u], fill=255)
    head = _fill(head_mask, _vgrad(S, FUR_HI, FUR_LO))

    # ---- 2. 屏幕（暖黑）。四周留 ≥12 单位橙边，小尺寸才不会糊成黑块 ----
    screen_mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(screen_mask).rounded_rectangle(
        [SCREEN[0] * u, SCREEN[1] * u, SCREEN[2] * u, SCREEN[3] * u],
        radius=SCREEN_R * u, fill=255)
    screen = _fill(screen_mask, SHELL)

    # ---- 3. 眼睛：方块而不是细弯弧，21 单位宽 = 16px 下 3.4px ----
    eye_mask = Image.new("L", (S, S), 0)
    em = ImageDraw.Draw(eye_mask)
    for (x0, y0), (x1, y1) in EYES:
        em.rounded_rectangle([x0 * u, y0 * u, x1 * u, y1 * u], radius=EYE_R * u, fill=255)

    # 光晕：模糊一圈垫在实心眼下。32px 以上是柔光，16px 直接并进眼里当实心块
    halo = _fill(eye_mask.filter(ImageFilter.GaussianBlur(2.4 * u)), GLOW)
    halo.putalpha(halo.getchannel("A").point(lambda v: int(v * 0.4)))

    full = _stack([head, screen, halo, _fill(eye_mask, GLOW)])
    return full if S == size else full.resize((size, size), Image.LANCZOS)


def build_proof():
    """验收图：新旧对比 + 各尺寸真像素 + 深/浅任务栏底色。"""
    os.makedirs(PROOF, exist_ok=True)
    sizes = [128, 48, 32, 24, 20, 16]
    zoom = 8
    light, dark = (243, 243, 243, 255), (32, 32, 32, 255)

    rows = [("新", draw_icon(MASTER))]
    # 旧图标先备份到 .tmp/icons/old_tray.png（生成前 cp 一次），否则会被覆盖
    old_path = os.path.join(PROOF, "old_tray.png")
    if os.path.exists(old_path):
        rows.append(("旧", Image.open(old_path).convert("RGBA")))

    cell = 128 + 20
    zw = 16 * zoom
    block = 20 + sum(sizes[:-1]) + 20 + zw + 20
    W = 60 + block * 2
    H = 30 + cell * len(rows)
    sheet = Image.new("RGBA", (W, H), (100, 106, 118, 255))
    d = ImageDraw.Draw(sheet)

    for ri, (name, master) in enumerate(rows):
        top = 24 + ri * cell
        d.text((14, top + 56), name, fill=(255, 255, 255, 255))
        for bi, bg in enumerate([light, dark]):
            bx = 60 + bi * block
            d.rectangle([bx, top, bx + block - 6, top + cell - 10], fill=bg)
            x = bx + 10
            for s in sizes[:-1]:
                sheet.alpha_composite(master.resize((s, s), Image.LANCZOS),
                                      (x, top + 6 + (128 - s) // 2))
                x += s
            t = master.resize((16, 16), Image.LANCZOS)
            sheet.alpha_composite(t.resize((zw, zw), Image.NEAREST),
                                  (x, top + 6 + (128 - zw) // 2))

    out = os.path.join(PROOF, "final.png")
    sheet.convert("RGB").save(out)
    print("验收图:", out)


def main():
    # ★ 防覆盖：assets 里的图标现在是用户提供的插画 logo，
    #   跑这个脚本会把它换回橘猫。必须显式加 --force 才动手。
    existing = os.path.join(OUT, "icon.ico")
    if os.path.exists(existing) and "--force" not in sys.argv:
        sys.exit(
            "✗ assets/ 里已经有图标了，这个脚本会把它覆盖成旧的橘猫图案。\n"
            "  要换 logo 用:  python tools/import_icon.py <图片或ico>\n"
            "  确实想退回橘猫再跑:  python tools/make_icons.py --force"
        )

    os.makedirs(OUT, exist_ok=True)

    # 窗口 / 任务栏大图
    draw_icon(256).save(os.path.join(OUT, "icon.png"))

    # 托盘：留 64 的主图，主进程按 DPI 缩到实际像素（16/20/24），
    # 只做一次高质量降采样，避免「先缩 18 再被系统缩 20」的二次模糊
    draw_icon(64).save(os.path.join(OUT, "tray.png"))

    # Windows 快捷方式 / exe 用多尺寸 ico
    draw_icon(256).save(os.path.join(OUT, "icon.ico"), sizes=ICO_SIZES)

    for f in ("icon.png", "tray.png", "icon.ico"):
        p = os.path.join(OUT, f)
        print(f"{f}: {os.path.getsize(p):,} B")

    if "--proof" in sys.argv:
        build_proof()


if __name__ == "__main__":
    main()
