import { createRequire } from 'node:module';
import { $OpenApiUtil } from '@alicloud/openapi-core';
import { RetryOptions, RuntimeOptions } from '@darabonba/typescript';

export type AckNodePoolSize = 0 | 1 | 2 | 3 | 4 | 5;
export type AckNodePoolMaxSize = Exclude<AckNodePoolSize, 0>;
export type AckEndpointMode = 'public' | 'vpc';

export interface AckNodePoolSnapshot {
  desiredSize: AckNodePoolSize;
  totalNodes: number;
  state: string;
  name?: string;
}

export interface AckNodePool {
  describe(signal?: AbortSignal): Promise<AckNodePoolSnapshot>;
  setDesiredSize(size: AckNodePoolSize, signal?: AbortSignal): Promise<void>;
}

export interface AckNodePoolConnection {
  regionId: string;
  clusterId: string;
  nodePoolId: string;
  endpointMode?: AckEndpointMode;
  maxNodes?: AckNodePoolMaxSize;
  credentials: () => Promise<{ accessKeyId: string; accessKeySecret: string; securityToken?: string }>;
}

export class AckNodePoolError extends Error {
  constructor(readonly code: string, readonly status?: number, readonly providerCode?: string, readonly requestId?: string) {
    super(code);
    this.name = 'AckNodePoolError';
  }
}

type Action = 'DescribeClusterNodePoolDetail' | 'ModifyClusterNodePool';
const { default: OpenApiClient } = createRequire(import.meta.url)('@alicloud/openapi-core') as typeof import('@alicloud/openapi-core');
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const safe = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value) && value !== 'undefined' ? value : undefined;
const isSize = (value: unknown, maxNodes: number): value is AckNodePoolSize =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= Math.min(maxNodes, 5);

export class AliyunAckNodePool implements AckNodePool {
  private readonly connection: Readonly<AckNodePoolConnection>;
  private readonly path: string;
  private readonly endpoint: string;
  private readonly protocol: 'HTTP' | 'HTTPS';

  constructor(connection: AckNodePoolConnection, loopback?: URL) {
    const { regionId, clusterId, nodePoolId } = connection;
    if (!/^[a-z]{2,8}(?:-[a-z0-9]+)+$/u.test(regionId) || !/^c[a-z0-9]{8,63}$/u.test(clusterId)
      || !/^np[a-z0-9]{8,62}$/u.test(nodePoolId)) {
      throw new AckNodePoolError('FUNASR_ACK_TARGET_INVALID');
    }
    if (connection.maxNodes !== undefined && (!isSize(connection.maxNodes, 5) || connection.maxNodes < 1)) {
      throw new AckNodePoolError('FUNASR_ACK_SIZE_INVALID');
    }
    if (loopback && (loopback.protocol !== 'http:' || loopback.hostname !== '127.0.0.1' || !loopback.port
      || loopback.username || loopback.password || loopback.pathname !== '/' || loopback.search || loopback.hash)) {
      throw new AckNodePoolError('FUNASR_ACK_TEST_ENDPOINT_INVALID');
    }
    this.connection = { ...connection };
    this.path = `/clusters/${clusterId}/nodepools/${nodePoolId}`;
    const service = connection.endpointMode === 'vpc' ? 'cs-vpc' : 'cs';
    this.endpoint = loopback?.host ?? `${service}.${regionId}.aliyuncs.com`;
    this.protocol = loopback ? 'HTTP' : 'HTTPS';
  }

