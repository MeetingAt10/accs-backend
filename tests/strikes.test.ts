// Issue #34, as decided on 8 December 2026: the Dean records a strike against a reported student while the case is with the
// Dean, and it counts at once. A recommendation stored before then (the Dean recommended, OSAS confirmed) is confirmed or
// rejected by the Dean. Three unsettled strikes put the student's clearance on hold; the Dean records the settlement
// (letter or reprimand), which lifts the hold, and the strikes stay on the record. No-show strikes are not recorded.
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createRecordRepository } from '../src/persist.js'
import { createMemoryRecordStore, type RecordStore } from '../src/records.js'
import { createMemoryRepository, type Repository, type Stage, type UnitOfWork } from '../src/store.js'
import { seedPassword, setUpAuthStore } from './helpers.js'

let repo: Repository
let app: ReturnType<typeof createApp>
// Concerns that name QCU-STU-CS, the reported student. None of them was filed by QCU-STU-CS.
const cases = ['RPT-0243', 'RPT-0246', 'RPT-0247', 'RPT-0241', 'RPT-0245', 'RPT-0242']
const nameReported = (unit: UnitOfWork) => { for (const r of unit.read().reports) if (cases.includes(r.id)) r.involvedUserIds = [...r.involvedUserIds, 'QCU-STU-CS'] }
beforeEach(async () => {
  repo = createMemoryRepository()
  app = createApp(repo, { authStore: setUpAuthStore() })
  await repo.transact(nameReported)
})

async function login(id: string) {
  const agent = request.agent(app)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return agent
}
type Agent = Awaited<ReturnType<typeof login>>
const moveTo = (reportId: string, stage: Stage) => repo.transact((unit) => { unit.read().reports.find((r) => r.id === reportId)!.stage = stage })
const state = () => repo.view((unit) => unit.read())
const recordStrike = (agent: Agent, extra: object = {}, page = 'P22') =>
  agent.post(`/api/pages/${page}/actions`).send({ action: 'recordStrike', payload: { studentId: 'QCU-STU-CS', reportId: 'RPT-0243', note: 'Bullying confirmed in the meeting.', ...extra } })
const decide = (agent: Agent, strikeId: string, decision = 'confirm', note = '') =>
  agent.post('/api/pages/P22/actions').send({ action: 'decideStrike', payload: { strikeId, decision, note } })
const settle = (agent: Agent, extra: object = {}) =>
  agent.post('/api/pages/P34/actions').send({ action: 'settleStrikes', payload: { studentId: 'QCU-STU-CS', kind: 'reprimand', reference: 'CCS-REP-2026-014', note: 'Reprimand issued.', ...extra } })
const record = async (agent: Agent, id = 'QCU-STU-CS') => (await agent.get(`/api/pages/P34?id=${id}&purpose=Case%20handling`)).body.data.record
/** A recommendation stored before 8 December 2026, waiting for a decision that OSAS used to make. */
const storedRecommendation = (reportId = 'RPT-0243', id = 'STRIKE-OLD') => repo.transact((unit) => {
  unit.read().strikes.push({ id, studentId: 'QCU-STU-CS', reportId, kind: 'report', note: 'Recommended before 8 December.', actorId: 'QCU-FAC-PAULA-DELACRUZ', at: '2026-11-30T08:00:00.000Z', status: 'recommended' })
})
/** One strike: the case is with the Dean, who records it. */
async function strike(n: number, dean: Agent) {
  const reportId = cases[n]!
  await moveTo(reportId, 'dean')
  const recorded = await recordStrike(dean, { reportId })
  expect(recorded.status, recorded.body.error).toBe(200)
  return recorded
}

