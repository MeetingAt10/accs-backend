# Backend

Node + Express 5 + TypeScript. Zod-validated env, helmet, cors. Tests with Vitest + Supertest.

```
cp .env.example .env
npm install
npm run dev          # http://localhost:3000, GET /api/health
npm test
npm run typecheck
npm run build && npm start
npm run build:lambda # bundles src/lambda.ts to dist-lambda/index.cjs
```

Node 22 or later. Environment variables are parsed in `src/env.ts`:

- `PORT` (default 3000) and `NODE_ENV` (`development`, `test`, `production`; default `development`).
- `CORS_ORIGIN`: comma-separated allowed browser origins (default `http://localhost:5173`). All modules are served from the one portal host, and the portal calls this API with credentials, so list only the portal origin in deployed environments.
- `TABLE_PREFIX`: DynamoDB table prefix. Set on the Lambda; see Storage boundary and Sessions.
- `SEED_ROSTER` (`true` or `false`; default `true`): seeds the 58 real CCS faculty and personnel on top of the demo accounts. They sign in with the shared `SEED_PASSWORD`.
- `AUTH_STORE_BUCKET`, `AUTH_STORE_KEY`, `AUTH_STORE_FILE`: where accounts live; see Accounts and sign-in.
- `MAIL_FROM`: verified Amazon SES sender of password reset codes, new-concern emails and account invites; see Password reset codes, New-concern emails and Account provisioning.
- `MATERIALS_BUCKET`: private S3 bucket for class material files; see Subjects and class materials.
- `MEDIA_CDN_DOMAIN`, `MEDIA_KEY_PAIR_ID`, `MEDIA_PRIVATE_KEY_PARAMETER`: CloudFront media CDN for pictures and videos on posts; see Pictures and videos on posts.
- `APP_URL`: address of the portal, for links in emails (default: the first `CORS_ORIGIN`).
- `SEED_PASSWORD` (at least 10 characters): the shared sign-in password of the seeded demo accounts. Deployed stacks set it. Without it, production disables seeded sign-in, and local runs and tests use a built-in default. On Lambda with any other `NODE_ENV` (including an unset one, which defaults to `development`), the API fails at startup rather than accept the built-in password. It is not in `.env.example`.

CI (`.github/workflows/ci.yml`) runs `typecheck`, `test`, and `build:lambda` on pull requests. A push to `main` or `dev` (`deploy.yml`) runs the same checks, then uploads `dist-lambda/index.cjs` as the code of the API Lambda in the `accs-prod` (`main`) or `accs-dev` (`dev`) stack.

`tests/doc003-modules.test.ts` checks the DOC003 module inventory (`tests/fixtures/doc003-modules.json`, 58 modules): for each module, every owning role can sign in as its seeded account and reach at least one of the module's pages.

System concept not defined yet.

## Storage boundary

Routes and domain rules reach data only through `Repository` (`src/store.ts`). `view` runs read-only work: its changes are discarded and its result is detached. `transact` is all or nothing: if the work throws, nothing it changed is kept. The work itself stays synchronous, so a backend does its I/O before and after it, and one unit of work is never interleaved with another. `GET /api/pages/P34` uses `transact` because opening a student record writes an audit entry. Both take an optional list of stored collections the work touches; the lookups that run on every request (session, sign-in, account sync) name none, so a backend that loads on demand skips them.

Two implementations:

- `createMemoryRepository` (`src/store.ts`): all state in one process. Used in tests and local runs, so data is per instance and lost on restart.
- `createRecordRepository` (`src/persist.ts`): used on a deployed stack, when `TABLE_PREFIX` is set and `NODE_ENV` is not `test` (`createRepository` makes the choice; handing it a DynamoDB client, real or fake, overrides the test rule). It needs no new infrastructure: only `TABLE_PREFIX` and the item-level access the Lambda role already has (`Query`, `TransactWriteItems` as `PutItem`; no `Scan`).

### Shared state (record repository)

The seed is the base. Twenty-five collections are shared by every instance and survive a cold start; each lives in its domain table (accs-architecture ADR 0004):

| Collection | Table |
|---|---|
| `reports`, `clusters` | `ccs_grievance` |
| `consultations`, `slots`, `events`, `todos`, `loadSchedules` | `ccs_scheduling` |
| `materials` | `ccs_academic` |
| `threads` | `ccs_messaging` |
| `notifications`, `settings` | `ccs_notification` |
| `posts` (with their comments and reactions) | `ccs_community` |
| `moderation` | `ccs_moderation` |
| `cycles`, `assignments`, `followUps` | `ccs_evaluation` |
| `restrictions`, `referrals`, `strikes`, `strikeSettlements`, `goodMoral` | `ccs_discipline` |
| `drafts`, `telemetry` | `ccs_assistant` |
| `permissionOverrides` | `ccs_identity` |
| `audit` | `ccs_audit` (add-only: entries are only ever put, never changed or deleted) |

One item per record: `PK = STATE#<collection>`, `SK` the record ID, `data` the record as JSON text, a numeric `version`, and `entity_type = STATE`. A stored record replaces the seeded record with the same ID; a record deleted from the seed (an availability slot) is kept as an item with `deleted` set, so it stays hidden. A seeded record that has been changed is stored whole, so later edits to its seed text do not reach it.

`drafts`, `settings`, and `permissionOverrides` are objects in the code; each key is stored as its own record. `goodMoral` has one record per student, with the student ID as `SK`. These are generic `STATE` items: the tables follow DOC006, but the items do not use its item types or attribute names.

- `view` queries each collection it needs (strongly consistent, every page of the result, in parallel), lays the records over the seed, and runs the work on that private copy.
- `transact` does the same, then writes only the records that changed, each conditioned on the version it read (`attribute_not_exists(PK)` for a new record), in one `TransactWriteItems` per 100 writes. If another instance changed a record first, the work runs again on fresh data, up to 3 times in all, and then the call fails with `409 CONFLICT`. A change of more than 100 records is split into several transactions; if a later one loses a race the work is not run again, since the earlier ones are already stored, and the call fails with `409`. Transactions on one instance take turns.
- The write check is per record: two instances changing the same record cannot both win (one slot, one consultation), but a unit of work that only reads a record and acts on it is not re-checked.
- Every `view` and action loads all 25 collections (one parallel query each) unless it names fewer. The session check on every authenticated request names only `restrictions`. Notifications, telemetry, and the audit trail grow without bound; they need a per-user key or a time window before the pilot gets large.
- A post is one record, so comments racing on the same post retry, and can reach the `409`. A cycle that generates more than 100 assignments is written in several transactions, so that change is not atomic.

