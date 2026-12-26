const { document, location, Path2D, URLSearchParams } = globalThis;
// The cover is a single cached background texture. The camera, interactive
// foreground and objects beyond the glass use the original projection.
export const coverArt=(()=>{
 const {PI,sin,cos,min,max,pow}=Math;
 const root=document.documentElement;
 const layer=document.createElement('canvas'),ctx=layer.getContext('2d',{alpha:false});
 let stamp='',w,h,mobile,unit,seed;
 const themes={
  glow:  {base:'#fff5e9',line:'#ef926a',dot:'#f9954e'},
  paper: {base:'#fffdf5',line:'#627cbd',dot:'#3456bb'},
  sound: {base:'#16161b',line:'#ffc4a0',dot:'#ffba74'},
  ink:   {base:'#f74136',line:'#ffe1ae',dot:'#fff9e3'}
 };
 function choose(key){
  if(!Object.hasOwn(themes,key))key='glow';
  root.dataset.cover=key;
  document.querySelector('meta[name="theme-color"]').content=themes[key].base;
  document.querySelectorAll('[data-look]').forEach(b=>b.setAttribute('aria-pressed',String(key===b.dataset.look)));
 }
 choose(new URLSearchParams(location.search).get('cover')||root.dataset.cover);
 function random(){return (seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296}
 function stops(g,colors){
  colors.forEach((v,i)=>Array.isArray(v)?g.addColorStop(...v):g.addColorStop(i/(colors.length-1),v));
  return g
 }
 function linear(x,y,X,Y,...colors){return stops(ctx.createLinearGradient(x*w,y*h,X*w,Y*h),colors)}
 function fill(color){ctx.fillStyle=color;ctx.fillRect(0,0,w,h)}
 function spot(x,y,a,b,...colors){
  ctx.save();ctx.translate(x*w,y*h);ctx.scale(a*w,b*h);
  ctx.fillStyle=stops(ctx.createRadialGradient(0,0,0,0,0,1),colors);
  ctx.fillRect(-1,-1,2,2);ctx.restore()
 }
 function grain(power){
  const tile=document.createElement('canvas');tile.width=tile.height=231;
  const brush=tile.getContext('2d'),img=brush.createImageData(tile.width,tile.height);
  for(let i=0;i<img.data.length;i+=4){
   const l=random()>.5?255:0;
   img.data[i]=img.data[i+1]=img.data[i+2]=l;img.data[i+3]=random()*power
  }
  brush.putImageData(img,0,0);fill(ctx.createPattern(tile,'repeat'))
 }
 function curve(path,ink,width){
  ctx.strokeStyle=ink;ctx.lineWidth=width;ctx.stroke(path)
 }
 // Clear sheets with a narrow reflected edge, against warm milk glass.
 function glow(){
  fill(linear(0,0,.08,1,'#fffaf7','#fff9ee','#ffe8dc'));
  spot(.06,.14,.46,.69,'#ffe9b8','#ffead26a','#fff7e800');
  spot(.95,.31,.39,.64,'#ffcfc2','#ffddd173','#ffdddb00');
  spot(.14,.99,.47,.55,'#ff9062','#ffb87d9e','#ffb29500');
  spot(.94,.91,.49,.58,'#ff7953','#ffab8388','#ffab9400');
  spot(.51,.47,.47,.58,'#fffef9','#fffdf7e0','#fffcf000');
  function silk(path,paint,edge,shine){
   const q=new Path2D(path);
   ctx.save();ctx.scale(w/1600,h/1000);
   ctx.fillStyle=paint;ctx.fill(q);
   curve(q,edge,1.35);
   ctx.clip(q);
   curve(q,shine,23);curve(q,'#ffffff37',8);
   ctx.restore()
  }
  silk('M-45 18C264 270 90 672 615 875S1451 798 1650 582V1050H-45Z',
    linear(.08,.51,.49,.88,'#fffefab0','#fffefa08','#ffffff9e','#fff2c019'),'#ffffffa1','#ffffff21');
  silk('M-40 630C330 1045 676 950 1043 813S1395 539 1640 328V1050H-40Z',
    linear(.78,.57,.97,.99,'#ffdbce10','#fffafea0','#ffc5946b','#ffdf9899'),'#fffdfbad','#fff1c426');
  silk('M-50 306C236 687 219 758 568 833S1338 825 1660 1020V1070H-50Z',
    linear(.22,.69,.17,1.01,'#ff7e4305','#ff754233','#ff98597a','#fff3cfba'),'#fff4e998','#ffd2bd2f');
  silk('M-30 960C512 782 746 1138 1151 833S1518 370 1640 340V1050H-30Z',
    linear(.59,.99,.97,.69,'#ffdc9912','#fffaca7a','#ff804f50','#fffaff92'),'#ffffffaa','#ffffff2e');
  spot(.48,.865,.34,.34,'#fff9eebf','#fff9ec00');
  grain(6)
 }
 // A pencil grid under the photographs, with small ink marks in the margins.
 function paper(){
  fill('#fffdf5');
  spot(.1,.8,.56,.67,'#fff2d4','#fff4df00');
  spot(1,.08,.5,.58,'#fff4d4','#fff9ef00');
  const grid=unit*(mobile?.064:.026);
  const lines=new Path2D();
  for(let x=w/2%grid;x<w;x+=grid){lines.moveTo(x,0);lines.lineTo(x,h)}
  for(let y=h/2%grid;y<h;y+=grid){lines.moveTo(0,y);lines.lineTo(w,y)}
  curve(lines,'#5e86bb29',max(.64,unit/1800));
  spot(.5,.5,mobile?.54:.36,.34,'#fffef5ce','#fffefa12');
  ctx.lineCap=ctx.lineJoin='round';
  const cobalt='#2c52b8',red='#ff583a';
  function sketch(x,y,size,rotation,d,color,weight){
   ctx.save();ctx.translate(w*x,h*y);ctx.rotate(rotation);
   const s=size*unit/100;ctx.scale(s,s);
   curve(new Path2D(d),color,weight);
   ctx.restore()
  }
  const star='M47 4Q59 59 98 48Q53 59 58 98Q45 57 4 62Q55 47 47 4Z';
  const arrow='M5 5C36 0 90 7 79 26C63 48 28 21 61 21Q100 20 116 70M88 54L118 72L120 45';
  const lines3='M3 50Q20 46 44 47 M27 8L56 30 M71 0L77 25';
  const loop='M-1 19C10 0 41 5 39 19S10 27 18 13C27 -5 59 10 71 33Q83 57 99 15';
  if(!mobile){
   sketch(.247,.198,.043,.14,star,red,6.4);
   sketch(.156,.503,.068,.12,arrow,cobalt,3.1);
   sketch(.861,.237,.034,1.13,lines3,red,8);
   sketch(.637,.702,.057,.16,loop,cobalt,4.1);
   sketch(.28,.778,.028,-.25,star,cobalt,6);

  }else{
   sketch(.407,.181,.084,.05,star,red,6);
   sketch(.087,.598,.141,.31,arrow,cobalt,4);
   sketch(.854,.209,.072,.96,lines3,red,8);
   sketch(.571,.77,.126,.22,loop,cobalt,4)
  }
  grain(10)
 }
 // A sound field drawn as a family of phase-shifted strings.
 function sound(){
  fill(linear(0,0,.94,1,'#101216','#211d23','#151417'));
  spot(.17,.7,.58,.6,'#723632','#5b29265e','#281a1a00');
  spot(.93,.45,.47,.57,'#73313c','#682d3940','#5f303300');
  spot(.47,.95,.35,.4,'#452a2d','#281b2100');
  spot(.54,.45,.38,.53,'#151619ed','#17161800');
  const color=linear(.01,0,.98,0,'#ff7449','#ffbc76','#ff8657','#ffa579','#ff6837','#ff7165','#ffa788');
  ctx.globalCompositeOperation='lighter';
  const count=81;
  const near=mobile?.802:.739;
  function strand(t,u){
   const q=(t-.5)*2,edge=q*q;
   return near+.062*cos(q*3.85-.59)+.016*sin(q*7.1)
    +(mobile?.47:1)*(.135*sin(q*5.45+u*2.3+.48)*edge
    +.115*cos(q*6.35-u*1.21)*q+.077*sin(5.3*q+u*1.4)*u+.054*u)
  }
  for(let j=0;j<count;j++){
   const u=j/(count-1)*2-1;
   const path=new Path2D();
   for(let i=0;i<=320;i++){
    const t=i/320;path.lineTo(w*t,h*strand(t,u))
   }
   const a=pow(.5+.5*cos(PI*u),2);
   ctx.globalAlpha=.033+.16*a+.037*(j%5===0);
   curve(path,color,max(.7,unit*.00064));
   if(j%5===0){
    ctx.globalAlpha=.014+.009*a;
    curve(path,color,unit*.016)
   }
  }
  ctx.globalCompositeOperation='source-over';ctx.globalAlpha=1;
  grain(9)
 }
 // Oversized interlocking screen-printed ellipses.
 function ink(){
  fill(linear(.12,.1,.76,1,'#ff6840','#fc3625','#f03954'));
  spot(.13,.89,.73,.51,'#ffae19','#ff7e0899','#ff552500');
  spot(.95,.12,.66,.7,'#eb204b','#f8264f00');
  ctx.save();ctx.translate(w*.5,h*.515);ctx.rotate(-.35);
  ctx.scale(w*(mobile?.81:.553),h*(mobile?.32:.395));
  const bands=[
   [1.82,'#ffefa737'],[1.56,'#ff8c3c90'],[1.43,'#ffef973f'],
   [1.33,'#ff4a1436'],[1.17,'#ffcd5838'],[1,'#ffebaf35'],
   [.987,'#ff320a63'],[.83,'#f5123019']
  ];
  for (const [r,k] of bands){
   ctx.beginPath();ctx.ellipse((1-r)*.11,(1-r)*.65,r,r,0,0,PI*2);ctx.fillStyle=k;ctx.fill()
  }
  ctx.restore();
  spot(.48,.45,.51,.58,'#e92c23','#f93122be','#f2312600');
  const interval=max(4.1,unit*.0036),color='#fff1a37d';
  ctx.fillStyle=color;
  for(let y=0,n=0;y<h;y+=interval,n++){
   for(let x=(n%2)*interval/2;x<w;x+=interval){
    const v=max(0,1-Math.hypot(x/w-.98,y/h-.85)*2.54,1-Math.hypot(x/w-.035,y/h-.03)*3.1);
    if(v<.075)continue;
    ctx.beginPath();ctx.arc(x,y,interval*.44*v,0,PI*2);ctx.fill()
   }
  }
  fill(linear(0,0,0,1,[0,"#ac183747"],[.23,"#99001b00"],[.77,"#99001b00"],[1,"#d4192650"]));
  grain(16)
 }
 function getTexture(width,height,ratio,isMobile){
  const key=root.dataset.cover,hash=[key,width,height,ratio].join('-');
  if(stamp!==hash){
   w=width;h=height;mobile=isMobile;unit=mobile?w:min(w,h*1.75);seed=83830;
   const r=min(ratio,2670/max(w,h),1.7);
   layer.width=Math.round(w*r);layer.height=Math.round(h*r);ctx.setTransform(layer.width/w,0,0,layer.height/h,0,0);
   ({glow,paper,sound,ink})[key]();
   stamp=hash
  }
  return layer
 }
 return {choose,getTexture,get color(){return themes[root.dataset.cover]}}
})();
