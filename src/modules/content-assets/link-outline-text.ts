import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export interface LinkImageOutlineInput {
  linkImageOutline?: true;
  linkImageText?: string;
  linkImageTextPartIds?: string[];
}

// task_inputs.body is limited to 10,000 characters. Keep small snapshots inline.
const maxTaskInputChars = 10_000;

export async function storeLinkOutlineText(tx: pg.PoolClient, userId: string, snapshot: LinkImageOutlineInput, text: string) {
  const inline = JSON.stringify({ ...snapshot, linkImageText: text });
  if (inline.length <= maxTaskInputChars) return inline;

  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + maxTaskInputChars, text.length);
    // Preserve surrogate pairs across part boundaries.
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
    parts.push(text.slice(start, end));
    start = end;
  }
  const linkImageTextPartIds = parts.map(() => randomUUID());
  await tx.query(`INSERT INTO task_inputs(id,user_id,body)
    SELECT part.id,$2,part.body FROM unnest($1::uuid[],$3::text[]) AS part(id,body)`,
    [linkImageTextPartIds, userId, parts]);
  return JSON.stringify({ ...snapshot, linkImageTextPartIds });
}

export async function readLinkOutlineText(tx: pg.PoolClient, userId: string, snapshot: LinkImageOutlineInput) {
  const ids = snapshot.linkImageTextPartIds;
  if (!ids?.length) return snapshot.linkImageText ?? '';

  const { rows } = await tx.query<{ body: string }>(
    `SELECT input.body FROM unnest($1::uuid[]) WITH ORDINALITY AS part(id,position)
     JOIN task_inputs input ON input.id=part.id AND input.user_id=$2 AND input.workspace_id IS NULL
     ORDER BY part.position`,
    [ids, userId],
  );
  return rows.length === ids.length ? rows.map(row => row.body).join('') : '';
}
