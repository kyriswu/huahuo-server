import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AliyunAckNodePool, type AckNodePoolSize } from '../../src/integrations/funasr-compute/ack-node-pool.js';

const regionId = 'cn-beijing';
const clusterId = 'c1234567890abcdef';
const nodePoolId = 'np1234567890abcdef';
const path = `/clusters/${clusterId}/nodepools/${nodePoolId}`;
const credentials = async () => ({ accessKeyId: 'fixture-ak', accessKeySecret: 'fixture-secret', securityToken: 'fixture-sts' });
const connection = { regionId, clusterId, nodePoolId, credentials };
const servers: Server[] = [];

type Request = { method?: string; url?: string; headers: IncomingHttpHeaders; body: unknown };

async function mockAck(respond: (req: Request) => {
  status?: number; body?: unknown; xml?: string;
} | Promise<{ status?: number; body?: unknown; xml?: string }>) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = { method: req.method, url: req.url, headers: req.headers,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as unknown : undefined };
    requests.push(request);
    const { status = 200, body, xml } = await respond(request);
    res.writeHead(status, { 'Content-Type': xml ? 'application/xml' : 'application/json' });
    res.end(xml ?? JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('ACK_TEST_LOOPBACK_REQUIRED');
  return { url: new URL(`http://127.0.0.1:${address.port}`), requests };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
});

function pool(desiredSize = 0, totalNodes = 0, state = 'active') {
  return {
    nodepool_info: { nodepool_id: nodePoolId, name: 'nodepool-cpu', region_id: regionId, is_default: false, type: 'ess' },
    auto_scaling: { enable: false },
    scaling_group: { desired_size: desiredSize, instance_charge_type: 'PostPaid', spot_strategy: 'NoSpot' },
    status: { total_nodes: totalNodes, state },
  };
}

