import { z } from 'zod'
import { canPage, hasPermission, hasRole, pageTitles, scopeLabel } from './access.js'
import { ulid } from './ids.js'
import { portalFileKey, portalFileProblem, uploadUrlSeconds, type MaterialStorage } from './material-storage.js'
import { programs, type ActionRequest, type PageQuery, type User } from './schemas.js'
import { ApiError, audit, conflict, deny, unavailable } from './services.js'
import type { Database, Paper, Repository, UnitOfWork } from './store.js'

/**
 * The Capstone Archive (proposal Phase 2, 9 December 2026). One page, P55, lists the published papers with their details
 * and abstracts. Students and alumni read only that; faculty, the Chairs, the Dean and the Secretary also open the PDF.
 * A Program Chair adds and edits the papers of their program, the Dean those of any program. A paper starts as a draft,
 * is published once its PDF is confirmed, and is withdrawn (hidden from readers), never deleted, once it was published.
 * The papers live in `ccs_archive`; only this page and the file routes load them.
 */
export const archivePageId = 'P55'
export const archiveActions = ['savePaper', 'publishPaper', 'withdrawPaper', 'deletePaper'] as const
type ArchiveAction = (typeof archiveActions)[number]
export const isArchiveAction = (action: string): action is ArchiveAction => (archiveActions as readonly string[]).includes(action)

const reads = ['papers'] as const
const writes = ['papers', 'audit'] as const
const now = () => new Date().toISOString()
const filesNotSetUp = () => conflict('File uploads are not set up yet. Try again later.')

const name = z.string().trim().min(2, 'Use at least 2 characters.').max(100, 'Use at most 100 characters.')
const schoolYear = z.string().trim().regex(/^\d{4}-\d{4}$/, 'Use a school year such as 2025-2026.')
  // Only once the shape is right, so a wrong shape gets one message (Zod runs every check).
  .refine((year) => !/^\d{4}-\d{4}$/.test(year) || Number(year.slice(5)) === Number(year.slice(0, 4)) + 1, 'The second year follows the first, as in 2025-2026.')
export const paperSchema = z.object({
  title: z.string().trim().min(5, 'Enter the title.').max(200, 'Use at most 200 characters.'),
  authors: z.array(name).min(1, 'Add at least one author.').max(10, 'Add at most ten authors.'),
  adviser: name.optional(),
  program: z.enum(programs, 'Choose the program.'),
  schoolYear,
  abstract: z.string().trim().min(100, 'Write an abstract of at least 100 characters.').max(5000, 'Use at most 5000 characters.'),
  keywords: z.array(z.string().trim().min(2, 'Use at least 2 characters.').max(40, 'Use at most 40 characters.')).max(10, 'Add at most ten keywords.').default([]),
}).strict()
const withdrawSchema = z.object({ reason: z.string().trim().min(5, 'Say why the paper is withdrawn.').max(500, 'Use at most 500 characters.') }).strict()
export const paperUploadSchema = z.object({ fileName: z.string().trim().min(1, 'Choose a file.').max(200), contentType: z.string().trim().min(1).max(100), size: z.number().int().nonnegative() }).strict()

/** The programs whose papers this person adds and edits: the Dean every program, a Chair their own. */
export function managedPrograms(user: User): string[] {
  if (!hasPermission(user, 'archive.manage')) return []
  if (hasRole(user, 'dean')) return [...programs]
  return hasRole(user, 'chair') && user.program ? [user.program] : []
}
export const canManagePaper = (user: User, paper: Pick<Paper, 'program'>) => managedPrograms(user).includes(paper.program)
export const canSeePaper = (user: User, paper: Paper) => paper.status === 'published' && hasPermission(user, 'archive.read') || canManagePaper(user, paper)
/**
 * Whether this person opens PDFs at all: never a student, an organization account or an alumnus (decided 9 December 2026),
 * even if an approved permission change gave their role `archive.download`.
 */
