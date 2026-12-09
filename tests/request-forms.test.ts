// Request Forms (Phase 5, 9 December 2026): filing a request (P61), the approvers' queue (P62) and form setup (P63).
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryRepository, sampleRequestTypes } from '../src/store.js'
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
const dean = 'QCU-FAC-PAULA-DELACRUZ'
const secretary = 'QCU-SECRETARY-MARICRIS-FERNANDEZ'
const act = (agent: Agent, page: string, action: string, payload: object = {}, recordId?: string, reason?: string) =>
  agent.post(`/api/pages/${page}/actions`).send({ action, payload, ...(recordId ? { recordId } : {}), ...(reason ? { reason } : {}) })
const ids = (list: { id: string }[]) => list.map((entry) => entry.id).sort()
const fields = (response: { body: { fields?: { path: string; message: string }[] } }) => Object.fromEntries((response.body.fields ?? []).map((f) => [f.path, f.message]))
const stored = (id: string) => repo.read().serviceRequests.find((r) => r.id === id)!
const backSubject = { subjectCode: 'IT 213', subjectTitle: 'Data Structures and Algorithms', term: '2nd semester', schoolYear: '2026-2027', reason: 'I need it before my 4th year subjects.' }
const notices = (to: string) => repo.read().notifications.filter((n) => n.recipientId === to && n.kind === 'request')

describe('who reaches the request pages', () => {
  it('opens Requests to filers, the queue to approvers, and form setup to the Dean and the Secretary', async () => {
    const pages = async (who: string) => { const agent = await login(who); return Promise.all(['P61', 'P62', 'P63'].map(async (page) => (await agent.get(`/api/pages/${page}`)).status)) }
    expect(await pages('QCU-STU-IT-A')).toEqual([200, 403, 403])
    expect(await pages('QCU-ALUMNI-IT')).toEqual([200, 403, 403])
    expect(await pages('QCU-ORG')).toEqual([200, 403, 403])
    expect(await pages('QCU-PROF-IT')).toEqual([403, 200, 403])
    expect(await pages('QCU-CHAIR-IT')).toEqual([403, 200, 403])
    expect(await pages(dean)).toEqual([403, 200, 200])
    expect(await pages(secretary)).toEqual([403, 200, 200])
    expect(await pages('CCS-LAB-STAFF')).toEqual([403, 403, 403])
  })

  it('shows each filer only the forms open to their role', async () => {
    const names = async (who: string) => ((await (await login(who)).get('/api/pages/P61')).body.data.types as { name: string }[]).map((t) => t.name)
    expect(await names('QCU-STU-IT-A')).toEqual(['Certification request', 'Completion of an incomplete grade', 'Leave of absence', 'Opening of a back subject', 'Shifting of program', 'Subject overload or underload'])
    expect(await names('QCU-ALUMNI-IT')).toEqual(['Certification request', 'Completion of an incomplete grade'])
    expect(await names('QCU-ORG')).toEqual(['Event permit'])
  })

  it('ships sample types that each end with the Dean or the Secretary, with their own keys', () => {
    for (const type of sampleRequestTypes()) {
      expect(type.sample).toBe(true)
      expect(type.steps.some((s) => s === 'dean' || s === 'secretary')).toBe(true)
      expect(new Set(type.fields.map((f) => f.key)).size).toBe(type.fields.length)
    }
  })
})

