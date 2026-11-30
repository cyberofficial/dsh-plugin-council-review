/*
 * Browser half of the Council Review plugin — shared shell.
 *
 * GENERATED bundle source. Do not edit lib/client.js by hand: it is built by
 * scripts/build-client.mjs from src/client/parts/*.js in filename order.
 *
 * This part is Lead-owned. It defines the fetch helper, polling hooks, theme
 * primitives and formatting used by the Council Room part (10-room.js) and the
 * Settings part (20-settings.js). Those parts must not redefine these names.
 */

/** Same-origin plugin API base. Must match lib/index.js. */
const ROUTE_BASE = '/api/plugins/dsh-plugin-council-review'

/** Stylesheet chunks queued by parts; applied once when the plugin mounts. */
const CSS_CHUNKS = []

/**
 * Portal helper, resolved defensively: the room renders above the conversation
 * layout, which clips non-portaled overlays. A host without react-dom degrades
 * to an inline overlay instead of failing the whole bundle.
 */
let createPortal = null
try {
  const reactDom = require('react-dom')
  if (reactDom !== null && reactDom !== undefined && typeof reactDom.createPortal === 'function') {
    createPortal = reactDom.createPortal
  }
} catch {
  createPortal = null
}

/**
 * Queue a stylesheet chunk for this plugin's lifetime.
 * @param {string} text - CSS text. Use the `dshCouncil*` class prefix.
 */
function css(text) {
  CSS_CHUNKS.push(text)
}

/**
 * Fetch one plugin API route as JSON.
 * @param {string} path - Path after the API base, e.g. '/runs'.
 * @param {object} [init] - Optional fetch init; body objects are JSON-encoded.
 * @returns {Promise<any>} parsed JSON body.
 */
async function api(path, init) {
  const request = { credentials: 'same-origin', cache: 'no-store', ...init }
  request.headers = { accept: 'application/json', ...(init && init.headers ? init.headers : {}) }
  if (request.body !== undefined && typeof request.body !== 'string') {
    request.headers['content-type'] = 'application/json'
    request.body = JSON.stringify(request.body)
  }
  let response
  try {
    response = await fetch(ROUTE_BASE + path, request)
  } catch (error) {
    throw new Error('Could not reach DSH Web: ' + (error instanceof Error ? error.message : String(error)))
  }
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error('Council Review API returned HTTP ' + String(response.status))
  }
  if (!response.ok) {
    throw new Error(body && typeof body.error === 'string' ? body.error : 'Council Review API returned HTTP ' + String(response.status))
  }
  return body
}

/**
 * Run an async loader and track its state.
 * @param {() => Promise<any>} loader - loader, recreated on dependency change.
 * @param {readonly any[]} deps - dependencies (like useEffect).
 * @returns {{status: 'loading'|'ready'|'error', value: any, error: Error|null, reload: () => void}}
 */