export const opensPdfs = (user: User) => hasPermission(user, 'archive.download') && !hasRole(user, 'student', 'organization', 'alumni')
export const canOpenPdf = (user: User, paper: Paper) => !!paper.file && opensPdfs(user) && canSeePaper(user, paper)

function findPaper(db: Database, user: User, id: string | undefined) {
  const paper = db.papers.find((entry) => entry.id === id)
  if (!paper || !canSeePaper(user, paper)) throw unavailable()
  return paper
}
function managed(db: Database, user: User, id: string | undefined) {
  const paper = findPaper(db, user, id)
  if (!canManagePaper(user, paper)) throw deny()
  return paper
}

/** A paper as this person sees it. The PDF's name and address are only for those who may open it; its storage key never leaves. */
function paperView(db: Database, user: User, paper: Paper, full: boolean) {
  const manage = canManagePaper(user, paper)
  const pdf = canOpenPdf(user, paper)
  const abstract = full || paper.abstract.length <= 320 ? paper.abstract : `${paper.abstract.slice(0, 317).trimEnd()}...`
  return {
    id: paper.id, title: paper.title, authors: paper.authors, ...(paper.adviser ? { adviser: paper.adviser } : {}), program: paper.program, schoolYear: paper.schoolYear,
    abstract, keywords: paper.keywords, ...(paper.publishedAt ? { publishedAt: paper.publishedAt } : {}),
    ...(pdf ? { pdf: { fileName: paper.file!.fileName, size: paper.file!.size, url: `/api/archive/papers/${paper.id}/file` } } : {}),
    ...(manage ? {
      status: paper.status, canEdit: true, updatedAt: paper.updatedAt, addedBy: db.users.find((u) => u.id === paper.createdBy)?.name ?? 'Former account',
      hasPdf: !!paper.file, ...(paper.upload ? { uploading: { fileName: paper.upload.fileName, size: paper.upload.size } } : {}),
    } : {}),
  }
}

const matches = (paper: Paper, q: string) => [paper.title, paper.adviser ?? '', paper.abstract, ...paper.authors, ...paper.keywords].some((text) => text.toLowerCase().includes(q))
const newestFirst = (a: Paper, b: Paper) => b.schoolYear.localeCompare(a.schoolYear) || a.title.localeCompare(b.title)

/** P55: the papers this person may see, filtered by `q`, `program`, `year` (the first year of the school year) and, for those who manage them, `status`. `id` opens one paper. */
export function archivePage(repo: Repository, user: User, query: PageQuery = {}) {
  if (!canPage(user, archivePageId)) return Promise.reject(new ApiError(403, "This page isn't available to your role."))
  return repo.view((unit) => {
    const db = unit.read()
    const visible = db.papers.filter((paper) => canSeePaper(user, paper))
    const q = query.q?.trim().toLowerCase()
    const papers = visible.filter((paper) => (!q || matches(paper, q))
      && (!query.program || paper.program === query.program)
      && (!query.year || paper.schoolYear.startsWith(`${query.year}-`))
      && (!query.status || paper.status === query.status)).sort(newestFirst)
    const data: Record<string, unknown> = {
      papers: papers.map((paper) => paperView(db, user, paper, false)),
      filters: { programs: [...new Set(visible.map((paper) => paper.program))].sort(), schoolYears: [...new Set(visible.map((paper) => paper.schoolYear))].sort().reverse() },
      canManage: managedPrograms(user).length > 0, managedPrograms: managedPrograms(user), canOpenPdf: opensPdfs(user),
    }
    if (query.id) data.record = paperView(db, user, findPaper(db, user, query.id), true)
    return JSON.parse(JSON.stringify({ pageId: archivePageId, title: pageTitles[archivePageId], scope: scopeLabel(user), data })) as { pageId: string; title: string; scope: string; data: Record<string, unknown> }
  }, reads)
}

