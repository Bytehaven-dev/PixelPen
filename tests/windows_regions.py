"""Run python tests/windows_regions.py releases/1.4.9/PixelPen.exe on Windows.

All drawing and file writes during the test use an isolated profile and a disposable PXP.
"""
import argparse
import json
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_candidate_bench import layer, project, write_project
from benchmarks.windows_frame_bench import editor_session


def fixture(path):
    """Three layers. The right wall has a 1 px gap, the pool has two similar colors."""
    layers = [dict(layer("sky"), name="夜色", locked=True),
              dict(layer("paint"), name="药水底色"),
              dict(layer("glass"), name="瓶身与星光", locked=True)]
    frame = dict(id="still", durationMs=125, cels={"glass": "line", "sky": "base"}, events=[])
    doc = project("星光药水", 32, layers, [frame])
    doc["activeLayer"] = 1
    colors = dict(n="19213E", s="41213E", p="57538B", v="8F7DCC", l="B5B7FF", w="E9F8FF",
                  a="FFD682", b="FF976B", c="BB5861", d="723D60", f="52E3B9", e="1776A6", m="47B7D7")
    doc["palette"] = ["#" + color for color in colors.values()]
    base = bytearray(bytes.fromhex(colors["n"] + "ff") * 1024)
    ink = bytearray(4096)

    def strip(x, y, data, pixels=ink):
        for dx, key in enumerate(data):
            if key != ".":
                offset = (y * 32 + x + dx) * 4
                pixels[offset:offset + 4] = bytes.fromhex(colors[key] + "ff")

    for y in range(22, 25):
        strip(12, y, "s" * 9, base)
    for y, row in enumerate(["daaaaaad", "cabbbabc", "cbcbcbcc", "pccccccp"], 2):
        strip(12, y, row)
    strip(10, 6, "vlwwlllllllv")
    strip(10, 7, "pvllvvvvvvvp")
    strip(11, 8, "vppppppppv")
    for y, x in enumerate([11, 11, 10, 8, 7, 6, 5, 5, 5, 5, 5, 5, 5, 5, 6, 6, 7, 9], 9):
        strip(x, y, "l" if y <= 22 else "v")
        if y != 20:
            strip(31 - x, y, "v" if y <= 22 else "p")
        if y in (12, 26):
            inner = x + (1 if y == 12 else -1)
            strip(inner, y, "l")
            strip(31 - inner, y, "v")
    strip(10, 27, "vvvvvvvvvvvp")
    strip(11, 28, "p" * 10)
    strip(13, 9, "w")
    strip(13, 10, "l")
    strip(10, 13, "ww")
    strip(9, 14, "w")
    strip(8, 15, "w")
    strip(6, 16, "mwwmmm" + "eeeeeeee" + "mmmwwm")
    strip(7, 18, "ww")
    strip(7, 19, "w")
    strip(7, 20, "l")
    strip(8, 23, "m")
    strip(9, 24, "mm")
    strip(22, 24, "e")
    strip(21, 25, "e")
    strip(16, 18, "a")
    strip(15, 19, "awa")
    strip(16, 20, "a")
    strip(21, 18, "w")
    strip(22, 21, "l")
    for x, y in [(6, 6), (26, 10), (25, 27)]:
        strip(x, y-1, "a")
        strip(x-1, y, "awa")
        strip(x, y+1, "a")
    for x, y in [(3, 10), (23, 4), (28, 6), (3, 24), (8, 28), (28, 16), (18, 12)]:
        strip(x, y, "v")
    strip(2, 17, "b")
    strip(3, 18, "b")
    write_project(path, doc, [("cels/base.rgba", base), ("cels/line.rgba", ink)])


