/*
 * End-to-end council run test (verify-owned, task-7).
 *
 * Drives the PUBLIC plugin surface: import lib/index.js, apply(stubCtx), then
 * tool.execute(args, exec). Every child activation is a scripted fake (mock
 * models only — no provider import, no network). Proves:
 *   - a full two-round run: round 1 requests changes (3/4 = 75% is NOT approved),
 *     compiler brief preserves reviewer evidence + attribution + minority
 *     findings, worker revises, round 2 votes on the NEW revision and approves;
 *   - votes are tied to their revisionId; round-1 votes never count for round 2;
 *   - failed reviewer keeps its weight in the denominator;
 *   - default round limit aborts with a round-limit report;
 *   - cancellation disposes children and returns a cancelled report;
 *   - the persisted run record carries seats/sessions/tally per round.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(testDir)

const fakeHome = mkdtempSync(join(tmpdir(), 'council-verify-e2e-'))
process.env.DSH_HOME = fakeHome
process.env.HOME = fakeHome

const PARENT = { provider: 'mock', model: 'parent-1', reasoningEffort: 'off' }

const PROVIDERS = [
  {
    id: 'mock',
    name: 'Mock',
    models: [
      { id: 'parent-1', name: 'parent-1', reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } },
      { id: 'reviewer-x', name: 'reviewer-x', reasoning: { efforts: [{ id: 'off', name: 'off' }] } },
    ],
  },
  {
    id: 'other',
    name: 'Other',
    models: [{ id: 'alt-1', name: 'alt-1', reasoning: { efforts: [{ id: 'off', name: 'off' }, { id: 'max', name: 'max' }] } }],
  },
]

/** Routes the fake session policy authorizes for child delegation. */
const ALLOWED_ROUTES = [
  { provider: 'mock', model: 'parent-1' },
  { provider: 'mock', model: 'reviewer-x' },
  { provider: 'other', model: 'alt-1' },
]

/** Flatten a prompt option (string or ContentBlock[]) to plain text. */
function promptText(prompt) {
  if (typeof prompt === 'string') return prompt
  if (Array.isArray(prompt)) {
    return prompt.map(block => (typeof block === 'string' ? block : String(block?.text ?? ''))).join('\n')
  }
  return ''
}

/**
 * Classify one scripted activation from the host's exact label:
 *   `council-review <runId> r<round> <lead|reviewer|security|compiler|worker>[ <seatId>]`
 * Falls back to prompt keywords only when the label is absent.
 */
function activationRole(record) {
  const label = String(record.options?.label ?? record.options?.name ?? '')
  const labelMatch = /\br(\d+)\s+(lead|reviewer|security|compiler|worker)\b/i.exec(label)
  if (labelMatch) {
    record.round = Number(labelMatch[1])
    record.role = labelMatch[2].toLowerCase()
    const seatMatch = /\b(seat-\d+)\b/i.exec(label)
    if (seatMatch) record.seatId = seatMatch[1].toLowerCase()
    return record.role
  }
  const text = promptText(record.options?.prompt).toLowerCase()
  const haystack = `${label.toLowerCase()}\n${text}`
  if (/compil|consolidat|dedup/.test(haystack)) return 'compiler'
  if (/worker|revis|revise/.test(haystack)) return 'worker'
  if (/\blead\b|plan the council|plan a council|choose the council/.test(haystack)) return 'lead'
  if (/security/.test(haystack)) return 'security'
  return 'reviewer'
}

/** A finding payload with all fields docs/CONTRACTS.md requires. */
function finding(id, seatId, evidence) {
  return {
    id,
    seatId,
    location: `lib/parser.js:${id === 'F1' ? 10 : 42}`,
    condition: `when ${id} input is malformed`,
    impact: `${id} impact: parser can throw`,
    evidence: `evidence:${evidence}`,
    suggestedChange: `apply change ${id}`,
    severity: id === 'F2' ? 'high' : 'medium',
  }
}

