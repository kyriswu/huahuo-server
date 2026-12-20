import { computeLayout } from './layout-core.js';

globalThis.onmessage=({data})=>{
  const {count,ends,seed}=data;
  const result=computeLayout(count,ends,seed,xy=>globalThis.postMessage({xy,initial:true},[xy.buffer]));
  globalThis.postMessage(result,[result.xy.buffer,result.offsets.buffer,result.links.buffer]);
};
