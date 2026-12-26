import type { AiTemplateAgentClient } from '../ai-templates/agent-client.js';
import { DomainError } from '../identity/store.js';
import { isTemplateImageFailure } from '../ai-templates/source-errors.js';
import { OutlineError, type OutlineInput, type OutlineScope, type RecordingOutlineProvider } from './recording-outline.js';

export class AgentOutlineProvider implements RecordingOutlineProvider {
  constructor(private readonly agent: AiTemplateAgentClient) {}

  async generate(runId: string, input: OutlineInput, signal: AbortSignal, scope: OutlineScope) {
    try {
      for await (const event of this.agent.execute({...input,stream:false},scope,scope.authMethod,signal,runId)) {
        if (event.type === 'result') return event.text;
      }
    } catch (error) {
      if (error instanceof DomainError && isTemplateImageFailure(error.code))
        throw new OutlineError(error.code,error.retryable);
      if (error instanceof DomainError && error.code === 'AI_TEMPLATE_AGENT_REJECTED')
        throw new OutlineError('RECORDING_OUTLINE_PROVIDER_REJECTED');
      throw new OutlineError('RECORDING_OUTLINE_OUTCOME_UNKNOWN');
    }
    throw new OutlineError('RECORDING_OUTLINE_OUTCOME_UNKNOWN');
  }
}
