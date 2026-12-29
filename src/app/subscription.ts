import { recordDiagnostic } from "../core/diagnostics";

/** Observe setup immediately, including when a component unmounts before registration finishes. */
export function trackSubscription(context: string, pending: Promise<() => void>, failed?: (reason: unknown) => void) {
  const ready = pending.catch(error => {
    recordDiagnostic(context, error, null);
    try { failed?.(error); }
    catch (failure) { recordDiagnostic(context + ".notice", failure, null); }
  });
  return () => {
    void ready.then(stop => stop?.()).catch(error => recordDiagnostic(context + ".release", error, null));
  };
}
