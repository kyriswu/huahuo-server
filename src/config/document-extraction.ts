import { canonical, digest } from '../lib/crypto.js';

// Fixed bounds for external parsing artifacts, independent of the original file size.
export const DOCUMENT_CANONICAL_MAX_BYTES = 16 * 1024 * 1024;
export const DOCUMENT_ASSET_MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

export type ExtractionParameters = Record<string, unknown>;
export interface EnabledDocumentExtractionConfig {
  enabled: true; mode: 'sync' | 'async'; parameters: ExtractionParameters | null;
  configHash: string; timeoutMs: number; pollMs: number; maxResponseBytes: number;
  expectedPodUid?: string;
}
export interface DocumentApiSettings {
  mode: 'async'; parameters: ExtractionParameters | null;
  timeoutSeconds: number; pollMs: number; maxResponseBytes: number;
}
export const defaultDocumentApi = (): DocumentApiSettings => ({
  mode: 'async', parameters: null, timeoutSeconds: 3120, pollMs: 2000, maxResponseBytes: 64 * 1024 * 1024,
});
// A supplied override replaces the whole configuration, never a shallow/deep merge.
export function assertCompleteExtractionConfig(value: unknown): asserts value is ExtractionParameters {
  const required: Record<string, unknown> = {
    output_format: '', use_cache: false, force_ocr: false,
    ocr: { backend: '', language: [''], paddle_ocr_settings: { model_version: '', model_tier: '', rec_batch_num: 1 } },
    acceleration: { provider: '', device_id: 0 }, extraction_timeout_secs: 1,
    images: { extract_images: true, target_dpi: 1, auto_adjust_dpi: false, max_image_dimension: 1, max_images_per_page: 1,
      inject_placeholders: true, include_page_rasters: false, run_ocr_on_images: true, include_data_base64: false, output_format: { type: '', quality: 1 } },
    ocr_embedded_images: true, use_layout_for_markdown: false, pages: { extract_pages: true },
    native_first: { ocr_fallback: true, min_native_body_chars: 1, min_image_dimension: 1 },
  };
  const fail = (): never => { throw new Error('INVALID_CONFIG:DOCUMENT_EXTRACTION_CONFIG'); };
  function check(actual: unknown, shape: unknown): void {
    if (Array.isArray(shape)) { if (!Array.isArray(actual) || actual.length === 0 || actual.some(v => typeof v !== 'string' || !v)) fail(); return; }
    if (typeof shape === 'object' && shape !== null) {
      if (!actual || typeof actual !== 'object' || Array.isArray(actual)) fail();
      for (const [key, child] of Object.entries(shape)) check((actual as Record<string, unknown>)[key], child);
      return;
    }
    if (typeof actual !== typeof shape || (typeof actual === 'number' && (!Number.isFinite(actual) || actual < 0))) fail();
  }
  check(value, required);
  const config = value as ExtractionParameters, images = config.images as Record<string, unknown>;
  if (config.output_format !== 'markdown' || images.include_data_base64 !== false
    || typeof config.extraction_timeout_secs !== 'number' || config.extraction_timeout_secs < 1 || config.extraction_timeout_secs > 86400) fail();
}
export function createDocumentExtractionConfig(mode:'sync'|'async',parameters:ExtractionParameters|null,pollMs=2000,maxResponseBytes=64*1024*1024,timeoutMs=parameters?Number(parameters.extraction_timeout_secs)*1000+120000:3120000):EnabledDocumentExtractionConfig {
  if(!['sync','async'].includes(mode))throw new Error('INVALID_CONFIG:DOCUMENT_EXTRACTION_MODE');
  if(parameters!==null)assertCompleteExtractionConfig(parameters);
  if(!Number.isSafeInteger(pollMs)||pollMs<100||pollMs>60000||!Number.isSafeInteger(maxResponseBytes)||maxResponseBytes<1024||maxResponseBytes>64*1024*1024||!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>86520000)throw new Error('INVALID_CONFIG:DOCUMENT_EXTRACTION_LIMITS');
  // A null override identifies service defaults, not the service's current model/config contents.
  return {enabled:true,mode,parameters,configHash:digest(canonical(parameters)),timeoutMs,pollMs,maxResponseBytes};
}
