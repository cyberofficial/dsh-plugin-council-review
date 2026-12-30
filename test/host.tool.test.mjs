/**
 * `council_review` tool registration + execute wiring tests (mock activations only).
 * No real model call, no network, no DSH home writes (settle in a temp dir).
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, registerHost, TOOL_NAME, TOOL_PARAMETERS } from '../lib/index.js'
import { buildVote } from '../lib/host/run.js'
import { ROUTE_PATHS } from '../lib/host/routes.js'
import { defaultSettings } from '../lib/host/settings-store.js'

/** Parse the deterministic activation label. */
function parseLabel(label) {
  const match = /^council-review (\S+) r(\d+) (lead|reviewer|security|compiler|worker)(?: (\S+))?$/.exec(String(label))
  if (match === null) return undefined
  return { runId: match[1], round: Number(match[2]), role: match[3], seatId: match[4] }
}

/** Default scripted child outputs: 3 seats, everyone approves in round 1. */
function defaultOutputs(call) {
  const parsed = parseLabel(call.label)
  if (parsed === undefined) return { text: '' }
  if (parsed.role === 'lead') return { structured: { council_size: 3, focus: 'audit', goal: 'ship' } }
  if (parsed.role === 'reviewer' || parsed.role === 'security') {
    return { structured: { verdict: 'approve', findings: [], summary: `seat ${parsed.seatId} ok` } }
  }
  if (parsed.role === 'compiler') return { structured: { brief: 'consolidated brief' } }
  if (parsed.role === 'worker') return { structured: { changeSummary: 'round changes', patch: 'patch text' } }
  return { text: '' }
}

/** Build a stub Context with scripted activations. */
function makeCtx({ sessionRoutes = null, selectionError = null, catalog, outputs = defaultOutputs, startError = null, sessionDir = process.cwd() } = {}) {
  const calls = []
  const created = []
  const disposals = []
  let counter = 0
  const ctx = {
    routes: [],
    directoryCalls: 0,
    toolDefinition: undefined,
    sessionRoutes,
    llm: {
      listProviders: () => [{ id: 'prov', name: 'Provider' }],
      listModels: async () => catalog ?? [
        { id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] } },
        { id: 'm2', name: 'Model Two', reasoning: { efforts: [] } },
      ],
    },
    tools: {
      register(definition) {
        ctx.toolDefinition = definition
        return () => {}
      },
    },
    workingDirectory: {
      async ensure() { ctx.directoryCalls += 1; return sessionDir },
    },
    skills: {
      register(definition) {
        ctx.skillDefinition = definition
        return () => {}
      },
    },
    connection: {
      fetch: {
        register(route) {
          ctx.routes.push(route)
          return async () => {}
        },
      },
    },
    subagents: {
      async startActivation(request) {
        if (startError !== null) throw new Error(startError(request))
        counter += 1
        const childId = `child-${counter}`
        created.push(childId)
        calls.push({ ...request, childId, index: counter })
        const script = outputs({ ...request, childId, index: counter })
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
          async dispose() {
            disposals.push(childId)
          },
        }
      },
    },
    get(serviceName) {
      if (serviceName === 'subagentModelSelection') {
        return { allowedRoutes: () => { if (selectionError !== null) throw selectionError; return sessionRoutes } }
      }
      return ctx[serviceName]
    },
  }
  return { ctx, calls, created, disposals }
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
  const home = await mkdtemp(join(tmpdir(), 'council-tool-'))
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) }
}

