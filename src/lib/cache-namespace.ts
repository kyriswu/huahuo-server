import type { AppConfig } from '../config/config.js';

// The ACK builder uses git archive, which expands the committed revision.
const archivedRevision = '$Format:%H$';
export function releaseCachePrefix(config: AppConfig) {
  const revision = process.env.HUAHUO_IMAGE_REVISION
    || (/^[0-9a-f]{40}$/.test(archivedRevision) ? archivedRevision : config.telemetry.version);
  return `${config.queuePrefix}:${revision}`;
}
