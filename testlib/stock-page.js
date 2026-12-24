// The real admin page in jsdom, talking to budget-shop's real API, for the tests of the stock windows:
//   const { w, d, wait, sent, answer } = await require("./testlib/stock-page")(S);
// `sent`: every request body, in order. `answer(f)`: f(text) says yes or no to each question asked from then on (yes at first);
// for a question that takes a reason, text f gives is typed in as the reason.
const fs = require("fs"), path = require("path");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./storefront-page");
const { asRole } = require("./roles");
const { autoConfirm } = require("./confirm.js");
const { ADMIN_ORIGIN } = require("./hosts");
const wait = async (cond, n = 400) => { for (let i = 0; i < n && !cond(); i++) await new Promise(r => setTimeout(r, 10)); return !!cond(); };
module.exports = async (S) => {
  const sent = [], adminJs = fs.readFileSync(path.join(__dirname, "..", "public", "admin.js"), "utf8");
  class Ld extends ResourceLoader { fetch(url) { return Promise.resolve(Buffer.from(url.includes("/admin.js") ? adminJs : "")); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new Ld(), url: ADMIN_ORIGIN + "/#inventory", pretendToBeVisual: true,
    beforeParse(win) { autoConfirm(win, () => true); win.CSS = win.CSS || { escape: (x) => String(x) }; win.fetch = async (url, init) => {
      if (!String(url).includes("/api/orders")) return { ok: false, status: 404, json: async () => ({ status: "error" }) };
      const q = JSON.parse(init.body); sent.push(q);
      const x = await S.admin(q, { warm: true }); return { ok: x.status < 400, status: x.status, json: async () => x.body }; }; } });
  const w = dom.window;
  await new Promise(res => setTimeout(res, 150));
  await w.loadAdminScript();
  w.eval('adminKey = "cookie";'); w.eval(asRole("admin"));
  // confirm.js leaves the windows with a reason box alone (they have no message of their own); these are answered here.
  let say = () => true;
  new w.MutationObserver(() => w.document.querySelectorAll(".confirm-modal:not([data-answered]):not([data-message])").forEach((ov) => {
    ov.dataset.answered = "1";
    const a = say(ov.textContent), box = ov.querySelector("#cmReason");
    if (typeof a === "string" && box) { box.value = a; box.dispatchEvent(new w.Event("input")); }
    ov.querySelector(a ? "#cmOk" : "#cmCancel").click();
  })).observe(w.document, { childList: true, subtree: true });
  return { w, d: w.document, wait, sent, answer: (f) => { say = f; autoConfirm(w, f); } };
};
