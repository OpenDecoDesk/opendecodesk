// A read that meets a 503 with no answer of the app's own (the runtime restarting for a moment — wrangler dev says "Your
// worker restarted mid-request") is sent once more; a write never is, and a read that fails twice says so. Seen on the
// Run order page in the end-to-end suite: its queue, machines and reasons load at once, and one of them hit a restart.
// jsdom with the real index.html + admin.js, fetch answered here.
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
let failed = 0;
const ok = (m, c) => { if (!c) failed++; console.log(m + ":", !!c); };

(async () => {
  const adminJs = read("public/admin.js");
  class L extends ResourceLoader { fetch(url, o) { if (url.includes("/admin.js")) return Promise.resolve(Buffer.from(adminJs)); return Promise.resolve(Buffer.from("")); } }
  const sent = [];
  let script = [];   // what each next request to /api/orders answers: { status, text } (text not JSON) or { status, json }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) {
      win.fetch = async (u, init) => {
        if (!String(u).includes("/api/orders")) return { ok: true, status: 200, json: async () => ({ status: "ok" }) };
        sent.push(JSON.parse(init.body).action);
        const a = script.shift() || { status: 200, json: { status: "ok" } };
        return { ok: a.status < 400, status: a.status, headers: { get: () => null },
          json: async () => { if (a.text != null) throw new SyntaxError("Unexpected token"); return a.json; } };
      };
    } });
  const w = dom.window;
  await new Promise(r => setTimeout(r, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "cookie"');
  const restart = { status: 503, text: "Your worker restarted mid-request. Please try sending the request again." };

  sent.length = 0; script = [restart, { status: 200, json: { status: "ok", reasons: [{ id: 1, name: "Thread break" }] } }];
  const d = await w.adminApi_({ action: "listAbortReasons" });
  ok("a read that meets a restart is sent once more, and its answer comes back", sent.join() === "listAbortReasons,listAbortReasons" && d.reasons[0].name === "Thread break");

  sent.length = 0; script = [restart, restart];
  let err = null; try { await w.adminApi_({ action: "getRunQueue" }); } catch (e) { err = e; }
  ok("…only once: a second restart is reported as the server's error", sent.length === 2 && err && /Server error \(503\)/.test(err.message));

  sent.length = 0; script = [restart];
  err = null; try { await w.adminApi_({ action: "markPaidManual", org: "x", orderId: "Y1" }); } catch (e) { err = e; }
  ok("a write is never sent twice", sent.join() === "markPaidManual" && err && /Server error \(503\)/.test(err.message));

  sent.length = 0; script = [{ status: 503, json: { status: "error", message: "Shipping isn't set up." } }];
  err = null; try { await w.adminApi_({ action: "getShippingRates" }); } catch (e) { err = e; }
  ok("a 503 with the app's own answer is the app's word, not retried", sent.length === 1 && err && err.message === "Shipping isn't set up.");

  console.log(failed ? `\n${failed} failed` : "\nall passed");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); console.log("test477 crashed:", false); process.exit(1); });
