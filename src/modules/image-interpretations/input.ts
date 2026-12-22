export const maxModelImageBytes = 20 * 1024 * 1024;

/** These are the common original-image constraints of the vision endpoints. */
export function modelImageInputError(image: { url: string; mimeType: string; sizeBytes: number }) {
  if (!/^image\/(?:jpeg|png|webp|gif)$/u.test(image.mimeType)) return 'FORMAT_UNSUPPORTED';
  if (!Number.isSafeInteger(image.sizeBytes) || image.sizeBytes < 1 || image.sizeBytes > maxModelImageBytes) return 'TOO_LARGE';
  const url = URL.parse(image.url);
  if (!url || image.url.length > 8192 || url.protocol !== 'https:' || url.username || url.password || url.port
    || url.hostname.includes('-internal.') || !/^[a-z0-9][a-z0-9-]*\.oss-[a-z0-9-]+\.aliyuncs\.com$/u.test(url.hostname))
    return 'PUBLIC_URL_UNAVAILABLE';
}
