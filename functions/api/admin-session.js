/**
 * Sign-in and sign-out.
 * ========================================================================
 * POST /api/admin-session
 *   Body: { email, key: "<password>", totpCode?: "<6-digit code or a recovery code>" }
 *
 * Finds the user by email, checks their password and — when they have two-step sign-in — a code
 * from their authenticator or one of their recovery codes (and a Cloudflare Access login, when
 * that is configured). An unknown email, a disabled user and a wrong password all get the same
 * answer. On success a 24-hour session is stored in D1 (admin_sessions, keyed by the token's
 * SHA-256) and set as an HttpOnly, Secure, SameSite=Strict `__Host-` cookie. The token is NEVER
 * returned in the body — page JavaScript (and so any XSS) can't read it.
 *
 * The reply says who signed in ({ user: { name, email, role } }) and, when there is one, the
 * step they must finish before anything else answers ({ pending: "account" | "password" |
 * "2fa" } — functions/_lib/adminAuth.js). It also carries the business's time zone ({ timeZone },
 * resolveTimeZone in functions/_lib/db.js): the admin page shows every date and "today" on that calendar.
 *
 * THE INSTALLER'S PASSPHRASE signs in as the first admin — whatever is typed as the email — but
 * only while no active admin has a usable password: a new install, or one locked out and
 * recovered with `npm run setup -- --new-passphrase` (which voids every password). In the
 * recovery case that admin's two-step sign-in is cleared too and every session is revoked.
 * Either way the session is pending "account": a name, an email and a new password come first.
 *
 * Too many failed sign-ins (adminAuth.js signInBudgetBlocked): one address is refused past its share; past the
 * whole site's budget, or one account's, an address that hasn't signed in here in the last 30 days is asked for a
 * Turnstile check first (an address that signed in to that very account has its own count for it) — { status:"error", code:"turnstile_required", siteKey } (429), answered by posting again
 * with { turnstileToken } — or, on a site without Turnstile keys, refused until the window ends.
 *
 * Two-step flow:
 *   1. POST { email, key } — if a code is needed, the server answers { status:"totp_required" }.
 *   2. POST { email, key, totpCode } — both are checked and the session is issued.
 *
 * Checking who is at the keyboard (before voiding an order, say): POST { email, key, totpCode?, verify: true }
 * runs the same checks — password, then the code — but issues no session and keeps the one in the cookie.
 * It only answers { status:"ok", verified:true } for the user that session belongs to; with no live session
 * it answers 401 { code:"no_session" }, and the admin signs in again the ordinary way.
 *
 * DELETE /api/admin-session
 *   Revokes the session in the cookie (server-side) and clears the cookie.
 */

import { classifyHost, rootDomain } from "../_lib/hostConfig.js";
import { getCatalogData }     from "../_lib/catalogCache.js";
import { rateLimited, rateLimitResponse } from "../_lib/rateLimit.js";
import { jsonResponse }       from "../_lib/http.js";
import {
  timingSafeEqual, issueSession, revokeSession, readCookie, isSameOrigin,
  sessionCookieHeader, clearSessionCookieHeader, SESSION_COOKIE, SESSION_TTL_SEC, readSessionCookie,
  bootstrapState, rememberSecret, verifyUserPassword, pendingFor, revokeAllSessions, weakSetupPassword,
  looksLikeRecoveryCode, spendRecoveryCode, revokeUserSessionsFor, sessionUserId,
  signInBudgetBlocked, releaseSignInSlots, noteSignInAddress, signActionConfirm, CONFIRM_FOR_RE,
} from "../_lib/adminAuth.js";
import { accessEnabled, verifyAccess } from "../_lib/access.js";
import { verifyTOTP, sealTotp, openTotp, totpIsSealed } from "../_lib/totp.js";
import { disableWorkersDev }  from "../_lib/cloudflareSetup.js";
import {
  recordFailedAdminLogin, insertAuditLog, getUserByEmail, getUserById, insertFirstAdmin, insertUser, getBootstrapState,
  updateUser, setUserRoleAndStatus, claimUserTotpCounter, noteAdminHostSeen, getSiteSetting, noteWorkersDevOff, resolveTimeZone,
} from "../_lib/db.js";

async function getHost(env, request){
  const url = new URL(request.url);
  const catalogData = await getCatalogData(env);
  return classifyHost(url.hostname, catalogData.subdomainMap, env);
}

