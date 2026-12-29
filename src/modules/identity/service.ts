import { digest, seal, unseal, canonical } from '../../lib/crypto.js';
import { idempotent } from '../../lib/idempotency.js';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { errors as jwtErrors } from 'jose';
import type { AppConfig } from '../../config/config.js';
import { createSmsProvider, type SmsProvider } from '../../integrations/sms.js';
import { SmsProviderError } from '../../integrations/aliyun-sms.js';
import { AuthMessageError } from '../../integrations/auth-messages.js';
import { constantEqual, mac, maskedPhone, normalizePhone, otpCode, token } from './crypto.js';
import { loadEd25519Keys, publicJwks, signAccessToken, verifyAccessToken, type JwtSettings } from './jwt.js';
import { DomainError, transaction, lock, audit, assertScope, type Scope, type AccessScope, rateLimit, afterCommit } from './store.js';
import type { BearerCache } from './bearer-cache.js';
import { createDefaultContentAssets } from '../default-content-assets/provision.js';
export type ClientType='app'|'web';
export interface LoginInput { phone:string; smsRequestId:string; smsCode:string; clientType:ClientType; clientId:string; agreementAccepted:boolean; agreementVersion:string; privacyVersion:string; clientVersion:string; timeZone?:string; }
export interface TokenPair { tokenType:'Bearer'; accessToken:string; refreshToken:string; accessTokenExpiresAt:string; expiresIn:number; rotated:boolean; }
export interface IdentityOptions { sms?: SmsProvider; }
const lockSessionChanges = (tx: pg.PoolClient, userId: string) => lock(tx, `auth.logout:${userId}`);
const smsCooldownSeconds = 60;
// SHA-256 of the designated E.164 number. Only issuance changes, never ticket verification.
const fixedOtpPhoneDigest = '36e534dd3c1ccd5ded1a0748325badc07f571cf80b096a5dc810308f32262834';
// Use the database clock after acquiring the phone lock, including time spent waiting for it.
const remainingCooldownSql = `GREATEST(0, ceil(${smsCooldownSeconds} + extract(epoch FROM created_at - statement_timestamp())))::int`;

