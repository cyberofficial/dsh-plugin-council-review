import test from 'node:test'
import assert from 'node:assert/strict'

import {
  REGULAR_WEIGHT,
  SECURITY_WEIGHT_KEY,
  APPROVAL_THRESHOLD,
  REVIEW_AREAS,
  planCouncil,
  validateVote,
  tallyVotes,
  assertLock,
  explainTally,
  roundProgress,
} from '../lib/engine/council.js'

const seatsOf = plan => plan.seats.map(seat => ({ seatId: seat.id, weight: seat.weight }))

test('constants expose the fixed product rule inputs', () => {
  assert.equal(REGULAR_WEIGHT, 1)
  assert.equal(SECURITY_WEIGHT_KEY, 2)
  assert.equal(APPROVAL_THRESHOLD, 0.75)
  assert.ok(REVIEW_AREAS.includes('security'))
  assert.ok(REVIEW_AREAS.length >= 8)
})

test('planCouncil default size 3 is odd, exactly one security seat at weight 2, total weight 4', () => {
  const plan = planCouncil({})
  assert.equal(plan.size, 3)
  assert.equal(plan.totalWeight, 4)
  assert.equal(plan.seats.length, 3)
  assert.equal(plan.securitySeatId, 'seat-3')
  assert.deepEqual(plan.seats.map(seat => seat.id), ['seat-1', 'seat-2', 'seat-3'])
  assert.deepEqual(plan.seats.map(seat => seat.weight), [1, 1, 2])
  assert.deepEqual(plan.seats.map(seat => seat.kind), ['regular', 'regular', 'security'])
  const securitySeats = plan.seats.filter(seat => seat.kind === 'security')
  assert.equal(securitySeats.length, 1)
  assert.equal(securitySeats[0].role, 'security')
  assert.equal(securitySeats[0].area, 'security')
  for (const seat of plan.seats) {
    assert.equal(typeof seat.brief, 'string')
    assert.ok(seat.brief.length > 0)
    assert.equal(seat.index, Number(seat.id.split('-')[1]))
  }
  assert.equal(plan.seats[0].role, plan.seats[0].area)
})

test('planCouncil size 0 resolves to minSeats and even explicit sizes are made odd', () => {
  assert.equal(planCouncil({ size: 0 }).size, 3)
  assert.equal(planCouncil({ size: 4 }).size, 3)
  assert.equal(planCouncil({ size: 6 }).size, 5)
  const custom = planCouncil({ minSeats: 5, maxSeats: 9, size: 0 })
  assert.equal(custom.size, 5)
  assert.equal(custom.totalWeight, 6)
  assert.ok(custom.size % 2 === 1)
})

test('planCouncil honours bounds: min/max and invalid shapes throw RangeError', () => {
  const big = planCouncil({ size: 7 })
  assert.equal(big.size, 7)
  assert.equal(big.totalWeight, 8)
  assert.equal(big.securitySeatId, 'seat-7')
  assert.throws(() => planCouncil({ size: 9 }), /E_COUNCIL_SIZE_RANGE/)
  assert.throws(() => planCouncil({ size: 1 }), /E_COUNCIL_SIZE_RANGE/)
  assert.throws(() => planCouncil({ minSeats: 4 }), /E_MIN_SEATS/)
  assert.throws(() => planCouncil({ minSeats: 5, maxSeats: 3 }), /E_MAX_SEATS/)
  assert.throws(() => planCouncil({ size: 3, securityWeight: 1 }), /E_SECURITY_WEIGHT/)
  assert.throws(() => planCouncil({ size: '3' }), /E_COUNCIL_SIZE/)
  assert.throws(() => planCouncil({ size: 3, maxSeats: 2 }), /E_MAX_SEATS/)
})

test('planCouncil uses caller areas for regular seats but keeps the security seat', () => {
  const plan = planCouncil({ size: 3, areas: ['performance', 'tests'] })
  assert.equal(plan.seats[0].area, 'performance')
  assert.equal(plan.seats[1].area, 'tests')
  assert.equal(plan.seats[2].area, 'security')
  const securityOnly = planCouncil({ size: 3, areas: ['security'] })
  assert.notEqual(securityOnly.seats[0].area, 'security')
  assert.equal(securityOnly.seats[2].area, 'security')
})

