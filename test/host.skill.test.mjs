/*
 * Skill + tool entry-point tests (Lead-owned).
 *
 * The user-facing entry point is the `council-review` skill: the model loads it
 * and then calls the `council_review` tool, whose tool row and Council Room
 * stream live in the chat. These tests pin the skill file, its registration, the
 * default-on tool, run cancellation through the room route, and recovery of runs
 * a previous process left mid-flight.
 *
 * Mock activations only; no model call, no network; stores use a temp home.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseSkill, registerHost, SKILL_NAME } from '../lib/index.js'
import { buildCatalog, clearCatalogCache } from '../lib/host/models.js'
import { finalizeInterruptedRuns, listRuns, writeRun } from '../lib/host/run-store.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const SKILL_FILE = join(root, 'skills', 'council-review', 'SKILL.md')

/** Stub host context that records every registration. */
function makeCtx({ pendingActivation = false } = {}) {
  let counter = 0
  const skills = []
  const tools = []
  const routes = []
  const disposals = []
  const ctx = {
    skills: { register(definition) { skills.push(definition); return () => {} } },
    tools: { register(definition) { tools.push(definition); return () => {} } },
    llm: {
      listProviders: () => [{ id: 'prov', name: 'Provider' }],
      listModels: async () => [{ id: 'm1', name: 'Model One', reasoning: { efforts: [{ id: 'off', name: 'Off' }] } }],
    },
    connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
    subagents: {
      async startActivation(request) {
        counter += 1
        const childId = `child-${counter}`
        const result = pendingActivation
          ? new Promise(() => {})
          : Promise.resolve({ output: [{ type: 'text', text: '' }], structured: undefined, stopReason: 'completed' })
        return { childId, name: request.label, result, async dispose() { disposals.push(childId) } }
      },
    },
    get(name) { return ctx[name] },
    effect(cb) { const dispose = cb(); return () => { if (typeof dispose === 'function') dispose() } },
    on() { return () => {} },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  return { ctx, skills, tools, routes, disposals }
}

/** Fresh isolated DSH home. */
async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'council-skill-'))
  return { home, cleanup: async () => { try { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }) } catch { /* ignore */ } } }
}

/** Wait until a run of the given status appears in the store, returning it. */
async function waitForRun(home, statuses, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rows = await listRuns({ home })
    for (const row of rows) {
      if (statuses.includes(row.status)) {
        const run = (await import('../lib/host/run-store.js')).readRunIncludingLive
        return { summary: row, full: await run(row.runId, { home }) }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`no run reached ${statuses.join('/')} within ${timeoutMs}ms`)
}

test('role protocol skills define the required reply format', async () => {
  for (const [dir, marker] of [
    ['council-review-seat', /"verdict"/u],
    ['council-review-compiler', /"brief"/u],
    ['council-review-worker', /"changeSummary"/u],
  ]) {
    const text = await readFile(join(root, 'skills', dir, 'SKILL.md'), 'utf8')
    const skill = parseSkill(text, `skills/${dir}/SKILL.md`, { userInvocable: false })
    assert.ok(skill.content.length > 800, `${dir} must be a real protocol`)
    assert.match(skill.content, /final assistant message|final message/iu, `${dir} must demand a final JSON reply`)
    assert.doesNotMatch(skill.content, /structured_output/u, `${dir} must not reference the removed structured_output tool`)
    assert.match(skill.content, marker, `${dir} must document its reply fields`)
    assert.equal(skill.invocation.userInvocable, false)
  }
})

test('role protocol skills match the strict reply JSON shapes', async () => {
  const read = dir => readFile(join(root, 'skills', dir, 'SKILL.md'), 'utf8')
  const seat = await read('council-review-seat')
  assert.match(seat, /MUST carry all three required fields/u)
  assert.match(seat, /A `reject` must cite at least one concrete finding/u)

  const compiler = await read('council-review-compiler')
  assert.match(compiler, /"brief":/u)
  assert.match(compiler, /"disagreements":/u)
  assert.match(compiler, /"unresolvedSecurity":/u)
  assert.doesNotMatch(compiler, /"findings":/u, 'compiler schema has no findings array; merged findings live in brief')

  const worker = await read('council-review-worker')
  assert.match(worker, /"changeSummary":/u)
  assert.match(worker, /"patch":/u)
  assert.match(worker, /"filesChanged":/u)
  assert.doesNotMatch(worker, /"appliedPaths":/u, 'worker schema does not accept appliedPaths')
  assert.doesNotMatch(worker, /"changes":/u, 'worker schema does not accept a changes array')
})

test('bundled SKILL.md parses and documents the council_review call', async () => {
  const text = await readFile(SKILL_FILE, 'utf8')
  const skill = parseSkill(text, SKILL_FILE)
  assert.equal(skill.name, 'council-review')
  assert.equal(skill.name, SKILL_NAME)
  assert.ok(skill.description.length > 40)
  assert.ok(typeof skill.whenToUse === 'string' && skill.whenToUse.length > 40)
  assert.match(skill.content, /council_review/u)
  assert.match(skill.content, /75%/u)
  assert.match(skill.content, /`rounds` is optional/u)
  assert.match(skill.content, /round limit \(the lead-chosen count in/u)
  assert.doesNotMatch(skill.content, /round limit \(default 3\)/u, 'stale default round limit')
  assert.equal(skill.invocation.modelInvocable, true)
  assert.equal(skill.invocation.userInvocable, true)
  assert.throws(() => parseSkill('# no frontmatter', SKILL_FILE), /frontmatter/u)
})

test('registerHost registers the skill, the default-on tool and the four routes', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, skills, tools } = makeCtx()
    const summary = await registerHost(ctx, { home })
    assert.deepEqual(summary, { skill: true, tool: true, routes: 4 })
    assert.equal(skills.length, 4)
    assert.deepEqual(skills.map(skill => skill.name).sort(), [
      'council-review', 'council-review-compiler', 'council-review-seat', 'council-review-worker',
    ])
    const entry = skills.find(skill => skill.name === 'council-review')
    assert.equal(entry.invocation.userInvocable, true, 'the entry skill stays user-invocable')
    for (const roleSkill of skills.filter(skill => skill.name !== 'council-review')) {
      assert.equal(roleSkill.invocation.modelInvocable, true, `${roleSkill.name} must be model-invocable`)
      assert.equal(roleSkill.invocation.userInvocable, false, `${roleSkill.name} must not clutter the user catalog`)
    }
    assert.equal(tools.length, 1)
    assert.equal(tools[0].name, 'council_review')
    assert.equal(typeof tools[0].execute, 'function')
  } finally {
    await cleanup()
  }
})

