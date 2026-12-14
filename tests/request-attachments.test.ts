// Request Forms attachments (Phase A, 12 December 2026): a filer uploads files first (held for them), then submits or
// resubmits a request with their IDs. The filer and whoever sees the request in the queue open the files.
import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryMaterialStorage } from '../src/material-storage.js'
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
const pdf = { fileName: 'Grade slip.pdf', contentType: 'application/pdf', size: 200_000 }
const backSubject = { subjectCode: 'IT 213', subjectTitle: 'Data Structures and Algorithms', term: '2nd semester', schoolYear: '2026-2027', reason: 'I need it before my 4th year subjects.' }
const leave = { leaveFrom: '2nd semester', schoolYear: '2026-2027', returnTerm: '1st semester, 2027-2028', reason: 'Family matters.' }
const fields = (response: { body: { fields?: { path: string; message: string }[] } }) => Object.fromEntries((response.body.fields ?? []).map((f) => [f.path, f.message]))
const act = (agent: Agent, page: string, action: string, payload: object = {}, recordId?: string, reason?: string) =>
  agent.post(`/api/pages/${page}/actions`).send({ action, payload, ...(recordId ? { recordId } : {}), ...(reason ? { reason } : {}) })
const fileOf = (id: string) => repo.read().requestFiles.find((f) => f.id === id)

/** Starts an upload, stores the object as the browser would, and confirms it. Returns the file's ID. */
async function upload(agent: Agent, file = pdf) {
  const started = await agent.post('/api/requests/files').send(file)
  expect(started.status, JSON.stringify(started.body)).toBe(200)
  const id = started.body.record.file.id as string
  storage.put(fileOf(id)!.key, file.size, file.contentType)
  expect((await agent.post(`/api/requests/files/${id}/complete`).send({})).status).toBe(200)
  return id
}

describe('uploading a file for a request', () => {
  it('checks the type and size, gives a signed PUT, and confirms only the declared file', async () => {
    const student = await login('QCU-STU-IT-B')
    const start = (body: object) => student.post('/api/requests/files').send({ ...pdf, ...body })
    expect(fields(await start({ fileName: 'letter.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }))).toMatchObject({ contentType: expect.stringContaining("isn't accepted") })
    expect(fields(await start({ size: 10 * 1024 * 1024 + 1 }))).toMatchObject({ size: 'The file is larger than 10 MB.' })
    const started = await start({ fileName: 'scan.png', contentType: 'image/png' })
    expect(started.body.record.upload).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'image/png', 'Content-Length': '200000' } })
    const id = started.body.record.file.id as string
    expect(fileOf(id)).toMatchObject({ ownerId: 'QCU-STU-IT-B', ready: false })
    const pending = { key: fileOf(id)!.key } // the stored record changes on confirmation, so keep the key itself
    expect(pending.key.startsWith('materials/requests/QCU-STU-IT-B/')).toBe(true)
    expect((await student.post(`/api/requests/files/${id}/complete`).send({})).status).toBe(409) // nothing uploaded yet
    storage.put(pending.key, 999, 'image/png')
    expect((await student.post(`/api/requests/files/${id}/complete`).send({})).body.error).toBe('The uploaded file does not match what was declared. Upload it again.')
    expect(storage.objects.has(pending.key)).toBe(false) // the wrong upload is removed straight away
    storage.put(pending.key, 200_000, 'image/png')
    expect((await (await login('QCU-STU-IT-A')).post(`/api/requests/files/${id}/complete`).send({})).status).toBe(404) // not theirs
    expect((await student.post(`/api/requests/files/${id}/complete`).send({})).status).toBe(200)
    const ready = fileOf(id)!
    expect(ready.ready).toBe(true)
    expect(ready.key).not.toBe(pending.key) // a copy the upload address cannot reach
    expect([storage.objects.has(ready.key), storage.objects.has(pending.key)]).toEqual([true, false])
  })

  it('is for filers only, and says so when file storage is not set up', async () => {
    expect((await (await login('QCU-PROF-IT')).post('/api/requests/files').send(pdf)).status).toBe(403)
    const bare = createApp(repo, { authStore: setUpAuthStore() })
    expect((await (await login('QCU-STU-IT-B', bare)).post('/api/requests/files').send(pdf)).body.error).toBe('File uploads are not set up yet. Try again later.')
  })

  it('holds at most five unattached files, and clears ones older than a day', async () => {
    const student = await login('QCU-STU-IT-B')
    const ids = []
    for (let i = 0; i < 5; i++) ids.push(await upload(student))
    expect((await student.post('/api/requests/files').send(pdf)).status).toBe(409)
    const old = fileOf(ids[0]!)!
    old.at = new Date(Date.now() - 2 * 86_400_000).toISOString()
    expect((await student.post('/api/requests/files').send(pdf)).status).toBe(200)
    expect([fileOf(ids[0]!), storage.objects.has(old.key)]).toEqual([undefined, false])
  })

  it('removes an unattached file, but not one on a request or someone else\'s', async () => {
    const student = await login('QCU-STU-IT-B')
    const loose = await upload(student)
    const key = fileOf(loose)!.key
    expect((await (await login('QCU-STU-IT-A')).delete(`/api/requests/files/${loose}`)).status).toBe(404)
    expect((await student.delete(`/api/requests/files/${loose}`)).status).toBe(200)
    expect([fileOf(loose), storage.objects.has(key)]).toEqual([undefined, false])
    const attached = await upload(student)
    expect((await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [attached] })).status).toBe(200)
    expect((await student.delete(`/api/requests/files/${attached}`)).body.error).toBe('This file is on a request. Revise the request to remove it.')
  })
})

