import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryRepository } from '../src/store.js'
import { seedPassword, setUpAuthStore, reviewAll } from './helpers.js'

let repo: ReturnType<typeof createMemoryRepository>
let app: ReturnType<typeof createApp>
beforeEach(() => { repo = createMemoryRepository(); app = createApp(repo, { authStore: setUpAuthStore() }) })

async function login(id: string) {
  const agent = request.agent(app)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return agent
}

const member = 'QCU-STU-IT-A'
const noticesFor = (id: string, kind: string) => repo.read().notifications.filter((n) => n.recipientId === id && n.kind === kind)

/** The Computing Society announces to its members (QCU-ORG and QCU-STU-IT-A) and notifies them. */
async function announce(priority: 'general' | 'important' | 'urgent', title: string) {
  const organization = await login('QCU-ORG')
  const response = await organization.post('/api/pages/P05/actions').send({
    action: 'createPost',
    payload: {
      title, body: 'Details for members.', audience: 'organization:ORG-COMPUTING', kind: 'announcement', priority, notifyMembers: true,
      eventDate: '2027-01-15', eventTime: '13:00', eventPlace: 'IC 305', eventContact: 'Computing Society office',
    },
  })
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  return response.body.record.id as string
}

describe('urgent announcements', () => {
  it('reach a member who muted announcements, as high priority, while general and important ones stay muted', async () => {
    const student = await login(member)
    expect((await student.post('/api/pages/P44/actions').send({ action: 'saveNotificationPreferences', payload: { priorities: { announcement: 'muted' } } })).status).toBe(200)
    const before = noticesFor(member, 'announcement').length

    await announce('general', 'A general notice')
    await announce('important', 'An important notice')
    expect(noticesFor(member, 'announcement')).toHaveLength(before)

    const urgent = await announce('urgent', 'An urgent notice')
    const notices = noticesFor(member, 'announcement')
    expect(notices).toHaveLength(before + 1)
    expect(notices.at(-1)).toMatchObject({ recordId: urgent, priority: 'high' })
  })

  it('are high priority even for a member who set announcements to normal', async () => {
    const student = await login(member)
    expect((await student.post('/api/pages/P44/actions').send({ action: 'saveNotificationPreferences', payload: { priorities: { announcement: 'normal' } } })).status).toBe(200)
    await announce('general', 'A general notice')
    expect(noticesFor(member, 'announcement').at(-1)!.priority).toBe('normal')
    await announce('urgent', 'An urgent notice')
    expect(noticesFor(member, 'announcement').at(-1)!.priority).toBe('high')
  })

  // Changed 19 November 2026: an urgent announcement reaches its whole audience, ticked or not.
  it('reach the members even when the author did not tick Notify members', async () => {
    const organization = await login('QCU-ORG')
    const before = repo.read().notifications.length
    const response = await organization.post('/api/pages/P05/actions').send({
      action: 'createPost',
      payload: {
        title: 'Quiet urgent notice', body: 'Details.', audience: 'organization:ORG-COMPUTING', kind: 'announcement', priority: 'urgent',
        eventDate: '2027-01-15', eventTime: '13:00', eventPlace: 'IC 305', eventContact: 'Computing Society office',
      },
    })
    expect(response.status).toBe(200)
    const sent = repo.read().notifications.slice(before)
    expect(sent.map((n) => n.recipientId)).toContain('QCU-STU-IT-A')
    expect(sent.map((n) => n.recipientId)).not.toContain('QCU-ORG')
  })
})

