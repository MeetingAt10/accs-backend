// Lab Equipment (proposal portal, 9 December 2026). The CCS laboratory staff keep the equipment and decide loans on P56;
// students, organizations and faculty borrow on P57. The daily job reminds borrowers before, on and after the due date.
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { addDays, campusDate, labOffice, labPage, sendLabReminders } from '../src/lab.js'
import type { User } from '../src/schemas.js'
import { createMemoryRepository, newUser } from '../src/store.js'
import { seedPassword, setUpAuthStore } from './helpers.js'

let repo: ReturnType<typeof createMemoryRepository>
let app: ReturnType<typeof createApp>
beforeEach(() => {
  repo = createMemoryRepository()
  app = createApp(repo, { authStore: setUpAuthStore() })
})
async function login(id: string) {
  const agent = request.agent(app)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return agent
}
type Agent = Awaited<ReturnType<typeof login>>
const staffId = 'CCS-LAB-STAFF'
const act = (agent: Agent, page: string, action: string, recordId?: string, payload: object = {}) => agent.post(`/api/pages/${page}/actions`).send({ action, ...(recordId ? { recordId } : {}), payload })
const borrow = (agent: Agent, payload: object) => act(agent, 'P57', 'requestLoan', undefined, { equipmentId: 'EQ-0102', from: '2026-10-22', due: '2026-10-24', purpose: 'Class presentation', ...payload })
const item = (id: string) => repo.read().equipment.find((e) => e.id === id)!
const loan = (id: string) => repo.read().loans.find((l) => l.id === id)!
const notices = (who: string) => repo.read().notifications.filter((n) => n.recipientId === who && n.kind === 'laboratory')

describe('who reaches the Lab Equipment pages', () => {
  it('gives the staff the management page and borrowers the borrowing page, and alumni neither', async () => {
    const staff = await login(staffId)
    expect((await staff.get('/api/pages/P56')).status).toBe(200)
    expect((await staff.get('/api/pages/P57')).status).toBe(403)
    for (const who of ['QCU-STU-IT-A', 'QCU-PROF-IT', 'QCU-CHAIR-IT']) {
      const agent = await login(who)
      expect([who, (await agent.get('/api/pages/P57')).status, (await agent.get('/api/pages/P56')).status]).toEqual([who, 200, 403])
    }
    const alumnus = repo.read().users.find((u) => u.id === 'QCU-ALUMNI-IT')!
    expect(alumnus.roles).toEqual(['alumni'])
    await expect(labPage(repo, alumnus, 'P57')).rejects.toMatchObject({ status: 403 })
    expect((await login('QCU-ALUMNI-IT')).get).toBeDefined() // the demo alumni account signs in with the seed password
  })

  it('shows the staff the whole picture', async () => {
    const data = (await (await login(staffId)).get('/api/pages/P56')).body.data
    expect(data.stats).toMatchObject({ items: 10, borrowed: 2, waiting: 1, inRepair: 1 })
    expect(data.requests.map((l: { id: string }) => l.id)).toEqual(['LOAN-0104'])
    expect(data.toHandOver.map((l: { id: string }) => l.id)).toEqual(['LOAN-0103'])
    expect(data.borrowed.map((l: { id: string }) => l.id)).toEqual(['LOAN-0101', 'LOAN-0102'])
    expect(data.borrowed[0].borrower.name).toBe('Demo Student Foxtrot')
    expect(data.equipment.find((e: { id: string }) => e.id === 'EQ-0108').repairs[0]).toMatchObject({ status: 'open', reportedBy: 'Demo Laboratory Staff' })
  })

  it('shows borrowers what they can borrow and when it is taken, but not by whom', async () => {
    const data = (await (await login('QCU-STU-CS')).get('/api/pages/P57')).body.data
    const ids = data.equipment.map((e: { id: string }) => e.id)
    expect(ids).not.toContain('EQ-0110') // stays in the laboratory
    expect(ids).not.toContain('EQ-0111') // retired
    expect(data.equipment.find((e: { id: string }) => e.id === 'EQ-0104').booked).toEqual([{ from: '2026-12-10', due: '2026-12-15', status: 'approved', overdue: false }])
    expect(JSON.stringify(data.equipment)).not.toMatch(/borrower|repairs/)
    expect(data.loans.map((l: { id: string }) => l.id)).toEqual(['LOAN-0103'])
    expect(data.rules).toMatchObject({ maxDays: 14, maxOpenLoans: 3 })
  })
})