test('validateVote accepts only a well-formed single verdict', () => {
  assert.deepEqual(validateVote({ seatId: 'seat-1', revisionId: 'rev-1', verdict: 'approve' }), { ok: true, verdict: 'approve' })
  assert.deepEqual(validateVote({ seatId: ' seat-1 ', revisionId: ' rev-1 ', verdict: ' REJECT ' }), { ok: true, verdict: 'reject' })
  assert.deepEqual(validateVote(null), { ok: false, reason: 'BAD_VOTE' })
  assert.deepEqual(validateVote({ revisionId: 'rev-1', verdict: 'approve' }), { ok: false, reason: 'MISSING_SEAT_ID' })
  assert.deepEqual(validateVote({ seatId: 'seat-1', verdict: 'approve' }), { ok: false, reason: 'MISSING_REVISION_ID' })
  assert.deepEqual(validateVote({ seatId: 'seat-1', revisionId: 'rev-1', verdict: 42 }), { ok: false, reason: 'UNKNOWN_VERDICT' })
  assert.deepEqual(validateVote({ seatId: 'seat-1', revisionId: 'rev-1', verdict: 'maybe' }), { ok: false, reason: 'UNKNOWN_VERDICT' })
  assert.deepEqual(validateVote({ seatId: 'seat-1', revisionId: 'rev-1', verdict: 'approve', findings: {} }), { ok: false, reason: 'BAD_FINDINGS' })
  assert.equal(validateVote({ seatId: 'seat-1', revisionId: 'rev-1', verdict: 'approve', findings: [] }).ok, true)
})

test('3-seat council: approve weight 3 of total 4 fails; 4 passes', () => {
  const plan = planCouncil({ size: 3 })
  const rejected = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-1',
    votes: [
      { seatId: 'seat-1', revisionId: 'rev-1', verdict: 'approve' },
      { seatId: 'seat-2', revisionId: 'rev-1', verdict: 'reject' },
      { seatId: 'seat-3', revisionId: 'rev-1', verdict: 'approve' },
    ],
  })
  assert.equal(rejected.totalWeight, 4)
  assert.equal(rejected.approvedWeight, 3)
  assert.equal(rejected.rejectedWeight, 1)
  assert.equal(rejected.approvedWeightShare, 0.75)
  assert.equal(rejected.threshold, 0.75)
  assert.equal(rejected.approved, false, 'exactly 75% must NOT approve')

  const passed = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-1',
    votes: plan.seats.map(seat => ({ seatId: seat.id, revisionId: 'rev-1', verdict: 'approve' })),
  })
  assert.equal(passed.approvedWeight, 4)
  assert.equal(passed.approvedWeightShare, 1)
  assert.equal(passed.approved, true)
})

test('exactly 75% never approves across council sizes (7 seats, total weight 8)', () => {
  const plan = planCouncil({ size: 7 })
  assert.equal(plan.totalWeight, 8)
  const regularSeats = plan.seats.filter(seat => seat.kind === 'regular')
  const sixOfEight = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-9',
    votes: regularSeats.map(seat => ({ seatId: seat.id, revisionId: 'rev-9', verdict: 'approve' })),
  })
  assert.equal(sixOfEight.approvedWeight, 6)
  assert.equal(sixOfEight.approvedWeightShare, 0.75)
  assert.equal(sixOfEight.approved, false)
  const sevenOfEight = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-9',
    votes: plan.seats
      .filter(seat => seat.kind === 'security' || regularSeats.slice(0, 5).some(regular => regular.id === seat.id))
      .map(seat => ({ seatId: seat.id, revisionId: 'rev-9', verdict: 'approve' })),
  })
  assert.equal(sevenOfEight.approvedWeight, 7)
  assert.equal(sevenOfEight.approved, true)
})

