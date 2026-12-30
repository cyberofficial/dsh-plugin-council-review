/**
 * Council Review orchestrator tests (mock activations only, temp DSH home).
 * Covers: two-round flow, compiler evidence/attribution preservation, revision
 * change + fresh votes, cancellation mid-round, round exhaustion, no-progress,
 * failed reviewer weight, duplicate/stale vote admission, model capture freeze,
 * persistence/reload, the read-only patch default, the live seat/desk session
 * records the Council Room opens while a child is still working, and the
 * transient shared-pool capacity rejection (wait for a slot, honour
 * cancellation, bounded fallback).
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  AUTO_ROUNDS, CAPACITY_RETRY_POLICY, LEAD_OUTPUT_SCHEMA, MAX_ROUNDS, SEAT_SESSION_MODE, VOTE_OUTPUT_SCHEMA,
  acceptVote, buildVote, readPlanRounds, resolveRunOptions, runCouncil,
} from '../lib/host/run.js'
import {
  finalizeInterruptedRuns, newRunId, putLiveRun, readRun, runFile, writeRun,
} from '../lib/host/run-store.js'
import { defaultSettings } from '../lib/host/settings-store.js'
import { buildReport } from '../lib/engine/report.js'

/** A promise a test releases by hand, so a child stays live while it is observed. */
function gate() {
  let release
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** Poll a predicate on the event loop until it yields a truthy value. */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== undefined && value !== null && value !== false) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for the live run state')
    await new Promise((resolve) => { setTimeout(resolve, 2) })
  }
}

/** Capacity-shaped rejection matching the harness `SubagentError`. */
function capacityError(label) {
  const error = new Error(`subagent limit reached (active child limit: 8); wait for an existing child to finish (${label})`)
  error.name = 'SubagentError'
  error.code = 'ACTIVATION_LIMIT_REACHED'
  return error
}

/** Run `body` with shrunk capacity-retry timings, restoring the policy after. */
async function withFastCapacityPolicy(timings, body) {
  const saved = { ...CAPACITY_RETRY_POLICY }
  Object.assign(CAPACITY_RETRY_POLICY, timings)
  try {
    return await body()
  } finally {
    Object.assign(CAPACITY_RETRY_POLICY, saved)
  }
}

/** Parse the deterministic activation label. */
function parseLabel(label) {
  const match = /^council-review (\S+) r(\d+) (lead|reviewer|security|compiler|worker)(?: (\S+))?$/.exec(String(label))
  if (match === null) return undefined
  return { runId: match[1], round: Number(match[2]), role: match[3], seatId: match[4] }
}

/** Build a stub Context with scripted activations. */
function makeCtx({ outputs, sessionRoutes = null, startError = null, startFailure = null, onStart = null, rootOf = null } = {}) {
  const calls = []
  const attempts = []
  const created = []
  const disposals = []
  let counter = 0
  const ctx = {
    sessionRoutes,
    llm: {
      listProviders: () => [{ id: 'prov', name: 'Provider' }],
      listModels: async () => [
        { id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'off', name: 'Off' }] } },
        { id: 'm2', name: 'Model Two', reasoning: { efforts: [] } },
      ],
    },
    subagents: {
      ...rootOf === null ? {} : { rootOf },
      async startActivation(request) {
        attempts.push(request)
        if (startFailure !== null) {
          const failure = startFailure(request)
          if (failure !== undefined) throw failure
        }
        if (startError !== null && startError(request) === true) {
          throw new Error(`activation refused for ${request.label}`)
        }
        counter += 1
        const childId = `child-${counter}`
        created.push(childId)
        const call = { ...request, childId, index: counter }
        calls.push(call)
        if (onStart !== null) onStart(call)
        const script = outputs(call)
        const payload = {
          output: [{ type: 'text', text: script?.text ?? '' }],
          structured: script?.structured,
          stopReason: script?.stopReason ?? 'completed',
        }
        const result = script?.pending === true
          ? new Promise(() => {})
          : script?.defer !== undefined
            ? Promise.resolve(script.defer).then(() => payload)
            : Promise.resolve(payload)
        return {
          childId,
          name: request.label,
          result,
          async dispose() {
            disposals.push(childId)
          },
        }
      },
    },
    get(serviceName) {
      if (serviceName === 'subagentModelSelection') {
        return { allowedRoutes: () => sessionRoutes }
      }
      return ctx[serviceName]
    },
  }
  return { ctx, calls, attempts, created, disposals }
}

/** Fake calling agent with an active route. */
function fakeAgent() {
  return {
    session: { id: 'sess-1' },
    options: { provider: 'prov', model: 'm1', reasoningEffort: 'off' },
  }
}

/** Fresh isolated DSH home per test. */
async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'council-run-'))
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) }
}

/** Seat verdict for a deterministic two-round script. */
function voteFor({ round, seatId }) {
  if (round >= 2) return { verdict: 'approve', findings: [] }
  if (seatId === 'seat-2') return { verdict: 'approve', findings: [] }
  return {
    verdict: 'reject',
    findings: [{
      id: 'F1',
      severity: 'high',
      location: 'lib/limiter.js:10',
      condition: 'no key',
      impact: 'unbounded retries',
      evidence: 'EVIDENCE-42',
      suggestedChange: 'add limiter',
    }],
  }
}

/** Two-round script: round 1 revise, compiler brief, worker revision, round 2 approve. */
function twoRoundOutputs(call) {
  const parsed = parseLabel(call.label)
  if (parsed === undefined) return { text: '' }
  if (parsed.role === 'lead') return { structured: { council_size: 3, focus: 'rate limiting' } }
  if (parsed.role === 'reviewer' || parsed.role === 'security') {
    const vote = voteFor(parsed)
    return { structured: { ...vote, summary: `seat ${parsed.seatId} round ${parsed.round}` } }
  }
  if (parsed.role === 'compiler') return { structured: { brief: `BRIEF r${parsed.round} keeps [seat-1] EVIDENCE-42`, disagreements: ['seat-1 vs seat-2'], unresolvedSecurity: ['rate-limit bypass'] } }
  if (parsed.role === 'worker') return { structured: { changeSummary: `round ${parsed.round} changes`, patch: `--- a/limiter.js\n+++ b/limiter.js\n+limit()` } }
  return { text: '' }
}

