/*
 * Model routing / authorization integration test (verify-owned, task-7).
 *
 * Drives the PUBLIC plugin surface (lib/index.js#apply + council_review tool
 * execute) with mock children only. Proves docs/CONTRACTS.md §2 semantics:
 *   - all five roles inherit the calling session's active route by default;
 *   - one per-role catalog override changes only that role;
 *   - a catalog-present but unauthorized route is rejected BEFORE any child
 *     activation (the fake activation count stays 0);
 *   - unknown provider / model / effort and unpaired provider+model are rejected
 *     with clear messages naming role + provider + model;
 *   - changing the parent's model mid-run does not change the captured run
 *     models (snapshot semantics);
 *   - the tool requires a calling agent.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(testDir)

const fakeHome = mkdtempSync(join(tmpdir(), 'council-verify-models-'))
process.env.DSH_HOME = fakeHome
process.env.HOME = fakeHome

const PROVIDERS = [
  {
    id: 'mock',
    name: 'Mock',
    models: [
      { id: 'parent-1', name: 'parent-1', reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'low', name: 'low' }] } },
      { id: 'reviewer-x', name: 'reviewer-x', reasoning: { efforts: [{ id: 'off', name: 'off' }] } },
    ],
  },
  {
    id: 'other',
    name: 'Other',
    models: [{ id: 'alt-1', name: 'alt-1', reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'max', name: 'max' }] } }],
  },
]

const PARENT_ROUTE = { provider: 'mock', model: 'parent-1', reasoningEffort: 'off' }

function promptText(prompt) {
  if (typeof prompt === 'string') return prompt
  if (Array.isArray(prompt)) return prompt.map(block => String(block?.text ?? '')).join('\n')
  return ''
}

/** Role from the host's exact label; prompt fallback. */
function activationRole(options) {
  const label = String(options?.label ?? options?.name ?? '')
  const match = /\br(\d+)\s+(lead|reviewer|security|compiler|worker)\b/i.exec(label)
  if (match) return match[2].toLowerCase()
  const text = `${label}\n${promptText(options?.prompt)}`.toLowerCase()
  if (/compil|consolidat|dedup/.test(text)) return 'compiler'
  if (/worker|revis/.test(text)) return 'worker'
  if (/\blead\b|plan the council/.test(text)) return 'lead'
  if (/security/.test(text)) return 'security'
  return 'reviewer'
}

/** Fake host ctx with mock providers + policy + scripted activations. */
function createHarness({ allowedRoutes = null, onActivation } = {}) {
  const tools = []
  const activations = []
  const projections = new Map()

  const llm = {
    listProviders() { return PROVIDERS.map(({ id, name }) => ({ id, name })) },
    listModels(providerId) {
      const provider = PROVIDERS.find(entry => entry.id === providerId)
      return provider ? provider.models.map(model => ({ provider: providerId, ...model })) : []
    },
    async resolveModelInfo(providerId, modelId) {
      const provider = PROVIDERS.find(entry => entry.id === providerId)
      const model = provider?.models.find(entry => entry.id === modelId)
      if (!model) throw new Error(`unknown model ${providerId}/${modelId}`)
      return { provider: providerId, id: model.id, name: model.name, reasoning: model.reasoning }
    },
  }

  const sessionProjections = {
    register(...args) {
      const key = typeof args[0] === 'string' ? args[0] : args[0]?.key
      const definition = typeof args[0] === 'string' ? args[1] : args[0]
      const handle = {
        key,
        ...(definition && typeof definition === 'object' ? definition : {}),
        stateOf() { return allowedRoutes },
      }
      projections.set(key, handle)
      return handle
    },
    get(key) { return projections.get(key) },
    stateOf() { return allowedRoutes },
  }

  const services = {
    tools: { register(definition) { tools.push(definition); return () => {} } },
    connection: { fetch: { register() { return async () => {} } } },
    llm,
    sessionProjections,
    subagents: {
      startActivation(options) {
        const record = { options, index: activations.length, disposed: false }
        activations.push(record)
        if (typeof onActivation === 'function') onActivation(record)
        const role = activationRole(options)
        record.role = role
        const childId = `mock-child-${activations.length}`
        record.childId = childId
        const dispose = async () => { record.disposed = true }
        let structured
        if (role === 'lead') structured = { council_size: 3, focus: 'correctness,tests' }
        else if (role === 'compiler') structured = { brief: 'no findings left' }
        else if (role === 'worker') structured = { summary: 'noop', patch: 'diff --git a/x b/x\n+1\n' }
        else structured = { verdict: 'approve', summary: 'looks good', findings: [] }
        return {
          childId,
          result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify(structured) }], structured, stopReason: 'completed' }),
          dispose,
        }
      },
    },
  }

  const ctx = {
    ...services,
    get(name) { return services[name] },
    getService(name) { return services[name] },
    inject(names, callback) {
      const dispose = callback(ctx)
      return () => { if (typeof dispose === 'function') dispose() }
    },
    effect(callback) { const dispose = callback(); return () => { if (typeof dispose === 'function') dispose() } },
    on() { return () => {} },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    config: {},
  }
  return { ctx, tools, activations }
}