test('apply registers council_review and the four exact API routes', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const probe = makeCtx()
    assert.equal(await apply(probe.ctx, { home }), undefined, 'Cordis forbids a non-disposer apply() result')
    const { ctx } = makeCtx()
    const summary = await registerHost(ctx, { home })
    assert.equal(summary.skill, true, 'the council-review skill must register')
    assert.equal(summary.tool, true, 'the council_review tool must register')
    assert.equal(summary.routes, 4)
    assert.equal(ctx.toolDefinition.name, TOOL_NAME)
    assert.deepEqual(ctx.toolDefinition.parameters.required, ['proposal', 'outcome'])
    assert.equal(ctx.toolDefinition.parameters.additionalProperties, false)
    assert.equal(ctx.toolDefinition.parameters.properties.mode.enum.includes('auto'), true)
    assert.deepEqual(ctx.routes.map(route => route.path), [
      ROUTE_PATHS.config, ROUTE_PATHS.runs, ROUTE_PATHS.progress, ROUTE_PATHS.cancel,
    ])
    for (const route of ctx.routes) {
      assert.match(route.path, /^\/api\//)
      assert.equal(route.requestBody, 'buffered')
      assert.equal(typeof route.fetch, 'function')
    }
    const rendered = ctx.toolDefinition.output.render({}, { report: '# Report body' })
    assert.deepEqual(rendered, [{ type: 'text', text: '# Report body' }])
    const fallback = ctx.toolDefinition.output.render({}, {})
    assert.deepEqual(fallback, [{ type: 'text', text: 'Council Review produced no report.' }])
    assert.equal(TOOL_PARAMETERS.properties.council_size.type, 'integer')
    // Seat-agent selection is part of the model-facing contract.
    assert.equal(TOOL_PARAMETERS.properties.agents.type, 'array')
    assert.deepEqual(TOOL_PARAMETERS.properties.agents.items, { type: 'string' })
    // Run mode and time limits are settings-owned: the calling model gets no
    // foreground/background switch and no timeout/deadline argument.
    assert.equal('background' in TOOL_PARAMETERS.properties, false)
    assert.equal('timeout' in TOOL_PARAMETERS.properties, false)
    for (const key of Object.keys(TOOL_PARAMETERS.properties)) {
      assert.equal(/timeout|deadline|max_?time|duration|max_?exec/i.test(key), false, `unexpected time control: ${key}`)
    }
  } finally {
    await cleanup()
  }
})

test('execute returns the contract result keys and completes a one-round approval', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls, created, disposals } = makeCtx()
    await apply(ctx, { home })
    const signal = new AbortController().signal
    const value = await ctx.toolDefinition.execute(
      { proposal: 'add rate limiting', outcome: 'no brute force', acceptance_criteria: ['429 on abuse'] },
      { agent: fakeAgent(), signal },
    )
    assert.deepEqual(Object.keys(value).sort(), ['background', 'report', 'rounds', 'runId', 'status', 'summary'].sort())
    assert.equal(value.status, 'approved')
    assert.equal(value.rounds, 1)
    assert.equal(typeof value.report, 'string')
    assert.match(value.report, /^# Council Review/m)
    assert.match(value.summary, /Council approved/)
    assert.match(value.runId, /^\d{8}T\d{6}Z-[0-9a-f]{6}$/)
    assert.equal(calls.length, created.length)
    assert.deepEqual([...disposals].sort(), [...created].sort())
  } finally {
    await cleanup()
  }
})

test('rounds 0 is accepted: auto always consults the lead child for the limit', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx()
    await apply(ctx, { home })
    const value = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', rounds: 0 },
      { agent: fakeAgent(), signal: new AbortController().signal },
    )
    assert.equal(value.status, 'approved')
    // The scripted lead returns no rounds, so the proposal fallback is 1 round.
    assert.equal(value.rounds, 1)
    assert.equal(calls.filter(call => parseLabel(call.label)?.role === 'lead').length, 1,
      'auto rounds run the lead planning child even with settings.leadPlanning local')
  } finally {
    await cleanup()
  }
})

test('execute rejects without a calling agent before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx()
    await apply(ctx, { home })
    await assert.rejects(
      ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o' }, {}),
      /requires a calling agent/,
    )
    assert.equal(calls.length, 0)
  } finally {
    await cleanup()
  }
})

