import { z } from 'zod'
import { canPage, hasPermission, hasRole, pageTitles, scopeLabel } from './access.js'
import { ulid } from './ids.js'
import { portalFileKey, portalFileProblem, uploadUrlSeconds, type MaterialStorage } from './material-storage.js'
import { programs, type ActionRequest, type PageQuery, type User } from './schemas.js'
import { ApiError, audit, conflict, deny, unavailable } from './services.js'
import type { Database, NewsAudience, NewsStory, Repository, UnitOfWork } from './store.js'

/**
 * CCS News (proposal Phase 3, 12 December 2026). One page, P64, lists the published stories, newest first, each with an
 * optional cover picture. The Dean and the CCS Secretary write stories for the whole college or for one program; a
 * Program Chair writes the stories of their own program. A story starts as a draft, is published, and is withdrawn
 * (hidden from readers), never deleted, once it was published.
 *
 * Each story has an audience, chosen by its writer, following the alumni rule of 9 December 2026: alumni read only the
 * stories meant for them. `college` is for everyone in the college except alumni, `alumni` for alumni only, `everyone`
 * for both. The stories live in `ccs_news`; only this page and the cover routes load them.
 */
export const newsPageId = 'P64'
export const newsActions = ['saveStory', 'publishStory', 'withdrawStory', 'deleteStory', 'removeCover'] as const
type NewsAction = (typeof newsActions)[number]
export const isNewsAction = (action: string): action is NewsAction => (newsActions as readonly string[]).includes(action)
export const newsAudiences = ['college', 'alumni', 'everyone'] as const satisfies readonly NewsAudience[]
export const audienceLabels: Record<NewsAudience, string> = { college: 'The college', alumni: 'Alumni', everyone: 'The college and alumni' }

const reads = ['news'] as const
const writes = ['news', 'audit'] as const
const now = () => new Date().toISOString()
const filesNotSetUp = () => conflict('File uploads are not set up yet. Try again later.')

export const storySchema = z.object({
  title: z.string().trim().min(5, 'Enter a title of at least 5 characters.').max(150, 'Use at most 150 characters.'),
  summary: z.string().trim().min(20, 'Write a summary of at least 20 characters.').max(300, 'Use at most 300 characters.'),
  body: z.string().trim().min(50, 'Write the story, at least 50 characters.').max(10000, 'Use at most 10000 characters.'),
  // Left out for a story for the whole college.
  program: z.enum(programs, 'Choose the program.').optional(),
  audience: z.enum(newsAudiences, 'Choose who reads it.'),
}).strict()
export const coverUploadSchema = z.object({ fileName: z.string().trim().min(1, 'Choose a picture.').max(200), contentType: z.string().trim().min(1).max(100), size: z.number().int().nonnegative() }).strict()

/** The programs whose stories this person writes: the Dean and the Secretary every program and the whole college, a Chair their own. */
export function newsScope(user: User): { programs: string[]; college: boolean } {
  if (!hasPermission(user, 'news.manage')) return { programs: [], college: false }
  if (hasRole(user, 'dean', 'secretary')) return { programs: [...programs], college: true }
  return hasRole(user, 'chair') && user.program ? { programs: [user.program], college: false } : { programs: [], college: false }
}
const writesNews = (user: User) => { const scope = newsScope(user); return scope.college || scope.programs.length > 0 }
export const canManageStory = (user: User, story: Pick<NewsStory, 'program'>) => {
  const scope = newsScope(user)
  return story.program ? scope.programs.includes(story.program) : scope.college
}
/** Alumni read the alumni stories; everyone else in the college the college ones. `everyone` reaches both. */
export const readsAudience = (user: User, audience: NewsAudience) => audience === 'everyone' || (hasRole(user, 'alumni') ? audience === 'alumni' : audience === 'college')
export const canSeeStory = (user: User, story: NewsStory) =>
  (story.status === 'published' && hasPermission(user, 'news.read') && readsAudience(user, story.audience)) || canManageStory(user, story)

function findStory(db: Database, user: User, id: string | undefined) {
  const story = db.news.find((entry) => entry.id === id)
  if (!story || !canSeeStory(user, story)) throw unavailable()
  return story
}
function managed(db: Database, user: User, id: string | undefined) {
  const story = findStory(db, user, id)
  if (!canManageStory(user, story)) throw deny()
  return story
}

/**
 * The byline: the office that wrote the story, not the person, as college news is signed. This also keeps a demo story
 * from being credited to a real person whose account wrote it.
 */