test('two-round run: revise → compiler brief → worker revision → approve', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls, created, disposals } = makeCtx({ outputs: twoRoundOutputs })
    const settings = { ...defaultSettings(), maxRounds: 3, concurrency: 2 }
    const agent = fakeAgent()
    const result = await runCouncil({
      ctx,
      agent,
      args: { proposal: 'add request rate limiting', outcome: 'no brute force', mode: 'auto' },
      config: { home, settings },
    })

    // Terminal status + round bookkeeping.
    assert.equal(result.status, 'approved')
    assert.equal(result.rounds, 2)
    assert.match(result.summary, /Council approved/)
    assert.equal(result.run.voteRounds.length, 2)

    // Round 1 asked for a revision; round 2 voted on the NEW revision id.
    assert.equal(result.run.voteRounds[0].revisionId, 'rev-1')
    assert.equal(result.run.voteRounds[0].decision, 'revise')
    assert.equal(result.run.voteRounds[1].revisionId, 'rev-2')
    assert.equal(result.run.voteRounds[1].decision, 'approved')
    assert.notEqual(result.run.voteRounds[0].revisionId, result.run.voteRounds[1].revisionId)

    // Compiler preserved evidence + reviewer attribution; worker saw the brief.
    const compilerCall = calls.find(call => parseLabel(call.label)?.role === 'compiler')
    assert.ok(compilerCall !== undefined, 'compiler was activated')
    const compilerPrompt = compilerCall.prompt[0].text
    assert.match(compilerPrompt, /EVIDENCE-42/)
    assert.match(compilerPrompt, /seat-1/)
    const workerCall = calls.find(call => parseLabel(call.label)?.role === 'worker')
    assert.match(workerCall.prompt[0].text, /BRIEF r1 keeps/)
    assert.equal(result.run.compiler.status, 'done')
    assert.ok(result.run.compiler.unresolvedSecurity.includes('rate-limit bypass'))

    // Round 2 reviewers received the revised revision id.
    const round2Reviewers = calls.filter((call) => {
      const parsed = parseLabel(call.label)
      return parsed?.round === 2 && (parsed.role === 'reviewer' || parsed.role === 'security')
    })
    assert.equal(round2Reviewers.length, 3)
    for (const call of round2Reviewers) assert.match(call.prompt[0].text, /rev-2/)

    // Seat identity is stable; each seat gained one session per round.
    assert.equal(result.run.council.size, 3)
    assert.deepEqual(result.run.seats.map(seat => seat.seatId), ['seat-1', 'seat-2', 'seat-3'])
    for (const seat of result.run.seats) {
      assert.equal(seat.sessions.length, 2)
      assert.equal(seat.sessions[0].mode, SEAT_SESSION_MODE)
      assert.equal(SEAT_SESSION_MODE, 'continuable')
      assert.equal(seat.sessions[0].parentSessionId, 'sess-1')
      assert.equal(seat.sessions[1].revisionId, 'rev-2')
    }
    assert.equal(result.run.worker.status, 'done')
    assert.match(result.run.worker.patch, /\+limit\(\)/)

    // Run state invariants.
    assert.equal(result.run.models.inherited, true)
    assert.equal(result.run.models.reviewer.provider, 'prov')
    const seqs = result.run.timeline.map(event => event.seq)
    assert.deepEqual(seqs, [...seqs].sort((left, right) => left - right))
    assert.equal(new Set(seqs).size, seqs.length)
    assert.match(result.report, /## 5\. Round-by-round votes/)
    assert.match(result.report, /## 7\. Unresolved findings/)

    // No activation leaks.
    assert.deepEqual([...disposals].sort(), [...created].sort())

    // Persisted run reloads from disk.
    const persisted = JSON.parse(await readFile(join(home, 'council-review', 'runs', `${result.runId}.json`), 'utf8'))
    assert.equal(persisted.status, 'approved')
    assert.equal(persisted.runId, result.runId)
    assert.equal(persisted.voteRounds.length, 2)
    assert.equal(persisted.seats[0].sessions.length, 2)
    assert.equal(persisted.report, result.report)
    assert.equal(persisted.timeline.length, result.run.timeline.length)
  } finally {
    await cleanup()
  }
})

test('a live seat session appears while the child works and is closed in place', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const seatGate = gate()
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed?.role === 'reviewer' || parsed?.role === 'security') {
          const vote = { verdict: 'approve', findings: [] }
          // Hold seat-1's round-1 child open so the live record is observable.
          if (parsed.round === 1 && parsed.seatId === 'seat-1') {
            return { structured: vote, defer: seatGate.promise }
          }
          return { structured: vote }
        }
        return twoRoundOutputs(call)
      },
    })
    let runRef
    const pending = runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 1, concurrency: 3 } },
      onStarted: ({ run }) => { runRef = run },
    })
    // The record must exist BEFORE the activation settles, for the seat that is
    // still working (the fast seats close theirs in the same tick).
    const live = await waitFor(() => runRef?.seats
      ?.find(seat => seat.seatId === 'seat-1')
      ?.sessions.find(session => session.live === true))
    assert.equal(typeof live.childSessionId, 'string')
    assert.equal(live.childSessionId.startsWith('child-'), true)
    assert.equal(live.endedAt, null)
    assert.equal(live.status, 'running')
    assert.equal(live.live, true)
    assert.equal(live.available, true)
    assert.equal(live.mode, SEAT_SESSION_MODE)
    assert.equal(live.parentSessionId, 'sess-1')
    assert.equal(live.round, 1)
    assert.equal(live.revisionId, 'rev-1')

    const owningSeat = runRef.seats.find(seat => seat.sessions.includes(live))
    assert.equal(owningSeat.seatId, 'seat-1')
    seatGate.release()
    const result = await pending
    assert.equal(result.status, 'approved')

    // The SAME record object is closed: one record per attempt, never a duplicate.
    const sameChild = owningSeat.sessions.filter(session => session.childSessionId === live.childSessionId)
    assert.equal(sameChild.length, 1)
    assert.equal(sameChild[0], live)
    assert.equal(live.live, false)
    assert.equal(live.status, 'done')
    assert.equal(live.stopReason, 'completed')
    assert.equal(typeof live.endedAt, 'string')
    // No seat keeps a phantom live record once the run is terminal.
    for (const seat of result.run.seats) {
      for (const session of seat.sessions) {
        assert.notEqual(session.live, true)
        assert.equal(typeof session.endedAt, 'string')
      }
    }
  } finally {
    await cleanup()
  }
})

test('compiler and worker desks are running and live while their child works', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const compilerGate = gate()
    const workerGate = gate()
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role === 'reviewer' || parsed.role === 'security') {
          return {
            structured: parsed.round >= 2
              ? { verdict: 'approve', findings: [] }
              : { verdict: 'reject', findings: [{ id: 'F1', severity: 'low', impact: 'x', evidence: 'e' }] },
          }
        }
        if (parsed.role === 'compiler') {
          return { structured: { brief: `brief r${parsed.round}` }, defer: compilerGate.promise }
        }
        if (parsed.role === 'worker') {
          return { structured: { changeSummary: `change r${parsed.round}` }, defer: workerGate.promise }
        }
        return { text: '' }
      },
    })
    let runRef
    const pending = runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 2, concurrency: 3 } },
      onStarted: ({ run }) => { runRef = run },
    })

    const compilerLive = await waitFor(() => runRef?.compiler?.sessions?.find(session => session.live === true))
    assert.equal(runRef.status, 'compiling')
    assert.equal(runRef.compiler.status, 'running')
    assert.equal(compilerLive.endedAt, null)
    assert.equal(compilerLive.live, true)
    assert.equal(compilerLive.available, true)
    assert.equal(compilerLive.round, 1)
    compilerGate.release()

    const workerLive = await waitFor(() => runRef?.worker?.sessions?.find(session => session.live === true))
    assert.equal(runRef.status, 'revising')
    assert.equal(runRef.worker.status, 'running')
    assert.equal(workerLive.endedAt, null)
    assert.equal(workerLive.live, true)
    assert.equal(workerLive.available, true)
    assert.equal(workerLive.round, 1)
    workerGate.release()

    const result = await pending
    assert.equal(result.status, 'approved')
    assert.equal(result.run.compiler.status, 'done')
    assert.equal(result.run.worker.status, 'done')
    for (const desk of [result.run.compiler, result.run.worker]) {
      assert.equal(desk.sessions.length, 1, 'the finished attempt replaces the live placeholder')
      for (const session of desk.sessions) {
        assert.notEqual(session.live, true)
        assert.equal(session.available, true)
        assert.equal(typeof session.endedAt, 'string')
      }
    }
  } finally {
    await cleanup()
  }
})

test('a fallback retry keeps both attempt records and closes the latest one', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role === 'reviewer' || parsed.role === 'security') {
          const route = `${call.agentOptions.provider}/${call.agentOptions.model}`
          return route === 'prov/m2'
            ? { structured: { verdict: 'approve', findings: [] } }
            : { stopReason: 'error', text: 'provider exploded' }
        }
        if (parsed.role === 'compiler') return { structured: { brief: 'brief' } }
        return { structured: { changeSummary: 'changes' } }
      },
    })
    const settings = {
      ...defaultSettings(),
      maxRounds: 1,
      concurrency: 1,
      // The session route policy must also allow the fallback model.
      extraAllowedRoutes: [
        { provider: 'prov', model: 'm1' },
        { provider: 'prov', model: 'm2' },
      ],
      fallback: {
        ...defaultSettings().fallback,
        enabled: true,
        routes: [{ provider: 'prov', model: 'm2' }],
        delayMs: 0,
      },
    }
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings },
    })
    assert.equal(result.status, 'approved')
    const seatOne = result.run.seats[0]
    assert.equal(seatOne.sessions.length, 2, 'primary failure + fallback retry')
    const [primary, retry] = seatOne.sessions
    assert.equal(primary.route.model, 'm1')
    assert.equal(primary.stopReason, 'error')
    assert.equal(primary.live, false)
    assert.equal(typeof primary.endedAt, 'string')
    assert.equal(retry.route.model, 'm2')
    assert.equal(retry.stopReason, 'completed')
    assert.equal(retry.live, false)
    assert.equal(typeof retry.endedAt, 'string')
    assert.notEqual(primary.childSessionId, retry.childSessionId)
    for (const seat of result.run.seats) {
      for (const session of seat.sessions) assert.notEqual(session.live, true)
    }
  } finally {
    await cleanup()
  }
})

