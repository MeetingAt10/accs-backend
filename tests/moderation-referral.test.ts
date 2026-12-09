import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryRepository } from '../src/store.js'
import { secretarySession, seedPassword, setUpAuthStore } from './helpers.js'

let repo: ReturnType<typeof createMemoryRepository>
let app: ReturnType<typeof createApp>
beforeEach(() => {
  repo = createMemoryRepository()
  app = createApp(repo, { authStore: setUpAuthStore() })
  // Activating the secretary logs that its invite was not sent.
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const db = repo.read()
  const original = db.moderation.find((m) => m.id === 'MOD-0101')!
  // A second user report that nobody refers, and an automatic filter flag, which cannot be referred.
  db.moderation.push({ ...structuredClone(original), id: 'MOD-0102' }, { ...structuredClone(original), id: 'MOD-0103', source: 'Filter' })
})
afterEach(() => vi.restoreAllMocks())

async function login(id: string) {
  const agent = request.agent(app)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return agent
}
type Agent = Awaited<ReturnType<typeof login>>
const moderate = (agent: Agent, recordId: string, decision: string) =>
  agent.post('/api/pages/P50/actions').send({ action: 'moderate', recordId, reason: 'Needs the secretary', payload: { decision, notifyAuthor: false } })
const item = (id: string) => repo.read().moderation.find((m) => m.id === id)!

describe('moderation referrals go to the CCS Secretary (D-04)', () => {
  it('refuses a referral while no CCS Secretary account is active, and leaves the item pending', async () => {
    repo.read().users.find((u) => u.id === 'QCU-SECRETARY-MARICRIS-FERNANDEZ')!.active = false
    const admin = await login('ACCS-ADMIN')
    const response = await moderate(admin, 'MOD-0101', 'refer')
    expect(response.status).toBe(409)
    expect(response.body.error).toMatch(/CCS Secretary account is not active/)
    expect(item('MOD-0101').status).toBe('Pending')
    expect(item('MOD-0101').history).toHaveLength(0)
  })

  it('refers to the secretary, notifies them, and only the secretary can then decide', async () => {
    const secretary = await secretarySession(app)
    const admin = await login('ACCS-ADMIN')
    const before = repo.read().notifications.length

    const referred = await moderate(admin, 'MOD-0101', 'refer')
    expect(referred.status).toBe(200)
    expect(referred.body.record.status).toBe('Referred to the CCS Secretary')
    expect(repo.read().notifications.slice(before)).toEqual(['QCU-SECRETARY', 'QCU-SECRETARY-MARICRIS-FERNANDEZ'].map((recipientId) => expect.objectContaining({ recipientId, kind: 'moderation', pageId: 'P50', recordId: 'MOD-0101' })))

    // The moderator can no longer decide it or refer it again.
    expect((await moderate(admin, 'MOD-0101', 'remove')).status).toBe(409)
    expect((await moderate(admin, 'MOD-0101', 'refer')).status).toBe(409)
    expect((await moderate(secretary, 'MOD-0101', 'refer')).status).toBe(409)

    // The secretary dismisses the flag or sends it to the Dean (19 November 2026, OSAS until 8 December); the Dean decides it.
    expect((await moderate(secretary, 'MOD-0101', 'remove')).status).toBe(409)
    const sent = await moderate(secretary, 'MOD-0101', 'dean')
    expect(sent.status).toBe(200)
    expect(sent.body.record.status).toBe('Sent to the Dean')
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await dean.get('/api/pages/P50?id=MOD-0101')).body.data.decisions).toEqual(['keep', 'remove', 'warn'])
    const decided = await moderate(dean, 'MOD-0101', 'remove')
    expect(decided.status).toBe(200)
    expect(decided.body.record.status).toBe('Removed')
    expect(decided.body.record.history.map((h: { actorId: string; decision: string }) => [h.actorId, h.decision])).toEqual([['ACCS-ADMIN', 'refer'], ['QCU-SECRETARY', 'dean'], ['QCU-FAC-PAULA-DELACRUZ', 'remove']])
    const post = repo.read().posts.find((p) => p.id === item('MOD-0101').parentId)!
    expect(post.comments.find((c) => c.id === item('MOD-0101').itemId)!.body).toBe('This content was removed after review.')
    expect((await moderate(dean, 'MOD-0101', 'keep')).status).toBe(409)
    expect((await moderate(secretary, 'MOD-0101', 'dismiss')).status).toBe(409)
  })

  it('shows the secretary only referred items, before and after deciding them', async () => {
    const secretary = await secretarySession(app)
    const admin = await login('ACCS-ADMIN')
    expect((await secretary.get('/api/pages/P49')).body.data.moderation).toEqual([])
    expect((await moderate(admin, 'MOD-0101', 'refer')).status).toBe(200)

    const listed = (await secretary.get('/api/pages/P49')).body.data.moderation
    expect(listed.map((m: { id: string }) => m.id)).toEqual(['MOD-0101'])
    expect(JSON.stringify(listed)).not.toMatch(/authorId|reporterId/)
    expect((await secretary.get('/api/pages/P50?id=MOD-0101')).status).toBe(200)
    expect((await secretary.get('/api/pages/P50?id=MOD-0102')).status).toBe(404)

    expect((await secretary.get('/api/pages/P50?id=MOD-0101')).body.data.decisions).toEqual(['dismiss', 'dean'])
    expect((await moderate(secretary, 'MOD-0101', 'dismiss')).status).toBe(200)
    expect((await secretary.get('/api/pages/P49')).body.data.moderation.map((m: { id: string; status: string }) => [m.id, m.status])).toEqual([['MOD-0101', 'Dismissed']])
    // The Dean sees only what was sent to the Dean.
    expect((await (await login('QCU-FAC-PAULA-DELACRUZ')).get('/api/pages/P49')).body.data.moderation).toEqual([])
    // The moderator still sees everything.
    expect((await admin.get('/api/pages/P49')).body.data.moderation).toHaveLength(3)
  })

  it('does not let the secretary act on an item that was not referred', async () => {
    const secretary = await secretarySession(app)
    expect((await moderate(secretary, 'MOD-0102', 'remove')).status).toBe(404)
    expect(item('MOD-0102').status).toBe('Pending')
  })

  it('keeps automatic filter flags out of referrals', async () => {
    await secretarySession(app)
    const admin = await login('ACCS-ADMIN')
    expect((await moderate(admin, 'MOD-0103', 'refer')).status).toBe(403)
    expect(item('MOD-0103').status).toBe('Pending')
  })

  it('keeps other roles out of moderation, and the Dean out of items not sent to the Dean', async () => {
    for (const id of ['QCU-PROF-IT', 'QCU-CHAIR-IT', 'CCS-LAB-STAFF']) {
      const agent = await login(id)
      expect([id, (await agent.get('/api/pages/P49')).status]).toEqual([id, 403])
      expect([id, (await moderate(agent, 'MOD-0101', 'remove')).status]).toEqual([id, 403])
    }
    const dean = await login('QCU-FAC-PAULA-DELACRUZ')
    expect((await moderate(dean, 'MOD-0101', 'remove')).status).toBe(404)
    expect(item('MOD-0101').status).toBe('Pending')
  })

  it('gives the secretary the moderation notification category', async () => {
    const secretary = await secretarySession(app)
    expect((await secretary.get('/api/pages/P44')).body.data.categories).toContain('moderation')
  })
})

