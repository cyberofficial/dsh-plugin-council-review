/*
 * Council Room / Settings client render regression (Lead-owned).
 *
 * Why this file exists: the bundle can register every slot correctly and still
 * throw the moment a component actually renders (a missing shared binding did
 * exactly that: opening the Council Room raised `ReferenceError: ARIA_LIVE is
 * not defined`, React unmounted the header button, and the button "vanished").
 * Static registration assertions cannot catch that, so this test mounts the
 * REAL bundle with the REAL React + jsdom and:
 *   - clicks the session-header Council Room button and asserts the courtroom
 *     renders (bench, proposal, one seat per council seat, compiler + worker
 *     desks, weighted tally) and the 75% case renders as NOT approved;
 *   - renders the council_review tool row (Open Council Room present);
 *   - renders the Settings → Council Review section after GET /config.
 * Any render-time exception fails the test with React's captured error.
 *
 * In-process only: no profile is installed/started, no model is called.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(testDir)
const deps = process.env.DSH_TEST_DEPS || join(dirname(root), '.test-deps', 'node_modules')
const LONG_LEAD_PLAN = ['Goal: ship the liveness endpoint safely', 'Focus: compatibility and tests', 'Council: 3 seats - 4 voting weight', 'Rounds: up to 3', ...Array.from({ length: 12 }, (_, index) => `Planning note ${index + 1}: the lead records scope, dependencies and the exact revision.`)].join('\n')
const LONG_REVISION_BODY = Array.from({ length: 300 }, (_, index) => `line ${index + 1} of a deliberately long revision that must stay fully viewable`).join('\n')
const hasDeps = existsSync(join(deps, 'react')) && existsSync(join(deps, 'react-dom')) && existsSync(join(deps, 'jsdom'))

/** Resolve React and react-dom from the same physical copy (pnpm layouts can duplicate React). */
function loadReactStack() {
  const require = createRequire(realpathSync(join(deps, 'react-dom', 'index.js')))
  return {
    React: require('react'),
    ReactDOMClient: require('react-dom/client'),
    JSDOM: createRequire(realpathSync(join(deps, 'jsdom', 'lib', 'api.js')))('jsdom').JSDOM,
  }
}

/** Build a jsdom window with the globals the bundle expects. */
function makeDom(JSDOM) {
  const dom = new JSDOM('<!doctype html><html><body><div id="header-root"></div><div id="row-root"></div><div id="settings-root"></div></body></html>', {
    url: 'http://127.0.0.1:3080/chat',
    pretendToBeVisual: true,
  })
  const { window } = dom
  window.matchMedia = window.matchMedia ?? (query => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }))
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {}
  return dom
}

