import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { worldArticleSchema } from '../../integrations/search-index/world.js';
import { ensure } from './material.js';

export const maxRemoteRounds = 5;
const strict = {additionalProperties:false};
const id = Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER});
const hash = Type.String({pattern:'^[a-f0-9]{64}$'});
const rounds = Type.Integer({minimum:1,maximum:maxRemoteRounds});
const switching = Type.Optional(Type.Literal(true));
const fetchProgress = Type.Object({remote_rounds:rounds},strict);
const save = Type.Object({
  stage:Type.Literal('save'),head:worldArticleSchema,expected:Type.Union([hash,Type.Null()]),
  hashes:Type.Array(hash),switching,remote_rounds:Type.Optional(rounds),
  metadataFinal:Type.Optional(Type.Boolean()),
},strict);
const index = Type.Object({
  stage:Type.Literal('index'),input:hash,spec:Type.String({minLength:1}),
  previous:Type.Integer({minimum:0}),build:id,first:id,count:id,switching,
},strict);
const cleanup = Type.Object({stage:Type.Literal('cleanup'),previous:id,current:id},strict);

export type SavePlan = Static<typeof save>;
export type IndexPlan = Static<typeof index>;
export type CleanupPlan = Static<typeof cleanup>;
export type Action = 'fetch'|'waiting_asr'|'save'|'index'|'idle'|'reconcile'|'repair'|'blocked'|'revoke';
type Operation = {stage:'fetch'} | {stage:'revoke'; at:Date} | SavePlan |
  {stage:'index'; resume?:IndexPlan} | CleanupPlan;

// The queue carries an ID. Only a compatible pair of ledger action and durable
// intent can authorize a write. A withdrawal supersedes even a corrupt intent.
export function operation(item:{next_action:Action; pending_plan:unknown; revoked_at:Date|null}):Operation {
  const {next_action:action,pending_plan:plan,revoked_at:at}=item;
  const invalid='WORLD_PLAN_INVALID';
  if (action==='revoke') {
    ensure(at,invalid);
    return {stage:'revoke',at};
  }
  ensure(!at,invalid);
  if (action==='fetch' || action==='waiting_asr') {
    ensure(plan===null || Value.Check(fetchProgress,plan),invalid);
    return {stage:'fetch'};
  }
  if ((action==='index' || action==='repair') && plan===null) return {stage:'index'};
  if (Value.Check(save,plan)) {
    ensure(action==='save' || action==='reconcile',invalid);
    return plan;
  }
  if (Value.Check(index,plan)) {
    ensure((action==='index' || action==='reconcile') && plan.previous<plan.build,invalid);
    return {stage:'index',resume:plan};
  }
  ensure(action==='reconcile' && Value.Check(cleanup,plan) && plan.previous<plan.current,invalid);
  return plan;
}
