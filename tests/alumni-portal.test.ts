// The alumni portal (Phase 4, 9 December 2026): the alumni directory (P58), the tracer survey (P59), and marking
// graduates (P60), which turns student accounts into alumni accounts in the auth store.
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { applyAccounts } from '../src/accounts.js'
import { createApp } from '../src/app.js'
import { createMemoryRepository, seed } from '../src/store.js'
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
const juliet = 'QCU-ALUMNI-IT' // BSIT 2025, listed, shares email
const kilo = 'QCU-ALUMNI-CS' // BSCS 2024, listed, answered TRACER-0101
const lima = 'QCU-ALUMNI-IS' // BSIS 2025, not listed
const act = (agent: Agent, page: string, action: string, payload: object = {}, recordId?: string, reason?: string) =>
  agent.post(`/api/pages/${page}/actions`).send({ action, payload, ...(recordId ? { recordId } : {}), ...(reason ? { reason } : {}) })
const ids = (list: { id: string }[]) => list.map((entry) => entry.id)
const fields = (response: { body: { fields?: { path: string; message: string }[] } }) => Object.fromEntries((response.body.fields ?? []).map((f) => [f.path, f.message]))
const answers = { employment: 'Employed full-time', firstJob: 'Less than 3 months', related: 'Yes, closely', sector: 'Private company', jobTitle: 'Junior web developer' }

describe('who reaches the alumni pages', () => {
  it('opens the directory to alumni and the faculty, the survey to alumni and its managers, and graduates to the Dean and the Secretary', async () => {
    const pages = async (who: string) => { const agent = await login(who); return Promise.all(['P58', 'P59', 'P60'].map(async (page) => (await agent.get(`/api/pages/${page}`)).status)) }
    expect(await pages(juliet)).toEqual([200, 200, 403])
    expect(await pages(dean)).toEqual([200, 200, 200])
    expect(await pages(secretary)).toEqual([200, 200, 200])
    expect(await pages('QCU-PROF-IT')).toEqual([200, 403, 403])
    expect(await pages('QCU-CHAIR-IT')).toEqual([200, 403, 200])
    expect(await pages('QCU-STU-IT-A')).toEqual([403, 403, 403])
    expect(await pages('CCS-LAB-STAFF')).toEqual([403, 403, 403])
  })
})

describe('the alumni directory', () => {
  it('lists only alumni who chose to be listed, and shows an email only when they share it', async () => {
    const page = (await (await login('QCU-PROF-IT')).get('/api/pages/P58')).body.data
    expect(ids(page.alumni).sort()).toEqual([kilo, juliet].sort())
    expect(page.alumni.find((a: { id: string }) => a.id === juliet).email).toMatch(/@/)
    expect(page.alumni.find((a: { id: string }) => a.id === kilo).email).toBeUndefined()
    expect(page.profile).toBeUndefined() // only alumni get their own profile
  })

  it('filters by program, batch and words', async () => {
    const agent = await login(juliet)
    expect(ids((await agent.get('/api/pages/P58?program=BSCS')).body.data.alumni)).toEqual([kilo])
    expect(ids((await agent.get('/api/pages/P58?year=2025')).body.data.alumni)).toEqual([juliet])
    expect(ids((await agent.get('/api/pages/P58?q=web%20dev')).body.data.alumni)).toEqual([juliet])
  })

  it('lets an alumnus edit their profile and leave the directory, and nobody else edit one', async () => {
    const agent = await login(juliet)
    expect((await agent.get('/api/pages/P58')).body.data.profile).toMatchObject({ id: juliet, batch: 2025, listed: true })
    const saved = await act(agent, 'P58', 'saveAlumniProfile', { employment: 'Self-employed or freelance', jobTitle: '', field: 'Mobile apps', listed: false, shareEmail: false })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    const profile = repo.read().alumniProfiles.find((p) => p.id === juliet)!
    expect(profile).toMatchObject({ employment: 'Self-employed or freelance', field: 'Mobile apps', listed: false })
    expect(profile.jobTitle).toBeUndefined() // a cleared field is removed
    expect(ids((await (await login(kilo)).get('/api/pages/P58')).body.data.alumni)).toEqual([kilo])
    expect((await act(agent, 'P58', 'saveAlumniProfile', { employment: 'Rich', listed: true, shareEmail: false })).status).toBe(400)
    expect((await act(await login('QCU-PROF-IT'), 'P58', 'saveAlumniProfile', { listed: true, shareEmail: true })).status).toBe(403)
  })
})

