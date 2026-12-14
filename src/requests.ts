import { ulid } from './ids.js'
import { z } from 'zod'
import { canPage, hasPermission, hasRole, pageTitles, scopeLabel } from './access.js'
import { portalFileKey, portalFileProblem, portalFiles, uploadUrlSeconds, type MaterialStorage } from './material-storage.js'
import type { ActionRequest, PageQuery, User } from './schemas.js'
import { ApiError, audit, conflict, deny, unavailable } from './services.js'
import type { Database, Repository, RequestAttachments, RequestField, RequestFile, RequestFiler, RequestStatus, RequestStep, RequestStepRole, RequestType, ServiceRequest, UnitOfWork } from './store.js'

/**
 * Request Forms (proposal, Phase 5, 9 December 2026).
 * - P61 Requests: students, alumni and organizations pick a request type, fill in its form and submit. They follow each
 *   request's status (submitted, under review, needs revision, approved, rejected, completed) and can withdraw it.
 * - P62 Request queue: each request goes through its type's approvers in order: the filer's adviser, the Program Chair
 *   of the filer's program, the CCS Secretary, the Dean. Whoever holds the current step approves it, returns it for
 *   revision, or rejects it. Once every step approves, the Dean or the Secretary marks it completed (for instance,
 *   forwarded to the Registrar): final decisions on official records stay with the university offices.
 * - P63 Request forms: the Dean and the Secretary set request types up. The shipped types are samples until the college
 *   confirms its real forms.
 */
export const requestsPageId = 'P61'
export const queuePageId = 'P62'
export const formsPageId = 'P63'
const requestActions = ['submitRequest', 'resubmitRequest', 'withdrawRequest', 'approveRequest', 'returnRequest', 'rejectRequest', 'completeRequest', 'saveRequestType', 'setRequestTypeActive', 'deleteRequestType'] as const
type RequestAction = (typeof requestActions)[number]
export const isRequestAction = (action: string): action is RequestAction => (requestActions as readonly string[]).includes(action)
const actionPage: Record<RequestAction, string> = {
  submitRequest: requestsPageId, resubmitRequest: requestsPageId, withdrawRequest: requestsPageId,
  approveRequest: queuePageId, returnRequest: queuePageId, rejectRequest: queuePageId, completeRequest: queuePageId,
  saveRequestType: formsPageId, setRequestTypeActive: formsPageId, deleteRequestType: formsPageId,
}

const reads = ['requestTypes', 'serviceRequests', 'requestFiles'] as const
const writes = ['requestTypes', 'serviceRequests', 'requestFiles', 'notifications', 'audit'] as const
export const attachmentLabels: Record<RequestAttachments, string> = { none: 'No files', optional: 'Files if the filer wants', required: 'At least one file' }
const attachmentsOf = (item: { attachments?: RequestAttachments }): RequestAttachments => item.attachments ?? 'optional'
const maxFiles = portalFiles.requests.perRecord
const now = () => new Date().toISOString()
export const stepLabels: Record<RequestStepRole, string> = { adviser: 'Adviser', chair: 'Program Chair', secretary: 'CCS Secretary', dean: 'Dean' }
export const filerLabels: Record<RequestFiler, string> = { student: 'Students', alumni: 'Alumni', organization: 'Organizations' }
export const fieldKinds: Record<RequestField['kind'], string> = { text: 'Short answer', longText: 'Paragraph', choice: 'Choose one', date: 'Date', number: 'Number' }
const openStatuses: readonly RequestStatus[] = ['submitted', 'underReview', 'needsRevision']
const textLimits = { text: 200, longText: 2000 } as const

