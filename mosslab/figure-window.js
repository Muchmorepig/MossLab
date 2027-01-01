'use strict';

// Only the workbench holds the SSH launch key. A dedicated, single-use channel
// brokers file reads and crops. No terminal bytes, IPC bridge or key in the viewer.
(() => {
  const channelName = token => 'mosslab-figure-' + token;
  const validLayout = value => ['top','side','window'].includes(value);

  window.createReviewLayout = options => {
    const native = !!window.ipc?.postMessage;
    const panel=$('figurePanel'), opener=$('termFigure');
    const embedded = window.createFigureReview(options);
    let popup=null, allowed=false, generation=0;
    let layout=options.layout;
    const host = (p,action) => window.ipc.postMessage(JSON.stringify({action,token:p.token}));
    function isCurrent(p) {
      const project=currentProject();
      return popup===p && project?.id===p.project.id && project.root===p.project.root && project.host===p.project.host;
    }
    function dispose(p,closeWindow=true) {
      if (!p || popup!==p) return;
      popup=null;
      delete opener.dataset.windowReady;
      clearTimeout(p.timer);
      clearInterval(p.check);
      for (const job of p.jobs.values()) job.abort();
      for (const [id,file] of p.books) file.releaseWorkbook(id);
      p.books.clear();
      p.channel.close();
      if (closeWindow) {
        if (native) host(p,'close-figure');
        else p.handle?.close();
      }
      opener.setAttribute('aria-expanded','false');
    }
    function fallback(p) {
      if (!isCurrent(p)) return dispose(p);
      dispose(p);
      layout='top';
      embedded.setLayout('top');
      embedded.show(p.state.path,p.state);
      options.warn('独立窗口未打开，已改为上方预览。请检查是否允许弹窗。');
    }
    window.figureWindowClosed = token => {
      if (popup?.token!==token) return;
      if (!popup.ready) fallback(popup);
      else dispose(popup,false);
    };
    function post(p,data) {
      if (isCurrent(p)) p.channel.postMessage(data);
    }
    function palette(){
      const {theme,mossTerminalTone}=document.documentElement.dataset;
      return {theme,tone:mossTerminalTone||'theme'};
    }
    function display(p) {
      post(p,{type:'show',root:p.project.root,...palette(),
        searchKey:window.mossKeys.label('fileSearch'),allowed,generation,state:p.state});
    }
    function focusParent(p) {
      if (native) host(p,'focus-workbench');
      else window.focus();
    }
    async function receive(p,m) {
      if (!isCurrent(p)) return dispose(p);
      if (m?.type==='ready') {
        clearTimeout(p.timer);
        p.ready=true;
        opener.dataset.windowReady='true';
        display(p);
        return;
      }
      if (m?.type==='close') return dispose(p);
      if (!p.ready) return;
      if (m.type==='search') {
        focusParent(p);
        search(p);
        return;
      }
      if (m.type==='layout' && validLayout(m.value)) return options.change(m.value);
      if (m.type==='cancel') return p.jobs.get(m.id)?.abort();
      if (m.type==='state') {
        if (m.state?.path && window.figureLinks.parse(m.state.path,p.project.root)?.path===m.state.path)
          p.state=m.state;
        return;
      }
      if (!Number.isSafeInteger(m.id) || p.jobs.has(m.id)) return;
      const job=new AbortController();
      p.jobs.set(m.id,job);
      try {
        if (typeof m.path!=='string' || window.figureLinks.parse(m.path,p.project.root)?.path!==m.path)
          throw Error('请选择课题内的文件。');
        if ((m.type==='watch' || m.type==='attach') && !window.figureLinks.resolve(m.path,p.project.root))
          throw Error('仅支持图片和 PDF。');
        const file=window.remoteFiles.figureFile(p.project,m.path);
        let value;
        if (m.type==='read') {
          const response=await file.read(job.signal);
          const kind=response.headers.get('X-Preview-Kind');
          const data=await response.arrayBuffer();
          if (kind==='xlsx') {
            const {snapshot}=JSON.parse(new TextDecoder().decode(data));
            if (!isCurrent(p) || job.signal.aborted) return file.releaseWorkbook(snapshot);
            p.books.set(snapshot,file);
          }
          value={data,kind,size:response.headers.get('X-File-Size'),revision:response.headers.get('X-File-Revision')};
        } else if (m.type==='sheet' || m.type==='release') {
          const book=p.books.get(m.snapshot);
          if (book?.relative!==m.path) throw Error('请重新打开这个工作簿。');
          if (m.type==='release') {
            p.books.delete(m.snapshot);
            book.releaseWorkbook(m.snapshot);
          } else {
            if (!Number.isSafeInteger(m.index) || m.index<0) throw Error('工作表索引无效。');
            value=await book.sheet(m.snapshot,m.index,job.signal);
          }
        } else if (m.type==='watch') {
          value=await file.watch(m.revision,job.signal);
        } else if (m.type==='download') {
          focusParent(p);
          file.download();
        } else if (m.type==='attach') {
          const data=m.blob;
          if (!allowed || m.generation!==generation || m.path!==p.state.path || m.page!==p.state.page ||
              !(data instanceof Blob) || data.type!=='image/png' || data.size>10*1024*1024 ||
              !Number.isSafeInteger(m.page) || m.page<1 ||
              !/^距左 [0-9.]+%–[0-9.]+%，距顶 [0-9.]+%–[0-9.]+%$/.test(m.region)) {
            throw Error('请返回原 Codex 会话后重新框选。');
          }
          const context=' 图表文件 '+JSON.stringify(m.path)+'，第 '+m.page+' 页，选区 '+m.region+'。';
          focusParent(p);
          value=options.attach(data,context);
        } else return;
        if (!job.signal.aborted) post(p,{id:m.id,value});
      } catch (error) {
        if (!job.signal.aborted) post(p,{id:m.id,error:error.message || '预览操作失败。'});
      } finally { p.jobs.delete(m.id); }
    }
    function open(state) {
      options.prepare();
      if (popup && (!isCurrent(popup) || popup.handle?.closed)) dispose(popup);
      if (popup) {
        if (state.path) {
          popup.state=state;
          if (popup.ready) display(popup);
        }
        if (native) host(popup,'open-figure');
        else popup.handle.focus();
        return;
      }
      const token=Array.from(crypto.getRandomValues(new Uint8Array(16)),
        n=>n.toString(16).padStart(2,'0')).join('');
      const p=popup={token,project:{...currentProject()},state,jobs:new Map(),books:new Map(),
        channel:new BroadcastChannel(channelName(token))};
      p.channel.onmessage=e=>receive(p,e.data);
      p.timer=setTimeout(()=>fallback(p),10000);
      opener.setAttribute('aria-expanded','true');
      if (native) host(p,'open-figure');
      else {
        p.handle=window.open('/figure-window.html#'+token,'_blank','popup=yes,resizable=yes,width=1000,height=780');
        if (!p.handle) return fallback(p);
        p.check=setInterval(()=>{if (p.handle.closed) dispose(p,false);},500);
      }
    }
    function setLayout(next) {
      if (!validLayout(next)) next='top';
      layout=next;
      if (next==='window') {
        if (!panel.hidden) {
          const state=embedded.snapshot();
          embedded.close(false);
          open(state);
        }
      } else {
        embedded.setLayout(next);
        if (popup) {
          const {state}=popup;
          dispose(popup);
          embedded.show(state.path,state);
        }
      }
    }
    function show(path,line,endLine) {
      if (layout==='window') open({path:path || '',line,endLine,follow:popup?.state.follow ?? true});
      else embedded.show(path,{line,endLine});
    }
    function search(source) {
      if (document.querySelector('dialog:modal')) return;
      window.searchForFigure?.(path=>{
        if (source ? !isCurrent(source) : panel.hidden) return false;
        show(path);
        return true;
      });
    }
    $('figureSearch').hidden=!window.searchForFigure;
    $('figureSearch').onclick=()=>search(null);
    function close(restore=true) {
      dispose(popup);
      embedded.close(restore);
    }
    function sync(shown,canAttach,switched) {
      if (switched) generation++;
      const notify=switched || allowed!==canAttach;
      allowed=canAttach;
      embedded.sync(shown,canAttach,switched);
      if (popup && !isCurrent(popup)) dispose(popup);
      if (popup?.ready && notify) post(popup,{type:'sync',allowed,switched,generation});
    }
    setLayout(layout);
    $('figureLayout').onchange=e=>options.change(e.target.value);
    opener.onclick=()=>panel.hidden?show():close();
    function syncPalette(){
      if(popup?.ready)post(popup,{type:'theme',...palette()});
    }
    window.addEventListener('mossthemechange',syncPalette);
    document.addEventListener('moss-workbench-change',syncPalette);
    window.addEventListener('mosskeyschange',()=>{
      if(popup?.ready)post(popup,{type:'key',searchKey:window.mossKeys.label('fileSearch')});
    });
    window.addEventListener('pagehide',()=>dispose(popup));
    return {show,close,sync,setLayout};
  };

  async function viewer() {
    const token=location.hash.slice(1);
    if (!/^[a-f0-9]{32}$/.test(token)) throw Error();
    window.opener=null;
    window.$=id=>document.getElementById(id);
    // Parse only the bundled panel from the inert template. Never instantiate
    // the workbench or its startup scripts inside the figure window.
    const template=document.createElement('template');
    template.innerHTML=await (await fetch('/')).text();
    const panel=template.content.querySelector('#figurePanel');
    $('termPanes').append(panel);
    const channel=new BroadcastChannel(channelName(token));
    const jobs=new Map();
    let seq=0, root, generation, review;
    const send=data=>channel.postMessage(data);
    // The child can request the picker, but never gets the SSH key or history.
    let searchKey=window.mossKeys.label('fileSearch');
    $('figureSearch').hidden=false;
    $('figureSearch').onclick=()=>send({type:'search'});
    window.addEventListener('keydown',e=>{
      if(window.mossKeys.chord(e)!==searchKey)return;
      e.preventDefault();
      if(!e.repeat)send({type:'search'});
    });
    function ask(type,path,fields={},signal) {
      return new Promise((resolve,reject)=>{
        const id=++seq;
        const finish=(error,value)=>{
          jobs.delete(id);
          clearTimeout(timer);
          signal?.removeEventListener('abort',abort);
          if (error) reject(Error(error)); else resolve(value);
        };
        function abort() {
          send({type:'cancel',id});
          finish('预览操作已取消或超时。');
        }
        const timer=setTimeout(abort,120000);
        jobs.set(id,finish);
        signal?.addEventListener('abort',abort,{once:true});
        send({type,id,path,...fields});
      });
    }
    window.currentProject=()=>({root});
    window.remoteFiles={figureFile(project,relative) {
      const name=relative.split('/').at(-1);
      document.title=name+' · MossLab 文件预览';
      return {relative,name,ext:name.split('.').at(-1).toLowerCase(),
        read:async signal=>{
          const {data,revision,kind,size}=await ask('read',relative,{},signal);
          const headers={'X-Preview-Kind':kind,'X-File-Size':size};
          if (revision) headers['X-File-Revision']=revision;
          return new Response(data,{headers});
        },
        sheet:(snapshot,index,signal)=>ask('sheet',relative,{snapshot,index},signal),
        releaseWorkbook:snapshot=>ask('release',relative,{snapshot}).catch(()=>{}),
        watch:(revision,signal)=>ask('watch',relative,{revision},signal),
        download:()=>ask('download',relative).catch(e=>{$('figureHint').textContent=e.message;})};
    }};
    review=window.createFigureReview({
      detached:true, prepare(){}, focus:()=>send({type:'close'}),
      changed:state=>send({type:'state',state}),
      attach:(blob,context,meta)=>ask('attach',meta.path,{blob,...meta,generation})
    });
    $('figureLayout').onchange=e=>send({type:'layout',value:e.target.value});
    channel.onmessage=({data:m})=>{
      if(m.type==='theme'||m.type==='show'){
        const {dataset}=document.documentElement;
        dataset.theme=m.theme||'';
        dataset.mossTerminalTone=['pine','light'].includes(m.tone)?m.tone:'theme';
        if(m.type==='theme')return;
      }
      if (m.type==='show'||m.type==='key') {
        searchKey=m.searchKey;
        $('figureSearch').title='搜索课题文件 ('+searchKey+')';
        $('figureSearch').setAttribute('aria-keyshortcuts',searchKey.replace(/^Ctrl/,'Control'));
        if(m.type==='key')return;
      }
      if (m.type==='show') {
        root=m.root;
        generation=m.generation;
        $('startup').hidden=true;
        review.sync(true,m.allowed);
        review.show(m.state.path,m.state);
      } else if (m.type==='sync') {
        generation=m.generation;
        review.sync(true,m.allowed,m.switched);
      } else jobs.get(m.id)?.(m.error,m.value);
    };
    window.addEventListener('pagehide',()=>{send({type:'close'});channel.close();});
    send({type:'ready'});
  }

  if (location.pathname==='/figure-window.html') viewer().catch(()=>{
    document.getElementById('startup').textContent='无法连接到主窗口，请重新打开文件预览。';
  });
})();
