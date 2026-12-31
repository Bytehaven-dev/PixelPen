use serde::Deserialize;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub struct SnapOverlayRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub struct RectPx {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub struct AutoHideEdges {
    pub left: bool,
    pub top: bool,
    pub right: bool,
    pub bottom: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub enum TopEdgeHit {
    TopLeft,
    Top,
    TopRight,
}

/// Converts a CSS-pixel maximize button rectangle into clamped physical client coordinates,
/// leaving `top_guard_px` clear at the top edge when restored for native top-border resize.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn scale_overlay_rect(
    rect: SnapOverlayRect,
    scale_factor: f64,
    top_guard_px: i32,
    client_width: i32,
    client_height: i32,
) -> Option<RectPx> {
    if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
        || !scale_factor.is_finite()
        || scale_factor <= 0.0
        || rect.width <= 0.0
        || rect.height <= 0.0
        || client_width <= 0
        || client_height <= 0
        || top_guard_px >= client_height
    {
        return None;
    }

    let left = (rect.x * scale_factor).round() as i32;
    let top = (rect.y * scale_factor).round() as i32;
    let right = ((rect.x + rect.width) * scale_factor).round() as i32;
    let bottom = ((rect.y + rect.height) * scale_factor).round() as i32;

    let clamped = RectPx {
        left: left.clamp(0, client_width),
        top: top.clamp(top_guard_px.max(0), client_height),
        right: right.clamp(0, client_width),
        bottom: bottom.clamp(0, client_height),
    };

    if clamped.right <= clamped.left || clamped.bottom <= clamped.top {
        None
    } else {
        Some(clamped)
    }
}

/// Computes the maximized client rectangle aligned to `work`, reserving 1px on monitor edges
/// occupied by an auto-hide taskbar so cursor hover still wakes it.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn compute_maximized_work_rect(
    monitor: RectPx,
    work: RectPx,
    autohide: AutoHideEdges,
) -> RectPx {
    let mut result = work;
    if autohide.left && result.left == monitor.left && result.left + 1 < result.right {
        result.left += 1;
    }
    if autohide.top && result.top == monitor.top && result.top + 1 < result.bottom {
        result.top += 1;
    }
    if autohide.right && result.right == monitor.right && result.right - 1 > result.left {
        result.right -= 1;
    }
    if autohide.bottom && result.bottom == monitor.bottom && result.bottom - 1 > result.top {
        result.bottom -= 1;
    }
    result
}

/// Keeps left/right/bottom non-client resize borders calculated by Windows while removing
/// the native caption area on top (leaving 1px DPI-scaled border on Win11 for rounded DWM edge).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn compute_restored_client_rect(
    proposed_top: i32,
    default_calc: RectPx,
    is_win11: bool,
    dpi: u32,
) -> RectPx {
    let top_inset = if is_win11 {
        ((dpi.max(96) as f32 / 96.0).round() as i32).max(1)
    } else {
        0
    };
    RectPx {
        left: default_calc.left,
        top: (proposed_top + top_inset).min(default_calc.bottom),
        right: default_calc.right,
        bottom: default_calc.bottom,
    }
}

/// Resolves hit-test region along the top resize strip of a restored borderless window.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn top_resize_hit_test(
    x: i32,
    y: i32,
    width: i32,
    border_x: i32,
    border_y: i32,
) -> Option<TopEdgeHit> {
    if width <= 0 || border_y <= 0 || x < 0 || x >= width || y < 0 || y >= border_y {
        return None;
    }
    let corner_x = border_x.max(1).min(width / 2);
    if x < corner_x {
        Some(TopEdgeHit::TopLeft)
    } else if x >= width - corner_x {
        Some(TopEdgeHit::TopRight)
    } else {
        Some(TopEdgeHit::Top)
    }
}

pub fn setup(app: &tauri::App) {
    use crate::settings::{self, ThemeMode};
    use tauri::{Manager, Theme, window::Color};

    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    // Keep the native window and WebView the same color as --bg-app from the first frame.
    let light = match settings::startup_theme(app.handle()) {
        ThemeMode::Light => true,
        ThemeMode::Dark => false,
        ThemeMode::System => matches!(window.theme(), Ok(Theme::Light)),
    };
    let background = if light {
        Color(0xee, 0xee, 0xf0, 255)
    } else {
        Color(0x22, 0x22, 0x24, 255)
    };
    let _ = window.set_background_color(Some(background));

    #[cfg(target_os = "windows")]
    win32::setup_main_window(&window, light);

    let _ = window.show();
}

#[tauri::command]
pub fn set_snap_overlay_rect(
    window: tauri::WebviewWindow,
    rect: Option<SnapOverlayRect>,
) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        win32::set_snap_overlay_rect(window, rect)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, rect);
        Ok(false)
    }
}

#[cfg(target_os = "windows")]
mod win32 {
    use std::cell::Cell;
    use std::ptr::{null, null_mut};
    use std::sync::OnceLock;

