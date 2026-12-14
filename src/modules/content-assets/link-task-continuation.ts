import { linkExtractionKind, type TaskRow } from '../tasks/model.js';

// Link imports admit media in source order and park on their last admitted child.
export const linkChildSettledSql = `t.kind='${linkExtractionKind}' AND t.state='waiting_external' AND (
 SELECT child.state FROM link_media_parts part JOIN tasks child ON child.id=part.asr_task_id
 WHERE part.link_task_id=t.id AND part.asr_task_id IS NOT NULL ORDER BY part.node_index DESC LIMIT 1
) IN ('succeeded','failed','cancelled')`;

export const resumesLinkImport = (task: TaskRow) => task.kind === linkExtractionKind && task.state === 'waiting_external';