describe('filing a request', () => {
  it('checks the answers against the form', async () => {
    const student = await login('QCU-STU-IT-B')
    const file = (answers: object, typeId = 'REQTYPE-BACK-SUBJECT') => act(student, 'P61', 'submitRequest', { typeId, answers })
    expect(fields(await file({ ...backSubject, subjectCode: '' }))).toMatchObject({ 'answers.subjectCode': 'Answer this question.' })
    expect(fields(await file({ ...backSubject, term: 'Winter' }))).toMatchObject({ 'answers.term': 'Choose one of the choices.' })
    expect(fields(await file({ ...backSubject, favourite: 'IT' }))).toMatchObject({ 'answers.favourite': 'This is not a question on the form.' })
    expect(fields(await file({ ...backSubject, reason: 'x'.repeat(2001) }))).toMatchObject({ 'answers.reason': 'Use at most 2000 characters.' })
    expect(fields(await file({ loadType: 'Overload', units: 'many', subjects: 'IT 301', reason: 'To finish on time.' }, 'REQTYPE-LOAD'))).toMatchObject({ 'answers.units': 'Enter a number such as 3 or 2.5.' })
    expect(fields(await file({ ...backSubject, subjectCode: 5 }))).toMatchObject({ 'answers.subjectCode': 'Answer with text.' })
    const org = await login('QCU-ORG')
    const event = { eventTitle: 'Game night', eventDate: '2026-02-30', eventTime: '6:00 PM', venue: 'IC 305', participants: '30', details: 'Board games.' }
    // The organization's event permit REQ-0104 is back for revision, so its date is checked on resubmitting.
    expect(fields(await act(org, 'P61', 'resubmitRequest', { answers: event }, 'REQ-0104'))).toMatchObject({ 'answers.eventDate': 'Choose a real date.' })
    expect(repo.read().serviceRequests.filter((r) => r.filerId === 'QCU-STU-IT-B' && r.status !== 'completed')).toEqual([])
  })

  it('files a request, routes it to the adviser, and refuses a second open one of the same type', async () => {
    const student = await login('QCU-STU-IT-B')
    const response = await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: { ...backSubject, schoolYear: '  2026-2027 ' } })
    expect(response.status).toBe(200)
    const r = stored(response.body.record.id)
    expect(r).toMatchObject({ status: 'submitted', program: 'BSIT', typeName: 'Opening of a back subject', answers: { schoolYear: '2026-2027' } })
    expect(r.steps.map((s) => s.role)).toEqual(['adviser', 'chair', 'dean'])
    expect(response.body.record).toMatchObject({ waitingFor: 'Adviser', canWithdraw: true, canAct: false })
    expect(notices('QCU-PROF-OTHER').map((n) => n.recordId)).toEqual([r.id]) // QCU-STU-IT-B's adviser
    expect(notices('QCU-PROF-IT')).toEqual([])
    const again = await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject })
    expect([again.status, again.body.error]).toEqual([409, 'You already have an open opening of a back subject request. Follow that one, or withdraw it first.'])
  })

  it('refuses a form that is not for the filer, or closed', async () => {
    const student = await login('QCU-STU-IT-B')
    expect((await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-EVENT', answers: {} })).status).toBe(403)
    expect((await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-NOPE', answers: {} })).status).toBe(404)
    repo.read().requestTypes.find((t) => t.id === 'REQTYPE-BACK-SUBJECT')!.active = false
    const closed = await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject })
    expect([closed.status, closed.body.error]).toEqual([403, 'This form is closed for now.'])
    expect((await act(await login('QCU-PROF-IT'), 'P61', 'submitRequest', { typeId: 'REQTYPE-CERT', answers: {} })).status).toBe(403)
  })
})

