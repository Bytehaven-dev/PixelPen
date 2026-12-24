"""Run python tests/windows_actions.py releases/1.4.5/PixelPen.exe on Windows.

The editor, action library, projects and export folders all use an isolated profile.
"""
import argparse
import json
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_candidate_bench import layer, project, write_project
from benchmarks.windows_frame_bench import editor_session
from windows_assets import profile


def create_sprite(path):
    frames = [dict(id=f"f{i}", durationMs=125, cels={"base": f"cel{i}"}, events=[]) for i in range(2)]
    doc = project("Gem", 24, [layer("base")], frames)
    doc["exportProfiles"] = [profile("sheet", "精灵图集", "exports", auto=False)]
    entries = []
    for i, colors in enumerate([["d4fff5", "5df3d4", "2daca0", "416bc3", "483678"],
                                ["ffe3af", "ffc958", "ff8473", "c54879", "702f64"]]):
        raw = bytearray(24 * 24 * 4)
        for y in range(5, 19):
            r = min(y - 2, 19 - y, 7)
            for x in range(12 - r, 12 + r):
                idx = ((y - 5) // 4 + (x >= 13)) if y > 8 or x >= 11 else 0
                offset = (y * 24 + x) * 4
                raw[offset:offset + 4] = bytes.fromhex(colors[idx] + "ff")
        entries.append((f"cels/cel{i}.rgba", raw))
    write_project(path, doc, entries)


def exercise(page, data, root, restart):
    board = page.locator(".board-content canvas[role=img]").first
    dialog = page.locator("dialog.pp-macro")
    file_input = dialog.locator("input[type=file]")

    def button(text):
        return dialog.get_by_role("button", name=text, exact=True)

    def action(text):
        return dialog.locator(".macro-item").filter(has_text=text)

    def palette(text):
        page.keyboard.press("Control+k")
        page.locator(".pp-palette input").fill(text)
        return page.locator(".pp-palette-name").filter(has_text=text)

    def shot(name):
        page.screenshot(path=root / ("actions-" + name + ".png"))

    def undo():
        page.keyboard.press("Control+z")
        expect(board).to_have_attribute("width", "24")
        expect(page.locator(".doc-dirty")).to_have_count(0)

    expect(board).to_have_attribute("width", "24")
    if restart:
        expect(palette("道具双层描边")).to_have_count(0)
        page.keyboard.press("Escape")
        palette("我的双层边").click()
        expect(board).to_have_attribute("width", "18")
        undo()
        page.keyboard.press("Control+Shift+m")
        button("启用 · 精灵加工坊").click()
        expect(action("道具双层描边")).to_have_count(1)
        button("移除 · 精灵加工坊").click()
        button("移除动作包").click()
        expect(action("道具双层描边")).to_have_count(0)
        expect(action("我的双层边")).to_have_count(1)
        button("关闭动作扩展库").click()
        print("PASS restart, disabled commands hidden, Ctrl+K, undo and local copy after uninstall")
        return

    page.keyboard.press("Control+Shift+m")
    expect(dialog).to_be_visible()
    file_input.set_input_files(str(Path("examples/sprite-tools.pxpack.json").resolve()))
    expect(button("安装动作包")).to_be_visible()
    expect(action("道具双层描边")).to_have_count(0)
    button("安装动作包").click()
    button("预览").click()
    expect(dialog.locator(".macro-preview")).to_contain_text("20 × 20")
    expect(board).to_have_attribute("width", "24")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    button("下一帧").click()
    expect(dialog.locator(".macro-frame")).to_contain_text("2 / 2")
    page.wait_for_timeout(230)
    shot("library")
    button("对当前工程运行").click()
    expect(board).to_have_attribute("width", "20")
    expect(dialog.locator(".macro-status")).to_have_text("动作已完成")
    button("关闭动作扩展库").click()
    undo()
    print("PASS pack import, non-destructive two-frame preview, apply and one-step undo")

    page.keyboard.press("Control+Shift+m")
    action("道具双层描边").click()
    margin = dialog.get_by_role("spinbutton", name="保留边距")
    margin.fill("0")
    margin.press("Enter")
    dialog.get_by_label("动作名称", exact=True).fill("我的双层边")
    button("保存到本机").click()
    button("停用 · 精灵加工坊").click()
    expect(action("道具双层描边")).to_have_count(0)
    expect(action("我的双层边")).to_have_count(1)
    sync = {"kind": "syncAllProfiles"}
    steps = [sync, {"kind": "generateNormals", "bevel": 4}, {"kind": "autoTrim", "margin": 0}, sync]
    file = data / "sync.pxmacro.json"
    file.write_text(json.dumps(dict(name="检查导出", steps=steps)), encoding="utf8")
    file_input.set_input_files(str(file))
    expect(dialog.get_by_label("动作名称", exact=True)).to_have_value("检查导出")
    button("预览").click()
    expect(dialog.locator(".macro-status")).to_have_text("预览已跳过文件导出")
    expect(dialog.locator(".macro-preview canvas")).to_have_count(3)
    page.wait_for_timeout(230)
    shot("preview")
    assert not (data / "exports").exists()
    button("对当前工程运行").click()
    expect(dialog.get_by_role("alertdialog")).to_contain_text("exports")
    button("取消").click()
    button("关闭动作扩展库").click()
    assert not (data / "exports").exists()
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS parameter editing, local save, macro import, normal preview and export cancellation")


def run(exe):
    root = Path("test-results").resolve()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="actions-", ignore_cleanup_errors=True) as temp:
        data = Path(temp).resolve()
        (data / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        sprite = data / "Gem.pxp"
        create_sprite(sprite)
        original = sprite.read_bytes()
        for restart in (False, True):
            with editor_session(pw, exe, data, sprite) as (page, child, _):
                page.set_default_timeout(4300)
                try:
                    exercise(page, data, root, restart)
                except Exception:
                    page.screenshot(path=root / "actions-error.png")
                    raise
                page.locator(".win-close").click(no_wait_after=True)
                assert child.wait(timeout=6) == 0
            assert sprite.read_bytes() == original


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
