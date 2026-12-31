// Size names on the shop pages (review 2026-12-22): a size is typed by staff, so it is text like any other. Real names
// have quotes in them (6" PATCH), which used to cut the value short; one with tags in it became part of the page.
const fs = require("fs");
const { JSDOM } = require("jsdom");
const src = fs.readFileSync(__dirname + "/public/storefront.js", "utf8");
let failed = 0;
const ok = (label, cond, got) => { if (!cond) failed++; console.log(label + ": " + !!cond); if (!cond && got !== undefined) console.log("   got " + JSON.stringify(got)); };
const names = ['6" PATCH', "Men's L", "S & M", '"><meta http-equiv="refresh" content="0;url=https://example.com/">', "<b>XL</b>"];
const esc = src.match(/function escapeHtml\(str\)\{[\s\S]*?\n\}/)[0];
const lines = [...src.matchAll(/`<select id="size-\$\{p\.id\}"[^\n]*<\/select>`/g)].map(m => m[0]);
ok("both size menus are found: plain products and ones with choices", lines.length === 2, lines.length);
lines.forEach((line, i) => {
  const html = new Function("p", "sizeChoices", esc + "\nreturn " + line + ";")({ id: "cap", name: "Example cap" }, names);
  const doc = new JSDOM("<div id='x'>" + html + "</div>").window.document, options = [...doc.querySelectorAll("option")];
  const placeholder = options.shift();
  ok(`menu ${i + 1}: multiple sizes require an explicit choice`, placeholder.disabled && placeholder.selected && placeholder.value === "");
  ok(`menu ${i + 1}: every size keeps its whole name, as value and as text`, JSON.stringify(options.map(o => o.value)) === JSON.stringify(names) && JSON.stringify(options.map(o => o.textContent)) === JSON.stringify(names), options.map(o => o.value));
  ok(`menu ${i + 1}: and none of them adds anything to the page`, doc.querySelector("#x").children.length === 1 && !doc.querySelector("meta[http-equiv], b"));
});
console.log(failed ? "\nFAILED " + failed : "\nall passed");
process.exit(failed ? 1 : 0);
