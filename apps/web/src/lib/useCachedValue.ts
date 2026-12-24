import { useLayoutEffect, useSyncExternalStore } from "react";
import { holdLatest, peekLatest, subscribeQueryCache, type CacheKey } from "@/lib/queryCache";

/**
 * A screen's own state for one cached key, as it is shown: with the writes still
 * on their way applied (ADR-099). The one hook a screen needs to be optimistic;
 * it goes on reading and adopting answers as before, and renders what this
 * returns.
 *
 * `held` is what the screen has, or `undefined` while it has not read it, which
 * stays `undefined`. Newest wins: a `held` the screen changes replaces what the
 * cache had, and a write sent afterwards shows over it.
 */
export function useCachedValue<T>(key: CacheKey, held: T | undefined): T | undefined {
  // A layout effect, so the screen never paints an older cached value over a
  // newer one of its own.
  useLayoutEffect(() => {
    if (held !== undefined) holdLatest(key, held);
  }, [key, held]);
  // `held` while the cache has nothing, so the hold above changes no snapshot
  // and costs no second render of a screen on its first read.
  const shown = useSyncExternalStore(
    subscribeQueryCache,
    () => {
      const latest = peekLatest<T>(key);
      return latest === undefined ? held : latest;
    },
    () => held,
  );
  return held === undefined ? undefined : shown;
}
