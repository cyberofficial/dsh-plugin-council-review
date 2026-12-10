/**
 * Plugin API route tests (mock Fetch registry, temp DSH home).
 * Verifies registration, payload shapes, validation errors and 404 semantics.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ROUTE_PATHS, handleApiRequest, registerCouncilRoutes,
} from '../lib/host/routes.js'
import { DEFAULT_PROMPTS } from '../lib/engine/prompts.js'
import { newRunId, writeRun } from '../lib/host/run-store.js'
import { defaultSettings, loadSettings } from '../lib/host/settings-store.js'

/** Fresh isolated DSH home per test. */
async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'council-routes-'))
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) }
}

/** Stub Context exposing only the connection fetch registry. */
function makeCtx() {
  const routes = []
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return async () => {}
        },
      },
    },
    get(name) {
      return ctx[name]
    },
  }
  return { ctx, routes }
}

/** Catalog fixture matching the engine/host catalog shape. */
const CATALOG = [{
  provider: 'prov',
  name: 'Provider',
  models: [
    { model: 'm1', name: 'Model One', reasoningEfforts: ['off', 'high'] },
    { model: 'm2', name: 'Model Two', reasoningEfforts: [] },
  ],
}]

/** Invoke the route handler by full URL. */
async function call(handler, path, init) {
  return handler(new Request(`http://localhost${path}`, init))
}

/** Build a run document fixture. */
function runFixture({ runId, status = 'approved', sessionId = 'sess-1', title = 'fixture' }) {
  return {
    runId,
    title,
    status,
    sessionId,
    mode: 'proposal',
    round: 2,
    maxRounds: 3,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    report: '# Council Review — fixture',
    council: { size: 3, totalWeight: 4, threshold: 0.75, seats: [] },
    seats: [],
    voteRounds: [{
      round: 1,
      revisionId: 'rev-1',
      tally: {
        revisionId: 'rev-1', totalWeight: 4, approvedWeight: 4, approved: true, threshold: 0.75,
      },
      votes: [],
      decision: 'approved',
    }],
    timeline: [
      { seq: 1, at: '2026-01-01T00:00:00.000Z', phase: 'planning', message: 'plan', round: 0 },
      { seq: 2, at: '2026-01-01T00:00:01.000Z', phase: 'reviewing', message: 'review', round: 1 },
      { seq: 3, at: '2026-01-01T00:00:02.000Z', phase: 'approved', message: 'approved', round: 1 },
    ],
    seq: 3,
  }
}

test('registerCouncilRoutes registers the four exact /api routes', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, routes } = makeCtx()
    const disposers = registerCouncilRoutes(ctx, { home, catalog: async () => CATALOG })
    assert.equal(routes.length, 4)
    assert.equal(disposers.length, 4)
    assert.deepEqual(routes.map(route => route.path), [
      '/api/plugins/dsh-plugin-council-review/config',
      '/api/plugins/dsh-plugin-council-review/runs',
      '/api/plugins/dsh-plugin-council-review/progress',
      '/api/plugins/dsh-plugin-council-review/cancel',
    ])
    assert.deepEqual(routes[0].methods, ['GET', 'POST'])
    assert.deepEqual(routes[1].methods, ['GET'])
    assert.deepEqual(routes[2].methods, ['GET'])
    assert.deepEqual(routes[3].methods, ['POST'])
    for (const route of routes) {
      assert.match(route.path, /^\/api\//)
      assert.equal(route.requestBody, 'buffered')
      assert.equal(typeof route.fetch, 'function')
    }
    // Base and suffix facts.
    assert.equal(ROUTE_PATHS.config, '/api/plugins/dsh-plugin-council-review/config')
  } finally {
    await cleanup()
  }
})

