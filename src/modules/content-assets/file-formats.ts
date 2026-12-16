import { DocumentPreparationError } from '../rag/document-preparation.js';

export const CONTENT_ASSET_PART_MAX_CHARS = 500_000;

const documentImportExtensions: readonly string[] = ['docx', 'xlsx', 'pptx', 'pdf', 'md', 'txt'];

function extension(fileName: string): string {
  return /\.([a-z0-9]+)$/iu.exec(fileName)?.[1]?.toLowerCase() ?? '';
}

export function isDocumentImport(fileName: string): boolean {
  return documentImportExtensions.includes(extension(fileName));
}

/** Keep query-time exclusion based on the current original, including previously indexed assets. */
export function documentImportSql(asset: 'a' | 'asset') {
  return `(${asset}.asset_kind='file' AND EXISTS (
    SELECT 1 FROM content_asset_resource_refs ref
    JOIN resources original ON original.resource_id=ref.resource_id AND original.user_id=${asset}.user_id
    WHERE ref.content_asset_id=${asset}.content_asset_id AND ref.usage='original'
      AND lower(substring(original.file_name from '[.]([a-zA-Z0-9]+)$')) IN (${documentImportExtensions.map(ext => "'" + ext + "'").join(',')})
  ))`;
}

export function nativeDocumentOptions(fileName: string) {
  return { ocrEnabled: extension(fileName) === 'pdf' };
}

export function fullDocumentPages(fileName: string, document: {metadata?: unknown}) {
  const format = extension(fileName);
  if (format !== 'pdf' && format !== 'pptx') return;
  const pages = (document.metadata as {pages?: {total_count?: number; returned_count?: number}} | undefined)?.pages;
  if (!pages) return;
  const total = pages.total_count ?? 0;
  if (!Number.isSafeInteger(total) || total < 1 || pages.returned_count !== total) {
    throw new DocumentPreparationError('DOCUMENT_EXTRACTION_INCOMPLETE');
  }
  return total;
}
