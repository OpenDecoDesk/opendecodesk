#!/usr/bin/env node
// Makes a D1 backup (the SQL `wrangler d1 export` writes: scripts/d1-backup.sh, Update now) loadable again.
//
//   node scripts/prepare-restore.mjs backup.sql            writes backup.restore.sql
//   node scripts/prepare-restore.mjs backup.sql out.sql
//
// An export loads as it is only when neither of these is true, and here both can be:
//   * It writes each table with its rows before the next table, and a row can't go into a table that refers to one not
//     made yet ("no such table: main.transfers": orgs refers to it). Here every table is made first, then the rows.
//   * It writes every row as one INSERT, and D1 refuses a statement over 100,000 bytes ("statement too long:
//     SQLITE_TOOBIG"): a published catalog, a big campaign email. Here the long text in such a statement goes into a
//     helper table in pieces, and the INSERT puts it together again; the helper table is dropped at the end.
// Everything else is copied as it is, in its order. At the end, email campaigns that were scheduled or sending are paused
// (functions/_lib/campaigns.js HELD_KEY): some of their emails may have gone out after the backup was made.
// The backup itself isn't changed. The file is read as a stream (twice), whatever its size. Docs: docs/operations.md, "Restoring".
import { quarantine } from "./restore-access.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_STATEMENT = 90000;   // bytes; D1's limit is 100,000
const PIECE = 60000;                  // bytes of one piece, as SQL
const LONG = 1000;                    // characters: shorter text stays in its statement
export const HELPER = "_restore_pieces";
const bytes = (s) => Buffer.byteLength(s, "utf8");

// Splits SQL into statements across chunks: push(text) → the statements that ended in it, rest() → what's left.
// A ; inside '…', "…", `…`, […], -- or /* */ doesn't end one. (A trigger's body comes out in several pieces; they are
// copied one after another unchanged, so that doesn't matter.)
export function statementSplitter() {
  let cur = "", from = 0, close = "";
  const scan = (final) => {
    const out = [];
    let start = 0, i = from;
    for (; i < cur.length; i++) {
      const c = cur[i];
      if (close) {
        if (close === "*/") { if (c === "*" && cur[i + 1] === "/") { close = ""; i++; } else if (c === "*" && i + 1 >= cur.length && !final) break; }
        else if (c === close) close = "";   // '' inside a text closes and opens it again: the same thing
        continue;
      }
      if (c === "'" || c === '"' || c === "`") close = c;
      else if (c === "[") close = "]";
      else if (c === "-" || c === "/") {
        if (i + 1 >= cur.length && !final) break;   // the next chunk says whether a comment starts here
        if (c === "-" && cur[i + 1] === "-") { close = "\n"; i++; }
        else if (c === "/" && cur[i + 1] === "*") { close = "*/"; i++; }
      } else if (c === ";") { out.push(cur.slice(start, i + 1)); start = i + 1; }
    }
    cur = cur.slice(start); from = i - start;
    return out;
  };
  return { push(text) { cur += text; return scan(false); }, rest() { const out = scan(true); if (cur) out.push(cur); cur = ""; from = 0; return out; } };
}