describe('a loan from request to return', () => {
  it('goes requested, approved (reserved), handed over (borrowed), returned (available), telling each side', async () => {
    const student = await login('QCU-STU-IT-B')
    const staff = await login(staffId)
    const requested = await borrow(student, {})
    expect(requested.status, JSON.stringify(requested.body)).toBe(200)
    const id = requested.body.record.id as string
    expect(notices(staffId).at(-1)).toMatchObject({ title: 'New borrow request', pageId: 'P56' })
    expect((await act(staff, 'P56', 'approveLoan', id)).status).toBe(200)
    expect(item('EQ-0102').status).toBe('reserved')
    expect(notices('QCU-STU-IT-B').at(-1)).toMatchObject({ title: 'Borrow request approved', pageId: 'P57', recordId: id })
    expect((await act(staff, 'P56', 'handOverLoan', id)).status).toBe(200)
    expect(item('EQ-0102').status).toBe('borrowed')
    expect((await act(staff, 'P56', 'returnLoan', id, { condition: 'Good' })).status).toBe(200)
    expect(item('EQ-0102').status).toBe('available')
    expect(loan(id).history.map((h) => h.action)).toEqual(['Requested', 'Approved', 'Handed over', 'Returned'])
    expect(repo.read().audit.filter((a) => a.module === 'laboratory').map((a) => a.action)).toEqual(['Equipment loan requested', 'Equipment loan approved', 'Equipment handed over', 'Equipment returned'])
  })

  it('keeps borrowers to the staff actions they are not allowed, and the staff to theirs', async () => {
    const student = await login('QCU-STU-IT-B')
    expect((await act(student, 'P57', 'approveLoan', 'LOAN-0104')).status).toBe(403)
    expect((await act(student, 'P56', 'approveLoan', 'LOAN-0104')).status).toBe(403)
    expect((await act(await login(staffId), 'P57', 'requestLoan', undefined, {})).status).toBe(403)
  })

  it('lets a borrower cancel an approved request, which frees the item', async () => {
    const student = await login('QCU-STU-CS')
    expect((await act(student, 'P57', 'cancelLoan', 'LOAN-0103')).status).toBe(200)
    expect(item('EQ-0104').status).toBe('available')
    expect((await act(student, 'P57', 'cancelLoan', 'LOAN-0101')).status).toBe(404) // someone else's loan
  })

  it('tells the borrower why a request was rejected', async () => {
    const staff = await login(staffId)
    expect((await act(staff, 'P56', 'rejectLoan', 'LOAN-0104', {})).status).toBe(400)
    expect((await act(staff, 'P56', 'rejectLoan', 'LOAN-0104', { reason: 'The kit is needed for a class that week.' })).status).toBe(200)
    expect(notices('QCU-STU-IT-B').at(-1)!.body).toContain('needed for a class')
  })
})

