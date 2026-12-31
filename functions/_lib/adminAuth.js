/**
 * The gate every back-office endpoint goes through, and who is behind a request.
 * ========================================================================
 * PEOPLE. There are users (the `users` table), each with a role (the `roles` table, migrations/0089):
 *     admin (locked, always everything), manager, staff ("Back office"), production, and any role
 *     added on Users → Roles and permissions. A role says, per function of the back office, none /
 *     read / edit / full (functions/_lib/permissions.js).
 * requireAdmin(env, host, key, request, message, need) is the ONE place a role is enforced (`key` is
 * no longer a credential: it is only looked at to answer a stale "sess_" token plainly).
 * `need` is what the call needs: [[fn, level], ...] (any one is enough — permissions.js ACTION_PERM),
 * "*" (anyone signed in), or the older words "staff" (= anyone signed in) and "manager". Anything
 * else — including leaving it out — means admin only, so a call nobody thought about is closed to
 * everyone but admins.
 *
 * CREDENTIALS, in order:
 *   1. Cloudflare Access (optional — see access.js). When ACCESS_TEAM_DOMAIN + ACCESS_AUD are
 *      set, a valid Access JWT is REQUIRED on top of 2. It is an outer gate only: who you are
 *      inside the app is still the user you signed in as.
 *   2. A session COOKIE (`__Host-odd_admin`), issued by /api/admin-session after email +
 *      password (+ a code when two-step is on). HttpOnly, so page JavaScript — and therefore an
 *      XSS — can never read it; Secure; SameSite=Strict; 24h. Cookie requests must also carry a
 *      same-origin `Origin` header (SameSite alone still admits sibling *.example.com shops).
 *      The session belongs to a user: a disabled user's sessions stop working at once, and a
 *      session can be PENDING — the user must first finish setting up their account, replace a
 *      temporary password, or enrol in two-step — in which case only the route that finishes
 *      that step answers.
 * Nothing else. The installer's passphrase (the PROXY_ADMIN_PASSPHRASE secret) is the way in to a NEW
 * install and the way back in to a locked one, and only through the sign-in page: /api/admin-session
 * turns it into a session that must first set up the account (see "The installer's passphrase"
 * below). Sent with an API request (body.key, X-Admin-Key) it opens nothing (review #11).
 * Bearer "sess_…" tokens in the body/header are NOT accepted either: a token page JavaScript can hold
 * is one any XSS could copy out and replay.
 *
 * Every storage-dependent check FAILS CLOSED (503) — unlike the rate limiter, which may fail
 * open. Sign-in (/api/admin-session) takes a slot in its failure budget BEFORE the password, and only a
 * FAILED CREDENTIAL keeps it: being told "your role can't do that" or "finish setting up first" gives
 * it back, or one person clicking around would lock the whole office out.
 */

import { rateLimitCheck, rateLimitHit, rateLimitResponse, rateLimitReserve, rateLimitRelease, rateLimitMark, rateLimitMarked } from "./rateLimit.js";
import { verifyTurnstile } from "./turnstile.js";
import { jsonResponse } from "./http.js";
import { accessEnabled, verifyAccess } from "./access.js";
import { DEFAULT_ROLES, normalizePermissions, roleAllows, effectiveLevel, permRank } from "./permissions.js";
import { sealTotp } from "./totp.js";
import {
  insertAdminSession, deleteAdminSession, getSettingRaw, setSettingRaw, getAdminSession, setAdminSessionPending,
  deleteAllAdminSessions, getBootstrapState, insertFirstAdmin, updateUser, replaceRecoveryCodes, deleteUserSessions,
  recordFailedAdminLogin, getUserByEmail,
} from "./db.js";