test('finalizeInterruptedRuns closes live seat and desk records on a cancelled run', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const runId = newRunId()
    const startedAt = new Date().toISOString()
    const liveRecord = (childSessionId) => ({
      round: 1,
      revisionId: 'rev-1',
      childSessionId,
      parentSessionId: 'sess-1',
      mode: SEAT_SESSION_MODE,
      startedAt,
      endedAt: null,
      live: true,
      status: 'running',
      available: true,
    })
    const interrupted = {
      runId,
      sessionId: 'sess-1',
      title: 'interrupted run',
      status: 'reviewing',
      round: 1,
      maxRounds: 2,
      createdAt: startedAt,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      council: { size: 3, totalWeight: 4, threshold: 0.75, seats: [] },
      seats: [{ seatId: 'seat-1', sessions: [liveRecord('child-1')] }],
      compiler: { status: 'running', sessions: [liveRecord('child-2')] },
      worker: { status: 'running', sessions: [liveRecord('child-3')] },
      voteRounds: [],
      timeline: [],
      seq: 3,
      report: '',
    }
    await writeRun(interrupted, { home })
    const finalized = await finalizeInterruptedRuns({ home })
    assert.equal(finalized, 1)
    const persisted = JSON.parse(await readFile(runFile(runId, home), 'utf8'))
    assert.equal(persisted.status, 'cancelled')
    const records = [
      ...persisted.seats.flatMap(seat => seat.sessions),
      ...persisted.compiler.sessions,
      ...persisted.worker.sessions,
    ]
    assert.equal(records.length, 3)
    for (const record of records) {
      assert.equal(record.live, false)
      assert.equal(record.status, 'done')
      assert.equal(record.endedAt, persisted.finishedAt)
      assert.equal(record.stopReason, 'aborted')
    }
  } finally {
    await cleanup()
  }
})

test('cancellation mid-round disposes every activation and still returns a cancelled report', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const controller = new AbortController()
    const { ctx, created, disposals } = makeCtx({
      onStart(call) {
        // Abort the run while the second seat is being started (mid-round).
        if (call.index === 2) controller.abort('user cancelled the run')
      },
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed?.role === 'reviewer' || parsed?.role === 'security') return { structured: { verdict: 'approve' } }
        return twoRoundOutputs(call)
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o' },
      config: { home, settings: { ...defaultSettings(), concurrency: 2 } },
      signal: controller.signal,
    })
    assert.equal(result.status, 'cancelled')
    assert.match(result.run.cancelledReason, /cancelled/i)
    assert.equal(result.run.finishedAt !== null, true)
    assert.match(result.report, /cancelled/i)
    assert.equal(created.length > 0, true)
    assert.deepEqual([...disposals].sort(), [...created].sort())
    // A cancelled run never leaves a phantom live seat behind.
    const sessions = result.run.seats.flatMap(seat => seat.sessions)
    assert.equal(sessions.some(session => session.live === true), false)
    for (const session of sessions) {
      assert.equal(typeof session.endedAt, 'string')
      assert.equal(session.available, true)
    }
    const persisted = JSON.parse(await readFile(join(home, 'council-review', 'runs', `${result.runId}.json`), 'utf8'))
    assert.equal(persisted.status, 'cancelled')
    for (const seat of persisted.seats) {
      for (const session of seat.sessions) assert.notEqual(session.live, true)
    }
  } finally {
    await cleanup()
  }
})

test('round exhaustion ends with round-limit', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role === 'lead') return { structured: { council_size: 3 } }
        if (parsed.role === 'reviewer' || parsed.role === 'security') {
          return { structured: { verdict: 'reject', findings: [{ id: 'F', severity: 'low', impact: 'x', evidence: 'e' }] } }
        }
        if (parsed.role === 'compiler') return { structured: { brief: `brief r${parsed.round}` } }
        return { structured: { changeSummary: `round ${parsed.round} change` } }
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o' },
      config: { home, settings: { ...defaultSettings(), maxRounds: 2 } },
    })
    assert.equal(result.status, 'round-limit')
    assert.equal(result.rounds, 2)
    assert.equal(result.run.voteRounds.length, 2)
    for (const round of result.run.voteRounds) assert.equal(round.decision, 'revise')
    assert.match(result.report, /round-limit|round limit/i)
  } finally {
    await cleanup()
  }
})

test('identical revision summaries stop the run with no-progress', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role === 'lead') return { structured: { council_size: 3 } }
        if (parsed.role === 'reviewer' || parsed.role === 'security') {
          return { structured: { verdict: 'reject', findings: [] } }
        }
        if (parsed.role === 'compiler') return { structured: { brief: 'same brief' } }
        return { structured: { changeSummary: 'no real change' } }
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o' },
      config: { home, settings: { ...defaultSettings(), maxRounds: 3, noProgressRounds: 1 } },
    })
    assert.equal(result.status, 'no-progress')
    assert.equal(result.rounds, 2)
    assert.match(result.run.timeline.map(event => event.phase).join(','), /no-progress/)
  } finally {
    await cleanup()
  }
})

test('a failed reviewer keeps its seat weight in the denominator', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, attempts } = makeCtx({
      startError(request) {
        return parseLabel(request.label)?.seatId === 'seat-2'
      },
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role === 'lead') return { structured: { council_size: 3 } }
        if (parsed.role === 'reviewer' || parsed.role === 'security') {
          return { structured: { verdict: 'approve', findings: [] } }
        }
        if (parsed.role === 'compiler') return { structured: { brief: 'brief' } }
        return { structured: { changeSummary: 'changes' } }
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o' },
      config: { home, settings: { ...defaultSettings(), maxRounds: 1 } },
    })
    const tally = result.run.voteRounds[0].tally
    assert.equal(result.status, 'round-limit')
    assert.equal(tally.totalWeight, 4)
    assert.equal(tally.missingWeight, 1)
    assert.equal(tally.approvedWeight, 3)
    assert.equal(tally.approved, false, '3/4 = exactly 75% must NOT approve')
    const failedSeat = result.run.seats.find(seat => seat.seatId === 'seat-2')
    assert.equal(failedSeat.status, 'failed')
    assert.ok(typeof failedSeat.failedReason === 'string' && failedSeat.failedReason.length > 0)
    // A genuine failure is terminal: it is not retried like a full shared pool.
    assert.equal(attempts.filter(request => parseLabel(request.label)?.seatId === 'seat-2').length, 1)
  } finally {
    await cleanup()
  }
})