test('the tool waits for the run and returns the report (live tool row, room auto-opens client-side)', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, tools } = makeCtx()
    await registerHost(ctx, { home })
    // Leadership is local; scripted children all "approve" by returning no verdict,
    // which the run records as missing votes and finishes as round-limit. What this
    // test pins is the tool lifecycle: it resolves with a report, not a bare start.
    const value = await tools[0].execute(
      { proposal: 'Review this plan', outcome: 'ship safely' },
      { agent: { session: { id: 'sess-1' }, options: { provider: 'prov', model: 'm1', reasoningEffort: 'off' } }, signal: undefined },
    )
    assert.equal(typeof value.runId, 'string')
    assert.equal(typeof value.report, 'string')
    assert.ok(value.report.length > 100)
    assert.match(value.report, /# Council Review/u)
    assert.ok(['approved', 'round-limit', 'no-progress', 'blocked', 'cancelled'].includes(value.status))
  } finally {
    await cleanup()
  }
})

test('POST /cancel aborts a live tool run and the tool still returns a cancelled report', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const { ctx, tools, routes } = makeCtx({ pendingActivation: true })
    await registerHost(ctx, { home })
    const executing = tools[0].execute(
      { proposal: 'Review the slow plan', outcome: 'ship safely' },
      { agent: { session: { id: 'sess-2' }, options: { provider: 'prov', model: 'm1' } }, signal: undefined },
    )
    const { summary } = await waitForRun(home, ['planning', 'reviewing', 'compiling', 'revising'])
    const cancelRoute = routes.find(route => route.path.endsWith('/cancel'))
    assert.ok(cancelRoute !== undefined, 'POST /cancel route missing')
    const response = await cancelRoute.fetch(new Request('http://local/api/plugins/dsh-plugin-council-review/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: summary.runId }),
    }))
    assert.equal(response.status, 200)
    const value = await executing
    assert.equal(value.status, 'cancelled')
    assert.match(value.report, /cancelled/u)
  } finally {
    await cleanup()
  }
})

test('finalizeInterruptedRuns cancels runs a previous process left mid-flight', async () => {
  const { home, cleanup } = await makeHome()
  try {
    await writeRun({
      runId: '20260101T000000Z-abcd12',
      sessionId: 'sess-old',
      title: 'interrupted',
      status: 'reviewing',
      mode: 'proposal',
      round: 1,
      maxRounds: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: null,
      revision: { id: 'rev-1', body: 'x' },
      seats: [],
      voteRounds: [],
      timeline: [],
      seq: 0,
    }, { home })
    assert.equal(await finalizeInterruptedRuns({ home }), 1)
    const rows = await listRuns({ home })
    const row = rows.find(candidate => candidate.runId === '20260101T000000Z-abcd12')
    assert.equal(row.status, 'cancelled')
    assert.equal(await finalizeInterruptedRuns({ home }), 0, 'second pass must be a no-op')
  } finally {
    await cleanup()
  }
})


test('catalog discovers reasoning efforts through resolveModelInfo, not listModels alone', async () => {
  clearCatalogCache()
  let resolved = 0
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'prov', name: 'Provider' }],
      // DSH's real listModels carries identity only: no reasoning metadata.
      listModels: async () => [{ id: 'm1', name: 'Model One' }],
      resolveModelInfo: async (provider, model) => {
        resolved += 1
        return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'max', name: 'Max' }] } }
      },
    },
  }
  const catalog = await buildCatalog(ctx, undefined)
  assert.equal(catalog.length, 1)
  assert.deepEqual(catalog[0].models[0].reasoningEfforts, ['off', 'max'], 'efforts must come from resolveModelInfo')
  assert.equal(resolved, 1)
  // Second read is served from the short cache instead of re-resolving.
  await buildCatalog(ctx, undefined)
  assert.equal(resolved, 1, 'catalog reads must be cached briefly')
  clearCatalogCache()
})