const ADMIN_AUTH_BUCKET = "admin_auth";
// FAILED credential attempts per IP per minute. Only failures are counted
// (see requireAdmin), so this can be tight without ever throttling a signed-in
// admin clicking around — and those clicks cost no rate-limit writes at all.
const ADMIN_AUTH_LIMIT  = 10;
// FAILED sign-in attempts across the whole install, from any address, per 15 minutes. The per-address
// limit above is no limit against someone with many addresses; this one caps how fast a password,
// passphrase or code can be guessed at all. While it is used up, a NEW sign-in from an address that hasn't
// signed in here lately must pass a Turnstile check first (or, on a site without Turnstile keys, waits
// for the window to end) — people already signed in are not affected (their session is checked first).
// ADMIN_AUTH_GLOBAL_LIMIT overrides the number; 0 turns it off (and the per-account limit with it).
export const ADMIN_AUTH_GLOBAL_BUCKET = "admin_auth_all";
export const ADMIN_AUTH_GLOBAL_WINDOW = 15 * 60;
export function adminAuthGlobalLimit(env){
  const n = Number(env && env.ADMIN_AUTH_GLOBAL_LIMIT);
  return Number.isFinite(n) && String(env.ADMIN_AUTH_GLOBAL_LIMIT).trim() !== "" ? Math.max(0, Math.floor(n)) : 100;
}
// No ONE address may spend more than a fifth of that budget: past its share it is refused on its own
// (for the rest of the window) and its failures stop counting toward everyone's budget. So locking
// every new sign-in out takes at least five addresses (IPv6 counted by /64), not one.
const ADMIN_AUTH_IP_SHARE_BUCKET = "admin_auth_ip15";
export function adminAuthIpShare(env){
  const all = adminAuthGlobalLimit(env);
  return all > 0 ? Math.max(1, Math.floor(all / 5)) : 0;
}
// FAILED sign-ins per ACCOUNT (review #1), from any address, in the same 15 minutes: many addresses guessing one
// person's password are held up past this as everyone is past the whole budget. Counted under a hash of the
// email typed, never the email itself. ADMIN_AUTH_ACCOUNT_LIMIT overrides the number.
const ADMIN_AUTH_ACCOUNT_BUCKET = "admin_auth_acct";
export function adminAuthAccountLimit(env){
  const n = Number(env && env.ADMIN_AUTH_ACCOUNT_LIMIT);
  return Number.isFinite(n) && n > 0 && String(env.ADMIN_AUTH_ACCOUNT_LIMIT).trim() !== "" ? Math.floor(n) : 10;
}
async function accountKey_(email){
  const e = String(email || "").trim().toLowerCase();
  return e ? (await sha256Hex_("odd-signin-account:" + e)).slice(0, 32) : "";
}
// An address that signed in here (a right password) in the last 30 days is let past a spent install-wide budget
// without a check: the people who work here keep signing in while someone else floods the sign-in page. That mark
// alone does NOT touch an account's own budget: everyone behind an office's or a phone carrier's shared address
// would otherwise guess at any account without that limit. An address that signed in to THIS account in those 30
// days is counted for it separately — the same number of failures, its own counter — so a stranger who knows the
// email can't lock its owner out from where they usually are.
const ADMIN_KNOWN_BUCKET = "admin_known";
const ADMIN_KNOWN_ACCOUNT_BUCKET = "admin_known_acct";
const ADMIN_AUTH_TRUSTED_BUCKET = "admin_auth_trusted";
const ADMIN_KNOWN_SECONDS = 30 * 24 * 60 * 60;
// The owner adopted from before there were users has no email, and any email typed finds them (admin-session.js):
// every such try is one account's, or a new email each time would get a fresh budget. (`~` can't start an email
// anyone could register here.)
const NO_EMAIL_ACCOUNT = "~owner-without-email";
async function signInName_(env, email){
  const typed = String(email || "").trim().toLowerCase();
  if(!env.DB) return typed;
  try{
    if(typed && await getUserByEmail(env.DB, typed)) return typed;
    if(await getUserByEmail(env.DB, "")) return NO_EMAIL_ACCOUNT;
  }catch(e){ console.error("could not look up the account to count against:", e); }
  return typed;
}
export async function noteSignInAddress(env, request, user){
  await rateLimitMark(env, ADMIN_KNOWN_BUCKET, request, ADMIN_KNOWN_SECONDS);
  if(user) await rateLimitMark(env, ADMIN_KNOWN_ACCOUNT_BUCKET, request, ADMIN_KNOWN_SECONDS, await accountKey_(user.email || NO_EMAIL_ACCOUNT));
}
// The Turnstile check needs both halves: the secret to verify it, the site key for the page to show it.
const turnstileReady_ = (env) => !!(env && env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY);
const askForCheck_ = (env, message) => jsonResponse({ status: "error", code: "turnstile_required", siteKey: env.TURNSTILE_SITE_KEY,
  message: message || "There have been many failed sign-ins on this site just now. Complete the check to go on." }, 429);
// Before checking a credential sent without a session (/api/admin-session): this address's share (refused past
// it), then the whole budget — unless the address signed in here lately — and this account's (counted apart for an
// address that signed in to it lately).
// Past either, a Turnstile check (`turnstileToken`) is needed instead; a site without Turnstile keys refuses as before.
// Returns null, or the answer to send back.
// Each budget is spent FIRST, one slot each, in one atomic step per counter (rateLimitReserve): checking first and
// counting after a wrong password let a burst of requests sent at the same moment all get past the check before any
// of them was counted. The slots taken are pushed onto `slots`; the caller keeps them for a wrong password or code
// and gives every one back (releaseSignInSlots) on any other answer. When this refuses, it has given them back
// itself: a refusal here isn't a guess. Past its share an address takes no slot of the whole budget, as before.
export async function signInBudgetBlocked(env, request, { email = "", turnstileToken = "", slots = [] } = {}){
  const share = adminAuthIpShare(env);
  if(!(share > 0)) return null;
  const mine = await rateLimitReserve(env, ADMIN_AUTH_IP_SHARE_BUCKET, request, share, ADMIN_AUTH_GLOBAL_WINDOW);
  if(mine.blocked){ await rateLimitRelease(env, mine); return rateLimitResponse(mine.retryAfter); }
  const taken = [mine];
  try{
    const known = await rateLimitMarked(env, ADMIN_KNOWN_BUCKET, request);
    // A known address takes its slot of the whole budget too (its wrong passwords count, as before); it is only not
    // held up by it.
    const everyone = await rateLimitReserve(env, ADMIN_AUTH_GLOBAL_BUCKET, null, adminAuthGlobalLimit(env), ADMIN_AUTH_GLOBAL_WINDOW);
    taken.push(everyone);
    const all = known ? { blocked: false } : everyone;
    const account = await accountKey_(await signInName_(env, email));
    const trusted = !!account && await rateLimitMarked(env, ADMIN_KNOWN_ACCOUNT_BUCKET, request, account);
    const acct = !account ? { blocked: false }
      : trusted ? await rateLimitReserve(env, ADMIN_AUTH_TRUSTED_BUCKET, request, adminAuthAccountLimit(env), ADMIN_AUTH_GLOBAL_WINDOW, account)
      : await rateLimitReserve(env, ADMIN_AUTH_ACCOUNT_BUCKET, "acct:" + account, adminAuthAccountLimit(env), ADMIN_AUTH_GLOBAL_WINDOW);
    if(account) taken.push(acct);
    let refused = null;
    if(all.blocked || acct.blocked){
      if(!turnstileReady_(env)) refused = rateLimitResponse(Math.max(all.retryAfter || 0, acct.retryAfter || 0, 1));
      else if(!turnstileToken) refused = askForCheck_(env);
      else{
        const check = await verifyTurnstile(env, String(turnstileToken), request);
        if(!check.ok) refused = askForCheck_(env, check.message);
      }
    }
    if(refused){ await releaseSignInSlots(env, taken); return refused; }
  }catch(e){ await releaseSignInSlots(env, taken); throw e; }
  slots.push(...taken);
  return null;
}
// Gives back the slots signInBudgetBlocked or checkCurrentPassword took: the exact windows they were taken in, never
// keys made again now (the clock may have moved on to the next window).
export async function releaseSignInSlots(env, slots){
  for(const slot of slots || []) await rateLimitRelease(env, slot);
}

