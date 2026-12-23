// An empty sales tax rate is refused, never saved as 0% (review 2026-12-22): Number(null) and Number("") are 0, so a
// cleared box saved a 0% rate with no warning and every new order stopped charging tax. The real functions, run alone.
const fs = require("fs");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const cut = (src, start) => { const i = src.indexOf(start); if (i < 0) throw new Error("not found: " + start); return src.slice(i, src.indexOf("\n}\n", i) + 3); };
let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log(label + ": " + !!cond); };

const input = new Function(cut(read("functions/api/orders.js"), "function salesTaxInput_(") + "\nreturn salesTaxInput_;")();
const base = { jurisdiction: "OH", taxMode: "inclusive" }, msg = "Type the sales tax rate, or 0 if you don't collect sales tax.";
for (const [name, v] of [["null (what a cleared box sends)", null], ["left out", undefined], ["an empty text", ""], ["spaces", "  "]])
  ok("the server refuses a rate that is " + name, input({ ...base, ratePercent: v }, "US").error === msg);
ok("…and nothing at all", input(undefined, "US").error === msg);
ok("a typed 0 is taken, as a number or as text", input({ ...base, ratePercent: 0 }, "US").rateBps === 0 && input({ ...base, ratePercent: "0" }, "US").rateBps === 0);
ok("6.5 is 650 basis points", input({ ...base, ratePercent: 6.5 }, "US").rateBps === 650);
ok("text that isn't a number, -1 and 16 are refused as before", ["abc", -1, 16].every(v => input({ ...base, ratePercent: v }, "US").error === "The tax rate must be between 0% and 15%."));

// Global settings: said before anything is sent.
const { JSDOM } = require("jsdom");
const dom = new JSDOM(`<input id="gTaxRate" type="number" value="6">`);
const problem = new Function("window", "document", "adminIsUS_", cut(read("public/admin.js"), "function globalSettingsProblem_(") + "\nreturn globalSettingsProblem_;")(dom.window, dom.window.document, () => true);
const said = () => JSON.stringify(problem() || "");
ok("Global settings: a rate of 6 is no problem", !/Sales tax/.test(said()));
dom.window.document.getElementById("gTaxRate").value = "";
ok("…an emptied box is, and says what to do", /Sales tax needs a rate \(type 0 if you don't collect sales tax\)/.test(said()));
dom.window.document.getElementById("gTaxRate").value = "0";
ok("…a typed 0 isn't", !/Sales tax/.test(said()));

// Get started's plan: a page that says tax is collected, with no rate.
ok("Get started's plan doesn't read an empty rate as 0%", /const pct = t\.ratePercent == null \|\| String\(t\.ratePercent\)\.trim\(\) === "" \? NaN : Number\(t\.ratePercent\);/.test(read("public/admin-getstarted-model.js")));
console.log(failed ? "\nFAILED " + failed : "\nall passed");
if (failed) process.exitCode = 1;