test('a capacity-rejected start waits for a free subagent slot instead of failing the seat', async () => {
  const { home, cleanup } = await makeHome()
  try {
    await withFastCapacityPolicy({ initialDelayMs: 5, maxDelayMs: 10, budgetMs: 500 }, async () => {
      let refusals = 0
      const { ctx } = makeCtx({
        startFailure(request) {
          if (parseLabel(request.label)?.seatId === 'seat-2' && refusals < 2) {
            refusals += 1
            return capacityError(request.label)
          }
          return undefined
        },
        outputs(call) {
          const parsed = parseLabel(call.label)
          if (parsed === undefined) return { text: '' }
          if (parsed.role === 'lead') return { structured: { council_size: 3 } }
          if (parsed.role === 'reviewer' || parsed.role === 'security') {
            return { structured: { verdict: 'approve', findings: [] } }
          }
          if (parsed.role === 'compiler') return { structured: { brief: 'brief' } }
          return { structured: { changeSummary: 'changes' } }
        },
      })
      const result = await runCouncil({
        ctx,
        agent: fakeAgent(),
        args: { proposal: 'p', outcome: 'o' },
        config: { home, settings: { ...defaultSettings(), maxRounds: 1 } },
      })

      // The rejected seat still ran, voted, and the run reached its verdict.
      assert.equal(result.status, 'approved')
      assert.equal(result.run.seats.every(seat => seat.status === 'voted'), true)
      const seat2 = result.run.seats.find(seat => seat.seatId === 'seat-2')
      assert.equal(seat2.sessions.length, 1)
      assert.equal(seat2.failedReason, undefined)
      assert.equal(refusals, 2, 'the seat was retried until a slot freed')
      const waitEvent = result.run.timeline.find(event => event.phase === 'capacity-wait')
      assert.ok(waitEvent !== undefined, 'the room can see the wait')
      assert.equal(waitEvent.seatId, 'seat-2')
      assert.equal(result.run.voteRounds[0].tally.missingWeight, 0)
    })
  } finally {
    await cleanup()
  }
})

test('a seat that stays capacity-blocked fails with the wait reason after the retry budget', async () => {
  const { home, cleanup } = await makeHome()
  try {
    await withFastCapacityPolicy({ initialDelayMs: 5, maxDelayMs: 10, budgetMs: 20 }, async () => {
      let attemptsSeat2 = 0
      const { ctx } = makeCtx({
        startFailure(request) {
          if (parseLabel(request.label)?.seatId !== 'seat-2') return undefined
          attemptsSeat2 += 1
          return capacityError(request.label)
        },
        outputs(call) {
          const parsed = parseLabel(call.label)
          if (parsed === undefined) return { text: '' }
          if (parsed.role === 'lead') return { structured: { council_size: 3 } }
          if (parsed.role === 'reviewer' || parsed.role === 'security') {
            return { structured: { verdict: 'approve', findings: [] } }
          }
          if (parsed.role === 'compiler') return { structured: { brief: 'brief' } }
          return { structured: { changeSummary: 'changes' } }
        },
      })
      const result = await runCouncil({
        ctx,
        agent: fakeAgent(),
        args: { proposal: 'p', outcome: 'o' },
        config: { home, settings: { ...defaultSettings(), maxRounds: 1 } },
      })

      // The stuck seat is reported, keeps its weight, and the run still finishes.
      assert.equal(result.status, 'round-limit')
      assert.ok(attemptsSeat2 > 1, 'the start was retried before giving up')
      const seat2 = result.run.seats.find(seat => seat.seatId === 'seat-2')
      assert.equal(seat2.status, 'failed')
      assert.match(seat2.failedReason, /no subagent slot became free within \d+s/)
      assert.match(seat2.failedReason, /subagent limit reached/)
      assert.equal(result.run.voteRounds[0].tally.missingWeight, 1)
    })
  } finally {
    await cleanup()
  }
})

test('cancelling during a capacity wait cancels the run instead of failing the seat', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const controller = new AbortController()
    await withFastCapacityPolicy({ initialDelayMs: 20, maxDelayMs: 20, budgetMs: 5_000 }, async () => {
      let refusals = 0
      const { ctx } = makeCtx({
        startFailure(request) {
          if (parseLabel(request.label)?.seatId !== 'seat-2') return undefined
          refusals += 1
          if (refusals === 1) {
            // Abort once the seat is already waiting between retries.
            setTimeout(() => controller.abort('user cancelled while waiting for a slot'), 0)
          }
          return capacityError(request.label)
        },
        outputs(call) {
          const parsed = parseLabel(call.label)
          if (parsed === undefined) return { text: '' }
          if (parsed.role === 'lead') return { structured: { council_size: 3 } }
          if (parsed.role === 'reviewer' || parsed.role === 'security') {
            return { structured: { verdict: 'approve', findings: [] } }
          }
          if (parsed.role === 'compiler') return { structured: { brief: 'brief' } }
          return { structured: { changeSummary: 'changes' } }
        },
      })
      const result = await runCouncil({
        ctx,
        agent: fakeAgent(),
        args: { proposal: 'p', outcome: 'o' },
        config: { home, settings: { ...defaultSettings(), maxRounds: 1 } },
        signal: controller.signal,
      })
      assert.equal(result.status, 'cancelled')
      assert.match(result.run.cancelledReason, /abort|cancel/i)
      const seat2 = result.run.seats.find(seat => seat.seatId === 'seat-2')
      assert.notEqual(seat2.status, 'failed')
    })
  } finally {
    await cleanup()
  }
})

test('duplicate and stale votes are ignored; unknown seats are rejected', () => {
  const votes = []
  const seatIds = ['seat-1', 'seat-2', 'seat-3']
  const first = { seatId: 'seat-1', revisionId: 'rev-1', verdict: 'approve' }
  assert.deepEqual(acceptVote({ votes, vote: first, revisionId: 'rev-1', seatIds }), { accepted: true })
  assert.deepEqual(
    acceptVote({ votes, vote: { ...first }, revisionId: 'rev-1', seatIds }),
    { accepted: false, reason: 'duplicate' },
  )
  assert.deepEqual(
    acceptVote({ votes, vote: { seatId: 'seat-2', revisionId: 'rev-0', verdict: 'approve' }, revisionId: 'rev-1', seatIds }),
    { accepted: false, reason: 'stale' },
  )
  assert.deepEqual(
    acceptVote({ votes, vote: { seatId: 'seat-9', revisionId: 'rev-1', verdict: 'approve' }, revisionId: 'rev-1', seatIds }),
    { accepted: false, reason: 'unknown-seat' },
  )
  assert.equal(votes.length, 1)
})

test('models are captured once: a parent route change mid-run does not change run models', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const agent = fakeAgent()
    let mutated = false
    const { ctx, calls } = makeCtx({
      onStart() {
        if (!mutated) {
          mutated = true
          agent.options.model = 'm2'
          agent.options.provider = 'prov'
        }
      },
      outputs: twoRoundOutputs,
    })
    const result = await runCouncil({
      ctx,
      agent,
      args: { proposal: 'p', outcome: 'o' },
      config: { home, settings: { ...defaultSettings(), maxRounds: 1 } },
    })
    assert.equal(result.run.models.reviewer.model, 'm1')
    for (const call of calls) assert.equal(call.agentOptions.model, 'm1')
  } finally {
    await cleanup()
  }
})

test('read-only default: code review requests a patch and never applies edits', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx } = makeCtx({ outputs: twoRoundOutputs })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', mode: 'code', diff: '--- a\n+++ b' },
      config: { home, settings: { ...defaultSettings(), maxRounds: 2 } },
    })
    assert.equal(result.run.mode, 'code')
    assert.equal(result.run.codeMode, 'patch')
    assert.equal(result.run.authorizedPaths.length, 0)
    assert.equal(result.run.revision.id, 'rev-2')
    assert.equal(result.run.revision.target, 'patch')
    assert.match(result.run.worker.patch, /\+limit\(\)/)
  } finally {
    await cleanup()
  }
})


