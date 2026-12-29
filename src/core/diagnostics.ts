import { isErrorCode } from "./errorCodes";

// Session only. The console, clipboard and log viewer all get the same safe projection.
// Never serialize rejection values, file paths, document data or arbitrary error text.
const capacity = 80;
const entries: Diagnostic[] = [];
let activeTab: string | null = null;

type Diagnostic = Readonly<{
  time: string;
  context: string;
  tabId: string | null;
  message: string;
  stack: string;
  componentStack: string;
}>;

export function setDiagnosticTab(tabId: string | null) {
  activeTab = tabId;
}

function field(input: unknown, key: string): unknown {
  try {
    return input && typeof input === "object" ? Reflect.get(input, key) : undefined;
  } catch {
    return undefined; // A rejected proxy can throw on access. Never inspect it further.
  }
}

function summary(error: unknown) {
  const code = field(error, "code");
  if (isErrorCode(code)) return code;
  const name = field(error, "name");
  const kind = typeof name === "string" && /^(?:Type|Range|Reference|Syntax|URI|Eval|Abort|Timeout|Security|QuotaExceeded|NotAllowed|NotFound|App|Aggregate)?Error$/.test(name)
    ? name : "Error";
  const message = typeof error === "string" ? error : field(error, "message");
  // Only fixed descriptions. Even a browser TypeError can contain user-controlled keys.
  if (typeof message === "string") {
    if (/^Cannot read properties of (?:null|undefined)/.test(message)) return kind + " (missing value)";
    if (/^Maximum call stack size exceeded/.test(message)) return kind + " (stack overflow)";
    if (/^Failed to fetch dynamically imported module|^Could not load editor module/.test(message)) return kind + " (module load)";
    if (/^ResizeObserver loop/.test(message)) return kind + " (resize loop)";
  }
  return kind;
}

function frames(raw: unknown, components = false) {
  if (typeof raw !== "string") return "";
  const lines: string[] = [];
  for (const line of raw.slice(0, 8192).split("\n")) {
    const match = /^\s*at\s+(?:(?:new|async)\s+)?([\w$.]{1,64})(?=\s+\(|$)/.exec(line)
      ?? /^([\w$.]{1,64})@(?:https?|tauri|file):\/\//.exec(line);
    const location = /:(\d{1,8}):(\d{1,8})\)?\s*$/.exec(line);
    if (!location && !(components && match)) continue;
    // Keep function names and line/column, never script URLs or query strings.
    const fn = match && (location || components) ? match[1] : "<anonymous>";
    lines.push(fn + (location ? `:${location[1]}:${location[2]}` : ""));
    if (lines.length >= 12) break;
  }
  return lines.join("\n");
}

/** Context must be a static operation identifier, never a file or an error message. */
export function recordDiagnostic(context: string, error: unknown, tabId: string | null = activeTab, componentStack?: string | null): void {
  const entry: Diagnostic = Object.freeze({
    time: new Date().toISOString(),
    context: context.length <= 80 && /^[a-z][a-z0-9_-]*(?:[.:][a-z][a-z0-9_-]*)*$/i.test(context)
      && !/\.(pxp|png|gif|ase|aseprite|json|wav|mp3|ogg)$/i.test(context) ? context : "application",
    tabId: tabId && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(tabId) ? tabId : tabId ? "other" : null,
    message: summary(error),
    stack: frames(field(error, "stack")),
    componentStack: frames(componentStack, true),
  });
  if (entries.length >= capacity) entries.shift();
  entries.push(entry);
  try {
    console.error("[PixelPen]", entry);
  } catch {
    // A disconnected webview console must not break recovery. The entry is still in memory.
  }
}

export function diagnosticText(): string {
  return JSON.stringify({ version: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev", entries }, null, 2);
}

export function installGlobalDiagnostics(target: Window) {
  const onError = (event: ErrorEvent) => recordDiagnostic("window.error", event.error ?? {
    message: event.message, stack: event.lineno ? `:${event.lineno}:${event.colno}` : "",
  });
  const onRejection = (event: PromiseRejectionEvent) => recordDiagnostic("window.unhandledrejection", event.reason);
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}
