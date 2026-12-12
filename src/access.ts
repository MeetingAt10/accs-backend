import type { Role, User } from './schemas.js'
import type { Database, Report, Space, Thread } from './store.js'
import { consentWording } from './consent.js'

export const permissionRoles: Record<string, Role[]> = {
  'feed.read': ['student','organization','professor','staff','chair','dean','administrator','secretary','alumni'],
  // The Secretary posts too, announcements included: she is in charge of the college's announcements (decided 16 November 2026).
  'post.create': ['student','organization','professor','chair','dean','secretary'], 'post.anonymous': ['student'], 'announcement.publish': ['organization','professor','chair','dean','secretary'],
  // The Organization representative (decided 16 November 2026) and the CCS Secretary (decided 20 November 2026) message
  // anyone; to-dos are for every role that has a calendar.
  'message.send': ['student','organization','professor','chair','dean','secretary'], 'roster.view': ['student','organization','professor','chair','dean'], 'calendar.view': ['student','organization','professor','chair','dean','secretary'], 'todo.manage': ['student','organization','professor','chair','dean','secretary'], 'consultation.request': ['student'], 'consultation.decide': ['professor'],
  'report.create': ['student'], 'report.viewOwn': ['student'], 'case.view': ['professor','chair','dean'], 'case.act': ['professor','chair','dean'], 'case.convert': ['chair','dean'], 'cluster.review': ['chair'], 'analytics.view': ['chair','dean'],
  'evaluation.fill': ['student','professor'], 'evaluation.review': ['professor'], 'evaluation.configure': ['dean'], 'evaluation.results': ['professor','chair','dean'], 'offense.view': ['chair','dean'], 'goodmoral.review': ['dean'], 'restriction.manage': ['administrator','dean'], 'student.report': ['professor','chair','dean'], 'clearance.view': ['secretary','chair','dean'], 'load.manage': ['secretary'], 'strike.record': ['dean'], 'standing.viewOwn': ['student'], 'moderation.review': ['administrator'], 'moderation.referral': ['secretary'], 'moderation.dean': ['dean'], 'role.manage': ['administrator','secretary'], 'audit.view': ['administrator'],
  'directory.view': ['student','organization','professor','staff','chair','dean','administrator','secretary'], 'self.manage': ['student','organization','professor','staff','chair','dean','administrator','secretary','alumni'], 'assistant.use': ['student','organization','professor','chair','dean','administrator','secretary'],
  // Account provisioning has no page; it is the /api/accounts routes. The Dean activates the secretary, who creates every other account.
  'account.activateSecretary': ['dean'], 'account.setupDean': ['administrator'], 'account.provision': ['secretary'],
  // The Secretary and the Dean create organizations and their accounts (decided 19 November 2026).
  'organization.create': ['secretary','dean'],
  // Decided 20 November 2026: the Secretary and the System Administrator both change roles, and the Secretary approves
  // permission change requests. Only the Secretary decides them; her own changes apply directly (QA v5 D2).
  'permission.review': ['secretary'],
  // The Capstone Archive (proposal Phase 2, decided 9 December 2026): everyone in the college reads the papers' details and
  // abstracts; only faculty, the Chairs, the Dean and the Secretary open the PDF, so students and alumni never do. A Chair
  // adds the papers of their own program, the Dean any program (archive.ts).
  'archive.read': ['student','organization','alumni','professor','staff','chair','dean','secretary'], 'archive.download': ['professor','chair','dean','secretary'], 'archive.manage': ['chair','dean'],
  // CCS News (Phase 3, 12 December 2026): the college reads it (alumni only the stories meant for them, news.ts); the Dean
  // and the Secretary write for any program or the whole college, a Chair for their own program.
  'news.read': ['student','organization','alumni','professor','staff','chair','dean','secretary'], 'news.manage': ['chair','dean','secretary'],
  // Lab Equipment (proposal, 9 December 2026): the CCS laboratory staff keep the equipment and decide loans; students,
  // organizations and faculty borrow. Alumni do not.
  'lab.manage': ['staff'], 'lab.borrow': ['student','organization','professor','chair','dean','secretary'],
  // The alumni portal (9 December 2026): the directory, the tracer survey, and marking graduates.
  'alumni.directory': ['alumni','professor','chair','dean','secretary'], 'alumni.manage': ['chair','dean','secretary'],
  'tracer.answer': ['alumni'], 'tracer.manage': ['dean','secretary'],
  // Request Forms (proposal, Phase 5, 9 December 2026): students, alumni and organizations file; advisers, Chairs, the
  // Dean and the Secretary approve the steps that are theirs; the Dean and the Secretary set the forms up.
  'request.file': ['student','alumni','organization'], 'request.review': ['professor','chair','dean','secretary'], 'request.setup': ['dean','secretary'],
}

