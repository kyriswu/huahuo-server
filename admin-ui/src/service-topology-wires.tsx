import { useEffect, useState, type RefObject } from 'react';
import { serviceEdges, type Scene, type ServiceEdge } from './service-topology-data';

type Point = readonly [number, number];
type Box = { x: number; y: number; right: number; bottom: number; width: number; cx: number; cy: number };
type Wire = { edge: ServiceEdge; path: string; label?: readonly [number, number, 'start' | 'middle']; duration: number };
function relativeBox(element: Element, origin: DOMRect): Box {
  const box = element.getBoundingClientRect();
  return { x: box.x - origin.x, y: box.y - origin.y, right: box.right - origin.x, bottom: box.bottom - origin.y,
    width: box.width, cx: box.x - origin.x + box.width / 2, cy: box.y - origin.y + box.height / 2 };
}
function roundedPath(points: Point[]) {
  let path = `M ${points[0]!.join(' ')}`;
  for (let index = 1; index < points.length - 1; index++) {
    const a = points[index - 1]!, b = points[index]!, c = points[index + 1]!;
    const first = Math.hypot(b[0] - a[0], b[1] - a[1]), second = Math.hypot(c[0] - b[0], c[1] - b[1]);
    if (!first || !second) { path += ` L ${b.join(' ')}`; continue; }
    const radius = Math.min(8, first / 2, second / 2);
    path += ` L ${b[0] + (a[0] - b[0]) * radius / first} ${b[1] + (a[1] - b[1]) * radius / first}`;
    path += ` Q ${b.join(' ')} ${b[0] + (c[0] - b[0]) * radius / second} ${b[1] + (c[1] - b[1]) * radius / second}`;
  }
  return `${path} L ${points.at(-1)!.join(' ')}`;
}
function geometry(edge: ServiceEdge, a: Box, b: Box, compact: boolean): { points: Point[]; label?: Wire['label'] } {
  const gap = 8, below = b.cy > a.cy, sy = below ? a.bottom + gap : a.y - gap, ty = below ? b.y - gap : b.bottom + gap;
  const mid = (sy + ty) / 2;
  if (edge.route === 'horizontal' && Math.abs(a.cy - b.cy) < 14) {
    const right = b.cx > a.cx, sx = right ? a.right + gap : a.x - gap, tx = right ? b.x - gap : b.right + gap;
    return { points: [[sx, a.cy], [tx, b.cy]], label: [(sx + tx) / 2, a.cy - 12, 'middle'] };
  }
  if (edge.route === 'data') {
    if (compact) return { points: [[a.cx, sy], [a.cx, sy + 10], [8, sy + 10], [8, ty - 10], [b.cx, ty - 10], [b.cx, ty]] };
    return { points: [[a.cx, sy], [b.cx, ty]], label: [a.cx + 12, Math.min(ty - 12, sy + (ty - sy) * .7), 'start'] };
  }
  if (edge.route === 'cross') {
    const sx = a.x - gap, tx = b.right + gap, corridor = (a.y + b.bottom) / 2, turn = Math.min(sx - 6, a.x - 18);
    return { points: [[sx, a.cy], [turn, a.cy], [turn, corridor], [tx + 10, corridor], [tx + 10, b.cy], [tx, b.cy]],
      label: compact ? undefined : [(sx + tx) / 2, corridor - 9, 'middle'] };
  }
  if (edge.route === 'vertical' && Math.abs(a.cx - b.cx) < 10) return { points: [[a.cx, sy], [b.cx, ty]], label: [a.cx + 12, mid + 4, 'start'] };
  const sourceX = a.cx + (edge.from === 'server' ? edge.to === 'agent' ? -a.width * .18 : a.width * .18 : edge.to === 'monitor' ? -a.width * .18 : 0);
  return { points: [[sourceX, sy], [sourceX, mid], [b.cx, mid], [b.cx, ty]], label: compact ? undefined : [(sourceX + b.cx) / 2, mid - 10, 'middle'] };
}
export function isActiveEdge(edge: ServiceEdge, scene: Scene) { return scene === 'all' ? !edge.secondary : edge.scenes.includes(scene); }
export function TopologyWires({ map, scene, compact }: { map: RefObject<HTMLDivElement | null>; scene: Scene; compact: boolean }) {
  const [drawing, setDrawing] = useState<{ width: number; height: number; wires: Wire[] }>({ width: 1, height: 1, wires: [] });
  useEffect(() => {
    const root = map.current;
    if (!root) return;
    let frame = 0;
    function measure() {
      if (!root) return;
      const origin = root.getBoundingClientRect();
      const boxes = new Map([...root.querySelectorAll<HTMLElement>('[data-topology-node]')].map(element => [element.dataset.topologyNode, relativeBox(element, origin)]));
      const wires = serviceEdges.flatMap(edge => {
        const a = boxes.get(edge.from), b = boxes.get(edge.to);
        if (!a || !b) return [];
        const { points, label } = geometry(edge, a, b, compact);
        return [{ edge, path: roundedPath(points), label, duration: Math.min(5, Math.max(1.7, Math.hypot(a.cx - b.cx, a.cy - b.cy) / 95)) }];
      });
      const next = { width: origin.width, height: origin.height, wires };
      setDrawing(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    }
    function schedule() { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); }
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    root.querySelectorAll('[data-topology-node]').forEach(node => observer.observe(node));
    measure();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [map, compact]);
  const visible = drawing.wires.filter(({ edge }) => !edge.secondary || isActiveEdge(edge, scene));
  return <svg className="topology-wires" viewBox={`0 0 ${drawing.width} ${drawing.height}`} aria-hidden="true">
    <defs>{(['access', 'intelligence', 'async', 'storage', 'monitor'] as const).map(kind => <marker key={kind} id={`topology-arrow-${kind}`}
      viewBox="0 0 9 9" markerWidth="8" markerHeight="8" refX="7.5" refY="4.5" orient="auto" markerUnits="userSpaceOnUse">
      <path d="M 1 1 L 7.5 4.5 L 1 8" className={`topology-arrow topology-${kind}`} />
    </marker>)}</defs>
    {visible.map(({ edge, path, duration }, index) => {
      const active = isActiveEdge(edge, scene);
      return <g key={`${edge.from}-${edge.to}`} className={`topology-${edge.kind}`}>
        <path d={path} className="topology-wire" data-active={active} strokeDasharray={edge.kind === 'monitor' ? '4 5' : undefined} markerEnd={`url(#topology-arrow-${edge.kind})`} />
        {active && edge.kind !== 'monitor' && <circle r="3.3" className="topology-particle"><animateMotion path={path} dur={`${duration}s`} begin={`${-(index * .7 % 3)}s`} repeatCount="indefinite" /></circle>}
      </g>;
    })}
    {visible.map(({ edge, label }) => {
      if (!label || !isActiveEdge(edge, scene) || compact) return null;
      const [x, y, align] = label, width = edge.label.length * 11 + 9;
      return <g key={`label-${edge.from}-${edge.to}`}><rect x={align === 'middle' ? x - width / 2 : x - 4} y={y - 11} width={width} height={16} rx={4} className="topology-wire-label-bg" />
        <text x={x} y={y} textAnchor={align} className="topology-wire-label">{edge.label}</text></g>;
    })}
  </svg>;
}
