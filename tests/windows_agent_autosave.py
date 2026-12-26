"""Exercise the packaged Windows editor, including recovery without a graceful shutdown."""
import argparse
import json
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from benchmarks.windows_frame_bench import editor_session
from windows_agent import agent_client


def test_saves(pw, exe, tmp):
    _, run, call = agent_client(exe, tmp)
    (tmp / "settings.json").write_text(json.dumps(dict(
        locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
    project = tmp / "test.pxp"
    run("--cli", "new", project, "--width", "64", "--height", "64", "--frames", "3", "--layers", "a,b")
    original = project.read_bytes()
    folder = tmp / "recovery"
    region = dict(x=1, y=1, w=2, h=1, frame=2, layer="layer-2")
    red = dict(op="setPixels", frame=2, layer="layer-2", pixels=[dict(x=1, y=1, color="#ff0000")])
    blue = dict(op="setPixels", frame=2, layer="layer-2", pixels=[dict(x=2, y=1, color="#0000ff")])

    def isolated_profile(label):
        profile = tmp / label
        profile.mkdir()
        shutil.copyfile(tmp / "settings.json", profile / "settings.json")
        return profile, profile / "recovery", agent_client(exe, profile)[2]

    def disk_rows(file):
        # Read a copy as a native project, independently of the running editor and stream.
        probe = tmp / "probe.pxp"
        shutil.copyfile(file, probe)
        return call("inspect", dict(path=str(probe), region=region))["region"]["rows"]

    def checkpoint(ack):
        return folder / (ack["autosave"]["recoveryId"] + ".pxp.bak")

    def start(page, ops=None):
        expect(page.locator(".doc-tab.current")).to_contain_text(project.name)
        base = call("live_inspect")
        assert base["project"]["path"] == str(project)
        return call("live_stream", dict(action="begin", tabId=base["tabId"],
                                        expectedRevision=base["revision"], ops=ops or []))

    def step(prev, action, ops=None, error=None):
        args = dict(tabId=prev["tabId"], streamId=prev["streamId"], action=action)
        if action != "cancel":
            args["seq"] = prev["nextSeq"]
        if ops:
            args["ops"] = ops
        return call("live_stream", args, error)

    with editor_session(pw, exe, tmp, project) as (page, _, _):
        ack = start(page)
        assert ack["autosave"]["kind"] == "none" and not list(folder.glob("agent-*"))
        if folder.exists():
            folder.rmdir()  # This profile is new and has no snapshots.
        folder.write_bytes(b"block the first snapshot")
        try:
            step(ack, "append", [red], "DRAFT_SAVE_FAILED")
            expect(page.locator("[data-stream-count]")).to_have_attribute("data-stream-count", "0")
        finally:
            folder.unlink()
        first = step(ack, "append", [red])
        assert first["autosave"]["kind"] == "draft" and disk_rows(checkpoint(first)) == ["0."]
        expect(page.locator(".status-label")).to_have_text("已暂存")
        step(first, "append", [dict(red, frame=99)], "Op #0")
        assert disk_rows(checkpoint(first)) == ["0."]
        second = step(first, "append", [blue])
        assert checkpoint(first) == checkpoint(second)
        assert disk_rows(checkpoint(second)) == ["01"] and project.read_bytes() == original
        assert step(second, "cancel")["autosave"]["kind"] == "discarded"
        assert not list(folder.glob("agent-*")) and project.read_bytes() == original
        print("PASS disk-before-ack, step rejection, isolated draft, explicit cancel", flush=True)

        first = start(page, [red])
        assert disk_rows(checkpoint(first)) == ["0."]
        # Substitute only the native save picker. Leave the dialog open while the
        # next step arrives. The actual project writer and all stream I/O run.
        copy = tmp / "progress.pxp"
        page.evaluate("""() => {
            const fetch = window.fetch;
            window.fetch = (url, init) => {
                if (!decodeURIComponent(String(url)).endsWith('plugin:dialog|save')) return fetch(url, init);
                window.fetch = fetch;
                return new Promise(resolve => {
                    window.pickProgressPath = path => resolve(new Response(JSON.stringify(path),
                        {headers: {'Tauri-Response': 'ok', 'Content-Type': 'application/json'}}));
                });
            };
        }""")
        page.keyboard.press("Control+s")
        page.wait_for_function("typeof window.pickProgressPath === 'function'", timeout=3000)
        second = step(first, "append", [blue])
        page.evaluate("path => window.pickProgressPath(path)", str(copy))
        for _ in range(100):
            if copy.exists():
                break
            page.wait_for_timeout(30)
        assert disk_rows(copy) == ["0."] and disk_rows(checkpoint(second)) == ["01"]
        assert project.read_bytes() == original
        print("PASS Ctrl+S saves the visible checkpoint while later strokes keep arriving", flush=True)
        done = step(second, "finish")
        assert done["autosave"] == {"kind": "project"}, done
        assert disk_rows(project) == ["01"] and not list(folder.glob("agent-*"))
        expect(page.locator(".doc-tab.current .doc-dirty")).to_have_count(0)
        saved = project.read_bytes()
        page.keyboard.press("Control+z")
        expect(page.locator(".doc-tab.current .doc-dirty")).to_have_count(1)
        assert call("live_inspect", dict(region=region))["project"]["region"]["rows"] == [".."]
        done = step(start(page, [blue]), "finish")
        assert done["autosave"]["kind"] == "recovery" and disk_rows(checkpoint(done)) == [".0"]
        assert project.read_bytes() == saved and not list(folder.glob("agent-*"))
        expect(page.locator(".status-label")).to_have_text("已暂存")
        print("PASS clean finish, one undo, dirty project kept separate", flush=True)

    # Isolate this restart from the intentional unsaved edit above.
    profile, folder, call = isolated_profile("restart")
    project.write_bytes(original)
    with editor_session(pw, exe, profile, project) as (page, child, _):
        first = start(page, [red])
        second = step(first, "append", [blue])
        child.terminate()
        child.wait(timeout=6)
    assert disk_rows(checkpoint(second)) == ["01"] and project.read_bytes() == original
    with editor_session(pw, exe, profile) as (page, _, _):
        expect(page.locator(".recovery-project")).to_have_count(1)
        expect(page.locator(".recovery-project")).to_contain_text("Agent 作画草稿")
        page.get_by_role("button", name="恢复所选").click()
        expect(page.locator(".doc-tab.current .doc-dirty")).to_have_count(1)
        doc = call("live_inspect", dict(region=region))["project"]
        assert doc["path"] is None and doc["region"]["rows"] == ["01"]
        assert len(doc["layers"]) == 2 and len(doc["frames"]) == 3
        assert project.read_bytes() == original
    print("PASS forced termination after append, restart and layered recovery with regular autosave off", flush=True)

    profile, folder, call = isolated_profile("conflict")
    with editor_session(pw, exe, profile, project) as (page, _, _):
        first = start(page, [red])
        project.write_bytes(saved)
        done = step(first, "finish")
        assert project.read_bytes() == saved
        assert done["autosave"]["kind"] == "recovery" and disk_rows(checkpoint(done)) == ["0."]
        print("PASS no overwrite after external change", flush=True)

    profile, folder, call = isolated_profile("handoff")
    project.write_bytes(original)
    with editor_session(pw, exe, profile, project) as (page, _, _):
        first = start(page, [red])
        project.write_bytes(saved)
        blocked = folder / (first["tabId"] + ".pxp.bak")
        blocked.mkdir()
        done = step(first, "finish")
        blocked.rmdir()
        assert done["autosave"]["kind"] == "draft" and done["autosave"]["error"]
        assert checkpoint(done) == checkpoint(first) and disk_rows(checkpoint(done)) == ["0."]
        assert project.read_bytes() == saved
        page.keyboard.press("Control+Alt+r")
        page.get_by_role("button", name="待恢复").click(timeout=4000)
        expect(page.locator(".recovery-project")).to_have_count(1)
        page.get_by_role("button", name="恢复所选").click()
        expect(page.locator(".doc-tab.current")).to_contain_text("Agent 草稿")
        doc = call("live_inspect", dict(region=region))["project"]
        assert doc["path"] is None and doc["region"]["rows"] == ["0."]
        print("PASS failed handoff retains the Agent draft in pending recovery", flush=True)

    profile, folder, call = isolated_profile("expiry")
    project.write_bytes(original)
    with editor_session(pw, exe, profile, project) as (page, _, _):
        first = start(page, [blue])
        blocked = Path(str(checkpoint(first)) + ".2")
        blocked.mkdir()
        step(first, "cancel", error="DRAFT_CLEAR_FAILED")
        blocked.rmdir()
        assert disk_rows(checkpoint(first)) == [".0"] and project.read_bytes() == original
        expect(page.locator("[data-stream-count]")).to_have_count(0)
        print("PASS failed cleanup reports an error and preserves the last draft", flush=True)

        page.clock.install()
        first = start(page, [blue])
        page.clock.fast_forward(181000)
        expect(page.locator("[data-stream-count]")).to_have_count(0)
        expect(page.locator(".doc-tab.current .doc-dirty")).to_have_count(1)
        expect(page.locator(".status-hint")).to_contain_text("已保留进度")
        expect(page.locator(".status-label")).to_have_text("已暂存")
        assert project.read_bytes() == original
        assert disk_rows(folder / (first["tabId"] + ".pxp.bak")) == [".0"]
        page.keyboard.press("Control+z")
        expect(page.locator(".doc-tab.current .doc-dirty")).to_have_count(0)
        expect(page.locator(".status-label")).to_have_text("已保存")
        print("PASS idle expiry keeps partial work in the tab, recoverable and undoable", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    args = parser.parse_args()
    with sync_playwright() as playwright, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as root:
        test_saves(playwright, args.executable.resolve(strict=True), Path(root))
