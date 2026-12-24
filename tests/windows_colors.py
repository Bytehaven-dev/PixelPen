"""Run python tests/windows_colors.py releases/1.4.2/PixelPen.exe on Windows."""
import argparse
import json
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def button(page, text):
    return page.get_by_role("button", name=text, exact=True)


def draw(page, root):
    canvas = page.locator(".board-content canvas[role=img]").first
    expect(canvas).to_have_attribute("width", "32")
    box = canvas.bounding_box()
    field = page.locator(".pp-hex")
    loupe = page.locator(".pp-loupe")
    status = page.locator(".status-rgba")

    def pos(x, y):
        return box["x"] + (x + .5)*box["width"]/32, box["y"] + (y + .5)*box["height"]/32

    def color(value):
        field.fill(value)
        field.press("Enter")

    def stroke(x, y, end):
        page.mouse.move(*pos(x, y))
        page.mouse.down()
        page.mouse.move(*pos(end, y))
        page.mouse.up()

    # A short stepped color chart gives the loupe distinct neighbors on every side.
    color("#FBB99280")
    button(page, "收藏当前颜色").click()
    expect(page.locator(".doc-dirty")).to_have_count(0)
    shades = ["#FBB99280", "#FFF2D2", "#FFC887", "#FF956A", "#EF6569", "#C04B83", "#79417C", "#433369"]
    for i, shade in enumerate(shades):
        color(shade)
        radius = min(i + 1, 8 - i)
        stroke(15 - radius, 10 + i, 15 + radius)
    page.get_by_role("radio", name="最近", exact=True).click()
    page.keyboard.press("i")
    page.mouse.move(*pos(15, 10))
    expect(loupe).to_contain_text("#FBB99280")
    page.mouse.down()
    page.mouse.move(*pos(14, 13))
    expect(field).to_have_value(shades[-1])
    expect(loupe).to_contain_text(shades[3])
    page.screenshot(path=root / "color-picker.png")
    page.mouse.up()
    expect(field).to_have_value(shades[3])
    page.mouse.move(*pos(15, 16))
    page.mouse.down()
    page.keyboard.press("Escape")
    page.mouse.up()
    expect(field).to_have_value(shades[3])
    page.mouse.click(*pos(15, 10))
    expect(field).to_have_value("#FBB99280")
    button(page, "保留前景色或背景色原有的透明度").click()
    page.mouse.click(*pos(15, 14))
    expect(field).to_have_value("#EF656980")
    expect(status).to_have_text("#EF656980")
    print("PASS preview, release, cancel, sampled alpha and retained alpha")

    page.keyboard.press("Control+Shift+n")
    expect(page.locator(".layer-row")).to_have_count(2)
    page.get_by_role("radio", name="当前层", exact=True).click()
    button(page, "保留前景色或背景色原有的透明度").click()
    button(page, "放大镜").click()
    page.mouse.move(*pos(15, 14))
    expect(loupe).to_have_count(0)
    expect(status).to_have_text("#00000000")
    page.get_by_role("radio", name="可见层", exact=True).click()
    button(page, "放大镜").click()
    page.keyboard.press("b")
    page.keyboard.down("Alt")
    page.mouse.click(*pos(15, 14))
    expect(field).to_have_value(shades[4])
    page.keyboard.up("Alt")
    expect(loupe).to_have_count(0)
    print("PASS empty current layer, visible composite and temporary Alt picking")

    button(page, "编辑 RGB 或 HSV 通道").click()
    expect(page.locator(".pp-channels input")).to_have_count(4)
    chips = page.locator(".pp-ramp .pp-color-chip")
    colors = chips.evaluate_all("es => es.map(e => e.title)")
    chips.nth(2).click()
    assert colors == chips.evaluate_all("es => es.map(e => e.title)")
    button(page, "更多色阶选项").click()
    panel = page.locator(".pp-hue-ramp")
    expect(panel).to_be_in_viewport(ratio=.99)
    assert panel.evaluate("node => node.scrollWidth <= node.clientWidth")
    button(page, "锁定基色").click()
    page.screenshot(path=root / "color-ramp.png")
    button(page, "解锁基色").click()
    page.get_by_role("radio", name="前景 → 背景").click()
    ramp = panel.locator(".pp-hue-ramp-cell").evaluate_all("es => es.map(e => e.title)")
    assert ramp[0] == field.input_value() and ramp[-1] == "#F4E5C7"
    palette = page.locator(".palette-grid .swatch")
    before = palette.count()
    button(page, "加入色板").click()
    after = palette.count()
    assert after > before
    button(page, "加入色板").click()
    expect(palette).to_have_count(after)
    button(page, "渐变").click()
    expect(panel).to_have_count(0)
    expect(page.locator(".controls")).to_contain_text("像素渐变")
    page.keyboard.press("Control+z")
    expect(palette).to_have_count(before)
    print("PASS stable ramp, pin, blend endpoints, deduplication, single undo and gradient tool")


def run(exe):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="colors-", ignore_cleanup_errors=True) as folder:
        temp = Path(folder).resolve()
        (temp / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        with editor_session(pw, exe, temp) as (page, child, _):
            page.set_default_timeout(4800)
            page.locator(".pp-frame-ruler").wait_for()
            draw(page, root)
            page.locator(".win-close").click(no_wait_after=True)
            button(page, "放弃更改").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        with editor_session(pw, exe, temp) as (page, child, _):
            page.set_default_timeout(4800)
            page.get_by_role("radio", name="收藏", exact=True).click()
            expect(page.locator(".pp-recent button")).to_have_count(1)
            page.locator(".pp-recent button").first.click()
            expect(page.locator(".pp-hex")).to_have_value("#FBB99280")
            expect(page.locator(".doc-dirty")).to_have_count(0)
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        print("PASS favorite and alpha after restart without dirtying the project")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
