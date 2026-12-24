"""Compare two bundled Windows editors with isolated profiles.

Run from the repository root with Python Playwright and Pillow installed.
python tests/benchmarks/windows_frame_bench.py path/to/PixelPen.exe results.json
"""

import argparse
import json
import os
import socket
import statistics
import subprocess
import tempfile
import time
import urllib.request
import zipfile
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
if __package__:
    from .windows_candidate_bench import CANVAS, make_brush
else:
    from windows_candidate_bench import CANVAS, make_brush


def make_mixed(path):
    """Eight poses, each varying two layers. Other layers share their Cels."""
    make_brush(path)
    with zipfile.ZipFile(path) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}
    manifest = json.loads(parts["project.json"])
    for index in range(8):
        image = bytearray(parts["cels/cel_31.rgba"])
        image[:4] = bytes((20 + index * 25, 140, 200, 255))
        parts[f"cels/pose_{index}.rgba"] = image
    for index, frame in enumerate(manifest["frames"]):
        frame["cels"]["raster_31"] = f"pose_{index % 8}"
        frame["cels"]["raster_25"] = f"cel_{12 + index % 8}"
    parts["project.json"] = json.dumps(manifest).encode()
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in parts.items():
            archive.writestr(name, data)


def measure_frames(page):
    expect(page.locator(CANVAS)).to_have_attribute("width", "512")
    page.wait_for_timeout(600)
    button = page.locator('.pp-timeline-controls button[data-tip="下一帧"]')
    # Measure DOM selection acknowledgement, not display refresh or GPU time.
    samples = button.evaluate("""async button => {
        const current = () => document.querySelector('.pp-timeline-frame[aria-current=true] .pp-timeline-pick')
            ?.getAttribute('aria-label');
        const samples = [];
        for (let i = 0; i < 12; i++) {
            const old = current(), start = performance.now();
            button.click();
            while (!current() || current() === old) {
                if (performance.now() - start > 2000) throw Error('Frame step timed out');
                await new Promise(resolve => setTimeout(resolve, 2));
            }
            samples.push(Math.round((performance.now() - start) * 10) / 10);
            await new Promise(resolve => setTimeout(resolve, 80));
        }
        return samples;
    }""")
    return {"stepsMs": samples, "medianMs": statistics.median(samples), "maxMs": max(samples)}


def attach(playwright, process, port):
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    url = f"http://127.0.0.1:{port}"
    for _ in range(200):
        if process.poll() is not None:
            raise RuntimeError("Test instance closed before startup")
        try:
            with client.open(url + "/json/list", timeout=.4) as raw:
                if any("tauri.localhost" in item["url"] for item in json.load(raw)):
                    break
        except OSError:
            pass
        time.sleep(.05)
    else:
        raise TimeoutError("Test WebView2 not ready")
    browser = playwright.chromium.connect_over_cdp(url, timeout=8000)
    page, = [page for context in browser.contexts for page in context.pages]
    page.wait_for_url("**://tauri.localhost/**", timeout=8000)
    return page


@contextmanager
def editor_session(playwright, executable, temp, project=None):
    """Only stop the child launched here. The caller owns the isolated profile."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(os.environ, PIXELPEN_APP_DATA_DIR=str(temp),
               PIXELPEN_LIVE_SESSION_FILE=str(temp / "session.json"),
               WEBVIEW2_USER_DATA_FOLDER=str(temp / "webview"),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f"--remote-debugging-address=127.0.0.1 --remote-debugging-port={port}")
    command = [str(executable)]
    if project:
        command.append(str(project))
    start = time.perf_counter()
    process = subprocess.Popen(command, env=env, creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        page = attach(playwright, process, port)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.locator(".doc-tabs").wait_for()
        page.locator(".pp-splash").wait_for(state="detached")
        ready = round(1000 * (time.perf_counter() - start))
        assert (temp / "session.json").exists()
        yield page, process, ready
        assert not errors, errors
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=6)
        time.sleep(.4)


def run(playwright, executable, fixture):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="frame-check-", dir=root, ignore_cleanup_errors=True) as profile:
        temp = Path(profile).resolve()
        assert temp.parent == root
        (temp / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        path = temp / "bench.pxp" if fixture else None
        if fixture:
            fixture(path)
        with editor_session(playwright, executable, temp, path) as (page, process, ready):
            result = measure_frames(page) if fixture else ready
            page.locator(".win-close").click(no_wait_after=True)
            assert process.wait(timeout=6) == 0
            return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    parser.add_argument("results", type=Path)
    args = parser.parse_args()
    exe = args.executable.resolve(strict=True)
    with sync_playwright() as pw:
        result = {"startupMs": [run(pw, exe, None) for _ in range(3)],
                  "linked": run(pw, exe, make_brush), "mixed": run(pw, exe, make_mixed)}
    print(json.dumps(result))
    args.results.write_text(json.dumps(result, indent=2), encoding="utf-8")
