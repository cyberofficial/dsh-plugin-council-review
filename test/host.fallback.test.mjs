/**
 * Model-fallback tests: ordered routes, error/timeout switching, looping,
 * budgets, sticky routing, cancellation, and run-start validation.
 * Mock activations only; no model call, no network.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runCouncil } from '../lib/host/run.js'
import { defaultSettings } from '../lib/host/settings-store.js'
import { normalizeFallbackConfig, resolveFallbackChains } from '../lib/engine/fallback.js'
import { FALLBACK_DEFAULTS } from '../lib/engine/fallback.js'

/** Parse the deterministic activation label. */
function parseLabel(label) {
  const match = /^council-review (\S+) r(\d+) (lead|reviewer|security|compiler|worker)(?: (\S+))?$/.exec(String(label))
  if (match === null) return undefined
  return { runId: match[1], round: Number(match[2]), role: match[3], seatId: match[4] }
}

/** Route an activation used. */
function routeOf(call) {
  const options = call.agentOptions ?? {}
  return `${options.provider}/${options.model}`
}

/** Fresh isolated DSH home per test. */
async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'council-fallback-'))
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) }
}

/**
 * Stub context with scripted activations, routed by model.
 * `outputs(call)` may return `{ pending: true }` for an activation that never settles.
 */
function makeCtx({ outputs }) {
  const calls = []
  const disposals = []
  let counter = 0
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'prov', name: 'Provider' }],
      listModels: async () => [
        { id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'off', name: 'Off' }] } },
        { id: 'm2', name: 'Model Two', reasoning: { efforts: [] } },
      ],
    },
    subagents: {
      async startActivation(request) {
        counter += 1
        const childId = `child-${counter}`
        const call = { ...request, childId, index: counter }
        calls.push(call)
        const script = outputs(call)
        const result = script?.pending === true
          ? new Promise(() => {})
          : Promise.resolve({
            output: [{ type: 'text', text: script?.text ?? '' }],
            structured: script?.structured,
            stopReason: script?.stopReason ?? 'completed',
          })
        return {
          childId,
          name: request.label,
          result,
          async dispose() { disposals.push(childId) },
        }
      },
    },
    get(name) { return ctx[name] },
  }
  return { ctx, calls, disposals }
}

function fakeAgent() {
  return {
    session: { id: 'sess-fallback', header: { cwd: process.cwd() } },
    options: { provider: 'prov', model: 'm1', reasoningEffort: 'off' },
  }
}

function approve(call, verdict = 'approve') {
  const parsed = parseLabel(call.label)
  if (parsed?.role === 'reviewer' || parsed?.role === 'security') {
    return { structured: { verdict, findings: [], summary: 'ok' } }
  }
  if (parsed?.role === 'compiler') return { structured: { brief: 'brief' } }
  if (parsed?.role === 'worker') return { structured: { changeSummary: 'changed', patch: 'diff' } }
  return { structured: { council_size: 3 } }
}

/** Settings with fallback enabled on a primary m1 → fallback m2 chain. */
function fallbackSettings(overrides = {}) {
  return {
    ...defaultSettings(),
    // The session route policy must also allow the fallback model.
    extraAllowedRoutes: [
      { provider: 'prov', model: 'm1' },
      { provider: 'prov', model: 'm2' },
    ],
    fallback: {
      ...normalizeFallbackConfig({
        enabled: true,
        routes: [{ provider: 'prov', model: 'm2' }],
      }).fallback,
      ...overrides,
    },
  }
}

test('a primary error switches to the fallback route and the run completes', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({
      outputs: call => routeOf(call) === 'prov/m2'
        ? approve(call)
        : { stopReason: 'error', text: 'provider exploded' },
    })
    const value = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: fallbackSettings() },
    })
    assert.equal(value.status, 'approved')
    assert.equal(calls.length, 6, 'three seats × (primary + fallback)')
    const routes = calls.map(routeOf)
    assert.equal(routes.filter(route => route === 'prov/m1').length, 3)
    assert.equal(routes.filter(route => route === 'prov/m2').length, 3)
    assert.equal(value.report.includes('## 3b. Model fallbacks'), true)
    assert.match(value.report, /prov\/m2/u)
    const record = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, 'council-review', 'runs', `${value.runId}.json`), 'utf8'))
    assert.equal(record.fallbacks.length, 3)
    assert.ok(record.fallbacks.every(item => item.reason === 'error'))
    assert.ok(record.fallbacks.every(item => item.to.model === 'm2'))
    assert.equal(record.fallbackBudget.used, 3)
  } finally {
    await cleanup()
  }
})