export async function onRequestPost(context){
  const { request, env } = context;

  let host;
  try{ host = await getHost(env, request); }
  catch(e){ return jsonResponse({status:"error", message:"The catalog isn't available right now."}, 503); }

  if(host.kind !== "admin"){
    return jsonResponse({status:"error", message:"Not available here."}, 403);
  }

  // Login CSRF guard: only the admin page itself may start a session. Checked BEFORE counting, so a
  // page elsewhere can't spend this address's sign-in budget (and lock its owner out).
  if(!isSameOrigin(request)){
    return jsonResponse({status:"error", message:"Cross-origin login refused."}, 403);
  }

  const rl = await rateLimited(env, "admin_auth", request, 10);
  if(rl.blocked) return rateLimitResponse(rl.retryAfter);

  let body;
  try{ body = await request.json(); }
  catch(e){ return jsonResponse({status:"error", message:"The request couldn't be read."}, 400); }
  if(!body || typeof body !== "object") return jsonResponse({status:"error", message:"The request couldn't be read."}, 400);

  // …this address's share of the install-wide budget of FAILED sign-ins, that budget and this account's
  // (adminAuth.js): past them, a Turnstile check. An address that signed in here lately skips the install-wide
  // budget; one that signed in to this account is counted for it apart, up to the same number. A slot of each is taken now, before anything is checked, so requests sent at the
  // same moment can't all get past; only a wrong password or code keeps them (refuse() below). Every other answer —
  // signed in, a code still needed, Access refused, the service unavailable — gives back exactly the slots taken.
  const held = { slots: [], kept: false };
  const spent = await signInBudgetBlocked(env, request, { email: body.email, turnstileToken: body.turnstileToken, slots: held.slots });
  if(spent) return spent;
  try{ return await checkAndSignIn_(context, body, held); }
  finally{ if(!held.kept) await releaseSignInSlots(env, held.slots); }
}

