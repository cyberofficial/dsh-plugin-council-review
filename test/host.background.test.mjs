/**
 * Background-mode tests: admission cap, disabled tool, detached return,
 * completion delivery, signal isolation, and restart re-delivery.
 * Mock activations and a stub agent only; no model call, no network.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, TOOL_PARAMETERS } from '../lib/index.js'
import { buildCompletionBlock, checkAdmission, deliverCompletion, TERMINAL_STATUSES } from '../lib/host/background.js'
import { createActiveRuns } from '../lib/host/active-runs.js'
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
  if (parsed.role === 'reviewer' || parsed.role === 'security') {
    return { structured: { verdict: 'approve', findings: [], summary: 'ok' } }
  }
  if (parsed.role === 'compiler') return { structured: { brief: 'brief' } }
  if (parsed.role === 'worker') return { structured: { changeSummary: 'changed', patch: 'diff' } }
  return { text: '' }
}

/**
 * Stub context. `agent` is a fake calling agent with a followup spy.
 * `outputs` may return `{ pending: true }` to keep an activation unsettled.
 */
function makeCtx({ outputs = defaultOutputs, settings } = {}) {
  const calls = []
  const followups = []
  const steers = []
  const agent = {
    session: { id: 'sess-bg', header: { cwd: process.cwd() } },
    options: { provider: 'prov', model: 'm1', reasoningEffort: 'off' },
    followup(message) { followups.push(message) },
    steer(message) { steers.push(message) },
  }
  const ctx = {
    routes: [],
    agents: { get: (id) => (id === 'sess-bg' ? agent : undefined) },
    llm: {
      listProviders: () => [{ id: 'prov', name: 'Provider' }],
      listModels: async () => [
        { id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'off', name: 'Off' }] } },
      ],
    },
    tools: { register(definition) { ctx.toolDefinition = definition; return () => {} } },
    skills: { register() {} },
    connection: { fetch: { register(route) { ctx.routes.push(route); return async () => {} } } },
    workingDirectory: { async ensure() { return process.cwd() } },
    subagents: {
      async startActivation(request) {
        const index = calls.length + 1
        const childId = `child-${index}`
        calls.push({ ...request, childId, index })
        const script = outputs({ ...request, childId, index })
        const result = script?.pending === true
          ? new Promise(() => {})
          : Promise.resolve({
            output: [{ type: 'text', text: script?.text ?? '' }],
            structured: script?.structured,
            stopReason: script?.stopReason ?? 'completed',
          })
        return { childId, name: request.label, result, async dispose() {} }
      },
    },
    get(name) { return ctx[name] },
    effect() {},
    on() {},
    logger: { info() {}, warn() {}, error() {} },
  }
  const config = { settings: settings ?? defaultSettings() }
  return { ctx, config, agent, calls, followups, steers }
}

/** Settings with background mode on (run mode is settings-only, not a tool arg). */
function backgroundMode(overrides = {}) {
  const settings = defaultSettings()
  settings.background = { ...settings.background, ...overrides, defaultMode: 'background' }
  return settings
}

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'council-bg-'))
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) }
}

function execFor(agent, signal) {
  return { agent, signal: signal ?? new AbortController().signal }
}

test('checkAdmission: cap, disabled, and ok paths', () => {
  assert.equal(checkAdmission({ activeCount: 0, maxConcurrent: 64 }).ok, true)
  assert.equal(checkAdmission({ activeCount: 63, maxConcurrent: 64 }).ok, true)
  const atCap = checkAdmission({ activeCount: 64, maxConcurrent: 64, activeRunIds: ['r1', 'r2'] })
  assert.equal(atCap.ok, false)
  assert.equal(atCap.code, 'AT_CAP')
  assert.match(atCap.message, /64\/64/u)
  assert.deepEqual(atCap.activeRunIds, ['r1', 'r2'])
  const disabled = checkAdmission({ activeCount: 0, maxConcurrent: 0 })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.code, 'DISABLED')
  assert.match(disabled.message, /disabled/u)
})

test('buildCompletionBlock caps the whole message and names the run', () => {
  const block = buildCompletionBlock({
    run: { runId: 'run-9', status: 'approved', summary: 'all good', report: 'x'.repeat(50_000) },
    maxChars: 800,
  })
  assert.ok(block.text.length <= 800, `block must respect the cap (got ${block.text.length})`)
  assert.match(block.text, /run-9/u)
  assert.match(block.text, /approved/u)
  assert.match(block.text, /truncated/u)
  assert.match(block.text, /<council_review_complete>/u)
})