test('invalid arguments are rejected before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx()
    await apply(ctx, { home })
    const exec = { agent: fakeAgent(), signal: new AbortController().signal }
    await assert.rejects(
      ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o', council_size: 4 }, exec),
      /council_size must be an odd integer/,
    )
    await assert.rejects(
      ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o', rounds: 99 }, exec),
      /rounds must be an integer between 0 and 10 \(0 = auto\)/,
    )
    await assert.rejects(
      ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o', mode: 'code', council_size: 9 }, exec),
      /council_size must be an odd integer/,
    )
    await assert.rejects(
      ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o', mode: 'nonsense' }, exec),
      /mode must be one of/,
    )
    assert.equal(calls.length, 0)
  } finally {
    await cleanup()
  }
})

test('unknown provider/model and unknown effort fail before any activation, naming the role', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx()
    await apply(ctx, { home })
    const exec = { agent: fakeAgent(), signal: new AbortController().signal }
    await assert.rejects(
      ctx.toolDefinition.execute({
        proposal: 'p', outcome: 'o', models: { reviewer: { provider: 'ghost', model: 'm1' } },
      }, exec),
      /role "reviewer".*UNKNOWN_PROVIDER/,
    )
    await assert.rejects(
      ctx.toolDefinition.execute({
        proposal: 'p', outcome: 'o', models: { compiler: { provider: 'prov', model: 'nope' } },
      }, exec),
      /role "compiler".*UNKNOWN_MODEL/,
    )
    await assert.rejects(
      ctx.toolDefinition.execute({
        proposal: 'p', outcome: 'o', models: { worker: { provider: 'prov', model: 'm1', reasoning_effort: 'turbo' } },
      }, exec),
      /role "worker".*UNKNOWN_EFFORT/,
    )
    assert.equal(calls.length, 0)
  } finally {
    await cleanup()
  }
})

test('catalog-present but unauthorized route fails before activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    // Session policy authorizes only prov/m1; prov/m2 exists in the catalog but is not allowed.
    const { ctx, calls } = makeCtx({ sessionRoutes: [{ provider: 'prov', model: 'm1' }] })
    await apply(ctx, { home })
    await assert.rejects(
      ctx.toolDefinition.execute({
        proposal: 'p', outcome: 'o', models: { security: { provider: 'prov', model: 'm2' } },
      }, { agent: fakeAgent(), signal: new AbortController().signal }),
      /role "security".*UNAUTHORIZED_ROUTE/,
    )
    assert.equal(calls.length, 0)
  } finally {
    await cleanup()
  }
})

test('invalid model-selection setting fails before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const selectionError = Object.assign(
      new Error('enabled subagent model selection requires at least one allowed model'),
      { code: 'INVALID_MODEL_SELECTION_SETTINGS' },
    )
    const { ctx, calls } = makeCtx({ selectionError })
    await apply(ctx, { home })
    await assert.rejects(
      ctx.toolDefinition.execute({
        proposal: 'p', outcome: 'o',
      }, { agent: fakeAgent(), signal: new AbortController().signal }),
      error => error?.code === 'INVALID_MODEL_SELECTION_SETTINGS'
        || /requires at least one allowed model/u.test(String(error?.message)),
    )
    assert.equal(calls.length, 0)
  } finally {
    await cleanup()
  }
})