// The rest of a sign-in, once the budgets have a slot for it. `held.kept` is set by a wrong password or code.
async function checkAndSignIn_(context, body, held){
  const { request, env } = context;
  if(accessEnabled(env)){
    const acc = await verifyAccess(env, request);
    if(!acc.ok) return jsonResponse({status:"error", message:acc.reason}, 403);
  }

  const email = String(body.email || "").trim().toLowerCase();
  const key   = String(body.key || "");
  const code  = String(body.totpCode || body.recoveryCode || "").trim();
  const ip    = request.headers.get("CF-Connecting-IP") || null;
  const unavailable = (what, e) => {
    console.error("admin-session: " + what + " — refusing (fail closed):", e);
    return jsonResponse({status:"error", message:"Sign-in service temporarily unavailable — try again shortly."}, 503);
  };
  const refuse = async (reason, message) => {
    held.kept = true;   // a wrong credential: the slots taken in every budget stay counted
    await noteFailure(env, reason, request);
    return jsonResponse({status:"error", message: message || "Unauthorized"}, 401);
  };

  if(!env.PROXY_ADMIN_PASSPHRASE || !env.DB) return refuse("passphrase");

  // Who is this? Either the installer's passphrase while it is still the way in, or a user.
  let boot, user = null, viaPassphrase = false;
  try{
    boot = await bootstrapState(env);
    if(boot.open && timingSafeEqual(key, env.PROXY_ADMIN_PASSPHRASE)){
      // The setup password is the way in to a new site: refuse one that is the example's placeholder
      // or too short to be safe on an address anyone can reach.
      if(weakSetupPassword(env)){
        return jsonResponse({status:"error", code:"weak_setup_password", message:"The setup password is still the example one, or shorter than 12 characters. Change it first: Cloudflare dashboard → Workers & Pages → this Worker → Settings → Variables and Secrets → PROXY_ADMIN_PASSPHRASE. Then sign in with the new one."}, 403);
      }
      viaPassphrase = true;
      user = boot.admin;
    }else{
      // The owner adopted from before there were users has no email yet: any (or none) finds them.
      user = (await getUserByEmail(env.DB, email)) || (email ? await getUserByEmail(env.DB, "") : null);
      const good = await verifyUserPassword(env, user && user.status === "active" ? user : null, key);
      if(!good) return refuse("passphrase");
    }
  }catch(e){ return unavailable("could not check the password", e); }

  // Two-step sign-in, when this user has it. The one exception: the secret was replaced to get
  // back into a locked install — then the authenticator may be exactly what was lost.
  const recovering = viaPassphrase && boot.replaced;
  let usedRecoveryCode = false;
  if(user && user.totpSecret && !recovering){
    if(!code){
      return jsonResponse({status:"totp_required", message:"Enter the 6-digit code from your authenticator app, or one of your recovery codes."});
    }
    try{
      if(looksLikeRecoveryCode(code)){
        if(!(await spendRecoveryCode(env, user, code))) return refuse("code", "That recovery code is not right, or was already used.");
        usedRecoveryCode = true;
      }else{
        // The secret is kept sealed (totp.js sealTotp). One that won't open (the passphrase was replaced) is
        // refused with what to do — never taken as "no two-step".
        const secret = await openTotp(env, user.totpSecret);
        const result = await verifyTOTP(secret, code);
        if(!result.valid) return refuse("code", "Invalid authentication code. Check the time on your device and try again.");
        // Prevent replay: a counter is accepted once, and only if it is newer than the last one.
        if(!(await claimUserTotpCounter(env.DB, user.id, result.counter))){
          return jsonResponse({status:"error", message:"Code already used — wait for the next code from your authenticator app."}, 401);
        }
        // A secret stored before sealing is sealed now that a code has matched it.
        if(!totpIsSealed(user.totpSecret)) await updateUser(env.DB, user.id, { totpSecret: await sealTotp(env, secret) });
      }
    }catch(e){
      if(e && e.code === "totp_unreadable") return jsonResponse({status:"error", code:"totp_unreadable", message: e.message}, 409);
      return unavailable("could not check the code", e);
    }
  }

  // A check, not a sign-in: the password (and code) must belong to the user signed in with this cookie. The
  // session is kept as it is and no new one is issued, so a wrong password or Cancel never signs anyone out.
  if(body.verify){
    let current;
    try{ current = await sessionUserId(env, readSessionCookie(request, env)); }
    catch(e){ return unavailable("could not read the session", e); }
    if(current == null) return jsonResponse({status:"error", code:"no_session", message:"Your session ended — sign in again."}, 401);
    if(!user || user.id !== current) return refuse("passphrase");
    // For a step the server itself checks (voidOrder), the proof it will ask for (adminAuth.js signActionConfirm).
    const confirmFor = String(body.confirmFor || "");
    const device=/^device:[0-9a-f]{64}$/.test(confirmFor);
    if(device) {
      if(viaPassphrase || user.role!=="admin" || !user.totpSecret || !code)
        return jsonResponse({status:"error",message:"Set up two-step sign-in before authorizing a computer."},403);
      if(usedRecoveryCode) await insertAuditLog(env.DB, {orgId:null, orderId:null, action:"security.recovery_code_used",
        detail:{purpose:"device"}, actor:user.email || user.name, ip, actorUserId:user.id, targetUserId:user.id});
    }
    const res = jsonResponse({status:"ok", verified:true,
      ...(device || CONFIRM_FOR_RE.test(confirmFor) ? { confirm: await signActionConfirm(env, current, readSessionCookie(request, env), confirmFor) } : {})});
    res.headers.set("Cache-Control", "no-store");
    return res;
  }

  let session, pending;
  try{
    if(viaPassphrase){
      // Written down first: this is the one way in that isn't a user's own password.
      await insertAuditLog(env.DB, { orgId: null, orderId: null, action: recovering ? "security.recovery_signin" : "security.first_signin",
        detail: { secretReplaced: recovering, twoStepCleared: !!(recovering && user && user.totpSecret) }, actor: "passphrase", ip,
        actorUserId: user ? user.id : null, targetUserId: user ? user.id : null });
      if(!user){
        // No admin at all: make one. (insertFirstAdmin only acts on an install with no users.)
        if(!(await insertFirstAdmin(env.DB))) await insertUser(env.DB, { role: "admin" });
        user = (await getBootstrapState(env.DB)).admins[0];
      }
      if(user.status !== "active") await setUserRoleAndStatus(env.DB, user.id, { status: "active" });
      if(recovering){
        if(user.totpSecret) await updateUser(env.DB, user.id, { totpSecret: null, totpLastCounter: null, recoveryCodes: null });
        await revokeAllSessions(env);
      }
      await rememberSecret(env);
      pending = "account";
    }else{
      if(usedRecoveryCode){
        await insertAuditLog(env.DB, { orgId: null, orderId: null, action: "security.recovery_code_used", detail: {}, actor: user.email || user.name || "user:" + user.id, ip,
          actorUserId: user.id, targetUserId: user.id });
      }
      pending = await pendingFor(env, user);
    }
    session = await issueSession(env, user.id, pending);
    await updateUser(env.DB, user.id, { lastLoginAt: new Date().toISOString() });
    user = await getUserById(env.DB, user.id);
  }catch(e){
    console.error("admin-session: could not issue a session:", e);
    return jsonResponse({status:"error", message:"Session storage unavailable — try again."}, 503);
  }
  // This address got in: for 30 days it isn't asked for a check when the site's failure budget is spent. Never a
  // reason to refuse the sign-in.
  try{ await noteSignInAddress(env, request, user); }
  catch(e){ console.error("admin-session: could not note the address:", e); }

  // A sign-in on admin.<root domain> (not the workers.dev address) proves the domain works: noted
  // once, so the next deploy may switch workers.dev off. Never a reason to refuse the sign-in.
  if(env.ROOT_DOMAIN && !/\.workers\.dev$/i.test(new URL(request.url).hostname)){
    try{ await noteAdminHostSeen(env.DB, rootDomain(env), new URL(request.url).hostname.split(".")[0].toLowerCase()); }
    catch(e){ console.error("admin-session: could not note the admin host:", e); }
    // A site given its domain in the admin (functions/_lib/cloudflareSetup.js) no longer needs its
    // workers.dev address: switched off now, and tried again at later sign-ins until that works.
    if(env.CF_API_TOKEN && env.CF_ACCOUNT_ID && env.CF_WORKER_NAME){
      const off = (async () => {
        const site = await getSiteSetting(env.DB);
        if(!site.viaSetup || site.workersDevOff) return;
        await disableWorkersDev({ token: env.CF_API_TOKEN, accountId: env.CF_ACCOUNT_ID, service: env.CF_WORKER_NAME });
        await noteWorkersDevOff(env.DB);
      })().catch(e => console.error("admin-session: could not switch the workers.dev address off:", e && e.message));
      if(typeof context.waitUntil === "function") context.waitUntil(off); else await off;
    }
  }

  // `session:"cookie"` tells admin.js the credential lives in the cookie; the
  // token itself never appears in the body. timeZone: the business's (resolveTimeZone never throws).
  const res = jsonResponse({status:"ok", session:"cookie", expires: session.expires, pending: pending || null,
    user: { name: user.name, email: user.email, role: user.role }, timeZone: await resolveTimeZone(env)});
  res.headers.append("Set-Cookie", sessionCookieHeader(session.token, SESSION_TTL_SEC));
  res.headers.set("Cache-Control", "no-store");
  return res;
}

