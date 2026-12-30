/**
 * Council Review run orchestrator (§6 + §8 of docs/CONTRACTS.md).
 *
 * A run is a bounded loop over an immutable revision:
 *   planning → reviewing → (approved | compiling → revising → reviewing …)
 * with every child step performed through native session-backed child
 * activations (`ctx.subagents.startActivation({ provider: 'spawn', delivery:
 * 'caller', … })`). Every activation is disposed in a `finally`, run state is
 * persisted after each phase, and cancellation produces a `cancelled` report
 * instead of only throwing.
 *
 * The module is host-only glue: all vote math, council composition, prompts and
 * reporting come from `lib/engine/*`.
 */

import {
  planCouncil, resolveAgentRoster, roundProgress, tallyVotes, validateVote,
} from '../engine/council.js'
import {
  buildCompilerPrompt, buildLeadPlanPrompt, buildReviewerPrompt, buildWorkerPrompt,
  parseVoteText, parseJsonObjectFromText,
} from '../engine/prompts.js'
import { stat } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { buildReport } from '../engine/report.js'
import { ROLES, resolveAgentModels } from '../engine/models.js'
import { agentOptionsFor, describeModelErrors, modelsPayload, resolveRunModels, service, sessionIdOf } from './models.js'
import { resolveFallbackChains } from '../engine/fallback.js'
import { createFallbackController, resolveFallbackRoutes, cancellableDelay } from './fallback.js'
import {
  assertRunId, dropLiveRun, findRunContainingSeatSession, getLiveRun, newRunId, putLiveRun, readRun, writeRun,
} from './run-store.js'
import { loadSettings } from './settings-store.js'
import { evaluateChangeSet, formatAuthorizationError, validateAuthorizedPatterns } from './path-policy.js'
import { createGitInspector } from './git-changes.js'

/** Shared best-effort git observer for apply-mode change-set verification. */
const gitInspector = createGitInspector()

/** Every status the orchestrator may assign while running or at rest. */
export const RUN_STATUSES = Object.freeze([
  'planning', 'reviewing', 'compiling', 'revising', 'awaiting-vote',
  'approved', 'changes-requested', 'round-limit', 'no-progress', 'blocked', 'cancelled',
])

/** Review modes a tool call may request. */
export const REQUEST_MODES = Object.freeze(['proposal', 'code', 'qa', 'auto'])

/** Subagent catalog/session mode for a session-backed spawn child. */
export const SEAT_SESSION_MODE = 'continuable'

/** `maxRounds: 0` means auto: the lead planning child decides 1..MAX_ROUNDS. */
export const AUTO_ROUNDS = 0

/** Hard ceiling for any round limit, user-fixed or lead-chosen. */
export const MAX_ROUNDS = 10

/**
 * How the orchestrator waits out a transient subagent-capacity rejection.
 *
 * The harness caps *live child activations per subagent tree* (default 8) and
 * shares that pool with every other child of the calling agent — direct
 * `subagent` calls, teammates, and other council runs alike. A full pool is a
 * temporary condition, not a broken seat: the other children free their slots
 * when they finish, so a rejected seat waits for one instead of being marked
 * `failed` and losing its vote weight (the failure that made seats 4 and 5 of a
 * 5-seat run vanish while a previous run's seats were still live).
 *
 * Delays back off from `initialDelayMs` to `maxDelayMs`; once `budgetMs` has
 * elapsed the rejection is treated as a genuine failure again (with the pool
 * still full, the seat cannot have run). Exported so tests can shrink the wait.
 */
export const CAPACITY_RETRY_POLICY = {
  initialDelayMs: 250,
  maxDelayMs: 2_000,
  budgetMs: 10 * 60 * 1000,
}

/**
 * Whether a child start failed only because the shared subagent pool is full.
 * @param {unknown} error - thrown value from `startActivation`
 * @returns {boolean} true for a transient capacity rejection
 */
export function isCapacityRejection(error) {
  return isPlainObject(error) && error.code === 'ACTIVATION_LIMIT_REACHED'
}

/** Structured-output schema for the lead planning step. */
export const LEAD_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    revisionId: { type: 'string', description: 'Exact revision id under review.' },
    council_size: { type: 'integer', description: 'Odd reviewer count inside the configured range.' },
    focus: { type: 'string', description: 'Optional review focus sentence.' },
    areas: { type: 'array', items: { type: 'string' }, description: 'Review area for each seat.' },
    goal: { type: 'string', description: 'One-line restatement of the outcome.' },
    scope: { type: 'string', description: 'What is under review and what is explicitly out of scope.' },
    dependencies: { type: 'array', items: { type: 'string' }, description: 'What the revision relies on.' },
    outOfScope: { type: 'array', items: { type: 'string' }, description: 'Explicitly excluded work.' },
    rounds: { type: 'integer', description: 'Round limit for this run, 1..10 (auto rounds mode).' },
    roundsReason: { type: 'string', description: 'Optional one-line reason for the round limit.' },
  },
  required: [],
})

/** Structured-output schema for one reviewer/security vote. */
export const VOTE_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['approve', 'reject'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          severity: { type: 'string' },
          location: { type: 'string' },
          condition: { type: 'string' },
          impact: { type: 'string' },
          evidence: { type: 'string' },
          suggestedChange: { type: 'string' },
        },
        required: [],
      },
    },
  },
  required: ['verdict', 'summary', 'findings'],
})

/** Structured-output schema for the compiler step. */
export const COMPILER_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    brief: { type: 'string' },
    summary: { type: 'string' },
    disagreements: { type: 'array', items: { type: 'string' } },
    unresolvedSecurity: { type: 'array', items: { type: 'string' } },
  },
  required: ['brief'],
})

/** Structured-output schema for the worker revision step. */
export const WORKER_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    changeSummary: { type: 'string' },
    patch: { type: 'string' },
    filesChanged: { type: 'array', items: { type: 'string' } },
  },
  required: [],
})

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function readString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @returns {string} ISO timestamp */
function now() {
  return new Date().toISOString()
}

/**
 * Normalize the per-run seat-agent selection (`args.agents`).
 * @param {unknown} requested - raw tool/orchestrator argument
 * @returns {string[] | undefined} selected agent ids, or undefined for "every enabled agent"
 * @throws {Error} when the value is not an array of non-empty id strings
 */
function readAgentSelection(requested) {
  if (requested === undefined || requested === null) return undefined
  if (!Array.isArray(requested)) {
    throw new Error('E_BAD_AGENT_SELECTION: agents must be an array of seat-agent ids')
  }
  const ids = []
  for (const value of requested) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error('E_BAD_AGENT_SELECTION: agents must be an array of seat-agent ids')
    }
    const id = value.trim()
    if (!ids.includes(id)) ids.push(id)
  }
  if (ids.length === 0) {
    throw new Error('E_NO_AGENTS: agents selected no seat agents; enable at least one agent')
  }
  return ids
}

/**
 * Adapt the settings `agents` block to the engine roster input.
 *
 * The settings document stores default toggles as booleans (`{ tests: false }`)
 * because that is what the editor edits; the engine roster expects entries
 * (`{ enabled: false }`). Object entries pass through unchanged so a
 * programmatic caller can still attach a model/name/brief override.
 * @param {unknown} agents - `settings.agents`
 * @returns {{ defaults: Record<string, unknown>, custom: object[] }} roster input
 */
function rosterInput(agents) {
  const block = isPlainObject(agents) ? agents : {}
  /** @type {Record<string, unknown>} */
  const defaults = {}
  if (isPlainObject(block.defaults)) {
    for (const [id, value] of Object.entries(block.defaults)) {
      defaults[id] = typeof value === 'boolean' ? { enabled: value } : value
    }
  }
  return {
    defaults,
    custom: Array.isArray(block.custom) ? block.custom : [],
  }
}

/**
 * Resolve the enabled seat-agent roster, the run selection and every per-agent
 * model route BEFORE the run document exists.
 *
 * Any failure here is a caller/configuration error, not run state: the tool call
 * (foreground) or the background start must fail loudly instead of leaving a
 * "blocked" run behind that nobody can act on.
 *
 * @param {{ settings: object, args: object, resolved: object }} input - run-start inputs
 * @returns {{ roster: object[], selected: string[] | undefined, routes: Record<string, object> }}
 * @throws {Error} E_NO_AGENTS / E_UNKNOWN_AGENT / per-agent route errors
 */