type ActionResult = { ok: true; message: string; record?: unknown; removeKeys: string[] }
function runArchiveAction(unit: UnitOfWork, user: User, request: ActionRequest): ActionResult {
  const db = unit.read()
  const at = now()
  switch (request.action as ArchiveAction) {
    case 'savePaper': {
      const p = paperSchema.parse(request.payload)
      if (!canManagePaper(user, p)) throw deny()
      if (!request.recordId) {
        const paper: Paper = { id: unit.nextId('PAPER'), ...p, status: 'draft', createdBy: user.id, at, updatedAt: at }
        if (!paper.adviser) delete paper.adviser
        db.papers.push(paper)
        audit(unit, user, 'Capstone paper added', 'archive', paper.id)
        return { ok: true, message: 'Paper saved as a draft. Upload its PDF, then publish it.', record: paperView(db, user, paper, true), removeKeys: [] }
      }
      const paper = managed(db, user, request.recordId)
      Object.assign(paper, p, { updatedAt: at })
      if (!p.adviser) delete paper.adviser
      audit(unit, user, 'Capstone paper edited', 'archive', paper.id)
      return { ok: true, message: 'Paper saved.', record: paperView(db, user, paper, true), removeKeys: [] }
    }
    case 'publishPaper': {
      const paper = managed(db, user, request.recordId)
      if (paper.status === 'published') throw conflict('This paper is already published.')
      if (!paper.file) throw conflict('Upload the PDF and wait for it to be confirmed before publishing.')
      Object.assign(paper, { status: 'published', publishedAt: paper.publishedAt ?? at, updatedAt: at })
      audit(unit, user, 'Capstone paper published', 'archive', paper.id)
      return { ok: true, message: 'Paper published. It now appears in the archive.', record: paperView(db, user, paper, true), removeKeys: [] }
    }
    case 'withdrawPaper': {
      const paper = managed(db, user, request.recordId)
      if (paper.status !== 'published') throw conflict('Only a published paper can be withdrawn.')
      const { reason } = withdrawSchema.parse(request.payload)
      Object.assign(paper, { status: 'withdrawn', updatedAt: at })
      audit(unit, user, 'Capstone paper withdrawn', 'archive', paper.id, undefined, reason)
      return { ok: true, message: 'Paper withdrawn. Readers no longer see it; you can publish it again.', record: paperView(db, user, paper, true), removeKeys: [] }
    }
    case 'deletePaper': {
      const paper = managed(db, user, request.recordId)
      if (paper.status !== 'draft' || paper.publishedAt) throw conflict('A paper that was published is withdrawn, not deleted.')
      db.papers.splice(db.papers.indexOf(paper), 1)
      audit(unit, user, 'Capstone draft deleted', 'archive', paper.id)
      return { ok: true, message: 'Draft deleted.', removeKeys: [paper.file?.key, paper.upload?.key].filter((key): key is string => !!key) }
    }
  }
}

/** Runs an archive action on P55. Stored files of a deleted draft are removed once the deletion is saved. */
export async function archiveAction(repo: Repository, user: User, pageId: string, request: ActionRequest, storage?: MaterialStorage) {
  if (pageId !== archivePageId || !managedPrograms(user).length) throw deny()
  const { removeKeys, ...result } = await repo.transact((unit) => runArchiveAction(unit, user, request), writes)
  await Promise.all(removeKeys.map((key) => storage?.remove(key).catch(() => undefined)))
  return result
}

const fileProblem = (path: string, message: string) => new z.ZodError([{ code: 'custom', path: [path], message, input: undefined }])