describe('telling the author what was decided (QA 17 November)', () => {
  const decide = (agent: Agent, decision: string) => agent.post('/api/pages/P50/actions').send({ action: 'moderate', recordId: 'MOD-0101', reason: 'Breaks the posting rules', payload: { decision, notifyAuthor: true } })
  const lastNotice = () => repo.read().notifications.at(-1)!

  it('links a kept post to the post itself and says nothing changes', async () => {
    const admin = await login('ACCS-ADMIN')
    expect((await decide(admin, 'keep')).status).toBe(200)
    const m = item('MOD-0101')
    expect(lastNotice()).toMatchObject({ recipientId: m.authorId, kind: 'moderation', pageId: 'P06', body: expect.stringMatching(/kept it\. Nothing changes\./) })
    expect(lastNotice().recordId).toBe(m.itemType === 'post' ? m.itemId : m.parentId)
  })

  it('says a removed item was removed, with the reason, instead of "Open this update" pointing back at Notifications', async () => {
    const admin = await login('ACCS-ADMIN')
    expect((await decide(admin, 'remove')).status).toBe(200)
    expect(lastNotice()).toMatchObject({ kind: 'moderation', pageId: 'P40', body: expect.stringMatching(/removed your .*Reason: Breaks the posting rules/) })
  })
})

describe('the secretary sends a referred flag to the Dean (19 November 2026; OSAS until 8 December)', () => {
  it('keeps the content hidden, tells the Dean, and leaves the moderator out', async () => {
    const secretary = await secretarySession(app)
    const admin = await login('ACCS-ADMIN')
    expect((await moderate(admin, 'MOD-0101', 'refer')).status).toBe(200)
    const before = repo.read().notifications.length
    expect((await moderate(secretary, 'MOD-0101', 'dean')).status).toBe(200)
    expect(repo.read().notifications.slice(before).filter((n) => n.recipientId === 'QCU-FAC-PAULA-DELACRUZ')).toEqual([expect.objectContaining({ kind: 'moderation', pageId: 'P50', recordId: 'MOD-0101' })])
    expect((await moderate(admin, 'MOD-0101', 'keep')).status).toBe(409)
    expect((await (await login('QCU-FAC-PAULA-DELACRUZ')).get('/api/pages/P49')).body.data.moderation.map((m: { id: string }) => m.id)).toEqual(['MOD-0101'])
  })

  it('does not let a moderator dismiss or send to the Dean directly', async () => {
    const admin = await login('ACCS-ADMIN')
    for (const decision of ['dismiss', 'dean']) expect((await moderate(admin, 'MOD-0102', decision)).status).toBe(409)
    expect((await admin.get('/api/pages/P50?id=MOD-0102')).body.data.decisions).toEqual(['keep', 'remove', 'warn', 'refer'])
  })
})
