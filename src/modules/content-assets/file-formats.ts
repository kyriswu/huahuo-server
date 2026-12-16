export const CONTENT_ASSET_PART_MAX_CHARS = 500_000;

const parseOnlyDocumentExtensions: readonly string[] = ['pdf', 'docx', 'xlsx', 'pptx', 'md', 'txt'];

export function isParseOnlyDocument(fileName: string): boolean {
  const extension = /\.([a-z]+)$/iu.exec(fileName)?.[1]?.toLowerCase();
  return extension !== undefined && parseOnlyDocumentExtensions.includes(extension);
}
