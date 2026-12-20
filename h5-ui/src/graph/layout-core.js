// CSR adjacency supports both layout and viewport/hit queries without object-per-edge arrays.
export function adjacency(count, ends) {
  const offsets=new Uint32Array(count+1), links=new Uint32Array(ends.length);
  for (const id of ends) offsets[id+1]++;
  for (let i=1;i<offsets.length;i++) offsets[i]+=offsets[i-1];
  const cursor=offsets.slice(0,count);
  for (let i=0;i<ends.length;i+=2) {
    links[cursor[ends[i]]++]=i/2;
    links[cursor[ends[i+1]]++]=i/2;
  }
  return {offsets,links};
}

// Map the entire packed layout onto a disk while retaining local neighborhoods.
// Applied once per fresh position set, never during a gesture.
function roundOverview(xy) {
  if (xy.length < 4) {
    xy.fill(0);
    return xy;
  }
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
  for(let i=0;i<xy.length;i+=2){
    left=Math.min(left,xy[i]);right=Math.max(right,xy[i]);
    top=Math.min(top,xy[i+1]);bottom=Math.max(bottom,xy[i+1]);
  }
  const cx=(left+right)/2,cy=(top+bottom)/2;
  const halfWidth=(right-left)/2,halfHeight=(bottom-top)/2;
  // A nearly one-dimensional layout (e.g. two nodes) already fits a disk.
  if(Math.min(halfWidth,halfHeight)<Math.max(halfWidth,halfHeight)*.08){
    for(let i=0;i<xy.length;i+=2){xy[i]-=cx;xy[i+1]-=cy;}
    return xy;
  }
  const radius=Math.sqrt(halfWidth*halfHeight);
  for(let i=0;i<xy.length;i+=2){
    const x=(xy[i]-cx)/Math.max(1,halfWidth);
    const y=(xy[i+1]-cy)/Math.max(1,halfHeight);
    xy[i]=radius*x*Math.sqrt(1-y*y/2);
    xy[i+1]=radius*y*Math.sqrt(1-x*x/2);
  }
  return xy;
}

