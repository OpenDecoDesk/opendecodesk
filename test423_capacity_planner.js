process.env.TZ = "America/Chicago";
const fs = require("fs");
const { ok } = require("./testlib/check");

// The capacity planner on its own (functions/_lib/capacity.js, phase 9): chunks, the time a job takes, the forward plan
// and the shop's soonest ship date. The module is pure, so it is loaded alone and fed invented data on fixed days. The
// business zone is set to America/Chicago on purpose: every day is a plain "YYYY-MM-DD" string worked as a UTC date, so
// nothing here may move with the machine's zone or clock. 2026-11-30 is a Monday.
const read = (p) => fs.readFileSync(__dirname + "/" + p, "utf8");
const strip = (src) => src.replace(/import\s*\{[\s\S]*?\}\s*from\s*["'][^"']+["'];?\n?/g, "").replace(/export (async function|function|const)/g, "$1");
const C = new Function(strip(read("functions/_lib/days.js")) + "\n" + strip(read("functions/_lib/capacity.js")) +
  "\nreturn { CHUNK_CHOICES, WEEKDAYS, DEFAULT_CAPACITY_SETTINGS, normalizeCapacitySettings, addDays, weekdayOf, addBusinessDays, chunksFor, jobMinutes, jobOrder, planCapacity, estimateShipDate };")();

