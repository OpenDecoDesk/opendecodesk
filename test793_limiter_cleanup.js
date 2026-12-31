const assert = require("node:assert/strict");
const { createD1 } = require("./testlib/d1-shim");
const { countD1 } = require("./testlib/query-count");
(async () => {
  const { rateLimited } = await import("./functions/_lib/rateLimit.js");
  const db = countD1(await createD1());
  db._raw.exec("CREATE TABLE rate_limits(key TEXT PRIMARY KEY, count INTEGER, expiresAt INTEGER); INSERT INTO rate_limits VALUES ('expired',1,0),('live',3,9999999999)");
  const original = Math.random;
  const now = Date.now;
  try {
    Date.now = () => 1800000000000;
    Math.random = () => 0;
    const request = () => rateLimited({DB:db}, "checkout", "192.0.2.10", 1);
    assert.equal((await request()).blocked, false);
    assert.equal((await request()).blocked, true);
    assert.equal(db.counts.trips, 2);
    assert.equal(db.counts.statements, 4);
    assert.equal(db.q("SELECT count FROM rate_limits WHERE key='live'")[0].count, 3);
    assert.equal(db.q("SELECT count FROM rate_limits WHERE key='expired'").length, 0);
    assert.equal(db.q("SELECT count FROM rate_limits WHERE key LIKE 'rl:%'")[0].count, 2);
    Math.random = () => 0.9;
    assert.equal((await rateLimited({DB:db}, "checkout", "192.0.2.11", 1)).blocked, false);
    assert.equal(db.counts.trips, 3);
    assert.equal(db.counts.statements, 5);
  } finally { Math.random = original; Date.now = now; }
  console.log("Expiry cleanup and the active limit share a single D1 trip.");
})().catch(e => {console.error(e);process.exitCode=1;});