describe('the Dean records a strike, and it counts at once', () => {
  it('lists the students the concern names for the Dean to pick from, never the student who filed it', async () => {
    // The reporter named in their own concern is still left out.
    await repo.transact((unit) => { const r = unit.read().reports.find((x) => x.id === 'RPT-0243')!; r.involvedUserIds = [...r.involvedUserIds, r.ownerId, 'QCU-PROF-IT'] })
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await dean.get('/api/pages/P22?id=RPT-0243')).body.data.record.strikeCandidates.map((p: { id: string }) => p.id)).toEqual(['QCU-STU-CS'])
    // Once the case is back with the Program Chair, the Dean only reads it.
    await moveTo('RPT-0243', 'chair')
    expect((await dean.get('/api/pages/P22?id=RPT-0243')).body.data.record.strikeCandidates).toEqual([])
  })

  it('counts the strike as soon as the Dean records it, and audits it', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await dean.get('/api/pages/P22?id=RPT-0243')).body.data.record).toMatchObject({ canRecordStrike: true, canDecideStrike: true })
    const recorded = await recordStrike(dean)
    expect(recorded.status).toBe(200)
    expect(recorded.body.message).toBe('Strike recorded.')
    expect(recorded.body.record.strike).toMatchObject({ status: 'confirmed', kind: 'report', recordedBy: expect.objectContaining({ id: 'QCU-FAC-PAULA-DELACRUZ' }) })
    expect(recorded.body.record.strike.recommendedBy).toBeUndefined()
    expect(recorded.body.record.clearance).toEqual({ onHold: false, unsettledStrikes: 1, totalStrikes: 1, limit: 3 })
    expect((await record(dean)).strikes).toEqual([expect.objectContaining({ id: recorded.body.record.strike.id, status: 'confirmed' })])
    expect((await state()).audit.filter((a) => a.module === 'records').map((a) => a.action)).toContain('Strike recorded')
  })

  it('lets only the Dean record, on a case with the Dean, against a student the concern names', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    for (const id of ['CCS-LAB-STAFF', 'QCU-CHAIR-IT', 'QCU-PROF-IT']) expect([id, (await recordStrike(await login(id))).status]).toEqual([id, 403])
    // RPT-0245 is with the Program Chair, not the Dean.
    expect((await recordStrike(dean, { reportId: 'RPT-0245' })).status).toBe(404)
    const reporter = await recordStrike(dean, { studentId: 'QCU-STU-IT-B' })
    expect([reporter.status, reporter.body.error]).toEqual([409, 'A strike is recorded against the reported student, not the student who filed the concern.'])
    const notNamed = await recordStrike(dean, { studentId: 'QCU-STU-RESTRICTED' })
    expect([notNamed.status, notNamed.body.error]).toEqual([409, 'Record a strike only against a student named in the concern.'])
    expect((await recordStrike(dean, { studentId: 'QCU-PROF-IT' })).status).toBe(404)
    expect((await recordStrike(dean, { note: '' })).status).toBe(400)
    expect((await state()).strikes).toEqual([])
    // One strike per student per case, from the case page or the student record.
    expect((await recordStrike(dean, {}, 'P34')).status).toBe(200)
    expect((await recordStrike(dean)).status).toBe(409)
  })

  it('no longer takes the two-step recommendation, and no-shows are not strikes', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await dean.post('/api/pages/P22/actions').send({ action: 'recommendStrike', payload: { studentId: 'QCU-STU-CS', reportId: 'RPT-0243', note: 'Old action.' } })).status).toBeGreaterThanOrEqual(400)
    expect((await recordStrike(dean, { kind: 'no-show' })).status).toBe(400)
    expect((await state()).strikes).toEqual([])
  })

  it('counts strikes stored without a status, as before', async () => {
    await repo.transact((unit) => { unit.read().strikes.push({ id: 'STRIKE-0001', studentId: 'QCU-STU-CS', reportId: 'RPT-0246', kind: 'no-show', note: 'Recorded before 11 November.', actorId: 'CCS-LAB-STAFF', at: '2026-11-09T08:00:00.000Z' }) })
    const seen = await record(await login('QCU-FAC-PAULA-DELACRUZ'))
    expect(seen.clearance).toMatchObject({ unsettledStrikes: 1, totalStrikes: 1 })
    expect(seen.strikes[0]).toMatchObject({ status: 'confirmed', kind: 'no-show', recordedBy: expect.objectContaining({ id: 'CCS-LAB-STAFF' }) })
  })
})