const optionalText = (max: number) => z.string().trim().max(max, `Use at most ${max} characters.`).optional().transform((value) => value || undefined)
const fieldSchema = z.object({
  key: z.string().regex(/^[a-z][A-Za-z0-9]{0,31}$/, 'Use a short key such as subjectCode.'),
  label: z.string().trim().min(2, 'Write the question.').max(200, 'Use at most 200 characters.'),
  kind: z.enum(['text', 'longText', 'choice', 'date', 'number'], 'Choose the kind of answer.'),
  options: z.array(z.string().trim().min(1, 'Write the choice.').max(100, 'Use at most 100 characters.')).max(20, 'Use at most 20 choices.').optional(),
  required: z.boolean().default(true),
  help: optionalText(200),
}).strict()
const typeSchema = z.object({
  name: z.string().trim().min(3, 'Enter the name.').max(100, 'Use at most 100 characters.'),
  description: z.string().trim().min(3, 'Say what the request is for.').max(500, 'Use at most 500 characters.'),
  filers: z.array(z.enum(['student', 'alumni', 'organization'], 'Choose who can file it.')).min(1, 'Choose who can file it.'),
  steps: z.array(z.enum(['adviser', 'chair', 'secretary', 'dean'], 'Choose an approver.')).min(1, 'Add at least one approver.').max(4, 'Use each approver at most once.'),
  fields: z.array(fieldSchema).min(1, 'Add at least one question.').max(20, 'Use at most 20 questions.'),
  attachments: z.enum(['none', 'optional', 'required'], 'Choose whether it takes files.').default('optional'),
  attachmentHint: optionalText(200),
}).strict()
const fileIds = z.array(z.string().min(1).max(64)).max(maxFiles, `Attach at most ${maxFiles} files.`).default([]).refine((ids) => new Set(ids).size === ids.length, 'Attach each file once.')
const schemas = {
  submit: z.object({ typeId: z.string().min(1).max(64), answers: z.record(z.string(), z.unknown()).default({}), fileIds }).strict(),
  answers: z.object({ answers: z.record(z.string(), z.unknown()).default({}), fileIds }).strict(),
  upload: z.object({ fileName: z.string().trim().min(1, 'Choose a file.').max(200), contentType: z.string().trim().min(1).max(100), size: z.number().int().nonnegative() }).strict(),
  note: z.object({ note: optionalText(500) }).strict(),
  active: z.object({ active: z.boolean('Choose open or closed.') }).strict(),
  reason: z.object({ reason: z.string({ error: 'Write a reason.' }).trim().min(3, 'Write a reason.').max(500, 'Use at most 500 characters.') }),
}
const issue = (path: (string | number)[], message: string) => ({ code: 'custom' as const, path, message, input: undefined })

/** The cross-field rules of a request type, checked once the fields themselves are valid. */
function checkType(type: z.infer<typeof typeSchema>) {
  const issues = []
  if (new Set(type.steps).size !== type.steps.length) issues.push(issue(['steps'], 'Use each approver at most once.'))
  // The last word on a request is the college's: every type ends with the Dean or the Secretary.
  if (!type.steps.some((s) => s === 'dean' || s === 'secretary')) issues.push(issue(['steps'], 'Include the Dean or the CCS Secretary as an approver.'))
  const keys = new Set<string>()
  type.fields.forEach((field, i) => {
    if (keys.has(field.key)) issues.push(issue(['fields', i, 'key'], 'Each question needs its own key.'))
    keys.add(field.key)
    if (field.kind === 'choice' && (field.options?.length ?? 0) < 2) issues.push(issue(['fields', i, 'options'], 'Give at least two choices.'))
  })
  if (issues.length) throw new z.ZodError(issues)
  const { attachmentHint, ...rest } = type
  // A hint only means something when the type takes files; leave the key out otherwise (responses refuse undefined).
  return { ...rest, ...(attachmentHint && type.attachments !== 'none' ? { attachmentHint } : {}), filers: [...new Set(type.filers)], fields: type.fields.map((f): RequestField => ({ key: f.key, label: f.label, kind: f.kind, required: f.required, ...(f.kind === 'choice' ? { options: f.options } : {}), ...(f.help ? { help: f.help } : {}) })) }
}

const realDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d)
/** Checks answers against a form: required answers present, choices from the list, real dates and numbers, no extra keys. */
export function checkAnswers(fields: RequestField[], given: Record<string, unknown>): Record<string, string> {
  const issues = []
  const answers: Record<string, string> = {}
  for (const key of Object.keys(given)) if (!fields.some((f) => f.key === key)) issues.push(issue(['answers', key], 'This is not a question on the form.'))
  for (const field of fields) {
    const raw = given[field.key]
    if (raw !== undefined && typeof raw !== 'string') { issues.push(issue(['answers', field.key], 'Answer with text.')); continue }
    const value = (raw ?? '').trim()
    if (!value) { if (field.required) issues.push(issue(['answers', field.key], 'Answer this question.')); continue }
    const problem = field.kind === 'choice' ? (field.options ?? []).includes(value) ? undefined : 'Choose one of the choices.'
      : field.kind === 'date' ? realDate(value) ? undefined : 'Choose a real date.'
      : field.kind === 'number' ? /^\d{1,7}(\.\d{1,2})?$/.test(value) ? undefined : 'Enter a number such as 3 or 2.5.'
      : value.length > textLimits[field.kind] ? `Use at most ${textLimits[field.kind]} characters.` : undefined
    if (problem) issues.push(issue(['answers', field.key], problem))
    else answers[field.key] = value
  }
  if (issues.length) throw new z.ZodError(issues)
  return answers
}

const nameOf = (db: Database, id: string) => db.users.find((u) => u.id === id)?.name ?? 'Former account'
const find = <T extends { id: string }>(items: T[], id: string | undefined) => { const item = items.find((entry) => entry.id === id); if (!item) throw unavailable(); return item }
const canFile = (user: User, type: RequestType) => type.active && hasPermission(user, 'request.file') && type.filers.some((role) => hasRole(user, role))
const reviews = (user: User) => hasPermission(user, 'request.review')
const completes = (user: User) => reviews(user) && hasRole(user, 'dean', 'secretary')
const currentStep = (request: ServiceRequest) => request.steps.findIndex((step) => step.status === 'waiting')

/**
 * Who may act on a step: the filer's adviser, an active Chair of the filer's program, the Secretary, the Dean. When a
 * request has no adviser or no Chair to go to (an organization, a graduate, a program without a Chair), the Dean takes
 * that step, so a request never waits on nobody.
 */
function stepActors(db: Database, request: ServiceRequest, step: RequestStep) {
  const active = db.users.filter((u) => u.active)
  const filer = db.users.find((u) => u.id === request.filerId)
  const holders = step.role === 'adviser' ? active.filter((u) => !!filer?.adviserId && u.id === filer.adviserId && hasRole(u, 'professor', 'chair'))
    : step.role === 'chair' ? active.filter((u) => hasRole(u, 'chair') && !!request.program && u.program === request.program)
    : active.filter((u) => hasRole(u, step.role as 'secretary' | 'dean'))
  return (holders.length || step.role === 'secretary' || step.role === 'dean' ? holders : active.filter((u) => hasRole(u, 'dean'))).map((u) => u.id)
}
/** The people a request is waiting on now: the current step's holders while it is submitted or under review. */
function waitingOn(db: Database, request: ServiceRequest) {
  const i = currentStep(request)
  return (request.status === 'submitted' || request.status === 'underReview') && i >= 0 ? stepActors(db, request, request.steps[i]!) : []
}
/** Who sees a request in the queue: the Dean and the Secretary all; a Chair their program's; an adviser their advisees'; anyone it waits on or who acted on it. */
function sees(db: Database, user: User, request: ServiceRequest) {
  if (!reviews(user)) return false
  return hasRole(user, 'dean', 'secretary') || (hasRole(user, 'chair') && !!request.program && request.program === user.program)
    || db.users.find((u) => u.id === request.filerId)?.adviserId === user.id || request.steps.some((s) => s.by === user.id) || waitingOn(db, request).includes(user.id)
}

const fileView = (f: RequestFile) => ({ id: f.id, fileName: f.fileName, contentType: f.contentType, size: f.size })

/**
 * Attaches the chosen files to a request: each one uploaded and confirmed by this filer, and not on another request.
 * Files the request had that are not chosen again are dropped; their stored objects are returned for removal after commit.
 */
