export const maxConfigFileMB = 200;
export const configPartBytes = 4 * 1024 * 1024;

export function configFileLimit(field: { maxSizeMB?: number }) {
  return Math.min(field.maxSizeMB ?? maxConfigFileMB, maxConfigFileMB) * 1024 * 1024;
}