// Text in pieces of at most PIECE bytes as SQL, never through the middle of a character.
function piecesOf(text) {
  const out = [];
  let cur = [], n = 0;
  for (const ch of text) {
    const b = ch === "'" ? 2 : bytes(ch);
    if (n + b > PIECE) { out.push(cur.join("")); cur = []; n = 0; }
    cur.push(ch); n += b;
  }
  if (cur.length) out.push(cur.join(""));
  return out;
}
const quoted = (t) => "'" + t.replace(/'/g, "''") + "'";

// One statement as the statements that do the same within the limit. `ids`: { next } numbers the long texts.
export function splitStatement(sql, ids) {
  if (bytes(sql) <= MAX_STATEMENT) return [sql];
  const what = sql.trim().slice(0, 60).replace(/\s+/g, " ");
  if (!/^\s*INSERT\s/i.test(sql)) throw new Error(`A statement is too long for D1 and isn't an INSERT, so it can't be split: ${what}…`);
  const before = [];
  // Read by hand, not with one regular expression, which a text of megabytes could make too deep. "names" are skipped,
  // so a quote in one isn't taken for a text; X'…' (binary) is left alone.
  let short = "", at = 0;
  while (at < sql.length) {
    const c = sql[at];
    if (c !== "'" && c !== '"') { short += c; at++; continue; }
    let end = at + 1;
    for (;;) {
      end = sql.indexOf(c, end);
      if (end < 0) throw new Error(`The backup is cut off in the middle of a row: ${what}…`);
      if (sql[end + 1] !== c) break;
      end += 2;
    }
    const whole = sql.slice(at, end + 1);
    if (c === '"' || whole.length < LONG || /[A-Za-z0-9_]/.test(sql[at - 1] || "")) short += whole;
    else {
      const id = ++ids.next;
      piecesOf(whole.slice(1, -1).replace(/''/g, "'")).forEach((t, n) => before.push(`\nINSERT INTO "${HELPER}" VALUES(${id},${n},${quoted(t)});`));
      short += `(SELECT group_concat(t,'') FROM (SELECT t FROM "${HELPER}" WHERE id=${id} ORDER BY n))`;
    }
    at = end + 1;
  }
  if (bytes(short) > MAX_STATEMENT) throw new Error(`A row is too long for D1 even with its long text taken out: ${what}…`);
  return [...before, short];
}

// What goes first: the tables, and the PRAGMA that lets rows refer to rows that come later.
const isFirst = (st) => /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:CREATE\s+TABLE|PRAGMA)\s/i.test(st);

const HOLD_CAMPAIGNS = `
INSERT OR REPLACE INTO "global_settings" (key, value) SELECT 'campaignHeld:' || id, json_object('at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'why', 'restored') FROM "email_campaigns" WHERE status IN ('scheduled', 'sending');
`;
const tableOf = (st) => ((/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(\w+)/i.exec(st)) || [])[1];

async function* statementsOf(input) {
  const split = statementSplitter();
  for await (const chunk of fs.createReadStream(input, { encoding: "utf8", highWaterMark: 1 << 20 })) yield* split.push(chunk);
  yield* split.rest();
}

export async function prepareRestore(input, output) {
  const ids = { next: 0 };
  let long = 0;
  const out = fs.createWriteStream(output, { flags: "wx", mode: 0o600 });   // never over a file that's there
  const failed = new Promise((_, no) => out.on("error", no));
  failed.catch(() => {});
  const write = (s) => out.write(s) ? null : Promise.race([new Promise(r => out.once("drain", r)), failed]);
  const put = async (st) => {
    const parts = splitStatement(st, ids);
    if (parts.length > 1) long++;
    for (const p of parts) await write(p);
  };
  await Promise.race([new Promise(r => out.once("open", r)), failed]);
  try {
    const tables = new Set();
    for await (const st of statementsOf(input)) if (isFirst(st)) { tables.add(tableOf(st)); await put(st); }
    await write(`\nCREATE TABLE "${HELPER}" (id INTEGER, n INTEGER, t TEXT, PRIMARY KEY (id, n));`);
    for await (const st of statementsOf(input)) if (!isFirst(st)) await put(st);
    await write(`\nDROP TABLE "${HELPER}";\n`);
    await write(quarantine(tables));
    if (tables.has("email_campaigns") && tables.has("global_settings")) await write(HOLD_CAMPAIGNS);
    await Promise.race([new Promise(r => out.end(r)), failed]);
  } catch (e) { out.destroy(); fs.rmSync(output, { force: true }); throw e; }
  return { long };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, given] = process.argv.slice(2);
  if (!input) { console.error("Usage: node scripts/prepare-restore.mjs backup.sql [out.sql]"); process.exit(1); }
  const output = given || path.join(path.dirname(input), path.basename(input).replace(/\.sql$/i, "") + ".restore.sql");
  try {
    const { long } = await prepareRestore(input, output);
    console.log(`Wrote ${output}. Every table is made before the rows; rows that were too long for D1 and are now split: ${long}. Web access has been quarantined. Follow docs/operations.md before switching databases.`);
  } catch (e) {
    console.error(e && e.code === "EEXIST" ? `${output} is already there. Delete it or give another name.` : String((e && e.message) || e));
    process.exit(1);
  }
}