test('apply mode returns a blocked result when the worker changes an unauthorized path', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const outputs = (call) => {
      const parsed = parseLabel(call.label)
      if (parsed?.role === 'worker') {
        return {
          structured: {
            changeSummary: 'changed a forbidden file',
            filesChanged: ['secrets/leak.txt'],
            patch: '--- a/secrets/leak.txt\n+++ b/secrets/leak.txt\n+x',
          },
        }
      }
      if (parsed?.role === 'reviewer' || parsed?.role === 'security') {
        // Round 1 requests a revision so the worker (and the gate) runs; round 2 approves.
        if (parsed.round < 2) {
          return { structured: { verdict: 'reject', summary: 'needs fix', findings: [{ location: 'L1', condition: 'c', impact: 'i', evidence: 'e', suggestedChange: 's', severity: 'high' }] } }
        }
        return { structured: { verdict: 'approve', findings: [], summary: 'ok' } }
      }
      return defaultOutputs(call)
    }
    const settings = { ...defaultSettings(), codeReviewDefault: 'apply', maxRounds: 2 }
    const { ctx, calls } = makeCtx({ outputs })
    await apply(ctx, { home, settings })
    const value = await ctx.toolDefinition.execute({
      proposal: 'p', outcome: 'o', mode: 'code', diff: '--- a\n+++ b',
      directory: home, authorized_paths: ['src/**'],
    }, { agent: fakeAgent(), signal: new AbortController().signal })
    assert.equal(value.status, 'blocked')
    assert.match(value.report, /secrets\/leak\.txt/)
    assert.match(value.summary, /authorized_paths/)
    assert.ok(calls.some(call => parseLabel(call.label)?.role === 'worker'), 'worker ran before the gate')
  } finally {
    await cleanup()
  }
})

test('role override in the explicit allowlist is authorized and used', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, calls } = makeCtx({ sessionRoutes: [{ provider: 'prov', model: 'm1' }, { provider: 'prov', model: 'm2' }] })
    await apply(ctx, { home })
    const value = await ctx.toolDefinition.execute({
      proposal: 'p', outcome: 'o', models: { reviewer: { provider: 'prov', model: 'm2' } },
    }, { agent: fakeAgent(), signal: new AbortController().signal })
    assert.equal(value.status, 'approved')
    const reviewerCalls = calls.filter(call => parseLabel(call.label)?.role === 'reviewer')
    assert.ok(reviewerCalls.length > 0)
    for (const call of reviewerCalls) assert.equal(call.agentOptions.model, 'm2')
    // The lead is a deterministic plan by default: no lead child activation exists.
    const leadCalls = calls.filter(call => parseLabel(call.label)?.role === 'lead')
    assert.equal(leadCalls.length, 0, 'local lead planning must not activate a lead child')
  } finally {
    await cleanup()
  }
})

test('code apply mode requires authorized_paths before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const settings = { ...defaultSettings(), codeReviewDefault: 'apply' }
    const { ctx, calls } = makeCtx()
    await apply(ctx, { home, settings })
    await assert.rejects(
      ctx.toolDefinition.execute({
        proposal: 'p', outcome: 'o', mode: 'code', diff: '--- a\n+++ b',
      }, { agent: fakeAgent(), signal: new AbortController().signal }),
      /requires authorized_paths/,
    )
    assert.equal(calls.length, 0)
  } finally {
    await cleanup()
  }
})


test('buildVote accepts a complete verdict even when the provider marked the seat errored', () => {
  const text = '{"verdict":"reject","summary":"unsafe","findings":[{"location":"L1","condition":"c","impact":"i","evidence":"e","suggestedChange":"s"}]}'
  const accepted = buildVote({ seatId: 'seat-3', revisionId: 'rev-2', structured: undefined, text, stopReason: 'error' })
  assert.ok(accepted, 'a parseable verdict after a provider error is still a vote')
  assert.equal(accepted.verdict, 'reject')
  assert.equal(accepted.findings.length, 1)
  assert.equal(buildVote({ seatId: 'seat-3', revisionId: 'rev-2', structured: undefined, text, stopReason: 'aborted' }), undefined)
  assert.equal(buildVote({ seatId: 'seat-3', revisionId: 'rev-2', structured: undefined, text: 'I could not review this', stopReason: 'error' }), undefined)
  const structured = buildVote({ seatId: 'seat-1', revisionId: 'rev-1', structured: { verdict: 'approve', summary: 'ok', findings: [] }, text: '', stopReason: 'completed' })
  assert.equal(structured.verdict, 'approve')
})