describe('the approval steps', () => {
  it('goes adviser, Chair, Dean in order, and only the step holder decides; then the Secretary completes it', async () => {
    const student = await login('QCU-STU-IT-B')
    const id = (await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject })).body.record.id as string
    const approve = async (who: string, note?: string) => act(await login(who), 'P62', 'approveRequest', note ? { note } : {}, id)
    expect((await approve('QCU-PROF-IT')).status).toBe(404) // not this student's adviser
    expect((await approve('QCU-CHAIR-IT')).body.error).toBe('This request is waiting for someone else.')
    const first = await approve('QCU-PROF-OTHER', 'Fine by me.')
    expect([first.status, first.body.message]).toEqual([200, 'Approved. It goes to the Program Chair next.'])
    expect(stored(id)).toMatchObject({ status: 'underReview', steps: [{ role: 'adviser', status: 'approved', by: 'QCU-PROF-OTHER', note: 'Fine by me.' }, { status: 'waiting' }, { status: 'waiting' }] })
    expect((await approve('QCU-CHAIR-CS')).status).toBe(404) // another program
    expect((await approve('QCU-CHAIR-IT')).status).toBe(200)
    expect((await approve(dean)).body.message).toBe('Approved. Every step is done; the Dean or the Secretary completes it next.')
    expect(stored(id).status).toBe('approved')
    expect((await approve(dean)).status).toBe(409)
    expect((await act(await login('QCU-CHAIR-IT'), 'P62', 'completeRequest', {}, id)).status).toBe(403)
    const complete = await act(await login(secretary), 'P62', 'completeRequest', { note: 'Forwarded to the Registrar.' }, id)
    expect(complete.status).toBe(200)
    expect(stored(id).status).toBe('completed')
    expect((await act(await login(secretary), 'P62', 'completeRequest', {}, id)).status).toBe(409)
    const view = (await student.get(`/api/pages/P61?id=${id}`)).body.data.record
    const name = (who: string) => repo.read().users.find((u) => u.id === who)!.name
    expect(view.steps.map((s: { by: string }) => s.by)).toEqual([name('QCU-PROF-OTHER'), name('QCU-CHAIR-IT'), name(dean)])
    expect(view.history.map((h: { action: string }) => h.action)).toEqual(['Submitted', 'Approved as Adviser', 'Approved as Program Chair', 'Approved as Dean', 'Completed'])
    expect(notices('QCU-STU-IT-B').map((n) => n.title)).toEqual(['Opening of a back subject request moved on', 'Opening of a back subject request moved on', 'Opening of a back subject request approved', 'Opening of a back subject request completed'])
    expect(notices('QCU-CHAIR-IT').map((n) => n.recordId)).toEqual([id])
  })

  it('returns a request for revision with a reason, takes the revised answers, and can reject it', async () => {
    const org = await login('QCU-ORG')
    const sec = await login(secretary)
    // REQ-0104 is back with the organization; the Secretary cannot act on it until it is resubmitted.
    expect((await act(sec, 'P62', 'approveRequest', {}, 'REQ-0104')).body.error).toBe('This request is back with the filer for revision.')
    const answers = { ...stored('REQ-0104').answers, venue: 'CCS Function Hall' }
    expect(fields(await act(org, 'P61', 'resubmitRequest', { answers: { ...answers, participants: '-3' } }, 'REQ-0104'))).toMatchObject({ 'answers.participants': 'Enter a number such as 3 or 2.5.' })
    expect((await act(org, 'P61', 'resubmitRequest', { answers }, 'REQ-0104')).status).toBe(200)
    expect(stored('REQ-0104')).toMatchObject({ status: 'submitted', answers: { venue: 'CCS Function Hall' } })
    expect(fields(await act(sec, 'P62', 'returnRequest', {}, 'REQ-0104'))).toMatchObject({ reason: 'Write a reason.' })
    expect((await act(sec, 'P62', 'returnRequest', {}, 'REQ-0104', 'Add the time you need the hall.')).status).toBe(200)
    expect(stored('REQ-0104').status).toBe('needsRevision')
    expect(notices('QCU-ORG').at(-1)).toMatchObject({ title: 'Event permit request needs changes', body: 'Add the time you need the hall.' })
    expect((await act(org, 'P61', 'resubmitRequest', { answers }, 'REQ-0104')).status).toBe(200)
    expect((await act(sec, 'P62', 'approveRequest', {}, 'REQ-0104')).status).toBe(200)
    expect(stored('REQ-0104').status).toBe('underReview')
    expect((await act(org, 'P61', 'resubmitRequest', { answers }, 'REQ-0104')).status).toBe(409) // only while returned
    expect((await act(await login(dean), 'P62', 'rejectRequest', {}, 'REQ-0104', 'The date clashes with the exams.')).status).toBe(200)
    expect(stored('REQ-0104')).toMatchObject({ status: 'rejected' })
    expect((await act(org, 'P61', 'withdrawRequest', {}, 'REQ-0104')).status).toBe(409)
  })

  it('a resubmitted request keeps the steps already approved', async () => {
    const chair = await login('QCU-CHAIR-CS')
    expect((await act(chair, 'P62', 'returnRequest', {}, 'REQ-0102', 'Name the second subject too.')).status).toBe(200)
    const student = await login('QCU-STU-CS')
    expect((await act(student, 'P61', 'resubmitRequest', { answers: { ...stored('REQ-0102').answers, subjects: 'CS 205\nCS 210' } }, 'REQ-0102')).status).toBe(200)
    expect(stored('REQ-0102')).toMatchObject({ status: 'underReview', steps: [{ status: 'approved', by: 'QCU-PROF-CS' }, { role: 'chair', status: 'waiting' }, { status: 'waiting' }] })
  })

  it('lets the filer withdraw an open request, and nobody else', async () => {
    expect((await act(await login('QCU-STU-IT-B'), 'P61', 'withdrawRequest', {}, 'REQ-0101')).status).toBe(404)
    expect((await act(await login('QCU-STU-IT-A'), 'P61', 'withdrawRequest', {}, 'REQ-0101', 'Passed it in summer.')).status).toBe(200)
    expect(stored('REQ-0101').status).toBe('withdrawn')
    expect((await act(await login('QCU-PROF-IT'), 'P62', 'approveRequest', {}, 'REQ-0101')).body.error).toBe('This request is already decided.')
  })

  it('sends a step with nobody to hold it to the Dean', async () => {
    repo.read().users.find((u) => u.id === 'QCU-CHAIR-CS')!.active = false
    const queue = (await (await login(dean)).get('/api/pages/P62')).body.data
    expect(ids(queue.waiting)).toEqual(['REQ-0101', 'REQ-0102'].filter((id) => id !== 'REQ-0101'))
    expect(queue.waiting[0]).toMatchObject({ waitingFor: 'Program Chair', canAct: true })
    expect((await act(await login(dean), 'P62', 'approveRequest', {}, 'REQ-0102')).status).toBe(200)
  })
})

