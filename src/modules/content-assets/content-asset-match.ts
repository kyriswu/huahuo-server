import MarkdownIt from 'markdown-it';

export const ASSET_SNIPPET_LENGTH = 120;
export const assetMatchSources = ['title', 'tag', 'content', 'fileName'] as const;
type MatchSource = typeof assetMatchSources[number];
export type AssetMatchHit = {source: MatchSource; text: string; position: number} | {documentId: string};

// Project only the final page. Use the same PostgreSQL case folding and character
// positions as the predicate, even when the original body wasn't read for word count.
export function assetMatchProjection(term: string, fileIds?: string) {
  const hit = (source: MatchSource, value: string) =>
    `json_build_object('source','${source}','text',${value},'position',strpos(lower(${value}),${term}))`;
  const context = ASSET_SNIPPET_LENGTH;
  return `coalesce(
    CASE WHEN strpos(lower(page.title),${term}) > 0 THEN ${hit('title', 'page.title')} END,
    (SELECT ${hit('tag', 't.display_name')}
      FROM content_asset_tags membership
      JOIN asset_tags t ON t.tag_id=membership.tag_id AND t.user_id=page.user_id
      WHERE membership.content_asset_id=page.content_asset_id AND strpos(lower(t.display_name),${term}) > 0
      ORDER BY t.normalized_name,t.tag_id LIMIT 1),
    ${fileIds ? `CASE WHEN doc.id=ANY(${fileIds}) THEN json_build_object('documentId',doc.id) END,` : ''}
    (SELECT json_build_object('source','content','text',
        substring(part.content_markdown FROM greatest(1,pos-${context}) FOR ${context * 3}),
        'position',least(pos,${context + 1}))
      FROM (SELECT strpos(lower(part.content_markdown),${term}) AS pos OFFSET 0) body
      WHERE pos > 0),
    (SELECT ${hit('fileName', 'original.file_name')}
      FROM content_asset_resource_refs ref JOIN resources original
        ON original.user_id=page.user_id AND original.resource_id=ref.resource_id AND original.status='ready'
      WHERE ref.content_asset_id=page.content_asset_id AND ref.usage='original'
        AND strpos(lower(original.file_name),${term}) > 0
      ORDER BY ref.ref_order LIMIT 1)
  )`;
}

const markdown = new MarkdownIt({ html: true });

export function plainText(source: string): string {
  const text: string[] = [];
  const collect = (tokens: ReturnType<typeof markdown.parse>) => {
    for (const token of tokens) {
      if (token.children) collect(token.children);
      else if (['text', 'code_inline', 'code_block', 'fence'].includes(token.type)) text.push(token.content);
      if (token.block || token.type === 'softbreak' || token.type === 'hardbreak') text.push(' ');
    }
  };
  collect(markdown.parse(source, {}));
  return text.join('').replace(/\s+/gu, ' ').trim();
}

// Protect exact offsets through Markdown rendering. If the hit was hidden (e.g.
// link syntax) or replacing it changed the markup, display just the matched text.
function contentParts(parts: string[], marker: string): string[] {
  const marked = parts.map((part, i) => i % 2 ? marker + i + marker : part).join('');
  const visible = plainText(marked).split(marker);
  const result = visible.map((part, i) => i % 2 ? parts[Number(part)]! : part);
  return result.length > 1 && result.join('') === plainText(parts.join('')) ? result : ['', parts[1]!, ''];
}

function literalParts({text, position}: {text: string; position: number}, query: string) {
  const chars = [...text], start = position - 1, end = start + [...query].length;
  return [chars.slice(0,start).join(''), chars.slice(start,end).join(''), chars.slice(end).join('')];
}

export function assetListMatch(hit: AssetMatchHit, query: string, marker: string, files: ReadonlyMap<string, string>) {
  const source = 'documentId' in hit ? 'content' : hit.source;
  let parts = 'documentId' in hit ? files.get(hit.documentId)!.split(marker) : literalParts(hit, query);
  if (source === 'content') parts = contentParts(parts, marker);

  // Truncate by Unicode code point. The client indexes the resulting string in UTF-16.
  const before = [...parts[0]!], first = [...parts[1]!];
  // Lowercasing can expand a valid 100-character query beyond the snippet budget.
  if (first.length >= ASSET_SNIPPET_LENGTH) {
    const snippet = first.slice(0, ASSET_SNIPPET_LENGTH).join('');
    return {source, snippet, highlights:[{start:0, end:snippet.length}]};
  }
  const lead = Math.min(12, ASSET_SNIPPET_LENGTH - first.length);
  const trim = before.length > lead && (source === 'content' || [...parts.join('')].length > ASSET_SNIPPET_LENGTH);
  let snippet = trim ? '…' + before.slice(before.length - lead + 1).join('') : parts[0]!;
  const highlights: Array<{start: number; end: number}> = [];
  let remaining = ASSET_SNIPPET_LENGTH - [...snippet].length;
  for (let i = 1; i < parts.length && remaining > 0; i++) {
    const chars = [...parts[i]!];
    const start = snippet.length;
    if (chars.length > remaining) {
      snippet += chars.slice(0, remaining - 1).join('') + '…';
      break;
    }
    snippet += parts[i];
    remaining -= chars.length;
    if (i % 2 && snippet.length > start) {
      const previous = highlights.at(-1);
      if (previous?.end === start) previous.end = snippet.length;
      else highlights.push({start, end: snippet.length});
    }
  }
  return {source, snippet, highlights};
}
