import type pg from 'pg';
import { digest, seal, unseal } from '../../lib/crypto.js';
import type { LinkTarget } from './types.js';

export interface SavedLink {
  itemId: string;
  partId?: string;
  url: string;
  ciphertext: string;
  written: string;
}

// When importing a short URL, its work ID is unknown until validation.
// The trusted asset scope stays stable when the share code later expires.
export function linkKey(target:LinkTarget) {
  if (target.scope==='public' && !target.itemId) throw new Error('LINK_TARGET_MISSING');
  return digest(JSON.stringify([target.platform,target.scope,target.partId ?? '',
    target.scope==='public' ? target.itemId : null]));
}

export class LinkRepository {
  constructor(private readonly pool:pg.Pool, private readonly secret:string) {}

  async read(target:LinkTarget):Promise<SavedLink | undefined> {
    const id=linkKey(target);
    const {rows:[row]}=await this.pool.query<{item_id:string;part_id:string;access_url:string;written:string}>(`
      SELECT platform_item_id AS item_id, part_id, access_url, updated_at::text AS written
      FROM external_links WHERE id=$1 AND platform=$2 AND access_scope=$3`,
    [id,target.platform,target.scope]);
    if (!row) return;
    if ((target.itemId && target.itemId!==row.item_id) || (target.partId && target.partId!==row.part_id)) {
      throw new Error('LINK_ID_MISMATCH');
    }
    const url=unseal<string>(row.access_url,this.secret+':external-links:'+id+':'+row.item_id+':'+row.part_id);
    return {itemId:row.item_id,...(row.part_id && {partId:row.part_id}),url,ciphertext:row.access_url,written:row.written};
  }

  async save(target:LinkTarget,itemId:string,url:string,previous?:SavedLink,discoveredPart?:string) {
    const id=linkKey(target);
    const partId=target.partId ?? previous?.partId ?? discoveredPart ?? '';
    const ciphertext=seal(url,this.secret+':external-links:'+id+':'+itemId+':'+partId);
    const result=previous
      ? await this.pool.query(`
        UPDATE external_links SET access_url=$2, updated_at=clock_timestamp()
        WHERE id=$1 AND platform_item_id=$3 AND access_url=$4 AND updated_at=$5`,
      [id,ciphertext,itemId,previous.ciphertext,previous.written])
      : await this.pool.query(`
        INSERT INTO external_links(id,platform,platform_item_id,part_id,access_scope,access_url)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [id,target.platform,itemId,partId,target.scope,ciphertext]);
    return result.rowCount===1;
  }
}
