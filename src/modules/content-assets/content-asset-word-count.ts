import MarkdownIt from 'markdown-it';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { kbImages } from '../../lib/kb-images.js';

const markdown = new MarkdownIt({ html: true });
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// The editable body renders each canonical image as a single image. OCR and
// presentation attributes stored inside that node are absent from the displayed text.
export function replaceContentAssetImages(source: string, replacement: string): string {
  let images: ReturnType<typeof kbImages>;
  try {
    images = kbImages(source);
  } catch {
    // A transcription or historical body may contain a malformed literal tag.
    return source;
  }
  if (!images.length) return source;
  const parts: string[] = [];
  let start = 0;
  for (const image of images) {
    parts.push(source.slice(start, image.nodeStart), replacement);
    start = image.nodeEnd;
  }
  parts.push(source.slice(start));
  return parts.join('');
}

export function contentAssetWordCount(source: string): number {
  if (!source) return 0;
  const fragment = parseFragment(markdown.render(replaceContentAssetImages(source,'<img>')));
  const nodes: DefaultTreeAdapterTypes.ChildNode[] = fragment.childNodes.slice().reverse();
  const text: string[] = [];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('value' in node) text.push(node.value);
    else if ('tagName' in node && !['script', 'style', 'template'].includes(node.tagName)) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]!);
    }
  }
  const segments = graphemes.segment(text.join('').replace(/\s+/gu, ''))[Symbol.iterator]();
  let count = 0;
  while (!segments.next().done) count++;
  return count;
}
