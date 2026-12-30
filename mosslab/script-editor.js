'use strict';

// Drafts belong to this window and to the exact SSH / local binding, never
// to the profile, history or browser storage. A forced tree refresh must not
// silently turn an old draft into an edit of a newer file.
window.mossScriptEditor = (() => {
  const drafts = new Map();
  const pending = new Set();
  const programs = new Map([['py','python3'], ['sh','bash'], ['r','Rscript']]);
  const limit = 256 * 1024;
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
      const prefix=area.value.slice(0,area.selectionStart);
      const count=prefix.split('\n').length;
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
      launch.textContent=changed?'保存并运行':'运行';
      ui.resultButton.disabled=changed || busy;
    }
    function edit() {
      if (dirty()) {
        drafts.set(id,{path:file.paths.relative,text:area.value,revision:conflict ? draft.revision : revision,
          fingerprint:conflict ? draft.fingerprint : s.fingerprint});
      } else drafts.delete(id);
      const count=area.value.split('\n').length;
      if (Number(lines.dataset.count)!==count) {
        lines.textContent=Array.from({length:count},(_,i)=>i+1).join('\n');
        lines.dataset.count=count;
      }
      lines.scrollTop=area.scrollTop;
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
        if (!area.ownerDocument.defaultView.confirm(description)) return;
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
      return !dirty() || area.ownerDocument.defaultView.confirm('放弃 '+file.name+' 中未保存的改动？');
    };
    // Only discard after all navigation guards have agreed and cleanup begins.
    s.discard=()=>drafts.delete(id);
    s.dispose=()=>{
      window.mossTerm?.scriptOutput?.(false);
      hint.classList.remove('mt-script-error');
      ui.resultButton.disabled=false;
    };
    area.oninput=edit;
    area.onscroll=()=>{lines.scrollTop=area.scrollTop;};
    area.onselect=area.onkeyup=area.onclick=cursor;
    area.onkeydown=e=>{
      if (e.isComposing || e.altKey || e.shiftKey || !(e.ctrlKey||e.metaKey) ||
          !(e.code==='KeyS'||e.key==='Enter')) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) submit(e.key==='Enter');
    };
    view.className='mt-script-view';
    view.append(lines,area);
    tools.append(status,position,reload,save,launch);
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
    return win.confirm('放弃以下脚本中未保存的改动？\n'+hidden.map(([,d])=>d.path).join('\n'));
  }
  return {mount,canLeave,hasDraft:()=>drafts.size>0,discardAll:()=>drafts.clear()};
})();