export class IdentityService {
  private readonly secret: string;
  private readonly jwtSettings: JwtSettings;
  private readonly jwtKeys: ReturnType<typeof loadEd25519Keys>;
  private readonly smsMode: 'live' | 'mock';
  readonly sms: SmsProvider;
  constructor(readonly pool: pg.Pool, readonly config: AppConfig, options: IdentityOptions = {}, private readonly bearerCache?: BearerCache) {
    if (!config.appTokenSecret) throw new Error('APP_TOKEN_SECRET_REQUIRED');
    this.secret=config.appTokenSecret;
    this.jwtSettings={issuer:config.jwt.issuer,audience:config.jwt.audience,serverAudience:config.jwt.serverAudience,keyId:config.jwt.keyId,accessTtlSeconds:config.jwt.accessTtlSeconds,refreshTtlSeconds:config.jwt.refreshTtlSeconds,privateKeyPem:config.jwt.privateKeyPem,publicKeyPem:config.jwt.publicKeyPem};
    this.jwtKeys=loadEd25519Keys(this.jwtSettings);
    this.sms=options.sms ?? createSmsProvider(config);
    this.smsMode=config.smsAliyun ? 'live' : 'mock';
  }
  async sendCode(input:{phone:string;purpose:'sign_in'}, ip:string, key?:string) {
    const phone=normalizePhone(input.phone), subjectHash=mac(this.secret,phone);
    if(input.purpose!=='sign_in')throw new DomainError(400,'SMS_PURPOSE_INVALID');
    const { appEnv } = this.config;
    const fixedForPhone = (appEnv === 'production' || appEnv === 'test') && digest(phone) === fixedOtpPhoneDigest;
    const code = fixedForPhone || (appEnv === 'test' && this.smsMode === 'mock') ? '888888' : otpCode();
    const id=randomUUID(), hash=mac(this.secret,canonical({phone,purpose:input.purpose}));
    const data={smsRequestId:id,cooldownSeconds:smsCooldownSeconds,providerMode:this.smsMode};
    const existing=await transaction(this.pool,async tx=>{
      await lock(tx,'phone:'+subjectHash);
      const recent=await tx.query<{remaining:number}>(`
        SELECT ${remainingCooldownSql} AS remaining FROM otp_requests
        WHERE provider='phone' AND subject_hash=$1 ORDER BY created_at DESC LIMIT 1`,[subjectHash]);
      const remaining=recent.rows[0]?.remaining ?? 0;
      if(key){
        const r=await tx.query<{request_hash:string;response_cipher:string;delivery_status:string;provider_mode:string;valid:boolean}>("SELECT request_hash,response_cipher,delivery_status,provider_mode,expires_at>statement_timestamp() valid FROM otp_requests WHERE provider='phone' AND subject_hash=$1 AND request_key=$2",[subjectHash,key]);
        if(r.rows[0]){
          if(r.rows[0].request_hash!==hash)throw new DomainError(409,'IDEMPOTENCY_CONFLICT');
          if(!r.rows[0].valid)throw new DomainError(409,'IDEMPOTENCY_KEY_EXPIRED');
          if(r.rows[0].delivery_status!=='sent'||r.rows[0].provider_mode!==this.smsMode)throw new DomainError(409,'SMS_DELIVERY_NOT_CONFIRMED');
          const receipt=unseal<typeof data>(r.rows[0].response_cipher,this.secret);
          return {smsRequestId:receipt.smsRequestId,cooldownSeconds:remaining,providerMode:this.smsMode};
        }
      }
      if(remaining>0)throw new DomainError(429,'SMS_RATE_LIMITED',false,{retryAfterSeconds:remaining});
      await rateLimit(tx,'sms-ip:'+mac(this.secret,ip),20,3600);
      await rateLimit(tx,'sms-day:'+subjectHash,10,86400);
      await tx.query(`INSERT INTO otp_requests(id,provider,subject_hash,purpose,code_hash,delivery_status,provider_mode,request_key,request_hash,response_cipher,created_at,expires_at)
       VALUES($1,'phone',$2,'sign_in',$3,'pending',$4,$5,$6,$7,statement_timestamp(),statement_timestamp()+interval '5 minutes')`,[id,subjectHash,mac(this.secret,`${id}:${code}`),this.smsMode,key??null,hash,seal(data,this.secret)]);
      return null;
    });
    if(existing)return existing;
    try { await this.sms.send({phone,code,purpose:'sign_in',requestId:id}); }
    catch (error) {
      // A timeout may follow gateway acceptance. Keep pending and forbid same-key resends.
      if (!((error instanceof SmsProviderError || error instanceof AuthMessageError) && error.outcome === 'unknown'))
        await this.pool.query("UPDATE otp_requests SET delivery_status='failed' WHERE id=$1",[id]);
      throw new DomainError(503,'SMS_PROVIDER_FAILED',false,{cause:error});
    }
    return transaction(this.pool,async tx=>{
      await lock(tx,'phone:'+subjectHash);
      const sent=await tx.query<{valid:boolean;remaining:number}>(`
        UPDATE otp_requests SET delivery_status='sent' WHERE id=$1
        RETURNING expires_at>statement_timestamp() AS valid, ${remainingCooldownSql} AS remaining`,[id]);
      const confirmed=sent.rows[0];
      if(!confirmed?.valid)throw new DomainError(409,'SMS_CODE_EXPIRED',true);
      // Expire earlier pending requests too, so a late provider response cannot revive them.
      await tx.query(`
        UPDATE otp_requests AS older SET expires_at=statement_timestamp()
        FROM otp_requests AS fresh
        WHERE fresh.id=$1 AND older.subject_hash=fresh.subject_hash
          AND older.provider=fresh.provider AND older.purpose=fresh.purpose
          AND older.created_at<fresh.created_at AND older.consumed_at IS NULL
          AND older.delivery_status IN ('sent','pending') AND older.expires_at>statement_timestamp()`,[id]);
      return {...data,cooldownSeconds:confirmed.remaining};
    });
  }
  async login(input:LoginInput,ip:string,traceId:string,key?:string) {
    const phone=normalizePhone(input.phone), subjectHash=mac(this.secret,phone);
    if(!this.config.agreementVersion||!this.config.privacyVersion)throw new DomainError(503,'LEGAL_VERSIONS_NOT_CONFIGURED');
    if(!input.agreementAccepted || input.agreementVersion!==this.config.agreementVersion || input.privacyVersion!==this.config.privacyVersion)throw new DomainError(400,'AGREEMENT_REQUIRED');
    if(!['app','web'].includes(input.clientType)||!input.clientId?.trim()||input.clientId.length>128)throw new DomainError(400,'CLIENT_INVALID');
    const zone=validateTimeZone(input.timeZone??'UTC');
    await transaction(this.pool,async tx=>rateLimit(tx,'login:'+mac(this.secret,ip),60,600));
    return transaction(this.pool,async tx=>{
      await lock(tx,'phone:'+subjectHash);
      const loginScope=(this.smsMode==='mock'?'login:mock:':'login:')+subjectHash;
      const result=await idempotent(tx,this.secret,loginScope,'auth.sign-in',key,mac(this.secret,canonical(input)),async()=>{
        const r=await tx.query<{code_hash:string;attempts:number;valid:boolean;consumed_at:Date|null;delivery_status:string;provider_mode:string}>("SELECT code_hash,attempts,expires_at>statement_timestamp() valid,consumed_at,delivery_status,provider_mode FROM otp_requests WHERE id=$1 AND provider='phone' AND subject_hash=$2 AND purpose='sign_in' FOR UPDATE",[input.smsRequestId,subjectHash]);
        const otp=r.rows[0];
        if(!otp||!otp.valid||otp.consumed_at||otp.delivery_status!=='sent'||otp.provider_mode!==this.smsMode)throw new DomainError(401,'SMS_CODE_EXPIRED');
        if(otp.attempts>=5)throw new DomainError(429,'SMS_CODE_ATTEMPTS_EXCEEDED');
        if(!constantEqual(otp.code_hash,mac(this.secret,`${input.smsRequestId}:${input.smsCode}`))){
          await tx.query('UPDATE otp_requests SET attempts=attempts+1 WHERE id=$1',[input.smsRequestId]);
          throw new DomainError(401,'SMS_CODE_INVALID',true);
        }
        await tx.query('UPDATE otp_requests SET consumed_at=now() WHERE id=$1',[input.smsRequestId]);
        const prior=await tx.query<{id:string;user_id:string}>("SELECT id,user_id FROM user_identities WHERE provider='phone' AND subject_hash=$1",[subjectHash]);
        const identity=prior.rows[0],firstLogin=!identity,userId=identity?.user_id??randomUUID();
        if(firstLogin){
          await tx.query('INSERT INTO users(id,time_zone) VALUES($1,$2)',[userId,zone]);
          await tx.query("INSERT INTO user_identities(id,user_id,provider,subject_hash,subject_masked,verified_at) VALUES($1,$2,'phone',$3,$4,now())",[randomUUID(),userId,subjectHash,maskedPhone(phone)]);
        }
        // Match protected writes: lock the affected sessions before locking the user.
        if (!firstLogin && input.clientType === 'app') await this.replaceAppSessions(tx, userId, input.clientId);
        // An existing suspended/deleted identity is not a new account.
        const user=await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR UPDATE",[userId]);
        if(!user.rowCount)throw new DomainError(403,'AUTH_ACCOUNT_DISABLED');
        if(identity)await tx.query('UPDATE user_identities SET verified_at=coalesce(verified_at,now()),updated_at=now() WHERE id=$1',[identity.id]);
        await ensureDefault(tx,userId);
        const sessionId=randomUUID(),accessJti=randomUUID(),sessionExpiresAt=new Date(Date.now()+this.jwtSettings.refreshTtlSeconds*1000),pair=await this.makePair(userId,accessJti,false,sessionExpiresAt);
        await tx.query(`INSERT INTO user_sessions(id,user_id,client_id,client_type,access_jti,access_hash,access_expires_at,expires_at,last_seen_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())`,[sessionId,userId,input.clientId,input.clientType,accessJti,digest(pair.accessToken),pair.accessTokenExpiresAt,sessionExpiresAt]);
        await tx.query('INSERT INTO refresh_tokens(token_hash,session_id,expires_at,last_used_at) VALUES($1,$2,$3,now())',[digest(pair.refreshToken),sessionId,sessionExpiresAt]);
        await tx.query(`INSERT INTO user_agreement_acceptances(id,user_id,session_id,agreement_version,privacy_version,accepted_via) VALUES($1,$2,$3,$4,$5,$6)`,[randomUUID(),userId,sessionId,input.agreementVersion,input.privacyVersion,input.clientType]);
        if(firstLogin)await createDefaultContentAssets(tx,userId);
        await audit(tx,{userId,sessionId,traceId},'auth.login',sessionId);
        const state=await status(tx,{userId,sessionId,traceId});
        return {...pair,...state,firstLogin};
      },300);
      // Never replay a cached login result after refresh/logout/revocation.
      const active=await tx.query("SELECT s.id FROM user_sessions s JOIN users u ON u.id=s.user_id AND u.status='active' AND u.deleted_at IS NULL WHERE s.access_hash=$1 AND s.revoked_at IS NULL AND s.access_expires_at>now() AND s.expires_at>now()",[digest(result.accessToken)]);
      if(!active.rowCount)throw new DomainError(409,'LOGIN_REPLAY_EXPIRED');
      return result;
    });
  }
  private async replaceAppSessions(tx: pg.PoolClient, userId: string, clientId: string): Promise<void> {
    // Hold the account lock through session creation, including while competing with logout.
    await lockSessionChanges(tx, userId);
    await tx.query(`
      UPDATE user_sessions SET revoked_at = now(), replaced_by_login = (client_id <> $2)
      WHERE user_id = $1 AND client_type = 'app'
        AND revoked_at IS NULL AND expires_at > statement_timestamp()`, [userId, clientId]);
  }

