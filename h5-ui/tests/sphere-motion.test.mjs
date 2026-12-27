import { expect, it, vi } from 'vitest';
import { identity, matrix, rotate, surface, turn } from '../../shared-ui/asset-graph/sphere.js';
import { entrance, enlarge, flightProgress, flyTo, focusScale, returnFlight, isSlowMotionFrame } from '../../shared-ui/asset-graph/sphere-motion.js';
import { createLights } from '../../shared-ui/asset-graph/sphere-lights.js';

const home = { orientation:identity, scale:1, weight:0 };
const front = [0,0,1];
const facing = (motion, t, point = front) => rotate(point,matrix(motion.at(t).orientation))[2];

it('does not reduce quality for slow finger updates and allows more time at the lowest pixel density', () => {
  expect(isSlowMotionFrame(85,8,2)).toBe(false);
  expect(isSlowMotionFrame(33,27,2)).toBe(true);
  expect(isSlowMotionFrame(33,27,1)).toBe(false);
  expect(isSlowMotionFrame(48,40,1)).toBe(true);
  expect(isSlowMotionFrame(300,300,1)).toBe(false);
});

it('keeps normal timing and bounds both the first step and recovery after a stalled frame', () => {
  const flight = {duration:1000};
  for (let t=0;t<=100;t+=20) expect(flightProgress(flight,100+t)).toBe(t/1000);
  expect(flightProgress(flight,560)).toBe(.15);
  expect(flightProgress(flight,580)).toBe(.174);
  for (let t=600;t<=1280;t+=20) flightProgress(flight,t);
  expect(flightProgress(flight,1300)).toBe(1);
});

it('settles on the existing view after a small tilted turn without changing the home pose', () => {
  const view = { ...home, orientation:turn(identity,-.16,-.28) };
  const motion = entrance(view);
  expect(motion.duration).toBe(1400);
  expect(motion.at(0).scale).toBeCloseTo(1.08);
  expect(motion.at(.5).scale).toBeCloseTo(1.016);
  const dot = motion.at(0).orientation.reduce((sum,x,i)=>sum+x*view.orientation[i],0);
  expect(2*Math.acos(dot)).toBeCloseTo(11*Math.PI/180);
  expect(motion.end).toBe(view);
  expect(motion.at(1).scale).toBe(view.scale);
  motion.at(1).orientation.forEach((v,i)=>expect(v).toBeCloseTo(view.orientation[i],10));
});

it('turns the antipode forward before the close-up and eases out of the previous dimming', () => {
  const back = [0,0,-1];
  const motion = flyTo({...home,scale:3,weight:1},back,()=>2);
  expect(motion.duration).toBeCloseTo(1250+.21*650);
  expect(motion.at(0).fade).toBe(1);
  expect(motion.at(.21).fade).toBe(0);
  expect(motion.at(.21).scale).toBeCloseTo(1.04);
  expect(facing(motion,.21,back)).toBeCloseTo(-1);
  expect(facing(motion,.21+.79*.405,back)).toBeCloseTo(0);
  expect(motion.at(.21+.79*.56).weight).toBeCloseTo(0);
  expect(facing(motion,.21+.79*.81,back)).toBeCloseTo(1);
  expect(motion.at(1).scale).toBe(2);
  expect(motion.at(1).weight).toBe(1);
});

it('starts pushing early for a near target, and keeps the user zoom when recentering', () => {
  const motion = flyTo(home,front,()=>2.64);
  expect(motion.duration).toBe(650);
  expect(motion.at(.2).scale).toBeGreaterThan(1);
  const target = {...home,scale:4,weight:1};
  const recenter = flyTo(target,front,()=>target.scale,true);
  expect(recenter.at(.5).weight).toBe(1);
  expect(recenter.end).toEqual(target);
});

it('quickly enlarges a dense region while preserving the selected weight and smooth endpoints', () => {
  const start = {...home,weight:1};
  const motion = enlarge(start,[.6,0,.8],3.5);
  expect(motion.duration).toBe(360);
  expect(motion.at(0)).toEqual(start);
  expect(motion.at(.5).scale).toBe(2.25);
  expect(motion.at(1).weight).toBe(1);
  expect(motion.end.scale).toBe(3.5);
  expect(facing(motion,1,[.6,0,.8])).toBeCloseTo(1);
});

