/**
 * Fallback policy (pure): config normalization, eligibility, ordered/looping
 * route selection, budgets, sticky skipping, and chain resolution.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_ELIGIBLE_CODES,
  FALLBACK_DEFAULTS,
  configuredRoutesFor,
  isFallbackEligible,
  nextRouteIndex,
  normalizeFallbackConfig,
  resolveAttemptEffort,
  resolveFallbackChains,
  routeKeyOf,
} from '../lib/engine/fallback.js'

const catalog = [{
  provider: 'prov',
  models: [
    { model: 'm1', reasoningEfforts: ['off', 'high'] },
    { model: 'm2', reasoningEfforts: [] },
    { model: 'm3', reasoningEfforts: ['low'] },
  ],
}]
const allowedRoutes = [
  { provider: 'prov', model: 'm1' },
  { provider: 'prov', model: 'm2' },
  { provider: 'prov', model: 'm3' },
]
const primaryRoutes = {
  lead: { provider: 'prov', model: 'm1' },
  reviewer: { provider: 'prov', model: 'm1' },
  security: { provider: 'prov', model: 'm1' },
  compiler: { provider: 'prov', model: 'm1' },
  worker: { provider: 'prov', model: 'm1' },
}

test('defaults are off and a half-configured feature is rejected', () => {
  assert.equal(FALLBACK_DEFAULTS.enabled, false)
  const bad = normalizeFallbackConfig({ enabled: true, routes: [] })
  assert.equal(bad.ok, false)
  assert.equal(bad.errors[0].path, 'fallback.routes')
  assert.match(bad.errors[0].message, /no fallback route is configured/u)
})

test('normalize keeps order, validates ranges, and accepts a loop with a time limit', () => {
  const result = normalizeFallbackConfig({
    enabled: true,
    routes: [
      { provider: 'a', model: 'one' },
      { provider: 'b', model: 'two', reasoningEffort: 'high' },
    ],
    loop: true,
    maxSwitches: 12,
    maxRunSwitches: 30,
    timeLimitSeconds: 1800,
    delayMs: 0,
    sticky: 'step',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.fallback.routes.map(route => routeKeyOf(route)), ['a/one', 'b/two#high'])
  assert.equal(result.fallback.loop, true)
  assert.equal(result.fallback.maxSwitches, 12)
  assert.equal(result.fallback.timeLimitSeconds, 1800)
  assert.equal(result.fallback.sticky, 'step')
})

test('normalize reports every bad field at once', () => {
  const result = normalizeFallbackConfig({
    enabled: 'yes',
    routes: [{ provider: 'a' }, { model: 'b' }],
    loop: 'maybe',
    maxSwitches: 0,
    timeLimitSeconds: -1,
    delayMs: 999_999,
    sticky: 'forever',
  })
  assert.equal(result.ok, false)
  const paths = result.errors.map(error => error.path)
  for (const expected of [
    'fallback.enabled', 'fallback.routes.0', 'fallback.routes.1',
    'fallback.loop', 'fallback.maxSwitches', 'fallback.timeLimitSeconds',
    'fallback.delayMs', 'fallback.sticky',
  ]) {
    assert.ok(paths.includes(expected), `expected an error for ${expected}`)
  }
})

test('configuredRoutesFor prefers the per-role chain and respects the master switch', () => {
  const fallback = {
    enabled: true,
    routes: [{ provider: 'a', model: 'shared' }],
    perRole: { reviewer: [{ provider: 'a', model: 'reviewer-only' }] },
  }
  assert.deepEqual(configuredRoutesFor(fallback, 'reviewer'), [{ provider: 'a', model: 'reviewer-only' }])
  assert.deepEqual(configuredRoutesFor(fallback, 'worker'), [{ provider: 'a', model: 'shared' }])
  assert.deepEqual(configuredRoutesFor({ ...fallback, enabled: false }, 'worker'), [])
})

test('eligibility ignores cancellation and context failures', () => {
  assert.equal(isFallbackEligible({ stopReason: 'error' }), true)
  assert.equal(isFallbackEligible({ stopReason: 'error', code: 'RATE_LIMIT' }), true)
  assert.equal(isFallbackEligible({ stopReason: 'aborted' }), false)
  assert.equal(isFallbackEligible({ stopReason: 'error', code: 'CONTEXT_WINDOW_EXCEEDED' }), false)
  assert.equal(isFallbackEligible({ stopReason: 'error', code: 'IMAGE_OFFLOAD_REQUIRED' }), false)
  assert.equal(isFallbackEligible({ stopReason: 'max-tokens' }), false)
  assert.equal(isFallbackEligible({ stopReason: 'refusal' }), false)
  assert.equal(isFallbackEligible({ stopReason: 'completed' }), false)
  assert.equal(isFallbackEligible({ stopReason: 'error', code: 'AUTH' }), true)
  assert.ok(!DEFAULT_ELIGIBLE_CODES.includes('CONTEXT_WINDOW_EXCEEDED'))
})

test('nextRouteIndex walks the chain once without loop and wraps with loop', () => {
  const chain = [{ provider: 'a', model: '1' }, { provider: 'a', model: '2' }, { provider: 'a', model: '3' }]
  assert.equal(nextRouteIndex({ chain, currentIndex: 0, loop: false, switchesUsed: 0, maxSwitches: 5 }), 1)
  assert.equal(nextRouteIndex({ chain, currentIndex: 1, loop: false, switchesUsed: 0, maxSwitches: 5 }), 2)
  assert.equal(nextRouteIndex({ chain, currentIndex: 2, loop: false, switchesUsed: 0, maxSwitches: 5 }), undefined)
  assert.equal(nextRouteIndex({ chain, currentIndex: 2, loop: true, switchesUsed: 0, maxSwitches: 5 }), 0)
})

test('nextRouteIndex respects budgets, dead routes, and an exhausted chain', () => {
  const chain = [{ provider: 'a', model: '1' }, { provider: 'a', model: '2' }]
  assert.equal(nextRouteIndex({ chain, currentIndex: 0, loop: true, switchesUsed: 2, maxSwitches: 2 }), undefined)
  const deadRoutes = new Set(['a/2'])
  assert.equal(nextRouteIndex({ chain, currentIndex: 0, loop: true, deadRoutes, switchesUsed: 0, maxSwitches: 10 }), 0,
    'a dead next route is skipped so the loop returns to the live one')
  const allDead = new Set(['a/1', 'a/2'])
  assert.equal(nextRouteIndex({ chain, currentIndex: 0, loop: true, deadRoutes: allDead, switchesUsed: 0, maxSwitches: 10 }), undefined)
})

test('resolveAttemptEffort keeps a pinned effort only where the model advertises it', () => {
  // Unknown metadata: keep the pinned effort and let the provider arbitrate.
  assert.deepEqual(
    resolveAttemptEffort({ route: { provider: 'prov', model: 'm2' }, pinnedEffort: 'max', catalog }),
    { reasoningEffort: 'max', dropped: false },
  )
  // Known mismatch with a route effort that fits: use the route effort.
  assert.deepEqual(
    resolveAttemptEffort({ route: { provider: 'prov', model: 'm3', reasoningEffort: 'low' }, pinnedEffort: 'max', catalog }),
    { reasoningEffort: 'low', dropped: true },
  )
  // Known mismatch and no usable route effort: drop to the model default.
  assert.deepEqual(
    resolveAttemptEffort({ route: { provider: 'prov', model: 'm3' }, pinnedEffort: 'max', catalog }),
    { dropped: true },
  )
  // No pinned effort: the route's own effort wins.
  assert.deepEqual(
    resolveAttemptEffort({ route: { provider: 'prov', model: 'm1', reasoningEffort: 'high' }, pinnedEffort: undefined, catalog }),
    { reasoningEffort: 'high', dropped: false },
  )
})

test('resolveFallbackChains drops duplicates and the primary route per role', () => {
  const result = resolveFallbackChains({
    fallback: {
      enabled: true,
      routes: [
        { provider: 'prov', model: 'm1' },
        { provider: 'prov', model: 'm2' },
        { provider: 'prov', model: 'm2' },
        { provider: 'prov', model: 'm3' },
      ],
      perRole: { reviewer: [{ provider: 'prov', model: 'm3' }] },
    },
    primaryRoutes,
    catalog,
    allowedRoutes,
    inherited: undefined,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.chains.reviewer.map(route => route.model), ['m1', 'm3'])
  assert.deepEqual(result.chains.worker.map(route => route.model), ['m1', 'm2', 'm3'])
})

test('resolveFallbackChains names every unauthorized route', () => {
  const result = resolveFallbackChains({
    fallback: { enabled: true, routes: [{ provider: 'prov', model: 'm2' }, { provider: 'elsewhere', model: 'x' }] },
    primaryRoutes,
    catalog,
    allowedRoutes: [{ provider: 'prov', model: 'm1' }],
    inherited: undefined,
  })
  assert.equal(result.ok, false)
  // Every role reports both unusable routes, so the failure names each role.
  assert.equal(result.errors.length, 10)
  assert.ok(result.errors.filter(error => error.index === 0).every(error => error.code === 'UNAUTHORIZED_ROUTE'))
  assert.ok(result.errors.filter(error => error.index === 1).every(error => error.code === 'UNKNOWN_PROVIDER'))
  assert.deepEqual([...new Set(result.errors.map(error => error.role))].sort(),
    ['compiler', 'lead', 'reviewer', 'security', 'worker'])
  assert.deepEqual([...new Set(result.errors.map(error => error.index))], [0, 1])
})
