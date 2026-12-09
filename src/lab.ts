import { z } from 'zod'
import { canPage, hasPermission, hasRole, pageTitles, scopeLabel } from './access.js'
import type { ActionRequest, PageQuery, User } from './schemas.js'
import { ApiError, audit, campusNow, conflict, deny, unavailable } from './services.js'
import type { Database, Equipment, Loan, Repository, UnitOfWork } from './store.js'

/**
 * Lab Equipment (proposal portal, 9 December 2026). The CCS laboratory staff keep the equipment list on P56 and decide
 * loans; students, organizations and faculty borrow on P57. A loan is requested, approved (the item is reserved), handed
 * over (borrowed), and returned, with the condition it came back in. Damage opens a repair; a fixed item is available
 * again, a written-off one retired. The daily job reminds borrowers the day before, on, and after the due date.
 */
export const labPageId = 'P56'
export const borrowPageId = 'P57'
export const labRules = { maxDays: 14, maxOpenLoans: 3 } as const
const staffActions = ['saveEquipment', 'retireEquipment', 'approveLoan', 'rejectLoan', 'handOverLoan', 'returnLoan', 'reportDamage', 'resolveRepair'] as const
const borrowerActions = ['requestLoan', 'cancelLoan'] as const
type LabAction = (typeof staffActions)[number] | (typeof borrowerActions)[number]
export const isLabAction = (action: string): action is LabAction => ([...staffActions, ...borrowerActions] as readonly string[]).includes(action)

const reads = ['equipment', 'loans'] as const
const writes = ['equipment', 'loans', 'notifications', 'audit'] as const
const now = () => new Date().toISOString()
const open: readonly Loan['status'][] = ['requested', 'approved', 'borrowed']
const conditions = ['Good', 'Fair', 'Damaged'] as const
export const equipmentCategories = ['Computer', 'Projector', 'Peripheral', 'Networking', 'Electronics kit', 'Tool', 'Other'] as const

/** A campus date (YYYY-MM-DD) `days` later. */
export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
/** The campus date (UTC+8) of an instant. */
export const campusDate = (at: Date) => new Date(at.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
const isOverdue = (loan: Loan, today: string) => loan.status === 'borrowed' && loan.due < today
const dateIssue = (path: string, message: string) => new z.ZodError([{ code: 'custom', path: [path], message, input: undefined }])

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date such as 2026-12-10.').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Choose a real date.')
const text = (max: number, label: string) => z.string().trim().min(2, `Enter ${label}.`).max(max, `Use at most ${max} characters.`)
const schemas = {
  saveEquipment: z.object({ tag: z.string().trim().min(2, 'Enter the property tag.').max(40, 'Use at most 40 characters.'), name: text(120, 'the name'), category: z.enum(equipmentCategories, 'Choose a category.'), location: text(80, 'where it is kept'), condition: z.enum(conditions, 'Choose its condition.').default('Good'), borrowable: z.boolean().default(true), notes: z.string().trim().max(500, 'Use at most 500 characters.').optional() }).strict(),
  reason: z.object({ reason: text(500, 'a reason') }).strict(),
  returnLoan: z.object({ condition: z.enum(conditions, 'Choose the condition it came back in.'), note: z.string().trim().max(500, 'Use at most 500 characters.').optional() }).strict(),
  reportDamage: z.object({ description: text(500, 'what is damaged') }).strict(),
  resolveRepair: z.object({ repairId: z.string().min(1).max(64), outcome: z.enum(['fixed', 'writtenOff'], 'Choose fixed or written off.'), resolution: text(500, 'what was done') }).strict(),
  requestLoan: z.object({ equipmentId: z.string().min(1).max(64), from: day, due: day, purpose: text(300, 'what it is for') }).strict(),
}

