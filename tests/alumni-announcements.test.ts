// Alumni announcements (9 December 2026). The alumni portal has its own announcements: the Dean and the CCS Secretary
// choose to announce to the college or to the alumni. Alumni read only alumni announcements; college people do not see them.
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryRepository } from '../src/store.js'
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
const alumnusId = 'QCU-ALUMNI-IT'
const deanId = 'QCU-FAC-PAULA-DELACRUZ'
const ids = (list: { id: string }[]) => list.map((p) => p.id)
const announce = (agent: Agent, audience: string, extra: object = {}) => agent.post('/api/pages/P05/actions').send({
  action: 'createPost',
  payload: { kind: 'announcement', audience, title: 'Tracer survey opens in January', body: 'Tell the college where you work now.', priority: 'important', ...extra },
})

describe('what alumni see', () => {
  it('shows alumni only alumni announcements on Home and the Feed, and no college events', async () => {
    const alumnus = await login(alumnusId)
    const home = await alumnus.get('/api/pages/P03')
    expect(home.status).toBe(200)
    expect(ids(home.body.data.announcements)).toEqual(['POST-0190'])
    expect(ids(home.body.data.posts)).toEqual(['POST-0190'])
    expect(home.body.data.events).toEqual([])
    const feed = await alumnus.get('/api/pages/P04')
    expect(feed.status).toBe(200)
    expect(ids(feed.body.data.posts)).toEqual(['POST-0190'])
    expect((await alumnus.get('/api/pages/P06?id=POST-0190')).status).toBe(200)
    expect((await alumnus.get('/api/pages/P06?id=POST-0101')).status).toBe(404) // a college announcement
  })

  it('keeps alumni from posting or commenting', async () => {
    const alumnus = await login(alumnusId)
    expect((await alumnus.get('/api/pages/P05')).status).toBe(403)
    expect((await announce(alumnus, 'alumni')).status).toBe(403)
    expect((await alumnus.get('/api/pages/P06?id=POST-0190')).body.data.canComment).toBe(false)
  })
})

describe('who sees and posts alumni announcements in the college', () => {
  it('hides alumni announcements from students and faculty, and shows them to the Dean and the Secretary', async () => {
    for (const who of ['QCU-STU-IT-A', 'QCU-PROF-IT', 'QCU-CHAIR-IT', 'CCS-LAB-STAFF']) {
      const feed = await (await login(who)).get('/api/pages/P04')
      expect([who, ids(feed.body.data.posts).includes('POST-0190')]).toEqual([who, false])
    }
    for (const who of [deanId, 'QCU-SECRETARY-MARICRIS-FERNANDEZ']) {
      const feed = await (await login(who)).get('/api/pages/P04')
      expect([who, ids(feed.body.data.posts).includes('POST-0190')]).toEqual([who, true])
    }
  })

  it('lets the Dean and the Secretary choose the alumni audience, and nobody else', async () => {
    for (const who of [deanId, 'QCU-SECRETARY-MARICRIS-FERNANDEZ']) {
      const composer = await (await login(who)).get('/api/pages/P05')
      expect([who, composer.body.data.announcementAudiences.includes('alumni'), composer.body.data.audiences.includes('alumni')]).toEqual([who, true, false])
    }
    for (const who of ['QCU-CHAIR-IT', 'QCU-PROF-IT', 'QCU-STU-IT-A']) {
      const agent = await login(who)
      const composer = await agent.get('/api/pages/P05')
      expect([who, composer.body.data.announcementAudiences.includes('alumni')]).toEqual([who, false])
      expect([who, (await announce(agent, 'alumni')).status]).toEqual([who, 403])
    }
  })

  it('notifies alumni, and only alumni, of an important alumni announcement', async () => {
    const before = repo.read().notifications.length
    const response = await announce(await login(deanId), 'alumni')
    expect(response.status).toBe(200)
    const sent = repo.read().notifications.slice(before).filter((n) => n.kind === 'announcement')
    expect(sent.map((n) => n.recipientId).sort()).toEqual(repo.read().users.filter((u) => u.active && u.roles.includes('alumni')).map((u) => u.id).sort())
    expect(sent.map((n) => n.recipientId)).toContain(alumnusId)
    const college = await announce(await login(deanId), 'college', { title: 'Grades are out' })
    expect(college.status).toBe(200)
    expect(repo.read().notifications.filter((n) => n.recipientId === alumnusId && n.body?.includes('Grades are out'))).toEqual([])
  })
})
