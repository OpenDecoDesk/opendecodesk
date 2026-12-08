process.env.TZ = "America/Chicago";
const fs = require("fs");
const { ok } = require("./testlib/check");

// A shop's set delivery dates and the vendors' own shipping times (functions/_lib/capacity.js, migrations/0131). The
// module is pure, so it is loaded alone and fed invented data on fixed days. 2026-12-08 is a Tuesday; the first Monday
// of January 2027 is the 4th.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const C = new Function(strip(read("functions/_lib/days.js")) + "\n" + strip(read("functions/_lib/capacity.js")) +
  "\nreturn { addDays, weekdayOf, estimateShipDate, normalizeDeliverySettings, subtractBusinessDays, deliveryDatesBetween, deliveryWorkDoneBy, deliveryOrderBy, estimateDeliveryDate };")();

let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const TODAY = "2026-12-08";
const firstMonday = (over = {}) => ({ mode: "dates", rules: [{ kind: "monthly", nth: 1, weekday: "mon" }], label: "Club meeting",
  minLead: { n: 14, unit: "days" }, handoff: { kind: "bring", readyDaysBefore: 1 }, ...over });

console.log("=== Reading the shop's delivery setting ===");
{
  ok("no setting, '' or a shipped shop is no set dates", C.normalizeDeliverySettings(null) === null && C.normalizeDeliverySettings("") === null &&
    C.normalizeDeliverySettings({ mode: "ship", rules: [{ kind: "weekly", weekday: "mon" }] }) === null);
  ok("set dates with no rule and no date is no set dates", C.normalizeDeliverySettings({ mode: "dates", rules: [{ kind: "monthly", nth: 9, weekday: "mon" }] }) === null);
  ok("unreadable text is no set dates", C.normalizeDeliverySettings("{not json") === null);
  const s = C.normalizeDeliverySettings(JSON.stringify({ mode: "dates", rules: [{ kind: "monthly", nth: -1, weekday: "fri" }, { kind: "weekly", weekday: "someday" }],
    extraDates: ["2027-02-30", "2027-03-03", "2027-03-03", "2027-01-15"], skipMonths: [8, 7, 13, 7], label: "  ",
    minLead: { n: 500, unit: "business" }, handoff: { kind: "ship", transitDays: "x" }, allowShipping: "yes" }));
  ok("the saved text is read and bad rules are dropped", s && same(s.rules, [{ kind: "monthly", nth: -1, weekday: "fri" }]));
  ok("one-off dates are real days, sorted, once each", same(s.extraDates, ["2027-01-15", "2027-03-03"]));
  ok("skipped months are 1 to 12, sorted, once each", same(s.skipMonths, [7, 8]));
  ok("a blank name reads as delivery day", s.label === "delivery day");
  ok("a minimum lead time out of range means none", s.minLead === null);
  ok("a shipped hand-off with an unreadable time takes 3 business days", same(s.handoff, { kind: "ship", transitDays: 3 }));
  ok("only true lets customers choose shipping too", s.allowShipping === false);
  const b = C.normalizeDeliverySettings(firstMonday({ handoff: null }));
  ok("no hand-off means the shop brings it, ready 1 business day before", same(b.handoff, { kind: "bring", readyDaysBefore: 1 }));
}

console.log("=== The dates a pattern gives ===");
{
  ok("business days back from a Monday skip the weekend", C.subtractBusinessDays("2027-01-04", 1) === "2027-01-01" && C.subtractBusinessDays("2027-01-04", 0) === "2027-01-04");
  ok("the first Monday of each month across the year end",
    same(C.deliveryDatesBetween(firstMonday(), TODAY, "2027-03-31"), ["2027-01-04", "2027-02-01", "2027-03-01"]));
  ok("the last Friday of each month", same(C.deliveryDatesBetween({ mode: "dates", rules: [{ kind: "monthly", nth: -1, weekday: "fri" }] }, "2026-12-01", "2027-02-28"),
    ["2026-12-25", "2027-01-29", "2027-02-26"]));
  ok("the third Wednesday", same(C.deliveryDatesBetween({ mode: "dates", rules: [{ kind: "monthly", nth: 3, weekday: "wed" }] }, "2027-01-01", "2027-01-31"), ["2027-01-20"]));
  ok("every Thursday", same(C.deliveryDatesBetween({ mode: "dates", rules: [{ kind: "weekly", weekday: "thu" }] }, TODAY, "2026-12-31"),
    ["2026-12-10", "2026-12-17", "2026-12-24", "2026-12-31"]));
  ok("skipped months drop their rule dates but keep a one-off date", same(C.deliveryDatesBetween(firstMonday({ skipMonths: [7, 8], extraDates: ["2027-07-20"] }), "2027-06-01", "2027-09-30"),
    ["2027-06-07", "2027-07-20", "2027-09-06"]));
  ok("one-off dates and rules together come out sorted, once each", same(C.deliveryDatesBetween(firstMonday({ extraDates: ["2027-01-04", "2026-12-15"] }), TODAY, "2027-01-31"),
    ["2026-12-15", "2027-01-04"]));
  ok("a range that ends before it starts has no dates", same(C.deliveryDatesBetween(firstMonday(), "2027-02-01", "2027-01-01"), []));
}

