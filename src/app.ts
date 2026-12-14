import { randomInt } from 'node:crypto'
import cors from 'cors'
import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import helmet from 'helmet'
import { z } from 'zod'

import { type AuthData, type AuthStore, AuthStoreConflict, createAuthStore, defaultHash, hashPassword, verifyPassword } from './auth.js'
import { env, onLambda, tableName } from './env.js'
import { actionRequestSchema, actionResponseSchema, changePasswordSchema, completeFirstLoginSchema, emptyBodySchema, errorResponseSchema, forgotPasswordSchema, healthResponseSchema, idParamsSchema, pageQuerySchema, pageResponseSchema, resetPasswordSchema, sessionResponseSchema, signInSchema, type User } from './schemas.js'
import { createNewConcernMailer, createResetMailer, createSesInviteMailer, type NewConcernMailer, type ResetCodeMailer } from './mail.js'
import { accountRouter, applyAccounts, recordAudit, saveAccountChange, saveGraduates as saveGraduatesTo, saveProfileChange, setOwnCredentials, unsentMailer, type GraduateChange, type InviteMailer } from './accounts.js'
import { hasPermission, setApprovedOverrides } from './access.js'
import { devRouter, devToolboxEnabled, isDevToolboxCall, type Stack } from './dev.js'
import { send } from './http.js'
import { createRepository } from './persist.js'
import { ApiError, approvedOverrides, completeMaterialUpload, getPage, materialDownloadUrl, performAction, refreshRestrictions, sessionView, startMaterialUpload, unavailable, type AccountChange, type AfterCommit, type ProfileChange, startMessageUpload, messageFileUrl, postFileUrl, search } from './services.js'
import { createS3MaterialStorage, type MaterialStorage } from './material-storage.js'
import { createMediaSigner, ssmPrivateKey, type MediaSigner } from './media-cdn.js'
import { createResetStore, resetPolicy, type ResetStore } from './resets.js'
import { createThrottleStore, type ThrottleStore } from './throttle.js'
import { createSessionStore, isWellFormedToken, newSessionToken, sessionIdOf, sessionPolicy, sessionState, type SessionStore } from './sessions.js'
import { demoUserIds, isSampleAddress, rosterUserIds, type Repository } from './store.js'
import { recordException, requestTelemetry } from './telemetry.js'
import { completePaperUpload, paperFileUrl, startPaperUpload } from './archive.js'
import { completeCoverUpload, coverUrl, startCoverUpload } from './news.js'
import { completeRequestUpload, removeRequestUpload, requestFileUrl, startRequestUpload } from './requests.js'
import { runDailyJob, type DailyResult } from './jobs.js'
import { currentAccountId, formerAccountIds } from './renames.js'

