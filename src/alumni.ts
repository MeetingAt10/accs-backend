import { z } from 'zod'
import type { GraduateChange } from './accounts.js'
import { canPage, hasPermission, hasRole, pageTitles, scopeLabel } from './access.js'
import { programs, type ActionRequest, type PageQuery, type User } from './schemas.js'
import { ApiError, audit, campusNow, conflict, deny, unavailable } from './services.js'
import { standardTracerQuestions, type AlumniProfile, type Database, type Repository, type TracerQuestion, type TracerRound, type UnitOfWork } from './store.js'

/**
 * The alumni portal (proposal, Phase 4, 9 December 2026).
 * - P58 Alumni directory: alumni and the faculty find graduates by program, batch and field. An alumnus edits their own
 *   profile there and chooses whether the directory lists them and shows their email.
 * - P59 Tracer survey: the Dean or the CCS Secretary opens a round for some batches; those alumni answer while it is
 *   open. Results are counts by question, filtered by program and batch, with no names.
 * - P60 Graduates: the Dean, the Secretary or a Program Chair (own program only) marks students as graduates, which makes their accounts single-role alumni
 *   accounts (saved to the auth store after the change commits), and can undo a mistaken mark.
 */
export const directoryPageId = 'P58'
export const tracerPageId = 'P59'
export const graduatesPageId = 'P60'
const alumniActions = ['saveAlumniProfile', 'answerTracer', 'saveTracerRound', 'openTracerRound', 'closeTracerRound', 'deleteTracerRound', 'markGraduates', 'restoreStudent'] as const
type AlumniAction = (typeof alumniActions)[number]
export const isAlumniAction = (action: string): action is AlumniAction => (alumniActions as readonly string[]).includes(action)
const actionPage: Record<AlumniAction, string> = {
  saveAlumniProfile: directoryPageId, answerTracer: tracerPageId, saveTracerRound: tracerPageId, openTracerRound: tracerPageId,
  closeTracerRound: tracerPageId, deleteTracerRound: tracerPageId, markGraduates: graduatesPageId, restoreStudent: graduatesPageId,
}

const reads = ['alumniProfiles', 'tracerRounds', 'tracerResponses'] as const
const writes = ['alumniProfiles', 'tracerRounds', 'tracerResponses', 'organizations', 'notifications', 'audit'] as const
const now = () => new Date().toISOString()
export const employmentOptions = ['Employed full-time', 'Employed part-time', 'Self-employed or freelance', 'Not employed, looking for work', 'Not employed, not looking', 'Taking further studies'] as const

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date such as 2026-12-10.').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Choose a real date.')
const optionalText = (max: number) => z.string().trim().max(max, `Use at most ${max} characters.`).optional().transform((value) => value || undefined)
const batch = z.number({ error: 'Choose the graduating year.' }).int('Choose the graduating year.').min(2000, 'Choose a year from 2000.').max(2100, 'Choose a year up to 2100.')
const question = z.object({
  id: z.string().regex(/^[a-z][A-Za-z0-9]{0,31}$/, 'Use a short key such as employment.'),
  label: z.string().trim().min(3, 'Write the question.').max(200, 'Use at most 200 characters.'),
  kind: z.enum(['choice', 'text'], 'Choose a choice or a text question.'),
  options: z.array(z.string().trim().min(1, 'Write the choice.').max(100, 'Use at most 100 characters.')).max(12, 'Use at most 12 choices.').optional(),
  required: z.boolean().default(false),
}).strict()
const schemas = {
  saveAlumniProfile: z.object({
    employment: z.enum(employmentOptions, 'Choose your work status.').optional(),
    jobTitle: optionalText(100), employer: optionalText(120), field: optionalText(80), location: optionalText(80), headline: optionalText(200),
    listed: z.boolean(), shareEmail: z.boolean(),
  }).strict(),
  answerTracer: z.object({ roundId: z.string().min(1).max(64), answers: z.record(z.string().max(32), z.string().trim().max(1000, 'Use at most 1000 characters.')) }).strict(),
  saveTracerRound: z.object({
    title: z.string().trim().min(3, 'Name the round.').max(120, 'Use at most 120 characters.'),
    batches: z.array(batch).min(1, 'Choose at least one batch.').max(10, 'Choose at most 10 batches.'),
    closesOn: day,
    questions: z.array(question).min(1, 'Ask at least one question.').max(20, 'Ask at most 20 questions.').optional(),
  }).strict().superRefine((round, context) => {
    if (!round.questions) return
    const seen = new Set<string>()
    round.questions.forEach((q, index) => {
      if (seen.has(q.id)) context.addIssue({ code: 'custom', path: ['questions', index, 'id'], message: 'Each question needs its own key.' })
      seen.add(q.id)
      if (q.kind === 'choice' && (q.options?.length ?? 0) < 2) context.addIssue({ code: 'custom', path: ['questions', index, 'options'], message: 'Give at least two choices.' })
      if (q.kind === 'text' && q.options?.length) context.addIssue({ code: 'custom', path: ['questions', index, 'options'], message: 'A text question has no choices.' })
    })
  }),
  markGraduates: z.object({ studentIds: z.array(z.string().min(1).max(64)).min(1, 'Choose at least one student.').max(200, 'Mark at most 200 students at a time.'), batch, graduatedOn: day }).strict(),
}

