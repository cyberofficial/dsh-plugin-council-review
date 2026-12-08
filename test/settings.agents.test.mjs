/*
 * Settings → Council Review: Agents tab roster editor + save path regression.
 *
 * Mounts the REAL built bundle with REAL React + jsdom and asserts:
 *   - the Agents tab renders the 7 shipped default toggles from GET /config
 *     `defaultAgents` (display names, not ids) plus the Add agent control;
 *   - toggling a default, adding and removing a custom agent update the form;
 *   - the agent id is frozen once minted (renaming keeps the id);
 *   - a roster with a bad agent (empty brief) fails client validation on the
 *     Agents tab and does NOT POST;
 *   - saving POSTs a minimal `{ config: { agents } }` patch whose payload
 *     matches the edited roster.
 *
 * In-process only: no profile, no model call. Text inputs are driven with
 * native setters because React 18 + jsdom 30 loses the normal `change` path
 * when `react-dom` is loaded before a DOM exists — so this file creates the
 * jsdom window BEFORE requiring react-dom (the other render test does not need
 * text entry, so it keeps its existing order).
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
const hasDeps = existsSync(join(deps, 'react')) && existsSync(join(deps, 'react-dom')) && existsSync(join(deps, 'jsdom'))
const defaultAgentIds = ['correctness', 'compatibility', 'tests', 'maintenance', 'performance', 'api-design', 'data-handling']

/** Build the jsdom window, then load React from it so React's DOM event system is live. */
function loadStack() {
  const { JSDOM } = createRequire(realpathSync(join(deps, 'jsdom', 'lib', 'api.js')))('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="settings-root"></div></body></html>', {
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
  globalThis.window = window
  globalThis.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  const requireReact = createRequire(realpathSync(join(deps, 'react-dom', 'index.js')))
  return {
    window,
    React: requireReact('react'),
    ReactDOMClient: requireReact('react-dom/client'),
    ReactDOM: requireReact('react-dom'),
    close: () => dom.window.close(),
  }
}

/** /config fixture: one catalog provider, the 7 shipped default agents. */
function makeConfig() {
  return {
    config: {
      minSeats: 3, maxSeats: 7, defaultSeats: 0, securityWeight: 2, securitySeatRequired: true,
      maxRounds: 3, concurrency: 3, noProgressRounds: 1, defaultMode: 'auto', codeReviewDefault: 'patch',
      requireAuthorizedPaths: true, roleModels: {}, prompts: {}, extraAllowedRoutes: [],
      fallback: {
        enabled: false, routes: [], perRole: { lead: null, reviewer: null, security: null, compiler: null, worker: null },
        loop: false, maxSwitches: 6, maxRunSwitches: 60, timeLimitSeconds: 0, delayMs: 1500, sticky: 'run',
      },
      background: { defaultMode: 'foreground', maxConcurrent: 64, notifyOnComplete: true, completionMessageMaxChars: 20000 },
      agents: {
        defaults: Object.fromEntries(defaultAgentIds.map(id => [id, true])),
        custom: [],
      },
    },
    defaults: {
      minSeats: 3, maxSeats: 7, maxRounds: 3,
      agents: { defaults: Object.fromEntries(defaultAgentIds.map(id => [id, true])), custom: [] },
    },
    catalog: [{ provider: 'acme', name: 'Acme', models: [{ model: 'model-flash', name: 'Flash', reasoningEfforts: ['off', 'max'] }] }],
    allowedRoutes: null,
    promptPlaceholders: {},
    activeCouncils: 0,
    maxConcurrentCouncils: 64,
    defaultAgents: [
      { id: 'correctness', name: 'Correctness', brief: 'Logic errors and incorrect results.' },
      { id: 'compatibility', name: 'Compatibility', brief: 'Backward compatibility for existing callers.' },
      { id: 'tests', name: 'Tests', brief: 'Missing or weak test coverage.' },
      { id: 'maintenance', name: 'Maintenance', brief: 'Readability and long-term maintainability.' },
      { id: 'performance', name: 'Performance', brief: 'Hot paths and scaling risks.' },
      { id: 'api-design', name: 'Api Design', brief: 'Public API shape and contract clarity.' },
      { id: 'data-handling', name: 'Data Handling', brief: 'Persistence and data-loss risks.' },
    ],
  }
}

/** Same-origin API stub: GET /config once, capture the POST /config patch. */
function installFetch(window, config) {
  const posts = []
  const respond = (body, status = 200) => Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  })
  window.fetch = (input, init) => {
    const url = new URL(String(input), 'http://127.0.0.1:3080/')
    const method = init !== undefined && typeof init.method === 'string' ? init.method.toUpperCase() : 'GET'
    if (url.pathname.endsWith('/config') && method === 'POST') {
      const body = JSON.parse(String(init.body))
      posts.push(body)
      return respond({ saved: true })
    }
    if (url.pathname.endsWith('/config')) return respond(config)
    if (url.pathname.endsWith('/runs')) return respond({ runs: [] })
    if (url.pathname.endsWith('/progress')) return respond({ seq: 0, events: [] })
    return respond({ error: 'not found' }, 404)
  }
  return posts
}