describe('a recommendation stored before 8 December 2026', () => {
  it('waits for the Dean, who confirms it on the case, and only then counts', async () => {
    await storedRecommendation()
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await record(dean)).clearance).toMatchObject({ unsettledStrikes: 0 })
    expect((await dean.get('/api/pages/P22?id=RPT-0243')).body.data.record.strikes).toEqual([expect.objectContaining({ id: 'STRIKE-OLD', status: 'recommended' })])
    const confirmed = await decide(dean, 'STRIKE-OLD')
    expect([confirmed.status, confirmed.body.message]).toEqual([200, 'Strike confirmed.'])
    expect(confirmed.body.record.strike).toMatchObject({ status: 'confirmed', recordedBy: expect.objectContaining({ id: 'QCU-FAC-PAULA-DELACRUZ' }) })
    expect(confirmed.body.record.clearance).toMatchObject({ unsettledStrikes: 1 })
    expect((await decide(dean, 'STRIKE-OLD')).status).toBe(409)
  })

  it('can be rejected with a reason, never counts then, and does not block a new strike on the case', async () => {
    await storedRecommendation()
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await decide(dean, 'STRIKE-OLD', 'reject')).status).toBe(400)
    const rejected = await decide(dean, 'STRIKE-OLD', 'reject', 'The meeting did not support the claim.')
    expect([rejected.status, rejected.body.message, rejected.body.record.strike.status]).toEqual([200, 'Strike rejected. It does not count.', 'rejected'])
    expect(rejected.body.record.clearance).toMatchObject({ unsettledStrikes: 0, totalStrikes: 0 })
    expect((await recordStrike(dean)).status).toBe(200)
  })

  it('is decided only by the Dean, on a case with the Dean', async () => {
    await storedRecommendation()
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await decide(await login('CCS-LAB-STAFF'), 'STRIKE-OLD')).status).toBe(403)
    expect((await decide(await login('QCU-CHAIR-IT'), 'STRIKE-OLD')).status).toBe(403)
    await moveTo('RPT-0243', 'chair')
    expect((await decide(dean, 'STRIKE-OLD')).status).toBe(404)
    await moveTo('RPT-0243', 'dean')
    expect((await decide(dean, 'STRIKE-9999')).status).toBe(404)
    expect((await decide(dean, 'STRIKE-OLD')).status).toBe(200)
  })
})

