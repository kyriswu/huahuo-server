import { fromMarkdown } from 'mdast-util-from-markdown';
import MarkdownIt from 'markdown-it';
import { plainText } from '../../lib/link-extraction/index.js';
import { inputImages } from '../../lib/markdown-images.js';

const markdown = new MarkdownIt();
type MarkdownNode = ReturnType<typeof fromMarkdown>['children'][number];

// Copy source ranges so tables, whitespace, escapes and code examples survive unchanged.
// Only the uploaded photos may introduce image nodes into the note.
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

export function imageNoteMarkdown(photos: readonly string[], texts: readonly string[]): string | undefined {
  if (photos.length !== texts.length) return;
  const content = photos.map((photo, i) => photo + '\n\n' + interpretationMarkdown(texts[i]!)).join('\n\n');
  // A fence or reference definition in one answer can change how the next one parses.
  // Never commit a body that hides, replaces or adds a photo.
  let images;
  try { images = inputImages(content); }
  catch { return; }
  if (images.length !== photos.length || images.some((image, i) =>
    image.kind !== 'kbimage' || content.slice(image.nodeStart, image.nodeEnd) !== photos[i])) return;
  return content;
}
