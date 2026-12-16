// Test: a disabled admin button looks disabled (Download CSV on Gang sheet totals looked live when it was off).
const fs = require("fs");
const css = fs.readFileSync(__dirname + "/public/admin.css", "utf8");
let failed = 0;
const ok = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); if (!cond) failed++; };
const rule = (css.match(/[^{}]*\.admin-btn:disabled[^{}]*\{[^}]*\}/) || [""])[0];
ok("admin.css greys a disabled .admin-btn", /opacity:\s*\.\d+/.test(rule));
for (const c of [".admin-btn-sm:disabled", ".admin-btn-danger:disabled"]) ok("…and " + c, rule.includes(c));
process.exit(failed ? 1 : 0);
