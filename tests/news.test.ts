// CCS News (proposal Phase 3, 12 December 2026). The college reads the published stories; alumni read only the stories
// meant for them. The Dean and the Secretary write for any program or the whole college, a Program Chair for their own
// program. A story is a draft, then published, then withdrawn (never deleted) once it was published.
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryMaterialStorage } from '../src/material-storage.js'
import { completeCoverUpload, startCoverUpload } from '../src/news.js'
import { createMemoryRepository } from '../src/store.js'
import { seedPassword, setUpAuthStore } from './helpers.js'

let repo: ReturnType<typeof createMemoryRepository>
let app: ReturnType<typeof createApp>
let storage: ReturnType<typeof createMemoryMaterialStorage>
beforeEach(() => {
  repo = createMemoryRepository()
  storage = createMemoryMaterialStorage()
  app = createApp(repo, { authStore: setUpAuthStore(), materialStorage: storage })
})
async function login(id: string, on = app) {
  const agent = request.agent(on)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return agent
}
type Agent = Awaited<ReturnType<typeof login>>
const dean = 'QCU-FAC-PAULA-DELACRUZ'
const secretary = 'QCU-SECRETARY-MARICRIS-FERNANDEZ'
const fields = (response: { body: { fields?: { path: string; message: string }[] } }) => Object.fromEntries((response.body.fields ?? []).map((f) => [f.path, f.message]))
const act = (agent: Agent, action: string, payload: object = {}, recordId?: string) =>
  agent.post('/api/pages/P64/actions').send({ action, payload, ...(recordId ? { recordId } : {}) })
const ids = async (who: string, query = '') => ((await (await login(who)).get(`/api/pages/P64${query}`)).body.data.stories as { id: string }[]).map((s) => s.id).sort()
const story = { title: 'Enrollment for the 2nd semester', summary: 'Enrollment for the 2nd semester opens on January 5.', body: 'Enrollment for the 2nd semester opens on January 5. Bring your grade slip and see your adviser before paying at the cashier.', audience: 'college' }
const png = { fileName: 'cover.png', contentType: 'image/png', size: 300_000 }
const stored = (id: string) => repo.read().news.find((s) => s.id === id)

describe('reading CCS News', () => {
  it('shows the college the published college stories, and alumni only the alumni ones', async () => {
    expect(await ids('QCU-STU-IT-A')).toEqual(['NEWS-0101', 'NEWS-0102', 'NEWS-0104'])
    expect(await ids('QCU-PROF-IT')).toEqual(['NEWS-0101', 'NEWS-0102', 'NEWS-0104'])
    expect(await ids('QCU-STAFF-MELCHOR-ACILO')).toEqual(['NEWS-0101', 'NEWS-0102', 'NEWS-0104'])
    expect(await ids('QCU-ALUMNI-IT')).toEqual(['NEWS-0103', 'NEWS-0104'])
    const alumnus = await login('QCU-ALUMNI-IT')
    expect((await alumnus.get('/api/pages/P64?id=NEWS-0101')).status).toBe(404)
    expect((await (await login('QCU-STU-IT-A')).get('/api/pages/P64?id=NEWS-0103')).status).toBe(404)
  })

  it('lists newest first with the summary, opens one story in full, and shows readers nothing about drafts', async () => {
    const student = await login('QCU-STU-IT-A')
    const page = (await student.get('/api/pages/P64')).body.data
    expect(page.stories.map((s: { id: string }) => s.id)).toEqual(['NEWS-0104', 'NEWS-0102', 'NEWS-0101'])
    expect(page.stories[1]).toMatchObject({ title: 'BSIT students place second in a regional hackathon', program: 'BSIT', audienceLabel: 'The college' })
    expect(page.stories[1].body).toBeUndefined()
    expect(page.stories[1].status).toBeUndefined()
    expect(page.canWrite).toBe(false)
    const open = (await student.get('/api/pages/P64?id=NEWS-0102')).body.data.record
    expect(open.body).toContain('flood alert app')
    expect(open.author).toBe('BSIT Program Chair') // the office, not the person
    expect((await student.get('/api/pages/P64?id=NEWS-0101')).body.data.record.author).toBe('Office of the Dean')
    expect((await (await login('QCU-ALUMNI-IT')).get('/api/pages/P64?id=NEWS-0103')).body.data.record.author).toBe('CCS Office')
    expect((await student.get('/api/pages/P64?id=NEWS-0105')).status).toBe(404)
    expect((await student.get('/api/pages/P64?status=draft')).body.data.stories).toEqual([])
  })

  it('filters by words, by program and by whole-college stories', async () => {
    expect(await ids('QCU-STU-IT-A', '?q=hackathon')).toEqual(['NEWS-0102'])
    expect(await ids('QCU-STU-IT-A', '?program=BSIT')).toEqual(['NEWS-0102'])
    expect(await ids('QCU-STU-IT-A', '?program=college')).toEqual(['NEWS-0101', 'NEWS-0104'])
  })

  it('is not for the System Admin', async () => {
    expect((await (await login('ACCS-ADMIN')).get('/api/pages/P64')).status).toBe(403)
  })
})