test('deliverCompletion delivers exactly once and only when terminal', async () => {
  const { ctx, agent, followups } = makeCtx()
  const run = { runId: 'run-1', sessionId: 'sess-bg', status: 'approved', report: 'report', summary: 's' }
  const first = await deliverCompletion({
    ctx, run, maxChars: 5000,
    createUserMessage: input => ({ id: 'm1', ...input }),
  })
  assert.equal(first.delivered, true)
  assert.equal(followups.length, 1)
  assert.match(String(followups[0].content[0].text), /run-1/u)
  assert.equal(run.completionDelivered, true)
  const second = await deliverCompletion({
    ctx, run, maxChars: 5000,
    createUserMessage: input => ({ id: 'm2', ...input }),
  })
  assert.equal(second.delivered, false)
  assert.equal(second.reason, 'already delivered')
  assert.equal(followups.length, 1)

  // Non-terminal: no delivery.
  const live = { runId: 'run-2', sessionId: 'sess-bg', status: 'reviewing', report: '' }
  const pending = await deliverCompletion({ ctx, run: live, maxChars: 100, createUserMessage: input => input })
  assert.equal(pending.delivered, false)
  // Agent gone: no delivery, stays undelivered for a later retry.
  const gone = { runId: 'run-3', sessionId: 'nope', status: 'approved', report: '' }
  const missed = await deliverCompletion({ ctx, run: gone, maxChars: 100, createUserMessage: input => input })
  assert.equal(missed.delivered, false)
  assert.match(missed.reason ?? '', /not live/u)
  assert.equal(gone.completionDelivered, undefined)
  assert.ok(TERMINAL_STATUSES.includes('approved'))
})

test('active-runs tracks per-session counts', () => {
  const runs = createActiveRuns()
  runs.begin('a', new AbortController(), 's1')
  runs.begin('b', new AbortController(), 's1')
  runs.begin('c', new AbortController(), 's2')
  assert.equal(runs.countForSession('s1'), 2)
  assert.equal(runs.countForSession('s2'), 1)
  assert.deepEqual(runs.listForSession('s1').sort(), ['a', 'b'])
  runs.end('a')
  assert.equal(runs.countForSession('s1'), 1)
})

test('background tool call returns immediately and delivers completion once', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, config, agent, followups, steers } = makeCtx({ settings: backgroundMode() })
    config.home = home
    await apply(ctx, config)
    const result = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(agent),
    )
    assert.equal(result.background, true)
    assert.equal(result.status, 'running')
    assert.ok(result.runId !== '', 'must return the real run id')
    assert.match(result.summary, /background/u)
    // The run finishes on its own; the default delivery is a steer.
    for (let i = 0; i < 200 && steers.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(steers.length, 1, 'exactly one completion message must be delivered')
    assert.equal(followups.length, 0)
    assert.match(String(steers[0].content[0].text), new RegExp(result.runId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'))
    assert.match(String(steers[0].content[0].text), /approved/u)
  } finally {
    await cleanup()
  }
})

test('aborting the tool exec signal does not cancel a background run', async () => {
  const { home, cleanup } = await makeHome()
  try {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const { ctx, config, agent, followups, steers } = makeCtx({
      settings: backgroundMode(),
      outputs: call => (parseLabel(call.label)?.role === 'reviewer' ? gate.then(() => defaultOutputs(call)) : defaultOutputs(call)),
    })
    config.home = home
    await apply(ctx, config)
    const execSignal = new AbortController()
    const promise = ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(agent, execSignal.signal),
    )
    const result = await promise
    assert.equal(result.status, 'running')
    execSignal.abort(new Error('turn ended'))
    release()
    for (let i = 0; i < 200 && steers.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(steers.length, 1, 'run must complete despite the tool signal abort')
    assert.match(String(steers[0].content[0].text), /approved/u)
  } finally {
    await cleanup()
  }
})

