// The window that asks for the recovery key while restoring a backup (main.js askRecoveryKey). Its page has no script of
// its own: this fills in for it, and can do nothing but hand over what was typed, or say how it was closed.
const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const el = (id) => document.getElementById(id), say = (t) => { el("msg").textContent = t; };
  el("key").focus();
  el("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    el("go").disabled = true; say("Checking…");
    const r = await ipcRenderer.invoke("odd:recovery-answer", { key: el("key").value });
    el("go").disabled = false;
    if (r && r.message) { say(r.message); el("key").focus(); }
  });
  el("without").addEventListener("click", () => ipcRenderer.invoke("odd:recovery-answer", { without: true }));
  el("cancel").addEventListener("click", () => ipcRenderer.invoke("odd:recovery-answer", { cancel: true }));
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") ipcRenderer.invoke("odd:recovery-answer", { cancel: true }); });
});