/** Load the built browser bundle and capture its plugin definition. */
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

/** Minimal slot host; captures the registered settings section. */
function createClientCtx() {
  const registrations = []
  const ctx = {
    effect(fn) { return fn() },
    inject(_names, cb) { return cb() },
    on() { return () => {} },
    get() { return undefined },
    slots: {
      inject(_name, cb) { return cb() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
  }
  return { ctx, registrations }
}

/** Set a controlled text field the way React's tracker expects to observe it. */
function setTextValue(window, element, value) {
  assert.ok(element !== null && element !== undefined, 'text field missing')
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(element, value)
  element.dispatchEvent(new window.Event('input', { bubbles: true }))
  element.dispatchEvent(new window.Event('change', { bubbles: true }))
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('Agents tab renders the roster editor and POSTs an agents patch', { skip: !hasDeps }, async () => {
  const stack = loadStack()
  const { window } = stack
  const config = makeConfig()
  const posts = installFetch(window, config)
  const errors = []
  window.addEventListener('error', event => errors.push(event.error ?? new Error(String(event.message))))
  const originalError = console.error
  console.error = (...args) => {
    const error = args.find(value => value instanceof Error)
    if (error !== undefined) errors.push(error)
    originalError(...args)
  }
  try {
    const plugin = loadBundle(window, stack.React, stack.ReactDOM)
    const { ctx, registrations } = createClientCtx()
    plugin.apply(ctx)
    const Settings = registrations.find(entry => entry.options.name === 'settings.section').component
    assert.ok(Settings !== undefined, 'settings section not registered')

    const container = window.document.getElementById('settings-root')
    const rootReact = stack.ReactDOMClient.createRoot(container)
    rootReact.render(stack.React.createElement(Settings, {}))
    await wait(400)

    const tab = id => container.querySelector('#dsh-council-settings-tab-' + id)
    const panel = id => container.querySelector('#dsh-council-settings-panel-' + id)
    const byLabel = label => container.querySelector('[aria-label="' + label + '"]')
    const click = element => element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    const findButton = matcher => [...container.querySelectorAll('button')].find(button => matcher.test(button.textContent || ''))

    // 0. 0.9.0 acceptance: the settings shell renders all FIVE tabs, in order.
    const allTabs = [...container.querySelectorAll('[role="tab"]')]
    assert.deepEqual(allTabs.map(node => node.id), [
      'dsh-council-settings-tab-general',
      'dsh-council-settings-tab-agents',
      'dsh-council-settings-tab-models',
      'dsh-council-settings-tab-runtime',
      'dsh-council-settings-tab-prompts',
    ], 'settings must render all five tabs (general, agents, models, runtime, prompts)')
    assert.equal(container.querySelectorAll('[role="tabpanel"]').length, 5, 'one panel per tab, all mounted')

    // 1. The Agents tab exposes the 7 shipped default toggles + Add agent.
    assert.ok(tab('agents') !== null, 'Agents tab missing')
    click(tab('agents'))
    await wait(80)
    assert.equal(tab('agents').getAttribute('aria-selected'), 'true', 'Agents tab must become active')
    assert.equal(panel('agents').hidden, false, 'Agents panel must be visible after selecting it')
    const defaultToggles = [...panel('agents').querySelectorAll('input[type="checkbox"][aria-label^="Enable default agent "]')]
    assert.equal(defaultToggles.length, 7, 'one toggle per shipped default agent')
    assert.deepEqual(defaultToggles.map(input => input.checked), [true, true, true, true, true, true, true], 'every default starts enabled')
    assert.match(panel('agents').textContent, /Api Design/u, 'display names come from /config defaultAgents, not the ids')
    assert.match(panel('agents').textContent, /Data Handling/u)
    const addButton = findButton(/^Add agent$/u)
    assert.ok(addButton !== undefined, 'Add agent control missing')

    // 2. Toggling a default updates the form (and makes it dirty).
    const correctness = byLabel('Enable default agent Correctness')
    assert.ok(correctness !== null, 'Correctness toggle missing')
    click(correctness)
    await wait(120)
    assert.equal(byLabel('Enable default agent Correctness').checked, false, 'toggling a default must update the checkbox')
    assert.match(container.textContent, /Unsaved changes/u, 'a roster edit must mark the form dirty')

    // 3. Add a custom agent; the id is minted from the name and then frozen.
    click(findButton(/^Add agent$/u))
    await wait(120)
    const nameInput = () => byLabel('Agent 1 name')
    const briefInput = () => byLabel('Agent 1 brief')
    assert.equal(nameInput().value, 'New agent', 'new custom agent starts as "New agent"')
    assert.match(panel('agents').textContent, /Agent id: new-agent/u, 'the id is minted from the name')
    setTextValue(window, nameInput(), 'Perf Reviewer')
    await wait(120)
    assert.equal(nameInput().value, 'Perf Reviewer')
    assert.match(panel('agents').textContent, /Agent id: new-agent/u, 'renaming must not change the frozen id')
    setTextValue(window, briefInput(), 'hot paths')
    await wait(120)
    assert.equal(briefInput().value, 'hot paths')

    // 4. A second, still-invalid agent blocks the save and marks the Agents tab.
    click(findButton(/^Add agent$/u))
    await wait(120)
    assert.equal(byLabel('Agent 2 name').value, 'New agent', 'a new agent starts as "New agent"')
    assert.notEqual(byLabel('Agent 2 provider'), null, 'the second agent gets its own model row')
    assert.match(panel('agents').textContent, /Agent id: new-agent-2/u)
    const saveButton = () => findButton(/^Save changes$/u) ?? findButton(/^Save \d+ changes$/u)
    click(saveButton())
    await wait(150)
    assert.equal(posts.length, 0, 'an invalid roster must not POST')
    assert.ok(tab('agents').querySelector('.dshCouncilTabError') !== null, 'agent errors must mark the Agents tab')
    assert.match(panel('agents').textContent, /Agent brief must be 1 to 2000 characters/u)
    // Removing the invalid second agent returns the form to a valid state.
    click(byLabel('Remove agent 2'))
    await wait(120)
    assert.equal(byLabel('Agent 2 name'), null, 'removing a custom agent must drop its card')
    assert.equal(tab('agents').querySelectorAll('.dshCouncilTabError').length, 0, 'the agent error clears once the bad agent is gone')

    // 6. An optional per-agent model; the provider pick selects its first model.
    const providerSelect = byLabel('Agent 1 provider')
    assert.ok(providerSelect !== null, 'agent provider select missing')
    providerSelect.value = 'acme'
    providerSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
    await wait(120)
    assert.equal(byLabel('Agent 1 provider').value, 'acme')
    assert.equal(byLabel('Agent 1 model').value, 'model-flash', 'the first permitted model is selected')
    assert.equal(byLabel('Agent 1 reasoning effort').value, '')

    // 7. Save POSTs a minimal agents patch matching the edited roster.
    click(saveButton())
    await wait(250)
    assert.equal(posts.length, 1, 'one save must produce one POST')
    const patch = posts[0].config
    assert.deepEqual(Object.keys(patch), ['agents'], 'only the edited agents block is patched')
    assert.equal(patch.agents.defaults.correctness, false, 'the toggled-off default must be in the patch')
    assert.equal(patch.agents.defaults.tests, true, 'untouched defaults stay enabled')
    assert.equal(patch.agents.custom.length, 1, 'one custom agent in the patch')
    assert.deepEqual(patch.agents.custom[0], {
      id: 'new-agent',
      name: 'Perf Reviewer',
      brief: 'hot paths',
      model: { provider: 'acme', model: 'model-flash', reasoningEffort: null },
      enabled: true,
    })
    assert.match(container.textContent, /Saved/u, 'a successful save reports saved state')
    assert.deepEqual(errors.map(error => String(error instanceof Error ? error.message : error)), [], 'no render/console error is allowed')

    const secondSave = saveButton()
    rootReact.unmount()
    void secondSave
  } finally {
    console.error = originalError
    stack.close()
  }
})
