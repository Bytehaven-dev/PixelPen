import { useMemo, useRef } from "react";

/**
 * Pass an object literal of handlers that may be rebuilt every render and receive
 * an object created once whose functions forward to the latest handlers under the
 * same keys. Only call from event handlers or effects, never during render.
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
