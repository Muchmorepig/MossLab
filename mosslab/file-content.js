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
      return {el,title,slug};
    });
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
      const menu=node('select','','md-outline');
      menu.setAttribute('aria-label','跳转到标题');
      menu.append(node('option','文稿目录'));
      for (const {el,title} of entries)
        menu.append(node('option','　'.repeat(Number(el.tagName[1])-1)+title));
      menu.onchange=()=>{
        const entry=entries[menu.selectedIndex-1];
        if (entry) jump(entry);
        menu.selectedIndex=0;
      };
      function jump(entry) {
        if (!entry) { hint.textContent='未找到对应的标题。'; return; }
        const {el,title,slug}=entry;
        s.file.fragment=slug;
        view.scrollTop+=el.getBoundingClientRect().top-view.getBoundingClientRect().top-12;
        hint.textContent=title+' · '+summary;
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
        menu.hidden=code;
        if (code) showSource(source,summary);
        else {
          hint.textContent=summary;
          view.replaceChildren(article);
          view.scrollTo(0,top);
          if (!top && s.file.fragment) go(s.file.fragment);
        }
        changed?.();
      }
      tools.append(rendered,raw);
      if (entries.length) tools.append(menu);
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

  return {render,renderMarkdown,tiff};
})();