test('children inherit the route but honor a configured effort override', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const settings = { ...defaultSettings(), childReasoningEffort: 'low' }
    const { ctx, calls } = makeCtx()
    await apply(ctx, { home, settings })
    const value = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      { agent: fakeAgent(), signal: new AbortController().signal },
    )
    assert.ok(value.runId)
    assert.ok(calls.length > 0)
    for (const call of calls) {
      assert.equal(call.agentOptions.provider, 'prov', 'provider stays inherited')
      assert.equal(call.agentOptions.model, 'm1', 'model stays inherited')
      assert.equal(call.agentOptions.reasoningEffort, 'low', 'effort override must reach every child')
    }
  } finally {
    await cleanup()
  }
})




test('every child activation starts in the run directory (explicit arg or session directory)', async () => {
  const { home, cleanup } = await makeHome()
  const explicitDir = await mkdtemp(join(tmpdir(), 'council-dir-'))
  const sessionDir = await mkdtemp(join(tmpdir(), 'council-session-'))
  try {
    // 1. Explicit absolute directory wins and reaches every activation as cwd.
    const explicit = makeCtx({ sessionDir })
    await apply(explicit.ctx, { home })
    await explicit.ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3, directory: explicitDir },
      { agent: fakeAgent(), signal: new AbortController().signal },
    )
    assert.ok(explicit.calls.length > 0)
    for (const call of explicit.calls) assert.equal(call.cwd, explicitDir, 'activation must carry the explicit directory')

    // 2. Without the argument, the session working directory is passed explicitly
    //    (children no longer guess a workspace root).
    const fallback = makeCtx({ sessionDir })
    await apply(fallback.ctx, { home })
    await fallback.ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      { agent: fakeAgent(), signal: new AbortController().signal },
    )
    for (const call of fallback.calls) assert.equal(call.cwd, sessionDir, 'activation must carry the session directory')
    assert.ok(fallback.ctx.directoryCalls > 0, 'the session directory must be resolved through workingDirectory.ensure')

    // 3. An unusable directory fails before any activation.
    const invalid = makeCtx({ sessionDir })
    await apply(invalid.ctx, { home })
    await assert.rejects(
      invalid.ctx.toolDefinition.execute(
        { proposal: 'p', outcome: 'o', directory: join(explicitDir, 'does-not-exist') },
        { agent: fakeAgent(), signal: new AbortController().signal },
      ),
      /does not exist or is not readable/u,
    )
    assert.equal(invalid.calls.length, 0, 'no child may start when the directory is invalid')
  } finally {
    await cleanup()
  }
})


test('cwd resolution never touches an uninjected service property (Cordis strict access)', async () => {
  const { home, cleanup } = await makeHome()
  const sessionDir = await mkdtemp(join(tmpdir(), 'council-strict-'))
  try {
    const { ctx, calls } = makeCtx()
    // Cordis throws when a non-injected service is read as a property; emulate it.
    Object.defineProperty(ctx, 'workingDirectory', {
      configurable: true,
      get() { throw new Error("cannot get property 'workingDirectory' without inject") },
    })
    ctx.get = name => {
      if (name === 'workingDirectory') return undefined
      return ctx[name]
    }
    await apply(ctx, { home })
    const agent = fakeAgent()
    agent.session.header = { cwd: sessionDir }
    const value = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      { agent, signal: new AbortController().signal },
    )
    assert.ok(value.runId, 'the run must start despite the strict context')
    for (const call of calls) {
      assert.equal(call.cwd, sessionDir, 'the session header cwd is the fallback working directory')
    }
  } finally {
    await cleanup()
  }
})


