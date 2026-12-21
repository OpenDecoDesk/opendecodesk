// The text of /api/orders for the tests that paste it into new Function (or read it): functions/api/orders.js and the
// files its actions have been moved to, joined. Those are the functions/_lib/<area>Actions.js files orders.js imports,
// so the next one moved is here without a change to this file or to the tests that use it.
//
//   const { ordersSource } = require("./testlib/orders-source");
//   … strip(read("functions/_lib/db.js")) + "\n" + strip(ordersSource()) + "\nreturn onRequestPost;"
//
// A test that never runs a moved action may go on reading orders.js by itself. A new test: testlib/real-modules.js,
// which needs none of this.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const MAIN = "functions/api/orders.js";
const actionFiles = () => [...read(MAIN).matchAll(/^import \{[^}]*\} from "\.\.\/_lib\/(\w+Actions\.js)";/gm)].map((m) => "functions/_lib/" + m[1]);
const ordersFiles = () => [...actionFiles(), MAIN];
const ordersSource = () => ordersFiles().map(read).join("\n");

module.exports = { ordersSource, ordersFiles, actionFiles };
