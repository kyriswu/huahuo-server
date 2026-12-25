import './style.css';
import './cover.css';
import markup from './home.html?raw';
import { vector } from './symbols.js';
import { createPassage } from './space.js';

const { document, window, navigator, performance, ResizeObserver } = globalThis;
// Emit same-origin files even for small SVGs. The H5 CSP disallows data: URLs.
const images = import.meta.glob('./img/*', { eager: true, query: '?url&no-inline', import: 'default' });
function image(name) {
  const url = images['./img/' + name];
  if (!url) throw new Error('Missing home image: ' + name);
  return url;
}
const favicon = document.querySelector('link[rel="icon"]');
favicon.type = 'image/svg+xml';
favicon.href = image('mono.svg');
const metaDescription = document.createElement('meta');
metaDescription.name = 'description';
metaDescription.content = '从一句随口说出的话，到一篇像你自己的口播稿。和无限花火一起记录灵感、发现选题、打磨表达。';
document.head.append(metaDescription);
document.body.innerHTML = markup.replace(/src="img\/([\w.-]+)"/g, (_, name) => 'src="' + image(name) + '"');

const $=(q,c=document)=>c.querySelector(q), $$=(q,c=document)=>Array.from(c.querySelectorAll(q));
function icon(n){return '<svg class="symbol" width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.85" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+vector[n]+'</svg>'}
$$('[data-i]').forEach(n=>n.outerHTML=icon(n.dataset.i));
const reduced=window.matchMedia('(prefers-reduced-motion: reduce)'),compact=window.matchMedia('(max-width: 760px)');
// Figma 3827:2936 — artwork ID, label, example title, reply and accent.
const cast=[
 [1,"个人课题探索","找到能一直画下去的题目","“声音能画成什么？”这个问题够你画很久。今天画自己的名字，明天画家乡话，下次再画一条街道清晨的声音。","#138147"],
 [2,"语言风格","让稿子读起来像你","把“姓名的声调可以转化为起伏的山脊”换成你会说的话。比如，“你慢慢念一遍自己的名字，听见没？最后那个字，刚好爬上了山顶。”","#016AE2"],
 [3,"选题日报","从日常里找新选题","把这次实验做成一个系列。下一条，拿家乡的方言再念一次。同一个名字，用两种口音，会不会长出两座不同的山？","#F85E5F"],
 [4,"IP 人设","让人记住你是谁","试试这样介绍自己，“我是一个画声音的人。别人出门写生带画板，我还会带一支录音笔。今天，我想画画自己的名字。”","#C3346B"],
 [5,"获客引流","让观众看见自己的那座山","把两幅名字画做成明信片。片尾举起其中一张，问一句“你想把谁的名字画成山？”再告诉观众怎么找你定制。","#CA5214"],
 [6,"Vlog 设计","把灵感拆成镜头","先拍你对着手机念名字，再切到录音波形。镜头沿着线往右走，山峰一点点显出来。最后拉远，给观众看一整片湖。","#5653D4"],
 [7,"专项处理","换一个抓人的开场","镜头先掠过一座山。停一下，再问观众，“猜猜看，这座山和我叫什么名字有什么关系？”","#7E46C9"],
 [8,"视频分析","看看画面和声音有没有对上","把念名字的那段慢放一遍。每个字响起来时，笔尖正好落在对应的山峰上吗？如果画面慢了半拍，把落笔的镜头往前挪一点。","#007B98"],
 [9,"选题与内容来源","给选题找到素材","可以翻翻以前的录音和旅行照片。挑一段家人叫你名字的声音，再配一张家乡的风景，这条作品就有了只有你能讲的故事。","#E29B01"]
];
const agent=i=>'<img src="'+image('agent'+i+'.svg')+'" width="52" height="52" alt="">';
function showFace(i){
 const bot=cast[i];$('#prompt').innerHTML='<div class="ask">我想把自己的名字画成一座山。</div><div class="response in"><div class="bot-bead">'+agent(bot[0])+'</div><div><h3>'+bot[2]+'</h3><p>'+bot[3]+'</p></div></div>';
 $$('#cast button').forEach((el,n)=>el.setAttribute('aria-pressed',i===n));
}
$('#cast').innerHTML=cast.map((d,i)=>'<button data-choose="'+i+'" aria-controls="prompt">'+agent(d[0])+'<span>'+d[1]+'</span></button>').join('');
$$('#cast button').forEach((el,i)=>el.style.setProperty('--accent-ink',cast[i][4]));
showFace(1);
function go(selector,instant=false){
 const el=$(selector);if(!el)return;
 cancelFlight();
 if(reduced.matches){
  const gap=selector==='#home'?0:compact.matches?72:95;
  window.scrollTo({top:Math.max(0,el.getBoundingClientRect().top+window.scrollY-gap),behavior:'instant'});
  return;
 }
 const index=sections.indexOf(el);
 if(index<0)return;
 const target=stops[index].at;
 if(instant){window.scrollTo(0,target);update(performance.now(),true);return}
 const count=Math.abs(index-progress);
 const duration=activeTour&&count>.85&&count<1.1?(index===1?3750:3230):count<.12?430:Math.min(1680,(index===1?1520:1320)*Math.sqrt(count));
 flyIn(target,duration)
}
function closeMenu(){$('#nav').classList.remove('open');$('#menu').setAttribute('aria-expanded','false');$('#menu').setAttribute('aria-label','展开导航');$('#menu').innerHTML=icon('Menu')}
$('#menu').onclick=()=>{if($('#nav').classList.contains('open'))return closeMenu();$('#nav').classList.add('open');$('#menu').setAttribute('aria-expanded','true');$('#menu').setAttribute('aria-label','收起导航');$('#menu').innerHTML=icon('X')};
document.addEventListener('click',e=>{
 const a=e.target.closest('a[href^="#"]'),btn=e.target.closest('[data-choose]');
 if(a){e.preventDefault();go(a.getAttribute('href'))}
 if(btn)showFace(+btn.dataset.choose);
 if(!e.target.closest('#menu'))closeMenu()
});
const clamp=x=>Math.max(0,Math.min(1,x)),smooth=x=>clamp(x)*clamp(x)*(3-2*clamp(x));
const recorder=$('#recorder'),tabs=$$('[role="tab"]',recorder);
function showRecording(i){
 recorder.dataset.view=i;
 tabs.forEach((tab,n)=>{
  tab.tabIndex=i===n?0:-1;
  tab.setAttribute('aria-selected',i===n);
  document.getElementById(tab.getAttribute('aria-controls')).hidden=i!==n;
 });
}
tabs.forEach((tab,i)=>{
 tab.onclick=()=>{stopTour();showRecording(i)};
 tab.onkeydown=e=>{
  const next={ArrowLeft:(i+tabs.length-1)%tabs.length,ArrowRight:(i+1)%tabs.length,Home:0,End:tabs.length-1}[e.key];
  if(next===undefined)return;
  e.preventDefault();stopTour();showRecording(next);tabs[next].focus();
 };
});
// No store destination yet. Keep the visitor on the recorder demo.
const buyRecorder=$('.buy-recorder',recorder),buyStatus=$('[role="status"]',buyRecorder);
let buyTimer;
buyRecorder.addEventListener('click',()=>{
 stopTour();
 window.clearTimeout(buyTimer);
 buyStatus.textContent='购买渠道即将开放';
 buyTimer=window.setTimeout(()=>{buyStatus.textContent=''},2400);
});
// The wave and transcript are one illustrative example. No microphone or network access.
const voiceWave = $('.voice-wave');
for (let n = 0; n < 74; n++) {
 const t=n/73;
 const height=10+87*Math.pow(Math.abs(Math.sin(t*15.8)),.72)*(.27+.73*Math.abs(Math.sin(n*4.57+.25)*Math.cos(t*8)));
 const bar = document.createElement('b');
 bar.style.height = height.toFixed(1) + '%';
 bar.style.setProperty('--bar-color', 'hsl(' + Math.round(32-10*t) + ' 100% 68%)');
 bar.style.setProperty('--shift', '-' + (n*.083).toFixed(3) + 's');
 voiceWave.append(bar);
}
const stageBox=$('.stage'),opening=$('.opening'),nav=$('#bar'),intro=$('.intro'),hint=$('.scroll-hint'),demo=$('#try'),sections=$$('#nav a').map(a=>$(a.hash));
const sync=$('.sync'),sky=$('#sky'),scene=createPassage($('#scenery'),sky);
const glass=$('.gateway'),signature=$('#title'),invitation=$('.invite'),objects=$$('.drifter');
const look={x:0,y:0};
sky.onload=()=>{dirty=true;queue()};

const equalizer = $('.equalizer');
[21,38,27,58,37,74,99,46,29,59,82,42,24,36,52,87,42,63,40,24,46,29,56,41,16].forEach((height, i) => {
 const bar = document.createElement('b');
 bar.style.height = height + '%';
 bar.style.animationDelay = '-' + (.59*i) + 's';
 equalizer.append(bar);
});
// Position relative to the optical axis, width, camera distance and bank.
// Every keepsake has a fixed world position. At z=0 the first seven are
// already present. The rest are seen beyond the glass as we get closer.
const front=[
 [-.322,-.138,.146,1.59,-13,   -.272,-.244,.244],
 [ .325, .134,.125,1.76, 11,    .281, .237,.225],
 [-.285, .172,.156,1.28,  9,   -.264, .223,.329],
 [ .282,-.21, .086,1.39, 12,    .26,-.25, .166],
 [-.396, .04, .04, .94, -13,   -.413,-.105,.065],
 [ .389,-.106,.026,1.02, 15,    .40,-.129,.051],
 [ .211, .25, .041,1.16, 21,   -.014, .291,.092]
];
const far=[
 [-.428,.103,.159,2.26, 9], [.38,-.22,.119,2.56,11],
 [ .44,.22,.16,3.01,-9], [-.314,-.303,.102,3.39, -12],
 [-.427,.265,.148,3.94,-14],[.372,-.35,.106,4.26,9],
 [ .472,.05,.072,4.62,-8],[-.492,-.12,.051,4.83,24],[.405,.238,.111,5.08,14]
];
objects.forEach((el,i)=>{
 el.style.setProperty('--lag',-(i*3.07%11.5)+'s');
 // Keep foreground photos in front of the glass, distant faces behind it.
 el.style.zIndex=i<8?7:5;
});
function openScene(p,pose){
 const {w,h,x,y,rx,ry,z,sx,sy}=pose;
 const visible=p<.221;
 intro.style.visibility=hint.style.visibility=visible?'visible':'hidden';
 intro.inert=hint.inert=p>.124;
 if(visible){
  const lift=Math.min(.97,p/.223),zoom=1/(1-.68*lift);
  const alpha=1-smooth((p-.078)/.104);
  hint.style.opacity=1-smooth(p/.045);
  signature.style.opacity=alpha;
  invitation.style.opacity=1-smooth((p-.039)/.092);
  place(signature,x*.61*zoom,y*.6-h*.295*(zoom-1),zoom);
  place(invitation,x*.73,y*.75+h*.265*(zoom-1),1+(zoom-1)*.76);
 }
 // Travel through the negative space of the actual glass App mark.
 const f=smooth((p-.074)/.106),distance=2.30-z;
 const alpha=f*(1-smooth((p-.442)/.025));
 glass.style.visibility=alpha>0?'visible':'hidden';
 if(alpha>0){
  const base=Math.min(w*.66,h*.85),scale=1/Math.max(.079,distance);
  const ay=h*(.035+.046*(1-smooth(p/.24)));
  glass.style.width=base+'px';glass.style.opacity=alpha;
  glass.style.transform='translate3d('+ (rx+sx*.32+x*.41)+'px,'+(ry+sy*.32+y*.37+ay)+'px,0) translate(-48.8%,-51.8%) scale('+scale+')';
 }
}
function passGallery(p,pose){
 const {w,h,x,rx,ry,z,sx,sy,mobile}=pose;
 const unit=mobile?Math.min(w,h*.69):Math.min(w,h*1.75);
 const bound=mobile?w:Math.min(w,h*2.24);
 objects.forEach((el,i)=>{
  const close=i<front.length;
  const row=close?front[i]:far[i-front.length];
  const [a,b,itemSize,depth,angle]=row,d=depth-z;
  const alpha=d<=.2?0:smooth((d-.2)/.27)*(close?1:smooth((p-.097)/.132)*smooth((3.72-d)/1.84))*(1-smooth((p-.862)/.136));
  el.style.visibility=alpha>0?'visible':'hidden';if(!alpha)return;
  const u=mobile&&close?row[5]:a,v=mobile&&close?row[6]:b;
  const near=close?depth:1;
  const width=(mobile?(close?row[7]:itemSize*1.46):itemSize)*unit;
  const k=near/d,px=rx+(u*bound*near+sx)/d,py=ry+(v*h*near+sy)/d;
  if(px+width*k<0||px-width*k>w||py+width*k<0||py-width*k>h){el.style.visibility='hidden';return}
  el.style.setProperty('--obj',width+'px');
  el.style.opacity=alpha;
  const roll=angle+(u>0?1:-1)*Math.min(22,11*(k-1));
  const swivel=-u*32+18*x/w-Math.sign(u)*Math.min(37,(k-1)*19);
  el.style.transform='translate3d('+px+'px,'+py+'px,0) translate(-50%,-50%) perspective('+Math.max(850,w)+'px) rotateZ('+roll+'deg) rotateY('+swivel+'deg) scale('+k+')';
 });
}
const friends=$('#friends'),ending=$('.ending'),visual=$('.record-visual'),art=$('.card-pose');
const heading=$('.record-heading'),sample=$('.record-sample'),labels=$('.labels');
const phones=$$('.device'),faces=$$('#cast button'),navLinks=$$('#nav a');
const description=$('.preface',friends),example=$('#prompt'),lastBar=$('footer',ending);
const stops=[null,demo,recorder,friends,ending].map(el=>({el,at:0,read:0,leave:0}));
let scheduled=false,tx=0,ty=0,progress=0,worldProgress=0,cardOffset=0;
let lastTime=0,dirty=true,flight=0,frameWidth=0,frameHeight=0;
// Keep the native scroll track free during input. Only settle between scenes.
let lastScroll=window.scrollY,gestureStart=null,settleTimer=0,holding=false;
function clearSettle(){
 window.clearTimeout(settleTimer);gestureStart=null;
}
function cancelFlight(){
 clearSettle();window.cancelAnimationFrame(flight);flight=0
}
function flyIn(target,duration){
 cancelFlight();
 const from=window.scrollY;
 if(Math.abs(from-target)<1){window.scrollTo(0,target);return}
 let last=performance.now(),elapsed=0;
 function advance(now){
  if(!activeTour||!paused)elapsed+=Math.max(0,now-last);
  last=now;
  const f=clamp(elapsed/duration);
  window.scrollTo(0,from+(target-from)*smooth(f));
  lastScroll=window.scrollY; // A flight's final scroll event is not a new gesture.
  if(f<1)flight=window.requestAnimationFrame(advance);
  else flight=0;
 }
 flight=window.requestAnimationFrame(advance)
}
// Allocate scroll distance for reading only when content exceeds the viewport.
function measure(){
 const h=$('.hero').clientHeight,w=stageBox.clientWidth,m=compact.matches;
 // Use the scroll position, not the eased camera (it may still be settling).
 const at=frameHeight&&!reduced.matches&&!flight?locate(lastScroll):-1;
 const parked=Number.isInteger(at)?stops[at]:null;
 const priorAt=parked?.at;
 const gap=nav.offsetHeight+9,room=h-gap-15;
 const travel=m?[0,1.95,1.5,1.15,1.08]:[0,2.52,1.82,1.34,1.16];
 let end=0;
 for(let i=1;i<stops.length;i++){
  const st=stops[i],box=st.el,content=box.offsetHeight;
  st.at=Math.round(end+h*travel[i]);
  st.read=Math.max(0,content-room);
  st.leave=st.at+st.read;
  end=st.leave;
  const top=i===4?gap:Math.round(gap+Math.max(0,(room-content)*.5));
  box.style.setProperty('--top',top+'px');
 }
 cardOffset=m?0:$('.record-inner').clientWidth*.30;
 opening.style.setProperty('--path',end+h+'px');
 if(parked&&priorAt!==parked.at){
  window.scrollTo(0,parked.at+Math.min(parked.offset||0,parked.read));
  lastScroll=window.scrollY;
 }
 if(frameWidth!==w||frameHeight!==h){
  frameWidth=w;frameHeight=h;scene.size(w,h);
 }
 dirty=true;update(performance.now(),true);
}
function locate(scroll){
 for(let i=1;i<stops.length;i++){
  const stop=stops[i],from=stops[i-1].leave;
  if(scroll<stop.at)return i-1+clamp((scroll-from)/(stop.at-from));
  if(scroll<=stop.leave)return i;
 }
 return 4
}
function canSettle(){
 return !reduced.matches&&!activeTour&&!flight&&!document.querySelector('dialog[open],#nav.open');
}
function settle(){
 const from=gestureStart,y=window.scrollY;
 clearSettle();
 if(from===null||holding||!canSettle())return;
 const p=locate(y);
 if(Number.isInteger(p))return; // Keep the reading position on short screens.
 const i=Math.floor(p),left=stops[i],right=stops[i+1];
 // A deliberate short stroke can leave a parked scene. After crossing a
 // scene, use the nearest stop so a little momentum won't skip past it.
 let next=p-i>=.5;
 if(from>=left.at-1&&from<=left.leave+1&&y-left.leave>=36)next=true;
 if(from>=right.at-1&&from<=right.leave+1&&right.at-y>=36)next=false;
 const target=next?right.at:left.leave;
 if(Math.abs(target-y)<1)return;
 const distance=Math.abs((next?i+1:i)-p);
 flyIn(target,180+540*Math.sqrt(distance));
}
function deferSettle(){
 window.clearTimeout(settleTimer);
 if(!holding&&gestureStart!==null)settleTimer=window.setTimeout(settle,155);
}
function pageScrolled(){
 queue();
 const from=lastScroll;
 lastScroll=window.scrollY;
 if(lastScroll===from||!canSettle())return;
 if(gestureStart===null)gestureStart=window.scrollY;
 deferSettle();
}
// Background travel continues through the short product reading intervals.
function trackAt(y){
 for(let i=1;i<stops.length;i++){
  const a=stops[i-1].at,b=stops[i].at;
  if(y<b)return i-1+clamp((y-a)/(b-a))
 }
 return 4
}
function update(now=performance.now(),instant=false){
 const elapsed=lastTime?Math.min(55,Math.max(1,now-lastTime)):16;
 lastTime=now;
 const pos=window.scrollY,still=reduced.matches,p=still?0:locate(pos);
 nav.classList.toggle('pin',pos>60);
 let j=Math.floor(p+.42);
 if(still){
  for(let i=1;i<sections.length;i++)if(sections[i].getBoundingClientRect().top<=Math.min(window.innerHeight*.47,345))j=i;
  if(pos+window.innerHeight>=document.documentElement.scrollHeight-5)j=sections.length-1;
 }
 navLinks.forEach((a,i)=>a.classList.toggle('active',j===i));
 for(let i=1;i<stops.length;i++){
  const st=stops[i],read=still?0:Math.max(0,Math.min(pos-st.at,st.read));
  if(st.offset!==read){st.offset=read;st.el.style.setProperty('--read',-read+'px')}
 }
 const snap=instant||still;
 const next=snap||Math.abs(p-progress)<.00035?p:progress+(p-progress)*(1-Math.exp(-elapsed/53));
 const path=still?0:trackAt(pos);
 const world=snap||Math.abs(path-worldProgress)<.00035?path:worldProgress+(path-worldProgress)*(1-Math.exp(-elapsed/53));
 if(still){tx=ty=0}
 const moving=Math.abs(tx-look.x)+Math.abs(ty-look.y)>.003;
 if(!dirty&&next===progress&&world===worldProgress&&!moving)return;
 const speed=snap?1:1-Math.exp(-elapsed/105);
 look.x+=(tx-look.x)*speed;look.y+=(ty-look.y)*speed;
 progress=next;worldProgress=world;dirty=false;render();
 if(progress!==p||world!==path||moving)queue();
}
function layer(el,alpha,interactive){
 el.style.opacity=alpha;
 el.style.visibility=alpha>.0001?'visible':'hidden';
 el.inert=!interactive;
}
function place(el,x,y,s){
 el.style.transform='translate3d('+x+'px,'+y+'px,0) scale('+s+')'
}
// Open a gap between the centre and right handsets. The edges of the
// frames stay opaque until they leave the field of view.
function passPhones(t,pose){
 const passing=t>0&&t<.61;
 demo.classList.toggle('passing',passing);
 labels.style.opacity=1-smooth(t/.119);
 const {w,h}=pose,stacked=w<=600;
 for(let i=0;i<3;i++){
  const phone=phones[i];
  if(!passing){phone.style.transform='';phone.style.opacity='';continue}
  const f=clamp(t/[.369,.546,.494][i]),side=i===2?1:-1;
  const turn=smooth(f),depth=f*f*(1.34-.34*f),k=1/(1-.79*depth);
  const tilt=-side*(i===1?53:56)*smooth(f/.95);
  const roll=side*(i===1?6:8)*turn;
  const launch=smooth(f/.74),zoom=k*(1+.10*launch);
  const base=stacked?(i===2?.235:.30):(i===2?.084:i===1?.23:.24);
  const offset=side*w*(base*launch+(k-1)*(stacked?.295:.224));
  const y=side*h*.042*turn;
  phone.style.transform='translate3d('+offset+'px,'+y+'px,0) perspective('+Math.max(w*.98,h*1.42,840)+'px) rotateZ('+roll+'deg) rotateY('+tilt+'deg) scale('+zoom+')';
  phone.style.opacity=1-smooth((f-.913)/.087)
 }
}
function passCard(p,pose,still){
 const t=still?1:clamp(p-1),out=still?0:clamp(p-2);
 const arrive=smooth((t-.49)/.51),depart=smooth(out/.508),a=1-arrive;
 const close=smooth((t-.09)/.77);
 const zoom=.157+.843*close+.103*Math.sin(Math.PI*arrive);
 const opacity=smooth((t-.035)/.124)*(1-smooth((out-.34)/.18));
 layer(recorder,opacity,still||p>=1.89&&p<=2.091);
 recorder.classList.toggle('visible',opacity>.02);
 if(!opacity)return;
 const dx=cardOffset*a+pose.dx-(pose.w*.99-cardOffset*.67)*depart;
 const dy=pose.dy-pose.h*.128*depart;
 place(visual,dx,dy,zoom*(1+depart*1.72));
 art.style.setProperty('--roll',(-5+21*a+pose.lean*9-18*depart)+'deg');
 art.style.setProperty('--yaw',(10-57*(1-close)-55*depart)+'deg');
 const copy=smooth((t-.65)/.29)*(1-smooth(out/.17));
 sync.style.opacity=copy*smooth((t-.74)/.185);place(sync,0,0,.65+.35*copy);
 for(const el of [heading,sample]){
  el.style.opacity=copy;
  place(el,pose.w*(.052*a+.28*depart),0,1-.28*a+.58*depart)
 }
}
function passText(p,pose,still){
 const t=still?1:clamp(p-2),out=still?0:clamp(p-3);
 const intro=smooth((t-.092)/.908);
 const alpha=smooth((t-.069)/.197)*(1-smooth((out-.46)/.12));
 layer(friends,alpha,still||p>=2.89&&p<3.03);
 if(alpha>0){
  place(friends,pose.dx,pose.dy,.21+.79*intro);
  const small=compact.matches;
  const copy=smooth((t-.747)/.20)*(1-smooth(out/.169));
  description.style.opacity=example.style.opacity=copy;
  place(description,0,-pose.h*.18*smooth(out/.23),1+.3*smooth(out/.23));
  place(example,0,pose.h*.32*smooth(out/.23),1+.6*smooth(out/.23));
  const half=(faces.length-1)/2;
  faces.forEach((face,i)=>{
   const k=1-smooth((t-.28-.017*i)/.49);
   const col=small?i%3-1:(i-half)/half;
   const row=small?Math.floor(i/3)-1:(i%2?1:-1);
   const far=small&&i===half ? .40 : .445+.085*Math.sin(i*2.16-1.3);
   const depart=clamp(out/far),gain=1/(1-.86*depart*depart)-1;
   const fly=smooth(depart);
   const drift=small&&i===half ? .23*gain+.27*fly : 0;
   const x=pose.w*(col*((small?.39:.452)*k+.166*gain+.098*fly)+drift);
   const y=pose.h*row*((small?.27:.208)*k+.126*gain+.115*fly)-pose.h*.25*drift;
   const scale=1+(1.64+.57*Math.sin(i*2.71))*k+gain;
   face.style.opacity=1-smooth((depart-.84)/.16);
   face.style.transform='translate3d('+x+'px,'+y+'px,0) rotate('+(col*(k*19+fly*21))+'deg) scale('+scale+')';
   $('span',face).style.opacity=copy;
  });
 }
 const final=still?1:smooth((out-.118)/.882);
 layer(ending,still?1:smooth((out-.19)/.215),still||p>3.86);
 lastBar.style.opacity=smooth((final-.74)/.24);
 place(ending,pose.dx,pose.dy,.26+.74*final);
}
function render(){
 const p=progress,still=reduced.matches;
 const pose=scene.paint(p,worldProgress,look.x,look.y);
 nav.classList.toggle('night',!still&&(pose.night>.53));
 openScene(p,pose);
 passGallery(p,pose);
 const approach=smooth((p-.19)/.795);
 demo.style.setProperty('--enter',still?0:(1-approach).toFixed(4));
 const away=still?0:clamp(p-1);
 layer(demo,still?1:smooth((p-.229)/.138)*(1-smooth((away-.535)/.075)),still||p>.74&&p<1.108);
 if(still)demo.style.transform='';else{
  place(demo,pose.ax,pose.ay,pose.scale);
  if(p<1)demo.style.transform+=' perspective('+Math.max(1150,pose.w*1.15)/pose.scale+'px) rotateY('+(pose.lean*24)+'deg) rotateZ('+(pose.lean*5)+'deg)'
 }
 passPhones(away,pose);
 passCard(p,pose,still);
 passText(p,pose,still);
}
function queue(){
 if(!scheduled){scheduled=true;window.requestAnimationFrame(t=>{scheduled=false;update(t)})}
}
function aim(x,y){
 if(reduced.matches)return;
 tx=x;ty=y;queue()
}
// Only real scroll input gets the short-stroke shortcut. Focus changes,
// scroll restoration and scrollbar jumps should choose the nearest scene.
function beginGesture(e){
 if(e.target.closest?.('#tour'))return;
 if(flight)cancelFlight();
 if(!canSettle())return;
 const directional=e.type==='wheel'&&e.deltaY&&!e.ctrlKey||e.type==='touchstart'||
  e.type==='keydown'&&!e.defaultPrevented&&['ArrowDown','ArrowUp','PageDown','PageUp',' '].includes(e.key);
 if(gestureStart===null)gestureStart=directional?lastScroll:window.scrollY;
 deferSettle();
}
for(const event of ['wheel','touchstart','pointerdown','keydown']){
 window.addEventListener(event,beginGesture,{passive:true});
}
// Browsers can scroll a focused control inside the sticky viewport to the
// centre of the window. Keep focus within that scene's reading interval.
document.addEventListener('focusin',e=>{
 if(!canSettle())return;
 const stop=stops.find(s=>s.el?.contains(e.target)&&!s.el.inert);
 if(!stop)return;
 const y=Math.max(stop.at,Math.min(window.scrollY,stop.leave));
 if(Math.abs(window.scrollY-y)>=1)window.scrollTo(0,y);
});
document.addEventListener('pointermove',e=>{if(!downloads.open&&e.pointerType==='mouse'&&progress<3.9&&!reduced.matches)aim(.5-e.clientX/window.innerWidth,.5-e.clientY/window.innerHeight)});
document.addEventListener('pointerleave',()=>aim(0,0));
// Don't pull the page away while a finger or scrollbar is still held.
function holdPage(){holding=true;window.clearTimeout(settleTimer)}
function releasePage(e){
 if(e.touches?.length)return;
 holding=false;deferSettle();
}
window.addEventListener('touchstart',holdPage,{passive:true});
window.addEventListener('touchend',releasePage,{passive:true});
window.addEventListener('touchcancel',releasePage,{passive:true});
window.addEventListener('mousedown',holdPage,{passive:true});
window.addEventListener('mouseup',releasePage,{passive:true});
window.addEventListener('blur',()=>{holding=false;clearSettle()});
window.addEventListener('scroll',pageScrolled,{passive:true});window.addEventListener('resize',measure);window.addEventListener('load',measure);
reduced.addEventListener('change',()=>{cancelFlight();measure()});
const sizes=new ResizeObserver(measure);
stops.slice(1).forEach(st=>sizes.observe(st.el));
measure();

const handsets=$$('.handset'),titles=$$('.device-title'),dialog=$('#viewer'),large=$('.full-view');
let displayed=1,startX=null;
function display(i){
 displayed=(i+handsets.length)%handsets.length;
 const src=$('.screen',handsets[displayed]);
 large.src=src.src;large.alt=src.alt;
 $('#previewtitle').textContent=$('strong',titles[displayed]).textContent;
}
$$('[data-open]').forEach(b=>{
 const i=+b.dataset.open;
 b.addEventListener('click',()=>{stopTour();display(i);if(!dialog.open)dialog.showModal()});
 b.addEventListener('pointerenter',()=>{handsets[i].classList.add('hovering');titles[i].classList.add('highlight')});
 b.addEventListener('pointerleave',()=>{handsets[i].classList.remove('hovering');titles[i].classList.remove('highlight')});
});
$('#prev').onclick=()=>display(displayed-1);$('#next').onclick=()=>display(displayed+1);
$('.close',dialog).onclick=()=>dialog.close();
dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close()});
dialog.addEventListener('keydown',e=>{if(e.key==='ArrowLeft')display(displayed-1);if(e.key==='ArrowRight')display(displayed+1)});
dialog.addEventListener('touchstart',e=>{startX=e.touches.length===1?e.touches[0].clientX:null},{passive:true});
dialog.addEventListener('touchend',e=>{
 if(startX===null)return;const dx=e.changedTouches[0].clientX-startX;
 if(Math.abs(dx)>50)display(displayed-Math.sign(dx));startX=null;
},{passive:true});
const stages=[
 ['无限花火 · 你的 AI 创作搭档',-1,2450],
 ['外部世界 · 发现新的创作灵感',0,6640],
 ['今日选题 · 找到今天要讲的故事',1,3300],
 ['我的资产 · 随时找回记录的素材',2,3300],
 ['花火录音卡 · 留住随口说的灵感',-1,5920,0],
 ['同步到花火 · 看对话逐字稿',-1,3100,1],
 ['智能纲要 · 找出值得写的那一句',-1,3300,2]
];
let activeTour=false,stage=0,raf=0,timeleft=0,now=0,paused=false;
function spotlight(idx){
 demo.classList.toggle('focused',idx>=0);
 handsets.forEach((h,i)=>{h.classList.toggle('spotlight',i===idx);titles[i].classList.toggle('current',i===idx)});
}
function step(i){
 stage=i;const [label,idx,length,recording]=stages[i];
 timeleft=length;now=performance.now();
 $('#caption').textContent=label;spotlight(idx);
 if(i<2)go(i===0?'#home':'#try');
 if(recording!==undefined){
  showRecording(recording);
  if(recording===0)go('#recorder');
 }
}
function playTick(t){
 if(!activeTour||paused)return;
 timeleft-=Math.max(0,t-now);now=t;
 if(timeleft<=0){if(stage===stages.length-1){stopTour();return}step(stage+1)}
 $('.progress div').style.transform='scaleX('+((stage+1-timeleft/stages[stage][2])/stages.length)+')';raf=window.requestAnimationFrame(playTick)
}
function stopTour(){if(!activeTour)return;cancelFlight();window.cancelAnimationFrame(raf);activeTour=false;$('#tour').hidden=true;spotlight(-1)}
function toggle(){paused=!paused;$('#pause').innerHTML=icon(paused?'Play':'Pause');$('#pause').setAttribute('aria-label',paused?'继续漫游':'暂停漫游');if(!paused){now=performance.now();raf=window.requestAnimationFrame(playTick)}else window.cancelAnimationFrame(raf)}
$$('[data-show]').forEach(el=>el.addEventListener('click',()=>{stopTour();activeTour=true;paused=true;$('#tour').hidden=false;step(0);toggle()}));
$('#pause').onclick=toggle;$('#end').onclick=stopTour;
document.addEventListener('keydown',e=>{if(e.key==='Escape'){stopTour();closeMenu()}else if(e.key===' '&&activeTour&&!e.target.closest('button')){e.preventDefault();toggle()}});
document.addEventListener('pointerdown',e=>{if(!e.target.closest('#tour'))stopTour()},{passive:true});
window.addEventListener('wheel',stopTour,{passive:true});document.addEventListener('visibilitychange',()=>{if(document.hidden&&activeTour&&!paused)toggle()});

