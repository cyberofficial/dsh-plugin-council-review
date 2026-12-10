/**
 * Persisted Council Review runs (§8 of docs/CONTRACTS.md).
 *
 * One JSON document per run under `$DSH_HOME/council-review/runs/<runId>.json`,
 * written atomically (temp file + rename) after each phase so the Council Room
 * and the per-seat subagent histories survive a page reload. Retention keeps the
 * most recent {@link RETENTION} runs.
 *
 * A small live cache lets the API serve a run while it is still executing; the
 * cache is process-local and never treated as durable truth.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildReport } from '../engine/report.js'
import { TERMINAL_STATUSES } from './background.js'
import { councilReviewDir, dshHome } from './settings-store.js'

/** Runs kept on disk. */
export const RETENTION = 50

/** Sortable, unique run id: compact UTC timestamp plus a random suffix. */
export const RUN_ID_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Runs directory under one DSH home.
 * @param {string} [home] - DSH home; defaults to the resolved home
 * @returns {string} absolute path
 */
export function runsDir(home = dshHome()) {
  return join(councilReviewDir(home), 'runs')
}

/**
 * Mint a sortable unique run id.
 * @param {Date} [now] - clock override for tests
 * @returns {string} `<YYYYMMDD>T<HHMMSS>Z-<6 hex>`
 */
export function newRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

/**
 * Reject a run id that is not exactly store-shaped (no path traversal).
 * @param {unknown} runId - candidate id
 * @returns {string} the accepted id
 */
export function assertRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(`invalid council run id: ${JSON.stringify(runId)}`)
  }
  return runId
}

/**
 * Absolute path of one run document.
 * @param {string} runId - validated run id
 * @param {string} [home] - DSH home override
 * @returns {string} absolute path
 */
export function runFile(runId, home = dshHome()) {
  return join(runsDir(home), `${assertRunId(runId)}.json`)
}

/** Process-local cache of currently executing runs, keyed by run id. */
const liveRuns = new Map()

/** @param {{ runId: string }} run - executing run object to expose to the API */
export function putLiveRun(run) {
  if (isPlainObject(run) && typeof run.runId === 'string') liveRuns.set(run.runId, run)
}

/** @param {string} runId - run id */
export function getLiveRun(runId) {
  return liveRuns.get(runId)
}

/** @param {string} runId - run id */
export function dropLiveRun(runId) {
  liveRuns.delete(runId)
}

/** Test/isolation helper: forget every cached live run. */
export function resetLiveRuns() {
  liveRuns.clear()
}

/**
 * Write one run document atomically, then enforce retention.
 * @param {Record<string, unknown>} run - run document; must carry `runId`
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<string>} the written path
 */