/** Same-origin API stub with one 75%-rejected run, one config document. */
function installFetch(window, options) {
  const fixture = options && typeof options === 'object' ? options : {}
  const now = new Date().toISOString()
  const longBody = LONG_REVISION_BODY
  const run = fixture.run !== undefined ? fixture.run : {
    runId: 'run-render-1',
    sessionId: 'session-render',
    title: 'Render review',
    status: 'changes-requested',
    background: true,
    mode: 'proposal',
    round: 1,
    maxRounds: 3,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: now,
    seq: 4,
    revision: { id: 'rev-1', label: 'Initial revision', kind: 'proposal', target: 'proposal', length: longBody.length, body: longBody },
    proposal: longBody,
    models: { lead: { provider: 'acme', model: 'model-flash', display: 'acme/model-flash', inherited: true }, inherited: true, perRoleOverrides: {} },
    plan: { goal: 'ship it safely', details: LONG_LEAD_PLAN },
    council: {
      size: 3,
      totalWeight: 4,
      threshold: 0.75,
      securitySeatId: 'seat-3',
      seats: [
        { seatId: 'seat-1', index: 1, role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', brief: 'b' },
        { seatId: 'seat-2', index: 2, role: 'tests', area: 'tests', weight: 1, kind: 'regular', brief: 'b' },
        { seatId: 'seat-3', index: 3, role: 'security', area: 'security', weight: 2, kind: 'security', brief: 'b' },
      ],
    },
    seats: [
      {
        seatId: 'seat-1', index: 1, role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', status: 'voted',
        model: { display: 'acme/model-flash', inherited: true },
        sessions: [
          { round: 1, revisionId: 'rev-1', childSessionId: 'child-1', parentSessionId: 'session-render', mode: 'continuable', startedAt: now, endedAt: now, available: true, route: { provider: 'acme', model: 'model-flash' }, stopReason: 'error' },
          { round: 1, revisionId: 'rev-1', childSessionId: 'child-1b', parentSessionId: 'session-render', mode: 'continuable', startedAt: now, endedAt: now, available: true, route: { provider: 'acme', model: 'model-pro' }, stopReason: 'completed' },
        ],
      },
      { seatId: 'seat-2', index: 2, role: 'tests', area: 'tests', weight: 1, kind: 'regular', status: 'failed', model: { display: 'acme/model-flash', inherited: true }, sessions: [] },
      {
        seatId: 'seat-3', index: 3, role: 'security', area: 'security', weight: 2, kind: 'security', status: 'reviewing',
        model: { display: 'acme/model-flash', inherited: true },
        // A live record exists while the child is still working: endedAt null,
        // live true, status running — the Council Room must auto-open this chat.
        sessions: [{ round: 1, revisionId: 'rev-1', childSessionId: 'child-3', parentSessionId: 'session-render', mode: 'continuable', startedAt: now, endedAt: null, available: true, route: { provider: 'acme', model: 'model-flash' }, live: true, status: 'running' }],
      },
    ],
    voteRounds: [{
      round: 1,
      revisionId: 'rev-1',
      decision: 'revise',
      tally: {
        revisionId: 'rev-1',
        totalWeight: 4,
        approvedWeight: 3,
        rejectedWeight: 0,
        invalidWeight: 0,
        missingWeight: 1,
        approvedWeightShare: 0.75,
        threshold: 0.75,
        approved: false,
        seats: [],
        invalidVoteCount: 0,
        duplicateVoteCount: 0,
      },
      votes: [
        { seatId: 'seat-1', verdict: 'approve', summary: 'ok', findingsCount: 0, stoppedAt: now },
        { seatId: 'seat-3', verdict: 'approve', summary: 'ok', findingsCount: 0, stoppedAt: now },
      ],
      findings: [],
    }],
    compiler: { status: 'idle', sessions: [], outputPreview: '', findingCount: 0, disagreements: [], unresolvedSecurity: [] },
    worker: { status: 'idle', sessions: [], changeSummary: '', patch: '', stoppedAt: null },
    timeline: [{ seq: 1, at: now, phase: 'planned', message: 'council of 3 seats (weight 4)' }, { seq: 4, at: now, phase: 'tallied', message: 'round 1: 3/4 approval (75%)', approved: false }],
    report: '# Council report\n\nchanges requested at exactly 75%',
  }
  const config = {
    config: {
      minSeats: 3, maxSeats: 7, defaultSeats: 0, securityWeight: 2, securitySeatRequired: true,
      maxRounds: 3, concurrency: 3, noProgressRounds: 1, defaultMode: 'auto', codeReviewDefault: 'patch',
      requireAuthorizedPaths: true, roleModels: {}, prompts: {}, extraAllowedRoutes: [],
      fallback: {
        enabled: true, routes: [], perRole: { lead: null, reviewer: null, security: null, compiler: null, worker: null },
        loop: false, maxSwitches: 6, maxRunSwitches: 60, timeLimitSeconds: 0, delayMs: 1500, sticky: 'run',
      },
      background: { defaultMode: 'foreground', maxConcurrent: 64, notifyOnComplete: true, completionMessageMaxChars: 20000 },
    },
    defaults: { minSeats: 3, maxSeats: 7, maxRounds: 3 },
    catalog: [{ provider: 'acme', name: 'Command Code', models: [{ model: 'model-flash', name: 'Flash', reasoningEfforts: ['off', 'max'] }] }],
    allowedRoutes: null,
    promptPlaceholders: { reviewer: ['runId'], lead: ['runId'] },
    activeCouncils: 1,
    maxConcurrentCouncils: 64,
  }
  const respond = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
  window.fetch = (input) => {
    const url = new URL(String(input), 'http://127.0.0.1:3080/')
    if (url.pathname.endsWith('/config')) return respond(config)
    if (url.pathname.endsWith('/runs')) {
      if (url.searchParams.get('runId')) return respond({ run })
      const runsRow = fixture.runsRow !== undefined ? fixture.runsRow : { runId: run.runId, title: run.title, status: 'reviewing', round: run.round, background: true, maxRounds: run.maxRounds, createdAt: now, updatedAt: now, sessionId: run.sessionId, approved: false, mode: run.mode, seats: 3, totalWeight: 4, approvedWeight: 3, openable: true, cancelled: false }
      return respond({ runs: [runsRow] })
    }
    if (url.pathname.endsWith('/progress')) return respond({ seq: 0, events: [] })
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ error: 'not found' }) })
  }
}

