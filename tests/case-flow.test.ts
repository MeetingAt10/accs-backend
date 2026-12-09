// Cases move Adviser → Program Chair → Dean in a fixed order (issue #29), as in the approved proposal (decided 8 December
// 2026). The Guidance, OSAS and President's Office stages were removed; the Dean is the last office. The Program Chair
// opens the Case File (or the Dean, for a case that skipped the Chair).
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { applyAccounts } from '../src/accounts.js'
import { createApp } from '../src/app.js'
import { createRecordRepository } from '../src/persist.js'
import { createMemoryRecordStore } from '../src/records.js'
import { currentRoles, roles, type User } from '../src/schemas.js'
import { createMemoryRepository, type Report } from '../src/store.js'
import { seedPassword, setUpAuthStore } from './helpers.js'

let repo: ReturnType<typeof createMemoryRepository>
let app: ReturnType<typeof createApp>
beforeEach(() => { repo = createMemoryRepository(); app = createApp(repo, { authStore: setUpAuthStore() }) })

async function login(id: string) {
  const agent = request.agent(app)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return agent
}
type Agent = Awaited<ReturnType<typeof login>>
const act = (agent: Agent, recordId: string, type: string, extra: object = {}) =>
  agent.post('/api/pages/P22/actions').send({ action: 'caseAction', recordId, reason: 'Reviewed the case', payload: { type, update: 'An update.', ...extra } })
const report = (id: string) => repo.read().reports.find((r) => r.id === id)!
const deanIds = () => repo.read().users.filter((u) => u.roles.includes('dean')).map((u) => u.id)

describe('fixed case order (issue #29)', () => {
  it('ends at the Dean: no escalation, transfer or return past it', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    const view = (await dean.get('/api/pages/P22?id=RPT-0246')).body.data.record
    expect([view.stage, view.office]).toEqual(['dean', 'Dean'])
    expect(view.allowedActions).toEqual(['respond', 'recordAction', 'milestone', 'resolve'])
    for (const type of ['escalate', 'transfer', 'return']) expect([type, (await act(dean, 'RPT-0246', type)).status]).toEqual([type, type === 'escalate' ? 409 : 400])
    expect(report('RPT-0246').stage).toBe('dean')
  })

  it('sends the Program Chair only to the Dean', async () => {
    const chair = await login('QCU-CHAIR-IT')
    expect((await act(chair, 'RPT-0242', 'escalate', { nextStage: 'adviser' })).status).toBe(409)
    expect((await act(chair, 'RPT-0242', 'escalate', { nextStage: 'guidance' })).status).toBe(400)
    const sent = await act(chair, 'RPT-0242', 'escalate')
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    expect([report('RPT-0242').stage, report('RPT-0242').status]).toEqual(['dean', 'Escalated to Dean'])
  })

  it('lets the Program Chair open the Case File, then add milestones', async () => {
    const chair = await login('QCU-CHAIR-IT')
    expect((await chair.get('/api/pages/P22?id=RPT-0242')).body.data.record.allowedActions).toEqual(['respond', 'recordAction', 'convert', 'resolve', 'escalate'])
    expect((await act(chair, 'RPT-0242', 'milestone')).status).toBe(409)
    expect((await act(chair, 'RPT-0242', 'convert')).status).toBe(200)
    expect(report('RPT-0242')).toMatchObject({ status: 'Case File at Program Chair', caseFileId: expect.stringMatching(/^CF-/) })
    expect((await act(chair, 'RPT-0242', 'convert')).status).toBe(409)
    expect((await act(chair, 'RPT-0242', 'milestone')).status).toBe(200)
  })

  it('lets the Dean open a Case File for a case that skipped the Program Chair, but never the adviser', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await dean.get('/api/pages/P22?id=RPT-0243')).body.data.record.allowedActions).toContain('convert')
    expect((await act(dean, 'RPT-0243', 'convert')).status).toBe(200)
    expect(report('RPT-0243').status).toBe('Case File at Dean')
    const adviser = await login(report('RPT-0241').adviserId!)
    expect((await adviser.get('/api/pages/P22?id=RPT-0241')).body.data.record.allowedActions).not.toContain('convert')
    expect((await act(adviser, 'RPT-0241', 'convert')).status).toBe(409)
  })

  it('gives the case to a Dean the concern may be about, flagged, since no office is above the Dean', async () => {
    const deans = deanIds()
    report('RPT-0242').involvedUserIds.push(...deans)
    const sent = await act(await login('QCU-CHAIR-IT'), 'RPT-0242', 'escalate')
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    expect(report('RPT-0242')).toMatchObject({ stage: 'dean', deanInvolved: true })
    expect(report('RPT-0242').involvedUserIds.some((id) => deans.includes(id))).toBe(false)
    const view = (await (await login('QCU-FAC-PAULA-DELACRUZ')).get('/api/pages/P22?id=RPT-0242')).body.data.record
    expect(view).toMatchObject({ deanInvolved: true, readOnly: false })
    // The student never sees the flag.
    const own = (await (await login(report('RPT-0242').ownerId)).get('/api/pages/P20?id=RPT-0242')).body.data.record
    expect(own.deanInvolved).toBeUndefined()
  })

  it('refuses an escalation when no Dean account can take the report', async () => {
    for (const user of repo.read().users) if (user.roles.includes('dean')) user.active = false
    const refused = await act(await login('QCU-CHAIR-IT'), 'RPT-0242', 'escalate')
    expect([refused.status, report('RPT-0242').stage]).toEqual([409, 'chair'])
  })

  it('lets the Dean resolve and then close a case', async () => {
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await act(dean, 'RPT-0246', 'resolve')).status).toBe(200)
    expect((await dean.get('/api/pages/P22?id=RPT-0246')).body.data.record.allowedActions).toEqual(['close'])
    expect((await act(dean, 'RPT-0246', 'close')).status).toBe(200)
    expect(report('RPT-0246').status).toBe('Closed')
  })
})