function attachFiles(db: Database, user: User, request: ServiceRequest, ids: string[]) {
  const mode = attachmentsOf(request)
  if (mode === 'none' && ids.length) throw new z.ZodError([issue(['fileIds'], 'This form takes no files.')])
  if (mode === 'required' && !ids.length) throw new z.ZodError([issue(['fileIds'], 'Attach at least one file.')])
  const chosen = ids.map((id) => {
    const file = db.requestFiles.find((f) => f.id === id && f.ownerId === user.id)
    if (!file || !file.ready || (file.requestId && file.requestId !== request.id)) throw new z.ZodError([issue(['fileIds'], 'A file is missing or not uploaded yet. Attach it again.')])
    return file
  })
  const dropped = db.requestFiles.filter((f) => f.requestId === request.id && !ids.includes(f.id))
  for (const file of dropped) db.requestFiles.splice(db.requestFiles.indexOf(file), 1)
  for (const file of chosen) file.requestId = request.id
  return dropped.map((f) => f.key)
}

function requestView(db: Database, user: User, request: ServiceRequest) {
  const i = currentStep(request)
  const waiting = (request.status === 'submitted' || request.status === 'underReview') && i >= 0
  const filer = db.users.find((u) => u.id === request.filerId)
  const mine = request.filerId === user.id
  const waitingFor = waiting ? stepLabels[request.steps[i]!.role] : request.status === 'needsRevision' ? (mine ? 'You' : 'The filer') : undefined
  return {
    id: request.id, typeId: request.typeId, typeName: request.typeName, status: request.status, at: request.at, updatedAt: request.updatedAt,
    ...(request.program ? { program: request.program } : {}),
    filer: { id: request.filerId, name: filer?.name ?? 'Former account', roles: filer?.roles ?? [], ...(filer?.studentId ? { studentId: filer.studentId } : {}), ...(filer?.section ? { section: filer.section } : {}), ...(filer?.year ? { year: filer.year } : {}) },
    fields: request.fields, answers: request.answers, attachments: attachmentsOf(request),
    files: db.requestFiles.filter((f) => f.requestId === request.id).map(fileView),
    steps: request.steps.map((step, n) => ({ role: step.role, label: stepLabels[step.role], status: step.status, current: waiting && n === i, ...(step.by ? { by: nameOf(db, step.by) } : {}), ...(step.at ? { at: step.at } : {}), ...(step.note ? { note: step.note } : {}) })),
    ...(waitingFor ? { waitingFor } : {}),
    canAct: waiting && reviews(user) && waitingOn(db, request).includes(user.id),
    canComplete: request.status === 'approved' && completes(user),
    canEdit: mine && request.status === 'needsRevision',
    canWithdraw: mine && openStatuses.includes(request.status),
    history: request.history.map((h) => ({ at: h.at, by: nameOf(db, h.by), action: h.action, ...(h.note ? { note: h.note } : {}) })),
  }
}
const typeView = (type: RequestType) => ({ ...type, attachments: attachmentsOf(type), stepLabels: type.steps.map((s) => stepLabels[s]) })

const done = (pageId: string, user: User, data: Record<string, unknown>) =>
  JSON.parse(JSON.stringify({ pageId, title: pageTitles[pageId], scope: scopeLabel(user), data })) as { pageId: string; title: string; scope: string; data: Record<string, unknown> }
const matches = (db: Database, request: ServiceRequest, q?: string) => !q || [request.id, request.typeName, nameOf(db, request.filerId), db.users.find((u) => u.id === request.filerId)?.studentId ?? ''].some((t) => t.toLowerCase().includes(q.trim().toLowerCase()))

