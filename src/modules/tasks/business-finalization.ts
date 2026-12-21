import { publishAssetTaskChange } from '../content-assets/notifications.js';
import { cancelLinkTranscriptionChildrenTx } from '../content-assets/link-task-continuation.js';
import { recordFunAsrTerminalTx } from '../funasr/task-continuation.js';
import { wakeAgentRepliesTx } from '../chat/agent-turn-continuation.js';
import { chatAttachmentKind } from '../chat/model.js';
import { enrollmentKind } from '../voiceprint/model.js';
import { fileDocumentParseKind, funAsrTaskKind, isFunAsrTask, linkExtractionKind, videoPreparationKind } from './model.js';
import { finalizeTaskTx } from './lifecycle.js';
import { finalizeUnsuccessfulTaskTx, type FinalizeUnsuccessfulTask } from './reservations.js';
import { failVideoPreparationTx } from './video-preparation-state.js';

const failureEffects = new Map([
  [linkExtractionKind,cancelLinkTranscriptionChildrenTx],
  [videoPreparationKind,failVideoPreparationTx],
]);
const attachmentKinds = new Set([fileDocumentParseKind,chatAttachmentKind,funAsrTaskKind]);

// Only the existing business entrypoints opt into these effects. Each effect
// uses the same transaction as the transition and reservation release.
export const finalizeBusinessFailureTx:FinalizeUnsuccessfulTask=async(tx,task,outcome)=>{
  const effect=failureEffects.get(task.kind);
  const terminal=task.kind===enrollmentKind&&outcome.state==='failed'?{...outcome,retryable:false}:outcome;
  await finalizeUnsuccessfulTaskTx(tx,task,terminal,effect?()=>effect(tx,task):undefined);
  if(isFunAsrTask(task))await recordFunAsrTerminalTx(tx,task);
  if(attachmentKinds.has(task.kind))await wakeAgentRepliesTx(tx,task);
  await publishAssetTaskChange(tx,task);
};

export const finalizeBusinessSuccessTx:typeof finalizeTaskTx=async(tx,task,outcome,effect)=>{
  await finalizeTaskTx(tx,task,outcome,effect);
  if(isFunAsrTask(task))await recordFunAsrTerminalTx(tx,task);
  if(attachmentKinds.has(task.kind))await wakeAgentRepliesTx(tx,task);
  await publishAssetTaskChange(tx,task);
};