describe('Guidance, OSAS and the President\'s Office are no longer roles (8 December 2026)', () => {
  it('has no such roles, labels or sample accounts; CCS Staff are laboratory staff without case access', async () => {
    for (const role of ['guidance', 'osas', 'president']) expect(roles).not.toContain(role)
    const db = repo.read()
    expect(db.users.filter((u) => /guidance|osas|student affairs|president/i.test(u.office ?? '')).map((u) => u.id)).toEqual([])
    const staff = db.users.filter((u) => u.roles.includes('staff'))
    expect(staff.filter((u) => !(u.office ?? '').startsWith('CCS ')).map((u) => u.id)).toEqual([])
    expect(staff.find((u) => u.id === 'CCS-LAB-STAFF')?.office).toBe('CCS Computer Laboratory')
    const session = (await (await login('CCS-LAB-STAFF')).get('/api/session')).body
    expect(session.user.roles).toEqual(['staff'])
    expect(session.allowedPages).not.toContain('P22')
    expect(Object.keys(session.roleLabels)).not.toEqual(expect.arrayContaining(['guidance']))
  })

  it('drops a removed role from a stored account (not CCS Staff, 9 December 2026); left with no role, the account is inactive', () => {
    expect(currentRoles(['osas'])).toEqual([])
    expect(currentRoles(['guidance', 'president'])).toEqual([])
    expect(currentRoles(['professor', 'osas'])).toEqual(['professor'])
    expect(currentRoles(['professor', 'unknown', 'professor'])).toEqual(['professor'])
    const db = repo.read()
    const base = db.users.find((u) => u.id === 'CCS-LAB-STAFF')!
    const old = (id: string, roles: string[]) => ({ ...structuredClone(base), id, email: id.toLowerCase() + '@example.com', roles, active: true }) as unknown as User
    applyAccounts(db, [old('OLD-PRESIDENT', ['president']), old('OLD-TEACHER', ['professor', 'guidance'])])
    expect(db.users.find((u) => u.id === 'OLD-PRESIDENT')).toMatchObject({ roles: [], active: false })
    expect(db.users.find((u) => u.id === 'OLD-TEACHER')).toMatchObject({ roles: ['professor'], active: true })
  })
})

