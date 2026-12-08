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
  planCouncil, roundProgress, tallyVotes, validateVote,
} from '../engine/council.js'
import {
  buildCompilerPrompt, buildLeadPlanPrompt, buildReviewerPrompt, buildWorkerPrompt,
  parseVoteText,
} from '../engine/prompts.js'
import { stat } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { buildReport } from '../engine/report.js'
import { ROLES } from '../engine/models.js'
import { agentOptionsFor, describeModelErrors, modelsPayload, resolveRunModels, service, sessionIdOf } from './models.js'
import { resolveFallbackChains } from '../engine/fallback.js'
import { createFallbackController } from './fallback.js'
import { newRunId, dropLiveRun, putLiveRun, writeRun } from './run-store.js'
import { loadSettings } from './settings-store.js'

/** Every status the orchestrator may assign while running or at rest. */
export const RUN_STATUSES = Object.freeze([
  'planning', 'reviewing', 'compiling', 'revising', 'awaiting-vote',
  'approved', 'changes-requested', 'round-limit', 'no-progress', 'blocked', 'cancelled',
])

/** Review modes a tool call may request. */
export const REQUEST_MODES = Object.freeze(['proposal', 'code', 'qa', 'auto'])

/** Subagent catalog/session mode for a session-backed spawn child. */
export const SEAT_SESSION_MODE = 'continuable'

/** Structured-output schema for the lead planning step. */
export const LEAD_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    council_size: { type: 'integer', description: 'Odd reviewer count inside the configured range.' },
    focus: { type: 'string', description: 'Optional review focus sentence.' },
    goal: { type: 'string', description: 'One-line restatement of the outcome.' },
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
  required: ['verdict'],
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
    if (!Number.isInteger(args.rounds) || args.rounds < 1 || args.rounds > 10) {
      errors.push('rounds must be an integer between 1 and 10')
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
    }),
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
 * Compact seat session address (§7) for one activation.
 * @param {{ round: number, revisionId: string, parentSessionId: string, childSessionId: string, startedAt: string, endedAt: string }} input
 * @returns {Record<string, unknown>} session record
 */
function seatSession({ round, revisionId, parentSessionId, childSessionId, startedAt, endedAt, route, stopReason }) {
  return {
    round,
    revisionId,
    childSessionId,
    parentSessionId,
    mode: SEAT_SESSION_MODE,
    startedAt,
    endedAt,
    ...route === undefined ? {} : { route: { ...route } },
    ...stopReason === undefined ? {} : { stopReason },
    available: true,
  }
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
  const options = resolveRunOptions({ args, settings })
  options.directory = await resolveCouncilDirectory({
    ctx,
    agent,
    requested: options.directory,
    signal,
  })
  const resolved = await resolveRunModels({ ctx, agent, args, settings })
  if (resolved.ok !== true) {
    throw new Error(`cannot start council run: ${describeModelErrors(resolved.errors)}`)
  }
  // Optional ordered/loopable model fallback: resolve and validate every chain
  // before the first activation so a bad route fails the run start, never mid-run.
  const fallbackSettings = isPlainObject(settings.fallback) ? settings.fallback : {}
  let fallbackChains = {}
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
    fallback: fallbackSettings,
    catalog: resolved.catalog,
    pinnedEffort: settings.childReasoningEffort !== undefined && settings.childReasoningEffort !== 'inherit'
      ? settings.childReasoningEffort
      : undefined,
    signal,
    emit,
  })

  const runtime = createActivationRuntime({ ctx, agent, run, signal, settings })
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
  const reason = status === 'cancelled' && run.cancelledReason ? `: ${run.cancelledReason}` : ''
  return `Council ${status}${reason} — ${council.size ?? run.seats?.length ?? 0} seats, ${tallyText}, ${run.round}/${run.maxRounds} rounds (run ${run.runId})`
}

