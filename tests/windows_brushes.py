"""Run python tests/windows_brushes.py releases/1.4.1/PixelPen.exe on Windows.
Pen events come from Chromium's input API, not physical tablet hardware.
"""
import argparse
import json
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def button(page, text):
    return page.get_by_role("button", name=text, exact=True)


def choose(page, label, name):
    page.get_by_role("combobox", name=label, exact=True).click()
    page.get_by_role("option", name=name, exact=True).click()


def draw(page, root):
    canvas = page.locator(".board-content canvas[role=img]").first
    expect(canvas).to_have_attribute("width", "32")
    box = canvas.bounding_box()
    cdp = page.context.new_cdp_session(page)

    def pos(x, y):
        return box["x"] + (x + .5)*box["width"]/32, box["y"] + (y + .5)*box["height"]/32

    def pen(kind, x, y, force=.6):
        a, b = pos(x, y)
        cdp.send("Input.dispatchMouseEvent", dict(type=kind, x=a, y=b, button="left", pointerType="pen",
                 buttons=0 if kind == "mouseReleased" else 1, clickCount=1, force=force))

    def stroke(path):
        pen("mousePressed", *path[0])
        for item in path[1:]:
            pen("mouseMoved", *item)
        pen("mouseReleased", *path[-1][:2], 0)
        expect(page.locator(".doc-dirty")).to_have_count(1)
        page.wait_for_timeout(90)
        return canvas.evaluate("""c => {
            const alpha = c.getContext("2d").getImageData(0, 0, 32, 32).data;
            const out = [];
            for (let i = 0; i < 1024; i++) if (alpha[4*i+3]) out.push([i % 32, Math.floor(i/32)]);
            return out;
        }""")

    def undo():
        page.keyboard.press("Control+z")
        expect(page.locator(".doc-dirty")).to_have_count(0)
        page.wait_for_function("c => !c.getContext('2d').getImageData(0,0,32,32).data.some(Boolean)",
                               arg=canvas.element_handle())

    button(page, "笔刷预设").click()
    button(page, "收藏 精细勾线笔").click()
    button(page, "精细勾线笔").click()
    assert stroke([(3, 3), (4, 3), (4, 4)]) == [[3, 3], [4, 4]]
    undo()
    assert stroke([(2, 1), (6, 1), (6, 5)]) == [[x, 1] for x in range(2, 7)] + [[6, y] for y in range(2, 6)]
    undo()
    page.locator(".brush-clean").click()
    assert stroke([(1, 2), (2, 2), (3, 1), (4, 2)]) == [[x, 2] for x in range(1, 5)]
    undo()
    print("PASS pen L-corner, square corner, spike removal and exact undo")

    choose(page, "笔迹稳定器", "稳定高")
    assert stroke([(3, 3)]) == [[3, 3]]
    undo()
    choose(page, "数位板压感", "笔宽 · 线性")
    field = page.get_by_label("笔宽", exact=True)
    field.fill("7")
    field.press("Enter")
    ink = stroke([(3, 13, .04), (10, 13, .42), (15, 13, .5), (24, 13, 1)])
    sizes = [sum(1 for x, _ in ink if x == i) for i in range(3, 25)]
    assert sizes[0] == 1 and sizes[-1] == 7 and all(sizes), sizes
    page.locator(".controls").screenshot(path=str(root / "brush-controls.png"))
    undo()
    page.keyboard.down("e")
    expect(field).to_have_value("1")
    page.wait_for_timeout(280)
    page.keyboard.up("e")
    expect(field).to_have_value("7")
    a, b = pos(12, 12)
    page.mouse.move(a, b)
    page.keyboard.down("Alt")
    page.mouse.down(button="right")
    page.mouse.move(a - 32, b, steps=4)
    page.mouse.up(button="right")
    page.keyboard.up("Alt")
    expect(field).to_have_value("3")
    print("PASS tap, continuous 1-7px pressure stroke, hold eraser, resize")
    button(page, "笔刷预设").click()
    page.locator(".brush-save").click()
    name = page.get_by_label("预设名称")
    name.fill("试用笔")
    name.press("Enter")
    button(page, "重命名 试用笔").click()
    name.fill("速写")
    name.press("Enter")
    button(page, "速写").wait_for()
    page.wait_for_timeout(100)
    page.locator(".brush-library").screenshot(path=str(root / "brush-presets.png"))
    page.keyboard.press("Escape")
    page.locator(".pp-scrub-handle").first.dblclick()
    expect(field).to_have_value("1")
    page.keyboard.press("e")
    page.keyboard.press("]")
    expect(field).to_have_value("2")
    page.keyboard.press("b")
    expect(field).to_have_value("1")
    button(page, "笔刷预设").click()
    button(page, "速写").click()
    expect(field).to_have_value("3")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS custom preset, rename, double-click reset, per-tool widths without document edits")


def run(exe):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="brushes-", ignore_cleanup_errors=True) as folder:
        temp = Path(folder).resolve()
        (temp / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        with editor_session(pw, exe, temp) as (page, child, _):
            page.set_default_timeout(4800)
            page.locator(".pp-frame-ruler").wait_for()
            draw(page, root)
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        with editor_session(pw, exe, temp) as (page, child, _):
            page.set_default_timeout(4800)
            field = page.get_by_label("笔宽", exact=True)
            expect(field).to_have_value("3")
            page.keyboard.press("e")
            expect(field).to_have_value("2")
            button(page, "笔刷预设").click()
            filters = page.get_by_role("radiogroup", name="筛选预设")
            filters.get_by_role("radio", name="收藏").click()
            expect(page.locator(".brush-pick")).to_have_count(1)
            filters.get_by_role("radio", name="最近使用").click()
            button(page, "删除 速写").click()
            button(page, "确认删除").click()
            expect(button(page, "速写")).to_have_count(0)
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        print("PASS restart persistence, favorites, recent presets and delete")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