test('maxConcurrent 0 disables the tool; at cap rejects naming active runs', async () => {
  const { home, cleanup } = await makeHome()
  try {
    // Disabled.
    const disabled = makeCtx({ settings: { ...defaultSettings(), background: { ...defaultSettings().background, maxConcurrent: 0 } } })
    disabled.config.home = home
    await apply(disabled.ctx, disabled.config)
    await assert.rejects(
      disabled.ctx.toolDefinition.execute({ proposal: 'p', outcome: 'o' }, execFor(disabled.agent)),
      /disabled/u,
    )

    // At cap with two live background runs.
    const { ctx, config, agent } = makeCtx({
      settings: backgroundMode({ maxConcurrent: 2 }),
      outputs: () => ({ pending: true }),
    })
    config.home = home
    await apply(ctx, config)
    const first = await ctx.toolDefinition.execute({ proposal: 'p1', outcome: 'o' }, execFor(agent))
    const second = await ctx.toolDefinition.execute({ proposal: 'p2', outcome: 'o' }, execFor(agent))
    assert.equal(first.status, 'running')
    assert.equal(second.status, 'running')
    await assert.rejects(
      ctx.toolDefinition.execute({ proposal: 'p3', outcome: 'o' }, execFor(agent)),
      new RegExp(`2/2.*${first.runId}`, 'u'),
    )
  } finally {
    await cleanup()
  }
})

test('multiple background councils run concurrently in one chat and each delivers', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, config, agent, steers } = makeCtx({ settings: backgroundMode() })
    config.home = home
    await apply(ctx, config)
    const results = await Promise.all([
      ctx.toolDefinition.execute({ proposal: 'p1', outcome: 'o1', council_size: 3 }, execFor(agent)),
      ctx.toolDefinition.execute({ proposal: 'p2', outcome: 'o2', council_size: 3 }, execFor(agent)),
      ctx.toolDefinition.execute({ proposal: 'p3', outcome: 'o3', council_size: 3 }, execFor(agent)),
    ])
    assert.equal(results.every(result => result.status === 'running'), true)
    const ids = results.map(result => result.runId)
    assert.equal(new Set(ids).size, 3, 'each council gets its own run id')
    for (let i = 0; i < 200 && steers.length < 3; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(steers.length, 3)
    const delivered = steers.map(message => String(message.content[0].text))
    for (const id of ids) {
      assert.ok(delivered.some(text => text.includes(id)), `completion for ${id} must be delivered`)
    }
  } finally {
    await cleanup()
  }
})

test('foreground default is unchanged: execute awaits the full run', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, config, agent, followups, steers } = makeCtx()
    config.home = home
    await apply(ctx, config)
    const result = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(agent),
    )
    assert.equal(result.background, false)
    assert.equal(result.status, 'approved')
    assert.match(result.report, /Council Review/u)
    assert.equal(followups.length, 0, 'foreground runs do not deliver a followup')
    assert.equal(steers.length, 0, 'foreground runs do not steer a completion')
  } finally {
    await cleanup()
  }
})


test('completion delivery survives Cordis strict service access (captured agent)', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, config, agent, steers } = makeCtx({ settings: backgroundMode() })
    // Emulate Cordis: reading a non-injected service property throws.
    Object.defineProperty(ctx, 'agents', {
      configurable: true,
      get() { throw new Error("cannot get property 'agents' without inject") },
    })
    config.home = home
    await apply(ctx, config)
    const result = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(agent),
    )
    assert.equal(result.status, 'running')
    for (let i = 0; i < 200 && steers.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(steers.length, 1, 'delivery must use the captured agent, not ctx.agents')
    assert.match(String(steers[0].content[0].text), /approved/u)
  } finally {
    await cleanup()
  }
})

test('a failed delivery is recorded on the run instead of vanishing', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, config, agent } = makeCtx({ settings: backgroundMode() })
    // Remove both delivery surfaces: the failure must be recorded on the run.
    delete agent.followup
    delete agent.steer
    config.home = home
    await apply(ctx, config)
    await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(agent),
    )
    const { readFile, readdir } = await import('node:fs/promises')
    const { join: joinPath } = await import('node:path')
    const dir = joinPath(home, 'council-review', 'runs')
    let stored = null
    // Wait for the delivery attempt to be recorded: the run is persisted once at
    // terminal status, then again after the delivery attempt writes its outcome.
    for (let i = 0; i < 400; i += 1) {
      const files = await readdir(dir).catch(() => [])
      if (files.length > 0) {
        const candidate = JSON.parse(await readFile(joinPath(dir, files[0]), 'utf8'))
        if (candidate.status === 'approved' && typeof candidate.completionDeliveryError === 'string') {
          stored = candidate
          break
        }
        stored = candidate
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(stored !== null)
    assert.equal(stored.status, 'approved')
    assert.ok(typeof stored.completionDeliveryError === 'string', 'the delivery failure must be recorded')
    assert.match(stored.completionDeliveryError, /steer|followup/u)
    assert.notEqual(stored.completionDelivered, true)
  } finally {
    await cleanup()
  }
})


