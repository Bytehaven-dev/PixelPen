import { createRoot } from "react-dom/client";
import { App } from "./App";
import { RootBoundary } from "./components/RootBoundary";
import { PanelBoundary } from "./components/PanelBoundary";
import { installMotionPreference } from "./components/ui/motionPreference";
import { installGlobalDiagnostics, recordDiagnostic } from "./core/diagnostics";
import "./style.css";

const uninstall = installGlobalDiagnostics(window);
if (import.meta.hot) import.meta.hot.dispose(uninstall);

const removeMotionPreference = installMotionPreference();
if (import.meta.hot) import.meta.hot.dispose(removeMotionPreference);

createRoot(document.getElementById("root")!, {
  // Our boundaries log in componentDidCatch. React's default console handler prints raw errors.
  onCaughtError(error, info) {
    if (!(info.errorBoundary instanceof PanelBoundary || info.errorBoundary instanceof RootBoundary)) {
      recordDiagnostic("react.caught", error, undefined, info.componentStack);
    }
  },
  onUncaughtError: (error, info) => recordDiagnostic("react.uncaught", error, undefined, info.componentStack),
  onRecoverableError: (error, info) => recordDiagnostic("react.recovered", error, undefined, info.componentStack),
}).render(<RootBoundary><App /></RootBoundary>);