def exercise(page, root):
    canvas = page.locator(".board-content canvas[role=img]").first
    expect(canvas).to_have_attribute("width", "32")
    box = canvas.bounding_box()
    preview = page.locator(".region-preview")
    dirty = page.locator(".doc-dirty")
    controls = page.locator(".controls")
    tolerance = controls.get_by_label("容差", exact=True)

    def pos(x, y):
        return box["x"] + (x + .5) * box["width"] / 32, box["y"] + (y + .5) * box["height"] / 32

    def starts(x=12, y=20):
        page.mouse.move(*pos(x, y))
        page.mouse.down()
        expect(preview).to_be_visible()

    def slide(dx):
        x, y = pos(12, 20)
        page.mouse.move(x + dx, y, steps=3)

    def cancel():
        page.keyboard.press("Escape")
        page.mouse.up()
        expect(preview).to_have_count(0)

    def ink(x, y):
        return canvas.evaluate("(c,p)=>[...c.getContext('2d').getImageData(...p,1,1).data]", [x, y])

    def set_value(label, value):
        field = controls.get_by_label(label, exact=True)
        field.fill(str(value))
        field.press("Enter")
        expect(field).to_have_value(str(value))

    def choose(text):
        controls.get_by_text(text, exact=True).click()

    base = [25, 33, 62, 255]
    band = [65, 33, 62, 255]
    mint = [82, 227, 185, 255]
    assert ink(0, 0) == ink(12, 20) == base and ink(12, 22) == band
    page.locator(".pp-hex").fill("#52E3B9")
    page.locator(".pp-hex").press("Enter")
    page.keyboard.press("g")
    choose("可见层")
    starts()
    assert ink(0, 0) == mint
    cancel()
    assert ink(0, 0) == base and ink(12, 20) == base
    set_value("封口", 1)
    starts()
    expect(dirty).to_have_count(0)
    assert ink(0, 0) == base and ink(12, 20) == mint and ink(12, 22) == band
    count = int(preview.locator("b").last.inner_text())
    slide(24)
    expect(preview.locator("b").first).to_have_text("10")
    assert ink(12, 22) == mint and ink(0, 0) == base
    assert int(preview.locator("b").last.inner_text()) == count + 27
    page.wait_for_timeout(160)
    page.screenshot(path=root / "region-fill.png")
    slide(0)
    expect(preview.locator("b").first).to_have_text("0")
    assert ink(12, 22) == band
    slide(24)
    expect(preview.locator("b").first).to_have_text("10")
    cancel()
    expect(dirty).to_have_count(0)
    expect(tolerance).to_have_value("0")
    assert ink(12, 20) == base and ink(12, 22) == band
    print("PASS unsealed leak, sealed merged fill, expanding and shrinking tolerance preview and Esc rollback")

    starts()
    slide(24)
    page.mouse.up()
    expect(tolerance).to_have_value("10")
    expect(dirty).to_have_count(1)
    assert ink(12, 22) == mint and ink(0, 0) == base
    page.keyboard.press("Control+z")
    expect(dirty).to_have_count(0)
    assert ink(12, 20) == base and ink(12, 22) == band
    page.keyboard.press("w")
    expect(tolerance).to_have_value("0")
    choose("可见层")
    starts(2, 17)
    expect(preview.locator("b").last).to_have_text("1")
    cancel()
    choose("含斜角")
    starts(2, 17)
    expect(preview.locator("b").last).to_have_text("2")
    expect(page.locator(".region-tint")).to_have_count(1)
    page.mouse.up()
    expect(controls.locator(".selection-size")).to_have_text("2×2")
    page.keyboard.press("Control+d")
    choose("连续")
    set_value("封口", 1)
    set_value("扩缩", -1)
    set_value("容差", 10)
    starts()
    assert 0 < int(preview.locator("b").last.inner_text()) < count + 27
    page.wait_for_timeout(140)
    page.screenshot(path=root / "region-wand.png")
    cancel()
    expect(page.locator(".region-tint")).to_have_count(0)
    expect(controls.locator(".selection-size")).to_have_count(0)
    page.keyboard.press("g")
    expect(tolerance).to_have_value("10")
    expect(controls.get_by_label("扩缩", exact=True)).to_have_value("0")
    page.mouse.click(*pos(12, 20))
    expect(dirty).to_have_count(1)
    assert ink(12, 22) == mint and ink(0, 0) == base
    page.keyboard.press("Control+s")
    expect(dirty).to_have_count(0)
    print("PASS single undo, diagonal wand mask, inset preview, independent settings and click fill")


def run(exe):
    root = Path("test-results").resolve()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="region-", ignore_cleanup_errors=True) as temp:
        data = Path(temp).resolve()
        source = data / "星光药水.pxp"
        fixture(source)
        with zipfile.ZipFile(source) as archive:
            line = archive.read("cels/line.rgba")
            base = archive.read("cels/base.rgba")
        (data / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        with editor_session(pw, exe, data, source) as (page, child, _):
            page.set_default_timeout(5000)
            try:
                exercise(page, root)
            except Exception:
                page.screenshot(path=root / "regions-error.png")
                raise
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0
        with zipfile.ZipFile(source) as archive:
            saved = json.loads(archive.read("project.json"))
            assert archive.read("cels/line.rgba") == line
            assert archive.read("cels/base.rgba") == base
            paint = archive.read("cels/" + saved["frames"][0]["cels"]["paint"] + ".rgba")
            assert paint[3] == paint[4 * (20 * 32 + 26) + 3] == 0
            assert paint[4 * (22 * 32 + 12) + 3] == 255
        print("PASS saved file has a new paint cel with no changes to the line art or base layers")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    parser.add_argument("--sample", type=Path)
    args = parser.parse_args()
    if args.sample:
        fixture(args.sample)
    else:
        run(args.executable.resolve(strict=True))
