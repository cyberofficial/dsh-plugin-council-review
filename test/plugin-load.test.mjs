/*
 * Plugin load test (verify-owned, task-7).
 *
 * Loads the host half the way DSH's plugin loader does — dynamic `import` of
 * `lib/index.js`, then `apply(stubCtx, config)` — and asserts the public
 * surface from docs/CONTRACTS.md §6/§7:
 *   - exactly one `council_review` tool registered via ctx.tools.register;
 *   - parameter schema is closed, requires proposal+outcome, and enforces the
 *     provider+model pairing for every role route;
 *   - the plugin API routes exist for /config (GET+POST), /runs,
 *     /runs/<runId>, /progress;
 *   - apply never throws, cleanup through ctx.effect works;
 *   - output.render turns the tool value into the markdown report.
 *
 * Mock only: fake Cordis ctx; no network, no real model calls, temp DSH home.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(testDir)

/** Isolate every store the plugin may touch into a throwaway home. */
const fakeHome = mkdtempSync(join(tmpdir(), 'council-verify-load-'))
process.env.HOME = fakeHome
process.env.DSH_HOME = fakeHome
process.env.DSH_CONFIG_DIR = join(fakeHome, '.dsh')

/** Fake Cordis context that records what the plugin registers. */
function createHostCtx({ failActivation = false } = {}) {
  const tools = []
  const skills = []
  const routes = []
  const effects = []
  const activations = []
  const services = {
    skills: {
      register(definition) {
        skills.push(definition)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    connection: {
      fetch: {
        register(definition) {
          routes.push(definition)
          return () => {}
        },
      },
    },
    subagents: {
      async startActivation(options) {
        activations.push(options)
        if (failActivation) throw new Error('unexpected child activation in load test')
        return {
          childId: `child-${activations.length}`,
          result: Promise.resolve({ output: '', text: '' }),
          dispose() {},
        }
      },
    },
    llm: {
      listProviders() { return [] },
      listModels() { return [] },
      async resolveModelInfo() { throw new Error('unknown model') },
    },
    subagentModelSelection: { allowedRoutes: () => undefined },
    webServer: {},
  }
  const ctx = {
    ...services,
    get(name) { return services[name] },
    getService(name) { return services[name] },
    provide(name, value) { services[name] = value },
    inject(names, callback) {
      const dispose = callback(ctx)
      if (typeof dispose === 'function') effects.push({ label: `inject:${[].concat(names).join(',')}`, dispose })
      return () => {}
    },
    effect(callback, label) {
      const dispose = callback()
      effects.push({ label, dispose })
      return () => {}
    },
    on() { return () => {} },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    config: {},
  }
  return { ctx, tools, skills, routes, effects, activations, services }
}

/** Load the host half as a fresh ESM module. */
async function loadHostModule() {
  return import(`${pathToFileURL(join(root, 'lib', 'index.js')).href}?load-test=${Date.now()}`)
}

/** Collect every path string a route definition may use. */
function routePaths(definition) {
  const path = definition.path ?? definition.route ?? definition.url ?? ''
  const list = Array.isArray(path) ? path : [path]
  return list.map(value => String(value))
}

/** Tiny JSON-Schema `required` check used to prove the schema rejects input. */
function missingRequired(schema, value) {
  const missing = []
  for (const key of schema.required ?? []) {
    if (!(key in value)) missing.push(key)
  }
  return missing
}

test('plugin load: apply registers the council_review tool, routes and schema', async (t) => {
  mkdirSync(join(fakeHome, '.dsh', 'council-review'), { recursive: true })
  t.after(() => {
    try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  const mod = await loadHostModule()
  assert.ok(mod.inject, 'lib/index.js must export `inject`')
  for (const service of ['tools', 'skills', 'subagents', 'llm', 'connection']) {
    assert.ok(mod.inject.includes(service), `inject must include "${service}"`)
  }
  assert.ok(!mod.inject.includes('sessionProjections'), 'sessionProjections is no longer an injected service')
  assert.equal(typeof mod.apply, 'function', 'lib/index.js must export apply(ctx, config)')

  const harness = createHostCtx()
  // Cordis treats a plugin apply() result as a disposer: resolving to a value
  // throws `Invalid effect` and fails activation (the DSH "Problem: Invalid
  // effect" regression). The entry must resolve to nothing.
  const applyProbe = createHostCtx()
  const applyResult = await mod.apply(applyProbe.ctx, {})
  assert.equal(applyResult, undefined, 'apply() must resolve to undefined for Cordis')
  await mod.apply(harness.ctx, {})
  const summaryHarness = createHostCtx()
  const applySummary = await mod.registerHost(summaryHarness.ctx, {})
  assert.deepEqual(applySummary, { skill: true, tool: true, routes: 4 }, 'registerHost() must register the skill, the tool and the API routes')

  // 0. The user-facing entry point is the skill: the model loads it, then calls
  //    the council_review tool (whose row and room stream live in the chat).
  const councilSkills = harness.skills.filter(definition => definition.name === 'council-review')
  assert.equal(councilSkills.length, 1, 'expected exactly one council-review entry skill')
  assert.equal(harness.skills.length, 4, 'expected the entry skill plus three role protocol skills')
  assert.deepEqual(harness.skills.map(skill => skill.name).sort(), [
    'council-review', 'council-review-compiler', 'council-review-seat', 'council-review-worker',
  ])
  const skill = councilSkills[0]
  assert.ok(typeof skill.description === 'string' && skill.description.length > 20, 'skill description missing')
  assert.ok(typeof skill.content === 'string' && /council_review/u.test(skill.content), 'skill must document the council_review call')
  assert.equal(skill.invocation?.modelInvocable, true, 'skill must be model-invocable')

  // 1. The model-facing tool is registered by default.
  const councilTools = harness.tools.filter(definition => definition.name === 'council_review')
  assert.equal(councilTools.length, 1, `expected exactly one council_review tool, got ${harness.tools.length} tools`)
  const tool = councilTools[0]
  assert.ok(typeof tool.description === 'string' && tool.description.length > 20, 'tool description missing')
  assert.equal(typeof tool.execute, 'function', 'tool.execute missing')
  assert.equal(typeof tool.output?.render, 'function', 'tool.output.render missing')
  assert.ok(tool.output?.schema && typeof tool.output.schema === 'object', 'tool.output.schema missing (DSH tools.register throws without it)')
  assert.equal(tool.output.schema.type, 'object', 'tool.output.schema must be an object schema')

  // 2. Parameter schema is closed and requires proposal + outcome.
  const schema = tool.parameters
  assert.ok(schema && typeof schema === 'object', 'tool.parameters missing')
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false, 'tool schema must be closed')
  assert.deepEqual(missingRequired(schema, { proposal: 'p', outcome: 'o' }), [])
  assert.ok((schema.required ?? []).includes('proposal'), 'proposal must be required')
  assert.ok((schema.required ?? []).includes('outcome'), 'outcome must be required')
  assert.deepEqual(missingRequired(schema, {}), ['proposal', 'outcome'])
  assert.deepEqual(schema.properties.mode.enum, ['proposal', 'code', 'qa', 'auto'])
  assert.equal(schema.properties.council_size.type, 'integer')
  assert.equal(schema.properties.rounds.type, 'integer')
  assert.equal(schema.properties.authorized_paths.type, 'array')

  // 3. Every role route requires provider+model together (pairing enforced).
  const modelsSchema = schema.properties.models
  assert.ok(modelsSchema, 'models schema missing')
  assert.equal(modelsSchema.additionalProperties, false)
  for (const role of ['lead', 'reviewer', 'security', 'compiler', 'worker']) {
    const routeSchema = modelsSchema.properties[role]
    assert.ok(routeSchema, `models.${role} schema missing`)
    assert.equal(routeSchema.additionalProperties, false, `models.${role} must be closed`)
    assert.deepEqual(routeSchema.required, ['provider', 'model'], `models.${role} must require provider+model`)
    assert.deepEqual(missingRequired(routeSchema, { provider: 'p' }), ['model'])
    assert.deepEqual(missingRequired(routeSchema, { model: 'm' }), ['provider'])
  }

  // 4. Plugin API routes: DSH requires exact /api/... paths, no path parameters.
  assert.ok(harness.routes.length >= 4, `expected at least 4 API routes, got ${harness.routes.length}`)
  const allPaths = harness.routes.flatMap(routePaths)
  const base = '/api/plugins/dsh-plugin-council-review'
  for (const path of allPaths) {
    assert.ok(path.startsWith(`${base}/`), `route path must live under ${base}: ${path}`)
    assert.doesNotMatch(path, /[:*{]|\/\//u, `route path must be exact (no parameters): ${path}`)
  }
  const hasEndpoint = (suffix) => allPaths.some(path => path === `${base}${suffix}` || path.endsWith(suffix))
  assert.ok(hasEndpoint('/config'), `missing /config route: ${allPaths.join(', ')}`)
  assert.ok(hasEndpoint('/runs'), `missing /runs route: ${allPaths.join(', ')}`)
  assert.ok(hasEndpoint('/progress'), `missing /progress route: ${allPaths.join(', ')}`)
  for (const route of harness.routes) {
    assert.equal(typeof route.fetch, 'function', `route ${routePaths(route).join(',')} has no fetch handler`)
    assert.equal(route.requestBody, 'buffered', `route ${routePaths(route).join(',')} must buffer the request body`)
  }

  // GET+POST on /config: either one route with both methods or two routes.
  const configRoutes = harness.routes.filter(route => routePaths(route).some(path => path.endsWith('/config')))
  const configMethods = new Set(
    configRoutes
      .flatMap(route => (Array.isArray(route.methods) ? route.methods : [route.methods]))
      .map(method => String(method).toUpperCase()),
  )
  assert.ok(configMethods.has('GET'), '/config must accept GET')
  assert.ok(configMethods.has('POST'), '/config must accept POST')

  // 4b. GET /config returns the full settings document + defaults (CONTRACTS §1).
  const getConfig = configRoutes.find(route =>
    (Array.isArray(route.methods) ? route.methods : [route.methods]).map(String).map(m => m.toUpperCase()).includes('GET'))
  const configPath = routePaths(getConfig).find(path => path.endsWith('/config'))
  const response = await getConfig.fetch(new Request(`http://localhost${configPath}`, { method: 'GET' }))
  assert.ok(response instanceof Response, '/config fetch must return a Response')
  assert.equal(response.status, 200, '/config GET must succeed')
  const payload = await response.json()
  for (const key of ['config', 'defaults', 'catalog', 'allowedRoutes']) {
    assert.ok(Object.hasOwn(payload, key), `GET /config missing "${key}"`)
  }
  const defaults = payload.defaults
  assert.equal(defaults.minSeats, 3, 'default minSeats must be 3')
  assert.equal(defaults.maxSeats, 7, 'default maxSeats must be 7')
  assert.equal(defaults.securityWeight, 2, 'default securityWeight must be 2')
  assert.equal(defaults.maxRounds, 1, 'default maxRounds must be 1')
  assert.equal(defaults.concurrency, 3, 'default concurrency must be 3')
  assert.equal(defaults.defaultMode, 'auto', 'default defaultMode must be auto')
  assert.equal(defaults.codeReviewDefault, 'patch', 'default code review must be read-only patch')
  assert.equal(defaults.requireAuthorizedPaths, true, 'authorized paths required by default')
  assert.ok(Array.isArray(payload.catalog), 'catalog must be an array')

  // 4c. securityWeight is a validated bounded setting [2,3]; the vote lock is NOT configurable.
  const postConfig = configRoutes.find(route =>
    (Array.isArray(route.methods) ? route.methods : [route.methods]).map(String).map(m => m.toUpperCase()).includes('POST'))
  const postPath = routePaths(postConfig).find(path => path.endsWith('/config'))
  const postConfigValue = async (value) => {
    const response = await postConfig.fetch(new Request(`http://localhost${postPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { securityWeight: value } }),
    }))
    return { status: response.status, payload: await response.json() }
  }
  const weightOne = await postConfigValue(1)
  assert.equal(weightOne.status, 400, 'securityWeight 1 must be rejected with HTTP 400')
  const weightTwo = await postConfigValue(2)
  assert.equal(weightTwo.status, 200, 'securityWeight 2 must be accepted')
  assert.equal(weightTwo.payload.config.securityWeight, 2)
  const weightThree = await postConfigValue(3)
  assert.equal(weightThree.status, 200, 'securityWeight 3 must be accepted')
  assert.equal(weightThree.payload.config.securityWeight, 3)
  // The approval lock (approvedWeight*4 > totalWeight*3) is a fixed product rule, not a setting.
  for (const key of ['threshold', 'approvalThreshold', 'approvedWeightThreshold', 'securityWeightFixed']) {
    assert.ok(!Object.hasOwn(payload.defaults, key), `approval lock must not be configurable via "${key}"`)
  }
  assert.equal(defaults.securityWeight, 2, 'default securityWeight stays 2')

  // 5. output.render returns the markdown report (string or ContentBlock[]).
  const rendered = tool.output.render({}, {
    runId: 'run-1',
    status: 'approved',
    report: '# Council report\n\napproved',
    summary: 'approved',
  })
  if (typeof rendered === 'string') {
    assert.match(rendered, /Council report/u)
  } else {
    assert.ok(Array.isArray(rendered), 'output.render must return text or ContentBlock[]')
    const text = rendered.map(block => block?.text ?? '').join('\n')
    assert.match(text, /Council report/u, 'output.render dropped the report markdown')
  }

  // 6. Cleanup: run every registered effect disposer; none may throw.
  for (const entry of harness.effects) {
    if (typeof entry.dispose === 'function') assert.doesNotThrow(() => entry.dispose(), 'effect disposer threw')
  }

  // 7. No child activation may happen at load time.
  assert.equal(harness.activations.length, 0, 'apply() must not activate children')
  assert.equal(harness.tools.length, 1, `expected exactly one council tool, got ${harness.tools.map(t => t.name).join(',')}`)
})