test('GET /config returns config, defaults, catalog, allowedRoutes and promptPlaceholders', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const response = await call(
      request => handleApiRequest(request, { home, catalog: async () => CATALOG }),
      ROUTE_PATHS.config,
    )
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(Object.keys(body).sort(), ['activeCouncils', 'allowedRoutes', 'catalog', 'config', 'defaultAgents', 'defaults', 'maxConcurrentCouncils', 'promptPlaceholders'])
    assert.deepEqual(body.config, defaultSettings())
    assert.deepEqual(body.defaults, { ...defaultSettings(), prompts: DEFAULT_PROMPTS }, 'defaults must ship the prompt text the editor shows')
    // Shipped seat-agent catalogue for the settings roster editor.
    assert.deepEqual(body.defaultAgents.map(agent => agent.id), [
      'correctness', 'compatibility', 'tests', 'maintenance', 'performance', 'api-design', 'data-handling',
    ])
    for (const agent of body.defaultAgents) {
      assert.deepEqual(Object.keys(agent).sort(), ['brief', 'id', 'name'])
      assert.equal(typeof agent.name, 'string')
      assert.equal(agent.brief.length > 0, true)
    }
    assert.deepEqual(body.config.agents.defaults, Object.fromEntries(body.defaultAgents.map(agent => [agent.id, true])))
    assert.deepEqual(body.config.agents.custom, [])
    assert.deepEqual(body.catalog, CATALOG)
    assert.equal(body.allowedRoutes, null)
    assert.equal(body.activeCouncils, 0)
    assert.equal(body.maxConcurrentCouncils, 64)
    assert.deepEqual(Object.keys(body.promptPlaceholders).sort(), ['compiler', 'lead', 'reviewer', 'security', 'worker'])
    assert.ok(Array.isArray(body.promptPlaceholders.reviewer))
    assert.ok(body.promptPlaceholders.reviewer.length > 0)
  } finally {
    await cleanup()
  }
})

test('POST /config validates, deep-merges and persists; reset restores defaults', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const handler = request => handleApiRequest(request, { home })
    const okResponse = await call(handler, ROUTE_PATHS.config, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        config: {
          minSeats: 5,
          maxSeats: 7,
          roleModels: { reviewer: { provider: 'prov', model: 'm1' } },
          prompts: { worker: 'Custom worker prompt for {{outcome}}' },
        },
      }),
    })
    assert.equal(okResponse.status, 200)
    const okBody = await okResponse.json()
    assert.equal(okBody.saved, true)
    assert.equal(okBody.config.minSeats, 5)
    assert.equal(okBody.config.roleModels.lead, null, 'per-key merge keeps untouched roles')
    assert.deepEqual(okBody.config.roleModels.reviewer, { provider: 'prov', model: 'm1' })
    assert.equal(okBody.config.prompts.worker, 'Custom worker prompt for {{outcome}}')
    assert.equal(okBody.config.prompts.lead, null)

    const reloaded = await (await call(handler, ROUTE_PATHS.config)).json()
    assert.equal(reloaded.config.minSeats, 5)
    assert.deepEqual(reloaded.allowedRoutes, [{ provider: 'prov', model: 'm1' }])

    const badEven = await call(handler, ROUTE_PATHS.config, {
      method: 'POST',
      body: JSON.stringify({ config: { maxSeats: 6 } }),
    })
    assert.equal(badEven.status, 400)
    const badEvenBody = await badEven.json()
    assert.equal(typeof badEvenBody.error, 'string')
    assert.ok(Array.isArray(badEvenBody.fields))
    assert.ok(badEvenBody.fields.some(field => field.path === 'maxSeats' && typeof field.message === 'string'))

    const badWeight = await call(handler, ROUTE_PATHS.config, {
      method: 'POST',
      body: JSON.stringify({ config: { securityWeight: 1 } }),
    })
    assert.equal(badWeight.status, 400)
    const badWeightBody = await badWeight.json()
    assert.ok(badWeightBody.fields.some(field => field.path === 'securityWeight'))

    const badJson = await call(handler, ROUTE_PATHS.config, { method: 'POST', body: '{not json' })
    assert.equal(badJson.status, 400)

    const resetResponse = await call(handler, ROUTE_PATHS.config, {
      method: 'POST',
      body: JSON.stringify({ reset: true }),
    })
    assert.equal(resetResponse.status, 200)
    const resetBody = await resetResponse.json()
    assert.deepEqual(resetBody.config, defaultSettings())
  } finally {
    await cleanup()
  }
})

