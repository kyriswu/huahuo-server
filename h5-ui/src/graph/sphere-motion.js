import { clamp, compose, fromTo, interpolate, lens, matrix, rotate } from './sphere.js';

export const maxFocusScale = 2.64;
const mix = (a,b,t) => a+(b-a)*t;
function smooth(t) {
  const x = clamp(t,0,1);
  return x*x*(3-2*x);
}

// 慢速触摸本身可能只产生十几次更新。只有绘制通道也持续繁忙才需要降画质。
export function isSlowMotionFrame(interval, workload, density) {
  const threshold = density > 1 ? 22 : 35;
  return interval > threshold && interval < 250 && workload > threshold-6;
}

// GPU 首次绘制和后台恢复可能隔几百毫秒才有下一帧。单帧最多推进 50ms，
// 恢复后以不超过正常速度的 1.2 倍逐渐追上，帧率正常时保持原时长。
export function flightProgress(flight,time) {
  flight.started ??= time;
  const dt = Math.max(0,time-(flight.lastFrame ?? time));
  flight.lastFrame = time;
  const wall = Math.max(0,time-flight.started);
  flight.elapsed = Math.min(wall,(flight.elapsed ?? 0)+Math.min(50,dt*1.2));
  return Math.min(1,flight.elapsed/flight.duration);
}

// 只改变相机。所有终点和关闭时返回的视角都相对于当前图谱的真实姿态。
export function entrance(end) {
  const axis = [-.22,1,.015];
  const half = -11*Math.PI/360;
  const factor = Math.sin(half)/Math.hypot(...axis);
  const start = compose([...axis.map(v => v*factor),Math.cos(half)],end.orientation);
  return {
    duration:1400, end,
    at(t) {
      const v = (1-t)**3*(1+1.2*t);
      return {orientation:interpolate(end.orientation,start,v), scale:end.scale*(1+.08*v), weight:0};
    },
  };
}

// 与绘制共用透镜和每个点的径向偏移。只在开始定位时查看一次该资产的邻接表。
export function focusScale(rotation, neighbors, {width,base,center,bottom}) {
  const m = matrix(rotation), point = [];
  let scale = maxFocusScale;
  for (const star of neighbors) {
    const [x,y,z] = rotate(star.normal,m,point);
    if (z <= 0) continue;
    const r = base*star.shell*lens(z);
    const horizontal = (width/2-22)/Math.max(.01,Math.abs(x)*r);
    const vertical = (y<0 ? center-27 : bottom-center-18)/Math.max(.01,Math.abs(y)*r);
    scale = Math.min(scale,horizontal,vertical);
  }
  return Math.max(.6,scale);
}

export function flyTo(start, normal, fit, recenter = false) {
  const p = rotate(normal,matrix(start.orientation));
  const angle = Math.acos(clamp(p[2],-1,1));
  const orientation = compose(fromTo(p,[0,0,1]),start.orientation);
  const end = {orientation,scale:fit(orientation),weight:1};
  const lead = angle>.72 && start.scale>1.46 ? .21 : 0;
  const wide = Math.min(start.scale,1.04+.54*Math.max(0,1-angle));
  const push = angle < .35 ? .05 : .36;
  return {
    duration:650+angle/Math.PI*600+lead*650, end,
    at(t) {
      const progress = clamp((t-lead)/(1-lead),0,1);
      const scale = lead ? mix(start.scale,wide,smooth(t/lead)) : start.scale;
      return {
        orientation:interpolate(start.orientation,orientation,smooth(progress/.81)),
        scale:mix(scale,end.scale,smooth((progress-push)/(1-push))),
        weight:recenter ? 1 : smooth((progress-.56)/.4),
        // 连续选点时让前一轮的暗场渐退，避免整球先突然亮一下。
        fade:start.weight*(1-smooth(t/.21)),
      };
    },
  };
}

export function returnFlight(start, end) {
  return {
    duration:910, end,
    at(t) {
      return {
        orientation:interpolate(start.orientation,end.orientation,smooth((t-.12)/.88)),
        scale:mix(start.scale,end.scale,1-(1-t)**3),
        weight:start.weight*(1-smooth(t/.26)),
      };
    },
  };
}

// 保留原有点密集区域局部放大的短程手势。
export function enlarge(start, normal, scale) {
  const p = rotate(normal,matrix(start.orientation));
  const orientation = compose(fromTo(p,[0,0,1]),start.orientation);
  const end = {orientation,scale,weight:start.weight};
  return {
    duration:360, end,
    at(t) {
      const v = smooth(t);
      return {orientation:interpolate(start.orientation,orientation,v),scale:mix(start.scale,scale,v),weight:start.weight};
    },
  };
}