test('apply mode blocks worker changes outside authorized_paths before accepting the revision', async () => {
  const { home, cleanup } = await makeHome()
  try {
    // twoRoundOutputs' worker reports only limiter.js; only src/allowed.js is authorized.
    const { ctx, calls } = makeCtx({ outputs: twoRoundOutputs })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: {
        proposal: 'p', outcome: 'o', mode: 'auto', diff: '--- a\n+++ b',
        directory: home, authorized_paths: ['src/allowed.js'],
      },
      config: { home, settings: { ...defaultSettings(), codeReviewDefault: 'apply', maxRounds: 2 } },
    })
    assert.equal(result.status, 'blocked')
    assert.match(result.run.blockedReason, /authorized_paths/)
    assert.match(result.run.blockedReason, /limiter\.js/)
    assert.equal(result.run.authorization.enforced, true)
    assert.equal(result.run.authorization.blocked, true)
    assert.equal(result.run.worker.status, 'blocked')
    assert.equal(result.run.authorization.observed, false, 'sandbox/git-unavailable falls back to declared set')
    assert.match(result.report, /Apply-mode authorization[^\n]*blocked/)
    assert.match(result.report, /Blocked reason[^\n]*authorized_paths/)
    assert.match(result.summary, /authorized_paths/)
    assert.equal(result.rounds, 1, 'the unauthorized revision must never be accepted')
    assert.equal(calls.filter(call => parseLabel(call.label)?.round === 2).length, 0, 'no second-round activation')
  } finally {
    await cleanup()
  }
})

test('apply mode accepts a worker change inside authorized_paths', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const outputs = (call) => {
      const parsed = parseLabel(call.label)
      if (parsed?.role === 'worker') {
        return {
          structured: {
            changeSummary: 'round changes',
            patch: '--- a/src/allowed.js\n+++ b/src/allowed.js\n+limit()',
          },
        }
      }
      return twoRoundOutputs(call)
    }
    const { ctx } = makeCtx({ outputs })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: {
        proposal: 'p', outcome: 'o', mode: 'auto', diff: '--- a\n+++ b',
        directory: home, authorized_paths: ['src/**'],
      },
      config: { home, settings: { ...defaultSettings(), codeReviewDefault: 'apply', maxRounds: 2 } },
    })
    assert.equal(result.status, 'approved')
    assert.equal(result.run.authorization.enforced, true)
    assert.equal(result.run.authorization.blocked, false)
    assert.ok(result.run.authorization.allowed.includes('src/allowed.js'))
  } finally {
    await cleanup()
  }
})

test('apply mode rejects escaping authorized_paths before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({ outputs: twoRoundOutputs })
    await assert.rejects(
      runCouncil({
        ctx,
        agent: fakeAgent(),
        args: {
          proposal: 'p', outcome: 'o', mode: 'auto', diff: '--- a\n+++ b',
          directory: home, authorized_paths: ['../outside.js'],
        },
        config: { home, settings: { ...defaultSettings(), codeReviewDefault: 'apply', maxRounds: 2 } },
      }),
      /invalid authorized_paths.*must not contain/u,
    )
    assert.equal(calls.length, 0, 'no child may activate with an escaping authorized_paths pattern')
  } finally {
    await cleanup()
  }
})

/** Reviewer/security script: approve every seat on every route. */
function approveAllOutputs(call) {
  const parsed = parseLabel(call.label)
  if (parsed === undefined) return { text: '' }
  if (parsed.role === 'reviewer' || parsed.role === 'security') {
    return { structured: { verdict: 'approve', findings: [] } }
  }
  return { structured: { changeSummary: 'changes' } }
}

/** Activation route used, as `provider/model`. */
function routeOf(call) {
  const options = call.agentOptions ?? {}
  return `${options.provider}/${options.model}`
}

test('a custom seat agent model reaches attempt 0; other seats keep the reviewer route', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const agents = defaultSettings().agents
    agents.custom = [{
      id: 'perf-review',
      name: 'Perf Reviewer',
      brief: 'hot paths and quadratic loops',
      model: { provider: 'prov', model: 'm2' },
      enabled: true,
    }]
    const settings = { ...defaultSettings(), maxRounds: 1, concurrency: 3, agents }
    const { ctx, calls } = makeCtx({ outputs: approveAllOutputs })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: {
        proposal: 'p',
        outcome: 'o',
        council_size: 3,
        agents: ['correctness', 'perf-review'],
      },
      config: { home, settings },
    })
    assert.equal(result.status, 'approved')

    // Selection order is respected: seat-1 correctness, seat-2 the custom agent.
    assert.deepEqual(result.run.seats.map(seat => seat.agentId), ['correctness', 'perf-review', undefined])
    const reviewers = calls.filter(call => parseLabel(call.label)?.role === 'reviewer')
    const bySeat = seatId => reviewers.filter(call => parseLabel(call.label)?.seatId === seatId).map(routeOf)
    assert.deepEqual(bySeat('seat-1'), ['prov/m1'], 'a default agent inherits the reviewer route')
    assert.deepEqual(bySeat('seat-2'), ['prov/m2'], 'a custom agent starts its own model at attempt 0')
    // The security seat is fixed: it never inherits an agent route.
    assert.deepEqual(calls.filter(call => parseLabel(call.label)?.role === 'security').map(routeOf), ['prov/m1'])

    // Seat display and the models payload expose the agent route.
    assert.equal(result.run.seats[1].name, 'Perf Reviewer')
    assert.equal(result.run.seats[1].model.model, 'm2')
    assert.equal(result.run.models.agents['perf-review'].model, 'm2')
    assert.equal(result.run.models.agents['perf-review'].display, 'prov/m2')
    assert.equal(result.run.models.agents['perf-review'].inherited, false)
    assert.equal(result.run.models.reviewer.model, 'm1')
    // The prompt carries the seat agent name for {{agentName}}.
    assert.match(bySeat('seat-2').length === 1 ? reviewers.find(call => parseLabel(call.label)?.seatId === 'seat-2').prompt[0].text : '', /Perf Reviewer/)
    assert.match(result.report, /Perf Reviewer/)
  } finally {
    await cleanup()
  }
})

test('an agent seat falls back to the configured route; the switch records the agent route', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const base = defaultSettings()
    const agents = base.agents
    agents.custom = [{
      id: 'perf-review',
      name: 'Perf Reviewer',
      brief: 'hot paths',
      model: { provider: 'prov', model: 'm2' },
      enabled: true,
    }]
    const settings = {
      ...base,
      maxRounds: 1,
      concurrency: 1,
      agents,
      // The reviewer route (m1) is the fallback for the agent seat. It equals the
      // reviewer primary, so the host must keep the configured ladder independent
      // of the role chain or the agent seat would have nothing to fall back to.
      fallback: { ...base.fallback, enabled: true, routes: [{ provider: 'prov', model: 'm1' }], delayMs: 0 },
    }
    const { ctx, calls } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role === 'reviewer' || parsed.role === 'security') {
          return routeOf(call) === 'prov/m2'
            ? { stopReason: 'error', text: 'agent provider exploded' }
            : { structured: { verdict: 'approve', findings: [] } }
        }
        return { structured: { changeSummary: 'changes' } }
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings },
    })
    assert.equal(result.status, 'approved')

    // The custom agent is first in the roster, so it owns seat-1.
    assert.equal(result.run.seats[0].agentId, 'perf-review')
    const seatOne = calls.filter(call => parseLabel(call.label)?.seatId === 'seat-1').map(routeOf)
    assert.deepEqual(seatOne, ['prov/m2', 'prov/m1'], 'agent route first, then the configured fallback')
    const switchRecord = result.run.fallbacks[0]
    assert.ok(switchRecord !== undefined, 'the retry must be recorded as a fallback switch')
    assert.equal(switchRecord.seatId, 'seat-1')
    assert.equal(`${switchRecord.from.provider}/${switchRecord.from.model}`, 'prov/m2')
    assert.equal(`${switchRecord.to.provider}/${switchRecord.to.model}`, 'prov/m1')
    const sessions = result.run.seats[0].sessions
    assert.equal(sessions.length, 2)
    assert.equal(sessions[0].route.model, 'm2')
    assert.equal(sessions[0].stopReason, 'error')
    assert.equal(sessions[1].route.model, 'm1')
    assert.equal(sessions[1].stopReason, 'completed')
  } finally {
    await cleanup()
  }
})