describe('the tracer survey for alumni', () => {
  it('shows an open round to the batches it is for, and takes and updates answers', async () => {
    const agent = await login(juliet)
    const page = (await agent.get('/api/pages/P59')).body.data
    expect(page.rounds).toEqual([expect.objectContaining({ id: 'TRACER-0101', answerable: true, answers: null })])
    const first = await act(agent, 'P59', 'answerTracer', { roundId: 'TRACER-0101', answers })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect((await act(agent, 'P59', 'answerTracer', { roundId: 'TRACER-0101', answers: { ...answers, related: 'Somewhat' } })).status).toBe(200)
    const mine = repo.read().tracerResponses.filter((r) => r.alumnusId === juliet)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ program: 'BSIT', batch: 2025, answers: { related: 'Somewhat' } })
  })

  it('refuses a missing required answer, an answer not in the choices, and a question not in the survey', async () => {
    const agent = await login(juliet)
    const send = (a: object) => act(agent, 'P59', 'answerTracer', { roundId: 'TRACER-0101', answers: a })
    const { employment: _, ...noEmployment } = answers
    expect(fields(await send(noEmployment))).toMatchObject({ 'answers.employment': 'Answer this question.' })
    expect(fields(await send({ ...answers, sector: 'The moon' }))).toMatchObject({ 'answers.sector': 'Choose one of the answers.' })
    expect((await send({ ...answers, salary: '1000000' })).status).toBe(400)
    expect(repo.read().tracerResponses.filter((r) => r.alumnusId === juliet)).toEqual([])
  })

  it('keeps alumni of other batches out, and refuses answers once the round is closed or past its date', async () => {
    // A committed change replaces the stored objects, so look the round up again before each edit.
    const round = () => repo.read().tracerRounds.find((r) => r.id === 'TRACER-0101')!
    const answer = async () => (await act(await login(juliet), 'P59', 'answerTracer', { roundId: 'TRACER-0101', answers })).status
    round().batches = [2024]
    expect(await answer()).toBe(404)
    Object.assign(round(), { batches: [2024, 2025], closesOn: '2026-10-20' }) // the test clock is 21 October 2026
    expect(await answer()).toBe(409)
    expect((await (await login(juliet)).get('/api/pages/P59')).body.data.rounds).toEqual([]) // not answered, not answerable
    Object.assign(round(), { closesOn: '2027-01-31', status: 'closed' })
    expect(await answer()).toBe(409)
  })
})

