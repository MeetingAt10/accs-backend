// The Capstone Archive (proposal Phase 2, 9 December 2026). Everyone in the college reads the published papers' details
// and abstracts; only faculty, the Chairs, the Dean and the Secretary open the PDF, never a student or alumnus. A Chair
// manages their own program's papers, the Dean every program's. A published paper is withdrawn, never deleted.
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { archivePage, canOpenPdf, managedPrograms, paperFileUrl } from '../src/archive.js'
import { createMemoryMaterialStorage } from '../src/material-storage.js'
import type { User } from '../src/schemas.js'
import { createMemoryRepository, newUser } from '../src/store.js'
import { seedPassword, setUpAuthStore } from './helpers.js'

let repo: ReturnType<typeof createMemoryRepository>
let app: ReturnType<typeof createApp>
let storage: ReturnType<typeof createMemoryMaterialStorage>
beforeEach(() => {
  repo = createMemoryRepository()
  storage = createMemoryMaterialStorage()
  app = createApp(repo, { authStore: setUpAuthStore(), materialStorage: storage })
})

async function login(id: string) {
  const agent = request.agent(app)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return agent
}
type Agent = Awaited<ReturnType<typeof login>>
const page = async (agent: Agent, query = '') => agent.get(`/api/pages/P55${query}`)
const act = (agent: Agent, action: string, recordId?: string, payload: object = {}) => agent.post('/api/pages/P55/actions').send({ action, ...(recordId ? { recordId } : {}), payload })
const abstract = 'This study builds and tests a small system for the college. '.repeat(3)
const paper = { title: 'A Booking System for Laboratory Rooms', authors: ['Demo Author Eight', 'Demo Author Nine'], adviser: 'Demo Adviser Alpha', program: 'BSIT', schoolYear: '2025-2026', abstract, keywords: ['booking', 'laboratory'] }
const pdf = { fileName: 'Booking System.pdf', contentType: 'application/pdf', size: 3_000_000 }
const dean = 'QCU-FAC-PAULA-DELACRUZ'

/** Adds a paper as the BSIT Chair, uploads and confirms its PDF, and publishes it. */
async function published(chair: Agent) {
  const saved = await act(chair, 'savePaper', undefined, paper)
  expect(saved.status, JSON.stringify(saved.body)).toBe(200)
  const id = saved.body.record.id as string
  expect((await chair.post(`/api/archive/papers/${id}/upload`).send(pdf)).status).toBe(200)
  const key = repo.read().papers.find((p) => p.id === id)!.upload!.key
  storage.put(key, pdf.size, pdf.contentType)
  expect((await chair.post(`/api/archive/papers/${id}/upload/complete`).send({})).status).toBe(200)
  expect((await act(chair, 'publishPaper', id)).status).toBe(200)
  return id
}

