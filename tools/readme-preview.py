"""Capture the real sidebar with the isolated, fictional browser fixture."""
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from panel_fixture import load_panel

ASSETS = Path(__file__).resolve().parents[1] / "assets"
LAYOUT = """
<style>
  body { margin:0; background:linear-gradient(135deg,#e1e8fd,#eef3ff 50%,#d7f2ee);
    display:flex; gap:20px; padding:26px; }
  body.dark {background:linear-gradient(135deg,#303252,#22263b 50%,#163940)}
  iframe {width:334px;height:470px;border:0;border-radius:14px;
    box-shadow:0 6px 16px #10152820,0 0 0 1px #797ba733;}
</style>
<iframe src="panel.html"></iframe>
<iframe src="panel.html"></iframe>
<iframe src="panel.html"></iframe>
"""


def capture(browser, theme):
    page = browser.new_page(viewport={"width": 1094, "height": 522},
                            device_scale_factor=1.5, locale="zh-CN", timezone_id="Asia/Shanghai")
    page.set_default_timeout(5000)
    page.clock.set_fixed_time("2026-01-01T02:28:00Z")
    load_panel(page)
    page.route("http://panel.test/preview", lambda route: route.fulfill(
        content_type="text/html", body=LAYOUT))
    page.goto("http://panel.test/preview")
    page.evaluate("theme => document.body.className = theme", theme)
    inventory, gpu, detail = page.frames[1:]
    for frame in (inventory, gpu, detail):
        frame.evaluate("theme => document.documentElement.className = theme", theme)
        expect(frame.get_by_role("button", name="gpu-east", exact=True)).to_be_visible()
    inventory.evaluate("window.empty = true")
    inventory.get_by_role("button", name="刷新", exact=True).click()
    expect(inventory.get_by_role("button", name="查看示例")).to_be_visible()
    gpu.get_by_role("button", name="gpu-east GPU 状态").click()
    expect(gpu.locator(".memory-bar")).to_have_count(4)
    detail.get_by_role("button", name="gpu-east", exact=True).click()
    expect(detail.locator(".access")).to_be_visible()
    page.mouse.move(0, 0)
    page.screenshot(path=ASSETS / f"workflow-{theme}.png")
    page.close()


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome")
        for mode in ("light", "dark"):
            capture(browser, mode)
        browser.close()