/** Every round rejects: the run can only end at the round limit. */
function rejectEveryRound(call) {
  const parsed = parseLabel(call.label)
  if (parsed === undefined) return { text: '' }
  if (parsed.role === 'reviewer' || parsed.role === 'security') {
    return { structured: { verdict: 'reject', findings: [{ id: 'F1', severity: 'low', impact: 'x', evidence: 'e' }] } }
  }
  if (parsed.role === 'compiler') return { structured: { brief: `brief r${parsed.round}` } }
  return { structured: { changeSummary: `round ${parsed.round} change` } }
}

/** Round 1 rejects, later rounds approve; worker text differs per round. */
function reviseOnceOutputs(call) {
  const parsed = parseLabel(call.label)
  if (parsed === undefined) return { text: '' }
  if (parsed.role === 'reviewer' || parsed.role === 'security') {
    return parsed.round >= 2
      ? { structured: { verdict: 'approve', findings: [] } }
      : { structured: { verdict: 'reject', findings: [{ id: 'F1', severity: 'low', impact: 'x', evidence: 'e' }] } }
  }
  if (parsed.role === 'compiler') return { structured: { brief: `brief r${parsed.round}` } }
  if (parsed.role === 'worker') return { structured: { changeSummary: `round ${parsed.round} change` } }
  return { text: '' }
}

test('readPlanRounds prefers payload rounds, clamps, and falls back by mode', () => {
  assert.equal(AUTO_ROUNDS, 0)
  assert.equal(MAX_ROUNDS, 10)
  const proposal = { mode: 'proposal' }
  assert.deepEqual(readPlanRounds({ structured: { rounds: 2 }, text: '', run: proposal }), {
    rounds: 2, reason: null, source: 'rounds',
  })
  assert.deepEqual(readPlanRounds({ structured: { maxRounds: 4 }, text: '', run: proposal }), {
    rounds: 4, reason: null, source: 'maxRounds',
  })
  // payload.rounds wins over payload.maxRounds and over the free text.
  assert.equal(readPlanRounds({ structured: { rounds: 2, maxRounds: 5 }, text: 'rounds: 7', run: proposal }).rounds, 2)
  // Trunc and clamp to 1..MAX_ROUNDS.
  assert.equal(readPlanRounds({ structured: { rounds: 99 }, text: '', run: proposal }).rounds, MAX_ROUNDS)
  assert.equal(readPlanRounds({ structured: { rounds: 0 }, text: '', run: proposal }).rounds, 1)
  assert.equal(readPlanRounds({ structured: { rounds: -4 }, text: '', run: proposal }).rounds, 1)
  // A text mention is the last usable source.
  const textOnly = readPlanRounds({ structured: null, text: 'I choose rounds: 2 for this one', run: proposal })
  assert.equal(textOnly.rounds, 2)
  assert.equal(textOnly.source, 'text')
  // The reason is optional and truncated to 280 characters.
  const longReason = { rounds: 2, roundsReason: 'x'.repeat(300) }
  assert.equal(readPlanRounds({ structured: longReason, text: '', run: proposal }).reason.length, 280)
  // Missing or malformed values fall back deterministically by mode.
  assert.deepEqual(readPlanRounds({ structured: {}, text: 'no decision', run: proposal }), {
    rounds: 1, reason: null, source: 'fallback',
  })
  assert.deepEqual(readPlanRounds({ structured: { rounds: 'lots' }, text: '', run: proposal }), {
    rounds: 1, reason: null, source: 'fallback',
  })
  assert.deepEqual(readPlanRounds({ structured: {}, text: '', run: { mode: 'code' } }), {
    rounds: 3, reason: null, source: 'fallback',
  })
  // resolveRunOptions: 0 is the auto sentinel and the range is 0..10.
  const settings = defaultSettings()
  assert.equal(resolveRunOptions({
    args: { proposal: 'p', outcome: 'o', rounds: 0 }, settings,
  }).maxRounds, AUTO_ROUNDS)
  assert.throws(() => resolveRunOptions({
    args: { proposal: 'p', outcome: 'o', rounds: 11 }, settings,
  }), /rounds must be an integer between 0 and 10 \(0 = auto\)/)
})

test('lead output schema accepts the full plan and structured plan details reach the room', async () => {
  const { home, cleanup } = await makeHome()
  try {
    // Every field in the lead prompt's JSON block must be a schema property, or a
    // structured_output call following the prompt would be rejected.
    for (const key of [
      'revisionId', 'council_size', 'focus', 'areas', 'rounds', 'roundsReason',
      'goal', 'scope', 'dependencies', 'outOfScope',
    ]) {
      assert.ok(Object.hasOwn(LEAD_OUTPUT_SCHEMA.properties, key), `LEAD_OUTPUT_SCHEMA must allow "${key}"`)
    }
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed?.role === 'lead') {
          return {
            structured: {
              revisionId: 'rev-1',
              council_size: 3,
              focus: 'correctness',
              areas: ['correctness', 'tests', 'security'],
              rounds: 1,
              roundsReason: 'review-only',
              goal: 'ship it',
              scope: 'check rev-1 only',
              dependencies: [],
              outOfScope: ['no repo edits'],
            },
          }
        }
        return rejectEveryRound(call)
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3, rounds: 0 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 0 } },
    })
    assert.equal(result.run.plan.goal, 'ship it')
    assert.equal(result.run.plan.councilSize, 3)
    assert.match(result.run.plan.details, /"scope": "check rev-1 only"/)
    assert.match(result.run.plan.details, /"outOfScope": \[/)
    assert.doesNotMatch(result.run.plan.details, /Goal: o/)
    assert.match(result.run.plan.details, /Rounds: 1 \(auto - lead decided\)/)
    assert.equal(result.run.roundsDecision.source, 'lead')
    assert.equal(result.run.roundsDecision.rounds, 1)
  } finally {
    await cleanup()
  }
})

test('auto rounds: leadPlanning local still runs the lead child; rounds 1 is a single review', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed?.role === 'lead') {
          return { structured: { council_size: 3, rounds: 1, roundsReason: 'review-only' } }
        }
        return rejectEveryRound(call)
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3, rounds: 0 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 0 } },
    })

    assert.equal(result.status, 'round-limit')
    assert.equal(result.rounds, 1)
    assert.equal(result.run.maxRounds, 1, 'the lead decision replaces the auto sentinel')
    assert.equal(result.run.roundsAuto, true)
    assert.equal(result.run.voteRounds.length, 1)

    assert.equal(result.run.roundsDecision.source, 'lead')
    assert.equal(result.run.roundsDecision.rounds, 1)
    assert.equal(result.run.roundsDecision.reason, 'review-only')
    assert.equal(typeof result.run.roundsDecision.decidedAt, 'string')
    const roundsEvent = result.run.timeline.find(event => event.phase === 'rounds-decided')
    assert.ok(roundsEvent !== undefined, 'the room gets a rounds-decided event')
    assert.equal(roundsEvent.rounds, 1)
    assert.match(roundsEvent.message, /lead chose 1 round\(s\) \(auto\)/)

    assert.equal(result.run.plan.rounds, 1)
    assert.equal(result.run.plan.roundsAuto, true)
    assert.equal(result.run.plan.roundsReason, 'review-only')
    assert.match(result.run.plan.details, /Rounds: 1 \(auto - lead decided\)/)
    assert.match(result.report, /auto: lead chose 1/)

    // Auto rounds always consult the lead child, even with local lead planning.
    assert.equal(calls.filter(call => parseLabel(call.label)?.role === 'lead').length, 1)
    assert.equal(calls.some(call => parseLabel(call.label)?.role === 'compiler'), false)
    assert.equal(calls.some(call => parseLabel(call.label)?.role === 'worker'), false)
  } finally {
    await cleanup()
  }
})

test('auto rounds: a lead decision of 2 produces exactly two vote rounds', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed?.role === 'lead') return { structured: { council_size: 3, rounds: 2 } }
        return reviseOnceOutputs(call)
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 0 } },
    })
    assert.equal(result.status, 'approved')
    assert.equal(result.rounds, 2)
    assert.equal(result.run.maxRounds, 2)
    assert.equal(result.run.voteRounds.length, 2)
    assert.equal(result.run.voteRounds[0].decision, 'revise')
    assert.equal(result.run.voteRounds[1].decision, 'approved')
    assert.equal(result.run.roundsDecision.source, 'lead')
    assert.equal(result.run.roundsDecision.reason, null)
    assert.equal(calls.filter(call => parseLabel(call.label)?.role === 'lead').length, 1)
  } finally {
    await cleanup()
  }
})