/** Load the built bundle and capture its plugin definition. */
function loadBundle(window, React, ReactDOM) {
  const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  let capture
  window.__ModuleLoader__ = { load: spec => { capture = spec } }
  const factory = new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'URL', 'URLSearchParams', 'console', source)
  factory(window, window.document, window.fetch, setTimeout, clearTimeout, setInterval, clearInterval, URL, URLSearchParams, console)
  assert.ok(capture !== undefined, 'bundle did not call window.__ModuleLoader__.load')
  assert.equal(capture.id, 'dsh-plugin-council-review')
  return capture.factory(id => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    throw new Error(`unexpected require(${JSON.stringify(id)}) from the browser bundle`)
  })
}

/** Minimal slot host that mirrors the registration-time contract. */
function createClientCtx() {
  const registrations = []
  const listeners = new Map()
  // The native right sidebar is where a seat transcript actually opens; record
  // every call so the click-to-open behaviour is assertable.
  const sidebarCalls = []
  const sidebarRight = {
    openResource(address, options) { sidebarCalls.push({ address, options }) },
  }
  const ctx = {
    effect(fn) { return fn() },
    inject(_names, cb) { return cb() },
    on(name, listener) { listeners.set(name, listener); return () => {} },
    get(name) { return name === 'sidebarRight' ? sidebarRight : undefined },
    slots: {
      inject(_name, cb) { return cb() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
  }
  return { ctx, registrations, listeners, sidebarCalls }
}

/** Mount a component into a fresh jsdom root and return its unmount handle. */
async function mount(React, ReactDOMClient, element, id, doc) {
  const container = doc.getElementById(id)
  const root = ReactDOMClient.createRoot(container)
  root.render(element)
  await new Promise(resolve => setTimeout(resolve, 350))
  return { root, container }
}

test('bundle renders the Council Room, the tool row and the settings section without throwing', { skip: !hasDeps }, async () => {
  const { React, ReactDOMClient, JSDOM } = loadReactStack()
  const dom = makeDom(JSDOM)
  const { window } = dom
  // react-dom reads these from the global scope while rendering.
  globalThis.window = window
  globalThis.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  installFetch(window)

  const errors = []
  window.addEventListener('error', event => errors.push(event.error ?? new Error(String(event.message))))
  window.addEventListener('unhandledrejection', event => errors.push(event.reason))
  const originalError = console.error
  console.error = (...args) => {
    const error = args.find(value => value instanceof Error)
    if (error !== undefined) errors.push(error)
    originalError(...args)
  }

  try {
    const plugin = loadBundle(window, React, createRequire(realpathSync(join(deps, 'react-dom', 'index.js')))('react-dom'))
    const { ctx, registrations, listeners, sidebarCalls } = createClientCtx()
    plugin.apply(ctx)
    assert.ok(registrations.length >= 4, 'expected tool row, header action and settings surfaces')
    const names = registrations.map(entry => `${entry.options.name}${entry.options.key ? '/' + entry.options.key : ''}${entry.options.id ? '#' + entry.options.id : ''}`)
    assert.ok(names.includes('tool.call.toolview/council_review'), `tool row missing: ${names.join(', ')}`)
    assert.ok(names.includes('conversation.session.header.utilities#council-review-room-button'), `header button missing: ${names.join(', ')}`)
    assert.ok(names.includes('settings.section#council-review'), `settings section missing: ${names.join(', ')}`)

    // 1. Header button click mounts the courtroom (this used to throw and unmount).
    const Header = registrations.find(entry => entry.options.name === 'conversation.session.header.utilities').component
    const header = await mount(React, ReactDOMClient, React.createElement(Header, { sessionId: 'session-render' }), 'header-root', window.document)
    const button = header.container.querySelector('button')
    assert.ok(button !== null, 'Council Room header button did not render')
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 500))

    const room = window.document.querySelector('.dshCouncilRoom')
    assert.ok(room !== null, `room did not render after click (errors: ${errors.map(error => error && error.message).join(' | ')})`)
    const roomText = room.textContent
    assert.match(roomText, /Lead at the bench/u)
    assert.match(roomText, /Initial revision/u)
    // The revision block must never truncate the revision: the whole body is in
    // the DOM, collapsed visually, with a toggle to reveal all of it.
    const bodyEl = room.querySelector('.dshCouncilProposalBody')
    assert.ok(bodyEl !== null, 'revision body missing')
    assert.equal(bodyEl.textContent, LONG_REVISION_BODY, 'the full revision text must be rendered (no slicing)')
    assert.ok(bodyEl.className.includes('Collapsed'), 'a long revision starts collapsed')
    // The lead plan is rendered in full too, never ellipsized.
    const leadPlan = room.querySelector('.dshCouncilBenchPlan')
    assert.ok(leadPlan !== null, 'lead plan block missing')
    assert.equal(leadPlan.textContent, LONG_LEAD_PLAN, 'the full lead plan must be rendered')
    const leadToggle = [...room.querySelectorAll('button')].find(button => /Show full lead plan/u.test(button.textContent || ''))
    assert.ok(leadToggle !== undefined, 'a show-full-lead-plan toggle must exist')
    leadToggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(room.querySelector('.dshCouncilBenchPlan').className.includes('Expanded'), 'lead plan must expand')
    assert.equal(room.querySelector('.dshCouncilBenchPlan').textContent, LONG_LEAD_PLAN)
    const toggle = [...room.querySelectorAll('button')].find(button => /Show full revision/u.test(button.textContent || ''))
    assert.ok(toggle !== undefined, 'a show-full-revision toggle must exist')
    assert.match(toggle.textContent, /300 lines/u)
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 50))
    const expanded = room.querySelector('.dshCouncilProposalBody')
    assert.ok(expanded.className.includes('Expanded'), 'toggle must expand the revision')
    assert.equal(expanded.textContent, LONG_REVISION_BODY, 'expanding must not lose text')
    assert.match(roomText, /Security/u, 'security seat must render')
    assert.match(roomText, /2 votes/u, 'security seat must show its double weight')
    assert.match(roomText, /Compiler/u)
    assert.match(roomText, /Worker/u)
    assert.match(roomText, /Round 1\/3/u)
    // 2. Exactly 75% must never display as approved.
    assert.match(roomText, /3\/4/u)
    assert.match(roomText, /Not approved/u)
    assert.doesNotMatch(roomText, /^Approved$/mu, 'exactly 75% must not render as approved')
    assert.equal(room.querySelectorAll('.dshCouncilSeat').length, 3, 'one seat card per council seat')
    // 2b. A seat that switched route shows the served model and a fallback badge.
    const seatOne = room.querySelector('.dshCouncilSeat')
    assert.match(seatOne.textContent, /acme\/model-pro/u, 'the seat must show the route that actually served it')
    assert.match(seatOne.textContent, /fallback/u, 'a switched seat must be marked as a fallback')
    // 3. The report and per-round votes are present.
    assert.match(roomText, /Changes requested/u)
    // 2c. Background pill and the N/M active-councils counter render.
    assert.match(roomText, /background/u)
    assert.match(roomText, /1\/64 active/u)
    // 2d. A working seat advertises a live transcript, and clicking it opens that
    // live child session in the native right sidebar (not just the panel).
    const seatCards = [...room.querySelectorAll('.dshCouncilSeat')]
    const liveSeat = seatCards[2]
    assert.match(liveSeat.textContent, /reviewing · live/u, 'a working seat must show "reviewing · live" in its meta line')
    assert.match(liveSeat.textContent, /live/u, 'a working seat must render a live pill')
    liveSeat.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 150))
    const side = room.querySelector('.dshCouncilSide')
    assert.ok(side !== null, 'the seat history panel must render')
    assert.match(side.textContent, /live/u, 'the seat history panel must show the live pill')
    assert.match(side.textContent, /Open chat in side panel/u, 'the explicit opener stays enabled while live')
    assert.equal(sidebarCalls.length, 1, 'clicking a live seat must auto-open its native chat exactly once')
    assert.match(sidebarCalls[0].address, /^dsh-resource:\/\/subagentchat\/session\/child-3\?/u, 'the live child session must be the one opened')
    assert.match(sidebarCalls[0].address, /parent=session-render/u, 'the address must carry the parent session')
    assert.match(sidebarCalls[0].address, /mode=continuable/u, 'the address must carry the depth mode')
    // The room re-renders on the run poll; the ref guard must not reopen the chat.
    await new Promise(resolve => setTimeout(resolve, 2300))
    assert.equal(sidebarCalls.length, 1, 'a 2s poll re-render must not reopen the same live chat')
    // 2e. A finished seat keeps the two-step flow and selects the LATEST attempt
    // of its round (child-1b), never the superseded first attempt (child-1).
    seatCards[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(sidebarCalls.length, 1, 'a finished seat must not auto-open its chat')
    assert.match(room.textContent, /Child session child-1b/u, 'the latest attempt of the round must be selected')
    assert.doesNotMatch(room.textContent, /Child session child-1(?![b])/u, 'the superseded first attempt must not be selected')
    // 2f. A voted seat with no live rationale falls back to the round vote record.
    const fallbackVote = room.querySelector('.dshCouncilVote')
    assert.ok(fallbackVote !== null, 'a voted seat must render its Vote block from the round record')
    assert.match(fallbackVote.textContent, /Approve/u, 'the round verdict must render in the Vote block')
    assert.equal(fallbackVote.querySelector('.dshCouncilVoteSummary').textContent, 'ok', 'the round vote summary must render in the Vote block')
    const openChatButton = [...room.querySelectorAll('button')].find(element => /Open chat in side panel/u.test(element.textContent || ''))
    assert.ok(openChatButton !== undefined, 'the finished seat keeps its explicit opener')
    openChatButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(sidebarCalls.length, 2, 'the explicit opener must still open the finished attempt')
    assert.match(sidebarCalls[1].address, /session\/child-1b\?/u, 'the explicit opener must open the latest attempt')
    header.root.unmount()

    // 4. Tool row renders with its Open Council Room action.
    const Row = registrations.find(entry => entry.options.name === 'tool.call.toolview').component
    const opened = []
    const row = await mount(React, ReactDOMClient, React.createElement(Row, {
      phase: 'result',
      block: { args: { text: () => 'Review the migration plan' }, isError: false, content: [] },
      sessionId: 'session-render',
      openRoomForSession: (...args) => opened.push(args),
    }), 'row-root', window.document)
    assert.match(row.container.textContent, /Review the migration plan/u)
    const openButton = [...row.container.querySelectorAll('button')].find(element => /Open Council Room/u.test(element.textContent))
    assert.ok(openButton !== undefined, 'tool row lost its Open Council Room action')
    openButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    assert.equal(opened.length, 1, 'Open Council Room must call the room opener')
    row.root.unmount()

    // 5. Settings section renders its editable fields after GET /config.
    const Settings = registrations.find(entry => entry.options.name === 'settings.section').component
    const settings = await mount(React, ReactDOMClient, React.createElement(Settings, {}), 'settings-root', window.document)
    const settingsText = settings.container.textContent
    assert.match(settingsText, /Council Review/u)
    assert.match(settingsText, /Maximum rounds|Max rounds/u)
    assert.match(settingsText, /Model fallback/u, 'the fallback settings section must render')
    assert.match(settingsText, /Enable fallback routes/u)
    // Background councils section renders.
    assert.match(settingsText, /Background councils/u)
    assert.match(settingsText, /Max concurrent councils/u)
    assert.ok(settings.container.querySelector('[aria-label="Max concurrent councils"]') !== null)
    // Regression: the fallback selects must render real <option> children (an
    // empty select is unusable, and this shipped once because the options were
    // passed as a prop instead of as children).
    const providerSelect = settings.container.querySelector('[aria-label="Fallback route provider"]')
    assert.ok(providerSelect !== null, 'fallback provider select missing')
    assert.ok(providerSelect.querySelectorAll('option').length >= 2,
      'fallback provider select must have catalog options, not an empty list')
    providerSelect.value = 'acme'
    providerSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 50))
    const modelSelect = settings.container.querySelector('[aria-label="Fallback route model"]')
    assert.ok(modelSelect !== null, 'fallback model select missing')
    assert.ok(modelSelect.querySelectorAll('option').length >= 2,
      'fallback model select must populate after a provider is chosen')
    const stickySelect = settings.container.querySelector('[aria-label="Failed route handling"]')
    assert.ok(stickySelect !== null && stickySelect.querySelectorAll('option').length === 2,
      'the failed-route select must render its two choices')
    assert.ok(settings.container.querySelectorAll('input, select, textarea').length >= 10, 'settings section must render editable controls')
    settings.root.unmount()

    assert.deepEqual(errors.map(error => String(error instanceof Error ? error.message : error)), [], 'no render/console error is allowed')
  } finally {
    console.error = originalError
    dom.window.close()
  }
})