function resolveCouncilAgents({ settings, args, resolved }) {
  const roster = resolveAgentRoster(rosterInput(settings.agents))
  if (roster.length === 0) {
    throw new Error('E_NO_AGENTS: no seat agents are enabled; enable at least one agent in Settings')
  }
  const selected = readAgentSelection(args.agents)
  if (selected !== undefined) {
    const enabled = new Set(roster.map(agent => agent.agentId))
    const unknown = selected.filter(agentId => !enabled.has(agentId))
    if (unknown.length > 0) {
      throw new Error(`E_UNKNOWN_AGENT: agent "${unknown[0]}" is not in the enabled roster (enabled: ${[...enabled].join(', ')})`)
    }
  }
  const validated = resolveAgentModels({
    agents: roster,
    catalog: resolved.catalog,
    allowedRoutes: resolved.allowedRoutes ?? undefined,
    inherited: resolved.inherited,
  })
  if (validated.ok !== true) {
    throw new Error(validated.errors
      .map(error => `agent "${error.agentId}" is not usable [${error.code}]: ${error.message}`)
      .join('; '))
  }
  return { roster, selected, routes: validated.routes }
}

/**
 * Text content of one child result.
 * @param {{ output?: unknown }} [result] - child result
 * @returns {string} joined text blocks
 */