describe('the queue', () => {
  it('shows the Dean and the Secretary every request, a Chair their program, an adviser their advisees', async () => {
    const page = async (who: string, query = '') => (await (await login(who)).get(`/api/pages/P62${query}`)).body.data
    expect(ids((await page(dean)).requests)).toEqual(['REQ-0101', 'REQ-0102', 'REQ-0103', 'REQ-0104', 'REQ-0105'])
    const sec = await page(secretary)
    expect(ids(sec.requests)).toHaveLength(5)
    expect(sec.stats).toEqual({ open: 3, toComplete: 1 })
    expect(ids((await page('QCU-CHAIR-IT')).requests)).toEqual(['REQ-0101', 'REQ-0103', 'REQ-0105'])
    expect(ids((await page('QCU-CHAIR-CS')).waiting)).toEqual(['REQ-0102'])
    const adviser = await page('QCU-PROF-IT')
    expect([ids(adviser.requests), ids(adviser.waiting)]).toEqual([['REQ-0101'], ['REQ-0101']])
    expect(ids((await page('QCU-PROF-CS')).requests)).toEqual(['REQ-0102']) // acted on it
    expect((await (await login('QCU-CHAIR-IT')).get('/api/pages/P62?id=REQ-0102')).status).toBe(404)
    expect(ids((await page(dean, '?status=approved')).requests)).toEqual(['REQ-0103'])
    expect(ids((await page(dean, '?type=REQTYPE-EVENT')).requests)).toEqual(['REQ-0104'])
    expect(ids((await page(dean, '?q=alumnus juliet')).requests)).toEqual(['REQ-0103'])
  })

  it('shows a filer only their own requests', async () => {
    const agent = await login('QCU-STU-IT-A')
    expect(ids((await agent.get('/api/pages/P61')).body.data.requests)).toEqual(['REQ-0101'])
    expect((await agent.get('/api/pages/P61?id=REQ-0102')).status).toBe(404)
  })
})

