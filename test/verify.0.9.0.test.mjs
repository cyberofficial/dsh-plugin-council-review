/**
 * INDEPENDENT verification tests for council-review 0.9.0 acceptance claims.
 *
 * Written by the verifier while auditing the implementation (not by the authors).
 * Mock activations only: no real model call, no network, temp DSH home per test.
 *
 * Covered here because no existing suite exercises them on the public run surface:
 *  - claim 4a: a disabled default agent is removed from the SEATED roster, in both
 *    the raw-boolean and { enabled: false } settings spellings.
 *  - claim 4b/4c: a custom agent is seated custom-first with its own model at
 *    attempt 0 (fallback disabled), and route precedence is
 *    args.models.reviewer > agent model > settings.roleModels.reviewer.
 *  - claim 2 (independent re-check): a revision body containing {{agentName}} and
 *    {{provider, model}} renders verbatim while malformed/unknown template syntax
 *    still throws.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildReviewerPrompt, renderTemplate } from '../lib/engine/prompts.js'
import { runCouncil } from '../lib/host/run.js'
import { defaultSettings } from '../lib/host/settings-store.js'

/** Parse the deterministic activation label. */
function parseLabel(label) {
  const match = /^council-review (\S+) r(\d+) (lead|reviewer|security|compiler|worker)(?: (\S+))?$/.exec(String(label))
  if (match === null) return undefined
  return { runId: match[1], round: Number(match[2]), role: match[3], seatId: match[4] }
}

/** Route the child was actually started on. */
function routeOf(call) {
  const options = call.agentOptions ?? {}
  return `${options.provider}/${options.model}`
}

/** Every seat approves in round 1 (three-model catalog: m1, m2, m3). */
function approveAllOutputs(call) {
  const parsed = parseLabel(call.label)
  if (parsed === undefined) return { text: '' }
  if (parsed.role === 'reviewer' || parsed.role === 'security') {
    return { structured: { verdict: 'approve', findings: [], summary: `seat ${parsed.seatId} ok` } }
  }
  if (parsed.role === 'compiler') return { structured: { brief: 'brief' } }
  if (parsed.role === 'worker') return { structured: { changeSummary: 'changes' } }
  return { text: '' }
}

/** Build a stub Context with scripted activations (no real model call). */
function makeCtx({ outputs = approveAllOutputs } = {}) {
  const calls = []
  let counter = 0
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'prov', name: 'Provider' }],
      listModels: async () => [
        { id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'off', name: 'Off' }] } },
        { id: 'm2', name: 'Model Two', reasoning: { efforts: [] } },
        { id: 'm3', name: 'Model Three', reasoning: { efforts: [] } },
      ],
    },
    subagents: {
      async startActivation(request) {
        counter += 1
        const childId = `child-${counter}`
        const call = { ...request, childId, index: counter }
        calls.push(call)
        const script = outputs(call)
        return {
          childId,
          name: request.label,
          result: Promise.resolve({
            output: [{ type: 'text', text: script?.text ?? '' }],
            structured: script?.structured,
            stopReason: script?.stopReason ?? 'completed',
          }),
          async dispose() {},
        }
      },
    },
    get(serviceName) {
      return ctx[serviceName]
    },
  }
  return { ctx, calls }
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
  const home = await mkdtemp(join(tmpdir(), 'council-verify-'))
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) }
}

const ALL_DEFAULT_IDS = ['correctness', 'compatibility', 'tests', 'maintenance', 'performance', 'api-design', 'data-handling']

test('claim 4a: disabled defaults leave the seated roster (raw boolean and {enabled:false})', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const base = defaultSettings()
    const defaults = Object.fromEntries(ALL_DEFAULT_IDS.map(id => [id, true]))
    defaults.correctness = false // raw-boolean spelling (what the settings editor POSTs)
    defaults.compatibility = { enabled: false } // object spelling (programmatic roster)
    const settings = {
      ...base,
      maxRounds: 1,
      concurrency: 3,
      agents: { defaults, custom: [] },
    }
    const { ctx } = makeCtx()
    const result = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings },
    })
    assert.equal(result.status, 'approved')

    // Neither disabled default may appear in the resolved roster or on any seat.
    const rosterIds = result.run.agents.roster.map(agent => agent.agentId)
    assert.deepEqual(rosterIds, ['tests', 'maintenance', 'performance', 'api-design', 'data-handling'])
    assert.ok(!rosterIds.includes('correctness') && !rosterIds.includes('compatibility'))
    assert.ok(!result.run.seats.some(seat => seat.agentId === 'correctness' || seat.agentId === 'compatibility'))

    // The regular seats come from the survivors, in REVIEW_AREAS order.
    assert.deepEqual(result.run.seats.map(seat => seat.agentId), ['tests', 'maintenance', undefined])
    assert.equal(result.run.council.seats.filter(seat => seat.kind === 'regular').length, 2)
    assert.equal(result.run.seats.find(seat => seat.kind === 'security') !== undefined, true)
  } finally {
    await cleanup()
  }
})