test('auto rounds: missing or malformed lead rounds fall back to 1 for a proposal', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const decisions = [
      { council_size: 3 },
      { council_size: 3, rounds: 'lots' },
    ]
    let decisionIndex = 0
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed?.role === 'lead') return { structured: decisions[decisionIndex++] }
        return rejectEveryRound(call)
      },
    })
    for (let attempt = 0; attempt < decisions.length; attempt += 1) {
      const result = await runCouncil({
        ctx,
        agent: fakeAgent(),
        args: { proposal: 'p', outcome: 'o', council_size: 3, rounds: 0 },
        config: { home, settings: { ...defaultSettings(), maxRounds: 0 } },
      })
      assert.equal(result.status, 'round-limit')
      assert.equal(result.rounds, 1)
      assert.equal(result.run.maxRounds, 1)
      assert.equal(result.run.roundsDecision.source, 'fallback')
      assert.equal(result.run.roundsDecision.rounds, 1)
    }
  } finally {
    await cleanup()
  }
})

test('auto rounds: a code plan with no usable rounds falls back to 3', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed?.role === 'lead') return { structured: { council_size: 3 } }
        return rejectEveryRound(call)
      },
    })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3, mode: 'code', diff: '--- a\n+++ b', rounds: 0 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 0 } },
    })
    assert.equal(result.status, 'round-limit')
    assert.equal(result.rounds, 3)
    assert.equal(result.run.maxRounds, 3)
    assert.equal(result.run.voteRounds.length, 3)
    assert.equal(result.run.roundsDecision.source, 'fallback')
    assert.equal(result.run.roundsDecision.rounds, 3)
  } finally {
    await cleanup()
  }
})

test('auto rounds: an explicit rounds argument beats settings maxRounds 0', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({ outputs: reviseOnceOutputs })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3, rounds: 2 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 0 } },
    })
    assert.equal(result.status, 'approved')
    assert.equal(result.rounds, 2)
    assert.equal(result.run.maxRounds, 2)
    assert.equal(result.run.roundsAuto, false, 'a fixed limit is not an auto run')
    assert.equal(result.run.roundsDecision, null)
    assert.equal(calls.some(call => parseLabel(call.label)?.role === 'lead'), false,
      'a fixed limit keeps local planning local')
  } finally {
    await cleanup()
  }
})

test('live seat verdicts show while another seat is pending and clear at the next round', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const seatTwoGate = gate()
    const seatOneRoundTwoGate = gate()
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role === 'reviewer' || parsed.role === 'security') {
          if (parsed.round === 1 && parsed.seatId === 'seat-2') {
            return {
              structured: {
                verdict: 'reject',
                summary: 'round 1 rationale',
                findings: [{ id: 'F1', severity: 'low', impact: 'x', evidence: 'e' }],
              },
              defer: seatTwoGate.promise,
            }
          }
          if (parsed.round === 2 && parsed.seatId === 'seat-1') {
            return { structured: { verdict: 'approve', findings: [] }, defer: seatOneRoundTwoGate.promise }
          }
          return parsed.round >= 2
            ? { structured: { verdict: 'approve', findings: [] } }
            : {
              structured: {
                verdict: 'reject',
                summary: 'round 1 rationale',
                findings: [{ id: 'F1', severity: 'low', impact: 'x', evidence: 'e' }],
              },
            }
        }
        if (parsed.role === 'compiler') return { structured: { brief: `brief r${parsed.round}` } }
        if (parsed.role === 'worker') return { structured: { changeSummary: `round ${parsed.round} change` } }
        return { text: '' }
      },
    })
    let runRef
    const pending = runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 2, concurrency: 3 } },
      onStarted: ({ run }) => { runRef = run },
    })
    const seatOf = seatId => (Array.isArray(runRef?.seats) ? runRef.seats : []).find(seat => seat.seatId === seatId)

    // Round 1: seat-1 published its verdict while seat-2 is still reviewing.
    await waitFor(() => seatOf('seat-1')?.status === 'voted' && seatOf('seat-2')?.status === 'reviewing')
    assert.equal(seatOf('seat-1').verdict, 'reject')
    assert.equal(seatOf('seat-1').findingsCount, 1)
    assert.equal(seatOf('seat-1').summary, 'round 1 rationale')
    assert.equal(seatOf('seat-1').findings.length, 1)
    assert.equal(typeof seatOf('seat-1').votedAt, 'string')
    assert.equal(seatOf('seat-2').verdict, null, 'a pending seat has no verdict yet')
    assert.equal(seatOf('seat-2').findingsCount, null)

    seatTwoGate.release()
    // Round 2 starts by clearing every live verdict; seat-1 is held open again.
    await waitFor(() => runRef?.round === 2 && seatOf('seat-1')?.status === 'reviewing')
    assert.equal(seatOf('seat-1').verdict, null, 'the next round clears the previous verdict')
    assert.equal(seatOf('seat-1').findingsCount, null)
    assert.equal(seatOf('seat-1').votedAt, null)
    assert.equal(seatOf('seat-1').summary, '', 'the next round clears the previous rationale')
    assert.deepEqual(seatOf('seat-1').findings, [])

    // A round-2 verdict is published live on the seats that already voted.
    await waitFor(() => seatOf('seat-2')?.status === 'voted' && seatOf('seat-2')?.verdict === 'approve')
    assert.equal(seatOf('seat-2').findingsCount, 0)
    assert.equal(typeof seatOf('seat-2').votedAt, 'string')

    seatOneRoundTwoGate.release()
    const result = await pending
    assert.equal(result.status, 'approved')
    for (const seat of result.run.seats) {
      assert.equal(seat.status, 'voted')
      assert.equal(seat.verdict, 'approve')
      assert.equal(seat.findingsCount, 0)
      assert.equal(typeof seat.votedAt, 'string')
    }
  } finally {
    await cleanup()
  }
})

test('VOTE_OUTPUT_SCHEMA requires the verdict, summary and findings', () => {
  assert.deepEqual([...VOTE_OUTPUT_SCHEMA.required].sort(), ['findings', 'summary', 'verdict'])
})

test('buildVote recovers a bare structured vote rationale from the child text', () => {
  const base = { seatId: 'seat-1', revisionId: 'rev-1', stopReason: 'completed' }

  // Plain final text becomes the summary when the structured payload is bare.
  const plain = buildVote({ ...base, structured: { verdict: 'reject' }, text: 'The limiter is unbounded, so I reject.' })
  assert.equal(plain.verdict, 'reject')
  assert.match(plain.summary, /limiter is unbounded/u)
  assert.deepEqual(plain.findings, [])

  // A JSON rationale in the text supplies summary AND findings.
  const json = buildVote({
    ...base,
    structured: { verdict: 'reject' },
    text: '```json\n{"verdict":"reject","summary":"SEAT RATIONALE","findings":[{"id":"F1","impact":"x"}]}\n```',
  })
  assert.equal(json.verdict, 'reject')
  assert.equal(json.summary, 'SEAT RATIONALE')
  assert.equal(json.findings.length, 1)
  assert.equal(json.findings[0].id, 'F1')

  // Structured values keep precedence when already present.
  const structured = buildVote({
    ...base,
    structured: { verdict: 'approve', summary: 'structured wins', findings: [{ id: 'S1' }] },
    text: 'text loses',
  })
  assert.equal(structured.summary, 'structured wins')
  assert.equal(structured.findings[0].id, 'S1')

  // Unusable text is truncated rather than dropped silently.
  const longText = buildVote({ ...base, structured: { verdict: 'approve' }, text: 'y'.repeat(5000) })
  assert.equal(longText.summary.length, 4000)
})

