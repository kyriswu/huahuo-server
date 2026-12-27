import { afterEach, expect, it, vi } from 'vitest';
import { createFlatLabels } from '../../shared-ui/asset-graph/flat-labels.js';

const area = { width: 390, height: 600, fitScale: .09, scale: 1, dt: 170, titlesVisible: true };
const point = (id, sx, sy) => ({ id, sx, sy, alpha: 1, r: 2 });

function graph(count = 100, loaded = true) {
  const ids = Array.from({length:count}, (_, i) => 'id-' + i);
  const metadata = new Map(loaded ? ids.map(id => [id, {title:'资产' + id}]) : []);
  const onLabels = vi.fn(async () => true);
  const drawn = [];
  const ctx = {
    save() {}, restore() {}, strokeText() {},
    measureText: title => ({width:title.length * 12}),
    fillText(title,x,y) { drawn.push({title,x,y,alpha:this.globalAlpha}); },
  };
  return { labels:createFlatLabels(ctx,ids,metadata,onLabels), drawn, metadata, onLabels };
}

afterEach(() => vi.useRealTimers());

it('shows only the active title in a dense overview and keeps the touch target below its dot', () => {
  const {labels,drawn} = graph();
  const dots = [point(0,100,260),point(1,300,310)];
  const overview = {...area,scale:area.fitScale};
  labels.draw(dots,null,overview);
  expect(drawn).toHaveLength(0);
  labels.draw(dots,dots[0],overview);
  expect(drawn).toEqual([{title:'资产id-0',x:100,y:270,alpha:1}]);
  expect(labels.hitNode(100,275)).toBe(dots[0]);
  expect(labels.hitNode(100,260)).toBeNull();
  const ids = labels.titleIds;
  ids().push('other');
  expect(ids()).toEqual(['id-0']);
  labels.draw(dots,dots[0],{...overview,titlesVisible:false});
  expect(labels.hitNode(100,275)).toBeNull();
  expect(ids()).toEqual([]);
});

it('keeps existing labels when a nearby point enters, then fades them as zoom decreases', () => {
  const {labels,drawn} = graph();
  const p = point(1,125,200);
  labels.draw([p],null,area);
  p.sx += 21;
  const dots = [point(0,150,202),p,point(2,200,420)];
  labels.draw(dots,null,area);
  expect(labels.titleIds()).toEqual(['id-1','id-2']);
  expect(drawn[1]).toMatchObject({title:'资产id-1',x:146,y:210,alpha:1});
  const away = {...area,scale:area.fitScale,dt:34};
  expect(labels.draw(dots,null,away)).toBe(true);
  expect(drawn.at(-1).alpha).toBeCloseTo(.8);
  expect(labels.draw(dots,null,{...away,dt:170})).toBe(false);
});

it('only reads one bounded batch for a settled view and cancels queued reads on exit', () => {
  vi.useFakeTimers();
  const {labels,onLabels,metadata,drawn} = graph(50_000,false);
  const dots = Array.from({length:50_000}, (_, i) => point(i,100+(i%8)*180,60+Math.floor(i/8)%20*36));
  const wide = {...area,width:1600,height:900};
  labels.draw(dots,null,wide);
  labels.draw(dots,null,wide);
  expect(onLabels).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  const batch = labels.titleIds();
  expect(batch.length).toBeGreaterThan(1);
  expect(batch.length).toBeLessThanOrEqual(8);
  expect(onLabels).toHaveBeenCalledExactlyOnceWith(batch);
  labels.draw(dots,null,wide);
  vi.advanceTimersByTime(200);
  expect(onLabels).toHaveBeenCalledTimes(1);
  metadata.set(batch[0], {title:'录音卡设计评审的现场记录和行动清单'});
  expect(labels.draw(dots,null,{...wide,dt:34})).toBe(true);
  expect(drawn.at(-1).title).toMatch(/…$/);
  expect(drawn.at(-1).alpha).toBeCloseTo(.2);
  labels.destroy();
  vi.runAllTimers();
  expect(onLabels).toHaveBeenCalledTimes(1);
  expect(labels.titleIds()).toEqual([]);
});

it('leaves room around at most two titles on a small graph and honors the toggle', () => {
  const {labels} = graph(8);
  const dots = [point(0,100,260),point(1,300,310),point(2,190,450)];
  const overview = {...area,scale:area.fitScale};
  labels.draw(dots,null,overview);
  expect(labels.titleIds()).toEqual(['id-0','id-1']);
  labels.draw(dots,dots[2],overview);
  expect(labels.titleIds()).toEqual(['id-2']);
  labels.draw(dots,null,{...area,titlesVisible:false});
  expect(labels.titleIds()).toEqual([]);
});
