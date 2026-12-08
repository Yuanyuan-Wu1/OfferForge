"""生成 OfferForge 图标：以 assets/logo.svg（铁砧 + 锻造火花）为唯一源，
用本机 Edge / Chrome 无头模式渲染为 1024px PNG，再缩放出各尺寸。

    python assets/make_icon.py
    python assets/make_icon.py --pwa-only

输出 assets/offerforge.ico（快捷方式用）、assets/offerforge.png、assets/preview.png
以及 public/ 下的网页 / PWA 图标。需要 Pillow 和一个 Chromium 内核浏览器。
"""

import argparse
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
PUBLIC = HERE.parent / "public"
SVG = HERE / "logo.svg"
S = 1024


def find_browser() -> str:
    candidates = [
        os.environ.get("CHROME_PATH", ""),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    for c in candidates:
        if c and Path(c).exists():
            return c
    for name in ("msedge", "google-chrome", "chromium", "chromium-browser", "chrome"):
        if found := shutil.which(name):
            return found
    raise SystemExit("找不到 Edge / Chrome，可用环境变量 CHROME_PATH 指定浏览器路径")


def render_svg() -> Image.Image:
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        tmp_dir = Path(tmp)
        page = tmp_dir / "logo.html"
        page.write_text(
            f'<!doctype html><body style="margin:0;background:transparent">'
            f'<img src="{SVG.as_uri()}" width="{S}" height="{S}" style="display:block"></body>',
            encoding="utf-8",
        )
        out = tmp_dir / "logo.png"
        subprocess.run([
            find_browser(), "--headless=new", "--disable-gpu", "--hide-scrollbars",
            f"--user-data-dir={tmp_dir / 'profile'}", "--default-background-color=00000000",
            f"--window-size={S},{S}", f"--screenshot={out}", page.as_uri(),
        ], check=True, capture_output=True, timeout=120)
        # Edge 的启动进程可能先返回，截图由子进程稍后写入
        deadline = time.monotonic() + 60
        while not out.exists() or out.stat().st_size == 0:
            if time.monotonic() > deadline:
                raise SystemExit("浏览器没有输出截图")
            time.sleep(0.5)
        time.sleep(0.5)
        return Image.open(out).convert("RGBA").copy()


def save_desktop(big: Image.Image) -> None:
    big.save(HERE / "offerforge.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    big.resize((256, 256), Image.LANCZOS).save(HERE / "offerforge.png")
    big.resize((128, 128), Image.LANCZOS).save(PUBLIC / "icon.png")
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
    big = render_svg()
    PUBLIC.mkdir(parents=True, exist_ok=True)
    for size in (192, 512):
        big.resize((size, size), Image.LANCZOS).save(PUBLIC / f"icon-{size}.png")
    # iOS 不支持透明图标：用渐变的深色端铺底
    apple = Image.new("RGBA", big.size, "#4f6fe8")
    apple.alpha_composite(big)
    apple.convert("RGB").resize((180, 180), Image.LANCZOS).save(PUBLIC / "apple-touch-icon.png")
    if not args.pwa_only:
        save_desktop(big)
    print("ok")
