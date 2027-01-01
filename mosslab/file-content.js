'use strict';

// The tree, search results and both terminal preview layouts use identical
// decoders and the same physical line numbering. No SSH key or file APIs here.
window.fileContent = (() => {
  const libraries = new Map();
  function node(tag,text='',cls='') {
    const el=document.createElement(tag);
    el.textContent=text;
    if (cls) el.className=cls;
    return el;
  }
  function button(label,handler) {
    const el=node('button',label);
    el.type='button';
    el.onclick=handler;
    return el;
  }
  function library(name) {
    if (!libraries.has(name)) libraries.set(name, new Promise((ok, fail) => {
      const script = node('script');
      script.src = '/'+name+'.js';
      script.onload = ok;
      script.onerror = () => { libraries.delete(name); fail(Error('无法加载预览组件。')); };
      document.head.append(script);
    }));
    return libraries.get(name);
  }
  async function renderMarkdown(text,interactive=false) {
    await library('markdown-it');
    const md = window.markdownit({html:false,linkify:interactive,typographer:false});
    // Inert placeholders avoid browser resolution against the workbench URL.
    // Never request an image just because a file was opened.
    if (interactive) {
      md.linkify.set({fuzzyLink:false,fuzzyEmail:false});
      const escape=md.utils.escapeHtml;
      md.renderer.rules.link_open=(tokens,i)=>'<span data-md-link="'+escape(tokens[i].attrGet('href'))+'">';
      md.renderer.rules.link_close=()=>'</span>';
      md.renderer.rules.image=(tokens,i)=>'<span data-md-image="'+escape(tokens[i].attrGet('src'))+'">'+
        escape(tokens[i].content || '查看图片')+'</span>';
    } else {
      md.renderer.rules.link_open = md.renderer.rules.link_close = ()=>'';
      md.renderer.rules.image = (tokens,i)=>md.utils.escapeHtml(tokens[i].content);
    }
    return md.render(text);
  }

  function connectLinks(article,file,open) {
    const relative=file.relative || file.paths?.relative;
    const root=file.root || file.body?.root || file.body?.local || '';
    for (const item of article.querySelectorAll('[data-md-link],[data-md-image]')) {
      const image=item.hasAttribute('data-md-image');
      if (image && item.closest('[data-md-link],a')) continue;
      const href=image?item.dataset.mdImage:item.dataset.mdLink;
      const target=window.markdownLinks.resolve(href,relative,root);
      if (!target || (image && target.kind==='web')) {
        item.title='未加载 · '+href;
        continue;
      }
      const link=node('a');
      if (target.kind==='web') {
        link.href=link.title=target.url;
        link.target='_blank';
        link.rel='noopener noreferrer';
      } else {
        if (file.paths?.lossy) continue;
        link.tabIndex=0;
        link.setAttribute('role','link');
        link.title=target.path+(target.line?' · 第 '+target.line+' 行':target.fragment?' · '+target.fragment:'');
        link.onclick=()=>open(target);
        link.onkeydown=e=>{if (e.key==='Enter') {e.preventDefault();open(target);}};
        if (image) link.className='md-image-link';
      }
      link.append(...item.childNodes);
      item.replaceWith(link);
    }
  }

  // Compute section targets within the article, never document-wide IDs.
  function outline(article) {
    const seen=new Set(), counts=new Map();
    return [...article.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(el=>{
      const title=el.textContent.trim();
      const base=title.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\s-]/gu,'').replace(/\s/g,'-');
      let slug=base, n=counts.get(base)||0;
      while (seen.has(slug)) slug=base+'-'+(++n);
      seen.add(slug);
      counts.set(base,n);
      return {el,title,slug,depth:Number(el.tagName[1])};
    });
  }

  // The outline belongs to this viewer, not the document's active tab. Moving
  // the pane into a separate window takes its controls and scroll owner along.
  function documentReader({pane,view,tools,dock,icon}) {
    const saved=dock.readState?.()||{};
    const state={open:!!saved.open,pinned:saved.pinned!==false,index:saved.index||0,
      top:saved.top||0,offset:saved.offset||0,page:saved.page||1};
    const folded=new Set(saved.folded);
    const body=node('div','','mt-reader-body'), side=node('aside','','mt-outline');
    const head=node('div','','mt-outline-head'), list=node('nav','','mt-outline-list');
    const title=node('strong','文稿目录');
    const toggle=control('文稿目录','toggle','M4 4v9h5m-5-5h5M12 8h8m-8 5h8M4 13v5h5m3 0h8',e=>{
      setOpen(!state.open);
      if(state.open&&!e.detail)list.focus({preventScroll:true});
    });
    const pin=control('固定目录','pin','M8 4h8m-7 0v6l-3 4h12l-3-4V4m-3 10v6',()=>{
      remember();state.pinned=!state.pinned;display();schedule();
    });
    const close=control('收起目录','close','M6 6l12 12M6 18L18 6',()=>setOpen(false,true));
    side.hidden=true;
    side.setAttribute('aria-label','文稿目录');
    list.tabIndex=-1;
    list.setAttribute('aria-label','章节导航');
    head.append(title,pin,close);side.append(head,list);
    window.MossWorkbench?.outlineGrip(body,side);
    view.before(body);body.append(view,side);
    let entries=[],current,article,jumpToHeading,source=false,loaded=false,dead=false,timer;
    let doc,goPage,thumbs,looking=false,painted=false,restoring=false;
    let anchor,manual,treeReady=false;
    const observer=new ResizeObserver(()=>{
      if(dead||source||!view.clientWidth)return;
      if(article)restore();
      if(doc&&!side.hidden)loadPdf();
    });
    observer.observe(view);
    view.addEventListener('scroll',remember,{passive:true});
    pane.addEventListener('keydown',escape);
    body.onpointerdown=e=>{
      if(!side.hidden&&floating()&&!side.contains(e.target))setOpen(false);
    };
    function control(label,cls,path,action){
      const b=button('',action);
      b.className='mt-outline-'+cls;
      b.title=label;b.setAttribute('aria-label',label);b.append(icon(path));
      return b;
    }
    function floating(){return !state.pinned||body.clientWidth<=640}
    function escape(e){
      if(e.key!=='Escape'||side.hidden||e.defaultPrevented||e.isComposing||
        pane.querySelector(':popover-open')||(!floating()&&!side.contains(e.target)))return;
      e.preventDefault();e.stopPropagation();setOpen(false,true);
    }
    function display(){
      toggle.hidden=source;
      side.hidden=source||!state.open;
      side.classList.toggle('mt-unpinned',!state.pinned);
      pin.setAttribute('aria-pressed',String(state.pinned));
      pin.title=state.pinned?'取消固定，改为浮出':'固定到右侧';
      toggle.setAttribute('aria-expanded',String(!side.hidden));
      if(side.hidden)thumbs?.pause();
      else if(doc)loadPdf();
      else if(!treeReady)sectionTree(entries,jumpToHeading);
      else mark(true);
      if(article)restore();
    }
    function setOpen(open,focus=false){
      remember();state.open=open;display();schedule();
      if(focus)toggle.focus({preventScroll:true});
    }
    function persist(){
      clearTimeout(timer);
      if(loaded)dock.saveReadState?.({...state,folded:[...folded].slice(0,256)});
    }
    function schedule(){
      clearTimeout(timer);
      timer=setTimeout(persist,250);
    }
    function capture(){remember();persist()}
    function mark(reveal=false){
      if(thumbs){if(!side.hidden)thumbs.select(state.page);return}
      let entry=entries[state.index];
      for(let p=entry?.parent;p;p=p.parent)if(p.children.hidden)entry=p;
      if(!entry?.jump||current===entry&&!reveal)return;
      current?.jump.removeAttribute('aria-current');
      current=entry;
      current.jump.setAttribute('aria-current','location');
      if(side.hidden)return;
      const row=current.jump.getBoundingClientRect(), box=list.getBoundingClientRect();
      if(row.top<box.top||row.bottom>box.bottom)list.scrollTop+=row.top-box.top-list.clientHeight/3;
    }
    function sectionTree(items,jump){
      entries=items;treeReady=true;
      const stack=[],root=document.createDocumentFragment();
      for(const [i,entry] of entries.entries()){
        while(stack.length && stack.at(-1).depth>=entry.depth)stack.pop();
        const parent=entry.parent=stack.at(-1);
        const row=node('div','','mt-outline-row');
        row.style.setProperty('--mt-depth',Math.min(6,entry.depth-1));
        const label=entry.title||'未命名章节';
        const link=entry.jump=button(label,()=>{
          if(floating())setOpen(false);
          jump(entry,i);
          view.focus({preventScroll:true});
        });
        link.className='mt-outline-jump';link.title=label;
        link.disabled=!!doc&&!entry.page;
        const section=parent?.children||root;
        section.append(row);
        if(entries[i+1]?.depth>entry.depth){
          stack.push(entry);
          const group=entry.children=node('div');
          section.append(group);
          const fold=control('','fold','M9 6l6 6-6 6',()=>{
            if(folded.has(i))folded.delete(i);else folded.add(i);
            update();mark();schedule();
          });
          function update(){
            group.hidden=folded.has(i);
            fold.setAttribute('aria-expanded',String(!group.hidden));
            fold.title=(group.hidden?'展开':'收起')+label;
            fold.setAttribute('aria-label',fold.title);
          }
          update();row.append(fold);
        }
        row.append(link);
      }
      list.replaceChildren(root);
      if(!entries.length)list.append(node('p','文稿中没有标题。'));
      mark(true);
    }

    // Store a heading number and relative offset, not text or links. Using
    // the heading keeps the same paragraph visible when the pane changes width.
    function headingOffset(index){
      const el=entries[index]?.el;
      return el?el.getBoundingClientRect().top-view.getBoundingClientRect().top+view.scrollTop:0;
    }
    function remember(){
      if(!loaded||dead||source||restoring||!view.clientWidth||!view.clientHeight)return;
      if(doc&&!painted)return;
      if(article){
        if(!article.isConnected||!anchor)return;
        // A resize may clamp scrollTop before ResizeObserver can restore it.
        if(anchor.width!==view.clientWidth)return;
        const top=view.scrollTop;
        let lo=0,hi=entries.length;
        while(lo<hi){
          const mid=(lo+hi)>>1;
          if(headingOffset(mid)<=top+26)lo=mid+1;else hi=mid;
        }
        if(manual?.top!==top)manual=null;
        state.index=manual?.index??Math.max(0,lo-1);
        state.offset=Math.round(top-headingOffset(state.index));
        mark();
      }
      state.top=Math.round(view.scrollTop);
      schedule();
    }
    function restore(){
      if(source||!view.clientWidth||!article?.isConnected)return;
      if(anchor?.width===view.clientWidth)return;
      restoring=true;
      anchor={width:view.clientWidth};
      const target=state.top&&entries[state.index]?headingOffset(state.index)+state.offset:state.top;
      view.scrollTop=target;
      restoring=false;
      remember();
    }
    function markdown(content,headings,jump){
      article=content;entries=headings;jumpToHeading=jump;loaded=true;
      tools.append(toggle);
    }
    function mode(code){
      if(code)remember();
      source=code;anchor=null;
      display();
    }
    function jumped(entry){
      if(!article||source)return;
      manual={top:view.scrollTop,index:entries.indexOf(entry)};
      remember();
    }
    function pdf(pdfDoc,go,page){
      doc=pdfDoc;goPage=go;state.page=page;
      loaded=true;
      tools.append(toggle);display();
    }
    function turn(page){
      if(page!==state.page){state.top=0;painted=false}
      state.page=page;
      locatePage();schedule();
    }
    function locatePage(){
      if(!doc)return;
      let match=-1;
      for(const [i,item] of entries.entries())
        if(item.page<=state.page&&(match<0||item.page>entries[match].page))match=i;
      state.index=Math.max(0,match);
      mark(true);
    }
    async function loadPdf(){
      if(thumbs)return thumbs.select(state.page);
      if(entries.length)return mark(true);
      if(looking||!side.clientWidth)return;
      looking=true;
      title.textContent='PDF 目录';
      list.replaceChildren(node('p','正在读取目录…'));
      const items=await bookmarks(doc,()=>dead);
      if(dead)return;
      if(items.some(item=>item.page)){
        title.textContent='书签';
        sectionTree(items,entry=>goPage(entry.page));
        locatePage();
      }else{
        title.textContent='页面';
        list.setAttribute('aria-label','页面导航');
        thumbs=pageThumbnails(list,doc,n=>{
          if(floating())setOpen(false);
          goPage(n);view.focus({preventScroll:true});
        });
        if(!side.hidden)thumbs.select(state.page);
      }
    }
    return {
      markdown,mode,jumped,restore,pdf,turn,capture,get page(){return state.page},
      painted(page){
        if(page!==state.page)return;
        if(!painted)view.scrollTop=state.top;
        painted=true;
      },
      dispose(){
        capture();dead=true;
        observer.disconnect();thumbs?.dispose();
        view.removeEventListener('scroll',remember);
        pane.removeEventListener('keydown',escape);
        body.replaceWith(view);
      }
    };
  }

  // Internal destinations only. A PDF outline can also contain external
  // links and actions. Neither is ever executed by this navigation panel.
  async function bookmarks(doc,closed){
    let roots;
    try{roots=await doc.getOutline()}catch{return []}
    const items=[],stack=[];
    function children(nodes,depth){
      if(Array.isArray(nodes))for(let i=nodes.length-1;i>=0;i--)stack.push({node:nodes[i],depth});
    }
    children(roots,1);
    while(stack.length&&!closed()){
      const {node,depth}=stack.pop();
      if(!node)continue;
      items.push({title:node.title,depth,dest:node.dest});
      children(node.items,depth+1);
    }
    async function resolve(item){
      try{
        const dest=typeof item.dest==='string'?await doc.getDestination(item.dest):item.dest;
        if(!Array.isArray(dest)||closed())return;
        const n=Number.isInteger(dest[0])?dest[0]:await doc.getPageIndex(dest[0]);
        if(Number.isInteger(n)&&n>=0&&n<doc.numPages)item.page=n+1;
      }catch{} // Damaged bookmarks should not prevent reading the PDF.
    }
    for(let i=0;i<items.length&&!closed();i+=12)
      await Promise.all(items.slice(i,i+12).map(resolve));
    return items;
  }

  // Keep only visible thumbnails plus one on either side. A separate render
  // task per tile means scrolling or closing never cancels the document page.
  function pageThumbnails(list,doc,go){
    const strip=node('div','','mt-outline-pages'),height=146,tiles=new Map();
    strip.style.height=doc.numPages*height+'px';
    list.replaceChildren(strip);
    let selected=1,active=0,paused=true;
    function release(n,tile){
      tiles.delete(n);
      tile.render?.cancel();
      tile.canvas.width=tile.canvas.height=0;
      tile.button.remove();
    }
    function pause(){
      paused=true;
      for(const [n,tile] of tiles)release(n,tile);
    }
    function pump(){
      if(paused)return;
      for(const [n,tile] of tiles){
        if(active>=2)return;
        if(tile.started)continue;
        active++;tile.started=true;
        paint(n,tile).finally(()=>{active--;pump()});
      }
    }
    async function paint(n,tile){
      try{
        const page=await doc.getPage(n);
        if(tiles.get(n)!==tile)return;
        const base=page.getViewport({scale:1});
        const viewport=page.getViewport({scale:Math.min(232/base.width,216/base.height)});
        const canvas=tile.canvas;
        canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
        tile.render=page.render({canvasContext:canvas.getContext('2d'),viewport});
        await tile.render.promise;
        if(tiles.get(n)===tile)tile.button.prepend(canvas);
        page.cleanup();
      }catch{} // The numbered page link remains usable without a thumbnail.
    }
    function update(){
      if(!list.clientHeight){pause();return}
      const start=Math.max(1,Math.floor(list.scrollTop/height)),end=Math.min(doc.numPages,
        Math.ceil((list.scrollTop+list.clientHeight)/height)+1);
      for(const [n,tile] of tiles)if(n<start||n>end)release(n,tile);
      const first=strip.firstElementChild;
      for(let n=start;n<=end;n++){
        if(!tiles.has(n)){
          const b=button('第 '+n+' 页',()=>go(n));
          b.className='mt-outline-page';b.style.top=(n-1)*height+'px';b.dataset.page=n;
          const canvas=node('canvas');canvas.setAttribute('aria-hidden','true');
          tiles.set(n,{button:b,canvas});
          strip.insertBefore(b,first&&n<Number(first.dataset.page)?first:null);
        }
        const b=tiles.get(n).button;
        if(n===selected)b.setAttribute('aria-current','page');
        else b.removeAttribute('aria-current');
      }
      pump();
    }
    function select(page){
      paused=false;selected=page;
      if((page-1)*height<list.scrollTop||page*height>list.scrollTop+list.clientHeight)
        list.scrollTop=(page-1)*height;
      update();
    }
    const resize=new ResizeObserver(()=>{
      if(!list.clientHeight)pause();
      else if(paused)select(selected);
      else update();
    });
    resize.observe(list);
    list.onscroll=update;
    return {select,pause,dispose(){resize.disconnect();list.onscroll=null;pause()}};
  }

  async function render(s,kind,data,size,{view,tools,hint,isCurrent,reload,sheet:readSheet,releaseWorkbook,changed,openFile}) {
    if (kind==='xlsx') tablePreview(data);
    else {
      const cut = data.byteLength < size;
      const text = decode(data,cut);
      // CSV records may span several physical lines. A source citation
      // must use the file's line numbers, never a parsed record index.
      if (kind==='table' && !s.file.line) {
        await library('papaparse');
        if (!isCurrent()) return;
        tablePreview(parseTable(text,s.file.ext,cut));
      } else if (kind==='md') {
        const html=await renderMarkdown(text,true);
        if (isCurrent()) markdownPreview(text,cut,html);
      } else textPreview(text,cut,kind==='table'?2:1);
    }

    function decode(data,cut) {
      const bytes=new Uint8Array(data);
      let encoding='utf-8';
      if (bytes[0]===255 && bytes[1]===254) encoding='utf-16le';
      else if (bytes[0]===254 && bytes[1]===255) encoding='utf-16be';
      else if (bytes.includes(0)) throw Error('文件包含二进制内容，无法作为文本显示。');
      try { return new TextDecoder(encoding,{fatal:true}).decode(bytes,{stream:cut}); }
      catch { return new TextDecoder('gb18030').decode(bytes,{stream:cut}); }
    }
    function showSource(pre,summary) {
      view.replaceChildren(pre);
      view.scrollTo(0,0);
      hint.textContent=summary;
      const {line,endLine}=s.file;
      if (!line) return;
      const last=endLine || line;
      const label=last===line ? `第 ${line} 行` : `第 ${line}–${last} 行`;
      let mark=pre.querySelector('mark');
      if (!mark) {
        // Keep a single text node on either side of the cited range. Physical
        // line numbers are independent of wrapping and Markdown rendering.
        const rows=pre.textContent.replace(/\r\n?/g,'\n').split('\n');
        const count=rows.length - Number(rows.at(-1)==='');
        if (last>count) {
          hint.textContent=label+' 超出预览范围 · '+summary;
          return;
        }
        mark=node('mark',rows.slice(line-1,last).join('\n'));
        pre.replaceChildren(line>1 ? rows.slice(0,line-1).join('\n')+'\n' : '', mark,
          last<rows.length ? '\n'+rows.slice(last).join('\n') : '');
      }
      hint.textContent=label+' · '+summary;
      view.scrollTop=mark.getBoundingClientRect().top-view.getBoundingClientRect().top-view.clientHeight*.3;
    }
    function textPreview(text,cut,limit) {
      const lines=text.split('\n',10001);
      if (lines.length>10000) {
        text=lines.slice(0,10000).join('\n');
        cut=true;
      }
      const pre = node('pre',text,'remote-text');
      const wrap = button('自动换行',()=>{
        wrap.setAttribute('aria-pressed',String(pre.classList.toggle('wrap')));
      });
      wrap.setAttribute('aria-pressed','false');
      tools.append(wrap);
      tools.hidden = false;
      showSource(pre,cut ? `仅预览开头部分（最多 ${limit} MiB 或 10,000 行），下载可获得完整文件。` : text ? '只读文本' : '空文件');
    }
    function markdownPreview(text,cut,html) {
      const article=node('article','','remote-md');
      article.innerHTML=html;
      const source=node('pre',text,'remote-text wrap');
      const rendered=button('阅读',()=>show(false)), raw=button('源码',()=>show(true));
      const summary=cut ? '仅预览开头 512 KiB，下载可获得完整文件。' : '只读预览 · 未加载外部资源';
      const entries=outline(article);
      let menu;
      if(!s.reader&&entries.length){
        menu=node('select','','md-outline');
        menu.setAttribute('aria-label','跳转到标题');
        menu.append(node('option','文稿目录'));
        for(const {depth,title} of entries)
          menu.append(node('option','　'.repeat(depth-1)+title));
        menu.onchange=()=>{
          const entry=entries[menu.selectedIndex-1];
          if(entry)jump(entry);
          menu.selectedIndex=0;
        };
      }
      function jump(entry) {
        if (!entry) { hint.textContent='未找到对应的标题。'; return; }
        const {el,title,slug}=entry;
        s.file.fragment=slug;
        view.scrollTop+=el.getBoundingClientRect().top-view.getBoundingClientRect().top-12;
        hint.textContent=title+' · '+summary;
        s.reader?.jumped(entry);
        changed?.();
      }
      function go(fragment) {
        const key=fragment.toLowerCase();
        jump(entries.find(e=>e.slug===key) || entries.find(e=>e.title.toLowerCase()===key));
      }
      connectLinks(article,s.file,target=>{
        if (!isCurrent()) return;
        const relative=s.file.relative || s.file.paths.relative.split(s.file.paths.separator).join('/');
        if (target.path!==relative) return openFile(target);
        if (target.line) {
          s.file.line=target.line;
          s.file.endLine=target.endLine;
          source.textContent=text;
          show(true);
        } else if (target.fragment) go(target.fragment);
        else view.scrollTo(0,0);
      });
      let top=s.readingTop || 0;
      function show(code) {
        if (article.parentNode===view) top=view.scrollTop;
        s.sourceMode=code;
        rendered.setAttribute('aria-pressed',String(!code));
        raw.setAttribute('aria-pressed',String(code));
        if(menu)menu.hidden=code;
        s.reader?.mode(code);
        if (code) showSource(source,summary);
        else {
          hint.textContent=summary;
          view.replaceChildren(article);
          view.scrollTo(0,top);
          s.reader?.restore();
          if (!top && s.file.fragment) go(s.file.fragment);
        }
        changed?.();
      }
      tools.append(rendered,raw);
      if (menu) tools.append(menu);
      s.reader?.markdown(article,entries,jump);
      tools.hidden=false;
      show(s.sourceMode ?? !!s.file.line);
    }
    function parseTable(text,ext,cut) {
      let delimiter=ext==='csv'?'':'\t';
      const parsed=window.Papa.parse(text,{delimiter,delimitersToGuess:[',','\t',';','|'],preview:1002,
        dynamicTyping:false,skipEmptyLines:false});
      let rows=parsed.data;
      if (cut || (rows.at(-1)?.length===1 && rows.at(-1)[0]==='')) rows.pop();
      let truncated=cut || rows.length>1000;
      rows=rows.slice(0,1000).map(r=>{
        if (r.length>100) truncated=true;
        return r.slice(0,100).map(t=>{
          if (t.length<=4096) return t;
          truncated=true;
          return t.slice(0,4096)+'…';
        });
      });
      return {rows,truncated,warning:parsed.errors.some(e=>e.type==='Quotes')};
    }
    function tablePreview(data) {
      const {names,snapshot}=data;
      const table=node('table','','remote-table'), scroller=view;
      const tabs=node('select'), search=node('input'), count=node('span','','file-count');
      const first=node('input'), label=node('label','首行表头');
      first.type='checkbox';first.checked=true;label.prepend(first);
      tabs.setAttribute('aria-label','切换工作表');
      search.type='search';search.placeholder='在预览行中查找';search.setAttribute('aria-label',search.placeholder);
      const prev=button('上一页',()=>{page--;draw();});
      const next=button('下一页',()=>{page++;draw();});
      const pageSize=50;
      let sheet,columns,page,matches;
      if (names) {
        names.forEach((name,i)=>{const opt=node('option',name);opt.value=String(i);tabs.append(opt);});
        tools.append(tabs);
      }
      tools.append(search,label,count,prev,next);
      tools.hidden=false;
      function show(loaded) {
        sheet=loaded;
        scroller.className='file-grid';
        scroller.replaceChildren(table);
        search.disabled=first.disabled=false;
        columns=Math.max(0,...sheet.rows.map(r=>r.length));
        const detail = [sheet.rows.length+' 行 × '+columns+' 列'];
        if (names) detail.unshift('第 '+(tabs.selectedIndex+1)+' / '+names.length+' 张工作表');
        if (sheet.truncated) detail.push('预览已截取，下载可获得完整内容');
        if (sheet.warning) detail.push('部分引号无法匹配');
        if (sheet.name) detail.push('公式仅显示已保存的结果');
        hint.textContent=detail.join(' · ');
        filter();
      }
      async function select() {
        s.sheetRequest?.abort();
        const request=s.sheetRequest=new AbortController();
        const index=tabs.selectedIndex;
        // Keep the selector usable while loading, but release the old grid and rows.
        sheet=null;
        matches=[];
        table.replaceChildren();
        search.value=count.textContent='';
        search.disabled=first.disabled=prev.disabled=next.disabled=true;
        scroller.setAttribute('aria-busy','true');
        scroller.className='file-empty';
        hint.textContent='正在读取工作表「'+names[index]+'」…';
        scroller.replaceChildren(node('span',hint.textContent));
        try {
          const loaded=await readSheet(snapshot,index,request.signal);
          if (isCurrent() && request===s.sheetRequest) show(loaded);
        } catch (err) {
          if (!isCurrent() || request!==s.sheetRequest) return;
          hint.textContent='可切换其他工作表或重新读取文件。';
          scroller.replaceChildren(node('strong','无法预览此工作表'),
            node('p',err.name==='TypeError'?'读取中断，请重试。':err.message),
            button('重试',select),button('重新读取文件',reload));
        } finally {
          if (isCurrent() && request===s.sheetRequest) {
            s.sheetRequest=null;
            scroller.removeAttribute('aria-busy');
          }
        }
      }
      function filter() {
        const q=search.value.toLowerCase();
        page=0;matches=[];
        sheet.rows.forEach((r,i)=>{
          if ((!i && first.checked) || (q && !r.some(t=>t.toLowerCase().includes(q)))) return;
          matches.push(i);
        });
        draw();
      }
      function draw() {
        const start=page*pageSize, shown=matches.slice(start,start+pageSize);
        const head=node('thead'),body=node('tbody'),hr=node('tr');
        hr.append(node('th','#'));
        for(let i=0;i<columns;i++) {
          const col=String.fromCharCode(65+i%26);
          const key=i<26 ? col : String.fromCharCode(64+Math.floor(i/26))+col;
          const th=node('th',(first.checked && sheet.rows[0]?.[i]) || key);
          th.scope='col';hr.append(th);
        }
        head.append(hr);
        for (const i of shown) {
          const tr=node('tr'),row=sheet.rows[i];
          tr.append(node('th',String(i+1)));
          for(let j=0;j<columns;j++) tr.append(node('td',row[j]??''));
          body.append(tr);
        }
        table.replaceChildren(head,body);
        if (!shown.length) {
          const td=node('td',search.value?'没有匹配行':'没有数据行');
          td.colSpan=columns+1;
          body.insertRow().append(td);
        }
        prev.disabled=!page;
        next.disabled=start+pageSize>=matches.length;
        count.textContent=matches.length?(start+1)+'–'+(start+shown.length)+' / '+matches.length:'0 行';
        scroller.scrollTo(0,0);
      }
      first.onchange=search.oninput=filter;
      if (names) {
        s.dispose=()=>{
          s.sheetRequest?.abort();
          releaseWorkbook(snapshot);
        };
        tabs.onchange=select;
        select();
      } else show(data);
    }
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

  return {render,renderMarkdown,tiff,documentReader};
})();