/** Starts a PDF upload for a paper this person manages: a signed PUT for exactly this file. The confirmed PDF, if any, stays until the new one is confirmed. */
export async function startPaperUpload(repo: Repository, user: User, id: string, payload: unknown, storage?: MaterialStorage) {
  const p = paperUploadSchema.parse(payload)
  const problem = portalFileProblem('archive', p)
  if (problem) throw fileProblem(/type/.test(problem) ? 'contentType' : 'size', problem)
  const upload = await repo.transact((unit) => {
    const paper = managed(unit.read(), user, id)
    if (!storage) throw filesNotSetUp()
    const at = now()
    paper.upload = { fileName: p.fileName, size: p.size, key: portalFileKey('archive', paper.id, ulid(), p.fileName), at }
    paper.updatedAt = at
    audit(unit, user, 'Capstone PDF upload started', 'archive', paper.id)
    return paper.upload
  }, writes)
  const url = await storage!.uploadUrl(upload.key, 'application/pdf', upload.size)
  return { upload: { url, method: 'PUT', headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(upload.size) }, expiresInSeconds: uploadUrlSeconds }, file: { fileName: upload.fileName, size: upload.size } }
}

/**
 * Confirms the uploaded PDF once the stored file has the declared size and type. The confirmed file is a copy the upload
 * address cannot reach; the upload, and the PDF it replaces, are removed once the confirmation is saved.
 */
export async function completePaperUpload(repo: Repository, user: User, id: string, storage?: MaterialStorage) {
  if (!storage) throw filesNotSetUp()
  const pending = await repo.view((unit) => managed(unit.read(), user, id).upload, reads)
  if (!pending) throw conflict('Start the upload first.')
  const stored = await storage.head(pending.key)
  if (!stored) throw conflict('The file has not been uploaded yet. Upload it, then try again.')
  const declared = (file: { size: number; contentType?: string }) => file.size === pending.size && (file.contentType === undefined || file.contentType === 'application/pdf')
  if (!declared(stored)) { await storage.remove(pending.key); throw conflict('The uploaded file does not match what was declared. Upload it again.') }
  const frozen = portalFileKey('archive', id, ulid(), pending.fileName)
  await storage.copy(pending.key, frozen)
  const copied = await storage.head(frozen)
  if (!copied || !declared(copied)) { await storage.remove(frozen); throw conflict('The uploaded file does not match what was declared. Upload it again.') }
  const { replaced, view } = await repo.transact((unit) => {
    const db = unit.read()
    const paper = managed(db, user, id)
    // Another upload started meanwhile: that one is now the pending file, so this copy is not used.
    if (paper.upload?.key !== pending.key) throw conflict('A newer upload was started for this paper. Confirm that one instead.')
    const replaced = paper.file?.key
    paper.file = { fileName: pending.fileName, size: pending.size, key: frozen }
    delete paper.upload
    paper.updatedAt = now()
    audit(unit, user, replaced ? 'Capstone PDF replaced' : 'Capstone PDF added', 'archive', paper.id)
    return { replaced, view: paperView(db, user, paper, true) }
  }, writes).catch(async (error: unknown) => { await storage.remove(frozen).catch(() => undefined); throw error })
  await Promise.all([pending.key, replaced].filter((key): key is string => !!key).map((key) => storage.remove(key).catch((error: unknown) => console.error(JSON.stringify({ level: 'error', message: 'Upload cleanup failed', paperId: id, error: error instanceof Error ? error.name : String(error) })))))
  return view
}

/** A short-lived link to the PDF. Students and alumni are refused even when they can read the paper (403). */
export async function paperFileUrl(repo: Repository, user: User, id: string, inline: boolean, storage?: MaterialStorage) {
  const paper = await repo.view((unit) => findPaper(unit.read(), user, id), reads)
  if (!opensPdfs(user)) throw new ApiError(403, 'Only faculty, the Program Chairs, the Dean and the CCS Secretary can open the full paper. The abstract is on the paper\'s page.')
  if (!paper.file) throw unavailable()
  if (!storage) throw filesNotSetUp()
  return storage.downloadUrl(paper.file.key, paper.file.fileName, inline)
}