const isStaff = (user: User) => hasPermission(user, 'lab.manage')
const canBorrow = (user: User) => hasPermission(user, 'lab.borrow')
const nameOf = (db: Database, id: string) => db.users.find((u) => u.id === id)?.name ?? 'Former account'
const find = <T extends { id: string }>(items: T[], id: string | undefined) => { const item = items.find((entry) => entry.id === id); if (!item) throw unavailable(); return item }
/** What an item's status is once nothing holds it: reserved if another approved loan waits for it. */
const settled = (db: Database, item: Equipment, except?: string): Equipment['status'] => db.loans.some((l) => l.equipmentId === item.id && l.id !== except && l.status === 'approved') ? 'reserved' : 'available'
const overlaps = (a: { from: string; due: string }, b: { from: string; due: string }) => a.from <= b.due && b.from <= a.due

function loanView(db: Database, loan: Loan, today: string, staff: boolean) {
  const item = db.equipment.find((e) => e.id === loan.equipmentId)
  return {
    id: loan.id, equipment: item ? { id: item.id, tag: item.tag, name: item.name } : { id: loan.equipmentId, tag: '', name: 'Removed item' },
    purpose: loan.purpose, from: loan.from, due: loan.due, status: loan.status, overdue: isOverdue(loan, today), at: loan.at,
    ...(loan.returnedCondition ? { returnedCondition: loan.returnedCondition } : {}),
    ...(staff ? { borrower: { id: loan.borrowerId, name: nameOf(db, loan.borrowerId), role: db.users.find((u) => u.id === loan.borrowerId)?.roles.join(', ') ?? '' } } : {}),
    history: loan.history.map((h) => ({ at: h.at, by: nameOf(db, h.by), action: h.action, ...(h.note ? { note: h.note } : {}) })),
  }
}
function itemView(db: Database, item: Equipment, today: string, staff: boolean) {
  const holding = db.loans.filter((l) => l.equipmentId === item.id && (l.status === 'approved' || l.status === 'borrowed')).sort((a, b) => a.from.localeCompare(b.from))
  return {
    id: item.id, tag: item.tag, name: item.name, category: item.category, location: item.location, condition: item.condition, status: item.status, borrowable: item.borrowable,
    ...(item.notes ? { notes: item.notes } : {}),
    // Borrowers see the dates it is taken, not by whom.
    booked: holding.map((l) => ({ from: l.from, due: l.due, status: l.status, overdue: isOverdue(l, today), ...(staff ? { loanId: l.id, borrower: nameOf(db, l.borrowerId) } : {}) })),
    ...(staff ? { repairs: item.repairs.map((r) => ({ ...r, reportedBy: nameOf(db, r.reportedBy), ...(r.resolvedBy ? { resolvedBy: nameOf(db, r.resolvedBy) } : {}) })), updatedAt: item.updatedAt } : {}),
  }
}

const done = (pageId: string, user: User, data: Record<string, unknown>) =>
  JSON.parse(JSON.stringify({ pageId, title: pageTitles[pageId], scope: scopeLabel(user), data })) as { pageId: string; title: string; scope: string; data: Record<string, unknown> }
const matchesItem = (item: Equipment, q?: string) => !q || [item.tag, item.name, item.category, item.location, item.notes ?? ''].some((t) => t.toLowerCase().includes(q.trim().toLowerCase()))

