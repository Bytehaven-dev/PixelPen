"""Run python tests/windows_interface.py path/to/PixelPen.exe with Playwright."""
import argparse
import json
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from benchmarks.windows_frame_bench import editor_session


def check_startup(page, settings_file):
    # Sample the first painted splash, before the animation hands off to the editor.
    page.add_init_script("""requestAnimationFrame(function sample() {
        const backdrop = document.querySelector(".pp-splash-backdrop");
        if (!backdrop || getComputedStyle(backdrop).visibility !== "visible") {
            requestAnimationFrame(sample);
            return;
        }
        const root = document.documentElement;
        root.dataset.firstSplash = JSON.stringify([
            root.dataset.theme, getComputedStyle(root).backgroundColor, getComputedStyle(backdrop).backgroundColor
        ]);
    })""")
    settings = json.loads(settings_file.read_text())
    for theme, color in [("light", "rgb(238, 238, 240)"), ("dark", "rgb(34, 34, 36)")]:
        settings_file.write_text(json.dumps(dict(settings, themeMode=theme, fastStartup=False)))
        page.reload()
        first = json.loads(page.locator("html[data-first-splash]").get_attribute("data-first-splash", timeout=8000))
        assert first == [theme, color, color], first
        expect(page.locator(".pp-splash-bloom")).to_have_count(0)
        page.keyboard.press("Escape")
        page.locator(".pp-splash").wait_for(state="detached")
        expect(page.locator("html")).to_have_attribute("data-theme", theme)
    print("PASS first visible splash matches saved appearance in both themes")