export function computeLayout(count, ends, seed, publish) {
  const {offsets,links}=adjacency(count,ends);
  const parent=Int32Array.from({length:count},(_,i)=>i);
  const sizes=new Uint32Array(count).fill(1);
  function root(i) {
    while (i!==parent[i]) {parent[i]=parent[parent[i]];i=parent[i];}
    return i;
  }
  for (let i=0;i<ends.length;i+=2) {
    let a=root(ends[i]),b=root(ends[i+1]);
    if(a===b)continue;
    if(sizes[a]<sizes[b]) [a,b]=[b,a];
    parent[b]=a;sizes[a]+=sizes[b];
  }
  const groups=new Map();
  for(let i=0;i<count;i++) {
    const id=root(i);
    const previous=groups.get(id);
    if(!previous)groups.set(id,i);
    else if(offsets[i+1]-offsets[i]>offsets[previous+1]-offsets[previous])groups.set(id,i);
  }
  const spacing=84, width=Math.max(1,Math.ceil(Math.sqrt(count)*1.25))*spacing;
  const xy=new Float32Array(count*2);
  const anchors=new Uint8Array(count), seen=new Uint8Array(count);
  const queue=new Uint32Array(count);
  let x=0,y=0,rowHeight=0;
  // Pack connected components independently; breadth-first order keeps nearby graph
  // neighborhoods close even for a giant connected component.
  for(const [component,start] of [...groups].sort((a,b)=>sizes[b[0]]-sizes[a[0]]||a[1]-b[1])) {
    const cols=Math.ceil(Math.sqrt(sizes[component]));
    const rows=Math.ceil(sizes[component]/cols);
    const w=(cols+1)*spacing,h=(rows+1)*spacing;
    if(x>0 && x+w>width){x=0;y+=rowHeight;rowHeight=0;}
    let head=0,tail=1;queue[0]=start;seen[start]=1;
    while(head<tail) {
      const i=queue[head],cell=head++;
      const col=cell%cols,row=Math.floor(cell/cols);
      const column=row%2 ? cols-1-col : col;
      const jitterX=Math.cos(i*2.399963)*spacing*.12,jitterY=Math.sin(i*2.399963)*spacing*.12;
      xy[i*2]=x+column*spacing+jitterX;xy[i*2+1]=y+row*spacing+jitterY;
      for(let at=offsets[i];at<offsets[i+1];at++){
        const edge=links[at]*2,other=ends[edge]===i?ends[edge+1]:ends[edge];
        if(!seen[other]){seen[other]=1;queue[tail++]=other;}
      }
    }
    x+=w;rowHeight=Math.max(rowHeight,h);
  }
  const height=y+rowHeight;
  const hasSeed=seed?.some((value,i)=>i%2===0&&Number.isFinite(value)&&Number.isFinite(seed[i+1]));
  if(hasSeed)roundOverview(xy);
  let anchored=0;
  for(let i=0;i<count;i++){
    if(!hasSeed){xy[i*2]-=width/2;xy[i*2+1]-=height/2;}
    if(seed && Number.isFinite(seed[i*2]) && Number.isFinite(seed[i*2+1])){
      xy[i*2]=seed[i*2];xy[i*2+1]=seed[i*2+1];anchors[i]=1;anchored++;
    }
  }
  if(anchored) for(let i=0;i<count;i++){
    if(anchors[i])continue;
    let n=0,sx=0,sy=0;
    for(let j=offsets[i];j<offsets[i+1];j++){
      const e=links[j]*2,other=ends[e]===i?ends[e+1]:ends[e];
      if(anchors[other]){sx+=xy[other*2];sy+=xy[other*2+1];n++;}
    }
    if(n){const a=i*2.399963;xy[i*2]=sx/n+Math.cos(a)*spacing;xy[i*2+1]=sy/n+Math.sin(a)*spacing;}
  }
  // The refinement loop below only needs offsets and ends. A worker may
  // transfer the adjacency links to the view as soon as the preview is ready.
  if (anchored < count && ends.length && publish) {
    const preview=xy.slice();
    publish(anchored?preview:roundOverview(preview), offsets, links);
  }
  // Bounded grid repulsion and edge attraction. Each iteration is O(V+E);
  // a dense cell contributes one aggregate, so hubs cannot make it quadratic.
  if(anchored<count && ends.length){
    const dx=new Float32Array(count),dy=new Float32Array(count);
    const cell=spacing;
    for(let pass=0;pass<10;pass++){
      dx.fill(0);dy.fill(0);
      const grid=new Map();
      for(let i=0;i<count;i++){
        if(offsets[i]===offsets[i+1])continue;
        const px=xy[i*2],py=xy[i*2+1],key=Math.floor(px/cell)+','+Math.floor(py/cell);
        const bin=grid.get(key);
        if(bin){bin.x+=px;bin.y+=py;bin.n++;}
        else grid.set(key,{x:px,y:py,n:1});
      }
      for(let i=0;i<count;i++){
        if(anchors[i]||offsets[i]===offsets[i+1])continue;
        const px=xy[i*2],py=xy[i*2+1],gx=Math.floor(px/cell),gy=Math.floor(py/cell);
        for(let u=-1;u<=1;u++)for(let v=-1;v<=1;v++){
          const bin=grid.get((gx+u)+','+(gy+v));
          if(!bin)continue;
          const own=u===0&&v===0;
          const n=bin.n-Number(own);
          if(!n)continue;
          const ax=px-(bin.x-(own?px:0))/n || Math.cos(i*2.399963),
            ay=py-(bin.y-(own?py:0))/n || Math.sin(i*2.399963);
          const dist=Math.hypot(ax,ay);
          if(dist<cell*1.4){const force=Math.min(16,(cell*1.4-dist)*.15*Math.sqrt(n))/Math.max(1,dist);dx[i]+=ax*force;dy[i]+=ay*force;}
        }
      }
      for(let j=0;j<ends.length;j+=2){
        const a=ends[j],b=ends[j+1],vx=xy[b*2]-xy[a*2],vy=xy[b*2+1]-xy[a*2+1];
        const length=Math.hypot(vx,vy)||1;
        const force=Math.max(-12,Math.min(12,(length-spacing*1.3)*.08))/length;
        dx[a]+=vx*force;dy[a]+=vy*force;dx[b]-=vx*force;dy[b]-=vy*force;
      }
      for(let i=0;i<count;i++){
        if(anchors[i])continue;
        const degree=Math.max(1,offsets[i+1]-offsets[i]);
        xy[i*2]+=Math.max(-24,Math.min(24,dx[i]/Math.sqrt(degree)));
        xy[i*2+1]+=Math.max(-24,Math.min(24,dy[i]/Math.sqrt(degree)));
      }
    }
  }
  if(!anchored)roundOverview(xy);
  return {xy,offsets,links};
}
