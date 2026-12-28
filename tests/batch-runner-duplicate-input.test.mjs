import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT, getBash, ownRootEnv, rmSync } from './helpers.mjs';
import { describeSpawn } from './helpers/describe-spawn.mjs';

const HEADER = 'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries\n';
const offer = '1\thttps://example.com/job/1\ttest\tfixture';

// Same offline allocator/worker/merge stand-ins as the backoff suite. Each
// worker uses its own assigned report number, not the shared allocator counter.
function fixture(check) {
  const root = mkdtempSync(join(tmpdir(), 'batch-duplicate-input-'));
  const file = (name) => join(root, name);
  try {
    for (const dir of ['batch', 'reports', 'batch/tracker-additions']) mkdirSync(file(dir), { recursive: true });
    copyFileSync(join(ROOT, 'batch/batch-runner.sh'), file('batch/batch-runner.sh'));
    writeFileSync(file('batch/batch-prompt.md'), 'Fixture prompt');
    writeFileSync(file('reserve-report-num.mjs'), [
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      'if (!process.argv.includes("--release")) {',
      '  const n = (existsSync("counter") ? Number(readFileSync("counter", "utf8")) : 0) + 1;',
      '  writeFileSync("counter", String(n));',
      '  console.log(String(n).padStart(3, "0"));',
      '}',
    ].join('\n'));
    for (const script of ['merge-tracker', 'reconcile-pipeline', 'verify-pipeline']) writeFileSync(file(`${script}.mjs`), '');
    const read = (name) => existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '';
    const run = (args = [], { action = 'finish', direct = false } = {}) => {
      writeFileSync(file('run.sh'), `set -euo pipefail
claude() {
  local id num
  id=$(grep -oE 'Batch ID: [0-9]+' <<< "$*" | head -1 | grep -oE '[0-9]+')
  num=$(grep -oE 'Report number: [0-9]+' <<< "$*" | head -1 | grep -oE '[0-9]+')
  echo "$id $num" >> calls
  if [[ "${action}" == fail ]]; then echo 'Login expired'; return 1; fi
  # A small hold keeps a duplicate direct call overlapping this attempt.
  ${direct ? 'command sleep 0.1' : ':'}
  echo 'Fictional report' > "reports/$num-role.md"
  echo 'Fictional row' > "batch/tracker-additions/$id.tsv"
  printf '%s\\n' '\`\`\`json' '{"status":"completed","score":4.2,"error":null}' '\`\`\`'
}
curl() { return 1; }
sleep() { :; }
source batch/${direct ? 'direct.sh' : 'batch-runner.sh'} "$@"
`);
      // Source from its actual directory so BASH_SOURCE resolves the fixture.
      // For the claim race, defer only main(), retaining all production helpers.
      if (direct) {
        const runner = read('batch/batch-runner.sh').replace(/main "\$@"\s*$/, '');
        writeFileSync(file('batch/direct.sh'), runner + `
check_prerequisites
resolve_worker_model
acquire_lock
select_state_lock
init_state
OFFER_CLAIMS_FILE=$(mktemp "$BATCH_DIR/.batch-offer-claims.XXXXXX")
process_offer 1 https://example.com/job/1 test fixture &
a=$!
process_offer 1 https://example.com/job/1 test fixture &
b=$!
wait "$a"
wait "$b"
# A completed attempt cannot be replayed later in the same run either.
process_offer 1 https://example.com/job/1 test fixture
`);
      }
      return spawnSync(getBash(), ['run.sh', '--model', 'fixture', '--worker-timeout', '0', '--skip-pdf', ...args], {
        cwd: root, encoding: 'utf8', timeout: 30000, env: ownRootEnv({ CAREER_OPS_PROFILE: '', CAREER_OPS_BLOCKLIST: '', CAREER_OPS_BLACKLIST: '' }),
      });
    };
    check({ file, read, run, input: (rows) => writeFileSync(file('batch/batch-input.tsv'), `id\turl\tsource\tnotes\n${rows.join('\n')}\n`) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const parallel of [1, 2]) {
  test(`identical input IDs run once and retain completion at parallel=${parallel}`, () => fixture(({ input, run, read, file }) => {
    input([offer, offer]);
    const first = run(['--parallel', String(parallel)]);
    assert.equal(first.status, 0, describeSpawn(first));
    assert.equal(read('calls'), '1 001\n');
    assert.match(first.stdout, /Pending: 1 offers/);
    const state = read('batch/batch-state.tsv');
    assert.match(state, /\tcompleted\t[^\n]*\t001\t4.2\t/);
    assert.equal(read('reports/001-role.md'), 'Fictional report\n');
    assert.equal(read('batch/tracker-additions/1.tsv'), 'Fictional row\n');
    const second = run(['--parallel', String(parallel)]);
    assert.equal(second.status, 0, describeSpawn(second));
    assert.equal(read('calls'), '1 001\n', 'completed output is not replayed');
    assert.equal(read('batch/batch-state.tsv'), state);
    assert.ok(!existsSync(file('batch/logs/quarantine')));
    assert.ok(!readdirSync(file('batch')).some(name => name.startsWith('.batch-offer-claims.')));
  }));

  test(`retry and resume controls survive duplicate input at parallel=${parallel}`, () => fixture(({ input, run, read, file }) => {
    input([offer, offer]);
    for (const [status, retries, flags, expected] of [
      ['failed', 0, ['--retry-failed'], 1],
      ['failed', 2, ['--retry-failed'], 0],
      ['failed', 2, ['--retry-failed', '--max-retries', '3'], 1],
      ['paused_rate_limit', 1, [], 0],
      ['paused_rate_limit', 1, ['--resume-paused'], 1],
      ['processing', 0, [], 1],
    ]) {
      writeFileSync(file('batch/batch-state.tsv'), HEADER + `1\thttps://example.com/job/1\t${status}\t-\t-\t-\t-\t-\t${retries}\n`);
      writeFileSync(file('calls'), '');
      const result = run(['--parallel', String(parallel), ...flags]);
      assert.equal(result.status, 0, describeSpawn(result));
      assert.equal(read('calls').trim().split('\n').filter(Boolean).length, expected, `${status}: ${result.stdout}`);
      assert.match(read('batch/batch-state.tsv'), new RegExp(`\\t${expected ? 'completed' : status}\\t`));
    }
    // A failed attempt does not make the second input occurrence a free retry.
    writeFileSync(file('batch/batch-state.tsv'), HEADER);
    writeFileSync(file('calls'), '');
    const failure = run(['--parallel', String(parallel)], { action: 'fail' });
    assert.equal(failure.status, 0, describeSpawn(failure));
    assert.equal(read('calls').trim().split('\n').length, 1);
    assert.match(read('batch/batch-state.tsv'), /\tfailed\t[^\n]*\t1\n$/);
  }));
}

for (const conflicting of [
  '1\thttps://example.com/job/other\ttest\tfixture',
  '1\thttps://example.com/job/1\tother\tfixture',
  '1\thttps://example.com/job/1\ttest\tother notes',
]) {
  test(`conflicting duplicate record refuses the whole queue: ${conflicting}`, () => fixture(({ input, run, read, file }) => {
    input([offer, conflicting]);
    const state = HEADER + '1\thttps://example.com/job/1\tcompleted\t-\t-\t001\t4.2\t-\t0\n';
    writeFileSync(file('batch/batch-state.tsv'), state);
    writeFileSync(file('reports/001-role.md'), 'Existing completed report\n');
    for (const args of [['--parallel', '1'], ['--parallel', '2', '--limit', '1'], ['--dry-run', '--start-from', '2']]) {
      const result = run(args);
      assert.equal(result.status, 1, describeSpawn(result));
      assert.match(result.stderr, /conflicting duplicate input records for offer #1/);
      assert.equal(read('calls'), '');
      assert.equal(read('counter'), '');
      assert.equal(read('batch/batch-state.tsv'), state);
      assert.equal(read('reports/001-role.md'), 'Existing completed report\n');
    }
  }));
}

// Bounded acceptance executes production sections without runner startup,
// provider workers, report allocation or post-run Node integrations. It does
// not replace or certify the full-runner integrations above.
const production = readFileSync(join(ROOT, 'batch/batch-runner.sh'), 'utf8').replace(/\r\n/g, '\n');
function section(start, end) {
  const from = production.indexOf(start);
  const to = production.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `production section: ${start} -> ${end}`);
  return production.slice(from, to);
}
const claimHelpers = section('acquire_state_lock() {', '# Get status of an offer')
  + section('get_status() {', '# Whether waiting offer')
  + section('claim_offer_unlocked() {', '# Process a single offer');
const processOffer = section('process_offer() {', '# Called by the scheduler');
const pending = section('  # Build list of offers to process', '  if (( pending_count == 0 )); then');
const outcomes = section('note_offer_outcome() {', '# GitHub evidence freshness');
const mergeHold = section('unstarted_offer_holding_merge() {', '# Merge tracker additions into applications.md');
const scheduling = section('  # Process offers\n', '  exit 0\n}\n\nmain "$@"');

function bounded(check) {
  const root = mkdtempSync(join(tmpdir(), 'batch-bounded-'));
  const file = name => join(root, name);
  try {
    mkdirSync(file('tracker'));
    writeFileSync(file('state.tsv'), HEADER);
    writeFileSync(file('claims'), '');
    const read = name => existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '';
    const invoke = script => {
      writeFileSync(file('bounded.sh'), `set -euo pipefail
STATE_FILE=state.tsv
INPUT_FILE=input.tsv
OFFER_CLAIMS_FILE=claims
STATE_LOCK_DIR=state.lock
STATE_LOCK_PID_FILE=state.lock/pid
STATE_LOCK_FLOCK_FILE=state.flock
STATE_LOCK_FLOCK=0
STATE_LOCK_TIMEOUT_SECONDS=2
STATE_LOCK_STALE_AGE_SECONDS=15
PARALLEL=2
TRACKER_DIR=tracker
${claimHelpers}
${script}
`);
      return spawnSync(getBash(), ['bounded.sh'], {
        cwd: root, encoding: 'utf8', timeout: 10000, env: ownRootEnv(),
      });
    };
    check({ file, read, invoke });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const pendingDefaults = `START_FROM=0
SCOPE_COMPANY=
LIMIT=0
MAX_RETRIES=2
RESUME_PAUSED=false
RETRY_FAILED=false`;
const buildPending = `local input_rows
input_rows=$(unique_input_rows) || return 1
${pending}
printf 'IDS:%s\\n' "${'${pending_ids[*]}'}"`;

test('bounded production normalization and pending selection deduplicate before limits and resume filters', () => bounded(({ file, invoke }) => {
  writeFileSync(file('input.tsv'), `id\turl\tsource\tnotes\n${offer}\n${offer}\n2\thttps://example.com/job/2\ttest\tsecond\n`);
  const result = invoke(`${pendingDefaults}
select_pending() { ${buildPending}; }
select_pending
LIMIT=1
select_pending
LIMIT=0
START_FROM=2
select_pending
START_FROM=0
printf '1\\tu\\tpaused_rate_limit\\t-\\t-\\t-\\t-\\t-\\t1\\n2\\tu\\tfailed\\t-\\t-\\t-\\t-\\t-\\t2\\n' >> "$STATE_FILE"
select_pending
RESUME_PAUSED=true
select_pending
RESUME_PAUSED=false
RETRY_FAILED=true
MAX_RETRIES=3
select_pending`);
  assert.equal(result.status, 0, describeSpawn(result));
  assert.deepEqual(result.stdout.match(/^IDS:.*$/gm), ['IDS:1 2', 'IDS:1', 'IDS:2', 'IDS:', 'IDS:1', 'IDS:2']);
}));

test('bounded production normalization refuses URL source and notes conflicts beyond scope or limit', () => bounded(({ file, invoke }) => {
  for (const conflicting of [
    '2\thttps://example.com/other\ttest\tsecond',
    '2\thttps://example.com/job/2\tother\tsecond',
    '2\thttps://example.com/job/2\ttest\tother',
  ]) {
    writeFileSync(file('input.tsv'), `id\turl\tsource\tnotes\n${offer}\n2\thttps://example.com/job/2\ttest\tsecond\n${conflicting}\n`);
    const result = invoke(`${pendingDefaults}
LIMIT=1
START_FROM=3
SCOPE_COMPANY=fixture
node() { echo 1; }
select_pending() { ${buildPending}; }
select_pending`);
    assert.equal(result.status, 1, describeSpawn(result));
    assert.match(result.stderr, /conflicting duplicate input records for offer #2/);
    assert.doesNotMatch(result.stdout, /IDS:/, 'partial normalization must not reach pending selection');
  }
}));

test('bounded production state lock admits one claim', () => bounded(({ file, read, invoke }) => {
  writeFileSync(file('artifact'), 'completed report\n');
  const result = invoke(`
contend() {
  : > claims
  (rc=0; run_with_state_lock claim_offer_unlocked 1 || rc=$?; echo "$rc" > a) &
  a=$!
  (rc=0; run_with_state_lock claim_offer_unlocked 1 || rc=$?; echo "$rc" > b) &
  b=$!
  wait "$a"; wait "$b"
  printf 'RACE:'; cat a b
  [[ ! -d "$STATE_LOCK_DIR" ]]
}
contend
: > "$STATE_FILE"
select_state_lock
if [[ "$STATE_LOCK_FLOCK" == 1 ]]; then echo FLOCK; contend; fi`);
  assert.equal(result.status, 0, describeSpawn(result));
  const races = [...result.stdout.matchAll(/RACE:(\d)\n(\d)/g)];
  assert.ok(races.length >= 1);
  for (const race of races) assert.deepEqual(race.slice(1).sort(), ['0', '4']);
  assert.equal(read('artifact'), 'completed report\n');
  assert.ok(!existsSync(file('state.lock')));
}));

for (const status of ['processing', 'completed', 'skipped', 'needs_confirmation']) {
  test(`bounded production claim preserves next-run status ${status}`, () => bounded(({ file, read, invoke }) => {
    writeFileSync(file('artifact'), 'completed report\n');
    writeFileSync(file('state.tsv'), HEADER + `1\tu\t${status}\t-\t-\t001\t-\t-\t1\n`);
    const result = invoke(`
rc=0; run_with_state_lock claim_offer_unlocked 1 || rc=$?
printf 'CLAIM:%s\\n' "$rc"
[[ ! -d "$STATE_LOCK_DIR" ]]`);
    assert.equal(result.status, 0, describeSpawn(result));
    assert.match(result.stdout, new RegExp(`CLAIM:${status === 'processing' ? 0 : 4}`));
    assert.equal(read('claims'), status === 'processing' ? '1\n' : '');
    assert.equal(read('artifact'), 'completed report\n');
    assert.equal(read('state.tsv'), HEADER + `1\tu\t${status}\t-\t-\t001\t-\t-\t1\n`);
    assert.ok(!existsSync(file('state.lock')));
  }));
}

test('bounded production process_offer skips losing claims before downstream work and fails on lock acquisition', () => bounded(({ file, read, invoke }) => {
  writeFileSync(file('claims'), '1\n');
  writeFileSync(file('tracker/1.tsv'), 'completed row\n');
  const result = invoke(`${processOffer}
stop_offer() { return 1; }
taken_out() { echo taken_out >> downstream; return 1; }
quarantine_attempt_artifacts() { echo quarantine >> downstream; }
reserve_report_num_retrying() { echo reserve >> downstream; return 1; }
process_offer 1 https://example.com/job/1 test fixture
printf 'LOSER:%s\\n' "$?"
STATE_LOCK_DIR=missing-parent/lock
STATE_LOCK_PID_FILE="$STATE_LOCK_DIR/pid"
rc=0; process_offer 2 https://example.com/job/2 test fixture || rc=$?
printf 'FAILURE:%s\\n' "$rc"`);
  assert.equal(result.status, 0, describeSpawn(result));
  assert.match(result.stdout, /LOSER:0/);
  assert.match(result.stdout, /FAILURE:1/);
  assert.match(result.stderr, /Failed to create state lock directory/);
  assert.equal(read('downstream'), '');
  assert.equal(read('tracker/1.tsv'), 'completed row\n');
  assert.equal(read('claims'), '1\n');
}));

test('bounded production scheduler launches four unique offers and presents completed row to merge', () => bounded(({ file, read, invoke }) => {
  writeFileSync(file('input.tsv'), 'id\turl\tsource\tnotes\n' + [1, 2, 3, 4, 1].map(id => `${id}\thttps://example.com/job/${id}\ttest\tfixture\n`).join(''));
  const result = invoke(`${pendingDefaults}
${outcomes}
${mergeHold}
PARALLEL=1
CLI=fixture
LOGS_DIR=logs
PAUSE_FILE=pause
BATCH_PAUSED=false
FAILURE_STREAK_STOPPED=false
MERGE_HELD_BY=
WORKER_FAILURES_IN_A_ROW=0
WORKER_FAILURE_STREAK=3
STREAK_ORDER_NOTE=
process_offer() {
  echo "$1" >> calls
  WORKER_CLI_FAILED=true
  if [[ "$1" == 1 ]]; then
    WORKER_CLI_FAILED=false
    printf '1\\tu\\tcompleted\\t-\\t-\\t001\\t4.2\\t-\\t0\\n' >> "$STATE_FILE"
    echo finished > tracker/1.tsv
  fi
}
report_progress() { printf 'PROGRESS:%s/%s\\n' "$1" "$2"; }
merge_tracker() { printf 'MERGE:'; cat tracker/1.tsv; }
print_summary() { :; }
schedule() {
  ${buildPending}
  ${scheduling}
}
schedule`);
  assert.equal(result.status, 0, describeSpawn(result));
  assert.equal(read('calls'), '1\n2\n3\n4\n');
  assert.match(result.stdout, /PROGRESS:4\/4/);
  assert.doesNotMatch(result.stdout, /=== Stopped:|Results not merged yet/);
  assert.match(result.stdout, /MERGE:finished/);
  assert.match(read('state.tsv'), /1\tu\tcompleted\t/);
  assert.equal(read('tracker/1.tsv'), 'finished\n');
}));

test('overlapping direct calls claim an offer once before artifacts can be moved', () => fixture(({ input, run, read, file }) => {
  input([offer]);
  const result = run([], { direct: true });
  assert.equal(result.status, 0, describeSpawn(result));
  assert.equal(read('calls'), '1 001\n');
  assert.equal(read('reports/001-role.md'), 'Fictional report\n');
  assert.equal(read('batch/tracker-additions/1.tsv'), 'Fictional row\n');
  assert.ok(!existsSync(file('batch/logs/quarantine')));
}));
