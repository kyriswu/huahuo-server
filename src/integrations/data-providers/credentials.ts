import type { AppConfig } from '../../config/config.js';
import type { ProviderId } from './catalog.js';

export function configuredProviders(config: Pick<AppConfig,'justOneApiToken'|'tikHubApiToken'|'dataXApiKey'>): ProviderId[] {
  const enabled: ProviderId[] = [];
  if (config.justOneApiToken) enabled.push('justone');
  if (config.tikHubApiToken) enabled.push('tikhub');
  if (config.dataXApiKey?.trim()) enabled.push('dataxapi');
  return enabled;
}