function useAsync(loader, deps) {
  const [state, setState] = React.useState({ status: 'loading', value: null, error: null })
  const [nonce, setNonce] = React.useState(0)
  React.useEffect(() => {
    let live = true
    setState(current => ({ status: current.status === 'ready' ? 'ready' : 'loading', value: current.value, error: null }))
    Promise.resolve()
      .then(loader)
      .then(value => { if (live) setState({ status: 'ready', value, error: null }) })
      .catch(error => { if (live) setState({ status: 'error', value: null, error: error instanceof Error ? error : new Error(String(error)) }) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce])
  return { ...state, reload: () => setNonce(n => n + 1) }
}

/**
 * Poll a loader on an interval while enabled, without dropping the last good value.
 * @param {() => Promise<any>} loader - loader to re-run.
 * @param {{ms?: number, enabled?: boolean, deps?: readonly any[]}} [options] - poll options.
 * @returns {{status: string, value: any, error: Error|null, reload: () => void}}
 */
function usePolling(loader, options) {
  const opts = options || {}
  const deps = opts.deps || []
  const [state, setState] = React.useState({ status: 'loading', value: null, error: null })
  const [nonce, setNonce] = React.useState(0)
  const enabled = opts.enabled !== false
  const ms = typeof opts.ms === 'number' ? opts.ms : 2000
  React.useEffect(() => {
    let live = true
    const run = () => {
      Promise.resolve()
        .then(loader)
        .then(value => { if (live) setState({ status: 'ready', value, error: null }) })
        .catch(error => {
          if (live) setState(current => ({ status: current.value === null ? 'error' : 'ready', value: current.value, error: error instanceof Error ? error : new Error(String(error)) }))
        })
    }
    run()
    if (!enabled) return () => { live = false }
    const timer = setInterval(run, ms)
    return () => { live = false; clearInterval(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ms, nonce, ...deps])
  return { ...state, reload: () => setNonce(n => n + 1) }
}

/** @returns {boolean} whether the user asked for reduced motion. */
function prefersReducedMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * Track a media query.
 * @param {string} query - CSS media query.
 * @returns {boolean} current match state.
 */
function useMediaQuery(query) {
  const read = () => {
    try { return window.matchMedia(query).matches } catch { return false }
  }
  const [matches, setMatches] = React.useState(read)
  React.useEffect(() => {
    let media
    try { media = window.matchMedia(query) } catch { return undefined }
    const onChange = () => setMatches(media.matches)
    setMatches(media.matches)
    if (typeof media.addEventListener === 'function') media.addEventListener('change', onChange)
    else if (typeof media.addListener === 'function') media.addListener(onChange)
    return () => {
      if (typeof media.removeEventListener === 'function') media.removeEventListener('change', onChange)
      else if (typeof media.removeListener === 'function') media.removeListener(onChange)
    }
  }, [query])
  return matches
}

/** Format an ISO timestamp as a short local clock time. */
function formatTime(iso) {
  if (iso === null || iso === undefined || iso === '') return ''
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return String(iso)
  }
}

/** Format a 0..1 share as a whole percentage. */
function formatPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0%'
  return Math.round(value * 100) + '%'
}

/** Human label for a run status. */
const STATUS_LABELS = {
  planning: 'Planning',
  reviewing: 'Reviewing',
  compiling: 'Compiling findings',
  revising: 'Revising',
  'awaiting-vote': 'Awaiting votes',
  approved: 'Approved',
  'changes-requested': 'Changes requested',
  'round-limit': 'Round limit reached',
  'no-progress': 'No progress',
  blocked: 'Blocked',
  cancelled: 'Cancelled',
  idle: 'Idle',
  voted: 'Voted',
  failed: 'Failed',
  done: 'Done',
  queued: 'Queued',
}

/** Human label for a status; falls back to the raw value. */
function statusLabel(status) {
  return STATUS_LABELS[status] || String(status || 'unknown')
}

/** Whether a status is terminal. */
const TERMINAL_STATUSES = ['approved', 'changes-requested', 'round-limit', 'no-progress', 'blocked', 'cancelled']

/**
 * Polite live-region attributes. Spread onto an element that announces real
 * run phase changes; the room renders one such region.
 */
const ARIA_LIVE = Object.freeze({ 'aria-live': 'polite', 'aria-atomic': 'true' })

/** Whether a run status is finished. */
function isTerminal(status) {
  return TERMINAL_STATUSES.indexOf(status) !== -1
}

/** One-line decision text for a vote round. */
function decisionLabel(tally) {
  if (tally === null || tally === undefined) return 'No tally yet'
  const threshold = typeof tally.threshold === 'number' ? tally.threshold : 0.75
  const share = typeof tally.approvedWeightShare === 'number' ? tally.approvedWeightShare : 0
  const head = (tally.approvedWeight === undefined ? 0 : tally.approvedWeight) + '/' + (tally.totalWeight === undefined ? 0 : tally.totalWeight)
  return (tally.approved ? 'Approved' : 'Changes requested') + ' — ' + head + ' weight (' + formatPct(share) + ', threshold ' + formatPct(threshold) + ')'
}

/** Inline theme icon by name (no external assets). */
function Icon(props) {
  const name = props.name
  const size = props.size || 16
  const common = { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' }
  if (name === 'gavel') {
    return h('svg', common, h('path', { d: 'M2 13.5h6M4.2 2.9l4.6 4.6M6.5 1.6l6 6M9.8 4.6l-3.9 3.9M2.3 10.6l3.1 3.1', stroke: 'currentColor', strokeWidth: '1.3', strokeLinecap: 'round' }))
  }
  if (name === 'shield') {
    return h('svg', common, h('path', { d: 'M8 1.5 13 3.5v4.2c0 3-2.1 5.3-5 6.8-2.9-1.5-5-3.8-5-6.8V3.5L8 1.5Z', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none' }), h('path', { d: 'M5.8 8.1 7.3 9.6l3-3.2', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none', strokeLinecap: 'round' }))
  }
  if (name === 'users') {
    return h('svg', common, h('circle', { cx: '5.8', cy: '5.4', r: '2.2', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none' }), h('path', { d: 'M1.8 13.2c0-2.1 1.8-3.4 4-3.4s4 1.3 4 3.4', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none' }), h('path', { d: 'M10.6 3.6a2.2 2.2 0 0 1 0 3.6M11.9 9.9c1.5.4 2.4 1.4 2.4 3.3', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none', strokeLinecap: 'round' }))
  }
  if (name === 'desk') {
    return h('svg', common, h('rect', { x: '1.8', y: '8', width: '12.4', height: '2', rx: '0.8', fill: 'currentColor', fillOpacity: '0.55' }), h('path', { d: 'M3.4 10v3M12.6 10v3M5 3.2h6v4.3H5z', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none' }))
  }
  if (name === 'chevron') {
    return h('svg', common, h('path', { d: 'M6 3.5 10.5 8 6 12.5', stroke: 'currentColor', strokeWidth: '1.4', fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' }))
  }
  if (name === 'ballot') {
    return h('svg', common, h('rect', { x: '2.2', y: '3.2', width: '11.6', height: '9.6', rx: '1.4', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none' }), h('path', { d: 'm4.9 8.1 1.7 1.7 3.9-4', stroke: 'currentColor', strokeWidth: '1.3', fill: 'none', strokeLinecap: 'round' }))
  }
  return h('svg', common, h('circle', { cx: '8', cy: '8', r: '5.6', stroke: 'currentColor', strokeWidth: '1.2', fill: 'none' }))
}

/** Button. */
function Button(props) {
  const variant = props.variant || 'default'
  const className = 'dshCouncilButton' + (variant === 'primary' ? ' dshCouncilButtonPrimary' : '') + (variant === 'ghost' ? ' dshCouncilButtonGhost' : '')
  return h('button', {
    type: 'button',
    className,
    disabled: props.disabled === true,
    title: props.title,
    'aria-label': props['aria-label'],
    onClick: props.onClick,
  }, props.children)
}

/** Accessible labelled field wrapper. */
function Field(props) {
  const id = React.useId ? React.useId() : undefined
  return h('div', { className: 'dshCouncilField' },
    h('label', { className: 'dshCouncilLabel', htmlFor: id }, props.label),
    h('div', { className: 'dshCouncilControl' }, props.children),
    props.hint ? h('p', { className: 'dshCouncilHint' }, props.hint) : null,
  )
}

/** Labelled number input. */
function NumberInput(props) {
  return h('input', {
    className: 'dshCouncilInput dshCouncilInputNumber',
    type: 'number',
    value: props.value,
    min: props.min,
    max: props.max,
    step: props.step || 1,
    disabled: props.disabled === true,
    'aria-label': props['aria-label'],
    onChange: event => props.onChange(Number(event.target.value)),
  })
}

/** Labelled text input. */
function TextInput(props) {
  return h('input', {
    className: 'dshCouncilInput',
    type: 'text',
    value: props.value,
    placeholder: props.placeholder,
    disabled: props.disabled === true,
    spellCheck: false,
    'aria-label': props['aria-label'],
    onChange: event => props.onChange(event.target.value),
  })
}

/** Textarea used by prompt editors. */
function TextArea(props) {
  return h('textarea', {
    className: 'dshCouncilTextarea',
    value: props.value,
    rows: props.rows || 6,
    disabled: props.disabled === true,
    spellCheck: false,
    'aria-label': props['aria-label'],
    onChange: event => props.onChange(event.target.value),
  })
}

/** Native select. */
function Select(props) {
  return h('select', {
    className: 'dshCouncilInput dshCouncilSelect',
    value: props.value,
    disabled: props.disabled === true,
    'aria-label': props['aria-label'],
    onChange: event => props.onChange(event.target.value),
  }, props.children)
}

/** Status pill. */
function Pill(props) {
  const tone = props.tone || 'neutral'
  return h('span', { className: 'dshCouncilPill dshCouncilPill' + tone.charAt(0).toUpperCase() + tone.slice(1) }, props.children)
}

/** Secondary hint text. */
function Hint(props) {
  return h('p', { className: 'dshCouncilHint' }, props.children)
}

/** Section wrapper with a heading. */
function Section(props) {
  return h('section', { className: 'dshCouncilSection' },
    h('h3', { className: 'dshCouncilSectionTitle' }, props.title),
    props.description ? h('p', { className: 'dshCouncilHint' }, props.description) : null,
    props.children,
  )
}

/**
 * Modal shell: portal to document.body, Escape to close, labelled dialog.
 * Renders only when `open` is true.
 */
function Modal(props) {
  React.useEffect(() => {
    if (props.open !== true) return undefined
    const onKey = event => { if (event.key === 'Escape') { event.stopPropagation(); props.onClose() } }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [props.open, props.onClose])
  if (props.open !== true) return null
  const children = h('div', { className: 'dshCouncilModal', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
    h('header', { className: 'dshCouncilModalHead' },
      h('div', { className: 'dshCouncilModalTitleRow' }, props.icon ? Icon({ name: props.icon, size: 18 }) : null, h('h2', { className: 'dshCouncilModalTitle' }, props.title)),
      h('div', { className: 'dshCouncilModalActions' }, props.actions || null, Button({ variant: 'ghost', onClick: props.onClose, 'aria-label': 'Close', children: '✕' })),
    ),
    h('div', { className: 'dshCouncilModalBody' }, props.children),
  )
  if (props.portal === false || createPortal === null || typeof document === 'undefined') return children
  return createPortal(children, document.body)
}
