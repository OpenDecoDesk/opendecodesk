// Check the purpose attached by the browser against the server's own verifier.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { JSDOM } = require("jsdom");
const { devicePurpose } = require("./functions/_lib/hybridApprovalCommon.js");

(async () => {
  const dom = new JSDOM("<main></main>");
  try {
    const sent = [], verified = [], manual = [];
    let ask, otp = "123456", session = { confirm: "guided proof" }, proof = "manual proof", strict = true;
    const email = "admin@example.test";
    const render = new Function("document", "adminApi_", "renderHybridApproval_", "promptTOTPCode",
      "adminSessionPost_", "adminMe", "adminConfirmIdentity_",
      fs.readFileSync("public/admin-exchange.js", "utf8") + "\nreturn renderExchange_;")(
        dom.window.document,
        async body => body.op === "status" ? { side:"web", device2fa:strict } : sent.push(body),
        async ctx => { ask = ctx.ask; return true; }, async () => otp,
        async body => { verified.push(body); return session; }, { email },
        async (label, purpose) => { manual.push(purpose); return proof; });
    const app = dom.window.document.querySelector("main");
    await render(app);
    const guided = { id: "desktop", token: "pending", scope:"sales", password: "test-password" };
    await ask("approvalGrant", guided);
    assert.deepEqual(verified[0], { verify:true, email, key:guided.password, totpCode:otp,
      confirmFor:await devicePurpose({ op:"approvalGrant", ...guided }) });
    assert.equal(sent[0].deviceProof, session.confirm);
    assert.ok(!("totpCode" in sent[0]));
    session = { message:"Expired code" };
    await assert.rejects(ask("approvalResume", guided), /Expired code/);
    otp = "";
    await assert.rejects(ask("approvalEmergency", guided), /cancelled/);
    assert.equal(verified.length, 2);
    assert.equal(sent.length, 1);
    const file = { code:"code", request:{ id:"pairing" }, stock:true, gifts:false };
    await ask("stage", file);
    assert.equal(manual[0], await devicePurpose({ op:"stage", ...file }));
    assert.equal(sent[1].deviceProof, proof);
    proof = false;
    await assert.rejects(ask("pair", file), /Verification required/);
    assert.equal(sent.length, 2);
    strict = false;
    await render(app);
    await ask("pair", file);
    assert.equal(manual.length, 2);
    assert.ok(!("deviceProof" in sent[2]));
    console.log("Guided and manual device confirmation, cancellation and non-strict pairing passed");
  } finally { dom.window.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
