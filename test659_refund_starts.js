const fs = require("fs"), vm = require("vm");
const check = require("./testlib/check");
const ok = (what, good, got) => { if (!check.ok(what, good) && got !== undefined) console.log("   got " + JSON.stringify(got)); };

// What a refund for a line starts at (admin.js orderRefundRoom_, refundCell): what the order holds beyond what it costs.
// The windows themselves: e2e/specs/gap-refund-starts.spec.mjs. Invented data only.
const src = fs.readFileSync("public/admin.js", "utf8");
const lift = (start) => { const i = src.indexOf(start); if (i < 0) throw new Error("not found: " + start); return src.slice(i, src.indexOf(start.startsWith("const") ? ";\n" : "\n}\n", i) + 2); };
const box = { escapeHtml: String, adminMoney_: String, adminDate_: String }; vm.createContext(box);
vm.runInContext([lift("function orderRefundRoom_("), lift("const lineCostCents_ ="), lift("function refundCell(")].join("\n") + "\nthis.f = { orderRefundRoom_, refundCell };", box);
const { orderRefundRoom_, refundCell } = box.f;
const room = (o, cost) => { const r = orderRefundRoom_(o, cost); return r && [r.over, r.over + r.loose]; }, is = (what, got, want) => ok(what, JSON.stringify(got) === JSON.stringify(want), got);
const refund = (amount, more = {}) => ({ kind: "refund", amount: -amount, method: "cash", ...more });

console.log("=== What there is to give back ===");
is("nothing paid: nothing", room({ netReceived: 0, effectiveTotal: 43 }, 0), [0, 0]);
is("paid in full, a $43 line comes off", room({ netReceived: 86, effectiveTotal: 86 }, 43), [4300, 4300]);
is("paid in part: only what is too much", room({ netReceived: 50, effectiveTotal: 86 }, 43), [700, 700]);
is("less than it costs: nothing, never below", room({ netReceived: 20, effectiveTotal: 86 }), [0, 0]);
is("amounts as text (the list sends some so)", room({ netReceived: "50.10", effectiveTotal: "43.00" }), [710, 710]);
is("a refund in Payments already: nothing more by hand; by card it is still to be noted", room({ netReceived: 43, effectiveTotal: 43, payments: [refund(43)] }), [0, 4300]);
is("…once it is noted on its line: nothing", room({ netReceived: 43, effectiveTotal: 43, payments: [refund(43)], items: [{ sheetRow: 1, cancelDate: "x", refundDate: "x", refundAmount: 43 }] }), [0, 0]);
is("…a voided refund doesn't count", room({ netReceived: 86, effectiveTotal: 86, payments: [refund(43, { voidedAt: "x" })] }), [0, 0]);
is("one noted that Stripe hasn't sent yet is spoken for", room({ netReceived: 86, effectiveTotal: 0, items: [{ sheetRow: 1, cancelDate: "x", refundDate: "x", refundAmount: 43 }] }), [4300, 4300]);
is("a line's own refund in Payments is counted once", room({ netReceived: 43, effectiveTotal: 0, payments: [refund(43, { refundOfLine: 1 })], items: [{ sheetRow: 1, cancelDate: "x", refundDate: "x", refundAmount: 43 }] }), [4300, 4300]);
is("a lost dispute isn't a refund to note", room({ netReceived: 0, effectiveTotal: 43, payments: [{ kind: "dispute", amount: -43 }] }), [0, 0]);
is("a role without the amounts: not worked out", room({ effectiveTotal: 43 }), null);

is("three lines, one refund by card arrived, two come off: one is in Payments, the other is still to give", (() => { const r = orderRefundRoom_({ netReceived: 86, effectiveTotal: 129, payments: [refund(43, { method: "card" })] }, 43); return [r.over, r.loose]; })(), [4300, 4300]);
is("the order costs more than it holds: a refund that arrived makes up for that first", (() => { const r = orderRefundRoom_({ netReceived: 20, effectiveTotal: 43, payments: [refund(10)] }); return [r.over, r.loose]; })(), [0, 0]);

console.log("\n=== The button of a cancelled line ===");
const starts = (o, it) => { const m = refundCell({ sheetRow: 1, cancelDate: "x", lineTotal: 43, ...it }, { paid: true, ...o }, "club").match(/data-amount="([^"]*)" data-card="([^"]*)"/); return m && [m[1], m[2]]; };
is("up to the line's price", starts({ netReceived: 100, effectiveTotal: 20 }), ["43.00", "43.00"]);
is("a $5 code and nothing left on the order: the $38 that was paid", starts({ netReceived: 38, effectiveTotal: 0 }), ["38.00", "38.00"]);
is("sales tax on top goes back with it", starts({ netReceived: 100, effectiveTotal: 0, taxMode: "exclusive" }, { tax: 2.58 }), ["45.58", "45.58"]);
is("…and is inside the price otherwise", starts({ netReceived: 100, effectiveTotal: 0 }, { tax: 2.43 }), ["43.00", "43.00"]);
console.log("\ntest659 finished: true");