describe('what a request must respect', () => {
  it('refuses past dates, a return before the borrow date, and more than 14 days', async () => {
    const student = await login('QCU-STU-IT-B')
    const field = async (payload: object) => ((await borrow(student, payload)).body.fields as { path: string; message: string }[])?.map((f) => `${f.path}: ${f.message}`)
    expect(await field({ from: '2026-10-20' })).toEqual(['from: Choose today or a later date.'])
    expect(await field({ due: '2026-10-21' })).toEqual(['due: The return date is on or after the borrow date.'])
    expect(await field({ due: addDays('2026-10-22', 14) })).toEqual(['due: Borrow for at most 14 days.'])
    expect((await borrow(student, { due: addDays('2026-10-22', 13) })).status).toBe(200)
    expect(await field({ from: '2026-02-30', due: '2026-03-01' })).toEqual(['from: Choose a real date.'])
  })

  it('refuses items under repair, kept in the laboratory, or retired', async () => {
    const student = await login('QCU-STU-IT-B')
    expect((await borrow(student, { equipmentId: 'EQ-0108' })).body.error).toMatch(/being repaired/)
    expect((await borrow(student, { equipmentId: 'EQ-0110' })).status).toBe(404)
    expect((await borrow(student, { equipmentId: 'EQ-0111' })).status).toBe(404)
  })

  it('refuses dates an approved loan already holds, a second request for the same item, and more than 3 open', async () => {
    const student = await login('QCU-STU-IT-B')
    expect((await borrow(student, { equipmentId: 'EQ-0104', from: '2026-12-12', due: '2026-12-13' })).body.error).toBe('This item is taken from 2026-12-10 to 2026-12-15. Choose other dates.')
    expect((await borrow(student, { equipmentId: 'EQ-0104', from: '2026-12-16', due: '2026-12-17' })).status).toBe(200)
    expect((await borrow(student, { equipmentId: 'EQ-0105' })).body.error).toBe('You already have a request or loan for this item.') // LOAN-0104
    expect((await borrow(student, { equipmentId: 'EQ-0107' })).status).toBe(200)
    expect((await borrow(student, { equipmentId: 'EQ-0109' })).body.error).toBe('You can have at most 3 requests and loans at a time.')
  })

  it('lets the staff approve only one of two overlapping requests', async () => {
    const a = await login('QCU-STU-IT-B'); const b = await login('QCU-STU-CS'); const staff = await login(staffId)
    const first = (await borrow(a, { equipmentId: 'EQ-0109' })).body.record.id
    const second = (await borrow(b, { equipmentId: 'EQ-0109', from: '2026-10-23', due: '2026-10-25' })).body.record.id
    expect((await act(staff, 'P56', 'approveLoan', first)).status).toBe(200)
    expect((await act(staff, 'P56', 'approveLoan', second)).body.error).toBe('This item is already taken from 2026-10-22 to 2026-10-24 (Demo Student Golf).')
  })
})

describe('damage and repairs', () => {
  it('opens a repair when an item comes back damaged, and makes it available again once fixed', async () => {
    const staff = await login(staffId)
    const res = await act(staff, 'P56', 'returnLoan', 'LOAN-0101', { condition: 'Damaged', note: 'Lens cracked.' })
    expect(res.body.message).toBe('Returned damaged. A repair was opened for it.')
    const repair = item('EQ-0101').repairs.at(-1)!
    expect([item('EQ-0101').status, repair.loanId, repair.description]).toEqual(['repair', 'LOAN-0101', 'Lens cracked.'])
    expect((await act(staff, 'P56', 'resolveRepair', 'EQ-0101', { repairId: repair.id, outcome: 'fixed', resolution: 'Lens replaced.' })).status).toBe(200)
    expect([item('EQ-0101').status, item('EQ-0101').condition]).toEqual(['available', 'Good'])
    expect((await act(staff, 'P56', 'resolveRepair', 'EQ-0101', { repairId: repair.id, outcome: 'fixed', resolution: 'Again.' })).status).toBe(409)
  })

  it('retires a written-off item', async () => {
    const staff = await login(staffId)
    expect((await act(staff, 'P56', 'resolveRepair', 'EQ-0108', { repairId: 'REPAIR-0101', outcome: 'writtenOff', resolution: 'Not worth fixing.' })).status).toBe(200)
    expect(item('EQ-0108').status).toBe('retired')
  })

  it('records damage on an item in the laboratory, telling those who reserved it, but not on one out on loan', async () => {
    const staff = await login(staffId)
    expect((await act(staff, 'P56', 'reportDamage', 'EQ-0101', { description: 'Fan noise.' })).body.error).toMatch(/out on loan/)
    expect((await act(staff, 'P56', 'reportDamage', 'EQ-0104', { description: 'Screen flickers.' })).status).toBe(200)
    expect(item('EQ-0104').status).toBe('repair')
    expect(notices('QCU-STU-CS').at(-1)!.title).toBe('Reserved item under repair')
    expect((await act(staff, 'P56', 'handOverLoan', 'LOAN-0103')).body.error).toMatch(/being repaired/)
  })
})

