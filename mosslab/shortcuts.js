'use strict';

window.mossShortcuts = (() => {
  const keys=window.mossKeys;
  keys.refresh();
  const dialog=document.createElement('dialog');
  dialog.id='shortcutDialog';
  dialog.setAttribute('aria-labelledby','shortcutHeading');
  dialog.innerHTML=`
    <div class="shortcut-head">
      <h2 id="shortcutHeading">快捷键</h2>
      <button type="button" id="shortcutClose" aria-label="关闭快捷键" title="关闭 (Esc)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg>
      </button>
    </div>
    <div class="shortcut-search">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>
      <input id="shortcutSearch" autofocus role="searchbox" aria-label="搜索快捷键" aria-controls="shortcutList"
        autocomplete="off" spellcheck="false" placeholder="搜索功能或按键，如 Ctrl+Alt+C">
    </div>
    <div class="shortcut-filter">
      <div role="group" aria-label="快捷键分类"></div>
      <small role="status" id="shortcutCount"></small>
    </div>
    <div id="shortcutList" tabindex="0" role="region" aria-label="快捷键列表"></div>
    <div id="shortcutEmpty" hidden>没有匹配的快捷键</div>
    <div id="shortcutFoot" hidden>
      <span id="shortcutFeedback" role="status">点击带铅笔的按键即可修改</span>
      <button id="shortcutResetAll" type="button">全部恢复默认</button>
    </div>`;
  document.body.append(dialog);
  const input=dialog.querySelector('#shortcutSearch'), list=dialog.querySelector('#shortcutList');
  const filter=dialog.querySelector('[role=group]'), count=dialog.querySelector('#shortcutCount');
  const empty=dialog.querySelector('#shortcutEmpty');
  const groups={all:'全部',workspace:'工作区',editor:'编辑与文件',terminal:'终端'};
  let category='all', entries=[];

  const editable=!!window.mossSettings?.saveShortcuts;
  const resetAll=dialog.querySelector('#shortcutResetAll');
  const feedback=dialog.querySelector('#shortcutFeedback');
  dialog.querySelector('#shortcutFoot').hidden=!editable;
  function binding(group,id,hints=''){
    return [group,keys.title(id),keys.label(id),hints,null,editable?id:null];
  }
  function shortcuts(){
    // The Python client hides SSH but keeps the final tab's assigned number.
    const navigation=[...document.querySelectorAll('#tabs button[aria-keyshortcuts]:not([hidden]):enabled')];
    const rows=[
      ...(window.remoteFiles?.authorized?[binding('workspace','fileSearch','本地 文献 服务器 查找 快速打开')]:[]),
      binding('workspace','help','帮助 键盘'),
      ['workspace','在课题中显示导航编号','按住 Alt'],
      ...navigation.map(tab=>['workspace',tab.querySelector('.nav-label').textContent,
        tab.getAttribute('aria-keyshortcuts'),'切换工作区',tab]),
      ['workspace','课题 · 课题记忆','Alt+4','记忆'],
      ['workspace','研究 · 研究探索','Alt+5','研究问题'],
      ['editor','发送对话消息','Enter'],
      ['editor','在对话中换行','Shift+Enter'],
      ['editor','保存课题概况、记忆或研究笔记','Ctrl+S'],
      ['editor','退出概况专注模式','Esc'],
      ['editor','关闭文献阅读窗口','Esc'],
      ['editor','切换课题或研究子标签','← / →'],
      ['editor','在探索中检索背景文献','Enter','搜索'],
    ];
    if(window.remoteFiles) rows.push(
      ['editor','预览时展开或收起文件树','Ctrl+B','服务器文件 侧栏'],
      ['editor','收起浮层或关闭文件预览','Esc','服务器文件']
    );
    if(window.projectTerminal) rows.push(
      binding('editor','terminalFileClose','预览 脚本 文稿 关闭文件'),
      binding('terminal','terminalToggle'),
      binding('terminal','terminalTreeQuick','工作目录 文件树 侧栏 tmux'),
      binding('terminal','terminalTree','工作目录 文件树 侧栏'),
      binding('terminal','codexCenter','并行 新建 历史 占用 诊断 分支'),
      binding('terminal','terminalCodex'),
      ['terminal','切换到 Codex 主会话','Ctrl+Alt+0'],
      binding('terminal','terminalShell'),
      ['terminal','按编号切换 Shell','Ctrl+Alt+1–5','Ctrl+Alt+1 Ctrl+Alt+2 Ctrl+Alt+3 Ctrl+Alt+4 Ctrl+Alt+5'],
      ['terminal','切换其他终端标签','Ctrl+Alt+← / →','Ctrl+Alt+→'],
      binding('terminal','terminalCycle','循环'),
      binding('terminal','terminalRename','改名'),
      binding('terminal','terminalClose'),
      binding('terminal','terminalJump'),
      binding('terminal','terminalSplit','左右 上下 窗格 布局'),
      binding('terminal','terminalFocus'),
      ['terminal','复制选中内容','鼠标拖选松开 / Ctrl+Shift+C'],
      ['terminal','粘贴到终端','Ctrl+Shift+V'],
      ['terminal','粘贴截图到 Codex（含 Shell 手动启动）','Ctrl+V','图片'],
      ['terminal','取消上传截图','Esc','图片'],
      ['terminal','预览课题文件','Ctrl+单击路径 / 单击无法预览的文件名','点击 PDF 图片 Markdown'],
      ['terminal','取消框选或关闭文件预览','Esc','选区']
    );
    return rows;
  }

  const simplify=s=>s.normalize('NFKC').toLowerCase().replace(/control/g,'ctrl').replace(/[+\s]/g,'');
  function element(name,text){
    const el=document.createElement(name);
    if(text)el.textContent=text;
    return el;
  }
  function row([,title,chord,,tab,id]){
    const item=element('div'), action=element('dt'), combo=element('dd');
    item.className='shortcut-row';
    if(tab){
      item.dataset.shortcutPanel=tab.dataset.panel;
      const icon=tab.querySelector('.nav-symbol svg').cloneNode(true);
      icon.setAttribute('aria-hidden','true');
      action.append(icon);
    }
    action.append(element('span',title));
    for(const part of chord.split(/(\+| \/ |按住 |单击文件路径)/)){
      if(part)combo.append(element(['+',' / ','按住 ','单击文件路径'].includes(part)?'span':'kbd',part));
    }
    if(id){
      const button=element('button');
      button.type='button';
      button.dataset.editKey=id;
      button.title='修改快捷键';
      button.setAttribute('aria-label','修改「'+title+'」快捷键，当前为 '+chord);
      button.append(...combo.childNodes);
      button.insertAdjacentHTML('beforeend','<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4"/></svg>');
      button.onclick=()=>edit(id);
      if(chord!==keys.original(id))item.classList.add('shortcut-custom');
      combo.append(button);
    }
    item.append(action,combo);
    return item;
  }
  function render(){
    const query=simplify(input.value);
    const found=entries.filter(({entry,keywords})=>
      (category==='all'||category===entry[0]) && keywords.includes(query));
    // A complete chord such as Ctrl+S should not also match Ctrl+Shift+P.
    const exact=found.filter(({entry})=>simplify(entry[2])===query);
    const matches=exact.length ? exact : found;
    list.replaceChildren();
    let section;
    for(const {entry} of matches){
      if(section?.dataset.group!==entry[0]){
        section=element('dl');
        section.dataset.group=entry[0];
        list.append(element('h3',groups[entry[0]]),section);
      }
      section.append(row(entry));
    }
    list.scrollTop=0;
    count.textContent=matches.length+' 项';
    empty.hidden=!!matches.length;
    list.hidden=!matches.length;
  }
  function select(key){
    category=key;
    for(const button of filter.children)button.setAttribute('aria-pressed',String(button.dataset.shortcutGroup===key));
    render();
  }
  for(const [key,title] of Object.entries(groups)){
    const button=element('button',title);
    button.type='button';
    button.dataset.shortcutGroup=key;
    button.onclick=()=>select(key);
    filter.append(button);
  }
  function updateEntries(){
    resetAll.disabled=!keys.customized();
    entries=shortcuts().map(entry=>({
      entry,keywords:[groups[entry[0]],...entry.slice(1,4)].map(s=>simplify(s||'')).join(' ')
    }));
  }
  window.addEventListener('mosskeyschange',()=>{
    if(!dialog.open)return;
    const position=list.scrollTop;
    updateEntries();
    render();
    list.scrollTop=position;
  });
  function open(key='all',owner=document){
    if(dialog.open && dialog.ownerDocument!==owner){dialog.ownerDocument.defaultView.focus();return}
    window.mossTerm?.placeDialog(dialog,owner);
    window.mossTerm?.placeDialog(editor,owner);
    feedback.textContent='点击带铅笔的按键即可修改';
    updateEntries();
    filter.querySelector('[data-shortcut-group=terminal]').hidden=!window.projectTerminal;
    input.value='';
    select(entries.some(({entry})=>entry[0]===key)?key:'all');
    if(!dialog.open)dialog.showModal();
    input.focus({preventScroll:true});
  }
  function close(){dialog.close()}
  dialog.querySelector('#shortcutClose').onclick=close;
  input.oninput=render;
  for(const button of document.querySelectorAll('[aria-controls="shortcutDialog"]')){
    button.hidden=button.id==='termFocusShortcuts' && !button.closest('#termLive.expanded');
    // Let showModal remember the text field or xterm that had focus before
    // the mouse click. Keyboard activation naturally returns to the button.
    button.onmousedown=e=>{if(e.button===0)e.preventDefault()};
    button.onclick=()=>{
      window.mossSettings?.closeMenu();
      open(button.id==='termFocusShortcuts'?'terminal':'all',button.ownerDocument);
    };
  }
  // Capture before the workbench and xterm. Ordinary slash, Ctrl+/ and
  // composition events still belong to the focused editor or terminal.
  window.addEventListener('keydown',e=>{
    if(!keys.match(e,'help'))return;
    if(document.querySelector('dialog:modal:not(#appSettings):not(#shortcutDialog)'))return;
    e.preventDefault();
    e.stopPropagation();
    if(e.repeat)return;
    if(dialog.open)close();
    else {window.mossSettings?.closeMenu();open()}
  },true);
  // A separate modal keeps the original list, filter and scroll position.
  const editor=element('dialog');
  editor.id='shortcutEditor';
  editor.setAttribute('aria-labelledby','shortcutCommand');
  editor.innerHTML=`
    <h3 id="shortcutCommand"></h3>
    <div id="shortcutRecord" tabindex="0" role="group" aria-describedby="shortcutError" autofocus></div>
    <div id="shortcutError" role="status"></div>
    <div class="shortcut-actions">
      <button id="shortcutDefault" type="button">恢复默认</button>
      <button id="shortcutDisable" type="button" hidden>停用</button>
      <button id="shortcutCancel" type="button">取消</button>
      <button id="shortcutSave" class="primary" type="button" disabled>保存</button>
    </div>`;
  document.body.append(editor);
  const record=editor.querySelector('#shortcutRecord'), error=editor.querySelector('#shortcutError');
  const save=editor.querySelector('#shortcutSave'), cancel=editor.querySelector('#shortcutCancel');
  const restore=editor.querySelector('#shortcutDefault');
  const disable=editor.querySelector('#shortcutDisable');
  let editing, pending, busy=false;
  function edit(id){
    editing=id;
    pending=null;
    editor.querySelector('h3').textContent=id?keys.title(id):'恢复全部默认快捷键？';
    error.textContent=id?'当前为 '+keys.label(id)+'，按 Esc 取消。':'这会清除本机的自定义键位，所有课题都将使用默认快捷键。';
    error.classList.remove('error');
    save.disabled=!!id;
    save.textContent=id?'保存':'恢复默认';
    restore.hidden=record.hidden=!id;
    disable.hidden=id!=='terminalTreeQuick';
    if(!disable.hidden)error.textContent='当前为 '+keys.label(id)+'。需要终端原有按键时，可停用此快捷键。';
    if(id==='terminalFileClose')error.textContent='当前为 '+keys.label(id)+'。浏览器占用 Ctrl+W 时，可改用其他组合键。';
    if(id){
      record.textContent='请按下新的快捷键';
      restore.disabled=keys.label(id)===keys.original(id);
      restore.title='恢复为 '+keys.original(id);
    }
    editor.showModal();
    (id?record:cancel).focus();
  }
  function preview(value){
    pending=value;
    const issue=keys.conflict(editing,value);
    record.textContent=value||'未识别的按键';
    error.textContent=issue||(value===keys.label(editing)?'当前已使用此快捷键。':'按 Enter 保存，按 Esc 取消。');
    error.classList.toggle('error',!!issue);
    save.disabled=!!issue||value===keys.label(editing);
  }
  editor.addEventListener('keydown',e=>{
    if(!editing||busy||e.isComposing||e.keyCode===229||e.key==='Tab'||e.key==='Escape')return;
    if(e.key==='Enter'||(e.key===' '&&e.target!==record)){
      if(e.target===record){e.preventDefault();if(!e.repeat)save.click()}
      return;
    }
    const value=keys.chord(e);
    e.preventDefault();
    e.stopPropagation();
    if(!e.repeat&&!['Control','Alt','Shift','Meta','AltGraph'].includes(e.key)){
      record.focus();
      preview(value);
    }
  },true);
  restore.onclick=()=>{preview(keys.original(editing));record.focus()};
  disable.onclick=()=>{preview(keys.disabled);record.focus()};
  resetAll.onclick=()=>edit(null);
  cancel.onclick=()=>editor.close();
  editor.oncancel=e=>{if(busy)e.preventDefault()};
  save.onclick=async()=>{
    if(busy||save.disabled)return;
    busy=cancel.disabled=save.disabled=restore.disabled=disable.disabled=true;
    try{
      await keys.save(editing,pending);
      feedback.textContent=editing?keys.title(editing)+' · 已保存 '+keys.label(editing):'已恢复全部默认快捷键';
      editor.close();
      const target=editing&&list.querySelector('[data-edit-key="'+editing+'"]');
      (target||input).focus({preventScroll:true});
    }catch(err){
      error.textContent='保存失败，请重试。'+err.message;
      error.classList.add('error');
      save.disabled=false;
    }finally{
      busy=cancel.disabled=disable.disabled=false;
      restore.disabled=!editing||keys.label(editing)===keys.original(editing);
    }
  };
  return {open,close};
})();