const SESSION_PREFIX  = "sess_";
export const SESSION_TTL_SEC = 24 * 60 * 60; // 24 hours
// __Host- prefix: the browser only accepts it with Secure + Path=/ + no
// Domain attribute, so a sibling subdomain can't plant or overwrite it.
export const SESSION_COOKIE = "__Host-odd_admin";

// Who performed the current admin request (for the audit log), keyed by the
// Request object so no handler signature has to change.
const _actors = new WeakMap();
// …and the user behind it: { id, email, name, role, pending, tokenHash, bootstrap }.
const _users = new WeakMap();

// The built-in roles' keys. Any other role is a row of `roles`; checked against the table, never an object
// lookup on a typed string ("constructor" is not a role).
const BUILT_IN_ROLE_KEYS = ["admin", "manager", "staff", "production"];
export const isRole = (role) => BUILT_IN_ROLE_KEYS.includes(role);
export const ROLE_LABELS = { staff: "Back office", manager: "Manager", admin: "Admin", production: "Production" };

// A user's role as the gate uses it: { key, name, rank, locked, builtIn, permissions }. `row` is their
// roles row (getAdminSession), or null on a database from before roles were rows — then the built-in
// defaults. A built-in row with no permissions stored follows its defaults. Unknown: null (no access).
export function resolveRole(key, row){
  const def = BUILT_IN_ROLE_KEYS.includes(key) ? DEFAULT_ROLES[key] : null;
  if(key === "admin") return { ...DEFAULT_ROLES.admin };                       // locked: always everything
  if(row){
    const permissions = row.permissions ? normalizePermissions(row.permissions) : def ? def.permissions : normalizePermissions(null);
    return { key: row.key, name: row.name, rank: row.rank, locked: !!row.locked, builtIn: !!row.builtIn, permissions };
  }
  return def ? { ...def } : null;
}

// Whether a role clears what a call needs (see the header).
function allows_(role, need){
  if(!role) return false;
  if(need === "*" || need === "staff") return true;
  if(need === "manager") return role.rank >= DEFAULT_ROLES.manager.rank;
  if(Array.isArray(need)) return roleAllows(role, need);
  return role.key === "admin";
}

function errorResponse(message, status){
  return jsonResponse({status:"error", message}, status);
}

