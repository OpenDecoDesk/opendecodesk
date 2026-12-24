// The shop news box starts empty on the shop's checkout and in the Local sale window, and the page says whether anyone
// touched it (functions/_lib/campaigns.js setMarketingChoice does the rest: test373).
const fs = require("fs");
const { JSDOM } = require("jsdom");
const { ok } = require("./testlib/check");
const { storefrontPage } = require("./testlib/storefront-page");
const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", url: "https://club.example.com/", beforeParse(w) { w.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) }); w.scrollTo = () => {}; } });
const w = dom.window, d = w.document;
w.eval("featureOn_ = () => true;");
const draw = () => { const box = d.createElement("div"); box.innerHTML = w.eval("marketingBoxHtml_({})"); d.body.append(box); return box.querySelector("#custMarketing"); };
let box = draw();
ok("checkout: the box starts empty", box && box.checked === false && w.eval("marketingTouched_") === false);
box.checked = true; box.dispatchEvent(new w.Event("change", { bubbles: true }));
ok("ticked: a yes, and it was touched", w.eval("marketingOptIn_ === true && marketingTouched_ === true"));
box.closest("div").remove(); box = draw();
ok("…kept when the page is drawn again", box.checked === true);
box.checked = false; box.dispatchEvent(new w.Event("change", { bubbles: true }));
ok("unticked again: a no, not a box left alone", w.eval("marketingOptIn_ === false && marketingTouched_ === true"));
const src = fs.readFileSync(__dirname + "/public/admin.js", "utf8");
ok("Local sale: its box starts empty too", /<input type="checkbox" id="lsMarketing" style/.test(src));
process.exit();