    use serde::Serialize;
    use tauri::Emitter;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWCP_ROUND, DWMWA_CAPTION_COLOR,
        DWMWA_TEXT_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, ScreenToClient, ValidateRect, MONITORINFO,
        MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Controls::{HOVER_DEFAULT, MARGINS};
    use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        IsWindowEnabled, TrackMouseEvent, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT,
    };
    use windows_sys::Win32::UI::Shell::{
        DefSubclassProc, RemoveWindowSubclass, SHAppBarMessage, SetWindowSubclass, ABE_BOTTOM,
        ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETAUTOHIDEBAREX, APPBARDATA,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetSystemMetrics,
        GetWindowLongPtrW, IsWindowVisible, IsZoomed, PostMessageW, RegisterClassExW,
        SendMessageW, SetWindowLongPtrW, SetWindowPos, ShowWindow, CREATESTRUCTW, GWL_STYLE,
        GWLP_USERDATA, HTBOTTOM, HTBOTTOMLEFT, HTBOTTOMRIGHT, HTLEFT, HTMAXBUTTON, HTRIGHT,
        HTTOP, HTTOPLEFT, HTTOPRIGHT, HTTRANSPARENT, HWND_TOP, NCCALCSIZE_PARAMS, SC_MAXIMIZE,
        SC_RESTORE, SM_CXFRAME, SM_CXPADDEDBORDER, SM_CYFRAME, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE,
        WM_APP, WM_CREATE, WM_DPICHANGED, WM_ENABLE, WM_ERASEBKGND, WM_NCCALCSIZE, WM_NCDESTROY,
        WM_NCHITTEST, WM_NCLBUTTONDOWN, WM_NCLBUTTONUP, WM_NCMOUSELEAVE, WM_NCMOUSEMOVE,
        WM_NCRBUTTONUP, WM_PAINT, WM_SIZE, WM_SYSCOMMAND, WNDCLASSEXW, WS_CHILD, WS_CLIPSIBLINGS,
        WS_EX_NOACTIVATE, WS_EX_NOREDIRECTIONBITMAP, WS_THICKFRAME,
    };

    use super::{
        compute_maximized_work_rect, compute_restored_client_rect, scale_overlay_rect,
        top_resize_hit_test, AutoHideEdges, RectPx, SnapOverlayRect, TopEdgeHit,
    };

    const SUBCLASS_ID: usize = 0x5050_5746;
    const WM_APP_UPDATE_SNAP_RECT: u32 = WM_APP + 141;

    // Null-terminated UTF-16 class names for internal helper child windows.
    const SNAP_CLASS: &[u16] = &[
        b'P' as u16, b'i' as u16, b'x' as u16, b'e' as u16, b'l' as u16, b'P' as u16,
        b'e' as u16, b'n' as u16, b'S' as u16, b'n' as u16, b'a' as u16, b'p' as u16,
        b'M' as u16, b'a' as u16, b'x' as u16, 0,
    ];
    const STRIP_CLASS: &[u16] = &[
        b'P' as u16, b'i' as u16, b'x' as u16, b'e' as u16, b'l' as u16, b'P' as u16,
        b'e' as u16, b'n' as u16, b'T' as u16, b'o' as u16, b'p' as u16, b'R' as u16,
        b'e' as u16, b's' as u16, b'i' as u16, b'z' as u16, b'e' as u16, 0,
    ];

    #[derive(Clone, Copy, Serialize)]
    struct MaxButtonStatePayload {
        hover: bool,
        active: bool,
    }

    struct ParentSubclassData {
        strip_hwnd: HWND,
        snap_hwnd: HWND,
        snap_logical: Cell<Option<SnapOverlayRect>>,
        snap_physical: Cell<Option<RectPx>>,
    }

    struct SnapOverlayData {
        parent: HWND,
        window: Option<tauri::WebviewWindow>,
        hover: Cell<bool>,
        active: Cell<bool>,
    }

    struct TopStripData {
        parent: HWND,
    }

    /// Guard FFI window procedures so a Rust panic never unwinds across Win32.
    fn guard_wndproc(fallback: LRESULT, work: impl FnOnce() -> LRESULT) -> LRESULT {
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
            Ok(result) => result,
            Err(_) => {
                crate::diagnostics::record("window_frame.wndproc.panic");
                fallback
            }
        }
    }

    /// Transfer Box ownership into `WM_CREATE` via a stack slot so a failure
    /// either before `WM_CREATE` (slot still `Some`) or after `WM_CREATE`
    /// (`WM_NCDESTROY` already freed it) never leaks or double-frees.
    unsafe fn take_create_box<T>(lparam: LPARAM) -> *mut T {
        let cs = unsafe { &*(lparam as *const CREATESTRUCTW) };
        let slot = cs.lpCreateParams as *mut Option<Box<T>>;
        if slot.is_null() {
            return null_mut();
        }
        unsafe { (*slot).take() }
            .map_or(null_mut(), Box::into_raw)
    }

    #[repr(C)]
    struct OsVersionInfoExW {
        dw_os_version_info_size: u32,
        dw_major_version: u32,
        dw_minor_version: u32,
        dw_build_number: u32,
        dw_platform_id: u32,
        sz_csd_version: [u16; 128],
        w_service_pack_major: u16,
        w_service_pack_minor: u16,
        w_suite_mask: u16,
        w_product_type: u8,
        w_reserved: u8,
    }

    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn RtlGetVersion(lp_version_information: *mut OsVersionInfoExW) -> i32;
    }

    fn is_windows_11() -> bool {
        static IS_WIN11: OnceLock<bool> = OnceLock::new();
        *IS_WIN11.get_or_init(|| {
            let mut info = OsVersionInfoExW {
                dw_os_version_info_size: std::mem::size_of::<OsVersionInfoExW>() as u32,
                dw_major_version: 0,
                dw_minor_version: 0,
                dw_build_number: 0,
                dw_platform_id: 0,
                sz_csd_version: [0; 128],
                w_service_pack_major: 0,
                w_service_pack_minor: 0,
                w_suite_mask: 0,
                w_product_type: 0,
                w_reserved: 0,
            };
            let status = unsafe { RtlGetVersion(&mut info) };
            status == 0
                && (info.dw_major_version > 10
                    || (info.dw_major_version == 10 && info.dw_build_number >= 22000))
        })
    }

    fn hwnd_dpi(hwnd: HWND) -> u32 {
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        if dpi == 0 {
            96
        } else {
            dpi
        }
    }

    fn get_x_lparam(lparam: LPARAM) -> i32 {
        ((lparam as usize) & 0xFFFF) as u16 as i16 as i32
    }

    fn get_y_lparam(lparam: LPARAM) -> i32 {
        (((lparam as usize) & 0xFFFF_0000) >> 16) as u16 as i16 as i32
    }

    fn rect_from_win32(rect: RECT) -> RectPx {
        RectPx {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        }
    }

    fn win32_from_rect(rect: RectPx) -> RECT {
        RECT {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
        }
    }

    fn has_autohide_bar(edge: u32, monitor_rect: RECT) -> bool {
        let mut data = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: null_mut(),
            uCallbackMessage: 0,
            uEdge: edge,
            rc: monitor_rect,
            lParam: 0,
        };
        unsafe { SHAppBarMessage(ABM_GETAUTOHIDEBAREX, &mut data) != 0 }
    }

    fn is_fullscreen_style(hwnd: HWND) -> bool {
        let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) } as u32;
        (style & WS_THICKFRAME) == 0
    }

    fn top_resize_strip_height(hwnd: HWND) -> i32 {
        let dpi = hwnd_dpi(hwnd);
        let frame_y = unsafe { GetSystemMetricsForDpi(SM_CYFRAME, dpi) };
        if frame_y > 0 {
            frame_y
        } else {
            unsafe { GetSystemMetrics(SM_CYFRAME) }.max(4)
        }
    }

    fn corner_resize_width(hwnd: HWND) -> i32 {
        let dpi = hwnd_dpi(hwnd);
        let frame_x = unsafe { GetSystemMetricsForDpi(SM_CXFRAME, dpi) };
        let padded_x = unsafe { GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi) };
        (frame_x + padded_x).max(8)
    }

    fn register_classes() {
        static REGISTERED: OnceLock<()> = OnceLock::new();
        REGISTERED.get_or_init(|| unsafe {
            let instance = GetModuleHandleW(null());
            let snap_class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: 0,
                lpfnWndProc: Some(snap_overlay_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: instance,
                hIcon: null_mut(),
                hCursor: null_mut(),
                hbrBackground: null_mut(),
                lpszMenuName: null(),
                lpszClassName: SNAP_CLASS.as_ptr(),
                hIconSm: null_mut(),
            };
            RegisterClassExW(&snap_class);

            let strip_class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: 0,
                lpfnWndProc: Some(top_strip_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: instance,
                hIcon: null_mut(),
                hCursor: null_mut(),
                hbrBackground: null_mut(),
                lpszMenuName: null(),
                lpszClassName: STRIP_CLASS.as_ptr(),
                hIconSm: null_mut(),
            };
            RegisterClassExW(&strip_class);
        });
    }

    fn sync_top_strip(parent: HWND, strip: HWND) {
        if strip.is_null() {
            return;
        }
        unsafe {
            if IsZoomed(parent) != 0 || is_fullscreen_style(parent) || IsWindowEnabled(parent) == 0
            {
                ShowWindow(strip, SW_HIDE);
                return;
            }
            let mut client = std::mem::zeroed::<RECT>();
            if GetClientRect(parent, &mut client) == 0 {
                return;
            }
            let width = client.right - client.left;
            let height = top_resize_strip_height(parent);
            if width <= 0 || height <= 0 {
                ShowWindow(strip, SW_HIDE);
                return;
            }
            SetWindowPos(
                strip,
                HWND_TOP,
                0,
                0,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
            );
        }
    }

    /// Returns `true` when `sync_top_strip` was already refreshed as part of
    /// keeping the resize strip stacked above the maximize overlay.
    fn sync_snap_overlay(parent: HWND, data: &ParentSubclassData) -> bool {
        if data.snap_hwnd.is_null() {
            return false;
        }
        let logical = data.snap_logical.get();
        let enabled = unsafe { IsWindowEnabled(parent) != 0 } && !is_fullscreen_style(parent);
        let Some(rect) = logical.filter(|_| enabled) else {
            data.snap_physical.set(None);
            unsafe {
                ShowWindow(data.snap_hwnd, SW_HIDE);
            }
            return false;
        };

        let mut client = unsafe { std::mem::zeroed::<RECT>() };
        if unsafe { GetClientRect(parent, &mut client) } == 0 {
            return false;
        }
        let client_width = client.right - client.left;
        let client_height = client.bottom - client.top;
        let scale = hwnd_dpi(parent) as f64 / 96.0;
        let top_guard = if unsafe { IsZoomed(parent) != 0 } {
            0
        } else {
            top_resize_strip_height(parent)
        };

        let Some(physical) =
            scale_overlay_rect(rect, scale, top_guard, client_width, client_height)
        else {
            data.snap_physical.set(None);
            unsafe {
                ShowWindow(data.snap_hwnd, SW_HIDE);
            }
            return false;
        };

        data.snap_physical.set(Some(physical));
        unsafe {
            SetWindowPos(
                data.snap_hwnd,
                HWND_TOP,
                physical.left,
                physical.top,
                physical.right - physical.left,
                physical.bottom - physical.top,
                SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
            );
        }
        // Keep the thin top resize strip above the button strip when restored.
        sync_top_strip(parent, data.strip_hwnd);
        true
    }

    pub fn setup_main_window(window: &tauri::WebviewWindow, light: bool) {
        let Ok(handle) = window.hwnd() else {
            return;
        };
        let hwnd = handle.0 as HWND;
        let win11 = is_windows_11();

        let dark_mode = u32::from(!light);
        // DWM uses BGR, unlike CSS.
        let caption_color = if light { 0x00fb_fafa } else { 0x0033_3030 };
        let text_color = if light { 0x001f_1d1d } else { 0x00f7_f5f5 };
        unsafe {
            for (attribute, value) in [
                (DWMWA_USE_IMMERSIVE_DARK_MODE as u32, dark_mode),
                (DWMWA_CAPTION_COLOR as u32, caption_color),
                (DWMWA_TEXT_COLOR as u32, text_color),
            ] {
                DwmSetWindowAttribute(
                    hwnd,
                    attribute,
                    std::ptr::from_ref(&value).cast(),
                    std::mem::size_of_val(&value) as u32,
                );
            }
            if win11 {
                let corner = DWMWCP_ROUND as u32;
                DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                    std::ptr::from_ref(&corner).cast(),
                    std::mem::size_of_val(&corner) as u32,
                );
            }
            let margins = MARGINS {
                cxLeftWidth: 0,
                cxRightWidth: 0,
                cyTopHeight: 1,
                cyBottomHeight: 0,
            };
            DwmExtendFrameIntoClientArea(hwnd, &margins);
        }

        register_classes();
        let instance = unsafe { GetModuleHandleW(null()) };

        let mut strip_slot = Some(Box::new(TopStripData { parent: hwnd }));
        let strip_hwnd = unsafe {
            CreateWindowExW(
                WS_EX_NOREDIRECTIONBITMAP | WS_EX_NOACTIVATE,
                STRIP_CLASS.as_ptr(),
                null(),
                WS_CHILD | WS_CLIPSIBLINGS,
                0,
                0,
                0,
                0,
                hwnd,
                null_mut(),
                instance,
                (&raw mut strip_slot).cast(),
            )
        };
        drop(strip_slot);

        let snap_hwnd = if win11 {
            let mut snap_slot = Some(Box::new(SnapOverlayData {
                parent: hwnd,
                window: Some(window.clone()),
                hover: Cell::new(false),
                active: Cell::new(false),
            }));
            let child = unsafe {
                CreateWindowExW(
                    WS_EX_NOREDIRECTIONBITMAP | WS_EX_NOACTIVATE,
                    SNAP_CLASS.as_ptr(),
                    null(),
                    WS_CHILD | WS_CLIPSIBLINGS,
                    0,
                    0,
                    0,
                    0,
                    hwnd,
                    null_mut(),
                    instance,
                    (&raw mut snap_slot).cast(),
                )
            };
            drop(snap_slot);
            child
        } else {
            null_mut()
        };

        let subclass_data = Box::into_raw(Box::new(ParentSubclassData {
            strip_hwnd,
            snap_hwnd,
            snap_logical: Cell::new(None),
            snap_physical: Cell::new(None),
        }));

        let ok = unsafe {
            SetWindowSubclass(
                hwnd,
                Some(main_subclass_proc),
                SUBCLASS_ID,
                subclass_data as usize,
            )
        };
        if ok == 0 {
            unsafe {
                drop(Box::from_raw(subclass_data));
                if !snap_hwnd.is_null() {
                    DestroyWindow(snap_hwnd);
                }
                if !strip_hwnd.is_null() {
                    DestroyWindow(strip_hwnd);
                }
            }
            return;
        }

        unsafe {
            SetWindowPos(
                hwnd,
                null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        sync_top_strip(hwnd, strip_hwnd);
    }

    pub fn set_snap_overlay_rect(
        window: tauri::WebviewWindow,
        rect: Option<SnapOverlayRect>,
    ) -> Result<bool, String> {
        if !is_windows_11() {
            return Ok(false);
        }
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                let Ok(handle) = target.hwnd() else {
                    return;
                };
                let hwnd = handle.0 as HWND;
                let ptr = rect.as_ref().map_or(0, |value| std::ptr::from_ref(value) as LPARAM);
                unsafe {
                    SendMessageW(hwnd, WM_APP_UPDATE_SNAP_RECT, usize::from(rect.is_some()), ptr);
                }
            })
            .map_err(|err| err.to_string())?;
        Ok(true)
    }

    unsafe extern "system" fn main_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid_subclass: usize,
        dw_ref_data: usize,
    ) -> LRESULT {
        guard_wndproc(0, || {
            let data_ptr = dw_ref_data as *mut ParentSubclassData;
            if data_ptr.is_null() {
                return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
            }
            let data = unsafe { &*data_ptr };

            match msg {
                WM_NCCALCSIZE if wparam != 0 => {
                    if is_fullscreen_style(hwnd) {
                        return 0;
                    }
                    let params = unsafe { &mut *(lparam as *mut NCCALCSIZE_PARAMS) };
                    if unsafe { IsZoomed(hwnd) != 0 } {
                        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
                        let mut info = MONITORINFO {
                            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                            rcMonitor: unsafe { std::mem::zeroed() },
                            rcWork: unsafe { std::mem::zeroed() },
                            dwFlags: 0,
                        };
                        if unsafe { GetMonitorInfoW(monitor, &mut info) } != 0 {
                            let autohide = AutoHideEdges {
                                left: info.rcWork.left == info.rcMonitor.left
                                    && has_autohide_bar(ABE_LEFT, info.rcMonitor),
                                top: info.rcWork.top == info.rcMonitor.top
                                    && has_autohide_bar(ABE_TOP, info.rcMonitor),
                                right: info.rcWork.right == info.rcMonitor.right
                                    && has_autohide_bar(ABE_RIGHT, info.rcMonitor),
                                bottom: info.rcWork.bottom == info.rcMonitor.bottom
                                    && has_autohide_bar(ABE_BOTTOM, info.rcMonitor),
                            };
                            let work = compute_maximized_work_rect(
                                rect_from_win32(info.rcMonitor),
                                rect_from_win32(info.rcWork),
                                autohide,
                            );
                            params.rgrc[0] = win32_from_rect(work);
                        }
                        return 0;
                    }

                    let proposed_top = params.rgrc[0].top;
                    let _ = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
                    let default_calc = rect_from_win32(params.rgrc[0]);
                    let adjusted = compute_restored_client_rect(
                        proposed_top,
                        default_calc,
                        is_windows_11(),
                        hwnd_dpi(hwnd),
                    );
                    params.rgrc[0] = win32_from_rect(adjusted);
                    return 0;
                }

                WM_NCHITTEST => {
                    if let Some(overlay_rect) = data.snap_physical.get() {
                        if !data.snap_hwnd.is_null() && unsafe { IsWindowVisible(data.snap_hwnd) != 0 }
                        {
                            let mut pt = POINT {
                                x: get_x_lparam(lparam),
                                y: get_y_lparam(lparam),
                            };
                            if unsafe { ScreenToClient(hwnd, &mut pt) } != 0
                                && pt.x >= overlay_rect.left
                                && pt.x < overlay_rect.right
                                && pt.y >= overlay_rect.top
                                && pt.y < overlay_rect.bottom
                            {
                                return HTMAXBUTTON as LRESULT;
                            }
                        }
                    }
                }

                WM_APP_UPDATE_SNAP_RECT => {
                    let next = if wparam != 0 && lparam != 0 {
                        Some(unsafe { *(lparam as *const SnapOverlayRect) })
                    } else {
                        None
                    };
                    data.snap_logical.set(next);
                    sync_snap_overlay(hwnd, data);
                    return 0;
                }

                WM_SIZE | WM_DPICHANGED | WM_ENABLE => {
                    let result = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
                    if !sync_snap_overlay(hwnd, data) {
                        sync_top_strip(hwnd, data.strip_hwnd);
                    }
                    return result;
                }

                WM_NCDESTROY => {
                    let result = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
                    unsafe {
                        let _ = RemoveWindowSubclass(hwnd, Some(main_subclass_proc), SUBCLASS_ID);
                        drop(Box::from_raw(data_ptr));
                    }
                    return result;
                }

                _ => {}
            }

            unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
        })
    }

    fn update_max_state(
        state: &SnapOverlayData,
        hover: bool,
        active: bool,
    ) -> Option<(tauri::WebviewWindow, MaxButtonStatePayload)> {
        if state.hover.get() == hover && state.active.get() == active {
            return None;
        }
        state.hover.set(hover);
        state.active.set(active);
        state
            .window
            .clone()
            .map(|window| (window, MaxButtonStatePayload { hover, active }))
    }

    fn emit_max_state(pending: Option<(tauri::WebviewWindow, MaxButtonStatePayload)>) {
        if let Some((window, payload)) = pending {
            let _ = window.emit("pixelpen://max-button-state", payload);
        }
    }

    unsafe extern "system" fn snap_overlay_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        guard_wndproc(0, || match msg {
            WM_CREATE => {
                let data_ptr = unsafe { take_create_box::<SnapOverlayData>(lparam) };
                unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, data_ptr as isize) };
                0
            }
            WM_ERASEBKGND => 1,
            WM_PAINT => {
                unsafe { ValidateRect(hwnd, null()) };
                0
            }
            WM_NCHITTEST => {
                let data_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut SnapOverlayData;
                if let Some(parent) = unsafe { data_ptr.as_ref() }.map(|data| data.parent) {
                    if unsafe { IsWindowEnabled(parent) == 0 } {
                        return HTTRANSPARENT as LRESULT;
                    }
                    return HTMAXBUTTON as LRESULT;
                }
                HTTRANSPARENT as LRESULT
            }
            WM_NCMOUSEMOVE => {
                let data_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut SnapOverlayData;
                let (need_track, pending) = if let Some(data) = unsafe { data_ptr.as_ref() } {
                    let need_track = !data.hover.get();
                    let pending = update_max_state(data, true, data.active.get());
                    (need_track, pending)
                } else {
                    (false, None)
                };
                if need_track {
                    let mut tme = TRACKMOUSEEVENT {
                        cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE | TME_NONCLIENT,
                        hwndTrack: hwnd,
                        dwHoverTime: HOVER_DEFAULT,
                    };
                    unsafe { TrackMouseEvent(&mut tme) };
                }
                emit_max_state(pending);
                0
            }
            WM_NCMOUSELEAVE => {
                let data_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut SnapOverlayData;
                let pending = unsafe { data_ptr.as_ref() }
                    .and_then(|data| update_max_state(data, false, false));
                emit_max_state(pending);
                0
            }
            WM_NCLBUTTONDOWN => {
                if wparam == HTMAXBUTTON as usize {
                    let data_ptr =
                        unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut SnapOverlayData;
                    let pending = unsafe { data_ptr.as_ref() }
                        .and_then(|data| update_max_state(data, true, true));
                    emit_max_state(pending);
                    return 0;
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_NCLBUTTONUP => {
                if wparam == HTMAXBUTTON as usize {
                    let data_ptr =
                        unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut SnapOverlayData;
                    let (pending, parent) = if let Some(data) = unsafe { data_ptr.as_ref() } {
                        let was_active = data.active.get();
                        let pending = update_max_state(data, data.hover.get(), false);
                        (pending, was_active.then_some(data.parent))
                    } else {
                        (None, None)
                    };
                    emit_max_state(pending);
                    if let Some(parent) = parent {
                        let cmd = if unsafe { IsZoomed(parent) != 0 } {
                            SC_RESTORE
                        } else {
                            SC_MAXIMIZE
                        };
                        unsafe { PostMessageW(parent, WM_SYSCOMMAND, cmd as usize, 0) };
                    }
                    return 0;
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_NCRBUTTONUP => {
                let data_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut SnapOverlayData;
                if let Some(parent) = unsafe { data_ptr.as_ref() }.map(|data| data.parent) {
                    unsafe { PostMessageW(parent, WM_NCRBUTTONUP, wparam, lparam) };
                    return 0;
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_NCDESTROY => {
                let data_ptr =
                    unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut SnapOverlayData;
                if !data_ptr.is_null() {
                    unsafe {
                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                        drop(Box::from_raw(data_ptr));
                    }
                }
                0
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        })
    }

    unsafe extern "system" fn top_strip_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        guard_wndproc(0, || match msg {
            WM_CREATE => {
                let data_ptr = unsafe { take_create_box::<TopStripData>(lparam) };
                unsafe { SetWindowLongPtrW(hwnd, GWLP_USERDATA, data_ptr as isize) };
                0
            }
            WM_ERASEBKGND => 1,
            WM_PAINT => {
                unsafe { ValidateRect(hwnd, null()) };
                0
            }
            WM_NCHITTEST => {
                let data_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut TopStripData;
                let Some(parent) = (unsafe { data_ptr.as_ref() }).map(|data| data.parent) else {
                    return HTTRANSPARENT as LRESULT;
                };
                if unsafe { IsZoomed(parent) != 0 || IsWindowEnabled(parent) == 0 } {
                    return HTTRANSPARENT as LRESULT;
                }
                let mut pt = POINT {
                    x: get_x_lparam(lparam),
                    y: get_y_lparam(lparam),
                };
                let mut rect = unsafe { std::mem::zeroed::<RECT>() };
                if unsafe { ScreenToClient(hwnd, &mut pt) == 0 || GetClientRect(hwnd, &mut rect) == 0 }
                {
                    return HTTRANSPARENT as LRESULT;
                }
                let width = rect.right - rect.left;
                let height = rect.bottom - rect.top;
                let corner_x = corner_resize_width(parent);
                match top_resize_hit_test(pt.x, pt.y, width, corner_x, height) {
                    Some(TopEdgeHit::TopLeft) => HTTOPLEFT as LRESULT,
                    Some(TopEdgeHit::Top) => HTTOP as LRESULT,
                    Some(TopEdgeHit::TopRight) => HTTOPRIGHT as LRESULT,
                    None => HTTRANSPARENT as LRESULT,
                }
            }
            WM_NCLBUTTONDOWN => {
                let data_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut TopStripData;
                if let Some(parent) = unsafe { data_ptr.as_ref() }.map(|data| data.parent) {
                    let hit = wparam as u32;
                    if hit == HTTOP
                        || hit == HTTOPLEFT
                        || hit == HTTOPRIGHT
                        || hit == HTLEFT
                        || hit == HTRIGHT
                        || hit == HTBOTTOM
                        || hit == HTBOTTOMLEFT
                        || hit == HTBOTTOMRIGHT
                    {
                        unsafe { PostMessageW(parent, WM_NCLBUTTONDOWN, wparam, lparam) };
                        return 0;
                    }
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_NCDESTROY => {
                let data_ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *mut TopStripData;
                if !data_ptr.is_null() {
                    unsafe {
                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                        drop(Box::from_raw(data_ptr));
                    }
                }
                0
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        })
    }

    #[cfg(test)]
    mod win32_tests {
        use super::*;
        use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            DestroyWindow, GetWindowRect, WS_OVERLAPPEDWINDOW,
        };

        const STATIC_CLASS: &[u16] = &[
            b'S' as u16, b'T' as u16, b'A' as u16, b'T' as u16, b'I' as u16, b'C' as u16, 0,
        ];
        const TEST_TITLE: &[u16] = &[b'T' as u16, b'e' as u16, b's' as u16, b't' as u16, 0];

        struct TestHwnd(HWND);
        impl Drop for TestHwnd {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe { DestroyWindow(self.0) };
                }
            }
        }

        fn hit_test_screen(hwnd: HWND, x: i32, y: i32) -> isize {
            let lparam = ((x as u16 as usize) | ((y as u16 as usize) << 16)) as LPARAM;
            unsafe { SendMessageW(hwnd, WM_NCHITTEST, 0, lparam) }
        }

        #[test]
        fn win32_subclass_removes_caption_and_creates_hit_test_overlays() {
            register_classes();
            let instance = unsafe { GetModuleHandleW(null()) };
            let parent = unsafe {
                CreateWindowExW(
                    0,
                    STATIC_CLASS.as_ptr(),
                    TEST_TITLE.as_ptr(),
                    WS_OVERLAPPEDWINDOW,
                    100,
                    100,
                    600,
                    400,
                    null_mut(),
                    null_mut(),
                    instance,
                    null(),
                )
            };
            assert!(!parent.is_null());
            let _guard = TestHwnd(parent);

            let mut strip_slot = Some(Box::new(TopStripData { parent }));
            let strip_hwnd = unsafe {
                CreateWindowExW(
                    WS_EX_NOREDIRECTIONBITMAP | WS_EX_NOACTIVATE,
                    STRIP_CLASS.as_ptr(),
                    null(),
                    WS_CHILD | WS_CLIPSIBLINGS,
                    0,
                    0,
                    0,
                    0,
                    parent,
                    null_mut(),
                    instance,
                    (&raw mut strip_slot).cast(),
                )
            };
            assert!(!strip_hwnd.is_null());
            assert!(strip_slot.is_none());

            let mut snap_slot = Some(Box::new(SnapOverlayData {
                parent,
                window: None,
                hover: Cell::new(false),
                active: Cell::new(false),
            }));
            let snap_hwnd = unsafe {
                CreateWindowExW(
                    WS_EX_NOREDIRECTIONBITMAP | WS_EX_NOACTIVATE,
                    SNAP_CLASS.as_ptr(),
                    null(),
                    WS_CHILD | WS_CLIPSIBLINGS,
                    0,
                    0,
                    0,
                    0,
                    parent,
                    null_mut(),
                    instance,
                    (&raw mut snap_slot).cast(),
                )
            };
            assert!(!snap_hwnd.is_null());
            assert!(snap_slot.is_none());

            let subclass_data = Box::into_raw(Box::new(ParentSubclassData {
                strip_hwnd,
                snap_hwnd,
                snap_logical: Cell::new(Some(SnapOverlayRect {
                    x: 500.0,
                    y: 0.0,
                    width: 44.0,
                    height: 38.0,
                })),
                snap_physical: Cell::new(None),
            }));
            let ok = unsafe {
                SetWindowSubclass(parent, Some(main_subclass_proc), SUBCLASS_ID, subclass_data as usize)
            };
            assert_ne!(ok, 0);

            unsafe {
                SetWindowPos(
                    parent,
                    null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }

            let mut win_rect = unsafe { std::mem::zeroed::<RECT>() };
            unsafe { GetWindowRect(parent, &mut win_rect) };
            let mut client_origin = POINT { x: 0, y: 0 };
            unsafe { ClientToScreen(parent, &mut client_origin) };

            let top_diff = client_origin.y - win_rect.top;
            assert!(
                top_diff <= 4,
                "expected caption removed on top, got top_diff={top_diff}"
            );

            // Sync overlays explicitly and test WM_NCHITTEST on both overlays.
            unsafe { sync_snap_overlay(parent, &*subclass_data) };
            let mut pt = POINT { x: 1, y: 1 };
            unsafe { ClientToScreen(strip_hwnd, &mut pt) };
            assert_eq!(hit_test_screen(strip_hwnd, pt.x, pt.y), HTTOPLEFT as isize);

            let mut snap_pt = POINT { x: 5, y: 5 };
            unsafe { ClientToScreen(snap_hwnd, &mut snap_pt) };
            assert_eq!(hit_test_screen(snap_hwnd, snap_pt.x, snap_pt.y), HTMAXBUTTON as isize);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scale_overlay_rect_respects_dpi_and_top_guard() {
        let rect = SnapOverlayRect {
            x: 1232.0,
            y: 0.0,
            width: 44.0,
            height: 38.0,
        };
        let scaled = scale_overlay_rect(rect, 1.5, 5, 1980, 1200).unwrap();
        assert_eq!(
            scaled,
            RectPx {
                left: 1848,
                top: 5,
                right: 1914,
                bottom: 57,
            }
        );

        assert_eq!(scale_overlay_rect(rect, 0.0, 0, 1000, 1000), None);
        // The Win32 callback can run while a resize leaves no space below the guard.
        assert_eq!(scale_overlay_rect(rect, 1.0, 8, 1980, 1), None);
        assert_eq!(
            scale_overlay_rect(
                SnapOverlayRect {
                    x: 10.0,
                    y: 0.0,
                    width: 0.0,
                    height: 38.0
                },
                1.0,
                0,
                1000,
                1000
            ),
            None
        );
    }

    #[test]
    fn maximized_work_rect_insets_only_matching_autohide_edges() {
        let monitor = RectPx {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        let work = RectPx {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        let adjusted = compute_maximized_work_rect(
            monitor,
            work,
            AutoHideEdges {
                left: false,
                top: false,
                right: false,
                bottom: true,
            },
        );
        assert_eq!(
            adjusted,
            RectPx {
                left: 0,
                top: 0,
                right: 1920,
                bottom: 1079,
            }
        );

        let regular_work = RectPx {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1032,
        };
        assert_eq!(
            compute_maximized_work_rect(
                monitor,
                regular_work,
                AutoHideEdges {
                    left: false,
                    top: false,
                    right: false,
                    bottom: true,
                }
            ),
            regular_work
        );
    }

    #[test]
    fn restored_client_rect_removes_caption_while_preserving_resize_frames() {
        let default_calc = RectPx {
            left: 108,
            top: 131,
            right: 1412,
            bottom: 902,
        };
        assert_eq!(
            compute_restored_client_rect(100, default_calc, true, 96),
            RectPx {
                left: 108,
                top: 101,
                right: 1412,
                bottom: 902,
            }
        );
        assert_eq!(
            compute_restored_client_rect(100, default_calc, true, 144),
            RectPx {
                left: 108,
                top: 102,
                right: 1412,
                bottom: 902,
            }
        );
        assert_eq!(
            compute_restored_client_rect(100, default_calc, false, 96),
            RectPx {
                left: 108,
                top: 100,
                right: 1412,
                bottom: 902,
            }
        );
    }

    #[test]
    fn top_resize_hit_test_distinguishes_corners_and_center() {
        assert_eq!(
            top_resize_hit_test(0, 1, 1000, 12, 4),
            Some(TopEdgeHit::TopLeft)
        );
        assert_eq!(
            top_resize_hit_test(500, 2, 1000, 12, 4),
            Some(TopEdgeHit::Top)
        );
        assert_eq!(
            top_resize_hit_test(995, 3, 1000, 12, 4),
            Some(TopEdgeHit::TopRight)
        );
        assert_eq!(top_resize_hit_test(500, 4, 1000, 12, 4), None);
    }
}
