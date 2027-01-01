'use strict';

// Research figures share the existing launch-authorized, read-only preview
// endpoint. Mounting a record never contacts a file server or opens a file.
window.studyFigures=(()=>{
  const tr=(zh,en)=>document.documentElement.lang.startsWith('en')?en:zh;
  const ext=r=>r.path.split('.').at(-1).toLowerCase();
  const supports=r=>!!r?.path && (/^(pdf|png|jpe?g|webp|tsv|csv|tab)$/.test(ext(r)) ||
    (!!r.location?.host && /^(svg|tiff?)$/.test(ext(r))));
  const filename=r=>r.path.split('/').at(-1);
  const title=r=>filename(r)+' · v'+r.version;
  function node(tag,text='',cls=''){
    const el=document.createElement(tag); el.textContent=text;
    if(cls)el.className=cls;
    return el;
  }
  function button(text,fn,cls=''){
    const b=node('button',text,cls); b.type='button'; b.onclick=fn; return b;
  }
  function select(label,entries,change){
    const menu=node('select'); menu.translate=false; menu.setAttribute('aria-label',label);
    for(const [i,text] of entries.entries())menu.add(new Option(text,String(i)));
    menu.onchange=()=>change(menu.selectedIndex);
    return menu;
  }

  // Split only two complete, aligned runs of uniquely labelled time points.
  // Otherwise preserve the table's columns exactly as a single profile.
  function series(headers){
    const parsed=headers.map(h=>h.match(/^(.+?)[_.\s-]+((?:d|day)?\d+(?:\.\d+)?(?:d|h|day|days)?)$/i));
    const n=headers.length/2;
    if(n>=2 && Number.isInteger(n) && parsed.every(Boolean) && parsed[0][1]!==parsed[n][1] &&
      parsed.every((m,i)=>m[1]===parsed[i<n?0:n][1] && m[2]===parsed[i%n][2])){
      return [0,n].map(start=>({start,name:parsed[start][1],labels:parsed.slice(start,start+n).map(m=>m[2])}));
    }
    return [{start:0,name:'',labels:headers}];
  }
  const number=s=>/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s) && Number.isFinite(+s);
  function matrix(rows){
    const fail=()=>{throw Error(tr('请使用有表头的数值矩阵，至少两列样本，可附首列行名和 module 列。','Use a header and at least two numeric sample columns. Row names and a module column are optional.'))};
    if(rows.length<2)fail();
    const headers=rows[0].map(s=>s.trim()), data=rows.slice(1);
    if(data.some(row=>row.length!==headers.length))fail();
    const mod=headers.findIndex(h=>/^(module|cluster|模块|分组)$/i.test(h));
    const cols=headers.map((_,i)=>i).filter(i=>i!==mod);
    const first=cols[0];
    if(!headers[first] || /^(id|name|gene|peak|feature|region|row|基因|区域)([ _.-]?id)?$/i.test(headers[first]) ||
      data.every(row=>!number(row[first].trim())))cols.shift();
    const names=cols.map(i=>headers[i]);
    if(cols.length<2 || names.some(h=>!h || h.length>255) || new Set(names).size!==cols.length)fail();
    if(cols.length>100 || data.length>50000 || data.length*cols.length>500000)
      throw Error(tr('图表支持最多 100 列、5 万行和 50 万个数值。请筛选后另存。','Filter the matrix to at most 100 columns, 50,000 rows and 500,000 values.'));
    const modules=new Map();
    for(const row of data){
      const key=mod<0?tr('全部行','All rows'):row[mod].trim();
      if(!key || key.length>255)fail();
      if(!modules.has(key))modules.set(key,{name:key,rows:[],means:cols.map(()=>0)});
      if(modules.size>48)throw Error(tr('模块超过 48 个，请先筛选。','Filter to at most 48 modules.'));
      const group=modules.get(key);
      const raw=cols.map(i=>{
        const text=row[i].trim(); if(!number(text))fail(); return +text;
      });
      // Normalize first to avoid overflow in the sample variance calculation.
      const scale=Math.max(...raw.map(Math.abs))||1;
      const unit=raw.map(x=>x/scale);
      const mean=unit.reduce((a,b)=>a+b,0)/unit.length;
      const sd=Math.sqrt(unit.reduce((s,v)=>s+(v-mean)**2,0)/(unit.length-1));
      const z=unit.map((v,i)=>{
        const value=sd>0?(v-mean)/sd:0;
        group.means[i]+=value;
        return value;
      });
      group.rows.push(z);
    }
    const groups=[...modules.values()];
    for(const g of groups)g.means=g.means.map(y=>y/g.rows.length);
    return {headers:names,series:series(names),groups,count:data.length};
  }
  let parser;
  async function readMatrix(data,kind){
    if(!window.Papa)await (parser??=new Promise((resolve,reject)=>{
      const script=node('script'); script.src='/papaparse.js'; script.onload=resolve;
      script.onerror=()=>{parser=null;reject(Error(tr('无法加载表格组件。','Table viewer unavailable.')))};
      document.head.append(script);
    }));
    const text=new TextDecoder('utf-8',{fatal:true}).decode(data);
    const parsed=window.Papa.parse(text,{delimiter:kind==='csv'?'':'\t',delimitersToGuess:[',',';','\t'],skipEmptyLines:'greedy',preview:50002});
    if(parsed.errors.length)throw Error(tr('表头或分隔符无效，请核对原表。','Check the header, separators and quoted cells.'));
    return matrix(parsed.data);
  }

  const palette=['#15556a','#227b86','#5da7aa','#b4d5cd','#f8f4e7','#f8d0a2','#ed9861','#d15f38','#943824'];
  const ramp=Array.from({length:101},(_,i)=>{
    const n=Math.min(7,Math.floor(i*.08)),f=i*.08-n;
    return '#'+[1,3,5].map(k=>{
      const a=parseInt(palette[n].slice(k,k+2),16),b=parseInt(palette[n+1].slice(k,k+2),16);
      return Math.round(a+(b-a)*f).toString(16).padStart(2,'0');
    }).join('');
  });
  const shade=z=>ramp[Math.max(0,Math.min(100,Math.round(50+25*z)))];
  // Keep the plot paper, palette and scale fixed across application themes.
  function draw(table,trend,index,onSelect){
    const canvas=node('canvas','','sf-plot'), ctx=canvas.getContext('2d');
    const {series,groups}=table, group=groups[index], n=series[0].labels.length;
    const height=trend?278:Math.max(278,100+groups.length*22);
    canvas.width=1120; canvas.height=2*height;
    ctx.scale(2,2); ctx.fillStyle='#fff'; ctx.fillRect(0,0,560,height);
    function label(text,x,y,width,align='center',bold=false){
      ctx.textAlign=align;ctx.fillStyle=bold?'#1d382f':'#49635c';
      ctx.font=(bold?'600 15':'14')+'px Arial, sans-serif';
      let value=text;
      if(ctx.measureText(value).width>width){
        while(value.length && ctx.measureText(value+'…').width>width)value=value.slice(0,-1);
        value+='…';
      }
      ctx.fillText(value,x,y,width);
    }
    function path(points,color,width=1,dash=[]){
      ctx.beginPath(); ctx.strokeStyle=color;ctx.lineWidth=width;ctx.setLineDash(dash);
      points.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.stroke();
    }
    function ticks(labels,x0,width,offset=0){
      const step=Math.max(1,Math.ceil(labels.length*32/width));
      labels.forEach((s,i)=>{
        if(i%step===0)label(s,x0+(i+offset)*width/(n-1+offset*2),height-33,width*step/n-1);
      });
    }
    if(trend){
      const max=Math.max(2,Math.ceil(Math.max(...group.means.map(Math.abs))));
      const xx=i=>45+474*i/(n-1), yy=z=>131-z*91/max;
      for(let k=-2;k<=2;k++){
        const y=yy(max*k/2);
        label(String(max*k/2),36,y+5,34,'right');
        path([[45,y],[519,y]],k?'#dfe7e4':'#99aba8',1,k?[]:[4,3]);
      }
      label('Z-score',10,19,75,'left');
      series.forEach(({start,name},i)=>{
        const color=i?'#c76635':'#197d83', dash=i?[6,4]:[];
        const points=group.means.slice(start,start+n).map((v,j)=>[xx(j),yy(v)]);
        path(points,color,2.4,dash);
        for(const [x,y] of points){
          ctx.fillStyle=color;ctx.beginPath();
          if(i)ctx.rect(x-3.5,y-3.5,7,7);else ctx.arc(x,y,4,0,Math.PI*2);
          ctx.fill();ctx.strokeStyle='white';ctx.lineWidth=1;ctx.setLineDash([]);ctx.stroke();
        }
        const l=210+i*174;
        path([[l,14],[l+27,14]],color,2.4,dash);
        label(name||group.name,l+34,19,130,'left',true);
      });
      ticks(series[0].labels,45,474);
      label(group.name+' · n = '+group.rows.length,280,270,520);
    }else{
      const left=groups.some(g=>g.name.length>3)?78:40, width=Math.floor((550-left-16*(series.length-1))/series.length);
      const bands=groups.map((g,i)=>{
        const top=28+Math.floor(i*(height-82)/groups.length);
        const h=Math.floor((i+1)*(height-82)/groups.length)+26-top;
        label(g.name,left-10,top+h/2+5,left-12,'right',true);
        return {top,h};
      });
      series.forEach(({start,name,labels},s)=>{
        const leftX=left+s*(width+16);
        label(name,leftX+width/2,19,width,'center',true);
        groups.forEach(({rows},i)=>{
          const {top,h}=bands[i];
          // Dense matrices use consecutive row bins, never a prefix sample.
          const bins=Math.min(h*2,rows.length);
          for(let j=0;j<bins;j++){
            const a=Math.floor(j*rows.length/bins),b=Math.floor((j+1)*rows.length/bins);
            for(let t=0;t<n;t++){
              let sum=0;
              for(let r=a;r<b;r++)sum+=rows[r][start+t];
              ctx.fillStyle=shade(sum/(b-a));
              const x=Math.round(t*width/n),y=Math.round(j*h*2/bins)/2;
              ctx.fillRect(leftX+x,top+y,Math.round((t+1)*width/n)-x,Math.round((j+1)*h*2/bins)/2-y);
            }
          }
        });
        ticks(labels,leftX,width,.5);
      });
      label('Z-score',147,height-7,80,'left');label('−2',225,height-7,30);
      ramp.forEach((c,i)=>{ctx.fillStyle=c;ctx.fillRect(242+1.5*i,height-16,1.5,9)});
      label('+2',413,height-7,30);
      canvas.onclick=e=>{
        const box=canvas.getBoundingClientRect(), y=(e.clientY-box.top)*height/box.height;
        const i=bands.findIndex(b=>y>=b.top && y<b.top+b.h);
        if(i>=0)onSelect(i);
      };
      canvas.classList.add('sf-clickable');
    }
    canvas.setAttribute('aria-label',trend?group.name+' · '+table.headers.map((h,i)=>h+' '+group.means[i].toFixed(3)).join(', '):
      tr('热图，选择模块查看趋势','Heatmap. Select a module to view its trend.'));
    return canvas;
  }

  // Store only explicit, bounded, rasterized thumbnails. No raw paths, SVG,
  // sample matrix, login material or previews without a matching digest.
  const cacheName='moss.study.thumbnails.v1';
  const key=r=>JSON.stringify([r.project,r.id,r.version,r.created,r.fingerprint]);
  function saved(){
    try{
      const values=JSON.parse(localStorage.getItem(cacheName)||'[]');
      return values.filter(v=>typeof v.key==='string' && typeof v.src==='string' && v.src.length<=240000 && /^data:image\/jpeg;base64,[\w+/=]+$/.test(v.src)).slice(0,8);
    }catch{return []}
  }
  function thumbURL(pin){
    // The native CSP allows revocable blob URLs rather than data: images.
    const pixels=Uint8Array.from(atob(pin.src.split(',')[1]),c=>c.charCodeAt(0));
    return URL.createObjectURL(new Blob([pixels],{type:'image/jpeg'}));
  }
  function remember(r,pixels){
    const values=saved().filter(v=>v.key!==key(r));
    if(pixels){
      const w=pixels.naturalWidth||pixels.width,h=pixels.naturalHeight||pixels.height;
      const scale=Math.min(1,720/w,480/h);
      const c=node('canvas');c.width=Math.max(1,Math.round(w*scale));c.height=Math.max(1,Math.round(h*scale));
      const ctx=c.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,c.width,c.height);
      ctx.drawImage(pixels,0,0,c.width,c.height);
      const src=c.toDataURL('image/jpeg',.78);
      if(!src.startsWith('data:image/jpeg;') || src.length>240000)throw Error();
      values.unshift({key:key(r),src});
    }
    if(values.length)localStorage.setItem(cacheName,JSON.stringify(values.slice(0,8)));
    else localStorage.removeItem(cacheName);
  }

  let session=null;
  function dispose(){
    const s=session;if(!s)return;
    session=null;
    s.close?.();s.primary?.dispose();s.root.replaceChildren();
  }
  function mount(root,record,comparisonDone){
    if(session?.root===root && session.record===record && root.firstChild)return;
    dispose();
    root.replaceChildren();
    if(!record || record.project!==active){
      root.append(node('p',tr('登记研究结果后，在这里查看图表。','Register a result to view it here.'),'sf-note'));return;
    }
    const s=session={root,record,gen:epoch};
    const current=()=>session===s && active===record.project && epoch===s.gen;
    const other=()=>window.resultBook.latest().filter(r=>r.project===record.project && r.id!==record.id && supports(r) && r.bound);
    function show(compare){
      if(!current()||s.close)return;
      const dialog=node('dialog','','sf-dialog'), row=node('div','','sf-bar'), grid=node('div','','sf-grid');
      const caption=compare?tr('并排对照','Compare results'):tr('放大查看','Enlarged view');
      dialog.setAttribute('aria-label',caption); row.append(node('strong',caption));
      let secondary;
      grid.append(s.primary.card);
      if(compare){
        const choices=other();
        if(!choices.length){root.append(s.primary.card);return}
        grid.classList.add('sf-pair');
        const choose=i=>{
          secondary?.dispose();
          secondary=panel(choices[i],true);
          grid.replaceChildren(s.primary.card,secondary.card);
        };
        row.append(select(tr('对照结果','Comparison result'),choices.map(r=>r.path+' · v'+r.version),choose));
        choose(0);
      }
      row.append(button(tr('关闭','Close'),()=>dialog.close()));
      dialog.append(row,grid);document.body.append(dialog);
      const close=()=>{
        if(s.close!==close)return;
        s.close=null;secondary?.dispose();dialog.remove();
        if(current()){
          if(comparisonDone){dispose();comparisonDone()}
          else root.append(s.primary.card);
        }
      };
      dialog.onclose=close;s.close=close;dialog.showModal();
    }
    function panel(r,secondary=false){
      const card=node('section','','sf-card'),bar=node('div','','sf-bar');
      const wrap=node('div','','sf-wrap'), stage=node('div','','sf-stage');
      const tools=node('div','','sf-tools'), controls=node('div','','sf-tools');
      const status=node('div','','sf-note'), footer=node('div','','sf-footer');
      const file=node('strong',title(r),'sf-name');file.title=r.path;file.translate=false;
      const source=button(tr('查看来源','Source'),()=>{if(current())window.resultBook.showRecord(r,source)},'sf-source');
      const save=button('' ,saveThumb,'sf-thumb'),load=button('',read,'sf-load');
      const auth=!!window.remoteFiles?.authorized;
      const readable=auth && r.bound && supports(r);
      const location=r.location.local?tr('本机','local'):r.location.nas?'NAS':'SSH';
      const loadText=tr('载入预览','Load preview');
      const notice=node('div','','sf-note');notice.setAttribute('role','status');
      status.setAttribute('role','status');
      bar.append(node('h2',tr('关键图表','Key figure')),controls);
      if(!secondary){
        const enlarge=button(tr('放大','Enlarge'),()=>show(false),'sf-enlarge');
        bar.append(enlarge);
      }
      const line=node('div','','sf-bar');
      line.append(file,node('span',location,'sf-note'));wrap.append(line,stage,tools,status,notice);
      footer.append(save,load);
      if(!secondary && other().length)footer.append(button(tr('并排对照','Compare'),()=>show(true),'sf-compare'));
      footer.append(source);
      card.append(bar,wrap,footer);
      let controller,release,content,verified=false;
      let pinned=auth?saved().find(v=>v.key===key(r)):null;
      function thumbState(){
        save.hidden=!pinned && !(verified && content);
        save.textContent=pinned?tr('移除缩略图','Forget thumbnail'):tr('保存缩略图','Save thumbnail');
        save.title=tr('仅在当前浏览器保存最近 8 张缩略图。','Only the last 8 thumbnails are stored in this browser.');
      }
      function saveThumb(){
        try{
          remember(r,pinned?null:content);
          pinned=saved().find(v=>v.key===key(r));thumbState();
          if(!content)empty();
          notice.textContent=pinned?tr('缩略图已保存至当前浏览器。','Thumbnail saved to this browser.'):tr('已移除缩略图。','Thumbnail removed.');
        }catch{notice.textContent=tr('浏览器无法更新缩略图。','The thumbnail could not be updated in this browser.')}
      }
      function stop(){
        controller?.abort();release?.();release=null;
      }
      function empty(){
        stop();stage.replaceChildren();thumbState();
        load.hidden=!readable;load.textContent=loadText;
        const reason=!r.bound?tr('原目录已解除关联。','Original directory is no longer linked.'):
          !auth?tr('请从已授权的桌面窗口查看文件。','Open an authorized desktop window to preview files.'):
          !supports(r)?tr('该格式可在来源记录中查看。','Open the source record for this format.'):
          tr('按需读取原文件，打开课题时不会自动访问目录。','The source file is read only when you request it.');
        if(pinned){
          const url=thumbURL(pinned);
          release=()=>URL.revokeObjectURL(url);
          const thumb=node('img');thumb.alt=title(r);thumb.src=url;stage.append(thumb);
          status.textContent=tr('本机缩略图 · 未核对当前文件','Local thumbnail · current file not checked')+(readable?'':' · '+reason);
        }else{
          const box=node('div','','sf-placeholder');
          box.append(node('strong',ext(r).toUpperCase()),node('span',reason));
          stage.append(box);status.textContent='';
        }
      }
      function plot(data){
        let trend=false,index=0;
        const heat=button(tr('热图','Heatmap'),()=>change(false),'sf-heat');
        const line=button(tr('趋势','Trend'),()=>change(true),'sf-trend');
        const selectGroup=i=>{index=i;change(true)};
        const groups=select(tr('查看模块趋势','Module trend'),data.groups.map(g=>g.name),selectGroup);
        const note=node('span','','sf-note');
        tools.replaceChildren(groups,note);controls.replaceChildren(heat,line);
        function change(next){
          trend=next;groups.selectedIndex=index;
          heat.setAttribute('aria-pressed',String(!trend));line.setAttribute('aria-pressed',String(trend));
          content=draw(data,trend,index,selectGroup);stage.replaceChildren(content);
          note.textContent=(trend?tr('模块均值 · 按列顺序','Module means · column order'):tr('选择热图区域查看趋势','Select a region to see its trend'))+
            ' · '+data.count+' × '+data.headers.length;
          note.title=tr('每行在所有样本间计算 Z 分数，常数行记为 0。密集行合并显示均值。','Row Z-scores use sample SD. Constant rows are zero. Dense rows display binned means.');
          content.title=trend?content.getAttribute('aria-label'):note.title;
        }
        change(false);
      }
      async function read(){
        if(!readable || !current() || load.disabled)return;
        stop();content=null;verified=false;thumbState();stage.replaceChildren();tools.replaceChildren();controls.replaceChildren();
        controller=new AbortController();
        const {signal}=controller, valid=()=>!signal.aborted && current();
        load.disabled=true;status.textContent=tr('正在读取…','Loading…');notice.textContent='';
        try{
          const res=await window.remoteFiles.readResult(r.project,r.location,r.path,signal);
          if(!valid())return;
          const kind=res.headers.get('X-Preview-Kind'), mark=res.headers.get('X-File-Fingerprint');
          const bytes=await res.arrayBuffer();
          if(!valid())return;
          if(Number(res.headers.get('X-File-Size'))>bytes.byteLength)
            throw Error(tr('预览只有文件前段。为避免误读，请筛选后另存为不超过 2 MiB 的矩阵。','The preview is truncated. Filter the matrix to 2 MiB or less.'));
          if(mark && r.fingerprint && mark!==r.fingerprint)
            throw Error(tr('原文件已变化，请核对来源并登记新版本。','The file changed. Check the source and register a new version.'));
          verified=!!mark && mark===r.fingerprint && mark.startsWith('sha256:');
          if(kind==='table'){
            const data=await readMatrix(bytes,ext(r));
            if(!valid())return;
            plot(data);
          }else if(kind==='pdf'){
            const pdf=await import('/pdf.mjs');
            if(!valid())return;
            pdf.GlobalWorkerOptions.workerSrc='/pdf.worker.mjs';
            const task=pdf.getDocument({data:bytes,isEvalSupported:false,useSystemFonts:true,enableXfa:false,maxImageSize:32000000,stopAtErrors:true});
            let render;
            release=()=>{render?.cancel();task.destroy().catch(()=>{})};
            const doc=await task.promise;
            if(!valid())return;
            const page=await doc.getPage(1);
            if(!valid())return;
            const size=page.getViewport({scale:1});
            const viewport=page.getViewport({scale:1800/Math.max(size.width,size.height)});
            const canvas=node('canvas');canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
            canvas.setAttribute('aria-label',title(r));
            render=page.render({canvasContext:canvas.getContext('2d'),viewport});
            await render.promise;
            if(!valid())return;
            content=canvas;stage.append(content);
            tools.append(node('span','PDF · 1 / '+doc.numPages,'sf-note'));
            page.cleanup();render=null;release();release=null;
          }else if(kind==='image'){
            const format=ext(r);
            if(/^tiff?$/.test(format)){
              const canvas=await window.fileContent.tiff(bytes,signal);
              if(!valid())return;
              content=canvas;tools.append(node('span',tr('TIFF 首页','First TIFF page'),'sf-note'));
            }else{
              // SVG is decoded as an inert image, never inserted as markup.
              const mime=({svg:'svg+xml',jpg:'jpeg'})[format]||format;
              const url=URL.createObjectURL(new Blob([bytes],{type:'image/'+mime}));
              release=()=>URL.revokeObjectURL(url);
              const img=node('img');img.alt=title(r);img.src=url;
              await img.decode();
              if(!valid())return;
              content=img;
            }
            stage.append(content);
          }else throw Error(tr('无法显示该文件。','Unsupported file.'));
          status.textContent=verified?tr('与登记版本一致','Matches registered version'):
            tr('当前文件 · 未核对登记版本','Current file · registered version not verified');
          load.textContent=tr('重新载入','Reload');thumbState();
        }catch(err){
          if(valid()){
            stop();content=null;verified=false;empty();
            notice.textContent=tr('预览失败。','Preview failed. ')+err.message;
          }
        }finally{load.disabled=false}
      }
      empty();
      return {card,dispose(){stop();card.remove()}};
    }
    s.primary=panel(record);root.append(s.primary.card);
    if(comparisonDone)show(true);
  }

  // Keep the album metadata-only until the user chooses a file. Thumbnail
  // URLs and any comparison session belong to this one album view.
  function gallery(host,{openDesk}){
    const project=active, gen=epoch, staging=node('div'), urls=[];
    const album=node('div','','sf-album'), bar=node('div','','sf-bar');
    const grid=node('div','','sf-album-grid'), filter=node('input'), hint=node('div','','sf-note');
    let closed=false;
    const live=()=>!closed && project===active && gen===epoch;
    const results=()=>window.resultBook.latest().filter(r=>r.project===project);
    const clear=()=>{for(const url of urls.splice(0))URL.revokeObjectURL(url)};
    const release=()=>{
      closed=true;clear();
      if(session?.root===staging)dispose();
      album.remove();
    };
    const refresh=button(tr('刷新','Refresh'),async()=>{
      if(!live())return;
      refresh.disabled=true;
      try{await window.resultBook.refresh()}
      finally{if(live()){refresh.disabled=false;render()}}
    },'sf-refresh');
    bar.append(node('h2',tr('成果图册','Figure gallery')),refresh,
      button(tr('全部记录','All records'),()=>{if(live())$('allResults').click()},'sf-records'),
      button(tr('登记结果','Register result'),()=>{if(live())$('newResult').click()},'sf-register'));
    filter.type='search';filter.placeholder=tr('搜索文件或研究问题','Search files or research questions');
    filter.setAttribute('aria-label',filter.placeholder);filter.oninput=render;
    hint.setAttribute('role','status');
    const tools=node('div','','sf-bar');tools.append(hint,filter);
    album.append(bar,tools,grid);host.replaceChildren(album);
    function render(){
      if(!live())return;
      clear();grid.replaceChildren();
      const records=results(), needle=(filter.value||'').trim().toLowerCase();
      const items=records.filter(r=>[r.path,r.question].some(v=>v?.toLowerCase().includes(needle)));
      const available=records.filter(r=>r.bound && supports(r)).length;
      const pins=window.remoteFiles?.authorized?saved():[];
      hint.textContent=tr('每个文件仅展示最新记录。缩略图来自本机，未核对当前文件。','Latest records only. Saved thumbnails have not been rechecked against current files.');
      filter.hidden=!records.length;
      if(!items.length){
        grid.append(node('p',!records.length?
          tr('登记一张图或一份数据表，即可在这里回看。','Register a figure or data table to see it here.'):
          tr('没有符合条件的结果。','No matching results.'),'sf-placeholder'));
      }
      for(const r of items){
        const entry=node('article','','sf-entry');
        const tile=button('',()=>{if(live())openDesk(r)},'sf-tile');
        const frame=node('span','','sf-frame');
        const thumbnail=pins.find(p=>p.key===key(r));
        if(thumbnail){
          const url=thumbURL(thumbnail);
          const img=node('img');img.src=url;img.alt=tr('本机缩略图','Saved thumbnail');
          urls.push(url);frame.append(img);
        }else{
          const format=filename(r).includes('.')?ext(r):'';
          frame.append(node('span',/^[a-z0-9]{1,8}$/.test(format)?format.toUpperCase():'FILE','sf-format'));
        }
        const name=node('strong',filename(r),'sf-album-name'), desc=node('span',r.question||tr('待归类','Unassigned'),'sf-question');
        name.translate=false;desc.translate=false;
        const info=node('span','','sf-bar');info.append(name,node('span','v'+r.version,'sf-note'));
        tile.title=r.path;
        tile.setAttribute('aria-label',tr('在研究桌面打开 ','Open in research desk ')+title(r));
        tile.append(frame,info,desc);
        const actions=node('div','','sf-bar');
        const status=!r.bound?tr('目录已变更','Unlinked'):r.location.local?tr('本机','Local'):r.location.nas?'NAS':'SSH';
        actions.append(node('span',status,'sf-note'));
        if(available>1 && supports(r) && r.bound){
          const compare=button(tr('并排对照','Compare'),()=>{
            if(!live())return;
            mount(staging,r,()=>{
              if(!live())return;
              render();
              grid.querySelectorAll('.sf-tile')[items.indexOf(r)]?.focus({preventScroll:true});
            });
          },'sf-compare');
          actions.append(compare);
        }
        const source=button(tr('查看来源','Source'),()=>{
          if(live())window.resultBook.showRecord(r,source);
        },'sf-source');
        actions.append(source);entry.append(tile,actions);grid.append(entry);
      }
    }
    render();
    return release;
  }
  return {mount,dispose,supports,gallery};
})();
