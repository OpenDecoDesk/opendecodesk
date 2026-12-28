// What the admin page may ask of the desktop program (window.oddDesktop). Only these calls — the
// page gets no Node.js and no other access to this computer.
const { contextBridge, ipcRenderer } = require("electron");

// Refresh the header after the native scheduler runs. No second poller.
ipcRenderer.on("odd:sync-checked", () => window.dispatchEvent(new Event("odd-sync-checked")));

contextBridge.exposeInMainWorld("oddDesktop", {
  edition: "desktop",
  // The passphrase for the very first sign-in, while no admin has a password yet (null after
  // that, and always null once a backup has been restored), so the owner goes straight to
  // "Finish setting up" instead of being asked for a passphrase nobody was shown.
  firstRunKey: () => ipcRenderer.invoke("odd:first-run-key"),
  // Global settings → Features (the Shipping, Email and Supplier connections panels): what the program
  // keeps — whether a Shippo key is saved (never the key), whether supplier connections are on, the
  // mailbox ({ host, port, security, user, from, on }, never the password; null if none saved).
  hasShippoKey: () => ipcRenderer.invoke("odd:has-shippo-key"),
  suppliersOn: () => ipcRenderer.invoke("odd:suppliers-on"),
  emailSettings: () => ipcRenderer.invoke("odd:email-settings"),
  // Save: a mailbox tried first (signs in, saves nothing; { ok, message }), then the program's part
  // of the settings in one go — { shippoKey, email: { on, settings, password }, suppliers }, each
  // left out when unchanged — which restarts the program's server once (not the page).
  checkEmail: (settings, password) => ipcRenderer.invoke("odd:check-email", settings, password),
  applySettings: (s) => ipcRenderer.invoke("odd:apply-settings", s),
  // Orders → Save invoice PDF…: the invoice page from the server (orders.js getInvoiceDocument),
  // made into a PDF and saved where the owner chooses. { ok, path } or { ok: false, canceled | message }.
  saveInvoicePdf: (doc) => ipcRenderer.invoke("odd:save-invoice-pdf", doc),
  // Reports → Tax packet → Save PDF…: the packet page the admin built, the same way. { ok, path } or { ok: false, canceled | message }.
  saveReportPdf: (doc) => ipcRenderer.invoke("odd:save-report-pdf", doc),
  // Migration workspace and a request to recheck the saved sync schedule.
  hybridActive: () => ipcRenderer.invoke("odd:hybrid-active"),
  computerName: () => ipcRenderer.invoke("odd:computer-name"),
  hybridWorkspace: (action) => ipcRenderer.invoke("odd:hybrid-workspace", action),
  checkHybrid: () => ipcRenderer.send("odd:hybrid-check"),
  // Last completed copies, including the most recent copy on another volume.
  dailyBackup: (enable) => ipcRenderer.invoke("odd:daily-backup", enable),
  backupStatus: () => ipcRenderer.invoke("odd:backup-status"),
  backUp: () => ipcRenderer.invoke("odd:back-up"),
  // Open without a password on this computer (no login). autoSignIn: signs the window in as the admin who
  // turned it on (the program keeps their password; the page never sees it) — { status: "ok", user, pending,
  // expires, timeZone } or null. autoSignInStatus: { on, email }. setAutoSignIn({ email, password }): turn it on
  // as that admin — { ok, message }. clearAutoSignIn(newPassword): turn it off, with the password to sign in
  // with from now on — { ok, message, signInAgain }.
  autoSignIn: () => ipcRenderer.invoke("odd:auto-sign-in"),
  autoSignInStatus: () => ipcRenderer.invoke("odd:auto-sign-in-status"),
  setAutoSignIn: (creds) => ipcRenderer.invoke("odd:set-auto-sign-in", creds),
  clearAutoSignIn: (next) => ipcRenderer.invoke("odd:clear-auto-sign-in", next),
  // The sign-in screen → Start fresh…: the program asks "Back up and keep my passwords" (a whole backup into the data
  // folder first) or "Delete everything, no backup", then starts as new. Anyone may use it. { ok }.
  backupAndWipe: () => ipcRenderer.invoke("odd:backup-and-wipe"),
  // Updating (updater.js). updateStatus: { version } of a newer release, or null. installUpdate: the update button —
  // { ok }. onUpdateProgress: what the download is doing, as text.
  updateStatus: () => ipcRenderer.invoke("odd:update-status"),
  installUpdate: () => ipcRenderer.invoke("odd:install-update"),
  onUpdateProgress: (show) => { ipcRenderer.on("odd:update-progress", (e, text) => show(String(text))); },
  // The sign-in screen's note: { startFresh: true } when a restored backup has no Admin who can sign in on this
  // computer (the setup passphrase is never offered after a restore), else null.
  signInHelp: () => ipcRenderer.invoke("odd:sign-in-help"),
});