describe('writing stories', () => {
  it('lets the Secretary write a college story: draft, publish, withdraw, publish again', async () => {
    const sec = await login(secretary)
    const saved = await act(sec, 'saveStory', story)
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    const id = saved.body.record.id as string
    expect(saved.body.record).toMatchObject({ status: 'draft', canEdit: true, audience: 'college' })
    expect(saved.body.record.program).toBeUndefined()
    expect(await ids('QCU-STU-IT-A')).not.toContain(id)
    expect((await act(sec, 'publishStory', {}, id)).body.record).toMatchObject({ status: 'published', publishedAt: expect.any(String) })
    expect(await ids('QCU-STU-IT-A')).toContain(id)
    expect((await act(sec, 'publishStory', {}, id)).status).toBe(409)
    expect((await act(sec, 'withdrawStory', {}, id)).body.record.status).toBe('withdrawn')
    expect(await ids('QCU-STU-IT-A')).not.toContain(id)
    expect((await act(sec, 'deleteStory', {}, id)).body.error).toBe('A story that was published is withdrawn, not deleted.')
    expect((await act(sec, 'withdrawStory', {}, id)).status).toBe(409)
    const first = stored(id)!.publishedAt
    expect((await act(sec, 'publishStory', {}, id)).status).toBe(200)
    expect(stored(id)!.publishedAt).toBe(first) // keeps its first publication date
  })

  it('lets a Chair write only for their own program', async () => {
    const chair = await login('QCU-CHAIR-IT')
    expect((await act(chair, 'saveStory', story)).status).toBe(403) // the whole college
    expect((await act(chair, 'saveStory', { ...story, program: 'BSCS' })).status).toBe(403)
    const mine = await act(chair, 'saveStory', { ...story, program: 'BSIT' })
    expect(mine.status).toBe(200)
    const id = mine.body.record.id as string
    expect((await act(chair, 'saveStory', story, id)).status).toBe(403) // cannot move it to the whole college
    expect((await act(chair, 'saveStory', { ...story, program: 'BSIT', title: 'Enrollment for BSIT' }, id)).body.record.title).toBe('Enrollment for BSIT')
    expect((await act(chair, 'publishStory', {}, 'NEWS-0101')).status).toBe(403) // the Dean's college story
    expect((await act(await login('QCU-CHAIR-CS'), 'publishStory', {}, id)).status).toBe(404) // a BSIT draft, unseen by the BSCS Chair
    const page = (await chair.get('/api/pages/P64')).body.data
    expect(page).toMatchObject({ canWrite: true, writePrograms: ['BSIT'], writesCollege: false })
    expect(page.stories.find((s: { id: string }) => s.id === 'NEWS-0101').canEdit).toBeUndefined()
  })

  it('lets the Dean edit any program\'s story and move it to the whole college', async () => {
    const d = await login(dean)
    const moved = await act(d, 'saveStory', { ...story, title: 'BSCS seminar for the whole college' }, 'NEWS-0105')
    expect(moved.status).toBe(200)
    expect(stored('NEWS-0105')!.program).toBeUndefined()
    expect(await ids('QCU-CHAIR-CS', '?status=draft')).toEqual([]) // no longer the BSCS Chair's story
  })

  it('refuses writing for those who only read, and checks the fields', async () => {
    for (const who of ['QCU-STU-IT-A', 'QCU-PROF-IT', 'QCU-ALUMNI-IT']) expect((await act(await login(who), 'saveStory', story)).status).toBe(403)
    const sec = await login(secretary)
    expect(fields(await act(sec, 'saveStory', { ...story, title: 'Hi', summary: 'Short', body: 'Too short', audience: 'parents' }))).toEqual({
      title: 'Enter a title of at least 5 characters.', summary: 'Write a summary of at least 20 characters.', body: 'Write the story, at least 50 characters.', audience: 'Choose who reads it.',
    })
  })

  it('deletes a draft and its cover, and the audience decides who reads', async () => {
    const sec = await login(secretary)
    const id = (await act(sec, 'saveStory', { ...story, audience: 'alumni' })).body.record.id as string
    await act(sec, 'publishStory', {}, id)
    expect(await ids('QCU-ALUMNI-CS')).toContain(id)
    expect(await ids('QCU-STU-IT-A')).not.toContain(id)
    await act(sec, 'saveStory', { ...story, audience: 'everyone' }, id)
    expect([await ids('QCU-ALUMNI-CS'), await ids('QCU-STU-IT-A')].every((list) => list.includes(id))).toBe(true)
    const draft = (await act(sec, 'saveStory', story)).body.record.id as string
    await sec.post(`/api/news/${draft}/cover`).send(png)
    storage.put(stored(draft)!.upload!.key, png.size, png.contentType)
    await sec.post(`/api/news/${draft}/cover/complete`).send({})
    const key = stored(draft)!.cover!.key
    expect((await act(sec, 'deleteStory', {}, draft)).status).toBe(200)
    expect([stored(draft), storage.objects.has(key)]).toEqual([undefined, false])
  })
})