describe('records stored before 8 December 2026', () => {
  const storeWith = async (change: (report: Record<string, unknown>) => void, id = 'RPT-0246') => {
    const store = createMemoryRecordStore()
    await createRecordRepository(store).transact((unit) => { change(unit.read().reports.find((item) => item.id === id)! as unknown as Record<string, unknown>) })
    return createRecordRepository(store)
  }

  it('reads a report stored at the President\'s Office, OSAS or Guidance as with the Dean, and the Dean can act on it', async () => {
    for (const stage of ['executive', 'osas', 'guidance']) {
      const fresh = await storeWith((r) => {
        r.stage = stage
        r.status = 'Case File at Guidance'
        ;(r.history as { stage: string; actorRole: string }[]).push({ ...(r.history as object[])[0], id: `H-${stage}`, stage, actorRole: stage === 'executive' ? 'president' : stage } as never)
      })
      const stored = await fresh.view((unit) => unit.read().reports.find((r) => r.id === 'RPT-0246')!)
      expect([stage, stored.stage, stored.status]).toEqual([stage, 'dean', 'Case File at Dean'])
      expect(stored.history.every((h) => ['adviser', 'chair', 'dean'].includes(h.stage))).toBe(true)
      // The entry keeps the office that wrote it: that office did act on the case then.
      expect(stored.history.at(-1)!.actorRole).toBe(stage === 'executive' ? 'president' : stage)
      app = createApp(fresh, { authStore: setUpAuthStore() })
      const dean = await login('QCU-FAC-PAULA-DELACRUZ')
      expect((await dean.get('/api/pages/P22?id=RPT-0246')).body.data.record).toMatchObject({ office: 'Dean', readOnly: false })
      expect((await act(dean, 'RPT-0246', 'resolve')).status).toBe(200)
    }
  })

  it('keeps a resolved or closed status, and flags a stored report the Dean was kept out of', async () => {
    const fresh = await storeWith((r) => {
      r.stage = 'guidance'
      r.status = 'Resolved'
      r.involvedUserIds = ['QCU-FAC-PAULA-DELACRUZ', 'QCU-STU-CS']
      r.routing = { rule: 'chair-and-dean-conflict', mentions: [{ personId: 'QCU-FAC-PAULA-DELACRUZ', role: 'dean' }] }
    })
    const stored = await fresh.view((unit) => unit.read().reports.find((r) => r.id === 'RPT-0246')!)
    expect(stored).toMatchObject({ stage: 'dean', status: 'Resolved', deanInvolved: true, involvedUserIds: ['QCU-STU-CS'] })
  })

  it('reads a moderation item sent to OSAS as sent to the Dean', async () => {
    const store = createMemoryRecordStore()
    await createRecordRepository(store).transact((unit) => {
      unit.read().moderation.push({ id: 'MOD-OLD', itemType: 'post', itemId: 'POST-0101', parentId: '', authorId: 'QCU-STU-IT-A', source: 'User', reason: 'Flagged', excerpt: 'Text', status: 'Sent to OSAS', at: '2026-11-30T00:00:00.000Z', history: [{ at: '2026-11-30T00:00:00.000Z', actorId: 'QCU-SECRETARY', decision: 'osas', reason: 'Needs a decision' }] })
    })
    const stored = await createRecordRepository(store).view((unit) => unit.read().moderation.find((m) => m.id === 'MOD-OLD')!)
    expect([stored.status, stored.history[0]!.decision]).toEqual(['Sent to the Dean', 'dean'])
  })
})

describe('student IDs stored in the old format (19 November 2026)', () => {
  it('reads QCU-2024-0101 as 24-0101 and leaves a new-format ID alone', () => {
    const db = repo.read()
    const base = db.users.find((u) => u.id === 'QCU-STU-IT-A')!
    const old = { ...structuredClone(base), id: 'OLD-ID-STUDENT', email: 'old.id@example.com', studentId: 'QCU-2023-0456' }
    const current = { ...structuredClone(base), id: 'NEW-ID-STUDENT', email: 'new.id@example.com', studentId: '25-0999' }
    applyAccounts(db, [old, current])
    expect(db.users.find((u) => u.id === 'OLD-ID-STUDENT')!.studentId).toBe('23-0456')
    expect(db.users.find((u) => u.id === 'NEW-ID-STUDENT')!.studentId).toBe('25-0999')
  })
})

describe('home dashboard report order (QA v5 C7)', () => {
  it('lists open, high-severity, most recently updated reports first and closed last', async () => {
    const db = repo.read()
    const student = db.users.find((u) => u.roles.includes('student') && db.reports.some((r) => r.ownerId === u.id))!
    const mine = db.reports.filter((r) => r.ownerId === student.id)
    const base = mine[0]
    const make = (id: string, status: string, severity: Report['severity'], updatedAt: string) => ({ ...base, id, status, severity, updatedAt, caseFileId: undefined })
    mine.forEach((r) => { db.reports.splice(db.reports.indexOf(r), 1) })
    db.reports.push(make('C7-closed', 'Closed', 'high', '2026-11-20T00:00:00Z'), make('C7-low', 'With adviser', 'low', '2026-11-20T00:00:00Z'), make('C7-old', 'With adviser', 'high', '2026-11-01T00:00:00Z'), make('C7-new', 'With adviser', 'high', '2026-11-10T00:00:00Z'))
    const agent = await login(student.studentId ?? student.id)
    const ids = (await agent.get('/api/pages/P03')).body.data.reports.map((r: { id: string }) => r.id)
    expect(ids).toEqual(['C7-new', 'C7-old', 'C7-low', 'C7-closed'])
  })
})