/** P61 (filers), P62 (approvers; filters `status`, `type`, `program`, `q`) and P63 (form setup). `id` opens one request. */
export function requestPage(repo: Repository, user: User, pageId: string, query: PageQuery = {}) {
  if (!canPage(user, pageId)) return Promise.reject(new ApiError(403, "This page isn't available to your role."))
  return repo.view((unit) => {
    const db = unit.read()
    if (pageId === requestsPageId) {
      const mine = db.serviceRequests.filter((r) => r.filerId === user.id).sort((a, b) => b.at.localeCompare(a.at))
      const data: Record<string, unknown> = {
        types: db.requestTypes.filter((t) => canFile(user, t)).sort((a, b) => a.name.localeCompare(b.name)).map(typeView),
        requests: mine.map((r) => requestView(db, user, r)),
      }
      if (query.id) { const record = mine.find((r) => r.id === query.id); if (!record) throw unavailable(); data.record = requestView(db, user, record) }
      return done(pageId, user, data)
    }
    if (pageId === queuePageId) {
      const visible = db.serviceRequests.filter((r) => sees(db, user, r))
      const shown = visible.filter((r) => (!query.status || r.status === query.status) && (!query.type || r.typeId === query.type) && (!query.program || r.program === query.program) && matches(db, r, query.q)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      const data: Record<string, unknown> = {
        waiting: visible.filter((r) => waitingOn(db, r).includes(user.id)).sort((a, b) => a.at.localeCompare(b.at)).map((r) => requestView(db, user, r)),
        requests: shown.slice(0, 100).map((r) => requestView(db, user, r)), total: shown.length,
        stats: { open: visible.filter((r) => openStatuses.includes(r.status)).length, toComplete: completes(user) ? visible.filter((r) => r.status === 'approved').length : 0 },
        types: db.requestTypes.map((t) => ({ id: t.id, name: t.name })).sort((a, b) => a.name.localeCompare(b.name)),
        programs: [...new Set(visible.map((r) => r.program).filter((p): p is string => !!p))].sort(),
        canComplete: completes(user),
      }
      if (query.id) { const record = visible.find((r) => r.id === query.id); if (!record) throw unavailable(); data.record = requestView(db, user, record) }
      return done(pageId, user, data)
    }
    const data: Record<string, unknown> = {
      types: [...db.requestTypes].sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ ...typeView(t), open: db.serviceRequests.filter((r) => r.typeId === t.id && openStatuses.includes(r.status)).length, filed: db.serviceRequests.filter((r) => r.typeId === t.id).length })),
      stepLabels, filerLabels, fieldKinds, attachmentLabels,
    }
    if (query.id) data.record = typeView(find(db.requestTypes, query.id))
    return done(pageId, user, data)
  }, reads)
}

function notify(unit: UnitOfWork, recipients: string[], title: string, body: string, pageId: string, recordId: string, at: string) {
  const db = unit.read()
  for (const recipientId of new Set(recipients)) db.notifications.push({ id: unit.nextId('NOTIF'), recipientId, kind: 'request', priority: 'normal', title, body, pageId, recordId, at, read: false })
}

