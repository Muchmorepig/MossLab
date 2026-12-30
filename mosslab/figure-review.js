'use strict';

// One view per project, independent of the server file tree. Keep the last
// successfully rendered page mounted until the next page is ready to swap in.
window.createFigureReview = ({prepare,focus,attach,changed,detached=false}) => {
  const panel=$('figurePanel'), opener=$('termFigure'), path=$('figurePath');
  const divider=$('figureDivider'), panes=$('termPanes'), narrow=matchMedia('(max-width:700px)');
  const view=$('figureView'), stage=$('figureStage'), hint=$('figureHint');
  const docView=$('reviewDocument'), docTools=$('reviewTools'), tabs=$('reviewTabs');
  const register=$('figureResult');
  register.onclick=()=>{
    if(current?.doc && !register.hidden && !register.disabled)
      window.resultBook.capture(current.file.body,current.file.relative,current.fingerprint,register);
  };
  // Keep just the location of inactive files, never a second canvas, SSH
  // watcher or workbook. A project change closes the whole collection.
  const locations=new Map();
  const page=$('figurePage'), follow=$('figureFollow'), select=$('figureSelect'), insert=$('figureInsert');
  let current=null, shown=false, allowed=false, cropState='off', capturing=false;
  let width=50, height=52, resizeTimer, layout='top';
  const crop=window.figureCrop.bind(stage,state=>{
    cropState=state;
    if (!current) return;
    controls();
    if (state==='off') {
      status();
      resize();
      monitor();
    } else {
      stopWatch();
      message(state==='drawing'?'在图上拖动框选 · Esc 取消':'可重新拖选，插入后请确认附件再发送');
    }
  });

  const isTop=()=>layout!=='side' || narrow.matches;
  function split(value) {
    const vertical=!isTop();
    value=Math.max(28,Math.min(72,Math.round(value)));
    if (vertical) width=value;
    else height=value;
    panes.style.setProperty(vertical?'--review-size':'--review-height',value+'%');
    divider.setAttribute('aria-orientation',vertical?'vertical':'horizontal');
    divider.setAttribute('aria-valuenow',String(value));
    divider.setAttribute('aria-valuetext','预览占 '+value+'%');
  }
  divider.setAttribute('aria-valuemin','28');
  divider.setAttribute('aria-valuemax','72');
  divider.onpointerdown=e=>{
    if (!e.button && e.isPrimary) divider.setPointerCapture(e.pointerId);
  };
  divider.onpointermove=e=>{
    if (!divider.hasPointerCapture(e.pointerId)) return;
    const box=panes.getBoundingClientRect();
    split(100*(isTop()?(e.clientY-box.top)/box.height:(box.right-e.clientX)/box.width));
  };
  divider.ondblclick=()=>split(isTop()?52:50);
  divider.onkeydown=e=>{
    const delta=isTop()?{ArrowUp:-5,ArrowDown:5}:{ArrowLeft:5,ArrowRight:-5};
    if (!(e.key in delta)) return;
    e.preventDefault();
    split((isTop()?height:width)+delta[e.key]);
  };
  function setLayout(value) {
    layout=value;
    $('figureLayout').value=value;
    panes.classList.toggle('review-top',!detached && isTop());
    split(isTop()?height:width);
  }
  narrow.addEventListener('change',()=>setLayout(layout));
  setLayout(detached?'window':'top');

  function remember() {
    if (!current) return;
    const {file,page,zoom,sourceMode}=current;
    const readingTop=sourceMode===false && !current.reading?docView.scrollTop:current.readingTop;
    locations.set(file.relative,{path:file.relative,page,zoom,line:file.line,endLine:file.endLine,
      fragment:file.fragment,sourceMode,readingTop});
  }
  function snapshot() {
    remember();
    const active=locations.get(current?.file.relative);
    return {...(active || {path:'',page:1,zoom:1}),follow:follow.checked,tabs:[...locations.values()]};
  }
  function drawTabs() {
    tabs.replaceChildren();
    tabs.hidden=locations.size<2;
    if (tabs.hidden) return;
    let selected;
    const counts=new Map();
    for (const key of locations.keys()) {
      const name=key.split('/').at(-1);
      counts.set(name,(counts.get(name)||0)+1);
    }
    for (const key of locations.keys()) {
      const item=document.createElement('span'), name=key.split('/').at(-1);
      const open=document.createElement('button'), remove=document.createElement('button');
      open.title=key;
      open.textContent=counts.get(name)>1?key:name;
      open.setAttribute('aria-pressed',String(key===current?.file.relative));
      if (key===current?.file.relative) selected=item;
      open.onclick=()=>{
        if (key!==current?.file.relative) show(key,locations.get(key));
      };
      remove.textContent='×';
      remove.title='关闭 '+key;
      remove.setAttribute('aria-label',remove.title);
      remove.onclick=()=>{
        const active=key===current?.file.relative;
        const keys=[...locations.keys()], index=keys.indexOf(key);
        if (active) clear();
        locations.delete(key);
        if (active) {
          const next=keys[index+1] || keys[index-1];
          show(next,locations.get(next));
        } else {
          drawTabs();
          changed?.(snapshot());
        }
      };
      item.append(open,remove);
      tabs.append(item);
    }
    selected?.scrollIntoView?.({block:'nearest',inline:'nearest'});
  }

  function message(text='',failed=false) {
    hint.textContent=text;
    hint.classList.toggle('failed',failed);
  }
  function status(prefix='') {
    const s=current;
    if (!s?.doc) return;
    const label=s.file.ext==='pdf'?'第 '+s.page+' / '+s.doc.pages+' 页':
      /^tiff?$/.test(s.file.ext)?'TIFF 首页':s.file.ext.toUpperCase();
    message(prefix+label+' · '+(s.bytes/1048576).toFixed(2)+' MiB');
  }
  function controls() {
    const s=current, busy=!!s?.reading || !!s?.painting;
    if (s) changed?.(snapshot());
    const locked=busy || crop.active();
    $('figureRefresh').disabled=!s || locked;
    $('figureDownload').disabled=!s;
    register.hidden=detached || !window.resultBook || !s?.doc || !(s.file.body?.project>0);
    register.disabled=locked;
    view.hidden=$('figureFollowLabel').hidden=!!s?.isDocument;
    docView.hidden=!s?.isDocument;
    $('figureTools').hidden=!s?.doc;
    $('figureEmpty').hidden=!!s?.doc;
    stage.hidden=!s?.doc;
    if (!s?.doc) return;
    $('figurePages').hidden=s.file.ext!=='pdf' || crop.active();
    $('figureScale').hidden=crop.active();
    $('figurePrev').disabled=locked || s.page<=1;
    $('figureNext').disabled=locked || s.page>=s.doc.pages;
    page.disabled=locked;
    page.max=String(s.doc.pages);
    if (document.activeElement!==page) page.value=String(s.page);
    $('figureTotal').textContent='/ '+s.doc.pages;
    $('figureMinus').disabled=locked || s.zoom<=.25;
    $('figurePlus').disabled=locked || s.zoom>=5;
    $('figureFit').textContent=Math.round(s.zoom*100)+'%';
    $('figureFit').disabled=locked;
    select.disabled=busy || (!allowed && !crop.active());
    select.title=allowed?'截取局部，附上文件路径和页码':'请切到已连接且可输入的 Codex 标签';
    select.textContent=crop.active()?'取消框选':'框选修改';
    insert.hidden=cropState!=='selected';
    insert.disabled=capturing || !allowed;
  }
  function visible() {
    return shown && !panel.hidden && !document.hidden;
  }
  function stopWatch() {
    if (!current) return;
    clearTimeout(current.timer);
    current.timer=null;
    current.watch?.abort();
    current.watch=null;
    current.pendingReload=false;
  }
  function monitor(delay=0) {
    const s=current;
    if (!s || s.isDocument || !follow.checked || !visible() || s.reading || s.painting || s.watch || s.timer || crop.active()) return;
    // The first click can arrive before the plotting program creates its output.
    // Retry a missing file briefly, never rescan the surrounding directory.
    if (!s.revision) {
      if (s.misses>0 && s.misses<=3) s.timer=setTimeout(()=>read(s),3000);
      return;
    }
    s.timer=setTimeout(async()=>{
      s.timer=null;
      const controller=s.watch=new AbortController();
      try {
        const reply=await s.file.watch(s.revision,controller.signal);
        if (controller.signal.aborted || current!==s) return;
        s.watch=null;
        if (!reply.changed) monitor();
        else if (s.painting) s.pendingReload=true;
        else read(s);
      } catch {
        if (controller.signal.aborted || current!==s) return;
        s.watch=null;
        message('无法检查更新，已保留当前图表，稍后重试。',true);
        monitor(10000);
      }
    },delay);
  }

  function tiff(data,signal) {
    return new Promise((resolve,reject)=>{
      const worker=new Worker('/figure-tiff.js');
      const fail=()=>finish(null);
      const timer=setTimeout(fail,12000);
      function finish(value) {
        clearTimeout(timer);
        worker.terminate();
        signal.removeEventListener('abort',fail);
        if (value) resolve(value);
        else reject(Error('TIFF 首页过大或编码不受支持，请下载原文件。'));
      }
      worker.onmessage=({data})=>{
        if (data.error) return fail();
        try {
          const canvas=document.createElement('canvas');
          canvas.width=data.w; canvas.height=data.h;
          canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(data.rgba),data.w,data.h),0,0);
          finish(canvas);
        } catch { fail(); }
      };
      worker.onerror=fail;
      signal.addEventListener('abort',fail,{once:true});
      worker.postMessage(data,[data]);
    });
  }

  async function decode(data,ext,signal) {
    if (ext==='pdf') {
      const pdf=await import('/pdf.mjs');
      signal.throwIfAborted();
      pdf.GlobalWorkerOptions.workerSrc='/pdf.worker.mjs';
      const task=pdf.getDocument({data,isEvalSupported:false,useSystemFonts:true,
        enableXfa:false,maxImageSize:32000000,stopAtErrors:true});
      const dispose=()=>task.destroy().catch(()=>{});
      signal.addEventListener('abort',dispose,{once:true});
      try {
        const pdfDoc=await task.promise;
        if (!pdfDoc.numPages) throw Error();
        return {pdfDoc,pages:pdfDoc.numPages,dispose};
      } catch (err) {
        dispose();
        throw Error(err.name==='PasswordException'?'加密 PDF 请下载查看。':'PDF 尚未写完或无法解析。');
      } finally { signal.removeEventListener('abort',dispose); }
    }
    if (/^tiff?$/.test(ext)) return {image:await tiff(data,signal),pages:1};
    // Never inject SVG markup into the application document.
    const mime={svg:'svg+xml',jpg:'jpeg'}[ext] || ext;
    const url=URL.createObjectURL(new Blob([data],{type:'image/'+mime}));
    const image=new Image();
    image.src=url;
    const dispose=()=>URL.revokeObjectURL(url);
    try {
      await image.decode();
      if (!image.naturalWidth || !image.naturalHeight) throw Error();
      return {image,pages:1,dispose};
    } catch {
      dispose();
      throw Error('图片尚未写完或无法解析。');
    }
  }

  // Fetching a candidate never tears down a usable preview. A read or
  // render which loses ownership cannot replace a newer file or selection.
  async function read(s) {
    if (s!==current || s.reading || s.painting || crop.active()) return;
    stopWatch();
    const controller=s.reading=new AbortController();
    controls();
    message(s.doc?'正在更新图表…':'正在通过 SSH 读取图表…');
    let candidate, received=false;
    try {
      const res=await s.file.read(controller.signal);
      const data=await res.arrayBuffer(), bytes=data.byteLength;
      if (s!==current) return;
      // Track the last observed revision even if it is still incomplete.
      // This avoids downloading the same broken PDF over and over.
      received=true;
      s.revision=res.headers.get('X-File-Revision');
      s.misses=0;
      candidate=await decode(data,s.file.ext,controller.signal);
      if (s!==current) return;
      const updated=!!s.doc;
      await paint(s,Math.min(s.page,candidate.pages),s.zoom,candidate);
      if (current!==s) return;
      s.doc?.dispose?.();
      s.doc=candidate;
      s.fingerprint=res.headers.get('X-File-Fingerprint')||'';
      candidate=null;
      s.bytes=bytes;
      status(updated?'已更新 · ':'');
    } catch (err) {
      if (s===current) {
        if (!s.revision) s.misses=(s.misses||0)+1;
        message((s.doc?'已保留上次预览。':'')+(err.message || '无法读取图表。'),true);
      }
    } finally {
      candidate?.dispose?.();
      s.reading=null;
      if (s===current) {
        controls();
        if (!stage.hidden) resize();
        monitor(received?0:6000);
      }
    }
  }

  async function paint(s,index,zoom,doc) {
    const width=view.clientWidth || s.width || 600;
    const cssWidth=Math.max(120,width-24)*zoom;
    let pixels=doc.image;
    if (doc.pdfDoc) {
      const sheet=await doc.pdfDoc.getPage(index);
      if (current!==s) return;
      const base=sheet.getViewport({scale:1});
      const h=cssWidth*base.height/base.width;
      const density=Math.min(2,Math.sqrt(12000000/(cssWidth*h)),8000/Math.max(cssWidth,h));
      const viewport=sheet.getViewport({scale:cssWidth/base.width*density});
      pixels=document.createElement('canvas');
      pixels.width=Math.ceil(viewport.width);
      pixels.height=Math.ceil(viewport.height);
      s.render=sheet.render({canvasContext:pixels.getContext('2d'),viewport});
      try { await s.render.promise; }
      finally { s.render=null; sheet.cleanup(); }
    }
    if (current!==s) return;
    const factor=s.page===index && s.cssWidth ? cssWidth/s.cssWidth : 0;
    const x=view.scrollLeft*factor, y=view.scrollTop*factor;
    pixels.setAttribute('aria-label',s.file.name+' · 第 '+index+' 页');
    stage.style.width=cssWidth+'px';
    stage.replaceChildren(pixels);
    stage.hidden=false;
    $('figureEmpty').hidden=true;
    s.page=index; s.zoom=zoom; s.width=width; s.cssWidth=cssWidth;
    view.scrollTo(x,y);
  }
  async function change(index,zoom) {
    const s=current;
    if (!s?.doc || s.painting || s.reading || crop.active()) return;
    // Local navigation must not open another SSH connection. Defer an
    // arriving revision until the selected page finishes rendering.
    s.painting=true;
    controls();
    try {
      await paint(s,Math.min(s.doc.pages, Math.max(1,Math.round(index)||s.page)),Math.max(.25,Math.min(5,zoom)),s.doc);
      if (current===s) status();
    } catch {
      if (current===s) message('无法显示此页，请尝试下载原文件。',true);
    } finally {
      s.painting=false;
      if (current===s) {
        controls();
        if (s.pendingReload) read(s);
        else monitor();
        if (view.clientWidth!==s.width && !hint.classList.contains('failed')) resize();
      }
    }
  }
  function resize() {
    clearTimeout(resizeTimer);
    resizeTimer=setTimeout(()=>{
      const s=current;
      if (s?.doc && visible() && view.clientWidth && view.clientWidth!==s.width) change(s.page,s.zoom);
    },160);
  }
  new ResizeObserver(resize).observe(view);

  async function readDocument(s) {
    s.reading=new AbortController();
    controls();
    docView.setAttribute('aria-busy','true');
    message('正在通过 SSH 读取文件…');
    try {
      const res=await s.file.read(s.reading.signal);
      const kind=res.headers.get('X-Preview-Kind'), size=Number(res.headers.get('X-File-Size'));
      const data=kind==='xlsx'?await res.json():await res.arrayBuffer();
      if (s!==current) {
        if (kind==='xlsx') s.file.releaseWorkbook(data.snapshot);
        return;
      }
      await window.fileContent.render(s,kind,data,size,{
        view:docView,tools:docTools,hint,isCurrent:()=>current===s,reload:refresh,
        sheet:s.file.sheet,releaseWorkbook:s.file.releaseWorkbook,
        openFile:target=>show(target.path,target),
        changed:()=>{
          if (current!==s) return;
          if (document.activeElement!==path) updatePath(s.file);
          changed?.(snapshot());
        }
      });
    } catch (err) {
      if (current===s) message(err.message || '无法预览，请重试或下载原文件。',true);
    } finally {
      s.reading=null;
      if (s===current) {
        if (!s.sheetRequest) docView.removeAttribute('aria-busy');
        controls();
      }
    }
  }
  function refresh() {
    if (!current) return;
    if (current.isDocument) show(current.file.relative,snapshot());
    else {
      path.value=current.file.relative;
      read(current);
    }
  }
  function clear() {
    const old=current;
    stopWatch();
    current=null;
    clearTimeout(resizeTimer);
    crop.cancel();
    old?.reading?.abort();
    old?.render?.cancel();
    old?.doc?.dispose?.();
    old?.dispose?.();
    docTools.replaceChildren();
    docTools.hidden=true;
    docView.replaceChildren();
    docView.className='';
    docView.removeAttribute('aria-busy');
    stage.replaceChildren();
    path.value=path.title='';
    message();
    controls();
  }
  function close(restore=true) {
    clear();
    locations.clear();
    drawTabs();
    panel.hidden=divider.hidden=true;
    opener.setAttribute('aria-expanded','false');
    if (restore) focus();
  }
  function updatePath({relative,line,endLine}) {
    path.value=path.title=relative+(line?'#L'+line+(endLine?'-L'+endLine:''):'');
  }
  function show(text,restore={}) {
    prepare();
    panel.hidden=false;
    divider.hidden=detached;
    if (typeof restore.follow==='boolean') follow.checked=restore.follow;
    opener.setAttribute('aria-expanded','true');
    if (!text) { if (current) path.value=path.title; path.focus(); return; }
    const project=currentProject();
    const hit=window.figureLinks.parse(text,project.root);
    if (!hit) {
      if (current) path.value=path.title;
      message('请输入 SSH 课题内受支持的文件路径，不能包含隐藏目录或上级路径。',true);
      path.focus();
      return;
    }
    if (crop.active()) crop.cancel();
    remember();
    if (!locations.size && Array.isArray(restore.tabs)) {
      for (const entry of restore.tabs) {
        if (entry?.path && window.figureLinks.parse(entry.path,project.root)?.path===entry.path)
          locations.set(entry.path,entry);
      }
    }
    const relative=hit.path, saved=locations.get(relative);
    window.mossTerm?.previewPath?.({host:project.host,absolute:project.root.replace(/\/+$/,'')+'/'+relative});
    const line=hit.line || restore.line, endLine=hit.endLine || restore.endLine;
    const isDocument=!window.figureLinks.resolve(relative,project.root);
    if (isDocument || current?.file.relative!==relative) {
      clear();
      const file=window.remoteFiles.figureFile(project,relative);
      current={file:{...file,root:project.root,line,endLine,fragment:restore.fragment},
        isDocument,sourceMode:restore.sourceMode,readingTop:restore.readingTop,
        page:restore.page || saved?.page || 1,zoom:restore.zoom || saved?.zoom || 1};
    }
    current.misses=0;
    updatePath(current.file);
    remember();
    drawTabs();
    controls();
    (isDocument?docView:view).focus({preventScroll:true});
    if (isDocument) readDocument(current);
    else read(current);
  }
  function sync(active,canAttach,switched=false) {
    shown=active;
    allowed=canAttach;
    if (!visible() || switched) {
      if (crop.active()) crop.cancel();
      stopWatch();
    }
    if (visible()) monitor();
    controls();
  }
  document.addEventListener('visibilitychange',()=>sync(shown,allowed));
  opener.onclick=()=>panel.hidden?show():close();
  $('figureClose').onclick=()=>close();
  $('figureForm').onsubmit=e=>{e.preventDefault();show(path.value.trim());};
  $('figureDownload').onclick=()=>{
    if (!current) return;
    path.value=path.title;
    current.file.download();
  };
  $('figureRefresh').onclick=refresh;
  follow.onchange=()=>{changed?.(snapshot()); if (follow.checked) monitor(); else stopWatch();};
  $('figurePrev').onclick=()=>change(current.page-1,current.zoom);
  $('figureNext').onclick=()=>change(current.page+1,current.zoom);
  $('figureMinus').onclick=()=>change(current.page,current.zoom/1.25);
  $('figurePlus').onclick=()=>change(current.page,current.zoom*1.25);
  $('figureFit').onclick=()=>change(current.page,1);
  page.onchange=()=>change(Number(page.value),current.zoom);
  page.onkeydown=e=>{if (e.key==='Enter') page.blur();};
  select.onclick=()=>{
    path.value=current.file.relative;
    if (crop.active()) crop.cancel();
    else crop.start();
  };
  insert.onclick=async()=>{
    const s=current;
    if (!s || !allowed || capturing) return;
    capturing=true;
    controls();
    try {
      const {blob,region}=await crop.capture();
      if (s!==current || !allowed || !crop.active()) return;
      const context=' 图表文件 '+JSON.stringify(s.file.relative)+'，第 '+s.page+' 页，选区 '+region+'。';
      const accepted=await attach(blob,context,{path:s.file.relative,page:s.page,region});
      if (s!==current || !crop.active()) return;
      if (accepted) crop.cancel();
      else message('请先等待 Codex 可以输入，再插入选区。',true);
    } catch (err) {
      if (current===s && crop.active()) message(err.message,true);
    } finally {
      capturing=false;
      controls();
    }
  };
  panel.addEventListener('keydown',e=>{
    if (e.key!=='Escape' || e.isComposing) return;
    e.preventDefault();
    if (crop.active()) crop.cancel();
    else close();
  });
  return {show,close,sync,setLayout,snapshot};
};