const fieldIssue = (path: (string | number)[], message: string) => new z.ZodError([{ code: 'custom', path, message, input: undefined }])
const done = (pageId: string, user: User, data: Record<string, unknown>) =>
  JSON.parse(JSON.stringify({ pageId, title: pageTitles[pageId], scope: scopeLabel(user), data })) as { pageId: string; title: string; scope: string; data: Record<string, unknown> }
const find = <T extends { id: string }>(items: T[], id: string | undefined) => { const item = items.find((entry) => entry.id === id); if (!item) throw unavailable(); return item }
const contains = (q: string | undefined, ...texts: (string | undefined)[]) => !q || texts.some((t) => t?.toLowerCase().includes(q.trim().toLowerCase()))
const manages = (user: User) => hasPermission(user, 'tracer.manage')
/** The program whose graduates someone marks: a Program Chair marks their own program's (9 December 2026); the Dean and the Secretary mark every program's. */
const markingProgram = (user: User) => hasRole(user, 'dean', 'secretary') ? undefined : hasRole(user, 'chair') ? user.program ?? '' : undefined
/** A round alumni can still answer: open, and today is on or before its closing date. */
const answerable = (round: TracerRound, today: string) => round.status === 'open' && today <= round.closesOn
const eligible = (db: Database, round: TracerRound) => db.alumniProfiles.filter((p) => round.batches.includes(p.batch) && db.users.some((u) => u.id === p.id && u.active && hasRole(u, 'alumni')))

function directoryEntry(db: Database, profile: AlumniProfile) {
  const account = db.users.find((u) => u.id === profile.id)
  return {
    id: profile.id, name: account?.name ?? 'Former account', program: profile.program, batch: profile.batch, headline: profile.headline,
    employment: profile.employment, jobTitle: profile.jobTitle, employer: profile.employer, field: profile.field, location: profile.location,
    ...(profile.shareEmail && account ? { email: account.email } : {}),
  }
}

function roundView(db: Database, round: TracerRound, today: string) {
  const responses = db.tracerResponses.filter((r) => r.roundId === round.id)
  return { ...round, answerable: answerable(round, today), responses: responses.length, eligible: eligible(db, round).length }
}

