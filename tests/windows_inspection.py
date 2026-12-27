"""Exercise samples, recent files, inspection and Agent review in isolated desktop profiles."""
import json
import sys
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session
from windows_agent import agent_client


def profile(root, name, recents=None):
    directory = root / name
    directory.mkdir()
    settings = dict(locale="zh-CN", onboardingCompleted=True, autoCheckUpdates=False,
                    recoveryIntervalSec=0, recentFiles=recents or [])
    (directory / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
    return directory


def menu(page, text):
    page.get_by_text("视图", exact=True).first.click()
    page.get_by_text(text, exact=True).click()


def samples(pw, exe, root):
    data = profile(root, "samples")
    _, _, call = agent_client(exe, data)
    with editor_session(pw, exe, data) as (page, _, _):
        page.set_default_timeout(7000)
        expect(page.locator(".sample-card")).to_have_count(3)
        page.locator(".sample-harbor").click()
        expect(page.locator(".doc-tab.current")).to_contain_text("潮汐灯塔")
        snapshot = call("live_inspect", dict(deep=True))
        assert not snapshot["project"].get("path")
        frames = snapshot["project"]["frameDiagnostics"]
        assert len(frames) == 8
        menu(page, "作品检查与用色分析…")
        check = page.locator("dialog.art-check")
        expect(check.locator(".ac-budget strong")).to_have_text(str(frames[0]["uniqueColors"]))
        check.get_by_label("参考上限", exact=True).fill("16")
        expect(check.locator(".ac-over")).to_contain_text(f"超出参考上限 {frames[0]['uniqueColors'] - 16} 色")
        check.get_by_role("radio", name="未用色").click()
        expect(check.locator(".ac-colors button:enabled")).to_have_count(0)
        check.get_by_role("radio", name="用色占比").click()
        check.get_by_text("剪影", exact=True).click()
        check.get_by_text("灰度", exact=True).click()
        check.get_by_label("检查缩放").select_option("1")
        assert check.locator("canvas").bounding_box()["width"] == 160
        check.get_by_role("button", name="下一帧", exact=True).click()
        expect(check.locator(".ac-budget strong")).to_have_text(str(frames[1]["uniqueColors"]))
        check.locator(".ac-colors button").first.click()
        check.get_by_label("下一个像素").click()
        expect(check.locator(".ac-marker")).to_be_visible()
        check.get_by_text("在画布中定位", exact=True).click()
        expect(check).to_have_count(0)
        end = call("live_inspect")
        assert snapshot["revision"] == end["revision"]
    print("PASS sample copy and non-destructive preview matched MCP diagnostics", flush=True)


def potion(pw, exe, root):
    data = profile(root, "potion")
    _, _, call = agent_client(exe, data)
    original = Path(__file__).parents[1] / "src-tauri/assets/potion.pxp"
    image = dict(checker="none", scale=1)
    expected = call("render_preview", dict(path=str(original), **image))["image"]
    with editor_session(pw, exe, data) as (page, _, _):
        page.locator(".sample-potion").click()
        tab = page.get_by_role("tab", name="星糖药水")
        expect(tab.locator("[data-stream-count]")).to_be_visible()
        expect(tab.locator("[data-stream-count]")).to_have_count(0, timeout=20000)
        assert call("live_preview", image)["image"].tobytes() == expected.tobytes()
        menu(page, "Agent 作画前后对比…")
        expect(page.locator(".pp-vdiff-stat")).to_contain_text("变更 366 px")
        page.keyboard.press("Escape")
        page.keyboard.press("Control+z")
        assert call("live_preview", image)["image"].getbbox() is None
    print("PASS gallery drawing matches downloadable PXP, one undo removes the entire demo", flush=True)


def recent(pw, exe, root):
    paths = [str(root / f"project-{n}.pxp") for n in range(11)]
    files = [dict(path=name, openedAtMs=200-i) for i, name in enumerate(paths + [paths[0].upper()])]
    data = profile(root, "recent", files)
    with editor_session(pw, exe, data) as (page, _, _):
        page.set_default_timeout(6000)
        items = page.locator(".project-home-recent-item")
        expect(items).to_have_count(6)
        page.get_by_text("查看全部 11 个项目").click()
        expect(items).to_have_count(11)
        items.nth(3).click(button="right")
        page.get_by_text("固定到顶部", exact=True).click()
        expect(items.first).to_contain_text("project-3.pxp")
        page.locator(".recent-actions").nth(1).click()
        page.get_by_text("从最近项目移除", exact=True).click()
        expect(items).to_have_count(10)
        page.get_by_text("示例工程", exact=True).click()
        page.locator(".sample-fox").click()
        expect(page.locator(".doc-tab.current")).to_contain_text("林间邮差")
        page.wait_for_timeout(300)
        saved = json.loads((data / "settings.json").read_text(encoding="utf-8"))["recentFiles"]
        assert saved[0]["pinned"] and len(saved) == 10
    print("PASS native recent list, deduplication, persistence, pin/remove and sample switch", flush=True)


def compare(pw, exe, root):
    data = profile(root, "agent")
    _, run, call = agent_client(exe, data)
    path = data / "changes.pxp"
    run("--cli", "new", path, "--width", "32", "--height", "24", "--frames", "2")
    with editor_session(pw, exe, data, path) as (page, _, _):
        page.set_default_timeout(6000)
        expect(page.locator(".doc-tab.current")).to_contain_text(path.name)
        base = call("live_inspect")
        ack = call("live_stream", dict(action="begin", tabId=base["tabId"], expectedRevision=base["revision"]))
        for frame in range(2):
            operation = dict(op="drawRect", frame=frame, x=4, y=6, w=frame+1, h=1, color="#cc457a")
            ack = call("live_stream", dict(action="append", tabId=ack["tabId"], streamId=ack["streamId"],
                                           seq=ack["nextSeq"], ops=[operation]))
        done = call("live_stream", dict(action="finish", tabId=ack["tabId"], streamId=ack["streamId"], seq=ack["nextSeq"]))
        assert done["autosave"]["kind"] == "project", done
        page.keyboard.press("Control+s")
        menu(page, "Agent 作画前后对比…")
        panel = page.locator(".pp-vdiff-card")
        expect(panel.locator(".pp-vdiff-stat")).to_contain_text("变更 1 px")
        panel.get_by_label("下一帧", exact=True).click()
        expect(panel.locator(".pp-vdiff-stat")).to_contain_text("变更 2 px")
        panel.get_by_text("像素差分", exact=True).click()
        panel.get_by_text("叠印混合", exact=True).click()
        page.keyboard.press("Escape")
        expect(panel).to_have_count(0)
        assert call("live_inspect")["revision"] == done["revision"]
        # Only the second frame is edited by the next request. The old comparison must be replaced.
        call("live_apply_ops", dict(tabId=base["tabId"], expectedRevision=done["revision"], durationMs=0,
                                    ops=[dict(op="drawRect", frame=1, x=8, y=8, w=3, h=1, color="#ff0000")]))
        menu(page, "Agent 作画前后对比…")
        expect(panel.locator(".pp-vdiff-stat")).to_contain_text("变更 3 px")
        expect(panel.get_by_label("选择对比帧")).to_have_value("1")
        panel.get_by_label("上一帧", exact=True).click()
        expect(panel.locator(".pp-vdiff-stat")).to_contain_text("像素完全一致")
    print("PASS two-frame Agent comparison after autosave and manual save", flush=True)


if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve(strict=True)
    with sync_playwright() as browser, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
        for case in (samples, recent, compare, potion):
            case(browser, binary, Path(directory))
