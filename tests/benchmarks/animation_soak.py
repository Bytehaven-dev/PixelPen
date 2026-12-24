"""Headless endurance test for the production editor. Run npm run build first.

python tests/benchmarks/animation_soak.py test-results/soak.json --seconds 7200
Only files inside dist/ are served to a fresh browser context. No local server
or native project is opened. Memory numbers cover the page after GC and the
working set of the test browser process tree, not Tauri or the whole machine.
"""
import argparse
import json
import math
import time
from pathlib import Path
from urllib.parse import unquote, urlparse

import psutil
from playwright.sync_api import expect, sync_playwright


def run(seconds, destination):
    dist = Path("dist").resolve(strict=True)
    assert dist.parent == Path.cwd()
    errors = []
    result = {"completed": False, "targetSeconds": seconds, "errors": errors, "samples": []}

    def local(route):
        parsed = urlparse(route.request.url)
        resource = (dist / (unquote(parsed.path.lstrip("/")) or "index.html")).resolve()
        if parsed.hostname != "127.0.0.1" or dist not in resource.parents or not resource.is_file():
            return route.abort()
        if resource.suffix == ".js":
            return route.fulfill(path=resource, content_type="text/javascript")
        route.fulfill(path=resource)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 800}, reduced_motion="reduce")
            page.set_default_timeout(10000)
            page.route("**/*", local)
            page.add_init_script("""localStorage.setItem('pixelpen.settings', JSON.stringify({
                locale:'zh-CN', onboardingCompleted:true, autoCheckUpdates:false, recoveryIntervalSec:0
            }))""")
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("crash", lambda _: errors.append("Renderer crash"))
            page.goto("http://127.0.0.1/")
            page.locator(".pp-frame-ruler").wait_for()
            page.locator(".pp-splash").wait_for(state="detached")
            canvas = page.locator(".board-content canvas[role=img]")
            page.locator(".canvas-viewport").click()
            for _ in range(7):
                page.locator('button[data-tip="复制当前帧"]').click()
            expect(page.locator(".pp-frame-tick")).to_have_count(8)
            page.locator('button[data-tip="洋葱皮"]').click()
            cdp = page.context.new_cdp_session(page)
            cdp.send("Performance.enable")
            process = psutil.Process()
            start = time.monotonic()
            cycles = 0

            def sample():
                cdp.send("HeapProfiler.collectGarbage")
                metrics = {e["name"]: e["value"] for e in cdp.send("Performance.getMetrics")["metrics"]}
                rss = 0
                for child in process.children(recursive=True):
                    try:
                        if child.name().lower().startswith("chrome"):
                            rss += child.memory_info().rss
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        continue
                point = dict(seconds=round(time.monotonic() - start, 1), cycles=cycles,
                             heapMiB=round(metrics["JSHeapUsedSize"]/1048576, 2), browserRssMiB=round(rss/1048576, 2),
                             nodes=metrics["Nodes"], listeners=metrics["JSEventListeners"])
                result["samples"].append(point)
                print(point, flush=True)
                destination.write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")

            sample()
            next_sample = 60
            while time.monotonic() - start < seconds:
                page.locator('.pp-timeline-controls button[data-tip="播放"]').click()
                page.wait_for_timeout(900)
                page.locator('.pp-timeline-controls button[data-tip="暂停"]').click()
                page.locator(".pp-frame-tick").nth(cycles % 8).click()
                page.wait_for_timeout(60)
                previous = canvas.evaluate("c => c.toDataURL()")
                pos = canvas.bounding_box()
                x = pos["x"] + pos["width"] * (0.1 + (cycles % 8) * 0.072)
                y = pos["y"] + pos["height"] * (0.12 + (cycles % 7) * 0.032)
                page.mouse.move(x, y)
                page.mouse.down()
                page.mouse.move(x + pos["width"] * .14, y + pos["height"] * .16, steps=4)
                page.mouse.up()
                page.wait_for_function("([c, p]) => c.toDataURL() !== p", arg=[canvas.element_handle(), previous]).dispose()
                page.keyboard.press("Control+z")
                page.wait_for_function("([c, p]) => c.toDataURL() === p", arg=[canvas.element_handle(), previous]).dispose()
                page.locator('.pp-timeline-controls button[data-tip="下一帧"]').click()
                if cycles % 4 == 0:
                    page.locator('button[data-tip="洋葱皮"]').click()
                assert not errors, errors
                cycles += 1
                elapsed = time.monotonic() - start
                if elapsed >= next_sample:
                    sample()
                    next_sample += 300
                page.wait_for_timeout(min(1200, math.ceil(max(0, seconds - elapsed) * 1000)))
            result["completed"] = True
            sample()
        finally:
            browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--seconds", type=int, default=7200)
    args = parser.parse_args()
    run(args.seconds, args.output)
