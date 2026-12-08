"""Drive the bundled WebView2 editor in an owned release test process.

Requires Pillow and Playwright. Generate fixtures with "fixtures <directory>".
With the relevant fixture open in a release process exposing a private loopback
DevTools port, use "brush <port> <results.json>" or "tilemap <port> <results.json>".
"""
import argparse
import base64
import io
import json
import math
import statistics
import struct
import time
import zipfile
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

CANVAS = ".sprite-board .board-content canvas[role=img]"
TILE_SIZE = 16
MAP_SIDE = 128
TILE_COLORS = {1: (156, 76, 145, 255), 2: (52, 148, 100, 255)}

TRACK_CANVAS = """
selector => {
  const qa = window.pixelpenQa = {
    active: false, events: [], frames: [], paints: [], pending: [], points: []
  };
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    document.addEventListener(type, event => {
      if (!qa.active || !event.isTrusted || !event.target.closest('.canvas-viewport')) return;
      if (type === 'pointermove' ? !(event.buttons & 1) : event.button !== 0) return;
      const index = qa.events.length;
      qa.events.push({type, source: event.timeStamp, arrival: performance.now()});
      if (type !== 'pointerup') qa.pending.push(index);
    }, true);
  }
  const original = CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData = function (...args) {
    const before = performance.now();
    const result = original.apply(this, args);
    const after = performance.now();
    if (qa.active && this.canvas === document.querySelector(selector)) {
      const [image, dx, dy] = args;
      const pixels = qa.points.map(([x, y]) => {
        x -= dx; y -= dy;
        if (x < 0 || y < 0 || x >= image.width || y >= image.height) return null;
        const i = (y * image.width + x) * 4;
        return Array.from(image.data.subarray(i, i + 4));
      });
      qa.paints.push({before, after, frame: qa.frames.length, inputs: qa.pending, pixels});
      qa.pending = [];
    }
    return result;
  };
  function tick(now) {
    if (qa.active) qa.frames.push(now);
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}
"""


def layer(layer_id, **extra):
    return dict(id=layer_id, name=layer_id, kind="raster", parentId=None, visible=True,
                opacity=100, locked=False, alphaLock=False, blendMode="normal", **extra)


def project(name, side, layers, frames, **extra):
    return dict(
        format="pixel-pen", version=1, name=name, width=side, height=side, fps=8,
        activeFrame=0, activeLayer=len(layers) - 1, layers=layers, frames=frames,
        palette=["#26232F", "#F4E5C7"], paletteVariants=[], tags=[], exportProfiles=[],
        metadata=dict(pivot=dict(x=0.5, y=1, normalized=True), slice9=None, boxes=[], sockets=[]),
        tileConfig=dict(gridW=16, gridH=16, showGrid=False, wrapX=False, wrapY=False, autoTileMode="none"),
        **extra,
    )


def write_project(path, manifest, entries):
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=2) as archive:
        archive.writestr("project.json", json.dumps(manifest))
        for name, raw in entries:
            archive.writestr(name, raw)


def make_brush(path):
    side = 512
    layers = [layer(f"raster_{i}") for i in range(32)]
    layers[-1]["clippingMask"] = True
    layers[24]["liveFx"] = [dict(id="edge", kind="outline", mode="solid", connectivity=4,
                               enabled=True, inner=False, thickness=1, color="#141020")]
    ids = {entry["id"]: f"cel_{i}" for i, entry in enumerate(layers)}
    frames = [dict(id=f"f{i}", durationMs=125, cels=ids, events=[]) for i in range(64)]

    def entries():
        for i in range(32):
            rgba = (45 + i * 3, 85 + i * 2, 120 + i, 70 if i else 255)
            art = Image.new("RGBA", (side, side), rgba)
            if i == 24:
                art.paste((0, 0, 0, 0), (160, 160, 350, 350))
            yield f"cels/cel_{i}.rgba", art.tobytes()

    write_project(path, project("QA sustained brush", side, layers, frames), entries())


