"""把一个外部图片 / ico 导入成桌宠用的三个图标文件。

用法:
    python tools/import_icon.py "E:\\path\\logo.ico"
    python tools/import_icon.py logo.png          # png 也行

产出（都在 assets/ 下）：
    icon.ico   多尺寸（16/20/24/32/40/48/64/128/256），给 Windows 各场景自己挑
    icon.png   256×256，Electron 窗口图标 / 文档里引用
    tray.png   64×64，托盘主图（运行时按 DPI 一次缩到 16×scaleFactor）

为什么要有这个脚本：
    以前 assets/ 里的图标是 `make_icons.py` 用代码画出来的（一只橘猫）。
    后来换成了插画 logo，但换的过程是"手工复制文件"——
    没人记得 tray.png 是怎么从原图缩出来的，下次再换又得摸索一遍。
    这里把这一步固定下来，顺便把"圆角透明"这个硬要求验一遍。

★ v2.9.2：源 ico **自带 3 档以上**时（比如逐档调过的『原画直裁_含16档.ico』）
  会**沿用那些原档**，只把项目要用的缺档（20/24/40）从 256 层补上，
  不再全量重采样。png 源 / 单档 ico 仍走原来的统一缩放流程。
  自己拼 ICO 是因为 PIL 的 save(format="ICO") 只肯从一张 master 缩放。

★ 别跟 `make_icons.py` 搞混：
    那个是**程序化画**一只橘猫，跑一次就会把这里的成果覆盖掉。
    现在 assets 里是插画 logo，除非要退回橘猫，否则别跑它。

判据（不合格就报错退出，不写文件）：
    · 四角透明（不是一张白底实心方块 —— 那样在深色任务栏里会变成一个白框）
    · 中心不透明（主体得在正中，不能是空图）
"""

import io
import os
import struct
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "assets")

# Windows 会按场景挑：16 托盘/小图标、32 Alt+Tab、48 任务管理器、
# 256 大图标视图与商店展示。20/24/40 是 125%/150% 缩放下的常用档。
ICO_SIZES = [(16, 16), (20, 20), (24, 24), (32, 32),
             (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)]
ICON_PNG = 256
TRAY_PNG = 64


def load_source(path):
    """读源图。ico 会取它内部最大的那一层。"""
    im = Image.open(path)
    if path.lower().endswith(".ico") and getattr(im, "info", {}).get("sizes"):
        # PIL 打开 ico 时默认给的是第一层（可能只有 16px）——
        # 显式挑最大的那层，不然缩出来的 256 是拿 16px 放大，糊成一片。
        best = max(im.info["sizes"])
        im = Image.open(path)
        im.size = best
        im.load()
    return im.convert("RGBA")


def ico_layers(path):
    """把源 ico 里**自带的每一档**读出来，按边长索引。非 ico 源返回 {}。

    ★ 为什么要这个函数（v2.9.2）：有些 ico 是"每个尺寸从原画单独缩一遍"
      做出来的 —— 比如 KEVIN 给的『原画直裁_含16档.ico』，16/32/48/64/128
      各档的锐度和抗锯齿跟"拿 256 层统一缩放"不一样，实测平均差 10/255。
      PIL 的 `save(format="ICO", sizes=...)` 只肯从**一张** master 缩放，
      直接套用就把人家逐档调过的成果全丢了。
    """
    if not path.lower().endswith(".ico"):
        return {}
    try:
        sizes = sorted(Image.open(path).ico.sizes(), key=lambda s: -s[0])
    except Exception:
        return {}
    out = {}
    for s in sizes:
        try:
            layer = Image.open(path)
            layer.size = s          # PIL 靠 size 挑 ico 里的那一层
            layer.load()
            out[s[0]] = layer.convert("RGBA")
        except Exception:
            continue                # 某一档坏了就跳过，后面从 master 补
    return out


def pack_ico(layers, out_path, sizes):
    """按给定档位拼一个多尺寸 ico，每档用各自的图像，不做二次缩放。

    ★ Vista 起 Windows 支持 **PNG 压缩的 ICO 条目**（256px 档本来就是这么存的），
      所以不用自己拼 BMP DIB / AND mask —— 每档塞一段 PNG 字节就行。
      格式：ICONDIR(6) + ICONDIRENTRY(16×n) + n 段图像数据。
      宽高字段是 1 字节，256 要写成 0。
    """
    entries, blobs = [], []
    offset = 6 + 16 * len(sizes)
    for s in sizes:
        buf = io.BytesIO()
        layers[s].save(buf, format="PNG")
        data = buf.getvalue()
        b = 0 if s >= 256 else s     # 0 表示 256
        entries.append(struct.pack("<BBBBHHII", b, b, 0, 0, 1, 32,
                                   len(data), offset))
        blobs.append(data)
        offset += len(data)
    with open(out_path, "wb") as f:
        f.write(struct.pack("<HHH", 0, 1, len(sizes)))   # reserved / type=icon / count
        for e in entries:
            f.write(e)
        for blob in blobs:
            f.write(blob)


