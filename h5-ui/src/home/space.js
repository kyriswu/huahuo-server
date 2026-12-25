import { coverArt } from './cover.js';
// Camera position, sky, star trails and waveform share one world-space axis.
export function createPassage(canvas,sky){
 const c=canvas.getContext('2d',{alpha:false}),{PI,min,max,cos,sin,hypot,abs}=Math;
 const ease=x=>{const a=min(1,max(x,0));return a*a*(3-2*a)};
 const tau=PI*2;
 let w,h,dpr,mobile,base,fallback,seed=53386;
 const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
 function gradient(g,...colors){for(const [i,k] of colors)g.addColorStop(i,k);return g}
 function size(width,height){
  w=width;h=height;dpr=min(globalThis.devicePixelRatio||1,1.8,2650/w);
  mobile=w<=.9*h||(w<=760&&w<h);
  canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);c.setTransform(dpr,0,0,dpr,0,0);
  fallback=gradient(c.createLinearGradient(0,0,0,h),[0,'#387ae9'],[.5,'#7ac8fa'],[1,'#ffeedd']);
  base=gradient(c.createLinearGradient(0,0,w,0),[0,'#d9f2e9'],[.5,'#d7e9ff'],[1,'#ffe6d2'])
 }
 function flood(color,a=1){
  if(a<=0)return;
  c.globalAlpha=a;c.fillStyle=color;c.fillRect(0,0,w,h);c.globalAlpha=1
 }
 function morning(p,x,y){
  const k=1.05+p*.91+ease(p/.72)*.22;
  const ww=max(w,h*.88)*k,hh=h*k;
  const left=(w-ww)*.5+x*.32,top=(h-hh)*.51+y*.31;
  // Only substitute the entry texture. Return to the original backdrop
  // once its sky has moved out of the frame, before the phones settle.
  if(p<.84){
   const image=coverArt.getTexture(w,h,dpr,mobile);
   c.drawImage(image,(w-w*k)*.5+x*.32,top,w*k,hh)
  }
  if(p>.19&&p<.84)flood(base,ease((p-.19)/.44));
  if(p>.62){
   c.globalAlpha=ease((p-.62)/.22);
   if(sky.naturalWidth)c.drawImage(sky,left,top,ww,hh);
   else flood(fallback,c.globalAlpha);
   c.globalAlpha=1;
   flood(gradient(c.createLinearGradient(0,0,0,h),[0,'#485dd343'],[.51,'#6060cd35'],[1,'#ffe6de30']),ease((p-.62)/.22))
  }
  const milky=ease((p-.05)/.97);
  flood(base,.955*milky);
  const glow=gradient(c.createRadialGradient(w*.5,h*.5,1,w*.5,h*.5,max(w*.54,h*.51)),[0,'#ffffff'],[.35,'#ffffffcd'],[1,'#fff9f000']);
  flood(glow,.72*ease((p-.05)/.43)-.44*ease((p-.61)/.39))
 }
 function spark(cx,cy,r){
  c.beginPath();c.moveTo(cx,cy-r);
  c.quadraticCurveTo(cx+r*.1,cy-r*.12,cx+r,cy);c.quadraticCurveTo(cx+r*.1,cy+r*.09,cx,cy+r);
  c.quadraticCurveTo(cx-r*.12,cy+r*.11,cx-r,cy);c.quadraticCurveTo(cx-r*.11,cy-r*.12,cx,cy-r);c.fill()
 }
 // Asymmetric dust and interrupted orbits leave the center open for reading.
 const points=Array.from({length:730},(_,i)=>{
  const a=rand()*tau,r=.45+rand()*.8;
  return {d:.56+22*rand(),u:r*cos(a),v:r*sin(a),s:.86+rand()*3.9,i}
 });
 function stream(p,z,rx,ry,sx,sy,night){
  const flight=sin(p*PI)**2,drive=ease(p/.3);
  const weight=(1-.72*night)*(.29+flight*.71)*(1-ease((p-3.37)/.61))*ease(abs(p-2)/.26);
  if(!weight)return;
  c.save();c.lineCap='round';
  const r=mobile?w*.654:w*.591,b=h*(mobile?.595:.68);
  for(let i=27;i>=0;i--){
   const d=1.25+.802*i-z;
   if(d<.48||d>3.69)continue;
   const factor=(i===0?1:drive*ease((3.69-d)/1.97))*ease((d-.48)/.33);
   const opacity=factor*(i===0?.64:weight*.8);
   if(opacity<.014)continue;
   const aa=r/d,bb=b/d*(i===0?.635:.77+.11*sin(i)),start=.16+1.77*i;
   c.save();
   c.translate(rx+sx/d,ry+sy/d);c.rotate(-.27+.25*sin(1.93*i));
   const ink=gradient(c.createLinearGradient(-aa,0,aa,0),[0,'#ffffff28'],[.28,'#ffffff'],[.56,'#ffffff9e'],[1,'#fffbe1']);
   c.strokeStyle=i===0?coverArt.color.line+'88':ink;
   c.fillStyle=i===0?coverArt.color.dot:'#fff';
   c.globalAlpha=opacity;
   c.lineWidth=min(2.2,(i===0?1.39:1.44)/d);
   if(i%3===1)c.setLineDash([3/d,8/d]);
   const shift=i===0?.23:0;
   for(const t of [start+shift,start+PI-.15]){
    const end=t+(i===0?2.67:2.78);
    c.beginPath();c.ellipse(0,0,aa,bb,0,t,end);c.stroke();
    if(i===0){
     for(const u of [t,end])spark(aa*cos(u),bb*sin(u),6/d)
    }
   }
   c.setLineDash([]);
   for(const a of [start+.86,start+2.36,start+4.65]){
    const x=aa*cos(a),y=bb*sin(a);
    if(a>start+4)spark(x,y,min(15,10/d));else{c.beginPath();c.arc(x,y,3.1/d,0,tau);c.fill()}
   }
   c.restore()
  }
  for(const dot of points){
   const d=dot.d-z;if(d<.32||d>3.72)continue;
   const dx=dot.u*w*.55+sx,dy=dot.v*h*.59+sy,a=rx+dx/d,b=ry+dy/d;
   if(a<0||a>w||b<0||b>h)continue;
   const inner=hypot((a-rx)/w,(b-ry)/h);
   const open=drive+(1-drive)*ease((inner-(mobile?.193:.175))/.145);
   if(!open)continue;
   const opacity=open*ease((3.72-d)/2.24)*ease((d-.32)/.41)*(.67*(1-drive)+weight*drive);
   if(opacity<.012)continue;
   c.globalAlpha=opacity;
   const l=dot.s/d*(mobile?.72:1);
   c.fillStyle=p<.17&&dot.i%3===0?coverArt.color.dot:dot.i%6===2?'#fff3a6':'white';
   if(dot.i%8===0)spark(a,b,l*3.3);
   else if(dot.i%4===0&&flight>.02){
    c.strokeStyle=c.fillStyle;c.lineWidth=min(2,l*.5);
    const dd=d+.13*flight;
    c.beginPath();c.moveTo(a,b);c.lineTo(rx+dx/dd,ry+dy/dd);c.stroke()
   }else{c.beginPath();c.arc(a,b,min(3.2,l*.63),0,tau);c.fill()}
  }
  c.restore()
 }

 // Equal distances along Z for the bars make the wave travel through
 // both openings at either edge of the approaching recorder.
 function soundTunnel(p,z,rx,ry,sx,sy){
  const t=p-1,alpha=ease((t-.11)/.16)*(1-ease((t-.54)/.26));
  if(alpha<=0)return;
  c.save();
  const unit=min(h,w*.87);
  c.lineCap='round';
  for(const side of [-1,1]){
   for(let i=170;i>=0;i--){
    const u=5.62+i*.026,d=u-z;if(d<.34||d>4.2)continue;
    const amp=.014+.15*(.5+.5*cos(u*13-.81))**2;
    const x=rx+(side*w*.49+sx)/d;
    const y=ry+(h*.045*sin(u*3+side)+sy)/d;
    const len=unit*amp*(.42+.58*abs(cos(i*1.73+.4)))/d;
    c.globalAlpha=alpha*ease((4.15-d)/2.6)*ease((d-.34)/.48);
    c.lineWidth=max(1,min(11,w*.0067/d/d));
    c.strokeStyle='#ff9e5d';c.beginPath();c.moveTo(x,y-len);c.lineTo(x,y+len);c.stroke()
   }
  }
  c.restore()
 }
 function spotlight(p,amount){
  const t=ease((p-1.3)/.57),cx=w*(.5-(w<=760?0:.25*t)),r=max(w*.58,h*.67);
  const slate=gradient(c.createRadialGradient(cx,h*.5,0,cx,h*.51,r),[0,'#344251'],[.47,'#1d2936'],[1,'#0e151d']);
  flood(slate,amount);
  const edge=ease((p-1.07)/.17)*(1-ease((p-1.28)/.24));
  if(!edge)return;
  const y=h*.509,l=h*.123;
  flood(gradient(c.createLinearGradient(0,y-l,0,y+l),[0,'#ffae6600'],[.44,'#ffae6626'],[.5,'#ffbf7180'],[.56,'#ffae6626'],[1,'#ffae6600']),edge);
  c.fillStyle='#ffd59f';c.globalAlpha=edge;c.fillRect(0,y-1,w,2);c.globalAlpha=1
 }
 function paint(p,track,px,py){
  const z=4.8*track,t=p%1,q=min(1,p);
  const swing=sin(PI*t)**2,lean=sin(t*PI*2)*swing*(p<1?-1:1);
  const hover=.17+.83*(1-ease(p/.49))+.7*swing*ease(p/.53);
  const x=px*min(w*.047,78)*hover,y=py*min(h*.058,60)*hover;
  const rx=w*.5+w*.049*lean+x*.52,ry=h*.5+h*.033*swing*cos(PI*t)+y*.5;
  const sx=-w*.068*lean+x*1.52,sy=h*.06*swing*sin(PI*(t-.5))+y*1.53;
  const dx=rx-w*.5+sx*.22,dy=ry-h*.5+sy*.22;
  const scale=1/(1+1.98*(1-q)+12*(1-q)**3+1.75*(1-ease((p-.339)/.242)));
  let night=0;
  if(p<1.38)morning(p,x,y);
  if(p>1.03&&p<2.5){
   const dark=ease((p-1.03)/.336);
   night=dark;
   // The light behind the hardware grows from the gap between the phones.
   spotlight(p,dark);soundTunnel(p,z,rx,ry,sx,sy)
  }
  if(p>2){
   const lift=ease((p-2.059)/.409);
   flood('#b9e0d7',lift);night=1-lift;
   const page=ease((p-2.47)/.459);
   if(page)flood('#e6f3ee',page)
  }
  if(p>3)flood('#fff',ease((p-3.14)/.66));
  stream(p,z,rx,ry,sx,sy,night);
  return {w,h,mobile,x,y,rx,ry,z,lean,sx,sy,dx,dy,night,scale,
    ax:p<1?dx+sx*.26*scale:0,ay:p<1?dy+sy*.26*scale:0}
 }
 return {size,paint}
}