  async authenticate(authorization: string | undefined, traceId:string, cacheBearer = false):Promise<AccessScope> {
    const access=authorization?.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/)?.[1];
    if(!access)throw new DomainError(401,'UNAUTHORIZED');
    const hash = digest(access);
    let claims;
    try { claims=await verifyAccessToken(await this.jwtKeys,this.jwtSettings,access); }
    catch (error) {
      // A genuine device may have been replaced while its short-lived JWT was expiring.
      if (error instanceof jwtErrors.JWTExpired) await this.checkSessionReplacement(hash);
      throw new DomainError(401,'AUTH_TOKEN_INVALID');
    }
    const cache = cacheBearer ? this.bearerCache : undefined;
    const cached = await cache?.read(hash);
    if (cached?.userId === claims.sub && claims.exp * 1000 > Date.now()) return Object.freeze({ ...cached, traceId, accessJti: claims.jti });
    const checkedAt = Date.now();
    // Activity is approximate metadata: update at most once a minute and never
    // wait for a business transaction's row lock.
    // A data-modifying CTE runs even when its RETURNING rows are not consumed.
    const r=await this.pool.query<{id:string;user_id:string;client_type:ClientType;valid_until:Date}>({name:'identity_access_admission',text:`WITH admitted AS MATERIALIZED (
      SELECT s.id,s.user_id,s.client_type,least(s.access_expires_at,s.expires_at) AS valid_until
      FROM user_sessions s JOIN users u ON u.id=s.user_id
      WHERE u.status='active' AND u.deleted_at IS NULL AND s.access_jti=$1 AND s.user_id=$2 AND s.access_hash=$3
        AND s.revoked_at IS NULL AND s.access_expires_at>statement_timestamp() AND s.expires_at>statement_timestamp()
    ), activity AS (
      UPDATE user_sessions s SET last_seen_at=statement_timestamp()
      WHERE s.last_seen_at<=statement_timestamp()-interval '60 seconds' AND s.id IN (
        SELECT candidate.id FROM user_sessions candidate JOIN admitted a ON a.id=candidate.id
        WHERE candidate.last_seen_at<=statement_timestamp()-interval '60 seconds'
        FOR NO KEY UPDATE OF candidate SKIP LOCKED
      )
      RETURNING s.id
    ) SELECT id,user_id,client_type,valid_until FROM admitted`,values:[claims.jti,claims.sub,hash]});
    const row = r.rows[0];
    if (!row) {
      await this.checkSessionReplacement(hash);
      throw new DomainError(401,'AUTH_SESSION_EXPIRED');
    }
    const admission = { userId: row.user_id, sessionId: row.id };
    if (row.client_type === 'web') {
      await cache?.remember(hash, admission, checkedAt, Math.min(row.valid_until.getTime(), claims.exp * 1000));
    }
    return Object.freeze({ ...admission, traceId, accessJti: claims.jti });
  }

  private async checkSessionReplacement(accessHash: string): Promise<void> {
    const replaced = await this.pool.query(`
      SELECT 1 FROM user_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.access_hash = $1 AND s.client_type = 'app' AND s.replaced_by_login
        AND s.revoked_at IS NOT NULL AND s.expires_at > statement_timestamp()
        AND u.status = 'active' AND u.deleted_at IS NULL`, [accessHash]);
    if (replaced.rowCount) throw new DomainError(401, 'AUTH_SESSION_REPLACED');
  }
  async invalidateBearerEvent(payload: string): Promise<void> {
    if (!this.bearerCache) return;
    if (/^access:[0-9a-f]{64}$/.test(payload)) {
      await this.bearerCache.invalidate([payload.slice(7)]);
    } else if (/^user:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(payload)) {
      const { rows } = await this.pool.query<{ access_hash: string }>(
        'SELECT access_hash FROM user_sessions WHERE user_id=$1 AND revoked_at IS NULL AND access_expires_at>now()', [payload.slice(5)]);
      await this.bearerCache.invalidate(rows.map(row => row.access_hash));
    }
  }
  async jwks() { return publicJwks(await this.jwtKeys); }
  async refresh(refresh:string,traceId:string) {
    if(!/^refresh_[A-Za-z0-9_-]{43}$/.test(refresh))throw new DomainError(401,'AUTH_SESSION_EXPIRED');
    return transaction(this.pool,async tx=>{
      const found=await tx.query<{session_id:string;consumed_at:Date|null;valid:boolean}>('SELECT session_id,consumed_at,expires_at>now() valid FROM refresh_tokens WHERE token_hash=$1 FOR UPDATE',[digest(refresh)]);
      if(!found.rows[0] || !found.rows[0].valid)throw new DomainError(401,'AUTH_SESSION_EXPIRED');
      const checkedAt = Date.now();
      const r=await tx.query<{id:string;user_id:string;client_type:ClientType;valid:boolean;revoked_at:Date|null;replaced_by_login:boolean;expires_at:Date;access_hash:string}>("SELECT s.id,s.user_id,s.expires_at,s.expires_at>now() valid,s.revoked_at,s.access_hash,s.client_type,s.replaced_by_login FROM user_sessions s JOIN users u ON u.id=s.user_id AND u.status='active' AND u.deleted_at IS NULL WHERE s.id=$1 FOR UPDATE OF s",[found.rows[0].session_id]);
      const s=r.rows[0];
      if(!s)throw new DomainError(401,'AUTH_SESSION_EXPIRED');
      if (s.valid && s.revoked_at && s.replaced_by_login) throw new DomainError(401,'AUTH_SESSION_REPLACED');
      const cache = s.client_type === 'web' ? this.bearerCache : undefined;
      if(found.rows[0].consumed_at){
        await tx.query('UPDATE user_sessions SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1',[s.id]);
        await audit(tx,{userId:s.user_id,sessionId:s.id,traceId},'auth.refresh_reuse',s.id);
        if (cache) afterCommit(tx, () => cache.invalidate([s.access_hash]));
        throw new DomainError(401,'AUTH_SESSION_EXPIRED',true);
      }
      if(s.revoked_at||!s.valid)throw new DomainError(401,'AUTH_SESSION_EXPIRED');
      const accessJti=randomUUID(), pair=await this.makePair(s.user_id,accessJti,true,s.expires_at);
      await tx.query('UPDATE refresh_tokens SET consumed_at=now(),last_used_at=now() WHERE token_hash=$1',[digest(refresh)]);
      await tx.query('INSERT INTO refresh_tokens(token_hash,session_id,expires_at,last_used_at) VALUES($1,$2,$3,now())',[digest(pair.refreshToken),s.id,s.expires_at]);
      const accessHash = digest(pair.accessToken);
      await tx.query('UPDATE user_sessions SET access_jti=$1,access_hash=$2,access_expires_at=$3,last_seen_at=now() WHERE id=$4',[accessJti,accessHash,pair.accessTokenExpiresAt,s.id]);
      if (cache) afterCommit(tx, async () => {
        await cache.invalidate([s.access_hash]);
        const claims = await verifyAccessToken(await this.jwtKeys, this.jwtSettings, pair.accessToken);
        await cache.remember(accessHash, { userId: s.user_id, sessionId: s.id },
          checkedAt, Math.min(s.expires_at.getTime(), claims.exp * 1000));
      });
      return pair;
    });
  }
  async logout(scope:Scope,all=false){
    await transaction(this.pool,async tx=>{
      // Serialize account-wide revocation before taking session share locks;
      // concurrent logout calls must not deadlock while upgrading those locks.
      await lockSessionChanges(tx, scope.userId);
      await assertScope(tx,scope);
      // Older App installs may still have multiple renewable sessions for the same client ID.
      const currentDevice = `AND (id = $2 OR (client_type = 'app' AND expires_at > now() AND client_id = (
        SELECT client_id FROM user_sessions WHERE id = $2 AND user_id = $1 AND client_type = 'app'
      )))`;
      const revoked = await tx.query<{ access_hash: string }>(`UPDATE user_sessions SET revoked_at=now()
        WHERE user_id=$1 AND revoked_at IS NULL ${all?'':currentDevice} RETURNING access_hash`,all?[scope.userId]:[scope.userId,scope.sessionId]);
      const cache = this.bearerCache;
      if (cache) afterCommit(tx, () => cache.invalidate(revoked.rows.map(row => row.access_hash)));
      await audit(tx,scope,all?'auth.logout_all':'auth.logout',scope.sessionId);
    });return {revoked:true,scope:all?'all':'current'};
  }
  private async makePair(userId:string,accessJti:string,rotated:boolean,sessionExpiresAt:Date):Promise<TokenPair> {
    const keys=await this.jwtKeys;
    const expiresIn=Math.min(this.jwtSettings.accessTtlSeconds,Math.floor((sessionExpiresAt.getTime()-Date.now())/1000));
    if(expiresIn<1)throw new DomainError(401,'AUTH_SESSION_EXPIRED');
    const access=await signAccessToken(keys.privateKey,{...this.jwtSettings,accessTtlSeconds:expiresIn},userId,accessJti);
    if(new Date(access.expiresAt).getTime()>sessionExpiresAt.getTime())throw new DomainError(401,'AUTH_SESSION_EXPIRED');
    return {tokenType:'Bearer',accessToken:access.token,refreshToken:token('refresh_'),accessTokenExpiresAt:access.expiresAt,expiresIn,rotated};
  }
}
export function validateTimeZone(zone:string) {
  if(zone!=='UTC'&&!/^[A-Za-z][A-Za-z0-9_+-]*\/[A-Za-z0-9_+/-]+$/.test(zone))throw new DomainError(400,'TIME_ZONE_INVALID');
  try { new Intl.DateTimeFormat('en',{timeZone:zone}); } catch { throw new DomainError(400,'TIME_ZONE_INVALID'); }
  return zone;
}
export async function ensureDefault(tx:pg.PoolClient,userId:string) {
  const existing=await tx.query<{id:string}>('SELECT id FROM workspaces WHERE user_id=$1 AND is_default',[userId]);
  if(existing.rows[0])return existing.rows[0].id;
  const id=randomUUID();
  await tx.query('INSERT INTO workspaces(id,user_id,display_name,is_default,is_initial,bootstrap_receipt_id) VALUES($1,$2,$3,true,true,$4)',[id,userId,'个人工作区',randomUUID()]);
  return id;
}
export async function status(tx:pg.PoolClient,scope:Scope) {
  const user=await tx.query<{id:string;display_name:string;phoneMasked:string;time_zone:string}>(`SELECT u.id,u.display_name,u.time_zone,
   coalesce((SELECT i.subject_masked FROM user_identities i WHERE i.user_id=u.id AND i.provider='phone' AND i.verified_at IS NOT NULL ORDER BY i.created_at,i.id LIMIT 1),'') AS "phoneMasked"
   FROM users u WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL`,[scope.userId]);
  const w=await tx.query<{id:string;updated_at:Date}>('SELECT id,updated_at FROM workspaces WHERE user_id=$1 AND is_default',[scope.userId]);
  if(!user.rows[0]||!w.rows[0])throw new DomainError(409,'WORKSPACE_NOT_READY');
  return {user:{userId:scope.userId,displayName:user.rows[0].display_name,phoneMasked:user.rows[0].phoneMasked},
    workspace:{status:'ready',workspaceId:w.rows[0].id,lastSyncedAt:w.rows[0].updated_at.toISOString()},
    timeZone:user.rows[0].time_zone};
}