def square(im, size):
    """等比缩放到 size 见方（保持比例），居中贴到透明画布上。"""
    w, h = im.size
    k = min(size / w, size / h)
    nw, nh = max(1, round(w * k)), max(1, round(h * k))
    small = im.resize((nw, nh), Image.LANCZOS)
    if (nw, nh) == (size, size):
        return small
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(small, ((size - nw) // 2, (size - nh) // 2))
    return canvas


def check(img, label):
    """圆角透明 + 中心不透明。不合格直接退出，别把坏图写进去。"""
    w, h = img.size
    corners = [img.getpixel(c)[3] for c in
               [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]]
    # 抗锯齿会留一两点 alpha，所以判据是"基本透明"，不是严格等于 0
    if max(corners) > 16:
        sys.exit(f"✗ {label}: 四角不透明（A={corners}）——"
                 "源图是白底方块？抠掉背景再导入，否则深色任务栏里会露出白框")
    cx, cy = w // 2, int(h * 0.75)
    if img.getpixel((cx, cy))[3] <= 200:
        sys.exit(f"✗ {label}: 中心是透明的（A={img.getpixel((cx, cy))[3]}）——"
                 "主体没对准画面中心？")
    print(f"  {label}: {w}×{h} 四角 A={corners} 中心 A={img.getpixel((cx, cy))[3]} ✓")


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    src = sys.argv[1]
    if not os.path.isfile(src):
        sys.exit(f"✗ 找不到文件: {src}")

    print(f"源图: {src}")
    base = load_source(src)
    print(f"  原始尺寸 {base.size[0]}×{base.size[1]}，模式 RGBA")

    # 源 ico 自带多档时**沿用原档**，只把项目要用的缺档补上。
    # 只有 1~2 档（或 png 源）才退回"从 256 层统一缩放"的老路。
    layers = ico_layers(src)
    keep = len(layers) >= 3
    if keep:
        print("  源 ico 自带 " + str(len(layers)) + " 档: "
              + "/".join(str(s) for s in sorted(layers))
              + "  → 沿用原档，不重采样")

    # 256 是共同底座：icon.png、以及缺档的补齐都从它往下缩，
    # 避免"从 16px 往上放大"这种自毁操作。
    master = layers.get(ICON_PNG) or square(base, ICON_PNG)
    check(master, "master 256")

    os.makedirs(OUT, exist_ok=True)

    want_sizes = [s for s, _ in ICO_SIZES]
    if keep:
        added = [s for s in want_sizes if s not in layers]
        for s in added:
            layers[s] = master.resize((s, s), Image.LANCZOS)
        ico_path = os.path.join(OUT, "icon.ico")
        pack_ico(layers, ico_path, want_sizes)
        print(f"写出 {ico_path}  共 {len(want_sizes)} 档（沿用 {len(want_sizes) - len(added)}"
              + (f" / 补 {','.join(str(s) for s in added)}" if added else "") + "）")
    else:
        ico_path = os.path.join(OUT, "icon.ico")
        master.save(ico_path, format="ICO", sizes=ICO_SIZES)
        print(f"写出 {ico_path}  含尺寸: "
              + "/".join(str(s[0]) for s in ICO_SIZES))

    png_path = os.path.join(OUT, "icon.png")
    master.save(png_path, format="PNG")
    print(f"写出 {png_path}  {master.size[0]}×{master.size[1]}")

    # 托盘主图优先用源 ico 的 64 档（也是单独调过的），没有才从 master 缩
    tray = layers.get(TRAY_PNG) if keep else None
    if tray is None:
        tray = master.resize((TRAY_PNG, TRAY_PNG), Image.LANCZOS)
    check(tray, f"tray {TRAY_PNG}")
    tray_path = os.path.join(OUT, "tray.png")
    tray.save(tray_path, format="PNG")
    print(f"写出 {tray_path}  {TRAY_PNG}×{TRAY_PNG}")

    # 顺手把几个常用尺寸放大预览出来，人眼过一遍（小尺寸糊不糊只能看图）
    proof_dir = os.path.join(ROOT, ".tmp", "icons")
    os.makedirs(proof_dir, exist_ok=True)
    scale, pad = 8, 12
    sizes = [16, 20, 24, 32]
    cell = 32 * scale + pad * 2
    canvas = Image.new("RGBA", (cell * len(sizes) * 2 + 20, 32 * scale + pad * 2),
                       (255, 255, 255, 255))
    for half, bg in enumerate([(240, 240, 240, 255), (32, 32, 32, 255)]):
        panel = Image.new("RGBA", (cell * len(sizes), 32 * scale + pad * 2), bg)
        for i, s in enumerate(sizes):
            # 预览要看的是**真的会被 Windows 挑到的那一档**，
            # 不是 master 临时缩出来的替身 —— 否则预览跟实际托盘不一致。
            small = layers.get(s) if keep else None
            if small is None:
                small = master.resize((s, s), Image.LANCZOS)
            big = small.resize((s * scale, s * scale), Image.NEAREST)
            panel.alpha_composite(big, (i * cell + (cell - s * scale) // 2,
                                        (panel.height - s * scale) // 2))
        canvas.alpha_composite(panel, (half * (cell * len(sizes) + 20), 0))
    proof = os.path.join(proof_dir, "imported-sizes.png")
    canvas.convert("RGB").save(proof)
    print(f"\n预览（浅/深任务栏 × 16/20/24/32px）: {proof}")
    print("导入完成。重启桌宠后托盘图标才会换成新的。")


if __name__ == "__main__":
    main()
