/**
 * D1-backed rate limiter for edge Functions.
 * ========================================================================
 * Fixed 60-second window per (bucket, client IP), stored in the D1
 * `rate_limits` table (migrations/0005).
 *
 * ---- WHY D1, NOT KV ----
 * A limiter writes on nearly every rate-limited request. Workers KV's free
 * tier allows only 1,000 writes/day across the whole account; D1's allows
 * 100,000 row writes/day, and an UPSERT … RETURNING increments atomically,
 * so counts are exact rather than best-effort read-then-write.
 *
 * ---- TWO MODES ----
 * - rateLimited(): counts EVERY request (public endpoints: order submit,
 *   checkout, shipping quotes, login attempts). One D1 row write per call.
 * - rateLimitCheck() + rateLimitHit(): check without writing, and count
 *   only FAILURES. requireAdmin() uses this, so normal admin-panel clicks
 *   with a valid session write nothing at all; only wrong guesses count.
 * - rateLimitReserve() + rateLimitRelease(): count first, give back after
 *   anything that wasn't a wrong guess. Sign-in uses this, so requests sent
 *   at the same moment can't all get past a check before any is counted.
 *
 * ---- RESILIENCE ----
 * A D1 error (table not migrated yet, outage) never takes the storefront or
 * admin panel down — but it doesn't switch limiting OFF either (failed admin
 * logins must still be counted during a D1 outage). The
 * counts fall back to this isolate's memory for the window, so the same
 * limits still apply per IP (per isolate) until D1 is back. No D1 binding at
 * all (local dev / tests) still means no limiting. Once an isolate has seen
 * an IP over the limit, it short-circuits in memory for the rest of that
 * window, so a blocked burst doesn't keep costing D1 writes.
 *
 * A Cloudflare WAF rate-limiting rule (the free plan includes one) is the
 * better tool against a large distributed flood, since it stops requests
 * before any Function runs.
 */

const WINDOW_SECONDS = 60;
const CLEANUP_PROBABILITY = 0.02; // ~1 in 50 writes also sweeps expired rows

