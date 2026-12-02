// File → Back up…, File → Restore a backup…, File → Open the data folder and Help → Locked out? Reset sign-in…
// (main.js) each reach past the program's roles: a backup or the data folder holds everything, Reset sign-in voids
// every password and the window then sets up the account again, and a restored backup brings back the passwords
// (and the users) that were in it. In a shop where staff share the computer, any of them is a way round every role.
// So (owner's design, 2026-12-01):
//   - "No login required" on (one person, single-user): they just run, after their own "are you sure?". Whoever is
//     at the computer is that admin anyway.
//   - Logins on: an Admin must be signed in in the program's window (their password, and their two-step code when
//     they have one). Nobody signed in, or a session that has ended, is refused, and so is an answer the program
//     couldn't get.
// Somebody locked out of every Admin account uses Start fresh on the sign-in screen (main.js backUpAndWipe), which
// anyone may use: it can back everything up inside the data folder first, and then starts the program as new.
// The next start writes a reset or a restore in the audit log and in the roll-up's problems (server.js
// recordDesktopEvents), and a restored install never offers the first-run setup passphrase (server.js firstRunKey).
// Kept apart from main.js so the decisions can be tested without Electron (test358, test500).

// What the server said about the window's session, and so whether the menu item may go on. `answer`:
//   null                       the window has no session cookie (nobody signed in)
//   { error }                  the server couldn't be asked
//   { status, body }           its reply to /api/admin-users { action: "me" }
// `singleUser`: "No login required" is on (main.js asks server.js autoSignIn); the answer isn't needed then.
// Returns { ok: true } or { ok: false, message, detail } for the dialog.
const START_FRESH = "Locked out of every Admin account? Use “Start fresh” on the sign-in screen: it can back up everything first, and then starts the program as new.";
const SIGN_IN_FIRST = {
  ok: false,
  message: "Sign in as an Admin first.",
  detail: "Nobody is signed in in the program's window. Sign in as an Admin, then try again.\n\n" + START_FRESH,
};
const ADMIN_ONLY = {
  ok: false,
  message: "An Admin must be signed in to do this.",
  detail: "Someone other than an Admin is signed in in the program's window. Sign out (Settings → Sign out in the page's menu), sign in as an Admin, then try again.\n\n" + START_FRESH,
};
const CANT_TELL = {
  ok: false,
  message: "Couldn't check who is signed in.",
  detail: "The program couldn't ask its server who is signed in in the window. Try again in a moment.",
};
function menuGateDecision(answer, { singleUser = false } = {}) {
  if (singleUser) return { ok: true };
  if (answer == null) return SIGN_IN_FIRST;
  if (answer.error || !Number.isInteger(answer.status)) return CANT_TELL;
  // A session that has ended (or was never good) is nobody signed in.
  if (answer.status === 401) return SIGN_IN_FIRST;
  if (answer.status !== 200 || !answer.body || answer.body.status !== "ok") return CANT_TELL;
  const user = answer.body.user;
  return user && user.role === "admin" ? { ok: true } : ADMIN_ONLY;
}

module.exports = { menuGateDecision, START_FRESH };
