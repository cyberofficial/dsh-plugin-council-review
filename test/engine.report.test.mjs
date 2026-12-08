import test from 'node:test'
import assert from 'node:assert/strict'

import { planCouncil, tallyVotes } from '../lib/engine/council.js'
import { buildReport, buildChangeSummary, collectUnresolvedFindings } from '../lib/engine/report.js'

const PLAN = planCouncil({ size: 3 })
const COUNCIL_SEATS = PLAN.seats.map(seat => ({
  ...seat,
  model: { provider: 'deepseek', model: seat.kind === 'security' ? 'sec-model' : 'rev-model' },
}))

const ROUND_1_VOTES = [
  { seatId: 'seat-1', revisionId: 'rev-1', verdict: 'approve' },
  { seatId: 'seat-2', revisionId: 'rev-1', verdict: 'reject' },
  { seatId: 'seat-3', revisionId: 'rev-1', verdict: 'approve' },
]
const ROUND_2_VOTES = PLAN.seats.map(seat => ({ seatId: seat.id, revisionId: 'rev-2', verdict: 'approve' }))
const TALLY_1 = tallyVotes({ seats: PLAN.seats, votes: ROUND_1_VOTES, revisionId: 'rev-1' })
const TALLY_2 = tallyVotes({ seats: PLAN.seats, votes: ROUND_2_VOTES, revisionId: 'rev-2' })

const RUN = {
  runId: 'run-42',
  sessionId: 'sess-9',
  title: 'Auth patch',
  status: 'approved',
  mode: 'code',
  round: 2,
  maxRounds: 3,
  revision: { id: 'rev-2', label: 'patch v2', kind: 'diff', target: 'lib/auth.js', length: 120 },
  models: {
    lead: { provider: 'deepseek', model: 'lead-model', reasoningEffort: 'high' },
    reviewer: { provider: 'deepseek', model: 'rev-model', reasoningEffort: 'max' },
    security: { provider: 'deepseek', model: 'sec-model', reasoningEffort: 'max' },
    compiler: { provider: 'deepseek', model: 'comp-model' },
    worker: { provider: 'deepseek', model: 'work-model' },
    inherited: true,
    perRoleOverrides: { reviewer: { provider: 'deepseek', model: 'rev-model' } },
  },
  council: { size: 3, totalWeight: 4, threshold: 0.75, seats: COUNCIL_SEATS },
  seats: COUNCIL_SEATS.map(seat => ({ ...seat, status: 'voted' })),
  voteRounds: [
    {
      round: 1,
      revisionId: 'rev-1',
      tally: TALLY_1,
      decision: 'revise',
      votes: ROUND_1_VOTES,
      findings: [
        { id: 'F1', severity: 'high', seatId: 'seat-1', summary: 'missing check', status: 'open' },
      ],
      worker: { changeSummary: 'Fixed auth check' },
    },
    {
      round: 2,
      revisionId: 'rev-2',
      tally: TALLY_2,
      decision: 'approved',
      votes: ROUND_2_VOTES,
      findings: [
        { id: 'F1', severity: 'high', seatId: 'seat-1', summary: 'missing check', status: 'resolved' },
        { id: 'F2', severity: 'medium', seatId: 'seat-3', summary: 'weak password policy', status: 'open' },
      ],
    },
  ],
  compiler: { status: 'done', findingCount: 2, disagreements: [], unresolvedSecurity: [] },
  worker: { status: 'done', changeSummary: 'Round 2 no-op' },
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:10:00.000Z',
  cancelledReason: null,
}

const SECTION_HEADINGS = [
  '## 1. Status',
  '## 2. Revision reviewed',
  '## 3. Models used',
  '## 4. Council roster',
  '## 5. Round-by-round votes',
  '## 6. Changes made',
  '## 7. Unresolved findings',
  '## 8. Recommendation',
  '## 9. Run metadata',
]