let finished = false;
process.on("exit", () => { if (!finished) { console.log("the test ran to its end: false"); process.exitCode = 1; } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const MON = "2026-11-30", TUE = "2026-12-01", WED = "2026-12-02", THU = "2026-12-03", FRI = "2026-12-04", SAT = "2026-12-05", SUN = "2026-12-06";
const NEXT_MON = "2026-12-07", NEXT_TUE = "2026-12-08";
const weekdays = (m) => ({ mon: m, tue: m, wed: m, thu: m, fri: m });
// One week of planning in 15-minute chunks keeps the numbers small.
const ONE_WEEK = { chunkMinutes: 15, planWeeks: 1 };
const pat = (over = {}) => ({ id: 1, kind: "person", name: "Pat Example", weekJson: weekdays(60), ...over });   // 4 chunks a weekday
const machineA = (over = {}) => ({ id: 2, kind: "machine", name: "Machine A", decorationTypes: ["embroidery"], weekJson: weekdays(60), ...over });
// A DTF job of `qty` pieces with `run` minutes per piece: people = run × qty + 5 setup, machine = 0.5 × qty.
const dtf = (orderId, itemId, qty, run, over = {}) => ({ orderId, itemId, qty, type: "dtf", runMinutes: run, ...over });

console.log("=== The chunk choices and the days of the week ===");
ok("a shop counts its time in chunks of 10, 15 or 20 minutes, nothing else", same(C.CHUNK_CHOICES, [10, 15, 20]));
ok("the week runs Sunday to Saturday by short name", same(C.WEEKDAYS, ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]));
ok("a Saturday in late November 2026 reads as sat whatever the machine's zone", C.weekdayOf("2026-11-28") === "sat" && C.weekdayOf(MON) === "mon");
ok("five business days after a Monday is the next Monday", C.addBusinessDays(MON, 5) === NEXT_MON);
ok("one business day after a Friday is the Monday after", C.addBusinessDays(FRI, 1) === NEXT_MON);
ok("zero or no business days is the day itself", C.addBusinessDays(MON, 0) === MON && C.addBusinessDays(MON) === MON);
ok("adding days crosses a month end", C.addDays("2026-11-30", 1) === "2026-12-01" && C.addDays("2026-12-01", -1) === "2026-11-30");

console.log("=== The Scheduling setting fills anything missing from its defaults ===");
{
  const d = C.normalizeCapacitySettings(null);
  ok("no setting gives 15-minute chunks, 2 handling minutes, 700 stitches a minute, 5 lead days, Monday to Friday shipping and 6 weeks",
    d.chunkMinutes === 15 && d.defaultPeopleMinutes === 2 && d.defaultStitchesPerMinute === 700 && d.blankLeadDays === 5 &&
    same(d.shipDays, ["mon", "tue", "wed", "thu", "fri"]) && d.planWeeks === 6);
  const odd = C.normalizeCapacitySettings({ chunkMinutes: 25, shipDays: ["fri", "mon", "someday"], planWeeks: 40, defaultStitchesPerMinute: 0,
    defaultPeopleMinutes: -3, blankLeadDays: 2.9, typeMinutes: { dtf: { setup: "x", perPiece: -1 }, laser: { setup: 4 } } });
  ok("a chunk that is not 10, 15 or 20 falls back to 15", odd.chunkMinutes === 15);
  ok("ship days keep the week's order and drop unknown names", same(odd.shipDays, ["mon", "fri"]));
  ok("no ship days at all falls back to Monday to Friday", same(C.normalizeCapacitySettings({ shipDays: [] }).shipDays, ["mon", "tue", "wed", "thu", "fri"]));
  ok("plan weeks are kept between 1 and 12", odd.planWeeks === 12 && C.normalizeCapacitySettings({ planWeeks: 0 }).planWeeks === 1);
  ok("the stitch speed is never below 1 and handling minutes never below 0", odd.defaultStitchesPerMinute === 1 && odd.defaultPeopleMinutes === 0);
  ok("lead days are whole days", odd.blankLeadDays === 2);
  ok("an unreadable setup falls back to the type's default and a negative per piece becomes 0", odd.typeMinutes.dtf.setup === 5 && odd.typeMinutes.dtf.perPiece === 0);
  ok("a type with no default keeps what was saved and 0 for the rest", odd.typeMinutes.laser.setup === 4 && odd.typeMinutes.laser.perPiece === 0);
}

console.log("=== chunksFor rounds every time up to whole chunks ===");
ok("no time is no chunks", C.chunksFor(0, 15) === 0);
ok("one minute is a whole chunk", C.chunksFor(1, 15) === 1);
ok("exactly one chunk's minutes is one chunk", C.chunksFor(15, 15) === 1 && C.chunksFor(20, 20) === 1 && C.chunksFor(10, 10) === 1);
ok("one minute past a chunk is two", C.chunksFor(16, 15) === 2);
ok("exact multiples are not rounded up further", C.chunksFor(30, 15) === 2 && C.chunksFor(40, 20) === 2 && C.chunksFor(60, 10) === 6);
ok("fractions round up", C.chunksFor(0.5, 10) === 1 && C.chunksFor(41, 20) === 3 && C.chunksFor(25, 10) === 3);
ok("float noise never costs a whole chunk (0.1 × 3 × 100 minutes is 2 chunks of 15)", C.chunksFor(0.1 * 3 * 100, 15) === 2);
ok("negative or unreadable minutes are no chunks", C.chunksFor(-20, 15) === 0 && C.chunksFor("lots", 15) === 0 && C.chunksFor(NaN, 15) === 0);
ok("a chunk size that is not a choice counts in 15 minutes", C.chunksFor(30, 25) === 2 && C.chunksFor(30) === 2);

console.log("=== jobMinutes: the people time and machine time of one job ===");
{
  const jm = (job, s) => C.jobMinutes(job, s);
  ok("a DTF job of 10 with no minutes set takes 2 minutes a piece plus 5 setup, and half a minute a piece of machine time",
    same(jm({ qty: 10, type: "dtf" }), { peopleMinutes: 25, machineMinutes: 5 }));
  ok("the product's run minutes come first", jm({ qty: 10, type: "dtf", runMinutes: 3, avgRunMinutes: 1 }).peopleMinutes === 35);
  ok("run minutes of 0 are used as 0, not replaced by the default", jm({ qty: 10, type: "dtf", runMinutes: 0 }).peopleMinutes === 5);
  ok("with no run minutes the measured average is used", jm({ qty: 10, type: "dtf", runMinutes: null, avgRunMinutes: 1.5 }).peopleMinutes === 20);
  ok("blank or unreadable run minutes fall through to the measured average", jm({ qty: 10, type: "dtf", runMinutes: "", avgRunMinutes: 1 }).peopleMinutes === 15 &&
    jm({ qty: 10, type: "dtf", runMinutes: "soon", avgRunMinutes: 1 }).peopleMinutes === 15);
  ok("with neither, the setting's default handling minutes are used", jm({ qty: 10, type: "dtf" }, { defaultPeopleMinutes: 1 }).peopleMinutes === 15);
  ok("negative run minutes count as no handling", jm({ qty: 10, type: "dtf", runMinutes: -4 }).peopleMinutes === 5);
  ok("each type's setup and per piece come from the setting", same(jm({ qty: 10, type: "dtf" }, { typeMinutes: { dtf: { setup: 8, perPiece: 1 } } }), { peopleMinutes: 28, machineMinutes: 10 }));
  for (const [type, people, machine] of [["screenprint", 50, 5], ["vinyl", 25, 20], ["dtg", 25, 20], ["sublimation", 25, 15]])
    ok("a " + type + " job of 10 takes " + people + " people minutes and " + machine + " machine minutes by default", same(jm({ qty: 10, type }), { peopleMinutes: people, machineMinutes: machine }));
  ok("a type the setting does not know adds no setup and no machine time", same(jm({ qty: 10, type: "laser" }), { peopleMinutes: 20, machineMinutes: 0 }));
  ok("handling counted on another job of the line (skipHandling) leaves only the setup", same(jm({ qty: 10, type: "dtf", runMinutes: 3, skipHandling: true }), { peopleMinutes: 5, machineMinutes: 5 }));
  ok("no pieces is no time at all, not even setup", same(jm({ qty: 0, type: "screenprint" }), { peopleMinutes: 0, machineMinutes: 0 }) &&
    same(jm({ qty: -5, type: "dtf" }), { peopleMinutes: 0, machineMinutes: 0 }) && same(jm({ qty: "ten", type: "dtf" }), { peopleMinutes: 0, machineMinutes: 0 }));
  ok("a part piece is not counted (2.7 pieces is 2)", same(jm({ qty: 2.7, type: "dtf" }), { peopleMinutes: 9, machineMinutes: 1 }));
  ok("no job at all is no time", same(jm(null), { peopleMinutes: 0, machineMinutes: 0 }));

  console.log("--- embroidery: stitch count, heads and speed ---");
  ok("10 pieces of 7,000 stitches on one head at the default 700 a minute is 100 machine minutes, and 2 a piece plus 10 setup for people",
    same(jm({ qty: 10, type: "embroidery", stitchCount: 7000 }), { peopleMinutes: 30, machineMinutes: 100 }));
  ok("a job with no type is embroidery", same(jm({ qty: 10, stitchCount: 7000 }), { peopleMinutes: 30, machineMinutes: 100 }));
  ok("four heads sew four at a time, rounded up to whole runs (10 pieces is 3 runs)", jm({ qty: 10, type: "embroidery", stitchCount: 7000, heads: 4 }).machineMinutes === 30);
  ok("no heads, 0 heads or a part head counts as one head", jm({ qty: 10, stitchCount: 7000, heads: 0 }).machineMinutes === 100 &&
    jm({ qty: 10, stitchCount: 7000, heads: 2.5 }).machineMinutes === 50);
  ok("the machine's own speed is used when it has one", jm({ qty: 10, stitchCount: 7000, machineSpm: 1000 }).machineMinutes === 70);
  ok("a machine speed of 0 or blank uses the setting's default speed", jm({ qty: 10, stitchCount: 7000, machineSpm: 0 }).machineMinutes === 100 &&
    jm({ qty: 10, stitchCount: 7000, machineSpm: "" }).machineMinutes === 100 && jm({ qty: 10, stitchCount: 7000 }, { defaultStitchesPerMinute: 500 }).machineMinutes === 140);
  ok("a stitch count given as text is read as a number", jm({ qty: 10, stitchCount: "7000" }).machineMinutes === 100);
  ok("with no stitch count the measured average a piece is the machine time", jm({ qty: 10, type: "embroidery", avgRunMinutes: 2 }).machineMinutes === 20);
  ok("with no stitch count and no average there is no machine time", jm({ qty: 10, type: "embroidery" }).machineMinutes === 0 &&
    jm({ qty: 10, type: "embroidery", stitchCount: 0, avgRunMinutes: null }).machineMinutes === 0);
  ok("machine minutes keep at most 3 decimals (10 × 1,000 ÷ 700)", jm({ qty: 10, stitchCount: 1000 }).machineMinutes === 14.286);

  console.log("--- several types on one line ---");
  ok("embroidery and screen print on 10 pieces add both setups and both machine times",
    same(jm({ qty: 10, types: ["embroidery", "screenprint"], stitchCount: 7000 }), { peopleMinutes: 60, machineMinutes: 105 }));
  ok("an empty list of types falls back to the job's own type", same(jm({ qty: 10, types: [], type: "dtf" }), { peopleMinutes: 25, machineMinutes: 5 }));
}

console.log("=== jobOrder: due date, then when placed, then order, then line ===");
{
  const a = { dueDate: "2026-12-05" }, b = { dueDate: "" };
  ok("a job with a due date comes before one without", C.jobOrder(a, b) < 0 && C.jobOrder(b, a) > 0);
  ok("two jobs that match in every way are equal", C.jobOrder({ orderId: "X", itemId: 1 }, { orderId: "X", itemId: 1 }) === 0);
  ok("lines whose ids are not numbers are compared as text", C.jobOrder({ orderId: "X", itemId: "b" }, { orderId: "X", itemId: "a" }) > 0 &&
    C.jobOrder({ orderId: "X", itemId: "" }, { orderId: "X", itemId: 3 }) < 0);
}

console.log("=== planCapacity: empty and odd inputs ===");
{
  const none = C.planCapacity();
  ok("with no start day and no today there is no plan, only the warning No start day",
    same(none.days, []) && same(none.jobs, []) && same(none.resources, []) && same(none.warnings, ["No start day"]) && none.chunkMinutes === 15);
  ok("a start day that is not YYYY-MM-DD is no start day", same(C.planCapacity({ startDay: "30/11/2026", today: "today" }).warnings, ["No start day"]));
  const empty = C.planCapacity({ today: MON });
  ok("no jobs and no resources is a quiet six weeks", empty.days.length === 42 && empty.days[0] === MON && empty.days[41] === "2027-01-10" &&
    same(empty.jobs, []) && same(empty.resources, []) && same(empty.warnings, []));
  const fromStart = C.planCapacity({ startDay: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 1)] });
  ok("with only a start day the jobs are placed from that day", fromStart.jobs[0].plannedDays[0] === MON && fromStart.days.length === 7);
  ok("the chunk size comes from the setting", C.planCapacity({ today: MON, settings: { chunkMinutes: 20 } }).chunkMinutes === 20);
  ok("days asks for a shorter window", same(C.planCapacity({ today: MON, days: 3 }).days, [MON, TUE, WED]));
  ok("a window is never longer than 53 weeks", C.planCapacity({ today: MON, days: 5000 }).days.length === 371);
  const skip = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat()], jobs: [null, dtf("A", 1, 10, 1)] });
  ok("a missing job in the list is skipped", skip.jobs.length === 1 && skip.jobs[0].orderId === "A");
}

