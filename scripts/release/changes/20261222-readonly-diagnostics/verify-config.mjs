import assert from 'node:assert/strict';
import { loadConfig } from '../../../../dist/config/config.js';
import { diagnosticSettings } from '../../../../dist/modules/diagnostics/config.js';

if (process.env.SERVICE_ROLE === 'admin') {
  try {
    const config = loadConfig('admin');
    const settings = diagnosticSettings(config);
    if (config.appEnv === 'test') assert.equal(settings?.environment, 'test');
    else assert.equal(settings, undefined);
  } catch {
    throw new Error('DIAGNOSTICS_CONFIG_ASSERTION_FAILED');
  }
}