### Portal tables and the daily job (9 December 2026)

The proposal's portals each get a table of their own: `ccs_services` (Request Forms), `ccs_laboratory` (Lab Equipment), `ccs_archive` (Capstone Archive), `ccs_news` (CCS News and documents) and `ccs_alumni` (Alumni). They are listed in `portalTables` (`src/env.ts`) and come with their own infrastructure release, so a stack may run before they exist:

- A unit of work that names no collections loads `defaultCollections`: every stored collection except those in a portal table. Only a portal's own pages, which name their collections, read a portal table, so every other page keeps working without it.
- A table DynamoDB does not have (`ResourceNotFoundException`, on a read or a write) is reported as `TableMissing`, and the request answers `503 NOT_SET_UP` ("This part of ACCS is not set up yet").
- Each portal adds its own collections as it is built: `papers` (the Capstone Archive) is in `ccs_archive`; `equipment` and `loans` (Lab Equipment) are in `ccs_laboratory`.

Portal files reuse the class material upload flow and its bucket, under `materials/<area>/<record>/<file>/<name>` (`portalFiles`, `portalFileProblem` and `portalFileKey` in `src/material-storage.ts`): request attachments (PDF or pictures, 10 MB, five per request), laboratory photos (10 MB), capstone papers (PDF, 20 MB), news pictures (10 MB) and documents (the class material types, 25 MB).

Once a day an EventBridge rule invokes the Lambda with `{ "source": "accs.scheduler", "task": "daily" }`. The handler runs `runDailyJob` (`src/jobs.ts`) on the app's repository, with the accounts laid over it first, instead of passing the event to Express, and logs the result. Each task in `dailyTasks` runs in turn, and a task that fails is recorded without stopping the others. Its one task is the Lab Equipment reminders (below).

Portal pages take the IDs P55 to P99. The `alumni` role (Alumni) is a single-role account that, for now, reaches only its own account; each alumni portal adds its permissions.

Four collections stay on the seed, per instance: `users` (accounts come from the auth store below), `spaces` (only changed from the auth store), and `organizations` and `offenses` (no route writes them). `src/records.ts` holds the small `RecordStore` interface (`list`, `write`), its DynamoDB implementation, and an in-memory one the tests use to run two app instances over one store.

## Capstone Archive

Page P55 (`src/archive.ts`, proposal Phase 2, decided 9 December 2026). It loads only `papers`, so it answers `503 NOT_SET_UP` until `ccs_archive` is deployed while every other page keeps working.

- **Reading:** every college role but the System Admin reads the published papers: title, authors, adviser, program, school year, keywords, and the abstract (shortened in the list, whole with `?id=`). Filters: `q` (any of those words), `program`, `year` (the first year of the school year) and, for those who manage papers, `status`.
- **The PDF:** only faculty, the Program Chairs, the Dean and the CCS Secretary open it (`archive.download`), through `GET /api/archive/papers/:id/file` (a five-minute signed link; `?inline=1` to view it in the browser). Students, organization accounts and alumni never do, even if an approved permission change gave their role `archive.download`; they see no file details at all.
- **Managing:** a Program Chair adds and edits the papers of their own program, the Dean those of any program (`archive.manage`, actions `savePaper`, `publishPaper`, `withdrawPaper` with a reason, `deletePaper`). A paper starts as a draft and is published only once its PDF is confirmed. A paper that was ever published is withdrawn (hidden from readers, and can be published again), never deleted; only a draft is deleted, with its stored files. Every change goes to the audit trail.
- **Uploading:** `POST /api/archive/papers/:id/upload` (`fileName`, `contentType`, `size`; PDF only, at most 20 MB) returns a signed PUT, then `POST /api/archive/papers/:id/upload/complete` checks the stored size and type and keeps a copy the upload address cannot reach, under `materials/archive/<paper>/<file>/<name>`. A published paper keeps its current PDF until a replacement is confirmed; the replaced file and the upload are then removed.
- The seed has three made-up papers: one published per program (BSIT, BSCS, no PDF) and a BSIT draft.

## Lab Equipment

Pages P56 (the CCS laboratory staff, `lab.manage`) and P57 (borrowers: students, organizations, faculty, the Chairs, the Dean and the Secretary, `lab.borrow`; not alumni), in `src/lab.ts`. They load only `equipment` and `loans`.

- **Equipment:** property tag (unique), name, category, location, condition (Good, Fair, Damaged), whether it may leave the laboratory, notes. Its status follows the loans and repairs: available, reserved, borrowed, under repair, retired. Editing the details never changes the status or condition.
- **A loan:** a borrower requests an item for dates (from today, at most 14 days, at most 3 open requests and loans per person, one per item). The staff approve it (the item is reserved; a second overlapping approval is refused), hand it over (borrowed), and take it back with the condition it returned in. A borrower can cancel until it is handed over; the staff can reject with a reason. Borrowers see when an item is taken, not by whom.
- **Damage:** returning an item as Damaged, or reporting damage on one in the laboratory, opens a repair and takes it out of borrowing; those holding an approved loan for it are told. Closing the repair as fixed makes it available again; writing it off retires it.
- **Reminders** (the daily job, `sendLabReminders`): the borrower hears the day before the due date, on it, and every day it is overdue (urgent), at most once a campus day; every active Staff account gets one overdue summary a day. These notifications (kind `laboratory`) ignore mute settings.
- Notifications go to the staff for a new request, and to the borrower for an approval, a rejection with its reason, and a reserved item going into repair. Every change is in the audit trail.
- The seed has 11 made-up items and 5 loans: one overdue, one out, one approved, one waiting, one returned; one item under repair, one kept in the laboratory, one retired. It also has a demo alumni account, `QCU-ALUMNI-IT` (a BSIT graduate, seed password), which reaches its own account and the Capstone Archive.

## Accounts and sign-in

