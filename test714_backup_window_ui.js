const assert = require("node:assert/strict");
const { browser, closeBrowsers } = require("./testlib/connection-browser");
const { forecast } = require("./functions/_lib/hybridWindow.js");

(async () => {
  const now = Date.now();
  const survey = { bytes: 1024**3, parts: 5400 };
  const plan = { ...survey, ...forecast(survey, { used: 44999, reset: now + 60000 }, now, new Date(now).toISOString()) };
  let space = { available: plan.disk - 1 };
  const native = [];
  const desk = browser("http://localhost/#exchange", async body => {
    if (body.op === "status") return { side:"desktop", paired:true };
    if (body.op === "guideStatus") return { active:true, state:{ phase:"backup", backupWarning:plan } };
    if (body.op === "guideNext") throw Error("Test stopped after consent");
    throw Error(body.op);
  }, async action => { native.push(action); return space; });
  await desk.render();
  assert.match(desk.app.textContent, /GiB of disk space.*Estimated finish.*1 setup requests left today/);
  await desk.click("Decide later");
  assert.match(desk.app.textContent, /Backup on hold/);
  assert.deepEqual(native, []);
  await desk.render();
  await desk.click("Continue backup");
  assert.match(desk.app.textContent, /Free space on the desktop data drive/);
  space = { error:"Drive unavailable" };
  await desk.click("Continue backup");
  assert.match(desk.app.textContent, /Drive unavailable/);
  assert.ok(!desk.calls.some(c => c.op === "guideNext"));
  space = { available: plan.disk };
  await desk.click("Continue backup");
  assert.deepEqual(native, ["space", "space", "space"]);
  assert.deepEqual(desk.calls.filter(c => c.op === "guideNext"), [
    { action:"hybridExchange", op:"guideNext", continueBackup:true }
  ]);
  plan.tooLong = true;
  await desk.render();
  assert.match(desk.app.textContent, /outlast the backup window/);
  assert.ok(desk.button("Cancel") && !desk.button("Continue backup"));
  console.log("Backup forecast, deferral, disk check and expired window passed");
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(closeBrowsers);