test('security seat carries double weight; missing reviewer keeps its weight in the denominator', () => {
  const plan = planCouncil({ size: 5 })
  assert.equal(plan.totalWeight, 6)
  const securityOnly = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-1',
    votes: [{ seatId: plan.securitySeatId, revisionId: 'rev-1', verdict: 'approve' }],
  })
  assert.equal(securityOnly.approvedWeight, 2)
  assert.equal(securityOnly.approvedWeightShare, 2 / 6)
  assert.equal(securityOnly.approved, false)

  const oneMissing = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-1',
    votes: [
      { seatId: 'seat-1', revisionId: 'rev-1', verdict: 'approve' },
      { seatId: 'seat-2', revisionId: 'rev-1', verdict: 'reject' },
      { seatId: 'seat-3', revisionId: 'rev-1', verdict: 'approve' },
      { seatId: 'seat-5', revisionId: 'rev-1', verdict: 'approve' },
    ],
  })
  assert.equal(oneMissing.totalWeight, 6, 'missing seat keeps its assigned weight')
  assert.equal(oneMissing.approvedWeight, 4)
  assert.equal(oneMissing.rejectedWeight, 1)
  assert.equal(oneMissing.missingWeight, 1)
  assert.equal(oneMissing.approved, false)
  const missingSeat = oneMissing.seats.find(seat => seat.seatId === 'seat-4')
  assert.deepEqual(missingSeat, { seatId: 'seat-4', weight: 1, verdict: 'missing', valid: false })
  assert.equal(oneMissing.approvedWeight + oneMissing.rejectedWeight + oneMissing.invalidWeight + oneMissing.missingWeight, oneMissing.totalWeight)
})

test('invalid, stale, duplicate, and unknown-seat votes are ignored but tracked', () => {
  const plan = planCouncil({ size: 3 })
  const seats = seatsOf(plan)
  const tally = tallyVotes({
    seats,
    revisionId: 'rev-2',
    votes: [
      { seatId: 'seat-1', revisionId: 'rev-2', verdict: 'maybe' },
      { seatId: 'seat-1', revisionId: 'rev-2', verdict: 'approve' },
      { seatId: 'seat-1', revisionId: 'rev-2', verdict: 'approve' },
      { seatId: 'seat-2', revisionId: 'rev-1', verdict: 'approve' },
      { seatId: 'seat-3', revisionId: 'rev-2', verdict: 'approve' },
      { seatId: 'seat-9', revisionId: 'rev-2', verdict: 'approve' },
    ],
  })
  assert.equal(tally.revisionId, 'rev-2')
  assert.equal(tally.totalWeight, 4)
  assert.equal(tally.approvedWeight, 3)
  assert.equal(tally.missingWeight, 1, 'stale vote leaves its seat missing')
  assert.equal(tally.approvedWeightShare, 0.75)
  assert.equal(tally.invalidVoteCount, 2, 'invalid verdict + unknown seat')
  assert.equal(tally.duplicateVoteCount, 1, 'second accepted vote for seat-1')
  assert.equal(tally.approved, false)
  assert.deepEqual(tally.seats.find(seat => seat.seatId === 'seat-2'), {
    seatId: 'seat-2', weight: 1, verdict: 'missing', valid: false,
  })
})

test('a stale vote counts as a duplicate only when it repeats an accepted vote', () => {
  const plan = planCouncil({ size: 3 })
  const staleOnly = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-9',
    votes: [
      { seatId: 'seat-1', revisionId: 'rev-8', verdict: 'approve' },
      { seatId: 'seat-2', revisionId: 'rev-9', verdict: 'reject' },
    ],
  })
  assert.equal(staleOnly.approvedWeight, 0)
  assert.equal(staleOnly.rejectedWeight, 1)
  assert.equal(staleOnly.duplicateVoteCount, 0)
  const staleDuplicate = tallyVotes({
    seats: plan.seats,
    revisionId: 'rev-9',
    votes: [
      { seatId: 'seat-1', revisionId: 'rev-9', verdict: 'approve' },
      { seatId: 'seat-1', revisionId: 'rev-8', verdict: 'approve' },
    ],
  })
  assert.equal(staleDuplicate.approvedWeight, 1)
  assert.equal(staleDuplicate.duplicateVoteCount, 1)
})

test('assertLock implements exactly approvedWeight*4 > totalWeight*3', () => {
  assert.equal(assertLock({ approvedWeight: 3, totalWeight: 4 }), false)
  assert.equal(assertLock({ approvedWeight: 4, totalWeight: 4 }), true)
  assert.equal(assertLock({ approvedWeight: 6, totalWeight: 8 }), false)
  assert.equal(assertLock({ approvedWeight: 7, totalWeight: 8 }), true)
  assert.equal(assertLock({ approvedWeight: 0, totalWeight: 0 }), false)
  assert.throws(() => assertLock({ approvedWeight: '3', totalWeight: 4 }), TypeError)
})