function byline(db: Database, story: NewsStory) {
  const writer = db.users.find((u) => u.id === story.createdBy)
  if (writer && hasRole(writer, 'dean')) return 'Office of the Dean'
  if (writer && hasRole(writer, 'secretary')) return 'CCS Office'
  if (writer && hasRole(writer, 'chair') && writer.program) return `${writer.program} Program Chair`
  return 'College of Computer Studies'
}
/** A story as this person sees it. The cover's storage key never leaves; readers get the cover route instead. */
function storyView(db: Database, user: User, story: NewsStory, full: boolean) {
  const manage = canManageStory(user, story)
  return {
    id: story.id, title: story.title, summary: story.summary, ...(full ? { body: story.body } : {}),
    ...(story.program ? { program: story.program } : {}), audience: story.audience, audienceLabel: audienceLabels[story.audience],
    ...(story.publishedAt ? { publishedAt: story.publishedAt } : {}),
    author: byline(db, story),
    ...(story.cover ? { cover: { url: `/api/news/${story.id}/cover`, fileName: story.cover.fileName } } : {}),
    ...(manage ? {
      status: story.status, canEdit: true, updatedAt: story.updatedAt,
      ...(story.upload ? { uploading: { fileName: story.upload.fileName, size: story.upload.size } } : {}),
    } : {}),
  }
}

const matches = (story: NewsStory, q: string) => [story.title, story.summary, story.body].some((text) => text.toLowerCase().includes(q))
const newestFirst = (a: NewsStory, b: NewsStory) => (b.publishedAt ?? b.updatedAt).localeCompare(a.publishedAt ?? a.updatedAt)

/**
 * P64: the stories this person may see, filtered by `q`, `program` (or `college` for the whole-college stories) and, for
 * writers, `status`. `id` opens one story.
 */
export function newsPage(repo: Repository, user: User, query: PageQuery = {}) {
  if (!canPage(user, newsPageId)) return Promise.reject(new ApiError(403, "This page isn't available to your role."))
  return repo.view((unit) => {
    const db = unit.read()
    const visible = db.news.filter((story) => canSeeStory(user, story))
    const q = query.q?.trim().toLowerCase()
    const stories = visible.filter((story) => (!q || matches(story, q))
      && (!query.program || (query.program === 'college' ? !story.program : story.program === query.program))
      && (!query.status || story.status === query.status)).sort(newestFirst)
    const scope = newsScope(user)
    const data: Record<string, unknown> = {
      stories: stories.map((story) => storyView(db, user, story, false)),
      filters: { programs: [...new Set(visible.flatMap((story) => (story.program ? [story.program] : [])))].sort(), college: visible.some((story) => !story.program) },
      canWrite: writesNews(user), writePrograms: scope.programs, writesCollege: scope.college, audienceLabels,
    }
    if (query.id) data.record = storyView(db, user, findStory(db, user, query.id), true)
    return JSON.parse(JSON.stringify({ pageId: newsPageId, title: pageTitles[newsPageId], scope: scopeLabel(user), data })) as { pageId: string; title: string; scope: string; data: Record<string, unknown> }
  }, reads)
}

type ActionResult = { ok: true; message: string; record?: unknown; removeKeys: string[] }
function runNewsAction(unit: UnitOfWork, user: User, request: ActionRequest): ActionResult {
  const db = unit.read()
  const at = now()
  switch (request.action as NewsAction) {
    case 'saveStory': {
      const p = storySchema.parse(request.payload)
      if (!canManageStory(user, p)) throw deny()
      if (!request.recordId) {
        const story: NewsStory = { id: unit.nextId('NEWS'), ...p, status: 'draft', createdBy: user.id, at, updatedAt: at }
        if (!story.program) delete story.program
        db.news.push(story)
        audit(unit, user, 'News story added', 'news', story.id)
        return { ok: true, message: 'Story saved as a draft. Add a cover picture if you like, then publish it.', record: storyView(db, user, story, true), removeKeys: [] }
      }
      const story = managed(db, user, request.recordId)
      // Saving replaces the program too: a story moved to the whole college must not keep the old one.
      delete story.program
      Object.assign(story, p, { updatedAt: at })
      audit(unit, user, 'News story edited', 'news', story.id)
      return { ok: true, message: story.status === 'published' ? 'Story saved. Readers see the change now.' : 'Story saved.', record: storyView(db, user, story, true), removeKeys: [] }
    }
    case 'publishStory': {
      const story = managed(db, user, request.recordId)
      if (story.status === 'published') throw conflict('This story is already published.')
      Object.assign(story, { status: 'published', publishedAt: story.publishedAt ?? at, updatedAt: at })
      audit(unit, user, 'News story published', 'news', story.id)
      return { ok: true, message: 'Story published. It now appears in CCS News.', record: storyView(db, user, story, true), removeKeys: [] }
    }
    case 'withdrawStory': {
      const story = managed(db, user, request.recordId)
      if (story.status !== 'published') throw conflict('Only a published story can be withdrawn.')
      Object.assign(story, { status: 'withdrawn', updatedAt: at })
      audit(unit, user, 'News story withdrawn', 'news', story.id)
      return { ok: true, message: 'Story withdrawn. Readers no longer see it; you can publish it again.', record: storyView(db, user, story, true), removeKeys: [] }
    }
    case 'deleteStory': {
      const story = managed(db, user, request.recordId)
      if (story.status !== 'draft' || story.publishedAt) throw conflict('A story that was published is withdrawn, not deleted.')
      db.news.splice(db.news.indexOf(story), 1)
      audit(unit, user, 'News draft deleted', 'news', story.id)
      return { ok: true, message: 'Draft deleted.', removeKeys: [story.cover?.key, story.upload?.key].filter((key): key is string => !!key) }
    }
    case 'removeCover': {
      const story = managed(db, user, request.recordId)
      if (!story.cover) throw conflict('This story has no cover picture.')
      const key = story.cover.key
      delete story.cover
      story.updatedAt = at
      audit(unit, user, 'News cover removed', 'news', story.id)
      return { ok: true, message: 'Cover picture removed.', record: storyView(db, user, story, true), removeKeys: [key] }
    }
  }
}