/**
 * Fake sessionProjections service. DSH obtains the run's allowed child routes from the
 * projection handle apply() registers under the key 'councilReviewModelPolicy'.
 */
function createProjections() {
  const projections = new Map()
  const wrap = (key, definition) => ({
    key,
    ...(definition && typeof definition === 'object' ? definition : {}),
    stateOf() { return ALLOWED_ROUTES },
  })
  const service = {
    register(...args) {
      const key = typeof args[0] === 'string' ? args[0] : args[0]?.key
      const definition = typeof args[0] === 'string' ? args[1] : args[0]
      const handle = wrap(key, definition)
      projections.set(key, handle)
      return handle
    },
    get(key) { return projections.get(key) },
    stateOf() { return ALLOWED_ROUTES },
  }
  return service
}

/** Fake child harness: script(record) -> { kind: 'value'|'reject'|'throw', structured }. */
function createHarness(script) {
  const tools = []
  const routes = []
  const effects = []
  const activations = []

  const services = {
    tools: { register(definition) { tools.push(definition); return () => {} } },
    connection: {
      fetch: {
        register(definition) { routes.push(definition); return async () => {} },
      },
    },
    subagents: {
      startActivation(options) {
        const record = {
          options,
          index: activations.length,
          label: String(options?.label ?? options?.name ?? ''),
          disposed: false,
        }
        activations.push(record)
        const childId = `mock-child-${activations.length}`
        record.childId = childId
        const dispose = async () => { record.disposed = true }
        const outcome = script(record)
        const kind = outcome?.kind ?? 'value'
        if (kind === 'throw') throw new Error(outcome?.message ?? 'mock activation failed')
        const structured = outcome?.structured ?? {}
        let result
        if (kind === 'reject') {
          const error = new Error(outcome?.message ?? 'mock child failed')
          error.name = outcome?.errorName ?? 'MockChildError'
          result = Promise.reject(error)
        } else {
          const text = typeof structured === 'string' ? structured : JSON.stringify(structured)
          result = Promise.resolve({
            output: [{ type: 'text', text }],
            structured,
            stopReason: 'completed',
          })
        }
        return { childId, result, dispose, name: record.label || 'mock-child' }
      },
    },
    llm: {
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
    },
    sessionProjections: createProjections(),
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
  return { ctx, tools, routes, activations }
}

/** Import plugin + apply once per harness; return the council_review tool. */
async function loadCouncilTool(harness) {
  const mod = await import(`${pathToFileURL(join(root, 'lib', 'index.js')).href}?e2e=${Date.now()}-${Math.random()}`)
  await mod.apply(harness.ctx, { exposeTool: true })
  const tool = harness.tools.find(definition => definition.name === 'council_review')
  assert.ok(tool, 'council_review tool was not registered')
  return tool
}

/** Tool exec context with a fake agent. */
function executionContext(signal) {
  return {
    agent: { session: { id: 'session-parent' }, options: { ...PARENT } },
    signal,
  }
}

/** Run one execute with a hang guard. */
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

import { statSync } from 'node:fs'

/** Read the persisted run record for a runId (newest record when no id given). */
function readRunRecord(runId) {
  const runsDir = join(fakeHome, 'council-review', 'runs')
  let entries
  try { entries = readdirSync(runsDir) } catch { entries = [] }
  const files = entries.filter(name => name.endsWith('.json'))
  let chosen = runId ? files.find(name => name === `${runId}.json`) ?? files.find(name => name.includes(runId)) : undefined
  if (!chosen && files.length > 0) {
    chosen = files
      .map(name => ({ name, mtime: statSync(join(runsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)[0].name
  }
  assert.ok(chosen, `no persisted run record found (runId=${runId}, dir=${runsDir})`)
  return JSON.parse(readFileSync(join(runsDir, chosen), 'utf8'))
}

test('e2e: two-round run, 75% rejected round 1, new revision approved round 2', async (t) => {
  t.after(() => {
    try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  const reviewerCalls = { count: 0 }
  const seenPrompts = { compiler: '', worker: '', reviewers: [] }

  const harness = createHarness((record) => {
    const role = activationRole(record)
    if (role === 'lead') {
      return {
        structured: {
          council_size: 3,
          focus: 'correctness,tests',
          goal: 'review the proposed rc parser change',
        },
      }
    }
    if (role === 'compiler') {
      seenPrompts.compiler = promptText(record.options.prompt)
      return {
        structured: {
          brief: 'compiled brief: fix evidence:F1 (minority evidence:F3) and security evidence:F2',
          summary: 'compiled findings from seat-1, seat-2, seat-3',
          disagreements: ['seat-1 requested changes while seat-2 approved (minority finding evidence:F3)'],
          unresolvedSecurity: ['evidence:F2: insecure temp file permissions'],
        },
      }
    }
    if (role === 'worker') {
      seenPrompts.worker = promptText(record.options.prompt)
      return {
        structured: {
          summary: 'revised parser: validated input, fixed permissions, kept minority fix evidence:F3',
          patch: 'diff --git a/lib/parser.js b/lib/parser.js\n+validated input\n+chmod 600 temp file\n',
          changeSummary: 'F1: added validation; F2: fixed permissions; F3: kept minor fix',
        },
      }
    }
    // reviewer / security seat
    const seatCall = reviewerCalls.count
    reviewerCalls.count += 1
    seenPrompts.reviewers.push(promptText(record.options.prompt))
    const round = Math.floor(seatCall / 3) + 1
    if (round === 1) {
      if (seatCall === 0) {
        // seat 1: reject with evidence + attribution
        return {
          structured: {
            verdict: 'reject',
            summary: 'parser throws on malformed input',
            findings: [finding('F1', 'seat-1', 'F1')],
            seatId: 'seat-1',
          },
        }
      }
      if (seatCall === 1) {
        return {
          structured: {
            verdict: 'approve',
            summary: 'minor fix only',
            findings: [finding('F3', 'seat-2', 'F3')],
            seatId: 'seat-2',
          },
        }
      }
      return {
        structured: {
          verdict: 'approve',
          summary: 'security follow-up recommended',
          findings: [finding('F2', 'seat-3', 'F2')],
          seatId: 'seat-3',
        },
      }
    }
    return { structured: { verdict: 'approve', summary: 'round 2 revision addressed all findings', findings: [] } }
  })

  const tool = await loadCouncilTool(harness)
  const value = await execute(tool, {
    proposal: 'Add an rc-file parser to the project',
    outcome: 'parse rc files without throwing on malformed input',
    mode: 'code',
    council_size: 3,
    rounds: 2,
  }, executionContext())

  // 1. Run completed and approved on round 2.
  assert.equal(value.status, 'approved', `expected approved, got ${value.status}: ${value.summary}`)
  assert.equal(value.rounds, 2, `expected 2 rounds, got ${value.rounds}`)
  assert.equal(typeof value.report, 'string')
  assert.equal(typeof value.summary, 'string')

  // 2. Compiler brief kept reviewer evidence + attribution + minority findings.
  const compilerPrompt = seenPrompts.compiler.toLowerCase()
  assert.ok(compilerPrompt.length > 0, 'compiler activation never happened')
  // CONTRACTS §4/§5: the compiler must see each finding's evidence with its seat attribution
  // so it can dedupe without losing evidence, attribution or minority findings.
  for (const token of ['evidence:f1', 'evidence:f2', 'evidence:f3']) {
    assert.ok(compilerPrompt.includes(token), `compiler prompt dropped finding ${token} (evidence missing)`)
  }
  assert.match(compilerPrompt, /seat-1/u, 'compiler prompt dropped seat-1 attribution')
  assert.match(compilerPrompt, /seat-2/u, 'compiler prompt dropped minority seat-2 attribution')
  assert.match(compilerPrompt, /reject/u, 'compiler prompt dropped the round-1 reject vote')
  assert.match(compilerPrompt, /minority|disagree/u, 'compiler prompt has no disagreement/minority slot')

  // 3. Worker revised from the compiler brief.
  const workerPrompt = seenPrompts.worker.toLowerCase()
  assert.ok(workerPrompt.length > 0, 'worker activation never happened')
  assert.ok(/evidence:f1|compiled brief/u.test(workerPrompt), 'worker prompt dropped the compiler brief')

  // 4. Report content: status, revision, models, roster, round-by-round, changes,
  //    unresolved findings, recommendation, metadata.
  const report = String(value.report)
  for (const section of [
    /status/iu, /revision/iu, /models? used|models/iu, /council|roster|seat/iu,
    /round/iu, /changes? made|revised|worker/iu, /unresolved/iu, /recommendation/iu, /run id|metadata|session/iu,
  ]) {
    assert.match(report, section, `report missing section matching ${section}`)
  }
  assert.match(report, /approved/iu)

  // 5. Persisted run record: round-by-round tallies keyed to their own revision.
  const record = readRunRecord(value.runId)
  assert.equal(record.status, 'approved')
  assert.ok(Array.isArray(record.voteRounds), 'run record has no voteRounds')
  assert.equal(record.voteRounds.length, 2, `expected 2 vote rounds, got ${record.voteRounds.length}`)
  const [firstRound, secondRound] = record.voteRounds
  assert.ok(firstRound.revisionId && secondRound.revisionId, 'vote rounds missing revisionId')
  assert.notEqual(firstRound.revisionId, secondRound.revisionId, 'round 2 did not review a NEW revision')

  // 6. Round 1: 3 of 4 assigned weight = exactly 75% -> NOT approved.
  assert.equal(firstRound.tally.totalWeight, 4, 'round 1 denominator must be 1+1+2')
  assert.equal(firstRound.tally.approvedWeight, 3, 'round 1 should have 3 approved weight of 4')
  assert.equal(firstRound.tally.approved, false, 'exactly 75% must NOT approve')
  assert.equal(firstRound.decision, 'revise', 'round 1 decision must be revise')

  // 7. Round 2: all seats (4 weight, incl. security weight 2) approve.
  assert.equal(secondRound.tally.totalWeight, 4)
  assert.equal(secondRound.tally.approvedWeight, 4, 'round 2 should approve all 4 weight')
  assert.equal(secondRound.tally.approved, true)
  assert.equal(secondRound.decision, 'approved')
  for (const vote of secondRound.votes ?? []) {
    assert.equal(vote.verdict, 'approve', `round 2 vote not on new revision: ${JSON.stringify(vote)}`)
  }

  // 8. Every vote is tied to the revision it reviewed; round-1 votes not reused.
  for (const round of record.voteRounds) {
    for (const vote of round.votes ?? []) {
      if (vote.revisionId !== undefined) {
        assert.equal(vote.revisionId, round.revisionId, 'vote carries a foreign revisionId')
      }
    }
  }
  assert.notEqual(firstRound.revisionId, secondRound.revisionId)

  // 9. Council roster: odd 3 seats, exactly one security seat with weight 2.
  assert.equal(record.council.size, 3, 'council size must be 3')
  assert.equal(record.council.seats.length, 3)
  const securitySeats = record.council.seats.filter(seat => seat.kind === 'security' || seat.role === 'security')
  assert.equal(securitySeats.length, 1, 'exactly one security seat expected')
  assert.equal(securitySeats[0].weight, 2, 'security seat must carry weight 2')
  assert.equal(record.council.seats.reduce((sum, seat) => sum + seat.weight, 0), 4)
  assert.equal(record.council.threshold, 0.75)

  // 10. Seat sessions persisted per round with parent/child addresses.
  assert.equal(record.seats.length, 3, 'run record must have one row per seat')
  for (const seat of record.seats) {
    assert.ok(Array.isArray(seat.sessions) && seat.sessions.length === 2,
      `seat ${seat.seatId} should have 2 round sessions, got ${seat.sessions?.length}`)
    for (const session of seat.sessions) {
      assert.equal(session.parentSessionId, 'session-parent', 'seat session lost parent address')
      assert.ok(session.childSessionId, 'seat session lost child address')
      assert.ok(session.revisionId, 'seat session lost revisionId')
      assert.equal(session.mode, 'continuable', 'seat session mode must be continuable')
    }
  }
  const totalChildSessions = record.seats.reduce((sum, seat) => sum + seat.sessions.length, 0)
  assert.ok(totalChildSessions >= 6, 'expected reviewer sessions for both rounds')

  // 11. Reload equivalence: persisted record, then the real GET /runs?runId payload.
  const reloaded = readRunRecord(value.runId)
  assert.deepEqual(reloaded.council, record.council, 'reloaded council differs')
  assert.deepEqual(reloaded.seats, record.seats, 'reloaded seats differ')
  assert.deepEqual(reloaded.voteRounds, record.voteRounds, 'reloaded tally differs')

  const runsRoute = harness.routes.find(route => String(route.path ?? '').endsWith('/runs'))
  assert.ok(runsRoute, 'GET /runs route was not registered')
  const runsResponse = await runsRoute.fetch(new Request(`http://localhost${runsRoute.path}?runId=${value.runId}`, { method: 'GET' }))
  assert.equal(runsResponse.status, 200, 'GET /runs?runId failed')
  const runsPayload = await runsResponse.json()
  const detail = runsPayload.run
  assert.ok(detail, 'GET /runs?runId returned no run')
  assert.equal(detail.runId, value.runId)
  assert.deepEqual(detail.council, record.council, 'API reload changed the council roster')
  assert.deepEqual(detail.seats, record.seats, 'API reload changed seat sessions')
  assert.deepEqual(detail.voteRounds, record.voteRounds, 'API reload changed the round tallies')
  assert.equal(detail.status, 'approved')
  assert.equal(typeof detail.report, 'string')

  // Progress polling: seq strictly increases and afterSeq returns only later events.
  const progressRoute = harness.routes.find(route => String(route.path ?? '').endsWith('/progress'))
  assert.ok(progressRoute, 'GET /progress route was not registered')
  const progressResponse = await progressRoute.fetch(
    new Request(`http://localhost${progressRoute.path}?runId=${value.runId}&afterSeq=0`, { method: 'GET' }))
  assert.equal(progressResponse.status, 200, 'GET /progress failed')
  const progressPayload = await progressResponse.json()
  assert.ok(Array.isArray(progressPayload.events) && progressPayload.events.length > 0, 'progress returned no events')
  let previousSeq = 0
  for (const event of progressPayload.events) {
    assert.ok(event.seq > previousSeq, 'progress event seq must strictly increase')
    previousSeq = event.seq
  }
  assert.ok(progressPayload.seq >= previousSeq, 'progress seq must cover the returned events')
  const tailResponse = await progressRoute.fetch(
    new Request(`http://localhost${progressRoute.path}?runId=${value.runId}&afterSeq=${previousSeq}`, { method: 'GET' }))
  const tailPayload = await tailResponse.json()
  for (const event of tailPayload.events ?? []) {
    assert.ok(event.seq > previousSeq, 'afterSeq must only return later events')
  }

  // 12. Read-only default: code mode without authorized_paths returns a patch,
  //     the worker was told to produce a patch, and no repository file was edited.
  assert.ok(/patch|diff/iu.test(workerPrompt), 'worker prompt must request a patch in default code mode')
  assert.ok(record.worker, 'run record has no worker section')
  assert.ok(String(record.worker.patch ?? '').includes('diff --git') || String(record.worker.changeSummary ?? '').length > 0,
    'worker patch/change summary missing')
  assert.equal(record.codeMode, 'patch', 'default code review must be read-only patch mode')
  assert.equal(record.requestedMode, 'code')
  assert.deepEqual(record.authorizedPaths, [], 'no authorized paths were supplied in this run')
  assert.equal(record.worker.appliedPaths ?? undefined, undefined, 'read-only run must not report applied paths')
  assert.ok(record.worker.patch.length > 0, 'read-only run must return a patch')

  // 13. All children disposed.
  assert.ok(harness.activations.length >= 8,
    `expected 6 reviewer + compiler + worker activations (lead plans locally), got ${harness.activations.length}`)
  for (const activation of harness.activations) {
    assert.equal(activation.disposed, true, `activation ${activation.childId} was not disposed`)
  }
})

test('e2e: failed reviewer keeps its seat weight in the denominator', async (t) => {
  t.after(() => {
    try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  let seatCall = 0
  const harness = createHarness((record) => {
    const role = activationRole(record)
    if (role === 'lead') return { structured: { council_size: 3, focus: 'correctness,tests' } }
    if (role === 'compiler') return { structured: { brief: 'fix the crashed seat findings' } }
    if (role === 'worker') return { structured: { summary: 'revised once', patch: 'diff --git a/x b/x\n+1\n' } }
    const n = seatCall
    seatCall += 1
    if (n === 1) return { kind: 'reject', message: 'reviewer child crashed hard' }
    return { structured: { verdict: 'approve', summary: 'ok', findings: [] } }
  })

  const tool = await loadCouncilTool(harness)
  const value = await execute(tool, {
    proposal: 'p',
    outcome: 'o',
    council_size: 3,
    rounds: 1,
  }, executionContext())

  const record = readRunRecord(value.runId)
  const round = record.voteRounds[0]
  assert.ok(round, 'no vote round persisted')
  assert.equal(round.tally.totalWeight, 4, 'failed reviewer must stay in totalWeight')
  assert.equal(round.tally.approvedWeight, 3, 'failed seat contributes 0 approval weight')
  assert.equal(round.tally.missingWeight, 1, 'failed reviewer should count as missing weight')
  assert.equal(round.tally.approved, false, '75% without the failed seat must not approve')
  const failedSeat = record.seats.find(seat => seat.status === 'failed')
  assert.ok(failedSeat, `no seat marked failed: ${record.seats.map(s => `${s.seatId}:${s.status}`).join(',')}`)
  assert.equal(failedSeat.weight, 1, 'failed regular seat keeps weight 1')
})

test('e2e: default round limit of 1 stops after a single review', async (t) => {
  t.after(() => {
    try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  let seatCall = 0
  const harness = createHarness((record) => {
    const role = activationRole(record)
    if (role === 'lead') return { structured: { council_size: 3, focus: 'correctness,tests' } }
    if (role === 'compiler') return { structured: { brief: 'still broken' } }
    if (role === 'worker') return { structured: { summary: 'revised', patch: 'diff --git a/x b/x\n+1\n' } }
    seatCall += 1
    return { structured: { verdict: 'reject', summary: `reject ${seatCall}`, findings: [{ id: `F${seatCall}`, seatId: 'seat-1' }] } }
  })

  const tool = await loadCouncilTool(harness)
  const value = await execute(tool, {
    proposal: 'p',
    outcome: 'o',
    council_size: 3,
  }, executionContext())

  assert.equal(value.rounds, 1, `shipped default maxRounds must be 1, got ${value.rounds}`)
  assert.equal(value.status, 'round-limit', `expected round-limit, got ${value.status}`)
  const record = readRunRecord(value.runId)
  assert.equal(record.voteRounds.length, 1, 'default round limit should persist exactly 1 vote round')
  assert.equal(record.voteRounds[0].tally.approved, false, 'a rejecting round must not approve')
  // A single review never compiles or revises: only the three seats run.
  const roles = harness.activations.map(activation => activationRole(activation))
  assert.equal(roles.filter(role => role === 'reviewer' || role === 'security').length, 3,
    `single review should run 3 seats, got ${roles.join(',')}`)
  assert.equal(roles.includes('compiler'), false, 'a 1-round default limit must not compile')
  assert.equal(roles.includes('worker'), false, 'a 1-round default limit must not revise')
  assert.match(String(value.report), /round[- ]limit/iu)
})

test('e2e: auto rounds let the lead choose 2 and the run votes twice', async (t) => {
  t.after(() => {
    try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  let seatCall = 0
  const harness = createHarness((record) => {
    const role = activationRole(record)
    if (role === 'lead') {
      return { structured: { council_size: 3, focus: 'correctness', rounds: 2, roundsReason: 'one revision expected' } }
    }
    if (role === 'compiler') return { structured: { brief: 'fix the round-1 findings' } }
    if (role === 'worker') return { structured: { summary: 'revised once', patch: 'diff --git a/x b/x\n+1\n' } }
    seatCall += 1
    const round = Math.ceil(seatCall / 3)
    return round === 1
      ? { structured: { verdict: 'reject', summary: 'needs one revision', findings: [{ id: `F${seatCall}`, seatId: 'seat-1' }] } }
      : { structured: { verdict: 'approve', summary: 'revision addressed the findings', findings: [] } }
  })

  const tool = await loadCouncilTool(harness)
  const value = await execute(tool, {
    proposal: 'p',
    outcome: 'o',
    council_size: 3,
    rounds: 0,
  }, executionContext())

  assert.equal(value.rounds, 2, `auto lead chose 2 rounds, run did ${value.rounds}`)
  assert.equal(value.status, 'approved')
  const record = readRunRecord(value.runId)
  assert.equal(record.roundsAuto, true, 'the persisted record must flag auto rounds')
  assert.equal(record.maxRounds, 2, 'the lead decision must replace the auto sentinel')
  assert.deepEqual(record.roundsDecision && record.roundsDecision.rounds, 2)
  assert.equal(record.voteRounds.length, 2, `expected exactly 2 vote rounds, got ${record.voteRounds.length}`)
  assert.equal(record.voteRounds[0].decision, 'revise')
  assert.equal(record.voteRounds[1].decision, 'approved')
  // Auto runs always consult the lead child, even with local lead planning.
  const leadCalls = harness.activations.filter(activation => activationRole(activation) === 'lead')
  assert.equal(leadCalls.length, 1, 'auto rounds must activate the lead planning child once')
  assert.match(String(value.report), /auto: lead chose 2/u)
})


test('e2e: cancellation disposes children and returns a cancelled report', async (t) => {
  t.after(() => {
    try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  const controller = new AbortController()
  let seatCall = 0
  const harness = createHarness((record) => {
    const role = activationRole(record)
    if (role === 'lead') return { structured: { council_size: 3, focus: 'correctness,tests' } }
    if (role === 'compiler') return { structured: { brief: 'something to fix' } }
    if (role === 'worker') return { structured: { summary: 'x', patch: 'diff --git a/x b/x\n+1\n' } }
    seatCall += 1
    if (seatCall === 2) {
      controller.abort()
      return { structured: { verdict: 'approve', summary: 'never counted after abort', findings: [] } }
    }
    return { structured: { verdict: 'approve', summary: 'ok', findings: [] } }
  })

  const tool = await loadCouncilTool(harness)
  const value = await execute(tool, {
    proposal: 'p',
    outcome: 'o',
    council_size: 3,
  }, executionContext(controller.signal))

  assert.equal(value.status, 'cancelled', `expected cancelled, got ${value.status}`)
  assert.match(String(value.report), /cancel/iu)
  const disposals = harness.activations.filter(activation => activation.disposed).length
  assert.equal(disposals, harness.activations.length,
    `cancelled run left ${harness.activations.length - disposals} child activation(s) undisposed`)
})
