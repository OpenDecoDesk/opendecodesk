# December 2026 performance checks

Local Node 22, synthetic data, December 26. These measurements cannot certify a live Cloudflare Free account.

## Annual reports

Run `node perf/scale.js --tiers 36500 --per-day 100 --runs 3 --only revenue-year,revenue-year-cash,sales-tax-year,accountant-export-year --keep-data`.
Repeat with 91250 and 250. Replay the same year via perf/lib/server.js on the retained synthetic databases.
Times below are median HTTP response times including body transfer, before client JSON parsing.

| Orders | Report | Before | After |
| ---: | --- | ---: | ---: |
| 36,500 | Sales tax | 7.95 s | 0.97 s |
| 36,500 | Accountant | 7.34 s | 1.73 s |
| 91,250 | Sales tax | fetch failed | 2.33 s |
| 91,250 | Accountant | fetch failed | 4.41 s |

Three passes at 36,500 returned the same complete JSON as before, including refunds.
At 91,250 there was no successful baseline to compare. Four consecutive requests per report
finished after the change. Two separate runs that processed large responses between requests
saw a connection reset on a repeat export. The annual export still transfers 97.36 MB.
The simultaneous customer contact edits succeeded, with the slowest taking 4.76 s.
The local harness including JSON processing peaked at 1.33 GB resident memory.
For very large shops, test smaller export windows and consider separate downloads by dataset.

## Manual image cleanup

Run `node perf/orphan-reads.js`. Synthetic local D1 table with 91,250 rows and three listed files.
The initial scan is unchanged. Rechecking now adds new references while keeping earlier ones.

| Image frequency | Initial reads / writes | Recheck before | Recheck after |
| --- | ---: | ---: | ---: |
| Every 100th row | 92,194 / 917 | 93,099 / 1,827 | 92,186 / 1 |
| Every row | 182,537 / 91,257 | 273,779 / 182,504 | 182,529 / 4 |

Counts exclude fixture setup and disposal. Step counts depend on timing. The initial scan,
expired key cleanup and sparse full-table reads still matter. Avoid repeated scans on large installations.

## Admin startup

Run `CHROME_CHANNEL=chrome npx playwright test -c perf/admin-startup.config.mjs`.
Three fresh owner contexts, each followed by a repeat navigation, on an empty local install.
Median time to the Orders board's Updated indicator was 342 ms cold and 126 ms repeat
on desktop, 786 ms and 253 ms at a 390 × 844 mobile viewport with 4× CPU slowdown.
Four scripts transferred 941,702 bytes cold and 1,200 on repeat. No simulated network delay.
Measure on a physical phone over a shop network before deciding whether to split the bundle.
