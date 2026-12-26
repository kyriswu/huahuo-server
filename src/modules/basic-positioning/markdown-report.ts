import { MaxOutputChars } from '../ai-templates/model.js';
import MarkdownIt from 'markdown-it';
import type { Snapshot } from './questionnaire.js';
import type { PositioningResult } from './result.js';

const parser = new MarkdownIt({ html: true });
const headings = ['你的基础资料', '建议的目标受众', '可以持续讲什么', '第一条，可以这样讲'];

// Read top-level headings only. Quotes, examples and fenced code cannot supply missing sections.
function sections(raw: string) {
  const parts = headings.map((): string[] => []);
  let index = -1;
  let heading = false;
  for (const token of parser.parse(raw, {})) {
    if (token.type === 'heading_open' && token.level === 0) {
      index++;
      if (index >= headings.length || token.tag !== 'h2') return null;
      heading = true;
      continue;
    }
    if (index < 0) return null;
    if (token.type !== 'inline') continue;
    const value = (token.children ?? []).map(child => {
      if (child.type === 'softbreak' || child.type === 'hardbreak') return '\n';
      return child.type === 'text' || child.type === 'code_inline' ? child.content : '';
    }).join('').trim();
    if (heading) {
      if (value !== headings[index]) return null;
      heading = false;
    } else if (value) parts[index]!.push(value);
  }
  return parts.every(part => part.length > 0) ? parts : null;
}

function questionnaireFacts(input: Snapshot): PositioningResult['facts'] {
  const facts: PositioningResult['facts'] = {
    industry: null, productsOrServices: [], customerRegions: [], servedAudiences: [],
    intendedAudiences: [], intendedContentDirections: [], strengths: [], interests: [],
    readingHabits: [], workHistory: [], educationMajor: null,
  };
  for (const { questionId, answer, answerId } of input.answers) {
    const field = { value: answer, sourceAnswerIds: [answerId] };
    switch (questionId) {
      case 'customer_region': facts.customerRegions.push(field); break;
      case 'product_service': facts.productsOrServices.push(field); break;
      case 'desired_customer':
      case 'intended_audience': facts.intendedAudiences.push(field); break;
      case 'sustainable_topics':
      case 'content_direction': facts.intendedContentDirections.push(field); break;
      case 'strengths': facts.strengths.push(field); break;
      case 'interests': facts.interests.push(field); break;
      case 'reading': facts.readingHabits.push(field); break;
      case 'work_history': facts.workHistory.push(field); break;
      case 'education_major': facts.educationMajor = field; break;
    }
  }
  return facts;
}

export function parseMarkdownReport(markdown: string, input: Snapshot): PositioningResult | null {
  if (!markdown.trim() || markdown.length > MaxOutputChars || markdown.includes('\0') || /\p{Surrogate}/u.test(markdown)) return null;
  const parts = sections(markdown);
  if (!parts || !input.answers.length) return null;
  // The template gives recommendations for the whole questionnaire, without per-sentence citations.
  const sourceAnswerIds = input.answers.map(item => item.answerId);
  const suggestion = (value: string) => ({ value, sourceAnswerIds });
  const topic = parts[3]!.join('\n');
  // v4 puts the title and opening on separate lines. A colon can belong to the title.
  const split = topic.indexOf('\n');
  const title = topic.slice(0, split).trim();
  const angle = topic.slice(split + 1).trim();
  return {
    markdown,
    facts: questionnaireFacts(input),
    recommendations: {
      targetAudiences: parts[1]!.map(suggestion),
      contentDirections: parts[2]!.map(suggestion),
      // A standalone title remains in the report. Do not invent a shooting angle.
      firstTopic: split > 0 && title && angle ? { title, angle, sourceAnswerIds } : null,
    },
  };
}