// Constant-time string compare — prevents timing-based passphrase guessing.
export function timingSafeEqual(a, b){
  if(typeof a !== "string" || typeof b !== "string") return false;
  if(a.length !== b.length) return false;
  let diff = 0;
  for(let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function readCookie(request, name){
  const header = (request.headers && request.headers.get("Cookie")) || "";
  for(const part of header.split(";")){
    const i = part.indexOf("=");
    if(i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

export function sessionCookieHeader(token, maxAgeSec){
  return SESSION_COOKIE + "=" + token + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + maxAgeSec;
}
// The session cookie this request carries: ours, else (an adopted install, LEGACY_LABEL_PREFIX) the one the install
// set under its old name, so its signed-in admins aren't signed out by the move. New sessions always get ours.
export function readSessionCookie(request, env){
  const own = readCookie(request, SESSION_COOKIE);
  if(own) return own;
  const legacy = legacyLabels_(env, "odd")[1];
  return legacy ? readCookie(request, "__Host-" + legacy + "_admin") : null;
}
export function clearSessionCookieHeader(){
  return SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0";
}

// CSRF guard for cookie-authenticated requests: the browser always sends
// Origin on a cross-origin POST/DELETE, and on same-origin fetch() POSTs.
export function isSameOrigin(request){
  const origin = request.headers.get("Origin");
  if(!origin) return false;
  try{ return new URL(origin).host === new URL(request.url).host; }
  catch{ return false; }
}

async function sha256Hex_(text){
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

// Issue a new session token and store its hash in D1.
// Returns {token, expires} on success; throws on a storage failure.
// `userId` is whose session it is; `pending` a step they must finish first (see the header).
export async function issueSession(env, userId = null, pending = null){
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const token   = SESSION_PREFIX + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  const expires = new Date(Date.now() + SESSION_TTL_SEC * 1000).toISOString();
  await insertAdminSession(env.DB, await sha256Hex_(token), expires, userId, pending);
  return {token, expires};
}

export async function revokeSession(env, token){
  if(token && /^sess_[0-9a-f]{48}$/.test(token) && env.DB){
    await deleteAdminSession(env.DB, await sha256Hex_(token));
  }
}

// "Sign out everywhere": every session of the user this token belongs to, this one included.
// Returns that user's id, or null when the token isn't a live session.
export async function revokeUserSessionsFor(env, token){
  if(!token || !/^sess_[0-9a-f]{48}$/.test(token) || !env.DB) return null;
  const sess = await readSession_(env, token);
  if(!sess || sess === "unavailable" || !sess.user) { await revokeSession(env, token); return null; }
  await deleteUserSessions(env.DB, sess.user.id);
  return sess.user.id;
}

// The user behind a session token, or null (no session, an expired one, or storage unreachable).
export async function sessionUserId(env, token){
  if(!token || !env.DB) return null;
  const sess = await readSession_(env, token);
  return sess && sess !== "unavailable" && sess.user ? sess.user.id : null;
}

// Returns the active TOTP secret: the one stored in D1 (set via the admin panel) takes
// precedence over the TOTP_SECRET env var (backward compat for installs that set the secret
// manually). Returns "" if neither is configured.
//
// THROWS on a storage error rather than returning "". Returning "" there would mean "2FA is
// off", so an outage would silently downgrade login to passphrase-only. Callers must treat a
// throw as "auth unavailable" (503), never as "no 2FA".
export async function getActiveSecret(env){
  if(env.DB){
    const stored = await getSettingRaw(env.DB, "totpSecret");
    if(stored) return stored;
  }
  return env.TOTP_SECRET || "";
}

// ---- Passwords ---------------------------------------------------------------------------------
// Each user's password is kept as a salted hash in users.password.
//   - The hash is keyed with a secret, so a copy of the database alone can't be used to guess anyone's
//     password: PASSWORD_PEPPER, a random secret of its own, when the install has one (`npm run setup`
//     and the desktop program make it), else the PROXY_ADMIN_PASSPHRASE secret. A record made under the
//     pepper says so (`pepper`, a short mark of it), so adding a pepper later voids nobody: the next
//     sign-in remakes the record under it.
//   - PBKDF2 rounds: 100,000 in the desktop edition; on Cloudflare 10,000, because a Worker on the Free
//     plan gets very little CPU per request and sign-in has to fit in it. PASSWORD_ITERATIONS (at most
//     100,000, the most a Worker's PBKDF2 allows) raises it on a paid plan. A record made with fewer
//     rounds is remade with the new number the next time its password is typed.
//   - A short mark of the passphrase is stored in each record, whichever key made the hash. Replace the
//     passphrase (`npm run setup -- --new-passphrase`) and no record's mark matches any more: every stored
//     password is void. That is the price of recovering a locked-out install, and the Users page
//     says who needs a new one.
const LEGACY_PASSWORD_SETTING = "adminPassword";   // where the one shared password lived before users
const SECRET_MARK_SETTING = "adminSecretMark";     // the mark of the secret last used to get in or set a password
const PASSWORD_ITERATIONS = 10000;
const MAX_PASSWORD_ITERATIONS = 100000;
// The rounds a new record gets here. The desktop edition is told by EDITION (hostConfig.js isDesktopEdition,
// repeated so the files pasted together with this one in tests needn't include it).
export function passwordIterations(env){
  if(String((env && env.EDITION) || "").trim().toLowerCase() === "desktop") return MAX_PASSWORD_ITERATIONS;
  const raw = env && env.PASSWORD_ITERATIONS, n = Number(raw);
  if(raw == null || String(raw).trim() === "" || !Number.isFinite(n)) return PASSWORD_ITERATIONS;
  return Math.min(MAX_PASSWORD_ITERATIONS, Math.max(PASSWORD_ITERATIONS, Math.floor(n)));
}
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;

// An install that started under another name (a copy of this code made before it was OpenDecoDesk) signed its
// passwords, sessions and links with labels starting with that name instead of "odd". LEGACY_LABEL_PREFIX (a plain
// variable, e.g. "myshop") makes the checks accept those too, so moving such an install over doesn't void everyone's
// password or the links already sent. New marks, tokens and cookies always use the odd- labels. Kept identical in
// adminAuth.js, quoteToken.js, http.js and db.js (test177 checks): the tests paste these files together.
function legacyLabels_(env, label) {
  const p = String((env && env.LEGACY_LABEL_PREFIX) || "").trim().toLowerCase();
  return /^[a-z][a-z0-9]{0,19}$/.test(p) && p !== "odd" && label.includes("odd") ? [label, label.replace("odd", p)] : [label];
}

const hex_ = (buf) => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
async function hmacHex_(keyText, data){
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex_(await crypto.subtle.sign("HMAC", k, typeof data === "string" ? new TextEncoder().encode(data) : data));
}
// `keyText`: the secret the hash is keyed with (passwordKey_).
async function passwordHash_(keyText, password, saltHex, iterations){
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(saltHex.match(/../g), h => parseInt(h, 16));
  return hmacHex_(keyText, await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, k, 256));
}
async function secretMark_(env, label = "odd-admin-password-v1"){ return (await hmacHex_(env.PROXY_ADMIN_PASSPHRASE, label)).slice(0, 16); }
// The mark a record made under PASSWORD_PEPPER carries ("" with no pepper set): which pepper made it.
async function pepperMark_(env){ return env && env.PASSWORD_PEPPER ? (await hmacHex_(env.PASSWORD_PEPPER, "odd-password-pepper-v1")).slice(0, 16) : ""; }
// The key a record's hash is made with: the pepper for a record that says so, else the passphrase. With no
// record (a new one), the pepper when there is one.
function passwordKey_(env, rec){
  if(rec) return rec.pepper ? env.PASSWORD_PEPPER : env.PROXY_ADMIN_PASSPHRASE;
  return env.PASSWORD_PEPPER || env.PROXY_ADMIN_PASSPHRASE;
}
// Is this a mark made under the secret in force now (under any accepted label — see legacyLabels_)?
async function markIsCurrent_(env, mark){
  if(!mark) return false;
  for(const label of legacyLabels_(env, "odd-admin-password-v1")) if(mark === await secretMark_(env, label)) return true;
  return false;
}

// A stored record as an object, or null if it isn't one (nothing stored, not JSON, or numbers
// that would be a way to burn CPU).
function passwordRecord_(raw){
  if(!raw || typeof raw !== "string") return null;
  let rec;
  try{ rec = JSON.parse(raw); }catch(e){ return null; }
  if(!rec || typeof rec.hash !== "string" || typeof rec.salt !== "string" || !/^(?:[0-9a-f]{2}){8,64}$/.test(rec.salt)) return null;
  if(!Number.isInteger(rec.iterations) || rec.iterations < 1 || rec.iterations > MAX_PASSWORD_ITERATIONS) return null;
  if(rec.pepper != null && !(typeof rec.pepper === "string" && /^[0-9a-f]{16}$/.test(rec.pepper))) return null;
  return rec;
}
// …and only if it was made under the secret in force now — and, for one made under a pepper, that same pepper.
async function usableRecord_(env, raw){
  const rec = passwordRecord_(raw);
  if(!rec || !env.PROXY_ADMIN_PASSPHRASE || !(await markIsCurrent_(env, rec.mark))) return null;
  if(rec.pepper && rec.pepper !== await pepperMark_(env)) return null;
  return rec;
}

export async function userHasUsablePassword(env, user){
  return !!(user && await usableRecord_(env, user.password));
}

// True only for an existing user with a usable password who typed it. Does the same work for a
// user that doesn't exist or has no password, so the time taken says nothing about either.
export async function verifyUserPassword(env, user, key){
  if(!env.PROXY_ADMIN_PASSPHRASE || typeof key !== "string" || key.length > MAX_PASSWORD_LENGTH) return false;
  const rec = user ? await usableRecord_(env, user.password) : null;
  const got = await passwordHash_(passwordKey_(env, rec), key, rec ? rec.salt : "00112233445566778899aabbccddeeff", rec ? rec.iterations : passwordIterations(env));
  const ok = !!rec && timingSafeEqual(got, rec.hash);
  if(!ok || user.id == null) return ok;
  const now = await secretMark_(env);
  if(rec.iterations < passwordIterations(env) || (env.PASSWORD_PEPPER && !rec.pepper)){
    // Made with fewer rounds than this install now uses, or before it had a pepper: made again from the password
    // just typed, with a new salt. When it was last changed stays as it was.
    const fresh = JSON.parse(await passwordRecordFor_(env, key));
    if(rec.changedAt) fresh.changedAt = rec.changedAt;
    await updateUser(env.DB, user.id, { password: JSON.stringify(fresh) }).catch(() => {});
    await setSettingRaw(env.DB, SECRET_MARK_SETTING, now).catch(() => {});
  }else if(rec.mark !== now){
    // A record marked under a legacy label (an adopted install) is re-marked under the odd- label the first time its
    // password is typed — the hash doesn't change — so LEGACY_LABEL_PREFIX can be removed once everyone has signed in.
    await updateUser(env.DB, user.id, { password: JSON.stringify(Object.assign({}, rec, { mark: now })) }).catch(() => {});
    await setSettingRaw(env.DB, SECRET_MARK_SETTING, now).catch(() => {});
  }
  return ok;
}

// The password of a user who is ALREADY signed in, asked for again before a change to how they sign in: a new
// password (admin-password.js), turning two-step on (admin-2fa.js). Returns null when it is right, else the
// answer to send. A wrong one counts against the same failure budget as a wrong sign-in (10 an address a minute)
// and against this user's own (10 in 15 minutes, from any address, one budget for both screens), and is recorded
// for the owner's security alert. Past either budget the password isn't even checked, so a borrowed session
// can't guess it.
const CURRENT_PW_USER_BUCKET = "admin_pw_user", CURRENT_PW_USER_LIMIT = 10, CURRENT_PW_USER_WINDOW = 15 * 60;
export async function checkCurrentPassword(env, request, user, current){
  // Both budgets are spent first, and given back unless the password is wrong (as at sign-in, signInBudgetBlocked):
  // checks sent at the same moment can't all get a guess in.
  const fromHere = await rateLimitReserve(env, ADMIN_AUTH_BUCKET, request, ADMIN_AUTH_LIMIT);
  const forUser = await rateLimitReserve(env, CURRENT_PW_USER_BUCKET, "user:" + user.id, CURRENT_PW_USER_LIMIT, CURRENT_PW_USER_WINDOW);
  let wrong = false;
  try{
    if(fromHere.blocked || forUser.blocked) return rateLimitResponse(Math.max(fromHere.retryAfter || 0, forUser.retryAfter || 0, 1));
    let good;
    try{ good = await verifyUserPassword(env, user, current); }
    catch(e){
      console.error("could not check the current password:", e);
      return jsonResponse({status:"error", message:"Sign-in service temporarily unavailable — try again shortly."}, 503);
    }
    if(good) return null;
    wrong = true;
  }finally{ if(!wrong) await releaseSignInSlots(env, [fromHere, forUser]); }
  try{ await recordFailedAdminLogin(env.DB, "current-password", request.headers.get("CF-Connecting-IP") || ""); }
  catch(e){ console.error("could not record the failed attempt:", e); }
  return jsonResponse({status:"error", code:"wrong_password", message:"The current password isn't right."}, 401);
}

async function passwordRecordFor_(env, password){
  const salt = hex_(crypto.getRandomValues(new Uint8Array(16))), iterations = passwordIterations(env), pepper = await pepperMark_(env);
  const rec = { v: 1, salt, iterations, hash: await passwordHash_(passwordKey_(env, null), password, salt, iterations),
    mark: await secretMark_(env), changedAt: new Date().toISOString() };
  if(pepper) rec.pepper = pepper;
  return JSON.stringify(rec);
}

export async function setUserPassword(env, userId, password, { mustChange = false } = {}){
  await updateUser(env.DB, userId, { password: await passwordRecordFor_(env, password), mustChangePassword: mustChange });
  await setSettingRaw(env.DB, SECRET_MARK_SETTING, await secretMark_(env));
  await env.DB.prepare("DELETE FROM global_settings WHERE key='restoreAccessHold' AND value LIKE 'approved:%'").run();
}

// Why a new password is refused, or "" if it is fine. `current` is what it replaces, if anything.
export function passwordProblem(env, next, current){
  if(typeof next !== "string" || next.length < MIN_PASSWORD_LENGTH) return `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`;
  if(next.length > MAX_PASSWORD_LENGTH) return `A password can be at most ${MAX_PASSWORD_LENGTH} characters.`;
  if(next !== next.trim()) return "A password can't start or end with a space.";
  if(next === current || next === env.PROXY_ADMIN_PASSPHRASE) return "Choose a password different from the current one.";
  return "";
}

// A password to hand to someone once (a new user, a reset): they must replace it at sign-in.
const TEMP_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
function randomGroups_(groups, size){
  const bytes = crypto.getRandomValues(new Uint8Array(groups * size));
  const out = [];
  for(let g = 0; g < groups; g++) out.push(Array.from(bytes.slice(g * size, (g + 1) * size), b => TEMP_ALPHABET[b % TEMP_ALPHABET.length]).join(""));
  return out.join("-");
}
export function generateTempPassword(){ return randomGroups_(4, 4); }

// ---- The installer's passphrase -----------------------------------------------------------------
// PROXY_ADMIN_PASSPHRASE opens the admin only while NO active admin has a usable password:
//   - a new install (no users yet): the first sign-in with it creates the first admin;
//   - an install from before there were users: its owner is adopted as the first admin here,
//     with the password and two-step secret they already had;
//   - a locked-out install: replacing the secret voids every password, so the new passphrase
//     gets the first admin back in.
// Whoever gets in this way must then set a name, an email and a password of their own.
// bootstrapState(env) → { open, admin, replaced, totp }
//   open      the passphrase is accepted right now (by the sign-in page only)
//   admin     the user it signs in as (the oldest active admin; else the oldest admin), or null
//   replaced  the secret is not the one last used here — the lock-out recovery case
//   totp      that admin has two-step sign-in (so signing in with the passphrase asks for a code)
// THROWS on a storage error; callers answer 503 rather than guess.
export async function bootstrapState(env){
  if(!env.DB) return { open: true, admin: null, replaced: false, totp: !!env.TOTP_SECRET };
  let st = await getBootstrapState(env.DB);
  if(st.userCount === 0){
    // An install that predates users: bring its one owner across, once.
    const oldPassword = passwordRecord_(await getSettingRaw(env.DB, LEGACY_PASSWORD_SETTING));
    const oldTotp = (await getSettingRaw(env.DB, "totpSecret")) || env.TOTP_SECRET || "";
    if(oldPassword || oldTotp){
      const counter = parseInt(await getSettingRaw(env.DB, "totpLastCounter"), 10);
      // The two-step secret goes into the user's row sealed (totp.js sealTotp), as every new one is.
      const totpSecret = !oldTotp ? null : env.PROXY_ADMIN_PASSPHRASE ? await sealTotp(env, oldTotp) : oldTotp;
      await insertFirstAdmin(env.DB, { password: oldPassword ? JSON.stringify(oldPassword) : null, totpSecret, totpLastCounter: Number.isInteger(counter) ? counter : null });
      if(oldPassword && oldPassword.mark && !(await getSettingRaw(env.DB, SECRET_MARK_SETTING))) await setSettingRaw(env.DB, SECRET_MARK_SETTING, oldPassword.mark);
      // Once it is in the user's row sealed, the old shared row would be the one plain copy of the
      // secret left in the database, so it goes. (The old password row stays: it is only a hash.)
      if(totpSecret && totpSecret !== oldTotp) await clearTotpSecret(env);
      st = await getBootstrapState(env.DB);
    }
  }
  const active = st.admins.filter(a => a.status === "active");
  let usable = false;
  for(const a of active) if(await usableRecord_(env, a.password)) usable = true;
  if(!usable) {
    const hold=await getSettingRaw(env.DB,"restoreAccessHold");
    if(hold && (!hold.startsWith("approved:") || active.length!==1 ||
      (hold.slice(9) && await markIsCurrent_(env,hold.slice(9)))))
      return { open:false, admin:null, replaced:false, totp:false };
  }
  const admin = active[0] || st.admins[0] || null;
  const mark = env.PROXY_ADMIN_PASSPHRASE ? await getSettingRaw(env.DB, SECRET_MARK_SETTING) : null;
  return { open: !usable, admin, replaced: !!mark && !(await markIsCurrent_(env, mark)), totp: !!(admin && admin.totpSecret) };
}

// The placeholder `.dev.vars.example` offers on the Deploy to Cloudflare page. Signing in with it — or
// with any setup password shorter than a real password may be — is refused: the admin's address is
// public from the moment it is deployed, so the first sign-in must not be guessable.
export const SETUP_PASSWORD_PLACEHOLDER = "choose-a-long-setup-password";
export function weakSetupPassword(env){
  const p = String(env.PROXY_ADMIN_PASSPHRASE || "");
  return p.length < MIN_PASSWORD_LENGTH || p.toLowerCase() === SETUP_PASSWORD_PLACEHOLDER;
}

// Remembers which secret was last used to get in (see `replaced` above).
export async function rememberSecret(env){
  await setSettingRaw(env.DB, SECRET_MARK_SETTING, await secretMark_(env));
  await env.DB.prepare("DELETE FROM global_settings WHERE key='restoreAccessHold' AND value LIKE 'approved:%'").run();
}

// ---- Two-step sign-in: the setting, and recovery codes ------------------------------------------
// "Require two-step sign-in" is a switch for the whole install (global_settings `require2fa`).
// Turning it on signs nobody out; at each user's next sign-in, one without an authenticator gets
// a session that is pending "2fa" and can do nothing but enrol.
export async function require2fa(env){
  return !!env.DB && (await getSettingRaw(env.DB, "require2fa")) === "1";
}
export async function setRequire2fa(env, on){
  await setSettingRaw(env.DB, "require2fa", on ? "1" : "0");
}

// Recovery codes stand in for the authenticator once each (a lost phone). Only keyed hashes are
// stored; the codes themselves are shown once, when they are made.
export const RECOVERY_CODE_COUNT = 10;
export function generateRecoveryCodes(){ return Array.from({ length: RECOVERY_CODE_COUNT }, () => randomGroups_(2, 5)); }
const cleanRecoveryCode_ = (code) => String(code || "").toLowerCase().replace(/[^a-z0-9]/g, "");
export const looksLikeRecoveryCode = (code) => cleanRecoveryCode_(code).length === 10 && !/^\d{6}$/.test(String(code || "").trim());
async function recoveryHash_(env, userId, code){ return hmacHex_(env.PROXY_ADMIN_PASSPHRASE, "recovery:" + userId + ":" + cleanRecoveryCode_(code)); }
export async function saveRecoveryCodes(env, userId, codes){
  const hashes = [];
  for(const c of codes) hashes.push(await recoveryHash_(env, userId, c));
  await updateUser(env.DB, userId, { recoveryCodes: JSON.stringify(hashes) });
}
export function recoveryCodesLeft(user){
  try{ const a = JSON.parse((user && user.recoveryCodes) || "[]"); return Array.isArray(a) ? a.length : 0; }catch(e){ return 0; }
}
// Spends one code. True once per code: the write only happens if the list is still the one read.
export async function spendRecoveryCode(env, user, code){
  let list;
  try{ list = JSON.parse(user.recoveryCodes || "[]"); }catch(e){ return false; }
  if(!Array.isArray(list) || !list.length) return false;
  const h = await recoveryHash_(env, user.id, code);
  let at = -1;
  for(let i = 0; i < list.length; i++) if(timingSafeEqual(String(list[i]), h)) at = i;
  if(at < 0) return false;
  return replaceRecoveryCodes(env.DB, user.id, user.recoveryCodes, JSON.stringify(list.filter((_, i) => i !== at)));
}

// ---- Steps a user must finish before anything else -----------------------------------------------
// The first that applies, or null: "account" (no name, email or password of their own yet),
// "password" (they were given a temporary one), "2fa" (two-step is required and they have none).
export async function pendingFor(env, user){
  if(!user.email || !user.name || !(await userHasUsablePassword(env, user))) return "account";
  if(user.mustChangePassword) return "password";
  if(!user.totpSecret && await require2fa(env)) return "2fa";
  return null;
}
// After a step is done: works out what (if anything) is next for this request's own session and
// records it. `user` is the fresh row. Returns the new value.
export async function refreshPending(env, request, user){
  const me = _users.get(request);
  const next = await pendingFor(env, user);
  if(me && me.tokenHash) await setAdminSessionPending(env.DB, me.tokenHash, next);
  if(me) me.pending = next;
  return next;
}

// Signs every user out, everywhere.
export async function revokeAllSessions(env){
  await deleteAllAdminSessions(env.DB);
}

// The three functions around here (getActiveSecret, saveTotpSecret, clearTotpSecret) read and
// write the ONE shared two-step secret an install had before there were users. It is only read
// now, once, when that owner is adopted (bootstrapState); each user's own secret is in `users`.
export async function saveTotpSecret(env, secret){
  await setSettingRaw(env.DB, "totpSecret", secret);
}

export async function clearTotpSecret(env){
  await env.DB.prepare("DELETE FROM global_settings WHERE key = 'totpSecret'").run();
}

// The session behind a cookie: "unavailable" (storage error — fail closed), null (unknown,
// expired, signed out, or from before sessions belonged to users), or { tokenHash, pending, user }.
async function readSession_(env, token){
  if(!/^sess_[0-9a-f]{48}$/.test(token || "")) return null;
  try{
    const tokenHash = await sha256Hex_(token);
    const row = await getAdminSession(env.DB, tokenHash);
    if(!row || !(new Date(row.expiresAt) > new Date()) || !row.user) return null;
    return { tokenHash, pending: row.pending, user: row.user };
  }catch(e){
    console.error("readSession storage error — refusing (fail closed):", e);
    return "unavailable";
  }
}

// ---- Proof of "the password again" for a step that can't be undone (voiding an order) --------------
// The page asks the signed-in person for their password (and code) and posts it to /api/admin-session with `verify`.
// For a step named there (`confirmFor`, e.g. "void:<orderId>") the answer carries this proof: an expiry and an HMAC
// over the user, this session, the step and that expiry. The endpoint doing the step takes only a proof that checks,
// so a borrowed session can't skip the question by calling the API itself. Good for 5 minutes, for that one step.
const CONFIRM_PROOF_TTL_SECONDS = 5 * 60;
// "void-unpaid": voiding several long-unpaid orders together (orders.js bulkVoidOrders), one proof for the lot.
export const CONFIRM_FOR_RE = /^(void:[A-Za-z0-9._-]{1,64}|void-unpaid)$/;
function confirmMac_(env, userId, tokenHash, purpose, exp){
  return hmacHex_(env.PROXY_ADMIN_PASSPHRASE, "confirm-v1:" + userId + "|" + tokenHash + "|" + purpose + "|" + exp);
}
export async function signActionConfirm(env, userId, sessionToken, purpose){
  const exp = Math.floor(Date.now() / 1000) + CONFIRM_PROOF_TTL_SECONDS;
  return exp + "." + await confirmMac_(env, userId, await sha256Hex_(sessionToken), purpose, exp);
}
// For a request that passed requireAdmin(): is `proof` the one for this user, session and step, still in time?
export async function actionConfirmed(env, request, purpose, proof){
  const me = _users.get(request);
  const m = /^(\d{9,12})\.([0-9a-f]{64})$/.exec(typeof proof === "string" ? proof : "");
  if(!me || !me.tokenHash || !m || Number(m[1]) < Math.floor(Date.now() / 1000)) return false;
  return timingSafeEqual(m[2], await confirmMac_(env, me.id, me.tokenHash, purpose, Number(m[1])));
}

// The audit-log actor for a request that passed requireAdmin(): the user's email (their name
// until they have one).
export function adminActor(request){
  return _actors.get(request) || "unknown";
}

// The user behind a request that passed requireAdmin(): { id, email, name, role, pending,
// tokenHash, bootstrap } (bootstrap is always false now: only a session gets past requireAdmin).
export function adminUser(request){
  return _users.get(request) || null;
}

// The level the user behind a request that passed requireAdmin() has for one function
// (permissions.js): "none" | "read" | "edit" | "full". adminCan(request, fn, level) is the test.
export function adminLevel(request, fn){
  const u = _users.get(request);
  return u && u.roleInfo ? effectiveLevel(u.roleInfo, fn) : "none";
}
export function adminCan(request, fn, level){
  return permRank(adminLevel(request, fn)) >= permRank(level || "read");
}

const SETUP_MESSAGES = {
  account:  "Finish setting up your account first.",
  password: "Choose a new password first.",
  "2fa":    "Set up two-step sign-in first.",
};

// Checks the session, then that the user may do this. Returns a Response to send back immediately, or null
// when the request may go ahead. (Sign-in itself, and its failure budget, is /api/admin-session.)
//   role     the LOWEST role allowed: "staff" or "manager". Anything else means admin only.
//   options  { pending: [...] } — the unfinished steps this route is there to finish
//            (see the header); every other route refuses a pending session.
export async function requireAdmin(env, host, providedKey, request, notAdminMessage, role, options){
  if(host.kind !== "admin"){
    return errorResponse(notAdminMessage || "Not available here.", 403);
  }

  const need = role === "staff" || role === "manager" || role === "*" || Array.isArray(role) ? role : "admin";
  // Someone already signed in is let through BEFORE any failure budget is looked at: junk requests
  // from the same address (another device on the network, a tab firing requests) mustn't lock a
  // signed-in user out. A session token is 192 random bits, so checking one is no guessing aid.
  const hasCookie = !!readSessionCookie(request, env);
  let result = null;
  if(hasCookie){
    result = await checkCredential(env, providedKey, request, need, options || {});
    if(!result.denied) return null;
  }

  const rl = await rateLimitCheck(env, ADMIN_AUTH_BUCKET, request, ADMIN_AUTH_LIMIT);
  if(rl.blocked) return rateLimitResponse(rl.retryAfter);

  if(!result) result = await checkCredential(env, providedKey, request, need, options || {});
  const { denied, wrongCredential } = result;
  // A refused request counts against this address's per-minute limit. A 503 is our outage, and "your role can't
  // do this" or "finish setting up first" is not a refusal of who you are. Nothing here counts toward the
  // install-wide sign-in budget: without a session there is no credential an API request could be guessing at.
  if(denied && wrongCredential) await rateLimitHit(env, ADMIN_AUTH_BUCKET, request);
  return denied;
}

async function checkCredential(env, providedKey, request, need, options){
  const wrong = (message, status) => ({ denied: errorResponse(message, status), wrongCredential: true });
  const unavailable = () => ({ denied: errorResponse("Sign-in service temporarily unavailable — try again shortly.", 503), wrongCredential: false });

  // 1. Cloudflare Access (when configured) — required in addition to 2/3.
  let accessEmail = null;
  if(accessEnabled(env)){
    const acc = await verifyAccess(env, request);
    if(!acc.ok) return wrong(acc.reason, 403);
    accessEmail = acc.email;
  }

  // 2. Session cookie.
  const cookieToken = readSessionCookie(request, env);
  if(cookieToken){
    if(!isSameOrigin(request)){
      return wrong("Cross-origin admin request refused.", 403);
    }
    const sess = await readSession_(env, cookieToken);
    if(sess === "unavailable") return unavailable();
    // A disabled user's sessions are deleted when they are disabled; this covers the instant between.
    const roleInfo = sess && sess.user ? resolveRole(sess.user.role, sess.user.roleRow) : null;
    if(!sess || sess.user.status !== "active" || !roleInfo) return wrong("Session expired — please log in again.", 401);
    const u = sess.user;
    if(sess.pending && !(Array.isArray(options.pending) && options.pending.includes(sess.pending))){
      return { denied: jsonResponse({ status: "error", code: "setup_required", pending: sess.pending, message: SETUP_MESSAGES[sess.pending] || "Finish signing in first." }, 403), wrongCredential: false };
    }
    if(!allows_(roleInfo, need)){
      return { denied: jsonResponse({ status: "error", code: "forbidden", message: need === "admin" ? "Only an admin can do this." : "Your role can't do this. Ask an admin." }, 403), wrongCredential: false };
    }
    const who = u.email || u.name || ("user:" + u.id);
    _actors.set(request, accessEmail && accessEmail.toLowerCase() !== who ? who + " (Access: " + accessEmail + ")" : who);
    _users.set(request, { id: u.id, email: u.email, name: u.name, role: u.role, roleInfo, pending: sess.pending, tokenHash: sess.tokenHash, bootstrap: false });
    return { denied: null, wrongCredential: false };
  }

  // No session: nothing sent with the request is a credential (see the header). A bearer session token is
  // answered as the ended session it is; anything else — the installer's passphrase included — is just refused.
  if(String(providedKey || "").startsWith(SESSION_PREFIX)) return wrong("Session expired — please log in again.", 401);
  return wrong("Unauthorized", 401);
}
