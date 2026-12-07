### KI-2026-12-07-b — production served the preview build (`noindex, nofollow`, a preview canonical) because both deploy workflows shared one BuildKit cache

- **Severity:** SEO and trust. https://caesura.today/ told crawlers `x-robots-tag: noindex, nofollow` and a `noindex` robots meta, with canonical and og:url `https://preview.caesura.today`, from about 03:31Z on 2026-12-07. Verified still served at 08:56Z, health reporting `7632b9b`.
- **Area:** `.github/workflows/deploy-production.yml` and `.github/workflows/coolify-preview.yml` (`cache-from` / `cache-to`), `Dockerfile` (the `next build` RUN step), `apps/web/next.config.ts:135-153`.
- **Symptom / What happens:** `/api/health` showed the right commit, so nothing looked wrong. The mechanism is inferred; the precondition is proven.
  - Both workflows used `type=gha` with no `scope`, so one cache.
  - `APP_ENV` and `PUBLIC_ORIGIN` reach the build as BuildKit secrets, and secret values are not part of a layer's cache key.
  - The trees were identical (`7632b9b^{tree} == f1551d0^{tree} == ca0188c`), so the 03:31Z production build very likely reused the 03:04Z preview build's `next build` layer, which had baked in `APP_ENV=preview`.
  - Health still says `7632b9b` because its version comes from `ARG SOURCE_COMMIT` in the runtime stage, after the build and uncached.
- **Fix in PR 835:** a cache scope per workflow; a non-secret `CACHE_KEY_BUILD_ENV` build arg (a hash of the build secrets, PR 835 follow-up) that the build RUN step echoes, so it keys the layer; `scripts/check-live-indexable.mjs`, run by deploy-production after the deploy, fails the run on noindex or a wrong canonical. **Open until** that ships and production is verified clean (no `x-robots-tag`, own canonical); the poisoned production cache entry is not cleared by the scope change alone, and the first production build after it runs cold.
- **Cross-reference:** findings in the session scratchpad (`findings-noindex.md`); ruled out: the preview `remove` job (`scripts/coolify-preview.mjs:62` stops only the preview UUID) and a shared image tag.
- **First noted:** 2026-12-07.