// Who to count against. An IPv4 address is counted as itself. An IPv6 address is counted by its /64 —
// one home or one server gets a whole /64 (and usually far more), so counting each exact address let
// a single machine have a fresh budget on every request just by moving within its own block.
function clientIp(request){
  const ip = (request && request.headers && request.headers.get("CF-Connecting-IP")) || "unknown";
  return ip.includes(":") ? ipv6Prefix64(ip) : ip;
}
export function ipv6Prefix64(ip){
  let s = String(ip || "").toLowerCase().split("%")[0];
  if(s.includes(".")) return s;                         // an IPv4-mapped form: leave it alone
  let groups;
  if(s.includes("::")){
    const [head, tail] = s.split("::");
    const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
    groups = h.concat(Array(Math.max(0, 8 - h.length - t.length)).fill("0"), t);
  } else groups = s.split(":");
  if(groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return s;   // not something we can read: count it as written
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

function hasDb(env){
  return !!(env && env.DB && typeof env.DB.prepare === "function");
}

// Per-isolate "already blocked this window" cache, keyed like the D1 rows.
// Old windows' keys simply stop being looked up; the map stays tiny.
const _blocked = new Map();
// Per-isolate fallback counts, used only while D1 is erroring. Pruned of past windows as it grows.
const _memCount = new Map();
function memIncrement(w){
  if(_memCount.size > 5000){ for(const [k, v] of _memCount) if(v.expiresAt < w.nowSeconds) _memCount.delete(k); }
  const cur = _memCount.get(w.key) || { count: 0, expiresAt: w.expiresAt };
  cur.count++; _memCount.set(w.key, cur);
  return cur.count;
}
function memCount(w){ const cur = _memCount.get(w.key); return cur ? cur.count : 0; }

// `request` null = one counter for the whole install (see the *Global functions below); a string instead of a
// request = a counter for that (an account's hashed email, say: adminAuth.js), wherever the request comes from.
// `also` narrows an address's counter or mark to one thing at that address (an account, adminAuth.js).
function windowInfo(bucket, request, windowSeconds, also){
  const span = windowSeconds || WINDOW_SECONDS;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const windowIndex = Math.floor(nowSeconds / span);
  const windowEnd = (windowIndex + 1) * span;
  return {
    key: "rl:" + bucket + ":" + (typeof request === "string" ? request : request ? clientIp(request) : "*") + (also ? "|" + also : "") + ":" + windowIndex,
    retryAfter: Math.max(windowEnd - nowSeconds, 1),
    expiresAt: windowEnd + span, // keep one extra window, then sweep
    nowSeconds,
  };
}

function blockedResult(w){
  return { blocked: true, retryAfter: w.retryAfter };
}
const OPEN = { blocked: false, retryAfter: 0 };

// Atomic +1; returns the new count.
async function increment(db, w){
  const bump = db.prepare(
    "INSERT INTO rate_limits (key, count, expiresAt) VALUES (?, 1, ?) " +
    "ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count"
  ).bind(w.key, w.expiresAt);
  // A checkout can hit several buckets. Keep the occasional expiry sweep in
  // the same D1 round trip and read the counter from the first statement.
  const sweep = Math.random() < CLEANUP_PROBABILITY;
  if (sweep && typeof db.batch === "function") {
    const [updated] = await db.batch([bump,
      db.prepare("DELETE FROM rate_limits WHERE expiresAt < ?").bind(w.nowSeconds)]);
    const count = updated.results[0].count;
    if (!Number.isSafeInteger(count) || count < 1) throw Error("Missing rate limit count");
    return count;
  }
  const row = await bump.first();
  if (sweep) await db.prepare("DELETE FROM rate_limits WHERE expiresAt < ?").bind(w.nowSeconds).run();
  return Number(row && row.count) || 0;
}

// Counts this request and reports whether it's over `limit` for the window.
// Returns {blocked, retryAfter}. `bucket` groups call sites under one budget.
export async function rateLimited(env, bucket, request, limit, windowSeconds){
  if(!hasDb(env)) return OPEN; // local dev / tests without a D1 binding
  const w = windowInfo(bucket, request, windowSeconds);
  if(_blocked.has(w.key)) return blockedResult(w);
  try{
    const count = await increment(env.DB, w);
    if(count > limit){ _blocked.set(w.key, true); return blockedResult(w); }
    return OPEN;
  }catch(err){
    console.error("Rate limiter error (bucket=" + bucket + "), counting in memory:", err);
    if(memIncrement(w) > limit){ _blocked.set(w.key, true); return blockedResult(w); }
    return OPEN;
  }
}

// Read-only: is this IP already at/over `limit` in this window? No write. `windowSeconds` (optional)
// counts over a longer window than the usual minute; pass the same one to rateLimitHit.
export async function rateLimitCheck(env, bucket, request, limit, windowSeconds){
  if(!hasDb(env)) return OPEN;
  const w = windowInfo(bucket, request, windowSeconds);
  if(_blocked.has(w.key)) return blockedResult(w);
  try{
    const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE key = ?").bind(w.key).first();
    if(row && Number(row.count) >= limit){ _blocked.set(w.key, true); return blockedResult(w); }
    return OPEN;
  }catch(err){
    console.error("Rate limiter check error (bucket=" + bucket + "), checking memory:", err);
    if(memCount(w) >= limit){ _blocked.set(w.key, true); return blockedResult(w); }
    return OPEN;
  }
}

// Record one failure against the bucket (pairs with rateLimitCheck). Returns this IP's new count for
// the window (0 with no database).
export async function rateLimitHit(env, bucket, request, windowSeconds){
  if(!hasDb(env)) return 0;
  const w = windowInfo(bucket, request, windowSeconds);
  try{ return await increment(env.DB, w); }
  catch(err){ console.error("Rate limiter hit error (bucket=" + bucket + "), counting in memory:", err); return memIncrement(w); }
}

// Reserve-first, for budgets of FAILED credentials (adminAuth.js sign-in and "confirm it's you"): takes one slot in
// the window with the same atomic +1 as rateLimited, BEFORE the credential is checked, and reports whether that
// went past `limit`. Checking first and counting after let a burst of requests sent at the same moment all read
// the count before any of them added to it, and so all get a guess (review #73). The caller gives the slot back
// with rateLimitRelease when the attempt turns out not to be a wrong credential. `who`: a request (its address),
// a string (an account's key) or null (the whole install). The answer carries the exact key and where it was
// counted, so the give-back hits the same window even if the clock has moved on to the next one. It neither reads
// nor fills the per-isolate "already blocked" cache: a slot given back can bring the count under the limit again.
export async function rateLimitReserve(env, bucket, who, limit, windowSeconds, also){
  if(!hasDb(env)) return { blocked: false, retryAfter: 0, key: null, where: "none" };
  const w = windowInfo(bucket, who, windowSeconds, also);
  let count, where = "db";
  try{ count = await increment(env.DB, w); }
  catch(err){
    console.error("Rate limiter reserve error (bucket=" + bucket + "), counting in memory:", err);
    count = memIncrement(w); where = "memory";
  }
  return { blocked: count > limit, retryAfter: w.retryAfter, key: w.key, where };
}
export async function rateLimitRelease(env, slot){
  if(!slot || !slot.key) return;
  if(slot.where === "memory"){
    const cur = _memCount.get(slot.key);
    if(cur && cur.count > 0) cur.count--;
    return;
  }
  if(slot.where !== "db" || !hasDb(env)) return;
  try{ await env.DB.prepare("UPDATE rate_limits SET count = count - 1 WHERE key = ? AND count > 0").bind(slot.key).run(); }
  catch(err){ console.error("Rate limiter release error (" + slot.key + "):", err); }
}

// One budget for the WHOLE install over a longer window, whoever is asking — for counting failed
// sign-ins. A per-address limit alone is no limit against someone with many addresses. Same
// check-then-count pair as above; fails toward "not blocked" only when there is no database at all.
export async function rateLimitCheckGlobal(env, bucket, limit, windowSeconds){
  if(!hasDb(env) || !(limit > 0)) return OPEN;
  const w = windowInfo(bucket, null, windowSeconds);
  if(_blocked.has(w.key)) return blockedResult(w);
  try{
    const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE key = ?").bind(w.key).first();
    if(row && Number(row.count) >= limit){ _blocked.set(w.key, true); return blockedResult(w); }
    return OPEN;
  }catch(err){
    console.error("Rate limiter global check error (bucket=" + bucket + "), checking memory:", err);
    if(memCount(w) >= limit){ _blocked.set(w.key, true); return blockedResult(w); }
    return OPEN;
  }
}
export async function rateLimitHitGlobal(env, bucket, windowSeconds){
  if(!hasDb(env)) return;
  const w = windowInfo(bucket, null, windowSeconds);
  try{ await increment(env.DB, w); }
  catch(err){ console.error("Rate limiter global hit error (bucket=" + bucket + "), counting in memory:", err); memIncrement(w); }
}

// A mark on this request's address that lasts `seconds` (an address that signed in, adminAuth.js), kept in the same
// table: the sweep above removes it once it has run out. rateLimitMarked: is there one still? A database error
// reads as no mark — never as a pass.
export async function rateLimitMark(env, bucket, request, seconds, also){
  if(!hasDb(env)) return;
  const key = "rl:" + bucket + ":" + clientIp(request) + (also ? "|" + also : ""), until = Math.floor(Date.now() / 1000) + seconds;
  try{
    await env.DB.prepare("INSERT INTO rate_limits (key, count, expiresAt) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1, expiresAt = excluded.expiresAt")
      .bind(key, until).run();
  }catch(err){ console.error("Rate limiter mark error (bucket=" + bucket + "):", err); }
}
export async function rateLimitMarked(env, bucket, request, also){
  if(!hasDb(env)) return false;
  try{
    const row = await env.DB.prepare("SELECT 1 AS x FROM rate_limits WHERE key = ? AND expiresAt > ?").bind("rl:" + bucket + ":" + clientIp(request) + (also ? "|" + also : ""), Math.floor(Date.now() / 1000)).first();
    return !!row;
  }catch(err){ console.error("Rate limiter mark check error (bucket=" + bucket + "):", err); return false; }
}

export function rateLimitResponse(retryAfter){
  return new Response(JSON.stringify({status:"error", message:"Too many requests — try again shortly."}), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter) }
  });
}