test('default delivery is immediate (steer) and can be switched to queued (followup)', async () => {
  const { home, cleanup } = await makeHome()
  try {
    // Default settings -> steer.
    assert.equal(defaultSettings().background.completionDelivery, 'steer')
    const immediate = makeCtx({ settings: backgroundMode() })
    immediate.config.home = home
    await apply(immediate.ctx, immediate.config)
    await immediate.ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(immediate.agent),
    )
    for (let i = 0; i < 200 && immediate.steers.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(immediate.steers.length, 1, 'the completion must be steered into the chat by default')
    assert.equal(immediate.followups.length, 0, 'steer must not also queue a followup')
    assert.match(String(immediate.steers[0].content[0].text), /council_review_complete/u)
    // History-load safety: a queued/steered message is appended verbatim as a
    // `user/message` session event, which must be an identified UserMessage.
    const steered = immediate.steers[0]
    assert.equal(steered.role, 'user', 'delivered message must carry role "user"')
    assert.match(String(steered.id), /^council-/u)
    assert.equal(steered.source.kind, 'council-review')
    assert.ok(Array.isArray(steered.content) && steered.content.length > 0)

    // Queued mode.
    const queued = makeCtx({ settings: backgroundMode({ completionDelivery: 'followup' }) })
    queued.config.home = home
    await apply(queued.ctx, queued.config)
    await queued.ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(queued.agent),
    )
    for (let i = 0; i < 200 && queued.followups.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(queued.followups.length, 1, 'followup mode must queue the message')
    assert.equal(queued.steers.length, 0)
    assert.equal(queued.followups[0].role, 'user', 'queued message must carry role "user"')
    assert.equal(queued.followups[0].source.kind, 'council-review')
  } finally {
    await cleanup()
  }
})


test('the calling model cannot choose the run mode or set a timeout', async () => {
  // The model-facing schema has no background switch and no time-control knob.
  assert.equal('background' in TOOL_PARAMETERS.properties, false)
  assert.equal('timeout' in TOOL_PARAMETERS.properties, false)
  for (const key of Object.keys(TOOL_PARAMETERS.properties)) {
    assert.equal(/timeout|deadline|max_?time|duration|max_?exec/i.test(key), false, `unexpected time control: ${key}`)
  }

  const { home, cleanup } = await makeHome()
  try {
    // Settings say background: a rogue background:false argument is ignored.
    const bg = makeCtx({ settings: backgroundMode() })
    bg.config.home = home
    await apply(bg.ctx, bg.config)
    const started = await bg.ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3, background: false },
      execFor(bg.agent),
    )
    assert.equal(started.status, 'running', 'mode must follow settings, not the argument')
    assert.equal(started.background, true)
    for (let i = 0; i < 200 && bg.steers.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(bg.steers.length, 1, 'background run must still finish and deliver')

    // Settings say foreground: a rogue background:true argument is ignored.
    const fg = makeCtx()
    fg.config.home = home
    await apply(fg.ctx, fg.config)
    const result = await fg.ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3, background: true },
      execFor(fg.agent),
    )
    assert.equal(result.background, false, 'foreground settings must win over the argument')
    assert.equal(result.status, 'approved')
    assert.equal(fg.steers.length, 0)
  } finally {
    await cleanup()
  }
})

test('0.4 text-only child output (structured channel removed) completes a council', async () => {
  const { home, cleanup } = await makeHome()
  try {
    // DSH >= 0.3 has no structured_output tool and no result.structured: every
    // child answers with its JSON object as final message text.
    const textOutputs = (call) => {
      const parsed = parseLabel(call.label)
      if (parsed === undefined) return { text: '' }
      if (parsed.role === 'reviewer' || parsed.role === 'security') {
        return { text: JSON.stringify({ verdict: 'approve', findings: [], summary: 'text-only vote' }) }
      }
      if (parsed.role === 'compiler') return { text: JSON.stringify({ brief: 'brief' }) }
      if (parsed.role === 'worker') return { text: JSON.stringify({ changeSummary: 'changed', patch: 'diff' }) }
      return { text: '' }
    }
    const { ctx, config, agent } = makeCtx({ outputs: textOutputs })
    config.home = home
    await apply(ctx, config)
    // Default settings -> foreground: execute awaits the full run.
    const result = await ctx.toolDefinition.execute(
      { proposal: 'p', outcome: 'o', council_size: 3 },
      execFor(agent),
    )
    assert.equal(result.background, false)
    assert.equal(result.status, 'approved')
    assert.match(result.report, /Council Review/u)
  } finally {
    await cleanup()
  }
})
