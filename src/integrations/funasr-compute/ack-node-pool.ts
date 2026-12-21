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

export interface AckPoolMember {
  instanceId: string;
  nodeName: string;
  createdAt: number;
}

export interface AckNodePool {
  describe(signal?: AbortSignal): Promise<AckNodePoolSnapshot>;
  setDesiredSize(size: AckNodePoolSize, signal?: AbortSignal): Promise<void>;
  listNodes?(signal?: AbortSignal): Promise<AckPoolMember[]>;
  removeNodes?(instanceIds: string[], signal?: AbortSignal): Promise<void>;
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

type Action = 'DescribeClusterNodePoolDetail' | 'ModifyClusterNodePool' | 'DescribeClusterNodes' | 'RemoveNodePoolNodes';
const { default: OpenApiClient } = createRequire(import.meta.url)('@alicloud/openapi-core') as typeof import('@alicloud/openapi-core');
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const safe = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value) && value !== 'undefined' ? value : undefined;
const isSize = (value: unknown, maxNodes: number): value is AckNodePoolSize =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= Math.min(maxNodes, 5);
const isInstanceId = (value: unknown): value is string =>
  typeof value === 'string' && /^i-[a-z0-9]{1,64}$/u.test(value);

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

  private async call(action: Action, signal?: AbortSignal, body?: Record<string, unknown>) {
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
    const describe = action === 'DescribeClusterNodePoolDetail' || action === 'DescribeClusterNodes';
    const list = action === 'DescribeClusterNodes';
    const remove = action === 'RemoveNodePoolNodes';
    // Node's HTTP transport does not implicitly frame a body on DELETE.
    const encodedRemoval = remove ? JSON.stringify(body) : undefined;
    let result: Record<string, unknown>;
    try {
      // An in-flight mutation might take effect after a local timeout. Its caller must reconcile before sending another.
      result = await client.callApi(new $OpenApiUtil.Params({
        action, version: '2015-12-15', protocol: this.protocol,
        pathname: list ? `/clusters/${this.connection.clusterId}/nodes` : remove ? this.path + '/nodes' : this.path,
        method: describe ? 'GET' : remove ? 'DELETE' : 'PUT', authType: 'AK', style: 'ROA', reqBodyType: 'json',
        bodyType: describe ? 'json' : 'string',
      }), new $OpenApiUtil.OpenApiRequest(list
        ? { query: { nodepool_id: this.connection.nodePoolId, state: 'all', pageSize: '10', pageNumber: '1' } }
        : describe ? {} : encodedRemoval === undefined ? { body }
          : { body: encodedRemoval, headers: { 'content-length': String(Buffer.byteLength(encodedRemoval)) } }),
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
    const result = await this.call('DescribeClusterNodePoolDetail', signal);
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
    const result = await this.call('ModifyClusterNodePool', signal, { scaling_group: { desired_size: size } });
    if (result.nodepool_id !== undefined && result.nodepool_id !== this.connection.nodePoolId) {
      throw new AckNodePoolError('FUNASR_ACK_RESPONSE_INVALID');
    }
  }

  async listNodes(signal?: AbortSignal): Promise<AckPoolMember[]> {
    const result = await this.call('DescribeClusterNodes', signal);
    const { nodes } = result;
    const max = this.connection.maxNodes ?? 1;
    if (!Array.isArray(nodes) || nodes.length > max || object(result.page).total_count !== nodes.length)
      throw new AckNodePoolError('FUNASR_ACK_RESPONSE_INVALID');
    const members: AckPoolMember[] = [];
    for (const raw of nodes) {
      const row = object(raw);
      const nodeName = safe(row.node_name);
      const createdAt = typeof row.creation_time === 'string' ? Date.parse(row.creation_time) : NaN;
      // ACK may omit per-member billing fields. Mutations still require a
      // freshly validated PostPaid, NoSpot pool in removeNodes/describe.
      if (!isInstanceId(row.instance_id) || !nodeName || !Number.isFinite(createdAt)
        || row.nodepool_id !== this.connection.nodePoolId || (row.instance_charge_type != null && row.instance_charge_type !== 'PostPaid')
        || row.instance_role !== 'Worker' || row.is_aliyun_node !== true
        || (row.spot_strategy != null && row.spot_strategy !== 'NoSpot'))
        throw new AckNodePoolError('FUNASR_ACK_RESPONSE_INVALID');
      members.push({ instanceId: row.instance_id, nodeName, createdAt });
    }
    if (new Set(members.map(member => member.instanceId)).size !== members.length
      || new Set(members.map(member => member.nodeName)).size !== members.length)
      throw new AckNodePoolError('FUNASR_ACK_RESPONSE_INVALID');
    return members;
  }

  async removeNodes(instanceIds: string[], signal?: AbortSignal): Promise<void> {
    if (!instanceIds.length || instanceIds.length > (this.connection.maxNodes ?? 1)
      || !instanceIds.every(isInstanceId) || new Set(instanceIds).size !== instanceIds.length)
      throw new AckNodePoolError('FUNASR_ACK_SIZE_INVALID');
    const pool = await this.describe(signal);
    if (pool.state !== 'active' || pool.desiredSize !== pool.totalNodes) throw new AckNodePoolError('FUNASR_ACK_POOL_BUSY');
    const members = await this.listNodes(signal);
    if (members.length !== pool.totalNodes) throw new AckNodePoolError('FUNASR_ACK_POOL_BUSY');
    const present = instanceIds.filter(id => members.some(member => member.instanceId === id));
    if (!present.length) return;
    await this.call('RemoveNodePoolNodes', signal, {
      instance_ids: present, drain_node: true, release_node: true, concurrency: true,
    });
  }
}