describe('reading the archive', () => {
  it('shows students the published papers with their abstracts, and nothing about the PDF', async () => {
    const student = await login('QCU-STU-IT-A')
    const res = await page(student)
    expect(res.status).toBe(200)
    expect(res.body.title).toBe('Capstone Archive')
    const papers = res.body.data.papers as Record<string, unknown>[]
    expect(papers.map((p) => p.id).sort()).toEqual(['PAPER-0101', 'PAPER-0102'])
    expect(res.body.data.canManage).toBe(false)
    expect(res.body.data.canOpenPdf).toBe(false)
    expect(JSON.stringify(res.body)).not.toMatch(/"pdf"|"key"|materials\/|"status"/)
    const one = (await page(student, '?id=PAPER-0101')).body.data.record
    expect(one.abstract.length).toBeGreaterThan(300)
    expect(one.authors).toEqual(['Demo Author One', 'Demo Author Two', 'Demo Author Three'])
  })

  it('hides drafts and withdrawn papers from readers, as if they did not exist', async () => {
    const student = await login('QCU-STU-IT-A')
    expect((await page(student, '?id=PAPER-0103')).status).toBe(404)
    const chair = await login('QCU-CHAIR-IT')
    expect((await act(chair, 'withdrawPaper', 'PAPER-0101', { reason: 'Authors asked to revise it.' })).status).toBe(200)
    expect((await page(student, '?id=PAPER-0101')).status).toBe(404)
    expect(((await page(student)).body.data.papers as { id: string }[]).map((p) => p.id)).toEqual(['PAPER-0102'])
  })

  it('filters by words, program and school year', async () => {
    const student = await login('QCU-STU-CS')
    const ids = async (query: string) => ((await page(student, query)).body.data.papers as { id: string }[]).map((p) => p.id)
    expect(await ids('?q=handwritten')).toEqual(['PAPER-0102'])
    expect(await ids('?q=demo%20author%20one')).toEqual(['PAPER-0101'])
    expect(await ids('?q=registrar')).toEqual(['PAPER-0101'])
    expect(await ids('?program=BSCS')).toEqual(['PAPER-0102'])
    expect(await ids('?year=2025')).toHaveLength(2)
    expect(await ids('?year=2024')).toEqual([])
    expect((await page(student)).body.data.filters).toEqual({ programs: ['BSCS', 'BSIT'], schoolYears: ['2025-2026'] })
  })

  it('is not a page for the System Admin', async () => {
    const admin = newUser('ADMIN-T', 'Test Admin', ['administrator'], {}) as User
    await expect(archivePage(repo, admin)).rejects.toMatchObject({ status: 403 })
  })
})

describe('the PDF', () => {
  it('opens for faculty, the Chairs and the Dean, through a short-lived link', async () => {
    const id = await published(await login('QCU-CHAIR-IT'))
    for (const who of ['QCU-PROF-IT', 'QCU-CHAIR-CS', dean]) {
      const agent = await login(who)
      const record = (await page(agent, `?id=${id}`)).body.data.record
      expect([who, record.pdf]).toEqual([who, { fileName: 'Booking System.pdf', size: 3_000_000, url: `/api/archive/papers/${id}/file` }])
      const file = await agent.get(`/api/archive/papers/${id}/file`)
      expect([who, file.status]).toEqual([who, 302])
      expect(file.headers.location).toContain(`materials/archive/${id}/`)
    }
  })

  it('never opens for a student, even with the link', async () => {
    const id = await published(await login('QCU-CHAIR-IT'))
    const student = await login('QCU-STU-IT-A')
    expect((await page(student, `?id=${id}`)).body.data.record.pdf).toBeUndefined()
    const file = await student.get(`/api/archive/papers/${id}/file`)
    expect(file.status).toBe(403)
    expect(file.body.error).toMatch(/abstract/)
  })

  it('never opens for an alumnus either (decided 9 December 2026)', async () => {
    const id = await published(await login('QCU-CHAIR-IT'))
    const alumnus = newUser('ALUMNI-T', 'Test Alumnus', ['alumni'], {}) as User
    const view = await archivePage(repo, alumnus, { id })
    expect((view.data.record as { pdf?: unknown }).pdf).toBeUndefined()
    expect(canOpenPdf(alumnus, repo.read().papers.find((p) => p.id === id)!)).toBe(false)
    await expect(paperFileUrl(repo, alumnus, id, false, storage)).rejects.toMatchObject({ status: 403 })
  })
})

describe('the PDF rule holds against permission changes', () => {
  it('keeps students out even if their role were given archive.download', async () => {
    const { setApprovedOverrides } = await import('../src/access.js')
    const id = await published(await login('QCU-CHAIR-IT'))
    // Set right before the direct calls: every HTTP request reloads the approved changes from the store.
    setApprovedOverrides({ 'student:archive.download': true, 'alumni:archive.download': true })
    try {
      const student = repo.read().users.find((u) => u.id === 'QCU-STU-IT-A')!
      const alumnus = newUser('ALUMNI-T2', 'Test Alumnus', ['alumni'], {}) as User
      const { hasPermission } = await import('../src/access.js')
      expect(hasPermission(student, 'archive.download')).toBe(true) // the change is in force...
      for (const who of [student, alumnus]) {
        await expect(paperFileUrl(repo, who, id, false, storage)).rejects.toMatchObject({ status: 403 }) // ...and still no PDF
        expect(((await archivePage(repo, who, { id })).data.record as { pdf?: unknown }).pdf).toBeUndefined()
      }
    } finally {
      setApprovedOverrides({})
    }
  })
})

