"""Exercise animation editing in a temporary Windows project.

Run python tests/windows_animation.py releases/1.3.0/PixelPen.exe
"""
import argparse
import json
import shutil
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import CANVAS, editor_session, make_mixed


def current(page, index):
    expect(page.locator(".pp-frame-ruler")).to_have_attribute("aria-valuenow", str(index))


def drag(page, start, end, shift=False):
    ticks = page.locator(".pp-frame-tick")
    a = ticks.nth(start-1).bounding_box()
    b = ticks.nth(end-1).bounding_box()
    if shift:
        page.keyboard.down("Shift")
    page.mouse.move(a["x"] + a["width"]/2, a["y"] + 10)
    page.mouse.down()
    page.mouse.move(b["x"] + b["width"]/2, b["y"] + 10, steps=8)
    page.mouse.up()
    if shift:
        page.keyboard.up("Shift")


def test_layer_rename(page):
    page.set_default_timeout(6000)
    row = page.locator(".layer-row").first
    name = row.locator(".layer-name")
    original = name.inner_text()
    field = row.get_by_role("textbox", name="图层名称")
    name.dblclick()
    expect(field).to_be_focused()
    expect(page.locator('[aria-modal="true"], dialog[open]')).to_have_count(0)
    assert field.evaluate("e => e.selectionStart === 0 && e.selectionEnd === e.value.length")
    field.fill("  沈微凉  ")
    # Confirming a Chinese IME candidate must not finish the rename.
    field.dispatch_event("keydown", {"key": "Enter", "isComposing": True, "bubbles": True})
    expect(field).to_be_focused()
    field.press("Enter")
    expect(name).to_have_text("沈微凉")
    expect(page.locator(".doc-dirty")).to_have_count(1)
    page.keyboard.press("Control+z")
    expect(name).to_have_text(original)
    expect(page.locator(".doc-dirty")).to_have_count(0)
    page.keyboard.press("Control+y")
    expect(name).to_have_text("沈微凉")

    name.click(button="right")
    page.get_by_role("menuitem", name="重命名").click()
    expect(field).to_be_focused()
    field.fill("临时名称")
    field.press("Escape")
    expect(name).to_have_text("沈微凉")
    page.keyboard.press("F2")
    expect(field).to_be_focused()
    field.fill("    ")
    field.press("Enter")
    expect(name).to_have_text("沈微凉")
    page.keyboard.press("Control+z")
    expect(name).to_have_text(original)
    expect(page.locator(".doc-dirty")).to_have_count(0)

    page.locator(".titlebar-nav").get_by_text("图层", exact=True).click()
    page.get_by_role("menuitem", name="重命名图层").click()
    expect(field).to_be_focused()
    field.fill("前景")
    page.locator(".layer-select").nth(1).click()
    expect(name).to_have_text("前景")
    expect(page.locator(".layer-select").nth(1)).to_have_attribute("aria-current", "true")
    page.keyboard.press("Control+z")
    expect(name).to_have_text(original)
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS inline layer rename, IME event, menus, F2, cancel, blur, undo/redo")


