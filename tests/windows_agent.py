"""Run python tests/windows_agent.py path/to/PixelPen.exe with Playwright and Pillow."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from PIL import Image
from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def agent_client(exe, temp):
    env = dict(os.environ, PIXELPEN_LIVE_SESSION_FILE=str(temp / "session.json"))

    def run(*args, data=None, success=True):
        process = subprocess.run([str(exe), *args], env=env, capture_output=True, timeout=24,
                                 input=json.dumps(data).encode() if data is not None else b"",
                                 creationflags=subprocess.CREATE_NO_WINDOW)
        assert (process.returncode == 0) == success, (args, process.stdout, process.stderr)
        return json.loads(process.stdout)

    def call(name, args=None, error=None):
        result = run("--mcp", data=dict(jsonrpc="2.0", id=1, method="tools/call",
                                        params=dict(name="pixelpen_" + name, arguments=args or {})))["result"]
        content = result["content"]
        reply = json.loads(content[0]["text"])
        assert result["isError"] == bool(error), (name, reply)
        if error:
            assert error in reply["error"], reply
        if len(content) == 2:
            assert content[1]["mimeType"] == "image/png"
            reply["image"] = Image.open(BytesIO(base64.b64decode(content[1]["data"])))
        return reply

    return env, run, call


def check_live(pw, exe, temp, screenshots):
    env, run, call = agent_client(exe, temp)
    skill = call("art_guide")
    assert skill["topic"] == "overview"
    plugin = Path(__file__).resolve().parents[1] / "plugins" / "agent-skill"
    for name, source in [("overview", "SKILL.md"), ("character", "references/character-refinement.md"),
                         ("style", "references/style-costume.md"), ("light", "references/form-light.md"),
                         ("motion", "references/motion.md"), ("materials", "references/materials.md")]:
        doc = call("art_guide", dict(topic=name))
        assert doc["guide"].replace("\r\n", "\n") == (plugin / source).read_text(encoding="utf-8")
    call("art_guide", dict(topic="unknown"), "Unknown art topic")
    print("PASS standalone workshop, character, style, light, motion and prop guides available without an editor", flush=True)

    project = temp / "agent demo.pxp"
    run("--cli", "new", project, "--width", "32", "--height", "32", "--frames", "2",
        "--layers", "line,base")
    original = project.read_bytes()
    region = dict(x=5, y=6, w=3, h=1, frame=0, layer="layer-1")
    ops = [dict(op="drawGrid", x=5, y=6, frame=0, layer="layer-1",
                rows=["ab."], legend={"a": "#0099ff", "b": "#ff660080"}),
           dict(op="drawRect", x=6, y=7, w=3, h=2, color="#00cc55", frame=0, layer="layer-1")]
    preview = dict(ops=ops, frame=0, checker="none", scale=1)
    expected = call("render_preview", dict(path=str(project), **preview))
    assert expected["report"]["dryRun"] and expected["image"].getpixel((5, 6)) == (0, 153, 255, 255)
    assert call("inspect", dict(path=str(project), region=region))["region"]["rows"] == ["..."]
    run("--cli", "render-preview", project, "--ops", "-", "--out", temp / "offline.png", data=ops)
    assert run("--cli", "inspect", project, "--region", json.dumps(region))["region"]["rows"] == ["..."]
    for view, pixel in [("grayscale", (128, 128, 128, 255)), ("silhouette", (0, 0, 0, 255))]:
        proof = call("render_preview", dict(path=str(project), view=view, **preview))
        assert proof["view"] == view and proof["image"].getpixel((5, 6)) == pixel
        assert proof["image"].getpixel((6, 6))[3] == 128
        assert proof["image"].getpixel((7, 6)) == (0, 0, 0, 0)
        assert proof["report"] == expected["report"]
        png = temp / (view + ".png")
        run("--cli", "render-preview", project, "--ops", "-", "--view", view, "--checker", "none",
            "--scale", "1", "--out", png, data=ops)
        with Image.open(png) as rendered:
            assert rendered.tobytes() == proof["image"].tobytes()
    call("render_preview", dict(path=str(project), view="unknown"), "unknown variant")
    assert project.read_bytes() == original
    print("PASS offline MCP + CLI candidate preview and exact inspection", flush=True)

    (temp / "settings.json").write_text(json.dumps(dict(
        locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
    with editor_session(pw, exe, temp, project) as (page, _, _):
        page.set_default_timeout(6000)
        for _ in range(30):
            session = run("--cli", "live-status")["session"]
            if any(t["path"] == str(project) for t in session["tabs"]):
                break
            time.sleep(.1)
        tab = next(t for t in session["tabs"] if t["path"] == str(project))
        assert tab["tabTitle"] == project.name
        assert tab["activeLayerId"] == "layer-1" and tab["id"] == session["activeTabId"]
        target = dict(tabId=tab["id"], expectedRevision=tab["revision"])
        spec = dict(**target, ops=ops)
        assert not session["readOnly"]
        initial = call("live_inspect", dict(**target, region=region, deep=True))
        assert initial["project"]["region"]["rows"] == ["..."]
        assert len(initial["project"]["frameDiagnostics"]) == 2
        assert call("live_inspect", dict(path=project.as_posix().upper()))["tabId"] == tab["id"]
        call("live_inspect", dict(**target, path="wrong.pxp"), "TARGET_MISMATCH")
        call("live_inspect", dict(**target, region=dict(region, x=32)), "region")
        call("live_apply_ops", dict(ops=ops, expectedRevision=0), "tabId")
        call("live_apply_ops", dict(**target, ops=ops + [dict(op="removeFrame", frame=12)]), "Op #2")
        assert not call("live_apply_ops", dict(**spec, dryRun=True))["changed"]
        candidate = call("live_preview", dict(**target, **preview))
        assert candidate["image"].tobytes() == expected["image"].tobytes()
        assert candidate["report"]["dryRun"]
        diff = [dict(frame=0, changedPixels=8, bbox=dict(x=5, y=6, w=4, h=3))]
        assert candidate["report"]["visualDiff"] == expected["report"]["visualDiff"] == diff
        sheet = call("live_preview", dict(**spec, contactSheet=True, grid=True))
        assert sheet["report"]["visualDiff"] == diff + [dict(frame=1, changedPixels=0, bbox=None)]
        assert call("live_inspect", dict(**target, region=region))["project"]["region"]["rows"] == ["..."]
        print("PASS live targeting, validation, rollback, deep inspect, dry-run, simulated PNG", flush=True)

        edit = call("live_apply_ops", dict(**spec, label="测试批量绘制"))
        assert edit["changed"] and edit["previousRevision"] == tab["revision"]
        assert edit["revision"] == tab["revision"] + 1
        call("live_apply_ops", spec, "REVISION_CONFLICT")
        after = run("--cli", "live-inspect", "--request", "-", data=dict(region=region))
        grid = after["project"]["region"]
        assert after["revision"] == edit["revision"] and grid["rows"] == ["01."]
        assert grid["legend"] == {"0": "#0099ff", "1": "#ff660080", ".": "#00000000"}
        run("--cli", "live-preview", "--request", "-", "--out", temp / "live.png",
            data=dict(frame=0, scale=1, checker="none"))
        assert Image.open(temp / "live.png").tobytes() == expected["image"].tobytes()
        assert project.read_bytes() == original
        page.keyboard.press("Control+z")
        undone = call("live_inspect", dict(region=region))
        assert undone["revision"] > edit["revision"] and undone["project"]["region"]["rows"] == ["..."]
        assert call("live_preview", dict(checker="none", scale=1))["image"].getbbox() is None
        print("PASS GUI acknowledgement, conflict, unsaved RGBA and one-step undo", flush=True)

        page.locator(".titlebar-nav").get_by_text("帮助", exact=True).click()
        page.get_by_text("AI Agent 与 MCP 连接中心…", exact=True).click()
        hub = page.locator(".pp-agent-dialog")
        toggle = hub.get_by_role("switch")
        expect(toggle).to_be_visible()
        expect(hub.get_by_text("复制画布上下文")).to_be_visible()
        expect(hub.locator(".pp-agent-target[title]")).to_contain_text(tab["tabTitle"])
        expect(hub.locator(".pp-agent-code").first).to_contain_text("[mcp_servers.pixelpen]")
        if screenshots:
            page.wait_for_timeout(350)
            page.screenshot(path=screenshots / "hub.png")
        page.set_viewport_size({"width": 500, "height": 480})
        hub.get_by_role("radio", name="CLI", exact=True).click()
        expect(hub.locator(".pp-agent-code").first).to_contain_text("live-inspect")
        expect(hub.get_by_role("button", name="完成")).to_be_in_viewport(ratio=1)
        assert hub.evaluate("el => el.scrollWidth <= el.clientWidth")
        page.set_viewport_size({"width": 1320, "height": 807})
        toggle.click()
        expect(toggle).to_have_attribute("aria-checked", "true")
        expect(hub.get_by_role("button", name="在新标签试画")).to_be_disabled()
        page.keyboard.press("Escape")
        assert call("live_status")["session"]["readOnly"]
        guarded = dict(spec, expectedRevision=undone["revision"])
        call("live_apply_ops", guarded, "READ_ONLY")
        assert call("live_preview", guarded)["report"]["dryRun"]
        assert not call("live_apply_ops", dict(**guarded, dryRun=True))["changed"]
        page.locator(".titlebar-nav").get_by_text("帮助", exact=True).click()
        page.get_by_text("AI Agent 与 MCP 连接中心…", exact=True).click()
        toggle.click()
        page.keyboard.press("Escape")

        def race(_):
            return subprocess.run([str(exe), "--cli", "live-apply-ops", "--request", "-"],
                                  env=env, input=json.dumps(guarded).encode(), capture_output=True,
                                  timeout=24, creationflags=subprocess.CREATE_NO_WINDOW)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(race, range(2)))
        assert sorted(r.returncode for r in results) == [0, 1], [r.stdout for r in results]
        assert any(b"REVISION_CONFLICT" in r.stdout for r in results)
        assert project.read_bytes() == original
        print("PASS session read-only toggle and concurrent guarded CLI updates", flush=True)
        page.keyboard.press("Control+n")
        name = page.get_by_label("工程名称", exact=True)
        name.fill("新建草稿")
        name.press("Enter")
        expect(page.locator(".doc-tab.current")).to_contain_text("新建草稿")
        draft = call("live_inspect")
        assert draft["project"]["path"] is None and draft["tabId"] != tab["id"]
        focused = dict(tabId=draft["tabId"], expectedRevision=draft["revision"])
        paint = dict(op="setPixels", pixels=[dict(x=0, y=0, color="#55bbdd")])
        result = call("live_apply_ops", dict(**focused, ops=[paint]))
        assert result["changed"]
        other = call("live_inspect", dict(tabId=tab["id"], region=region))
        assert other["project"]["region"] == grid
        expect(page.locator(".doc-tab.current")).to_contain_text("新建草稿")
        assert project.read_bytes() == original
        print("PASS untitled document, background tab isolation and compact hub", flush=True)
        check_drawing(page, call, tab, draft["tabId"], screenshots)
        check_streams(page, exe, env, call, tab, screenshots)
        assert project.read_bytes() == original


def check_drawing(page, call, tab, other_id, screenshots):
    """An assigned job survives focus changes, and only the destination acquires history."""
    canvas = page.locator(".sprite-board .board-content canvas[role=img]")
    a = page.get_by_role("tab", name="agent demo")
    b = page.get_by_role("tab", name="新建草稿")
    signal = a.locator("[role=progressbar]")
    a.click(button="right")
    page.get_by_text("指定为 Agent 作画标签", exact=True).click()
    expect(b).to_have_attribute("aria-selected", "true")
    expect(a.locator(".doc-pin")).to_be_visible()
    state = call("live_status")["session"]
    assert state["activeTabId"] == other_id and state["agentTabId"] == tab["id"]
    source = call("live_inspect")
    assert source["tabId"] == tab["id"]
    demo = json.loads((Path(__file__).parents[1] / "examples/live-drawing.json").read_text(encoding="utf-8"))
    demo["durationMs"] = 6500
    expected = call("live_preview", dict(ops=demo["ops"], checker="none", scale=1))["image"]

    def count():
        return canvas.evaluate("""el => {
          let bytes = el.getContext('2d').getImageData(0,0,el.width,el.height).data;
          let total = 0;
          for (let i=3; i<bytes.length; i+=4) if (bytes[i]) total++;
          return total;
        }""")

    def shot(name):
        if screenshots:
            page.screenshot(path=screenshots / (name + ".png"))

    with ThreadPoolExecutor(max_workers=2) as pool:
        # No tab ID on this request. The pinned target is in the background.
        task = pool.submit(call, "live_apply_ops", demo)
        expect(signal).to_be_visible()
        expect(b).to_have_attribute("aria-selected", "true")
        status = call("live_status")["session"]
        job = next(t for t in status["tabs"] if t["id"] == tab["id"])["drawing"]
        assert job["label"] == demo["label"] and job["durationMs"] == 6500
        a.click()
        expect(page.locator(".agent-tip")).to_be_visible()
        start = count()
        page.wait_for_timeout(480)
        assert start < count(), "The canvas should show intermediate, progressive pixels"
        first = int(signal.get_attribute("aria-valuenow"))
        # Reassigning the next request must not redirect an already running one.
        b.click(button="right")
        page.get_by_text("指定为 Agent 作画标签", exact=True).click()
        expect(b.locator(".doc-pin")).to_be_visible()
        expect(signal).to_be_visible()
        assert call("live_status")["session"]["agentTabId"] == other_id
        a.click(button="right")
        page.get_by_text("指定为 Agent 作画标签", exact=True).click()
        b.click()
        expect(b).to_have_attribute("aria-selected", "true")
        expect(page.locator(".agent-tip")).to_have_count(0)
        before = count()
        box = canvas.bounding_box()
        page.mouse.move(box["x"] + box["width"] * .3, box["y"] + box["height"] * .4)
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] * .65, box["y"] + box["height"] * .6, steps=12)
        page.mouse.up()
        page.wait_for_timeout(300)
        second = count()
        assert second > before
        assert int(signal.get_attribute("aria-valuenow")) > first
        shot("background")
        a.click()
        expect(page.locator(".agent-tip")).to_be_visible()
        assert count() > start
        page.wait_for_function("""() => +document.querySelector('.doc-agent[role=progressbar]')?.getAttribute('aria-valuenow') >= 71""")
        shot("drawing")
        b.click()
        result = task.result(timeout=10)
        assert result["tabId"] == tab["id"] and result["playback"] == "completed"
        assert result["revision"] == source["revision"] + 1
        expect(b).to_have_attribute("aria-selected", "true")
        expect(a).to_contain_text("已画好")
        assert count() == second
        assert call("live_preview", dict(scale=1, checker="none"))["image"].tobytes() == expected.tobytes()
        a.click()
        expect(a).not_to_contain_text("已画好")
        page.wait_for_timeout(240)
        shot("finished")
        page.keyboard.press("Control+z")
        page.wait_for_timeout(200)
        assert count() == 8
        print("PASS pin, live pixels, manual edits on a second tab, background completion and single undo", flush=True)

        target = dict(tabId=tab["id"], expectedRevision=call("live_inspect")["revision"])
        other = call("live_inspect", dict(tabId=other_id))
        other_target = dict(tabId=other_id, expectedRevision=other["revision"])
        one = pool.submit(call, "live_apply_ops", dict(**target, **demo), "CANCELLED")
        two = pool.submit(call, "live_apply_ops", dict(**other_target, **demo))
        expect(page.locator(".doc-agent[role=progressbar]")).to_have_count(2)
        page.get_by_role("button", name="取消本次作画，保留原图").click()
        one.result(timeout=4)
        assert call("live_inspect", target)["revision"] == target["expectedRevision"]
        assert count() == 8
        b.click(button="right")
        page.get_by_text("立即完成作画", exact=True).click()
        assert two.result(timeout=4)["playback"] == "skipped"
        expect(a).to_have_attribute("aria-selected", "true")
        assert count() == 8
        call("live_apply_ops", dict(**target, ops=demo["ops"], durationMs=12001), "durationMs")
        instant = call("live_apply_ops", dict(**target, ops=demo["ops"], durationMs=0))
        assert instant["playback"] == "instant"
        expect(signal).to_have_count(0)
        print("PASS simultaneous tab jobs, cancel, skip, limits and instant mode", flush=True)

    # The built-in example must always target a new draft, even with a different assigned tab.
    page.locator(".titlebar-nav").get_by_text("帮助", exact=True).click()
    page.get_by_text("AI Agent 与 MCP 连接中心…", exact=True).click()
    hub = page.locator(".pp-agent-dialog")
    hub.get_by_role("radio", name="0.5×", exact=True).click()
    hub.get_by_role("button", name="在新标签试画").click()
    trial = page.get_by_role("tab", name="星糖药水")
    expect(trial.locator("[data-stream-count]")).to_be_visible()
    session = call("live_status")["session"]
    assert session["agentTabId"] == tab["id"] and session["activeTabId"] not in [tab["id"], other_id]
    page.wait_for_function("""() => {
      const pixels = sel => {
        const el = document.querySelector(sel);
        return el.getContext('2d').getImageData(0,0,el.width,el.height).data;
      };
      const a = pixels('.sprite-board .board-content canvas[role=img]');
      const b = pixels('.live-preview canvas');
      return a.some(x => x) && a.length === b.length && a.every((v,i) => v === b[i]);
    }""", timeout=3500)
    page.keyboard.press("Escape")
    expect(trial.locator("[data-stream-count]")).to_have_count(0)
    page.wait_for_timeout(160)
    assert count() == 0 and call("live_inspect")["revision"] == instant["revision"]
    print("PASS isolated demo tab, synchronized preview, preserved pin and Escape cancellation", flush=True)
    with ThreadPoolExecutor(max_workers=1) as pool:
        manual = pool.submit(call, "live_apply_ops", dict(**demo, tabId=session["activeTabId"]), "CANCELLED")
        expect(trial.locator("[role=progressbar]")).to_be_visible()
        box = canvas.bounding_box()
        page.mouse.click(box["x"] + box["width"] * .25, box["y"] + box["height"] * .25)
        manual.result(timeout=4)
        page.wait_for_timeout(180)
        assert count() == 1
        page.keyboard.press("Control+z")
        page.wait_for_timeout(180)
        assert count() == 0
    print("PASS drawing on the same tab takes over safely and preserves the manual stroke", flush=True)


def check_streams(page, exe, env, call, tab, screenshots):
    """Hold the producer open after one instruction. No later JSON or EOF exists yet."""
    canvas = page.locator(".sprite-board .board-content canvas[role=img]")
    trial = page.get_by_role("tab", name="星糖药水")
    a = page.get_by_role("tab", name="agent demo")
    badge = trial.locator("[data-stream-count]")
    status = call("live_status")["session"]
    tid = status["activeTabId"]
    assert tid != tab["id"] and status["agentTabId"] == tab["id"]
    old = call("live_inspect", dict(tabId=tid))["revision"]
    target = dict(tabId=tid, expectedRevision=old)
    region = dict(x=1, y=1, w=2, h=1)
    recovery = Path(env["PIXELPEN_LIVE_SESSION_FILE"]).parent / "recovery"
    red = dict(op="setPixels", pixels=[dict(x=1, y=1, color="#aa1122")])
    blue = dict(op="setPixels", pixels=[dict(x=2, y=1, color="#1144bb")])

    def stream(action, args, error=None):
        return call("live_stream", dict(action=action, **args), error)

    def visible(x, color):
        page.wait_for_function("""([x,color])=>['.sprite-board .board-content canvas[role=img]','.live-preview canvas']
            .every(q=>Array.from(document.querySelector(q).getContext('2d').getImageData(x,1,1,1).data).join()==color)""",
            arg=[x, color], timeout=2400)

    def pipe():
        return subprocess.Popen([str(exe),"--cli","live-stream","--tab-id",tid,"--expected-revision",str(old)],
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW)

    # No closing array, newline or comma. Verify the first instruction is already visible.
    with pipe() as child:
        try:
            child.stdin.write(b'[{"op":"setPi')
            child.stdin.flush()
            expect(badge).to_have_attribute("data-stream-count", "0")
            visible(1, "0,0,0,0")
            start = time.monotonic()
            child.stdin.write(b'xels","pixels":[{"x":1,"y":1,"color":"#aa1122"}]}')
            child.stdin.flush()
            visible(1, "170,17,34,255")
            print("PASS first instruction before comma/next token, canvas + preview in %.0f ms" % ((time.monotonic()-start)*1000), flush=True)
            expect(badge).to_have_attribute("data-stream-count", "1")
            page.wait_for_timeout(520)
            assert child.poll() is None
            visible(2, "0,0,0,0")
            assert call("live_inspect", dict(**target, region=region))["project"]["region"]["rows"] == [".."]
            a.click()
            child.stdin.write(b',' + json.dumps(blue).encode())
            child.stdin.flush()
            expect(badge).to_have_attribute("data-stream-count", "2")
            expect(a).to_have_attribute("aria-selected","true")
            job = next(t for t in call("live_status")["session"]["tabs"] if t["id"] == tid)["drawing"]
            assert job["mode"] == "stream" and job["opCount"] == job["savedOpCount"] == 2 and job["percent"] is None
            child.stdin.write(b']')
            child.stdin.flush()
            assert child.wait(timeout=5) == 0, child.stdout.read()
            reply = json.loads(child.stdout.read())
            assert reply["changed"] and reply["revision"] == old + 1 and reply["opCount"] == 2
            assert reply["autosave"] == {"kind": "recovery", "recoveryId": tid}
            assert (recovery / (tid + ".pxp.bak")).is_file()
            expect(a).to_have_attribute("aria-selected","true")
            expect(trial).to_contain_text("已画好")
        finally:
            if child.poll() is None:
                child.stdin.close()
                child.wait(timeout=5)
    trial.click()
    visible(1,"170,17,34,255")
    visible(2,"17,68,187,255")
    page.keyboard.press("Control+z")
    visible(1,"0,0,0,0")
    visible(2,"0,0,0,0")
    old = call("live_inspect", dict(tabId=tid))["revision"]
    target = dict(tabId=tid, expectedRevision=old)
    print("PASS live stdin, pinned tab isolation, background append, finish before EOF, one undo", flush=True)

    before_interruption = set(recovery.glob("agent-*.pxp.bak"))
    with pipe() as child:
        child.stdin.write(json.dumps(red).encode())
        child.stdin.flush()
        visible(1,"170,17,34,255")
        out, _ = child.communicate(b'\n{"op":"drawL', timeout=5)
        assert child.returncode == 1 and not json.loads(out)["ok"]
    expect(badge).to_have_count(0)
    visible(1,"0,0,0,0")
    assert call("live_inspect", target)["revision"] == old
    assert len(set(recovery.glob("agent-*.pxp.bak")) - before_interruption) == 1

    stream("begin", dict(tabId=tid, expectedRevision=old-1), "REVISION_CONFLICT")
    job = stream("begin", dict(**target, ops=[red], label="实时绘图测试"))
    ids = dict(tabId=tid, streamId=job["streamId"])
    assert job["nextSeq"] == 1 and job["opCount"] == 1 and job["artDirection"]
    for view, pixel in [("grayscale", (51, 51, 51, 255)), ("silhouette", (0, 0, 0, 255))]:
        draft = call("live_preview", dict(**ids, view=view, scale=1, checker="none"))
        assert draft["view"] == view and draft["image"].getpixel((1, 1)) == pixel
    dark = call("live_preview", dict(**ids, view="silhouette", scale=1, checker="dark"))
    assert dark["image"].getpixel((1, 1)) == (255, 255, 255, 255)
    print("PASS first-stroke art guidance and non-destructive grayscale / silhouette draft checks", flush=True)
    visible(1,"170,17,34,255")
    stream("begin", target, "BUSY")
    call("live_apply_ops", dict(**target, ops=[blue]), "BUSY")
    stream("append", dict(**ids, seq=2, ops=[blue]), "OUT_OF_ORDER")
    stream("append", dict(**ids, seq=1, ops=[dict(op="removeFrame",frame=0)]), "drawing operations")
    stream("append", dict(**ids, seq=1, ops=[blue,dict(op="setPixels",pixels=[dict(x=3,y=3,color="invalid")])]), "Op #1")
    stream("append", dict(tabId=tab["id"],streamId=ids["streamId"],seq=1,ops=[blue]), "CANCELLED")
    visible(2,"0,0,0,0")
    draft = call("live_inspect", dict(**ids, region=region, deep=True))["project"]
    assert draft["region"]["rows"] == ["0."]
    assert draft["frameDiagnostics"][0]["uniqueColors"] == 1
    assert call("live_inspect", dict(**target, deep=True))["project"]["frameDiagnostics"][0]["uniqueColors"] == 0
    assert call("live_preview", dict(**ids,scale=1,checker="none"))["image"].getpixel((1,1)) == (170,17,34,255)
    assert call("live_preview", dict(**target,scale=1,checker="none"))["image"].getbbox() is None
    ack = stream("append", dict(**ids,seq=1,ops=[blue]))
    assert ack["nextSeq"] == 2 and ack["opCount"] == 2 and "artDirection" not in ack
    assert call("live_inspect", dict(**ids, deep=True))["project"]["frameDiagnostics"][0]["uniqueColors"] == 2
    stream("append", dict(**ids,seq=1,ops=[blue]),"OUT_OF_ORDER")
    stream("finish",dict(**ids,seq=1),"OUT_OF_ORDER")
    visible(2,"17,68,187,255")
    ack = stream("finish",dict(**ids,seq=2))
    assert ack["revision"] == old+1 and ack["changed"]
    stream("finish",dict(**ids,seq=2),"CANCELLED")
    page.keyboard.press("Control+z")
    visible(1,"0,0,0,0")
    visible(2,"0,0,0,0")
    print("PASS interrupted stream recovery, MCP workflow, revision, sequence, tab ownership and draft reads", flush=True)

    job = stream("begin", dict(tabId=tid, ops=[red]))
    ids = dict(tabId=tid, streamId=job["streamId"])
    second = stream("begin", dict(ops=[blue]))
    assert second["tabId"] == tab["id"]
    expect(page.locator("[data-stream-count]")).to_have_count(2)
    agent_entry = page.locator(".agent-button")
    expect(agent_entry).to_have_attribute("aria-label", "Agent 正在 2 个标签作画")
    a.click()
    agent_entry.click()
    jobs = page.locator(".pp-agent-jobs button")
    expect(jobs).to_have_count(2)
    expect(page.locator(".doc-tab.current")).to_contain_text("agent demo")
    jobs.filter(has_text="星糖药水").click()
    expect(trial).to_have_attribute("aria-selected", "true")
    expect(page.locator(".pp-agent-dialog")).to_have_count(0)
    expect(page.locator("[data-stream-count]")).to_have_count(2)
    print("PASS Agent title count, live job list and explicit jump to background tab", flush=True)
    stream("cancel",dict(tabId=tab["id"],streamId=second["streamId"]))
    expect(page.locator("[data-stream-count]")).to_have_count(1)
    page.get_by_role("button", name="保留已画部分并结束").click()
    expect(badge).to_have_count(0)
    stream("append",dict(**ids,seq=1,ops=[blue]),"CANCELLED")
    visible(1,"170,17,34,255")
    visible(2,"0,0,0,0")
    page.keyboard.press("Control+z")
    visible(1,"0,0,0,0")
    print("PASS two active streams, cancel one, keep partial drawing on the other, ignore late packets", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    parser.add_argument("--screenshots", type=Path)
    args = parser.parse_args()
    with sync_playwright() as playwright, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        check_live(playwright, args.executable.resolve(strict=True), Path(folder), args.screenshots)
