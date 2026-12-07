// The web version's own version: the date of its release and that day's build number, YYYY.MM.DD.NN (UTC), as the
// desktop program's (desktop/version.js), or "dev" for code that no release has been stamped into. Written by
// `npm run web:version` (scripts/web-version.mjs) in the pull request that prepares a web release; the Web release
// workflow (.github/workflows/web-release.yml) then tags that commit web-v<this>. Kept in the code, not worked out
// from git, so a copy made with the Deploy button (fresh history, no link back) still knows what it runs.
// Global settings → Updates shows it; the daily update check (functions/_lib/updateCheck.js) compares it with the
// newest web release, and a "dev" build never asks.
export const WEB_VERSION = "2026.12.07.01";
