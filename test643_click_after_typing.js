// Pressing a button straight after typing (public/storefront.js, mousedown / mouseup): the field's change is handled while
// the button is held down, and a page that redraws then moves or replaces the button. The press must still count, once, on
// the control that was pressed and never on another. The browser's part (real presses, desktop, phone and touch) is in
// e2e/specs/gap-click-after-typing.spec.mjs; here every case of a redraw, in the page's own code.
const fs = require("fs");
const { JSDOM } = require("jsdom");
const { ok } = require("./testlib/check");
const store = fs.readFileSync(__dirname + "/public/storefront.js", "utf8");
const from = store.indexOf('const PRESS_WINDOWS_ ='), code = from < 0 ? "" : store.slice(from, store.indexOf('document.addEventListener("click", (e) => {\n  const a = e.target.closest && e.target.closest("a.zoom-link")'));

// A page with one window; `redraw` runs when the quantity's change is handled.
async function page(html, { redraw = () => {}, press, upOn, dx = 0, button = 0 } = {}) {
  const w = new JSDOM(`<body><div class="admin-pass-overlay"><div id="box">${html}</div></div></body>`, { runScripts: "dangerously" }).window, d = w.document, done = [];
  w.CSS = { escape: (s) => s };
  if (code) w.eval(code);
  d.addEventListener("click", (e) => { const b = e.target.closest && e.target.closest("button, input, a"); done.push(b ? b.id || b.dataset.n || b.textContent : "(behind)"); });
  const field = d.querySelector("input"), el = d.querySelector(press);
  field.focus();
  field.addEventListener("change", () => redraw(d), { once: true });
  const ev = (type, x) => new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 10, button });
  el.dispatchEvent(ev("mousedown", 10));
  field.dispatchEvent(new w.Event("change", { bubbles: true }));
  const up = upOn ? d.querySelector(upOn) : d.getElementById("box");
  up.dispatchEvent(ev("mouseup", 10 + dx));
  // What the browser does: the click goes to what both ends share.
  if (button === 0) (el.contains(up) ? el : d.getElementById("box") || d.body).dispatchEvent(ev("click", 10 + dx));
  await new Promise(r => setTimeout(r, 15));
  return { done: done.join(), focus: d.activeElement && d.activeElement.id };
}
const rows = (list) => list.map((r, i) => `<tr><td>${r[0]}</td><td>$${r[1]}</td><td><button data-idx="${i}" data-n="${r[0]}">Take off</button></td></tr>`).join("");
const table = (list) => `<input value="1"><table><tbody id="rows">${rows(list)}</tbody></table><button id="save">Save</button>`;
const swap = (list) => (d) => { d.getElementById("rows").innerHTML = rows(list); };

(async () => {
  let r = await page(table([["Tee", 10]]), { press: "#save" });
  ok("a button that moved from under the pointer is pressed, once, and nothing behind it", r.done === "save");
  r = await page(table([["Tee", 10]]), { press: "#save", redraw: (d) => { d.getElementById("save").outerHTML = '<button id="save">Save (2)</button>'; } });
  ok("…also when it was drawn again with other words", r.done === "save");
  r = await page(table([["Tee", 10], ["Cap", 5]]), { press: '[data-n="Cap"]', redraw: swap([["Tee", 20], ["Cap", 5]]) });
  ok("a row's button in rows drawn again: that row's", r.done === "Cap");
  r = await page(table([["Tee", 10], ["Cap", 5]]), { press: '[data-n="Tee"]', redraw: swap([["Tee", 20], ["Cap", 5]]) });
  ok("…also the row whose own price the change worked out again", r.done === "Tee");
  r = await page(table([["Tee", 10], ["Cap", 5], ["Mug", 7]]), { press: '[data-n="Cap"]', redraw: swap([["Cap", 5], ["Mug", 7]]) });
  ok("a row above went away: still the row pressed, not the one now in its place", r.done === "Cap");
  r = await page(table([["Tee", 10], ["Cap", 5]]), { press: '[data-n="Tee"]', redraw: swap([["Cap", 5], ["Tee", 20]]) });
  ok("rows sorted another way and the price changed too: nothing, rather than a guess", !/Cap|Tee/.test(r.done));
  r = await page(table([["Tee", 10], ["Cap", 5]]), { press: '[data-n="Cap"]', redraw: swap([["Tee", 10]]) });
  ok("the row pressed is gone: nothing", !/Tee/.test(r.done));
  r = await page('<input><div id="f"><input id="next"></div>', { press: "#next", redraw: (d) => { d.getElementById("f").innerHTML = '<input id="next">'; } });
  ok("another field pressed: the cursor goes into the one drawn in its place", r.focus === "next");

  r = await page(table([["Tee", 10]]), { press: "#save", redraw: (d) => { d.getElementById("save").disabled = true; } });
  ok("the change switched the button off: not pressed", !/save/.test(r.done));
  r = await page(table([["Tee", 10]]), { press: "#save", dx: 80 });
  ok("the pointer slid away before letting go: not pressed", !/save/.test(r.done));
  r = await page(table([["Tee", 10]]), { press: "#save", button: 2 });
  ok("the right button: not pressed", r.done === "");
  r = await page(table([["Tee", 10]]), { press: "#save", upOn: ".ask", redraw: (d) => { d.body.insertAdjacentHTML("beforeend", '<div class="admin-modal ask"></div>'); } });
  ok("the change asked a question in a window of its own: the button behind isn't pressed", !/save/.test(r.done));
  r = await page(table([["Tee", 10]]), { press: "#save", upOn: "body", redraw: (d) => { d.body.innerHTML = ""; } });
  ok("the change closed the window: nothing is pressed", !/save/.test(r.done));
  r = await page(table([["Tee", 10]]), { press: "#save", upOn: "#save" });
  ok("nothing moved: the browser's own click, once", r.done === "save");
  process.exit();
})().catch(e => { console.error(e); process.exit(1); });