describe('tracer rounds for the Dean and the Secretary', () => {
  it('shows results as counts by question, filtered by program and batch, with no names', async () => {
    await act(await login(juliet), 'P59', 'answerTracer', { roundId: 'TRACER-0101', answers })
    const agent = await login(dean)
    const record = (await agent.get('/api/pages/P59?id=TRACER-0101')).body.data.record
    expect(record).toMatchObject({ responses: 2, eligible: 3 })
    const employment = record.results.questions.find((q: { id: string }) => q.id === 'employment')
    expect(employment.counts).toEqual(expect.arrayContaining([{ option: 'Employed full-time', count: 1 }, { option: 'Taking further studies', count: 1 }]))
    expect(JSON.stringify(record.results)).not.toMatch(/Juliet|Kilo|QCU-ALUMNI/)
    const bsit = (await agent.get('/api/pages/P59?id=TRACER-0101&program=BSIT')).body.data.record.results
    expect(bsit.responded).toBe(1)
    expect(bsit.questions.find((q: { id: string }) => q.id === 'jobTitle').answers).toEqual(['Junior web developer'])
    expect((await agent.get('/api/pages/P59?id=TRACER-0101&year=2024')).body.data.record.results.responded).toBe(1)
  })

  it('creates a draft with the standard questions, opens it with a notice to its batches, and closes it', async () => {
    const agent = await login(secretary)
    const created = await act(agent, 'P59', 'saveTracerRound', { title: 'Tracer study for 2025', batches: [2025], closesOn: '2026-12-31' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = created.body.record.id as string
    expect(created.body.record).toMatchObject({ status: 'draft', questions: expect.arrayContaining([expect.objectContaining({ id: 'employment' })]) })
    expect((await (await login(juliet)).get('/api/pages/P59')).body.data.rounds.map((r: { id: string }) => r.id)).not.toContain(id) // drafts stay hidden
    const before = repo.read().notifications.length
    expect((await act(agent, 'P59', 'openTracerRound', {}, id)).status).toBe(200)
    expect(repo.read().notifications.slice(before).map((n) => n.recipientId).sort()).toEqual([juliet, lima].sort()) // batch 2025
    expect((await act(agent, 'P59', 'saveTracerRound', { title: 'Tracer study 2025', batches: [2025], closesOn: '2027-01-15' }, id)).status).toBe(200)
    expect((await act(agent, 'P59', 'saveTracerRound', { title: 'Tracer study 2025', batches: [2024, 2025], closesOn: '2027-01-15' }, id)).status).toBe(409)
    expect((await act(agent, 'P59', 'deleteTracerRound', {}, id)).status).toBe(409)
    expect((await act(agent, 'P59', 'closeTracerRound', {}, id)).status).toBe(200)
    expect((await act(agent, 'P59', 'openTracerRound', {}, id)).status).toBe(409)
  })

  it('checks the questions of a round, and deletes only drafts', async () => {
    const agent = await login(dean)
    const save = (questions: object[]) => act(agent, 'P59', 'saveTracerRound', { title: 'Custom round', batches: [2025], closesOn: '2026-12-31', questions })
    expect(fields(await save([{ id: 'work', label: 'Are you working?', kind: 'choice', options: ['Yes'] }]))).toMatchObject({ 'questions.0.options': 'Give at least two choices.' })
    expect(fields(await save([{ id: 'a', label: 'First?', kind: 'text' }, { id: 'a', label: 'Second?', kind: 'text' }]))).toMatchObject({ 'questions.1.id': 'Each question needs its own key.' })
    const ok = await save([{ id: 'work', label: 'Are you working?', kind: 'choice', options: ['Yes', 'No'], required: true }])
    expect(ok.status).toBe(200)
    expect((await act(agent, 'P59', 'deleteTracerRound', {}, ok.body.record.id)).status).toBe(200)
    expect(repo.read().tracerRounds.map((r) => r.id)).toEqual(['TRACER-0101'])
    expect((await act(await login(juliet), 'P59', 'saveTracerRound', { title: 'Mine', batches: [2025], closesOn: '2026-12-31' })).status).toBe(403)
  })
})

describe('marking graduates', () => {
  it('turns students into alumni accounts that keep their sign-in, and undoes a mistaken mark', async () => {
    const student = 'QCU-STU-IT-A'
    const spacesBefore = repo.read().spaces.filter((s) => s.studentIds.includes(student)).map((s) => s.id)
    expect(spacesBefore.length).toBeGreaterThan(0)
    const agent = await login(dean)
    const marked = await act(agent, 'P60', 'markGraduates', { studentIds: [student], batch: 2026, graduatedOn: '2026-10-20' })
    expect(marked.status, JSON.stringify(marked.body)).toBe(200)
    expect(marked.body.changes).toBeUndefined() // the account changes stay on the server
    const graduate = await login(student) // same password
    const session = (await graduate.get('/api/session')).body
    expect(session.user.roles).toEqual(['alumni'])
    expect(session.user.section).toBeUndefined()
    expect(session.allowedPages).toEqual(expect.arrayContaining(['P03', 'P58', 'P59']))
    expect(session.allowedPages).not.toContain('P13')
    expect(repo.read().spaces.filter((s) => s.studentIds.includes(student))).toEqual([])
    expect(repo.read().alumniProfiles.find((p) => p.id === student)).toMatchObject({ batch: 2026, program: 'BSIT', listed: false, former: { section: 'A', year: 3 } })
    expect(repo.read().notifications.filter((n) => n.recipientId === student && n.kind === 'alumni')).toHaveLength(1)
    expect((await graduate.get('/api/pages/P58')).body.data.profile).toMatchObject({ id: student, batch: 2026 })

    expect((await act(agent, 'P60', 'restoreStudent', {}, student)).status).toBe(400) // needs a reason
    expect((await act(agent, 'P60', 'restoreStudent', {}, student, 'Marked by mistake')).status).toBe(200)
    const back = (await (await login(student)).get('/api/session')).body.user
    expect(back).toMatchObject({ roles: ['student'], section: 'A', year: 3 })
    expect(repo.read().spaces.filter((s) => s.studentIds.includes(student)).map((s) => s.id).sort()).toEqual(spacesBefore.sort())
    expect(repo.read().alumniProfiles.find((p) => p.id === student)).toBeUndefined()
  })

  it('refuses non-students, organization representatives and future dates, and nobody but the Dean and the Secretary marks', async () => {
    const agent = await login(secretary)
    const mark = (studentIds: string[], graduatedOn = '2026-10-20') => act(agent, 'P60', 'markGraduates', { studentIds, batch: 2026, graduatedOn })
    expect((await mark(['QCU-PROF-IT'])).status).toBe(409)
    expect((await mark([juliet])).status).toBe(409) // already an alumnus
    // No seeded student represents an organization, so one does here.
    repo.read().users.find((u) => u.id === 'QCU-STU-CS')!.roles = ['student', 'organization']
    expect((await mark(['QCU-STU-IT-B', 'QCU-STU-CS'])).body.error).toMatch(/represents a student organization/)
    expect(repo.read().users.find((u) => u.id === 'QCU-STU-IT-B')!.roles).toEqual(['student']) // all or nothing
    expect(fields(await mark(['QCU-STU-IT-B'], '2026-10-22'))).toMatchObject({ graduatedOn: 'Choose today or an earlier date.' })
    expect((await act(await login('QCU-PROF-IT'), 'P60', 'markGraduates', { studentIds: ['QCU-STU-IT-B'], batch: 2026, graduatedOn: '2026-10-20' })).status).toBe(403)
  })

  it('takes a graduate out of class spaces on an instance that loads the stored account', () => {
    // Another Lambda instance starts from the seed, where the student is still in their section's spaces.
    const db = seed(false)
    const student = db.users.find((u) => u.id === 'QCU-STU-IT-A')!
    expect(db.spaces.some((s) => s.studentIds.includes(student.id))).toBe(true)
    applyAccounts(db, [{ ...structuredClone(student), roles: ['alumni'], spaceIds: [], section: undefined, year: undefined }])
    expect(db.spaces.filter((s) => s.studentIds.includes(student.id))).toEqual([])
  })

  it('lets a Program Chair mark and undo graduates of their own program only', async () => {
    const chair = await login('QCU-CHAIR-IT')
    const page = (await chair.get('/api/pages/P60?program=BSCS')).body.data // the program filter cannot widen it
    expect(page.programs).toEqual(['BSIT'])
    expect(page.students.length).toBeGreaterThan(0)
    expect(page.students.every((s: { program: string }) => s.program === 'BSIT')).toBe(true)
    expect(ids(page.graduates)).toEqual([juliet])
    const mark = (studentIds: string[]) => act(chair, 'P60', 'markGraduates', { studentIds, batch: 2026, graduatedOn: '2026-10-20' })
    expect((await mark(['QCU-STU-IT-B', 'QCU-STU-CS'])).body.error).toBe('You mark graduates of BSIT only.')
    expect(repo.read().users.find((u) => u.id === 'QCU-STU-IT-B')!.roles).toEqual(['student'])
    expect((await mark(['QCU-STU-IT-B'])).status).toBe(200)
    expect((await act(chair, 'P60', 'restoreStudent', {}, kilo, 'Not ours')).status).toBe(404) // a BSCS graduate
    expect((await act(chair, 'P60', 'restoreStudent', {}, 'QCU-STU-IT-B', 'Marked too early')).status).toBe(200)
    expect((await (await login('QCU-CHAIR-IT')).get('/api/pages/P59')).status).toBe(403) // the survey stays with the Dean and the Secretary
  })

  it('lists students by program, year level and section, with the graduates already marked', async () => {
    const page = (await (await login(dean)).get('/api/pages/P60?program=BSIT&year=3&section=A')).body.data
    expect(page.students.length).toBeGreaterThan(0)
    expect(page.students.every((s: { program: string; year: number; section: string }) => s.program === 'BSIT' && s.year === 3 && s.section === 'A')).toBe(true)
    expect(ids(page.graduates)).toEqual(expect.arrayContaining([juliet, kilo, lima]))
  })
})