console.log("=== planCapacity: each resource's chunks per day ===");
{
  const p = C.planCapacity({
    today: MON, settings: ONE_WEEK,
    resources: [
      machineA({ sortOrder: 2, weekJson: JSON.stringify({ mon: 50, sat: 600 }) }),
      pat({ sortOrder: 1, weekJson: { ...weekdays(60), sun: "lots" } }),
      { id: 3, kind: "person", name: "Sam Example", active: 0, weekJson: weekdays(480) },
      { id: 4, kind: "person", name: "Lee Example", active: false, weekJson: weekdays(480) },
      { id: 5, kind: "press", name: "Press 1", weekJson: "{not json", sortOrder: 1 },
      { id: 6, name: "Old style", week: { tue: 30 } },
      null,
    ],
    exceptions: [
      { resourceId: 1, day: TUE, minutes: 0, note: "Out" },
      { resourceId: "1", day: SAT, minutes: 120 },
      { resourceId: 2, day: "Saturday", minutes: 0 },
      { resourceId: 2, day: WED, minutes: -30 },
      null,
    ],
  });
  ok("people and machines are listed by their sort order, then id, and inactive ones are left out", same(p.resources.map(r => r.id), [6, 1, 5, 2]));
  ok("a kind that is not machine is a person", p.resources.find(r => r.id === 5).kind === "person" && p.resources.find(r => r.id === 6).kind === "person");
  ok("each resource shows its name", p.resources.find(r => r.id === 2).name === "Machine A");
  ok("60 minutes on a weekday is 4 chunks of 15", p.resources.find(r => r.id === 1).byDay[MON].availableChunks === 4);
  ok("50 minutes rounds down to 3 whole chunks", p.resources.find(r => r.id === 2).byDay[MON].availableChunks === 3);
  ok("a day the week leaves out has no chunks", p.resources.find(r => r.id === 2).byDay[TUE].availableChunks === 0);
  ok("unreadable minutes in the week are no chunks", p.resources.find(r => r.id === 1).byDay[SUN].availableChunks === 0);
  ok("a week saved as text is read", p.resources.find(r => r.id === 2).byDay[SAT].availableChunks === 40);
  ok("a week that cannot be read is no time at all", Object.values(p.resources.find(r => r.id === 5).byDay).every(d => d.availableChunks === 0));
  ok("an older week field is still read", p.resources.find(r => r.id === 6).byDay[TUE].availableChunks === 2);
  ok("an exception of 0 minutes closes the day", p.resources.find(r => r.id === 1).byDay[TUE].availableChunks === 0);
  ok("an exception gives a day off its hours (120 minutes on a Saturday is 8 chunks)", p.resources.find(r => r.id === 1).byDay[SAT].availableChunks === 8);
  ok("an exception that is not on a real day is ignored", p.resources.find(r => r.id === 2).byDay[SAT].availableChunks === 40);
  ok("negative exception minutes close the day", p.resources.find(r => r.id === 2).byDay[WED].availableChunks === 0);
  ok("nothing is booked when there are no jobs", p.resources.every(r => Object.values(r.byDay).every(d => d.bookedChunks === 0)));
  const typed = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat(), machineA({ decorationTypes: '["dtf"]' })], jobs: [dtf("A", 1, 10, 1)] });
  ok("a machine's decoration types saved as text are read", typed.jobs[0].resourceIds.includes(2));
  const bad = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat(), machineA({ decorationTypes: "{oops" }), machineA({ id: 9, decorationTypes: 7 })], jobs: [dtf("A", 1, 10, 1)] });
  ok("decoration types that cannot be read do no type", !bad.jobs[0].resourceIds.includes(2) && !bad.jobs[0].resourceIds.includes(9) && same(bad.warnings, ["No machine set up for dtf"]));
}