/** Runs a news action on P64. Stored pictures of a deleted draft or a removed cover are removed once the change is saved. */
export async function newsAction(repo: Repository, user: User, pageId: string, request: ActionRequest, storage?: MaterialStorage) {
  if (pageId !== newsPageId || !writesNews(user)) throw deny()
  const { removeKeys, ...result } = await repo.transact((unit) => runNewsAction(unit, user, request), writes)
  await Promise.all(removeKeys.map((key) => storage?.remove(key).catch(() => undefined)))
  return result
}

const fileProblem = (path: string, message: string) => new z.ZodError([{ code: 'custom', path: [path], message, input: undefined }])

/** Starts a cover picture upload for a story this person writes: a signed PUT for exactly this file. The current cover stays until the new one is confirmed. */
export async function startCoverUpload(repo: Repository, user: User, id: string, payload: unknown, storage?: MaterialStorage) {
  const p = coverUploadSchema.parse(payload)
  const problem = portalFileProblem('news', p)
  if (problem) throw fileProblem(/type/.test(problem) ? 'contentType' : 'size', problem)
  const upload = await repo.transact((unit) => {
    const story = managed(unit.read(), user, id)
    if (!storage) throw filesNotSetUp()
    const at = now()
    story.upload = { fileName: p.fileName, size: p.size, contentType: p.contentType, key: portalFileKey('news', story.id, ulid(), p.fileName), at }
    story.updatedAt = at
    return story.upload
  }, writes)
  const url = await storage!.uploadUrl(upload.key, upload.contentType, upload.size)
  return { upload: { url, method: 'PUT', headers: { 'Content-Type': upload.contentType, 'Content-Length': String(upload.size) }, expiresInSeconds: uploadUrlSeconds }, file: { fileName: upload.fileName, size: upload.size } }
}

/**
 * Confirms the uploaded picture once the stored file has the declared size and type. The cover is a copy the upload
 * address cannot reach; the upload, and the cover it replaces, are removed once the confirmation is saved.
 */
export async function completeCoverUpload(repo: Repository, user: User, id: string, storage?: MaterialStorage) {
  if (!storage) throw filesNotSetUp()
  const pending = await repo.view((unit) => managed(unit.read(), user, id).upload, reads)
  if (!pending) throw conflict('Start the upload first.')
  const stored = await storage.head(pending.key)
  if (!stored) throw conflict('The picture has not been uploaded yet. Upload it, then try again.')
  const declared = (file: { size: number; contentType?: string }) => file.size === pending.size && (file.contentType === undefined || file.contentType === pending.contentType)
  if (!declared(stored)) { await storage.remove(pending.key); throw conflict('The uploaded picture does not match what was declared. Upload it again.') }
  const frozen = portalFileKey('news', id, ulid(), pending.fileName)
  await storage.copy(pending.key, frozen)
  const copied = await storage.head(frozen)
  if (!copied || !declared(copied)) { await storage.remove(frozen); throw conflict('The uploaded picture does not match what was declared. Upload it again.') }
  const { replaced, view } = await repo.transact((unit) => {
    const db = unit.read()
    const story = managed(db, user, id)
    // Another upload started meanwhile: that one is now the pending picture, so this copy is not used.
    if (story.upload?.key !== pending.key) throw conflict('A newer upload was started for this story. Confirm that one instead.')
    const replaced = story.cover?.key
    story.cover = { fileName: pending.fileName, size: pending.size, contentType: pending.contentType, key: frozen }
    delete story.upload
    story.updatedAt = now()
    audit(unit, user, replaced ? 'News cover replaced' : 'News cover added', 'news', story.id)
    return { replaced, view: storyView(db, user, story, true) }
  }, writes).catch(async (error: unknown) => { await storage.remove(frozen).catch(() => undefined); throw error })
  await Promise.all([pending.key, replaced].filter((key): key is string => !!key).map((key) => storage.remove(key).catch(() => undefined)))
  return view
}

/** A short-lived link to a story's cover, shown in the browser, for anyone who may see the story. */
export async function coverUrl(repo: Repository, user: User, id: string, storage?: MaterialStorage) {
  const story = await repo.view((unit) => findStory(unit.read(), user, id), reads)
  if (!story.cover) throw unavailable()
  if (!storage) throw filesNotSetUp()
  return storage.downloadUrl(story.cover.key, story.cover.fileName, true)
}
