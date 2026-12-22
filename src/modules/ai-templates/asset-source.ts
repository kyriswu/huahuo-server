import { kbImages, kbImageAttributes } from '../../lib/kb-images.js';
import { inputImages } from '../../lib/markdown-images.js';
import { DomainError } from '../../lib/domain-error.js';
import { MaxSourceChars } from './model.js';

export type SourcePart =
  | { type: 'text'; text: string }
  | { type: 'image'; resourceId: string }
  | { type: 'link-image'; url: string };

export type TemplateSource =
  | { text: string; content?: never }
  | { content: SourcePart[]; text?: never };

export type TemplateInput = TemplateSource & { prompt: string };

/** Build stable model input from the article, preserving every image position.
 * Resource URLs are resolved only when dispatching to the model. */
export function assetTemplateSource(title: string, raw: string, link = false): TemplateSource {
  const parts: SourcePart[] = [];
  try {
    const canonical = kbImages(raw);
    const titles = new Map(canonical.map(image => [image.nodeStart, kbImageAttributes(raw, image).get('title')]));
    const images = link ? inputImages(raw) : canonical.map(image => ({
      ...image, kind: 'kbimage' as const, url: 'asset://' + image.resourceId,
      title: titles.get(image.nodeStart), imageOnlyDefinitions: undefined,
    }));
    const edits = new Map<number, { end: number; image?: (typeof images)[number] }>();
    for (const image of images) {
      edits.set(image.nodeStart, { end: image.nodeEnd, image });
      for (const definition of image.imageOnlyDefinitions ?? []) edits.set(definition.start, { end: definition.end });
    }
    let cursor = 0, text = '';
    for (const [start, { end, image }] of [...edits].sort(([left], [right]) => left - right)) {
      text += raw.slice(cursor, start);
      cursor = end;
      if (!image) continue;
      const caption = [image.alt, image.title ?? titles.get(start)].filter(Boolean).join('。');
      if (caption) text += '\n图片说明：' + caption + '\n';
      if (text) parts.push({ type: 'text', text });
      text = '';
      parts.push(image.kind === 'kbimage'
        ? { type: 'image', resourceId: image.url.slice('asset://'.length) }
        : { type: 'link-image', url: image.url });
    }
    text += raw.slice(cursor);
    if (text) parts.push({ type: 'text', text });
  } catch {
    throw new DomainError(400, 'AI_TEMPLATE_SOURCE_INVALID');
  }
  const text = parts.filter(part => part.type === 'text').map(part => part.text).join('');
  const hasImages = parts.some(part => part.type !== 'text');
  if ((!text.trim() && !hasImages) || text.length > MaxSourceChars || text.includes('\0'))
    throw new DomainError(400, 'AI_TEMPLATE_SOURCE_INVALID');
  const heading = '标题：' + title + '\n\n';
  if (!hasImages) return { text: heading + text };
  if (parts[0]?.type === 'text') parts[0].text = heading + parts[0].text;
  else parts.unshift({ type: 'text', text: heading });
  return { content: parts };
}