async function loadCouncilTool(harness) {
  const mod = await import(`${pathToFileURL(join(root, 'lib', 'index.js')).href}?models=${Date.now()}-${Math.random()}`)
  await mod.apply(harness.ctx, { exposeTool: true })
  const tool = harness.tools.find(definition => definition.name === 'council_review')
  assert.ok(tool, 'council_review tool not registered')
  return tool
}

function execContext(agentOptions = { ...PARENT_ROUTE }) {
  return { agent: { session: { id: 'session-models' }, options: agentOptions }, signal: undefined }
}

async function execute(tool, args, exec, ms = 20000) {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`tool.execute did not settle within ${ms}ms`)), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([tool.execute(args, exec), guard])
  } finally {
    clearTimeout(timer)
  }
}

function readRunRecord(runId) {
  const runsDir = join(fakeHome, 'council-review', 'runs')
  let entries = []
  try { entries = readdirSync(runsDir) } catch { /* none yet */ }
  const files = entries.filter(name => name.endsWith('.json'))
  let chosen = files.find(name => name === `${runId}.json`) ?? files.find(name => name.includes(runId))
  if (!chosen && files.length > 0) {
    chosen = files.map(name => ({ name, mtime: statSync(join(runsDir, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime)[0].name
  }
  assert.ok(chosen, `no persisted run record for ${runId}`)
  return JSON.parse(readFileSync(join(runsDir, chosen), 'utf8'))
}

const BASE_ARGS = { proposal: 'add parser', outcome: 'parse rc files', council_size: 3 }

test('models: inheritance, per-role override, authorization, validation (mock only)', async (t) => {
  t.after(() => {
    try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  // ---- 0. execute requires a calling agent ----
  {
    const harness = createHarness()
    const tool = await loadCouncilTool(harness)
    await assert.rejects(() => execute(tool, BASE_ARGS, {}), /agent|session/iu)
    assert.equal(harness.activations.length, 0, 'no child may activate without a calling agent')
  }

  // ---- 1. Default inheritance for all five roles ----
  {
    const harness = createHarness({ allowedRoutes: null })
    const tool = await loadCouncilTool(harness)
    const value = await execute(tool, { ...BASE_ARGS }, execContext())
    assert.equal(value.status, 'approved', `expected approved run, got ${value.status}: ${value.summary}`)
    const record = readRunRecord(value.runId)
    assert.ok(record.models, 'run record has no models map')
    for (const role of ['lead', 'reviewer', 'security', 'compiler', 'worker']) {
      const route = record.models[role]
      assert.ok(route, `run models.${role} missing`)
      assert.equal(route.provider, 'mock', `role ${role} did not inherit parent provider`)
      assert.equal(route.model, 'parent-1', `role ${role} did not inherit parent model`)
    }
    assert.equal(record.models.inherited, true, 'models.inherited marker must be true')
    // Activation-side evidence: every activated child got the inherited route.
    for (const activation of harness.activations) {
      const options = activation.options ?? {}
      const route = options.agentOptions ?? options
      assert.equal(route.provider ?? route.model?.provider, 'mock', `activation ${activation.childId} lost the inherited route`)
    }
  }

  // ---- 2. Per-role override changes only that role ----
  {
    const harness = createHarness({ allowedRoutes: [{ provider: 'other', model: 'alt-1' }] })
    const tool = await loadCouncilTool(harness)
    const value = await execute(tool, {
      ...BASE_ARGS,
      models: { reviewer: { provider: 'other', model: 'alt-1', reasoning_effort: 'max' } },
    }, execContext())
    assert.equal(value.status, 'approved', `override run failed: ${value.status} ${value.summary}`)
    const record = readRunRecord(value.runId)
    const reviewer = record.models.reviewer
    assert.equal(reviewer.provider, 'other', 'reviewer override provider not applied')
    assert.equal(reviewer.model, 'alt-1', 'reviewer override model not applied')
    assert.equal(reviewer.reasoningEffort, 'max', 'reviewer override effort not applied')
    for (const role of ['lead', 'security', 'compiler', 'worker']) {
      assert.equal(record.models[role].provider, 'mock', `role ${role} wrongly switched provider`)
      assert.equal(record.models[role].model, 'parent-1', `role ${role} wrongly switched model`)
    }
    assert.equal(record.models.inherited, false, 'models.inherited must be false when an override is used')
  }

  // ---- 3. Catalog-present but unauthorized route: rejected BEFORE activation ----
  {
    const harness = createHarness({ allowedRoutes: [{ provider: 'mock', model: 'parent-1' }] })
    const tool = await loadCouncilTool(harness)
    await assert.rejects(
      () => execute(tool, {
        ...BASE_ARGS,
        models: { reviewer: { provider: 'mock', model: 'reviewer-x' } },
      }, execContext()),
      error => {
        const message = String(error?.message ?? error)
        assert.match(message, /reviewer/iu, 'rejection must name the role')
        assert.match(message, /mock/iu, 'rejection must name the provider')
        assert.match(message, /reviewer-x/iu, 'rejection must name the model')
        assert.match(message, /authoriz|not allowed|permitted/iu, 'rejection must explain authorization')
        return true
      },
    )
    assert.equal(harness.activations.length, 0, 'unauthorized route must be rejected before any child activation')
  }

  // ---- 4. Unknown provider / model / effort ----
  {
    const harness = createHarness({ allowedRoutes: null })
    const tool = await loadCouncilTool(harness)
    const cases = [
      { models: { reviewer: { provider: 'nope', model: 'x' } }, pattern: /nope/u, label: 'provider' },
      { models: { reviewer: { provider: 'mock', model: 'ghost' } }, pattern: /ghost/u, label: 'model' },
      { models: { reviewer: { provider: 'mock', model: 'parent-1', reasoning_effort: 'max' } }, pattern: /max/u, label: 'effort' },
    ]
    for (const entry of cases) {
      await assert.rejects(
        () => execute(tool, { ...BASE_ARGS, ...entry }, execContext()),
        error => {
          const message = String(error?.message ?? error)
          assert.match(message, entry.pattern, `unknown ${entry.label} not named in rejection`)
          assert.match(message, /reviewer/iu, `unknown ${entry.label} rejection must name the role`)
          return true
        },
        `unknown ${entry.label} should be rejected`,
      )
      assert.equal(harness.activations.length, 0, `unknown ${entry.label} must be rejected before activation`)
    }
    // Unknown effort on the inherited model id (catalog model with only 'off','low').
    await assert.rejects(
      () => execute(tool, {
        ...BASE_ARGS,
        models: { security: { provider: 'mock', model: 'parent-1', reasoning_effort: 'max' } },
      }, execContext()),
      error => {
        const message = String(error?.message ?? error)
        assert.match(message, /max/u)
        assert.match(message, /security/iu)
        return true
      },
    )
    assert.equal(harness.activations.length, 0)
  }

  // ---- 5. provider+model pairing enforced ----
  {
    const harness = createHarness({ allowedRoutes: null })
    const tool = await loadCouncilTool(harness)
    await assert.rejects(
      () => execute(tool, { ...BASE_ARGS, models: { reviewer: { provider: 'mock' } } }, execContext()),
      error => /provider|model|together/iu.test(String(error?.message ?? error)),
    )
    await assert.rejects(
      () => execute(tool, { ...BASE_ARGS, models: { worker: { model: 'parent-1' } } }, execContext()),
      error => /provider|model|together/iu.test(String(error?.message ?? error)),
    )
    await assert.rejects(
      () => execute(tool, { ...BASE_ARGS, models: { reviewer: { reasoning_effort: 'off' } } }, execContext()),
      error => /provider|model|together/iu.test(String(error?.message ?? error)),
    )
    assert.equal(harness.activations.length, 0, 'unpaired selection must be rejected before activation')
  }

  // ---- 6. Parent model change mid-run has no effect on captured run models ----
  {
    const parentOptions = { ...PARENT_ROUTE }
    let mutated = false
    const harness = createHarness({
      allowedRoutes: null,
      onActivation: () => {
        if (!mutated) {
          mutated = true
          parentOptions.provider = 'other'
          parentOptions.model = 'alt-1'
          parentOptions.reasoningEffort = 'max'
        }
      },
    })
    const tool = await loadCouncilTool(harness)
    const value = await execute(tool, { ...BASE_ARGS }, execContext(parentOptions))
    assert.equal(mutated, true, 'test did not mutate the parent route mid-run')
    const record = readRunRecord(value.runId)
    for (const role of ['lead', 'reviewer', 'security', 'compiler', 'worker']) {
      assert.equal(record.models[role].provider, 'mock', `role ${role} changed when the parent route changed mid-run`)
      assert.equal(record.models[role].model, 'parent-1', `role ${role} model changed when the parent route changed mid-run`)
    }
    // Children activated after the mutation still got the captured route.
    const laterActivations = harness.activations.slice(1)
    assert.ok(laterActivations.length > 0, 'no child activated after the mutation')
    for (const activation of laterActivations) {
      const route = activation.options?.agentOptions ?? activation.options ?? {}
      assert.equal(route.provider ?? route.model?.provider, 'mock', 'post-mutation activation used the new parent route')
    }
  }
})
