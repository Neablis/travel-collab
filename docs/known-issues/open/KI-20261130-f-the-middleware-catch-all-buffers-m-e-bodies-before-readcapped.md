### KI-2026-11-30-f — the proxy's catch-all matcher buffers `/m/e` bodies in memory before `readCapped` can cap them

- **Severity:** reliability (a memory-pressure exposure on a public endpoint, the same as any page POST).
- **Area:** `apps/web/src/proxy.ts` (`config.matcher` and its comment, lines 320-346), `apps/web/src/server/analytics/proxy.ts` (`readCapped` at line 123), `apps/web/src/app/m/e/route.ts`.
- **Symptom / What happens:** `/m/e` takes the visitor's analytics event as a POST. The matcher's last entry covers every path except `api/` and `_next/`, for maintenance mode, and a matched request with a body is held by Next until the whole body has arrived (up to `proxyClientMaxBodySize`, 10 MB, in memory). So `readCapped`'s early cancel never helps for `/m/e`, and a large body costs the same as one sent to any page.
- **Why not fixed here:** the matcher's comment already names the trade-off (`/api` is left out for this reason). Leaving `/m/e` out too means maintenance mode no longer answers it, which suits a collect endpoint but is a decision about the maintenance contract, and it needs a test that maintenance mode lets it through.
- **Cross-reference:** M65 part 2 review round 2 (buffering); ADR-078.
- **First noted:** 2026-11-30, closing M65.
