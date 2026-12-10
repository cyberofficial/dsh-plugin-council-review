/*
 * Client bundle load test (verify-owned, task-7).
 *
 * Proves the browser half really loads the way DSH Web loads it:
 *   1. `lib/client.js` is byte-identical to a fresh build of src/client/parts.
 *   2. It installs exactly one `window.__ModuleLoader__.load` module whose
 *      factory returns a plugin object with `inject: ['slots']` and `apply`.
 *   3. Calling `apply(fakeClientCtx)` never throws and registers the required
 *      slots: tool.call.toolview keyed `council_review`, settings.section with
 *      id `council-review`, settings.section.icon, and a header action slot.
 *   4. The bundle has no import/export tokens and only requires `react`.
 *
 * Mock only: fake module loader, jsdom (if installed at ../.test-deps) or a
 * tiny DOM stub, and a stubbed client ctx. No network, no real DSH runtime.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(testDir)
const depsRoot = resolve(root, '..', '.test-deps')
const bundlePath = join(root, 'lib', 'client.js')

/** Load jsdom + react from the shared .test-deps sandbox when present. */
function loadDeps() {
  if (!existsSync(join(depsRoot, 'package.json'))) return undefined
  try {
    const req = createRequire(join(depsRoot, 'package.json'))
    const ReactDOM = req('react-dom')
    // React and its renderer must be the SAME module instance (pnpm keeps one copy
    // per peer set); resolve React through react-dom's own require context.
    const reactFromRenderer = createRequire(req.resolve('react-dom'))('react')
    return {
      JSDOM: req('jsdom').JSDOM,
      React: reactFromRenderer,
      ReactDOM,
      ReactDOMServer: req('react-dom/server'),
      ReactDOMClient: req('react-dom/client'),
      ReactTestUtils: (() => { try { return req('react-dom/test-utils') } catch { return undefined } })(),
    }
  } catch {
    return undefined
  }
}

/** Minimal DOM stub used only when jsdom is unavailable. */
function createDomStub() {
  const makeElement = (tag) => ({
    tagName: String(tag).toUpperCase(),
    attributes: {},
    children: [],
    textContent: '',
    setAttribute(name, value) { this.attributes[name] = String(value) },
    getAttribute(name) { return this.attributes[name] },
    append(child) { this.children.push(child); child.parentNode = this },
    appendChild(child) { this.children.push(child); child.parentNode = this },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this)
    },
    removeChild(child) { this.children = this.children.filter(c => c !== child) },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null },
    querySelectorAll() { return [] },
  })
  const head = makeElement('head')
  const body = makeElement('body')
  const document = {
    head,
    body,
    documentElement: makeElement('html'),
    createElement: (tag) => makeElement(tag),
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      const match = /^style\[data-plugin="([^"]+)"\]$/.exec(sel)
      if (!match) return null
      return head.children.find(c => c.tagName === 'STYLE' && c.attributes['data-plugin'] === match[1]) ?? null
    },
    querySelectorAll() { return [] },
  }
  return { window: { document, matchMedia: undefined }, document, JSDOM: undefined }
}

/** A fake client ctx: records every slot registration + effect. */
function createClientCtx() {
  const injects = []
  const registrations = []
  const effects = []
  const ctx = {
    slots: {
      inject(name, callback) {
        injects.push(name)
        const produced = callback()
        // `inject` callbacks may be generators that yield registrations.
        if (produced && typeof produced.next === 'function') {
          for (const _ of produced) void _
        }
        return produced
      },
      register(definition, component) {
        registrations.push({ definition, component })
        return () => {}
      },
    },
    effect(callback, label) {
      const dispose = callback()
      effects.push({ label, dispose })
      return () => {}
    },
  }
  return {
    ctx,
    injects,
    registrations,
    effects,
    disposeAll() {
      while (effects.length > 0) {
        const entry = effects.pop()
        if (typeof entry.dispose === 'function') entry.dispose()
      }
    },
  }
}

/** Find a registration whose definition matches. */
function findRegistration(registrations, predicate) {
  return registrations.find(({ definition }) => definition && predicate(definition))
}

