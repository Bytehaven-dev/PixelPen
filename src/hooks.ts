import { useCallback, useMemo, useRef } from "react";

/**
 * Returns a function with a fixed identity that always calls the latest render's closure.
 * Use it for callbacks handed to memoized children so App can re-render (for example
 * while a stroke draft updates) without invalidating their props. Only call it from
 * event handlers or effects, never during render, where a stale result would leak.
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}

/**
 * Bulk form of {@link useStableCallback}: pass an object literal of handlers that may be
 * rebuilt every render and receive an object created once whose functions forward to the
 * latest handlers under the same keys. Every key present on the first render must stay a
 * function on every later render.
 */
export function useStableHandlers<T extends object>(handlers: T): T {
  const latest = useRef(handlers);
  latest.current = handlers;
  return useMemo(() => {
    const stable: Record<string, unknown> = {};
    for (const key of Object.keys(handlers)) {
      stable[key] = (...args: unknown[]) => (latest.current as Record<string, (...a: unknown[]) => unknown>)[key](...args);
    }
    return stable as T;
  }, []);
}
