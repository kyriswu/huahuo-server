import type pg from 'pg';
import { releaseCreditReservationTx } from '../billing/reservations.js';
import type { TaskRow } from './model.js';
import { finalizeTaskTx, type TerminalOutcome } from './lifecycle.js';

export type UnsuccessfulOutcome = Exclude<TerminalOutcome,{state:'succeeded'}>;
export type FinalizeUnsuccessfulTask = (tx:pg.PoolClient,task:TaskRow,outcome:UnsuccessfulOutcome)=>Promise<void>;

/** The reservation belongs to the task and is released atomically with its terminal state. */
export async function finalizeUnsuccessfulTaskTx(
  tx:pg.PoolClient,task:TaskRow,outcome:UnsuccessfulOutcome,beforeRelease?:(tx:pg.PoolClient)=>Promise<void>,
) {
  await finalizeTaskTx(tx,task,outcome,async()=>{
    if(beforeRelease)await beforeRelease(tx);
    if(task.reservation_id)await releaseCreditReservationTx(tx,task.reservation_id,{userId:task.user_id,taskId:task.id});
  });
}