it('fits the same projected shell as drawing and allows for the toolbar, sides and detail card', () => {
  const box = {width:390,base:180,center:250,bottom:430};
  const star = (x,y) => ({normal:surface(x,y),shell:.95});
  const fit = (...points) => focusScale(identity,points,box);
  expect(fit({normal:[.8,0,-.6],shell:1})).toBe(2.64);
  expect(fit(star(.7,0))).toBeCloseTo((195-22)/(180*.7*.95));
  expect(fit(star(0,-.8))).toBeCloseTo((250-27)/(180*.8*.95));
  expect(fit(star(.7,0),star(0,.8))).toBeCloseTo((430-250-18)/(180*.8*.95));
});

it('removes selection emphasis before finishing the return to the saved pose', () => {
  const before = {...home,orientation:turn(identity,.8,-.4),scale:1.3};
  const motion = returnFlight({...home,scale:2.5,weight:1},before);
  expect(motion.duration).toBe(910);
  expect(motion.at(.26).weight).toBe(0);
  expect(motion.at(.26).scale).toBeGreaterThan(before.scale);
  expect(motion.end).toBe(before);
  expect(motion.at(1).scale).toBeCloseTo(before.scale);
  expect(facing(motion,1)).toBeCloseTo(rotate(front,matrix(before.orientation))[2]);
});

it('breathes at existing warm and ordinary points, then only at the selected point until paused', () => {
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    const peaks = new Map(), samples = [];
    const ctx = {
      createRadialGradient:()=>({addColorStop(){}}),fillRect(){},clearRect(){},setTransform(){},
      beginPath(){},moveTo(){},lineTo:vi.fn(),stroke(){},
      drawImage(_,x,y,w) {
        const center = x+w/2;
        peaks.set(center,Math.max(peaks.get(center)??0,this.globalAlpha));
        samples.push({center,radius:w/2,alpha:this.globalAlpha});
      },
    };
    const layer = {style:{},setAttribute(){},getContext:()=>ctx,remove:vi.fn()};
    const lights = createLights({ownerDocument:{createElement:()=>layer},after(){}},3000,0,1);
    const star = (id,x,px) => ({id,x,y:100,view:[px,0,.6],px,py:0});
    const points = [star(0,40,-.8),star(41,360,.8),{...star(82,140,-.3),hub:true},star(1,200,.34)];
    const neighbors = vi.fn(()=>[star(10,50,-.75),points[2]]);
    lights.resume(points,neighbors,400,500,2);
    vi.advanceTimersByTime(13000);
    expect(neighbors).toHaveBeenCalledTimes(2);
    expect(peaks.get(40)).toBeCloseTo(.50*1.6,3);
    expect(peaks.get(360)).toBeLessThan(peaks.get(40));
    expect(ctx.lineTo).toHaveBeenCalledWith(50,100);
    expect(peaks.get(50)).toBeCloseTo(.26*1.6,3);
    expect(peaks.get(140)).toBeCloseTo(.28*1.6,3);
    expect(samples[0].center).toBe(200);
    expect(peaks.get(200)).toBeCloseTo(.28*1.6,3);
    expect(points[3].hub).toBeUndefined();
    expect(samples.filter(s=>s.center===140).every(s=>s.radius>=13 && s.radius<=30)).toBe(true);
    samples.length = 0;
    lights.resume(points,neighbors,400,500,2,points[1]);
    vi.advanceTimersByTime(1824);
    expect(samples.at(-1).alpha).toBeCloseTo(.43,3);
    expect(samples.at(-1).radius).toBeCloseTo(50,1);
    vi.advanceTimersByTime(1776);
    expect(samples.at(-1).alpha).toBeCloseTo(0,3);
    expect(samples.every(s=>s.center===360)).toBe(true);
    expect(neighbors).toHaveBeenCalledTimes(2);
    lights.pause();
    peaks.clear();
    vi.advanceTimersByTime(1000);
    expect(peaks.size).toBe(0);
    lights.destroy();
    expect(layer.remove).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