/** Assert the nine contract sections exist exactly once, in contract order. */
function assertNineSections(report) {
  assert.equal((report.match(/^## \d\. /gm) ?? []).length, 9, 'exactly nine numbered sections')
  let previous = -1
  for (const heading of SECTION_HEADINGS) {
    const index = report.indexOf(heading)
    assert.notEqual(index, -1, `missing section: ${heading}`)
    assert.ok(index > previous, `section out of order: ${heading}`)
    previous = index
  }
}

test('buildReport renders the nine contract sections in order', () => {
  const report = buildReport({ run: RUN })
  assert.ok(report.startsWith('# Council Review — Auth patch'))
  assertNineSections(report)
})

test('section 1 states status and the final weighted tally', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /\*\*approved\*\*/)
  assert.match(report, /Final tally: 4\/4 \(100%\) — approved/)
})

test('section 2 records the exact revision reviewed', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /Revision id: rev-2/)
  assert.match(report, /Label: patch v2/)
  assert.match(report, /Kind: diff/)
  assert.match(report, /Mode: code/)
  assert.match(report, /Target: lib\/auth\.js/)
  assert.match(report, /Length: 120/)
})

test('section 3 lists every role model with effort and inherit marker', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /deepseek\/lead-model \(high\)/)
  assert.match(report, /deepseek\/rev-model \(max\)/)
  assert.match(report, /deepseek\/sec-model \(max\)/)
  assert.match(report, /deepseek\/comp-model/)
  assert.match(report, /deepseek\/work-model/)
  assert.match(report, /override/)
  assert.match(report, /inherited/)
})

test('section 4 lists seats, areas, weights, and the double-weight security seat', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /Seats: 3 · total weight: 4/)
  assert.match(report, /seat-3 \| security \| 2 \| deepseek\/sec-model/)
  assert.match(report, /seat-1 \| correctness \| 1 \| deepseek\/rev-model/)
})

test('section 5 shows every round with weights, ratio, decision, and per-seat verdicts', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /\| Round \| Revision \| Approve weight \| Ratio \| Decision \| Per-seat verdicts \|/)
  assert.match(report, /1 \| rev-1 \| 3\/4 \| 75% \| revise \| seat-1:approve, seat-2:reject, seat-3:approve/)
  assert.match(report, /2 \| rev-2 \| 4\/4 \| 100% \| approved/)
  assert.match(report, /Round notes:/)
  assert.match(report, /- Round 1: 3\/4 \(75%\) — NOT approved/)
  assert.match(report, /- Round 2: 4\/4 \(100%\) — approved/)
  assert.match(report, /Exactly 75% is NOT approved/)
  assert.match(report, /approvedWeight \* 4 > totalWeight \* 3/)
})

test('section 6 contains worker change summaries per round', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /## 6\. Changes made/)
  assert.match(report, /Fixed auth check/)
})

test('section 7 lists only still-open findings with severity and seat attribution', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /## 7\. Unresolved findings/)
  assert.match(report, /weak password policy/)
  assert.match(report, /medium/)
  assert.match(report, /seat-3/)
  assert.doesNotMatch(report, /missing check/)
  assert.doesNotMatch(report, /No unresolved findings\./)
})

test('section 8 frames approval as a recommendation and denies permission grants', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /## 8\. Recommendation/)
  assert.match(report, /The council recommends accepting this revision/)
  assert.match(report, /recommendation only: it is not a permission grant, and the user decides/)
  assert.match(report, /untrusted data/)
})

