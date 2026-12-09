// QA v5 C16: the records list follows the viewer's scope. A Chair sees only their program; the Dean sees every CCS
// student. (Guidance, which listed only students with a case at the office, was removed on 8 December 2026.)
import request from 'supertest'
import { beforeEach, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryRepository } from '../src/store.js'
import { seedPassword, setUpAuthStore } from './helpers.js'

let app: ReturnType<typeof createApp>
beforeEach(() => { app = createApp(createMemoryRepository(), { authStore: setUpAuthStore() }) })

async function students(id: string) {
  const agent = request.agent(app)
  expect((await agent.post('/api/auth/sign-in').send({ emailOrId: id, password: seedPassword })).status).toBe(200)
  return (await agent.get('/api/pages/P33')).body.data.students as { program?: string }[]
}

it('a Chair lists only students of their own program', async () => {
  for (const [id, program] of [['QCU-CHAIR-IT', 'BSIT'], ['QCU-CHAIR-CS', 'BSCS']]) {
    const list = await students(id)
    expect(list.length).toBeGreaterThan(0)
    expect(list.every((s) => s.program === program)).toBe(true)
  }
})

it('the Dean lists the students of every program', async () => {
  const programs = new Set((await students('QCU-FAC-PAULA-DELACRUZ')).map((s) => s.program))
  expect([...programs]).toEqual(expect.arrayContaining(['BSIT', 'BSCS']))
})
