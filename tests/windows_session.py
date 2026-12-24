"""Check the Windows binary in disposable profiles. Requires Playwright and Pillow.

From the repository root run python tests/windows_session.py path/to/PixelPen.exe
"""

import argparse
import json
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from benchmarks.windows_frame_bench import CANVAS, editor_session
from close_last_tab import check_last_tab


def check_recovery(pw, exe, temp):
    saved = temp / "saved.pxp"
    shutil.copyfile("src-tauri/assets/fox.pxp", saved)
    with editor_session(pw, exe, temp, saved) as (page, child, _):
        page.locator(".doc-name", has_text="saved.pxp").wait_for()
        page.locator('.pp-timeline-controls button[data-tip="下一帧"]').click()
        page.keyboard.press("Control+1")
        page.wait_for_function("c => c.getBoundingClientRect().width === 48", arg=page.locator(CANVAS).element_handle())
        page.locator(".tab-add").click()
        page.get_by_role("button", name="创建画布").click()
        canvas = page.locator(CANVAS)
        blank = canvas.evaluate("c => c.toDataURL()")
        page.locator(".canvas-viewport").click()
        expect(page.locator(".doc-tab")).to_have_count(2)
        page.wait_for_function("([c, img]) => c.toDataURL() !== img", arg=[canvas.element_handle(), blank])
        drawing = canvas.evaluate("c => c.toDataURL()")
        for _ in range(60):
            if list((temp / "recovery").glob("*.pxp.bak")):
                break
            page.wait_for_timeout(100)
        assert len(list((temp / "recovery").glob("*.pxp.bak"))) == 1
        page.wait_for_function("""() => {
            const tabs = JSON.parse(localStorage.getItem("pixelpen.recovery.workspace.v1") || "[]");
            return tabs.length === 2 && tabs[1].active && tabs[0].frame === 1;
        }""")
        # Give WebView2 time to flush the session, then skip the editor's close handler.
        page.wait_for_timeout(800)
        child.terminate()
        child.wait(timeout=6)

    with editor_session(pw, exe, temp) as (page, child, _):
        expect(page.locator(".recovery-project")).to_have_count(2)
        page.get_by_role("button", name="恢复所选").click()
        expect(page.locator(".doc-tab")).to_have_count(2)
        expect(page.locator(".doc-tab.current .doc-dirty")).to_have_count(1)
        page.wait_for_function("([c, img]) => c.toDataURL() === img",
                               arg=[page.locator(CANVAS).element_handle(), drawing])
        page.locator(".doc-name", has_text="saved.pxp").click()
        expect(page.locator(".pp-timeline-frame[aria-current=true] .pp-timeline-pick")).to_have_attribute(
            "aria-label", "第 2 帧")
        assert page.locator(CANVAS).bounding_box()["width"] == 48
        page.locator(".win-close").click(no_wait_after=True)
        page.get_by_role("button", name="放弃更改").click(no_wait_after=True)
        assert child.wait(timeout=6) == 0

    with editor_session(pw, exe, temp) as (page, child, _):
        page.wait_for_timeout(500)
        expect(page.locator("dialog[open]")).to_have_count(0)
        assert not list((temp / "recovery").glob("*.pxp.bak*"))
        page.locator(".win-close").click(no_wait_after=True)
        assert child.wait(timeout=6) == 0
    print("PASS forced exit, exact drawing, active tab, frame, zoom and normal exit")


def run(exe):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw:
        for interval in (0, 1):
            with tempfile.TemporaryDirectory(prefix="session-", dir=root, ignore_cleanup_errors=True) as folder:
                temp = Path(folder).resolve()
                assert temp.parent == root
                (temp / "settings.json").write_text(json.dumps(dict(
                    locale="zh-CN", onboardingCompleted=True, autoCheckUpdates=False, recoveryIntervalSec=interval)))
                if interval:
                    check_recovery(pw, exe, temp)
                else:
                    with editor_session(pw, exe, temp) as (page, child, _):
                        check_last_tab(page)
                        page.locator(".win-close").click(no_wait_after=True)
                        assert child.wait(timeout=6) == 0
                    print("PASS last tab, cancel, undo, redo, discard and create")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
