"""Run python tests/windows_workspace.py releases/1.4.0/PixelPen.exe on Windows."""
import argparse
import json
import shutil
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def resize(page, selector, dx, dy):
    handle = page.locator(selector)
    bounds = handle.bounding_box()
    x, y = bounds["x"] + bounds["width"]/2, bounds["y"] + bounds["height"]/2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + dx, y + dy, steps=8)
    page.mouse.up()
    page.wait_for_timeout(170)


def check_layout(page):
    def preset(name):
        page.locator(".titlebar-nav").get_by_text("视图", exact=True).click()
        page.get_by_text("工作区布局", exact=True).hover()
        page.get_by_text(name, exact=True).click()
        page.wait_for_timeout(220)

    preset("绘制布局")
    expect(page.locator(".live-card .section-toggle")).to_have_attribute("aria-expanded", "false")
    preset("场景布局")
    expect(page.locator(".layers-card")).to_have_count(0)
    preset("动画布局")
    expect(page.locator(".layers-card")).to_be_visible()
    assert page.locator(".pp-timeline").bounding_box()["height"] == 248
    preset("恢复默认布局")
    panel = page.locator(".inspector")
    before = panel.bounding_box()["width"]
    resize(page, ".adjust-width", -72, 0)
    width = panel.bounding_box()["width"]
    assert abs(width - before - 72) < 3
    layer_height = page.locator(".layers-card").bounding_box()["height"]
    resize(page, ".adjust-layers", 0, -26)
    assert page.locator(".layers-card").bounding_box()["height"] > layer_height + 18
    preview = page.locator(".live-preview").bounding_box()["height"]
    resize(page, ".adjust-preview", 0, -22)
    assert page.locator(".live-preview").bounding_box()["height"] < preview - 15
    page.get_by_role("button", name="最大化图层面板").click()
    assert page.locator(".layers-card").bounding_box()["height"] > 480
    page.get_by_role("button", name="还原图层面板").click()
    page.get_by_role("button", name="搜索图层").click()
    field = page.locator(".layer-search input")
    field.fill("投影")
    expect(page.locator(".layer-row")).to_have_count(1)
    field.press("Enter")
    expect(page.locator(".layer-row.current .layer-name")).to_have_text("投影")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS presets, sidebar, two height controls, maximize, search")
    return width


def check_layers(page):
    rows = page.locator(".layer-select")
    selected = page.locator(".layer-row.selected")
    rows.first.click()
    rows.nth(2).click(modifiers=["Control"])
    expect(selected).to_have_count(2)
    rows.first.click()
    rows.nth(1).click(modifiers=["Shift"])
    expect(selected).to_have_count(2)
    page.get_by_role("button", name="锁定或解锁所选图层").click()
    expect(selected.locator('button[aria-label^="解锁 "]')).to_have_count(2)
    page.keyboard.press("Control+z")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    page.keyboard.press("Control+j")
    expect(rows).to_have_count(5)
    expect(selected).to_have_count(2)
    page.keyboard.press("Control+z")
    expect(rows).to_have_count(3)
    rows.first.click()
    rows.nth(1).click(modifiers=["Shift"])
    page.keyboard.press("Control+g")
    expect(rows).to_have_count(4)
    page.keyboard.press("F2")
    field = page.locator(".layer-name-input")
    field.fill("角色")
    field.press("Tab")
    expect(field).to_have_value("围巾与邮包")
    field.press("Escape")
    rows.first.click()
    page.keyboard.press("Control+Shift+g")
    expect(rows).to_have_count(3)
    expect(selected).to_have_count(2)
    page.keyboard.press("Control+z")
    expect(rows).to_have_count(4)
    expect(page.locator(".layer-name").first).to_have_text("角色")
    page.keyboard.press("Control+s")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS Ctrl/Shift select, lock, duplicate, group, Tab rename, ungroup and undo")


def check_move(page):
    canvas = page.locator(".board-content canvas[role=img]")
    rows = page.locator(".layer-select")
    rows.first.click()
    page.keyboard.press("n")
    expect(page.locator(".move-count")).to_be_visible()

    def image():
        return canvas.evaluate("c => c.toDataURL()")

    def drag(cancel):
        pos = canvas.bounding_box()
        x, y = pos["x"] + pos["width"] / 2, pos["y"] + pos["height"] / 2
        offset = pos["width"] / 48
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + offset * 2, y - offset, steps=6)
        expect(page.locator(".layer-move-delta")).to_contain_text("ΔX 2 · ΔY -1")
        expect(page.locator(".layer-row.current .layer-name")).to_have_text("角色")
        if cancel:
            page.keyboard.press("Escape")
        page.mouse.up()
        expect(page.locator(".layer-move-delta")).to_have_count(0)
        page.wait_for_timeout(120)

    before = image()
    drag(True)
    assert image() == before
    expect(page.locator(".doc-dirty")).to_have_count(0)
    drag(False)
    after = image()
    assert after != before
    page.keyboard.press("Control+z")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    assert image() == before
    page.keyboard.press("Control+y")
    expect(page.locator(".doc-dirty")).to_have_count(1)
    assert image() == after
    page.keyboard.press("Control+z")
    ticks = page.locator(".pp-timeline-pick")
    ticks.first.click()
    ticks.nth(2).click(modifiers=["Shift"])
    page.locator('.controls [aria-label="移动范围"]').click()
    page.locator(".pp-select-opt-label", has_text="选中 3 帧").click()
    page.locator(".canvas-viewport").focus()
    page.keyboard.press("ArrowRight")
    expect(page.locator(".doc-dirty")).to_have_count(1)
    page.keyboard.press("Control+s")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS group drag, cancel, pixel undo/redo and selected frame nudge")


def run(exe):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="workspace-ui-", ignore_cleanup_errors=True) as folder:
        temp = Path(folder).resolve()
        assert temp.parent == root
        (temp / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        source = Path("src-tauri/assets/fox.pxp")
        project = temp / "workspace.pxp"
        shutil.copyfile(source, project)
        with editor_session(pw, exe, temp, project) as (page, child, _):
            page.set_default_timeout(5500)
            page.locator(".pp-frame-ruler").wait_for()
            width = check_layout(page)
            check_layers(page)
            check_move(page)
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        with zipfile.ZipFile(source) as initial, zipfile.ZipFile(project) as saved:
            result = json.loads(saved.read("project.json"))
            layers = result["layers"]
            group = next(layer for layer in layers if layer["name"] == "角色")
            children = {layer["id"] for layer in layers if layer["parentId"] == group["id"]}
            assert len(children) == 2
            # Compare all six frames, including the unselected shadow and frames outside the range.
            original = json.loads(initial.read("project.json"))
            stride = original["width"] * 4
            for index, frame in enumerate(original["frames"]):
                for layer, cel in frame["cels"].items():
                    expected = initial.read(f"cels/{cel}.rgba")
                    if index < 3 and layer in children:
                        expected = b"".join(bytes(4) + expected[i:i+stride-4] for i in range(0, len(expected), stride))
                    new_id = result["frames"][index]["cels"][layer]
                    assert saved.read(f"cels/{new_id}.rgba") == expected, (index, layer)
            print("PASS exact pixels for all layers and frames after a 2-layer, 3-frame move")
        with editor_session(pw, exe, temp, project) as (page, child, _):
            expect(page.locator(".layer-name").first).to_have_text("角色")
            assert abs(page.locator(".inspector").bounding_box()["width"] - width) < 2
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        print("PASS saved .pxp structure and restored layout after restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
