/**
 * Background-run support: per-session admission, run-owned lifetime, and the
 * completion delivery into the calling chat.
 *
 * A background run must NOT be owned by the tool call's `exec.signal`: the tool
 * returns immediately, and that signal dies with the turn. Each run gets a
 * private AbortController (see `active-runs.js`); only `/cancel`, plugin
 * unload, or an explicit cancel ends it. When the run reaches a terminal
 * state, `deliverCompletion` queues a follow-up message on the calling agent
 * so the main chat's LLM reads and processes the result.
 */

import { sessionIdOf } from './models.js'

/** Terminal run statuses that trigger a completion delivery. */
export const TERMINAL_STATUSES = Object.freeze([
  'approved', 'changes-requested', 'round-limit', 'no-progress', 'blocked', 'cancelled',
])

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Build the completion message delivered to the main chat when a background
 * run ends. The full report stays in the run record / Council Room; the
 * message carries the status, summary and a capped report excerpt.
 *
 * @param {{ run: Record<string, any>, maxChars: number }} input
 * @returns {{ type: 'text', text: string }} one content block
 */
export function buildCompletionBlock({ run, maxChars }) {
  // Cap applies to the whole delivered block, not just the excerpt, so the
  // follow-up message itself stays within the configured budget.
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.round(maxChars) : 20_000
  const runId = readString(run?.runId)
  const status = readString(run?.status) || 'finished'
  const summary = readString(run?.summary)
  const report = readString(run?.report)
  const header = [
    '<council_review_complete>',
    `runId: ${JSON.stringify(runId)}`,
    `status: ${JSON.stringify(status)}`,
    ...(summary === '' ? [] : [`summary: ${JSON.stringify(summary)}`]),
    '',
    'A Council Review running in the background has finished. The full markdown report is in the run record and in the Council Room (open it from the header gavel button, run ' + runId + ').',
    '',
    'Report excerpt:',
    '```',
  ].join('\n')
  const footer = '\n```\n</council_review_complete>'
  const budget = Math.max(0, cap - header.length - footer.length - 40)
  const excerpt = report === '' ? '' : report.slice(0, budget)
  const truncated = report.length > budget
  const text = header
    + excerpt
    + (truncated ? '\n… (truncated; full report in the run record)' : '')
    + footer
  return { type: 'text', text: truncated && text.length > cap ? text.slice(0, cap) : text }
}

/**
 * Deliver the completion message to the calling agent exactly once.
 *
 * Resolves the live agent by the run's session id through `ctx.agents.get`;
 * when the agent is gone the delivery is skipped and `run.completionDelivered`
 * stays false so a later resume can retry. Never throws: delivery is
 * best-effort and must not break run finalization.
 *
 * @param {{
 *   ctx: object,
 *   run: Record<string, any>,
 *   maxChars: number,
 *   createUserMessage: (input: { content: object[], source: object }) => unknown,
 * }} input
 * @returns {Promise<{ delivered: boolean, reason?: string }>} outcome
 */
export async function deliverCompletion({ ctx, run, maxChars, createUserMessage }) {
  if (!isPlainObject(run)) return { delivered: false, reason: 'no run' }
  if (run.completionDelivered === true) return { delivered: false, reason: 'already delivered' }
  if (!TERMINAL_STATUSES.includes(readString(run.status))) return { delivered: false, reason: 'not terminal' }
  const sessionId = readString(run.sessionId) || sessionIdOf({ session: { id: run.sessionId } })
  if (sessionId === '') return { delivered: false, reason: 'no session id' }
  const agents = ctx?.agents
  const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  if (agent === undefined || agent === null) {
    return { delivered: false, reason: 'calling agent is not live (session closed or restarted)' }
  }
  if (typeof agent.followup !== 'function') {
    return { delivered: false, reason: 'agent does not accept followup' }
  }
  const block = buildCompletionBlock({ run, maxChars })
  const message = createUserMessage({
    content: [block],
    source: {
      kind: 'council-review',
      form: 'notice',
      summary: `council ${readString(run.runId)} ${readString(run.status)}`,
    },
  })
  try {
    agent.followup(message)
  } catch (error) {
    return { delivered: false, reason: error instanceof Error ? error.message : String(error) }
  }
  run.completionDelivered = true
  return { delivered: true }
}

/**
 * Decide whether a new council may start for a session.
 *
 * @param {{ activeCount: number, maxConcurrent: number }} input
 * @returns {{ ok: true } | { ok: false, code: 'DISABLED' | 'AT_CAP', message: string, activeRunIds: string[] }} decision
 */
export function checkAdmission({ activeCount, maxConcurrent, activeRunIds = [] }) {
  const cap = Number.isInteger(maxConcurrent) ? maxConcurrent : 64
  if (cap === 0) {
    return {
      ok: false,
      code: 'DISABLED',
      message: 'council_review is disabled (maxConcurrentCouncils = 0)',
      activeRunIds: [],
    }
  }
  const count = Number.isInteger(activeCount) && activeCount > 0 ? activeCount : 0
  if (count >= cap) {
    return {
      ok: false,
      code: 'AT_CAP',
      message: `council limit reached: ${count}/${cap} councils already running in this chat (${activeRunIds.join(', ')})`,
      activeRunIds: [...activeRunIds],
    }
  }
  return { ok: true }
}