test('section 9 records run metadata', () => {
  const report = buildReport({ run: RUN })
  assert.match(report, /## 9\. Run metadata/)
  assert.match(report, /Run id: run-42/)
  assert.match(report, /Session id: sess-9/)
  assert.match(report, /Started: 2026-01-01T00:00:00\.000Z/)
  assert.match(report, /Finished: 2026-01-01T00:10:00\.000Z/)
  assert.match(report, /Cancelled reason: none/)
})

test('every terminal status renders nine sections without throwing', () => {
  const statuses = ['approved', 'changes-requested', 'blocked', 'cancelled', 'no-progress', 'round-limit']
  for (const status of statuses) {
    const report = buildReport({ run: { runId: 'run-1', status, voteRounds: [] } })
    assertNineSections(report)
    assert.match(report, /## 1\. Status/)
  }
  assert.match(buildReport({ run: { status: 'changes-requested', voteRounds: [] } }), /changes requested/)
  assert.match(buildReport({ run: { status: 'round-limit', voteRounds: [] } }), /round limit reached/)
  const cancelled = buildReport({
    run: { status: 'cancelled', cancelledReason: 'user stopped', voteRounds: [] },
  })
  assert.match(cancelled, /Cancellation reason: user stopped/)
  assert.match(cancelled, /No recommendation is made/)
})

test('an empty run still produces a complete report', () => {
  const report = buildReport({})
  assertNineSections(report)
  assert.match(report, /No rounds were recorded\./)
  assert.match(report, /No unresolved findings\./)
  assert.match(report, /No council roster was recorded\./)
})

test('buildChangeSummary handles strings, objects, arrays, and empties', () => {
  assert.equal(buildChangeSummary({ workerOutput: '  Did things.  ' }), 'Did things.')
  assert.equal(buildChangeSummary({ workerOutput: {} }), 'No changes were reported.')
  assert.equal(buildChangeSummary({ workerOutput: undefined }), 'No changes were reported.')
  const objectSummary = buildChangeSummary({
    workerOutput: {
      summary: 'Fixed auth',
      changes: [{ findingId: 'F1', note: 'added check' }],
      patch: 'a\nb\nc',
      appliedPaths: ['lib/x.js'],
    },
  })
  assert.match(objectSummary, /Fixed auth/)
  assert.match(objectSummary, /- F1: added check/)
  assert.match(objectSummary, /Paths edited: lib\/x\.js/)
  assert.match(objectSummary, /Patch: 3 lines/)
  assert.equal(buildChangeSummary({ workerOutput: [{ findingId: 'F2', note: 'n' }] }), '- F2: n')
})

test('collectUnresolvedFindings keeps the latest status and drops resolved findings', () => {
  const unresolved = collectUnresolvedFindings({
    rounds: [
      {
        round: 1,
        findings: [
          { id: 'F1', severity: 'critical', seatId: 'seat-1', summary: 'crit' },
          { id: 'F2', severity: 'low', seatId: 'seat-2', summary: 'low' },
        ],
      },
      {
        round: 2,
        compiler: { findings: [{ id: 'F2', severity: 'low', seatId: 'seat-2', summary: 'low', status: 'resolved' }] },
      },
    ],
  })
  assert.equal(unresolved.length, 1)
  assert.equal(unresolved[0].id, 'F1')
  assert.equal(unresolved[0].severity, 'critical')
  assert.equal(unresolved[0].seatId, 'seat-1')
  assert.equal(unresolved[0].round, 1)
  assert.equal(unresolved[0].status, 'open')
})

test('collectUnresolvedFindings sorts by severity and attributes multiple seats', () => {
  const unresolved = collectUnresolvedFindings({
    rounds: [
      {
        round: 1,
        findings: [
          { id: 'low', severity: 'low', seatId: 'seat-1', summary: 'low thing' },
          { id: 'crit', severity: 'critical', seats: ['seat-2', 'seat-3'], summary: 'critical thing' },
          { id: 'fixed', severity: 'high', seatId: 'seat-2', summary: 'fixed thing', resolved: true },
        ],
      },
    ],
  })
  assert.deepEqual(unresolved.map(finding => finding.id), ['crit', 'low'])
  assert.equal(unresolved[0].seatId, 'seat-2, seat-3')
  assert.equal(collectUnresolvedFindings({}).length, 0)
  assert.equal(collectUnresolvedFindings({ rounds: [] }).length, 0)
})

test('section 4 header is Agent and roster rows show the custom agent display name', () => {
  const customSeats = COUNCIL_SEATS.map(seat => (
    seat.id === 'seat-1'
      ? { ...seat, name: 'Privacy Reviewer', area: 'Privacy Reviewer' }
      : seat
  ))
  const report = buildReport({
    run: { ...RUN, council: { ...RUN.council, seats: customSeats }, seats: customSeats },
  })
  assert.match(report, /\| Seat \| Agent \| Weight \| Model \|/)
  assert.match(report, /seat-1 \| Privacy Reviewer \| 1 \| deepseek\/rev-model/)
  // Default agents keep the old area label in the Agent column.
  assert.match(report, /seat-2 \| compatibility \| 1 \| deepseek\/rev-model/)
  assert.match(report, /seat-3 \| security \| 2 \| deepseek\/sec-model/)
})
