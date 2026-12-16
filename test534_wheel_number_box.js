const fs = require("fs");
const { JSDOM } = require("jsdom");
const { ok } = require("./testlib/check");

// Turning the mouse wheel over a focused number box steps its value in a real browser, so scrolling after typing a price
// changed it unseen (a $3.00 quantity break saved as $2.90). The admin lets go of the box first (public/admin.js
// adminWheelLeavesNumber_). jsdom doesn't step values itself: the real stepping is checked in e2e/specs/gap-qty-breaks.
const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
const fn = (src.match(/function adminWheelLeavesNumber_\(e\)\{[\s\S]*?\n\}/) || [""])[0];
const wired = src.includes('document.addEventListener("wheel", adminWheelLeavesNumber_, { capture: true, passive: true });');
const w = new JSDOM('<input id="n" type="number" value="3.00"><input id="m" type="number" value="1"><input id="t" type="text">', { runScripts: "outside-only" }).window;
ok("the admin listens for the wheel on the whole page", !!fn && wired);
w.eval(fn + '\ndocument.addEventListener("wheel", adminWheelLeavesNumber_, { capture: true, passive: true });');
const $ = (id) => w.document.getElementById(id);
const wheel = (el) => el.dispatchEvent(new w.WheelEvent("wheel", { bubbles: true, deltaY: 30 }));
$("n").focus(); wheel($("n"));
ok("a focused number box is let go of, its value as typed", w.document.activeElement !== $("n") && $("n").value === "3.00");
$("n").focus(); wheel($("m"));
ok("the wheel over another number box leaves the focus where it is", w.document.activeElement === $("n"));
$("t").focus(); wheel($("t"));
ok("a text box keeps the focus", w.document.activeElement === $("t"));