console.log("=== The order-by day and the day the work must be done ===");
{
  const s = C.normalizeDeliverySettings(firstMonday());
  ok("14 days before the January 4 meeting is December 21", C.deliveryOrderBy(s, "2027-01-04") === "2026-12-21");
  ok("10 business days before is December 21 as well", C.deliveryOrderBy(C.normalizeDeliverySettings(firstMonday({ minLead: { n: 10, unit: "business" } })), "2027-01-04") === "2026-12-21");
  ok("no minimum has no order-by day", C.deliveryOrderBy(C.normalizeDeliverySettings(firstMonday({ minLead: null })), "2027-01-04") === "");
  ok("brought, ready 1 business day before a Monday is the Friday", C.deliveryWorkDoneBy(s, "2027-01-04") === "2027-01-01");
  const ship = C.normalizeDeliverySettings(firstMonday({ handoff: { kind: "ship", transitDays: 3 } }));
  ok("shipped 3 business days before a Monday leaves on the Wednesday, so the work is done by Tuesday",
    C.deliveryWorkDoneBy(ship, "2027-01-04", ["mon", "tue", "wed", "thu", "fri"]) === "2026-12-29");
  ok("with Monday and Thursday the only ship days it leaves the Monday before, so the work is done by Sunday",
    C.deliveryWorkDoneBy(ship, "2027-01-04", ["mon", "thu"]) === "2026-12-27");
}

console.log("=== The cart's delivery date ===");
{
  const s = firstMonday();
  ok("ordered December 8, finished in a few days: the January 4 meeting, order by December 21, then February 1",
    same(C.estimateDeliveryDate({ finishDay: "2026-12-15", settings: s, today: TODAY }),
      { deliveryDay: "2027-01-04", orderBy: "2026-12-21", doneBy: "2027-01-01", nextDay: "2027-02-01", movedForCapacity: false }));
  const full = C.estimateDeliveryDate({ finishDay: "2027-01-05", settings: s, today: TODAY });
  ok("a schedule too full for January 4 moves the order to February 1 and says why", full.deliveryDay === "2027-02-01" && full.movedForCapacity === true);
  const late = C.estimateDeliveryDate({ finishDay: "2026-12-23", settings: s, today: "2026-12-22" });
  ok("ordered after the order-by day goes to the next meeting, not for capacity", late.deliveryDay === "2027-02-01" && late.movedForCapacity === false);
  ok("work that can't be placed has no date", same(C.estimateDeliveryDate({ finishDay: "", settings: s, today: TODAY }), { deliveryDay: "" }));
  ok("a shipped shop has no delivery date", same(C.estimateDeliveryDate({ finishDay: "2026-12-15", settings: { mode: "ship" }, today: TODAY }), { deliveryDay: "" }));
  ok("only one-off dates, all of them too soon, has no date",
    same(C.estimateDeliveryDate({ finishDay: "2026-12-20", settings: { mode: "dates", extraDates: ["2026-12-15"] }, today: TODAY }), { deliveryDay: "" }));
  const none = C.estimateDeliveryDate({ finishDay: "2026-12-09", settings: { mode: "dates", rules: [{ kind: "weekly", weekday: "thu" }] }, today: TODAY });
  ok("with no minimum, the first date the work is ready for (brought, ready the day before)", none.deliveryDay === "2026-12-10" && none.orderBy === "");
}

console.log("=== A vendor's own shipping time ===");
{
  const weekdays = { mon: 60, tue: 60, wed: 60, thu: 60, fri: 60 };
  const res = [{ id: 1, kind: "person", name: "Pat Example", weekJson: weekdays }];
  const job = [{ orderId: "C", itemId: 1, qty: 1, type: "dtf", runMinutes: 1 }];
  const at = (lead) => C.estimateShipDate({ resources: res, today: TODAY, settings: { planWeeks: 4 }, needsBlanks: true, cartJobs: job, blankLeadDays: lead });
  ok("no vendor time uses the default 5 business days", at(null).finishDay === "2026-12-15");
  ok("a 7-day vendor starts the work 7 business days on", at(7).finishDay === "2026-12-17" && at(7).shipDay === "2026-12-18");
  ok("a vendor time is ignored when no blanks must be bought",
    C.estimateShipDate({ resources: res, today: TODAY, needsBlanks: false, cartJobs: job, blankLeadDays: 7 }).finishDay === TODAY);
}

finished = true;
