#!/usr/bin/env bash
# Runs every test*.js file and fails if any of them exits non-zero OR logs
# an assertion that evaluated to false. The tests are plain node scripts
# that console.log("description:", boolean) rather than throw/assert, so a
# clean exit code alone does NOT mean everything passed — this script is
# the thing that actually turns a failed assertion into a failed build.
#
# Every test runs the same locally and in CI; nothing is skipped.

set -uo pipefail

# A failed check, in any of the shapes one can print:
#   "…: false" or "… false"   a check whose description doesn't end in a colon fails too
#   "…: 0", "…: undefined", "…: null"   a check written `"desc:", a && b` prints a's falsy value, not false
#   "…:" with nothing after it   the same with an empty string ("desc:", "")
# So no passing test may print a line in these shapes for any other reason. test272 checks this pattern.
# Stack-trace lines ("    at …") are left out first: an error a test logs and carries on from (jsdom saying a
# stylesheet couldn't load, say) can end "AggregateError [ECONNREFUSED]: ", and it is not a check.
FAIL_LINE='(^|[[:space:]])false$|: (0|undefined|null)$|:[[:space:]]*$'
STACK_LINE='^[[:space:]]+at '

# Each file gets at most 5 minutes where a `timeout` command exists (Linux, so CI): a test that hangs then
# fails the run with its own line instead of holding the job until GitHub stops it with no clue which file it
# was. macOS has no `timeout`, so a local run there is unchanged. timeout exits 124 when it stops a file.
TIME_LIMIT=300
run=(node)
if command -v timeout >/dev/null 2>&1; then run=(timeout "$TIME_LIMIT" node); fi

# Every file also loads testlib/no-github.js (through NODE_OPTIONS, as npm run coverage loads its collector): no test
# reaches GitHub, which the Worker's daily update check would once a release version is stamped into
# functions/_lib/version.js.
NO_GITHUB="$(cd "$(dirname "$0")" && pwd)/testlib/no-github.js"
if [ -f "$NO_GITHUB" ]; then export NODE_OPTIONS="${NODE_OPTIONS:-} --require \"$NO_GITHUB\""; fi

# TEST_SHARD=i/n runs one part of the files: every n-th one, starting at the i-th, in a fixed order, so the n parts
# together are all of them, each once (.github/workflows/test.yml runs them side by side). Unset: every file.
files=()
if [ -n "${TEST_SHARD:-}" ]; then
  if ! [[ "$TEST_SHARD" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
    echo "FAIL: TEST_SHARD must be like 1/4 (this part / how many parts), not \"$TEST_SHARD\"."
    exit 1
  fi
  part=${BASH_REMATCH[1]}; parts=${BASH_REMATCH[2]}; n=0
  LC_ALL=C
  for f in test*.js; do
    if [ $((n % parts + 1)) -eq "$part" ]; then files+=("$f"); fi
    n=$((n + 1))
  done
  unset LC_ALL
  echo "Part $part of $parts: ${#files[@]} of $n test files."
else
  files=(test*.js)
fi

fail=0
for f in ${files[@]+"${files[@]}"}; do
  out=$("${run[@]}" "$f" 2>&1)
  code=$?
  if [ $code -eq 124 ] && [ "${run[0]}" = timeout ]; then
    echo "FAIL (timed out after ${TIME_LIMIT}s): $f"
    echo "$out" | tail -30
    fail=1
    continue
  fi
  if [ $code -ne 0 ]; then
    echo "FAIL (exit $code): $f"
    echo "$out" | tail -30
    fail=1
    continue
  fi
  bad=$(echo "$out" | grep -vE "$STACK_LINE" | grep -E "$FAIL_LINE")
  if [ -n "$bad" ]; then
    echo "FAIL (assertion returned false): $f"
    echo "$bad"
    fail=1
    continue
  fi
  echo "PASS: $f"
done

exit $fail