describe('attaching files to a request', () => {
  it('attaches the filer\'s ready files when the request is submitted', async () => {
    const student = await login('QCU-STU-IT-B')
    const a = await upload(student)
    const b = await upload(student, { fileName: 'Photo.jpg', contentType: 'image/jpeg', size: 50_000 })
    const filed = await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [a, b] })
    expect(filed.status).toBe(200)
    expect(filed.body.record).toMatchObject({ attachments: 'optional', files: [{ id: a, fileName: 'Grade slip.pdf', size: 200_000 }, { id: b, fileName: 'Photo.jpg' }] })
    expect([fileOf(a)!.requestId, fileOf(b)!.requestId]).toEqual([filed.body.record.id, filed.body.record.id])
  })

  it('follows the form: required needs a file, none takes no file', async () => {
    const student = await login('QCU-STU-IT-B')
    expect(fields(await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-LOA', answers: leave }))).toMatchObject({ fileIds: 'Attach at least one file.' })
    const id = await upload(student)
    const cert = { certificate: 'Certificate of enrollment in CCS', purpose: 'Scholarship', copies: '1', delivery: 'Pick up at the CCS Office' }
    expect(fields(await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-CERT', answers: cert, fileIds: [id] }))).toMatchObject({ fileIds: 'This form takes no files.' })
    expect(fileOf(id)!.requestId).toBeUndefined()
    expect((await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-LOA', answers: leave, fileIds: [id] })).status).toBe(200)
    expect(fields(await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [id] }))).toMatchObject({ fileIds: 'A file is missing or not uploaded yet. Attach it again.' }) // already on the leave request
  })

  it('refuses another filer\'s file, a file not confirmed yet, and more than five', async () => {
    const other = await upload(await login('QCU-STU-IT-A'))
    const student = await login('QCU-STU-IT-B')
    const missing = { fileIds: 'A file is missing or not uploaded yet. Attach it again.' }
    expect(fields(await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [other] }))).toMatchObject(missing)
    const unconfirmed = (await student.post('/api/requests/files').send(pdf)).body.record.file.id as string
    expect(fields(await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [unconfirmed] }))).toMatchObject(missing)
    expect(fields(await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: ['a', 'b', 'c', 'd', 'e', 'f'] }))).toMatchObject({ fileIds: 'Attach at most 5 files.' })
    expect(fields(await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [other, other] }))).toMatchObject({ fileIds: 'Attach each file once.' })
  })

  it('keeps, adds and drops files on a resubmission, and removes the dropped file from storage', async () => {
    const student = await login('QCU-STU-IT-B')
    const a = await upload(student)
    const b = await upload(student)
    const id = (await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [a, b] })).body.record.id as string
    expect((await act(await login('QCU-PROF-OTHER'), 'P62', 'returnRequest', {}, id, 'Use a clearer scan.')).status).toBe(200)
    const c = await upload(student)
    const droppedKey = fileOf(b)!.key
    const again = await act(student, 'P61', 'resubmitRequest', { answers: backSubject, fileIds: [a, c] }, id)
    expect(again.status).toBe(200)
    expect(again.body.record.files.map((f: { id: string }) => f.id)).toEqual([a, c])
    expect([fileOf(b), storage.objects.has(droppedKey)]).toEqual([undefined, false])
  })
})