function runRequestAction(unit: UnitOfWork, user: User, pageId: string, request: ActionRequest, removeKeys: string[]) {
  // A retried unit of work starts again, so only the stored files the saved attempt dropped are removed.
  removeKeys.length = 0
  const db = unit.read()
  const action = request.action as RequestAction
  if (actionPage[action] !== pageId || !canPage(user, pageId)) throw deny()
  const at = now()
  const ok = (message: string, record?: unknown) => ({ ok: true as const, message, ...(record === undefined ? {} : { record }) })
  const log = (r: ServiceRequest, what: string, note?: string) => { r.history.push({ at, by: user.id, action: what, ...(note ? { note } : {}) }); r.updatedAt = at }
  const own = () => { const r = find(db.serviceRequests, request.recordId); if (r.filerId !== user.id) throw unavailable(); return r }
  /** The request this approver may act on now: visible to them, and its current step is theirs. */
  const toDecide = () => {
    const r = find(db.serviceRequests, request.recordId)
    if (!sees(db, user, r)) throw unavailable()
    if (!waitingOn(db, r).includes(user.id)) throw conflict(r.status === 'needsRevision' ? 'This request is back with the filer for revision.' : openStatuses.includes(r.status) ? 'This request is waiting for someone else.' : 'This request is already decided.')
    return r
  }
  const typeFor = () => find(db.requestTypes, request.recordId)
  switch (action) {
    case 'submitRequest': {
      const p = schemas.submit.parse(request.payload)
      const type = find(db.requestTypes, p.typeId)
      if (!canFile(user, type)) throw new ApiError(403, type.active ? "This form isn't open to your role." : 'This form is closed for now.', 'FORBIDDEN')
      if (db.serviceRequests.some((r) => r.filerId === user.id && r.typeId === type.id && openStatuses.includes(r.status))) throw conflict(`You already have an open ${type.name.toLowerCase()} request. Follow that one, or withdraw it first.`)
      const answers = checkAnswers(type.fields, p.answers)
      const r: ServiceRequest = {
        id: unit.nextId('REQ'), typeId: type.id, typeName: type.name, filerId: user.id, ...(user.program && !hasRole(user, 'organization') ? { program: user.program } : {}),
        fields: structuredClone(type.fields), attachments: attachmentsOf(type), answers, steps: type.steps.map((role) => ({ role, status: 'waiting' as const })), status: 'submitted', history: [{ at, by: user.id, action: 'Submitted' }], at, updatedAt: at,
      }
      removeKeys.push(...attachFiles(db, user, r, p.fileIds))
      db.serviceRequests.push(r)
      notify(unit, waitingOn(db, r), `${type.name} request to review`, `${user.name} filed a ${type.name.toLowerCase()} request.`, queuePageId, r.id, at)
      audit(unit, user, 'Request filed', 'requests', r.id)
      return ok('Request submitted. You get a notification at each step.', requestView(db, user, r))
    }
    case 'resubmitRequest': {
      const r = own()
      if (r.status !== 'needsRevision') throw conflict('Only a request returned for revision can be changed.')
      const p = schemas.answers.parse(request.payload)
      r.answers = checkAnswers(r.fields, p.answers)
      removeKeys.push(...attachFiles(db, user, r, p.fileIds))
      r.status = r.steps.some((s) => s.status === 'approved') ? 'underReview' : 'submitted'
      log(r, 'Resubmitted')
      notify(unit, waitingOn(db, r), `${r.typeName} request revised`, `${user.name} revised their ${r.typeName.toLowerCase()} request.`, queuePageId, r.id, at)
      audit(unit, user, 'Request resubmitted', 'requests', r.id)
      return ok('Request sent back for review.', requestView(db, user, r))
    }
    case 'withdrawRequest': {
      const r = own()
      if (!openStatuses.includes(r.status)) throw conflict('This request is already decided.')
      const waiting = waitingOn(db, r)
      r.status = 'withdrawn'
      log(r, 'Withdrawn', request.reason?.trim() || undefined)
      notify(unit, waiting, `${r.typeName} request withdrawn`, `${user.name} withdrew their ${r.typeName.toLowerCase()} request.`, queuePageId, r.id, at)
      audit(unit, user, 'Request withdrawn', 'requests', r.id)
      return ok('Request withdrawn.', requestView(db, user, r))
    }
    case 'approveRequest': {
      const r = toDecide()
      const { note } = schemas.note.parse(request.payload)
      const step = r.steps[currentStep(r)]!
      Object.assign(step, { status: 'approved', by: user.id, at, ...(note ? { note } : {}) })
      log(r, `Approved as ${stepLabels[step.role]}`, note)
      const next = currentStep(r)
      if (next >= 0) {
        r.status = 'underReview'
        notify(unit, waitingOn(db, r), `${r.typeName} request to review`, `${nameOf(db, r.filerId)}'s ${r.typeName.toLowerCase()} request is waiting for you.`, queuePageId, r.id, at)
        notify(unit, [r.filerId], `${r.typeName} request moved on`, `${stepLabels[step.role]} approved it. It now goes to the ${stepLabels[r.steps[next]!.role]}.`, requestsPageId, r.id, at)
      } else {
        r.status = 'approved'
        notify(unit, [r.filerId], `${r.typeName} request approved`, 'Every approver agreed. The CCS Office completes it next.', requestsPageId, r.id, at)
      }
      audit(unit, user, 'Request step approved', 'requests', r.id)
      return ok(next >= 0 ? `Approved. It goes to the ${stepLabels[r.steps[next]!.role]} next.` : 'Approved. Every step is done; the Dean or the Secretary completes it next.', requestView(db, user, r))
    }
    case 'returnRequest':
    case 'rejectRequest': {
      const r = toDecide()
      const { reason } = schemas.reason.parse({ reason: request.reason })
      const returning = action === 'returnRequest'
      r.status = returning ? 'needsRevision' : 'rejected'
      log(r, returning ? 'Returned for revision' : 'Rejected', reason)
      notify(unit, [r.filerId], returning ? `${r.typeName} request needs changes` : `${r.typeName} request rejected`, reason, requestsPageId, r.id, at)
      audit(unit, user, returning ? 'Request returned' : 'Request rejected', 'requests', r.id, undefined, reason)
      return ok(returning ? 'Returned to the filer for revision.' : 'Request rejected.', requestView(db, user, r))
    }
    case 'completeRequest': {
      const r = find(db.serviceRequests, request.recordId)
      if (!sees(db, user, r)) throw unavailable()
      if (!completes(user)) throw deny()
      if (r.status !== 'approved') throw conflict('Only an approved request can be completed.')
      const { note } = schemas.note.parse(request.payload)
      r.status = 'completed'
      log(r, 'Completed', note)
      notify(unit, [r.filerId], `${r.typeName} request completed`, note ?? 'Your request is done.', requestsPageId, r.id, at)
      audit(unit, user, 'Request completed', 'requests', r.id)
      return ok('Request completed.', requestView(db, user, r))
    }
    case 'saveRequestType': {
      const p = checkType(typeSchema.parse(request.payload))
      const existing = request.recordId ? typeFor() : undefined
      if (db.requestTypes.some((t) => t.id !== existing?.id && t.name.toLowerCase() === p.name.toLowerCase())) throw conflict('Another request type has this name.')
      const type: RequestType = existing ?? { id: unit.nextId('REQTYPE'), active: false, sample: false, ...p, updatedBy: user.id, updatedAt: at }
      // Saving replaces the hint too: a type that no longer takes files, or has no hint, must not keep the old one.
      delete type.attachmentHint
      Object.assign(type, p, { updatedBy: user.id, updatedAt: at })
      if (!existing) db.requestTypes.push(type)
      audit(unit, user, existing ? 'Request type changed' : 'Request type added', 'requests', type.id)
      return ok(existing ? 'Request type saved. Requests already filed keep the form they were filed with.' : 'Request type added. Open it when it is ready for filing.', typeView(type))
    }
    case 'setRequestTypeActive': {
      const type = typeFor()
      type.active = schemas.active.parse(request.payload).active
      type.updatedBy = user.id
      type.updatedAt = at
      audit(unit, user, type.active ? 'Request type opened' : 'Request type closed', 'requests', type.id)
      return ok(type.active ? 'Open for filing.' : 'Closed. Requests already filed carry on.', typeView(type))
    }
    case 'deleteRequestType': {
      const type = typeFor()
      if (db.serviceRequests.some((r) => r.typeId === type.id)) throw conflict('Requests were filed with this type. Close it instead, so they keep their history.')
      db.requestTypes.splice(db.requestTypes.indexOf(type), 1)
      audit(unit, user, 'Request type deleted', 'requests', type.id)
      return ok('Request type deleted.')
    }
  }
}