| Endpoint | Body | Result |
|---|---|---|
| `POST /api/auth/sign-in` | `{ emailOrId, password, remember? }` | 200 + session cookie + session; 401 `INVALID_CREDENTIALS`; 429 `TOO_MANY_ATTEMPTS` after 5 failures in 15 minutes from one client (source IP) for one identifier, so failures elsewhere do not block the owner. The count is shared by every Lambda instance (see Attempt limits). `emailOrId` is the email, account ID, student ID, or username, in any case. A deactivated account gets the same 401 |
| `POST /api/auth/complete-first-login` | `{ password, currentPassword?, username? }` (signed in) | 200 + session; 400 `INVALID_CREDENTIALS` (wrong temporary password, when sent), 400 `VALIDATION_ERROR` (weak password, bad username, or either one unchanged), 409 `CONFLICT` (username taken, or already done); sets the password (and the username when sent; otherwise the temporary username stays), clears `mustChangeCredentials`, keeps this session, signs out the others. The first-login page sends only `password`: the session already proves the temporary password |
| `POST /api/auth/forgot-password` | `{ emailOrId }` | Always 200, same answer for unknown accounts. Issues a 6-digit code and delivers it on the configured channel (see Password reset codes): emailed when `MAIL_FROM` is set, logged on local runs without it, and not issued in production without it. A failed email is logged and still answers the same 200. Within the 60-second cooldown or past 5 codes per hour it issues nothing and still answers the same 200 |
| `POST /api/auth/reset-password` | `{ emailOrId, code, password }` | 200 and signs out every session; 400 `INVALID_CODE` |
| `POST /api/admin/accounts/:id/reset-code` | `{}` (administrator) | 200 with `record.code`, shown once; audited as `Password reset code issued`; 403 for other roles |
| `POST /api/auth/change-password` | `{ currentPassword, password }` (signed in) | 200; 400 `INVALID_CREDENTIALS` |
| `POST /api/auth/sign-out-others` | `{}` (signed in) | 200. Ends every other session of the account; this one stays signed in. Audited. |
| `POST /api/auth/sign-out` | `{}` | Clears the cookie |
| `GET /api/session` | | `{ user, permissions, allowedPages, roleLabels }`; `user` includes `username` and `mustChangeCredentials` |

Passwords are hashed with `crypto.scryptSync` and need 10+ characters with upper and lower case, a number, and a symbol. Usernames are 3 to 32 characters (`a-z`, `0-9`, `.`, `_`, `-`), stored in lower case, and unique across every sign-in identifier (IDs, emails, student IDs, usernames), so an identifier never reaches the wrong account. Accounts are not self-registered; they come from the secretary (see below).

**Forced change.** An account created by the secretary, and the secretary once the Dean activates it, has a temporary username and password and `mustChangeCredentials: true`. Until `complete-first-login` succeeds, every authenticated `/api` route except `GET /api/session` and `POST /api/auth/sign-out` answers `403` with code `CREDENTIALS_CHANGE_REQUIRED`.

**Where accounts live.** All account state is in the auth store (`src/auth.ts`): an S3 object when `AUTH_STORE_BUCKET` is set (Lambda; `AUTH_STORE_KEY`, default `auth-store.json`), otherwise a JSON file at `AUTH_STORE_FILE` (default `/tmp/accs-auth-store.json`). Tests use an in-memory store. It holds the accounts created after the seed, any change to a seeded account, the password hashes, and `advisorAssignments`. A stored account record replaces the seeded user with the same ID on every instance (role, program, `active`, username, adviser), so changes persist across instances and cold starts, including the profile text a person edits themselves (title, bio, education, office hours). Role and active changes made on the administrator's pages (`updateRoles`) are saved there too. Writes carry the object's ETag; a write that loses the race reloads and runs its change again, up to 5 attempts, and then the call fails with `409 CONFLICT` ("Someone else changed this at the same time. Try again."), saving nothing. Each request reads the store once (cached for 2 seconds, then a conditional GET); requests that arrive while that GET is under way share it, and a GET that started before this instance's own write is dropped so it cannot replace the newer copy. The repository is touched only when the stored data changed.

Seeded demo accounts (`QCU-STU-IT-A`, `ACCS-ADMIN`, ...) sign in with their ID or email and the shared `SEED_PASSWORD` until they set a password; rotate or disable this shared password before real users join. The seeded secretary, `QCU-SECRETARY`, is inactive and never accepts the shared password: it signs in only with credentials the Dean issued.

Demo accounts have generic names (`Demo Dean`, `Demo Chair Alpha`, `Demo Professor Charlie`, `Demo Student Foxtrot`, ...). The 58 real CCS faculty and personnel (`src/faculty-roster.ts`) are seeded on every stack, production included: the Dean is Dr. Paula Joy L. Dela Cruz (`QCU-FAC-PAULA-DELACRUZ`, roles `dean` and `professor`) and the demo Dean `CCS-DEAN` is inactive. With `SEED_ROSTER=false` the roster is left out and `CCS-DEAN` is the active Dean.

