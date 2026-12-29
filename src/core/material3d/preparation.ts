import { AppError, type Result } from "../errors";

/** Only race read-only work. Check for interruption between expensive stages.
 * The owner performs the write separately and waits for its actual outcome. */
export async function prepareMaterial<T>(
  signal: AbortSignal, prepare: (interrupted: () => Result<never> | undefined) => Promise<Result<T>>, timeoutMs = 60_000,
): Promise<Result<T>> {
  const cancelled = () => ({ ok: false as const, error: new AppError("CANCELLED", "Cancelled") });
  const timeout = () => ({ ok: false as const, error: new AppError("TIMEOUT", "Material preparation timed out.") });
  if (signal.aborted) return cancelled();
  const deadline = performance.now() + timeoutMs;
  let expired = false;
  const interrupted = () => {
    if (signal.aborted) return cancelled();
    if (expired || performance.now() >= deadline) return timeout();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const stopped = new Promise<Result<T>>(resolve => {
    cancel = () => resolve(cancelled());
    signal.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(() => { expired = true; resolve(timeout()); }, timeoutMs);
  });
  try {
    const result = await Promise.race([prepare(interrupted), stopped]);
    if (signal.aborted) return cancelled();
    // A synchronous decode can keep the timer callback queued past the deadline.
    return result.ok && performance.now() >= deadline ? timeout() : result;
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}