console.log("=== planCapacity: jobs in order of due date, then placed, then order, then line ===");
{
  const jobs = [
    { orderId: "NODUE", itemId: 1, qty: 1, type: "dtf", placedAt: "2026-11-01T00:00:00Z" },
    { orderId: "LATER", itemId: 1, qty: 1, type: "dtf", dueDate: "2026-12-10", placedAt: "2026-11-20T00:00:00Z" },
    { orderId: "SOON", itemId: 1, qty: 1, type: "dtf", dueDate: "2026-12-05", placedAt: "2026-11-25T00:00:00Z" },
    { orderId: "EARLIER", itemId: 1, qty: 1, type: "dtf", dueDate: "2026-12-10", placedAt: "2026-11-10T00:00:00Z" },
    { orderId: "TIE-B", itemId: 1, qty: 1, type: "dtf", dueDate: "2026-12-20", placedAt: "2026-11-15T00:00:00Z" },
    { orderId: "TIE-A", itemId: 10, qty: 1, type: "dtf", dueDate: "2026-12-20", placedAt: "2026-11-15T00:00:00Z" },
    { orderId: "TIE-A", itemId: 2, qty: 1, type: "dtf", dueDate: "2026-12-20", placedAt: "2026-11-15T00:00:00Z" },
  ];
  const p = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat({ weekJson: weekdays(480) })], jobs });
  ok("the plan reads soonest due first, then the earlier placed, then order id, then line 2 before line 10, and no due date last",
    same(p.jobs.map(j => j.id), ["SOON#1", "EARLIER#1", "LATER#1", "TIE-A#2", "TIE-A#10", "TIE-B#1", "NODUE#1"]));
  ok("the list given in is not reordered", jobs[0].orderId === "NODUE");
  ok("a job's own id is kept", C.planCapacity({ today: MON, resources: [pat()], jobs: [{ id: "job-7", orderId: "A", itemId: 1, qty: 1, type: "dtf" }] }).jobs[0].id === "job-7");
  ok("a job keeps its own fields alongside the plan's", p.jobs[0].placedAt === "2026-11-25T00:00:00Z" && p.jobs[0].qty === 1);
}

