import { Type, type Static } from '@sinclair/typebox';

export const executionStep = Type.Object({
  stepId: Type.String(),
  kind: Type.Union([Type.Literal('agent'), Type.Literal('reasoning'), Type.Literal('tool')]),
  agentId: Type.Literal('huox'),
  agentName: Type.Literal('HuoX'),
  errorCode: Type.Optional(Type.Literal('CHAT_TOOL_FAILED')),
  sources: Type.Optional(Type.Array(Type.Object({contentAssetId:Type.String({format:'uuid'}), title:Type.String()}))),
  status: Type.Union([Type.Literal('running'), Type.Literal('completed'), Type.Literal('failed'), Type.Literal('unknown')]),
  startedAt: Type.Optional(Type.String()),
  endedAt: Type.Optional(Type.String()),
  agentRunId: Type.Optional(Type.String()),
  agentMessageId: Type.Optional(Type.String()),
  toolName: Type.Optional(Type.String()),
  toolCallId: Type.Optional(Type.String()),
  requestedSkill: Type.Optional(Type.String()),
  resultCount: Type.Optional(Type.Integer({minimum: 0})),
});
export type ExecutionStep = Static<typeof executionStep>;
export type StoredStep = ExecutionStep & {sourceAssetIds?: string[]};
type Frame = {type: string; runId?: unknown; payload?: Record<string, unknown>};

function assetIds(results: unknown[]) {
  const ids = new Set<string>();
  for (const item of results.slice(0, 50)) {
    if (!item || typeof item !== 'object' || !('sourceType' in item) || item.sourceType !== 'content_asset' ||
        !('documentKey' in item) || typeof item.documentKey !== 'string') continue;
    if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(item.documentKey)) ids.add(item.documentKey.toLowerCase());
  }
  return [...ids];
}

function identifier(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/u.test(value) ? value : undefined;
}

// These HuoX skills are public names. Arguments can also contain private workspace paths.
const publicSkills = new Set(['an-opening-design', 'an-content-uplift', 'an-situation-design', 'an-prop-design', 'an-language-style']);
function requestedSkill(tool: string, args: unknown) {
  if (!args || typeof args !== 'object') return;
  const name = tool === 'skill' && 'name' in args ? args.name :
    tool === 'skill_read' && 'skillName' in args ? args.skillName : undefined;
  return typeof name === 'string' && publicSkills.has(name) ? name : undefined;
}

export class ChatExecution {
  private readonly steps = new Map<string, StoredStep>();
  private readonly reasoning = new Map<string, string>();
  private reasoningSequence = 0;
  private runId?: string;

  constructor(private readonly emit: (step: StoredStep) => Promise<void>) {}

  accepts(frame: Frame) {
    if (frame.type === 'start') this.runId ??= identifier(frame.runId);
    return !this.runId || frame.runId === undefined || this.runId === frame.runId;
  }

  private async save(step: StoredStep) {
    await this.emit(step);
    this.steps.set(step.stepId, step);
  }

  async observe({type, payload = {}}: Frame) {
    const now = new Date().toISOString();
    const base = {agentId: 'huox' as const, agentName:'HuoX' as const, agentRunId: this.runId};
    if (type === 'start' && !this.steps.has('agent:huox')) {
      await this.save({...base, stepId: 'agent:huox', kind: 'agent', status: 'running',
        startedAt: now, agentMessageId: identifier(payload.messageId)});
    }
    if (type === 'reasoning-start' || type === 'reasoning-end') {
      const id = identifier(payload.id);
      if (!id) return;
      const active = this.reasoning.get(id);
      if (type === 'reasoning-start' && !active && this.steps.size < 256) {
        const stepId = 'reasoning:' + ++this.reasoningSequence;
        this.reasoning.set(id, stepId);
        await this.save({...base, stepId, kind: 'reasoning', status: 'running', startedAt: now});
      } else if (type === 'reasoning-end' && active) {
        await this.save({...this.steps.get(active)!, status: 'completed', endedAt: now});
        this.reasoning.delete(id);
      }
      return;
    }
    if (type !== 'tool-call' && type !== 'tool-result' && type !== 'tool-error') return;
    const toolCallId = identifier(payload.toolCallId);
    if (!toolCallId || payload.preliminary === true) return;
    const stepId = 'tool:' + toolCallId;
    const previous = this.steps.get(stepId);
    const toolName = previous?.toolName ?? identifier(payload.toolName);
    if (!toolName || (!previous && this.steps.size >= 256) || (previous && (previous.status !== 'running' || type === 'tool-call'))) return;
    const step = previous ?? {...base, stepId, kind: 'tool' as const, toolCallId, toolName,
      requestedSkill: requestedSkill(toolName, payload.args)};
    if (type === 'tool-call') await this.save({...step, status: 'running', startedAt: now});
    else {
      const failed = type === 'tool-error' || payload.isError === true;
      const result = payload.result;
      const isRag = toolName === 'huahuoRagQueryTool' || toolName === 'huahuo-rag-query';
      const counted = toolName === 'onlineSearch' || isRag;
      const results = !failed && counted && result && typeof result === 'object' &&
        'results' in result && Array.isArray(result.results) ? result.results : undefined;
      await this.save({...step, status: failed ? 'failed' : 'completed', endedAt: now,
        ...(failed && {errorCode:'CHAT_TOOL_FAILED'}), ...(results && {resultCount:results.length}),
        ...(results && isRag && {sourceAssetIds:assetIds(results)})});
    }
  }

  async close(completed: boolean) {
    // A missing tool result is still unknown when the parent produced a final answer.
    for (const step of this.steps.values()) {
      if (step.kind !== 'agent' && step.status === 'running') await this.save({...step, status: 'unknown'});
    }
    const agent = this.steps.get('agent:huox');
    if (agent?.status === 'running') await this.save({...agent, status: completed ? 'completed' : 'unknown',
      ...(completed && {endedAt: new Date().toISOString()})});
  }
}