export function createApp(repository:Repository=createRepository({nodeEnv:env.NODE_ENV,tableName}),options:{authStore?:AuthStore;sessionStore?:SessionStore;resetStore?:ResetStore;throttleStore?:ThrottleStore;mailer?:InviteMailer;resetMailer?:ResetCodeMailer;concernMailer?:NewConcernMailer;materialStorage?:MaterialStorage;mediaSigner?:MediaSigner;stack?:Stack}={}){
  const app=express()
  // The account switcher for testers exists only on the development stack and on local runs (src/dev.ts).
  const devToolbox=devToolboxEnabled(options.stack??{tablePrefix:env.TABLE_PREFIX,nodeEnv:env.NODE_ENV})
  const authStore=options.authStore??createAuthStore()
  const sessions=options.sessionStore??createSessionStore({nodeEnv:env.NODE_ENV,tableName:tableName('ccs_identity'),onLambda})
  const resets=options.resetStore??createResetStore({nodeEnv:env.NODE_ENV,tableName:tableName('ccs_identity'),onLambda})
  const throttle=options.throttleStore??createThrottleStore({nodeEnv:env.NODE_ENV,tableName:tableName('ccs_identity'),onLambda})
  // The deployed app and API sit on different domains, so the session cookie must be cross-site there.
  const cookieOptions={httpOnly:true,sameSite:env.NODE_ENV==='production'?'none' as const:'lax' as const,secure:env.NODE_ENV==='production',path:'/'}
  app.use(requestTelemetry);app.use(helmet());app.use(cors({origin:env.CORS_ORIGIN,credentials:true}));app.use(express.json({limit:'128kb'}))
  app.get(['/health','/api/health'],(_req,res)=>send(res,healthResponseSchema,{status:'ok'}))
  const cookieValue=(req:Request)=>req.headers.cookie?.split(';').map(part=>part.trim()).find(part=>part.startsWith('accs_session='))?.slice('accs_session='.length)
  // Resolves the session cookie to a live SESSION item, then to the account. Roles are read from the
  // account on every request, so a role change or deactivation applies to existing sessions at once.
  const sessionUser=async(req:Request,res:Response)=>{
    const token=cookieValue(req);if(!isWellFormedToken(token))return undefined
    const sessionId=sessionIdOf(token);const session=await sessions.get(sessionId);const now=Date.now()
    if(!session||sessionState(session,now)!=='live')return undefined
    const user=await repository.view(unit=>{const db=unit.read();const account=db.users.find(u=>u.id===currentAccountId(session.userId)&&u.active);return account&&refreshRestrictions(db,account)},['restrictions']);if(!user)return undefined
    // A real person's account opened with the shared seed password, before that stopped working, is not a session: it has no credential of its own.
    // Not where the dev toolbox exists: there any signed-in tester may become any account (the Dean included), so a switch to a real person's account stays.
    if(!devToolbox&&rosterUserIds.has(user.id)&&!credentialFor(user,await authStore.load()))return undefined
    if(now-Date.parse(session.lastSeenAt)>=sessionPolicy.touchIntervalMs)await sessions.touch(sessionId,new Date(now).toISOString())
    res.locals.sessionId=sessionId;return user
  }
  const startSession=async(req:Request,res:Response,user:User,remember=false)=>{
    const token=newSessionToken();const issued=new Date();const {absoluteMs}=remember?sessionPolicy.remember:sessionPolicy.normal
    await sessions.create({sessionId:sessionIdOf(token),userId:user.id,activeRoleId:user.roles[0]??'',issuedAt:issued.toISOString(),expiresAt:new Date(issued.getTime()+absoluteMs).toISOString(),lastSeenAt:issued.toISOString(),remember,ipAddress:req.ip??'',userAgent:String(req.headers['user-agent']??'').slice(0,512),status:'active'})
    res.cookie('accs_session',token,remember?{...cookieOptions,maxAge:absoluteMs}:cookieOptions)
  }
  // Accounts live in the auth store, the one source of truth across instances. Lay them over this instance's repository
  // (and their class spaces) before any lookup. The store returns the same object until it changes, so a request that finds
  // nothing new costs no repository work.
  let synced:AuthData|undefined
  const syncUsers=async()=>{
    const data=await authStore.load()
    // Approved permission changes travel with the accounts, so every instance applies them before any permission check.
    setApprovedOverrides(data.permissionGrants??{})
    if(data===synced)return
    await repository.transact(unit=>applyAccounts(unit.read(),data.users),[]);synced=data
  }
  // An old account ID (QCU-DEAN) signs in as the renamed account (CCS-DEAN).
  const findUser=(ident:string)=>{const key=currentAccountId(ident.trim().toUpperCase()).toLowerCase();return repository.view(unit=>unit.read().users.find(u=>u.active&&(u.email.toLowerCase()===key||u.id.toLowerCase()===key||u.studentId?.toLowerCase()===key||u.username?.toLowerCase()===key)),[])}
  // A role change made on the administrator's pages is saved to the auth store too, so it holds on every instance.
  const saveAccount=async(change:AccountChange)=>saveAccountChange(authStore,await repository.view(unit=>unit.read().users,[]),await repository.view(unit=>unit.read().spaces,[]),change)
  // Marking graduates (or undoing a mark) on the alumni portal changes accounts, so it is saved to the auth store too.
  const saveGraduates=async(changes:GraduateChange[])=>saveGraduatesTo(authStore,await repository.view(unit=>unit.read().users,[]),await repository.view(unit=>unit.read().spaces,[]),changes)
  const saveProfile=async(id:string,change:ProfileChange)=>saveProfileChange(authStore,await repository.view(unit=>unit.read().users,[]),id,change)
  // Only the seeded demo accounts fall back to the shared seed password, until they set their own. Every other account has a stored credential.
  const credentialFor=(user:User,data:AuthData)=>data.credentials[user.id]??formerAccountIds(user.id).map(id=>data.credentials[id]).find(Boolean)??(demoUserIds.has(user.id)?defaultHash():undefined)
  const tooMany=()=>new ApiError(429,'Too many attempts. Try again in 15 minutes.','TOO_MANY_ATTEMPTS')
  // Attempt limits live in ccs_identity (src/throttle.ts), so they hold across Lambda instances. An attempt is counted
  // before the password or code is checked, so parallel guesses cannot exceed the limit; a success clears the count.
  const claim=async(key:string)=>{if(!await throttle.claim(key,Date.now()))throw tooMany()}
  const sessionOut=async(res:Response,user:User,status=200)=>send(res,sessionResponseSchema,sessionView(await repository.view(unit=>refreshRestrictions(unit.read(),user),['restrictions'])),status)
  app.use('/api',async(_req,_res,next)=>{await syncUsers();next()})
  app.post('/api/auth/sign-in',async(req,res)=>{
    // Per client as well as per identifier, so guesses from elsewhere cannot lock the owner out. On Lambda, serverless-http sets req.ip to API Gateway's source IP; elsewhere trust proxy stays off. Either way X-Forwarded-For cannot change it.
    const {emailOrId,password,remember}=signInSchema.parse(req.body);const key=`${req.ip}|${emailOrId.trim().toLowerCase()}`
    await claim(key)
    const user=await findUser(emailOrId);const stored=user&&credentialFor(user,await authStore.load())
    // Always run one scrypt verification so unknown accounts and wrong passwords cost the same.
    const matches=verifyPassword(password,stored||defaultHash())
    if(!user||!stored||!matches)throw new ApiError(401,'The email, ID, or password is incorrect.','INVALID_CREDENTIALS')
    await throttle.clear(key);await startSession(req,res,user,remember);await sessionOut(res,user)
  })
  // Reset codes go out by email when MAIL_FROM is set, and are logged on local runs without it (src/mail.ts). Production
  // without a channel issues nothing: an administrator issues the code (POST /api/admin/accounts/:id/reset-code).
  const resetMailer=options.resetMailer??createResetMailer({nodeEnv:env.NODE_ENV,mailFrom:env.MAIL_FROM})
  const selfServiceReset=resetMailer.channel!=='none'
  // Seeded demo accounts carry made-up addresses on access-ccs.com (before #69, on QCU's real qcu.edu.ph domain). They
  // are still never emailed (decision A in #69): nobody reads those mailboxes, so an administrator issues their codes.
  const resetCodeMinutes=Math.round(resetPolicy.codeTtlMs/60000)
  // A failed send is logged without the code or the address, and the caller still gives the generic answer.
  const deliverResetCode=async(user:User,code:string)=>{
    try{await resetMailer.send({userId:user.id,to:user.email,name:user.name,code,expiresInMinutes:resetCodeMinutes})}
    catch(error){console.error(JSON.stringify({level:'error',message:'Reset code email not sent',userId:user.id,error:error instanceof Error?error.name:'Unknown'}))}
  }
  // New-concern emails (#37) go to the receiving office once the concern is saved. Like reset codes, seeded demo accounts
  // are never emailed. A failed email is logged without the address and never undoes or blocks the filing.
  const concernMailer=options.concernMailer??createNewConcernMailer({nodeEnv:env.NODE_ENV,mailFrom:env.MAIL_FROM})
  const appUrl=(env.APP_URL??env.CORS_ORIGIN[0]??'').replace(/\/+$/,'')
  // Class material files live in a private bucket when MATERIALS_BUCKET is set (#44); otherwise materials are links only.
  const materialStorage=options.materialStorage??(env.MATERIALS_BUCKET?createS3MaterialStorage(env.MATERIALS_BUCKET):undefined)
  // Pictures and videos on posts come from the media CDN when all three are set; otherwise from signed S3 links.
  const mediaSigner=options.mediaSigner??(env.MEDIA_CDN_DOMAIN&&env.MEDIA_KEY_PAIR_ID&&env.MEDIA_PRIVATE_KEY_PARAMETER?createMediaSigner(env.MEDIA_CDN_DOMAIN,env.MEDIA_KEY_PAIR_ID,ssmPrivateKey(env.MEDIA_PRIVATE_KEY_PARAMETER)):undefined)
  const sendMail=async(work:AfterCommit[])=>{
    // A removed material's file is deleted once the removal is saved; a failure leaves an orphan file, never a broken page.
    await Promise.all(work.flatMap(w=>w.kind==='deleteFile'&&materialStorage?[materialStorage.remove(w.key).catch(error=>console.error(JSON.stringify({level:'error',message:'Material file not deleted',key:w.key,error:error instanceof Error?error.name:'Unknown'})))]:[]))
    const mail=work.filter((w):w is Extract<AfterCommit,{kind:'newConcern'}>=>w.kind==='newConcern')
    if(concernMailer.channel==='none'||!mail.length)return
    await Promise.all(mail.filter(m=>concernMailer.channel!=='email'||!isSampleAddress(m.userId,m.to)).map(async m=>{
      try{await concernMailer.send({userId:m.userId,to:m.to,name:m.name,link:`${appUrl}/cases/${encodeURIComponent(m.reportId)}`})}
      catch(error){console.error(JSON.stringify({level:'error',message:'New concern email not sent',userId:m.userId,reportId:m.reportId,error:error instanceof Error?error.name:'Unknown'}))}
    }))
  }
  const forgotMessage=resetMailer.channel==='email'
    ?`If an account matches, a reset code has been emailed to it. The code expires in ${resetCodeMinutes} minutes. Ask an ACCS administrator if it does not arrive.`
    :selfServiceReset?'If an account matches, a reset code has been issued. Ask an ACCS administrator if you do not receive it.'
    :'To reset your password, ask an ACCS administrator for a reset code, then enter it here with your new password.'
  const newResetCode=()=>{const code=String(randomInt(100000,1000000));return {code,codeHash:hashPassword(code)}}
  app.post('/api/auth/forgot-password',async(req,res)=>{
    const {emailOrId}=forgotPasswordSchema.parse(req.body);const user=await findUser(emailOrId)
    // Hash a code whether or not the account exists, so the response time does not reveal it.
    const {code,codeHash}=newResetCode()
    if(user&&selfServiceReset&&(resetMailer.channel!=='email'||!isSampleAddress(user.id,user.email))&&await resets.issue({userId:user.id,codeHash,now:Date.now()})==='issued')await deliverResetCode(user,code)
    send(res,actionResponseSchema,{ok:true,message:forgotMessage})
  })
  app.post('/api/auth/reset-password',async(req,res)=>{
    const {emailOrId,code,password}=resetPasswordSchema.parse(req.body);const key=`reset:${emailOrId.trim().toLowerCase()}`
    await claim(key)
    const user=await findUser(emailOrId)
    // The guess is counted before the code is checked, so parallel requests cannot exceed the per-code limit.
    const claimed=user?await resets.claimAttempt(user.id,Date.now()):undefined
    const matches=verifyPassword(code,claimed?.codeHash??defaultHash())
    if(!user||!claimed||!matches)throw new ApiError(400,'The code is incorrect or has expired.','INVALID_CODE')
    // Single use: only one request can delete this code, even if two arrive with it at once.
    if(!await resets.consume(user.id,claimed.codeHash))throw new ApiError(400,'The code is incorrect or has expired.','INVALID_CODE')
    await authStore.update(data=>{data.credentials[user.id]=hashPassword(password)})
    // A reset means the old password may be known to someone else: end every session.
    await sessions.revokeUser(user.id)
    await throttle.clear(key);send(res,actionResponseSchema,{ok:true,message:'Password updated. Sign in with your new password.'})
  })
  app.post('/api/auth/sign-out',async(req,res)=>{emptyBodySchema.parse(req.body??{});const token=cookieValue(req);if(isWellFormedToken(token))await sessions.revoke(sessionIdOf(token));res.clearCookie('accs_session',cookieOptions);send(res,actionResponseSchema,{ok:true,message:'Signed out.'})})
  app.use('/api',async(req,res,next)=>{const user=await sessionUser(req,res);if(!user){/* A session cookie that no longer opens a session has ended: say so once and drop the cookie. No cookie at all is a first visit. */if(isWellFormedToken(cookieValue(req))){res.clearCookie('accs_session',cookieOptions);return send(res,errorResponseSchema,{error:'Your session ended. Sign in again.',code:'SESSION_EXPIRED'},401)}return send(res,errorResponseSchema,{error:'Sign in to continue.',code:'UNAUTHENTICATED'},401)}res.locals.user=user
    // Temporary credentials open only the call that replaces them, reading the session, and signing out (registered above).
    // Where the account switcher exists, its two calls stay open too, so a tester can leave an account that is still on temporary details.
    const setting=req.method==='GET'&&req.path==='/session'||req.method==='POST'&&req.path==='/auth/complete-first-login'||devToolbox&&isDevToolboxCall(req.method,req.path)
    if(user.mustChangeCredentials&&!setting)return send(res,errorResponseSchema,{error:'Set your own username and password to continue.',code:'CREDENTIALS_CHANGE_REQUIRED'},403)
    next()})
  app.post('/api/auth/complete-first-login',async(req,res)=>{
    const user=res.locals.user as User;const {currentPassword,username,password}=completeFirstLoginSchema.parse(req.body);const key=`first:${user.id}`
    if(!user.mustChangeCredentials)throw new ApiError(409,'Your sign-in details are already set.','CONFLICT')
    await claim(key)
    const stored=credentialFor(user,await authStore.load())
    // The session already proves the temporary password, so the first-login page sends only the new password. A current
    // password, when sent, must still be right; a username, when sent, replaces the temporary one.
    if(!stored||currentPassword!==undefined&&!verifyPassword(currentPassword,stored))throw new ApiError(400,'Your current password is incorrect.','INVALID_CREDENTIALS')
    // The temporary password was right, so the checks below are not guesses and must not use up attempts.
    await throttle.clear(key)
    if(verifyPassword(password,stored))throw new ApiError(400,'Choose a password that is different from the temporary one.','VALIDATION_ERROR')
    if(username!==undefined&&username===user.username?.toLowerCase())throw new ApiError(400,'Choose a username that is different from the temporary one.','VALIDATION_ERROR')
    await setOwnCredentials(authStore,await repository.view(unit=>unit.read().users,[]),user,username,hashPassword(password))
    // Keep this session; the temporary credentials may be on other devices.
    await sessions.revokeUser(user.id,res.locals.sessionId as string)
    await recordAudit(repository,user,[{action:'Sign-in details set',reference:user.id}])
    await sessionOut(res,{...user,username:username??user.username,mustChangeCredentials:false})
  })
  app.post('/api/auth/change-password',async(req,res)=>{
    const user=res.locals.user as User;const {currentPassword,password}=changePasswordSchema.parse(req.body);const key=`change:${user.id}`
    await claim(key)
    const stored=credentialFor(user,await authStore.load())
    if(!stored||!verifyPassword(currentPassword,stored))throw new ApiError(400,'Your current password is incorrect.','INVALID_CREDENTIALS')
    await authStore.update(data=>{data.credentials[user.id]=hashPassword(password)})
    // Keep this session; sign out every other device.
    await sessions.revokeUser(user.id,res.locals.sessionId as string)
    await throttle.clear(key);send(res,actionResponseSchema,{ok:true,message:'Password changed.'})
  })
  // Sign out of other devices (frontend #11): every other session of this account ends; this one stays signed in.
  app.post('/api/auth/sign-out-others',async(req,res)=>{
    emptyBodySchema.parse(req.body??{})
    const user=res.locals.user as User
    await sessions.revokeUser(user.id,res.locals.sessionId as string)
    await recordAudit(repository,user,[{action:'Signed out of other devices',reference:user.id}])
    send(res,actionResponseSchema,{ok:true,message:'Signed out of your other devices. This one stays signed in.'})
  })
  // Office-assisted reset: an administrator issues a code, shown once, and gives it to the account holder.
  app.post('/api/admin/accounts/:id/reset-code',async(req,res)=>{
    const admin=res.locals.user as User;const id=z.string().trim().min(1).max(64).parse(req.params.id);emptyBodySchema.parse(req.body??{})
    if(!hasPermission(admin,'role.manage'))throw new ApiError(403,'You do not have access to this action.','FORBIDDEN')
    const account=await repository.view(unit=>unit.read().users.find(u=>u.id===id&&u.active),[]);if(!account)throw unavailable()
    const {code,codeHash}=newResetCode();const now=Date.now()
    await resets.issue({userId:account.id,codeHash,now,issuedBy:admin.id})
    await repository.transact(unit=>{unit.read().audit.push({id:unit.nextId('AUDIT'),at:new Date(now).toISOString(),actorId:admin.id,action:'Password reset code issued','module':'identity',reference:account.id,result:'Recorded'})},['audit'])
    send(res,actionResponseSchema,{ok:true,message:'Reset code issued. Give it to the account holder; it expires in 15 minutes and is not shown again.',record:{code,expiresAt:new Date(now+resetPolicy.codeTtlMs).toISOString()}})
  })
  app.get('/api/session',(_req,res)=>send(res,sessionResponseSchema,sessionView(res.locals.user as User)))
  // The top search: what this person may open, a few of each kind (services.ts search).
  app.get('/api/search',async(req,res)=>{const q=z.object({q:z.string().trim().min(2,'Type at least two letters.').max(100)}).parse(req.query).q;res.json(await search(repository,res.locals.user as User,q))})
  app.get('/api/pages/:pageId',async(req,res)=>{const {pageId}=idParamsSchema.parse(req.params);const query=pageQuerySchema.parse(req.query);send(res,pageResponseSchema,await getPage(repository,res.locals.user as User,pageId,query))})
  // Class material files (#44): a signed upload straight to S3, a confirmation, and a download that checks access first.
  const materialId=z.string().trim().min(1).max(64)
  app.post('/api/materials/uploads',async(req,res)=>{send(res,actionResponseSchema,{ok:true,message:'Upload the file to the address given, then confirm it.',record:await startMaterialUpload(repository,res.locals.user as User,req.body,materialStorage)})})
  app.post('/api/materials/:id/complete',async(req,res)=>{emptyBodySchema.parse(req.body??{});send(res,actionResponseSchema,{ok:true,message:'Material added.',record:await completeMaterialUpload(repository,res.locals.user as User,materialId.parse(req.params.id),materialStorage)})})
  app.get('/api/materials/:id/file',async(req,res)=>{res.redirect(302,await materialDownloadUrl(repository,res.locals.user as User,materialId.parse(req.params.id),materialStorage))})
  // Capstone Archive PDFs (archive.ts): the same signed upload and confirmation, and a link only for those who may open the PDF.
  app.post('/api/archive/papers/:id/upload',async(req,res)=>{send(res,actionResponseSchema,{ok:true,message:'Upload the PDF to the address given, then confirm it.',record:await startPaperUpload(repository,res.locals.user as User,materialId.parse(req.params.id),req.body,materialStorage)})})
  app.post('/api/archive/papers/:id/upload/complete',async(req,res)=>{emptyBodySchema.parse(req.body??{});send(res,actionResponseSchema,{ok:true,message:'PDF added.',record:await completePaperUpload(repository,res.locals.user as User,materialId.parse(req.params.id),materialStorage)})})
  // CCS News cover pictures (news.ts).
  app.post('/api/news/:id/cover',async(req,res)=>{send(res,actionResponseSchema,{ok:true,message:'Upload the picture to the address given, then confirm it.',record:await startCoverUpload(repository,res.locals.user as User,materialId.parse(req.params.id),req.body,materialStorage)})})
  app.post('/api/news/:id/cover/complete',async(req,res)=>{emptyBodySchema.parse(req.body??{});send(res,actionResponseSchema,{ok:true,message:'Cover picture added.',record:await completeCoverUpload(repository,res.locals.user as User,materialId.parse(req.params.id),materialStorage)})})
  app.get('/api/news/:id/cover',async(req,res)=>{res.redirect(302,await coverUrl(repository,res.locals.user as User,materialId.parse(req.params.id),materialStorage))})
  app.get('/api/archive/papers/:id/file',async(req,res)=>{res.redirect(302,await paperFileUrl(repository,res.locals.user as User,materialId.parse(req.params.id),req.query.inline==='1',materialStorage))})
  // Request Forms attachments (requests.ts): upload and confirm a file first, then submit the request with its ID.
  app.post('/api/requests/files',async(req,res)=>{send(res,actionResponseSchema,{ok:true,message:'Upload the file to the address given, then confirm it.',record:await startRequestUpload(repository,res.locals.user as User,req.body,materialStorage)})})
  app.post('/api/requests/files/:fileId/complete',async(req,res)=>{emptyBodySchema.parse(req.body??{});send(res,actionResponseSchema,{ok:true,message:'File ready to attach.',record:await completeRequestUpload(repository,res.locals.user as User,materialId.parse(req.params.fileId),materialStorage)})})
  app.delete('/api/requests/files/:fileId',async(req,res)=>{await removeRequestUpload(repository,res.locals.user as User,materialId.parse(req.params.fileId),materialStorage);send(res,actionResponseSchema,{ok:true,message:'File removed.'})})
  app.get('/api/requests/:id/files/:fileId',async(req,res)=>{res.redirect(302,await requestFileUrl(repository,res.locals.user as User,materialId.parse(req.params.id),materialId.parse(req.params.fileId),req.query.inline==='1',materialStorage))})
  // Files in Messages: a signed upload straight to S3; the message is checked against the stored file when it is sent.
  // Files for posts use the same upload; /api/uploads is the general name and also takes MP4 and WebM videos.
  app.post('/api/uploads',async(req,res)=>{send(res,actionResponseSchema,{ok:true,message:'Upload the file to the address given, then save.',record:await startMessageUpload(res.locals.user as User,req.body,materialStorage,true)})})
  app.get('/api/posts/:postId/files/:fileId',async(req,res)=>{const url=await postFileUrl(repository,res.locals.user as User,materialId.parse(req.params.postId),materialId.parse(req.params.fileId),req.query.inline==='1',materialStorage,mediaSigner);if(req.query.format==='json'){send(res,actionResponseSchema,{ok:true,message:'File link ready.',record:{url}});return}res.redirect(302,url)})
  app.post('/api/messages/uploads',async(req,res)=>{send(res,actionResponseSchema,{ok:true,message:'Upload the file to the address given, then send the message.',record:await startMessageUpload(res.locals.user as User,req.body,materialStorage)})})
  app.get('/api/threads/:threadId/messages/:messageId/files/:fileId',async(req,res)=>{const url=await messageFileUrl(repository,res.locals.user as User,materialId.parse(req.params.threadId),materialId.parse(req.params.messageId),materialId.parse(req.params.fileId),req.query.inline==='1',materialStorage);if(req.query.format==='json'){send(res,actionResponseSchema,{ok:true,message:'File link ready.',record:{url}});return}res.redirect(302,url)})
  app.post('/api/pages/:pageId/actions',async(req,res)=>{const {pageId}=idParamsSchema.parse(req.params);const body=actionRequestSchema.parse(req.body)
    const result=await performAction(repository,res.locals.user as User,pageId,body,saveAccount,saveProfile,sendMail,materialStorage,saveGraduates)
    // A decided permission request changes what is in force: store the approved set beside the accounts for every instance.
    // Only the decided key is written over what is stored, so a concurrent decision on another instance (another key) is
    // kept, and a store write retried after a conflict runs on the newer copy. Approved keys this instance's records hold
    // but the store lacks (an earlier write that failed after its decision was saved) are filled in too (code review, 23 November 2026).
    const appliedKey=(result.record as {key?:string}|undefined)?.key;if((body.action==='decidePermission'||body.action==='updatePermission')&&appliedKey){const key=appliedKey;const fresh=approvedOverrides({permissionOverrides:await repository.view(unit=>unit.read().permissionOverrides,['permissionOverrides'])});let grants:Record<string,boolean>={}
      await authStore.update(data=>{const stored=data.permissionGrants??{};grants={...Object.fromEntries(Object.entries(fresh).filter(([k])=>!(k in stored))),...stored,...(key in fresh?{[key]:fresh[key]!}:{})};data.permissionGrants=grants});setApprovedOverrides(grants)}
    send(res,actionResponseSchema,result)})
  // Invites go out by email when MAIL_FROM is set (#36); otherwise the screen shows them once.
  app.use('/api/accounts',accountRouter({repository,authStore,sessions,mailer:options.mailer??(env.MAIL_FROM?createSesInviteMailer(env.MAIL_FROM):unsentMailer)}))
  if(devToolbox)app.use('/api/dev',devRouter({repository,sessions,start:startSession,out:sessionOut}))
  app.use('/api',(_req,res)=>send(res,errorResponseSchema,{error:'This API resource is not available.',code:'NOT_FOUND'},404))
  const errors:ErrorRequestHandler=(error,req,res,_next)=>{if(error instanceof z.ZodError)return send(res,errorResponseSchema,{error:'Check the required fields.',code:'VALIDATION_ERROR',fields:error.issues.map(issue=>({path:issue.path.map(String).join('.'),message:issue.message}))},400);if(error instanceof ApiError)return send(res,errorResponseSchema,{error:error.message,code:error.code},error.status);if(error instanceof AuthStoreConflict)return send(res,errorResponseSchema,{error:error.message,code:'CONFLICT'},409);if(error instanceof SyntaxError)return send(res,errorResponseSchema,{error:'The request must contain valid JSON.',code:'VALIDATION_ERROR'},400)
    // body-parser errors carry their own 4xx status (for example 413 for a body over the 128 KB limit).
    const status=(error as {status?:unknown}).status;if(typeof status==='number'&&status>=400&&status<500)return send(res,errorResponseSchema,{error:status===413?'The request is too large.':'The request could not be read.',code:'VALIDATION_ERROR'},status)
    logUnexpected(req,error);send(res,errorResponseSchema,{error:'The request could not be completed.',code:'INTERNAL_ERROR'},500)}
  app.use(errors)
  // The daily scheduled job (src/jobs.ts) runs on this app's repository, with the accounts laid over it first.
  const runDaily:RunDaily=async(now?:Date)=>{await syncUsers();return runDailyJob(repository,now)}
  app.locals.runDaily=runDaily
  return app
}
export type RunDaily=(now?:Date)=>Promise<DailyResult>
export const app=createApp()

/**
 * Writes one JSON line per unexpected error, so 500s are visible in CloudWatch (the Lambda runtime adds the
 * timestamp and request ID). Only the method, path, and error are logged: never the body, query, headers, or
 * cookies, which can carry passwords, reset codes, and session tokens.
 */
export function logUnexpected(req: Request, error: unknown) {
  const err = error instanceof Error ? error : new Error(String(error))
  recordException(err)
  console.error(JSON.stringify({
    level: 'error',
    msg: 'Unhandled error',
    method: req.method,
    path: req.path,
    status: 500,
    error: { name: err.name, message: err.message, stack: err.stack },
  }))
}

