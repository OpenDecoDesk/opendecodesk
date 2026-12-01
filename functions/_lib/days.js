// A plain calendar day, "YYYY-MM-DD", that really exists: 2028-02-29 yes, 2026-02-29, 2026-02-30, 2026-04-31,
// 2026-13-01 and 2026-01-00 no. Date.parse alone rolls an impossible day over (Feb 30 becomes Mar 2), so the
// check turns the day into a UTC date and back and wants the same string.
export function isRealDay(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + "T00:00:00Z");
  return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}