export function resultText(result) {
  const blocks = Array.isArray(result?.output) ? result.output : []
  return blocks
    .filter(block => isPlainObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Cancellation error carrying the abort reason.
 * @param {AbortSignal | undefined} signal - abort signal
 * @returns {Error} abort-shaped error
 */
export function abortError(signal) {
  const reason = signal?.reason
  const error = new Error(typeof reason === 'string' && reason !== '' ? reason : 'council run cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * Whether an error means the run was cancelled.
 * @param {unknown} error - thrown value
 * @param {AbortSignal | undefined} signal - abort signal
 * @returns {boolean} true for cancellation
 */
export function isCancellation(error, signal) {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
}

/** A child attempt exceeded the configured fallback time limit (not cancellation). */
export class StepDeadlineError extends Error {
  /** @param {number} limitMs - deadline that elapsed */
  constructor(limitMs) {
    super(`child did not answer within ${Math.round(limitMs / 1000)}s (fallback time limit)`)
    this.name = 'StepDeadlineError'
  }
}

/** Structural step failure that is not cancellation. */
export class RunBlockedError extends Error {
  /** @param {string} message - reason */
  constructor(message) {
    super(message)
    this.name = 'RunBlockedError'
  }
}

/**
 * Combine settings and tool arguments before any activation happens.
 * @param {{ args?: object, settings: object }} input
 * @returns {{ councilSize: number | undefined, maxRounds: number, mode: string, requestedMode: string, codeMode: string, authorizedPaths: string[], focus: string }}
 * @throws {Error} on invalid arguments
 */
export function resolveRunOptions({ args = {}, settings }) {
  const errors = []
  const minSeats = settings.minSeats
  const maxSeats = settings.maxSeats
  let councilSize
  const rawSize = args.council_size
  if (rawSize !== undefined && rawSize !== null) {
    if (!Number.isInteger(rawSize) || rawSize % 2 === 0 || rawSize < minSeats || rawSize > maxSeats) {
      errors.push(`council_size must be an odd integer between ${minSeats} and ${maxSeats}`)
    } else {
      councilSize = rawSize
    }
  }
  let maxRounds = settings.maxRounds
  if (args.rounds !== undefined && args.rounds !== null) {
    if (!Number.isInteger(args.rounds) || args.rounds < AUTO_ROUNDS || args.rounds > MAX_ROUNDS) {
      errors.push('rounds must be an integer between 0 and 10 (0 = auto)')
    } else {
      maxRounds = args.rounds
    }
  }
  const requestedMode = args.mode ?? settings.defaultMode
  if (!REQUEST_MODES.includes(requestedMode)) {
    errors.push(`mode must be one of ${REQUEST_MODES.join(', ')}`)
  }
  const mode = requestedMode === 'auto'
    ? (readString(args.diff) !== '' ? 'code' : 'proposal')
    : requestedMode
  const authorizedPaths = Array.isArray(args.authorized_paths)
    ? args.authorized_paths.filter(path => typeof path === 'string' && path.trim() !== '')
    : []
  const codeMode = mode === 'code' ? settings.codeReviewDefault : 'patch'
  if (codeMode === 'apply' && settings.requireAuthorizedPaths && authorizedPaths.length === 0) {
    errors.push('code review mode "apply" requires authorized_paths; omit them to receive a patch instead')
  }
  if (!readString(args.proposal)) errors.push('proposal must be a non-empty string')
  if (!readString(args.outcome)) errors.push('outcome must be a non-empty string')
  if (errors.length > 0) throw new Error(`invalid council_review arguments: ${errors.join('; ')}`)
  return {
    councilSize,
    maxRounds,
    mode,
    requestedMode,
    codeMode,
    authorizedPaths,
    focus: readString(args.focus),
    directory: readString(args.directory) || readString(args.cwd) || readString(args.working_directory),
  }
}

/**
 * Resolve the absolute working directory every council child starts in.
 *
 * Explicit `directory` wins (relative paths resolve against the session's
 * current directory); otherwise the calling session's effective directory is
 * used. Children then start where the work lives instead of spending their first
 * turns guessing a workspace root.
 *
 * @param {{ ctx: object, agent: any, requested?: string, signal?: AbortSignal }} input
 * @returns {Promise<string>} absolute directory that exists
 */
export async function resolveCouncilDirectory({ ctx, agent, requested, signal }) {
  // Cordis throws when a non-injected service is read as a property, and
  // `workingDirectory` is deliberately optional here, so probe it through
  // `ctx.get` (service()) instead of touching `ctx.workingDirectory`.
  const workingDirectory = service(ctx, 'workingDirectory')
  let sessionDirectory
  if (workingDirectory !== undefined && typeof workingDirectory.ensure === 'function') {
    try {
      sessionDirectory = await workingDirectory.ensure(agent, signal)
    } catch {
      sessionDirectory = undefined
    }
  }
  if ((typeof sessionDirectory !== 'string' || sessionDirectory === '') && agent?.session?.header?.cwd !== undefined) {
    sessionDirectory = agent.session.header.cwd
  }
  if (typeof sessionDirectory !== 'string' || sessionDirectory === '') sessionDirectory = process.cwd()
  const target = typeof requested === 'string' && requested.trim() !== ''
    ? (isAbsolute(requested.trim()) ? requested.trim() : resolvePath(sessionDirectory, requested.trim()))
    : sessionDirectory
  let info
  try {
    info = await stat(target)
  } catch {
    throw new Error(`council_review directory "${target}" does not exist or is not readable`)
  }
  if (!info.isDirectory()) throw new Error(`council_review directory "${target}" is not a directory`)
  return target
}

/**
 * Build the initial revision under review.
 * @param {{ args: object, mode: string }} input
 * @returns {Record<string, unknown>} revision
 */
export function initialRevision({ args, mode }) {
  const body = mode === 'code' ? (readString(args.diff) || readString(args.proposal)) : readString(args.proposal)
  return {
    id: 'rev-1',
    label: 'Initial revision',
    kind: mode,
    mode,
    target: mode === 'code' ? (readString(args.diff) !== '' ? 'diff' : 'proposal') : 'proposal',
    length: body.length,
    body,
  }
}

/**
 * Create the run document (§7 RunDetail / §8 invariants). Pure: no I/O.
 * @param {{ runId: string, agent: any, args: object, settings: object, resolved: object, options: object }} input
 * @returns {Record<string, unknown>} run state
 */
export function createRunState({ runId, agent, args, settings, resolved, options }) {
  const startedAt = now()
  const sessionId = sessionIdOf(agent)
  const mode = options.mode
  return {
    runId,
    sessionId,
    title: readString(args.proposal).slice(0, 80) || `Council run ${runId}`,
    status: 'planning',
    mode,
    requestedMode: options.requestedMode,
    codeMode: options.codeMode,
    round: 0,
    maxRounds: options.maxRounds,
    // Auto rounds (maxRounds 0): the lead planning child chooses the limit and
    // run.maxRounds is replaced with its decision before the first round.
    roundsAuto: options.maxRounds === AUTO_ROUNDS,
    roundsDecision: null,
    createdAt: startedAt,
    startedAt,
    updatedAt: startedAt,
    finishedAt: null,
    cancelledReason: null,
    blockedReason: null,
    proposal: readString(args.proposal),
    diff: readString(args.diff),
    outcome: readString(args.outcome),
    acceptanceCriteria: Array.isArray(args.acceptance_criteria)
      ? args.acceptance_criteria.filter(item => typeof item === 'string' && item.trim() !== '')
      : [],
    focus: options.focus,
    directory: options.directory,
    authorizedPaths: options.authorizedPaths,
    settings,
    models: modelsPayload({
      models: resolved.models,
      perRoleOverrides: resolved.perRoleOverrides,
      inheritedRoute: resolved.inherited,
      agentRoutes: resolved.agentRoutes,
    }),
    // Seat-agent roster + this run's ordered selection. Seats are planned from
    // this roster; a custom agent's own model travels on models.agents[id].
    agents: {
      roster: Array.isArray(resolved.agentRoster) ? resolved.agentRoster : [],
      selected: Array.isArray(resolved.agentSelection) ? resolved.agentSelection : undefined,
    },
    // A per-run explicit reviewer route outranks every agent model (Part B).
    explicitReviewerRoute: resolved.explicitReviewerRoute === true,
    council: null,
    seats: [],
    revision: initialRevision({ args, mode }),
    plan: null,
    voteRounds: [],
    timeline: [],
    seq: 0,
    compiler: {
      status: 'idle', sessions: [], outputPreview: '', findingCount: 0, disagreements: [], unresolvedSecurity: [],
    },
    worker: { status: 'idle', sessions: [], changeSummary: '', patch: '', stoppedAt: null },
    report: '',
  }
}

/**
 * Route a seat's child must start on.
 *
 * Precedence (Part B): an explicit per-run `args.models.reviewer` wins, then the
 * seat agent's own configured model, then the settings/inherited reviewer route
 * (which itself is args.models.reviewer > settings.roleModels.reviewer >
 * inherited, resolved once in resolveRunModels). The security seat is fixed and
 * privileged, never an agent seat, so it always uses the security role route.
 *
 * @param {Record<string, any>} run - run state (models payload already built)
 * @param {Record<string, any>} seat - planned seat; regular seats carry agentId
 * @returns {Record<string, any> | undefined} payload-shaped route
 */
function seatRouteFor(run, seat) {
  const role = seat?.kind === 'security' ? 'security' : 'reviewer'
  const roleRoute = isPlainObject(run.models?.[role]) ? run.models[role] : undefined
  if (role === 'security') return roleRoute
  if (run.explicitReviewerRoute === true) return roleRoute
  const agentId = readString(seat?.agentId)
  if (agentId === '') return roleRoute
  const agentRoute = isPlainObject(run.models?.agents) ? run.models.agents[agentId] : undefined
  return isPlainObject(agentRoute) ? agentRoute : roleRoute
}

/**
 * Vote admission rule (§8): one fresh vote per (seatId, revisionId).
 * @param {{ votes: object[], vote: object, revisionId: string, seatIds: string[] }} input
 * @returns {{ accepted: true } | { accepted: false, reason: 'invalid' | 'unknown-seat' | 'stale' | 'duplicate' }}
 */
export function acceptVote({ votes, vote, revisionId, seatIds }) {
  if (!isPlainObject(vote)) return { accepted: false, reason: 'invalid' }
  const seatId = readString(vote.seatId)
  if (!seatIds.includes(seatId)) return { accepted: false, reason: 'unknown-seat' }
  if (readString(vote.revisionId) !== revisionId) return { accepted: false, reason: 'stale' }
  if (votes.some(existing => existing.seatId === seatId && existing.revisionId === revisionId)) {
    return { accepted: false, reason: 'duplicate' }
  }
  votes.push(vote)
  return { accepted: true }
}

/**
 * Construct one validated vote from a seat activation outcome.
 * @param {{ seatId: string, revisionId: string, structured: unknown, text: string, stopReason: string }} input
 * @returns {object | undefined} accepted vote, or undefined when malformed/failed
 */
export function buildVote({ seatId, revisionId, structured, text, stopReason }) {
  // A seat that answered completely is a valid vote even when the provider marked
  // the run errored: the common case is a child that printed the required JSON as
  // its final message instead of calling the `structured_output` tool, which the
  // subagent layer reports as stopReason 'error'. The vote content is validated
  // below either way; only an aborted seat can never vote.
  if (stopReason === 'aborted') return undefined
  const payload = isPlainObject(structured) ? structured : undefined
  let candidate
  if (payload !== undefined && typeof payload.verdict === 'string') {
    candidate = { verdict: payload.verdict, findings: payload.findings, summary: payload.summary }
    // A bare structured verdict drops the seat's rationale: recover it from the
    // child's final text before validating the vote. Structured values that are
    // already present keep precedence.
    const hasSummary = typeof candidate.summary === 'string' && candidate.summary.trim() !== ''
    const hasFindings = Array.isArray(candidate.findings) && candidate.findings.length > 0
    if (!hasSummary && !hasFindings) {
      const recovered = parseVoteText(typeof text === 'string' ? text : '')
      if (recovered.ok === true) {
        candidate = { verdict: candidate.verdict, findings: recovered.findings, summary: recovered.summary }
      } else {
        candidate = {
          verdict: candidate.verdict,
          findings: [],
          summary: (typeof text === 'string' ? text.trim() : '').slice(0, 4000),
        }
      }
    }
  } else {
    const parsed = parseVoteText(typeof text === 'string' ? text : '')
    if (parsed.ok !== true) return undefined
    candidate = { verdict: parsed.verdict, findings: parsed.findings, summary: parsed.summary }
  }
  const vote = {
    seatId,
    revisionId,
    verdict: candidate.verdict,
    findings: Array.isArray(candidate.findings) ? candidate.findings.filter(isPlainObject) : [],
    summary: typeof candidate.summary === 'string' ? candidate.summary : '',
    stoppedAt: now(),
  }
  return validateVote(vote).ok ? vote : undefined
}

/**
 * Bounded-concurrency pool. One rejection does not abandon the other workers;
 * the first error is rethrown after every worker settles.
 * @template T, R
 * @param {T[]} items - work items
 * @param {number} limit - max in flight
 * @param {(item: T, index: number) => Promise<R>} worker - one task
 * @returns {Promise<R[]>} results in input order
 */
export async function runPool(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  let firstError
  const width = Math.max(1, Math.min(Number.isInteger(limit) && limit > 0 ? limit : 1, items.length))
  const lanes = Array.from({ length: width }, async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      try {
        results[index] = await worker(items[index], index)
      } catch (error) {
        if (firstError === undefined) firstError = error
        return
      }
    }
  })
  await Promise.all(lanes)
  if (firstError !== undefined) throw firstError
  return results
}

/**
 * Parse the lead plan into a legal odd council size.
 * @param {{ structured: unknown, text: string, settings: object, requested: number | undefined }} input
 * @returns {number} odd size inside [minSeats, maxSeats]
 */
export function readPlanSize({ structured, text, settings, requested }) {
  const min = settings.minSeats
  const max = settings.maxSeats
  const clampOdd = (value) => {
    let size = Math.min(max, Math.max(min, Math.trunc(value)))
    if (size % 2 === 0) size = size - 1 >= min ? size - 1 : size + 1
    return size
  }
  if (Number.isInteger(requested)) return clampOdd(requested)
  const payload = isPlainObject(structured) ? structured : {}
  const structuredSize = payload.council_size ?? payload.size ?? payload.councilSize
  if (Number.isInteger(structuredSize)) return clampOdd(structuredSize)
  const source = typeof text === 'string' ? text : ''
  const named = /\b(?:council[_ ]?size|seats?)\b[^0-9]{0,16}(\d+)/i.exec(source)
  const anyNumber = named ?? /\b(\d+)\b/.exec(source)
  if (anyNumber !== null) {
    const parsed = Number.parseInt(anyNumber[1], 10)
    if (Number.isInteger(parsed)) return clampOdd(parsed)
  }
  return clampOdd(Number.isInteger(settings.defaultSeats) && settings.defaultSeats > 0
    ? settings.defaultSeats
    : min)
}

/**
 * Parse the lead plan into an auto round limit (1..MAX_ROUNDS).
 *
 * Auto runs (`maxRounds: 0`) let the lead decide the limit. Preference order:
 * `payload.rounds`, `payload.maxRounds`, then a "rounds: N" mention in the free
 * text. A missing or unusable value falls back deterministically by mode so an
 * auto run still terminates: 3 for code review, 1 for a proposal review.
 *
 * @param {{ structured: unknown, text: string, run: object }} input
 * @returns {{ rounds: number, reason: string | null, source: 'rounds' | 'maxRounds' | 'text' | 'fallback' }}
 */
export function readPlanRounds({ structured, text, run }) {
  const payload = isPlainObject(structured) ? structured : {}
  const reason = typeof payload.roundsReason === 'string' && payload.roundsReason.trim() !== ''
    ? payload.roundsReason.trim().slice(0, 280)
    : null
  const clamp = (value) => Math.min(MAX_ROUNDS, Math.max(1, Math.trunc(value)))
  const numeric = (value) => (typeof value === 'number' && Number.isFinite(value) ? clamp(value) : undefined)
  const fromRounds = numeric(payload.rounds)
  if (fromRounds !== undefined) return { rounds: fromRounds, reason, source: 'rounds' }
  const fromMaxRounds = numeric(payload.maxRounds)
  if (fromMaxRounds !== undefined) return { rounds: fromMaxRounds, reason, source: 'maxRounds' }
  const source = typeof text === 'string' ? text : ''
  const named = /\brounds?\b[^0-9]{0,16}(\d+)/i.exec(source)
  if (named !== null) {
    const parsed = Number.parseInt(named[1], 10)
    if (Number.isInteger(parsed)) return { rounds: clamp(parsed), reason, source: 'text' }
  }
  const mode = isPlainObject(run) ? run.mode : undefined
  return { rounds: mode === 'code' ? 3 : 1, reason, source: 'fallback' }
}

/**
 * Compact seat session address (§7) for one activation.
 * @param {{ round: number, revisionId: string, parentSessionId: string, childSessionId: string, startedAt: string, endedAt: string }} input
 * @returns {Record<string, unknown>} session record
 */
function seatSession({ round, revisionId, parentSessionId, childSessionId, startedAt, endedAt, route, stopReason, live }) {
  return {
    round,
    revisionId,
    childSessionId,
    parentSessionId,
    mode: SEAT_SESSION_MODE,
    startedAt,
    endedAt: endedAt ?? null,
    ...route === undefined ? {} : { route: { ...route } },
    ...stopReason === undefined ? {} : { stopReason },
    ...live === true ? { live: true, status: 'running' } : {},
    available: true,
  }
}

/**
 * Open a live session record for an activation that just started, so the
 * Council Room can open its transcript while the child is still working.
 * @returns {object} the record, updated in place when the attempt settles.
 */
function beginLiveSession(target, { round, revisionId, parentSessionId, childId, startedAt, route }) {
  const record = seatSession({
    round,
    revisionId,
    parentSessionId,
    childSessionId: childId,
    startedAt,
    endedAt: null,
    route,
    live: true,
  })
  target.sessions.push(record)
  return record
}

/**
 * Close the record for one settled attempt in place (identity by child id).
 * A start-only record that is never closed would show a failed seat as live.
 */
function finishLiveSession(target, childId, { route, stopReason }) {
  const record = target.sessions.find(session => session.childSessionId === childId)
  if (record === undefined) return undefined
  record.endedAt = now()
  record.stopReason = stopReason
  record.live = false
  record.status = 'done'
  if (route !== undefined) record.route = { ...route }
  return record
}

/** Close every record still marked live when the run terminates for any reason. */
function closeLiveSessions(run) {
  const at = typeof run.finishedAt === 'string' ? run.finishedAt : now()
  const close = (record) => {
    if (record === null || typeof record !== 'object' || record.live !== true) return
    record.endedAt = at
    record.stopReason = record.stopReason === undefined ? 'aborted' : record.stopReason
    record.live = false
    record.status = 'done'
  }
  for (const seat of Array.isArray(run.seats) ? run.seats : []) {
    for (const session of Array.isArray(seat.sessions) ? seat.sessions : []) close(session)
  }
  for (const desk of [run.compiler, run.worker]) {
    for (const session of Array.isArray(desk?.sessions) ? desk.sessions : []) close(session)
  }
}

/**
 * Refuse a caller-supplied run id that already names a live or persisted run.
 *
 * `run_id` is an internal continuation hook. A caller that passes an existing id
 * would overwrite that run document and start a nested council, so an existing
 * id is refused with the documented message.
 *
 * @param {{ runId: string, home?: string }} input
 * @returns {Promise<void>}
 */
async function assertFreshRunId({ runId, home }) {
  const id = assertRunId(runId)
  const message = `run id ${id} already exists; omit run_id to start a new run`
  if (getLiveRun(id) !== undefined) throw new Error(message)
  if (await readRun(id, { home }) !== null) throw new Error(message)
}

/**
 * Refuse to start a council from inside one of its own seat children.
 *
 * A seat child that calls council_review again would run a nested council from
 * its own chat. The caller is a descendant subagent when the subagent tree's
 * root session differs from the calling session; if that calling session is
 * already recorded as a seat child of a live or persisted run, the call is
 * refused. Mock contexts without `subagents.rootOf` skip the guard.
 *
 * @param {{ ctx: object, agent: any, home?: string }} input
 * @returns {Promise<void>}
 */
async function assertOutsideSeat({ ctx, agent, home }) {
  const subagents = service(ctx, 'subagents')
  if (subagents === null || typeof subagents !== 'object' || typeof subagents.rootOf !== 'function') return
  const callerSessionId = sessionIdOf(agent)
  let root
  try {
    root = subagents.rootOf(agent)
  } catch {
    return
  }
  const rootSessionId = root?.session?.id
  if (typeof rootSessionId !== 'string' || rootSessionId === '') return
  if (rootSessionId === callerSessionId) return
  const runId = await findRunContainingSeatSession(callerSessionId, { home, limit: 50 })
  if (runId !== null) throw new Error(`council run ${runId} cannot be started from inside its own council seat`)
}

/**
 * Run one council review.
 * @param {{ ctx: object, agent: any, args?: object, config?: object, signal?: AbortSignal, onEvent?: (event: object) => void, onStarted?: (info: { run: object }) => void, onTerminal?: (result: object) => void | Promise<void>, detached?: boolean }} input
 * @returns {Promise<{ runId: string, status: string, rounds: number, report: string, summary: string, run: object }>}
 */
export async function runCouncil({ ctx, agent, args = {}, config = {}, signal, onEvent, onStarted, onTerminal, detached = false }) {
  if (agent === undefined || agent === null) throw new Error('council_review requires a calling agent')
  const home = config?.home
  const settings = isPlainObject(config?.settings)
    ? config.settings
    : await loadSettings({ home })
  // SAFETY: both guards run before any model resolution or child activation.
  const requestedRunId = readString(args.run_id)
  if (requestedRunId !== '') await assertFreshRunId({ runId: requestedRunId, home })
  await assertOutsideSeat({ ctx, agent, home })
  const options = resolveRunOptions({ args, settings })
  options.directory = await resolveCouncilDirectory({
    ctx,
    agent,
    requested: options.directory,
    signal,
  })
  if (options.codeMode === 'apply' && Array.isArray(options.authorizedPaths) && options.authorizedPaths.length > 0) {
    const patternErrors = validateAuthorizedPatterns(options.directory, options.authorizedPaths)
    if (patternErrors.length > 0) throw new Error(`invalid authorized_paths: ${patternErrors.join('; ')}`)
  }
  const resolved = await resolveRunModels({ ctx, agent, args, settings })
  if (resolved.ok !== true) {
    throw new Error(`cannot start council run: ${describeModelErrors(resolved.errors)}`)
  }
  // Seat agents (Part B): the roster, this run's selection and every per-agent
  // route are resolved before the run document exists. A bad roster, an unknown
  // selected id or an unauthorized agent route must fail the CALLER (tool call /
  // background start), never create a blocked run nobody can act on.
  // Precedence for a regular seat: explicit args.models.reviewer > agent model >
  // settings.roleModels.reviewer > inherited (the last two are already collapsed
  // into resolved.models.reviewer by resolveRunModels).
  const explicitReviewerRoute = isPlainObject(args.models) && isPlainObject(args.models.reviewer)
  try {
    const councilAgents = resolveCouncilAgents({ settings, args, resolved })
    resolved.agentRoster = councilAgents.roster
    resolved.agentSelection = councilAgents.selected
    resolved.agentRoutes = councilAgents.routes
  } catch (error) {
    throw new Error(`cannot start council run: ${error instanceof Error ? error.message : String(error)}`)
  }
  resolved.explicitReviewerRoute = explicitReviewerRoute
  // Optional ordered/loopable model fallback: resolve and validate every chain
  // before the first activation so a bad route fails the run start, never mid-run.
  const fallbackSettings = isPlainObject(settings.fallback) ? settings.fallback : {}
  let fallbackChains = {}
  // Per-step ladders, validated independently of each role's primary route: a
  // seat with its own agent model must still fall back to the configured routes.
  let fallbackRouteList = {}
  if (fallbackSettings.enabled === true) {
    const chains = resolveFallbackChains({
      fallback: fallbackSettings,
      primaryRoutes: resolved.models,
      catalog: resolved.catalog,
      allowedRoutes: resolved.allowedRoutes,
      inherited: resolved.inherited,
    })
    if (chains.ok !== true) {
      throw new Error(`cannot start council run: ${chains.errors
        .map(error => `fallback route ${error.index + 1} for role "${error.role}" is not usable [${error.code}]: ${error.message}`)
        .join('; ')}`)
    }
    fallbackChains = chains.chains
    const routeList = resolveFallbackRoutes({
      fallback: fallbackSettings,
      catalog: resolved.catalog,
      allowedRoutes: resolved.allowedRoutes ?? undefined,
      inherited: resolved.inherited,
    })
    if (routeList.ok !== true) {
      throw new Error(`cannot start council run: ${routeList.errors
        .map(error => `fallback route ${error.index + 1} for role "${error.role}" is not usable [${error.code}]: ${error.message}`)
        .join('; ')}`)
    }
    fallbackRouteList = routeList.routes
  }
  const runId = readString(args.run_id) !== '' ? readString(args.run_id) : newRunId()
  const run = createRunState({ runId, agent, args, settings, resolved, options })
  run.fallbacks = []
  run.background = detached === true
  run.completionDelivered = false
  run.fallbackRoutes = fallbackSettings.enabled === true ? fallbackChains : undefined
  run.fallback = fallbackSettings.enabled === true
    ? {
      loop: fallbackSettings.loop === true,
      timeLimitSeconds: fallbackSettings.timeLimitSeconds ?? 0,
      maxSwitches: fallbackSettings.maxSwitches,
      maxRunSwitches: fallbackSettings.maxRunSwitches,
      delayMs: fallbackSettings.delayMs,
      sticky: fallbackSettings.sticky,
    }
    : { enabled: false }
  run.fallbackBudget = { used: 0, limit: fallbackSettings.maxRunSwitches ?? 0 }
  putLiveRun(run)

  const persist = async () => {
    run.updatedAt = now()
    try {
      await writeRun(run, { home })
    } catch (error) {
      run.storeWarning = error instanceof Error ? error.message : String(error)
    }
    putLiveRun(run)
  }

  const emit = (phase, message, extra = {}) => {
    run.seq += 1
    const event = {
      seq: run.seq,
      at: now(),
      phase,
      message,
      round: run.round,
      ...extra,
    }
    run.timeline.push(event)
    if (typeof onEvent === 'function') {
      try {
        onEvent(event)
      } catch {
        // A live-update observer must never break the run.
      }
    }
    return event
  }

  const fallback = createFallbackController({
    run,
    chains: fallbackChains,
    fallbacks: fallbackRouteList,
    fallback: fallbackSettings,
    catalog: resolved.catalog,
    pinnedEffort: settings.childReasoningEffort !== undefined && settings.childReasoningEffort !== 'inherit'
      ? settings.childReasoningEffort
      : undefined,
    signal,
    emit,
  })

  const runtime = createActivationRuntime({ ctx, agent, run, signal, settings, emit })
  await persist()
  // Observers (the tool and the room's cancel registry) need the run id early.
  if (typeof onStarted === 'function') {
    try {
      onStarted({ run })
    } catch {
      // An observer must never break the run.
    }
  }
  try {
    await executeLoop({ ctx, agent, run, runtime, fallback, settings, options, signal, persist, emit })
  } catch (error) {
    if (isCancellation(error, signal)) {
      run.status = 'cancelled'
      run.cancelledReason = error instanceof Error && error.message !== '' ? error.message : 'cancelled'
      emit('cancelled', `run cancelled: ${run.cancelledReason}`)
    } else {
      run.status = 'blocked'
      run.blockedReason = error instanceof Error ? error.message : String(error)
      emit('blocked', `run blocked: ${run.blockedReason}`)
    }
  } finally {
    await runtime.disposeAll()
  }
  run.finishedAt = now()
  // Cancellation, a blocked step or any early return must never leave a phantom
  // "live" seat/desk record behind: close every still-open record at the finish time.
  closeLiveSessions(run)
  run.report = buildReport({ run })
  await persist()
  dropLiveRun(run.runId)
  const result = {
    runId: run.runId,
    status: run.status,
    rounds: run.round,
    report: run.report,
    summary: summaryLine(run),
    run,
  }
  if (typeof onTerminal === 'function') {
    try {
      await onTerminal(result)
    } catch (error) {
      // Completion delivery is best-effort and must never break the run, but a
      // swallowed error hides a real bug: record it on the run.
      if (typeof result.run?.completionDeliveryError !== 'string') {
        result.run.completionDeliveryError = error instanceof Error ? error.message : String(error)
      }
    }
  }
  return result
}

/**
 * One-line human status for the tool result.
 * @param {Record<string, any>} run - run state
 * @returns {string} summary line
 */
export function summaryLine(run) {
  const council = run.council ?? {}
  const rounds = Array.isArray(run.voteRounds) ? run.voteRounds : []
  const last = rounds[rounds.length - 1]
  const tally = last?.tally
  const tallyText = tally
    ? `approved ${tally.approvedWeight}/${tally.totalWeight} (${Math.round((tally.approvedWeightShare ?? 0) * 100)}%)`
    : 'no tally'
  const status = typeof run.status === 'string' ? run.status : 'blocked'
  const reason = status === 'cancelled' && run.cancelledReason
    ? `: ${run.cancelledReason}`
    : status === 'blocked' && run.blockedReason
      ? `: ${run.blockedReason}`
      : ''
  return `Council ${status}${reason} — ${council.size ?? run.seats?.length ?? 0} seats, ${tallyText}, ${run.round}/${run.maxRounds} rounds (run ${run.runId})`
}

/** Per-run activation runtime; owns every child handle so nothing leaks. */
function createActivationRuntime({ ctx, agent, run, signal, settings, emit }) {
  const activations = new Set()
  const subagents = ctx?.subagents
  if (subagents === undefined || typeof subagents.startActivation !== 'function') {
    throw new Error('council_review cannot start child activations: ctx.subagents.startActivation is unavailable')
  }

  /**
   * Start one activation, waiting out a full shared subagent pool.
   *
   * `startActivation` rejects with `ACTIVATION_LIMIT_REACHED` when the calling
   * agent's tree already holds its live-child maximum. That is a queueing
   * condition: peers release their slots as they finish, so the step retries
   * with backoff instead of reporting a failed seat. Cancellation and every
   * other error propagate unchanged; a pool still full after the retry budget
   * throws a failure naming the wait, which the caller records as a failed seat.
   * @param {object} spec - activation request passed through verbatim
   * @param {{ role?: string, round?: number, seatId?: string }} [context] - step
   *   identity used for the wait timeline event
   * @returns {Promise<object>} the started activation
   */
  const startWithCapacityWait = async (spec, { role, round, seatId } = {}) => {
    const target = seatId === undefined ? role : `seat ${seatId}`
    const policy = CAPACITY_RETRY_POLICY
    let waitedMs = 0
    let delayMs = policy.initialDelayMs
    let announced = false
    for (;;) {
      try {
        return await subagents.startActivation(spec)
      } catch (error) {
        if (isCancellation(error, signal)) throw error
        if (isCapacityRejection(error) !== true) throw error
        if (waitedMs >= policy.budgetMs) {
          const cause = error instanceof Error ? error.message : String(error)
          throw new Error(
            `no subagent slot became free within ${Math.round(policy.budgetMs / 1000)}s; ${cause}`,
            { cause: error },
          )
        }
        if (announced !== true) {
          announced = true
          emit?.('capacity-wait', `${target} waits for a free subagent slot`, {
            role, seatId, round,
          })
        }
        await cancellableDelay(delayMs, signal)
        signal?.throwIfAborted?.()
        waitedMs += delayMs
        delayMs = Math.min(policy.maxDelayMs, delayMs * 2)
      }
    }
  }

  const disposeOne = async (activation) => {
    activations.delete(activation)
    try {
      await activation.dispose()
    } catch {
      // Teardown failures are reported by the provider, never by the run.
    }
  }

  return {
    /**
     * Start one child activation for a role/seat.
     * @param {{ role: string, round?: number, seatId?: string, prompt: string, outputSchema?: object,
     *           route?: object, reasoningEffort?: string }} request
     * @returns {Promise<{ activation: any, childId: string, startedAt: string }>} started activation
     */
    async start({ role, round = run.round, seatId, prompt, outputSchema, route: attemptRoute, reasoningEffort }) {
      signal?.throwIfAborted?.()
      const route = attemptRoute !== undefined ? attemptRoute : run.models[role]
      const label = `council-review ${run.runId} r${round} ${role}${seatId === undefined ? '' : ` ${seatId}`}`
      const effortOverride = reasoningEffort !== undefined
        ? reasoningEffort
        : settings?.childReasoningEffort !== undefined && settings.childReasoningEffort !== 'inherit'
          ? settings.childReasoningEffort
          : undefined
      const spec = {
        provider: 'spawn',
        label,
        delivery: 'caller',
        signal,
        prompt: [{ type: 'text', text: prompt }],
        parent: agent,
        ...run.directory === undefined ? {} : { cwd: run.directory },
        agentOptions: {
          ...agentOptionsFor(route),
          ...effortOverride === undefined ? {} : { reasoningEffort: effortOverride },
        },
        // outputSchema is no longer sent: DSH >= 0.3 dropped the structured
        // output channel. Children return JSON text, parsed in runStep.
      }
      const activation = await startWithCapacityWait(spec, { role, round, seatId })
      activations.add(activation)
      if (signal?.aborted) {
        await disposeOne(activation)
        throw abortError(signal)
      }
      return { activation, childId: activation.childId, startedAt: now() }
    },
    /** @param {any} activation - activation to release */
    async dispose(activation) {
      await disposeOne(activation)
    },
    /** Release every still-open activation. */
    async disposeAll() {
      await Promise.all([...activations].map(disposeOne))
    },
    get size() {
      return activations.size
    },
  }
}

/**
 * Await one activation result, racing the run cancellation signal so an abort
 * never waits for a child turn to finish.
 * @param {any} activation - activation handle
 * @param {AbortSignal | undefined} signal - cancellation signal
 * @returns {Promise<object>} child result
 */
function awaitActivation(activation, signal, deadlineMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const settle = () => {
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settle()
      reject(abortError(signal))
    }
    if (Number.isFinite(deadlineMs) && deadlineMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settle()
        reject(new StepDeadlineError(deadlineMs))
      }, deadlineMs)
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    Promise.resolve(activation.result).then(
      (value) => {
        if (settled) return
        settle()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settle()
        reject(error)
      },
    )
  })
}

