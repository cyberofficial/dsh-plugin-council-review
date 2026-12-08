/**
 * Startup re-delivery must happen at most once per finished run: the flag is
 * persisted, stale completions are not replayed, and a failed attempt is
 * recorded instead of retried forever.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { finalizeInterruptedRuns, REDELIVERY_MAX_AGE_MS } from '../lib/host/run-store.js'

/** Fresh isolated DSH home. */
async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'council-redeliver-'))
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) }
}

/** Write one finished background run into the store. */
async function writeRunFixture(home, { runId, finishedAt, completionDelivered = false, status = 'approved' }) {
  const dir = join(home, 'council-review', 'runs')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
  const run = {
    runId,
    title: 'fixture',
    status,
    background: true,
    completionDelivered,
    sessionId: 'sess-1',
    startedAt: finishedAt,
    finishedAt,
    updatedAt: finishedAt,
    report: '# report',
    seq: 1,
    timeline: [],
  }
  await writeFile(join(dir, `${runId}.json`), JSON.stringify(run))
  return { dir, run }
}

/** Read one stored run back. */
async function readFixture(dir, runId) {
  return JSON.parse(await readFile(join(dir, `${runId}.json`), 'utf8'))
}

test('a successful startup re-delivery persists completionDelivered (no replay on next restart)', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const finishedAt = new Date(Date.now() - 60_000).toISOString()
    const { dir } = await writeRunFixture(home, { runId: '20260101T000000Z-aa0001', finishedAt })
    let deliveries = 0
    await finalizeInterruptedRuns({
      home,
      onUndeliveredCompletion: async () => { deliveries += 1; return true },
    })
    assert.equal(deliveries, 1, 'a recent undelivered completion is delivered once')
    const stored = await readFixture(dir, '20260101T000000Z-aa0001')
    assert.equal(stored.completionDelivered, true, 'the flag must be persisted')
    assert.ok(typeof stored.completionDeliveredAt === 'string')

    // Second "restart": nothing left to deliver.
    await finalizeInterruptedRuns({
      home,
      onUndeliveredCompletion: async () => { deliveries += 1; return true },
    })
    assert.equal(deliveries, 1, 'a persisted delivery must never be replayed')
  } finally {
    await cleanup()
  }
})

test('stale completions are not re-delivered', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const finishedAt = new Date(Date.now() - REDELIVERY_MAX_AGE_MS - 60_000).toISOString()
    const { dir } = await writeRunFixture(home, { runId: '20260101T000000Z-aa0002', finishedAt })
    let deliveries = 0
    await finalizeInterruptedRuns({
      home,
      onUndeliveredCompletion: async () => { deliveries += 1; return true },
    })
    assert.equal(deliveries, 0, 'completions older than the window must not replay')
    const stored = await readFixture(dir, '20260101T000000Z-aa0002')
    assert.match(String(stored.completionDeliverySkipped), /stale/u)
    assert.notEqual(stored.completionDelivered, true)
  } finally {
    await cleanup()
  }
})

test('a failed re-delivery is recorded and does not flip the flag', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const finishedAt = new Date(Date.now() - 60_000).toISOString()
    const { dir } = await writeRunFixture(home, { runId: '20260101T000000Z-aa0003', finishedAt })
    await finalizeInterruptedRuns({
      home,
      onUndeliveredCompletion: async () => false,
    })
    const stored = await readFixture(dir, '20260101T000000Z-aa0003')
    assert.notEqual(stored.completionDelivered, true)
    assert.ok(typeof stored.completionDeliveryError === 'string')
  } finally {
    await cleanup()
  }
})

test('interrupted runs are still finalized as cancelled', async () => {
  const { home, cleanup } = await makeHome()
  try {
    const finishedAt = new Date().toISOString()
    const { dir } = await writeRunFixture(home, { runId: '20260101T000000Z-aa0004', finishedAt, status: 'reviewing' })
    await finalizeInterruptedRuns({ home })
    const stored = await readFixture(dir, '20260101T000000Z-aa0004')
    assert.equal(stored.status, 'cancelled')
  } finally {
    await cleanup()
  }
})
