import type { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import request from 'supertest'
import { describe, expect, it } from 'vitest'

import { canPage } from '../src/access.js'
import { createApp, type RunDaily } from '../src/app.js'
import { createMemoryAuthStore, hashPassword } from '../src/auth.js'
import { isPortalTable, portalTables } from '../src/env.js'
import { isScheduledEvent, runDailyJob, type DailyTask } from '../src/jobs.js'
import { portalFileKey, portalFileProblem } from '../src/material-storage.js'
import { createRecordRepository, defaultCollections, persisted } from '../src/persist.js'
import { createDynamoRecordStore, createMemoryRecordStore, TableMissing } from '../src/records.js'
import { pageIdSchema, roleLabels, roles, type User } from '../src/schemas.js'
import { ApiError, rolesProblem } from '../src/services.js'
import { createMemoryRepository, newUser } from '../src/store.js'
import { seedPassword } from './helpers.js'

// Phase 1 of the proposal's portals (9 December 2026): the shared groundwork, before any portal page exists.

describe('portal tables', () => {
  it('names the five portal tables', () => {
    expect([...portalTables]).toEqual(['ccs_services', 'ccs_laboratory', 'ccs_archive', 'ccs_news', 'ccs_alumni'])
    expect(isPortalTable('ccs_archive')).toBe(true)
    expect(isPortalTable('ccs_grievance')).toBe(false)
  })

  it('leaves collections in a portal table out of what a unit of work loads by default', () => {
    for (const name of defaultCollections) expect([name, isPortalTable(persisted[name])]).toEqual([name, false])
    const core = (Object.keys(persisted) as (keyof typeof persisted)[]).filter((name) => !isPortalTable(persisted[name]))
    expect([...defaultCollections].sort()).toEqual(core.sort())
  })

  it('keeps every page working while the portal tables are not deployed', async () => {
    const memory = createMemoryRecordStore()
    const loaded: Parameters<typeof memory.list>[0][] = []
    const store = { ...memory, list: async (table: Parameters<typeof memory.list>[0], collection: string) => { loaded.push(table); if (isPortalTable(table)) throw new TableMissing([table]); return memory.list(table, collection) } }
    const repository = createRecordRepository(store)
    expect(await repository.view((unit) => unit.read().reports.length)).toBeGreaterThan(0)
    await repository.transact((unit) => { unit.read().notifications.push({ id: 'NOTIF-P1', recipientId: 'QCU-STU-IT-A', kind: 'announcement', title: 'Hello', body: 'Hello', priority: 'normal', read: false, at: '2026-12-09T00:00:00.000Z' } as never) })
    expect(loaded.some(isPortalTable)).toBe(false)
  })

  it('answers 503 "not set up yet", not a crash, when a table a page reads is missing', async () => {
    const memory = createMemoryRecordStore()
    const store = { ...memory, list: async () => { throw new TableMissing(['ccs_news']) } }
    const failure = await createRecordRepository(store).view(() => 1, ['reports']).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({ status: 503, code: 'NOT_SET_UP' })
    const writes = { ...memory, write: async () => { throw new TableMissing(['ccs_news']) } }
    const lost = await createRecordRepository(writes).transact((unit) => { unit.read().audit.push({ id: 'AUDIT-P1' } as never) }, ['audit']).catch((error: unknown) => error)
    expect(lost).toMatchObject({ status: 503, code: 'NOT_SET_UP' })
  })

  it('reports a table DynamoDB does not have as missing, on reads and on writes, and other errors unchanged', async () => {
    const missing = Object.assign(new Error('Requested resource not found'), { name: 'ResourceNotFoundException' })
    const failing = (error: Error) => createDynamoRecordStore((table) => `accs-dev-${table}`, { send: async () => { throw error } } as unknown as DynamoDBClient)
    await expect(failing(missing).list('ccs_archive', 'papers')).rejects.toMatchObject({ tables: ['ccs_archive'] })
    await expect(failing(missing).list('ccs_archive', 'papers')).rejects.toBeInstanceOf(TableMissing)
    await expect(failing(missing).write([{ table: 'ccs_news', collection: 'news', id: 'N-1', data: '{}' }, { table: 'ccs_news', collection: 'news', id: 'N-2', data: '{}' }])).rejects.toMatchObject({ tables: ['ccs_news'] })
    const other = Object.assign(new Error('Throttled'), { name: 'ProvisionedThroughputExceededException' })
    await expect(failing(other).list('ccs_archive', 'papers')).rejects.toBe(other)
    // Before the release, the API role has no permission on a portal table, so DynamoDB says access denied (9 December 2026).
    const denied = Object.assign(new Error('not authorized to perform: dynamodb:Query'), { name: 'AccessDeniedException' })
    await expect(failing(denied).list('ccs_laboratory', 'equipment')).rejects.toMatchObject({ tables: ['ccs_laboratory'] })
    await expect(failing(denied).write([{ table: 'ccs_laboratory', collection: 'loans', id: 'L-1', data: '{}' }])).rejects.toBeInstanceOf(TableMissing)
    // Access denied on a main table, or on a write that also touches one, is a real fault and stays an error.
    await expect(failing(denied).list('ccs_identity', 'users')).rejects.toBe(denied)
    await expect(failing(denied).write([{ table: 'ccs_laboratory', collection: 'loans', id: 'L-1', data: '{}' }, { table: 'ccs_audit', collection: 'audit', id: 'A-1', data: '{}' }])).rejects.toBe(denied)
  })
})

describe('the Alumni role', () => {
  it('is a role of its own, labelled Alumni, that cannot be combined', () => {
    expect(roles).toContain('alumni')
    expect(roleLabels.alumni).toBe('Alumni')
    expect(rolesProblem(['alumni'])).toBeUndefined()
    expect(rolesProblem(['alumni', 'professor'])).toBe("Alumni is a single-role account: it can't be combined with another role.")
    // Turning a student account into alumni is the Alumni portal's own step (the Secretary marks graduates), not a role change.
    expect(rolesProblem(['alumni'], undefined, ['student'])).toMatch(/A student stays a student/)
  })

  it('reaches its own account and the alumni announcements in the Feed, nothing else of the college', async () => {
    const alumnus = newUser('ALUMNI-TEST', 'Test Alumnus', ['alumni'], { email: 'alumnus@example.com' }) as User
    for (const page of ['P01', 'P02', 'P03', 'P04', 'P06']) expect([page, canPage(alumnus, page)]).toEqual([page, true])
    for (const page of ['P05', 'P09', 'P11', 'P13', 'P17', 'P19', 'P25', 'P41']) expect([page, canPage(alumnus, page)]).toEqual([page, false])
    const app = createApp(createMemoryRepository(), { authStore: createMemoryAuthStore({ users: [alumnus], credentials: { 'ALUMNI-TEST': hashPassword(seedPassword) } }) })
    const agent = request.agent(app)
    expect((await agent.post('/api/auth/sign-in').send({ emailOrId: 'alumnus@example.com', password: seedPassword })).status).toBe(200)
    const session = (await agent.get('/api/session')).body
    expect(session.user.roles).toEqual(['alumni'])
    expect(session.roleLabels.alumni).toBe('Alumni')
    expect((await agent.get('/api/pages/P03')).status).toBe(200)
    expect((await agent.get('/api/pages/P04')).status).toBe(200)
  })
})

describe('portal page IDs', () => {
  it('accepts P55 to P99 for the portals, and refuses a page no permission opens (P56, not built yet)', async () => {
    for (const id of ['P01', 'P54', 'P55', 'P99']) expect([id, pageIdSchema.safeParse(id).success]).toEqual([id, true])
    for (const id of ['P00', 'P100', 'P5', 'p55']) expect([id, pageIdSchema.safeParse(id).success]).toEqual([id, false])
    const app = createApp(createMemoryRepository())
    const agent = request.agent(app)
    expect((await agent.post('/api/auth/sign-in').send({ emailOrId: 'QCU-STU-IT-A', password: seedPassword })).status).toBe(200)
    expect((await agent.get('/api/pages/P56')).status).toBe(403)
  })
})

describe('portal files', () => {
  it('accepts each portal its own file types and sizes', () => {
    const mb = 1024 * 1024
    expect(portalFileProblem('archive', { fileName: 'paper.pdf', contentType: 'application/pdf', size: 20 * mb })).toBeUndefined()
    expect(portalFileProblem('archive', { fileName: 'paper.pdf', contentType: 'application/pdf', size: 20 * mb + 1 })).toBe('The file is larger than 20 MB.')
    expect(portalFileProblem('archive', { fileName: 'paper.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: mb })).toBe("This file type isn't accepted here. Use PDF.")
    expect(portalFileProblem('requests', { fileName: 'id.JPG', contentType: 'image/jpeg', size: mb })).toBeUndefined()
    expect(portalFileProblem('requests', { fileName: 'id.png', contentType: 'image/jpeg', size: mb })).toMatch(/isn't accepted/)
    expect(portalFileProblem('laboratory', { fileName: 'scope.webp', contentType: 'image/webp', size: 0 })).toBe('The file is empty.')
    expect(portalFileProblem('documents', { fileName: 'form.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 25 * mb })).toBeUndefined()
  })

  it('stores them under materials/, the only folder the API may write', () => {
    expect(portalFileKey('archive', 'PAPER-1', 'FILE-1', 'Our Capstone (final).pdf')).toBe('materials/archive/PAPER-1/FILE-1/Our_Capstone_final_.pdf')
    expect(portalFileKey('requests', '../x', 'f', 'a.pdf').startsWith('materials/requests/')).toBe(true)
    expect(portalFileKey('requests', '../x', 'f', 'a.pdf')).not.toContain('/../')
  })
})

describe('the daily scheduled job', () => {
  it('recognises only the scheduler event', () => {
    expect(isScheduledEvent({ source: 'accs.scheduler', task: 'daily' })).toBe(true)
    for (const event of [undefined, null, {}, { source: 'aws.events' }, { source: 'accs.scheduler', task: 'hourly' }, { httpMethod: 'GET', path: '/api/health' }]) expect(isScheduledEvent(event)).toBe(false)
  })

  it('runs every task in order, and one failing task does not stop the others', async () => {
    const order: string[] = []
    const tasks: DailyTask[] = [
      { name: 'first', run: async () => { order.push('first'); return 2 } },
      { name: 'broken', run: async () => { order.push('broken'); throw new Error('Table not found') } },
      { name: 'last', run: async () => { order.push('last'); return 0 } },
    ]
    const now = new Date('2026-12-10T23:00:00.000Z')
    const result = await runDailyJob(createMemoryRepository(), now, tasks)
    expect(order).toEqual(['first', 'broken', 'last'])
    expect(result).toEqual({ task: 'daily', at: '2026-12-10T23:00:00.000Z', results: [{ name: 'first', done: 2 }, { name: 'broken', error: 'Table not found' }, { name: 'last', done: 0 }] })
    expect(await runDailyJob(createMemoryRepository(), now, [])).toEqual({ task: 'daily', at: '2026-12-10T23:00:00.000Z', results: [] })
  })

  it('runs on the app, with the stored accounts laid over its repository first', async () => {
    const repository = createMemoryRepository()
    const alumnus = newUser('ALUMNI-JOB', 'Job Alumnus', ['alumni'], { email: 'job.alumnus@example.com' }) as User
    const app = createApp(repository, { authStore: createMemoryAuthStore({ users: [alumnus] }) })
    const result = await (app.locals.runDaily as RunDaily)(new Date('2026-12-10T23:00:00.000Z'))
    // The laboratory reminders are the daily task (lab.ts); the seeded loans are not due on this date.
    expect(result).toEqual({ task: 'daily', at: '2026-12-10T23:00:00.000Z', results: [{ name: 'laboratory reminders', done: expect.any(Number) }] })
    expect(repository.read().users.some((u) => u.id === 'ALUMNI-JOB')).toBe(true)
  })

  it('is run by the Lambda handler for the scheduler event, without going through Express', async () => {
    const { handler } = await import('../src/lambda.js')
    const result = await handler({ source: 'accs.scheduler', task: 'daily' } as never, {} as never) as unknown as { task: string; results: unknown[] }
    expect(result).toMatchObject({ task: 'daily', results: [{ name: 'laboratory reminders', done: 0 }] })
  })
})