describe('report updates are required', () => {
  it('lists report as required on the settings page and refuses to mute it, keeping the old preferences', async () => {
    const student = await login(member)
    const page = await student.get('/api/pages/P44')
    expect(page.body.data.requiredCategories).toEqual(['report', 'case', 'evaluation'])
    expect(page.body.data.categories).toContain('report')

    expect((await student.post('/api/pages/P44/actions').send({ action: 'saveNotificationPreferences', payload: { priorities: { announcement: 'muted' } } })).status).toBe(200)
    const refused = await student.post('/api/pages/P44/actions').send({ action: 'saveNotificationPreferences', payload: { priorities: { report: 'muted', announcement: 'high' } } })
    expect(refused.status).toBe(400)
    expect(refused.body.code).toBe('VALIDATION_ERROR')
    // Nothing from the refused request was saved.
    expect(repo.read().settings[member]!.priorities).toEqual({ announcement: 'muted' })
  })

  it('delivers report updates even when a mute was saved before reports became required', async () => {
    const student = await login(member)
    // A preference stored by the earlier version, which allowed muting reports.
    repo.read().settings[member] = { theme: 'system', density: 'comfortable', priorities: { report: 'muted' } }
    const before = noticesFor(member, 'report').length
    const professor = await login('QCU-PROF-IT')
    expect((await professor.post('/api/pages/P22/actions').send({ action: 'sendReportMessage', recordId: 'RPT-0241', payload: { body: 'An update for you.' } })).status).toBe(200)
    const notices = noticesFor(member, 'report')
    expect(notices).toHaveLength(before + 1)
    expect(notices.at(-1)!.priority).toBe('high')
    expect((await student.get('/api/pages/P20?id=RPT-0241')).status).toBe(200)
  })

  it('shows no required category to an account without report updates', async () => {
    const organization = await login('QCU-ORG')
    const page = await organization.get('/api/pages/P44')
    expect(page.body.data.categories).not.toContain('report')
    expect(page.body.data.requiredCategories).toEqual([])
  })
})

// Issue #42: Case and Evaluation updates cannot be muted either (baseline chapter 8).
describe('case and evaluation updates are required', () => {
  it('lists them as required and refuses to mute each one, saving nothing', async () => {
    const student = await login(member)
    expect((await student.get('/api/pages/P44')).body.data.requiredCategories).toEqual(['report', 'case', 'evaluation'])
    for (const [category, label] of [['case', 'Case updates'], ['evaluation', 'Evaluation updates']]) {
      const refused = await student.post('/api/pages/P44/actions').send({ action: 'saveNotificationPreferences', payload: { priorities: { [category]: 'muted', announcement: 'high' } } })
      expect([category, refused.status, refused.body.error]).toEqual([category, 400, `${label} cannot be muted.`])
    }
    expect(repo.read().settings[member]?.priorities ?? {}).toEqual({})
    // Other priorities for them are still allowed.
    expect((await student.post('/api/pages/P44/actions').send({ action: 'saveNotificationPreferences', payload: { priorities: { case: 'normal', evaluation: 'high' } } })).status).toBe(200)
  })

  it('lists only the required categories an account has', async () => {
    expect((await (await login('QCU-FAC-PAULA-DELACRUZ')).get('/api/pages/P44')).body.data.requiredCategories).toEqual(['report', 'case', 'evaluation'])
    // CCS Staff (the former Guidance account) handle no reports or cases, so nothing is required for them.
    expect((await (await login('CCS-LAB-STAFF')).get('/api/pages/P44')).body.data.requiredCategories).toEqual([])
  })

  it('delivers a case update even when a mute was saved earlier', async () => {
    repo.read().settings[member] = { theme: 'system', density: 'comfortable', priorities: { case: 'muted' } }
    const before = noticesFor(member, 'case').length
    const professor = await login('QCU-PROF-IT')
    const acted = await professor.post('/api/pages/P22/actions').send({ action: 'caseAction', recordId: 'RPT-0241', reason: 'Reviewed with the student', payload: { type: 'recordAction', update: 'The adviser reviewed your concern.' } })
    expect(acted.status, JSON.stringify(acted.body)).toBe(200)
    expect(noticesFor(member, 'case')).toHaveLength(before + 1)
  })

  it('delivers an evaluation update even when a mute was saved earlier', async () => {
    repo.read().settings[member] = { theme: 'system', density: 'comfortable', priorities: { evaluation: 'muted' } }
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    const before = noticesFor(member, 'evaluation').length
    reviewAll(repo, 'CYCLE-2026-2')
    const published = await dean.post('/api/pages/P31/actions').send({ action: 'cycleAction', recordId: 'CYCLE-2026-2', payload: { status: 'Published' } })
    expect(published.status, JSON.stringify(published.body)).toBe(200)
    expect(noticesFor(member, 'evaluation')).toHaveLength(before + 1)
  })
})
