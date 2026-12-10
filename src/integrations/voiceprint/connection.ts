import { MilvusClient, type ClientConfig } from '@zilliz/milvus2-sdk-node';

export const voiceprintMilvusTimeoutMs = 8_000;

export function voiceprintConnection(env: Record<string, string | undefined>): ClientConfig {
  const token = env.ZILLIZ_TOKEN?.trim();
  const addressSetting = env.ZILLIZ_ENDPOINT?.trim();
  if (token || addressSetting) {
    const endpoint = URL.parse(addressSetting ?? '');
    if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password
      || endpoint.pathname !== '/' || endpoint.search || endpoint.hash || !token || !/^[!-~]+$/u.test(token)) {
      throw new Error('INVALID_CONFIG:ZILLIZ_ENDPOINT_OR_TOKEN');
    }
    return { address: endpoint.host, ssl: true, token };
  }
  const address = env.MILVUS_ADDRESS?.trim(), username = env.MILVUS_USERNAME?.trim(), password = env.MILVUS_PASSWORD?.trim();
  const tls = env.MILVUS_TLS?.trim() || 'true';
  if (!address || !username || !password || (tls !== 'true' && tls !== 'false')) {
    throw new Error('INVALID_CONFIG:VOICEPRINT_MILVUS_CONNECTION');
  }
  return { address, username, password, ssl: tls === 'true' };
}

export function voiceprintMilvusClient(connection: ClientConfig, database?: string) {
  return new MilvusClient({ ...connection, database, timeout: voiceprintMilvusTimeoutMs, maxRetries: 0, logLevel: 'silent',
    pool: { min: 1, max: 4, acquireTimeoutMillis: voiceprintMilvusTimeoutMs } });
}
