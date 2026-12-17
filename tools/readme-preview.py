"""Capture the real sidebar with the isolated, fictional browser fixture."""
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from panel_fixture import load_panel

ASSETS = Path(__file__).resolve().parents[1] / "assets"
LAYOUT = """
<style>
  body { margin:0; background:linear-gradient(135deg,#e1e8fd,#eef3ff 50%,#d7f2ee);
    display:flex; gap:20px; padding:26px; }
  body.dark {background:linear-gradient(135deg,#303252,#22263b 50%,#163940)}
  iframe {width:334px;height:500px;border:0;border-radius:14px;
    box-shadow:0 6px 16px #10152820,0 0 0 1px #797ba733;}
</style>
<iframe src="panel.html"></iframe>
<iframe src="panel.html"></iframe>
<iframe src="panel.html"></iframe>
"""


def render_icon(browser):
    manifest = json.loads((ASSETS.parent / "orca-plugin.json").read_text())
    path = manifest["contributes"]["panels"][0]["icon"]["path"]
    page = browser.new_page(viewport={"width": 512, "height": 512})
    page.set_content(f"""
    <body style="margin:0">
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="512" height="512">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2=".76" y2="1">
          <stop stop-color="#9c8cff"/><stop offset=".47" stop-color="#6059ec"/>
          <stop offset="1" stop-color="#3030a4"/>
        </linearGradient>
        <linearGradient id="wing" x1=".5" y1=".2" x2=".25" y2="1">
          <stop stop-color="white"/><stop offset=".56" stop-color="#eeffff"/>
          <stop offset="1" stop-color="#61efd9"/>
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="7.6" fill="url(#sky)"/>
      <path transform="translate(3.6 4.4)" d="{path}" fill="#1c146a" opacity=".24"/>
      <path transform="translate(3.6 3.9)" d="{path}" fill="url(#wing)"/>
    </svg>""")
    page.screenshot(path=ASSETS / "icon.png", omit_background=True)
    page.close()


def capture(browser, theme, english):
    locale = "en-US" if english else "zh-CN"
    page = browser.new_page(viewport={"width": 1094, "height": 552},
                            device_scale_factor=1.5, locale=locale, timezone_id="Asia/Shanghai")
    page.set_default_timeout(5000)
    page.clock.set_fixed_time("2026-01-01T02:28:00Z")
    load_panel(page, locale)
    page.route("http://panel.test/preview", lambda route: route.fulfill(
        content_type="text/html", body=LAYOUT))
    page.goto("http://panel.test/preview")
    page.evaluate("theme => document.body.className = theme", theme)
    inventory, gpu, detail = page.frames[1:]
    for frame in (inventory, gpu, detail):
        frame.evaluate("theme => document.documentElement.className = theme", theme)
        expect(frame.get_by_role("button", name="gpu-east", exact=True)).to_be_visible()
    inventory.evaluate("window.empty = true")
    inventory.get_by_role("button", name="Refresh" if english else "刷新", exact=True).click()
    expect(inventory.get_by_role("button", name="Try demo" if english else "查看示例")).to_be_visible()
    gpu.get_by_role("button", name="gpu-east GPU status" if english else "gpu-east GPU 状态").click()
    expect(gpu.locator(".memory-bar")).to_have_count(4)
    detail.get_by_role("button", name="gpu-east", exact=True).click()
    expect(detail.locator(".access")).to_be_visible()
    page.mouse.move(0, 0)
    for frame in (inventory, gpu, detail):
        assert frame.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if english:
            assert not frame.evaluate("/[一-鿿]/.test(document.body.innerText)"), frame.locator("body").inner_text()
    prefix = "workflow-en" if english else "workflow"
    page.screenshot(path=ASSETS / f"{prefix}-{theme}.png")
    page.close()


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome")
        render_icon(browser)
        for mode in ("light", "dark"):
            capture(browser, mode, False)
            capture(browser, mode, True)
        browser.close()
