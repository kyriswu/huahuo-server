import pg from 'pg';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/config.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { lockCreditReservationTx, releaseCreditReservationTx } from './reservations.js';
import { membershipGrantExpiry } from './membership-period.js';
import { funAsrTaskKind, linkExtractionKind } from '../tasks/model.js';

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const asBig = (v: unknown) => BigInt(String(v ?? 0));
const asJson = (v: bigint) => { if (v > MAX_SAFE) throw new DomainError(409, 'BILLING_AMOUNT_TOO_LARGE'); return Number(v); };
const iso = (v: Date | string | null | undefined) => v ? new Date(v).toISOString() : null;
const dateIso = (v: Date | string) => v instanceof Date ? v.toISOString() : new Date(`${v}T00:00:00.000Z`).toISOString();
const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
const nextMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

export interface GrantInput { userId: string; levelCode?: 'free'|'pilot_paid'|'pro'|'max'; status?: 'pending'|'active'|'grace_period'|'cancelled'|'expired'|'refunded'|'revoked'; source: string; grantKey: string; expiresAt?: Date | null; monthlyCredits?: bigint; }
export interface ReserveInput { userId: string; reservationKey: string; requestedCredits: bigint; taskId?: string | null; runId?: string | null; ttlMs?: number; }
export const recorderMembershipSource = 'recorder_card_redemption';

interface AccountMembership {
 membership_id: string;
 level_code: NonNullable<GrantInput['levelCode']>;
 status: NonNullable<GrantInput['status']>;
 source: string;
 policy_version: string;
 expires_at: Date | null;
}

