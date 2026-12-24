"""Run python tests/windows_navigation.py releases/1.4.6/PixelPen.exe on Windows.

Exercises a temporary 64-layer, 512-frame PXP and never opens the user's working files.
"""
import argparse
import json
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_candidate_bench import layer, project, write_project
from benchmarks.windows_frame_bench import editor_session


def fixture(path):
    side = 96
    layers = [dict(layer("hero"), name="角色", kind="group", collapsed=True),
              dict(layer("shine"), name="星焰", parentId="hero"),
              dict(layer("sky"), name="背景", kind="group", collapsed=True),
              dict(layer("star"), name="星焰", parentId="sky")]
    layers.extend(dict(layer("detail" + str(i)), name=f"细节 {i:02}") for i in range(1, 61))
    notes = {0: "待机起点", 31: "预备", 65: "抬手", 95: "蓄力完成", 127: "星焰 · 释放",
             191: "余光", 255: "转身", 383: "落地", 511: ""}
    events = {65: "windup", 127: "cast_fire", 161: "hit", 383: "footfall", 448: "idle"}
    frames = []
    for i in range(512):
        item = dict(id=f"f{i}", durationMs=100, cels={"shine": "a" + str(i % 4)},
                    events=[dict(name=events[i])] if i in events else [])
        if i in notes:
            item["marker"] = notes[i]
        frames.append(item)
    doc = project("星焰", side, layers, frames)
    doc["tags"] = [dict(id=f"t{i}", name=name, to=i * 128 + 127, direction="forward", loop=True,
                        color="#26bb92", **{"from": i * 128})
                   for i, name in enumerate(["蓄力", "释放", "飞行", "收招"])]
    colors = ["28234f", "5044bb", "437fff", "20dede", "befff9", "ffffff"]
    entries = []
    for variant in range(4):
        raw = bytearray(side * side * 4)
        for y in range(48):
            for x in range(48):
                u = x - 23
                v = y - 27
                d = abs(u) + abs(v) * .8
                band = min(5, int((15 - d) / 2.3)) if d <= 15 else -1
                if -21 < v < -5 and abs(u - int(v / 3) - variant) < (v + 21) / 4:
                    band = max(band, 2)
                if d < 9 and (abs(u) <= 1 or abs(v) <= 1):
                    band = 5
                for sx, sy in [(-15, -13), (14, -16), (17, 9), (-16, 12)]:
                    if (x == sx + 23 or y == sy + 27) and abs(u - sx) + abs(v - sy) < 2 + variant % 2:
                        band = 4
                if band < 0:
                    continue
                for dy in range(2):
                    offset = ((y * 2 + dy) * side + x * 2) * 4
                    raw[offset:offset + 8] = bytes.fromhex(colors[band] + "ff") * 2
        entries.append((f"cels/a{variant}.rgba", raw))
    write_project(path, doc, entries)


def exercise(page, root):
    box = page.locator(".pp-palette")
    search = box.locator("input")
    frame = page.locator(".pp-timeline-frame[aria-current=true] .pp-timeline-pick")
    rows = box.locator("[role=option]")

    def jump(text):
        page.keyboard.press("Control+p")
        search.fill(text)
        page.keyboard.press("Enter")
        expect(box).to_have_count(0)

    expect(frame).to_have_attribute("aria-label", "第 1 帧")
    page.keyboard.press("Control+k")
    search.fill("快速定位")
    page.keyboard.press("Enter")
    expect(box).to_have_attribute("aria-label", "快速定位")
    expect(search).to_have_value("")
    box.get_by_role("button", name="帧", exact=True).click()
    expect(box.locator(".pp-palette-footer")).to_contain_text("1 / 512")
    assert rows.count() < 24
    page.keyboard.press("End")
    expect(rows.filter(has_text="第 512 帧")).to_be_visible()
    page.keyboard.press("Enter")
    expect(frame).to_have_attribute("aria-label", "第 512 帧")
    print("PASS command switch, bounded result list and jump to the final frame")

    page.keyboard.press("Control+p")
    search.fill("#513")
    expect(box.locator(".pp-palette-empty")).to_contain_text("512")
    search.fill("#128")
    expect(rows).to_have_count(1)
    search.dispatch_event("keydown", {"key": "Enter", "isComposing": True, "bubbles": True})
    expect(box).to_be_visible()
    page.keyboard.press("Escape")
    expect(frame).to_have_attribute("aria-label", "第 512 帧")
    jump("#128")
    expect(frame).to_have_attribute("aria-label", "第 128 帧")
    page.keyboard.press("Control+p")
    box.get_by_role("button", name="标记与事件").click()
    for _ in range(4):
        page.keyboard.press("ArrowDown")
    expect(box.locator(".is-selected")).to_contain_text("cast_fire")
    expect(box.locator(".pp-palette-preview canvas")).to_be_visible()
    page.wait_for_timeout(260)
    page.screenshot(path=root / "navigation-frames.png")
    search.fill("footfall")
    page.keyboard.press("Enter")
    expect(frame).to_have_attribute("aria-label", "第 384 帧")
    jump("飞行")
    expect(frame).to_have_attribute("aria-label", "第 257 帧")
    print("PASS exact frame, IME, Escape, marker and event search, tag start")

    page.get_by_role("button", name="搜索图层").click()
    page.get_by_label("按名称搜索图层").fill("细节 10")
    page.get_by_label("按名称搜索图层").blur()
    page.keyboard.press("Control+p")
    search.fill("星焰")
    box.get_by_role("button", name="图层", exact=True).click()
    expect(rows).to_have_count(2)
    rows.filter(has_text="角色").hover()
    page.wait_for_timeout(230)
    page.screenshot(path=root / "navigation-layers.png")
    rows.filter(has_text="角色").click()
    current = page.locator(".layer-row.current")
    expect(current).to_contain_text("星焰")
    expect(current).to_be_in_viewport()
    expect(page.locator(".layer-search")).to_have_count(0)
    expect(page.locator(".doc-dirty")).to_have_count(0)
    jump("细节 60")
    expect(page.locator(".layer-row.current")).to_contain_text("细节 60")
    expect(page.locator(".layer-name").filter(has_text="星焰")).to_have_count(0)
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS duplicate names, nested layer reveal, previous filter reset and no document edit")


def run(exe):
    root = Path("test-results").resolve()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="navigation-", ignore_cleanup_errors=True) as temp:
        data = Path(temp).resolve()
        (data / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        path = data / "Star.pxp"
        fixture(path)
        before = path.read_bytes()
        with editor_session(pw, exe, data, path) as (page, child, _):
            page.set_default_timeout(4500)
            try:
                exercise(page, root)
            except Exception:
                page.screenshot(path=root / "navigation-error.png")
                raise
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        assert path.read_bytes() == before


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