export async function writeRun(run, { home } = {}) {
  if (!isPlainObject(run)) throw new TypeError('writeRun requires a run object')
  const runId = assertRunId(run.runId)
  const dir = runsDir(home)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${runId}.json`)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(run, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
  if (liveRuns.has(runId)) liveRuns.set(runId, run)
  await pruneRuns({ home })
  return file
}

/**
 * Read one persisted run.
 * @param {string} runId - run id
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<Record<string, unknown> | null>} the run, or null when unknown/expired
 */
export async function readRun(runId, { home } = {}) {
  let content
  try {
    content = await readFile(runFile(runId, home), 'utf8')
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null
    if (error instanceof Error && error.message.startsWith('invalid council run id')) return null
    throw error
  }
  try {
    const parsed = JSON.parse(content)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Read a run from the live cache first, then from disk.
 * @param {string} runId - run id
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<Record<string, unknown> | null>} the run, or null
 */
export async function readRunIncludingLive(runId, { home } = {}) {
  const live = liveRuns.get(runId)
  if (live !== undefined) return live
  return readRun(runId, { home })
}

/**
 * List persisted run ids, newest first.
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<string[]>} run ids
 */
export async function listRunIds({ home } = {}) {
  let names
  try {
    names = await readdir(runsDir(home))
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return []
    throw error
  }
  return names
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -'.json'.length))
    .filter(id => RUN_ID_PATTERN.test(id))
    .sort()
    .reverse()
}

/**
 * Find the run that recorded a session as one of its seat child sessions.
 *
 * A council seat child that calls council_review again would start a nested
 * council from inside its own seat; the caller must be refused. The live cache
 * is checked first (a running council's seat records are already on the live
 * run), then the persisted runs, newest first.
 *
 * @param {string} sessionId - child session id to look for
 * @param {{ home?: string, limit?: number }} [options] - store root override and scan size
 * @returns {Promise<string | null>} run id containing that seat session, or null
 */
export async function findRunContainingSeatSession(sessionId, { home, limit = RETENTION } = {}) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return null
  const contains = (run) => {
    if (!isPlainObject(run)) return false
    const seats = Array.isArray(run.seats) ? run.seats : []
    return seats.some(seat => isPlainObject(seat)
      && Array.isArray(seat.sessions)
      && seat.sessions.some(session => isPlainObject(session) && session.childSessionId === sessionId))
  }
  for (const live of liveRuns.values()) {
    if (contains(live)) return typeof live.runId === 'string' ? live.runId : null
  }
  const ids = await listRunIds({ home })
  for (const runId of ids.slice(0, Math.max(0, limit))) {
    const run = await readRun(runId, { home })
    if (contains(run)) return runId
  }
  return null
}

/**
 * Compact run summary for the run list (§7).
 * @param {Record<string, unknown>} run - persisted run
 * @returns {Record<string, unknown>} summary row
 */
export function summarizeRun(run) {
  const council = isPlainObject(run.council) ? run.council : {}
  const rounds = Array.isArray(run.voteRounds) ? run.voteRounds : []
  const lastTally = [...rounds].reverse()
    .map(round => (isPlainObject(round) && isPlainObject(round.tally) ? round.tally : undefined))
    .find(tally => tally !== undefined)
  const status = typeof run.status === 'string' ? run.status : 'blocked'
  return {
    runId: run.runId,
    title: run.title ?? run.runId,
    status,
    round: Number.isInteger(run.round) ? run.round : 0,
    maxRounds: Number.isInteger(run.maxRounds) ? run.maxRounds : 0,
    // Auto rounds: the limit was chosen by the lead planning child, not the user.
    roundsAuto: run.roundsAuto === true,
    createdAt: run.startedAt ?? run.createdAt ?? null,
    finishedAt: run.finishedAt ?? run.updatedAt ?? run.startedAt ?? null,
    updatedAt: run.updatedAt ?? run.finishedAt ?? run.startedAt ?? null,
    sessionId: run.sessionId ?? null,
    approved: lastTally !== undefined ? lastTally.approved === true : status === 'approved',
    mode: run.mode ?? null,
    seats: Number.isInteger(council.size) ? council.size : Array.isArray(run.seats) ? run.seats.length : 0,
    totalWeight: lastTally?.totalWeight ?? council.totalWeight ?? 0,
    approvedWeight: lastTally?.approvedWeight ?? 0,
    openable: typeof run.report === 'string' && run.report.length > 0,
    cancelled: status === 'cancelled',
    background: run.background === true,
    // Required by the startup re-delivery loop's "already delivered" skip.
    completionDelivered: run.completionDelivered === true,
  }
}

/**
 * List persisted run summaries, newest first (live runs included).
 * @param {{ home?: string, limit?: number }} [options] - store root override and page size
 * @returns {Promise<Record<string, unknown>[]>} summary rows
 */
/**
 * Finalize runs a previous process left running.
 *
 * Detached runs live in memory only; a harness restart (or a crash) leaves the
 * persisted document stuck in planning/reviewing/compiling/revising. Marking
 * them cancelled keeps the Council Room honest instead of showing a spinner
 * forever.
 *
 * @param {{ home?: string }} [options] - store root override
 * @returns {Promise<number>} number of runs finalized
 */
/** A startup completion older than this is not re-delivered: the report is in the room. */
export const REDELIVERY_MAX_AGE_MS = 60 * 60 * 1000

/**
 * Close any still-live seat/desk session record on a run finalized after a restart.
 *
 * The orchestrator closes its own records at run end, but a crash can leave a
 * persisted document with `live: true`; rewriting it as cancelled without a sweep
 * would resurrect a phantom "reviewing · live" seat in the Council Room forever.
 *
 * @param {Record<string, any>} run - persisted run document (mutated in place)
 * @param {string} endedAt - finish timestamp to stamp on closed records
 * @param {string} stopReason - reason to record when the record has none
 */
function closeLiveRecords(run, endedAt, stopReason) {
  const close = (record) => {
    if (record === null || typeof record !== 'object' || record.live !== true) return
    record.endedAt = endedAt
    record.stopReason = record.stopReason === undefined ? stopReason : record.stopReason
    record.live = false
    record.status = 'done'
  }
  for (const seat of Array.isArray(run.seats) ? run.seats : []) {
    for (const session of Array.isArray(seat?.sessions) ? seat.sessions : []) close(session)
  }
  for (const desk of [run.compiler, run.worker]) {
    for (const session of Array.isArray(desk?.sessions) ? desk.sessions : []) close(session)
  }
}

/**
 * @param {{ home?: string, onUndeliveredCompletion?: (run: object) => Promise<boolean> }} [options]
 */
export async function finalizeInterruptedRuns({ home, onUndeliveredCompletion } = {}) {
  const rows = await listRuns({ home, limit: RETENTION })
  const live = new Set(['planning', 'reviewing', 'compiling', 'revising', 'awaiting-vote'])
  let finalized = 0
  for (const row of rows) {
    if (typeof row.runId !== 'string' || !live.has(row.status)) continue
    const run = await readRunIncludingLive(row.runId, { home })
    if (run === null || !live.has(run.status)) continue
    run.status = 'cancelled'
    run.cancelledReason = 'interrupted by a harness restart before the run finished'
    run.finishedAt = new Date().toISOString()
    run.updatedAt = run.finishedAt
    run.seq = Number.isInteger(run.seq) ? run.seq + 1 : 1
    run.timeline = Array.isArray(run.timeline) ? run.timeline : []
    run.timeline.push({
      seq: run.seq,
      at: run.finishedAt,
      phase: 'cancelled',
      message: run.cancelledReason,
      round: Number.isInteger(run.round) ? run.round : 0,
    })
    try {
      run.report = buildReport({ run })
    } catch {
      // A malformed historical run keeps its existing report; the status is enough.
    }
    closeLiveRecords(run, run.finishedAt, 'aborted')
    await writeRun(run, { home })
    finalized += 1
  }
  // Background runs that finished before a restart but never delivered their
  // completion message get another chance when the calling agent is live again.
  if (typeof onUndeliveredCompletion === 'function') {
    const now = Date.now()
    for (const row of rows) {
      if (typeof row.runId !== 'string' || row.background !== true) continue
      if (row.completionDelivered === true) continue
      if (!TERMINAL_STATUSES.includes(row.status)) continue
      // Stale completions are not replayed: the report is in the room, and an
      // old one must not be re-announced on every restart.
      const finishedAt = Date.parse(row.finishedAt ?? row.updatedAt ?? '')
      if (Number.isFinite(finishedAt) && now - finishedAt > REDELIVERY_MAX_AGE_MS) {
        const stale = await readRunIncludingLive(row.runId, { home })
        if (stale !== null && stale.completionDelivered !== true) {
          stale.completionDelivered = false
          stale.completionDeliverySkipped = 'stale: older than the re-delivery window'
          await writeRun(stale, { home })
        }
        continue
      }
      const run = await readRunIncludingLive(row.runId, { home })
      if (run === null) continue
      let delivered = false
      try {
        delivered = (await onUndeliveredCompletion(run)) === true
      } catch {
        // Delivery is best-effort; never fail startup for it.
      }
      // PERSIST the outcome: without this the flag never flipped on disk and
      // every restart re-delivered the same completion.
      if (delivered) {
        run.completionDelivered = true
        run.completionDeliveredAt = new Date().toISOString()
      } else {
        run.completionDeliveryError = run.completionDeliveryError ?? 'startup re-delivery failed'
      }
      try {
        await writeRun(run, { home })
      } catch {
        // Startup must never fail on a store write.
      }
    }
  }
  return finalized
}

export async function listRuns({ home, limit = RETENTION } = {}) {
  const ids = await listRunIds({ home })
  const summaries = []
  for (const runId of ids.slice(0, Math.max(0, limit))) {
    const run = await readRun(runId, { home })
    if (run !== null) summaries.push(summarizeRun(run))
  }
  return summaries
}

/**
 * Delete the oldest persisted runs beyond retention.
 * @param {{ home?: string, keep?: number }} [options] - store root override and retention
 * @returns {Promise<string[]>} removed run ids
 */
export async function pruneRuns({ home, keep = RETENTION } = {}) {
  const ids = await listRunIds({ home })
  if (ids.length <= keep) return []
  const removed = []
  for (const runId of ids.slice(keep)) {
    if (liveRuns.has(runId)) continue
    try {
      await unlink(runFile(runId, home))
      removed.push(runId)
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
    }
  }
  return removed
}