test('explainTally reports the 75% boundary as NOT approved', () => {
  const borderline = explainTally({ approvedWeight: 3, totalWeight: 4 })
  assert.match(borderline, /3\/4 \(75%\)/)
  assert.match(borderline, /NOT approved/)
  assert.match(borderline, /more than 75%/)
  assert.match(explainTally({ approvedWeight: 4, totalWeight: 4 }), /approved/)
  assert.doesNotMatch(explainTally({ approvedWeight: 4, totalWeight: 4 }), /NOT approved/)
})

test('roundProgress distinguishes new revision, identical revision, and no-change summary', () => {
  assert.deepEqual(
    roundProgress({ previousRevision: { id: 'rev-1' }, nextRevision: { id: 'rev-2' } }),
    { progressed: true, reason: 'new-revision' },
  )
  assert.deepEqual(
    roundProgress({ previousRevision: { id: 'rev-2' }, nextRevision: { id: 'rev-2' } }),
    { progressed: false, reason: 'identical-revision' },
  )
  assert.deepEqual(
    roundProgress({
      previousRevision: { id: 'rev-1', summary: 'same content' },
      nextRevision: { id: 'rev-2', summary: 'same content' },
    }),
    { progressed: false, reason: 'no-change-summary' },
  )
  assert.deepEqual(
    roundProgress({
      previousRevision: { id: 'rev-1' },
      nextRevision: { id: 'rev-2' },
      previousVerdicts: [{ seatId: 'seat-1', verdict: 'reject' }],
      nextVerdicts: [{ seatId: 'seat-1', verdict: 'reject' }],
    }),
    { progressed: false, reason: 'no-change-summary' },
  )
  assert.deepEqual(
    roundProgress({
      previousRevision: { id: 'rev-1' },
      nextRevision: { id: 'rev-2' },
      previousVerdicts: [{ seatId: 'seat-1', verdict: 'reject' }],
      nextVerdicts: [{ seatId: 'seat-1', verdict: 'approve' }],
    }),
    { progressed: true, reason: 'new-revision' },
  )
  assert.deepEqual(roundProgress({}), { progressed: false, reason: 'identical-revision' })
})

test('tallyVotes requires a revision id', () => {
  assert.throws(() => tallyVotes({ seats: [], votes: [] }), TypeError)
})


test('disabling the security seat keeps an odd all-weight-1 council (no 50/50 tie)', () => {
  const plan = planCouncil({ size: 3, minSeats: 3, maxSeats: 7, securitySeatRequired: false })
  assert.equal(plan.size, 3)
  assert.equal(plan.seats.length, 3)
  assert.equal(plan.securitySeatId, undefined)
  assert.ok(plan.seats.every(seat => seat.kind === 'regular' && seat.weight === 1))
  assert.ok(plan.seats.every(seat => seat.area !== 'security'), 'no seat is labelled security when disabled')
  assert.equal(plan.totalWeight, 3, 'an odd council has odd total weight')
  assert.equal(plan.totalWeight % 2, 1, 'odd denominator prevents a 50/50 tie')

  // 2 of 3 approvals is 8 > 9? no; 3 of 3 is 12 > 9, yes.
  const votes = verdicts => plan.seats.map((seat, index) => ({ seatId: seat.id, revisionId: 'rev-1', verdict: verdicts[index] }))
  const two = tallyVotes({ seats: plan.seats, votes: votes(['approve', 'approve', 'reject']), revisionId: 'rev-1' })
  assert.equal(two.approved, false)
  assert.equal(two.approvedWeight, 2)
  assert.equal(two.totalWeight, 3)
  const three = tallyVotes({ seats: plan.seats, votes: votes(['approve', 'approve', 'approve']), revisionId: 'rev-1' })
  assert.equal(three.approved, true)
  assert.equal(three.approvedWeight, 3)

  const five = planCouncil({ size: 5, minSeats: 3, maxSeats: 7, securitySeatRequired: false })
  assert.equal(five.seats.length, 5)
  assert.equal(five.totalWeight, 5)
  assert.equal(five.securitySeatId, undefined)
})