/** P56 (staff) and P57 (borrowers). Filters: `q`, `category`, `status`; `id` opens one item (P56) or one of your loans (P57). */
export function labPage(repo: Repository, user: User, pageId: string, query: PageQuery = {}) {
  if (!canPage(user, pageId)) return Promise.reject(new ApiError(403, "This page isn't available to your role."))
  return repo.view((unit) => {
    const db = unit.read()
    const today = campusNow().date
    if (pageId === labPageId) {
      const items = db.equipment.filter((item) => matchesItem(item, query.q) && (!query.category || item.category === query.category) && (!query.status || item.status === query.status)).sort((a, b) => a.tag.localeCompare(b.tag))
      const loans = [...db.loans].sort((a, b) => b.at.localeCompare(a.at))
      const view = (l: Loan) => loanView(db, l, today, true)
      const data: Record<string, unknown> = {
        stats: {
          items: db.equipment.filter((e) => e.status !== 'retired').length, available: db.equipment.filter((e) => e.status === 'available' && e.borrowable).length,
          borrowed: db.equipment.filter((e) => e.status === 'borrowed').length, overdue: db.loans.filter((l) => isOverdue(l, today)).length,
          waiting: db.loans.filter((l) => l.status === 'requested').length, inRepair: db.equipment.filter((e) => e.status === 'repair').length,
        },
        equipment: items.map((item) => itemView(db, item, today, true)),
        requests: loans.filter((l) => l.status === 'requested').reverse().map(view),
        toHandOver: loans.filter((l) => l.status === 'approved').sort((a, b) => a.from.localeCompare(b.from)).map(view),
        borrowed: loans.filter((l) => l.status === 'borrowed').sort((a, b) => a.due.localeCompare(b.due)).map(view),
        history: loans.filter((l) => !open.includes(l.status)).slice(0, 50).map(view),
        categories: [...equipmentCategories], conditions: [...conditions],
      }
      if (query.id) data.record = itemView(db, find(db.equipment, query.id), today, true)
      return done(pageId, user, data)
    }
    const mine = db.loans.filter((l) => l.borrowerId === user.id).sort((a, b) => b.at.localeCompare(a.at))
    const items = db.equipment.filter((item) => item.borrowable && item.status !== 'retired' && matchesItem(item, query.q) && (!query.category || item.category === query.category)).sort((a, b) => a.name.localeCompare(b.name) || a.tag.localeCompare(b.tag))
    const data: Record<string, unknown> = {
      equipment: items.map((item) => itemView(db, item, today, false)),
      loans: mine.map((l) => loanView(db, l, today, false)),
      rules: { ...labRules, earliest: today },
      categories: [...new Set(items.map((i) => i.category))].sort(),
    }
    if (query.id) { const loan = mine.find((l) => l.id === query.id); if (!loan) throw unavailable(); data.record = loanView(db, loan, today, false) }
    return done(pageId, user, data)
  }, reads)
}

type Notice = { recipientId: string; title: string; body: string; pageId: string; recordId: string }
function notifyAll(unit: UnitOfWork, notices: Notice[], urgent = false, at = now()) {
  const db = unit.read()
  for (const n of notices) db.notifications.push({ id: unit.nextId('NOTIF'), kind: 'laboratory', priority: urgent ? 'urgent' : 'normal', at, read: false, ...n })
}
/** Lab notices go to the laboratory staff only, not to other CCS Staff accounts such as the office personnel (9 December 2026). */
export const labOffice = 'CCS Computer Laboratory'
const staffIds = (db: Database) => db.users.filter((u) => u.active && u.office === labOffice && hasRole(u, 'staff') && hasPermission(u, 'lab.manage')).map((u) => u.id)
const step = (loan: Loan, user: User, action: string, note?: string) => { const at = now(); loan.history.push({ at, by: user.id, action, ...(note ? { note } : {}) }); loan.updatedAt = at }

