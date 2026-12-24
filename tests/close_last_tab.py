"""With npm run dev running, run python tests/close_last_tab.py (Playwright + Chrome)."""

from playwright.sync_api import expect, sync_playwright


def check_last_tab(page):
    canvas = page.locator(".board-content canvas[role=img]")
    close = page.locator(".doc-close")
    new_project = page.locator(".empty-workspace .primary")

    expect(page.get_by_role("tab")).to_have_text("未命名精灵")
    expect(page.locator(".pp-splash")).to_have_count(0)
    blank = canvas.evaluate("c => c.toDataURL()")

    def draw():
        page.locator(".canvas-viewport").click()
        expect(page.locator(".doc-dirty")).to_be_visible()
        # Artwork paints the first stroke on the next animation frame.
        page.wait_for_function("([c, blank]) => c.toDataURL() !== blank", arg=[canvas.element_handle(), blank])

    draw()
    drawing = canvas.evaluate("c => c.toDataURL()")

    close.click()
    page.get_by_role("button", name="取消", exact=True).click()
    assert canvas.evaluate("c => c.toDataURL()") == drawing
    page.keyboard.press("Control+z")
    expect(page.locator(".doc-dirty")).to_have_count(0)
    assert canvas.evaluate("c => c.toDataURL()") == blank
    page.keyboard.press("Control+y")
    expect(page.locator(".doc-dirty")).to_be_visible()
    assert canvas.evaluate("c => c.toDataURL()") == drawing
    close.click()
    page.get_by_role("button", name="放弃更改").click()
    expect(new_project).to_be_visible()
    expect(page.locator(".doc-tab")).to_have_count(0)

    new_project.click()
    page.get_by_role("button", name="创建画布").click()
    assert canvas.evaluate("c => c.toDataURL()") == blank
    draw()

    page.reload()
    close.click()
    expect(new_project).to_be_visible()


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome")
        page = browser.new_page(reduced_motion="reduce")
        page.add_init_script("""
            localStorage.setItem('pixelpen.settings', JSON.stringify({locale:'zh-CN', onboardingCompleted:true}));
        """)
        page.goto("http://127.0.0.1:14217/", timeout=120_000)
        check_last_tab(page)
        browser.close()