describe('cover pictures', () => {
  it('takes a PNG, JPEG or WebP picture up to 10 MB, confirms only the declared file, and replaces the old cover', async () => {
    const sec = await login(secretary)
    const start = (body: object) => sec.post('/api/news/NEWS-0101/cover').send({ ...png, ...body })
    expect(fields(await start({ fileName: 'cover.pdf', contentType: 'application/pdf' }))).toMatchObject({ contentType: expect.stringContaining("isn't accepted") })
    expect(fields(await start({ size: 10 * 1024 * 1024 + 1 }))).toMatchObject({ size: 'The file is larger than 10 MB.' })
    const started = await start({})
    expect(started.body.record.upload).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'image/png' } })
    const pending = stored('NEWS-0101')!.upload!.key
    expect(pending.startsWith('materials/news/NEWS-0101/')).toBe(true)
    expect((await sec.post('/api/news/NEWS-0101/cover/complete').send({})).status).toBe(409) // nothing uploaded yet
    storage.put(pending, 5, 'image/png')
    expect((await sec.post('/api/news/NEWS-0101/cover/complete').send({})).body.error).toBe('The uploaded picture does not match what was declared. Upload it again.')
    expect(storage.objects.has(pending)).toBe(false)
    await start({})
    const second = stored('NEWS-0101')!.upload!.key
    storage.put(second, png.size, 'image/png')
    expect((await sec.post('/api/news/NEWS-0101/cover/complete').send({})).body.record.cover).toEqual({ url: '/api/news/NEWS-0101/cover', fileName: 'cover.png' })
    const first = stored('NEWS-0101')!.cover!.key
    expect([first === second, storage.objects.has(first), storage.objects.has(second)]).toEqual([false, true, false])
    await sec.post('/api/news/NEWS-0101/cover').send({ ...png, fileName: 'new.webp', contentType: 'image/webp' })
    storage.put(stored('NEWS-0101')!.upload!.key, png.size, 'image/webp')
    expect((await sec.post('/api/news/NEWS-0101/cover/complete').send({})).status).toBe(200)
    expect(storage.objects.has(first)).toBe(false) // the replaced cover is removed
    expect(stored('NEWS-0101')!.cover!.contentType).toBe('image/webp')
  })

  it('shows the cover to whoever reads the story, and nobody else', async () => {
    const sec = await login(secretary)
    for (const id of ['NEWS-0101', 'NEWS-0103']) {
      await sec.post(`/api/news/${id}/cover`).send(png)
      storage.put(stored(id)!.upload!.key, png.size, 'image/png')
      await sec.post(`/api/news/${id}/cover/complete`).send({})
    }
    const cover = async (who: string, id: string) => (await login(who)).get(`/api/news/${id}/cover`)
    const link = await cover('QCU-STU-IT-A', 'NEWS-0101')
    expect([link.status, link.headers.location]).toEqual([302, expect.stringMatching(/^memory:\/\/download\/materials\/news\/NEWS-0101\/.*inline=1$/)])
    expect((await cover('QCU-ALUMNI-IT', 'NEWS-0101')).status).toBe(404)
    expect((await cover('QCU-ALUMNI-IT', 'NEWS-0103')).status).toBe(302)
    expect((await cover('QCU-STU-IT-A', 'NEWS-0102')).status).toBe(404) // no cover
    expect((await (await login('QCU-STU-IT-A')).post('/api/news/NEWS-0102/cover').send(png)).status).toBe(403)
    expect((await (await login('QCU-CHAIR-CS')).post('/api/news/NEWS-0102/cover').send(png)).status).toBe(403) // BSIT's story
  })

  it('does not use a confirmed copy when a newer upload started meanwhile', async () => {
    const user = repo.read().users.find((u) => u.id === secretary)!
    await startCoverUpload(repo, user, 'NEWS-0101', png, storage)
    storage.put(stored('NEWS-0101')!.upload!.key, png.size, 'image/png')
    // The second upload starts while the first is being copied.
    const copy = storage.copy.bind(storage)
    storage.copy = async (from, to) => { await copy(from, to); storage.copy = copy; await startCoverUpload(repo, user, 'NEWS-0101', png, storage) }
    await expect(completeCoverUpload(repo, user, 'NEWS-0101', storage)).rejects.toThrow('A newer upload was started for this story. Confirm that one instead.')
    expect(stored('NEWS-0101')!.cover).toBeUndefined()
    expect([...storage.objects.keys()].filter((key) => key.startsWith('materials/news/'))).toHaveLength(1) // only the first upload; the unused copy is removed
  })

  it('removes a cover, and says so when file storage is not set up', async () => {
    const sec = await login(secretary)
    await sec.post('/api/news/NEWS-0101/cover').send(png)
    storage.put(stored('NEWS-0101')!.upload!.key, png.size, 'image/png')
    await sec.post('/api/news/NEWS-0101/cover/complete').send({})
    const key = stored('NEWS-0101')!.cover!.key
    const removed = await act(sec, 'removeCover', {}, 'NEWS-0101')
    expect(removed.status).toBe(200)
    expect(removed.body.record.cover).toBeUndefined()
    expect(storage.objects.has(key)).toBe(false)
    expect((await act(sec, 'removeCover', {}, 'NEWS-0101')).status).toBe(409)
    const bare = createApp(repo, { authStore: setUpAuthStore() })
    expect((await (await login(secretary, bare)).post('/api/news/NEWS-0101/cover').send(png)).body.error).toBe('File uploads are not set up yet. Try again later.')
  })
})
