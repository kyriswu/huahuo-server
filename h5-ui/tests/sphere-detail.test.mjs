import { expect, it } from 'vitest';
import { endpointWeight, focusGradient, localTitles, selectionGuide } from '../src/graph/sphere-detail.js';

function point(id, x, y, degree = 3, z = 1) {
  return { id, x, y, degree, view:[0,0,z] };
}

const field = [
  point(0,195,250,20), point(1,195,249), point(2,66,180), point(3,316,230),
  point(4,208,400), point(5,268,70), point(6,303,375), point(7,72,60),
  point(8,180,40,50,-1), point(9,125,300,90), point(10,185,550),
];
const opacity = id => id === 9 ? 0 : 1;

it('keeps a central title, separates labels and uses only real front-facing assets', () => {
  const ids = localTitles(field,390,500,[],opacity);
  expect(ids).toHaveLength(5);
  expect(ids[0]).toBe(0);
  expect(ids.every(i => ![1,8,9,10].includes(i))).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  expect(localTitles(field,390,500,[],opacity)).toEqual(ids);
  expect(localTitles(field,280,500,[],opacity).length).toBeLessThanOrEqual(3);
  expect(localTitles(field.slice(0,2),390,500,[],opacity)).toEqual([0]);
});

it('favours the previous title after a small movement and only names related points in focus', () => {
  const close = [point(1,193,246),point(2,187,240)];
  expect(localTitles(close,390,500,[2],opacity)).toEqual([2]);
  expect(localTitles(field,390,500,[],opacity,new Set([3,8,9,10]))).toEqual([3]);
  expect(localTitles(field,390,500,[],opacity,new Set())).toEqual([]);
});

it('indicates the exit direction at the usable viewport edge and also handles the back hemisphere', () => {
  function guide(x,y,z=1) { return selectionGuide(point(0,x,y,0,z),390,430,220); }
  expect(guide(195,220)).toBeNull();
  expect(guide(540,220)).toMatchObject({x:378,angle:0});
  expect(guide(-80,220).x).toBeCloseTo(12);
  expect(guide(195,480).y).toBeCloseTo(418);
  expect(guide(195,0).y).toBeCloseTo(12);
  expect(guide(195,220,-1).y).toBeCloseTo(12);
  expect(guide(160,220,-.4).x).toBeCloseTo(12);
});

it('draws one continuous stroke with softer middles on long arcs and no bright off-screen end', () => {
  function alpha(span,weight,forward=true) {
    const values = [];
    const ctx = { createLinearGradient(x,y,x1,y1) {
      expect([x,y,x1,y1]).toEqual([0,0,span,0]);
      return {addColorStop(t,color) {
        expect(t).toBeGreaterThanOrEqual(0);
        expect(t).toBeLessThanOrEqual(1);
        if (color.startsWith('rgba')) values.push(Number(color.split(',').at(-1).slice(0,-1)));
      }};
    }};
    focusGradient(ctx,forward ? [0,0,span,0] : [span,0,0,0],forward,.4,weight,1);
    expect(values.every(v => v > 0 && v <= 1)).toBe(true);
    return values;
  }
  const long = alpha(180,1);
  expect(alpha(180,1,false)).toEqual(long);
  expect(Math.min(...long)).toBeLessThan(Math.min(...alpha(40,1)));
  expect(long[0]).toBeGreaterThan(.9);
  expect(long.at(-1)).toBeGreaterThan(.9);
  expect(alpha(450,0).at(-1)).toBeLessThan(.15);
  expect(endpointWeight(point(1,130,100),390,440)).toBe(1);
  expect(endpointWeight(point(1,430,100),390,440)).toBe(0);
  alpha(0,1);
});