def check_editor(page):
    page.set_default_timeout(8000)
    page.set_viewport_size({"width": 1320, "height": 807})
    # Startup now shows the sample gallery. Open a one-frame project for the editor checks.
    expect(page.locator(".sample-card")).to_have_count(3)
    page.locator(".project-home-action.primary").click()
    page.get_by_label("工程名称", exact=True).fill("界面测试")
    page.keyboard.press("Enter")
    expect(page.locator(".palette-grid .swatch")).to_have_count(24)
    page.get_by_role("button", name="添加空白帧").click()
    expect(page.get_by_role("button", name="播放实时预览")).to_be_visible()
    expect(page.locator(".palette-grid .swatch").last).to_be_in_viewport(ratio=1)
    expect(page.locator(".inspector-colors")).not_to_have_attribute("data-scroll-more", "true")

    page.keyboard.press("Control+n")
    field = page.get_by_label("工程名称", exact=True)
    expect(field).to_be_focused()
    assert field.evaluate("el => el.selectionStart === 0 && el.selectionEnd === el.value.length")
    footer = page.locator(".dialog-footer button")
    dimensions = """buttons => buttons.map(el => {
        const style = getComputedStyle(el);
        return [style.height, style.borderRadius, style.fontSize];
    })"""
    new_style = footer.evaluate_all(dimensions)
    assert len(new_style) == 2 and new_style[0] == new_style[1]
    page.keyboard.press("Escape")
    page.locator(".pp-frame-tick").first.dblclick()
    expect(page.locator(".pp-timeline-dialog input")).to_be_focused()
    assert footer.evaluate_all(dimensions) == new_style
    page.keyboard.press("Escape")
    page.locator(".pp-timeline-pick").first.click(button="right")
    expect(page.get_by_role("menu", name="时间轴操作")).to_be_visible()
    page.keyboard.press("Escape")

    page.locator(".titlebar-nav").get_by_text("帮助", exact=True).click()
    page.get_by_text("偏好设置", exact=True).click()
    page.get_by_role("radio", name="快捷键", exact=True).click()
    search = page.get_by_label("搜索快捷键", exact=True)
    search.fill("铅笔")
    page.get_by_role("button", name="清空搜索", exact=True).click()
    expect(search).to_be_focused()
    expect(search).to_have_value("")
    page.keyboard.press("Escape")

    # Collapsing the timeline keeps transport controls and restores the user's previous height.
    timeline = page.locator(".pp-timeline")
    height = timeline.bounding_box()["height"]
    page.locator(".pp-timeline-pick").first.click()
    page.get_by_role("radio", name="条状", exact=True).press("ArrowRight")
    expect(page.get_by_role("radio", name="矩阵", exact=True)).to_have_attribute("aria-checked", "true")
    current = page.locator('.pp-timeline-frame[aria-current="true"] .pp-timeline-pick')
    expect(current).to_have_attribute("aria-label", "第 1 帧")
    page.get_by_role("button", name="收起时间轴").click()
    expect(page.locator("#timeline-frames")).to_be_hidden()
    assert height - timeline.bounding_box()["height"] >= 100
    page.get_by_role("button", name="下一帧", exact=True).click()
    expect(page.locator(".pp-timeline-head .count")).to_have_text("2 / 2")
    page.get_by_role("button", name="展开时间轴").click()
    expect(current).to_have_attribute("aria-label", "第 2 帧")
    expect(page.get_by_role("radio", name="矩阵", exact=True)).to_have_attribute("aria-checked", "true")
    assert timeline.bounding_box()["height"] == height
    page.get_by_role("radio", name="条状", exact=True).click()
    print("PASS timeline disclosure, frame stepping, keyboard isolation and view restoration")

    # The shared dialog footer and pane buttons retain their metrics in either appearance.
    for theme in ["light", "dark"]:
        page.locator(".theme-toggle-btn").click()
        expect(page.locator("html")).to_have_attribute("data-theme", theme)
        current_layer = page.locator(".layer-row.current.selected")
        expect(current_layer).to_be_visible()
        expect(current_layer).to_have_css("box-shadow", "none")
        expect(current_layer).not_to_have_css("background-color", "rgba(0, 0, 0, 0)")
        page.locator(".agent-button").click()
        expect(page.locator(".pp-agent-dialog")).to_be_visible()
        assert all(d == new_style[0] for d in footer.evaluate_all(dimensions))
        page.locator(".pp-agent-advanced summary").click()
        expect(page.locator(".pp-agent-advanced .pp-agent-code")).to_be_visible()
        page.keyboard.press("Escape")
    print("PASS Agent shortcut, advanced settings and consistent light/dark control metrics")

    page.set_viewport_size({"width": 850, "height": 720})
    more = page.get_by_role("button", name="下一组工具属性")
    back = page.get_by_role("button", name="上一组工具属性")
    expect(more).to_be_visible()
    more.click()
    expect(back).to_be_enabled()
    back.click()
    expect(back).to_be_disabled()
    page.set_viewport_size({"width": 1320, "height": 807})
    expect(more).not_to_be_visible()
    page.keyboard.press("Control+n")
    page.get_by_label("工程名称", exact=True).fill("背景草图")
    page.keyboard.press("Enter")
    tabs = page.locator(".doc-name")
    expect(tabs).to_have_count(2)
    tabs.last.press("ArrowLeft")
    expect(tabs.first).to_be_focused()
    expect(tabs.first).to_have_attribute("aria-selected", "true")
    page.get_by_role("button", name="所有打开的工程").click()
    page.get_by_role("menuitemcheckbox", name="背景草图").click()
    expect(tabs.last).to_have_attribute("aria-selected", "true")
    print("PASS tool paging, tab keyboard navigation and project list")

    page.set_viewport_size({"width": 500, "height": 480})
    expect(page.locator(".inspector")).to_be_hidden()
    page.locator(".canvas-more").click()
    expect(page.locator(".popup [role=menuitemcheckbox]")).not_to_have_count(0)
    page.keyboard.press("Escape")
    page.get_by_role("button", name="显示或隐藏检查器").click()
    expect(page.locator(".inspector")).to_be_visible()
    expect(page.locator(".doc-tab.current")).to_be_in_viewport(ratio=1)
    for selector in [".docbar", ".controls", ".pp-timeline-head"]:
        assert page.locator(selector).evaluate("""el => {
            const box = el.getBoundingClientRect(), editor = el.closest('.editor').getBoundingClientRect();
            return box.left >= editor.left && box.right <= editor.right;
        }"""), selector
    page.locator(".pp-timeline-onion summary").click()
    expect(page.locator(".pp-timeline-onion-settings")).to_be_in_viewport(ratio=1)
    page.keyboard.press("Escape")
    page.set_viewport_size({"width": 1320, "height": 807})
    expect(page.locator(".inspector")).to_be_visible()
    print("PASS palette, dialog consistency, search, timeline, narrow window and sidebar")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    exe = parser.parse_args().executable.resolve(strict=True)
    with sync_playwright() as pw, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        temp = Path(folder)
        (temp / "settings.json").write_text(json.dumps(dict(
            locale="zh-CN", autoCheckUpdates=False, onboardingCompleted=True, recoveryIntervalSec=0)))
        with editor_session(pw, exe, temp) as (page, _, _):
            check_startup(page, temp / "settings.json")
            check_editor(page)
