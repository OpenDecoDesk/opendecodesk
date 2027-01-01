// Real checkout and D1 SQL (sql.js), captured mail. Freeze the window for this test.
const assert = require("node:assert/strict");
const {budgetShop} = require("./testlib/budget-shop");
(async () => {
  const S = await budgetShop({products:4});
  const start = Date.now();
  Date.now = () => start;
  const name = "Zoë Example";
  for (let i=0; i<7; i++) {
    const order = S.order(1, {customerName:i===1 ? "1234567890123456789012345678901" : name,
      contact:i===6 ? "other@example.com" : i%2 ? "Alex@example.com" : "alex@example.com"});
    const answer = await S.shop(order,{headers:{"CF-Connecting-IP":"192.0.2."+(10+i)}});
    assert.equal(answer.status,200);
    // The sixth buyer sees the same email capability, with no signal that the allowance ran out.
    assert.equal(answer.body.emailOn, true);
    const saved = await S.db.getOrderById(S.d1,order.orderId);
    assert.equal(saved.customerName, order.customerName);
    assert.equal(!!saved.receivedEmailAt, i!==5);
  }
  assert.equal(S.mail.length,6);
  assert.match(S.mail[0].body,/Hi Zoë,/);
  assert.match(S.mail[1].htmlBody,/Hi there,/);
  const rows = S.d1.q("SELECT key FROM rate_limits WHERE key LIKE 'rl:public_receipt:%'");
  assert.equal(rows.length,2);
  assert.ok(rows.every(r=>!r.key.includes("@")));
  Date.now = () => start + 16*60*1000;
  assert.equal((await S.shop(S.order(1))).status,200);
  assert.equal(S.mail.length,7);
})().catch(e=>{console.error(e);process.exitCode=1;});
