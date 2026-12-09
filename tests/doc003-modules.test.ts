import { readFileSync } from 'node:fs'
import request from 'supertest'
import { describe, expect, it } from 'vitest'

import { createApp } from '../src/app.js'
import { createMemoryRepository } from '../src/store.js'
import { setUpAuthStore } from './helpers.js'

// DOC003_MODULE-INVENTORY.xlsm (Module Inventory sheet), with each module's pages taken from the docs/pages Modules rows.
type Module = { id: string; role: string; name: string; pages: string[] }
const { modules } = JSON.parse(readFileSync(new URL('./fixtures/doc003-modules.json', import.meta.url), 'utf8')) as { modules: Module[] }

const accounts: Record<string, string> = { student: 'QCU-STU-IT-A', organization: 'QCU-ORG', professor: 'QCU-PROF-IT', chair: 'QCU-CHAIR-IT', dean: 'QCU-FAC-PAULA-DELACRUZ', administrator: 'ACCS-ADMIN' }
// 8 December 2026: the Guidance and OSAS roles were removed and their modules (case handling, offenses, Good Moral,
// restrictions) moved to the Dean.
const ownerOf = (role: string) => (role === 'guidance' || role === 'osas' ? 'dean' : role)

describe('DOC003 module inventory', () => {
  it('has the 55 modules per role group in the inventory (the 58 of DOC003 without the President’s Office and CCS Staff)', () => {
    const counts: Record<string, number> = {}
    for (const m of modules) counts[m.id.split('-')[0]] = (counts[m.id.split('-')[0]] ?? 0) + 1
    expect(modules).toHaveLength(55)
    expect(counts).toEqual({ ALL: 5, STU: 12, ORG: 2, PRO: 8, CHR: 7, DEAN: 6, ADM: 6, GUD: 5, OSAS: 4 })
  })

  for (const module of modules) {
    const roles = module.role === 'all' ? Object.keys(accounts) : [ownerOf(module.role)]
    it(`${module.id} ${module.name}: owning role reaches at least one module page`, async () => {
      expect(module.pages.length).toBeGreaterThan(0)
      const app = createApp(createMemoryRepository(), { authStore: setUpAuthStore() })
      for (const role of roles) {
        const agent = request.agent(app)
        expect((await agent.post('/api/auth/sign-in').send({ emailOrId: accounts[role], password: 'Accs@Qcu2026!' })).status).toBe(200)
        const { allowedPages } = (await agent.get('/api/session')).body as { allowedPages: string[] }
        const reachable = module.pages.filter((page) => allowedPages.includes(page))
        expect(reachable, `${role} has no page for ${module.id}`).not.toHaveLength(0)
      }
    })
  }
})