function runLabAction(unit: UnitOfWork, user: User, pageId: string, request: ActionRequest) {
  const db = unit.read()
  const today = campusNow().date
  const action = request.action as LabAction
  const staffAction = (staffActions as readonly string[]).includes(action)
  if (staffAction ? pageId !== labPageId || !isStaff(user) : pageId !== borrowPageId || !canBorrow(user)) throw deny()
  const at = now()
  const ok = (message: string, record?: unknown) => ({ ok: true as const, message, ...(record === undefined ? {} : { record }) })
  const loanFor = () => find(db.loans, request.recordId)
  const itemOf = (loan: Loan) => find(db.equipment, loan.equipmentId)
  switch (action) {
    case 'requestLoan': {
      const p = schemas.requestLoan.parse(request.payload)
      const item = db.equipment.find((e) => e.id === p.equipmentId)
      if (!item || !item.borrowable || item.status === 'retired') throw unavailable()
      if (item.status === 'repair') throw conflict('This item is being repaired. Choose another one or try again later.')
      if (p.from < today) throw dateIssue('from', 'Choose today or a later date.')
      if (p.due < p.from) throw dateIssue('due', 'The return date is on or after the borrow date.')
      if (p.due > addDays(p.from, labRules.maxDays - 1)) throw dateIssue('due', `Borrow for at most ${labRules.maxDays} days.`)
      const mine = db.loans.filter((l) => l.borrowerId === user.id && open.includes(l.status))
      if (mine.some((l) => l.equipmentId === item.id)) throw conflict('You already have a request or loan for this item.')
      if (mine.length >= labRules.maxOpenLoans) throw conflict(`You can have at most ${labRules.maxOpenLoans} requests and loans at a time.`)
      const taken = db.loans.find((l) => l.equipmentId === item.id && (l.status === 'approved' || l.status === 'borrowed') && overlaps(l, p))
      if (taken) throw conflict(`This item is taken from ${taken.from} to ${taken.due}. Choose other dates.`)
      const loan: Loan = { id: unit.nextId('LOAN'), equipmentId: item.id, borrowerId: user.id, purpose: p.purpose, from: p.from, due: p.due, status: 'requested', at, updatedAt: at, history: [{ at, by: user.id, action: 'Requested' }] }
      db.loans.push(loan)
      notifyAll(unit, staffIds(db).map((id) => ({ recipientId: id, title: 'New borrow request', body: `${user.name} asks to borrow ${item.name} (${item.tag}) from ${p.from} to ${p.due}.`, pageId: labPageId, recordId: item.id })))
      audit(unit, user, 'Equipment loan requested', 'laboratory', loan.id)
      return ok('Request sent. The laboratory staff will approve it or tell you why not.', loanView(db, loan, today, false))
    }
    case 'cancelLoan': {
      const loan = loanFor()
      if (loan.borrowerId !== user.id) throw unavailable()
      if (loan.status !== 'requested' && loan.status !== 'approved') throw conflict('Only a request that has not been handed over can be cancelled.')
      const item = itemOf(loan)
      loan.status = 'cancelled'; step(loan, user, 'Cancelled')
      if (item.status === 'reserved') item.status = settled(db, item, loan.id)
      audit(unit, user, 'Equipment loan cancelled', 'laboratory', loan.id)
      return ok('Request cancelled.', loanView(db, loan, today, false))
    }
    case 'approveLoan': {
      const loan = loanFor()
      if (loan.status !== 'requested') throw conflict('Only a waiting request can be approved.')
      const item = itemOf(loan)
      if (item.status === 'repair' || item.status === 'retired') throw conflict('This item is not available: it is being repaired or retired.')
      if (loan.due < today) throw conflict('The return date has passed. Reject the request instead.')
      const taken = db.loans.find((l) => l.id !== loan.id && l.equipmentId === item.id && (l.status === 'approved' || l.status === 'borrowed') && overlaps(l, loan))
      if (taken) throw conflict(`This item is already taken from ${taken.from} to ${taken.due} (${nameOf(db, taken.borrowerId)}).`)
      loan.status = 'approved'; step(loan, user, 'Approved')
      if (item.status === 'available') item.status = 'reserved'
      item.updatedAt = at
      notifyAll(unit, [{ recipientId: loan.borrowerId, title: 'Borrow request approved', body: `${item.name} (${item.tag}) is reserved for you from ${loan.from}. Pick it up at ${item.location}.`, pageId: borrowPageId, recordId: loan.id }])
      audit(unit, user, 'Equipment loan approved', 'laboratory', loan.id)
      return ok('Approved. The item is reserved for the borrower.', loanView(db, loan, today, true))
    }
    case 'rejectLoan': {
      const loan = loanFor()
      if (loan.status !== 'requested' && loan.status !== 'approved') throw conflict('Only a request that has not been handed over can be rejected.')
      const { reason } = schemas.reason.parse(request.payload)
      const item = itemOf(loan)
      loan.status = 'rejected'; step(loan, user, 'Rejected', reason)
      if (item.status === 'reserved') item.status = settled(db, item, loan.id)
      notifyAll(unit, [{ recipientId: loan.borrowerId, title: 'Borrow request not approved', body: `${item.name} (${item.tag}): ${reason}`, pageId: borrowPageId, recordId: loan.id }])
      audit(unit, user, 'Equipment loan rejected', 'laboratory', loan.id, undefined, reason)
      return ok('Request rejected. The borrower was told why.', loanView(db, loan, today, true))
    }
    case 'handOverLoan': {
      const loan = loanFor()
      if (loan.status !== 'approved') throw conflict('Approve the request before handing the item over.')
      const item = itemOf(loan)
      if (item.status === 'borrowed') throw conflict('This item has not been returned by its last borrower yet.')
      if (item.status === 'repair' || item.status === 'retired') throw conflict('This item is not available: it is being repaired or retired.')
      loan.status = 'borrowed'; step(loan, user, 'Handed over')
      item.status = 'borrowed'; item.updatedAt = at
      audit(unit, user, 'Equipment handed over', 'laboratory', loan.id)
      return ok(`Handed over. It is due back on ${loan.due}.`, loanView(db, loan, today, true))
    }
    case 'returnLoan': {
      const loan = loanFor()
      if (loan.status !== 'borrowed') throw conflict('Only a borrowed item can be returned.')
      const p = schemas.returnLoan.parse(request.payload)
      const item = itemOf(loan)
      loan.status = 'returned'; loan.returnedCondition = p.condition; step(loan, user, 'Returned', [p.condition, p.note].filter(Boolean).join(': '))
      item.condition = p.condition; item.updatedAt = at
      if (p.condition === 'Damaged') {
        item.repairs.push({ id: unit.nextId('REPAIR'), reportedAt: at, reportedBy: user.id, description: p.note || 'Returned damaged.', loanId: loan.id, status: 'open' })
        item.status = 'repair'
      } else item.status = settled(db, item)
      audit(unit, user, 'Equipment returned', 'laboratory', loan.id)
      return ok(p.condition === 'Damaged' ? 'Returned damaged. A repair was opened for it.' : 'Returned.', loanView(db, loan, today, true))
    }
    case 'reportDamage': {
      const item = find(db.equipment, request.recordId)
      if (item.status === 'borrowed') throw conflict('This item is out on loan. Record the damage when it is returned.')
      if (item.status === 'retired') throw conflict('This item is retired.')
      const { description } = schemas.reportDamage.parse(request.payload)
      item.repairs.push({ id: unit.nextId('REPAIR'), reportedAt: at, reportedBy: user.id, description, status: 'open' })
      item.condition = 'Damaged'; item.status = 'repair'; item.updatedAt = at
      // Approved loans for it cannot be handed over now: their borrowers are told.
      const waiting = db.loans.filter((l) => l.equipmentId === item.id && l.status === 'approved')
      notifyAll(unit, waiting.map((l) => ({ recipientId: l.borrowerId, title: 'Reserved item under repair', body: `${item.name} (${item.tag}) needs repair. The laboratory staff will tell you when it is ready, or you can cancel and borrow another item.`, pageId: borrowPageId, recordId: l.id })))
      audit(unit, user, 'Equipment damage reported', 'laboratory', item.id)
      return ok('Damage recorded. The item is under repair and cannot be borrowed.', itemView(db, item, today, true))
    }
    case 'resolveRepair': {
      const item = find(db.equipment, request.recordId)
      const p = schemas.resolveRepair.parse(request.payload)
      const repair = find(item.repairs, p.repairId)
      if (repair.status !== 'open') throw conflict('This repair is already closed.')
      Object.assign(repair, { status: p.outcome, resolvedAt: at, resolvedBy: user.id, resolution: p.resolution })
      if (p.outcome === 'writtenOff') item.status = 'retired'
      else if (!item.repairs.some((r) => r.status === 'open')) { item.condition = 'Good'; item.status = settled(db, item) }
      item.updatedAt = at
      audit(unit, user, p.outcome === 'fixed' ? 'Equipment repaired' : 'Equipment written off', 'laboratory', item.id, undefined, p.resolution)
      return ok(p.outcome === 'fixed' ? 'Repair closed. The item can be borrowed again.' : 'Written off. The item is retired.', itemView(db, item, today, true))
    }
    case 'saveEquipment': {
      const p = schemas.saveEquipment.parse(request.payload)
      if (db.equipment.some((e) => e.tag.toLowerCase() === p.tag.toLowerCase() && e.id !== request.recordId)) throw dateIssue('tag', 'Another item has this property tag.')
      if (!request.recordId) {
        const item: Equipment = { id: unit.nextId('EQ'), ...p, status: p.condition === 'Damaged' ? 'repair' : 'available', at, updatedAt: at, repairs: p.condition === 'Damaged' ? [{ id: unit.nextId('REPAIR'), reportedAt: at, reportedBy: user.id, description: p.notes || 'Added as damaged.', status: 'open' }] : [] }
        if (!item.notes) delete item.notes
        db.equipment.push(item)
        audit(unit, user, 'Equipment added', 'laboratory', item.id)
        return ok('Item added.', itemView(db, item, today, true))
      }
      const item = find(db.equipment, request.recordId)
      // The condition follows returns and repairs; editing the details does not change it or the status.
      const { condition: _condition, ...details } = p
      Object.assign(item, details, { updatedAt: at })
      if (!p.notes) delete item.notes
      audit(unit, user, 'Equipment edited', 'laboratory', item.id)
      return ok('Item saved.', itemView(db, item, today, true))
    }
    case 'retireEquipment': {
      const item = find(db.equipment, request.recordId)
      if (item.status === 'retired') throw conflict('This item is already retired.')
      if (db.loans.some((l) => l.equipmentId === item.id && (l.status === 'approved' || l.status === 'borrowed'))) throw conflict('This item is reserved or out on loan. Settle that loan first.')
      const { reason } = schemas.reason.parse(request.payload)
      item.status = 'retired'; item.updatedAt = at
      item.notes = [item.notes, `Retired: ${reason}`].filter(Boolean).join(' ')
      audit(unit, user, 'Equipment retired', 'laboratory', item.id, undefined, reason)
      return ok('Item retired. It no longer appears for borrowing.', itemView(db, item, today, true))
    }
  }
}