console.log("=== planCapacity: placing, splitting and the time per job ===");
{
  // 10 pieces at 9.5 minutes is 95 + 5 setup = 100 people minutes = 7 chunks; 5 machine minutes = 1 chunk.
  const big = dtf("BIG", 1, 10, 9.5, { dueDate: WED });
  const p = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat(), machineA({ decorationTypes: ["dtf"] })], jobs: [big] });
  const j = p.jobs[0];
  ok("the job's minutes and chunks are worked out", j.peopleMinutes === 100 && j.machineMinutes === 5 && j.peopleChunks === 7 && j.machineChunks === 1);
  ok("a job too big for one day splits across days, earliest first (4 on Monday, 3 on Tuesday)", same(j.allocations, [[1, MON, 4], [1, TUE, 3], [2, MON, 1]]));
  ok("its planned days and resources are listed once each, days in order", same(j.plannedDays, [MON, TUE]) && same(j.resourceIds, [1, 2]));
  ok("it finishes on its last planned day and is on time when that is before its due date", j.finishDay === TUE && j.late === false && j.unplaceable === false && j.reason === "");
  ok("the calendar shows what is booked", p.resources[0].byDay[MON].bookedChunks === 4 && p.resources[0].byDay[TUE].bookedChunks === 3 &&
    p.resources[0].byDay[WED].bookedChunks === 0 && p.resources[1].byDay[MON].bookedChunks === 1);
  ok("the job's due date is in the plan", j.dueDate === WED);

  const two = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat({ weekJson: weekdays(30) }), { id: 3, kind: "person", name: "Sam Example", weekJson: weekdays(30) }],
    jobs: [dtf("A", 1, 10, 2.5)] });   // 30 minutes = 2 chunks for people, 2 each person per day
  ok("a job that fits the first person's day stays with that person", same(two.jobs[0].allocations, [[1, MON, 2]]));
  const three = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat({ weekJson: weekdays(30) }), { id: 3, kind: "person", name: "Sam Example", weekJson: weekdays(30) }],
    jobs: [dtf("A", 1, 10, 5.5)] });   // 60 minutes = 4 chunks
  ok("four chunks with two people of two chunks each are both used on Monday", same(three.jobs[0].allocations, [[1, MON, 2], [3, MON, 2]]) && three.jobs[0].finishDay === MON);

  const next = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 5.5, { dueDate: MON }), dtf("B", 1, 1, 1, { dueDate: TUE })] });
  ok("a job finishing on its due date is not late", next.jobs[0].finishDay === MON && next.jobs[0].late === false);
  ok("the next job starts where the first left off", same(next.jobs[1].allocations, [[1, TUE, 1]]) && next.jobs[1].finishDay === TUE);
  const late = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 9.5, { dueDate: MON })] });
  ok("a job finishing after its due date is late", late.jobs[0].finishDay === TUE && late.jobs[0].late === true && late.jobs[0].unplaceable === false);
  const nodue = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 9.5)] });
  ok("a job with no due date is never late", nodue.jobs[0].late === false && nodue.jobs[0].dueDate === "");
  const zero = C.planCapacity({ today: TUE, startDay: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 0, 1)] });
  ok("a job with no time finishes on the first planning day and books nothing", zero.jobs[0].finishDay === TUE && same(zero.jobs[0].plannedDays, []) && same(zero.jobs[0].allocations, []));
  const weekend = C.planCapacity({ today: SAT, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 1, 1)] });
  ok("work waits over a weekend with no hours", same(weekend.jobs[0].plannedDays, [NEXT_MON]));
}