  private async call(action: Action, size: AckNodePoolSize | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const credentials = await this.connection.credentials().catch(() => {
      throw new AckNodePoolError('FUNASR_ACK_CREDENTIALS_UNAVAILABLE');
    });
    signal?.throwIfAborted();
    if (!credentials.accessKeyId?.trim() || !credentials.accessKeySecret?.trim()) {
      throw new AckNodePoolError('FUNASR_ACK_CREDENTIALS_UNAVAILABLE');
    }

    const client = new OpenApiClient(new $OpenApiUtil.Config({
      ...credentials, type: credentials.securityToken ? 'sts' : 'access_key', regionId: this.connection.regionId,
      endpoint: this.endpoint, protocol: this.protocol, retryOptions: new RetryOptions({ retryable: false }),
    }));
    const describe = size === undefined;
    let result: Record<string, unknown>;
    try {
      // An in-flight mutation might take effect after a local timeout. Its caller must reconcile before sending another.
      result = await client.callApi(new $OpenApiUtil.Params({
        action, version: '2015-12-15', protocol: this.protocol, pathname: this.path,
        method: describe ? 'GET' : 'PUT', authType: 'AK', style: 'ROA', reqBodyType: 'json',
        bodyType: describe ? 'json' : 'string',
      }), new $OpenApiUtil.OpenApiRequest(describe ? {} : { body: { scaling_group: { desired_size: size } } }),
      // The SDK applies connectTimeout to the socket while waiting for response headers.
      new RuntimeOptions({ connectTimeout: describe ? 2000 : 15000, readTimeout: describe ? 8000 : 15000,
        autoretry: false, maxAttempts: 1, ignoreSSL: false }));
    } catch (error) {
      const details = object(error);
      throw new AckNodePoolError('FUNASR_ACK_API_FAILED', typeof details.statusCode === 'number' ? details.statusCode : undefined,
        safe(details.code), safe(details.requestId));
    }
    const status = result.statusCode;
    if (typeof status !== 'number' || status < 200 || status >= 300) {
      throw new AckNodePoolError('FUNASR_ACK_API_FAILED', typeof status === 'number' ? status : undefined);
    }
    if (describe) return object(result.body);
    // ACK may acknowledge a resize without JSON. Read the HTTP status first
    // so SDK JSON decoding cannot discard a successful response.
    const receipt = typeof result.body === 'string' ? result.body.trim() : '';
    if (!receipt || /^(?:<\?xml[^?]*\?>\s*)?<task_id>[a-zA-Z0-9_.:-]{1,128}<\/task_id>$/u.test(receipt)) return {};
    try { return object(JSON.parse(receipt)); }
    catch { throw new AckNodePoolError('FUNASR_ACK_RESPONSE_INVALID', status); }
  }

  async describe(signal?: AbortSignal): Promise<AckNodePoolSnapshot> {
    const result = await this.call('DescribeClusterNodePoolDetail', undefined, signal);
    const info = object(result.nodepool_info);
    const scaling = object(result.scaling_group);
    const { enable: autoscaling } = object(result.auto_scaling);
    const { enable: autoMode } = object(result.auto_mode);
    const status = object(result.status);
    const { desired_size: desiredSize, instance_charge_type: chargeType, spot_strategy: spot } = scaling;
    const { total_nodes: totalNodes } = status;
    const state = safe(status.state);
    const maxNodes = this.connection.maxNodes ?? 1;
    if (info.nodepool_id !== this.connection.nodePoolId || info.region_id !== this.connection.regionId
      || (info.is_default ?? false) !== false || info.type !== 'ess' || (autoscaling ?? false) !== false
      || (autoMode ?? false) !== false || chargeType !== 'PostPaid'
      || (spot !== undefined && spot !== 'NoSpot') || !isSize(desiredSize, maxNodes) || !isSize(totalNodes, maxNodes)) {
      throw new AckNodePoolError('FUNASR_ACK_POOL_INELIGIBLE');
    }
    if (!state) throw new AckNodePoolError('FUNASR_ACK_RESPONSE_INVALID');
    const name = safe(info.name);
    return { desiredSize, totalNodes, state, ...(name ? { name } : {}) };
  }

  async setDesiredSize(size: AckNodePoolSize, signal?: AbortSignal): Promise<void> {
    if (!isSize(size, this.connection.maxNodes ?? 1)) throw new AckNodePoolError('FUNASR_ACK_SIZE_INVALID');
    const pool = await this.describe(signal);
    if (pool.desiredSize === size) return;
    if (pool.state !== 'active') throw new AckNodePoolError('FUNASR_ACK_POOL_BUSY');
    const result = await this.call('ModifyClusterNodePool', size, signal);
    if (result.nodepool_id !== undefined && result.nodepool_id !== this.connection.nodePoolId) {
      throw new AckNodePoolError('FUNASR_ACK_RESPONSE_INVALID');
    }
  }
}