export class BillingService {
 constructor(readonly pool: pg.Pool, readonly config: AppConfig) {}
 private checkMode() { if (this.config.billingMode === 'disabled') throw new DomainError(503, 'BILLING_NOT_CONFIGURED'); }
 private async requireUser(tx: pg.PoolClient, userId: string) {
  const user=await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' FOR SHARE",[userId]);
  if(!user.rowCount)throw new DomainError(404,'USER_NOT_FOUND');
 }
 // Validate external references once at the billing write boundary. Ledger rows
 // then use the owned records loaded/created in this transaction.
 private async requireReferences(tx: pg.PoolClient,userId:string,input:{taskId?:string|null;reservationId?:string|null;runId?:string|null}) {
  if(input.taskId){
   const task=(await tx.query<{workspace_id:string|null}>(`SELECT t.workspace_id FROM tasks t
     LEFT JOIN workspaces w ON w.id=t.workspace_id AND w.user_id=t.user_id
     WHERE t.id=$1 AND t.user_id=$2 AND (w.id IS NOT NULL OR
       (t.workspace_id IS NULL AND t.kind=$3 AND t.external_reference='funasr:'||t.id::text))
     FOR SHARE OF t`,[input.taskId,userId,funAsrTaskKind])).rows[0];
   if(!task)throw new DomainError(404,'TASK_NOT_FOUND');
   if(task.workspace_id===null && !(await tx.query(`SELECT 1 FROM funasr_jobs j WHERE j.task_id=$1 AND (
     EXISTS (SELECT 1 FROM content_assets a WHERE a.content_asset_id=j.asset_id AND a.user_id=$2 AND a.state='active')
     OR EXISTS (SELECT 1 FROM link_media_parts p JOIN tasks parent ON parent.id=p.link_task_id
       WHERE p.asr_task_id=j.task_id AND p.link_task_id=j.link_task_id AND p.resource_id=j.resource_id
         AND parent.user_id=$2 AND parent.kind=$3 AND parent.cancel_requested_at IS NULL
         AND parent.state NOT IN ('succeeded','failed','cancelled')))`,
     [input.taskId,userId,linkExtractionKind])).rowCount)throw new DomainError(404,'TASK_NOT_FOUND');
  }
  if(input.reservationId){
   const found=await tx.query<{task_id:string|null;run_id:string|null}>('SELECT task_id,run_id FROM credit_reservations WHERE reservation_id=$1 AND user_id=$2 FOR SHARE',[input.reservationId,userId]);
   const reservation=found.rows[0];
   if(!reservation)throw new DomainError(404,'RESERVATION_NOT_FOUND');
   if((input.taskId&&reservation.task_id&&reservation.task_id!==input.taskId)||(input.runId&&reservation.run_id&&reservation.run_id!==input.runId))throw new DomainError(409,'RESERVATION_CONFLICT');
  }
  // Measurements/reservations may precede run_usage. An already recorded run
  // still cannot be claimed by a different account.
  if(input.runId){
   const run=await tx.query<{user_id:string}>('SELECT user_id FROM run_usage WHERE run_id=$1',[input.runId]);
   if(run.rows[0]&&run.rows[0].user_id!==userId)throw new DomainError(409,'RUN_USAGE_CONFLICT');
  }
 }
 private async policy(tx: pg.PoolClient) {
  const r = await tx.query('SELECT policy_version,mode,monthly_credit_limit,currency FROM billing_policies WHERE policy_version=$1', [this.config.billingPolicyVersion]);
  if (!r.rows[0] || (this.config.billingMode === 'live' && r.rows[0].mode !== 'live') || (this.config.billingMode === 'development' && r.rows[0].mode !== 'development')) throw new DomainError(503, 'BILLING_POLICY_UNAVAILABLE');
  return r.rows[0] as {policy_version:string; mode:string; monthly_credit_limit:string; currency:string};
 }
 private async lockMembershipTx(tx: pg.PoolClient, userId: string, policyVersion: string) {
  const inserted = await tx.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source)
    VALUES($1,$2,'free','active',$3,'development_fixture') ON CONFLICT(user_id) DO NOTHING`,
  [randomUUID(), userId, policyVersion]);
  const { rows: [row] } = await tx.query<AccountMembership>(
   'SELECT * FROM account_memberships WHERE user_id=$1 FOR UPDATE', [userId]);
  return { row: row!, inserted: inserted.rowCount === 1 };
 }
 async ensureAccountTx(tx: pg.PoolClient, userId: string) {
  await this.requireUser(tx,userId);
  const policy = await this.policy(tx);
  await this.lockMembershipTx(tx,userId,policy.policy_version);
  const start = monthStart(), end = nextMonth(start), key = `${userId}:${policy.policy_version}:${dateOnly(start)}`;
  // The account row serializes grants. A policy switch must not grant the same month twice.
  const granted=await tx.query("SELECT lot_id FROM credit_lots WHERE user_id=$1 AND lot_kind='monthly' AND period_start=$2 LIMIT 1",[userId,dateOnly(start)]);
  if(!granted.rowCount)await tx.query(`INSERT INTO credit_lots(lot_id,user_id,lot_kind,policy_version,period_start,period_end,expires_at,granted_credits,available_credits,source,grant_key)
   VALUES($1,$2,'monthly',$3,$4,$5,$5::date,$6,$6,'development_fixture',$7) ON CONFLICT(grant_key) DO NOTHING`, [randomUUID(), userId, policy.policy_version, dateOnly(start), dateOnly(end), asBig(policy.monthly_credit_limit), key]);
  await tx.query(`INSERT INTO usage_periods(user_id,period_start,period_end,credit_limit) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,period_start) DO NOTHING`, [userId, dateOnly(start), dateOnly(end), asBig(policy.monthly_credit_limit)]);
  return policy;
 }
 async grantEntitlement(input: GrantInput) {
  this.checkMode();
  return transaction(this.pool, async tx => {
   await this.requireUser(tx,input.userId);
   const policy = await this.policy(tx); const level = input.levelCode ?? 'free'; const status = input.status ?? 'active';
   if ((level === 'pro' || level === 'max') && !input.expiresAt) throw new DomainError(400, 'MEMBERSHIP_EXPIRY_REQUIRED');
   if ((level === 'free' || level === 'pilot_paid') && input.expiresAt) throw new DomainError(400, 'MEMBERSHIP_EXPIRY_INVALID');
   const {row, inserted} = await this.lockMembershipTx(tx,input.userId,policy.policy_version);
   if (!inserted && row.source === input.source && row.policy_version === policy.policy_version) return this.membershipRow(row);
   await tx.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT(user_id) DO UPDATE SET level_code=EXCLUDED.level_code,status=EXCLUDED.status,policy_version=EXCLUDED.policy_version,source=EXCLUDED.source,expires_at=EXCLUDED.expires_at,updated_at=now()`,
    [randomUUID(), input.userId, level, status, policy.policy_version, input.source, input.expiresAt ?? null]);
   if (input.monthlyCredits !== undefined) {
    const start = monthStart(), end = nextMonth(start);
    await tx.query(`INSERT INTO credit_lots(lot_id,user_id,lot_kind,policy_version,period_start,period_end,expires_at,granted_credits,available_credits,source,grant_key)
     VALUES($1,$2,'monthly',$3,$4,$5,$5::date,$6,$6,$7,$8) ON CONFLICT(grant_key) DO NOTHING`, [randomUUID(),input.userId,policy.policy_version,dateOnly(start),dateOnly(end),input.monthlyCredits,input.source,input.grantKey]);
   }
   const r = await tx.query('SELECT * FROM account_memberships WHERE user_id=$1', [input.userId]); return this.membershipRow(r.rows[0]);
  });
 }
 async grantRecorderMembershipTx(tx: pg.PoolClient, userId: string, grantDays: number) {
  this.checkMode();
  await this.requireUser(tx,userId);
  const policy = await this.policy(tx);
  const { row } = await this.lockMembershipTx(tx,userId,policy.policy_version);
  const { rows: [period] } = await tx.query<{ starts_at: Date }>(
   "SELECT date_trunc('milliseconds', clock_timestamp()) AS starts_at");
  const { starts_at } = period!;
  const expires_at = membershipGrantExpiry(starts_at, grantDays);
  if (!expires_at) throw new DomainError(503, 'BILLING_POLICY_UNAVAILABLE');
  const active = row.status === 'active' || row.status === 'grace_period';
  const hasOtherMembership = row.level_code !== 'free' && (
   row.status === 'pending'
   || (active && (row.expires_at === null || row.expires_at > starts_at))
   || (row.status === 'cancelled' && row.expires_at !== null && row.expires_at > starts_at)
  );
  if (hasOtherMembership) throw new DomainError(409,'RECORDER_MEMBERSHIP_CONFLICT');
  const levelCode = 'pro';
  await tx.query(`UPDATE account_memberships SET level_code=$2,status='active',policy_version=$3,
   source=$4,expires_at=$5,updated_at=$6 WHERE user_id=$1`,
  [userId,levelCode,policy.policy_version,recorderMembershipSource,expires_at,starts_at]);
  return {levelCode,startsAt:starts_at,expiresAt:expires_at};
 }
 async grantPermanentCredits(userId: string, credits: bigint, source: string, grantKey: string) {
  if (credits <= 0n) throw new DomainError(400, 'BILLING_AMOUNT_INVALID'); this.checkMode();
  return transaction(this.pool, async tx => { const p = await this.ensureAccountTx(tx,userId);
   const r = await tx.query(`INSERT INTO credit_lots(lot_id,user_id,lot_kind,policy_version,granted_credits,available_credits,source,grant_key)
    VALUES($1,$2,'permanent',$3,$4,$4,$5,$6) ON CONFLICT(grant_key) DO NOTHING RETURNING lot_id`, [randomUUID(),userId,p.policy_version,credits,source,grantKey]);
   if (r.rowCount) await tx.query('INSERT INTO credit_ledger_entries(entry_id,user_id,lot_id,entry_type,credits) VALUES($1,$2,$3,\'grant\',$4)', [randomUUID(),userId,r.rows[0].lot_id,credits]);
   return { granted: r.rowCount === 1, credits: asJson(credits) };
  });
 }
 private membershipRow(row: Record<string, unknown> | AccountMembership) {
  const expiresAt = iso(row.expires_at as Date | string | null);
  const status = (row.status === 'active' || row.status === 'grace_period') && expiresAt && Date.parse(expiresAt) <= Date.now()
   ? 'expired' : String(row.status);
  return {membershipId:String(row.membership_id),levelCode:String(row.level_code),status,expiresAt};
 }
 async membership(scope: Scope) { return this.creditSummary(scope); }
 async creditSummary(scope: Scope) { this.checkMode(); return transaction(this.pool, async tx => {
  await assertScope(tx,scope);
  const p=await this.ensureAccountTx(tx,scope.userId), m=(await tx.query('SELECT * FROM account_memberships WHERE user_id=$1',[scope.userId])).rows[0];
  const start=dateOnly(monthStart()); const monthly=(await tx.query('SELECT * FROM credit_lots WHERE user_id=$1 AND lot_kind=\'monthly\' AND period_start=$2',[scope.userId,start])).rows[0];
  const permanent=(await tx.query("SELECT coalesce(sum(available_credits),0)::text available,coalesce(sum(reserved_credits),0)::text reserved FROM credit_lots WHERE user_id=$1 AND lot_kind='permanent' AND (expires_at IS NULL OR expires_at>now())",[scope.userId])).rows[0];
  const uncovered=(await tx.query('SELECT coalesce(sum(uncovered_credits),0)::text n FROM usage_periods WHERE user_id=$1',[scope.userId])).rows[0].n;
  const monthlyCredit={policyVersion:p.policy_version,quotaCredits:asJson(asBig(p.monthly_credit_limit)),periodStart:dateIso(monthly.period_start),periodEnd:dateIso(monthly.period_end),availableCredits:asJson(asBig(monthly.available_credits)),reservedCredits:asJson(asBig(monthly.reserved_credits)),settledCredits:asJson(asBig(monthly.settled_credits)),expiresAt:iso(monthly.expires_at)};
  const permanentLots=await tx.query("SELECT lot_id,source,granted_credits,available_credits,reserved_credits,created_at,expires_at FROM credit_lots WHERE user_id=$1 AND lot_kind='permanent' ORDER BY created_at DESC",[scope.userId]);
  return {membership:this.membershipRow(m),monthlyCredit,permanentCredit:{availableCredits:asJson(asBig(permanent.available)),reservedCredits:asJson(asBig(permanent.reserved)),lots:permanentLots.rows.map(l=>({lotId:l.lot_id,originKind:l.source==='development_fixture'?'admin_grant':l.source,originalCredits:asJson(asBig(l.granted_credits)),availableCredits:asJson(asBig(l.available_credits)),reservedCredits:asJson(asBig(l.reserved_credits)),createdAt:iso(l.created_at),expiresAt:null})),nextCursor:null},account:{runAdmission:asBig(uncovered)>0n?'blocked_uncovered_credit':'allowed',outstandingUncoveredCredits:asJson(asBig(uncovered))}};
 }); }
 async quotaSummary(scope: Scope) { this.checkMode(); return transaction(this.pool, async tx => {
  await assertScope(tx,scope);
  await this.ensureAccountTx(tx,scope.userId); const b=await tx.query(`SELECT coalesce(sum(granted_credits),0)::text granted,coalesce(sum(settled_credits),0)::text settled,coalesce(sum(reserved_credits),0)::text reserved FROM credit_lots WHERE user_id=$1`,[scope.userId]); const row=b.rows[0];
  const u=await tx.query("SELECT coalesce(sum(uncovered_credits),0)::text uncovered FROM usage_periods WHERE user_id=$1",[scope.userId]);
  return {items:[{quotaType:'credits',limitAmount:asJson(asBig(row.granted)),usedAmount:asJson(asBig(row.settled)),reservedAmount:asJson(asBig(row.reserved)),adjustedAmount:0,remainingAmount:asJson(asBig(row.granted)-asBig(row.settled)-asBig(row.reserved)),uncoveredAmount:asJson(asBig(u.rows[0].uncovered)),periodStart:new Date(monthStart()).toISOString(),periodEnd:new Date(nextMonth(monthStart())).toISOString()}]};
 }); }
 async reserveCredits(input: ReserveInput) { this.checkMode(); return transaction(this.pool,async tx=>this.reserveCreditsTx(tx,input)); }
 async reserveCreditsTx(tx: pg.PoolClient, input: ReserveInput) { if(input.requestedCredits<=0n)throw new DomainError(400,'BILLING_AMOUNT_INVALID');
  const p=await this.ensureAccountTx(tx,input.userId); await this.requireReferences(tx,input.userId,input); const found=await tx.query('SELECT * FROM credit_reservations WHERE user_id=$1 AND reservation_key=$2 FOR UPDATE',[input.userId,input.reservationKey]);
  if(found.rows[0]) { const x=found.rows[0]; if(asBig(x.requested_credits)!==input.requestedCredits||x.task_id!==(input.taskId??null)||x.run_id!==(input.runId??null)) throw new DomainError(409,'RESERVATION_CONFLICT'); return this.reservationDto(x); }
  const uncovered=await tx.query('SELECT coalesce(sum(uncovered_credits),0)::text n FROM usage_periods WHERE user_id=$1',[input.userId]); if(asBig(uncovered.rows[0].n)>0n) throw new DomainError(409,'BILLING_UNCOVERED_CREDIT');
  const lots=await tx.query(`SELECT * FROM credit_lots WHERE user_id=$1 AND available_credits>0 AND (expires_at IS NULL OR expires_at>now()) ORDER BY CASE lot_kind WHEN 'monthly' THEN 0 ELSE 1 END,created_at FOR UPDATE`,[input.userId]);
  let left=input.requestedCredits; const allocations:{lot:Record<string, unknown>;credits:bigint}[]=[]; for(const lot of lots.rows as Record<string, unknown>[]){if(left<=0n)break;const n=asBig(lot.available_credits)<left?asBig(lot.available_credits):left;allocations.push({lot,credits:n});left-=n;}
  if(left>0n) throw new DomainError(409,'INSUFFICIENT_CREDITS');
  const rid=randomUUID(); const ttl=input.ttlMs??3600000; await tx.query(`INSERT INTO credit_reservations(reservation_id,user_id,task_id,run_id,reservation_key,policy_version,requested_credits,reserved_credits,status,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7,'reserved',now()+$8*interval '1 millisecond')`,[rid,input.userId,input.taskId??null,input.runId??null,input.reservationKey,p.policy_version,input.requestedCredits,ttl]);
  for(const a of allocations){await tx.query('UPDATE credit_lots SET available_credits=available_credits-$1,reserved_credits=reserved_credits+$1 WHERE lot_id=$2',[a.credits,a.lot.lot_id]);await tx.query('INSERT INTO credit_reservation_lots(reservation_id,lot_id,credits) VALUES($1,$2,$3)',[rid,a.lot.lot_id,a.credits]);await tx.query("INSERT INTO credit_ledger_entries(entry_id,user_id,reservation_id,lot_id,entry_type,credits) VALUES($1,$2,$3,$4,'reserve',$5)",[randomUUID(),input.userId,rid,a.lot.lot_id,a.credits]);}
  return {reservationId:rid,status:'reserved',reservedCredits:asJson(input.requestedCredits)};
 }
 private reservationDto(r:Record<string, unknown>){return {reservationId:String(r.reservation_id),status:String(r.status),reservedCredits:asJson(asBig(r.reserved_credits))};}
 async reserveTaskRetryTx(tx: pg.PoolClient, input: { userId: string; taskId: string; reservationId: string; reservationKey: string }) {
  this.checkMode();
  const previous = await lockCreditReservationTx(tx, input.reservationId, input);
  if (previous.status !== 'released') throw new DomainError(409, 'RESERVATION_NOT_ACTIVE');
  return this.reserveCreditsTx(tx, {
   userId: input.userId, taskId: input.taskId, reservationKey: input.reservationKey,
   requestedCredits: BigInt(previous.requested_credits),
  });
 }
 async commitReservation(id:string) { return transaction(this.pool,tx=>this.commitReservationTx(tx,id)); }
 async commitReservationTx(tx:pg.PoolClient,id:string) { const r=await tx.query('SELECT * FROM credit_reservations WHERE reservation_id=$1 FOR UPDATE',[id]);if(!r.rows[0])throw new DomainError(404,'RESERVATION_NOT_FOUND');const x=r.rows[0];if(x.status==='committed')return this.reservationDto(x);if(x.status!=='reserved')throw new DomainError(409,'RESERVATION_NOT_ACTIVE');const lots=await tx.query('SELECT * FROM credit_reservation_lots WHERE reservation_id=$1',[id]);for(const l of lots.rows){await tx.query('UPDATE credit_lots SET reserved_credits=reserved_credits-$1,settled_credits=settled_credits+$1 WHERE lot_id=$2',[l.credits,l.lot_id]);await tx.query("INSERT INTO credit_ledger_entries(entry_id,user_id,reservation_id,lot_id,entry_type,credits) VALUES($1,$2,$3,$4,'commit',$5)",[randomUUID(),x.user_id,id,l.lot_id,l.credits]);}await tx.query("UPDATE credit_reservations SET status='committed',updated_at=now() WHERE reservation_id=$1",[id]);await tx.query('UPDATE usage_periods SET settled_credits=settled_credits+$1 WHERE user_id=$2 AND period_start=date_trunc(\'month\',now())::date',[x.reserved_credits,x.user_id]);return {reservationId:id,status:'committed',reservedCredits:asJson(asBig(x.reserved_credits))}; }
 async releaseReservation(id:string) { return transaction(this.pool,tx=>this.releaseReservationTx(tx,id)); }
 async releaseExpiredReservations(limit = 100) {
  const ids = await this.pool.query<{reservation_id:string}>("SELECT reservation_id FROM credit_reservations WHERE status='reserved' AND expires_at<=now() ORDER BY expires_at LIMIT $1", [limit]);
  let released=0; for (const row of ids.rows) { try { const result=await this.releaseReservation(row.reservation_id); if(result.status==='released') released++; } catch (error) { if (!(error instanceof DomainError && error.code==='RESERVATION_NOT_ACTIVE')) throw error; } }
  return {released};
 }
 async releaseReservationTx(tx:pg.PoolClient,id:string) { return this.reservationDto(await releaseCreditReservationTx(tx,id)); }
 async assertCanRun(userId:string,credits:bigint){ if(this.config.billingMode==='disabled')throw new DomainError(503,'BILLING_NOT_CONFIGURED'); if(credits<=0n)throw new DomainError(400,'BILLING_AMOUNT_INVALID'); return transaction(this.pool,async tx=>{await this.ensureAccountTx(tx,userId);const u=await tx.query('SELECT coalesce(sum(uncovered_credits),0)::text n FROM usage_periods WHERE user_id=$1',[userId]);if(asBig(u.rows[0].n)>0n)throw new DomainError(409,'BILLING_UNCOVERED_CREDIT');return true;}); }
 async runUsage(scope:Scope,runId:string){this.checkMode();return transaction(this.pool,async tx=>{await assertScope(tx,scope);const r=await tx.query('SELECT * FROM run_usage WHERE run_id=$1 AND user_id=$2',[runId,scope.userId]);if(!r.rows[0])throw new DomainError(404,'RUN_USAGE_NOT_FOUND');const x=r.rows[0];const ms=await tx.query('SELECT * FROM provider_usage_measurements WHERE run_id=$1 AND user_id=$2 ORDER BY created_at',[runId,scope.userId]);return {runId:x.run_id,policyVersion:x.policy_version,rawInputTokens:asJson(asBig(x.raw_input_tokens)),rawOutputTokens:asJson(asBig(x.raw_output_tokens)),accountedCredits:asJson(asBig(x.accounted_credits)),settlementStatus:x.settlement_status,assistantResultPersisted:x.assistant_result_persisted,measurements:ms.rows.map(m=>({usageKind:m.usage_kind,measurementStatus:m.measurement_status,accountedCredits:asJson(asBig(m.accounted_credits)),rawInputTokens:asJson(asBig(m.raw_input_tokens)),rawOutputTokens:asJson(asBig(m.raw_output_tokens)),mediaQuantity:asJson(asBig(m.media_quantity)),successfulAnalyzedImageCount:0,mediaDurationSeconds:asJson(asBig(m.media_duration_seconds)),providerCost:{amount:((asBig(m.provider_cost_minor??0n))/100n).toString()+'.'+String(asBig(m.provider_cost_minor??0n)%100n).padStart(2,'0'),currency:m.provider_currency??'USD'}}))};}); }
}