const support=$('#support'),copyEmail=$('#copy-email'),mail=$('.support-mail strong',support);
let copyTimer;
// Let a phone follow the original WeCom link during the user's tap.
const contact=$('#contact');
const phone=navigator.userAgentData?.mobile||/Android|iPhone|iPod|iPad/i.test(navigator.userAgent)||
 (navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1)||
 window.matchMedia('(pointer:coarse) and (max-width: 1024px)').matches;
if(!phone){
 contact.setAttribute('aria-haspopup','dialog');
 contact.setAttribute('aria-controls','support');
 contact.addEventListener('click',e=>{
  if(e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
  e.preventDefault();stopTour();cancelFlight();support.showModal();
 });
}
$('.download-close',support).onclick=()=>support.close();
support.addEventListener('click',e=>{if(e.target===support)support.close()});
copyEmail.onclick=async()=>{
 window.clearTimeout(copyTimer);
 try{
  await navigator.clipboard.writeText(mail.textContent);
  copyEmail.textContent='已复制';
 }catch{
  const range=document.createRange();
  range.selectNodeContents(mail);
  const selection=window.getSelection();
  selection.removeAllRanges();selection.addRange(range);
  copyEmail.textContent='请手动复制';
 }
 copyTimer=window.setTimeout(()=>{copyEmail.textContent='复制邮箱'},2200);
};
support.addEventListener('close',()=>{
 window.clearTimeout(copyTimer);copyEmail.textContent='复制邮箱';
});

// Use the same two release URLs for the download sheet and footer.
const downloads=$('#downloads');
$('#site-year').textContent=new Date().getFullYear();
$$('a[data-platform]').forEach(link=>{
 const source=$('#get-'+link.dataset.platform);
 for(const attr of ['href','rel','target']){
  if(source.hasAttribute(attr))link.setAttribute(attr,source.getAttribute(attr));
 }
});
$$('[data-download]').forEach(trigger=>trigger.addEventListener('click',()=>{
 stopTour();cancelFlight();closeMenu();downloads.showModal();
}));
$('.download-close',downloads).onclick=()=>downloads.close();
downloads.addEventListener('click',e=>{if(e.target===downloads)downloads.close()});