// There is deliberately NO GET handler: one that returned the otpauth://
// URI (i.e. the TOTP secret) to anyone holding just the passphrase would
// make the second factor recoverable from the first. Authenticator setup
// goes through /api/admin-2fa (generate → activate), which requires an
// already-authenticated session.
export async function onRequestGet(){
  return jsonResponse({status:"error", message:"Use POST."}, 405);
}

// Revokes the cookie's session server-side and clears the cookie (sign-out). With ?all=1, every
// session of that user — "Sign out everywhere" on the Security page.
export async function onRequestDelete(context){
  const { request, env } = context;

  let host;
  try{ host = await getHost(env, request); }
  catch(e){ return jsonResponse({status:"error", message:"The catalog isn't available right now."}, 503); }

  if(host.kind !== "admin"){
    return jsonResponse({status:"error", message:"Not available here."}, 403);
  }

  if(!isSameOrigin(request)){
    return jsonResponse({status:"error", message:"Cross-origin request refused."}, 403);
  }

  const rl = await rateLimited(env, "admin_auth", request, 10);
  if(rl.blocked) return rateLimitResponse(rl.retryAfter);

  const everywhere = new URL(request.url).searchParams.get("all") === "1";
  try{
    if(everywhere){
      const userId = await revokeUserSessionsFor(env, readSessionCookie(request, env));
      if(userId != null) await insertAuditLog(env.DB, { orgId: null, orderId: null, action: "security.signed_out_everywhere", detail: {},
        actor: "user:" + userId, ip: request.headers.get("CF-Connecting-IP") || null, actorUserId: userId, targetUserId: userId }).catch(() => {});
    } else await revokeSession(env, readSessionCookie(request, env));
  }
  catch(e){ console.error("admin-session DELETE: session delete error:", e); }

  const res = jsonResponse({status:"ok"});
  res.headers.append("Set-Cookie", clearSessionCookieHeader());
  return res;
}

// Counts a failed sign-in for the owner's daily roll-up (never blocks the
// response: a D1 problem here must not change what the caller sees).
async function noteFailure(env, reason, request){
  if(!env.DB) return;
  try{ await recordFailedAdminLogin(env.DB, reason, request.headers.get("CF-Connecting-IP") || ""); }
  catch(e){ console.error("admin-session: could not record failed sign-in:", e); }
}
