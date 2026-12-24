"""Run python tests/windows_selection.py releases/1.4.3/PixelPen.exe on Windows."""
import argparse
import json
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def draw(page, root):
    def button(text):
        return page.get_by_role("button", name=text, exact=True)

    def radio(text):
        return page.get_by_role("radio", name=text, exact=True)

    def field(text):
        return page.get_by_label(text, exact=True)

    canvas = page.locator(".board-content canvas[role=img]").first
    expect(canvas).to_have_attribute("width", "32")
    box = canvas.bounding_box()
    step = box["width"]/32

    def pos(x,y):
        return box["x"]+(x+.5)*step, box["y"]+(y+.5)*step

    def drag(x, y, tx, ty):
        page.mouse.move(*pos(x,y))
        page.mouse.down()
        page.mouse.move(*pos(tx,ty), steps=3)
        page.mouse.up()

    def frame():
        return page.locator(".selection-numbers input").evaluate_all("es=>es.map(e=>Number(e.value))")

    def ink(x,y):
        return canvas.evaluate("(c, xy)=>[...c.getContext('2d').getImageData(...xy,1,1).data]", [x,y])

    def shape():
        for i, value in enumerate(["#D4F9E1", "#7DE6CA", "#3EC2BE", "#21A3B1", "#2A749E", "#465A8B"]):
            page.locator(".pp-hex").fill(value)
            page.locator(".pp-hex").press("Enter")
            radius = min(3,i+1,6-i)
            drag(7-radius, 11+i, 7+radius, 11+i)

    shape()
    page.keyboard.press("m")
    radio("椭圆").click()
    drag(3, 10, 11, 17)
    expect(page.locator(".selection-size")).to_have_text("9×8")
    button("只移选框").click()
    drag(7, 13, 12, 14)
    page.keyboard.press("ArrowLeft")
    expect(page.locator(".floating-frame")).to_have_count(0)
    assert ink(7,13) == [62,194,190,255]
    button("对齐画布").click()
    page.locator('[role="menu"]').get_by_text("画布居中",exact=True).click()
    page.screenshot(path=root/"selection-outline.png")
    page.keyboard.press("Control+t")
    assert frame() == [11,12,9,8], frame()
    page.keyboard.press("Escape")
    expect(page.locator(".floating-frame")).to_have_count(0)
    print("PASS ellipse, move outline, nudge, align and cancel")

    button("只移选框").click()
    page.keyboard.press("Control+d")
    radio("矩形").click()
    drag(4,11,10,16)
    radio("减选").click()
    drag(4,11,5,16)
    expect(page.locator(".selection-size")).to_have_text("5×6")
    radio("加选").click()
    drag(4,11,5,16)
    expect(page.locator(".selection-size")).to_have_text("7×6")
    radio("新建选区").click()
    page.keyboard.down("Control")
    drag(7,13,20,13)
    page.keyboard.up("Control")
    assert frame() == [17,11,7,6], frame()
    assert ink(7,13) == ink(20,13) == [62,194,190,255]
    side = page.locator(".transform-handle.shear-e").bounding_box()
    x, y = side["x"] + side["width"]/2, side["y"] + side["height"]/2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x+2*step, y+step, steps=4)
    page.mouse.up()
    assert frame() == [17,11,9,6], frame()
    field("选区宽度").fill("7")
    field("选区宽度").press("Enter")
    button("锁定宽高比").click()
    field("选区宽度").fill("14")
    field("选区宽度").press("Enter")
    assert frame() == [17,11,14,12], frame()
    field("选区高度").fill("2")
    field("选区高度").press("Escape")
    assert frame() == [17,11,14,12], frame()
    button("对齐画布").click()
    page.locator('[role="menu"]').get_by_text("画布居中",exact=True).click()
    assert frame() == [9,10,14,12], frame()
    page.keyboard.press("Shift+ArrowRight")
    expect(page.locator(".selection-delta")).not_to_be_visible()
    page.keyboard.press("ArrowRight")
    expect(page.locator(".selection-delta")).not_to_be_visible()
    page.keyboard.press("ArrowRight")
    expect(page.locator(".selection-delta")).to_contain_text("超出画布将裁切")
    page.keyboard.press("ArrowLeft")
    page.keyboard.press("ArrowLeft")
    assert frame() == [17,10,14,12], frame()
    page.screenshot(path=root/"selection-transform.png")
    page.keyboard.press("Enter")
    expect(page.locator(".floating-frame")).to_have_count(0)
    assert ink(7,13) == [62,194,190,255] and ink(23,13)[3] == 255
    print("PASS combination, Ctrl-copy, edge resize, locked size, clipping hint and commit")

    page.keyboard.press("Control+t")
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Control+z")
    expect(page.locator(".floating-frame")).to_have_count(0)
    assert ink(23,13)[3] == 255
    page.keyboard.press("Control+z")
    page.wait_for_timeout(100)
    assert ink(7,13) == [62,194,190,255] and ink(23,13)[3] == 0
    print("PASS undo preview without losing the previous edit, then undo committed copy")


def run(exe):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="selection-", ignore_cleanup_errors=True) as folder:
        temp = Path(folder).resolve()
        (temp / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        with editor_session(pw, exe, temp) as (page, child, _):
            page.set_default_timeout(4800)
            page.locator(".pp-frame-ruler").wait_for()
            draw(page, root)
            page.locator(".win-close").click(no_wait_after=True)
            page.get_by_role("button", name="放弃更改").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
