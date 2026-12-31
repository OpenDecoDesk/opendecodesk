const assert=require('node:assert/strict');
const {monthOf}=require('./functions/_lib/db.js');
const read=f=>require('node:fs').readFileSync(f,'utf8');
for(const [at,month] of [['2027-01-01T07:30:00Z','2026-12'],['2027-01-01T08:00:00Z','2027-01'],['2026-04-01T06:59:59Z','2026-03'],['2026-04-01T07:00:00Z','2026-04'],['2026-12-31','2026-12']])
  assert.equal(monthOf(at,'America/Los_Angeles'),month);
assert.equal(monthOf('2027-01-01T07:30:00Z','UTC'),'2027-01');
for(const f of ['README.md','docs/sales-tax.md']) assert.doesNotMatch(read(f),/months.*are UTC months/i);
for(const f of ['functions/_lib/hybridApproval.js','functions/_lib/hybridHealth.js','docs/hybrid.md']){
  assert.match(read(f),/Settings → Website connection/);
  assert.doesNotMatch(read(f),/open hybrid exchange/i);
}
assert.match(read('public/admin-exchange.js'),/Manual file exchange/);
assert.match(read('public/admin-approval.js'),/original desktop/);