describe('ACK CPU node pool control', () => {
  it('selects the official regional VPC hostname when requested', () => {
    const internal = new AliyunAckNodePool({ ...connection, endpointMode: 'vpc' });
    const standard = new AliyunAckNodePool(connection);
    expect(Reflect.get(internal, 'endpoint')).toBe('cs-vpc.cn-beijing.aliyuncs.com');
    expect(Reflect.get(standard, 'endpoint')).toBe('cs.cn-beijing.aliyuncs.com');
  });

  it('signs the official describe and modify requests and only mutates the fixed pool and desired count', async () => {
    let size = 0;
    const { url, requests } = await mockAck(request => {
      if (request.method === 'GET') return { body: pool(size, size) };
      size = request.body && typeof request.body === 'object' && 'scaling_group' in request.body
        && (request.body.scaling_group as { desired_size: number }).desired_size === 1 ? 1 : 0;
      return { body: { task_id: 'T-fixture', nodepool_id: nodePoolId } };
    });
    const loadCredentials = vi.fn(credentials);
    const client = new AliyunAckNodePool({ ...connection, credentials: loadCredentials }, url);

    await expect(client.describe()).resolves.toEqual({ desiredSize: 0, totalNodes: 0, state: 'active', name: 'nodepool-cpu' });
    await client.setDesiredSize(1);
    await client.setDesiredSize(1);
    await client.setDesiredSize(0);

    expect(loadCredentials).toHaveBeenCalledTimes(requests.length);
    for (const request of requests) {
      expect(request.url).toBe(path);
      expect(request.headers['x-acs-version']).toBe('2015-12-15');
      expect(request.headers['x-acs-security-token']).toBe('fixture-sts');
      expect(request.headers.authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=fixture-ak,/);
      expect(request.headers['x-acs-action']).toBe(request.method === 'GET' ? 'DescribeClusterNodePoolDetail' : 'ModifyClusterNodePool');
    }
    expect(requests.filter(request => request.method === 'PUT').map(request => request.body)).toEqual([
      { scaling_group: { desired_size: 1 } }, { scaling_group: { desired_size: 0 } },
    ]);
  });

  it('reads a pending shrink where target capacity reached zero and the current node still exists', async () => {
    const { url, requests } = await mockAck(() => ({ body: pool(0, 1, 'removing') }));
    const client = new AliyunAckNodePool(connection, url);
    await expect(client.describe()).resolves.toEqual({ desiredSize: 0, totalNodes: 1, state: 'removing', name: 'nodepool-cpu' });
    await expect(client.setDesiredSize(1)).rejects.toMatchObject({ code: 'FUNASR_ACK_POOL_BUSY' });
    expect(requests.map(request => request.method)).toEqual(['GET', 'GET']);
  });

  it('allows the configured document pool to reach five nodes without relaxing the default audio cap', async () => {
    const { url, requests } = await mockAck(request => request.method === 'GET'
      ? { body: pool(4, 4) }
      : { body: { nodepool_id: nodePoolId } });
    const document = new AliyunAckNodePool({ ...connection, maxNodes: 5 }, url);
    await expect(document.describe()).resolves.toMatchObject({ desiredSize: 4, totalNodes: 4 });
    await expect(document.setDesiredSize(5)).resolves.toBeUndefined();
    await expect(document.setDesiredSize(6 as AckNodePoolSize)).rejects.toMatchObject({ code: 'FUNASR_ACK_SIZE_INVALID' });
    const audio = new AliyunAckNodePool(connection, url);
    await expect(audio.setDesiredSize(5)).rejects.toMatchObject({ code: 'FUNASR_ACK_SIZE_INVALID' });
    expect(requests.filter(request => request.method === 'PUT').map(request => request.body))
      .toEqual([{ scaling_group: { desired_size: 5 } }]);
  });

  it('lists only members of the fixed pool and removes the exact idle ECS instances in one operation', async () => {
    const nodes = ['i-fixturea', 'i-fixtureb', 'i-fixturec'].map((instance_id, index) => ({
      instance_id, node_name: `cn-beijing.10.0.0.${index + 1}`, nodepool_id: nodePoolId,
      creation_time: '2026-12-21T00:00:00Z', instance_charge_type: index === 0 ? null : 'PostPaid',
      instance_role: 'Worker', is_aliyun_node: true, spot_strategy: 'NoSpot',
    }));
    const { url, requests } = await mockAck(request => {
      if (request.url?.startsWith(`/clusters/${clusterId}/nodes?`))
        return { body: { nodes, page: { total_count: nodes.length, page_number: 1 } } };
      if (request.method === 'GET') return { body: pool(3, 3) };
      return { body: { task_id: 'T-fixture' } };
    });
    const client = new AliyunAckNodePool({ ...connection, maxNodes: 5 }, url);
    await expect(client.listNodes()).resolves.toEqual(nodes.map(node => ({
      instanceId: node.instance_id, nodeName: node.node_name, createdAt: Date.parse(node.creation_time),
    })));
    await client.removeNodes(['i-fixtureb', 'i-fixturec']);
    const list = new URL(requests[0]!.url!, url);
    expect(list.searchParams.get('nodepool_id')).toBe(nodePoolId);
    expect(list.searchParams.get('state')).toBe('all');
    const mutations = requests.filter(request => request.method !== 'GET');
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({ method: 'DELETE', headers: { 'x-acs-action': 'RemoveNodePoolNodes' } });
    const removal = new URL(mutations[0]!.url!, url);
    expect(removal.pathname).toBe(path + '/nodes');
    // The official ACK SDK sends a JSON array in the query parameter, and no DELETE body.
    expect(Object.fromEntries(removal.searchParams)).toEqual({
      instance_ids: JSON.stringify(['i-fixtureb', 'i-fixturec']), release_node: 'true', drain_node: 'true', concurrency: 'true',
    });
    expect(mutations[0]!.body).toBeUndefined();
    // A response for a different pool must never authorize a mutation.
    nodes[1]!.nodepool_id = 'np-otherpool';
    await expect(client.removeNodes(['i-fixtureb'])).rejects.toMatchObject({ code: 'FUNASR_ACK_RESPONSE_INVALID' });
    expect(requests.filter(request => request.method !== 'GET')).toHaveLength(1);
    nodes[1]!.nodepool_id = nodePoolId;
    nodes[1]!.instance_charge_type = 'PrePaid';
    await expect(client.removeNodes(['i-fixtureb'])).rejects.toMatchObject({ code: 'FUNASR_ACK_RESPONSE_INVALID' });
    expect(requests.filter(request => request.method !== 'GET')).toHaveLength(1);
  });

  it.each([200, 202, 204])('accepts an empty successful resize response (HTTP %s)', async status => {
    const { url, requests } = await mockAck(request => request.method === 'GET' ? { body: pool() }
      : { status, body: undefined });
    const client = new AliyunAckNodePool(connection, url);
    await expect(client.setDesiredSize(1)).resolves.toBeUndefined();
    expect(requests.map(request => request.method)).toEqual(['GET', 'PUT']);
  });

  it('accepts the XML task receipt used by the ACK scale API', async () => {
    const { url, requests } = await mockAck(request => request.method === 'GET' ? { body: pool() }
      : { xml: '<task_id>T-fixture</task_id>' });
    const client = new AliyunAckNodePool(connection, url);
    await expect(client.setDesiredSize(1)).resolves.toBeUndefined();
    expect(requests.map(request => request.method)).toEqual(['GET', 'PUT']);
  });

  it('waits for a resize receipt that takes longer than the describe connection timeout', async () => {
    const { url, requests } = await mockAck(async request => {
      if (request.method === 'GET') return { body: pool() };
      await new Promise(resolve => setTimeout(resolve, 2200));
      return { body: { nodepool_id: nodePoolId } };
    });
    const client = new AliyunAckNodePool(connection, url);
    await expect(client.setDesiredSize(1)).resolves.toBeUndefined();
    expect(requests.map(request => request.method)).toEqual(['GET', 'PUT']);
  });

  it.each([
    ['unexpected pool identity', { ...pool(), nodepool_info: { ...pool().nodepool_info, nodepool_id: 'np-different' } }],
    ['unexpected region', { ...pool(), nodepool_info: { ...pool().nodepool_info, region_id: 'cn-shanghai' } }],
    ['default pool', { ...pool(), nodepool_info: { ...pool().nodepool_info, is_default: true } }],
    ['prepaid pool', { ...pool(), scaling_group: { ...pool().scaling_group, instance_charge_type: 'PrePaid' } }],
    ['spot pool', { ...pool(), scaling_group: { ...pool().scaling_group, spot_strategy: 'SpotAsPriceGo' } }],
    ['auto-scaled pool', { ...pool(), auto_scaling: { enable: true } }],
    ['intelligently managed pool', { ...pool(), auto_mode: { enable: true } }],
    ['pool outside the capacity limit', pool(2, 2)],
  ])('refuses to write to an %s', async (_description, body) => {
    const { url, requests } = await mockAck(() => ({ body }));
    const client = new AliyunAckNodePool(connection, url);
    await expect(client.setDesiredSize(1)).rejects.toMatchObject({ code: 'FUNASR_ACK_POOL_INELIGIBLE' });
    expect(requests.map(request => request.method)).toEqual(['GET']);
  });

  it('rejects invalid target sizes and paths before requests leave the process', async () => {
    const { url, requests } = await mockAck(() => ({ body: pool() }));
    const client = new AliyunAckNodePool(connection, url);
    await expect(client.setDesiredSize(2 as AckNodePoolSize)).rejects.toMatchObject({ code: 'FUNASR_ACK_SIZE_INVALID' });
    expect(() => new AliyunAckNodePool({ ...connection, nodePoolId: '../../other' }, url)).toThrow('FUNASR_ACK_TARGET_INVALID');
    expect(() => new AliyunAckNodePool(connection, new URL('http://192.0.2.1:1234'))).toThrow('FUNASR_ACK_TEST_ENDPOINT_INVALID');
    const cancellation = new Error('worker shutting down');
    await expect(client.setDesiredSize(1, AbortSignal.abort(cancellation))).rejects.toBe(cancellation);
    expect(requests).toHaveLength(0);
  });

  it('reports a provider failure without retrying a possibly accepted write or leaking request details', async () => {
    const { url, requests } = await mockAck(request => request.method === 'GET' ? { body: pool() }
      : { status: 503, body: { code: 'ServiceBusy', requestId: 'fixture-request-id', message: 'provider detail' } });
    const client = new AliyunAckNodePool(connection, url);
    await expect(client.setDesiredSize(1)).rejects.toMatchObject({ code: 'FUNASR_ACK_API_FAILED', status: 503,
      providerCode: 'ServiceBusy', requestId: 'fixture-request-id', message: 'FUNASR_ACK_API_FAILED' });
    expect(requests.map(request => request.method)).toEqual(['GET', 'PUT']);
  });
});
