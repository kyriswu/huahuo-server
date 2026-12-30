import type pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { currentBusinessRole, FeishuLoginError, type FeishuIdentity, type FeishuLoginConfig, type BusinessRole } from '../../integrations/feishu-login.js';
import { constantEqual, hashPassword, mac, token, verifyPassword } from '../identity/crypto.js';
import type { AuthLimits } from '../identity/auth-limits.js';
import { DomainError, lock, transaction } from '../identity/store.js';
import type { AdminUserList, AdminUserQuery } from './user-schemas.js';
export interface AdminScope { readonly adminId:string;readonly sessionId:string;readonly role:BusinessRole;readonly username:string;readonly feishuSubject?:string;readonly canReadClientLogs?:boolean; }
export async function assertAdminSession(tx:pg.PoolClient,scope:AdminScope){
 const active=await tx.query(`SELECT s.id FROM admin_sessions s JOIN admin_users a ON a.id=s.admin_id WHERE s.id=$1 AND s.admin_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now() AND NOT a.disabled AND ((a.feishu_subject IS NULL AND a.role=$3) OR a.feishu_subject=$4) FOR SHARE OF s,a`,[scope.sessionId,scope.adminId,scope.role,scope.feishuSubject ?? null]);
 if(!active.rowCount)throw new DomainError(401,'ADMIN_UNAUTHORIZED');
}
export async function assertSuperadmin(tx:pg.PoolClient,scope:AdminScope){
 if(scope.role!=='superadmin')throw new DomainError(403,'ADMIN_FORBIDDEN');
 await assertAdminSession(tx,scope);
}
export class AdminService {
 private dummy:Promise<string>;
 constructor(private pool:pg.Pool,private secret:string,private readonly limits?:AuthLimits){this.dummy=hashPassword(token('dummy_'));}
 csrf(cookie:string){return mac(this.secret,'csrf:'+cookie);}
 async login(username:string,password:string,ip:string,traceId:string){
  const normalized=username.trim().toLowerCase();
  if(!this.limits)throw new DomainError(503,'DEPENDENCY_NOT_READY');
  const userHash=mac(this.secret,normalized);
  await this.limits.admin(mac(this.secret,ip),userHash);
  const found=await this.pool.query<{id:string;password_hash:string;disabled:boolean;can_read_client_logs:boolean;role:'operator'|'superadmin';username:string}>('SELECT * FROM admin_users WHERE username=$1',[normalized]);
  const user=found.rows[0];const valid=await verifyPassword(password,user?.password_hash??await this.dummy);
  await this.limits.adminResult(userHash,Boolean(user&&valid&&!user.disabled));
  if(!user||!valid||user.disabled){await this.audit(null,'admin.login_failed',null,null,traceId);throw new DomainError(401,'ADMIN_UNAUTHORIZED');}
  return transaction(this.pool, async tx => {
   const active = await tx.query('SELECT id FROM admin_users WHERE id=$1 AND NOT disabled FOR SHARE', [user.id]);
   if (!active.rowCount) throw new DomainError(401, 'ADMIN_UNAUTHORIZED');
   return this.issueSession(tx, user, traceId);
  });
 }
 async loginWithFeishu(identity: FeishuIdentity, traceId: string) {
  // The immutable tenant and application-scoped Open ID own the account. Names can change or coincide.
  const subject = identity.tenantKey + '/' + identity.openId;
  const loginKey = 'feishu:' + createHash('sha256').update(subject).digest('hex');
  return transaction(this.pool, async tx => {
   const result = await tx.query<{ id: string; username: string; role: AdminScope['role']; can_read_client_logs?: boolean }>(`
    INSERT INTO admin_users(id,username,password_hash,role,feishu_subject,feishu_name)
    VALUES($1,$2,'!',$5,$3,$4)
    ON CONFLICT (feishu_subject) DO UPDATE SET feishu_name=EXCLUDED.feishu_name,role=EXCLUDED.role
    WHERE NOT admin_users.disabled RETURNING id,feishu_name AS username,role,can_read_client_logs`,
   [randomUUID(), loginKey, subject, identity.name, identity.roleKey]);
   const user = result.rows[0];
   if (!user) throw new DomainError(403, 'ADMIN_FORBIDDEN');
   return this.issueSession(tx, user, traceId, identity);
  });
 }
 private async issueSession(tx: pg.PoolClient, user: { id: string; username: string; role: AdminScope['role']; can_read_client_logs?: boolean }, traceId: string, identity?: FeishuIdentity) {
  const raw = token('admin_'), id = randomUUID();
  await tx.query(`INSERT INTO admin_sessions(id,admin_id,session_hash,expires_at) VALUES($1,$2,$3,now()+interval '8 hours')`,
   [id, user.id, mac(this.secret, raw)]);
  await this.audit(user.id, identity ? 'admin.login.feishu' : 'admin.login', id, identity ? JSON.stringify(identity) : null, traceId, tx);
  return { cookie: raw, csrfToken: this.csrf(raw), admin: { adminId: user.id, username: user.username, role: user.role, ...(user.can_read_client_logs && { canReadClientLogs: true }) } };
 }
 async authenticate(raw: string | undefined, settings?: FeishuLoginConfig): Promise<AdminScope> {
  if (!raw || !/^admin_[A-Za-z0-9_-]{43}$/.test(raw)) throw new DomainError(401, 'ADMIN_UNAUTHORIZED');
  return this.activeSession({hash:mac(this.secret,raw)},settings);
 }
 async investigationScope(owner:Pick<AdminScope,'sessionId'|'adminId'>,settings?:FeishuLoginConfig) {
  return this.activeSession(owner,settings);
 }
 private async activeSession(proof:{hash:string}|Pick<AdminScope,'sessionId'|'adminId'>,settings?:FeishuLoginConfig):Promise<AdminScope> {
  const byHash='hash' in proof;
  const result = await this.pool.query<{ id: string; admin_id: string; role: BusinessRole; username: string; feishu_subject: string | null; can_read_client_logs: boolean }>(`
   SELECT s.id,s.admin_id,a.role,COALESCE(a.feishu_name,a.username) AS username,a.feishu_subject,a.can_read_client_logs
   FROM admin_sessions s JOIN admin_users a ON a.id=s.admin_id
   WHERE ${byHash?'s.session_hash=$1':'s.id=$1 AND s.admin_id=$2'} AND s.revoked_at IS NULL AND s.expires_at>now() AND NOT a.disabled`, byHash?[proof.hash]:[proof.sessionId,proof.adminId]);
  const user = result.rows[0];
  if (!user) throw new DomainError(401, 'ADMIN_UNAUTHORIZED');
  const scope = { adminId: user.admin_id, sessionId: user.id, role: user.role, username: user.username, canReadClientLogs: user.can_read_client_logs };
  if (!user.feishu_subject) {
   if (settings) throw new DomainError(401, 'ADMIN_UNAUTHORIZED');
   return scope;
  }
  if (!settings) throw new DomainError(503, 'FEISHU_LOGIN_UNAVAILABLE');
  const [tenantKey, openId] = user.feishu_subject.split('/');
  if (!tenantKey || !openId) throw new DomainError(401, 'ADMIN_UNAUTHORIZED');
  try {
   const role = await currentBusinessRole(settings, 'huahuo-admin', { tenantKey, openId });
   return { ...scope, role, feishuSubject: user.feishu_subject };
  } catch (error) {
   if (error instanceof FeishuLoginError && error.status === 403) throw new DomainError(403, 'BUSINESS_ACCESS_DENIED');
   throw new DomainError(503, 'FEISHU_LOGIN_UNAVAILABLE');
  }
 }
 checkCsrf(cookie:string,provided:unknown){if(typeof provided!=='string'||!constantEqual(this.csrf(cookie),provided))throw new DomainError(403,'CSRF_INVALID');}
 async logout(scope:AdminScope,traceId:string){await transaction(this.pool,async tx=>{await tx.query('UPDATE admin_sessions SET revoked_at=now() WHERE id=$1 AND admin_id=$2',[scope.sessionId,scope.adminId]);await this.audit(scope.adminId,'admin.logout',scope.sessionId,null,traceId,tx);});return {revoked:true};}
 async revoke(scope:AdminScope,adminId:string,reason:string,traceId:string){
  if(scope.role!=='superadmin')throw new DomainError(403,'ADMIN_FORBIDDEN');
  return transaction(this.pool,async tx=>{
   await assertSuperadmin(tx,scope);
   const target=await tx.query('SELECT id FROM admin_users WHERE id=$1',[adminId]);if(!target.rowCount)throw new DomainError(404,'ADMIN_NOT_FOUND');
   const r=await tx.query('UPDATE admin_sessions SET revoked_at=coalesce(revoked_at,now()) WHERE admin_id=$1 AND revoked_at IS NULL',[adminId]);
   await this.audit(scope.adminId,'admin.revoke_sessions',adminId,reason,traceId,tx);return {revokedCount:r.rowCount??0};
  });
 }
 async resource(scope:AdminScope,id:string,trace:string){
  const r=await this.pool.query('SELECT resource_id,user_id,reference_count,file_name,mime_type,size_bytes,status,created_at FROM resources WHERE resource_id=$1',[id]);
  if(!r.rows[0])throw new DomainError(404,'RESOURCE_NOT_FOUND');await this.audit(scope.adminId,'resource.inspect',id,null,trace);
  const x=r.rows[0];return {resourceId:x.resource_id,userId:x.user_id,referenceCount:Number(x.reference_count),fileName:x.file_name,mimeType:x.mime_type,sizeBytes:Number(x.size_bytes),status:x.status,createdAt:x.created_at.toISOString()};
 }
 async users(scope: AdminScope, input: AdminUserQuery, traceId: string): Promise<AdminUserList> {
  const page = input.page ?? 1, pageSize = input.pageSize ?? 20;
  const search = input.search?.trim();
  const values: (string | number)[] = [];
  const conditions: string[] = [];
  if (search) {
   values.push(search);
   conditions.push(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search)
    ? `u.id=$${values.length}::uuid`
    : `strpos(lower(u.display_name),lower($${values.length}))>0`);
  }
  if (input.status) { values.push(input.status); conditions.push(`u.status=$${values.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return transaction(this.pool, async tx => {
   // Count and rows describe the same snapshot, even while users register.
   await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
   const count = await tx.query<{ total: string }>(`SELECT count(*) AS total FROM users u ${where}`, values);
   const result = await tx.query<{
    id: string; display_name: string; phone_masked: string | null; recorder_sns: string[];
    status: AdminUserList['items'][number]['status']; created_at: Date;
   }>(`SELECT u.id,u.display_name,u.status,u.created_at,
     (SELECT i.subject_masked FROM user_identities i
      WHERE i.user_id=u.id AND i.provider='phone' AND i.verified_at IS NOT NULL
      ORDER BY i.created_at,i.id LIMIT 1) AS phone_masked,
     ARRAY(SELECT b.device_id FROM recorder_bindings b
      WHERE b.user_id=u.id AND b.unbound_at IS NULL
      ORDER BY b.bound_at DESC,b.binding_id) AS recorder_sns
     FROM users u ${where} ORDER BY u.created_at DESC,u.id DESC
     LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
   [...values, pageSize, (page - 1) * pageSize]);
   await this.audit(scope.adminId, 'user.list', null, null, traceId, tx);
   return {
    items: result.rows.map(row => ({
     userId: row.id, displayName: row.display_name, phoneMasked: row.phone_masked,
     recorderSns: row.recorder_sns, status: row.status, createdAt: row.created_at.toISOString(),
    })),
    total: Number(count.rows[0]!.total), page, pageSize,
   };
  });
 }
 async bootstrap(username:string,password:string){
  if(!/^[a-z][a-z0-9._-]{2,63}$/.test(username)||password.length<16||password.length>128)throw new DomainError(400,'ADMIN_CREDENTIALS_INVALID');
  const hash=await hashPassword(password);
  return transaction(this.pool,async tx=>{
   await lock(tx,'admin-bootstrap');if((await tx.query("SELECT id FROM admin_users WHERE feishu_subject IS NULL OR role='superadmin' LIMIT 1")).rowCount)throw new DomainError(409,'ADMIN_ALREADY_BOOTSTRAPPED');
   const id=randomUUID();await tx.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,'superadmin')",[id,username,hash]);
   await this.audit(id,'admin.bootstrap',id,'CLI bootstrap','cli-bootstrap',tx);return {adminId:id,username,role:'superadmin'};
  });
 }
 async revokeCli(username:string,reason:string){return transaction(this.pool,async tx=>{
  const r=await tx.query<{id:string}>('SELECT id FROM admin_users WHERE username=$1',[username]);if(!r.rows[0])throw new DomainError(404,'ADMIN_NOT_FOUND');
  const u=await tx.query('UPDATE admin_sessions SET revoked_at=coalesce(revoked_at,now()) WHERE admin_id=$1 AND revoked_at IS NULL',[r.rows[0].id]);
  await this.audit(null,'admin.cli_revoke_sessions',r.rows[0].id,reason,'cli-revoke',tx);return {revokedCount:u.rowCount??0};
 });}
 private async audit(adminId:string|null,action:string,target:string|null,reason:string|null,trace:string,tx:pg.PoolClient|pg.Pool=this.pool){await tx.query('INSERT INTO admin_audit_events(id,admin_id,action,target_id,reason,trace_id) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),adminId,action,target,reason,trace]);}
}