console.log("=== planCapacity: machines by decoration type and the warnings ===");
{
  const emb = { orderId: "E", itemId: 1, qty: 10, type: "embroidery", stitchCount: 7000 };   // 100 machine minutes = 7 chunks
  const p = C.planCapacity({
    today: MON, settings: ONE_WEEK,
    resources: [pat({ weekJson: weekdays(480) }), machineA(), { id: 3, kind: "machine", name: "Press 1", decorationTypes: ["dtf"], weekJson: weekdays(480) },
      { id: 4, kind: "machine", name: "Machine B", decorationTypes: ["embroidery"], weekJson: weekdays(60) }],
    jobs: [emb],
  });
  ok("embroidery machine time goes only to the machines that do embroidery, split across them", same(p.jobs[0].allocations.filter(a => a[0] !== 1), [[2, MON, 4], [4, MON, 3]]));
  ok("a press that does another type is not used", p.resources.find(r => r.id === 3).byDay[MON].bookedChunks === 0);
  const t = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat(), machineA()],
    jobs: [{ orderId: "S", itemId: 1, qty: 10, type: "screenprint" }, { orderId: "S", itemId: 2, qty: 10, type: "screenprint" }, { orderId: "V", itemId: 1, qty: 1, type: "vinyl" }],
    typeLabels: { screenprint: "Screen print", vinyl: "" } });
  ok("a type with no machine is warned about once, by its label", same(t.warnings, ["No machine set up for Screen print", "No machine set up for vinyl"]));
  ok("its people time is still planned and the job is not unplaceable", t.jobs[0].peopleChunks === 4 && t.jobs[0].unplaceable === false && same(t.jobs[0].resourceIds, [1]));
  ok("without labels the type's key is used", same(C.planCapacity({ today: MON, resources: [pat()], jobs: [{ orderId: "S", itemId: 1, qty: 1, type: "screenprint" }], typeLabels: null }).warnings,
    ["No machine set up for screenprint"]));
  const nobody = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [machineA()], jobs: [emb] });
  ok("with no people the plan warns No people set up and still books the machine", same(nobody.warnings, ["No people set up"]) && nobody.jobs[0].machineChunks === 7 &&
    nobody.jobs[0].finishDay === TUE);
  const typesFirst = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat(), machineA()], jobs: [{ orderId: "M", itemId: 1, qty: 10, types: ["dtf", "embroidery"], stitchCount: 7000 }] });
  ok("a job with several types takes its machines from its first type", same(typesFirst.warnings, ["No machine set up for dtf"]));
}