test('GET /runs lists summaries, filters by sessionId, and returns run detail by runId', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const handler = request => handleApiRequest(request, { home })
    const empty = await (await call(handler, ROUTE_PATHS.runs)).json()
    assert.deepEqual(empty, { runs: [] })

    const firstId = newRunId(new Date('2026-01-01T00:00:00.000Z'))
    const secondId = newRunId(new Date('2026-01-02T00:00:00.000Z'))
    await writeRun(runFixture({ runId: firstId, sessionId: 'sess-1' }), { home })
    await writeRun(runFixture({ runId: secondId, status: 'round-limit', sessionId: 'sess-2' }), { home })

    const listed = await (await call(handler, ROUTE_PATHS.runs)).json()
    assert.equal(listed.runs.length, 2)
    assert.deepEqual(Object.keys(listed.runs[0]).sort(), [
      'approved', 'approvedWeight', 'background', 'cancelled', 'completionDelivered', 'createdAt', 'finishedAt', 'maxRounds', 'mode', 'openable',
      'round', 'roundsAuto', 'runId', 'seats', 'sessionId', 'status', 'title', 'totalWeight', 'updatedAt',
    ].sort())
    assert.equal(listed.runs[0].runId, secondId, 'newest first')
    assert.equal(listed.runs[0].status, 'round-limit')

    const filtered = await (await call(handler, `${ROUTE_PATHS.runs}?sessionId=sess-1`)).json()
    assert.equal(filtered.runs.length, 1)
    assert.equal(filtered.runs[0].runId, firstId)

    const detail = await call(handler, `${ROUTE_PATHS.runs}?runId=${firstId}`)
    assert.equal(detail.status, 200)
    const detailBody = await detail.json()
    assert.equal(detailBody.run.runId, firstId)
    assert.equal(detailBody.run.status, 'approved')
    assert.equal(detailBody.run.seats.length, 0)

    const unknown = await call(handler, `${ROUTE_PATHS.runs}?runId=${newRunId()}`)
    assert.equal(unknown.status, 404)
    assert.equal(typeof (await unknown.json()).error, 'string')
  } finally {
    await cleanup()
  }
})

test('GET /progress filters by afterSeq and reports 400/404 correctly', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const handler = request => handleApiRequest(request, { home })
    const runId = newRunId(new Date('2026-01-03T00:00:00.000Z'))
    await writeRun(runFixture({ runId }), { home })

    const all = await (await call(handler, `${ROUTE_PATHS.progress}?runId=${runId}&afterSeq=0`)).json()
    assert.equal(all.seq, 3)
    assert.deepEqual(all.events.map(event => event.seq), [1, 2, 3])

    const later = await (await call(handler, `${ROUTE_PATHS.progress}?runId=${runId}&afterSeq=1`)).json()
    assert.equal(later.seq, 3)
    assert.deepEqual(later.events.map(event => event.seq), [2, 3])

    const none = await (await call(handler, `${ROUTE_PATHS.progress}?runId=${runId}&afterSeq=99`)).json()
    assert.deepEqual(none.events, [])

    const missingId = await call(handler, ROUTE_PATHS.progress)
    assert.equal(missingId.status, 400)

    const badAfter = await call(handler, `${ROUTE_PATHS.progress}?runId=${runId}&afterSeq=-2`)
    assert.equal(badAfter.status, 400)

    const unknown = await call(handler, `${ROUTE_PATHS.progress}?runId=${newRunId()}`)
    assert.equal(unknown.status, 404)
  } finally {
    await cleanup()
  }
})

test('unknown route or unsupported method is a JSON 404/405', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const handler = request => handleApiRequest(request, { home })
    const unknown = await call(handler, '/api/plugins/dsh-plugin-council-review/nope')
    assert.equal(unknown.status, 404)
    assert.equal(typeof (await unknown.json()).error, 'string')
    const badMethod = await call(handler, ROUTE_PATHS.runs, { method: 'POST', body: '{}' })
    assert.equal(badMethod.status, 404)
  } finally {
    await cleanup()
  }
})

