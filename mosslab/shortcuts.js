'use strict';

// The palette only describes actions. The original handlers still own their
// shortcuts, including when an action is available and what receives focus.
window.mossShortcuts = (() => {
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
    <div id="shortcutEmpty" hidden>没有匹配的快捷键</div>`;
  document.body.append(dialog);
  const input=dialog.querySelector('#shortcutSearch'), list=dialog.querySelector('#shortcutList');
  const filter=dialog.querySelector('[role=group]'), count=dialog.querySelector('#shortcutCount');
  const empty=dialog.querySelector('#shortcutEmpty');
  const groups={all:'全部',workspace:'工作区',editor:'编辑与文件',terminal:'终端'};
  let category='all', entries=[];

  function shortcuts(){
    // The Python client hides SSH but keeps the final tab's assigned number.
    const navigation=[...document.querySelectorAll('#tabs button[aria-keyshortcuts]:not([hidden]):enabled')];
    const rows=[
      ['workspace','查看或关闭快捷键','Ctrl+Shift+/','帮助 键盘 Ctrl+Shift+?'],
      ['workspace','在课题中显示导航编号','按住 Alt'],
      ...navigation.map(tab=>['workspace',tab.querySelector('.nav-label').textContent,
        tab.getAttribute('aria-keyshortcuts'),'切换工作区',tab]),
      ['editor','发送对话消息','Enter'],
      ['editor','在对话中换行','Shift+Enter'],
      ['editor','保存课题概况或记忆','Ctrl+S'],
      ['editor','退出概况专注模式','Esc'],
      ['editor','关闭文献阅读窗口','Esc'],
      ['editor','切换研究探索子标签','← / →'],
      ['editor','在探索中检索背景文献','Enter','搜索'],
    ];
    if(window.remoteFiles) rows.push(
      ['editor','预览时展开或收起文件树','Ctrl+B','服务器文件 侧栏'],
      ['editor','收起浮层或关闭文件预览','Esc','服务器文件']
    );
    if(window.remoteFiles?.authorized) rows.push(
      ['editor','搜索课题文件并预览','Ctrl+Alt+P','本地 文献 服务器 查找 快速打开']
    );
    if(window.projectTerminal) rows.push(
      ['terminal','展开或收起终端','Ctrl+`'],
      ['terminal','Codex 会话中心','Ctrl+Alt+M','并行 新建 历史 占用 诊断 分支'],
      ['terminal','启动或切回 Codex CLI','Ctrl+Alt+C'],
      ['terminal','切换到 Codex 主会话','Ctrl+Alt+0'],
      ['terminal','新建 Shell','Ctrl+Alt+T'],
      ['terminal','按编号切换 Shell','Ctrl+Alt+1–5','Ctrl+Alt+1 Ctrl+Alt+2 Ctrl+Alt+3 Ctrl+Alt+4 Ctrl+Alt+5'],
      ['terminal','切换其他终端标签','Ctrl+Alt+← / →','Ctrl+Alt+→'],
      ['terminal','切换已打开的会话','Ctrl+Alt+K','循环'],
      ['terminal','重命名当前终端标签','Ctrl+Alt+R','改名'],
      ['terminal','关闭当前终端标签','Ctrl+Alt+W'],
      ['terminal','定位到终端提醒','Ctrl+Alt+J'],
      ['terminal','切换专注模式','Ctrl+Shift+J'],
      ['terminal','查找终端输出','Ctrl+Shift+F','搜索'],
      ['terminal','查找下一处','Enter','搜索'],
      ['terminal','查找上一处','Shift+Enter','搜索'],
      ['terminal','关闭终端查找','Esc','搜索'],
      ['terminal','复制选中内容','Ctrl+Shift+C'],
      ['terminal','粘贴到终端','Ctrl+Shift+V'],
      ['terminal','在 Codex 中粘贴截图','Ctrl+V','图片'],
      ['terminal','取消上传截图','Esc','图片'],
      ['terminal','预览课题图表','Ctrl+单击文件路径','点击 PDF'],
      ['terminal','取消框选或关闭图表预览','Esc','选区']
    );
    return rows;
  }

  const simplify=s=>s.normalize('NFKC').toLowerCase().replace(/control/g,'ctrl').replace(/[+\s]/g,'');
  function element(name,text){
    const el=document.createElement(name);
    if(text)el.textContent=text;
    return el;
  }
  function row([,title,keys,,tab]){
    const item=element('div'), action=element('dt'), combo=element('dd');
    item.className='shortcut-row';
    if(tab){
      item.dataset.shortcutPanel=tab.dataset.panel;
      const icon=tab.querySelector('.nav-symbol svg').cloneNode(true);
      icon.setAttribute('aria-hidden','true');
      action.append(icon);
    }
    action.append(element('span',title));
    for(const part of keys.split(/(\+| \/ |按住 |单击文件路径)/)){
      if(part)combo.append(element(['+',' / ','按住 ','单击文件路径'].includes(part)?'span':'kbd',part));
    }
    item.append(action,combo);
    return item;
  }
  function render(){
    const query=simplify(input.value);
    const found=entries.filter(({entry,keywords})=>
      (category==='all'||category===entry[0]) && keywords.includes(query));
    // A complete chord such as Ctrl+S should not also match Ctrl+Shift+F.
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
  function open(key='all'){
    entries=shortcuts().map(entry=>({
      entry,keywords:[groups[entry[0]],...entry.slice(1,4)].map(s=>simplify(s||'')).join(' ')
    }));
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
      open(button.id==='termFocusShortcuts'?'terminal':'all');
    };
  }
  // Capture before the workbench and xterm. Ordinary slash, Ctrl+/ and
  // composition events still belong to the focused editor or terminal.
  window.addEventListener('keydown',e=>{
    if(!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey || e.defaultPrevented ||
       e.isComposing || e.keyCode===229 || e.getModifierState('AltGraph') ||
       !(e.code==='Slash'||e.key==='/'||e.key==='?'))return;
    if(document.querySelector('dialog:modal:not(#appSettings):not(#shortcutDialog)'))return;
    e.preventDefault();
    e.stopPropagation();
    if(e.repeat)return;
    if(dialog.open)close();
    else {window.mossSettings?.closeMenu();open()}
  },true);
  return {open,close};
})();