/**
 * Run one child step and release its activation.
 * @returns {Promise<{ childId: string, structured: unknown, text: string, stopReason: string, startedAt: string, endedAt: string }>}
 */
async function runStep({ runtime, signal, role, round, seatId, prompt, outputSchema, primaryRoute, fallback, isUsable, onAttemptStart }) {
  // The attempt ladder: the step's explicit primary route first, then the user's
  // ordered fallback routes (optionally looping). The primary route is a
  // parameter because a council seat may carry its own agent model: without
  // threading it here the activation would silently use the role route instead.
  // Every attempt is a fresh activation, because the harness fixes a step's
  // model selection before its request loop starts.
  const chain = fallback !== undefined && fallback.enabled === true
    ? fallback.chainFor(role, primaryRoute)
    : isPlainObject(primaryRoute) ? [{ ...primaryRoute }] : []
  if (chain.length === 0) throw new Error(`no model route for council role "${role}"`)
  const lane = chain.length > 1 && fallback !== undefined && fallback.enabled === true ? fallback : undefined
  const deadlineMs = lane === undefined ? 0 : lane.timeLimitMs
  /** Compact activation route: only the fields a child activation reads. */
  const compact = (route) => ({
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
  })
  /** @type {object[]} */
  const attempts = []
  let index = lane === undefined ? 0 : lane.startIndexFor(chain)
  while (true) {
    signal?.throwIfAborted?.()
    const target = lane === undefined ? { route: chain[0], index: 0 } : lane.targetFor(chain, index)
    const started = await runtime.start({
      role,
      round,
      seatId,
      prompt,
      outputSchema,
      // Attempt 0 of every step carries the (possibly agent-specific) primary
      // route explicitly; the runtime's role-route fallback is never used.
      route: compact(target.route),
      ...target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
    })
    // Expose the activation to the run document BEFORE awaiting it: the Council
    // Room can then open the live transcript, and a desk row is no longer idle
    // while its child works. An observer must never be able to break the step.
    if (typeof onAttemptStart === 'function') {
      try {
        onAttemptStart({
          childId: started.childId,
          startedAt: started.startedAt,
          route: compact(target.route),
          attemptIndex: attempts.length,
        })
      } catch {
        // Observers are advisory: a broken one must not fail the attempt.
      }
    }
    let result
    let failure
    try {
      result = await awaitActivation(started.activation, signal, deadlineMs)
    } catch (error) {
      if (isCancellation(error, signal)) throw error
      failure = error
    } finally {
      await runtime.dispose(started.activation)
    }

    const attemptRecord = {
      childId: started.childId,
      startedAt: started.startedAt,
      endedAt: now(),
      route: compact(target.route),
      ...(target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort }),
      ...(target.effortDropped === true ? { effortDropped: true } : {}),
      stopReason: failure === undefined
        ? (typeof result?.stopReason === 'string' ? result.stopReason : 'completed')
        : failure instanceof StepDeadlineError ? 'timeout' : 'error',
    }
    attempts.push(attemptRecord)

    let decision = { retry: false }
    if (failure !== undefined) {
      decision = lane === undefined
        ? decision
        : lane.decide({
          chain,
          currentIndex: index,
          role,
          reason: failure instanceof StepDeadlineError ? 'timeout' : 'error',
          round,
          seatId,
        })
      if (decision.retry !== true) throw failure
    } else {
      const text = resultText(result)
      // DSH >= 0.3 removed the structured_output tool and result.structured:
      // children answer with JSON text. Recover the object once here so the
      // lead, vote, compiler and worker paths all consume the same shape.
      const structured = isPlainObject(result?.structured)
        ? result.structured
        : parseJsonObjectFromText(text)
      const step = {
        childId: attemptRecord.childId,
        startedAt: attemptRecord.startedAt,
        endedAt: attemptRecord.endedAt,
        structured,
        text,
        stopReason: attemptRecord.stopReason,
        attempts,
      }
      const usable = typeof isUsable === 'function' ? isUsable(step) : step.stopReason === 'completed'
      if (usable) return step
      decision = lane === undefined
        ? decision
        : lane.decide({ chain, currentIndex: index, role, stopReason: step.stopReason, reason: 'error', round, seatId })
      if (decision.retry !== true) return step
    }
    await lane.wait(decision.delayMs)
    lane.commit(decision)
    index = decision.next.index
  }
}

