const assert = require("node:assert/strict");
const { resolveObjectURL } = require("node:buffer");
const { browser, closeBrowsers } = require("./testlib/connection-browser");

function downloads(desk) {
  const saved = [];
  desk.window.HTMLAnchorElement.prototype.click = function () {
    saved.push({ name: this.download, file: resolveObjectURL(this.href) });
  };
  return saved;
}

(async () => {
  const archive = { counts: { expenses: 11 }, accounts: [
    { name:"Bank", openingBalanceCents:1020, openingDate:"2025-01-01", lastReconciled:"2025-12-31" },
    { name:"Cash", openingBalanceCents:0, openingDate:"2026-01-01" }
  ] };
  const setup = browser("http://localhost/#exchange", async body => {
    if (body.op === "status") return { side:"desktop", paired:true };
    if (body.op === "guideStatus") return { active:true, state:{ phase:"rehearsed", automatic:true,
      report:{ archive, ready:true, estimatedPauseMs:60000 } } };
    throw Error(body.op);
  }, async () => { throw Error("No native operation expected"); });
  const inventory = downloads(setup);
  await setup.render();
  assert.match(setup.app.textContent, /What stays behind.*Expenses11.*Bank.*10\.20.*last reconciliation 2025-12-31.*Cash.*no reconciliation recorded/);
  assert.equal(setup.app.querySelectorAll('input[type="checkbox"]').length, 4);
  await setup.click("Download archive inventory");
  assert.equal(inventory[0].name, "archive-inventory.json");
  const record = JSON.parse(await inventory[0].file.text());
  assert.deepEqual(record.accounts, archive.accounts);
  assert.equal(record.checklist.length, 4);

  const hold = { id:"hold-1", ref:"INV-11", month:"2026-11", pending:4, more:true, since:new Date().toISOString(), owner:"Pat" };
  const task = { id:"quote-1", revision:3, customer:"A <b>Shop</b>", kind:"quote", ref:"Q-1",
    owner:"", due:"", disposition:"open" };
  const desk = browser("http://localhost/#exchange", async body => {
    if (body.op === "status") return { side:"desktop", paired:true, pinned:true, cursor:41, pendingContacts:1, health:{ hold } };
    if (body.op === "reviewPeriod") {
      hold.owner = body.owner;
      if (body.confirm) hold.approvedBy = "Jamie";
      return {};
    }
    if (body.op === "followUps") return { tasks:[task] };
    if (body.op === "updateFollowUp") {
      Object.assign(task, { owner:body.owner, due:body.due, disposition:body.disposition });
      return {};
    }
    throw Error(body.op);
  });
  const contacts = downloads(desk);
  await desk.render();
  assert.match(desk.app.textContent, /Blocked at INV-11.*2026-11.*4 changes.*more waiting.*position 41/);
  desk.input("Bookkeeper").value = "Jamie";
  await desk.click("Assign review");
  assert.equal(desk.input("Bookkeeper").value, "Jamie");
  assert.equal(desk.calls.find(c => c.op === "reviewPeriod").confirm, undefined);
  await desk.click("Reviewed and reconciled — allow retry");
  assert.match(desk.app.textContent, /Reviewed by Jamie/);
  assert.ok(!desk.button("Assign review"));
  await desk.click("Manual file exchange");
  assert.match(desk.app.textContent, /Reviewed by Jamie/);
  await desk.click("Back to connection");
  await desk.click("Customer follow-up (1)");
  assert.ok(desk.app.textContent.includes(task.customer));
  assert.equal(desk.app.querySelector("summary b"), null);
  desk.input("Owner").value = "Pat";
  desk.input("Due date").value = "2027-01-10";
  desk.app.querySelector("select").value = "contacted";
  await desk.click("Save follow-up");
  assert.deepEqual(desk.calls.find(c => c.op === "updateFollowUp"), {
    action:"hybridExchange", op:"updateFollowUp", id:task.id, revision:3, owner:"Pat", due:"2027-01-10", disposition:"contacted"
  });
  assert.match(desk.app.querySelector("summary").textContent, /contacted.*Pat.*2027-01-10/);
  await desk.click("Download contact list");
  assert.equal(contacts[0].name, "customer-follow-up.json");
  assert.deepEqual(JSON.parse(await contacts[0].file.text()), [task]);
  console.log("Archive inventory, hold review and assignment, customer follow-up and exports passed");
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(closeBrowsers);
