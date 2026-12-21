import type { TemporaryUploadInput } from '../storage/temporary-uploads.js';

// Until the first business claim, an unscoped ZIP may become a private log.
// Do not mint a shareable playback URL that could outlive that claim.
export function isClientLogUpload(upload: TemporaryUploadInput) {
  return !upload.sourceKind && !upload.bindingId && upload.mimeType === 'application/zip' && /\.zip$/iu.test(upload.fileName);
}
