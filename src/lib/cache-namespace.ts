import type { AppConfig } from '../config/config.js';

// The ACK builder uses git archive. Its revision is available even when the
// deployment controller predates the optional Docker build argument.
const archivedRevision = '$Format:%H$';
export function releaseCachePrefix(config: AppConfig) {
  const revision = process.env.HUAHUO_IMAGE_REVISION
    || (/^[0-9a-f]{40}$/.test(archivedRevision) ? archivedRevision : config.telemetry.version);
  return `${config.queuePrefix}:${revision}`;
}
