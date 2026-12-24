"""Run python tests/windows_restore_points.py releases/1.4.8/PixelPen.exe on Windows.

Only the test profile and temporary copies of the bundled sample are written.
"""
import argparse
import json
import shutil
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def button(scope, text):
    return scope.get_by_role("button", name=text, exact=True)


def points(page):
    page.set_default_timeout(5500)
    page.keyboard.press("Control+Alt+r")
    dialog = page.locator("dialog.restore-center")
    expect(dialog).to_be_visible()
    return dialog


def quit_editor(page, child, dirty=0):
    page.locator(".win-close").click(no_wait_after=True)
    for _ in range(dirty):
        button(page, "放弃更改").click(no_wait_after=True)
    assert child.wait(timeout=6) == 0


def sample_versions(pw, exe, data, source, root):
    original = source.read_bytes()
    with editor_session(pw, exe, data, source) as (page, child, _):
        try:
            expect(page.locator(".doc-name")).to_have_text(source.name)
            dialog = points(page)
            expect(button(dialog, "创建还原点")).to_be_disabled()
            dialog.get_by_label("还原点名称", exact=True).fill("第一版")
            button(dialog, "创建还原点").click()
            expect(dialog.locator(".point-item")).to_have_count(1)
            button(dialog, "重命名还原点").click()
            field = dialog.get_by_label("新的还原点名称")
            field.fill("完整配饰")
            field.press("Enter")
            expect(dialog.locator(".point-item")).to_contain_text("完整配饰")
            button(dialog, "关闭").click()
            expect(page.locator(".doc-dirty")).to_have_count(0)
            button(page, "隐藏 围巾与邮包").click()
            expect(page.locator(".doc-dirty")).to_have_count(1)
            dialog = points(page)
            dialog.get_by_label("还原点名称", exact=True).fill("去掉围巾与邮包")
            button(dialog, "创建还原点").click()
            expect(dialog.locator(".point-item")).to_have_count(2)
            button(dialog, "关闭").click()
            expect(page.locator(".doc-dirty")).to_have_count(1)
            assert source.read_bytes() == original
            page.keyboard.press("Control+s")
            expect(page.locator(".doc-dirty")).to_have_count(0)
            quit_editor(page, child)
        except Exception:
            if child.poll() is None:
                page.screenshot(path=root / "points-error.png")
            raise

    saved = source.read_bytes()
    assert original != saved
    archives = list((data / "recovery" / "points").glob("point-*/project.pxp"))
    assert len(archives) == 2
    versions = set()
    for archive in archives:
        with zipfile.ZipFile(archive) as file:
            doc = json.loads(file.read("project.json"))
            assert len(doc["layers"]) == 3 and len(doc["frames"]) == 6
            versions.add(doc["layers"][2]["visible"])
    assert versions == {True, False}
    print("PASS named points preserve different layer states, all frames, dirty status and original save semantics")

    with editor_session(pw, exe, data, source) as (page, child, _):
        try:
            expect(page.locator(".doc-name")).to_have_text(source.name)
            expect(button(page, "显示 围巾与邮包")).to_be_visible()
            dialog = points(page)
            dialog.get_by_label("仅当前工程").check()
            rows = dialog.locator(".point-item")
            expect(rows).to_have_count(2)
            search = dialog.get_by_label("搜索还原点")
            search.fill("完整 邮差")
            expect(rows).to_have_count(1)
            rows.first.click()
            search.fill("")
            expect(dialog.locator(".restore-art canvas")).to_have_count(2)
            button(dialog, "下一帧").click()
            expect(dialog.locator(".restore-frames")).to_contain_text("2 / 6")
            button(dialog, "删除…").click()
            button(dialog, "取消").click()
            expect(rows).to_have_count(2)
            page.wait_for_timeout(240)
            page.screenshot(path=root / "restore-points.png")
            button(dialog, "打开为副本").click()
            expect(page.locator(".doc-tab")).to_have_count(2)
            expect(page.locator(".doc-tab.current .doc-dirty")).to_have_count(1)
            expect(page.locator(".doc-tab.current .doc-name")).to_contain_text("副本")
            expect(button(page, "隐藏 围巾与邮包")).to_be_visible()
            dialog = points(page)
            expect(dialog.locator(".point-item")).to_have_count(2)
            dialog.locator(".point-item").filter(has_text="去掉围巾").click()
            button(dialog, "删除…").click()
            button(dialog, "确认删除").click()
            expect(dialog.locator(".point-item")).to_have_count(1)
            expect(dialog.locator(".point-item")).to_contain_text("完整配饰")
            button(dialog, "关闭").click()
            quit_editor(page, child, dirty=1)
        except Exception:
            if child.poll() is None:
                page.screenshot(path=root / "points-error.png")
            raise
    assert source.read_bytes() == saved
    assert len(list((data / "recovery" / "points").glob("point-*/project.pxp"))) == 1
    print("PASS restart, search, frame comparison, open as copy and confirmed deletion leave source unchanged")


def older_autosaves(pw, exe, data, source, root):
    folder = data / "recovery"
    folder.mkdir(exist_ok=True)
    shutil.copyfile(source, folder / "missing.pxp.bak.2")
    (folder / "broken.pxp.bak").write_bytes(b"unreadable")
    shutil.copyfile("src-tauri/assets/fox.pxp", folder / "broken.pxp.bak.1")
    with editor_session(pw, exe, data) as (page, child, _):
        try:
            page.set_default_timeout(5500)
            dialog = page.locator(".restore-session")
            rows = dialog.locator(".recovery-project")
            expect(rows).to_have_count(2)
            rows.filter(has_text="自动快照 · 2").locator("button").click()
            expect(dialog.get_by_text("这个版本无法读取")).to_be_visible()
            dialog.locator(".restore-choices button").last.click()
            expect(dialog.locator(".restore-art canvas")).to_have_count(1)
            button(dialog, "丢弃所选…").click()
            button(dialog, "取消").click()
            page.wait_for_timeout(240)
            page.screenshot(path=root / "restore-session.png")
            button(dialog, "恢复所选").click()
            expect(dialog).to_have_count(0)
            expect(page.locator(".doc-tab .doc-dirty")).to_have_count(2)
            quit_editor(page, child, dirty=2)
        except Exception:
            if child.poll() is None:
                page.screenshot(path=root / "points-error.png")
            raise
    assert not list(folder.glob("*.pxp.bak*"))
    assert len(list((folder / "points").glob("point-*/project.pxp"))) == 1
    print("PASS missing newest archive and corrupted latest archive both recover from earlier versions")


def run(exe):
    root = Path("test-results").resolve()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="restore-", ignore_cleanup_errors=True) as temp:
        data = Path(temp).resolve()
        source = data / "林间邮差.pxp"
        shutil.copyfile("src-tauri/assets/fox.pxp", source)
        (data / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        sample_versions(pw, exe, data, source, root)
        older_autosaves(pw, exe, data, source, root)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
