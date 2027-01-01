'use strict';

// Drafts belong to this window and to the exact SSH / local binding, never
// to the profile, history or browser storage. A forced tree refresh must not
// silently turn an old draft into an edit of a newer file.
window.mossScriptEditor = (() => {
  const drafts = new Map();
  const pending = new Set();
  const programs = new Map([['py','python3'], ['sh','bash'], ['r','Rscript']]);
  const limit = 256 * 1024;
  const words = list => new Set(list.split(' '));
  const keywords = {
    r:words('if else for in while repeat function return next break TRUE FALSE NULL NA NA_integer_ NA_real_ NA_character_ NA_complex_ NaN Inf'),
    py:words('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case'),
    sh:words('if then elif else fi case esac for in do done while until function select time coproc export local readonly declare set unset source return exit break continue')
  };
  const shellCommands = words('echo printf read cd mkdir pwd cat head tail grep sed awk cut tr sort uniq wc find xargs mv cp rm test exec bash sh python python3 Rscript');

  // The textarea remains the only source for editing, saving and running.
  // Bound both scanning and DOM size so dense or large files stay plain text.
  function highlight(doc, code, lang) {
    if (code.length > 64 * 1024) return null;
    const token = /[#'"`]|0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[LiJj]?|\.?[\p{L}_][\p{L}\p{M}\p{N}_.]*|[-+*/%<>=!&|^~:$@]+/gu;
    const call = /[ \t]*\(/y;
    const spans = [];
    let match;
    while ((match = token.exec(code))) {
      const [word] = match, start = match.index;
      let kind;
      if (word === '#') {
        // Shell comments start at a word boundary, unlike ${#items[@]}.
        if (lang === 'sh' && start && !/[\s;|&()]/.test(code[start - 1])) continue;
        const end = code.indexOf('\n', start);
        token.lastIndex = end < 0 ? code.length : end;
        kind = 'comment';
      } else if (word === '"' || word === "'" || word === '`') {
        const quote = lang === 'py' && code.startsWith(word.repeat(3), start) ? word.repeat(3) : word;
        let i = start + quote.length;
        while (i < code.length) {
          if (code.startsWith(quote, i)) { i += quote.length; break; }
          if (lang === 'py' && quote.length === 1 && code[i] === '\n') break;
          if (code[i] === '\\' && !(lang === 'sh' && word === "'")) i++;
          i++;
        }
        token.lastIndex = Math.min(i, code.length);
        kind = 'string';
      } else if (/^\.?\d/.test(word)) kind = 'number';
      else if (keywords[lang].has(word)) kind = 'keyword';
      else if (/^[\p{L}_.]/u.test(word)) {
        call.lastIndex = token.lastIndex;
        if (!(lang === 'sh' && shellCommands.has(word)) && !call.test(code)) continue;
        kind = 'function';
      } else kind = 'operator';
      if (spans.length >= 3000) return null;
      spans.push([start,token.lastIndex,kind]);
    }
    const result = doc.createDocumentFragment();
    let from = 0;
    for (const [start,end,kind] of spans) {
      if (start > from) result.append(doc.createTextNode(code.slice(from,start)));
      const span = doc.createElement('span');
      span.className = 'mt-token-' + kind;
      span.textContent = code.slice(start,end);
      result.append(span);
      from = end;
    }
    if (from < code.length) result.append(doc.createTextNode(code.slice(from)));
    return result;
  }

  window.addEventListener('beforeunload', e => {
    if (!drafts.size) return;
    e.preventDefault();
    e.returnValue = '';
  });
  function mount(s, data, revision, ui) {
    const {file} = s, {host, root, project, parts} = file.body;
    const program = programs.get(file.ext);
    if (!program || !window.mossTerm?.mounted || !host || file.body.nas || file.body.local ||
        !revision || !s.fingerprint || file.paths.lossy || data.byteLength > limit ||
        /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(file.paths.absolute)) return false;
    let text;
    try {
      text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(data);
    } catch { return false; }
    // Textarea normalizes all line endings. Do not silently normalize mixed files.
    if (text.includes('\0') || /\r(?!\n)/.test(text) ||
        (text.includes('\r\n') && /(^|[^\r])\n/.test(text))) return false;
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const id = JSON.stringify([project,host,root,parts]);
    const {view,tools,hint,node,button,isCurrent} = ui;
    const pane = view.closest?.('.mt-file-pane');
    const original = text.slice(bom.length).replaceAll('\r\n','\n');
    const draft = drafts.get(id);
    let saved = original, busy = false;
    const conflict = draft && (draft.revision !== revision || draft.fingerprint !== s.fingerprint);
    const target = host === '@local' ? '本机' : host;
    const area = node('textarea','','mt-script-source');
    area.setAttribute('aria-label','编辑脚本 '+file.name);
    area.autocapitalize='off';
    area.autocomplete='off';
    area.setAttribute('autocorrect','off');
    area.spellcheck=false;
    area.wrap='off';
    area.value=draft?.text ?? saved;
    const lines = node('div','','mt-script-lines');
    lines.setAttribute('aria-hidden','true');
    const paint = node('pre','','mt-script-paint');
    paint.setAttribute('aria-hidden','true');
    paint.hidden = true;
    let composing = false;
    function syncScroll() {
      lines.scrollTop = area.scrollTop;
      view.style.setProperty?.('--mt-scroll-offset',area.scrollTop+'px');
      if (paint.hidden) return;
      paint.scrollTop = area.scrollTop;
      paint.scrollLeft = area.scrollLeft;
    }
    // Match the text viewport even when Windows reserves space for scrollbars.
    function align() {
      if (area.clientWidth) {
        lines.style.marginBottom = area.offsetHeight - area.clientHeight + 'px';
      }
      if (!paint.hidden && area.clientWidth) {
        paint.style.marginRight = area.offsetWidth - area.clientWidth + 'px';
        paint.style.marginBottom = area.offsetHeight - area.clientHeight + 'px';
      }
      syncScroll();
    }
    const resize = window.ResizeObserver && new window.ResizeObserver(align);
    function repaint(nativeInput) {
      let fragment;
      if (!nativeInput) {
        try { fragment = highlight(area.ownerDocument,area.value,file.ext); }
        catch { /* Native text stays visible if the optional color layer fails. */ }
      }
      const wasHidden = paint.hidden;
      paint.hidden = !fragment;
      if (fragment) paint.replaceChildren(fragment);
      else paint.replaceChildren();
      if (wasHidden && fragment) align();
      else syncScroll();
    }
    const position = node('span','','mt-script-position');
    const status = node('span','','mt-script-status');
    const save = button('保存',()=>submit(false),'保存脚本 (Ctrl/⌘+S)');
    const launch = button('运行',()=>submit(true));
    save.setAttribute('aria-keyshortcuts','Control+S Meta+S');
    launch.setAttribute('aria-keyshortcuts','Control+Enter Meta+Enter');
    const reload = button('重读',()=>s.reload(),'重新读取脚本');
    save.className='mt-script-save';
    launch.className='mt-script-run';
    launch.title='在新终端运行 (Ctrl/⌘+Enter)';
    const dirty = () => area.value !== saved;
    const bound = () => {
      const p = currentProject();
      return isCurrent() && p?.id===project && p.host===host && p.root===root;
    };
    function notice(label, error=false) {
      hint.textContent=label;
      hint.classList.toggle('mt-script-error',error);
    }
    function cursor() {
      const head=area.selectionDirection==='backward'?area.selectionStart:area.selectionEnd;
      const prefix=area.value.slice(0,head);
      const count=prefix.split('\n').length;
      view.style.setProperty?.('--mt-caret-row',String(count-1));
      position.textContent=count+' : '+(prefix.length-prefix.lastIndexOf('\n'));
    }
    function update() {
      const changed=dirty();
      area.readOnly=busy;
      reload.disabled=busy;
      save.disabled=busy || !changed || !!conflict;
      launch.disabled=busy || !!conflict;
      status.textContent=changed?'● 未保存':'已保存';
      status.classList.toggle('dirty',changed);
      pane?.toggleAttribute('data-dirty',changed);
      launch.textContent=changed?'保存并运行':'运行';
      ui.resultButton.disabled=changed || busy;
    }
    function edit(event) {
      if (!isCurrent()) return;
      if (dirty()) {
        drafts.set(id,{path:file.paths.relative,text:area.value,revision:conflict ? draft.revision : revision,
          fingerprint:conflict ? draft.fingerprint : s.fingerprint});
      } else drafts.delete(id);
      const count=area.value.split('\n').length;
      if (Number(lines.dataset.count)!==count) {
        lines.textContent=Array.from({length:count},(_,i)=>i+1).join('\n');
        lines.dataset.count=count;
      }
      repaint(composing || event?.isComposing);
      if (conflict) notice('原文件已变更。请先复制草稿，再重读脚本。',true);
      else notice(program+' · UTF-8 · '+(eol==='\n'?'LF':'CRLF'));
      cursor();
      update();
    }
    async function submit(run) {
      if (busy || conflict || (!run && !dirty())) return;
      if (!bound()) { notice('工作目录已切换，请重新打开。',true); return; }
      const contents=bom+area.value.replaceAll('\n',eol);
      if (contents.includes('\0') || new TextEncoder().encode(contents).length>limit) {
        notice('脚本必须为不超过 256 KiB 的 UTF-8 文本。',true);
        return;
      }
      if (run) {
        const action=dirty()?'先保存改动，再运行':'运行已保存的';
        const description=[action+'脚本？',file.paths.absolute,
          '目标　'+target+' · 新终端','工作目录　'+root,'解释器　'+program].join('\n');
        const message=area.ownerDocument.documentElement?.lang==='en'
          ? [dirty()?'Save changes and run this script?':'Run the saved script?',file.paths.absolute,
            'Target  '+target+' · New terminal','Working directory  '+root,'Interpreter  '+program].join('\n')
          : description;
        if (!area.ownerDocument.defaultView.confirm(message)) return;
      }
      busy=true;
      pending.add(s);
      update();
      try {
        if (dirty()) {
          notice('正在保存…');
          const result=await ui.write({revision,fingerprint:s.fingerprint,text:contents});
          if (!bound()) return;
          saved=area.value;
          revision=result.revision;
          s.fingerprint=result.fingerprint;
          ui.size.textContent=ui.formatSize(result.size);
          drafts.delete(id);
          update();
          notice('已保存到 '+target);
        }
        if (run && bound()) {
          await window.projectTerminal.runScript({project,host,root,parts,revision,fingerprint:s.fingerprint});
          if (isCurrent()) {
            window.mossTerm?.scriptOutput?.(true);
            notice('请在新终端查看运行结果。');
          }
        }
      } catch (error) {
        if (isCurrent()) notice(error.message || '操作中断，请先核对文件版本。',true);
      } finally {
        pending.delete(s);
        busy=false;
        if (isCurrent()) update();
      }
    }
    s.draftId=id;
    s.canLeave=()=>{
      if (busy) {
        notice('脚本操作尚未完成，请稍候。');
        return false;
      }
      const prompt='放弃 '+file.name+' 中未保存的改动？';
      return !dirty() || area.ownerDocument.defaultView.confirm(window.mossLocale?.t(prompt)??prompt);
    };
    // Only discard after all navigation guards have agreed and cleanup begins.
    s.discard=()=>drafts.delete(id);
    s.dispose=()=>{
      resize?.disconnect();
      view.style.removeProperty?.('--mt-caret-row');
      view.style.removeProperty?.('--mt-scroll-offset');
      pane?.removeAttribute('data-dirty');
      window.mossTerm?.scriptOutput?.(false);
      hint.classList.remove('mt-script-error');
      ui.resultButton.disabled=false;
    };
    area.oninput=edit;
    area.onscroll=syncScroll;
    area.addEventListener?.('compositionstart',()=>{
      composing=true;
      paint.hidden=true;
    });
    area.addEventListener?.('compositionend',()=>{
      composing=false;
      edit();
    });
    area.onselect=area.onkeyup=area.onclick=cursor;
    // Escape then Tab releases focus for keyboard navigation. Changing
    // indentation goes through the same draft and save guards as typing.
    let releaseTab=false;
    area.setAttribute('aria-description',area.ownerDocument.documentElement?.lang==='en'
      ? 'Tab indents. Press Escape then Tab to leave the editor.'
      : 'Tab 缩进。按 Esc 后再按 Tab 可离开编辑器。');
    area.onkeydown=e=>{
      if (composing || e.isComposing || e.keyCode===229)return;
      if(e.key==='Escape'){releaseTab=true;return}
      const leave=releaseTab;
      if(e.key!=='Shift')releaseTab=false;
      if(!leave&&!area.readOnly&&e.key==='Tab'&&!e.ctrlKey&&!e.metaKey&&!e.altKey){
        e.preventDefault();e.stopPropagation();
        const a=area.selectionStart,b=area.selectionEnd,code=area.value;
        const indent=file.ext==='py'?'    ':'  ';
        if(a===b&&!e.shiftKey)area.setRangeText(indent,a,b,'end');
        else{
          const l=a?code.lastIndexOf('\n',a-1)+1:0;
          const r=b>a&&code[b-1]==='\n'?b-1:b;
          const fragment=code.slice(l,r);
          const next=e.shiftKey?fragment.replace(file.ext==='py'?/^(?: {1,4}|\t)/gm:/^(?: {1,2}|\t)/gm,''):
            fragment.replace(/^/gm,indent);
          area.setRangeText(next,l,r,'end');
          if(a!==b)area.setSelectionRange(l,b+next.length-fragment.length);
        }
        edit();return;
      }
      if (e.altKey || e.shiftKey || !(e.ctrlKey||e.metaKey) ||
          !(e.code==='KeyS'||e.key==='Enter')) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) submit(e.key==='Enter');
    };
    view.className='mt-script-view';
    view.append(lines,paint,area);
    resize?.observe(area);
    tools.append(status,position);
    (ui.extras||tools).append(reload);
    tools.append(save,launch);
    tools.hidden=false;
    edit();
    return true;
  }
  function canLeave(current,win) {
    if (current?.canLeave && !current.canLeave()) return false;
    if (pending.size) return false;
    // Refreshing a directory can detach its editor while keeping the draft.
    const hidden=[...drafts].filter(([id])=>id!==current?.draftId);
    if (!hidden.length) return true;
    const prompt='放弃以下脚本中未保存的改动？';
    return win.confirm((window.mossLocale?.t(prompt)??prompt)+'\n'+hidden.map(([,d])=>d.path).join('\n'));
  }
  return {mount,canLeave,hasDraft:()=>drafts.size>0,discardAll:()=>drafts.clear()};
})();
