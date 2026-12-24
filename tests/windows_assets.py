"""Run python tests/windows_assets.py releases/1.4.4/PixelPen.exe on Windows.

All inputs and engine outputs belong to a temporary project folder.
"""
import argparse
import json
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_candidate_bench import layer, project, write_project
from benchmarks.windows_frame_bench import editor_session


def profile(key, name, folder, target="png-sheet", auto=True):
    return dict(id=key, name=name, target=target, outputDir=folder, baseName="",
                packingOptions=dict(layout="packed", trim=True, padding=1, extrude=0, dedup=True,
                                    pot=False, layerSplit="merged", scale=1),
                engineOptions={}, autoSyncOnSave=auto)


def sprite(path, colors, profiles):
    path.parent.mkdir(parents=True, exist_ok=True)
    doc = project(path.stem, 24, [layer("base")], [dict(id="f0", durationMs=125, cels={"base": "a"}, events=[])])
    doc["exportProfiles"] = profiles
    raw = bytearray(24 * 24 * 4)
    for y in range(4, 20):
        r = min(y - 2, 20 - y, 7)
        for x in range(12 - r, 12 + r):
            offset = (y * 24 + x) * 4
            raw[offset:offset + 4] = bytes.fromhex(colors[(y - 4) // 4] + "ff")
    write_project(path, doc, [("cels/a.rgba", raw)])


def exercise(page, folder, screenshots):
    def button(text):
        return page.get_by_role("button", name=text, exact=True)

    def shot(name):
        page.screenshot(path=screenshots / ("assets-" + name + ".png"))

    expect(page.locator(".board-content canvas[role=img]").first).to_have_attribute("width", "24")
    page.keyboard.press("Control+Shift+b")
    button("当前工程目录").click()
    rows = page.locator(".asset-rows > li")
    expect(rows).to_have_count(4)
    search = page.locator(".pp-hub-search")
    search.fill("hero godot")
    expect(rows).to_have_count(1)
    rows.locator(".asset-star").click()
    search.fill("")
    button("只看收藏").click()
    expect(rows).to_have_count(1)
    button("只看收藏").click()
    expect(rows).to_have_count(4)
    for name in ["Hero.pxp", "Gem.pxp"]:
        rows.filter(has_text=name).locator("input").check()
    shot("list")
    page.get_by_role("button", name="预览所选").click()
    expect(page.locator(".asset-profile")).to_have_count(2)
    button("包含手动预设").click()
    expect(page.locator(".asset-profile")).to_have_count(3)
    page.locator(".asset-profile").filter(has_text="Godot").locator("input").uncheck()
    expect(page.locator(".asset-summary")).to_contain_text("2 个预设")
    shot("review")
    assert not (folder / "exports").exists()
    button("开始同步").click()
    expect(button("仅重试失败项")).to_be_visible()
    expect(page.locator(".asset-summary")).to_contain_text("成功 1 · 跳过 0 · 失败 1")
    main = folder / "exports" / "Hero.png"
    assert main.is_file() and not (folder / "Godot").exists()
    assert not (folder / "exports" / "Shield.png").exists()
    stamp = main.stat().st_mtime_ns
    print("PASS browser filters, favorites, exact project and preset selection, isolated mixed result")

    (folder / "items" / "blocked").unlink()
    button("仅重试失败项").click()
    expect(page.locator(".asset-report > li")).to_have_count(1)
    button("开始同步").click()
    expect(page.locator(".asset-summary")).to_contain_text("成功 1 · 跳过 0 · 失败 0")
    assert (folder / "items" / "blocked" / "Gem.png").is_file()
    assert main.stat().st_mtime_ns == stamp
    page.locator(".asset-report summary").click()
    expect(page.locator(".asset-report")).to_contain_text("Gem.png")
    shot("result")
    button("完成").click()
    rows.filter(has_text="Hero.pxp").locator(".pp-asset").click()
    board = page.locator(".board-content canvas[role=img]").first
    box = board.bounding_box()
    page.mouse.click(box["x"] + box["width"]/2, box["y"] + box["height"]/2)
    expect(page.locator(".doc-dirty")).to_have_count(1)
    page.keyboard.press("Control+Shift+b")
    hero = rows.filter(has_text="Hero.pxp")
    expect(hero.locator(".asset-state")).to_have_text("未保存")
    expect(hero.locator("input")).to_be_disabled()
    button("关闭项目资产").click()
    page.keyboard.press("Control+z")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    print("PASS retry failed only, output report and unsaved-project exclusion")


def run(exe):
    root = Path("test-results").resolve()
    assert root.parent == Path.cwd()
    root.mkdir(exist_ok=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root, prefix="assets-", ignore_cleanup_errors=True) as temp:
        data = Path(temp).resolve()
        (data / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        folder = data / "Sprites"
        first = folder / "Hero.pxp"
        atlas = profile("sheet", "角色图集", "exports")
        sprite(first, ["b2ffe3", "52d7be", "20aabc", "4d5186"],
               [atlas, profile("game", "Godot 动画", "Godot", "godot-spriteframes", False)])
        sprite(folder / "items" / "Gem.pxp", ["ffd7d3", "ff8f91", "d64a80", "814783"],
               [profile("items", "道具图集", "blocked")])
        sprite(folder / "Shield.pxp", ["ffeab3", "f6b85c", "db7439", "ac4052"], [atlas])
        sprite(folder / "items" / "Stone.pxp", ["bec5da", "99a1bb", "7884a1", "50567d"], [])
        (folder / "items" / "blocked").write_text("Temporary file blocking one test export directory.")
        with editor_session(pw, exe, data, first) as (page, child, _):
            page.set_default_timeout(4800)
            try:
                exercise(page, folder, root)
            except Exception:
                page.screenshot(path=root / "assets-error.png")
                raise
            page.locator(".win-close").click(no_wait_after=True)
            assert child.wait(timeout=6) == 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    run(parser.parse_args().executable.resolve(strict=True))
