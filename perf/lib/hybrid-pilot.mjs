// Measurements are per invocation. The actual CPU time comes from Cloudflare's
// invocation record, joined by request ID. Never log input, SQL or record IDs.
export const phases = ["hello","poll","redeem","confirm","backup","read","inspect","progress","plan","practice","stage","transfer","cancel","pull"];
export const kinds = ["artwork","order","manifest","customer","gift","shop","product","payout","stock","quote","ledger","finish","activated"];

export function metered(db, counters) {
  const statements = new WeakMap();
  const tally = result => {
    const { rows_read, rows_written } = result?.meta || {};
    counters.statements++;
    if (!Number.isSafeInteger(rows_read) || !Number.isSafeInteger(rows_written)) counters.incomplete = true;
    else { counters.read += rows_read; counters.written += rows_written; }
    return result;
  };
  const call = async fn => {
    try { return await fn(); }
    catch (error) { counters.incomplete = true; throw error; }
  };
  function wrap(st) {
    const out = {
      bind: (...args) => wrap(st.bind(...args)),
      all: () => call(async () => tally(await st.all())),
      run: () => call(async () => tally(await st.run())),
      // first() drops D1 metadata. Keep one query and read its first row.
      async first(column) {
        const row = (await out.all()).results?.[0];
        if (!row) return null;
        if (column == null) return row;
        if (!Object.hasOwn(row, column)) throw Error("D1 result column unavailable.");
        return row[column];
      },
      raw: (...args) => { counters.incomplete = true; return st.raw(...args); },
    };
    statements.set(out, st);
    return out;
  }
  return {
    prepare: sql => wrap(db.prepare(sql)),
    batch: list => call(async () => (await db.batch(list.map(st => statements.get(st) || st))).map(tally)),
    exec: sql => { counters.incomplete = true; return db.exec(sql); },
  };
}

export async function measure(env, invoke, log = data => console.log(data)) {
  const started = Date.now();
  const stats = { started, read: 0, written: 0, statements: 0, incomplete: false, artworkBytes: 0 };
  const local = { ...env, DB: env.DB && metered(env.DB, stats),
    pilotLabel(op, verb, trial) {
      if (op !== "pull" && op !== "approvalTransport") return;
      const phase = op === "pull" ? "pull" : verb === "page" ? (trial ? "practice" : "transfer") : verb;
      if (!phases.includes(phase)) return;
      stats.phase = phase;
      // If a hard CPU stop prevents the final line, retain the category.
      log({ event: "odd_pilot_start", phase, started });
    },
    pilotPhase(kind, artworkBytes) {
      if (kinds.includes(kind)) stats.kind = kind;
      if (Number.isSafeInteger(artworkBytes) && artworkBytes >= 0) stats.artworkBytes = artworkBytes;
    },
  };
  let result;
  try { result = await invoke(local); return result; }
  finally {
    if (stats.phase) {
      const header = result?.headers?.get("content-length");
      const responseBytes = header && /^\d+$/.test(header) ? Number(header) : null;
      log({ event: "odd_pilot_end", ...stats, ended: Date.now(), status: result?.status ?? 0, responseBytes });
    }
  }
}
