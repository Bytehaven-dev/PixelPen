"""Run python tests/windows_sprites.py releases/1.5.0/PixelPen.exe on Windows.

The editor runs twice with the same disposable WebView2 profile. No user files are opened.
"""
import argparse
import json
import shutil
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def second_project(source, path):
    """Give the example sprite room for a second, mirrored copy."""
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(path, "x", zipfile.ZIP_DEFLATED) as dst:
        manifest = json.loads(src.read("project.json"))
        manifest.update(name=path.stem, width=96, height=54)
        manifest["frames"][0]["durationMs"] = 180
        dst.writestr("project.json", json.dumps(manifest))
        for name in src.namelist():
            if name.startswith("cels/") and name.endswith(".rgba"):
                original, expanded = src.read(name), bytearray(96 * 54 * 4)
                for y in range(48):
                    start = ((y + 3) * 96 + 48) * 4
                    expanded[start:start + 192] = original[y * 192:(y + 1) * 192]
                dst.writestr(name, expanded)


def library(page, capture=False):
    page.set_default_timeout(5200)
    page.keyboard.press("Control+Shift+c" if capture else "Control+Shift+v")
    dialog = page.locator("dialog.sprite-library")
    expect(dialog).to_be_visible()
    return dialog


def finish(page, process):
    page.locator(".win-close").click(no_wait_after=True)
    assert process.wait(timeout=6) == 0


def collect(page, source, root):
    expect(page.locator(".doc-name")).to_have_text(source.name)
    panel = library(page, True)
    panel.get_by_role("radio", name="所选图层", exact=False).click()
    panel.get_by_label("素材名称", exact=True).fill("狐狸单帧")
    panel.get_by_text("保存到素材库", exact=True).click()
    expect(panel.locator(".sl-item")).to_have_count(1)
    panel.get_by_role("button", name="收藏素材", exact=True).click()
    panel.get_by_role("radio", name="全部帧 · 6", exact=True).click()
    expect(panel.locator(".sl-head")).to_contain_text("6 帧")
    panel.get_by_title("下一帧").click()
    expect(panel.locator(".sl-controls")).to_contain_text("2 / 6")
    panel.screenshot(path=root / "sprite-capture.png")
    panel.get_by_text("保存到素材库", exact=True).click()
    expect(panel.locator(".sl-item")).to_have_count(2)
    panel.get_by_title("重命名素材").click()
    field = panel.get_by_label("素材名称", exact=True)
    field.fill("邮差 · 待机")
    field.press("Enter")
    expect(panel.locator(".sl-item").first).to_contain_text("邮差 · 待机")
    page.keyboard.press("Escape")
    expect(panel).to_have_count(0)
    expect(page.locator(".doc-dirty")).to_have_count(0)


def place(page, target, root):
    expect(page.locator(".doc-name")).to_have_text(target.name)
    panel = library(page)
    expect(panel.locator(".sl-item")).to_have_count(2)
    search = panel.get_by_label("搜索素材", exact=True)
    search.fill("待机")
    expect(panel.locator(".sl-item")).to_have_count(1)
    panel.locator(".sl-item").click()
    search.fill("")
    panel.get_by_title("水平翻转").click()
    stage = panel.locator(".sl-canvas")
    rect = stage.bounding_box()
    x, y = rect["x"] + rect["width"] / 2, rect["y"] + rect["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - rect["width"] / 4, y)
    page.mouse.up()
    expect(panel.get_by_label("X", exact=True)).to_have_value("2")
    expect(panel.locator(".sl-controls")).to_contain_text("180 ms")
    page.mouse.move(2, 2)
    panel.screenshot(path=root / "sprite-place.png")
    panel.get_by_text("放到新图层", exact=True).click()
    expect(page.locator(".doc-dirty")).to_have_count(1)
    page.keyboard.press("Control+z")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    page.keyboard.press("Control+y")
    expect(page.locator(".doc-dirty")).to_have_count(1)
    page.keyboard.press("Control+s")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    panel = library(page)
    panel.locator(".sl-item").last.click()
    panel.get_by_title("删除素材").click()
    panel.get_by_text("确认删除", exact=True).click()
    expect(panel.locator(".sl-item")).to_have_count(1)
    panel.get_by_text("新建为工程", exact=True).click()
    expect(page.locator(".doc-name")).to_have_count(2)
    expect(page.locator(".doc-dirty")).to_have_count(1)
    page.keyboard.press("Control+w")
    page.get_by_role("button", name="放弃更改", exact=True).click()
    expect(page.locator(".doc-name")).to_have_count(1)


def run(exe):
    root = Path("test-results").resolve()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="sprites-", ignore_cleanup_errors=True) as tmp:
        data = Path(tmp)
        (data / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        source, target = data / "林间邮差.pxp", data / "双人同行.pxp"
        sample = Path("src-tauri/assets/fox.pxp")
        shutil.copyfile(sample, source)
        second_project(source, target)
        for path, step in [(source, collect), (target, place)]:
            with editor_session(pw, exe, data, path) as (page, process, _):
                try:
                    step(page, path, root)
                    finish(page, process)
                except Exception:
                    if process.poll() is None:
                        page.screenshot(path=root / "sprite-error.png")
                    raise
            print("PASS", step.__name__)
        assert source.read_bytes() == sample.read_bytes()
        with zipfile.ZipFile(target) as archive:
            doc = json.loads(archive.read("project.json"))
            assert len(doc["layers"]) == 4 and len(doc["frames"]) == 6
            added = doc["layers"][doc["activeLayer"]]
            assert added["name"] == "邮差 · 待机"
            assert doc["frames"][0]["durationMs"] == 180
            for frame in doc["frames"]:
                assert len(frame["cels"]) == 4
                pixels = archive.read("cels/" + frame["cels"][added["id"]] + ".rgba")
                xs = [i % 96 for i, alpha in enumerate(pixels[3::4]) if alpha]
                assert xs and max(xs) < 48
        shutil.copyfile(target, root / target.name)
        print("PASS saved .pxp with six independently editable cels and unchanged original timing")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
