// Threads → Import chart file… reads ELD's .tdb thread charts as well as Hatch's .tch:
//   * version 1 and version 3 charts, with the brand line split as a .tch's is, and "N/A" not taken for a name;
//   * a file that isn't a chart, or is cut short, says so and imports nothing;
//   * the import window takes the file, and an import of nameless threads leaves the catalog's names, flags and
//     notes as they were.
const fs = require("fs");
const { JSDOM, ResourceLoader } = require("jsdom");
const { storefrontPage } = require("./testlib/storefront-page");
const { createD1 } = require("./testlib/d1-shim.js");
const { tdbChart } = require("./testlib/tdb-chart.js");
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const ok = (d, c) => { console.log(d + ":", !!c); if (!c) process.exitCode = 1; };

const NAVY = { code: "900101", name: "N/A", rgb: [12, 34, 56] }, ZERO = { code: "009001", name: "N/A", rgb: [255, 0, 7] };

(async () => {
  const adminJs = read("public/admin.js");
  class L extends ResourceLoader { fetch(url, o) { return url.includes("/admin.js") ? Promise.resolve(Buffer.from(adminJs)) : super.fetch(url, o); } }
  const dom = new JSDOM(storefrontPage(), { runScripts: "dangerously", resources: new L(), url: "https://admin.example.com/", pretendToBeVisual: true,
    beforeParse(win) { win.fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: "error", message: "n/a" }) }); } });
  const w = dom.window;
  w.TextDecoder = TextDecoder; w.TextEncoder = TextEncoder;
  for (let i = 0; i < 100 && !w.loadAdminScript; i++) await new Promise(r => setTimeout(r, 20));
  await w.loadAdminScript();
  const parse = (buf, name = "chart.tdb") => w.parseThreadChart_(new w.Uint8Array(buf), name);
  const refused = (buf, name) => { try { parse(buf, name); return ""; } catch (e) { return e.message; } };

  console.log("=== Reading a .tdb ===");
  const v1 = tdbChart("Sample Poly 60", [NAVY, ZERO]);
  const one = parse(v1);
  ok("both threads of a version-1 chart are read", one.rows.length === 2 && one.errors.length === 0);
  ok("…brand, type and weight from its line name", one.rows.every(r => r.brand === "Sample" && r.type === "Poly" && r.weight === "60"));
  ok("…its color, and its number with the leading zeros kept", one.rows[0].colorHex === "0c2238" && one.rows[1].colorHex === "ff0007" && one.rows[1].code === "009001");
  ok("…and N/A is no name", one.rows.every(r => r.name === ""));
  const three = parse(tdbChart("Sample Poly 40", [NAVY, ZERO, { code: "900203", name: "Plum Café", rgb: [90, 40, 80] }], 3));
  ok("a version-3 chart reads the same way, leaving out the table after the threads", three.rows.length === 3 && three.errors.length === 0 && three.rows[0].colorHex === "0c2238");
  ok("…with an accented name", three.rows[2].name === "Plum Café");
  const own = parse(tdbChart("00 Sample Poly 40", [NAVY, { ...ZERO, brand: "" }]));
  ok("the 00 that sorts one's own chart first isn't part of the brand", own.rows.every(r => r.brand === "Sample" && r.weight === "40"));
  const gap = parse(tdbChart("Sample Poly 40", [{ ...NAVY, code: "" }, ZERO]));
  ok("a thread with no number is left out and counted", gap.rows.length === 1 && gap.errors.length === 1);
  ok("a .tdb renamed .txt is still read as one", parse(v1, "chart.txt").rows.length === 2);
  ok("a .tch still reads as a Hatch chart", parse(fs.readFileSync(__dirname + "/testlib/fixtures/sample-thread-chart.tch"), "a.tch").rows.length === 24);

  console.log("\n=== A file that can't be read ===");
  ok("a file that isn't a chart says so", /isn't an ELD thread chart/.test(refused(Buffer.from("hello, world"))));
  ok("…and an empty one", /isn't an ELD thread chart/.test(refused(Buffer.alloc(0))));
  const cuts = Array.from({ length: v1.length - 6 }, (_, i) => refused(v1.subarray(0, i + 4)));   // every length short of the last thread's end
  ok("a chart cut short anywhere is refused, never half read", cuts.every(m => /cut short/.test(m)));
  const bad = Buffer.from(v1); bad[9] = 3;   // the chart name's length no longer matches it
  ok("a chart laid out differently is refused", /isn't laid out like/.test(refused(bad)));

  console.log("\n=== The import window ===");
  const sent = [];
  w.eval(`threadApi_ = async (body) => { window.__sent(body); return { created: 1, updated: 0 }; };`);
  w.__sent = (b) => sent.push(JSON.parse(JSON.stringify(b)));
  const file = (buf, name) => ({ name, arrayBuffer: async () => new w.Uint8Array(buf).buffer });
  const shown = () => w.document.querySelector("#thiBody");
  await w.showThreadImportModal_(file(v1.subarray(0, 60), "cut.tdb"), () => {});
  ok("a cut-short chart shows why and no import button", /cut short/.test(shown().textContent) && !w.document.querySelector("#thiGo"));
  w.document.querySelector("#thiBody").closest(".inv-modal, .modal-overlay, [role=dialog]").remove();
  await w.showThreadImportModal_(file(v1, "sample.tdb"), () => {});
  ok("a good one lists its threads", /Found 2 threads/.test(shown().textContent) && w.document.querySelectorAll(".thi-on").length === 2);
  ok("…and says that names already in the catalog stay", /keeps the name it has/.test(shown().textContent));
  const boxes = [...w.document.querySelectorAll(".thi-on")], go = w.document.querySelector("#thiGo");
  boxes.forEach(b => { b.checked = false; });
  await go.onclick();
  ok("with nothing ticked it asks for a thread", /Tick at least one thread\./.test(w.document.querySelector("#thiErr").textContent) && !sent.length);
  boxes[1].checked = true;
  await go.onclick();
  ok("only the ticked thread is sent", sent.length === 1 && sent[0].action === "importThreadChart" && sent[0].rows.length === 1 && sent[0].rows[0].code === "009001");

  console.log("\n=== Importing over threads already in the catalog ===");
  const db = await createD1();
  db._raw.exec(read("testlib/schema-pre-0006.sql"));
  for (const f of fs.readdirSync(__dirname + "/migrations").filter(f => /^\d{4}_/.test(f) && f >= "0006").sort()) db.execFile(read("migrations/" + f));
  const src = read("functions/_lib/db.js").replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
  const lib = new Function(src + "\nreturn { createThread, importThreadChart, listThreads };")();
  await lib.createThread(db, { brand: "Sample", type: "Poly", weight: "60", code: "900101", name: "Harbor", colorHex: "000000", sourceFlag: "C", notes: "Top shelf" });
  const r = await lib.importThreadChart(db, one.rows);
  const all = await lib.listThreads(db), kept = all.find(t => t.code === "900101"), added = all.find(t => t.code === "009001");
  ok("one is updated and one added", r.updated === 1 && r.created === 1 && all.length === 2);
  ok("the color is the chart's", kept.colorHex === "0c2238");
  ok("the name, flag and notes stay", kept.name === "Harbor" && kept.sourceFlag === "C" && kept.notes === "Top shelf");
  ok("the new one has no name", added.name === "" && added.colorHex === "ff0007");
  await lib.importThreadChart(db, [{ ...one.rows[0], name: "Harbor Navy" }]);
  ok("a chart that has a name still replaces it", (await lib.listThreads(db)).find(t => t.code === "900101").name === "Harbor Navy");
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