describe('managing papers', () => {
  it('lets a Chair manage only their own program, and the Dean every program', async () => {
    const chairIt = await login('QCU-CHAIR-IT')
    expect((await page(chairIt)).body.data.managedPrograms).toEqual(['BSIT'])
    expect((await act(chairIt, 'savePaper', undefined, { ...paper, program: 'BSCS' })).status).toBe(403)
    expect((await act(chairIt, 'savePaper', 'PAPER-0102', paper)).status).toBe(403) // a BSCS paper the IT Chair only reads
    const chairCs = await login('QCU-CHAIR-CS')
    expect((await act(chairCs, 'savePaper', 'PAPER-0103', { ...paper, program: 'BSCS' })).status).toBe(404) // a BSIT draft it cannot see
    const deanAgent = await login(dean)
    expect((await page(deanAgent)).body.data.managedPrograms).toEqual(['BSIT', 'BSCS', 'BSIS'])
    expect((await act(deanAgent, 'savePaper', undefined, { ...paper, program: 'BSIS' })).status).toBe(200)
    expect(managedPrograms(newUser('P-T', 'Test Professor', ['professor'], { program: 'BSIT' }) as User)).toEqual([])
  })

  it('refuses the actions to readers', async () => {
    for (const who of ['QCU-STU-IT-A', 'QCU-PROF-IT']) {
      const agent = await login(who)
      expect([who, (await act(agent, 'savePaper', undefined, paper)).status]).toEqual([who, 403])
      expect([who, (await act(agent, 'withdrawPaper', 'PAPER-0101', { reason: 'No reason at all.' })).status]).toEqual([who, 403])
    }
  })

  it('checks the details', async () => {
    const chair = await login('QCU-CHAIR-IT')
    const fields = async (payload: object) => ((await act(chair, 'savePaper', undefined, { ...paper, ...payload })).body.fields as { path: string; message: string }[]).map((f) => `${f.path}: ${f.message}`)
    expect(await fields({ schoolYear: '2025-2027' })).toEqual(['schoolYear: The second year follows the first, as in 2025-2026.'])
    expect(await fields({ schoolYear: '25-26' })).toEqual(['schoolYear: Use a school year such as 2025-2026.'])
    expect(await fields({ authors: [] })).toEqual(['authors: Add at least one author.'])
    expect(await fields({ abstract: 'Too short.' })).toEqual(['abstract: Write an abstract of at least 100 characters.'])
    expect(await fields({ program: 'BSXX' })).toEqual(['program: Choose the program.'])
  })

  it('publishes only once the PDF is confirmed, and withdraws instead of deleting a published paper', async () => {
    const chair = await login('QCU-CHAIR-IT')
    const id = (await act(chair, 'savePaper', undefined, paper)).body.record.id as string
    const early = await act(chair, 'publishPaper', id)
    expect([early.status, early.body.error]).toEqual([409, 'Upload the PDF and wait for it to be confirmed before publishing.'])
    expect((await act(chair, 'withdrawPaper', 'PAPER-0101', {})).status).toBe(400) // a reason is required
    expect((await act(chair, 'withdrawPaper', 'PAPER-0101', { reason: 'Authors asked to revise it.' })).status).toBe(200)
    expect((await act(chair, 'deletePaper', 'PAPER-0101')).status).toBe(409)
    expect((await act(chair, 'publishPaper', 'PAPER-0101')).status).toBe(409) // no PDF on the demo paper
    expect((await act(chair, 'deletePaper', id)).status).toBe(200)
    expect(repo.read().papers.some((p) => p.id === id)).toBe(false)
    const actions = repo.read().audit.filter((a) => a.module === 'archive').map((a) => a.action)
    expect(actions).toEqual(['Capstone paper added', 'Capstone paper withdrawn', 'Capstone draft deleted'])
    expect(repo.read().audit.find((a) => a.action === 'Capstone paper withdrawn')!.reason).toBe('Authors asked to revise it.')
  })

  it('shows those who manage the papers their drafts and status', async () => {
    const chair = await login('QCU-CHAIR-IT')
    const papers = (await page(chair)).body.data.papers as { id: string; status?: string; canEdit?: boolean }[]
    expect(papers.find((p) => p.id === 'PAPER-0103')).toMatchObject({ status: 'draft', canEdit: true })
    expect(papers.find((p) => p.id === 'PAPER-0102')).not.toHaveProperty('status')
    expect(((await page(chair, '?status=draft')).body.data.papers as { id: string }[]).map((p) => p.id)).toEqual(['PAPER-0103'])
  })
})

