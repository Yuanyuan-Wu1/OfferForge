"""生成 OfferLib 图标：蓝色渐变底 + 一叠题卡 + 绿色对勾徽章。

    python assets/make_icon.py
    python assets/make_icon.py --pwa-only

输出 assets/offerlib-cards.ico（快捷方式用）、assets/offerlib.png 和 public/ 下的网页/PWA 图标。
"""

import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
S = 1024  # 画布边长


def gradient_bg() -> Image.Image:
    top, bottom = (59, 130, 246), (30, 58, 138)  # #3b82f6 → #1e3a8a，左上到右下
    grad = Image.new("RGB", (S, S))
    px = grad.load()
    for y in range(S):
        for x in range(S):
            t = (x + y) / (2 * (S - 1))
            px[x, y] = tuple(round(a + (b - a) * t) for a, b in zip(top, bottom))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=228, fill=255)
    out = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    out.paste(grad, (0, 0), mask)
    return out


def card_layer(box, fill, angle=0.0, radius=64) -> Image.Image:
    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(layer).rounded_rectangle(box, radius=radius, fill=fill)
    if angle:
        cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        layer = layer.rotate(angle, resample=Image.BICUBIC, center=(cx, cy))
    return layer


def shadow(box, angle=0.0, offset=(0, 22), blur=28, alpha=90) -> Image.Image:
    b = [box[0] + offset[0], box[1] + offset[1], box[2] + offset[0], box[3] + offset[1]]
    return card_layer(b, (10, 20, 60, alpha), angle).filter(ImageFilter.GaussianBlur(blur))


def build() -> Image.Image:
    img = gradient_bg()
    front = [300, 196, 748, 800]
    back = [238, 236, 686, 840]

    # 后面那张卡：倾斜、半透明
    img.alpha_composite(shadow(back, 12))
    img.alpha_composite(card_layer(back, (191, 219, 254, 255), 12))
    # 前面那张卡
    img.alpha_composite(shadow(front))
    img.alpha_composite(card_layer(front, (255, 255, 255, 255)))

    d = ImageDraw.Draw(img)
    # 题干（蓝色粗条）+ 答案行（灰色细条）
    d.rounded_rectangle([370, 286, 640, 338], radius=26, fill=(51, 140, 237))
    for y, w in [(408, 300), (478, 250), (548, 290), (618, 180)]:
        d.rounded_rectangle([370, y, 370 + w, y + 32], radius=16, fill=(203, 213, 225))

    # 绿色对勾徽章（压在卡片右下角）
    cx, cy, r = 724, 742, 172
    badge_shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(badge_shadow).ellipse([cx - r, cy - r + 18, cx + r, cy + r + 18], fill=(10, 20, 60, 110))
    img.alpha_composite(badge_shadow.filter(ImageFilter.GaussianBlur(22)))
    d = ImageDraw.Draw(img)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(255, 255, 255))
    r2 = r - 24
    d.ellipse([cx - r2, cy - r2, cx + r2, cy + r2], fill=(22, 163, 74))  # #16a34a
    check = [(cx - 74, cy + 4), (cx - 20, cy + 60), (cx + 80, cy - 50)]
    d.line(check, fill=(255, 255, 255), width=50, joint="curve")
    for p in (check[0], check[-1]):  # 圆头线端
        d.ellipse([p[0] - 25, p[1] - 25, p[0] + 25, p[1] + 25], fill=(255, 255, 255))
    return img


def save_desktop(big: Image.Image) -> None:
    big.save(HERE / "offerlib-cards.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    big.resize((256, 256), Image.LANCZOS).save(HERE / "offerlib.png")
    big.resize((128, 128), Image.LANCZOS).save(HERE.parent / "public" / "icon.png")
    # 预览：各尺寸并排（深浅两种底）
    sizes = [256, 64, 48, 32, 24, 16]
    preview = Image.new("RGBA", (sum(sizes) + 20 * len(sizes) + 20, 2 * 256 + 60), (255, 255, 255, 255))
    ImageDraw.Draw(preview).rectangle([0, 256 + 40, preview.width, preview.height], fill=(32, 32, 32))
    x = 20
    for s in sizes:
        icon = big.resize((s, s), Image.LANCZOS)
        preview.alpha_composite(icon, (x, 20))
        preview.alpha_composite(icon, (x, 256 + 50))
        x += s + 20
    preview.save(HERE / "preview.png")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--pwa-only", action="store_true")
    args = parser.parse_args()
    big = build()
    public_dir = HERE.parent / "public"
    public_dir.mkdir(parents=True, exist_ok=True)
    for size in (192, 512):
        big.resize((size, size), Image.LANCZOS).save(public_dir / f"icon-{size}.png")
    apple = Image.new("RGBA", big.size, "#1e3a8a")
    apple.alpha_composite(big)
    apple.convert("RGB").resize((180, 180), Image.LANCZOS).save(public_dir / "apple-touch-icon.png")
    if not args.pwa_only:
        save_desktop(big)
    print("ok")