describe('setting up request forms', () => {
  const form = { name: 'Thesis adviser change', description: 'Ask for a different capstone adviser.', filers: ['student'], steps: ['chair', 'dean'], fields: [{ key: 'current', label: 'Current adviser', kind: 'text' }, { key: 'why', label: 'Why change?', kind: 'longText' }] }

  it('checks the form', async () => {
    const sec = await login(secretary)
    const save = (changes: object) => act(sec, 'P63', 'saveRequestType', { ...form, ...changes })
    expect(fields(await save({ steps: ['adviser', 'chair'] }))).toMatchObject({ steps: 'Include the Dean or the CCS Secretary as an approver.' })
    expect(fields(await save({ steps: ['dean', 'dean'] }))).toMatchObject({ steps: 'Use each approver at most once.' })
    expect(fields(await save({ fields: [{ key: 'a', label: 'First', kind: 'text' }, { key: 'a', label: 'Second', kind: 'text' }] }))).toMatchObject({ 'fields.1.key': 'Each question needs its own key.' })
    expect(fields(await save({ fields: [{ key: 'pick', label: 'Pick', kind: 'choice', options: ['Only'] }] }))).toMatchObject({ 'fields.0.options': 'Give at least two choices.' })
    expect(fields(await save({ filers: [] }))).toMatchObject({ filers: 'Choose who can file it.' })
    expect((await save({ name: 'Event Permit' })).body.error).toBe('Another request type has this name.')
    expect((await act(await login('QCU-CHAIR-IT'), 'P63', 'saveRequestType', form)).status).toBe(403)
  })

  it('adds a closed type, opens it, and keeps filed requests on the form they were filed with', async () => {
    const sec = await login(secretary)
    const added = await act(sec, 'P63', 'saveRequestType', form)
    expect(added.status).toBe(200)
    const typeId = added.body.record.id as string
    expect(added.body.record).toMatchObject({ active: false, sample: false, stepLabels: ['Program Chair', 'Dean'] })
    const student = await login('QCU-STU-IT-A')
    const typesFor = async () => ((await student.get('/api/pages/P61')).body.data.types as { id: string }[]).map((t) => t.id)
    expect(await typesFor()).not.toContain(typeId)
    expect((await act(sec, 'P63', 'setRequestTypeActive', { active: true }, typeId)).status).toBe(200)
    expect(await typesFor()).toContain(typeId)
    const filed = await act(student, 'P61', 'submitRequest', { typeId, answers: { current: 'Prof. A', why: 'Schedule conflict.' } })
    expect(filed.status).toBe(200)
    expect(notices('QCU-CHAIR-IT').map((n) => n.recordId)).toEqual([filed.body.record.id])
    expect((await act(sec, 'P63', 'saveRequestType', { ...form, fields: [{ key: 'reason', label: 'Reason', kind: 'longText' }] }, typeId)).status).toBe(200)
    expect(stored(filed.body.record.id).fields.map((f) => f.key)).toEqual(['current', 'why'])
    expect((await act(sec, 'P63', 'deleteRequestType', {}, typeId)).status).toBe(409)
    expect((await act(sec, 'P63', 'setRequestTypeActive', { active: false }, typeId)).status).toBe(200)
    expect((await act(await login('QCU-CHAIR-IT'), 'P62', 'approveRequest', {}, filed.body.record.id)).status).toBe(200) // a filed request carries on
  })

  it('deletes a type nobody filed, and routes an organization with no adviser to the Dean', async () => {
    const sec = await login(secretary)
    const typeId = (await act(sec, 'P63', 'saveRequestType', { ...form, name: 'Room booking', filers: ['organization'], steps: ['adviser', 'secretary'] })).body.record.id as string
    await act(sec, 'P63', 'setRequestTypeActive', { active: true }, typeId)
    const filed = await act(await login('QCU-ORG'), 'P61', 'submitRequest', { typeId, answers: { current: 'None', why: 'A meeting room.' } })
    expect(filed.body.record).toMatchObject({ waitingFor: 'Adviser' })
    expect(stored(filed.body.record.id).program).toBeUndefined()
    expect(notices(dean).map((n) => n.recordId)).toEqual([filed.body.record.id])
    const unused = (await act(sec, 'P63', 'saveRequestType', { ...form, name: 'Unused form' })).body.record.id as string
    expect((await act(sec, 'P63', 'deleteRequestType', {}, unused)).status).toBe(200)
    expect(repo.read().requestTypes.some((t) => t.id === unused)).toBe(false)
  })
})