/** Per-run activation runtime; owns every child handle so nothing leaks. */
function createActivationRuntime({ ctx, agent, run, signal, settings }) {
  const activations = new Set()
  const subagents = ctx?.subagents
  if (subagents === undefined || typeof subagents.startActivation !== 'function') {
    throw new Error('council_review cannot start child activations: ctx.subagents.startActivation is unavailable')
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
      const activation = await subagents.startActivation({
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
        ...outputSchema === undefined ? {} : { outputSchema },
      })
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
async function runStep({ runtime, signal, role, round, seatId, prompt, outputSchema, fallback, isUsable }) {
  // The attempt ladder: primary route first, then the user's ordered fallback
  // routes (optionally looping). Every attempt is a fresh activation, because the
  // harness fixes a step's model selection before its request loop starts.
  const lane = fallback !== undefined && fallback.enabled === true && fallback.chainFor(role).length > 1
    ? fallback
    : undefined
  const deadlineMs = lane === undefined ? 0 : lane.timeLimitMs
  /** @type {object[]} */
  const attempts = []
  let index = lane === undefined ? 0 : lane.startIndexFor(role)
  while (true) {
    signal?.throwIfAborted?.()
    const target = lane === undefined ? undefined : lane.targetFor(role, index)
    const started = await runtime.start({
      role,
      round,
      seatId,
      prompt,
      outputSchema,
      ...target === undefined ? {} : { route: target.route },
      ...target === undefined || target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
    })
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
      ...(target === undefined ? {} : { route: target.route }),
      ...(target?.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort }),
      ...(target?.effortDropped === true ? { effortDropped: true } : {}),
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
          role,
          currentIndex: index,
          reason: failure instanceof StepDeadlineError ? 'timeout' : 'error',
          round,
          seatId,
        })
      if (decision.retry !== true) throw failure
    } else {
      const step = {
        childId: attemptRecord.childId,
        startedAt: attemptRecord.startedAt,
        endedAt: attemptRecord.endedAt,
        structured: result?.structured,
        text: resultText(result),
        stopReason: attemptRecord.stopReason,
        attempts,
      }
      const usable = typeof isUsable === 'function' ? isUsable(step) : step.stopReason === 'completed'
      if (usable) return step
      decision = lane === undefined
        ? decision
        : lane.decide({ role, currentIndex: index, stopReason: step.stopReason, reason: 'error', round, seatId })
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
 *
 * @param {{ runtime: object, run: object, settings: object, options: object, signal?: AbortSignal }} input
 * @returns {Promise<{ council: object, goal: string, focus: string, session: object | null }>} plan
 */
async function planCouncilForRun({ runtime, run, fallback, settings, options, signal }) {
  const canvas = {
    minSeats: settings.minSeats,
    maxSeats: settings.maxSeats,
    securityWeight: settings.securityWeight,
    securitySeatRequired: settings.securitySeatRequired !== false,
    areas: undefined,
  }
  if (settings.leadPlanning !== 'model') {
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
        'Rounds: up to ' + String(run.maxRounds),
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
  return {
    council: modelCouncil,
    goal: typeof structured.goal === 'string' && structured.goal !== '' ? structured.goal : run.outcome,
    focus: typeof structured.focus === 'string' && structured.focus !== '' ? structured.focus : options.focus,
    // The lead child's complete reply is the plan; keep it for the room.
    details: typeof plan.text === 'string' && plan.text.trim() !== ''
      ? plan.text.trim()
      : ['Goal: ' + run.outcome, 'Focus: ' + (options.focus || 'none')].join('\n'),
    session: seatSession({
      round: 0,
      revisionId: run.revision.id,
      parentSessionId: run.sessionId,
      childSessionId: plan.childId,
      startedAt: plan.startedAt,
      endedAt: plan.endedAt,
    }),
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
      weight: seat.weight,
      kind: seat.kind,
      brief: seat.brief,
    })),
  }
  run.seats = council.seats.map(seat => ({
    seatId: seat.id,
    index: seat.index,
    role: seat.role,
    area: seat.area,
    weight: seat.weight,
    kind: seat.kind,
    status: 'idle',
    model: run.models[seat.kind === 'security' ? 'security' : 'reviewer'],
    sessions: [],
  }))
  run.plan = {
    councilSize: council.size,
    focus: plan.focus,
    goal: plan.goal,
    details: plan.details,
    leadSession: plan.session,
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
    for (const seat of run.seats) seat.status = 'reviewing'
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
          fallback,
          isUsable: step => buildVote({
            seatId: seat.seatId,
            revisionId: revision.id,
            structured: step.structured,
            text: step.text,
            stopReason: step.stopReason,
          }) !== undefined,
            })
        for (const attempt of Array.isArray(step.attempts) && step.attempts.length > 0 ? step.attempts : [step]) {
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
        fallback,
        isUsable: step => readString(isPlainObject(step.structured) ? step.structured.brief : '') !== ''
          || readString(step.text) !== '',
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
    let workerStep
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
        fallback,
        isUsable: step => {
          const payload = isPlainObject(step.structured) ? step.structured : {}
          return readString(payload.changeSummary) !== ''
            || readString(payload.summary) !== ''
            || readString(payload.patch) !== ''
            || readString(step.text) !== ''
        },
        })
    } catch (error) {
      if (isCancellation(error, signal)) throw error
      throw new RunBlockedError(`worker failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    const workerPayload = isPlainObject(workerStep.structured) ? workerStep.structured : {}
    const changeSummary = readString(workerPayload.changeSummary) || readString(workerPayload.summary)
    const patch = readString(workerPayload.patch) || (readString(workerPayload.summary) === '' ? workerStep.text : '')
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
