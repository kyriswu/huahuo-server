import { Button, Space } from 'antd';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { KubernetesOverview, KubernetesWorkload } from '../../src/contracts/admin-kubernetes';
import { Icon } from './icons';
import { Pill } from './ui';
import { flowLabels, getServiceSnapshot, scenes, serviceEdges, serviceNodes, workloadStateLabels, type Scene, type ServiceNode, type ServiceSnapshot, type ElasticReports } from './service-topology-data';
import { isActiveEdge, TopologyWires } from './service-topology-wires';
import './service-topology.css';

const icons: Record<string, Parameters<typeof Icon>[0]['name']> = { entry: 'phone', server: 'server', agent: 'chat', scheduler: 'workflow', model: 'brain', data: 'database', worker: 'cpu', compute: 'audio', monitor: 'logs' };
function ServiceCard({ service, snapshot, selected, active, compact, onSelect }: { service: ServiceNode; snapshot: ServiceSnapshot; selected: boolean; active: boolean; compact: boolean; onSelect: () => void }) {
  const [row, column, span = 1] = compact ? service.compact : service.position;
  const style: CSSProperties = { gridRow: row, gridColumn: `${column} / span ${span}` };
  return <button type="button" className={`topology-node topology-${service.kind}`} style={style} data-topology-node={service.id}
    aria-pressed={selected} data-active={active} onClick={onSelect}>
    <span className="topology-node-main"><span className="topology-icon"><Icon name={icons[service.id] ?? 'server'} size={21} /></span>
      <span className="topology-node-text"><strong>{service.name}</strong><small>{service.summary}</small></span></span>
    <span className="topology-node-footer"><span className="topology-state" data-tone={snapshot.tone}><i aria-hidden="true" />{snapshot.label}</span><strong>{snapshot.count}</strong></span>
  </button>;
}
function ServiceDetails({ service, snapshot, onSelect, onPods }: { service: ServiceNode; snapshot: ServiceSnapshot; onSelect: (id: string) => void; onPods: (row: KubernetesWorkload) => void }) {
  return <section className="topology-details" aria-label="服务详情">
    <header><h3>{service.name}</h3><Pill tone={snapshot.tone}>{snapshot.label}</Pill><span className="topology-detail-count">{snapshot.count} 就绪 / 期望{snapshot.nodes !== null && ` · ${snapshot.nodes} 台运行节点`}</span></header>
    <p>{service.description}</p>
    <div className="topology-members">
      {snapshot.workloads.map(row => <div key={row.uid} className="topology-member"><span><strong>{row.name}</strong><small>{snapshot.standby.includes(row.uid) ? `按需待命 · K8s：${workloadStateLabels[row.state]}` : workloadStateLabels[row.state]}{row.reason && ` · ${row.reason}`}</small></span>
        <span>{row.ready} / {row.desired}<Button type="link" size="small" onClick={() => onPods(row)}>查看 Pod</Button></span></div>)}
      {snapshot.missing.map(name => <div key={name} className="topology-member"><span>{name}</span><small>未观测到</small></div>)}
      {service.external?.map(name => <div key={name} className="topology-member"><span>{name}</span><small>独立健康状态待接入</small></div>)}
      {!snapshot.workloads.length && !snapshot.missing.length && !service.external?.length && <p>等待 Kubernetes 状态数据。</p>}
    </div>
    <Space wrap size={4}>{serviceEdges.filter(edge => edge.from === service.id || edge.to === service.id).map(edge => {
      const incoming = edge.to === service.id, other = serviceNodes.find(node => node.id === (incoming ? edge.from : edge.to));
      return other && <Button key={`${edge.from}-${edge.to}`} size="small" type="text" onClick={() => onSelect(other.id)}>{incoming ? '←' : '→'} {other.name}</Button>;
    })}</Space>
  </section>;
}
export function ServiceTopology({ overview, reports, onPods }: { overview?: KubernetesOverview; reports: ElasticReports; onPods: (row: KubernetesWorkload) => void }) {
  const map = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [scene, setScene] = useState<Scene>('all');
  const [selected, setSelected] = useState('server');
  useEffect(() => {
    const element = map.current;
    if (!element) return;
    const resize = () => setCompact(element.clientWidth < 610);
    const observer = new ResizeObserver(resize); observer.observe(element); resize();
    return () => observer.disconnect();
  }, []);
  const activeNodes = new Set(serviceEdges.filter(edge => isActiveEdge(edge, scene)).flatMap(edge => [edge.from, edge.to]));
  const activeScene = scenes.find(item => item.id === scene)!;
  const selectedService = serviceNodes.find(item => item.id === selected) ?? serviceNodes[0]!;
  return <div className="service-topology">
    <div className="topology-heading"><h2>花火服务拓扑</h2><span>运行状态来自当前集群</span></div>
    <div className="topology-scenes" role="group" aria-label="数据流场景"><Space wrap size={6}>{scenes.map(item => <Button key={item.id} type={scene === item.id ? 'primary' : 'default'}
      aria-pressed={scene === item.id} onClick={() => setScene(item.id)}>{item.name}</Button>)}</Space></div>
    <div className="topology-legend">{Object.entries(flowLabels).map(([kind, label]) => <span key={kind} className={`topology-${kind}`}><i />{label}</span>)}</div>
    <div className="topology-map" ref={map} data-compact={compact}>
      <TopologyWires map={map} scene={scene} compact={compact} />
      <div className="topology-grid">{serviceNodes.map(service => <ServiceCard key={service.id} service={service} snapshot={getServiceSnapshot(service, overview, reports)} selected={selected === service.id}
        active={scene === 'all' || activeNodes.has(service.id)} compact={compact} onSelect={() => setSelected(service.id)} />)}</div>
    </div>
    <p className="topology-note">粒子表示数据流向 · 副本数为就绪 / 期望 · 点击服务查看组成、节点数及 Pod</p>
    <p className="topology-route" aria-live="polite">{activeScene.description}</p>
    <ServiceDetails service={selectedService} snapshot={getServiceSnapshot(selectedService, overview, reports)} onSelect={setSelected} onPods={onPods} />
  </div>;
}