def test_controls(page):
    page.set_default_timeout(6000)
    page.locator(".pp-frame-ruler").wait_for()
    expect(page.locator(".doc-dirty")).to_have_count(0)
    drag(page, 1, 4)
    current(page, 4)
    ghosts = page.locator(".board-content > canvas[aria-hidden=true]")
    toggle = page.locator('.pp-timeline-onion > button[data-tip="洋葱皮"]')
    page.keyboard.down("Shift")
    page.keyboard.down("o")
    expect(toggle).to_have_attribute("aria-pressed", "true")
    expect(ghosts).to_have_count(1)
    page.keyboard.up("o")
    page.keyboard.up("Shift")
    expect(ghosts).to_have_count(0)

    panel = page.locator(".pp-timeline-onion-settings")
    page.locator(".pp-timeline-onion summary").click()
    panel.get_by_text("前后对照", exact=True).click()
    expect(ghosts).to_have_count(2)
    panel.get_by_text("指定", exact=True).click()
    boxes = panel.locator(".pp-ghost-layers input")
    expect(boxes).to_have_count(3)
    panel.locator(".pp-ghost-layers input:checked").click()
    expect(ghosts).to_have_count(0)
    boxes.first.click()
    # The shadow has identical pixels in all six sample frames.
    expect(ghosts).to_have_count(0)
    boxes.last.click()
    expect(ghosts).to_have_count(2)
    panel.get_by_text("动作拖影", exact=True).click()
    expect(ghosts).to_have_count(3)
    page.locator(".pp-timeline-onion summary").click()
    toggle.click()
    print("PASS scrub, temporary onion inversion, presets, custom layers")

    ruler = page.locator(".pp-frame-tick")
    width = ruler.first.bounding_box()["width"]
    page.locator('[data-tip="放大时间轴"]').click()
    assert ruler.first.bounding_box()["width"] > width
    page.locator('[data-tip="缩小时间轴"]').click()
    page.locator(".pp-play-speed").click()
    page.locator(".pp-select-opt-label", has_text="0.5×").click()
    expect(page.locator(".pp-play-speed")).to_have_text("0.5×")
    drag(page, 2, 4, True)
    expect(page.locator(".pp-loop-active")).to_have_text("2–4")
    values = page.evaluate("""async () => {
        const seen = new Set();
        for (let i = 0; i < 22; i++) {
            seen.add(document.querySelector('.pp-frame-ruler').ariaValueNow);
            await new Promise(r => setTimeout(r,50));
        }
        return [...seen];
    }""")
    assert set(values) == {"2","3","4"}, values
    page.locator('.pp-timeline-controls button[data-tip="暂停"]').click()
    page.locator(".pp-loop-active").click()
    expect(page.locator(".pp-loop-span")).to_have_count(0)
    page.locator(".pp-timeline-pick").nth(1).click()
    page.locator(".pp-timeline-pick").nth(4).click(modifiers=["Shift"])
    page.get_by_text("循环预览", exact=True).click()
    expect(page.locator(".pp-loop-active")).to_have_text("2–5")
    page.locator('.pp-timeline-controls button[data-tip="暂停"]').click()
    page.locator(".pp-loop-active").click()
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS zoom, speed, Shift-drag, selected range, unchanged project")

    drag(page, 1, 3)
    page.locator('[data-tip="帧标记与备注"]').click()
    page.locator(".pp-timeline-dialog input").fill("落地")
    page.locator(".pp-timeline-dialog button.primary").click()
    expect(page.locator(".doc-dirty")).to_have_count(1)
    expect(ruler.nth(2)).to_contain_text("落地")
    page.keyboard.press("Control+z")
    expect(ruler.nth(2)).not_to_contain_text("落地")
    page.keyboard.press("Control+y")
    expect(ruler.nth(2)).to_contain_text("落地")
    page.keyboard.press("Control+s")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS note edit, undo, redo and save")


def test_matrix(page):
    page.set_default_timeout(8000)
    # The startup document can render its ruler while the mixed project is still opening.
    expect(page.locator(CANVAS)).to_have_attribute("width", "512", timeout=8000)
    expect(page.locator(".pp-frame-ruler")).to_have_attribute("aria-valuemax", "64")
    page.locator(".pp-timeline-head").get_by_text("矩阵", exact=True).click()
    rows = page.locator(".pp-timeline-cel-row")
    rows.first.wait_for()
    assert 0 < rows.count() < 24
    scroll = page.locator(".pp-timeline-scroll")
    scroll.evaluate("el => {el.scrollTop = el.scrollHeight; el.scrollLeft = el.scrollWidth;}")
    page.wait_for_timeout(320)
    assert 0 < rows.count() < 24
    bottom = rows.last.locator(".pp-timeline-cel").last
    bottom.click()
    current(page, 64)
    expect(rows.last.locator(".pp-timeline-cel[aria-current=true]")).to_have_count(1)
    print("PASS virtualized matrix scroll and row/column hit testing")


def run(exe):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="animation-ui-", ignore_cleanup_errors=True) as folder:
        temp = Path(folder).resolve()
        assert temp.parent == root
        (temp / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        project = temp / "test.pxp"
        shutil.copyfile("src-tauri/assets/fox.pxp", project)
        with editor_session(pw, exe, temp, project) as (page, child, _):
            test_layer_rename(page)
            test_controls(page)
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        with zipfile.ZipFile(project) as saved:
            frames = json.loads(saved.read("project.json"))["frames"]
            assert frames[2]["marker"] == "落地"
            assert all(frame["durationMs"] == 125 for frame in frames)
        with editor_session(pw, exe, temp, project) as (page, child, _):
            expect(page.locator(".pp-frame-tick").nth(2)).to_contain_text("落地")
            page.locator(".pp-frame-tick").nth(2).dblclick()
            page.get_by_text("移除标记", exact=True).click()
            expect(page.locator(".pp-frame-tick").nth(2)).not_to_contain_text("落地")
            page.keyboard.press("Control+z")
            expect(page.locator(".doc-dirty")).to_have_count(0)
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
            print("PASS marker persisted and removed without modifying durations")
        mixed = temp / "mixed.pxp"
        make_mixed(mixed)
        with editor_session(pw, exe, temp, mixed) as (page, child, _):
            test_matrix(page)
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