def tile_at(x, y):
    return 1 if (x + 2 * y) % 8 else 2


def make_tilemap(path):
    side = MAP_SIDE * TILE_SIZE
    tile_layer = layer("Dungeon", tilesetId="terrain")
    tile_layer["kind"] = "tilemap"
    grid = [tile_at(x, y) for y in range(MAP_SIDE) for x in range(MAP_SIDE)]
    tiles = [dict(index=i, celId=f"tile_{i}", collision="none", props={}) for i in TILE_COLORS]
    tilesets = [dict(id="terrain", name="Terrain", tileW=TILE_SIZE, tileH=TILE_SIZE,
                    autoTileMode="none", tiles=tiles)]
    manifest = project("QA 128x128 tiles", side, [tile_layer],
                       [dict(id="f0", durationMs=125, cels={"Dungeon": "map"}, events=[])],
                       tilesets=tilesets)
    entries = [("tilemaps/map.tmap", struct.pack(f"<{len(grid)}I", *grid))]
    entries.extend((f"tilesets/tile_{i}.rgba", bytes(color) * TILE_SIZE ** 2)
                   for i, color in TILE_COLORS.items())
    write_project(path, manifest, entries)


def until(check, message, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.015)
    raise TimeoutError(message)


def ready_canvas(page, side):
    canvas = page.locator(CANVAS)
    canvas.wait_for()
    until(lambda: canvas.get_attribute("width") == str(side)
          and canvas.get_attribute("height") == str(side), f"expected {side}px editor canvas")
    page.evaluate(TRACK_CANVAS, CANVAS)
    return canvas


def reset(page, points=()):
    page.evaluate("""points => Object.assign(pixelpenQa, {
      active: true, events: [], frames: [], paints: [], pending: [], points
    })""", list(points))


def stop(page):
    return page.evaluate("() => { pixelpenQa.active = false; return pixelpenQa; }")


def percentile(samples, rank):
    return sorted(samples)[math.ceil(rank * len(samples)) - 1] if samples else None


def input_writes(trace):
    """Group the regional writes associated with one input update."""
    writes = []
    for paint in trace["paints"]:
        if paint["inputs"]:
            writes.append(paint.copy())
        elif writes and writes[-1]["frame"] == paint["frame"]:
            writes[-1]["after"] = paint["after"]
    return writes


def paint_frame_timing(frames, writes, start, end):
    ticks = [frames[index - 1] for index in sorted({write["frame"] for write in writes}) if index > 0]
    gaps = [after - before for before, after in zip(ticks, ticks[1:])]
    per_second = [sum(start + sec * 1000 <= tick < start + (sec + 1) * 1000 for tick in ticks)
                  for sec in range(int((end - start) / 1000))]
    return dict(paintedFramesPerSecondBuckets=per_second, maxPaintedFrameGapMs=max(gaps, default=None),
                paintedFrameGapsOver16_67Ms=sum(gap > 16.667 for gap in gaps))


def visible_area(page, canvas):
    bounds = canvas.bounding_box()
    pane = page.locator(".canvas-workarea").bounding_box()
    left = max(bounds["x"], pane["x"]) + 20
    top = max(bounds["y"], pane["y"]) + 20
    right = min(bounds["x"] + bounds["width"], pane["x"] + pane["width"]) - 20
    bottom = min(bounds["y"] + bounds["height"], pane["y"] + pane["height"]) - 20
    assert right > left and bottom > top, (bounds, pane)
    return left, top, right, bottom


