// Stands in for the `server-only` marker package under vitest. Next resolves the
// real one at build time and throws if a client bundle imports it; outside Next
// the package is not installed, so every test that reaches a `server-only`
// module (page files via `@/lib/linkPreview`) would fail to load. The vitest
// configs alias it here; the Next build is untouched.
export {};
