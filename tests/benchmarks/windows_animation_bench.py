"""Measure isolated Windows releases with and without onion skin, then monitor 24 fps playback.

python tests/benchmarks/windows_animation_bench.py releases/1.3.0/PixelPen.exe test-results/animation.json
"""
import argparse
import json
import math
import statistics
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from windows_frame_bench import CANVAS, editor_session, make_mixed, measure_frames


def make_24fps(path):
    make_mixed(path)
    with zipfile.ZipFile(path) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}
    manifest = json.loads(parts["project.json"])
    manifest["fps"] = 24
    for i, frame in enumerate(manifest["frames"]):
        frame["durationMs"] = round((i+1)*1000/24) - round(i*1000/24)
    parts["project.json"] = json.dumps(manifest).encode()
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in parts.items():
            archive.writestr(name, data)


def playback(page, seconds):
    """Sample the selected timeline frame on repaint. This does not measure GPU scan-out."""
    page.locator('.pp-timeline-controls button[data-tip="播放"]').click()
    page.wait_for_timeout(600)
    result = page.evaluate("""async seconds => {
        const getIndex = () => {
            const node = document.querySelector('.pp-timeline-frame[aria-current=true] .pp-timeline-pick');
            return node ? Number(node.getAttribute('aria-label').match(/[0-9]+/)[0]) - 1 : -1;
        };
        let start = performance.now(), previous = getIndex(), transitions = 0, missed = 0;
        const intervals = [];
        let last = start;
        while (performance.now()-start < seconds*1000) {
            await new Promise(requestAnimationFrame);
            const current = getIndex();
            if (current < 0 || previous === current) continue;
            const now = performance.now();
            if (previous >= 0) {
                const step = (current - previous + 64) % 64;
                transitions += step;
                missed += step - 1;
                intervals.push(now-last);
            }
            last = now;
            previous = current;
        }
        return {elapsedMs: Math.round(performance.now()-start), transitions, missed,
            maxIntervalMs: Math.round(Math.max(...intervals)),
            clockWarning: document.querySelector('.pp-timeline-dropped')?.textContent || ''};
    }""", seconds)
    page.locator('.pp-timeline-controls button[data-tip="暂停"]').click()
    assert result["transitions"] >= seconds * 20, result
    result["missPercent"] = round(result["missed"] * 100 / result["transitions"], 3)
    return result


def run(exe, seconds):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    steps = {"off": [], "on": []}
    playing = []
    with sync_playwright() as pw:
        for order in [("off", "on"), ("on", "off")]:
            with tempfile.TemporaryDirectory(dir=root, prefix="animation-", ignore_cleanup_errors=True) as folder:
                temp = Path(folder).resolve()
                assert temp.parent == root
                (temp / "settings.json").write_text(json.dumps(dict(
                    locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
                fixture = temp / "bench.pxp"
                make_24fps(fixture)
                with editor_session(pw, exe, temp, fixture) as (page, process, _):
                    page.set_default_timeout(8000)
                    expect(page.locator(CANVAS)).to_have_attribute("width", "512")
                    toggle = page.locator('.pp-timeline-onion > button[data-tip="洋葱皮"]')
                    for state in order:
                        active = "true" if state == "on" else "false"
                        if toggle.get_attribute("aria-pressed") != active:
                            toggle.click()
                        expect(toggle).to_have_attribute("aria-pressed", active)
                        samples = measure_frames(page)
                        steps[state].extend(samples["stepsMs"])
                        print("onion", state, samples["medianMs"], flush=True)
                    if seconds:
                        playing.append(playback(page, seconds))
                        print("playback", playing[-1], flush=True)
                    page.locator(".win-close").click(no_wait_after=True)
                    assert process.wait(timeout=6) == 0

    def summary(samples):
        return {"medianMs": statistics.median(samples), "p95Ms": sorted(samples)[math.ceil(len(samples)*.95)-1],
                "stepsMs": samples}
    return {"onionOff": summary(steps["off"]), "onionOn": summary(steps["on"]), "playback24": playing}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    parser.add_argument("results", type=Path)
    parser.add_argument("--seconds", type=int, default=12)
    args = parser.parse_args()
    data = run(args.executable.resolve(strict=True), args.seconds)
    args.results.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(data, ensure_ascii=False))