/**
 * Decide the council for this run.
 *
 * Local (default): bounded deterministic choice — explicit size, else
 * `defaultSeats`, else 3 for proposal/QA and 5 for code, clamped to the odd
 * configured range. No child activation, so the command returns immediately.
 * Model (opt-in, `settings.leadPlanning === 'model'`): one lead child turn.
 * Auto rounds (`run.roundsAuto === true`, i.e. `maxRounds: 0`) always take the
 * model path even when `settings.leadPlanning` is local, because the lead child
 * is the only thing that can decide the round limit.
 *
 * @param {{ runtime: object, run: object, settings: object, options: object, signal?: AbortSignal }} input
 * @returns {Promise<{ council: object, goal: string, focus: string, session: object | null, rounds?: object }>} plan
 */
async function planCouncilForRun({ runtime, run, fallback, settings, options, signal }) {
  const canvas = {
    minSeats: settings.minSeats,
    maxSeats: settings.maxSeats,
    securityWeight: settings.securityWeight,
    securitySeatRequired: settings.securitySeatRequired !== false,
    areas: undefined,
    // Agents win over legacy areas: the seat pool is the enabled roster (all of
    // it, or exactly `run.agents.selected` in that order).
    agents: Array.isArray(run.agents?.roster) ? run.agents.roster : undefined,
    selectedAgentIds: Array.isArray(run.agents?.selected) ? run.agents.selected : undefined,
  }
  if (settings.leadPlanning !== 'model' && run.roundsAuto !== true) {
    const requested = Number.isInteger(options.councilSize) && options.councilSize > 0
      ? options.councilSize
      : Number.isInteger(settings.defaultSeats) && settings.defaultSeats > 0
        ? settings.defaultSeats
        : (run.mode === 'code' ? 5 : 3)
    const size = clampCouncilSize(requested, settings.minSeats, settings.maxSeats)
    const council = planCouncil({ size, ...canvas })
    return {
      council,
      goal: run.outcome,
      focus: options.focus,
      session: null,
      details: [
        'Goal: ' + (run.outcome || '(none supplied)'),
        'Focus: ' + (options.focus || 'none'),
        'Council: ' + String(council.size) + ' seats - ' + String(council.totalWeight) + ' voting weight',
        run.roundsAuto === true
          ? 'Rounds: ' + String(run.maxRounds) + ' (auto - lead decided)'
          : 'Rounds: up to ' + String(run.maxRounds),
      ].join('\n'),
    }
  }
  let plan
  try {
    plan = await runStep({
      runtime,
      signal,
      role: 'lead',
      round: 0,
      prompt: buildLeadPlanPrompt({ run }),
      outputSchema: LEAD_OUTPUT_SCHEMA,
      primaryRoute: run.models.lead,
      fallback,
      isUsable: step => isPlainObject(step.structured) || readString(step.text) !== '',
    })
  } catch (error) {
    if (isCancellation(error, signal)) throw error
    throw new RunBlockedError(`lead planning failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const structured = isPlainObject(plan.structured) ? plan.structured : {}
  const size = clampCouncilSize(
    readPlanSize({ structured: plan.structured, text: plan.text, settings, requested: options.councilSize }),
    settings.minSeats,
    settings.maxSeats,
  )
  const modelCouncil = planCouncil({ size, ...canvas })
  // The structured plan is the authoritative reply; keep its complete fields
  // (goal, scope, dependencies, outOfScope, ...) for the room. A legacy plain-text
  // reply is still shown when no structured value was captured.
  const structuredDetails = Object.keys(structured).length > 0 ? JSON.stringify(structured, null, 2) : ''
  const textDetails = typeof plan.text === 'string' ? plan.text.trim() : ''
  return {
    council: modelCouncil,
    goal: typeof structured.goal === 'string' && structured.goal !== '' ? structured.goal : run.outcome,
    focus: typeof structured.focus === 'string' && structured.focus !== '' ? structured.focus : options.focus,
    details: structuredDetails !== ''
      ? structuredDetails
      : textDetails !== ''
        ? textDetails
        : ['Goal: ' + run.outcome, 'Focus: ' + (options.focus || 'none')].join('\n'),
    session: seatSession({
      round: 0,
      revisionId: run.revision.id,
      parentSessionId: run.sessionId,
      childSessionId: plan.childId,
      startedAt: plan.startedAt,
      endedAt: plan.endedAt,
    }),
    // Only an auto run consumes this: the lead child is the round-limit decider.
    rounds: run.roundsAuto === true
      ? readPlanRounds({ structured: plan.structured, text: plan.text, run })
      : undefined,
  }
}

/**
 * Clamp a requested council size to the configured odd seating range.
 * @param {number} requested - desired size
 * @param {number} minSeats - lower bound (odd)
 * @param {number} maxSeats - upper bound (odd)
 * @returns {number} odd size inside the bounds
 */
export function clampCouncilSize(requested, minSeats, maxSeats) {
  const bounded = Math.max(minSeats, Math.min(maxSeats, Number.isFinite(requested) ? Math.round(requested) : minSeats))
  if (bounded % 2 === 1) return bounded
  const down = bounded - 1
  const up = bounded + 1
  if (down >= minSeats) return down
  return up <= maxSeats ? up : minSeats
}

/** Execute the plan/review/compile/revise loop. */
async function executeLoop({ agent, run, runtime, fallback, settings, options, signal, persist, emit }) {
  signal?.throwIfAborted?.()

  // 1. Planning: establish goal/scope and pick the odd council size.
  // The lead is a deterministic planner by default: a full child turn costs a
  // 30k+ token prompt and minutes of latency, while the plan itself is a small
  // bounded decision. `settings.leadPlanning: 'model'` opts back into a lead child.
  emit('planning', 'lead plans scope and council size', { phase: 'planning' })
  const plan = await planCouncilForRun({ runtime, run, fallback, settings, options, signal })
  const council = plan.council
  run.council = {
    size: council.size,
    totalWeight: council.totalWeight,
    threshold: 0.75,
    securitySeatId: council.securitySeatId,
    seats: council.seats.map(seat => ({
      seatId: seat.id,
      index: seat.index,
      role: seat.role,
      area: seat.area,
      name: seat.name,
      agentId: seat.agentId,
      weight: seat.weight,
      kind: seat.kind,
      brief: seat.brief,
    })),
  }
  run.seats = council.seats.map(seat => {
    // Seat display + activation route: the agent's own model when it has one,
    // else the reviewer route. The security seat keeps the security route.
    const route = seatRouteFor(run, seat)
    return {
      seatId: seat.id,
      index: seat.index,
      role: seat.role,
      area: seat.area,
      name: seat.name,
      agentId: seat.agentId,
      weight: seat.weight,
      kind: seat.kind,
      status: 'idle',
      model: route,
      route,
      sessions: [],
    }
  })
  run.plan = {
    councilSize: council.size,
    focus: plan.focus,
    goal: plan.goal,
    details: plan.details,
    leadSession: plan.session,
    rounds: run.maxRounds,
    roundsAuto: run.roundsAuto === true,
    roundsReason: null,
  }
  // Auto rounds: the lead planning child decided the limit. Replace the auto
  // sentinel with the decision before the first round so the loop is bounded.
  if (run.roundsAuto === true) {
    const decision = isPlainObject(plan.rounds) ? plan.rounds : {}
    const chosen = Number.isInteger(decision.rounds) && decision.rounds >= 1 && decision.rounds <= MAX_ROUNDS
      ? decision.rounds
      : 1
    // Contract (CONTRACTS §7): the run-facing source is 'lead' or 'fallback';
    // readPlanRounds keeps its finer-grained parse source internally.
    const source = decision.source === 'fallback' ? 'fallback' : 'lead'
    run.maxRounds = chosen
    run.roundsDecision = {
      source,
      rounds: chosen,
      reason: typeof decision.reason === 'string' ? decision.reason : null,
      decidedAt: now(),
    }
    run.plan.rounds = chosen
    run.plan.roundsReason = run.roundsDecision.reason
    const decisionLabel = source === 'fallback' ? 'auto fallback' : 'auto - lead decided'
    run.plan.details = `${plan.details}\nRounds: ${chosen} (${decisionLabel})`
    emit('rounds-decided', source === 'fallback'
      ? `auto fallback chose ${chosen} round(s)`
      : `lead chose ${chosen} round(s) (auto)`, { rounds: chosen })
  }
  emit('planned', `council of ${council.size} seats (weight ${council.totalWeight}) for ${run.revision.id}`, {
    seatCount: council.size,
  })
  await persist()

  let noProgressStreak = 0
  for (let round = 1; round <= run.maxRounds; round += 1) {
    signal?.throwIfAborted?.()
    run.round = round
    const revision = run.revision

    // 2. Reviewing: every seat sees the SAME revision, independently, under bounded concurrency.
    run.status = 'reviewing'
    emit('reviewing', `round ${round}: ${run.seats.length} seats review ${revision.id}`)
    const roundStartedAt = now()
    for (const seat of run.seats) {
      seat.status = 'reviewing'
      // Live verdict fields describe the round being reviewed: clear last round's
      // values so the room never shows a stale verdict while seats are voting.
      seat.verdict = null
      seat.findingsCount = null
      seat.votedAt = null
      seat.summary = ''
      seat.findings = []
    }
    const reviewerVotes = []
    const seatIds = run.seats.map(seat => seat.seatId)
    const councilSeats = run.council.seats
    const outcomes = await runPool(run.seats, settings.concurrency, async (seat) => {
      const councilSeat = councilSeats.find(candidate => candidate.seatId === seat.seatId)
      const role = seat.kind === 'security' ? 'security' : 'reviewer'
      try {
        const step = await runStep({
          runtime,
          signal,
          role,
          round,
          seatId: seat.seatId,
          prompt: buildReviewerPrompt({ seat: councilSeat ?? seat, run, revision, round }),
          outputSchema: VOTE_OUTPUT_SCHEMA,
          // The seat's own route (agent model) is attempt 0; role fallbacks follow.
          primaryRoute: seat.route ?? run.models[role],
          fallback,
          isUsable: step => buildVote({
            seatId: seat.seatId,
            revisionId: revision.id,
            structured: step.structured,
            text: step.text,
            stopReason: step.stopReason,
          }) !== undefined,
          onAttemptStart: ({ childId, startedAt, route }) => {
            beginLiveSession(seat, {
              round,
              revisionId: revision.id,
              parentSessionId: run.sessionId,
              childId,
              startedAt,
              route,
            })
          },
            })
        for (const attempt of Array.isArray(step.attempts) && step.attempts.length > 0 ? step.attempts : [step]) {
          // Close the record opened by onAttemptStart in place (identity by child
          // id): a settled seat must never keep a second, duplicate record.
          if (finishLiveSession(seat, attempt.childId, {
            route: attempt.route,
            stopReason: attempt.stopReason,
          }) !== undefined) continue
          seat.sessions.push(seatSession({
            round,
            revisionId: revision.id,
            parentSessionId: run.sessionId,
            childSessionId: attempt.childId,
            startedAt: attempt.startedAt,
            endedAt: attempt.endedAt,
            route: attempt.route,
            stopReason: attempt.stopReason,
          }))
        }
        const vote = buildVote({
          seatId: seat.seatId,
          revisionId: revision.id,
          structured: step.structured,
          text: step.text,
          stopReason: step.stopReason,
        })
        if (vote === undefined) {
          seat.status = 'failed'
          seat.failedReason = step.stopReason === 'completed'
            ? 'malformed vote'
            : `child stopped: ${step.stopReason}`
          emit('vote-missing', `seat ${seat.seatId} produced no valid vote`, { seatId: seat.seatId })
          return undefined
        }
        const admission = acceptVote({ votes: reviewerVotes, vote, revisionId: revision.id, seatIds })
        if (admission.accepted !== true) {
          seat.status = 'failed'
          emit('vote-ignored', `seat ${seat.seatId} vote ignored: ${admission.reason}`, { seatId: seat.seatId })
          return undefined
        }
        seat.status = 'voted'
        // Live verdict fields: visible in the room while the other seats still vote.
        seat.verdict = vote.verdict
        seat.findingsCount = vote.findings.length
        seat.votedAt = vote.stoppedAt
        seat.summary = vote.summary
        seat.findings = vote.findings.slice()
        emit('vote', `seat ${seat.seatId} voted ${vote.verdict}`, {
          seatId: seat.seatId, verdict: vote.verdict,
        })
        return vote
      } catch (error) {
        if (isCancellation(error, signal)) throw error
        seat.status = 'failed'
        seat.failedReason = error instanceof Error ? error.message : String(error)
        emit('seat-failed', `seat ${seat.seatId} failed: ${seat.failedReason}`, { seatId: seat.seatId })
        return undefined
      }
    })
    void outcomes
    const tally = tallyVotes({ seats: councilSeats, votes: reviewerVotes, revisionId: revision.id })
    const roundRecord = {
      round,
      revisionId: revision.id,
      startedAt: roundStartedAt,
      endedAt: now(),
      tally,
      votes: reviewerVotes.map(vote => ({
        seatId: vote.seatId,
        verdict: vote.verdict,
        summary: vote.summary,
        findingsCount: vote.findings.length,
        stoppedAt: vote.stoppedAt,
      })),
      findings: reviewerVotes.flatMap(vote => vote.findings.map(finding => ({
        ...finding,
        seatId: vote.seatId,
        status: 'open',
      }))),
      decision: tally.approved ? 'approved' : 'revise',
    }
    run.voteRounds.push(roundRecord)
    emit('tallied', `round ${round}: ${tally.approvedWeight}/${tally.totalWeight} approval (${Math.round(tally.approvedWeightShare * 100)}%)`, {
      approved: tally.approved,
    })
    await persist()
    signal?.throwIfAborted?.()
    if (tally.approved) {
      run.status = 'approved'
      emit('approved', `council approved ${revision.id} in round ${round}`)
      return
    }
    if (round === run.maxRounds) {
      run.status = 'round-limit'
      emit('round-limit', `round limit ${run.maxRounds} reached without approval`)
      return
    }

    // 3. Compiling: one brief that preserves evidence, attribution and minority findings.
    run.status = 'compiling'
    emit('compiling', `round ${round}: compiler consolidates ${reviewerVotes.length} vote(s)`)
    // The compiler desk is live for the whole step, not only after it settles.
    run.compiler = { ...run.compiler, status: 'running', sessions: [] }
    let compilerStep
    try {
      compilerStep = await runStep({
        runtime,
        signal,
        role: 'compiler',
        round,
        prompt: buildCompilerPrompt({
          run, revision, round, seats: councilSeats, votes: reviewerVotes,
        }),
        outputSchema: COMPILER_OUTPUT_SCHEMA,
        primaryRoute: run.models.compiler,
        fallback,
        isUsable: step => readString(isPlainObject(step.structured) ? step.structured.brief : '') !== ''
          || readString(step.text) !== '',
        onAttemptStart: ({ childId, startedAt, route }) => {
          beginLiveSession(run.compiler, {
            round,
            revisionId: revision.id,
            parentSessionId: run.sessionId,
            childId,
            startedAt,
            route,
          })
        },
        })
    } catch (error) {
      if (isCancellation(error, signal)) throw error
      throw new RunBlockedError(`compiler failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    const compilerPayload = isPlainObject(compilerStep.structured) ? compilerStep.structured : {}
    const brief = readString(compilerPayload.brief) || readString(compilerStep.text)
    if (brief === '') throw new RunBlockedError('compiler returned an empty brief')
    run.compiler = {
      status: 'done',
      sessions: (Array.isArray(compilerStep.attempts) && compilerStep.attempts.length > 0 ? compilerStep.attempts : [compilerStep]).map(attempt => seatSession({
        round,
        revisionId: revision.id,
        parentSessionId: run.sessionId,
        childSessionId: attempt.childId,
        startedAt: attempt.startedAt,
        endedAt: attempt.endedAt,
        route: attempt.route,
        stopReason: attempt.stopReason,
      })),
      outputPreview: brief.slice(0, 600),
      findingCount: Array.isArray(compilerPayload.findings)
        ? compilerPayload.findings.length
        : roundRecord.findings.length,
      disagreements: Array.isArray(compilerPayload.disagreements) ? compilerPayload.disagreements : [],
      unresolvedSecurity: Array.isArray(compilerPayload.unresolvedSecurity) ? compilerPayload.unresolvedSecurity : [],
    }
    run.brief = brief
    emit('compiled', `compiler brief ready (${brief.length} chars)`)
    await persist()

    // 4. Revising: worker produces the next revision (patch by default, read-only).
    run.status = 'revising'
    emit('revising', `round ${round}: worker revises from the compiler brief`)
    // Same live contract as the compiler desk: running row + live transcript.
    run.worker = { ...run.worker, status: 'running', sessions: [] }
    let workerStep
    // Apply mode: snapshot the worktree before the worker edits so the gate can
    // detect direct edits the child omits from filesChanged/patch.
    const treeBefore = run.codeMode === 'apply'
      ? await gitInspector.snapshot(run.directory).catch(() => ({ available: false, paths: new Set() }))
      : null
    try {
      workerStep = await runStep({
        runtime,
        signal,
        role: 'worker',
        round,
        prompt: buildWorkerPrompt({
          run, revision, round, brief, authorizedPaths: run.authorizedPaths,
        }),
        outputSchema: WORKER_OUTPUT_SCHEMA,
        primaryRoute: run.models.worker,
        fallback,
        isUsable: step => {
          const payload = isPlainObject(step.structured) ? step.structured : {}
          return readString(payload.changeSummary) !== ''
            || readString(payload.summary) !== ''
            || readString(payload.patch) !== ''
            || readString(step.text) !== ''
        },
        onAttemptStart: ({ childId, startedAt, route }) => {
          beginLiveSession(run.worker, {
            round,
            revisionId: revision.id,
            parentSessionId: run.sessionId,
            childId,
            startedAt,
            route,
          })
        },
        })
    } catch (error) {
      if (isCancellation(error, signal)) throw error
      throw new RunBlockedError(`worker failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    const workerPayload = isPlainObject(workerStep.structured) ? workerStep.structured : {}
    const changeSummary = readString(workerPayload.changeSummary) || readString(workerPayload.summary)
    const patch = readString(workerPayload.patch) || (readString(workerPayload.summary) === '' ? workerStep.text : '')
    if (run.codeMode === 'apply') {
      const filesChanged = Array.isArray(workerPayload.filesChanged) ? workerPayload.filesChanged : []
      let observedFiles = []
      let observed = false
      if (treeBefore?.available === true) {
        const treeAfter = await gitInspector.snapshot(run.directory).catch(() => ({ available: false, paths: new Set() }))
        if (treeAfter.available === true) {
          observed = true
          observedFiles = [...treeAfter.paths].filter(path => !treeBefore.paths.has(path))
        }
      }
      const evaluation = evaluateChangeSet({
        root: run.directory,
        authorizedPaths: run.authorizedPaths,
        filesChanged,
        patch,
        observedFiles,
      })
      if (evaluation.ok !== true) {
        const message = formatAuthorizationError(evaluation)
        run.authorization = {
          enforced: true,
          blocked: true,
          observed,
          at: now(),
          violations: evaluation.violations,
          patternErrors: evaluation.patternErrors,
        }
        run.worker = { ...run.worker, status: 'blocked', authorizationViolations: evaluation.violations }
        emit('authorization-blocked', message, { violations: evaluation.violations })
        await persist()
        throw new RunBlockedError(message)
      }
      run.authorization = {
        enforced: true,
        blocked: false,
        observed,
        at: now(),
        checked: evaluation.checked.length,
        allowed: evaluation.allowed,
      }
    }
    run.worker = {
      status: 'done',
      sessions: (Array.isArray(workerStep.attempts) && workerStep.attempts.length > 0 ? workerStep.attempts : [workerStep]).map(attempt => seatSession({
        round,
        revisionId: revision.id,
        parentSessionId: run.sessionId,
        childSessionId: attempt.childId,
        startedAt: attempt.startedAt,
        endedAt: attempt.endedAt,
        route: attempt.route,
        stopReason: attempt.stopReason,
      })),
      changeSummary: changeSummary || (patch === '' ? 'No changes were reported.' : 'Patch supplied.'),
      patch,
      filesChanged: Array.isArray(workerPayload.filesChanged) ? workerPayload.filesChanged : [],
      stoppedAt: workerStep.endedAt,
    }
    roundRecord.changeSummary = run.worker.changeSummary
    const nextRevision = {
      id: `rev-${round + 1}`,
      label: `Revision ${round + 1} (worker)`,
      kind: run.mode,
      mode: run.mode,
      target: run.mode === 'code' ? (patch !== '' ? 'patch' : 'proposal') : 'proposal',
      length: (patch !== '' ? patch : run.worker.changeSummary).length,
      body: patch !== '' ? patch : run.worker.changeSummary,
      summary: run.worker.changeSummary,
    }
    const progress = roundProgress({
      previousRevision: revision,
      nextRevision,
      previousVerdicts: roundRecord.tally.seats,
      nextVerdicts: undefined,
    })
    for (const seat of run.seats) seat.status = 'idle'
    run.revision = nextRevision
    emit('revised', `worker produced ${nextRevision.id}: ${nextRevision.summary.slice(0, 120)}`, {
      revisionId: nextRevision.id,
    })
    await persist()
    if (progress.progressed === true) {
      noProgressStreak = 0
    } else {
      noProgressStreak += 1
      if (noProgressStreak >= settings.noProgressRounds) {
        run.status = 'no-progress'
        emit('no-progress', `no revision progress for ${noProgressStreak} round(s) (${progress.reason})`)
        return
      }
    }
  }
  // Defensive: the loop always returns on a terminal condition.
  run.status = 'round-limit'
}

/** Re-export for callers that only need the role list. */
export { ROLES }