describe('the equipment list', () => {
  it('adds items with a unique tag, and editing keeps the status and condition', async () => {
    const staff = await login(staffId)
    const added = await act(staff, 'P56', 'saveEquipment', undefined, { tag: 'CCS-MIC-01', name: 'USB microphone', category: 'Peripheral', location: 'Computer Laboratory 1' })
    expect(added.status).toBe(200)
    expect(added.body.record).toMatchObject({ status: 'available', condition: 'Good', borrowable: true })
    expect((await act(staff, 'P56', 'saveEquipment', undefined, { tag: 'ccs-mic-01', name: 'Another', category: 'Peripheral', location: 'Lab 1' })).body.fields).toEqual([{ path: 'tag', message: 'Another item has this property tag.' }])
    expect((await act(staff, 'P56', 'saveEquipment', 'EQ-0108', { tag: 'CCS-NET-02', name: 'Crimping tool set', category: 'Tool', location: 'Networking Laboratory', condition: 'Good' })).status).toBe(200)
    expect([item('EQ-0108').category, item('EQ-0108').status, item('EQ-0108').condition]).toEqual(['Tool', 'repair', 'Damaged'])
  })

  it('retires an item only when no loan holds it', async () => {
    const staff = await login(staffId)
    expect((await act(staff, 'P56', 'retireEquipment', 'EQ-0104', { reason: 'Too old.' })).body.error).toMatch(/reserved or out on loan/)
    expect((await act(staff, 'P56', 'retireEquipment', 'EQ-0109', { reason: 'Too old.' })).status).toBe(200)
    expect(item('EQ-0109').status).toBe('retired')
  })
})

describe('the daily reminders', () => {
  // 23:00 UTC is 07:00 the next campus day, when the rule runs.
  const at = (campusDay: string) => new Date(`${addDays(campusDay, -1)}T23:00:00.000Z`)

  it('reminds the day before, on the day, and every day overdue, once a day, with one staff summary', async () => {
    expect(campusDate(at('2026-12-10'))).toBe('2026-12-10')
    // Only the laboratory staff get the summary, not the CCS office personnel who are also Staff (9 December 2026).
    const office = repo.read().users.filter((u) => u.active && u.roles.includes('staff') && u.office !== labOffice)
    expect(office.length).toBeGreaterThan(0)
    const staff = 1
    expect(await sendLabReminders(repo, at('2026-12-10'))).toBe(2 + staff) // LOAN-0102 due tomorrow, LOAN-0101 overdue, the summaries
    expect(notices('QCU-PROF-IT').map((n) => n.title)).toEqual(['Equipment due tomorrow'])
    expect(notices('QCU-STU-IT-A').at(-1)).toMatchObject({ title: 'Equipment overdue', priority: 'urgent' })
    expect(notices(staffId).map((n) => n.title)).toEqual(['Overdue equipment'])
    for (const person of office) expect([person.id, notices(person.id)]).toEqual([person.id, []])
    expect(await sendLabReminders(repo, new Date(at('2026-12-10').getTime() + 3_600_000))).toBe(0) // a rerun the same day
    expect(await sendLabReminders(repo, at('2026-12-11'))).toBe(2 + staff)
    expect(notices('QCU-PROF-IT').map((n) => n.title)).toEqual(['Equipment due tomorrow', 'Equipment due today'])
  })

  it('stays silent when nothing is due soon', async () => {
    expect(await sendLabReminders(repo, at('2026-10-21'))).toBe(0)
  })

  it('does not remind about returned or waiting loans', async () => {
    await sendLabReminders(repo, at('2026-12-20'))
    expect(notices('QCU-STU-CS')).toEqual([]) // LOAN-0103 approved, not handed over
    expect(notices('QCU-STU-IT-B')).toEqual([]) // LOAN-0104 waiting
  })
})

describe('the demo alumni account', () => {
  it('is a single-role BSIT graduate that reaches its own account and the Capstone Archive', async () => {
    const agent = await login('QCU-ALUMNI-IT')
    const session = (await agent.get('/api/session')).body
    expect(session.user).toMatchObject({ name: 'Demo Alumnus Juliet', roles: ['alumni'], program: 'BSIT' })
    expect(session.allowedPages).toContain('P55')
    for (const page of ['P05', 'P11', 'P13', 'P56', 'P57']) expect([page, session.allowedPages.includes(page)]).toEqual([page, false])
    expect(session.allowedPages).toContain('P04') // the Feed, for alumni announcements (9 December 2026)
    const restricted = newUser('X', 'X', ['alumni'], {}) as User
    expect(restricted.roles).toEqual(['alumni'])
  })
})