def sustained_brush(page):
    canvas = ready_canvas(page, 512)
    page.wait_for_timeout(1200)
    left, top, right, bottom = visible_area(page, canvas)
    driver = page.context.new_cdp_session(page)
    moves, input_hz = 720, 120
    page.mouse.move(left, top)
    reset(page)
    page.mouse.down()
    started = time.perf_counter()
    try:
        for index in range(moves):
            due = started + (index + 1) / input_hz
            delay = due - time.perf_counter()
            if delay > 0:
                time.sleep(delay)
            lane, step = divmod(index, 120)
            fraction = step / 119 if lane % 2 == 0 else (119 - step) / 119
            x = left + (right - left) * fraction
            y = top + (bottom - top) * (index + 1) / moves
            driver.send("Input.dispatchMouseEvent",
                        {"type": "mouseMoved", "x": x, "y": y, "button": "left", "buttons": 1})
    finally:
        elapsed = time.perf_counter() - started
        page.mouse.up()
    page.wait_for_timeout(250)
    trace = stop(page)
    assert page.locator(".doc-tab.current .doc-dirty").count() == 1, "brush did not modify the project"
    events = trace["events"]
    start, end = events[0]["source"], events[-1]["source"]
    assert events[0]["type"] == "pointerdown" and events[-1]["type"] == "pointerup", events[:4]
    interval = (end - start) / 1000
    current = [event for event in events if event["type"] == "pointermove"]
    writes = input_writes(trace)
    paired = [paint for paint in writes if start <= paint["after"] <= end]
    assert current and paired and interval >= 4, (len(current), len(paired), interval)
    frames = [mark for mark in trace["frames"] if start <= mark <= end]
    gaps = [b - a for a, b in zip(frames, frames[1:])]
    source = [p["after"] - events[p["inputs"][0]]["source"] for p in paired]
    handler = [p["after"] - events[p["inputs"][0]]["arrival"] for p in paired]
    queue = [event["arrival"] - event["source"] for event in current]
    paint_frames = sorted({p["frame"] for p in paired})
    first_down = next((p["after"] - start for p in paired if 0 in p["inputs"]), None)
    result = dict(
        requestedMoves=moves, requestedHz=input_hz, driverSeconds=elapsed,
        activeSeconds=interval, deliveredMoves=len(current), deliveredHz=len(current) / interval,
        pairedWrites=len(paired), paintedFrames=len(paint_frames),
        paintedFramesPerSecond=len(paint_frames) / interval,
        animationFramesPerSecond=len(frames) / interval, animationFrameP95Ms=percentile(gaps, .95),
        animationFrameMaxMs=max(gaps, default=None), framesOver16_67Ms=sum(gap > 16.667 for gap in gaps),
        inputToCanvasP95Ms=percentile(source, .95), handlerToCanvasP95Ms=percentile(handler, .95),
        inputQueueP95Ms=percentile(queue, .95), firstStrokeWriteMs=first_down,
        afterPointerUpWrites=len([p for p in trace["paints"] if p["after"] > events[-1]["arrival"]]),
        trace=trace,
    )
    result.update(paint_frame_timing(trace["frames"], paired, start, end))
    result["quickDiagonals"] = quick_diagonals(page, driver, (left, top, right, bottom))
    return result


def quick_diagonals(page, driver, bounds):
    left, top, right, bottom = bounds
    mid = (left + right) / 2
    paths = [
        ((left, top + 5), (right, bottom - 5)),
        ((right, top + 10), (left + 5, bottom - 8)),
        ((left, (top + bottom) / 2 + 8), (right, (top + bottom) / 2 - 10)),
        ((mid + 8, top), (mid - 10, bottom)),
    ]
    rows = []
    for start, end in paths:
        page.wait_for_timeout(500)
        page.mouse.move(*start)
        reset(page)
        page.mouse.down()
        try:
            for fraction in (0.92, 1.0):
                x = start[0] + (end[0] - start[0]) * fraction
                y = start[1] + (end[1] - start[1]) * fraction
                driver.send("Input.dispatchMouseEvent",
                            {"type": "mouseMoved", "x": x, "y": y, "button": "left", "buttons": 1})
        finally:
            page.mouse.up()
        page.wait_for_timeout(180)
        data = stop(page)
        events = data["events"]
        latency = [paint["after"] - events[index]["source"]
                   for paint in input_writes(data) for index in paint["inputs"]
                   if events[index]["type"] == "pointermove"]
        rows.append(dict(deliveredMoves=sum(event["type"] == "pointermove" for event in events),
                         inputToCanvasMs=latency, trace=data))
    return rows


