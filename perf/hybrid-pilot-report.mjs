// Read Workers Logs locally. Output only aggregate measurements.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { kinds, phases } from "./lib/hybrid-pilot.mjs";

export function records(input) {
  const s = input.trim();
  if (s.startsWith("[")) return JSON.parse(s);
  return s.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}
const metric = n => Number.isSafeInteger(n) && n >= 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;
function distribution(samples) {
  if (!samples.length) return null;
  samples.sort((a,b) => a-b);
  return { samples: samples.length, p95: samples[Math.ceil(samples.length * .95)-1], max: samples.at(-1) };
}
export function summarize(logs) {
  const byId = new Map();
  for (const line of logs) {
    const item = line.source ?? line;
    const id = line.$metadata?.requestId ?? item.$metadata?.requestId ?? line.requestId;
    const worker = line.$workers ?? item.$workers;
    const tag = [item, item.message, line].find(v => ["odd_pilot_start", "odd_pilot_end"].includes(v?.event));
    if (tag && !id) throw Error("Pilot event missing $metadata.requestId. Export structured events together with invocation logs.");
    if (!id) continue;
    const record = byId.get(id) || {};
    if (nonnegative(worker?.cpuTimeMs)) record.cpu = worker.cpuTimeMs;
    if (nonnegative(worker?.wallTimeMs)) record.wall = worker.wallTimeMs;
    if (worker?.outcome && worker.outcome !== "ok") record.failed = true;
    if (tag) record[tag.event === "odd_pilot_start" ? "start" : "end"] = tag;
    byId.set(id, record);
  }
  const groups = new Map(), issues = [];
  let stage, finished, activated, requests = 0, missing = 0, failed = 0, rowsRead = 0, rowsWritten = 0;
  for (const { start, end, cpu, wall, failed: bad } of byId.values()) {
    if (!start && !end) continue;
    const phase = end?.phase || start.phase;
    if (!phases.includes(phase)) throw Error("Unknown pilot phase.");
    const kind = kinds.includes(end?.kind) ? end.kind : null;
    const group = [phase,kind].filter(Boolean).join("/");
    requests++;
    const stats = groups.get(group) || { requests:0, cpuMs:[], wallMs:[], rowsRead:0, rowsWritten:0, artworkBytes:0, maxArtworkBytes:0, responseBytes:0, knownResponseSizes:0 };
    groups.set(group, stats);
    stats.requests++;
    if (nonnegative(cpu)) stats.cpuMs.push(cpu);
    if (nonnegative(wall)) stats.wallMs.push(wall);
    if (!start || !end || !nonnegative(cpu) || !nonnegative(wall) || end.incomplete !== false ||
        !metric(end.read) || !metric(end.written) || !metric(end.started) || !metric(end.ended)) missing++;
    const success = !bad && end?.status >= 200 && end.status < 300;
    if (!success) failed++;
    if (!end) continue;
    if (metric(end.read)) { rowsRead += end.read; stats.rowsRead += end.read; }
    if (metric(end.written)) { rowsWritten += end.written; stats.rowsWritten += end.written; }
    if (metric(end.artworkBytes)) {
      stats.artworkBytes += end.artworkBytes;
      stats.maxArtworkBytes = Math.max(stats.maxArtworkBytes, end.artworkBytes);
    }
    if (metric(end.responseBytes)) { stats.responseBytes += end.responseBytes; stats.knownResponseSizes++; }
    if (!success) continue;
    if (phase === "stage") stage = Math.min(stage ?? Infinity, end.started);
    if (group === "transfer/finish") finished = Math.min(finished ?? Infinity, end.ended);
    if (group === "pull/activated") activated = Math.min(activated ?? Infinity, end.ended);
  }
  if (!requests) throw Error("No structured hybrid pilot events found.");
  for (const stats of groups.values()) {
    stats.cpuMs = distribution(stats.cpuMs);
    stats.wallMs = distribution(stats.wallMs);
    if (!stats.knownResponseSizes) stats.responseBytes = null;
  }
  const interruptionMs = stage <= finished && finished <= activated ? activated-stage : null;
  if (missing) issues.push("Incomplete measurements. Treat row counts as lower bounds.");
  if (failed) issues.push("Inspect failed requests and retry behavior.");
  if (interruptionMs == null) issues.push("Missing or out-of-order pause, reconciliation or activation events.");
  if (!groups.has("practice/finish")) issues.push("Rehearsal completion not recorded.");
  if (![...groups.values()].some(g => g.artworkBytes > 0)) issues.push("No artwork recorded.");
  if ([...groups.values()].some(g => g.cpuMs?.max >= 10)) issues.push("Observed CPU at or above 10 ms. Review Free plan headroom.");
  if (rowsRead >= 5000000 || rowsWritten >= 100000) issues.push("Recorded D1 usage reached a Free daily allowance.");
  if (interruptionMs > 7200000) issues.push("Interruption exceeded the proposed two-hour target.");
  return { requests, missing, failed, rowsRead, rowsWritten, interruptionMs, issues, groups:Object.fromEntries(groups) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length < 3) throw Error("Provide the path to Workers Logs JSON or JSONL.");
    const result = summarize(process.argv.slice(2).flatMap(file => records(readFileSync(file, "utf8"))));
    console.log(JSON.stringify(result, null, 2));
    if (result.issues.length) process.exitCode = 2;
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Could not parse JSON or JSONL." : error.message);
    process.exitCode = 1;
  }
}
