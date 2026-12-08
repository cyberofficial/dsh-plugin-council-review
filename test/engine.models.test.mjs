import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ROLES,
  routeKey,
  normalizeRoute,
  findCatalogModel,
  reasoningEffortsFor,
  captureInheritedRoute,
  validateSelection,
  resolveRunModels,
  resolveAgentModels,
  describeRoute,
  rotateReviewerSeats,
} from '../lib/engine/models.js'

const CATALOG = [
  {
    provider: 'acme',
    name: 'DeepSeek',
    models: [
      { model: 'model-flash', reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'] },
      { model: 'model-pro', reasoningEfforts: ['high', 'max'] },
    ],
  },
  {
    provider: 'openai',
    name: 'OpenAI',
    models: [{ model: 'gpt-x', reasoningEfforts: ['low'] }],
  },
]

const INHERITED = { provider: 'acme', model: 'model-flash', reasoningEffort: 'medium' }
const ALLOWED = [
  { provider: 'acme', model: 'model-pro' },
  { provider: 'openai', model: 'gpt-x' },
]

test('ROLES is the fixed five-role list', () => {
  assert.deepEqual([...ROLES], ['lead', 'reviewer', 'security', 'compiler', 'worker'])
})

test('routeKey and normalizeRoute trim, validate, and preserve effort', () => {
  assert.equal(routeKey({ provider: ' deepseek ', model: ' m ' }), 'deepseek/m')
  assert.deepEqual(normalizeRoute({ provider: ' deepseek ', model: 'm', reasoningEffort: ' high ' }), {
    provider: 'deepseek', model: 'm', reasoningEffort: 'high',
  })
  assert.deepEqual(normalizeRoute({ provider: 'acme', model: 'm', reasoning_effort: 'max' }), {
    provider: 'acme', model: 'm', reasoningEffort: 'max',
  })
  assert.equal('reasoningEffort' in normalizeRoute({ provider: 'p', model: 'm' }), false)
  assert.throws(() => normalizeRoute(null), TypeError)
  assert.throws(() => normalizeRoute({ model: 'm' }), /provider/)
  assert.throws(() => normalizeRoute({ provider: 'p' }), /model/)
  assert.throws(() => normalizeRoute({ provider: 'p', model: 'm', reasoningEffort: 3 }), TypeError)
  assert.throws(() => normalizeRoute({ provider: 'p', model: 'm', reasoningEffort: '  ' }), TypeError)
  assert.throws(() => routeKey(undefined), TypeError)
})

test('captureInheritedRoute snapshots the calling route', () => {
  assert.deepEqual(captureInheritedRoute(INHERITED), {
    provider: 'acme', model: 'model-flash', reasoningEffort: 'medium',
  })
  const noEffort = captureInheritedRoute({ provider: 'openai', model: 'gpt-x' })
  assert.deepEqual(noEffort, { provider: 'openai', model: 'gpt-x' })
  assert.equal('reasoningEffort' in noEffort, false)
  assert.throws(() => captureInheritedRoute(undefined), TypeError)
  assert.throws(() => captureInheritedRoute({ provider: 'acme' }), /active provider\/model/)
  assert.throws(() => captureInheritedRoute({ provider: 'acme', model: 'x', reasoningEffort: 1 }), TypeError)
})

test('findCatalogModel and reasoningEffortsFor read the catalog exactly', () => {
  assert.deepEqual(findCatalogModel(CATALOG, { provider: 'acme', model: 'model-pro' }), {
    provider: 'acme',
    model: 'model-pro',
    reasoningEfforts: ['high', 'max'],
  })
  assert.equal(findCatalogModel(CATALOG, { provider: 'acme', model: 'nope' }), undefined)
  assert.equal(findCatalogModel(CATALOG, { provider: 'nope', model: 'x' }), undefined)
  assert.equal(findCatalogModel(undefined, { provider: 'acme', model: 'model-pro' }), undefined)
  assert.deepEqual(reasoningEffortsFor(CATALOG, { provider: 'openai', model: 'gpt-x' }), ['low'])
  assert.deepEqual(reasoningEffortsFor(CATALOG, { provider: 'nope', model: 'x' }), [])
  assert.deepEqual(findCatalogModel([{ provider: 'p', models: [{ model: 'm' }] }], { provider: 'p', model: 'm' }).reasoningEfforts, [])
})

test('validateSelection accepts an authorized catalog route', () => {
  const result = validateSelection({
    selection: { provider: 'acme', model: 'model-pro', reasoningEffort: 'max' },
    catalog: CATALOG,
    allowedRoutes: ALLOWED,
    inherited: INHERITED,
  })
  assert.deepEqual(result, {
    ok: true,
    route: { provider: 'acme', model: 'model-pro', reasoningEffort: 'max' },
  })
})

test('validateSelection reports unknown provider, model, and effort as distinct codes', () => {
  const base = { catalog: CATALOG, allowedRoutes: ALLOWED, inherited: INHERITED }
  const unknownProvider = validateSelection({ ...base, selection: { provider: 'nope', model: 'x' } })
  assert.equal(unknownProvider.ok, false)
  assert.equal(unknownProvider.code, 'UNKNOWN_PROVIDER')

  const unknownModel = validateSelection({ ...base, selection: { provider: 'acme', model: 'nope' } })
  assert.equal(unknownModel.ok, false)
  assert.equal(unknownModel.code, 'UNKNOWN_MODEL')

  const unknownEffort = validateSelection({
    ...base,
    selection: { provider: 'acme', model: 'model-pro', reasoningEffort: 'low' },
  })
  assert.equal(unknownEffort.ok, false)
  assert.equal(unknownEffort.code, 'UNKNOWN_EFFORT')
  assert.match(unknownEffort.message, /acme\/model-pro/)
})

test('validateSelection separates catalog presence from route authorization', () => {
  const catalogPresentButUnauthorized = validateSelection({
    selection: { provider: 'openai', model: 'gpt-x', reasoningEffort: 'low' },
    catalog: CATALOG,
    allowedRoutes: [],
    inherited: INHERITED,
  })
  assert.equal(catalogPresentButUnauthorized.ok, false)
  assert.equal(catalogPresentButUnauthorized.code, 'UNAUTHORIZED_ROUTE')

  const noPolicy = validateSelection({
    selection: { provider: 'openai', model: 'gpt-x' },
    catalog: CATALOG,
    allowedRoutes: undefined,
    inherited: INHERITED,
  })
  assert.equal(noPolicy.ok, false)
  assert.equal(noPolicy.code, 'UNAUTHORIZED_ROUTE')
  assert.match(noPolicy.message, /limited to the calling session route/)

  const inheritedRoute = validateSelection({
    selection: { provider: 'acme', model: 'model-flash', reasoningEffort: 'medium' },
    catalog: CATALOG,
    allowedRoutes: [],
    inherited: INHERITED,
  })
  assert.equal(inheritedRoute.ok, true)
})

test('validateSelection rejects incomplete and malformed selections', () => {
  const base = { catalog: CATALOG, allowedRoutes: ALLOWED, inherited: INHERITED }
  assert.deepEqual(validateSelection({ ...base, selection: null }), {
    ok: false, code: 'BAD_SELECTION', message: 'model selection must be an object with provider and model',
  })
  assert.equal(validateSelection({ ...base, selection: {} }).code, 'BAD_SELECTION')
  assert.equal(validateSelection({ ...base, selection: { provider: 'acme' } }).code, 'MISSING_PROVIDER_MODEL')
  assert.equal(validateSelection({ ...base, selection: { model: 'model-pro' } }).code, 'MISSING_PROVIDER_MODEL')
  assert.equal(validateSelection({ ...base, selection: { reasoningEffort: 'high' } }).code, 'MISSING_PROVIDER_MODEL')
  assert.equal(validateSelection({ ...base, selection: { provider: '', model: 'model-pro' } }).code, 'BAD_SELECTION')
  assert.equal(validateSelection({
    ...base,
    selection: { provider: 'acme', model: 'model-pro', reasoningEffort: '' },
  }).code, 'BAD_SELECTION')
})

test('resolveRunModels inherits every role by default and the snapshot is frozen', () => {
  const parent = { provider: 'acme', model: 'model-flash', reasoningEffort: 'medium' }
  const gate = resolveRunModels({ inherited: parent, catalog: CATALOG, allowedRoutes: ALLOWED })
  assert.equal(gate.ok, true)
  assert.deepEqual([...Object.keys(gate.roles)].sort(), ['compiler', 'lead', 'reviewer', 'security', 'worker'])
  for (const role of ROLES) {
    assert.deepEqual({ ...gate.roles[role] }, {
      provider: 'acme', model: 'model-flash', reasoningEffort: 'medium',
    })
  }
  assert.equal(Object.isFrozen(gate.roles), true)
  assert.equal(Object.isFrozen(gate.roles.reviewer), true)
  parent.model = 'model-pro'
  parent.reasoningEffort = 'max'
  assert.equal(gate.roles.lead.model, 'model-flash')
  assert.equal(gate.roles.lead.reasoningEffort, 'medium')
  assert.throws(() => {
    gate.roles.lead.model = 'mutated'
  }, TypeError)
})

test('resolveRunModels applies per-role override and settings override with tool override winning', () => {
  const gate = resolveRunModels({
    inherited: INHERITED,
    catalog: CATALOG,
    allowedRoutes: ALLOWED,
    overrides: { reviewer: { provider: 'acme', model: 'model-pro', reasoningEffort: 'max' } },
    settingsRoleModels: {
      security: { provider: 'openai', model: 'gpt-x', reasoningEffort: 'low' },
      compiler: { provider: 'openai', model: 'gpt-x' },
    },
  })
  assert.equal(gate.ok, true)
  assert.deepEqual({ ...gate.roles.reviewer }, {
    provider: 'acme', model: 'model-pro', reasoningEffort: 'max',
  })
  assert.deepEqual({ ...gate.roles.security }, {
    provider: 'openai', model: 'gpt-x', reasoningEffort: 'low',
  })
  assert.deepEqual({ ...gate.roles.compiler }, { provider: 'openai', model: 'gpt-x' })
  assert.deepEqual({ ...gate.roles.lead }, {
    provider: 'acme', model: 'model-flash', reasoningEffort: 'medium',
  })

  const precedence = resolveRunModels({
    inherited: INHERITED,
    catalog: CATALOG,
    allowedRoutes: ALLOWED,
    overrides: { compiler: { provider: 'acme', model: 'model-pro' } },
    settingsRoleModels: { compiler: { provider: 'openai', model: 'gpt-x' } },
  })
  assert.deepEqual({ ...precedence.roles.compiler }, { provider: 'acme', model: 'model-pro' })
})

test('resolveRunModels reports role-scoped errors for invalid routes', () => {
  const unauthorized = resolveRunModels({
    inherited: INHERITED,
    catalog: CATALOG,
    allowedRoutes: [],
    overrides: { lead: { provider: 'acme', model: 'model-pro' } },
  })
  assert.equal(unauthorized.ok, false)
  assert.equal(unauthorized.errors.length, 1)
  assert.equal(unauthorized.errors[0].role, 'lead')
  assert.equal(unauthorized.errors[0].code, 'UNAUTHORIZED_ROUTE')

  const unknownEffort = resolveRunModels({
    inherited: INHERITED,
    catalog: CATALOG,
    allowedRoutes: ALLOWED,
    overrides: { worker: { provider: 'acme', model: 'model-pro', reasoningEffort: 'low' } },
  })
  assert.equal(unknownEffort.ok, false)
  assert.equal(unknownEffort.errors[0].code, 'UNKNOWN_EFFORT')
  assert.equal(unknownEffort.errors[0].role, 'worker')

  const unknownProvider = resolveRunModels({
    inherited: INHERITED,
    catalog: CATALOG,
    allowedRoutes: ALLOWED,
    overrides: { reviewer: { provider: 'nope', model: 'x' } },
  })
  assert.equal(unknownProvider.errors[0].code, 'UNKNOWN_PROVIDER')

  const unknownModel = resolveRunModels({
    inherited: INHERITED,
    catalog: CATALOG,
    allowedRoutes: ALLOWED,
    overrides: { security: { provider: 'acme', model: 'nope' } },
  })
  assert.equal(unknownModel.errors[0].code, 'UNKNOWN_MODEL')
})

test('resolveRunModels without an inherited route: all roles error, overrides rescue', () => {
  const missingInherited = resolveRunModels({ catalog: CATALOG, allowedRoutes: ALLOWED })
  assert.equal(missingInherited.ok, false)
  assert.equal(missingInherited.errors.length, 5)
  assert.deepEqual(missingInherited.errors.map(error => error.role).sort(), ['compiler', 'lead', 'reviewer', 'security', 'worker'])
  for (const error of missingInherited.errors) assert.equal(error.code, 'BAD_SELECTION')

  const fullOverrides = {}
  for (const role of ROLES) fullOverrides[role] = { provider: 'openai', model: 'gpt-x', reasoningEffort: 'low' }
  const rescued = resolveRunModels({ catalog: CATALOG, allowedRoutes: ALLOWED, overrides: fullOverrides })
  assert.equal(rescued.ok, true)
  assert.deepEqual({ ...rescued.roles.worker }, {
    provider: 'openai', model: 'gpt-x', reasoningEffort: 'low',
  })
})

test('describeRoute formats provider/model with optional effort', () => {
  assert.equal(describeRoute({ provider: 'acme', model: 'm' }), 'acme/m')
  assert.equal(describeRoute({ provider: 'acme', model: 'm', reasoningEffort: 'high' }), 'acme/m (high)')
  assert.equal(describeRoute({ provider: ' deepseek ', model: ' m ' }), 'deepseek/m')
  assert.equal(describeRoute(undefined), 'unknown')
  assert.equal(describeRoute({ provider: '', model: 'm' }), 'unknown')
})

test('rotateReviewerSeats is a documented non-use stub', () => {
  assert.equal(typeof rotateReviewerSeats, 'function')
  assert.throws(() => rotateReviewerSeats(), /council\.js#planCouncil/)
})


test('an explicit effort is accepted when the catalog has no effort metadata for the route', () => {
  const catalog = [{ provider: 'prov', name: 'P', models: [{ model: 'm1', name: 'M', reasoningEfforts: [] }] }]
  const result = validateSelection({
    selection: { provider: 'prov', model: 'm1', reasoningEffort: 'max' },
    catalog,
    inherited: { provider: 'prov', model: 'm1' },
  })
  assert.equal(result.ok, true, result.message)
  assert.equal(result.route.reasoningEffort, 'max')
  // When metadata exists, a wrong effort is still rejected.
  const strict = validateSelection({
    selection: { provider: 'prov', model: 'm2', reasoningEffort: 'max' },
    catalog: [{ provider: 'prov', name: 'P', models: [{ model: 'm2', name: 'M', reasoningEfforts: ['low'] }] }],
    inherited: { provider: 'prov', model: 'm2' },
  })
  assert.equal(strict.ok, false)
  assert.equal(strict.code, 'UNKNOWN_EFFORT')
})

test('resolveAgentModels validates every non-null agent model and leaves null models to inherit', () => {
  const agents = [
    { agentId: 'correctness', name: 'Correctness', model: { provider: 'acme', model: 'model-pro', reasoningEffort: 'max' } },
    { agentId: 'tests', name: 'Tests', model: null },
    { agentId: 'performance', name: 'Performance', model: { provider: 'openai', model: 'gpt-x' } },
  ]
  const result = resolveAgentModels({ agents, catalog: CATALOG, allowedRoutes: ALLOWED, inherited: INHERITED })
  assert.equal(result.ok, true)
  assert.deepEqual(Object.keys(result.routes).sort(), ['correctness', 'performance'])
  assert.deepEqual({ ...result.routes.correctness }, {
    provider: 'acme', model: 'model-pro', reasoningEffort: 'max',
  })
  assert.deepEqual({ ...result.routes.performance }, { provider: 'openai', model: 'gpt-x' })
  assert.equal(Object.isFrozen(result.routes), true)
  assert.equal(Object.isFrozen(result.routes.correctness), true)
  assert.deepEqual(resolveAgentModels({ agents: [] }), { ok: true, routes: {} })
  assert.deepEqual(resolveAgentModels({ agents: [{ agentId: 'a', model: null }] }), { ok: true, routes: {} })
  assert.deepEqual(resolveAgentModels({}), { ok: true, routes: {} })
})

test('resolveAgentModels reports agent-scoped route errors', () => {
  const unauthorized = resolveAgentModels({
    agents: [{ agentId: 'correctness', model: { provider: 'acme', model: 'model-pro' } }],
    catalog: CATALOG,
    allowedRoutes: [],
    inherited: INHERITED,
  })
  assert.equal(unauthorized.ok, false)
  assert.deepEqual(unauthorized.errors.map(error => [error.agentId, error.code]), [
    ['correctness', 'UNAUTHORIZED_ROUTE'],
  ])

  const unknownModel = resolveAgentModels({
    agents: [{ agentId: 'tests', model: { provider: 'acme', model: 'nope' } }],
    catalog: CATALOG,
    allowedRoutes: ALLOWED,
    inherited: INHERITED,
  })
  assert.equal(unknownModel.ok, false)
  assert.equal(unknownModel.errors[0].agentId, 'tests')
  assert.equal(unknownModel.errors[0].code, 'UNKNOWN_MODEL')
  assert.match(unknownModel.errors[0].message, /does not offer model/)

  const multiple = resolveAgentModels({
    agents: [
      { agentId: 'a', model: { provider: 'nope', model: 'x' } },
      { agentId: 'b', model: { provider: 'openai', model: 'gpt-x' } },
      { agentId: 'c', model: { provider: 'acme', model: 'model-pro' } },
    ],
    catalog: CATALOG,
    allowedRoutes: [{ provider: 'openai', model: 'gpt-x' }],
    inherited: INHERITED,
  })
  assert.equal(multiple.ok, false)
  assert.deepEqual(multiple.errors.map(error => [error.agentId, error.code]), [
    ['a', 'UNKNOWN_PROVIDER'],
    ['c', 'UNAUTHORIZED_ROUTE'],
  ])
})