test('seat-agent settings validate defaults toggles and the custom roster', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const handler = request => handleApiRequest(request, { home })
    const post = (config) => call(handler, ROUTE_PATHS.config, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config }),
    })
    const postErrorPaths = async (config) => {
      const response = await post(config)
      assert.equal(response.status, 400, `expected a 400 for ${JSON.stringify(config)}`)
      const body = await response.json()
      return { paths: Array.isArray(body.fields) ? body.fields.map(field => field.path) : [], body }
    }

    // 1. A valid roster: toggle one default off, add one custom agent with a model.
    const ok = await post({
      agents: {
        defaults: { performance: false },
        custom: [{
          id: 'perf-review',
          name: 'Perf Reviewer',
          brief: 'look for hot paths',
          model: { provider: 'prov', model: 'm2' },
          enabled: true,
        }],
      },
    })
    assert.equal(ok.status, 200)
    const saved = (await ok.json()).config
    assert.equal(saved.agents.defaults.performance, false)
    assert.equal(saved.agents.defaults.correctness, true)
    assert.deepEqual(saved.agents.custom, [{
      id: 'perf-review',
      name: 'Perf Reviewer',
      brief: 'look for hot paths',
      model: { provider: 'prov', model: 'm2' },
      enabled: true,
    }])

    // 2. A legacy document without `agents` normalizes to all defaults + no custom.
    await writeFile(join(home, 'council-review', 'settings.json'), JSON.stringify({ minSeats: 5, maxSeats: 7 }))
    const legacy = await loadSettings({ home })
    assert.equal(legacy.minSeats, 5)
    assert.deepEqual(Object.keys(legacy.agents.defaults).sort(), [
      'api-design', 'compatibility', 'correctness', 'data-handling', 'maintenance', 'performance', 'tests',
    ])
    for (const enabled of Object.values(legacy.agents.defaults)) assert.equal(enabled, true)
    assert.deepEqual(legacy.agents.custom, [])

    // 3. Rejections carry field paths the settings editor can map to the Agents tab.
    const unknownDefault = await postErrorPaths({ agents: { defaults: { nope: true } } })
    assert.ok(unknownDefault.paths.includes('agents.defaults.nope'))
    const nonBooleanToggle = await postErrorPaths({ agents: { defaults: { tests: 'yes' } } })
    assert.ok(nonBooleanToggle.paths.includes('agents.defaults.tests'))
    const badShape = await postErrorPaths({ agents: { custom: 'not-an-array' } })
    assert.ok(badShape.paths.includes('agents.custom'))
    const badSlug = await postErrorPaths({ agents: { custom: [{ id: 'Bad Id', name: 'Bad', brief: 'b' }] } })
    assert.ok(badSlug.paths.includes('agents.custom[0].id'))
    const defaultIdCollision = await postErrorPaths({ agents: { custom: [{ id: 'tests', name: 'My Tests', brief: 'b' }] } })
    assert.ok(defaultIdCollision.paths.includes('agents.custom[0].id'))
    const duplicateId = await postErrorPaths({
      agents: {
        custom: [
          { id: 'dup', name: 'One', brief: 'b' },
          { id: 'dup', name: 'Two', brief: 'b' },
        ],
      },
    })
    assert.ok(duplicateId.paths.includes('agents.custom[1].id'))
    const duplicateName = await postErrorPaths({
      agents: {
        custom: [
          { id: 'one', name: 'Same Name', brief: 'b' },
          { id: 'two', name: 'same name', brief: 'b' },
        ],
      },
    })
    assert.ok(duplicateName.paths.includes('agents.custom[1].name'))
    const tooMany = await postErrorPaths({
      agents: {
        custom: Array.from({ length: 33 }, (_, index) => ({ id: `agent-${index}`, name: `Agent ${index}`, brief: 'b' })),
      },
    })
    assert.ok(tooMany.paths.includes('agents.custom'))
    const badEnabled = await postErrorPaths({ agents: { custom: [{ id: 'x', name: 'X', brief: 'b', enabled: 'yes' }] } })
    assert.ok(badEnabled.paths.includes('agents.custom[0].enabled'))
    const badModel = await postErrorPaths({ agents: { custom: [{ id: 'x', name: 'X', brief: 'b', model: { provider: '', model: 'm1' } }] } })
    assert.ok(badModel.paths.includes('agents.custom[0].model.provider'))
  } finally {
    await cleanup()
  }
})