describe('uploading the PDF', () => {
  it('takes only a PDF of at most 20 MB', async () => {
    const chair = await login('QCU-CHAIR-IT')
    const upload = (body: object) => chair.post('/api/archive/papers/PAPER-0103/upload').send({ ...pdf, ...body })
    expect((await upload({ fileName: 'paper.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })).body.fields).toEqual([{ path: 'contentType', message: "This file type isn't accepted here. Use PDF." }])
    expect((await upload({ size: 20 * 1024 * 1024 + 1 })).body.fields).toEqual([{ path: 'size', message: 'The file is larger than 20 MB.' }])
    const ok = await upload({})
    expect(ok.status).toBe(200)
    expect(ok.body.record.upload).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'application/pdf', 'Content-Length': '3000000' } })
    expect(JSON.stringify(ok.body)).not.toContain('"key"')
    expect((await (await login('QCU-STU-IT-A')).post('/api/archive/papers/PAPER-0101/upload').send(pdf)).status).toBe(403)
  })

  it('refuses a stored file that does not match, and keeps the confirmed PDF until a replacement is confirmed', async () => {
    const chair = await login('QCU-CHAIR-IT')
    const id = await published(chair)
    const first = repo.read().papers.find((p) => p.id === id)!.file!.key
    expect((await chair.post(`/api/archive/papers/${id}/upload`).send({ ...pdf, size: 1000 })).status).toBe(200)
    const pending = repo.read().papers.find((p) => p.id === id)!.upload!.key
    expect((await chair.post(`/api/archive/papers/${id}/upload/complete`).send({})).body.error).toMatch(/not been uploaded/)
    storage.put(pending, 999, 'application/pdf')
    expect((await chair.post(`/api/archive/papers/${id}/upload/complete`).send({})).body.error).toMatch(/does not match/)
    // The published paper still has its first PDF.
    expect(repo.read().papers.find((p) => p.id === id)!.file!.key).toBe(first)
    expect((await (await login('QCU-PROF-IT')).get(`/api/archive/papers/${id}/file`)).status).toBe(302)
    storage.put(pending, 1000, 'application/pdf')
    expect((await chair.post(`/api/archive/papers/${id}/upload/complete`).send({})).status).toBe(200)
    const after = repo.read().papers.find((p) => p.id === id)!
    expect(after.file!.size).toBe(1000)
    expect(after.upload).toBeUndefined()
    expect(await storage.head(first)).toBeUndefined()
    expect(await storage.head(pending)).toBeUndefined()
    expect(await storage.head(after.file!.key)).toEqual({ size: 1000, contentType: 'application/pdf' })
  })

  it('removes the stored files of a deleted draft', async () => {
    const chair = await login('QCU-CHAIR-IT')
    expect((await chair.post('/api/archive/papers/PAPER-0103/upload').send(pdf)).status).toBe(200)
    const key = repo.read().papers.find((p) => p.id === 'PAPER-0103')!.upload!.key
    storage.put(key, pdf.size, pdf.contentType)
    expect((await act(chair, 'deletePaper', 'PAPER-0103')).status).toBe(200)
    expect(await storage.head(key)).toBeUndefined()
  })
})
