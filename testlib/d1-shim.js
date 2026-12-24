// A Cloudflare D1-compatible binding backed by sql.js (SQLite compiled to
// WebAssembly — no native build, runs the same on a dev Mac and in CI).
// Lets tests run the REAL migrations and the REAL functions/_lib/db.js
// against a real SQLite engine instead of mocking every query.
//
// Numbers are bound as D1 binds them: every JS number is a REAL, so 'x:' || ? gives 'x:5.0' for 5 here too, and code
// that would only fail on Cloudflare fails in the tests.
//
// Mirrors the D1 surface db.js uses: prepare(sql).bind(...).first()/all()/run(),
// batch([...]) (one transaction), exec(sql) for migration files. Like D1,
// foreign keys are enforced, binding `undefined` or more than 100 parameters is an error, and meta.changes
// counts the rows triggers change too.

const initSqlJs = require("sql.js");

// D1 refuses a statement with more than 100 bound parameters; SQLite here would take thousands. Failing the
// same way makes every test catch an unchunked `IN (?,?,…)` list that would only break in production.
const D1_MAX_BOUND_PARAMS = 100;

function checkParams(params, sql){
  if(params.length > D1_MAX_BOUND_PARAMS) throw new Error("D1_ERROR: too many SQL variables (" + params.length + " bound, D1 allows " + D1_MAX_BOUND_PARAMS + ") in: " + sql.slice(0, 80));
  params.forEach((p, i) => {
    if(p === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value at index " + i + " in: " + sql.slice(0, 80));
  });
  return params.map(p => typeof p === "boolean" ? (p ? 1 : 0) : p);
}

// sql.js binds a whole number as an INTEGER, choosing with (n === (n | 0)): a Number object isn't equal to its value, so
// it takes the other way, sqlite3_bind_double.
let bindsReal = false;
function bindNumbersAsReal(raw){
  if(bindsReal) return;
  const st = raw.prepare("SELECT typeof(?)"), proto = Object.getPrototypeOf(st);
  const name = Object.getOwnPropertyNames(proto).find(n => typeof proto[n] === "function" && proto[n].length === 2 && /===\s*\(\w+\s*\|\s*0\)/.test(String(proto[n])));
  if(!name) throw new Error("d1-shim: sql.js's way of binding numbers wasn't found (another version?)");
  const plain = proto[name];
  proto[name] = function(n, at){ return plain.call(this, typeof n === "number" ? new Number(n) : n, at); };
  st.bind([5]); st.step(); const got = st.get()[0]; st.free();
  if(got !== "real") throw new Error("d1-shim: numbers are bound as " + got + ", not as D1 binds them");
  bindsReal = true;
}

function makeD1(SQL, raw){
  bindNumbersAsReal(raw);
  raw.run("PRAGMA foreign_keys = ON");

  function execute(sql, params){
    const stmt = raw.prepare(sql);
    try{
      stmt.bind(checkParams(params, sql));
      const rows = [];
      while(stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    }finally{ stmt.free(); }
  }
  // meta.changes as D1 reports it: every row the statement changed, its triggers' changes included (SQLite's
  // total_changes() before and after; sqlite3_changes() alone would leave the triggers' rows out, and code that
  // expects exactly one row would pass here and fail on D1).
  const totalChanges = () => raw.exec("SELECT total_changes()")[0].values[0][0];
  function meta(before){
    const last = raw.exec("SELECT last_insert_rowid() AS id")[0].values[0][0];
    return { changes: totalChanges() - before, last_row_id: last };
  }
  function bound(sql, params){
    return {
      _sql: sql, _params: params,
      async first(col){ const r = execute(sql, params)[0]; return r === undefined ? null : (col ? r[col] : r); },
      async all(){ const before = totalChanges(); const results = execute(sql, params); return { results, success: true, meta: meta(before) }; },
      async run(){ const before = totalChanges(); execute(sql, params); return { success: true, meta: meta(before) }; },
    };
  }
  return {
    _raw: raw,
    prepare(sql){
      return Object.assign(bound(sql, []), { bind: (...params) => bound(sql, params) });
    },
    async batch(stmts){
      raw.run("SAVEPOINT d1_batch");
      try{
        const out = [];
        // Each statement's rows come back too, as D1's batch returns them (an INSERT … RETURNING's ids, a batch of SELECTs).
        for(const s of stmts){ const before = totalChanges(); const results = execute(s._sql, s._params); out.push({ results, success: true, meta: meta(before) }); }
        raw.run("RELEASE d1_batch");
        return out;
      }catch(e){ raw.run("ROLLBACK TO d1_batch"); raw.run("RELEASE d1_batch"); throw e; }
    },
    // Runs a whole .sql file atomically, like `wrangler d1 execute --file`.
    execFile(sqlText){
      raw.run("BEGIN");
      try{ raw.exec(sqlText); raw.run("COMMIT"); }
      catch(e){ raw.run("ROLLBACK"); throw e; }
    },
    // Synchronous convenience for assertions.
    q(sql, ...params){ return execute(sql, params); },
  };
}

async function createD1(){
  const SQL = await initSqlJs();
  return makeD1(SQL, new SQL.Database());
}

module.exports = { createD1 };