test('securitySeatRequired:false seats an odd all-weight-1 council and reports it', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const settings = { ...defaultSettings(), securitySeatRequired: false }
    const { ctx, calls } = makeCtx()
    await apply(ctx, { home, settings })
    const value = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      { agent: fakeAgent(), signal: new AbortController().signal },
    )
    assert.equal(value.status !== undefined, true)
    const roles = calls.map(call => parseLabel(call.label)?.role)
    assert.ok(!roles.includes('security'), 'no security child may be activated when the seat is disabled')
    assert.equal(roles.filter(role => role === 'reviewer').length >= 3, true)
    assert.match(value.report, /security seat disabled, every seat weighs 1/u)
  } finally {
    await cleanup()
  }
})


test('seat agents: a bad roster or selection rejects the call before any activation', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const exec = { agent: fakeAgent(), signal: new AbortController().signal }

    // 1. Every shipped agent disabled: the council cannot be seated.
    const noAgents = defaultSettings()
    noAgents.agents = {
      defaults: Object.fromEntries(Object.keys(noAgents.agents.defaults).map(id => [id, false])),
      custom: [],
    }
    const empty = makeCtx()
    await apply(empty.ctx, { home, settings: noAgents })
    await assert.rejects(
      empty.ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o' }, exec),
      /E_NO_AGENTS/,
    )
    assert.equal(empty.calls.length, 0, 'no child may start without an enabled agent')

    // 2. A selected id that is not enabled is named in the rejection.
    const unknown = makeCtx()
    await apply(unknown.ctx, { home })
    await assert.rejects(
      unknown.ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o', agents: ['ghost-agent'] }, exec),
      /E_UNKNOWN_AGENT: agent "ghost-agent"/,
    )
    assert.equal(unknown.calls.length, 0)

    // 3. A custom agent whose model does not exist fails naming the agent.
    const badModel = defaultSettings()
    badModel.agents.custom = [{
      id: 'perf-review',
      name: 'Perf Reviewer',
      brief: 'hot paths',
      model: { provider: 'prov', model: 'ghost-model' },
      enabled: true,
    }]
    const unknownModel = makeCtx()
    await apply(unknownModel.ctx, { home, settings: badModel })
    await assert.rejects(
      unknownModel.ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o' }, exec),
      /agent "perf-review".*UNKNOWN_MODEL/,
    )
    assert.equal(unknownModel.calls.length, 0)

    // 4. A configured agent route is admin configuration: a narrower session
    //    policy must NOT make it UNAUTHORIZED_ROUTE (models.js authorizes it).
    const authorized = defaultSettings()
    authorized.agents.custom = [{
      id: 'perf-review',
      name: 'Perf Reviewer',
      brief: 'hot paths',
      model: { provider: 'prov', model: 'm2' },
      enabled: true,
    }]
    const allowed = makeCtx({ sessionRoutes: [{ provider: 'prov', model: 'm1' }] })
    await apply(allowed.ctx, { home, settings: authorized })
    const value = await allowed.ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3, agents: ['perf-review'] },
      exec,
    )
    assert.equal(value.status, 'approved')
    assert.ok(allowed.calls.some(call => call.agentOptions.model === 'm2'), 'the agent route must reach the activation')

    // 5. A programmatic agent model outside the session route policy is rejected
    //    with UNAUTHORIZED_ROUTE naming the agent. (The validated settings schema
    //    only allows boolean default toggles; config.settings is passed as-is, so
    //    this guards the resolveAgentModels error contract.)
    const unauthorized = defaultSettings()
    unauthorized.agents = {
      defaults: {
        ...Object.fromEntries(Object.keys(defaultSettings().agents.defaults).map(id => [id, true])),
        compatibility: { enabled: true, model: { provider: 'prov', model: 'm2' } },
      },
      custom: [],
    }
    const denied = makeCtx({ sessionRoutes: [{ provider: 'prov', model: 'm1' }] })
    await apply(denied.ctx, { home, settings: unauthorized })
    await assert.rejects(
      denied.ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o' }, exec),
      /agent "compatibility".*UNAUTHORIZED_ROUTE/,
    )
    assert.equal(denied.calls.length, 0)
  } finally {
    await cleanup()
  }
})