/** Runs a request action. Stored files a resubmission dropped are removed once the change is saved. */
export async function requestAction(repo: Repository, user: User, pageId: string, request: ActionRequest, storage?: MaterialStorage) {
  const removeKeys: string[] = []
  const result = await repo.transact((unit) => runRequestAction(unit, user, pageId, request, removeKeys), writes)
  await Promise.all(removeKeys.map((key) => storage?.remove(key).catch(() => undefined)))
  return result
}

const filesNotSetUp = () => conflict('File uploads are not set up yet. Try again later.')
const fileProblem = (path: string, message: string) => new z.ZodError([issue([path], message)])
const dayMs = 86_400_000

/**
 * Starts an upload for a request: a signed PUT for exactly this file, held for the filer until a request is submitted
 * with it. A filer holds at most five unattached files; their unattached files older than a day are cleared first.
 */
export async function startRequestUpload(repo: Repository, user: User, payload: unknown, storage?: MaterialStorage) {
  if (!hasPermission(user, 'request.file')) throw deny()
  const p = schemas.upload.parse(payload)
  const problem = portalFileProblem('requests', p)
  if (problem) throw fileProblem(/type/.test(problem) ? 'contentType' : 'size', problem)
  if (!storage) throw filesNotSetUp()
  const { file, stale } = await repo.transact((unit) => {
    const db = unit.read()
    const cutoff = new Date(Date.now() - dayMs).toISOString()
    const stale = db.requestFiles.filter((f) => f.ownerId === user.id && !f.requestId && f.at < cutoff)
    for (const old of stale) db.requestFiles.splice(db.requestFiles.indexOf(old), 1)
    if (db.requestFiles.filter((f) => f.ownerId === user.id && !f.requestId).length >= maxFiles) throw conflict(`You have ${maxFiles} files waiting to be attached. Submit the request or remove one first.`)
    const id = unit.nextId('REQFILE')
    const file: RequestFile = { id, ownerId: user.id, fileName: p.fileName, contentType: p.contentType, size: p.size, key: portalFileKey('requests', user.id, id, p.fileName), ready: false, at: now() }
    db.requestFiles.push(file)
    return { file, stale: stale.map((f) => f.key) }
  }, writes)
  await Promise.all(stale.map((key) => storage.remove(key).catch(() => undefined)))
  const url = await storage.uploadUrl(file.key, file.contentType, file.size)
  return { upload: { url, method: 'PUT', headers: { 'Content-Type': file.contentType, 'Content-Length': String(file.size) }, expiresInSeconds: uploadUrlSeconds }, file: fileView(file) }
}