Seeded accounts have made-up addresses on `access-ccs.com`, the domain we own (#69), for example `stu.it.a@access-ccs.com` and `dean@access-ccs.com`. Until 13 November 2026 they were on `qcu.edu.ph`, QCU's real domain. A seeded account stored with its old `qcu.edu.ph` address (on `accs-dev-` tables seeded before the change) is read with its `access-ccs.com` address (`applyAccounts`) and saved that way the next time the account changes; nothing needs re-seeding. Seeded accounts are still never emailed. Real accounts, imported or created by the Secretary, keep their real `qcu.edu.ph` addresses.

## Account provisioning

The Dean activates the secretary, and the secretary creates and manages every other account. Routes are under `/api/accounts`, need a session, check permission (`account.activateSecretary` for the Dean, `account.provision` for the secretary) and validate with zod. Failures use the usual `{ error, code, fields? }` body: `401 UNAUTHENTICATED`, `403 FORBIDDEN` (wrong role), `403 CREDENTIALS_CHANGE_REQUIRED`, `400 VALIDATION_ERROR`, `404 UNAVAILABLE`, `409 CONFLICT`. Successful changes answer `{ ok: true, message, record }`.

An `AccountSummary` is `{ id, name, email, roles, program?, section?, campus?, year?, studentId?, adviserId?, active, mustChangeCredentials? }`. Credentials are `{ username, temporaryPassword }`, returned in the response that creates them and never again: only the hash is stored, and neither the audit trail nor the logs hold them. A temporary password is 14 characters and starts with a letter or digit, never `=`, `+`, `-`, or `@`, because the secretary downloads credentials as CSV and a spreadsheet reads a cell that starts with one of those as a formula.

| Route | Who | Body / query | Result |
|---|---|---|---|
| `GET /api/accounts/types` | Dean, secretary | | `{ types: [{ type, label, active, inactive, canManage }], secretary? }` for `secretary`, `faculty`, `advisor` (faculty with a year assignment), `chair`, `student`. `canManage` is true for `secretary` when the caller is the Dean and for the rest when the caller is the secretary. `secretary` is the secretary's `AccountSummary` |
| `POST /api/accounts/dean/setup` | System Administrator | `{ name, email }` (both required: the real Dean's) | `record: { account, credentials, invite: { sent, signInUrl } }`. Sets the Dean's (`CCS-DEAN`) name and email in the auth store, issues temporary credentials with `mustChangeCredentials`, ends open sessions, emails the invite, and is audited. The shared sample password stops working for the account. Calling it again issues new credentials. An email already in use is a 409. |
| `POST /api/accounts/secretary/activate` | Dean | `{ name?, email? }` (the real name and email replace the placeholder) | `record: { account, credentials, invite: { sent, signInUrl } }`. Calling it again issues new credentials, sets `mustChangeCredentials` again, and signs the secretary out |
| `POST /api/accounts/:id/active` | Secretary (Dean for the secretary account) | `{ active }` | `record: { id, active }`. The secretary may switch students, faculty, and chairs only; 403 for anything else, and for anyone deactivating themselves. Deactivating ends the account's sessions at once. 404 for an unknown ID |
| `GET /api/accounts` | Secretary | `?role=&q=` (`q` matches name, email, ID, student ID) | `{ accounts: AccountSummary[], total }`, by name, at most 200 |
| `GET /api/accounts/faculty` | Secretary | `?q=&program=` (`BSIT`, `BSCS`, `BSIS`) | `{ faculty: [AccountSummary + { advisorYears: number[], chairProgram: string \| null }] }` for accounts with the `professor` role |
| `POST /api/accounts/faculty` | Secretary | `{ name, email, program }`, or `{ faculty: [that, ...] }` (1 to 25) | `record: { created, failed, results }` |
| `POST /api/accounts/students` | Secretary | `{ students: [{ name, email, studentId, program, year, section, campus? }] }` (1 to 25) | `record: { created, failed, results }`; also serves adding one student |
| `GET /api/accounts/advisors` | Secretary | | `{ advisors: [{ yearLevel: 1..4, faculty: AccountSummary[] }] }`, always four years |
| `PUT /api/accounts/advisors/:yearLevel` | Secretary | `{ facultyIds }` (replaces the list; `[]` clears the year) | `record: { yearLevel, facultyIds, studentsUpdated }`; 400 for a year outside 1 to 4 or an ID that is not faculty |
| `PUT /api/accounts/chairs/:program` | Secretary | `{ facultyId }` | `record: { program, chairId, previousChairIds }`; the choice must be faculty of that program, gets the `chair` role, and the previous chair of the program loses it (and stays faculty) |

Created accounts are active, with `mustChangeCredentials: true`. A batch is checked row by row and answered row by row, in the order sent, so one bad row does not fail the others (HTTP 200 even if every row failed). A `results` entry is either `{ index, status: 'created', account, credentials, invite: { sent, signInUrl } }` or `{ index, status: 'error', code, error, fields? }` with `code` one of `DUPLICATE_EMAIL`, `DUPLICATE_ID` (a student ID already in use), or `INVALID_ROW` (with `fields: [{ path, message }]`). Emails are compared in lower case. More than 25 rows is a 400, because each account costs a password hash and a Lambda call lasts 10 seconds; a client sends batches. A student gets the class spaces for their program and section.

**Advisers.** A student's `adviserId` follows from the assignments for their year: a faculty member in the student's program if one is assigned, otherwise the first assigned, otherwise none. It is recomputed when an assignment changes and when students are imported. One person can advise several years and a year can have several advisers. The seeded demo students keep their seeded advisers.

**Invites.** `sendInvite` (`src/accounts.ts`) hands each new account's invite to an `InviteMailer`. With `MAIL_FROM` set, SES emails it (#36, `createSesInviteMailer` in `src/mail.ts`): a plain-text email, subject "Your ACCS account", with the sign-in link, the username and the temporary password, which must be changed at first sign-in. Without `MAIL_FROM` it sends nothing and logs that (the account ID only). A failed send is logged as one JSON line (`accountId` and the error name, never the credentials or the address). An invite to a sample address (the seeded accounts', such as `secretary@example.invalid` when the Dean activates the secretary without an email) is never emailed. Whenever nothing was emailed the answer says `{ sent: false }` and the UI shows a copyable invite with `invite.signInUrl`, the sign-in page of the site that made the request (or the first allowed origin). The response still carries `credentials` either way, so the screen can show them.

**Audit.** Each change adds an `identity` entry (`Secretary account activated`, `Faculty account created`, `Student account created`, `Account activated`, `Account deactivated`, `Year n advisers changed`, `Program chair changed`, `Sign-in details set`) with the actor and the account or program as reference. The entry is written after the change is stored; if that write fails it is logged and the response still carries the credentials, which are shown only once.

## Concern flow

A student files a concern (a *report* until an office opens a Case File for it) and chooses how to talk about it. It is the report and page-action system (`POST /api/pages/:pageId/actions`), not a second API, and it lives in the persisted `reports`, `consultations`, `slots`, `notifications`, and `audit` collections. Notices are in-app only; there is no email channel yet.

| Action (page) | Payload | Who |
|---|---|---|
| `createReport` (P19) | the statement fields, plus `consent: { readStatement: true }` and `aboutAdvisor` (both required). `allowChair` and `allowDean` are still accepted from older clients and ignored | Student |
| `chooseTalkMode` (P19, P20) | `{ reportId, mode: 'chat' \| 'video' \| 'voice' \| 'face_to_face', consent: { participate: true, recordCall? }, slotId?, preferredAt? }` | The student who filed it |
| `setTalkDetails` (P22) | `{ reportId, scheduledAt?, meetingLink?, place? }`, at least one | The office handling the concern now |
| `sendReportMessage` (P20, P22) | `{ body }`, with the report as `recordId` | The student and the office handling it, only while the chosen way is `chat` |

`scheduledAt` and `preferredAt` are ISO 8601 dates with a time, with or without a time zone (`2026-11-06T10:00`, `2026-11-06T02:00:00Z`).

**Categories.** A concern has a `category` and a `subcategory` from the fixed list in `src/categories.ts` (Bullying, Cyberbullying, Harassment, Discrimination, Threat or violence, Faculty or staff conduct, Academic concern, Personal or emotional concern, Facilities, and "Other (please specify)", which takes a short `categoryDetail` instead of a sub-category). A missing or unknown choice is a 400 `VALIDATION_ERROR` naming the field. P19 returns the tree as `categoryOptions` for the dropdowns, each with `studentOnStudent`. Until the filing screen switches, P19 also keeps `categories` (the old four), which are still accepted without a sub-category.

**Agreement.** A missing or false `consent.readStatement`, or a missing `aboutAdvisor`, is a 400 `VALIDATION_ERROR`; nothing is stored, sent, or recorded. The server stamps the report with `consent: { readStatement: true, at, userId, version, wording }`. `wording` is the exact text from the one exported constant `consentWording` (`src/consent.ts`), which also holds the wording of each way to talk; changing any sentence changes its `version`. P19 and P20 return the constant as `data.consentWording`, so the app shows the text the server stores. Filing writes two `reports` audit entries (`Report submitted`, `Report consent recorded`) with the report as reference; no audit entry holds the statement or the wording.

**Who can read it.** The student owns it. The adviser (the `professor` account set as the student's `adviserId`) handles it at the first stage unless `aboutAdvisor` is true. The Program Chair of the student's program and the Dean **oversee** every concern in scope without the student's permission (baseline of 10 November 2026): they read it at every stage (`readOnly: true`, no actions) and act on it at their own stage. If the adviser marks it **confidential** (`setConfidential` on P22, adviser only, while it is at the adviser stage, with a reason; audited and recorded in the history), the chair and the Dean see its status only (`statusOnly: true`: status, office, dates and a timeline, never the statement, reporter, messages or notes), and it cannot be escalated until the mark is removed. A concern about the adviser cannot be marked confidential. A reader who is not the current handler sees an anonymous reporter's name only if the student shared it with that reader's office. An office the case has moved past (the adviser after escalating) keeps a status view (`statusOnly: true`: status, office, dates and the timeline of public actions, never the statement, reporter, messages or notes), sees the case in its queue, and is notified of every later case action except its own; a person named in the concern never is. Analytics count every concern the chair or Dean oversees, confidential or not. The `allowChair` / `allowDean` answers of older reports are ignored.

**About the adviser.** With `aboutAdvisor: true` the concern starts at the chair stage with the Program Chair of the student's program. The adviser is not told, cannot read it, and is not counted; the same holds when the existing conflict check sends a concern around the adviser (the adviser is named in the statement or in `involvedUserIds`, or `conflictedAdviser` is true), and then `aboutAdvisor` is stored as true. A student without an active adviser gets a 409 when filing unless `aboutAdvisor` is true. If no Program Chair other than the adviser can receive it, filing is a 409 and nothing is stored.

**How to talk.** `chooseTalkMode` stores `talk: { mode, consents, slotId?, consultationId?, preferredAt?, scheduledAt?, meetingLink?, place?, updatedAt }` on the report and notifies the office. Every call appends a consent record `{ mode, participate, recordCall?, wording, at }` and keeps the earlier ones, so a student can change the way and each change is recorded. `recordCall` applies to `video` and `voice` only (default false; `true` for another way is a 400). With `slotId`, one of the open times of an office handling the concern is reserved through the same rule as a consultation request (409 `That time was just taken. Pick another time.`), as a consultation with `reportId` and the purpose `Talk about a concern`; a student can hold one live request per concern, and an anonymous student shares their name with the office first (409), because the booking shows the office who asked. Choosing another way clears the time, link, and place the office had set. `setTalkDetails` adds them for the chosen way: `meetingLink` only for `video` and `voice` and only `https` (400 otherwise), `place` only for `face_to_face`; both are 409 for another way, and the student is notified.

**Messages.** `sendReportMessage` is a 409 unless `talk.mode` is `chat`, for the student and for the office alike. The conversation is read by polling P20 and P22. Each message is audited as `Reporter message sent` or `Handler message sent` without its text. A message and a change of details notify the other side. The student's views show who answered (`office`, and each message's `author.roles`) and never the internal notes.

**What the views return.** The student's views (P18, P20) and the office's (P21 rows, P22) carry `consent` (`{ readStatement, at, version, wording }`; the account behind it is never returned), `allowChair` and `allowDean` (always `true`: the chair and the Dean can read it), `confidential`, `aboutAdvisor`, and `talk`; the office's view also has `readOnly`. A P21 row also has `reporter` (the name, or the alias), `category`, `createdAt`, and `updatedAt`. There is no unread mark per report; an unread notice for the report on P40 (`recordId`, `read`) is the signal.

**Stages.** A case moves in a fixed order: Adviser, Program Chair, Dean (decided 8 December 2026, to match the approved proposal). The adviser and the chair `escalate`; the Dean is the last office. The Program Chair opens the Case File (`convert`, status `Case File at Program Chair`), or the Dean for a case that skipped the chair. Any stage can resolve a case, and a resolved case can be closed. A critical concern goes straight to the Dean. No office is above the Dean, so a concern that may be about the Dean (with the chair, or a critical one) still goes to the Dean with `deanInvolved: true`, shown to the offices and never to the student. The Guidance, OSAS and President's Office stages and roles were removed: stored reports at those stages are read as with the Dean, stored moderation items "Sent to OSAS" as "Sent to the Dean", and those roles are dropped from stored accounts; an account left with no role is inactive. History entries keep the office that wrote them. CCS Staff (`staff`) are the college's laboratory staff, not those offices; they see the feed, the directory and their own account.

### Faculty reports about a student
A faculty member (a professor or a Program Chair) can report a student (decided 12 November 2026): `reportStudent` on P21 with `{ studentId, narrative, category, subcategory?, categoryDetail?, severity, location?, occurredOn? }`, using the concern categories. It is stored as a report with `source: 'faculty'`: the faculty member is its owner, the student is `reportedStudentId` and in `involvedUserIds`, and there is no consent or talk mode. It starts with the student's Program Chair (the Dean when the Chair reports a student of their own program) and follows the usual flow; that office is notified and emailed like a new concern. The offices see who reported and whom (`source`, `reporter`, `reportedStudent`); the student is not notified and cannot see it, and hears from an office when it calls them in or records a decision. The reporter follows its status on P21 and P22 (no notes or messages) and is notified when it moves. A report the Dean files goes to the student's Program Chair and cannot be escalated back to the Dean. The Dean can record a strike against the reported student as with any case. P21 gives faculty `canReportStudent`, `categoryOptions` and `reportableStudents` (the students of their class spaces; any active student may be reported by ID).

### New-concern emails
When a student files a concern, each office receiving it (the adviser, or the Program Chair for a concern that goes around the adviser) also gets an email, besides the in-app notification (#37). The email says only that a new concern was sent to them and links to the case (`<APP_URL>/cases/<report id>`). It never carries the statement, category, severity, the reporter's name or alias, or anything else from the concern. An adviser the concern names or goes around is never emailed, since they are never a receiving office. The email goes out only after the concern is saved, and only on filing, not on later case steps.

- **`MAIL_FROM` set:** Amazon SES sends a plain-text email (subject "New concern in ACCS"). Seeded demo accounts are never emailed, for the same reason as reset codes. If SES fails, the concern stays filed and one JSON line goes to stderr (`level`, `message`, `userId`, `reportId`, and the error name, never the address).
- **No `MAIL_FROM`, not production:** a line is logged instead (`[accs] new concern email for <id> not sent ...`).
- **No `MAIL_FROM`, production:** nothing is sent; the in-app notification still is.

The deployed stacks do not set `MAIL_FROM` yet. Sending needs a verified SES identity, the `MAIL_FROM` variable on the Lambda, and `ses:SendEmail` on that identity in `accs-architecture`.

## Flagged content
Flagged content is hidden until it is reviewed (#43). While a post, comment or message has a moderation item that is `Pending` (a user's flag or a word-filter match) or referred to the CCS Secretary, it is left out of feeds, post pages, comment lists and counts, conversations and their last message, and the calendar (for an announcement's event). Its author and the reviewers still see it, marked `underReview: true`: moderators always, the Secretary once it is referred. Commenting on or reacting to a held post is a 404 for anyone else. `keep` shows it again; `remove` and `warn` work as before. An announcement caught by the word filter notifies its members only once it is kept.

## Notification rules
- **Required categories:** Report, Case and Evaluation updates cannot be muted (`requiredNotificationCategories`; case and evaluation added for #42). Saving `muted` for one is a 400 ("Case updates cannot be muted."), and a mute saved earlier is ignored. P44 lists the account's required categories in `requiredCategories`. Restriction and role notifications are not categories a user can set, so they are always delivered.
- **Urgent announcements** reach members who muted announcements, as high priority.

## Appointments

"Consultations" are called **appointments** in everything users see (decided 11 November 2026); the API keeps its names (`createConsultation`, `decideConsultation`, the `consultations` collection, the `consultation` notification kind) so clients keep working. A booking says what it is for with a `category` and `subcategory` from `src/appointments.ts` (Academic advising, Class or subject, Thesis or capstone, Career or internship, Documents and signatures, Personal concern, and "Other (please specify)", which needs `details`); `details` is an optional note otherwise. A missing or unknown choice is a 400 `VALIDATION_ERROR` naming the field. P14 and P15 return the list as `appointmentCategories`. A time booked from a concern is filed under "Concern follow-up / Talk about a concern", which cannot be picked by hand. The current screen's free `purpose` is still accepted until it switches to the dropdowns; `purpose` is always set (the sub-category, or the description for Other) so lists keep showing it.

**Not available (#32):** `saveAvailability` with `state: 'unavailable'` needs a `reason` (1 to 300 characters); an open time with a reason is a 400, and opening a time again clears it. Only the faculty member and the CCS Secretary see the reason. Students do not see unavailable times at all (P13, P15); other offices see the time without the reason. Times stored without a reason still load, and editing one asks for a reason.

## Faculty load
The CCS Secretary uploads each faculty member's class load for a term on **P54 Faculty load** (`load.manage`, #39): `uploadLoadSchedule` with `{ term, startsOn, endsOn, rows }` (1 to 500 rows). The frontend reads the Excel file and sends one row per class: `{ facultyEmail, day, start, end, subject, section?, room? }` (`day` Mon to Sat, full names accepted; 24-hour times). These columns are assumed until a sample load file is provided. The load is saved all or nothing: an unknown faculty email, a bad day or time, or two classes of the same faculty member overlapping is a 400 naming each problem as `rows.<index>.<field>`. Uploading again replaces each listed faculty member's classes for that term.

An **open** consultation time that falls on a class's weekday between the term's dates and overlaps its hours is refused with 409 ("This time overlaps your class ..."); marking it not available is allowed. P54 lists each faculty member's `classes`, `slots` (with not-available reasons) and `conflicts` (times opened before the load that now overlap a class), for the latest term or the one named by `period`. P17 gives a faculty member their own `load`.

## Subjects and class materials
A section space (P08, `subject: 'Section group'`) lists `subjects`: the subject spaces of the same campus, program, year and section letter, each with its `professors` (#44, baseline 6.3). A subject's professors share class materials with its students: `addMaterial` `{ spaceId, title, url, note? }`, `updateMaterial` and `removeMaterial` (by `recordId`) on P08. Links must be `http` or `https`. Changing a link needs the link again; a file keeps its file and changes only its title and note. Only the subject's professors and its students see `materials`; other offices that can open the space, such as the Dean, do not. Adding to a section space is a 404, and anyone but the subject's professors gets a 403. Every change is audited.

**Files** (#44 part 2, `src/material-storage.ts`): up to 25 MB; PDF, Word, PowerPoint, Excel, plain text, PNG and JPG, with a matching extension. Files never pass through the API (the Lambda takes about 6 MB a request):
1. `POST /api/materials/uploads` with `{ spaceId, title, note?, fileName, contentType, size }` checks the file and the professor, records a `pending` material, and answers `record: { material, upload: { url, method: 'PUT', headers, expiresInSeconds: 600 } }`. The signed PUT only accepts that exact `Content-Type` and `Content-Length`.
2. The browser uploads the file to `upload.url` with those headers.
3. `POST /api/materials/:id/complete` checks the stored file's size and type; on a mismatch it deletes the file and answers 409, otherwise the material is `ready` and students see it.
4. `GET /api/materials/:id/file` checks that the user is one of the subject's professors or students, then redirects (302) to a signed download valid for 5 minutes, under the original file name.

Students never see pending files, and the storage key is never sent. Removing a file material deletes its file once the removal is saved. The files live in the private bucket `MATERIALS_BUCKET` (accs-architecture); without it, an upload answers 409 "File uploads are not set up yet. Share a link instead." and links still work.

## Pictures and videos on posts
Posts take up to 10 attachments, uploaded with `POST /api/uploads` (same flow as message files: signed PUT, then the post names each file by `id`). Besides the message types (pictures PNG, JPG, WebP, GIF up to 10 MB; PDF, Office and text files up to 10 MB), a post may carry **MP4 and WebM videos up to 100 MB** each, uploaded straight to S3 and never transcoded. `POST /api/messages/uploads` still refuses videos.

`GET /api/posts/:postId/files/:fileId?inline=1` checks that the user can read the post (or reviews it), then for a picture or video answers a **CloudFront signed URL** (canned policy, `src/media-cdn.ts`): 5 minutes for pictures, 1 hour for videos so seeking keeps working. The distribution sits in front of the private `MATERIALS_BUCKET` with Origin Access Control and only serves `materials/posts/*` (accs-architecture `api.yaml`). The private key is read once per Lambda instance from the SSM SecureString named by `MEDIA_PRIVATE_KEY_PARAMETER` and is never logged or returned. Without the three `MEDIA_*` variables, or for a download without `inline`, or for other files, the link is a signed S3 GET as before.

## Campuses and section names
CCS runs on three campuses (#46, `src/sections.ts`): **SB** San Bartolome (1st to 4th year), **BAT** Batasan and **SF** San Francisco (1st and 2nd year only; their students move to San Bartolome for 3rd year). A section is named campus + program code + year + letter: `SBIT1A`, `BATIT1A`, `SFIT1A`, `SBCS3B`, `SFIS2A`. Section spaces carry `campus` and `year`, and their title is the section name.

A student import row may give `campus` (`SB`, `BAT` or `SF`, any case); left out, the student is at San Bartolome. 3rd or 4th year at BAT or SF is refused on `campus` ("Batasan has 1st and 2nd year only. 3rd and 4th year sections are at San Bartolome."). A student joins the spaces of the same campus, program, year and letter; a space without a campus or year is at San Bartolome and open to any year. The person view gives a student `campus` and `sectionName`.

## Evaluation forms
Every evaluation cycle carries the **student form**: each student evaluates every professor of their class spaces (relation `Student to faculty`). The Dean may add the **peer** form (`peer`: each professor evaluates the other professors of their program) and the **upward** forms (`upward-chair`: professors evaluate their Program Chair; `upward-dean`: professors evaluate the Dean). `createCycle` starts with `forms: ['student']`; `saveCycle` always keeps `student`, and may leave `forms` out to keep the current list. Assignments for the chosen forms are generated when the cycle moves to review. An assignment whose form the cycle no longer carries is not listed on P26 unless submitted, and submitting it is a 409. Completion and clearance count the student form only. (#47 had limited cycles to the student form; peer and upward forms were restored on 2026-11-24 to match the paper's 360-degree evaluation.)

**Faculty results (P28/P29).** Per the paper (Fig 3.14), a faculty member's full result (`criteria`, `themes`, `followUps`) is shown only once 100% of their program's assigned student evaluations are in (`released: true`); until then the result carries the faculty `average` and the counts only. `canFollowUp` tells a Program Chair or the Dean when to offer the follow-up note.

## Evaluation completion
Evaluation is required for clearance (#33). For each published or closed cycle, each student has a completion status from their student-form evaluations: `submitted` (Finished, all submitted), `pending` (Not finished, the cycle is still open), `missing` (the cycle closed first) or `none` (Nothing to evaluate). The current cycle is the latest published or closed one.

- **P26** gives a student `completion`: one entry per cycle, newest first (`{ cycleId, cycleTitle, cycleStatus, closes, status, label, submitted, total }`).
- **P53 Clearance** (`clearance.view`: Secretary, Program Chair, Dean) lists active students with their status in one cycle. Query: `cycle` (default the current one; a draft or a cycle in review is a 404), `program`, `year`, `section`, `q` (name or student ID) and `status` (comma-separated, for example `pending,missing`). It returns `students`, `cycles`, `cycle`, a `summary` count per status (before the status filter) and `filters`. The Secretary and the Dean see the whole college; the Program Chair sees their own program only.

## Clearance status
Each student has one clearance status (#35), worked out from the data and never set by hand: `{ status: 'clear' | 'on_hold', label, reasons }`. Reasons:
- `evaluation`: the current cycle (the latest published or closed one) has closed and the student did not finish it. A cycle that is still open blocks no one, and older cycles do not count.
- `strikes`: the student has unsettled confirmed strikes at the limit (see Strikes and the clearance hold). Offices with `offense.view` and the student also get `unsettledStrikes`; the Secretary sees the reason only.

P53 adds `clearance` to each row, a `clearance` filter (`clear` or `on_hold`) and `clearanceSummary` (`{ clear, onHold }`). P34 shows `clearanceStatus`, and P36 gives the student their own `clearance`. The Secretary still cannot open student records.

## Strikes and the clearance hold

The **Dean** records a strike (decided 8 December 2026; until then the Dean recommended and OSAS confirmed). While a case is with the Dean, the Dean records a strike against a student the concern names (`recordStrike` on P22 or P34: `{ studentId, reportId, note }`), and it counts at once. The student who filed the concern can never receive a strike, and a case holds one strike per student (409; a rejected one does not count). A recommendation stored before the change waits for the Dean, who confirms or rejects it while the case is with the Dean (`decideStrike` on P22 or P34: `{ strikeId, decision: 'confirm' | 'reject', note }`; rejecting needs a reason). Only a confirmed strike counts; strikes stored with no `status` count as confirmed. No-show strikes and `recommendStrike` are gone. P22 shows the case's `strikes` with `canRecordStrike` and `canDecideStrike` (Dean). At **three** unsettled confirmed strikes the student's clearance is on hold. The Dean records the settlement (`settleStrikes`: `{ studentId, kind: 'letter' | 'reprimand', reference, note }`), which lifts the hold; the strikes stay on the record, and later strikes start a new count. Settling without a hold is a 409. P34 shows `strikes` (each with `status`, `recommendedBy`, `recordedBy`), `strikeSettlements` and `clearance` (`{ onHold, unsettledStrikes, totalStrikes, limit }`) to the offices that may open the record (the Dean, and the Program Chair for their program). Every strike, decision, hold and settlement is audited.

**Renamed accounts.** The Dean's account is `CCS-DEAN` (it was `QCU-DEAN` until 11 November 2026; email `dean@access-ccs.com`, `dean@qcu.edu.ph` before #69). `src/renames.ts` maps old IDs to new ones: stored records, account records, passwords and sessions saved under the old ID are read under the new one (a record stored under both keeps the new one), the old ID still signs in, and nobody can take it as a username.

## Password reset codes

Codes live in `ccs_identity` as the `RESET` item `USER#<id>` / `RESET` (hash only, TTL on `expires_epoch`), so limits hold on every Lambda instance: 5 guesses per code (counted before the check, so parallel guesses cannot exceed it), 15-minute expiry, single use, 60-second cooldown, and 5 self-service codes per account per hour (a new code keeps the count). An administrator-issued code skips the cooldown and the cap. Delivery goes through a `ResetCodeMailer` (`src/mail.ts`), chosen at startup:

- **`MAIL_FROM` set:** Amazon SES sends a plain-text email from that address to the account's email. The code is never logged. If SES refuses or fails, one JSON line goes to stderr (`level`, `message`, `userId`, and the error name, never the code or the address) and the caller gets the usual answer. A seeded account is never emailed while it still has its made-up address (`isSampleAddress`): those are on `access-ccs.com`, where nobody reads the mailboxes, and before #69 they were on QCU's real `qcu.edu.ph` domain, where they could reach whoever owns that mailbox. Both the new and the old addresses count (decision A in #69); forgot-password for one issues nothing and answers the same, and an administrator issues its codes. Once a real address is set (the Dean through `dean/setup`, the secretary through activation), the account is emailed like any other. The same rule applies to new-concern emails. The Lambda needs `ses:SendEmail` on the `MAIL_FROM` identity, and while the SES account is in the sandbox it can only send to verified addresses.
- **No `MAIL_FROM`, not production:** the code is logged (`[accs] password reset code for <id>: <code>`), for local runs and tests.
- **No `MAIL_FROM`, production:** no code is issued; the CCS office gets one from an administrator and hands it to the account holder. The limits were approved under DOC003 D-08 on 2026-11-10.

## Attempt limits

Sign-in (per source IP and identifier), password reset (per identifier), first sign-in, and password change (per account) allow 5 failures in 15 minutes, then answer 429 `TOO_MANY_ATTEMPTS`. Counters live in `ccs_identity` as the `THROTTLE` item `THROTTLE#<sha256 of the key>` / `THROTTLE` (`src/throttle.ts`), so the limit holds across Lambda instances and the table stores no typed identifiers or IP addresses. An attempt is counted before the password or code is checked, so parallel requests cannot exceed the limit, and a success clears the count. TTL on `expires_epoch` removes a counter after its window; because TTL deletes late, the code checks the window itself. Without `TABLE_PREFIX`, counters stay in memory locally, and on Lambda these routes fail rather than enforce a limit per instance. `THROTTLE` is not yet in DOC006 or ADR 0004.

## Sessions

Sign-in creates a server-side session. The `accs_session` cookie holds an opaque random token; the `ccs_identity` table (`<TABLE_PREFIX>ccs_identity`, a DOC006 `SESSION` item keyed `SESSION#<sha256 of token>`) stores only its hash, so a leaked table cannot be replayed. Every request reads the session and the account, so sign-out, a role change, and deactivation apply at once. Sessions end after 30 minutes idle or 12 hours (remember me: 7 days idle, 30 days); these were approved under DOC003 D-08 on 2026-11-10. Changing a password signs out other devices; a password reset signs out all of them. Without `TABLE_PREFIX`, sessions stay in memory locally, and on Lambda sign-in fails rather than issuing sessions valid on one instance only.

## Dev toolbox

Testers on the development stack change to another account without signing out. The session cookie is `httpOnly`, so the API does the swap. The code is `src/dev.ts`.

| Route | Result |
|---|---|
| `GET /api/dev/users` | `{ users: [{ id, name, roles, active, username? }] }`, by name: every account, the inactive ones and the ones from the auth store included. No email, student ID, or hash |
| `POST /api/dev/switch-user` `{ userId }` | Ends the caller's session, starts one for the target, and answers with the body sign-in answers with (`user`, `permissions`, `allowedPages`, `roleLabels`) and the new cookie. 409 `CONFLICT` for an account that is not active, 404 for one that does not exist, 400 for a bad body |

The routes are mounted only when `TABLE_PREFIX` starts with `accs-dev-`, or, with no prefix, when `NODE_ENV` is not `production`. On any other deployed stack, and in production without a prefix, they do not exist: a signed-in caller gets 404 `NOT_FOUND`, and a caller who is not signed in gets 401, as for any unknown API path. A prefix that is not `accs-dev-` never mounts them, whatever `NODE_ENV` is. The caller must be signed in, and the hold on an account that still has temporary sign-in details does not apply to these two calls, so a tester can leave such an account. Each switch adds one `identity` audit entry (`Account switched`, with the actor and the target) before the session changes; a switch that cannot be recorded does not happen. Anyone signed in on the development stack can become any active account, the Dean included, so keep real student data off that stack.

## Errors and logging

Every unexpected error returns `500 INTERNAL_ERROR` and writes one JSON line to stderr (CloudWatch on Lambda, where the runtime adds the timestamp and request ID): `level`, `msg`, `method`, `path`, `status`, and the error's name, message, and stack. The body, query string, headers, and cookies are never logged, since they can hold passwords, reset codes, and session tokens. Validation, auth, and other expected 4xx responses are not logged; a body over the 128 KB limit returns `413`.

## Observability

With `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` set, the API sends traces and logs to Grafana Cloud over OTLP/HTTP JSON (`src/telemetry.ts`, no SDK). Unset, nothing is sent and nothing changes. Each request is one server span (`GET /api/pages/:pageId`: method, route pattern, path without query string, status; 5xx is an error and carries the exception) plus one log line linked to it, and an incoming W3C `traceparent` header continues the caller's trace. Every `console.*` call is also forwarded as a log. Bodies, query strings, headers, and cookies are never recorded. Lambda sends before it returns; a local server sends every 5 seconds. A failed send is dropped with one stderr line and never affects a response.

Settings, in OTel format: endpoint `https://otlp-gateway-prod-<region>.grafana.net/otlp`, headers `Authorization=Basic <base64>`. The deploy user cannot change Lambda configuration, so the deploy workflow compiles them into the bundle from the repository secrets `GRAFANA_OTLP_ENDPOINT` and `GRAFANA_OTLP_HEADERS` (a write-only token); without both secrets the build has no telemetry. Look in the Grafana Cloud stack `robustsage1032`: Explore with the Tempo (traces) and Loki (logs) data sources, filtered by `service.name = accs-backend` and `deployment.environment.name` (`dev` or `prod`).
