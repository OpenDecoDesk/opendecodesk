// A backup can be loaded again. As D1 writes it, it can't be: a table's rows come before the tables they refer to, and
// a row is one INSERT, however long, while D1 refuses a statement over 100,000 bytes. scripts/prepare-restore.mjs makes
// the tables first and splits such rows; Publish keeps a shop's products in parts small enough not to need it (test217). Invented data only.
const fs = require("fs"), os = require("os"), path = require("path");
const { spawnSync } = require("child_process");
const { ok } = require("./testlib/check");
const { createD1 } = require("./testlib/d1-shim.js");
const SCRIPT = path.join(__dirname, "scripts/prepare-restore.mjs");
const D1_LIMIT = 100000;

// The database as `wrangler d1 export` writes it: the tables, one INSERT per row, then the indexes and triggers.
function dump(d1) {
  const items = d1.q("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'");
  const out = ["PRAGMA defer_foreign_keys=TRUE;"];
  for (const t of items.filter(i => i.type === "table")) {
    out.push(t.sql + ";");
    const cols = d1.q(`SELECT name FROM pragma_table_info('${t.name}')`).map(c => c.name);
    for (const r of d1.q(`SELECT ${cols.map((c, i) => `quote("${c}") AS c${i}`).join(", ")} FROM "${t.name}"`)) {
      out.push(`INSERT INTO "${t.name}" (${cols.map(c => `"${c}"`).join(",")}) VALUES(${cols.map((c, i) => r["c" + i]).join(",")});`);
    }
  }
  for (const i of items.filter(i => i.type !== "table")) out.push(i.sql + ";");
  return out.join("\n");
}

(async () => {
  const M = await import("file://" + SCRIPT);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-restore-"));
  const file = (n) => path.join(dir, n);
  const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: "utf8" });
  // Every statement of a file, by the script's own splitter; checked against a plain count below.
  const statements = (sql) => { const s = M.statementSplitter(); return [...s.push(sql), ...s.rest()]; };
  const longest = (sql) => Math.max(...statements(sql).map(s => Buffer.byteLength(s)));

  console.log("=== A database with long values, out and back ===");
  const d1 = await createD1();
  d1.execFile(fs.readFileSync(__dirname + "/schema.sql", "utf8"));
  const product = { productId: "tee", name: "Coach's tee; \"home\" -- away /* é 🧵 */", sub: "it's\nlong " };
  const old = JSON.stringify(Array.from({ length: 4000 }, (_, i) => ({ ...product, productId: "tee" + i })));   // a part as Publish wrote it before
  d1.q("INSERT INTO orgs (orgId, subdomain, name, createdAt, updatedAt) VALUES ('maple','maple','Maple; Club','t','t')");
  d1.q("INSERT INTO transfers (id, name, createdAt, updatedAt) VALUES (7, 'Reorder QR', 't', 't')");
  d1.q("UPDATE orgs SET reorderQrTransferId = 7");   // a row that refers to a table made later
  d1.q("INSERT INTO catalog_snapshot_parts (orgId, part, json) VALUES ('maple', 0, ?)", old);
  d1.q("INSERT INTO catalog_snapshot_parts (orgId, part, json) VALUES ('maple', 1, '[1]')");
  d1.q("INSERT INTO global_settings (key, value) VALUES ('odd', ?)", "line one\nit''s; 🧵".repeat(9000));
  const sql = dump(d1);
  fs.writeFileSync(file("backup.sql"), sql);
  ok("the backup has statements D1 would refuse", longest(sql) > D1_LIMIT);
  const raw = await createD1();
  let why = ""; try { raw.execFile(sql); } catch (e) { why = e.message; }
  ok("…and doesn't load as it is: a shop's row refers to a table made later", /no such table: main\.transfers/.test(why));
  let r = run(file("backup.sql"));
  ok("the script writes backup.restore.sql beside it and says two rows were split", r.status === 0 && /now split: 2\./.test(r.stdout) && fs.existsSync(file("backup.restore.sql")));
  const ready = fs.readFileSync(file("backup.restore.sql"), "utf8");
  ok("every statement in it is within D1's limit", longest(ready) <= M.MAX_STATEMENT && longest(ready) < D1_LIMIT);
  ok("the backup itself is unchanged", fs.readFileSync(file("backup.sql"), "utf8") === sql);
  const back = await createD1();
  back.execFile(ready);
  ok("it loads, and the restored database dumps exactly as the original did (tables, rows, indexes and triggers)", dump(back) === sql);
  ok("…with no helper table left", back.q("SELECT count(*) AS n FROM sqlite_master WHERE name = ?", M.HELPER)[0].n === 0);

  console.log("\n=== Reading the file in pieces ===");
  const tricky = "CREATE TABLE a(b);-- no; here's one\nINSERT INTO a VALUES('x;''y');/* ; ' */INSERT INTO \"a;b\" VALUES(1);SELECT `;`,[;];\n";
  const whole = statements(tricky);
  let same = true;
  for (let n = 1; n < 12; n++) { const s = M.statementSplitter(), got = []; for (let i = 0; i < tricky.length; i += n) got.push(...s.push(tricky.slice(i, i + n))); got.push(...s.rest()); if (JSON.stringify(got) !== JSON.stringify(whole)) same = false; }
  ok("a ; in a text, a name or a comment doesn't end a statement: four statements and the last line end", whole.length === 5 && whole.join("") === tricky);
  ok("…wherever the file's chunks are cut", same);

  console.log("\n=== What it refuses ===");
  const ids = { next: 0 }, refuses = (s, re) => { try { M.splitStatement(s, ids); return false; } catch (e) { return re.test(e.message); } };
  ok("a statement within the limit is copied as it is", M.splitStatement("INSERT INTO a VALUES('x');", ids).join() === "INSERT INTO a VALUES('x');");
  ok("a long statement that isn't an INSERT is an error, not a broken file", refuses("CREATE TABLE a(b DEFAULT '" + "x".repeat(D1_LIMIT) + "');", /isn't an INSERT/));
  ok("so is a long binary value", refuses("INSERT INTO a VALUES(X'" + "00".repeat(D1_LIMIT) + "');", /too long for D1 even/));
  ok("and a backup cut off in the middle of a row", refuses("INSERT INTO a VALUES('" + "x".repeat(D1_LIMIT), /cut off/));
  r = run(file("backup.sql"));
  ok("it won't write over a file that's already there", r.status === 1 && /already there/.test(r.stderr) && fs.readFileSync(file("backup.restore.sql"), "utf8") === ready);
  fs.writeFileSync(file("cut.sql"), "INSERT INTO a VALUES('" + "x".repeat(D1_LIMIT));
  r = run(file("cut.sql"), file("cut-out.sql"));
  ok("a failed run leaves no half-written file", r.status === 1 && !fs.existsSync(file("cut-out.sql")));
  r = run();
  ok("with no file it says how to use it", r.status === 1 && /Usage/.test(r.stderr));
  fs.rmSync(dir, { recursive: true, force: true });
})();