describe('opening a request\'s files', () => {
  it('gives the filer and the request\'s reviewers a short-lived link, and nobody else', async () => {
    const student = await login('QCU-STU-IT-B')
    const fileId = await upload(student)
    const id = (await act(student, 'P61', 'submitRequest', { typeId: 'REQTYPE-BACK-SUBJECT', answers: backSubject, fileIds: [fileId] })).body.record.id as string
    const open = async (who: string, inline = false) => (await login(who)).get(`/api/requests/${id}/files/${fileId}${inline ? '?inline=1' : ''}`)
    const link = await open('QCU-STU-IT-B', true)
    expect([link.status, link.headers.location]).toEqual([302, expect.stringMatching(/^memory:\/\/download\/materials\/requests\/QCU-STU-IT-B\/.*inline=1$/)])
    for (const reviewer of ['QCU-PROF-OTHER', 'QCU-CHAIR-IT', dean, secretary]) expect((await open(reviewer)).status).toBe(302)
    for (const outsider of ['QCU-STU-IT-A', 'QCU-PROF-IT', 'QCU-CHAIR-CS']) expect((await open(outsider)).status).toBe(404)
    expect((await (await login('QCU-STU-IT-B')).get(`/api/requests/REQ-0101/files/${fileId}`)).status).toBe(404) // not that request's file
    expect((await (await login(dean)).get(`/api/requests/REQ-0101/files/${fileId}`)).status).toBe(404) // the Dean sees both requests, but the file is on the other one
  })
})

describe('setting up a form\'s attachments', () => {
  it('saves whether a type takes files, with a hint only when it does', async () => {
    const sec = await login(secretary)
    const form = { name: 'Thesis adviser change', description: 'Ask for a different capstone adviser.', filers: ['student'], steps: ['chair', 'dean'], fields: [{ key: 'why', label: 'Why change?', kind: 'longText' }] }
    const saved = await act(sec, 'P63', 'saveRequestType', { ...form, attachments: 'required', attachmentHint: 'Your adviser\'s signed release.' })
    expect(saved.body.record).toMatchObject({ attachments: 'required', attachmentHint: 'Your adviser\'s signed release.' })
    const none = await act(sec, 'P63', 'saveRequestType', { ...form, attachments: 'none', attachmentHint: 'Ignored' }, saved.body.record.id)
    expect(none.status).toBe(200)
    expect(repo.read().requestTypes.find((t) => t.id === saved.body.record.id)).toMatchObject({ attachments: 'none' })
    expect(repo.read().requestTypes.find((t) => t.id === saved.body.record.id)!.attachmentHint).toBeUndefined()
    expect(fields(await act(sec, 'P63', 'saveRequestType', { ...form, attachments: 'sometimes' }))).toMatchObject({ attachments: 'Choose whether it takes files.' })
    const page = (await sec.get('/api/pages/P63')).body.data
    expect(page.attachmentLabels).toEqual({ none: 'No files', optional: 'Files if the filer wants', required: 'At least one file' })
    expect(page.types.find((t: { id: string }) => t.id === 'REQTYPE-LOA')).toMatchObject({ attachments: 'required', attachmentHint: expect.stringContaining('signed letter') })
  })
})