test('a bare structured vote publishes the recovered rationale on the live seat', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const seatTwoGate = gate()
    const { ctx } = makeCtx({
      outputs(call) {
        const parsed = parseLabel(call.label)
        if (parsed === undefined) return { text: '' }
        if (parsed.role !== 'reviewer' && parsed.role !== 'security') return { text: '' }
        if (parsed.seatId === 'seat-1') {
          // Bare structured verdict; the rationale exists only in the final text.
          return {
            structured: { verdict: 'reject' },
            text: '```json\n{"verdict":"reject","summary":"SEAT ONE RATIONALE","findings":[{"id":"F9","severity":"high","impact":"unbounded retries","evidence":"lib/limiter.js:10"}]}\n```',
          }
        }
        if (parsed.seatId === 'seat-2') {
          return { structured: { verdict: 'reject' }, text: 'seat two rejects for layout reasons', defer: seatTwoGate.promise }
        }
        return { structured: { verdict: 'approve', summary: 'seat three ok', findings: [] } }
      },
    })
    let runRef
    const pending = runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: { ...defaultSettings(), maxRounds: 1, concurrency: 3 } },
      onStarted: ({ run }) => { runRef = run },
    })
    const seatOf = seatId => (Array.isArray(runRef?.seats) ? runRef.seats : []).find(seat => seat.seatId === seatId)

    // seat-1 is already voted and published; seat-2 is still reviewing.
    await waitFor(() => seatOf('seat-1')?.status === 'voted' && seatOf('seat-2')?.status === 'reviewing')
    assert.equal(seatOf('seat-1').verdict, 'reject')
    assert.equal(seatOf('seat-1').summary, 'SEAT ONE RATIONALE')
    assert.equal(seatOf('seat-1').findings.length, 1)
    assert.equal(seatOf('seat-1').findings[0].id, 'F9')
    assert.equal(seatOf('seat-2').summary, '', 'a pending seat carries no summary yet')
    assert.deepEqual(seatOf('seat-2').findings, [])

    seatTwoGate.release()
    const result = await pending
    assert.equal(result.status, 'round-limit')
    assert.equal(result.run.voteRounds.length, 1)

    // The compact round record keeps the recovered rationale.
    const roundVotes = result.run.voteRounds[0].votes
    assert.equal(roundVotes.find(vote => vote.seatId === 'seat-1').summary, 'SEAT ONE RATIONALE')
    // The report quotes it under the new seat rationale block.
    assert.match(result.report, /Seat rationale:/)
    assert.match(result.report, /- round 1 seat-1 \(reject\): SEAT ONE RATIONALE/u)
    assert.match(result.report, /- round 1 seat-2 \(reject\): seat two rejects for layout reasons/u)
  } finally {
    await cleanup()
  }
})

test('report section 5 marks a vote without a rationale explicitly', () => {
  const report = buildReport({
    run: {
      runId: 'run-rationale-1',
      title: 'rationale report',
      status: 'round-limit',
      mode: 'proposal',
      round: 1,
      maxRounds: 1,
      revision: { id: 'rev-1', label: 'Initial revision', kind: 'proposal', target: 'proposal', length: 10 },
      council: {
        size: 3,
        totalWeight: 4,
        threshold: 0.75,
        seats: [
          { seatId: 'seat-1', name: 'Correctness', weight: 1, kind: 'regular' },
          { seatId: 'seat-2', name: 'Tests', weight: 1, kind: 'regular' },
          { seatId: 'seat-3', name: 'Security', weight: 2, kind: 'security' },
        ],
      },
      voteRounds: [{
        round: 1,
        revisionId: 'rev-1',
        decision: 'revise',
        tally: { approved: false, approvedWeight: 1, totalWeight: 4, approvedWeightShare: 0.25, seats: [] },
        votes: [
          { seatId: 'seat-1', verdict: 'reject', summary: 'LIMITER UNBOUNDED', findings: [{ id: 'F1', impact: 'unbounded' }] },
          { seatId: 'seat-2', verdict: 'approve', summary: '' },
          { seatId: 'seat-3', verdict: 'approve', summary: 'z'.repeat(700) },
        ],
      }],
    },
  })
  assert.match(report, /Seat rationale:/)
  assert.match(report, /- round 1 seat-1 \(reject\): LIMITER UNBOUNDED/u)
  assert.match(report, /- round 1 seat-2 \(approve\): No rationale supplied by the seat\./u)
  assert.ok(report.includes(`- round 1 seat-3 (approve): ${'z'.repeat(600)}`), 'the summary is truncated at 600 chars')
  assert.equal(report.includes('z'.repeat(601)), false)
})

test('an existing run_id is refused before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const persistedId = newRunId(new Date('2026-01-05T00:00:00.000Z'))
    await writeRun({ runId: persistedId, status: 'approved', seats: [], timeline: [] }, { home })
    const liveId = newRunId(new Date('2026-01-06T00:00:00.000Z'))
    putLiveRun({ runId: liveId })

    for (const runId of [persistedId, liveId]) {
      const { ctx, calls } = makeCtx({ outputs: approveAllOutputs })
      await assert.rejects(
        runCouncil({
          ctx,
          agent: fakeAgent(),
          args: { proposal: 'nested noop', outcome: 'nested noop', run_id: runId },
          config: { home, settings: defaultSettings() },
        }),
        new RegExp(`run id ${runId} already exists; omit run_id to start a new run`),
      )
      assert.equal(calls.length, 0, 'the guard runs before any child activation')
    }

    // The persisted document was not overwritten.
    const persisted = await readRun(persistedId, { home })
    assert.equal(persisted.status, 'approved')

    // A fresh run_id is still accepted.
    const freshId = newRunId(new Date('2026-01-07T00:00:00.000Z'))
    const { ctx, calls } = makeCtx({ outputs: approveAllOutputs })
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', run_id: freshId },
      config: { home, settings: defaultSettings() },
    })
    assert.equal(result.runId, freshId)
    assert.ok(calls.length > 0)
  } finally {
    await cleanup()
  }
})

test('a council seat child cannot start its own nested council', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const outerId = newRunId(new Date('2026-01-08T00:00:00.000Z'))
    await writeRun({
      runId: outerId,
      status: 'reviewing',
      seats: [{ seatId: 'seat-1', sessions: [{ childSessionId: 'seat-child-session-1' }] }],
      timeline: [],
    }, { home })

    const seatAgent = {
      session: { id: 'seat-child-session-1' },
      options: { provider: 'prov', model: 'm1', reasoningEffort: 'off' },
    }
    const descendant = makeCtx({
      outputs: approveAllOutputs,
      rootOf: () => ({ session: { id: 'root-session' } }),
    })
    await assert.rejects(
      runCouncil({
        ctx: descendant.ctx,
        agent: seatAgent,
        args: { proposal: 'nested noop', outcome: 'nested noop' },
        config: { home, settings: defaultSettings() },
      }),
      new RegExp(`council run ${outerId} cannot be started from inside its own council seat`),
    )
    assert.equal(descendant.calls.length, 0, 'the guard runs before any child activation')

    // The root context is allowed: rootOf returns the calling session itself.
    const root = makeCtx({
      outputs: approveAllOutputs,
      rootOf: () => ({ session: { id: 'seat-child-session-1' } }),
    })
    const result = await runCouncil({
      ctx: root.ctx,
      agent: seatAgent,
      args: { proposal: 'p', outcome: 'o' },
      config: { home, settings: defaultSettings() },
    })
    assert.equal(result.status, 'approved')
    assert.ok(root.calls.length > 0)

    // Mock contexts without subagents.rootOf keep working (guard skipped).
    const legacy = makeCtx({ outputs: approveAllOutputs })
    const legacyResult = await runCouncil({
      ctx: legacy.ctx,
      agent: seatAgent,
      args: { proposal: 'p', outcome: 'o' },
      config: { home, settings: defaultSettings() },
    })
    assert.equal(legacyResult.status, 'approved')
  } finally {
    await cleanup()
  }
})
