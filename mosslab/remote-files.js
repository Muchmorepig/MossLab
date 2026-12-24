'use strict';

// The desktop and the SSH launch link share the existing one-launch capability.
// terminal.js removes the fragment and deletes the temporary global immediately after this script.
window.remoteFiles = (() => {
  const key = window.mossTerminalKey || new URLSearchParams(location.hash.slice(1)).get('terminal');
  const pane = $('remotePreview'), view = $('fileView'), notice = $('fileTransfer');
  const quickDialog = document.createElement('dialog');
  quickDialog.id = 'fileQuickPreview';
  quickDialog.setAttribute('aria-labelledby','fileTitle');
  document.body.append(quickDialog);
  const libraries = new Map();
  const native = !!window.ipc?.postMessage;
  let transferJob, noticeTimer;

  function node(tag, text='', cls='') {
    const el = textNode(tag, text);
    if (cls) el.className = cls;
    return el;
  }
  function button(label, handler, title) {
    const b = node('button',label);
    b.type = 'button';
    b.onclick = handler;
    if (title) { b.title = title; b.setAttribute('aria-label',title); }
    return b;
  }
  function icon(path) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const line = document.createElementNS(svg.namespaceURI,'path');
    line.setAttribute('d',path);
    svg.append(line);
    return svg;
  }
  const down = () => icon('M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5');
  const pathIcon = () => icon('M7 5h10a4 4 0 0 1 0 8H7a3 3 0 0 0 0 6h10M7 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0M21 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0');
  const pathDialog = $('pathDialog'), pathStatus = $('pathStatus');
  let copyRequest = 0;
  function showPaths(paths) {
    $('pathSource').textContent = paths.host;
    $('pathAbsolute').textContent = paths.absolute;
    $('pathRelative').textContent = paths.relative;
    $('copyAbsolute').disabled = $('copyRelative').disabled = paths.lossy;
    pathStatus.textContent = paths.lossy
      ? '文件或目录名包含无法用 UTF-8 显示的字符。路径仅供查看，已停用复制。'
      : paths.local ? '相对路径以当前课题的本地文件夹为起点。'
      : '相对路径以课题关联的 '+(paths.nas?'NAS':'SSH')+' 根目录为起点，点号（.）表示根目录本身。';
    pathDialog.showModal();
  }
  function pathButton(paths, label) {
    const b = button('',event => {
      // A directory's path button lives inside its expandable summary.
      event.preventDefault();
      event.stopPropagation();
      showPaths(paths);
    },'查看路径 '+label);
    b.className = 'remote-path';
    b.setAttribute('aria-haspopup','dialog');
    b.setAttribute('aria-controls','pathDialog');
    b.append(pathIcon());
    return b;
  }
  async function copyPath(field, label) {
    const request = ++copyRequest;
    try {
      await navigator.clipboard.writeText(field.textContent);
      if (request===copyRequest) pathStatus.textContent = '已复制'+label;
    } catch {
      if (request!==copyRequest || !pathDialog.open) return;
      // The clipboard API may be unavailable in a browser or WebView.
      field.focus();
      const range = document.createRange();
      range.selectNodeContents(field);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      pathStatus.textContent = '已选中'+label+'，请按 '+(navigator.platform.startsWith('Mac')?'⌘':'Ctrl')+'+C 手动复制。';
    }
  }
  $('copyAbsolute').onclick = () => copyPath($('pathAbsolute'),'绝对路径');
  $('copyRelative').onclick = () => copyPath($('pathRelative'),'相对路径');
  $('pathClose').onclick = () => pathDialog.close();
  pathDialog.onclose = () => {
    if (pathDialog.open) return;
    ++copyRequest;
    $('pathSource').textContent = $('pathAbsolute').textContent = $('pathRelative').textContent = pathStatus.textContent = '';
  };
  $('treeLocation').append(pathIcon());
  function formatSize(size) {
    let unit = 0;
    while (size >= 1024 && unit < 4) { unit++; size /= 1024; }
    return (unit ? size.toFixed(1) : size) + ' ' + ['B','KiB','MiB','GiB','TiB'][unit];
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
  function row(project, entry, parts, names) {
    const ext = entry.name.includes('.') ? entry.name.split('.').pop().toLowerCase() : '';
    const keys = [...parts,entry.key];
    const file = {
      name:entry.name, ext, paths:entryPaths(project,[...names,entry.name],keys),
      body:project.nas
        ? {project:project.id,nas:project.nas,parts:keys}
        : {project:project.id,root:project.root,host:project.host,parts:keys}
    };
    const line = node('div','','remote-row');
    const open = button(entry.name,() => treePreview.preview(file,open));
    open.title = '预览 '+entry.name;
    open.className = 'remote-open';
    const tag = node('span',ext && /^[a-z0-9]{1,5}$/.test(ext) ? ext.toUpperCase() : 'FILE','file-type');
    tag.setAttribute('aria-hidden','true');
    tag.dataset.format = ext;
    const save = button('下载',()=>download(file),'下载 '+entry.name);
    save.prepend(down());
    save.className = 'remote-save';
    save.disabled = open.disabled = !key;
    line.append(tag, open, save, pathButton(file.paths,entry.name));
    return line;
  }
  async function fetchFile(file, action, signal) {
    const res = await fetch('/api/remote/'+action,{
      method:'POST', signal, body:JSON.stringify(file.body),
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key}
    });
    if (!res.ok) throw Error((await res.json()).error || '无法读取文件。');
    return res;
  }
  // Keep the launch key private. Resolve terminal paths relative to the SSH
  // binding, even if the file browser is currently showing a NAS directory.
  function terminalPath(relative) {
    const names = relative.split('/');
    const parts = names.map(n => btoa(String.fromCharCode(...new TextEncoder().encode(n))));
    return {names,parts};
  }
  function openTerminal({id,host,root},relative,line,endLine,focus) {
    const project=currentProject();
    if (!key || !root || id!==project?.id || host!==project.host || root!==project.root) return;
    return openMatch({project:id,host,root},terminalPath(relative),focus,line,endLine);
  }
  function figureFile(project, relative) {
    const {names,parts}=terminalPath(relative);
    const {id, host, root} = project;
    const body = {project:id, host, root, parts, figure:true};
    const name = names.at(-1);
    return {
      name, relative, ext:name.split('.').pop().toLowerCase(),
      read:signal => fetchFile({body},'preview',signal),
      watch:async (revision,signal) => (await fetchFile({body:{...body,watch:true,revision}},'preview',signal)).json(),
      download:() => download({name,body})
    };
  }
  function releaseWorkbook(snapshot) {
    // Cleanup must survive aborting the preview's own request.
    fetchFile({body:{snapshot,close:true}},'sheet').catch(()=>{});
  }
  function message(text, error=false) {
    clearTimeout(noticeTimer);
    (quickDialog.open ? quickDialog : document.body).append(notice);
    notice.hidden = false;
    notice.classList.toggle('failed',error);
    notice.querySelector('span').textContent = text;
    notice.querySelector('button').textContent = transferJob ? '取消' : '关闭';
    if (!transferJob) noticeTimer=setTimeout(()=>{notice.hidden=true;}, error?10000:5000);
  }
  function transfer(ticket, data) {
    if (!transferJob || transferJob.ticket!==ticket) return;
    const name = transferJob.name;
    if (!data.done) {
      message('正在下载 '+name+' · '+formatSize(data.bytes)+' / '+formatSize(data.total));
      return;
    }
    transferJob = null;
    message(data.error || (data.canceled ? '已取消下载' : '已保存 '+name),!!data.error);
  }
  notice.querySelector('button').onclick = ()=>{
    if (!transferJob) {notice.hidden=true;return;}
    if (transferJob.ticket) window.ipc.postMessage(JSON.stringify({action:'cancel-remote',ticket:transferJob.ticket}));
    else transferJob.controller.abort();
  };
  async function download(file) {
    if (transferJob) {message('正在下载 '+transferJob.name+'，请稍后再试。');return;}
    const controller = new AbortController();
    transferJob = {name:file.name,controller};
    message('正在准备下载 '+file.name);
    try {
      const res = await fetchFile(file,'prepare',controller.signal);
      const {ticket,name,size} = await res.json();
      if (native) {
        transferJob.ticket = ticket;
        message('正在下载 '+name+' · '+formatSize(size));
        window.ipc.postMessage(JSON.stringify({action:'save-remote',ticket}));
      } else {
        const a = node('a');
        a.href = '/api/remote/download/'+encodeURIComponent(ticket);
        a.download = name;
        document.body.append(a);
        a.click();
        a.remove();
        transferJob = null;
        message('已交给浏览器下载 '+name);
      }
    } catch (err) {
      transferJob = null;
      message(controller.signal.aborted?'已取消下载':err.message,!controller.signal.aborted);
    }
  }

  // Keep the user's wide layout for this window. The compact drawer is transient.
  const server = $('server'), treeToggle = $('fileTreeToggle'), dismiss = $('fileTreeDismiss');
  const compactTree = matchMedia('(max-width:960px)');
  let collapsed = false, drawer = false;
  function updateTree() {
    const visible = compactTree.matches ? drawer : !collapsed;
    const action = visible ? '收起文件树' : '展开文件树';
    treeToggle.setAttribute('aria-expanded', String(visible));
    treeToggle.setAttribute('aria-label', action);
    treeToggle.title = action+' (Ctrl+B)';
    server.classList.toggle('tree-collapsed',collapsed);
    server.classList.toggle('tree-drawer',drawer);
    dismiss.hidden = !drawer;
    pane.inert = drawer;
  }
  function hideDrawer(restore=false) {
    drawer=false;
    updateTree();
    if (restore) treeToggle.focus({preventScroll:true});
  }
  function toggleTree() {
    const current=treePreview.active();
    if (!current || quickDialog.open) return;
    if (compactTree.matches) {
      if (drawer) return hideDrawer(true);
      drawer=true;
      updateTree();
      current.origin.scrollIntoView({block:'nearest'});
      dismiss.focus({preventScroll:true});
      return;
    }
    // Reflow text around the visible paragraph without fetching the file again.
    const box=view.getBoundingClientRect();
    const anchor=document.elementFromPoint(box.left+box.width/2,box.top+12)?.closest('.remote-md > *');
    const y=anchor?.getBoundingClientRect().top;
    collapsed=!collapsed;
    updateTree();
    if (anchor && view.contains(anchor)) view.scrollTop+=anchor.getBoundingClientRect().top-y;
    if (!collapsed) current.origin.scrollIntoView({block:'nearest'});
    else if ($('projectFiles').contains(document.activeElement)) treeToggle.focus({preventScroll:true});
  }
  compactTree.addEventListener('change',()=>{
    const wasFocused=$('projectFiles').contains(document.activeElement);
    hideDrawer();
    if (treePreview.active() && wasFocused && !server.hidden) treeToggle.focus({preventScroll:true});
  });
  treeToggle.onclick=toggleTree;
  dismiss.onclick=$('fileTreeShade').onclick=()=>hideDrawer(true);
  document.addEventListener('focusin',e=>{
    if (drawer && !server.contains(e.target) && !e.target.closest('dialog')) hideDrawer();
  });
  document.addEventListener('keydown', e => {
    if (!treePreview.active() || server.hidden || e.isComposing || e.defaultPrevented ||
        document.querySelector('dialog:modal') || $('terminal').contains(e.target)) return;
    if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.code==='KeyB' &&
        !e.target.closest('input,textarea,select,[contenteditable]')) {
      e.preventDefault();
      if (!e.repeat) toggleTree();
      return;
    }
    if (e.key!=='Escape' || (e.target !== document.body && !server.contains(e.target))) return;
    e.preventDefault();
    if (drawer) hideDrawer(true);
    else treePreview.close(true);
  });
  async function renderMarkdown(text) {
    await library('markdown-it');
    const md = window.markdownit({html:false,linkify:false,typographer:false});
    // Keep the document inert. No remote images, scripts, or active links.
    md.renderer.rules.link_open = md.renderer.rules.link_close = ()=>'';
    md.renderer.rules.image = (tokens,i)=>md.utils.escapeHtml(tokens[i].content);
    return md.render(text);
  }

  // The two viewers own separate render jobs, canvases and workbook snapshots.
  // Only one copy of the preview controls is connected to the DOM at a time,
  // preserving IDs, the tree reader's scroll position and the active workspace.
  const quickPane = pane.cloneNode(true);
  const treePreview = createViewer(pane, false);
  const quickPreview = createViewer(quickPane, true);
  const placeholder = node('div','','file-preview-slot');
  let saved;
  function showQuick(focus) {
    if (quickDialog.open) return;
    saved = {focus, left:view.scrollLeft, top:view.scrollTop};
    placeholder.hidden=pane.hidden;
    pane.replaceWith(placeholder);
    quickDialog.append(quickPane);
    if (!notice.hidden) quickDialog.append(notice);
    quickDialog.showModal();
  }
  function hideQuick(restore) {
    if (!saved) return;
    const {focus,left,top}=saved;
    saved=null;
    if (quickDialog.contains(notice)) document.body.append(notice);
    quickPane.remove();
    placeholder.replaceWith(pane);
    quickDialog.close();
    view.scrollTo(left,top);
    if (restore && focus?.isConnected) focus.focus({preventScroll:true});
  }
  quickDialog.oncancel = e => {
    e.preventDefault();
    quickPreview.close(true);
  };
  quickDialog.onclose = () => {
    // Workspace transitions may close all dialogs programmatically.
    if (!quickDialog.open && saved) quickPreview.close(false);
  };
  function closePreview() {
    if (pathDialog.open) pathDialog.close();
    quickPreview.close(false);
    treePreview.close(false);
  }

  function createViewer(pane,quick) {
    const field = id => pane.querySelector('#'+id);
    const view=field('fileView'), tools=field('fileTools'), hint=field('fileHint');
    const downloadButton=field('fileDownload');
    let current;
    downloadButton.prepend(down());
    field('filePath').prepend(pathIcon());
    field('filePath').onclick = () => { if (current) showPaths(current.file.paths); };
    field('fileSearchAgain').hidden=!key;
    field('fileTreeToggle').hidden=quick;
    field('fileClose').onclick = () => close(true);
    function close(restore) {
      if (!current) return;
      if (pathDialog.open) pathDialog.close();
      const {origin}=current;
      cleanup();
      pane.hidden=true;
      field('fileTitle').textContent = field('fileTitle').title = field('filePathText').textContent = field('filePath').title = '';
      field('fileBadge').textContent='';
      if (quick) hideQuick(restore);
      else {
        hideDrawer();
        server.classList.remove('previewing');
        if (restore && origin.isConnected) origin.focus({preventScroll:true});
      }
    }
    function cleanup() {
      const old = current;
      current = null;
      if (old) {
        if (!quick) old.origin.removeAttribute('aria-current');
        old.controller.abort();
        old.dispose?.();
      }
      view.replaceChildren();
      tools.replaceChildren();
      tools.hidden = true;
      hint.textContent = field('fileSize').textContent = '';
      view.className = '';
      view.removeAttribute('aria-busy');
      view.scrollTo(0,0);
    }

    downloadButton.onclick = () => { if(current) download(current.file); };
    function error(s, reason) {
      if (s!==current) return;
      view.className='file-empty';
      view.replaceChildren(node('strong','无法预览'),node('p',reason),button('重新读取',()=>preview(s.file,s.origin)));
      hint.textContent = s.file.body.local?'可点击右上角的「另存为」。':'可点击右上角的「下载原文件」。';
      tools.hidden = true;
    }
    async function preview(file,origin) {
      cleanup();
      const s = current = {file, origin, controller:new AbortController()};
      if (!quick) origin.setAttribute('aria-current','true');
      field('fileTitle').textContent = field('fileTitle').title = file.name;
      field('filePathText').textContent = (quick?(file.body.local?'本地 · ':'服务器 · '):'')+file.paths.relative;
      downloadButton.lastChild.textContent=file.body.local?'另存为':'下载原文件';
      field('filePath').title = file.paths.absolute;
      field('fileBadge').textContent = /^[a-z0-9]{1,5}$/.test(file.ext) ? file.ext.toUpperCase() : 'FILE';
      field('fileBadge').dataset.format = file.ext;
      view.className='file-empty';
      view.setAttribute('aria-busy','true');
      view.append(node('span',file.body.local?'正在读取本地文件…':file.body.nas?'正在读取 NAS 文件…':'正在通过 SSH 读取文件…'));
      pane.hidden = false;
      if (quick) showQuick(origin);
      else {
        hideDrawer();
        server.classList.add('previewing');
        origin.scrollIntoView({block:'nearest'});
      }
      view.focus({preventScroll:true});
      try {
        const res = await fetchFile(file,'preview',s.controller.signal);
        const kind = res.headers.get('X-Preview-Kind'), size = Number(res.headers.get('X-File-Size'));
        const data = kind==='xlsx' ? await res.json() : await res.arrayBuffer();
        if (current!==s) {
          if (kind==='xlsx') releaseWorkbook(data.snapshot);
          return;
        }
        field('fileSize').textContent = formatSize(size);
        view.replaceChildren();
        view.className = '';
        if (kind==='pdf') await pdfPreview(s,data);
        else if (kind==='image') await imagePreview(s,data);
        else if (kind==='xlsx') tablePreview(s,data);
        else {
          const cut = data.byteLength < size;
          const text = decode(data,cut);
          // CSV records may span several physical lines. A source citation
          // must use the file's line numbers, never a parsed record index.
          if (kind==='table' && !file.line) {
            await library('papaparse');
            if (current!==s) return;
            tablePreview(s,parseTable(text,file.ext,cut));
          } else if (kind==='md') {
            const html=await renderMarkdown(text);
            if (current===s) markdownPreview(text,cut,html);
          } else textPreview(text,cut,kind==='table'?2:1);
        }
      } catch (err) {
        error(s,err.name==='TypeError'?'读取中断，请检查连接或刷新目录。':err.message);
      } finally {
        if (s===current && !s.sheetRequest) view.removeAttribute('aria-busy');
      }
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
      const {line,endLine}=current.file;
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
      function show(code) {
        rendered.setAttribute('aria-pressed',String(!code));
        raw.setAttribute('aria-pressed',String(code));
        if (code) return showSource(source,summary);
        hint.textContent=summary;
        view.replaceChildren(article);
        view.scrollTo(0,0);
      }
      tools.append(rendered,raw);tools.hidden=false;
      show(!!current.file.line);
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
    function tablePreview(s,data) {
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
          const body={...s.file.body,snapshot,index};
          const res=await fetchFile({body},'sheet',request.signal);
          const loaded=await res.json();
          if (current===s && request===s.sheetRequest) show(loaded);
        } catch (err) {
          if (current!==s || request!==s.sheetRequest) return;
          hint.textContent='可切换其他工作表或重新读取文件。';
          scroller.replaceChildren(node('strong','无法预览此工作表'),
            node('p',err.name==='TypeError'?'读取中断，请重试。':err.message),
            button('重试',select),button('重新读取文件',()=>preview(s.file,s.origin)));
        } finally {
          if (current===s && request===s.sheetRequest) {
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
    async function pdfPreview(s,data) {
      const pdf=await import('/pdf.mjs');
      if (current!==s) return;
      pdf.GlobalWorkerOptions.workerSrc='/pdf.worker.mjs';
      const loading=pdf.getDocument({data,isEvalSupported:false,useSystemFonts:true,enableXfa:false,
        maxImageSize:32000000,stopAtErrors:true});
      let render,seq=0,timer,zoom=1,index=1;
      // Dock changes only the available height. Do not discard or repaint
      // a page on every drag frame, or while its workspace is hidden.
      let lastWidth = 0, paintedIndex = 0;
      const observer = new ResizeObserver(()=>{
        if (!view.clientWidth || view.clientWidth === lastWidth) return;
        lastWidth = view.clientWidth;
        clearTimeout(timer);
        timer=setTimeout(paint,130);
      });
      s.dispose=()=>{
        clearTimeout(timer);
        observer.disconnect();
        render?.cancel();
        loading.destroy().catch(()=>{});
      };
      let doc;
      try { doc = await loading.promise; }
      catch(err) {throw Error(err.name==='PasswordException'?'加密 PDF 请下载后使用本机阅读器打开。':'PDF 内容不完整或不受支持。');}
      if (current!==s) return;
      const prev=button('上一页',()=>go(index-1)), next=button('下一页',()=>go(index+1));
      const page=node('input');
      page.type='number';page.value='1';page.min='1';page.max=String(doc.numPages);
      page.setAttribute('aria-label','PDF 页码');
      const minus=button('−',()=>scale(zoom/1.25),'缩小');
      const plus=button('＋',()=>scale(zoom*1.25),'放大');
      const fit=button('适应宽度',()=>scale(1));
      const ratio=node('span');
      function go(n) {
        index=Math.max(1,Math.min(doc.numPages,Math.round(n)||index));
        page.value=String(index);
        paint();
      }
      function scale(n) {zoom=Math.min(3.1,Math.max(.4,n));paint();}
      page.onchange=()=>go(Number(page.value));
      page.onkeydown=e=>{if(e.key==='Enter')page.blur();};
      tools.append(prev,page,node('span','/ '+doc.numPages),next,node('span','','tool-spacer'),minus,ratio,plus,fit);
      tools.hidden=false;
      view.className='file-pdf';
      async function paint(){
        if (s!==current) return;
        if (!view.clientWidth) { lastWidth=0; return; }
        render?.cancel();
        const token=++seq;
        prev.disabled=index<=1;next.disabled=index>=doc.numPages;
        ratio.textContent=Math.round(zoom*100)+'%';
        hint.textContent='正在渲染第 '+index+' 页…';
        try {
          const pdfPage=await doc.getPage(index);
          if (token!==seq || current!==s) return;
          const normal=pdfPage.getViewport({scale:1});
          const width=Math.max(200,view.clientWidth-44)*zoom;
          const height=width*normal.height/normal.width;
          const density=Math.min(2,window.devicePixelRatio||1,Math.sqrt(12000000/(width*height)),8000/Math.max(width,height));
          const viewport=pdfPage.getViewport({scale:width/normal.width*density});
          const canvas=node('canvas');
          canvas.width=Math.ceil(viewport.width);
          canvas.height=Math.ceil(viewport.height);
          canvas.style.width=width+'px';
          canvas.setAttribute('aria-label','第 '+index+' 页');
          render=pdfPage.render({canvasContext:canvas.getContext('2d'),viewport});
          await render.promise;
          if (token!==seq || current!==s) return;
          const old = view.firstElementChild;
          const factor = paintedIndex === index && old?.clientWidth ? width / old.clientWidth : 0;
          const left = view.scrollLeft * factor, top = view.scrollTop * factor;
          view.replaceChildren(canvas);
          paintedIndex = index;
          view.scrollTo(left,top);
          hint.textContent='第 '+index+' 页，共 '+doc.numPages+' 页';
          pdfPage.cleanup();
        }catch(err){
          if (token===seq && s===current && err.name!=='RenderingCancelledException') error(s,'此页无法显示，请下载原文件查看。');
        }
      }
      observer.observe(view);
    }
    async function imagePreview(s,data) {
      const url=URL.createObjectURL(new Blob([data],{type:'image/'+(s.file.ext==='jpg'?'jpeg':s.file.ext)}));
      s.dispose=()=>URL.revokeObjectURL(url);
      const img=node('img');img.alt=s.file.name;img.src=url;
      try {await img.decode();} catch {throw Error('图片损坏或无法解码。');}
      if (s!==current) return;
      view.className='file-image';view.append(img);
      const buttonSize=button('原始大小',()=>{
        buttonSize.textContent=img.classList.toggle('original')?'适应窗口':'原始大小';
      });
      tools.append(buttonSize);tools.hidden=false;
      hint.textContent=img.naturalWidth+' × '+img.naturalHeight+' px';
    }
    return {preview,close,active:()=>current};
  }
  async function nasRequest(body) {
    return (await fetchFile({body},'nas')).json();
  }
  async function search(body,signal){
    return (await fetchFile({body},'search',signal)).json();
  }
  function openMatch(location,match,focus,line=null,endLine=null){
    const {names,parts}=match, name=names.at(-1);
    const source=location.local?{host:'本地课题文件夹',local:true,root:location.local}:location;
    const file={name,line,endLine,ext:name.includes('.')?name.split('.').pop().toLowerCase():'',
      paths:entryPaths(source,names,parts),body:{...location,parts}};
    return quickPreview.preview(file,focus);
  }
  return {row,figureFile,openTerminal,pathButton,showPaths,transfer,closePreview,renderMarkdown,previewing:()=>!!treePreview.active(),busy:()=>!!transferJob,nasRequest,search,openMatch,authorized:!!key};
})();