export function labAction(repo: Repository, user: User, pageId: string, request: ActionRequest) {
  return repo.transact((unit) => runLabAction(unit, user, pageId, request), writes)
}

/**
 * The daily reminders: a borrower hears the day before an item is due, on the due date, and every day it is overdue;
 * each laboratory staff member gets one overdue summary a day. `remindedOn` keeps a rerun on the same day silent.
 */
export async function sendLabReminders(repo: Repository, at: Date) {
  const today = campusDate(at)
  const stamp = at.toISOString()
  return repo.transact((unit) => {
    const db = unit.read()
    let sent = 0
    for (const loan of db.loans.filter((l) => l.status === 'borrowed' && l.remindedOn !== today)) {
      const item = db.equipment.find((e) => e.id === loan.equipmentId)
      const what = item ? `${item.name} (${item.tag})` : 'The item you borrowed'
      const notice = loan.due === addDays(today, 1) ? { title: 'Equipment due tomorrow', body: `${what} is due back tomorrow, ${loan.due}.` }
        : loan.due === today ? { title: 'Equipment due today', body: `${what} is due back today. Return it to ${item?.location ?? 'the laboratory'}.` }
        : loan.due < today ? { title: 'Equipment overdue', body: `${what} was due on ${loan.due}. Return it to ${item?.location ?? 'the laboratory'} as soon as you can.` } : undefined
      if (!notice) continue
      notifyAll(unit, [{ recipientId: loan.borrowerId, pageId: borrowPageId, recordId: loan.id, ...notice }], loan.due < today, stamp)
      loan.remindedOn = today
      sent++
    }
    const overdue = db.loans.filter((l) => isOverdue(l, today))
    // One summary per staff member per campus day, however often the job runs.
    const summarized = new Set(db.notifications.filter((n) => n.kind === 'laboratory' && n.title === 'Overdue equipment' && campusDate(new Date(n.at)) === today).map((n) => n.recipientId))
    const staff = overdue.length ? staffIds(db).filter((id) => !summarized.has(id)) : []
    notifyAll(unit, staff.map((id) => ({ recipientId: id, title: 'Overdue equipment', body: `${overdue.length} ${overdue.length === 1 ? 'item is' : 'items are'} overdue. Follow up with the borrowers.`, pageId: labPageId, recordId: overdue[0]!.equipmentId })), false, stamp)
    sent += staff.length
    return sent
  }, ['equipment', 'loans', 'notifications'])
}