test('bundle renders live seat verdicts, a live voting count and the auto round label', { skip: !hasDeps }, async () => {
  const { React, ReactDOMClient, JSDOM } = loadReactStack()
  const dom = makeDom(JSDOM)
  const { window } = dom
  globalThis.window = window
  globalThis.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  const now = new Date().toISOString()
  const revisionBody = 'Add a retry to the liveness endpoint.'
  const liveVoteSummary = 'Two findings: the retry can double-send.\nGate it on the attempt id.'
  // An undecided auto run: the lead has not chosen the round count yet, two
  // seats already voted, and the host has not written a round tally.
  const run = {
    runId: 'run-live-2',
    sessionId: 'session-live',
    title: 'Live vote review',
    status: 'reviewing',
    background: false,
    mode: 'proposal',
    round: 0,
    maxRounds: 0,
    roundsAuto: true,
    roundsDecision: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    seq: 2,
    revision: { id: 'rev-live', label: 'Live revision', kind: 'proposal', target: 'proposal', length: revisionBody.length, body: revisionBody },
    proposal: revisionBody,
    models: { lead: { provider: 'acme', model: 'model-flash', display: 'acme/model-flash', inherited: true }, inherited: true, perRoleOverrides: {} },
    plan: { goal: 'ship the retry safely', details: 'Goal: ship the retry safely' },
    council: {
      size: 3,
      totalWeight: 4,
      threshold: 0.75,
      securitySeatId: 'seat-3',
      seats: [
        { seatId: 'seat-1', index: 1, role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', brief: 'b' },
        { seatId: 'seat-2', index: 2, role: 'tests', area: 'tests', weight: 1, kind: 'regular', brief: 'b' },
        { seatId: 'seat-3', index: 3, role: 'security', area: 'security', weight: 2, kind: 'security', brief: 'b' },
      ],
    },
    seats: [
      {
        seatId: 'seat-1', index: 1, role: 'correctness', area: 'correctness', weight: 1, kind: 'regular', status: 'voted',
        verdict: 'reject', findingsCount: 2, votedAt: now, summary: liveVoteSummary,
        findings: [
          { id: 'f-1', seatId: 'seat-1', severity: 'high', location: 'src/liveness.js:42', condition: 'retry after a timeout', impact: 'duplicate probe', evidence: 'send() is called twice' },
          { id: 'f-2', seatId: 'seat-1', severity: 'medium', location: 'src/liveness.js:88', condition: 'two concurrent retries', impact: 'stale counter', evidence: 'counter never reset' },
        ],
        model: { display: 'acme/model-flash', inherited: true }, sessions: [],
      },
      {
        seatId: 'seat-2', index: 2, role: 'tests', area: 'tests', weight: 1, kind: 'regular', status: 'voted',
        verdict: 'approve', findingsCount: 0, votedAt: now, summary: '', findings: [],
        model: { display: 'acme/model-flash', inherited: true }, sessions: [],
      },
      { seatId: 'seat-3', index: 3, role: 'security', area: 'security', weight: 2, kind: 'security', status: 'reviewing', model: { display: 'acme/model-flash', inherited: true }, sessions: [] },
    ],
    voteRounds: [],
    compiler: { status: 'idle', sessions: [], outputPreview: '', findingCount: 0, disagreements: [], unresolvedSecurity: [] },
    worker: { status: 'idle', sessions: [], changeSummary: '', patch: '', stoppedAt: null },
    timeline: [],
    report: '',
  }
  installFetch(window, {
    run,
    runsRow: {
      runId: run.runId, title: run.title, status: run.status, round: run.round, background: false,
      maxRounds: run.maxRounds, roundsAuto: true, createdAt: now, updatedAt: now, sessionId: run.sessionId,
      approved: false, mode: run.mode, seats: 3, totalWeight: 4, approvedWeight: 1, openable: true, cancelled: false,
    },
  })

  const errors = []
  window.addEventListener('error', event => errors.push(event.error ?? new Error(String(event.message))))
  window.addEventListener('unhandledrejection', event => errors.push(event.reason))
  const originalError = console.error
  console.error = (...args) => {
    const error = args.find(value => value instanceof Error)
    if (error !== undefined) errors.push(error)
    originalError(...args)
  }

  try {
    const plugin = loadBundle(window, React, createRequire(realpathSync(join(deps, 'react-dom', 'index.js')))('react-dom'))
    const { ctx, registrations } = createClientCtx()
    plugin.apply(ctx)
    const Header = registrations.find(entry => entry.options.name === 'conversation.session.header.utilities').component
    const header = await mount(React, ReactDOMClient, React.createElement(Header, { sessionId: 'session-live' }), 'header-root', window.document)
    const button = header.container.querySelector('button')
    assert.ok(button !== null, 'Council Room header button did not render')
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 500))

    const room = window.document.querySelector('.dshCouncilRoom')
    assert.ok(room !== null, `room did not render for the live run (errors: ${errors.map(error => error && error.message).join(' | ')})`)
    const roomText = room.textContent
    // 1. An undecided auto run shows "Round 0/auto", never a zero round budget.
    assert.match(roomText, /Round 0\/auto/u)
    assert.doesNotMatch(roomText, /Round 0\/0/u)
    // 2. Each live verdict replaces the neutral "voted" pill and its border.
    const seatCards = [...room.querySelectorAll('.dshCouncilSeat')]
    assert.equal(seatCards.length, 3, 'one seat card per council seat')
    const rejectSeat = seatCards[0]
    assert.match(rejectSeat.textContent, /Reject/u, 'a rejecting seat must show its verdict earlier than the tally')
    assert.doesNotMatch(rejectSeat.textContent, /voted/u, 'a decided seat must not keep the neutral voted pill')
    assert.ok(rejectSeat.className.includes('dshCouncilSeatRejected'), 'a rejecting seat must carry the rejected border class')
    assert.match(rejectSeat.textContent, /2 findings/u, 'the seat meta must append its findings count')
    assert.match(rejectSeat.getAttribute('title') || '', /Reject/u, 'the reject title must carry the verdict')
    assert.match(rejectSeat.getAttribute('title') || '', /Gate it on the attempt id/u, 'the seat title must append the summary snippet')
    const approveSeat = seatCards[1]
    assert.match(approveSeat.textContent, /Approve/u, 'an approving seat must show its verdict earlier than the tally')
    assert.doesNotMatch(approveSeat.textContent, /voted/u, 'a decided seat must not keep the neutral voted pill')
    assert.ok(approveSeat.className.includes('dshCouncilSeatVoted'), 'an approving seat keeps the success border class')
    // 3. Before the host tally exists the room counts live seats, never "Approved".
    assert.match(roomText, /Voting/u)
    assert.match(roomText, /1\/4/u, 'the live figure sums approved weight against the council total weight')
    assert.match(roomText, /2 of 3 seats voted - threshold 75%/u)
    assert.doesNotMatch(roomText, /Approved/u, 'the room must not claim approval before the host tally exists')
    // 4. Opening a decided seat shows its rationale in the detail panel.
    rejectSeat.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 150))
    const voteBlock = room.querySelector('.dshCouncilVote')
    assert.ok(voteBlock !== null, 'the seat detail panel must render a Vote block')
    assert.match(voteBlock.textContent, /Reject/u, 'the Vote block must repeat the verdict')
    const voteSummary = voteBlock.querySelector('.dshCouncilVoteSummary')
    assert.ok(voteSummary !== null, 'the vote summary must render as a paragraph')
    assert.equal(voteSummary.textContent, liveVoteSummary, 'the summary must render verbatim, line breaks included')
    assert.match(voteBlock.textContent, /high/u, 'the finding severity must render')
    assert.match(voteBlock.textContent, /src\/liveness\.js:42/u, 'the finding location must render')
    assert.match(voteBlock.textContent, /send\(\) is called twice/u, 'the finding evidence must render')
    // 5. A voted seat with no rationale is called out, never fabricated.
    approveSeat.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 150))
    const emptyVote = room.querySelector('.dshCouncilVote')
    assert.ok(emptyVote !== null, 'a voted seat with no rationale still renders its Vote block')
    assert.match(emptyVote.textContent, /Approve/u, 'the empty seat keeps its verdict pill')
    assert.match(emptyVote.textContent, /No rationale supplied by this seat\./u, 'the missing rationale must be called out')
    assert.deepEqual(errors.map(error => String(error instanceof Error ? error.message : error)), [], 'no render/console error is allowed')
    header.root.unmount()
  } finally {
    console.error = originalError
    dom.window.close()
  }
})