/** Results of a round: per question, the count of each choice or the text answers, for the chosen program and batch. No names. */
function roundResults(db: Database, round: TracerRound, query: PageQuery) {
  const year = query.year ? Number(query.year) : undefined
  const responses = db.tracerResponses.filter((r) => r.roundId === round.id && (!query.program || r.program === query.program) && (year === undefined || r.batch === year))
  return {
    responded: responses.length,
    questions: round.questions.map((q) => q.kind === 'choice'
      ? { id: q.id, label: q.label, kind: q.kind, counts: (q.options ?? []).map((option) => ({ option, count: responses.filter((r) => r.answers[q.id] === option).length })), unanswered: responses.filter((r) => !r.answers[q.id]).length }
      : { id: q.id, label: q.label, kind: q.kind, answers: responses.map((r) => r.answers[q.id]).filter((a): a is string => !!a) }),
  }
}

/** P58, P59 and P60. Filters: `q`, `program`, `year` (a batch, or a year level on P60), `section`; `id` opens a round on P59. */
export function alumniPage(repo: Repository, user: User, pageId: string, query: PageQuery = {}) {
  if (!canPage(user, pageId)) return Promise.reject(new ApiError(403, "This page isn't available to your role."))
  return repo.view((unit) => {
    const db = unit.read()
    const today = campusNow().date
    const mine = db.alumniProfiles.find((p) => p.id === user.id)
    if (pageId === directoryPageId) {
      const year = query.year ? Number(query.year) : undefined
      const listed = db.alumniProfiles.filter((p) => p.listed && db.users.some((u) => u.id === p.id && u.active && hasRole(u, 'alumni')))
      const shown = listed.filter((p) => (!query.program || p.program === query.program) && (year === undefined || p.batch === year))
        .map((p) => directoryEntry(db, p)).filter((e) => contains(query.q, e.name, e.jobTitle, e.employer, e.field, e.location, e.headline))
        .sort((a, b) => b.batch - a.batch || a.name.localeCompare(b.name))
      return done(pageId, user, {
        alumni: shown, total: listed.length,
        batches: [...new Set(listed.map((p) => p.batch))].sort((a, b) => b - a), programs: [...programs],
        ...(hasRole(user, 'alumni') ? { profile: mine ? { ...mine, name: user.name, email: user.email } : null, employmentOptions: [...employmentOptions] } : {}),
      })
    }
    if (pageId === tracerPageId) {
      if (manages(user)) {
        const rounds = [...db.tracerRounds].sort((a, b) => b.at.localeCompare(a.at)).map((r) => roundView(db, r, today))
        const data: Record<string, unknown> = { rounds, programs: [...programs], standardQuestions: standardTracerQuestions(), today }
        if (query.id) { const round = find(db.tracerRounds, query.id); data.record = { ...roundView(db, round, today), results: roundResults(db, round, query) } }
        return done(pageId, user, data)
      }
      const rounds = mine ? db.tracerRounds.filter((r) => r.status !== 'draft' && r.batches.includes(mine.batch)) : []
      const view = (round: TracerRound) => ({ id: round.id, title: round.title, closesOn: round.closesOn, questions: round.questions, answerable: answerable(round, today), answers: db.tracerResponses.find((r) => r.roundId === round.id && r.alumnusId === user.id)?.answers ?? null })
      return done(pageId, user, { rounds: rounds.filter((r) => answerable(r, today) || db.tracerResponses.some((x) => x.roundId === r.id && x.alumnusId === user.id)).sort((a, b) => b.at.localeCompare(a.at)).map(view) })
    }
    // P60: students to mark, and the graduates already marked. A Program Chair sees their own program only.
    const own = markingProgram(user)
    if (own !== undefined) query = { ...query, program: own }
    const year = query.year ? Number(query.year) : undefined
    const students = db.users.filter((u) => u.active && hasRole(u, 'student') && (!query.program || u.program === query.program) && (year === undefined || u.year === year) && (!query.section || u.section === query.section) && contains(query.q, u.name, u.studentId, u.id))
      .sort((a, b) => (a.program ?? '').localeCompare(b.program ?? '') || (b.year ?? 0) - (a.year ?? 0) || (a.section ?? '').localeCompare(b.section ?? '') || a.name.localeCompare(b.name))
    const graduates = db.alumniProfiles.filter((p) => own === undefined || p.program === own).sort((a, b) => b.markedAt.localeCompare(a.markedAt)).slice(0, 100).map((p) => ({
      ...directoryEntry(db, p), graduatedOn: p.graduatedOn, markedAt: p.markedAt, markedBy: db.users.find((u) => u.id === p.markedBy)?.name ?? 'Former account', listed: p.listed,
    }))
    return done(pageId, user, {
      students: students.slice(0, 300).map((u) => ({ id: u.id, name: u.name, studentId: u.studentId, program: u.program, year: u.year, section: u.section, campus: u.campus, representative: hasRole(u, 'organization') })),
      totalStudents: students.length, graduates, programs: own === undefined ? [...programs] : [own], thisYear: Number(today.slice(0, 4)), today,
    })
  }, reads)
}

