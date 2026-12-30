'use strict';

// The workbench and the detached viewer must interpret the same key event.
// Keep the shortcut map independent of SSH, window ports and keyboard locale.
window.mossKeys=(()=>{
  const commands={
    fileSearch:['搜索课题文件并预览','Ctrl+Alt+P'],
    terminalTree:['展开或收起 MossTerm 文件树','Ctrl+Alt+B'],
    help:['查看或关闭快捷键','Ctrl+Shift+/'],
    codexCenter:['Codex 会话中心','Ctrl+Alt+M'],
    terminalToggle:['展开或收起终端','Ctrl+`'],
    terminalFocus:['切换专注模式','Ctrl+Shift+J'],
    terminalSplit:['打开终端分屏菜单','Ctrl+Alt+D'],
    terminalJump:['定位到终端提醒','Ctrl+Alt+J'],
    terminalCycle:['切换已打开的会话','Ctrl+Alt+K'],
    terminalCodex:['启动或切回 Codex CLI','Ctrl+Alt+C'],
    terminalShell:['新建 Shell','Ctrl+Alt+T'],
    terminalRename:['重命名当前终端标签','Ctrl+Alt+R'],
    terminalClose:['关闭当前终端标签','Ctrl+Alt+W']
  };
  const ids=Object.keys(commands);
  const title=id=>commands[id][0], original=id=>commands[id][1];
  let overrides={}, rightAlt=false;
  const label=id=>overrides[id]||original(id);
  const aria=id=>label(id).replace(/^Ctrl/,'Control');
  // Some Windows layouts report AltGraph for ordinary left Ctrl + Alt.
  // Keep physical AltGr available for text, including when xterm has focus.
  window.addEventListener('keydown',e=>{
    if(e.code==='AltRight'||e.key==='AltGraph')rightAlt=true;
  },true);
  window.addEventListener('keyup',e=>{
    if(!e.altKey||e.code==='AltRight'||e.key==='AltGraph')rightAlt=false;
  },true);
  window.addEventListener('blur',()=>{rightAlt=false});
  function usable(e){
    return !e.defaultPrevented && !e.metaKey && !e.isComposing && e.keyCode!==229 &&
      !(e.getModifierState?.('AltGraph') && (rightAlt || !e.ctrlKey || !e.altKey));
  }
  function chord(e){
    if(!usable(e))return '';
    const code=e.code||'';
    let key='';
    if(/^Key[A-Z]$/.test(code))key=code.slice(-1);
    else if(/^Digit\d$/.test(code))key=code.slice(-1);
    else if(code==='Slash')key='/';
    else if(code==='Backquote')key='`';
    else if(/^F([1-9]|1[0-2])$/.test(code))key=code;
    else if(!code||code==='Unidentified'){
      if(/^(?:[a-z0-9/`]|F(?:[1-9]|1[0-2]))$/i.test(e.key))key=e.key.toUpperCase();
      else if(e.key==='?')key='/';
      else if(e.keyCode>=65 && e.keyCode<=90)key=String.fromCharCode(e.keyCode);
    }
    if(!key)return '';
    return (e.ctrlKey?'Ctrl+':'')+(e.altKey?'Alt+':'')+(e.shiftKey?'Shift+':'')+key;
  }
  const reserved=new Set([
    'Ctrl+A','Ctrl+B','Ctrl+C','Ctrl+D','Ctrl+L','Ctrl+N','Ctrl+R','Ctrl+S',
    'Ctrl+T','Ctrl+V','Ctrl+W','Ctrl+X','Ctrl+Y','Ctrl+Z','Ctrl+Shift+C',
    'Ctrl+Shift+V','Ctrl+Shift+Z','Ctrl+Shift+T','Ctrl+Shift+W','Alt+F4',
    'Ctrl+F4','F5','F11','F12','Ctrl+F5','Ctrl+Shift+R'
  ]);
  function problem(value){
    if(!/^(?:Ctrl\+(?:Alt\+)?(?:Shift\+)?|Alt\+(?:Shift\+)?)(?:[A-Z0-9/`]|F(?:[1-9]|1[0-2]))$/.test(value)
       && !/^F([1-9]|1[0-2])$/.test(value))return '请按 Ctrl 或 Alt 加字母、数字等，也可用功能键。';
    if(reserved.has(value)||/^(?:Alt\+\d|Ctrl\+Alt\+[0-5])$/.test(value))
      return '此组合键已保留给系统、编辑或标签切换，请换一个。';
    return '';
  }
  function conflict(id,value){
    const other=ids.find(name=>name!==id&&label(name)===value);
    return other?'已用于「'+title(other)+'」，请换一个组合键。':problem(value);
  }
  function action(e){
    if(!e.ctrlKey&&!e.altKey&&!e.key?.startsWith('F')&&!e.code?.startsWith('F'))return;
    const value=chord(e);
    if(value)return ids.find(id=>label(id)===value);
  }
  function refresh(){
    const buttons={
      help:'[aria-controls="shortcutDialog"]',
      fileSearch:'#deskFileSearch,#projectFileSearch,#fileSearchAgain,#figureSearch',
      terminalTree:'#mtTree',
      codexCenter:'#termCenterStart,#termCenter',
      terminalShell:'#termShell,#termNewShell',terminalToggle:'#termMinimize',
      terminalSplit:'#termSplit',terminalFocus:'#termFocus',terminalCodex:'#termCodex',terminalJump:'#termAlert'
    };
    for(const [id,selector] of Object.entries(buttons)){
      for(const b of document.querySelectorAll(selector)){
        b.setAttribute('aria-keyshortcuts',aria(id));
        if(!['termCodex','termAlert','termNewShell','termFocus'].includes(b.id))
          b.title=b.title.replace(/ \([^()]*\)$/,'')+' ('+label(id)+')';
      }
    }
    for(const hint of document.querySelectorAll('[data-key-hint]'))hint.textContent=label(hint.dataset.keyHint);
  }
  function apply(data={}){
    const next={};
    for(const id of ids){
      const value=data?.[id];
      if(typeof value==='string' && value!==original(id) && !problem(value))next[id]=value;
    }
    // An obsolete or malformed override must never steal someone else's key.
    if(new Set(ids.map(id=>next[id]||original(id))).size!==ids.length)return;
    if(JSON.stringify(next)===JSON.stringify(overrides))return;
    overrides=next;
    refresh();
    window.dispatchEvent(new Event('mosskeyschange'));
  }
  async function save(id,value){
    const next=id?{...overrides}:{};
    if(id){
      const error=conflict(id,value);
      if(error)throw Error(error);
      if(value===original(id))delete next[id];
      else next[id]=value;
    }
    await window.mossSettings.saveShortcuts(next);
  }
  return {action,usable,chord,conflict,apply,save,label,title,aria,original,refresh,
    match:(e,id)=>action(e)===id,customized:()=>Object.keys(overrides).length>0};
})();