/**
 * Permissions no request can change: who manages roles, accounts, approvals and the audit trail stays as coded, so an
 * approved request can never hand out the power to approve or to grant more.
 */
export const lockedPermissions: readonly string[] = ['role.manage', 'permission.review', 'account.activateSecretary', 'account.setupDean', 'account.provision', 'audit.view']

/** Approved permission changes, "role:permission" -> allowed. The API reloads them on every request (app.ts). */
let approvedOverrides: Readonly<Record<string, boolean>> = {}
export function setApprovedOverrides(overrides: Record<string, boolean>) {
  approvedOverrides = Object.fromEntries(Object.entries(overrides).filter(([key]) => !lockedPermissions.includes(key.slice(key.indexOf(':') + 1))))
}
/** Whether a role holds a permission: an approved change where there is one, otherwise the coded matrix above. */
export function roleHas(role: Role, permission: string) {
  const key = `${role}:${permission}`
  return key in approvedOverrides ? approvedOverrides[key]! : !!permissionRoles[permission]?.includes(role)
}
export const pagePermissions: Record<string, string[]> = {
  P55: ['archive.read'], P64: ['news.read'], P56: ['lab.manage'], P57: ['lab.borrow'], P58: ['alumni.directory'], P59: ['tracer.answer', 'tracer.manage'], P60: ['alumni.manage'], P61: ['request.file'], P62: ['request.review'], P63: ['request.setup'],
  P01: ['self.manage'], P02: ['self.manage'], P03: ['self.manage'], P04: ['feed.read'], P05: ['post.create'], P06: ['feed.read'], P07: ['roster.view'], P08: ['roster.view'], P09: ['directory.view'], P10: ['directory.view'], P11: ['message.send'], P12: ['message.send'], P13: ['calendar.view'], P14: ['consultation.request','consultation.decide'], P15: ['consultation.request'], P16: ['consultation.request','consultation.decide'], P17: ['consultation.decide'], P18: ['report.viewOwn'], P19: ['report.create'], P20: ['report.viewOwn'], P21: ['case.view'], P22: ['case.view'], P23: ['cluster.review'], P24: ['cluster.review'], P25: ['analytics.view'], P26: ['evaluation.fill','evaluation.results','evaluation.configure'], P27: ['evaluation.fill'], P28: ['evaluation.results'], P29: ['evaluation.results'], P30: ['evaluation.configure'], P31: ['evaluation.configure'], P32: ['evaluation.review'], P33: ['offense.view'], P34: ['offense.view'], P35: ['restriction.manage'], P36: ['standing.viewOwn'], P53: ['clearance.view'], P54: ['load.manage'], P37: ['directory.view'], P38: ['directory.view'], P39: ['self.manage'], P40: ['self.manage'], P41: ['assistant.use'], P42: ['self.manage'], P43: ['self.manage'], P44: ['self.manage'], P45: ['audit.view'], P46: ['role.manage'], P47: ['role.manage'], P48: ['role.manage'], P49: ['moderation.review','moderation.referral','moderation.dean'], P50: ['moderation.review','moderation.referral','moderation.dean'], P51: ['audit.view'], P52: ['audit.view'],
}
export const pageTitles: Record<string, string> = { P55:'Capstone Archive',P64:'CCS News',P56:'Lab Equipment',P57:'Borrow equipment',P58:'Alumni directory',P59:'Tracer survey',P60:'Graduates',P61:'Requests',P62:'Request queue',P63:'Request forms',P01:'ACCS',P02:'Sign in',P03:'Home',P04:'Feed',P05:'New post',P06:'Discussion',P07:'Classes and sections',P08:'Class space',P09:'Organizations',P10:'Organization',P11:'Messages',P12:'Conversation',P13:'Calendar',P14:'Appointments',P15:'Faculty availability',P16:'Appointment request',P17:'My availability',P18:'My reports',P19:'New report',P20:'Report',P21:'Case queue',P22:'Case workspace',P23:'Similar reports',P24:'Group review',P25:'Analytics',P26:'Evaluations',P27:'Evaluation form',P28:'Evaluation results',P29:'Faculty results',P30:'Evaluation cycles',P31:'Cycle editor',P32:'Review questions',P33:'Student records',P34:'Student record',P35:'Restrictions',P36:'My standing',P37:'Personnel directory',P38:'Profile',P39:'My profile',P40:'Notifications',P41:'Assistant',P42:'Help',P43:'Settings',P44:'Notification priorities',P45:'Administration',P46:'Users and roles',P47:'User assignment',P48:'Permission matrix',P49:'Moderation',P50:'Moderation review',P51:'Audit trail',P52:'Monitoring',P53:'Clearance',P54:'Faculty load' }
export function hasRole(user: User, ...roles: Role[]) { return user.roles.some(role => roles.includes(role)) }
export function hasPermission(user: User, permission: string) { return !!permissionRoles[permission] && user.roles.some(role => roleHas(role, permission)) && !user.restrictions.includes(permission) }
export function permissions(user: User) { return Object.keys(permissionRoles).filter(key => hasPermission(user,key)) }
export function canPage(user: User, pageId: string) {
  if ((pageId === 'P07' || pageId === 'P08') && !hasRole(user,'student','professor','chair','dean')) return false
  return !!pagePermissions[pageId]?.some(key => hasPermission(user,key))
}
export function allowedPages(user: User) { return Object.keys(pagePermissions).filter(pageId => canPage(user,pageId)) }
export function canSpace(user: User, space: Space) { return hasRole(user,'dean') || hasRole(user,'chair') && user.program === space.program || hasRole(user,'professor') && space.professorIds.includes(user.id) || hasRole(user,'student') && space.studentIds.includes(user.id) }
/** The organization an organization account runs. Accounts created before 23 November 2026 carry no organizationId, so the organization it represents counts too. */
export function ownOrganizationId(db: Database, user: User) { return user.organizationId ?? db.organizations.find(org => org.representativeId === user.id)?.id }
export function isOrganizationMember(db: Database, user: User, organizationId: string) { return db.organizations.some(org => org.id === organizationId && (org.representativeId === user.id || org.memberIds.includes(user.id))) }
export function canAudience(db: Database, user: User, audience: string, privateContent = false) {
  // The alumni portal has its own announcements: alumni read only those, and in the college only the people who may
  // announce there (the Dean, the Secretary) and the administrator see them (9 December 2026).
  if (hasRole(user,'alumni')) return audience === 'alumni'
  if (audience === 'alumni') return hasRole(user,'dean','secretary','administrator')
  if (audience === 'college') return true
  // The CCS Secretary reads and posts in the Feed like the Dean (QA 19 November), the faculty audience included.
  if (audience === 'faculty') return hasRole(user,'professor','chair','dean','administrator','secretary')
  const [kind,id] = audience.split(':')
  if (kind === 'program') return user.program === id || hasRole(user,'dean','administrator','secretary')
  if (kind === 'space') { const space = db.spaces.find(s => s.id === id); return !!space && (hasRole(user,'administrator') || canSpace(user,space)) }
  if (kind === 'organization') return !privateContent || isOrganizationMember(db,user,id!)
  return false
}
export function canPublish(db: Database, user: User, audience: string, announcement: boolean, operation: 'create' | 'comment' | 'react' = 'create') {
  // Anyone who reads the post may react to it: the Dean, Chairs and professors could not react to college posts, because
  // reacting followed the rules for starting a discussion there (QA 17 November). A restricted student still can't post.
  if (operation === 'react') return hasPermission(user,'feed.read') && canAudience(db,user,audience,audience.startsWith('organization:'))
  // Anyone who may post and reads the post may comment on it: professors and Chairs could not comment on college posts,
  // because commenting followed the rules for starting a discussion there (QA 19 November). Comment restrictions still apply.
  if (operation === 'comment') return !user.restrictions.includes('post.comment') && hasPermission({ ...user, restrictions: user.restrictions.filter(key => key !== 'post.create') },'post.create') && canAudience(db,user,audience,audience.startsWith('organization:'))
  const participant = operation === 'create' ? user : { ...user, restrictions: user.restrictions.filter(key => key !== 'post.create') }
  if (!hasPermission(participant, announcement ? 'announcement.publish' : 'post.create') || !canAudience(db,user,audience,audience.startsWith('organization:'))) return false
  if (!announcement) {
    const space = db.spaces.find(s => audience === `space:${s.id}`)
    if (hasRole(user,'student') && (audience === 'college' || audience === `program:${user.program}` || !!space?.studentIds.includes(user.id) || audience.startsWith('organization:') && isOrganizationMember(db,user,audience.split(':')[1]!))) return true
    if (hasRole(user,'organization') && audience === `organization:${ownOrganizationId(db,user)}`) return true
    if (hasRole(user,'professor') && (audience === 'faculty' || !!space?.professorIds.includes(user.id))) return true
    if (hasRole(user,'chair') && (audience === 'faculty' || audience === `program:${user.program}`)) return true
    return hasRole(user,'dean','secretary') && ['college','faculty'].includes(audience)
  }
  if (hasRole(user,'dean') && audience === 'college') return true
  if (hasRole(user,'dean','secretary') && audience === 'alumni') return true
  if (hasRole(user,'secretary') && ['college','faculty'].includes(audience)) return true
  if (hasRole(user,'chair') && audience === `program:${user.program}`) return true
  if (hasRole(user,'organization') && audience === `organization:${ownOrganizationId(db,user)}`) return true
  const space = db.spaces.find(s => audience === `space:${s.id}`)
  return hasRole(user,'professor') && !!space?.professorIds.includes(user.id)
}
export function canReach(db: Database, user: User, target: User) {
  if (user.id === target.id || !hasPermission(user,'message.send') || !target.active) return false
  // The Organization representative and the CCS Secretary message anyone, and anyone who can message may write to them
  // first as well as answer them (QA V3, 20 November 2026: a professor finds the Secretary among recipients).
  if (hasRole(user,'organization','secretary') || hasRole(target,'organization','secretary')) return true
  const targetFaculty = hasRole(target,'professor','chair','dean')
  const shared = db.spaces.some(space => (space.studentIds.includes(user.id) || space.professorIds.includes(user.id)) && (space.studentIds.includes(target.id) || space.professorIds.includes(target.id)))
  if (hasRole(user,'student') && (hasRole(target,'student') || hasRole(target,'professor')) && shared) return true
  if (hasRole(user,'professor') && (targetFaculty || hasRole(target,'student') && shared)) return true
  if (hasRole(user,'chair') && targetFaculty && user.program === target.program) return true
  if (hasRole(user,'dean') && targetFaculty) return true
  return false
}
export function canThread(db: Database, user: User, thread: Thread) {
  if (!hasPermission(user,'message.send') || !thread.memberIds.includes(user.id)) return false
  if (thread.spaceId) { const space = db.spaces.find(s=>s.id===thread.spaceId); return !!space && (hasRole(user,'student') && space.studentIds.includes(user.id) || hasRole(user,'professor') && space.professorIds.includes(user.id)) }
  // A group conversation someone started (decided 16 November 2026: anyone may) is open to its members.
  if (thread.group) return true
  // A member can always open a direct conversation, even when only the other side may start one (the Secretary writes to a professor).
  return true
}
// A concern about the adviser never reaches the adviser, whatever stage it is at.
export function isConflicted(user: User, report: Report) { return report.involvedUserIds.includes(user.id) || (report.bypassed || report.aboutAdvisor) && report.adviserId === user.id }
// Baseline of 10 November 2026: the Program Chair has access to every concern of their program and the Dean to every concern of
// the college, without the student's permission. A report filed under an earlier consent wording keeps what the student agreed
// to then: its allowChair / allowDean answers still decide, as before (a concern about the adviser always reaches the Chair).
// A student's report stored before consent was recorded counts as earlier consent too; a faculty report has none to keep.
export const earlierConsent = (report: Report) => report.source !== 'faculty' && (!report.consent || report.consent.version < consentWording.version)
const chairMay = (user: User, report: Report) => hasRole(user,'chair') && user.program === report.program && (!earlierConsent(report) || report.allowChair === true || report.aboutAdvisor === true)
const deanMay = (user: User, report: Report) => hasRole(user,'dean') && (!earlierConsent(report) || report.allowDean === true)
/** The Program Chair (own program) and the Dean oversee every concern in scope, whatever stage it is at. */
export function overseesCase(user: User, report: Report) { return report.ownerId !== user.id && !isConflicted(user,report) && (chairMay(user,report) || deanMay(user,report)) }
/** Overseers read the full concern unless the adviser marked it confidential; then they see its status only. */
export function canReadCase(user: User, report: Report) { return overseesCase(user,report) && report.confidential !== true }
export function canActCase(user: User, report: Report) {
  if (isConflicted(user,report) || report.ownerId === user.id) return false
  return report.stage === 'adviser' && hasRole(user,'professor') && report.adviserId === user.id || report.stage === 'chair' && chairMay(user,report) || report.stage === 'dean' && deanMay(user,report)
}
/** For counts that span every stage (analytics): the reports this person's office may see, whichever stage they are at. */
export function canCountCase(user: User, report: Report) { return overseesCase(user,report) }
/** Who handles a stage: the adviser of the report, the Program Chair of its program, the Dean. */
function handlesStage(user: User, report: Report, stage: Report['stage']) {
  return stage === 'adviser' ? hasRole(user,'professor') && report.adviserId === user.id : stage === 'chair' ? chairMay(user,report) : deanMay(user,report)
}
/** An office the case has moved past: it handled a stage in the history that is not the current one. It keeps the status updates (#30). */
export function isEarlierHandler(user: User, report: Report) {
  if (report.ownerId === user.id || isConflicted(user,report) || canActCase(user,report)) return false
  return report.history.some(entry => entry.stage !== report.stage && handlesStage(user,report,entry.stage))
}
export function canViewCase(user: User, report: Report) { return report.ownerId !== user.id && !isConflicted(user,report) && (canActCase(user,report) || overseesCase(user,report) || isEarlierHandler(user,report) || report.history.some(entry => entry.actorId === user.id && entry.actorRole !== 'student' && user.roles.includes(entry.actorRole as Role) && (entry.actorRole !== 'chair' || user.program === report.program))) }
export function canStudentRecord(db: Database, user: User, student: User) { return hasRole(student,'student') && (hasRole(user,'dean') || hasRole(user,'chair') && user.program === student.program) }
export function canFacultyResult(user: User, faculty: User) { return hasRole(user,'dean') || hasRole(user,'chair') && user.program === faculty.program || hasRole(user,'professor') && user.id === faculty.id }
export function scopeLabel(user: User) { return hasRole(user,'administrator') ? 'Platform administration' : hasRole(user,'chair') ? `${user.program} program` : hasRole(user,'dean') ? 'College of Computer Studies' : user.office || [user.program,user.section && `Section ${user.section}`].filter(Boolean).join(' · ') || 'Your permitted workspace' }