def read_pixels(canvas):
    data = canvas.evaluate("element => element.toDataURL('image/png').split(',')[1]")
    with Image.open(io.BytesIO(base64.b64decode(data))) as image:
        return bytearray(image.convert("RGBA").tobytes())


def verify_map_pixels(page, canvas, expected, label):
    actual = read_pixels(canvas)
    if actual == expected:
        return False
    page.wait_for_timeout(450)
    actual = read_pixels(canvas)
    if actual == expected:
        return True
    width = MAP_SIDE * TILE_SIZE
    mismatches = 0
    samples = []
    for i in range(0, len(expected), 4):
        if expected[i:i+4] == actual[i:i+4]:
            continue
        mismatches += 1
        if len(samples) < 8:
            x, y = (i // 4) % width, (i // 4) // width
            samples.append(dict(x=x, y=y, expected=list(expected[i:i+4]), actual=list(actual[i:i+4])))
    raise AssertionError(f"{label}: {mismatches} pixels differ after settling; {samples}")


def map_navigation(page, canvas):
    left, top, right, bottom = visible_area(page, canvas)
    x, y = (left + right) / 2, (top + bottom) / 2
    width_before = canvas.bounding_box()["width"]
    x_before = canvas.bounding_box()["x"]
    page.mouse.move(x, y)
    reset(page)
    page.mouse.down(button="middle")
    try:
        page.mouse.move(x + 120, y + 30, steps=48)
    finally:
        page.mouse.up(button="middle")
    frames = stop(page)["frames"]
    gaps = [b - a for a, b in zip(frames, frames[1:])]
    x_after = canvas.bounding_box()["x"]
    page.mouse.wheel(0, -120)
    width_after = until(lambda: bbox["width"] if (bbox := canvas.bounding_box())["width"] > width_before
                        else False, "wheel zoom")
    return dict(panX=x_after-x_before, panChanged=abs(x_after-x_before) > 1,
                panFrameIntervals=len(gaps), panFrameP95Ms=percentile(gaps, .95),
                panAnimationFps=len(gaps)*1000/sum(gaps) if gaps else None,
                widthBeforeZoom=width_before, widthAfterZoom=width_after)


def map_edit(page):
    canvas = ready_canvas(page, MAP_SIDE * TILE_SIZE)
    page.locator("#inspector-tab-tile").click()
    stamp = page.get_by_role("button", name="瓦片 2", exact=True)
    stamp.wait_for()
    page.keyboard.press("Control+1")
    until(lambda: abs(canvas.bounding_box()["width"] - 2048) < 0.5, "tilemap 100% zoom")
    page.wait_for_timeout(600)

    bounds = canvas.bounding_box()
    left, top, right, bottom = visible_area(page, canvas)
    x0 = math.ceil((left - bounds["x"]) / TILE_SIZE)
    y0 = math.ceil((top - bounds["y"]) / TILE_SIZE)
    x1 = math.floor((right - bounds["x"]) / TILE_SIZE)
    y1 = math.floor((bottom - bounds["y"]) / TILE_SIZE)
    cells = [(x, y) for y in range(y0, y1) for x in range(x0, x1) if tile_at(x, y) == 1]
    stamp_cell, edit_cell = cells[len(cells) // 2:len(cells) // 2 + 2]
    stamp.click()
    baseline = read_pixels(canvas)
    width = MAP_SIDE * TILE_SIZE

    def put_pixel(buffer, x, y, color):
        off = (y * width + x) * 4
        buffer[off:off + 4] = bytes(color)

    def click(pixel):
        page.mouse.click(bounds["x"] + pixel[0] + 0.5, bounds["y"] + pixel[1] + 0.5)

    def observe_color(point):
        return canvas.evaluate("(c, [x,y]) => Array.from(c.getContext('2d').getImageData(x,y,1,1).data)",
                               point)

    def timed_edit(point, distant, changed_color, idle_ms=250):
        reset(page, [point, distant])
        click(point)
        until(lambda: observe_color(point) == list(changed_color), f"new tile color at {point}")
        page.wait_for_timeout(idle_ms)
        trace = stop(page)
        pointer = next(event for event in trace["events"] if event["type"] == "pointerdown")
        matching = [p for p in trace["paints"] if p["pixels"] == [list(changed_color)] * 2
                    and p["before"] >= pointer["arrival"]]
        return (matching[0]["after"] - pointer["source"] if matching else None), trace

    sx, sy = (part * TILE_SIZE for part in stamp_cell)
    stamp_ms, stamp_trace = timed_edit((sx + 4, sy + 6), (sx + 8, sy + 7), TILE_COLORS[2])
    for y in range(sy, sy + TILE_SIZE):
        for x in range(sx, sx + TILE_SIZE):
            put_pixel(baseline, x, y, TILE_COLORS[2])
    stamp_settled = verify_map_pixels(page, canvas, baseline, f"stamp at {stamp_cell}")

    page.get_by_role("button", name="原地改像素", exact=True).click()
    page.wait_for_timeout(300)
    updates = []
    shared = [(x, y) for y in range(MAP_SIDE) for x in range(MAP_SIDE)
              if tile_at(x, y) == 1 and (x, y) != stamp_cell]
    for local in [(3, 4), (7, 9), (12, 13)]:
        pixel = tuple(part * TILE_SIZE + offset for part, offset in zip(edit_cell, local))
        distant = tuple(part * TILE_SIZE + offset for part, offset in zip(shared[-1], local))
        ink = (38, 35, 47, 255)
        latency, trace = timed_edit(pixel, distant, ink)
        for cx, cy in shared:
            put_pixel(baseline, cx * TILE_SIZE + local[0], cy * TILE_SIZE + local[1], ink)
        settled = verify_map_pixels(page, canvas, baseline, f"shared tile {edit_cell}, local pixel {local}")
        updates.append(dict(localPixel=local, fullMapWriteMs=latency, neededSettle=settled, trace=trace))
    try:
        navigation = map_navigation(page, canvas)
    except TimeoutError as error:
        navigation = {"error": str(error)}
    return dict(grid=[MAP_SIDE, MAP_SIDE], canvas=[width, width], stampCell=stamp_cell,
                stampWriteMs=stamp_ms, stampNeededSettle=stamp_settled, stampTrace=stamp_trace, sharedCells=len(shared),
                sharedTileUpdates=updates, navigation=navigation)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("fixtures").add_argument("directory", type=Path)
    for command in ("brush", "tilemap"):
        scenario = commands.add_parser(command)
        scenario.add_argument("port", type=int)
        scenario.add_argument("results", type=Path)
    opts = parser.parse_args()
    if opts.command == "fixtures":
        opts.directory.mkdir(parents=True, exist_ok=True)
        make_brush(opts.directory / "sustained-brush.pxp")
        make_tilemap(opts.directory / "tilemap-128.pxp")
        return

    with sync_playwright() as playwright:
        browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{opts.port}", timeout=12000)
        pages = [page for context in browser.contexts for page in context.pages if "tauri.localhost" in page.url]
        assert len(pages) == 1, f"expected one PixelPen WebView page, observed {len(pages)}"
        result = sustained_brush(pages[0]) if opts.command == "brush" else map_edit(pages[0])
    opts.results.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items()
                      if key not in ("trace", "stampTrace", "sharedTileUpdates", "quickDiagonals")}, indent=2))
    for row in result.get("quickDiagonals", []):
        print(json.dumps({key: value for key, value in row.items() if key != "trace"}))
    for row in result.get("sharedTileUpdates", []):
        print(json.dumps({key: value for key, value in row.items() if key != "trace"}))


if __name__ == "__main__":
    main()