test('fallback off keeps the failure path and starts no extra activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({ outputs: () => ({ stopReason: 'error', text: '' }) })
    const settings = { ...defaultSettings() }
    const value = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings },
    })
    assert.notEqual(value.status, 'approved')
    assert.equal(calls.filter(call => routeOf(call) === 'prov/m2').length, 0, 'no fallback activation')
    const seatRoles = calls.map(call => parseLabel(call.label)?.role).filter(role => role === 'reviewer' || role === 'security')
    assert.deepEqual(seatRoles.sort(), ['reviewer', 'reviewer', 'security'], 'one activation per seat')
    assert.equal(value.report.includes('## 3b. Model fallbacks'), false)
  } finally {
    await cleanup()
  }
})

test('a usable payload on a failed stop reason costs no fallback request', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({
      outputs: call => routeOf(call) === 'prov/m1'
        ? {
          stopReason: 'error',
          // The child printed the verdict instead of calling structured_output.
          text: '{"verdict":"approve","findings":[],"summary":"printed json"}',
        }
        : approve(call),
    })
    const value = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: fallbackSettings() },
    })
    assert.equal(value.status, 'approved')
    assert.equal(calls.filter(call => routeOf(call) === 'prov/m2').length, 0, 'no fallback for a usable vote')
  } finally {
    await cleanup()
  }
})

test('a stalled attempt is disposed and the step continues on the fallback route', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls, disposals } = makeCtx({
      outputs: call => routeOf(call) === 'prov/m1'
        ? { pending: true }
        : approve(call),
    })
    // Bypass integer-seconds validation (0.1s) to keep the test fast.
    const settings = { ...fallbackSettings({ timeLimitSeconds: 0.1, delayMs: 0 }) }
    const value = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings },
    })
    assert.equal(value.status, 'approved')
    assert.equal(calls.length, 6)
    assert.equal(disposals.length >= 3, true, 'every stalled activation must be disposed')
    const record = JSON.parse(await (await import('node:fs/promises')).readFile(join(home, 'council-review', 'runs', `${value.runId}.json`), 'utf8'))
    assert.equal(record.fallbacks.length, 3)
    assert.ok(record.fallbacks.every(item => item.reason === 'timeout'))
    assert.match(value.report, /timeout/u)
  } finally {
    await cleanup()
  }
})

test('loop wraps around the ordered routes until the budget stops it', async () => {
  const { home, cleanup } = await makeHome()
  try {
    let failed = 0
    const { ctx, calls } = makeCtx({
      outputs: (call) => {
        const parsed = parseLabel(call.label)
        if (parsed?.role !== 'reviewer') return approve(call)
        // Fail the first three seat attempts, then serve the vote.
        if (parsed.seatId === 'seat-1' && failed < 3) {
          failed += 1
          return { stopReason: 'error', text: '' }
        }
        return approve(call)
      },
    })
    const settings = {
      ...fallbackSettings(),
      fallback: { ...fallbackSettings().fallback, routes: [
        { provider: 'prov', model: 'm1', reasoningEffort: 'off' },
        { provider: 'prov', model: 'm2' },
      ], loop: true, sticky: 'step', maxSwitches: 5, delayMs: 0 },
    }
    const value = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings },
    })
    assert.equal(value.status, 'approved')
    const seatOneRoutes = calls.filter(call => parseLabel(call.label)?.seatId === 'seat-1').map(routeOf)
    assert.deepEqual(seatOneRoutes, ['prov/m1', 'prov/m2', 'prov/m1', 'prov/m2'],
      'the chain loops back to the first route after the last one')
  } finally {
    await cleanup()
  }
})

