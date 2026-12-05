// Small fixes from the security audit: the orders export's Size column, which addresses a supplier picture may be
// fetched from, the mail server's name, the desktop program's other windows, what the key scan prints, and what the
// release workflow leaves behind. (The void's password check on the server: test230.)
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const { ok } = require("./testlib/check");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");

console.log("=== Orders export: a size typed to look like a formula is pasted as text ===");
ok("the Size column goes through csvSafe", /itemHasSize_\(it\) \? csvSafe\(it\.size\) : "OSFA", it\.qty,/.test(read("public/admin.js")));

console.log("\n=== Supplier pictures: IPv6 forms that carry a private IPv4 address are refused ===");
const { privateHost_ } = new Function(strip(read("functions/_lib/vendorImages.js")) + "\nreturn { privateHost_ };")();
const host = (a) => privateHost_(new URL("https://[" + a + "]/x.png").hostname);
ok("6to4 holding 10.x, 127.x and 192.168.x", host("2002:0a00:0001::1") && host("2002:7f00:0001::") && host("2002:c0a8:0101::5"));
ok("IPv4-translated (::ffff:0:a.b.c.d) holding a private address", host("::ffff:0:10.0.0.1") && host("::ffff:0:127.0.0.1"));
ok("a network's own NAT64 range", host("64:ff9b:1::1"));
ok("public addresses in those forms, and ordinary public IPv6, still pass", !host("2002:0808:0808::1") && !host("::ffff:0:8.8.8.8") && !host("2606:4700:4700::1111"));

console.log("\n=== Mail server: a name, not a numeric address (desktop and web) ===");
const { cleanSmtpSettings } = require("./desktop/mailer.js");
const { smtpCleanSettings } = new Function(strip(read("functions/_lib/smtp.js")) + "\nreturn { smtpCleanSettings };")();
const base = { port: 587, from: "owner@example.com" };
const refused = (f, h) => { try { f({ ...base, host: h }); return false; } catch (e) { return /mail server's name/.test(e.message); } };
const taken = (f, h) => { try { return f({ ...base, host: h }).host === h; } catch (e) { return false; } };
for (const [name, f] of [["desktop", cleanSmtpSettings], ["web", smtpCleanSettings]]) {
  ok(name + ": IP addresses are refused", ["127.0.0.1", "192.168.1.20", "10.1", "0x7f.0.0.0x1"].every(h => refused(f, h)));
  ok(name + ": ordinary mail server names are taken", ["smtp.gmail.com", "smtp-mail.outlook.com", "mail.example.xn--p1ai"].every(h => taken(f, h)));
}

console.log("\n=== Desktop: every window the program opens keeps to its own pages ===");
const main = read("desktop/main.js");
const src = main.slice(main.indexOf("function guardNavigation("), main.indexOf("function createWindow("));
const opened = [];
const guard = new Function("shell", "isOurs", src + "\nreturn guardNavigation;")({ openExternal: (u) => opened.push(u) }, (u) => u.startsWith("http://localhost:1/"));
const contents = () => { const on = {}; return { on: (n, f) => { on[n] = f; }, setWindowOpenHandler: (f) => { on.open = f; }, fire: on }; };
const win = contents(); guard(win);
const child = contents(); win.fire["did-create-window"]({ webContents: child });
let stopped = 0; child.fire["will-navigate"]({ preventDefault: () => stopped++ }, "https://example.org/");
ok("a window it opened can't be taken to another site (that opens in the browser)", stopped === 1 && opened[0] === "https://example.org/");
child.fire["will-navigate"]({ preventDefault: () => stopped++ }, "http://localhost:1/receipt");
ok("…and moves within the program", stopped === 1);
ok("…and opens nothing foreign itself; its own windows are guarded too", child.fire.open({ url: "https://example.org/" }).action === "deny" && typeof child.fire["did-create-window"] === "function");
ok("the main window uses the same guard", /guardNavigation\(win\.webContents\);/.test(main));

console.log("\n=== The key scan names the file and line, never the key it found ===");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan499-"));
fs.mkdirSync(path.join(dir, "scripts"));
fs.copyFileSync(__dirname + "/scripts/scan-private.sh", path.join(dir, "scripts", "scan-private.sh"));
const fake = "sk_" + "live_" + "X".repeat(24);   // put together here, so this file holds nothing the scan looks for
fs.writeFileSync(path.join(dir, "leak.js"), "const a = 1;\nconst k = \"" + fake + "\";\n");
execFileSync("git", ["init", "-q"], { cwd: dir });
execFileSync("git", ["add", "-A"], { cwd: dir });
const run = spawnSync("bash", ["scripts/scan-private.sh"], { cwd: dir, encoding: "utf8" });
const out = run.stdout + run.stderr;
ok("a found key fails the scan and is located", run.status !== 0 && /leak\.js:2/.test(out));
ok("…without printing it", !out.includes(fake) && !out.includes("X".repeat(10)));
fs.rmSync(dir, { recursive: true, force: true });

console.log("\n=== Workflows: no token left in the checkout while packages install; a release lists checksums ===");
const desktop = read(".github/workflows/desktop.yml"), tests = read(".github/workflows/test.yml");
const build = desktop.slice(desktop.indexOf("\n  build:"), desktop.indexOf("\n  tests:"));
ok("the desktop build's checkout keeps no credentials", /persist-credentials: false/.test(build));
ok("…nor any test job's", (tests.match(/persist-credentials: false/g) || []).length === (tests.match(/uses: actions\/checkout@/g) || []).length && /persist-credentials/.test(tests));
ok("the release publishes SHA256SUMS.txt with the builds", /sha256sum \*\.zip > SHA256SUMS\.txt/.test(desktop) && /gh release create "desktop-v\$VERSION" release\/\*/.test(desktop));
process.exit(process.exitCode || 0);