function notifyAll(unit: UnitOfWork, recipients: string[], title: string, body: string, pageId: string, recordId?: string) {
  const db = unit.read()
  const at = now()
  for (const recipientId of recipients) db.notifications.push({ id: unit.nextId('NOTIF'), recipientId, kind: 'alumni', priority: 'normal', title, body, pageId, ...(recordId ? { recordId } : {}), at, read: false })
}

type Outcome = { ok: true; message: string; record?: unknown; changes?: GraduateChange[] }

function runAlumniAction(unit: UnitOfWork, user: User, pageId: string, request: ActionRequest): Outcome {
  const db = unit.read()
  const today = campusNow().date
  const action = request.action as AlumniAction
  if (pageId !== actionPage[action] || !canPage(user, pageId)) throw deny()
  const at = now()
  switch (action) {
    case 'saveAlumniProfile': {
      if (!hasRole(user, 'alumni')) throw deny()
      const p = schemas.saveAlumniProfile.parse(request.payload)
      const profile = db.alumniProfiles.find((x) => x.id === user.id)
      // An alumnus added on the administrator's pages has no profile yet: the first save makes one, with no batch known.
      if (!profile) throw conflict('Your graduation details are not on file yet. Ask your Program Chair or the CCS Secretary to add you as a graduate.')
      const { employment, jobTitle, employer, field, location, headline, listed, shareEmail } = p
      Object.assign(profile, { employment, jobTitle, employer, field, location, headline, listed, shareEmail, updatedAt: at })
      for (const key of ['employment', 'jobTitle', 'employer', 'field', 'location', 'headline'] as const) if (profile[key] === undefined) delete profile[key]
      audit(unit, user, 'Alumni profile updated', 'alumni', user.id)
      return { ok: true, message: listed ? 'Profile saved. Other alumni and the faculty see it in the directory.' : 'Profile saved. The directory does not list you.', record: profile }
    }
    case 'answerTracer': {
      if (!hasPermission(user, 'tracer.answer')) throw deny()
      const p = schemas.answerTracer.parse(request.payload)
      const round = find(db.tracerRounds, p.roundId)
      const profile = db.alumniProfiles.find((x) => x.id === user.id)
      if (round.status === 'draft' || !profile || !round.batches.includes(profile.batch)) throw unavailable()
      if (!answerable(round, today)) throw conflict('This survey is closed.')
      const known = new Map(round.questions.map((q) => [q.id, q] as const))
      const answers: Record<string, string> = {}
      for (const [id, value] of Object.entries(p.answers)) {
        const q = known.get(id)
        if (!q) throw fieldIssue(['answers', id], 'That question is not in this survey.')
        if (!value) continue
        if (q.kind === 'choice' && !q.options?.includes(value)) throw fieldIssue(['answers', id], 'Choose one of the answers.')
        answers[id] = value
      }
      const missing = round.questions.find((q) => q.required && !answers[q.id])
      if (missing) throw fieldIssue(['answers', missing.id], 'Answer this question.')
      const existing = db.tracerResponses.find((r) => r.roundId === round.id && r.alumnusId === user.id)
      if (existing) Object.assign(existing, { answers, updatedAt: at })
      else db.tracerResponses.push({ id: unit.nextId('TRACE'), roundId: round.id, alumnusId: user.id, program: profile.program, batch: profile.batch, answers, at, updatedAt: at })
      audit(unit, user, existing ? 'Tracer answers updated' : 'Tracer survey answered', 'alumni', round.id)
      return { ok: true, message: existing ? 'Answers updated. Thank you.' : 'Thank you. Your answers help CCS improve its programs.' }
    }
    case 'saveTracerRound': {
      if (!manages(user)) throw deny()
      const p = schemas.saveTracerRound.parse(request.payload)
      const batches = [...new Set(p.batches)].sort((a, b) => a - b)
      if (p.closesOn < today) throw fieldIssue(['closesOn'], 'Choose today or a later date.')
      if (!request.recordId) {
        const round: TracerRound = { id: unit.nextId('TRACER'), title: p.title, batches, closesOn: p.closesOn, status: 'draft', questions: (p.questions ?? standardTracerQuestions()) as TracerQuestion[], createdBy: user.id, at, updatedAt: at }
        db.tracerRounds.push(round)
        audit(unit, user, 'Tracer round created', 'alumni', round.id)
        return { ok: true, message: 'Survey round saved as a draft. Open it when it is ready.', record: round }
      }
      const round = find(db.tracerRounds, request.recordId)
      if (round.status === 'closed') throw conflict('This round is closed.')
      // Once alumni can answer, the questions and batches stay as they were, so every answer means the same thing.
      if (round.status === 'open' && ((p.questions && JSON.stringify(p.questions) !== JSON.stringify(round.questions)) || batches.join() !== round.batches.join())) throw conflict('An open round keeps its questions and batches. You can change its name and closing date.')
      Object.assign(round, { title: p.title, closesOn: p.closesOn, batches, ...(p.questions ? { questions: p.questions } : {}), updatedAt: at })
      audit(unit, user, 'Tracer round changed', 'alumni', round.id)
      return { ok: true, message: 'Survey round saved.', record: round }
    }
    case 'openTracerRound': {
      if (!manages(user)) throw deny()
      const round = find(db.tracerRounds, request.recordId)
      if (round.status !== 'draft') throw conflict('Only a draft round can be opened.')
      if (round.closesOn < today) throw conflict('The closing date has passed. Choose a later date first.')
      Object.assign(round, { status: 'open', openedAt: at, updatedAt: at })
      const recipients = eligible(db, round).map((p) => p.id)
      notifyAll(unit, recipients, 'A tracer survey is open', `${round.title}: tell CCS where you are now. It closes on ${round.closesOn}.`, tracerPageId, round.id)
      audit(unit, user, 'Tracer round opened', 'alumni', round.id)
      return { ok: true, message: `Survey opened. ${recipients.length} ${recipients.length === 1 ? 'alumnus was' : 'alumni were'} notified.`, record: round }
    }
    case 'closeTracerRound': {
      if (!manages(user)) throw deny()
      const round = find(db.tracerRounds, request.recordId)
      if (round.status !== 'open') throw conflict('Only an open round can be closed.')
      Object.assign(round, { status: 'closed', updatedAt: at })
      audit(unit, user, 'Tracer round closed', 'alumni', round.id)
      return { ok: true, message: 'Survey closed. The results stay available.', record: round }
    }
    case 'deleteTracerRound': {
      if (!manages(user)) throw deny()
      const round = find(db.tracerRounds, request.recordId)
      if (round.status !== 'draft') throw conflict('Only a draft round can be deleted. Close an open round instead.')
      db.tracerRounds.splice(db.tracerRounds.indexOf(round), 1)
      audit(unit, user, 'Tracer round deleted', 'alumni', round.id)
      return { ok: true, message: 'Draft deleted.' }
    }
    case 'markGraduates': {
      if (!hasPermission(user, 'alumni.manage')) throw deny()
      const p = schemas.markGraduates.parse(request.payload)
      if (p.graduatedOn > today) throw fieldIssue(['graduatedOn'], 'Choose today or an earlier date.')
      const ids = [...new Set(p.studentIds)]
      const accounts = ids.map((id) => db.users.find((u) => u.id === id))
      if (accounts.some((account) => !account?.active || !hasRole(account, 'student'))) throw conflict('Some of the chosen accounts are not active students. Refresh the list and choose again.')
      const own = markingProgram(user)
      if (own !== undefined && accounts.some((account) => account!.program !== own)) throw new ApiError(403, `You mark graduates of ${own || 'your program'} only.`, 'FORBIDDEN')
      const representatives = accounts.filter((account) => hasRole(account!, 'organization'))
      if (representatives.length) throw conflict(`${representatives.map((a) => a!.name).join(', ')} ${representatives.length === 1 ? 'represents' : 'represent'} a student organization. Pass the representative role to another student first.`)
      const changes: GraduateChange[] = []
      for (const account of accounts as User[]) {
        db.alumniProfiles.push({ id: account.id, batch: p.batch, program: account.program ?? '', graduatedOn: p.graduatedOn, markedBy: user.id, markedAt: at, former: { ...(account.section ? { section: account.section } : {}), ...(account.year ? { year: account.year } : {}), ...(account.irregular !== undefined ? { irregular: account.irregular } : {}) }, listed: false, shareEmail: false, updatedAt: at })
        // An alumnus keeps their records but leaves the classes and organizations they were in.
        Object.assign(account, { roles: ['alumni'], spaceIds: [] })
        delete account.section; delete account.year; delete account.irregular; delete account.adviserId
        for (const space of db.spaces) space.studentIds = space.studentIds.filter((id) => id !== account.id)
        for (const organization of db.organizations) organization.memberIds = organization.memberIds.filter((id) => id !== account.id)
        audit(unit, user, 'Marked as a graduate', 'alumni', account.id)
        changes.push({ id: account.id, to: 'alumni' })
      }
      notifyAll(unit, changes.map((c) => c.id), 'Welcome to the CCS alumni portal', 'Your account is now an alumni account. Fill in your profile and choose whether the alumni directory lists you.', directoryPageId)
      return { ok: true, message: `${changes.length} ${changes.length === 1 ? 'graduate' : 'graduates'} marked. Their accounts are now alumni accounts.`, changes }
    }
    case 'restoreStudent': {
      if (!hasPermission(user, 'alumni.manage')) throw deny()
      const profile = find(db.alumniProfiles, request.recordId)
      const own = markingProgram(user)
      if (own !== undefined && profile.program !== own) throw unavailable()
      const account = db.users.find((u) => u.id === profile.id)
      if (!account || !hasRole(account, 'alumni')) throw conflict('This account is no longer an alumni account.')
      const reason = typeof request.reason === 'string' ? request.reason.trim() : ''
      if (reason.length < 3) throw new ApiError(400, 'Give a reason for undoing the mark.', 'VALIDATION_ERROR')
      Object.assign(account, { roles: ['student'], ...profile.former })
      db.alumniProfiles.splice(db.alumniProfiles.indexOf(profile), 1)
      db.tracerResponses = db.tracerResponses.filter((r) => r.alumnusId !== account.id)
      audit(unit, user, 'Graduate mark undone', 'alumni', account.id, undefined, reason)
      return { ok: true, message: `${account.name} is a student again. Their class spaces return with their section.`, changes: [{ id: account.id, to: 'student', ...profile.former }] }
    }
  }
}

/** Runs an alumni portal action; account changes are saved to the auth store once it has committed, as role changes are. */
export async function alumniAction(repo: Repository, user: User, pageId: string, request: ActionRequest, saveGraduates?: (changes: GraduateChange[]) => Promise<void>) {
  const { changes, ...result } = await repo.transact((unit) => runAlumniAction(unit, user, pageId, request), writes)
  if (changes?.length) await saveGraduates?.(changes)
  return result
}