test('claim 4b/4c: custom agent seats custom-first with its own model; args > agent > settings.roleModels', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const base = defaultSettings()
    const common = {
      ...base,
      maxRounds: 1,
      concurrency: 3,
      // roleModels.reviewer (m2) must lose to an agent model (m3) and lose to
      // an explicit args.models.reviewer (m2 again here, but chosen explicitly).
      roleModels: { ...base.roleModels, reviewer: { provider: 'prov', model: 'm2' } },
      fallback: { ...base.fallback, enabled: false }, // fallback DISABLED for this claim
      agents: {
        defaults: Object.fromEntries(ALL_DEFAULT_IDS.map(id => [id, true])),
        custom: [{
          id: 'perf-review',
          name: 'Perf Reviewer',
          brief: 'hot paths and quadratic loops',
          model: { provider: 'prov', model: 'm3' },
          enabled: true,
        }],
      },
    }

    // Run 1: no explicit reviewer route -> agent model (m3) wins at attempt 0.
    const first = makeCtx()
    const runOne = await runCouncil({
      ctx: first.ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: common },
    })
    assert.equal(runOne.status, 'approved')
    // Custom agents are seated first, then defaults in REVIEW_AREAS order.
    assert.deepEqual(runOne.run.seats.map(seat => seat.agentId), ['perf-review', 'correctness', undefined])
    const reviewerCalls = calls => calls.filter(call => parseLabel(call.label)?.role === 'reviewer')
    const routeForSeat = (calls, seatId) => reviewerCalls(calls)
      .filter(call => parseLabel(call.label)?.seatId === seatId)
      .map(routeOf)
    assert.deepEqual(routeForSeat(first.calls, 'seat-1'), ['prov/m3'], 'agent model is attempt 0 (fallback disabled: one attempt)')
    assert.deepEqual(routeForSeat(first.calls, 'seat-2'), ['prov/m2'], 'no agent model -> settings.roleModels.reviewer route')
    assert.deepEqual(first.calls.filter(call => parseLabel(call.label)?.role === 'security').map(routeOf), ['prov/m1'], 'the security desk keeps its own role route')
    assert.equal(runOne.run.models.agents['perf-review'].model, 'm3')
    assert.equal(runOne.run.models.agents['perf-review'].inherited, false)

    // Run 2: an explicit per-run args.models.reviewer beats the agent model.
    const second = makeCtx()
    const runTwo = await runCouncil({
      ctx: second.ctx,
      agent: fakeAgent(),
      args: {
        proposal: 'p',
        outcome: 'o',
        council_size: 3,
        models: { reviewer: { provider: 'prov', model: 'm2' } },
      },
      config: { home, settings: common },
    })
    assert.equal(runTwo.status, 'approved')
    assert.deepEqual(routeForSeat(second.calls, 'seat-1'), ['prov/m2'], 'args.models.reviewer beats the agent model')
    assert.deepEqual(routeForSeat(second.calls, 'seat-2'), ['prov/m2'])
  } finally {
    await cleanup()
  }
})

test('claim 2 (independent): revision bodies may contain {{placeholders}}; bad templates still throw', () => {
  // A revision under review can document the very placeholders the prompt uses.
  const body = 'plan documents {{agentName}} and {{provider, model}} verbatim'
  const prompt = buildReviewerPrompt({
    seat: { seatId: 'seat-1', role: 'correctness', area: 'correctness', name: 'Correctness', weight: 1, kind: 'regular', brief: 'b' },
    run: { runId: 'r', outcome: 'o', proposal: body },
    revision: { id: 'rev-1', body },
    round: 1,
  })
  assert.ok(prompt.includes('{{agentName}}'), 'a substituted value containing {{agentName}} must render verbatim')
  assert.ok(prompt.includes('{{provider, model}}'), 'a substituted value containing {{provider, model}} must render verbatim')

  // Malformed template syntax still throws (hyphen is not a placeholder name).
  assert.throws(() => renderTemplate('x {{bad-name}}', {}), /placeholder syntax/u)
  // Well-formed but unknown placeholders still throw.
  assert.throws(() => renderTemplate('x {{nope}}', {}), /unknown prompt placeholder/u)
  // An unknown builder override fails loudly too (never leaks {{x}} to a model).
  assert.throws(
    () => buildReviewerPrompt({
      seat: { seatId: 'seat-1', role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', brief: 'b' },
      run: { runId: 'r', outcome: 'o', proposal: 'p', promptOverrides: { reviewer: 'uses {{nope}}' } },
      round: 1,
    }),
    /unknown prompt placeholder/u,
  )
})