test('client bundle: builds cleanly, loads through __ModuleLoader__, registers surfaces', async (t) => {
  // 1. The shipped bundle must match a fresh build of the parts.
  const check = spawnSync(process.execPath, [join('scripts', 'build-client.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(
    check.status,
    0,
    `node scripts/build-client.mjs --check failed:\n${check.stdout}${check.stderr}`,
  )

  const deps = loadDeps()
  const dom = deps?.JSDOM
    ? new deps.JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/' })
    : createDomStub()
  const window = deps?.JSDOM ? dom.window : dom.window
  const document = deps?.JSDOM ? dom.window.document : dom.document
  if (!window.matchMedia) {
    window.matchMedia = () => ({
      matches: false,
      media: '',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() { return false },
    })
  }

  // 2. Capture the module the bundle hands to the DSH client module loader.
  let captured
  window.__ModuleLoader__ = {
    load(mod) {
      captured = mod
    },
  }

  globalThis.window = window
  globalThis.document = document
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
    if (deps?.JSDOM) {
      try { dom.window.close() } catch { /* ignore */ }
    }
  })

  // 3. Execute the bundle exactly like the browser does.
  const bundleUrl = `${pathToFileURL(bundlePath).href}?load-test=${Date.now()}`
  await import(bundleUrl)

  assert.ok(captured, 'bundle did not call window.__ModuleLoader__.load')
  assert.equal(captured.id, 'dsh-plugin-council-review')
  assert.equal(typeof captured.factory, 'function', 'module had no factory')

  // 4. Only host-provided modules (`react`, defensive `react-dom`) may be required.
  const react = deps?.React
  assert.ok(react, 'react not found in ../.test-deps — cannot load the client bundle')
  const reactDom = deps?.ReactDOM
  const required = []
  const hostModules = { react, 'react-dom': reactDom }
  const fakeRequire = (name) => {
    required.push(name)
    if (Object.hasOwn(hostModules, name)) return hostModules[name]
    throw new Error(`client bundle required an unexpected module: ${name}`)
  }

  const plugin = captured.factory(fakeRequire)
  assert.deepEqual(required, ['react', 'react-dom'], 'factory may require only react and react-dom')
  assert.deepEqual(required.filter(name => !['react', 'react-dom'].includes(name)), [])
  assert.ok(required.includes('react'))
  assert.equal(typeof plugin, 'object', 'factory must return the plugin object')
  assert.equal(typeof plugin.apply, 'function', 'plugin.apply missing')
  assert.deepEqual(plugin.inject, ['slots'], 'plugin must inject only slots')
  assert.equal(plugin.name, 'dsh-plugin-council-review')

  // 5. Static bundle shape: no import/export, generated from parts.
  const bundleText = await import('node:fs').then(({ readFileSync }) => readFileSync(bundlePath, 'utf8'))
  assert.doesNotMatch(bundleText, /^\s*(?:import|export)\s/mu, 'bundle must not use import/export')
  assert.match(bundleText, /part: 00-shell\.js/)
  assert.match(bundleText, /part: 10-room\.js/)
  assert.match(bundleText, /part: 20-settings\.js/)
  assert.match(bundleText, /part: 90-boot\.js/)

  // 6. Apply against a fake client ctx.
  const fake = createClientCtx()
  assert.doesNotThrow(() => plugin.apply(fake.ctx), 'plugin.apply threw')

  // Style injection through ctx.effect.
  const style = document.querySelector('style[data-plugin="dsh-plugin-council-review"]')
  assert.ok(style, 'styles were not injected into document.head')
  assert.ok(String(style.textContent).length > 0, 'injected stylesheet is empty')

  // Required slot contributions — tool row (key council_review + session inject).
  const toolView = findRegistration(fake.registrations, d => d.name === 'tool.call.toolview')
  assert.ok(toolView, 'no tool.call.toolview registration')
  assert.equal(toolView.definition.key ?? toolView.definition.id, 'council_review')
  assert.equal(typeof toolView.definition.inject, 'function', 'tool row must declare an inject() function')
  const toolInjection = toolView.definition.inject('session-1')
  assert.equal(toolInjection.sessionId, 'session-1', 'tool row inject must pass the session id')
  assert.equal(typeof toolInjection.openRoomForSession, 'function', 'tool row inject must expose openRoomForSession')
  assert.equal(typeof toolView.component, 'function', 'tool row component must be a function')

  // Header action slot (id council-review-room-button + session inject).
  const headerButton = findRegistration(fake.registrations, d => d.name === 'conversation.session.header.utilities')
  assert.ok(headerButton, 'no conversation.session.header.utilities registration')
  assert.equal(headerButton.definition.id, 'council-review-room-button')
  assert.equal(typeof headerButton.definition.inject, 'function', 'header button must declare an inject() function')
  assert.equal(headerButton.definition.inject('session-7').sessionId, 'session-7')
  assert.equal(typeof headerButton.component, 'function', 'header button component must be a function')
  assert.ok(fake.injects.includes('conversation.session.header.utilities'))

  // Settings section + nav icon.
  const settingsSection = findRegistration(fake.registrations, d => d.name === 'settings.section')
  assert.ok(settingsSection, 'no settings.section registration')
  assert.equal(settingsSection.definition.id, 'council-review')
  assert.equal(settingsSection.definition.label, 'Council Review')
  assert.equal(settingsSection.definition.order, 27)
  assert.equal(typeof settingsSection.component, 'function')

  const settingsIcon = findRegistration(fake.registrations, d => d.name === 'settings.section.icon')
  assert.ok(settingsIcon, 'no settings.section.icon registration')
  assert.equal(settingsIcon.definition.id, 'council-review')
  assert.equal(typeof settingsIcon.component, 'function')

  assert.ok(fake.registrations.length >= 4, `expected >=4 slot registrations, got ${fake.registrations.length}`)

  // 6b. Client API base must match the host routes (cross-half contract).
  const HOST_API_BASE = '/api/plugins/dsh-plugin-council-review'
  assert.equal(plugin.ROUTE_BASE, HOST_API_BASE,
    `client ROUTE_BASE ${String(plugin.ROUTE_BASE)} does not match host route base ${HOST_API_BASE}`)

  // 6c. The tool row must shallow-render from a completed tool block (real React, no DOM needed).
  if (deps?.ReactDOMServer) {
    const html = deps.ReactDOMServer.renderToStaticMarkup(react.createElement(toolView.component, {
      phase: 'result',
      block: { args: { text: () => 'Add an rc-file parser' } },
      sessionId: 'session-1',
      openRoomForSession: () => {},
    }))
    assert.match(html, /dshCouncilToolRow/u, 'tool row rendered no root element')
    assert.match(html, /Add an rc-file parser/u, 'tool row dropped the tool proposal text')
    assert.match(html, /Open Council Room|in council|finished/u, 'tool row rendered no room affordance')
  }

  // 6d. Settings maxRounds field accepts 0 (auto), defaults to 1 and explains auto.
  if (deps?.JSDOM && deps?.ReactDOMClient) {
    const settingsView = findRegistration(fake.registrations, d => d.name === 'settings.section')
    const oldFetchSettings = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({
      config: {}, defaults: {}, catalog: [], allowedRoutes: null,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const settingsContainer = document.createElement('div')
    document.body.append(settingsContainer)
    const settingsRoot = deps.ReactDOMClient.createRoot(settingsContainer)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    try {
      const act = react.act ?? deps.ReactTestUtils?.act
      const element = react.createElement(settingsView.component, {})
      if (typeof act === 'function') await act(async () => { settingsRoot.render(element); await new Promise(resolve => setTimeout(resolve, 150)) })
      else { settingsRoot.render(element); await new Promise(resolve => setTimeout(resolve, 150)) }
      const maxRounds = settingsContainer.querySelector('input[aria-label="Maximum rounds"]')
      assert.ok(maxRounds !== null, 'the Maximum rounds number field did not render')
      assert.equal(maxRounds.getAttribute('min'), '0', 'the Maximum rounds field must accept 0 = auto')
      assert.equal(maxRounds.value, '1', 'the client fallback default for maxRounds is 1')
      assert.match(settingsContainer.textContent, /0 = the lead decides \(auto\)/u,
        'the Maximum rounds hint must explain that 0 means the lead decides')
      if (typeof act === 'function') await act(async () => { settingsRoot.unmount() })
      else settingsRoot.unmount()
    } finally {
      settingsContainer.remove()
      globalThis.fetch = oldFetchSettings
      delete globalThis.IS_REACT_ACT_ENVIRONMENT
    }
  }

  // 6e. Room data path: render into jsdom and let the effect fetch the run list from the
  // plugin API; the fake fetch returns a run payload and the component consumes it.
  const oldFetch = globalThis.fetch
  const fetchCalls = []
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url))
    return new Response(JSON.stringify({
      runs: [{
        runId: 'run-123', status: 'approved', round: 2, maxRounds: 3,
        approvedWeight: 4, totalWeight: 4, sessionId: 'session-1',
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { globalThis.fetch = oldFetch })
  if (deps?.JSDOM && deps?.ReactDOMClient) {
    const container = document.createElement('div')
    document.body.append(container)
    const root = deps.ReactDOMClient.createRoot(container)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    t.after(() => { delete globalThis.IS_REACT_ACT_ENVIRONMENT })
    const act = react.act ?? deps.ReactTestUtils?.act
    const renderOnce = async () => {
      const element = react.createElement(toolView.component, {
        phase: 'result',
        block: { args: { text: () => 'room data path' } },
        sessionId: 'session-1',
        openRoomForSession: () => {},
      })
      if (typeof act === 'function') await act(async () => { root.render(element) })
      else root.render(element)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    await renderOnce()
    assert.ok(fetchCalls.length > 0, 'tool row never called the plugin API')
    assert.ok(
      fetchCalls.some(url => url.startsWith(HOST_API_BASE + '/runs?') || url === HOST_API_BASE + '/runs'),
      `tool row fetched an unexpected URL: ${fetchCalls.join(', ')}`,
    )
    assert.match(container.textContent, /approved|round 2/u, 'tool row did not consume the fetched run payload')
    if (typeof act === 'function') await act(async () => { root.unmount() })
    else root.unmount()
    container.remove()
  }

  // 7. Cleanup path must not throw.
  assert.doesNotThrow(() => fake.disposeAll(), 'effect disposers threw')
})