console.log("=== planCapacity: work that does not fit in the window ===");
{
  // 10 pieces at 29.5 minutes is 300 minutes = 20 chunks; Pat has 4 a weekday, so exactly one week.
  const fits = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 29.5)] });
  ok("work that exactly fills the week finishes on Friday", fits.jobs[0].finishDay === FRI && fits.jobs[0].unplaceable === false);
  const over = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 29.5, { dueDate: "2027-03-01" }), dtf("B", 1, 1, 1)] });
  const j = over.jobs[1];
  ok("one more job does not fit and is unplaceable, with no finish day", j.unplaceable === true && j.finishDay === "");
  ok("its reason says it did not fit in the next week", j.reason === "Not enough time in the next week");
  ok("an unplaceable job with no due date is not called late", j.late === false);
  const overDue = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 29.5, { dueDate: "2027-02-01" }), dtf("B", 1, 1, 1, { dueDate: "2027-03-01" })] });
  ok("an unplaceable job with a due date is late, however far off the due date is", overDue.jobs[1].id === "B#1" && overDue.jobs[1].late === true && overDue.jobs[1].unplaceable === true);
  const two = C.planCapacity({ today: MON, settings: { chunkMinutes: 15, planWeeks: 2 }, resources: [pat()], jobs: [dtf("A", 1, 100, 29.5)] });
  ok("with two weeks to plan the reason counts the weeks", two.jobs[0].reason === "Not enough time in the next 2 weeks");
  ok("the part that fits is still booked", two.jobs[0].allocations.length === 10);
  const machineOver = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: [pat({ weekJson: weekdays(480) }), machineA()], jobs: [{ orderId: "E", itemId: 1, qty: 40, stitchCount: 7000 }] });
  ok("machine time that does not fit makes the job unplaceable too", machineOver.jobs[0].unplaceable === true && machineOver.jobs[0].machineChunks === 27);
}

console.log("=== planCapacity: the window shown and the day planning starts ===");
{
  // Today Monday; the window shown is next week. 20 chunks fill this week, the next job goes to next Monday.
  const ahead = C.planCapacity({ today: MON, startDay: NEXT_MON, days: 7, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 29.5), dtf("B", 1, 1, 1)] });
  ok("a later week shows its own seven days", ahead.days[0] === NEXT_MON && ahead.days.length === 7);
  ok("jobs are still placed from today, so this week's work is booked first", ahead.jobs[0].finishDay === FRI && ahead.jobs[1].finishDay === NEXT_MON);
  ok("the later week still shows what earlier weeks did not fit, and nothing is unplaceable", ahead.jobs[1].unplaceable === false && ahead.resources[0].byDay[NEXT_MON].bookedChunks === 1);
  ok("the calendar shows only the window's days", !(MON in ahead.resources[0].byDay) && NEXT_MON in ahead.resources[0].byDay);
  const back = C.planCapacity({ today: WED, startDay: MON, days: 7, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 1, 1)] });
  ok("a window starting before today books nothing before today", back.days[0] === MON && back.resources[0].byDay[MON].bookedChunks === 0 &&
    back.resources[0].byDay[TUE].bookedChunks === 0 && back.jobs[0].plannedDays[0] === WED);
  const shortView = C.planCapacity({ today: MON, startDay: MON, days: 1, settings: ONE_WEEK, resources: [pat()], jobs: [dtf("A", 1, 10, 9.5)] });
  ok("viewing one day never calls a job unplaceable just because it finishes after it", shortView.jobs[0].unplaceable === false && shortView.jobs[0].finishDay === TUE &&
    same(shortView.days, [MON]));
}

