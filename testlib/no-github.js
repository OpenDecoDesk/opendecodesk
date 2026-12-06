// Preloaded into every test (run-tests.sh): the unit tests never ask GitHub. Once a release version is stamped into
// functions/_lib/version.js, the Worker's hourly run asks GitHub for the newest web release (functions/_lib/updateCheck.js),
// and the tests that run it would otherwise reach the real api.github.com (or its releases feed on github.com). Here such a request fails at once, as an
// offline GitHub would; a test that wants an answer passes its own fetch (runUpdateCheck's fetchImpl) or replaces
// globalThis.fetch itself. Prints nothing.
const real = globalThis.fetch;
if (typeof real === "function") {
  globalThis.fetch = function (input, init) {
    let host = "";
    try { host = new URL(typeof input === "string" ? input : (input && input.url) || String(input)).hostname; } catch (e) { host = ""; }
    if (host === "api.github.com" || host === "github.com") return Promise.reject(new Error("the unit tests don't ask GitHub"));
    return real.call(this, input, init);
  };
}