test('sticky routing skips a dead route for later steps', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({
      outputs: call => routeOf(call) === 'prov/m2' ? approve(call) : { stopReason: 'error', text: '' },
    })
    const value = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings: { ...fallbackSettings({ delayMs: 0 }), concurrency: 1 } },
    })
    assert.equal(value.status, 'approved')
    // The first seat probes m1 (fails) then m2; later seats start directly on m2.
    assert.equal(calls.filter(call => routeOf(call) === 'prov/m1').length, 1)
  } finally {
    await cleanup()
  }
})

test('cancellation during the fallback delay ends the run with no switch', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const controller = new AbortController()
    const { ctx, calls } = makeCtx({
      outputs: (call) => {
        if (routeOf(call) === 'prov/m1') {
          setTimeout(() => controller.abort(new Error('user cancelled')), 10)
          return { stopReason: 'error', text: '' }
        }
        return approve(call)
      },
    })
    const settings = { ...fallbackSettings({ delayMs: 30_000 }) }
    const value = await runCouncil({
      ctx,
      agent: fakeAgent(),
      args: { proposal: 'p', outcome: 'o', council_size: 3 },
      config: { home, settings },
      signal: controller.signal,
    })
    assert.equal(value.status, 'cancelled')
    assert.equal(calls.some(call => routeOf(call) === 'prov/m2'), false, 'no fallback starts after cancellation')
  } finally {
    await cleanup()
  }
})

test('an unusable fallback route fails the run start before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({ outputs: approve })
    await assert.rejects(
      runCouncil({
        ctx,
        agent: fakeAgent(),
        args: { proposal: 'p', outcome: 'o', council_size: 3 },
        config: {
          home,
          settings: {
            ...fallbackSettings(),
            fallback: {
              ...fallbackSettings().fallback,
              routes: [{ provider: 'prov', model: 'does-not-exist' }],
            },
          },
        },
      }),
      /fallback route 1 for role "reviewer" is not usable \[UNKNOWN_MODEL\]/u,
    )
    assert.equal(calls.length, 0, 'no child may start when a fallback route is invalid')
  } finally {
    await cleanup()
  }
})

test('resolveFallbackChains drops duplicates and the primary route', () => {
  const catalog = [{
    provider: 'prov',
    models: [{ model: 'm1', reasoningEfforts: [] }, { model: 'm2', reasoningEfforts: [] }, { model: 'm3', reasoningEfforts: [] }],
  }]
  const target = {
    ok: true,
    catalog,
    allowedRoutes: [{ provider: 'prov', model: 'm1' }, { provider: 'prov', model: 'm2' }, { provider: 'prov', model: 'm3' }],
  }
  const primaryRoutes = {
    lead: { provider: 'prov', model: 'm1' },
    reviewer: { provider: 'prov', model: 'm1' },
    security: { provider: 'prov', model: 'm1' },
    compiler: { provider: 'prov', model: 'm1' },
    worker: { provider: 'prov', model: 'm1' },
  }
  const result = resolveFallbackChains({
    fallback: {
      enabled: true,
      routes: [
        { provider: 'prov', model: 'm1' }, // same as primary
        { provider: 'prov', model: 'm2' },
        { provider: 'prov', model: 'm2' }, // duplicate
        { provider: 'prov', model: 'm3' },
      ],
      perRole: { reviewer: [{ provider: 'prov', model: 'm3' }] },
    },
    primaryRoutes,
    catalog: target.catalog,
    allowedRoutes: target.allowedRoutes,
    inherited: undefined,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.chains.reviewer.map(route => route.model), ['m1', 'm3'], 'per-role chain overrides the shared list')
  assert.deepEqual(result.chains.worker.map(route => route.model), ['m1', 'm2', 'm3'])
})

test('fallback defaults are off and a half-configured feature is rejected', () => {
  assert.equal(FALLBACK_DEFAULTS.enabled, false)
  const bad = normalizeFallbackConfig({ enabled: true, routes: [] })
  assert.equal(bad.ok, false)
  assert.match(bad.errors[0].message, /no fallback route is configured/u)
  const good = normalizeFallbackConfig({
    enabled: true,
    routes: [{ provider: 'a', model: 'b' }],
    loop: true,
    maxSwitches: 12,
    timeLimitSeconds: 1800,
  })
  assert.equal(good.ok, true)
  assert.equal(good.fallback.loop, true)
  assert.equal(good.fallback.timeLimitSeconds, 1800)
})