/**
 * Confirms an uploaded file once the stored object has the declared size and type. The confirmed file is a copy the
 * upload address cannot reach; the upload itself is removed.
 */
export async function completeRequestUpload(repo: Repository, user: User, fileId: string, storage?: MaterialStorage) {
  if (!storage) throw filesNotSetUp()
  const pending = await repo.view((unit) => unit.read().requestFiles.find((f) => f.id === fileId && f.ownerId === user.id), reads)
  if (!pending) throw unavailable()
  if (pending.ready) return fileView(pending)
  const declared = (stored: { size: number; contentType?: string }) => stored.size === pending.size && (stored.contentType === undefined || stored.contentType === pending.contentType)
  const stored = await storage.head(pending.key)
  if (!stored) throw conflict('The file has not been uploaded yet. Upload it, then try again.')
  if (!declared(stored)) { await storage.remove(pending.key); throw conflict('The uploaded file does not match what was declared. Upload it again.') }
  const frozen = portalFileKey('requests', user.id, ulid(), pending.fileName)
  await storage.copy(pending.key, frozen)
  const copied = await storage.head(frozen)
  if (!copied || !declared(copied)) { await storage.remove(frozen); throw conflict('The uploaded file does not match what was declared. Upload it again.') }
  const view = await repo.transact((unit) => {
    const file = unit.read().requestFiles.find((f) => f.id === fileId && f.ownerId === user.id)
    if (!file || file.key !== pending.key) throw conflict('This upload was removed. Attach the file again.')
    file.key = frozen
    file.ready = true
    return fileView(file)
  }, writes).catch(async (error: unknown) => { await storage.remove(frozen).catch(() => undefined); throw error })
  await storage.remove(pending.key).catch(() => undefined)
  return view
}

/** Removes a file the filer uploaded but has not attached to a request. Attached files leave by resubmitting without them. */
export async function removeRequestUpload(repo: Repository, user: User, fileId: string, storage?: MaterialStorage) {
  const key = await repo.transact((unit) => {
    const db = unit.read()
    const file = db.requestFiles.find((f) => f.id === fileId && f.ownerId === user.id)
    if (!file) throw unavailable()
    if (file.requestId) throw conflict('This file is on a request. Revise the request to remove it.')
    db.requestFiles.splice(db.requestFiles.indexOf(file), 1)
    return file.key
  }, writes)
  await storage?.remove(key).catch(() => undefined)
}

/** A short-lived link to a request's file, for its filer and anyone who sees the request in the queue. */
export async function requestFileUrl(repo: Repository, user: User, requestId: string, fileId: string, inline: boolean, storage?: MaterialStorage) {
  const file = await repo.view((unit) => {
    const db = unit.read()
    const r = find(db.serviceRequests, requestId)
    if (r.filerId !== user.id && !sees(db, user, r)) throw unavailable()
    return find(db.requestFiles.filter((f) => f.requestId === r.id), fileId)
  }, reads)
  if (!storage) throw filesNotSetUp()
  return storage.downloadUrl(file.key, file.fileName, inline)
}
