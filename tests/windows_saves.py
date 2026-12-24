"""Run python tests/windows_saves.py releases/1.4.7/PixelPen.exe on Windows.

All project writes and simulated external edits use an isolated temporary profile.
"""
import argparse
import json
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session
from windows_assets import sprite


def exercise(page, data, root, files, colors):
    manager = page.locator("dialog.save-manager")
    tabs = page.locator(".doc-tab")
    a, b, c, d = files

    def button(name):
        return manager.get_by_role("button", name=name, exact=True)

    def tab(file):
        return tabs.filter(has_text=file.name)

    def row(file):
        return manager.locator(".save-row").filter(has_text=file.name)

    def edit(file):
        board = page.locator(".board-content canvas[role=img]").first
        expect(board).to_have_attribute("width", "24")
        rect = board.bounding_box()
        page.mouse.click(rect["x"] + rect["width"] * 2.5 / 24, rect["y"] + rect["height"] * 2.5 / 24)
        expect(tab(file).locator(".doc-dirty")).to_have_count(1)

    def change_external(file, scheme):
        replacement = data / ("new-" + file.name)
        sprite(replacement, colors[scheme], [])
        replacement.replace(file)
        return file.read_bytes()

    def painted(file):
        with zipfile.ZipFile(file) as archive:
            return archive.read("cels/a.rgba")[(2 * 24 + 2) * 4 + 3] > 0

    expect(tab(a)).to_have_count(1)
    edit(a)
    for file in (b, c, d):
        page.keyboard.press("Control+p")
        page.locator(".pp-palette input").fill(file.name)
        page.locator(".pp-palette-name").filter(has_text=file.name).click()
        expect(tab(file).locator('[role=tab]')).to_have_attribute("aria-selected", "true")
        edit(file)
    page.keyboard.press("Control+Shift+Tab")
    expect(tab(c).locator('[role=tab]')).to_have_attribute("aria-selected", "true")
    page.keyboard.press("Control+Tab")
    expect(tab(d).locator('[role=tab]')).to_have_attribute("aria-selected", "true")

    a_external = change_external(a, 1)
    b_external = change_external(b, 3)
    expect(page.locator(".doc-conflict")).to_have_count(2)
    page.get_by_role("button", name="稍后处理").click()
    page.keyboard.press("Control+Alt+s")
    expect(manager).to_be_visible()
    expect(row(a).locator("input")).to_be_disabled()
    expect(row(b).locator("input")).to_be_disabled()
    expect(button("保存所选 · 2")).to_be_enabled()
    row(a).locator(".save-pick").click()
    expect(manager.locator(".save-versions canvas")).to_have_count(2)
    page.wait_for_timeout(250)
    for preview in manager.locator(".save-art").all():
        box = preview.bounding_box()
        canvas = preview.locator("canvas").bounding_box()
        assert canvas["height"] <= box["height"] and canvas["width"] <= box["width"]
    page.screenshot(path=root / "saves-compare.png")
    button("保存所选 · 2").click()
    expect(manager.locator(".save-footer")).to_contain_text("已保存 2/2")
    assert a.read_bytes() == a_external and b.read_bytes() == b_external
    assert painted(c) and painted(d)
    print("PASS multi-tab switching, simultaneous conflicts and batch save to two independent PXP files")

    button("覆盖磁盘…").click()
    a_newest = change_external(a, 2)
    button("确认覆盖").click()
    expect(manager.get_by_role("alert")).to_contain_text("重新核对")
    assert a.read_bytes() == a_newest
    expect(button("重新加载")).to_be_enabled()
    button("重新加载").click()
    expect(row(a)).to_contain_text("已保存")
    expect(page.locator(".doc-conflict")).to_have_count(1)
    button("关闭").click()
    tab(b).locator(".doc-name").click()
    page.keyboard.press("Control+s")
    expect(manager).to_be_visible()
    expect(button("覆盖磁盘…")).to_be_enabled()
    button("覆盖磁盘…").click()
    button("确认覆盖").click()
    expect(row(b)).to_contain_text("已保存")
    assert painted(b)
    assert a.read_bytes() == a_newest
    button("关闭").click()
    expect(page.locator(".doc-conflict")).to_have_count(0)
    print("PASS stale confirmation blocked, reload, Ctrl+S protection and deliberate overwrite")

    tab(a).locator(".doc-name").click()
    edit(a)
    tab(b).locator(".doc-name").click(button="right")
    page.locator("[role=menu]").get_by_text("关闭其他已保存标签", exact=True).click()
    expect(tab(a)).to_have_count(1)
    expect(tab(b)).to_have_count(1)
    expect(tab(c)).to_have_count(0)
    expect(tab(d)).to_have_count(0)
    tab(a).locator(".doc-name").click()
    page.keyboard.press("Control+z")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS bulk closing skips the anchor and unsaved edits")


def run(exe):
    root = Path("test-results").resolve()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="saves-", ignore_cleanup_errors=True) as temp:
        data = Path(temp).resolve()
        files = [data / (name + ".pxp") for name in ("星焰", "琥珀", "青岚", "紫晶")]
        colors = [["ffd7d3", "ff8f91", "d64a80", "814783"], ["ffeab3", "f6b85c", "db7439", "ac4052"],
                  ["b2ffe3", "52d7be", "20aabc", "4d5186"], ["ecdbff", "c697ff", "9e54e4", "6237ad"]]
        for i, path in enumerate(files):
            sprite(path, colors[i], [])
        (data / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0,
            recentFiles=[dict(path=str(path), openedAtMs=1) for path in files])))
        with editor_session(pw, exe, data, files[0]) as (page, child, _):
            page.set_default_timeout(4800)
            try:
                exercise(page, data, root, files, colors)
            except Exception:
                page.screenshot(path=root / "saves-error.png")
                raise
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