describe('strikes and the clearance hold (issue #34)', () => {
  it('puts the clearance on hold at the third strike, and audits each step', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    for (const n of [1, 2]) expect((await strike(n - 1, dean)).body.record.clearance).toEqual({ onHold: false, unsettledStrikes: n, totalStrikes: n, limit: 3 })
    const third = await strike(2, dean)
    expect(third.body.message).toBe('Strike recorded. The student’s clearance is now on hold.')
    expect(third.body.record.clearance).toEqual({ onHold: true, unsettledStrikes: 3, totalStrikes: 3, limit: 3 })
    expect((await state()).audit.filter((a) => a.action === 'Clearance hold placed')).toHaveLength(1)
    // A fourth strike keeps the hold and does not place it again.
    expect((await strike(3, dean)).body.record.clearance).toMatchObject({ onHold: true, unsettledStrikes: 4 })
    expect((await state()).audit.filter((a) => a.action === 'Clearance hold placed')).toHaveLength(1)
  })

  it('lifts the hold on settlement and keeps the strikes on the record', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    for (let n = 0; n < 3; n++) await strike(n, dean)
    const settled = await settle(dean)
    expect(settled.status).toBe(200)
    expect(settled.body.record.clearance).toEqual({ onHold: false, unsettledStrikes: 0, totalStrikes: 3, limit: 3 })
    expect(settled.body.record.strikes.every((s: { settled: boolean }) => s.settled)).toBe(true)
    const seen = await record(dean)
    expect(seen.strikes).toHaveLength(3)
    expect(seen.strikeSettlements).toEqual([expect.objectContaining({ kind: 'reprimand', reference: 'CCS-REP-2026-014', strikeCount: 3 })])
  })

  it('starts a new count after a settlement, refuses to settle without a hold, and settles only confirmed strikes', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await settle(dean)).status).toBe(409)
    for (let n = 0; n < 3; n++) await strike(n, dean)
    // A pending stored recommendation is not part of the settlement.
    await moveTo(cases[3]!, 'dean')
    await storedRecommendation(cases[3], 'STRIKE-PENDING')
    expect((await settle(dean)).status).toBe(200)
    expect((await state()).strikeSettlements[0]!.strikeIds).not.toContain('STRIKE-PENDING')
    expect((await settle(dean)).status).toBe(409)
    await strike(4, dean)
    await strike(5, dean)
    expect((await record(dean)).clearance).toEqual({ onHold: false, unsettledStrikes: 2, totalStrikes: 5, limit: 3 })
    expect((await decide(dean, 'STRIKE-PENDING')).status).toBe(200)
    expect((await record(dean)).clearance).toEqual({ onHold: true, unsettledStrikes: 3, totalStrikes: 6, limit: 3 })
  })

  it('shows strikes and the hold on the student record to the offices that may open it', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    for (let n = 0; n < 3; n++) await strike(n, dean)
    for (const id of ['QCU-FAC-PAULA-DELACRUZ', 'QCU-CHAIR-CS']) {
      const seen = await record(await login(id))
      expect([id, seen.clearance.onHold, seen.strikes.length, seen.canRecordStrikes]).toEqual([id, true, 3, id === 'QCU-FAC-PAULA-DELACRUZ'])
      expect(seen.strikes[0]).toMatchObject({ kind: 'report', status: 'confirmed', caseReference: expect.stringMatching(/^CF-|^RPT-/), settled: false })
    }
    // Settling is the Dean's; CCS Staff (the former OSAS account) cannot open student records.
    expect((await settle(await login('QCU-CHAIR-CS'))).status).toBe(403)
    expect((await (await login('CCS-LAB-STAFF')).get('/api/pages/P34?id=QCU-STU-CS&purpose=Case%20handling')).status).toBe(403)
    // The reported student cannot open the records page, and the reporter never sees strikes on their concern.
    expect((await (await login('QCU-STU-CS')).get('/api/pages/P34?id=QCU-STU-CS&purpose=Case%20handling')).status).toBe(403)
    const own = (await (await login('QCU-STU-IT-A')).get('/api/pages/P20?id=RPT-0246')).body.data.record
    expect(own).toBeDefined()
    expect(own.strikes).toBeUndefined()
  })

  it('records one strike when two instances record at the same time', async () => {
    const store = createMemoryRecordStore()
    repo = createRecordRepository(store)
    await repo.transact(nameReported)
    await moveTo('RPT-0243', 'dean')
    // Once armed, each instance's first write waits until both have read and decided, so the two really race.
    let armed = false
    let arrived = 0
    let release!: () => void
    const bothReady = new Promise<void>((resolve) => { release = resolve })
    const racing = (): RecordStore => {
      let first = true
      return {
        list: (table, collection) => store.list(table, collection),
        async write(writes) {
          if (armed && first) { first = false; if (++arrived === 2) release(); await bothReady }
          return store.write(writes)
        },
      }
    }
    repo = createRecordRepository(racing())
    const other = createRecordRepository(racing())
    const deanOn = async (target: Repository) => {
      const agent = request.agent(createApp(target, { authStore: setUpAuthStore() }))
      expect((await agent.post('/api/auth/sign-in').send({ emailOrId: 'QCU-FAC-PAULA-DELACRUZ', password: seedPassword })).status).toBe(200)
      return agent
    }
    const [a, b] = [await deanOn(repo), await deanOn(other)]
    armed = true
    const results = await Promise.all([recordStrike(a), recordStrike(b)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    const cold = createRecordRepository(store)
    expect(await cold.view((unit) => unit.read().strikes.filter((s) => s.reportId === 'RPT-0243').length, ['strikes'])).toBe(1)
  })

  it('keeps strikes and settlements across instances', async () => {
    const store = createMemoryRecordStore()
    repo = createRecordRepository(store)
    await repo.transact(nameReported)
    app = createApp(repo, { authStore: setUpAuthStore() })
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    for (let n = 0; n < 3; n++) await strike(n, dean)
    await settle(dean)
    const cold = createRecordRepository(store)
    const stored = await cold.view((unit) => ({ strikes: unit.read().strikes.map((s) => s.status), settlements: unit.read().strikeSettlements.length }), ['strikes', 'strikeSettlements'])
    expect(stored).toEqual({ strikes: ['confirmed', 'confirmed', 'confirmed'], settlements: 1 })
  })
})
