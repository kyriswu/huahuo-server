import { fromMarkdown } from 'mdast-util-from-markdown';
import MarkdownIt from 'markdown-it';
import { plainText } from '../../lib/link-extraction/index.js';
import { inputImages } from '../../lib/markdown-images.js';

const markdown = new MarkdownIt();
type MarkdownNode = ReturnType<typeof fromMarkdown>['children'][number];

// Copy source ranges so tables, whitespace, escapes and code examples survive unchanged.
// The gallery is stored separately. Generated Markdown cannot add images.
function interpretationMarkdown(source: string): string {
  if (!source.includes('<') && !source.includes('[')) return source;
  const parts: string[] = [];
  let cursor = 0;
  function visit(node: MarkdownNode) {
    if (node.type === 'html' || node.type === 'image' || node.type === 'imageReference'
      || ((node.type === 'link' || node.type === 'definition') && !markdown.validateLink(node.url))) {
      const start = node.position!.start.offset!, end = node.position!.end.offset!;
      parts.push(source.slice(cursor, start), plainText(source.slice(start, end)));
      cursor = end;
    } else if ('children' in node) {
      node.children.forEach(visit);
    }
  }
  fromMarkdown(source).children.forEach(visit);
  parts.push(source.slice(cursor));
  return parts.join('');
}

export function imageNoteMarkdown(texts: readonly string[]): string | undefined {
  const answers = texts.map(interpretationMarkdown);
  const body = answers.join('\n\n');
  // A fenced code block must not extend into the next interpretation.
  if (answers.length > 1 && /```|~~~/u.test(body)) {
    let line = 0;
    const boundaries = answers.slice(0, -1).map(answer => {
      line += (answer.match(/\r\n?|\n/gu)?.length ?? 0) + 2;
      return line;
    });
    for (const token of markdown.parse(body, {})) {
      if (token.type !== 'fence' || !token.map) continue;
      const [start, end] = token.map;
      if (boundaries.some(at => start < at && at < end)) return;
    }
  }
  try { return inputImages(body).length ? undefined : body; }
  catch { return; }
}
