// The Orders list's bulk bar (admin.js bulkBarButtonsHtml_): one green button (Move to step ▾), the steps and the rarer
// actions in two menus with the board menu's items, Cancel selected in red at the foot of More, and each piece only for a
// role that may use it. The function is lifted out of admin.js and run with stand-ins for what it calls.
const fs = require("fs");
const { JSDOM } = require("jsdom");
let failed = 0;
const ok = (m, c) => { if (!c) failed++; console.log(m + ":", !!c); };

const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
const start = src.indexOf("function bulkBarButtonsHtml_(org){");
const end = src.indexOf("\n}\n", start) + 3;
ok("bulkBarButtonsHtml_ is in admin.js", start > 0 && end > start);
const fnSrc = src.slice(start, end);

function build(levels, features) {
  const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const rank = { none: 0, read: 1, edit: 2, full: 3 };
  const adminCan_ = (fn, level) => rank[levels[fn] || "none"] >= rank[level || "read"];
  const adminFeatureOn_ = (f) => !!features[f];
  const f = new Function("escapeHtml", "adminCan_", "adminFeatureOn_", fnSrc + "\nreturn bulkBarButtonsHtml_;")(escapeHtml, adminCan_, adminFeatureOn_);
  const dom = new JSDOM(`<div id="bulkBar">${f({ orgId: "acme" })}</div>`);
  return dom.window.document;
}
const labels = (doc, sel) => [...doc.querySelectorAll(sel)].map(b => b.textContent.replace(/\s+/g, " ").trim());

const all = { "orders.stepsEarly": "edit", "orders.stepsLate": "edit", "orders.details": "full", "orders.shipping": "edit" };
const d = build(all, { production: true, designVerification: true });
const green = [...d.querySelectorAll("#bulkBar .admin-btn")].filter(b => !/admin-btn-secondary|admin-btn-danger/.test(b.className));
ok("one green button: Move to step", green.length === 1 && /^Move to step/.test(green[0].textContent.trim()));
ok("Move to step lists the ten steps in order, no arrows",
  labels(d, "#bulkMoveMenu [role=menuitem]").join("|") === "Blank ordered…|Blank shipped…|Blank received|Digitizing complete|Design approved|Manufactured|QA & packed|Ready for pickup|Shipped|Delivered");
ok("each step sends its stage to bulkSetFulfillmentStage", [...d.querySelectorAll("#bulkMoveMenu [role=menuitem]")].every(b => b.dataset.adminAction === "bulkSetFulfillmentStage" && b.dataset.org === "acme" && b.dataset.stage));
ok("More holds the rarer actions, then Cancel selected after a line, in red",
  labels(d, "#bulkMoreMenu [role=menuitem]").join("|") === "Set due date…|Add tracking…|Send verification…|Edit customer info…|Cancel selected…" &&
  d.querySelector("#bulkMoreMenu .bd-menu-sep") && d.querySelector("#bulkMoreMenu [data-admin-action=bulkCancelLineItems]").classList.contains("bd-menu-danger"));
ok("Print job tickets and Clear are secondary buttons on the bar",
  d.querySelector("#bulkTicketsBtn.admin-btn-secondary") && [...d.querySelectorAll("#bulkBar > .admin-btn-secondary")].some(b => b.dataset.adminAction === "clearBulkSelection"));
ok("both menus are <details> with a summary button and a menu, wired for the keyboard",
  [...d.querySelectorAll("details.bulk-menu")].length === 2 && [...d.querySelectorAll("details.bulk-menu")].every(x => x.querySelector("summary.admin-btn") && x.querySelector(".bulk-menu-list[role=menu]") && x.dataset.adminKeydown === "bulkMenuKey_"));

const off = build(all, {});
ok("features off: no Digitizing complete, Design approved or Send verification",
  !labels(off, "#bulkBar [role=menuitem]").some(l => /Digitizing|Design approved|Send verification/.test(l)) && labels(off, "#bulkMoveMenu [role=menuitem]").includes("Manufactured"));

const early = build({ "orders.stepsEarly": "edit", "orders.details": "edit" }, {});
ok("early steps only: just those steps; More without tracking or Cancel selected (no line, nothing red)",
  labels(early, "#bulkMoveMenu [role=menuitem]").join("|") === "Blank ordered…|Blank shipped…|Blank received" &&
  labels(early, "#bulkMoreMenu [role=menuitem]").join("|") === "Set due date…|Edit customer info…" && !early.querySelector("#bulkMoreMenu .bd-menu-sep"));

const readOnly = build({ "orders.details": "read" }, { production: true });
ok("read only: no menus (and so no green button), only Print job tickets and Clear",
  !readOnly.querySelector("details.bulk-menu") && readOnly.querySelector("#bulkTicketsBtn") && labels(readOnly, "#bulkBar > button").join("|") === "Print job tickets (0)|Clear");

ok("admin.css styles the menu panel and its phone sheet", /\.bulk-menu-list\{position:absolute/.test(fs.readFileSync(__dirname + "/public/admin.css", "utf8")) && /\.bulk-menu-list\{position:fixed/.test(fs.readFileSync(__dirname + "/public/admin.css", "utf8")));

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