console.log("=== estimateShipDate: the cart's soonest ship date ===");
{
  const res = [pat()];
  ok("with no today there is no date", same(C.estimateShipDate({ resources: res, today: "" }), { shipDay: "", reason: "No start day" }));
  ok("with no active people or machines there is no date", same(C.estimateShipDate({ resources: [pat({ active: 0 }), null], today: MON, cartJobs: [dtf("C", 1, 1, 1)] }),
    { shipDay: "", reason: "No people or machines set up" }) && C.estimateShipDate({ today: MON }).reason === "No people or machines set up");
  ok("an empty cart ships the next ship day", same(C.estimateShipDate({ resources: res, today: MON, settings: ONE_WEEK }), { shipDay: TUE, finishDay: MON }));
  ok("a small cart finished Monday ships Tuesday", same(C.estimateShipDate({ resources: res, today: MON, settings: ONE_WEEK, cartJobs: [dtf("C", 1, 1, 1)] }), { shipDay: TUE, finishDay: MON }));
  const plan = C.planCapacity({ today: MON, settings: ONE_WEEK, resources: res, jobs: [dtf("A", 1, 10, 5.5)] });   // fills Monday
  ok("the cart is planned after the current queue: Monday is full, so it finishes Tuesday and ships Wednesday",
    same(C.estimateShipDate({ plan, resources: res, today: MON, settings: ONE_WEEK, cartJobs: [dtf("C", 1, 1, 1)] }), { shipDay: WED, finishDay: TUE }));
  ok("bookings in the plan for resources or days the estimate does not know are ignored",
    same(C.estimateShipDate({ plan: { jobs: [{ allocations: [[99, MON, 4], [1, "2026-11-01", 4], [1, MON, "x"]] }, {}] }, resources: res, today: MON, settings: ONE_WEEK, cartJobs: [dtf("C", 1, 1, 1)] }),
      { shipDay: TUE, finishDay: MON }));
  ok("blanks the shop doesn't have wait 5 business days (Monday to next Monday) and ship the day after",
    same(C.estimateShipDate({ resources: res, today: MON, settings: ONE_WEEK, needsBlanks: true, cartJobs: [dtf("C", 1, 1, 1)] }), { shipDay: NEXT_TUE, finishDay: NEXT_MON }));
  ok("the lead days come from the setting", C.estimateShipDate({ resources: res, today: MON, settings: { ...ONE_WEEK, blankLeadDays: 2 }, needsBlanks: true, cartJobs: [dtf("C", 1, 1, 1)] }).finishDay === WED);
  ok("with 0 lead days blanks do not wait", C.estimateShipDate({ resources: res, today: MON, settings: { ...ONE_WEEK, blankLeadDays: 0 }, needsBlanks: true, cartJobs: [dtf("C", 1, 1, 1)] }).finishDay === MON);
  ok("work finished Friday ships the next Monday, not on the weekend",
    same(C.estimateShipDate({ resources: res, today: FRI, settings: ONE_WEEK, cartJobs: [dtf("C", 1, 1, 1)] }), { shipDay: NEXT_MON, finishDay: FRI }));
  ok("a shop that ships only on Fridays ships Friday", C.estimateShipDate({ resources: res, today: MON, settings: { ...ONE_WEEK, shipDays: ["fri"] }, cartJobs: [dtf("C", 1, 1, 1)] }).shipDay === FRI);
  ok("a shop that ships only on Mondays ships work finished Monday a week later",
    C.estimateShipDate({ resources: res, today: MON, settings: { ...ONE_WEEK, shipDays: ["mon"] }, cartJobs: [dtf("C", 1, 1, 1)] }).shipDay === NEXT_MON);
  ok("the cart finishes when its last job does",
    same(C.estimateShipDate({ resources: res, today: MON, settings: ONE_WEEK, cartJobs: [dtf("C", 1, 10, 5.5), null, dtf("C", 2, 1, 1)] }), { shipDay: WED, finishDay: TUE }));
  ok("a cart too big for the plan's weeks has no date",
    same(C.estimateShipDate({ resources: res, today: MON, settings: ONE_WEEK, cartJobs: [dtf("C", 1, 10, 31)] }), { shipDay: "", reason: "Not enough time in the next week" }));
  ok("the reason counts the weeks when there are more than one",
    C.estimateShipDate({ resources: res, today: MON, settings: { chunkMinutes: 15, planWeeks: 2 }, cartJobs: [dtf("C", 1, 100, 31)] }).reason === "Not enough time in the next 2 weeks");
  ok("a cart with no machine for its type still gets a date from its people time, with no warning in the answer",
    same(C.estimateShipDate({ resources: res, today: MON, settings: ONE_WEEK, cartJobs: [{ orderId: "C", itemId: 1, qty: 1, type: "screenprint" }] }), { shipDay: TUE, finishDay: MON }));
  ok("the answer says nothing about other orders", Object.keys(C.estimateShipDate({ plan, resources: res, today: MON, settings: ONE_WEEK, cartJobs: [dtf("C", 1, 1, 1)] })).sort().join(" ") === "finishDay shipDay");
}

finished = true;
