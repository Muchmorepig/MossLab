'use strict';

// All colours and geometry are bundled with the app. The clock is local:
// there is no location request, network lookup or continuously animated scene.
window.mossForest=(()=>{
  const phases={
    dawn:{
      sky:['#b8d1cc','#eeeede','#f7f6ed'], haze:'#fff1c7ed', halo:'#fff8dccc',
      disk:'#fffef0', mist:'#f5f6ea', stars:0, height:167,
      ridges:['#bdcfc4','#a0bcb2','#84a9a0','#639086','#42756e','#285953','#1f4944','#103631']
    },
    day:{
      sky:['#a0ccd7','#d9ebeb','#f2f7f0'], haze:'#fffddcbf', halo:'#fffff8d8',
      disk:'#fffffd', mist:'#eaf6f6', stars:0, height:100,
      ridges:['#b0d1c9','#98beb4','#7eaba8','#529689','#3d7c71','#256053','#164743','#103733']
    },
    dusk:{
      sky:['#746886','#edaa83','#f5ce9d'], haze:'#ffb764e8', halo:'#ffda99df',
      disk:'#fff0c7', mist:'#f8c099', stars:0, height:210,
      ridges:['#cc9482','#b18178','#946e72','#755d68','#514e5a','#344454','#243641','#122936']
    },
    night:{
      sky:['#122933','#315456','#96a99a'], haze:'#d0dfba43', halo:'#dae7ce54',
      disk:'#e9f2db', mist:'#a1b7ad', stars:1, height:167,
      ridges:['#526f70','#426361','#405f61','#2d5254','#24484a','#163837','#132e30','#0a2224']
    }
  };
  const anchors=[
    [0,'night'],[270,'night'],[360,'dawn'],[450,'dawn'],[570,'day'],
    [960,'day'],[1050,'dusk'],[1125,'dusk'],[1215,'night'],[1440,'night']
  ];
  function mode(value) {
    return ['theme','base','natural','dawn','day','dusk','night'].includes(value)?value:'theme';
  }
  function lighting(value,dark,now,reduce){
    const choice=mode(value);
    if(choice!=='natural'){
      const phase=choice==='theme'?(dark?'night':'base'):choice;
      return [phase,phase,0];
    }
    const minute=now.getHours()*60+now.getMinutes();
    const index=anchors.findIndex(([m])=>m>minute);
    const [lo,a]=anchors[index-1],[hi,b]=anchors[index];
    if(a===b||minute===lo)return [a,a,0];
    const f=(minute-lo)/(hi-lo), t=f*f*(3-2*f);
    if(!reduce)return [a,b,t];
    const phase=t<.5?a:b;
    return [phase,phase,0];
  }
  function isNight(appearance,value,dark,now=new Date()){
    const [a,b,t]=lighting(value,dark,now);
    const phase=t<.5?a:b;
    return phase==='night'||(!appearance?.image&&(appearance?.scene==='aurora'||
      (appearance?.scene==='stars'&&phase!=='day'&&phase!=='dawn')));
  }
  function colors(value,dark,now=new Date(),reduce=false){
    const [a,b,t]=lighting(value,dark,now,reduce);
    if(!t)return phases[a]||phases.dawn;
    const mix=(x,y)=>x+(y-x)*t;
    const blend=(x,y)=>{
      if(Array.isArray(x))return x.map((v,i)=>blend(v,y[i]));
      if(typeof x==='number')return mix(x,y);
      let hex='#';
      for(let i=1;i<x.length;i+=2){
        const part=color=>parseInt(color.slice(i,i+2),16);
        hex+=Math.round(mix(part(x),part(y))).toString(16).padStart(2,'0');
      }
      return hex;
    };
    return Object.fromEntries(Object.keys(phases[a]).map(k=>[k,blend(phases[a][k],phases[b][k])]));
  }

  function draw(canvas,scene,dark,unmasked=false){
    const box=canvas.getBoundingClientRect(),w=box.width||canvas.parentElement.clientWidth,h=box.height||canvas.parentElement.clientHeight;
    if(!w||!h)return;
    const d=Math.min(2,canvas.ownerDocument.defaultView?.devicePixelRatio||1,3000/w,2000/h), W=1024,H=592;
    const wide=unmasked||canvas.id==='mtWorkspaceForest'||canvas.id==='mtLiveForest'||canvas.id==='mlDeskForest'||canvas.id==='mlHomeForest'&&canvas.clientWidth<880;
    canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);
    const c=canvas.getContext('2d'),ratio=w/h*H/W;
    if(!c)return;
    c.scale(canvas.width/W,canvas.height/H);
    let seed=1298;
    const alpha=(a,b)=>Math.round(a+(b-a)*scene.stars).toString(16).padStart(2,'0');
    const rnd=()=> (seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296,
    base=dark?'#121a1b':'#f6f8f5',
    grad=(g,...stops)=>{stops.forEach((s,i)=>g.addColorStop(i/(stops.length-1),s));return g},
    fill=(v)=>{c.fillStyle=v;c.fillRect(0,0,W,H)},
    circle=(x,y,r,v)=>{c.beginPath();c.ellipse(x,y,r/ratio,r,0,0,Math.PI*2);c.fillStyle=v;c.fill()},
    haze=(x,y,rx,ry,rgba)=>{c.save();c.translate(x,y);c.scale(rx,ry);c.fillStyle=grad(c.createRadialGradient(0,0,0,0,0,1),rgba,rgba.slice(0,7)+'00');c.fillRect(-1,-1,2,2);c.restore()};
    fill(grad(c.createLinearGradient(0,0,0,410),...scene.sky));
    haze(813,scene.height+12,288/ratio,280,scene.haze);
    haze(813,scene.height,97/ratio,97,scene.halo);
    circle(813,scene.height,34,scene.disk);
    for(let i=0;i<94;i++){
      const x=430+rnd()*595,y=rnd()*216;
      if(scene.stars&&Math.hypot((x-813)*ratio,y-scene.height)>48){
        c.globalAlpha=scene.stars*(.2+rnd()*.5);circle(x,y,.3+rnd()*.63,'#fafff3')
      }
    }
    c.globalAlpha=1;seed=239811;
    // Midpoint displacement adds rough stone edges at several scales.
    const crags=(anchors,amp)=>{
      const a=[];
      function join(x,y,u,v){
        if(u-x<1.3){a.push([x,y]);return}
        const k=.38+.24*rnd(),s=x+k*(u-x),t=y+k*(v-y)+(rnd()+rnd()-1)*amp*Math.pow(u-x,.63);
        join(x,y,s,t);join(s,t,u,v)
      }
      for(let i=2;i<anchors.length;i+=2)join(anchors[i-2],anchors[i-1],anchors[i],anchors[i+1]);
      return a
    };
    // An uneven fir, with a bent leader and ragged layered boughs.
    function fir(x,y,size){
      c.save();c.translate(x,y+2);c.scale(size/Math.sqrt(ratio),size);
      const wind=rnd()*.064-.032,spread=.128+rnd()*.091;
      c.beginPath(); c.moveTo(-.012,.02);c.lineTo(wind,-1);c.lineTo(.014,.02);c.fill();
      for(let side of [-1,1]){
          c.beginPath();
          for(let t=.04;t<.97;t+=.034+rnd()*.048){
            const stem=wind*(1-t),l=spread*(.15+.92*t)*(.41+.81*rnd()),tilt=.025+.69*l;
            c.moveTo(stem-side*.009,t-1-.041);
            for(let i=1;i<=6;i++){
              const k=i/6;c.lineTo(stem+side*l*k,t-1-.041+(tilt+.027)*k-(k*k)*.022-rnd()*.016)
            }
            for(let i=6;i>=0;i--){
              const k=i/6;c.lineTo(stem+side*(l*k+.012*rnd()),t-1+tilt*k+rnd()*.045)
            }
          }
          c.fill()
      }
      c.restore()
    }
    const ridges=[
    [392,327,533,244,590,263,651,208,694,224,736,257,774,251,815,276,855,248,896,230,939,193,970,208,1028,158],
    [388,251,469,231,541,267,590,260,655,298,683,284,714,302,768,321,809,296,873,282,905,265,935,264,994,211,1028,225],
    [381,310,502,269,542,277,628,228,662,253,698,271,747,327,811,352,883,391,960,393,1028,414],
    [400,369,511,342,582,397,642,411,730,385,778,363,813,355,863,316,909,304,941,286,975,292,1028,253],
    [377,327,485,365,583,344,645,370,687,394,728,405,779,440,840,452,907,488,988,481,1028,469],
    [373,547,575,515,666,481,729,488,811,451,875,429,959,372,1028,348],
    [400,558,548,533,608,485,660,504,729,546,827,592,938,616,1028,660],
    [420,636,618,658,782,599,858,553,917,530,955,505,1028,472]
    ];
    // The launcher reserves its left edge for actions. The workspace
    // continues each ridge through the file tree and all document panes.
    const left=wide?-8:380;
    if(wide){
      const slopes=[
        [-8,194,82,253,149,242,240,286,280,268],
        [-8,265,56,234,120,258,194,239,273,271],
        [-8,255,73,287,146,319,248,310,314,333],
        [-8,325,74,332,172,365,253,336,325,371],
        [-8,321,89,347,151,379,238,391,283,379],
        [-8,414,111,432,178,469,267,502,321,486],
        [-8,438,62,459,128,489,249,526,305,555],
        [-8,497,82,541,167,568,232,598,316,607]
      ];
      slopes.forEach((points,i)=>ridges[i].unshift(...points));
    }
    ridges.forEach((line,j)=>{
      const path=crags(line,[1.2,.94,1.36,1,.81,.51,.45,.4][j]),ink=scene.ridges[j],sky=scene.mist;
      c.fillStyle=ink;
      c.beginPath();c.moveTo(left,H+120);for(const [x,y] of path)c.lineTo(x,y);
      c.lineTo(1030,H+120);c.fill();
      let next=0;
      for(const [x,y] of path){
        if(j<2||x<next)continue;
        let s=[0,0,2.7,7,11,26,44,81][j]*(.37+.83*rnd())*(.84+.23*Math.sin(x/23));
        if(j===7&&x>925)s*=1.3;
        if(s<12){
          c.beginPath();c.moveTo(x-s*.19,y+2);c.lineTo(x,y-s);c.lineTo(x+s*.22,y+2);c.fill()
        }else fir(x,y,s);
        next=x+.085*s+.118*s*rnd()
      }
      if(j===7){fir(888,548,94);fir(971,500,166);fir(1012,482,126);return}
      let wash=grad(c.createLinearGradient(0,[225,283,253,302,379,403,475][j],0,[330,375,390,453,508,576,602][j]),sky+'00',sky+alpha(80,38),sky+alpha(187,98));
      c.fillStyle=wash;c.fillRect(left,0,1040-left,H);
      for(let i=0;i<12;i++){
        const x=476+rnd()*627,y=[265,302,339,392,448,541,592][j]+20*(rnd()-.5)+Math.sin(x/61+j)*16;
        haze(x,y,80+rnd()*160,9+rnd()*39,sky+alpha(33,13))
      }
    });
    const paper=canvas.ownerDocument.createElement('canvas');paper.width=paper.height=180;
    const p=paper.getContext('2d'),pixels=p.createImageData(180,180);
    for(let i=0;i<pixels.data.length;i+=4){
      const n=rnd()>.5?255:0;pixels.data[i]=pixels.data[i+1]=pixels.data[i+2]=n;pixels.data[i+3]=rnd()*(dark?6:9);
    }
    p.putImageData(pixels,0,0);fill(c.createPattern(paper,'repeat'));
    if(unmasked)return;
    if(wide){
      // Let the mountain silhouettes show near the bottom. Fine print and
      // toolbar labels in the sky region stay on the theme's paper colour.
      fill(grad(c.createLinearGradient(0,0,0,H),base+'bd',base+'82',base+'26',base+'00'));
    }else{
      fill(grad(c.createLinearGradient(415,0,795,0),base,base+'ed',base+'a5',base+'39',base+'00'));
    }
  }

  const scenes=new Set(['forest','sea','stars','aurora','dune','snow','moss','fern','ginkgo','bamboo']);
  const jpeg='data:image/jpeg;base64,';
  function artwork(appearance){
    const image=appearance?.image;
    if(typeof image==='string'&&image.startsWith(jpeg))return {source:image};
    const scene=scenes.has(appearance?.scene)?appearance.scene:'forest';
    const art=appearance?.art==='print'?'print':'ink';
    return {scene,art,source:'/scenes/'+scene+'-'+art+'.webp'};
  }

  // All visible surfaces share decoded images. A temporary blob URL keeps
  // personal photos local without broadening the application's image CSP.
  const images=new Map(),pending=new WeakMap();
  function load(source){
    if(images.has(source)){
      const cached=images.get(source);
      images.delete(source);
      images.set(source,cached);
      return cached;
    }
    const task=new Promise((resolve,reject)=>{
      const img=new Image();
      let url;
      if(source.startsWith(jpeg)){
        const data=atob(source.slice(jpeg.length));
        const bytes=new Uint8Array(data.length);
        for(let i=0;i<data.length;i++)bytes[i]=data.charCodeAt(i);
        url=URL.createObjectURL(new Blob([bytes],{type:'image/jpeg'}));
      }
      img.onload=img.onerror=()=>{
        if(url)URL.revokeObjectURL(url);
        if(img.naturalWidth)resolve(img);
        else reject(new Error('Scene unavailable'));
      };
      img.src=url||source;
    });
    task.catch(()=>{if(images.get(source)===task)images.delete(source)});
    if(images.size>=12)images.delete(images.keys().next().value);
    images.set(source,task);
    return task;
  }

  // Saturation, brightness, sepia, hue rotation, and the Milky Way's
  // strength above the daytime sky. Use the forest's smooth local clock.
  const filters={base:[1,1,0,0,1],dawn:[.72,1.05,0,0,.27],day:[.91,1.13,0,0,0],
    dusk:[1,1,.22,-14,.77],night:[.4,.61,0,0,1]};
  const washes={
    dawn:[[0,'#f1cfe83b'],[.66,'#ffedc643'],[1,'#57839014']],
    day:[[0,'#bde4ed4d'],[1,'#fffbdc23']],
    dusk:[[0,'#88516f55'],[.55,'#f9a16366'],[1,'#65344469']],
    night:[[0,'#08192e99'],[.57,'#15355d89'],[1,'#06133197']]
  };
  const skyWashes={
    dawn:[[.03,'#435d876e'],[.6,'#fff9f309'],[.75,'#ffdbbe56'],[.9,'#ffdbbe00']],
    dusk:[[0,'#3c416059'],[.47,'#d8829642'],[.76,'#ffa4728c'],[.95,'#ffa47200']],
    night:[[0,'#0216343d'],[.59,'#02163400']]
  };
  function illustration(canvas,art,light,dark,picture,daylight,fit){
    const w=canvas.clientWidth||canvas.width,h=canvas.clientHeight||canvas.height;
    if(!w||!h)return;
    const d=Math.min(2,canvas.clientWidth?canvas.ownerDocument.defaultView?.devicePixelRatio||1:1,3000/w,2000/h);
    canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);
    const c=canvas.getContext('2d');
    if(!c)return;
    c.scale(canvas.width/w,canvas.height/h);
    const [a,b,t]=light,stars=art.scene==='stars',print=art.art==='print';
    const [sat,brightness,sepia,hue,opacity]=filters[a].map((v,i)=>v+(filters[b][i]-v)*t);
    const night=(a==='night'?1-t:0)+(b==='night'?t:0);
    const panorama=w/h>2.25,contain=fit==='contain';
    const anchorX=stars ? .64 : art.scene==='bamboo' ? .76 : .62;
    const anchorY=stars ? (print ? .85 : .79) : art.scene==='moss' ? (print ? 0 : .44) : .5;
    function layer(img,alpha,filter){
      const iw=img.naturalWidth,ih=img.naturalHeight;
      const scale=contain?Math.min(w/iw,h/ih):Math.max(w/iw,h/ih);
      const x=(w-iw*scale)*(contain ? .5 : anchorX),y=(h-ih*scale)*(panorama&&!contain?anchorY:.5);
      c.globalAlpha=alpha;c.filter=filter;
      c.drawImage(img,x,y,iw*scale,ih*scale);
    }
    if(daylight)layer(daylight,1,'none');
    if(picture){
      const filter=stars?'saturate('+(1+.04*night)+') brightness('+(1-.12*night)+')':
        'saturate('+sat+') brightness('+brightness+') sepia('+sepia+') hue-rotate('+hue+'deg)';
      layer(picture,stars?opacity:1,a==='base'||(stars&&!night)?'none':filter);
    }
    c.filter='none';
    if(contain&&picture&&!stars){
      const scale=Math.min(w/picture.naturalWidth,h/picture.naturalHeight);
      const width=picture.naturalWidth*scale,height=picture.naturalHeight*scale;
      c.beginPath();c.rect((w-width)/2,(h-height)/2,width,height);c.clip();
    }
    for(const [phase,alpha] of [[a,1-t],[b,t]]){
      const stops=(stars?skyWashes:washes)[phase];
      if(!alpha||!stops)continue;
      const wash=c.createLinearGradient(0,0,0,h);
      for(const [at,color] of stops)wash.addColorStop(at,color);
      c.globalAlpha=alpha;
      c.globalCompositeOperation=phase==='night'&&!stars?'multiply':'source-atop';
      c.fillStyle=wash;c.fillRect(0,0,w,h);
    }
    c.globalAlpha=1;c.globalCompositeOperation='source-over';
    if(fit)return;
    // The launcher is full strength, while the workspace and MossLab
    // surfaces already use contrast masks and the shared opacity slider.
    const base=dark?(stars?'#101d32':'#121a1b'):'#f6f8f5';
    const left=['mtForest','mtStartForest','mlHomeForest'].includes(canvas.id)||!!canvas.parentElement?.classList.contains('study-scene');
    const mist=left?c.createLinearGradient(w*.35,0,w*.78,0):c.createLinearGradient(0,0,0,h);
    const stops=left?['ff','ed','a5','39','00']:['85','52','17','00'];
    stops.forEach((alpha,i)=>mist.addColorStop(i/(stops.length-1),base+alpha));
    c.fillStyle=mist;c.fillRect(0,0,w,h);
  }

  async function render(canvas,art,light,dark,forest,fit){
    pending.delete(canvas);
    if(art.scene==='forest'&&art.art==='ink'){
      draw(canvas,forest,dark,!!fit);
      return;
    }
    const token={};
    pending.set(canvas,token);
    const [a,b]=light,stars=art.scene==='stars';
    const day=stars&&(filters[a][4]<1||filters[b][4]<1);
    const sky=!stars||a!=='day'||b!=='day';
    try{
      const [picture,daylight]=await Promise.all([sky?load(art.source):null,day?load('/scenes/stars-day.webp'):null]);
      if(pending.get(canvas)!==token||canvas.isConnected===false)return;
      illustration(canvas,art,light,dark,picture,daylight,fit);
    }catch{
      if(pending.get(canvas)===token&&canvas.isConnected!==false)draw(canvas,forest,dark);
    }
  }
  function preview(canvas,appearance,value,dark,fit='cover'){
    const now=new Date(),reduce=window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    return render(canvas,artwork(appearance),lighting(value,dark,now,reduce),dark,colors(value,dark,now,reduce),fit);
  }

  function mount(){
    const home=$('mtHome'),landscape=$('mtForest'),panel=$('mtWorkspace');
    const start=landscape.cloneNode(),live=landscape.cloneNode(),wide=landscape.cloneNode();
    start.id='mtStartForest';live.id='mtLiveForest';
    $('termScreen').after(live);
    $('termStart').append(start);
    wide.id='mtWorkspaceForest';
    $('mtStage').append(wide);
    const motion=window.matchMedia('(prefers-reduced-motion: reduce)');
    let choice='theme',timer,frame,host=window,art=artwork(),lastNight,followScene=false;
    const canvases=new Set([landscape,start,live,wide]);
    // Only one MossLab surface is visible. Reuse this clock and release the
    // backing store of hidden surfaces through the same resize observer.
    for(const [id,owner] of [['mlHomeForest','landing'],['mlDeskForest','desk']]){
      const canvas=landscape.cloneNode();
      canvas.id=id;
      $(owner).append(canvas);
      canvases.add(canvas);
    }
    const previous=new WeakMap();
    function paint(){
      clearTimeout(timer);
      const dark=['dark','night-flat','one-dark-pro'].includes(document.documentElement.dataset.theme);
      const now=new Date(),scene=colors(choice,dark,now,motion.matches);
      const light=lighting(choice,dark,now,motion.matches);
      const dim=isNight(art,choice,dark,now);
      const changed=choice==='natural'&&lastNight!==undefined&&lastNight!==dim;
      lastNight=dim;
      home.classList.toggle('mt-dim',dim);
      let visible=false;
      for(const canvas of canvases){
        if(!canvas.clientWidth||!canvas.clientHeight){
          // A 4K launcher should not keep its backing store during a long
          // terminal session. A resize notification repaints it on return.
          pending.delete(canvas);
          previous.delete(canvas);
          if(canvas.width>1||canvas.height>1)canvas.width=canvas.height=1;
          continue;
        }
        if(canvas.ownerDocument.hidden)continue;
        visible=true;
        const base=canvas===landscape?dim:dark;
        const key=[canvas.clientWidth,canvas.clientHeight,canvas.ownerDocument.defaultView?.devicePixelRatio,base,...light].join('/');
        if(previous.get(canvas)===key)continue;
        render(canvas,art,light,base,scene);
        previous.set(canvas,key);
      }
      if(choice==='natural'&&(visible||(followScene&&!document.hidden))){
        timer=setTimeout(paint,60000-now.getSeconds()*1000-now.getMilliseconds()+20);
      }
      if(changed)window.dispatchEvent(new Event('mossscenetime'));
    }
    function schedule(){
      // A detached WebView can remain visible after MossLab is minimized.
      if(!host.closed)host.cancelAnimationFrame(frame);
      const active=[...canvases].find(c=>!c.ownerDocument.hidden && c.clientWidth);
      host=active?.ownerDocument.defaultView||window;
      frame=host.requestAnimationFrame(paint);
    }
    const size=new ResizeObserver(schedule);
    for(const canvas of canvases)size.observe(canvas);
    // The home and desk banners use the same scene, clock and cache. Release
    // detached banners immediately, even during a pending image decode.
    const banners=new Set();
    window.mossStudy={draw(){
      for(const c of banners){
        if(c.isConnected)continue;
        size.unobserve(c);pending.delete(c);previous.delete(c);
        canvases.delete(c);banners.delete(c);
      }
      for(const c of document.querySelectorAll('.study-scene canvas')){
        if(banners.has(c))continue;
        banners.add(c);canvases.add(c);size.observe(c);
      }
      schedule();
    }};
    window.mossStudy.draw();
    window.addEventListener('mossthemechange',schedule);
    motion.addEventListener('change',schedule);
    document.addEventListener('visibilitychange',schedule);
    window.addEventListener('focus',schedule);
    function update(time,strength,appearance){
      const next=artwork(appearance);
      if(next.source!==art.source||choice!==mode(time)){
        lastNight=undefined;
        for(const canvas of canvases){
          previous.delete(canvas);
          pending.delete(canvas);
        }
      }
      art=next;
      choice=mode(time);
      followScene=!!appearance?.followScene;
      panel.style.setProperty('--mt-forest-opacity',String(strength*.0013));
      schedule();
    }
    // Share the clock and palette, but draw at each window's own size and DPI.
    update.attach=doc=>{
      const canvas=wide.cloneNode(), observer=new doc.defaultView.ResizeObserver(schedule);
      doc.body.append(canvas);
      canvases.add(canvas);
      observer.observe(canvas);
      doc.addEventListener('visibilitychange',schedule);
      return ()=>{
        doc.removeEventListener('visibilitychange',schedule);
        observer.disconnect();
        pending.delete(canvas);
        canvases.delete(canvas);
        canvas.remove();
        schedule();
      };
    };
    return update;
  }
  return {mount,mode,colors,preview,isNight};
})();
