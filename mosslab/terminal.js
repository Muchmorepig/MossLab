'use strict';

// Keep the launch capability and PTY data outside the workspace and its exports.
window.projectTerminal = (() => {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const key = window.mossTerminalKey || fragment.get('terminal');
  delete window.mossTerminalKey;
  if (fragment.has('terminal')) history.replaceState(null, '', location.pathname);
  $('terminalTab').hidden = false;

  // Each tab owns a socket, a PTY and an xterm buffer. Only the toolbar
  // and the surrounding dock follow the foreground tab.
  const sessions = [];
  const maxSessions = Number(document.currentScript.dataset.terminalLimit);
  const limitMessage = '终端已达上限（'+maxSessions+'/'+maxSessions+'，含 Codex）。请先关闭一个标签。';
  let noticeTimer;
  function showLimit() {
    const notice = $('termLimitNotice');
    notice.textContent = limitMessage;
    notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.hidden = true; },3000);
  }
  let session = null, visit = 0;
  const present = s => sessions.includes(s);
  // Remote window identities stay independent of shortcut digits. Closing
  // or sorting tabs must never change where PTY input is routed.
  const codex = (lane=0) => sessions.find(s => s.lane===lane && !s.ended) ||
    sessions.find(s => s.lane===lane && s.ended);
  function focusCli(){
    const active=sessions.filter(s=>s.ready && (s.cli==='codex'||s.mode!=='shell')).sort((a,b)=>b.visited-a.visited);
    if(active.length)activate(active[0]);
    else if(snapshot().bound)$('termCenter').click();
    else if(session)focusTerminal();
  }
  const codices = () => sessions.filter(s => s.mode!=='shell').sort((a,b)=>a.lane-b.lane);
  const shells = () => sessions.filter(s => s.mode === 'shell').sort((a,b) => a.slot-b.slot);
  const orderedTabs = () => sessions.slice();
  const scrollTabs = () => orderedTabs().filter(s=>s.mode==='shell'||s.lane!==0);
  const laneName = lane => lane===0 ? 'Codex' : 'Codex '+(lane+1);
  const defaultName = s => s.mode==='shell' ? 'Shell '+s.slot : laneName(s.lane);
  const tabName = s => s.name===defaultName(s) ? s.name : defaultName(s)+' · '+s.name;
  const keys = window.mossKeys;
  const hotkey = s => s.mode==='shell' && s.slot<=5 ? 'Ctrl+Alt+'+s.slot :
    s.mode!=='shell' && s.lane===0 ? 'Ctrl+Alt+0' : keys.label('terminalCycle');
  const launchHint = () => keys.label('terminalShell')+' 新建 Shell · Ctrl + 单击路径预览文件';
  const shellTabs = $('termShellTabs');
  // The mixed workspace controls geometry only. Keep transport, launch
  // options and xterm buffers private to the original session controller.
  const dockHost = () => window.mtDock?.enabled ? window.mtDock : null;
  const dockId = s => s.mode==='shell' ? 's'+s.slot : 'c'+s.lane;
  const byDockId = id => sessions.find(s=>dockId(s)===id);
  // A hidden workspace keeps its PTYs alive but must not claim shortcuts,
  // focus or a pending clipboard operation from another workspace.
  const foreground = () => window.mossTerm?.foreground!==false;
  const visible = s => s === session && !live.hidden && foreground() && (!dockHost() || !s.surface.hidden);
  const shown = s => present(s) && !s.surface.hidden && !live.hidden && foreground();

  let assets, linkAssets, review, reviewAssets, mobileAssets, previewRequest=0;
  const encoder = new TextEncoder();
  const screen = $('termScreen');
  const latest = $('termLatest');
  const autoCollapse = $('termAutoCollapse');
  const pasteImage = $('termPasteImage'), imageStatus = $('termImageStatus');

  function loadFile(url) {
    return new Promise((resolve, reject) => {
      const style = url.endsWith('.css');
      const el = document.createElement(style ? 'link' : 'script');
      el.onload = resolve;
      el.onerror = () => { el.remove(); reject(Error('无法加载本机终端组件，请重试。')); };
      if (style) { el.rel = 'stylesheet'; el.href = url; }
      else el.src = url;
      document.head.append(el);
    });
  }
  loadFile('/terminal.css').catch(err => $('termError').textContent = err.message);

  const panel = $('terminal'), live = $('termLive'), peek = $('termPeek');
  const bar = $('termStatusBar'), details = $('termDetails'), connection = $('termConnection');
  const settings = $('appSettings'), settingsAuto = $('settingsAutoCollapse');
  const divider = $('termDivider'), pin = $('termPin'), alert = $('termAlert');
  const onPage = () => window.mossTerm?.mounted || $('terminalTab').hasAttribute('aria-current');
  let previous = 'overview', split = false, pinned = false, ratio = 35;
  let returnFocus = null, returnToBar = false;
  // Keep only the identity of the most recently detached terminal. Never
  // carry commands, queued input, or output into a new connection.
  let closedMode = null, closedPersistent = false, lastDetached = null;
  let recovery=null;
  const releases=new Set();
  const shellButton=$('termShell');
  let probe=null;
  const sameTarget=(q,p=currentProject())=>!!q && !!p && q.id===p.id && q.host===p.host && q.root===p.root;
  const codexBlocked=()=>sameTarget(probe) && probe.state!=='ready';

  // Names belong to a project binding, not to a thread. They are refreshed
  // from the desktop store without writing an echoed rename back to it.
  let binding=null, laneNames=[], previousSnapshot='', tabsQueued=false;
  const validLane=lane=>Number.isInteger(lane) && lane>=0 && lane<maxSessions;
  const displayName=lane=>laneNames[lane] || laneName(lane);
  const panes=window.createTerminalPanes({
    screen, sessions, active:()=>session, activate, capacity:maxSessions, focus:focusTerminal,
    dock:dockHost, dockId,
    title:tabName, status:s=>program(s)?.label || (s.attention?'待查看':s.message),
    redraw:layout,
    launch(mode,placement) {
      if(mode==='shell')return start(mode,null,{placement});
    }
  });
  function notifyProject() {
    const p=currentProject();
    if (!key || !p?.root || p.local_shell || sameTarget(binding,p)) return;
    const target=binding={id:p.id,host:p.host,root:p.root};
    laneNames=[];
    // The initial choosePanel call runs before #desk is made visible.
    queueMicrotask(()=>{
      if (target===binding && sameTarget(target) && !$('desk').hidden)
        window.dispatchEvent(new CustomEvent('mosslab:codex-project',{detail:{...target}}));
    });
  }
  function validAlias(name) {
    return typeof name==='string' && name.length<=24 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(name) &&
      !/^(?:codex|shell)\s*\d*$/i.test(name);
  }
  function setNames(values) {
    if (!sameTarget(binding) || !Array.isArray(values)) return false;
    laneNames=values.slice(0,maxSessions).map(name=>validAlias(name) ? name.trim() : '');
    for (const s of codices()) {
      s.name=displayName(s.lane);
      labelTab(s);
    }
    updateStatus();
    revealTab();
    return true;
  }
  function renameLane(lane,value) {
    if (!sameTarget(binding) || !validLane(lane) || typeof value!=='string') return false;
    const name=value.trim()===laneName(lane) ? '' : value.trim();
    if (!validAlias(name) || (name && (laneNames.some((n,i)=>i!==lane && n.toLowerCase()===name.toLowerCase()) ||
        shells().some(s=>s.name.toLowerCase()===name.toLowerCase())))) return false;
    laneNames[lane]=name;
    const s=codex(lane);
    if (s) {
      s.name=displayName(lane);
      labelTab(s);
    }
    window.dispatchEvent(new CustomEvent('mosslab:codex-renamed',{detail:{lane,name}}));
    updateStatus();
    revealTab();
    return true;
  }
  function snapshot() {
    const bound=!!(key && sameTarget(binding) && !$('desk').hidden);
    return {bound, blocked:!bound || !sameTarget(probe) || probe.state!=='ready',
      full:sessions.length>=maxSessions,max:maxSessions,total:sessions.length,
      items:sessions.filter(s=>validLane(s.lane) && codex(s.lane)===s).map(s=>({
        shell:s.mode==='shell',cli:s.cli,instance:s.instance,
        lane:s.lane,name:s.name,ready:s.ready,persistent:!!s.persistent,ended:s.ended,dormant:s.dormant,
        wechat:!!s.wechat, managed:!!s.managed,
        active:s===session,attention:!!needsAttention(s),thread:s.thread,
        state:program(s)?.label || (s.attention ? '待查看' : s.message)
      }))};
  }
  function notifyTabs() {
    // Rebuilding the tab strip and activating a new PTY are one UI change.
    if (tabsQueued) return;
    tabsQueued=true;
    queueMicrotask(()=>{
      tabsQueued=false;
      const next=JSON.stringify(snapshot());
      if (next===previousSnapshot) return;
      previousSnapshot=next;
      window.dispatchEvent(new Event('mosslab:codex-tabs'));
    });
  }

  // Only display metadata crosses this boundary. OSC 7 is an optional hint
  // from the foreground shell, never the target for uploads or execution.
  function status() {
    const p=currentProject(), s=sameTarget(session,p)?session:null;
    return {
      host:p?.host||'', root:p?.root||'', local:!!p?.local_shell,
      cwd:s?.ready && s.mode==='shell' && s.cwd || p?.root || '',
      name:s?.name||'', mode:s?.mode||'', state:s?.state||'idle',
      cli:s?.cli||'',persistent:!!s?.persistent,wechat:!!s?.wechat,
      ready:!!s?.ready, ended:!!s?.ended
    };
  }
  let previousStatus='';
  function notifyStatus() {
    const detail=status(), next=JSON.stringify(detail);
    if(next===previousStatus)return;
    previousStatus=next;
    window.dispatchEvent(new CustomEvent('mosslab:terminal-status',{detail}));
  }

  function reflectProbe() {
    const p=currentProject(), enabled=!!(key && p?.root);
    const state=sameTarget(probe,p)?probe.state:'checking';
    const note=p?.local_shell ? ({
      checking:'正在检测本机 Codex…', ready:'本机可以使用 Codex',
      missing:'本机 PATH 中没有找到 Codex。仍可使用 Shell。', failed:'无法检测本机 Codex，请检查 Python 3 和终端环境。'
    })[state] : {
      checking:'正在检测当前 SSH 账号的 Codex…',
      ready:'当前 SSH 账号可使用 Codex',
      missing:'当前 SSH 账号的 PATH 中没有找到 Codex。仍可使用 Shell。',
      failed:'无法确认 Codex 是否可用，请检查 SSH 连接后重试。'
    }[state];
    const blocked=state!=='ready';
    $('termProbe').hidden=!enabled || !blocked;
    $('termProbeSettings').hidden=!enabled;
    $('termProbeStatus').textContent=$('termProbeResult').textContent=note;
    $('termProbeRetry').disabled=$('termRecheckCodex').disabled=state==='checking';
    if (enabled && !session?.collapsed) $('termTip').textContent=launchHint();
    for(const s of codices())s.retry.disabled=blocked&&!s.persistent&&!s.dormant;
    notifyTabs();
  }

  // A shell remains available throughout the check. A late response can never
  // enable another project's buttons, or restart an old terminal.
  function checkCodex(force=false) {
    const p=currentProject();
    if (!key || !p?.root) { reflectProbe(); return; }
    if (sameTarget(probe,p) && (probe.state==='checking' ||
        (!force && Date.now()-probe.checked<30000))) {
      reflectProbe();
      return probe.pending;
    }
    probe?.controller.abort();
    const {id,host,root}=p;
    const q=probe={id,host,root,state:'checking',controller:new AbortController()};
    reflectProbe();
    q.pending=(async()=>{
      try {
        const response=await fetch('/api/remote/codex-status',{
          method:'POST',signal:q.controller.signal,
          headers:{'Content-Type':'application/json','X-MossLab-SSH':key},
          body:JSON.stringify({project:id,host,root})
        });
        const result=response.ok?(await response.json()).available:null;
        q.state=result===true?'ready':result===false?'missing':'failed';
      } catch { q.state='failed'; }
      if (q!==probe || !sameTarget(q)) return;
      q.checked=Date.now();
      reflectProbe();
      updateStatus();
    })();
    return q.pending;
  }
  $('termProbeRetry').onclick=$('termRecheckCodex').onclick=()=>checkCodex(true);

  // The PTY host verifies the foreground process. Everything inferred from
  // the terminal remains a display hint. Never send screen text to an API.
  const cliNames={codex:'Codex',claude:'Claude Code',gemini:'Gemini CLI'};
  const programLabels = new Map([
    ['working','运行中'], ['idle','空闲'], ['done','已完成'], ['error','任务出错'],
    ['permission','待确认'], ['question','等待输入'], ['auth','等待登录'], ['blocked','待查看'],
  ]);
  const glyphs={
    idle:'M12 3 Q13 11 21 12 Q13 13 12 21 Q11 13 3 12 Q11 11 12 3Z',
    working:'M12 3a9 9 0 1 1-8.7 6.7',
    done:'m4 12 5 5L20 6',
    error:'M12 4v10m0 5v1',
    permission:'M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM12 8v4m0 4v.1',
    question:'M4 4h16v13H9l-5 4ZM9 9a3 3 0 1 1 4 2.8l-1 .2m0 2v.1',
    auth:'M6 10h12v11H6ZM8 10V7a4 4 0 0 1 8 0v3',
    blocked:'M4 4h16v13H9l-5 4ZM12 8v3m0 3v.1'
  };
  const tr=text=>window.mossLocale?.t(text)??text;
  function program(s=session) { return s?.program; }
  function markCli(s) {
    const b=s.button, p=program(s), cli=s.cli || (s.agent?'codex':'');
    if(!s.ready || !cli){
      delete b.dataset.cli;
      delete b.dataset.activity;
      b.removeAttribute('aria-description');
      s.glyph?.remove();
      return;
    }
    const type=p?.state||'idle';
    b.dataset.cli=cli;
    b.dataset.activity=type;
    b.setAttribute('aria-description',cliNames[cli]+' · '+tr(p?.label||'已连接'));
    if(!s.glyph){
      const ns='http://www.w3.org/2000/svg';
      s.glyph=document.createElementNS(ns,'svg');
      s.glyph.setAttribute('viewBox','0 0 24 24');
      s.glyph.setAttribute('aria-hidden','true');
      s.glyph.classList.add('cli-glyph');
      s.glyph.append(document.createElementNS(ns,'path'));
    }
    if(!s.glyph.parentNode)b.prepend(s.glyph);
    s.glyph.firstChild.setAttribute('d',glyphs[type]||glyphs.idle);
  }

  function dismissNotice(s) {
    clearTimeout(s.noticeTimer);
    s.notice?.remove();
    s.notice=null;
  }
  window.addEventListener('mosslab:mute-cli',()=>sessions.forEach(dismissNotice));
  window.addEventListener('pagehide',()=>sessions.forEach(dismissNotice));

  function notifyCli(s,kind){
    if(!$('settingsCliAlerts').checked || !sameTarget(s))return;
    const doc=panel.ownerDocument, view=doc.defaultView;
    if(visible(s) && doc.hasFocus() && s.surface.contains(doc.activeElement))return;
    // A workspace may be in an inactive same-origin frame or in its own
    // window. Only a deliberate click can change workspace or keyboard focus.
    const host=view.top.document;
    let tray=host.getElementById('cliNotices');
    if(!tray){
      tray=host.createElement('div');
      tray.id='cliNotices';
      tray.setAttribute('role','status');
      host.body.append(tray);
    }
    dismissNotice(s);
    const card=s.notice=host.createElement('div');
    card.dataset.alert=kind;
    const jump=host.createElement('button'), close=host.createElement('button');
    const label=host.createElement('b'), text=host.createElement('span');
    label.translate=false;
    label.textContent=[currentProject()?.name || s.root.split('/').filter(Boolean).pop(), s.name].filter(Boolean).join(' · ');
    text.textContent=(cliNames[s.cli]||'Codex')+' · '+tr(programLabels.get(kind));
    jump.append(label,text);
    close.textContent='×';
    close.setAttribute('aria-label',tr('关闭提醒'));
    close.onclick=()=>dismissNotice(s);
    const token=s.cliGeneration;
    jump.onclick=()=>{
      dismissNotice(s);
      if(!present(s)||!s.ready||s.cliGeneration!==token||!sameTarget(s))return;
      if(!foreground())window.mossTerm?.reveal();
      activate(s,false);
      openSplit();
    };
    card.append(jump,close);
    tray.append(card);
    s.noticeTimer=setTimeout(()=>dismissNotice(s),8000);
    // Send only a fixed signal to the desktop host. Never include project
    // names, commands, paths, model output or approval details.
    if(!host.hasFocus()){
      const w=host.defaultView;
      w.ipc?.postMessage(w===window.top?'mt-frame:notice':'notice');
    }
  }
  function forgetCli(s){
    clearTimeout(s.quietTimer);
    clearTimeout(s.scanTimer);
    s.scanTimer=0;
    s.activity=s.program=null;
    s.finished=s.reviewing=false;
    dismissNotice(s);
  }
  function trackCli(s, event={}) {
    if(!present(s)||!s.ready)return;
    const cli=s.cli||(s.agent?'codex':'');
    if(!cli)return;
    const activity=s.activity??=window.mossCliActivity.create();
    const result=activity.update({...event,cli,generation:s.cliGeneration||1});
    clearTimeout(s.quietTimer);
    if(result.delay!==null){
      s.quietTimer=setTimeout(()=>{
        if(s.activity===activity)trackCli(s);
      },result.delay);
    }
    // A CLI can emit done followed immediately by idle. Keep a discreet
    // check mark on the background tab until it is visited or work resumes.
    if(!['done','idle'].includes(result.state))s.finished=false;
    else if(result.notify==='done'&&!visible(s))s.finished=true;
    const type=s.finished?'done':result.state, old=program(s);
    if(type!==(old?.state||'') || result.source!==(old?.source||'')){
      const blocked=['permission','question','blocked','auth'].includes(type);
      if(old?.blocked || blocked || !type || type==='working')s.attention=false;
      if(old?.state!==type)dismissNotice(s);
      s.program=type?{state:type,label:result.source==='report' && s.agent && type===result.state?s.agent.label:programLabels.get(type),
        source:result.source,blocked}:null;
      updateStatus();
    }
    if(result.notify)notifyCli(s,result.notify);
  }
  // Coalesce high-rate redraws. This reads at most one screen tail and
  // never reads the scrollback, triggers SSH traffic or stalls xterm's ACK.
  function scanCli(s){
    if(!s.cli || !s.ready || s.scanTimer || s.agent)return;
    s.scanTimer=setTimeout(()=>{
      s.scanTimer=0;
      if(!present(s)||!s.ready||!s.cli||s.agent)return;
      const buffer=s.term.buffer.active, lines=[];
      const reviewing=buffer.viewportY<buffer.baseY;
      if(!reviewing){
        const end=buffer.baseY+s.term.rows;
        for(let i=Math.max(buffer.baseY,end-24);i<end;i++){
          lines.push(buffer.getLine(i)?.translateToString(true)||'');
        }
      }
      trackCli(s,{lines,reviewing,output:true});
    },125);
  }
  function needsAttention(s) { return s.attention || program(s)?.blocked; }
  function pendingSession() {
    // Prefer a specific approval to an unrelated bell. Never switch away
    // from what the user is typing until they explicitly open a reminder.
    const ordered = orderedTabs();
    return ordered.find(s => program(s)?.label==='待确认') ||
      ordered.find(s => program(s)?.blocked) || ordered.find(s => s.attention);
  }
  // A label, retry and close are sibling buttons. In particular, closing a
  // background tab must never activate it or redirect partially typed input.
  const labelVisibility = new IntersectionObserver(entries => {
    for (const entry of entries) {
      entry.target.parentElement?.classList.toggle('clipped',entry.intersectionRatio<0.95);
    }
  }, {root:shellTabs, threshold:0.95});
  function makeTab(s) {
    const shell = s.mode==='shell';
    const tab=s.tab=document.createElement('div');
    const button=s.button=btn('',()=>selectTab(s));
    tab.className='session-tab '+(shell?'shell-tab':'codex-tab');
    labelVisibility.observe(button);
    button.dataset.kind = shell ? 'shell' : 'codex';
    if (!shell) button.dataset.lane=s.lane;
    button.ondblclick = () => renameTab(s);
    if (shell && s.slot<=5) button.setAttribute('aria-keyshortcuts','Control+Alt+'+s.slot);
    button.addEventListener('contextmenu',event=>{
      if(dockHost() || !s.persistent || !s.ready)return;
      event.preventDefault();
      const menu=document.createElement('div');
      menu.className='term-window-actions';
      menu.setAttribute('popover','auto');
      const add=(label,mode)=>menu.append(btn(tr(label),()=>{menu.hidePopover();closeSession(s,mode)}));
      add('后台保留','keep');
      if(s.workspace)add('结束终端…','end');
      panel.append(menu);
      menu.addEventListener('toggle',()=>{if(!menu.matches(':popover-open'))menu.remove()});
      menu.showPopover({source:button});
      const view=panel.ownerDocument.defaultView;
      menu.style.left=Math.max(4,Math.min(view.innerWidth-menu.offsetWidth-4,event.clientX))+'px';
      menu.style.top=Math.max(4,Math.min(view.innerHeight-menu.offsetHeight-4,event.clientY))+'px';
      menu.firstChild.focus();
    });
    tab.replaceChildren(button, $('termTabControls').content.cloneNode(true));
    s.retry = tab.querySelector('.tab-retry');
    s.close = tab.querySelector('.tab-close');
    if (shell) s.close.classList.add('shell-close');
    s.close.onclick = () => closeSession(s);
    s.retry.onclick = () => retrySlot(s);
    panes.bindTab(s);
    labelTab(s);
  }
  function labelTab(s) {
    const label = tabName(s);
    s.surface.setAttribute('aria-label',label);
    s.button.setAttribute('aria-label',label);
    const name = document.createElement('span');
    name.textContent = s.name;
    s.button.replaceChildren(name);
    if(s.cli||s.agent)markCli(s);
    if (s.name!==defaultName(s)) {
      const number = document.createElement('small');
      number.textContent = s.mode==='shell' ? s.slot : 'C'+(s.lane+1);
      s.button.prepend(number);
    }
    if (s===session && s.collapsed) $('termLastLabel').textContent=s.name+' · '+s.host;
    s.retry.setAttribute('aria-label','重新连接 '+label);
    s.retry.title = '重新连接 '+label+'，清空上次输出';
    s.close.setAttribute('aria-label','关闭 '+label);
    s.close.title = '关闭 '+label;
    if(s.reopen)s.reopen.textContent=s.instance?'接回 '+s.name:s.mode==='shell'?'连接 '+s.name:'在会话中心核对';
  }
  function rebuildTabs() {
    const list = orderedTabs(), firstShell=shells()[0];
    const full = sessions.length>=maxSessions;
    if (!full) $('termLimitNotice').hidden = true;
    $('termCapacity').textContent = sessions.length+'/'+maxSessions;
    $('termSessions').title = '全部会话与重命名 · 最多 '+maxSessions+' 个标签，含 Codex';
    reflectProbe();
    $('termSessions').hidden=$('termNewShell').hidden=false;
    $('termNewShell').disabled = full;
    $('termNewShell').title = full ? limitMessage : '新建 Shell ('+keys.label('terminalShell')+')';
    const buttons = list.map(s => {
      if (s.mode==='shell') s.button.id = s===firstShell ? 'termTabShell' : '';
      return s.tab;
    });
    shellTabs.replaceChildren(...buttons);
  }
  function revealTab() {
    if (!session || live.hidden) return;
    const box = shellTabs.getBoundingClientRect(), tab = session.tab.getBoundingClientRect();
    if (tab.left<box.left) shellTabs.scrollLeft += tab.left-box.left;
    else if (tab.right>box.right) shellTabs.scrollLeft += tab.right-box.right;
  }
  shellTabs.onwheel = e => {
    if (!e.deltaY || e.ctrlKey || shellTabs.scrollWidth<=shellTabs.clientWidth) return;
    e.preventDefault();
    shellTabs.scrollLeft += e.deltaY;
  };
  $('termNewShell').onclick = () => start('shell');

  const renameDialog = $('termRenameDialog'), renameInput = $('termRenameInput');
  const sessionDialog = $('termSessionsDialog');
  let editing = null;
  function renameTab(s) {
    if (!present(s)) return;
    editing = s;
    renameInput.setCustomValidity('');
    renameInput.value = s.name;
    $('termRenameTitle').textContent = '重命名 '+defaultName(s);
    $('termRenameHint').textContent = s.mode==='shell'
      ? '仅用于本次会话。留空恢复默认名称，快捷键仍是 '+hotkey(s)+'。'
      : '为当前课题的这个 Codex 标签命名。留空恢复默认名称。';
    renameDialog.showModal();
    renameInput.select();
  }
  renameInput.oninput = () => renameInput.setCustomValidity('');
  $('termRenameCancel').onclick = () => renameDialog.close();
  renameDialog.onclose = () => { editing = null; focusTerminal(); };
  $('termRenameForm').onsubmit = e => {
    e.preventDefault();
    const s = editing;
    if (!present(s)) { renameDialog.close(); return; }
    const name = renameInput.value.trim() || defaultName(s);
    const ok = s.mode!=='shell' ? renameLane(s.lane,name) : name===defaultName(s) ||
      (validAlias(name) && !laneNames.some(n=>n.toLowerCase()===name.toLowerCase()) &&
        !sessions.some(t=>t!==s && t.name.toLowerCase()===name.toLowerCase()));
    if (!ok) {
      renameInput.setCustomValidity('该名称不可用或已被使用，请换一个名称。');
      renameInput.reportValidity();
      return;
    }
    if (s.mode==='shell') {
      s.name = name;
      labelTab(s);
      updateStatus();
      revealTab();
    }
    renameDialog.close();
  };

  // The list also exposes tabs scrolled out of view on small windows.
  $('termSessions').onclick = () => {
    const rows = orderedTabs().map(s => {
      const row = document.createElement('div');
      const select = btn('', () => { sessionDialog.close(); selectTab(s); });
      select.setAttribute('aria-pressed',String(s===session));
      const label = document.createElement('span'), keyHint = document.createElement('kbd');
      label.textContent = tabName(s);
      keyHint.textContent = hotkey(s);
      select.append(label,keyHint);
      row.append(select);
      const edit = btn('', () => { sessionDialog.close(); renameTab(s); });
      edit.title = '重命名 '+tabName(s);
      edit.setAttribute('aria-label',edit.title);
      edit.append($('termEditIcon').content.cloneNode(true));
      row.append(edit);
      return row;
    });
    $('termSessionList').replaceChildren(...rows);
    sessionDialog.showModal();
    $('termSessionList').querySelector('[aria-pressed=true]')?.focus();
  };
  $('termSessionsClose').onclick = () => sessionDialog.close();
  sessionDialog.onclose = () => { $('termSessionList').replaceChildren(); focusTerminal(); };

  function updateStatus() {
    const pending = pendingSession(), target = pending || session;
    const report = program(target), activeReport = program();
    pasteImage.hidden = !session?.ready || !session.cli || !!activeReport?.blocked;
    if (!pasteImage.hidden) {
      const dest=session.host==='@local'?'本机':session.host;
      const cli={codex:'Codex',claude:'Claude Code',gemini:'Gemini CLI'}[session.cli];
      pasteImage.setAttribute('aria-label','粘贴图片到'+(session.host==='@local'?'本机':'远端')+' '+cli);
      pasteImage.title='粘贴图片到 '+cli+'，并保存在 '+dest+' 的工作目录 .mosslab/images/ (Ctrl+V)';
    }
    review?.sync(!live.hidden,canAttachCodex(session),displayed!==session);
    $('terminalTab').classList.toggle('live', connected());
    $('terminalTab').classList.toggle('attention', !!pending);
    peek.classList.toggle('attention', !!pending);
    alert.hidden = !pending;
    const attentionText = report?.blocked ? report.label : '待查看';
    $('terminalTab').title = '终端 · Alt+7'+(pending ? ' · '+attentionText+' ('+keys.label('terminalJump')+')' : connected() ? ' · 已连接' : '');
    alert.textContent = (pending && pending!==session ? defaultName(pending)+' · ' : '') + attentionText;
    if (pending) alert.title = tabName(pending)+' · '+attentionText+' ('+keys.label('terminalJump')+')';
    const cliLabel=cliNames[session?.cli] || (session?.agent?'Codex':'');
    const hookText=session?.cli==='codex' && session.wechatConfigured ?
      ' · '+tr(session.wechat?'请核对 /hooks':'微信审批未确认'):'';
    $('termProgram').textContent=session?.ready && cliLabel ?
      cliLabel+(activeReport && !activeReport.blocked?' · '+tr(activeReport.label):'')+hookText:'';
    $('termProgram').title=$('termProgram').textContent;
    const p = currentProject();
    const label = $('termPeekLabel'), indicator = $('termPeekState');
    const action = $('termAction'), hint = $('termPeekKey');
    label.textContent = p?.local_shell ? (target ? target.name+' · 本机' : '本机终端') : target ? target.name+' · '+target.host : p?.host ? 'SSH · ' + p.host : 'SSH 终端';
    label.title = label.textContent;
    $('termCount').hidden = sessions.length<2;
    $('termCycleHint').hidden = scrollTabs().length<2;
    $('termCount').textContent = sessions.length+'/'+maxSessions;
    indicator.dataset.state = report?.state==='error' ? 'error' : target?.state || '';
    const activity = target?.backgroundOutput && target.ready ? ' · 有新输出' : '';
    const idle = !p?.root ? '未关联服务器' : closedMode ? (closedPersistent ? '已断开' : '已关闭') : '未连接';
    indicator.textContent = pending ? attentionText : report?.label || (target ? target.message + activity : idle);
    indicator.title = indicator.textContent;
    const unavailable=closedMode && closedMode!=='shell' && codexBlocked();
    const direct=!!dockHost();
    peek.disabled = direct ? !key || !p?.root : onPage() && live.hidden && (!closedMode || unavailable);
    action.parentElement.hidden = peek.disabled;
    action.textContent = direct ? '打开 Shell' : unavailable ? '连接选项' : closedMode ? reconnectLabel() : target?.collapsed ? '连接选项' : target?.ended ? '查看输出'
      : target ? '查看终端' : '打开终端';
    hint.hidden = peek.disabled || (!direct && !!closedMode);
    hint.textContent = keys.label(pending ? 'terminalJump' : 'terminalToggle');
    peek.title = peek.disabled ? '请在上方选择连接方式' :
      action.textContent + (hint.hidden ? '' : ' (' + hint.textContent + ')');
    for (const s of sessions) {
      const b = s.button;
      markCli(s);
      s.retry.hidden = !s.ended;
      const policy=eligibleForRelease(s)?'，仅回收未使用的空闲 Shell，任务保留在后台':
        s.persistent&&s.ready?'，保留 tmux 会话':'';
      s.close.title = '关闭 '+tabName(s)+policy+(s===session ? ' ('+keys.label('terminalClose')+')' : '');
      b.setAttribute('aria-pressed',String(s===session));
      b.dataset.state = needsAttention(s) ? 'attention' : s.ended ? s.state :
        s===session ? 'active' : s.backgroundOutput ? 'unread' : s.state;
      b.title = tabName(s)+' · '+s.host+' · '+(s.cwd||s.root)+
        (s.persistent?' · tmux':'')+(s.cli==='codex'&&s.wechatConfigured?
          (s.wechat?' · 已加载微信参数，请在 /hooks 核对信任':' · 微信审批未确认'):'')+' · '+tr(program(s)?.label || (s.attention ? '待查看' : s.message))+
        (s.backgroundOutput ? ' · 有新输出' : '')+' · '+hotkey(s)+' · 双击重命名 · 拖动或聚焦后 Alt+Shift+←/→ 排序 · 拖至窗格边缘分屏';
    }
    panes.refresh();
    dockHost()?.refresh?.();
    notifyStatus();
    notifyTabs();
  }

  window.addEventListener('mosslab:language-changed',()=>{if(sessions.length)updateStatus()});

  function attention(s) {
    if (!present(s) || s.ended || s.attention || program(s)?.blocked) return;
    if (visible(s) && panel.ownerDocument.hasFocus() && s.surface.contains(panel.ownerDocument.activeElement) && latest.hidden) return;
    s.attention = true;
    updateStatus();
  }

  function acknowledge() {
    if (!session?.attention) return;
    session.attention = false;
    updateStatus();
  }

  let displayed = null, painted = new Set();
  function layout() {
    const page = onPage();
    const available = session && !session.collapsed;
    const mode = page ? 'page' : split ? 'split' : 'bar';
    bar.hidden = workspace.terminal_status_bar === false;
    panel.hidden = mode === 'bar' && bar.hidden;
    panel.dataset.mode = mode;
    $('termStart').hidden = !!dockHost() || !page || !!available;
    live.hidden = !available || mode === 'bar';
    peek.hidden = !live.hidden;
    details.hidden = live.hidden;
    // When the bottom strip is disabled, keep connection errors and program
    // status visible in the toolbar without duplicating live regions.
    const target = bar.hidden ? $('termInline') : details;
    if (connection.parentElement !== target) target.prepend(connection);
    const host=dockHost();
    if(host){
      // A MossLab terminal can already be split when its workspace opens.
      // Mixed panes reuse the same surfaces without their legacy titles.
      if(panes.find(session)||panes.split())panes.reset();
      for(const s of sessions)if(s.heading)s.heading.bar.hidden=true;
      host.render();
    }else{
      if(session&&!panes.find(session))panes.select(session);
      panes.render(!live.hidden);
    }
    for(const s of sessions)if(shown(s))s.backgroundOutput=false;
    peek.setAttribute('aria-expanded', String(!live.hidden));
    divider.hidden = pin.hidden = mode !== 'split' || !available || live.classList.contains('expanded');
    pin.setAttribute('aria-pressed', String(pinned));
    pin.querySelector('span').textContent = pinned ? '已固定' : '固定';
    pin.title = pinned ? '取消固定' : '固定终端，切换工作区时保持展开';
    updateStatus();
    const next = live.hidden ? null : session;
    excerpt.hidden=!next || next.id<=0 || !!window.mossTerm?.target;
    if (displayed && next!==displayed) {
      resetCopy();
      cancelImage(displayed);
      imageStatus.hidden = true;
    }
    // Don't show dimensions from the previous view during the first paint.
    if (next !== displayed) $('termSize').textContent = '';
    const now=new Set(sessions.filter(shown));
    for(const s of now){
      if(painted.has(s) || !s.term || s.beforeFit)continue;
      // xterm suspends hidden surfaces. Fit each newly exposed PTY after paint.
      s.beforeFit=s.term.onRender(()=>{
        s.beforeFit.dispose();
        s.beforeFit=null;
        if(shown(s))fitScreen();
      });
      s.term.refresh(0,s.term.rows-1);
    }
    painted=now;
    if(next && latest.parentElement!==next.surface)
      next.surface.append(imageStatus,copyStatus,latest);
    if(!next && latest.parentElement!==screen.parentElement)
      screen.parentElement.append(imageStatus,copyStatus,latest);
    displayed = next;
    if (next) { fitScreen(); revealTab(); }
  }

  // currentProject() can still reference the previous selection on the start
  // screen. Only a visible workspace may probe SSH or change per-project options.
  const settingsProject=()=>$('desk').hidden ? null : currentProject();
  function prepareSettings() {
    const project=settingsProject(), bound=!!(key && project?.root);
    $('sshProjectName').textContent=project?.id<0?project.root:project?.name || '';
    $('pref-ssh').querySelector('h3').textContent=project?.id<0?'所有终端':'所有课题';
    const hint=$('sshProjectHint');
    hint.hidden=bound;
    hint.textContent=bound?'':project?'请先为当前课题关联 SSH 服务器目录。':'打开已关联 SSH 服务器的课题后，可配置以下选项。';
    $('termSettingsError').textContent='';
    $('termProbeSettings').hidden=!bound;
    settingsAuto.checked=!!project?.terminal_auto_collapse;
    settingsAuto.disabled=!bound || autoCollapse.disabled;
    $('termMobile').disabled=!bound || loadingMobile || !!project?.local_shell;
    const heading=project?.local_shell?'本机终端':'SSH 终端';
    $('pref-ssh').querySelector('h2').textContent=heading;
    $('sshProjectName').parentNode.firstChild.textContent=project?.id<0?'当前目录':'当前课题';
    if(bound)checkCodex();
  }
  function applyFigureLayout(value) {
    review?.setLayout(value);
  }
  function saveOptions(project,changes) {
    return project.id<0 ? window.mossTerm.command('settings',project,changes)
      : request('/api/research/terminal-settings',{project:project.id,...changes});
  }
  async function changeFigureLayout(value) {
    const project=currentProject(), setting=$('termFigureLayout');
    if (!project || setting.disabled || !['top','window','side'].includes(value)) return;
    setting.value=value;
    setting.disabled=$('figureLayout').disabled=true;
    $('termSettingsError').textContent='';
    try {
      // A browser may only allow a popup in the original user gesture.
      review?.setLayout(value);
      const result=await saveOptions(project,{figure_layout:value});
      window.mossSettings.syncFigureLayout(result.figure_layout);
    } catch {
      const text='文件预览布局未保存，请重试。';
      if (!settings.hidden) $('termSettingsError').textContent=text;
      else imageNotice(text,true);
      setting.value=workspace.figure_layout || 'top';
      applyFigureLayout(setting.value);
    } finally {
      setting.disabled=$('figureLayout').disabled=false;
    }
  }
  let loadingMobile=false;
  $('termMobile').onclick = async () => {
    const project = settingsProject();
    const error = $('termSettingsError');
    if (!key) { error.textContent = '请从桌面版或本次启动的 SSH 专用地址打开。'; return; }
    if (!project?.root) { error.textContent = '请先在本课题关联服务器目录。'; return; }
    error.textContent = '';
    loadingMobile=$('termMobile').disabled=true;
    try {
      mobileAssets ??= Promise.all(['/mobile.css','/mobile.js'].map(loadFile));
      await mobileAssets;
      if (!settings.hidden && !$('pref-ssh').hidden && settingsProject()===project) window.openMobileSettings(project, key, loadFile);
    } catch {
      mobileAssets = null;
      error.textContent = '无法加载远程设置，请重试。';
    } finally {
      loadingMobile=false;
      $('termMobile').disabled=!settingsProject()?.root;
    }
  };
  settings.addEventListener('close',()=>{
    if ($('desk').hidden || !settings.hidden) return;
    const focus=panel.ownerDocument.activeElement;
    if (settings.ownerDocument!==panel.ownerDocument || (focus!==$('termSettings') && focus!==panel.ownerDocument.body)) return;
    if (!live.hidden) focusTerminal();
    else if (!onPage()) restoreWorkFocus();
    else if(dockHost())$('mtSessions').focus({preventScroll:true});
    else $('termStartSettings').focus({preventScroll:true});
  });
  // Loading labels while a dialog is open temporarily disables crop insertion.
  // Restore it only for the current, visible lane after the last modal closes.
  document.addEventListener('close',e=>{
    if (e.target.id==='codexCenter' && !e.target.open && !live.hidden &&
        session && displayed===session && !panel.ownerDocument.querySelector('dialog:modal'))
      review?.sync(true,canAttachCodex(session),false);
  },true);

  function focusTerminal(reveal = false) {
    if (!foreground() || live.hidden || panel.ownerDocument.querySelector('dialog:modal')) return;
    if (dockHost() && session?.surface.hidden) return;
    const term = session?.term;
    if (reveal && (session?.attention || program()?.blocked)) {
      // Only explicit navigation to a notification can jump past scrollback.
      term?.scrollToBottom();
      acknowledge();
    }
    term?.focus();
  }

  function openSplit() {
    if (!session || session.collapsed) return;
    if (!onPage() && live.hidden) {
      split = true;
      layout();
    }
    focusTerminal(true);
  }
  function restoreWorkFocus() {
    const dest = returnFocus?.isConnected && returnFocus.getClientRects().length ? returnFocus :
      !$('server').hidden && !$('remotePreview').hidden ? $('fileView') :
      bar.hidden ? $('terminalTab') : peek;
    dest.focus({preventScroll:true});
  }
  function minimize(restore=true) {
    if(dockHost()){dockHost().toggleTerminal();return}
    split = pinned = returnToBar = false;
    expand(false);
    if (onPage()) choosePanel(previous);
    else layout();
    if (restore) restoreWorkFocus();
  }

  function toggleFocus() {
    const entering = !live.classList.contains('expanded');
    // Detaching the legacy expanded dock first clears its inert workspace.
    if (window.mossTerm?.mounted && entering) return window.mossTerm.toggleZen();
    if (entering) {
      returnToBar = live.hidden;
      if (live.hidden) openSplit();
    }
    expand(entering);
    if (!entering && returnToBar) minimize();
    else focusTerminal(entering);
  }
  function jumpToAlert() {
    const target = pendingSession() || session;
    if (target && (target!==session || (dockHost() && target.surface.hidden))) activate(target, false);
    openSplit();
  }
  peek.onclick = () => {
    if(dockHost())return dockHost().openShell();
    if (closedMode && closedMode!=='shell' && codexBlocked()) choosePanel('terminal');
    else if (closedMode) openShell();
    else if (!session || session.collapsed) choosePanel('terminal');
    else jumpToAlert();
  };
  alert.onclick = jumpToAlert;
  pin.onclick = () => { pinned = !pinned; layout(); focusTerminal(); };
  $('termMinimize').onclick = () => minimize();
  const work = document.querySelector('#desk > main');
  work.addEventListener('focusin', e => { returnFocus = e.target; });
  work.addEventListener('click', () => {
    if (split && !pinned && !onPage() && !live.classList.contains('expanded')) minimize(false);
  });

  function setHeight(value) {
    ratio = Math.max(20, Math.min(65, Math.round(value)));
    panel.style.setProperty('--split-size',ratio+'dvh');
    divider.setAttribute('aria-valuenow',String(ratio));
    divider.setAttribute('aria-valuetext',ratio+'%');
  }
  divider.setAttribute('aria-valuemin','20');
  divider.setAttribute('aria-valuemax','65');
  setHeight(ratio);
  divider.onpointerdown = e => {
    if (e.button !== 0 || !e.isPrimary) return;
    divider.setPointerCapture(e.pointerId);
  };
  divider.onpointermove = e => {
    if (divider.hasPointerCapture(e.pointerId)) setHeight(100 * (1 - e.clientY / innerHeight));
  };
  divider.ondblclick = () => setHeight(35);
  divider.onkeydown = e => {
    if (!['ArrowUp','ArrowDown','Home','End'].includes(e.key)) return;
    e.preventDefault();
    setHeight(e.key==='Home' ? 20 : e.key==='End' ? 65 : ratio + (e.key==='ArrowUp' ? 5 : -5));
  };

  // Reserve only the workbench shortcuts. All other keys, including Escape
  // and Ctrl+C, still belong to the focused terminal application.
  function terminalShortcut(e) {
    if (!foreground() || $('desk').hidden || !keys.usable(e)) return;
    // A detached workspace shares this listener with its original MossLab
    // window. Only its current document owns the terminal shortcuts.
    if (dockHost() && e.target.ownerDocument && e.target.ownerDocument!==panel.ownerDocument) return;
    const id = keys.action(e);
    const fixed = e.ctrlKey && e.altKey && !e.shiftKey;
    if ((!id && !fixed) || e.target.ownerDocument?.querySelector('dialog:modal')) return;
    const available = session && !session.collapsed;
    let action;
    if ((id==='terminalShell' || id==='terminalCodex') && key && currentProject()?.root) {
      action = () => {
        if(id==='terminalShell')start('shell');
        else focusCli();
      };
    } else if(fixed && /^(Digit|Numpad)0$/.test(e.code)) {
      action=focusCli;
    } else if (id==='terminalToggle') {
      action = () => {
        if (dockHost())dockHost().toggleTerminal();
        else if (!available) choosePanel(onPage() ? previous : 'terminal');
        else if (live.hidden) openSplit();
        else minimize();
      };
    } else if (available) {
      if (id==='terminalFocus') action = toggleFocus;
      else if (id==='terminalSplit' && !live.hidden) action = panes.open;
      else if (id==='terminalJump') action = jumpToAlert;
      else if (id==='terminalCycle' && sessions.length>1) {
        const tabs = orderedTabs();
        action = () => selectTab(tabs[(tabs.indexOf(session)+1)%tabs.length]);
      } else if (fixed && /^(Digit|Numpad)[0-5]$/.test(e.code)) {
        const digit = Number(e.code.slice(-1));
        const target = shells().find(s => s.slot===digit);
        if (target) action = () => selectTab(target);
      } else if (fixed && ['ArrowLeft','ArrowRight'].includes(e.code)) {
        const list = scrollTabs(), index = list.indexOf(session);
        if (!list.length) return;
        const forward = e.code==='ArrowRight';
        const i = index<0 ? (forward ? 0 : list.length-1) : (index+(forward ? 1 : -1)+list.length)%list.length;
        action = () => selectTab(list[i]);
      } else if (!live.hidden && (live.contains(e.target) || shellTabs.contains(e.target))) {
        if (id==='terminalClose') action = () => closeSession(session);
        else if (id==='terminalRename') action = () => renameTab(session);
      }
    }
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) action();
  }
  document.addEventListener('keydown',terminalShortcut,true);

  function show(section) {
    notifyProject();
    if(section==='terminal'&&!window.mossTerm?.mounted && !sessions.length && !closedMode)
      queueMicrotask(()=>restoreWorkspace());
    if (section && section!=='terminal') {
      previous = section;
      split = pinned;
      returnToBar = false;
      expand(false);
    }
    layout();
    if (!onPage()) return;
    checkCodex();
    if (session && !session.collapsed) {
      focusTerminal();
      return;
    }
    const p = currentProject();
    const bound = !!p?.root;
    $('termStart').querySelector('h1').textContent = p?.local_shell?'本机终端':'SSH 终端';
    $('terminal').setAttribute('aria-label',p?.local_shell?'本机终端':'SSH 终端');
    $('termPreference').title=(p?.id<0?'仅对这个目录生效。':'仅对本课题生效。')+'遇到错误或正在回看输出时，终端会保持展开。';
    $('termHost').textContent = p?.local_shell?'本机':p?.host || '';
    $('termPath').textContent = p?.root || '';
    $('termDestination').hidden = !bound;
    $('termBind').hidden = bound;
    $('terminalShareContext').hidden = !bound || !key || p.id<0;
    $('termLast').hidden = !session?.collapsed;
    $('termPreference').hidden = !bound || !key;
    autoCollapse.checked = !!p?.terminal_auto_collapse;
    shellButton.hidden=!bound||!key;
    shellButton.textContent=closedMode ? reconnectLabel() : '打开 Shell';
    $('termIntro').textContent = !bound
      ? '关联服务器上的课题目录，即可打开 Shell。'
      : closedPersistent ? '打开 Shell 时会先查找可接回的工作空间。'
      : session?.collapsed ? '可回看上次输出，或在当前课题目录中开启新会话。'
      : '在 Shell 中运行交互式 CLI。按 Ctrl 单击输出中的文件路径即可预览。';
    $('termTip').textContent = !bound
      ? '沿用本机 OpenSSH 的主机别名、密钥或 agent。'
      : !key ? '请使用 MossLab 启动时打印的 SSH 专用地址打开终端。'
      : session?.collapsed ? '启动新会话或离开课题会清空上次输出。'
      : launchHint(codexBlocked());
  }

  autoCollapse.onchange = settingsAuto.onchange = async e => {
    const project = settingsProject();
    if (!project?.root || !key) return;
    const value = e.target.checked;
    autoCollapse.disabled = settingsAuto.disabled = true;
    $('termError').textContent = $('termSettingsError').textContent = '';
    try {
      await saveOptions(project,{auto_collapse:value});
      if (settingsProject()?.id === project.id) currentProject().terminal_auto_collapse = value;
    } catch {
      if (settingsProject()?.id === project.id) {
        $(!settings.hidden?'termSettingsError':'termError').textContent = '自动收起设置未保存，请重试。';
      }
    } finally {
      const current = settingsProject();
      autoCollapse.checked = settingsAuto.checked = !!current?.terminal_auto_collapse;
      autoCollapse.disabled = false;
      settingsAuto.disabled = !current?.root;
    }
  };

  function connected() { return sessions.some(s => !s.ended); }
  function disconnectNotice() {
    if(currentProject()?.local_shell)return '本机终端会关闭，正在运行的程序可能停止。';
    const kept=sessions.filter(s=>s.persistent && s.ready).length;
    if (!kept) return '所有 SSH 会话都会断开，远端程序可能停止。';
    return 'SSH 连接将断开，'+kept+' 个持久会话将保留在服务器的 tmux 中。' +
      (sessions.some(s=>!s.ended && !(s.persistent && s.ready)) ? '其他终端中的程序可能停止。' : '');
  }

  function state(s, kind, text) {
    s.state = kind;
    s.message = text;
    if (s===session) {
      $('termState').dataset.state = kind;
      $('termState').textContent = $('termState').title = text;
    }
    updateStatus();
  }

  function send(s, data) {
    if (present(s) && s.socket?.readyState === WebSocket.OPEN) s.socket.send(data);
  }

  function input(s, bytes) {
    // Input is always tied to its own PTY. A hidden terminal can still need
    // to answer a cursor-position request during a background TUI startup.
    if (!present(s) || !s.ready || s.ended || !bytes.length) return;
    if (s.socket.bufferedAmount + bytes.length > 1024 * 1024) {
      state(s, 'error', '输入过长或发送队列已满，本次输入未发送。请稍后分段粘贴。');
      return;
    }
    for (let i = 0; i < bytes.length; i += 32768) send(s, bytes.subarray(i, i + 32768));
  }

  function fitScreen() {
    if (live.hidden || !screen.clientWidth || !screen.clientHeight) return;
    for(const s of sessions)if(shown(s) && s.fit && !s.beforeFit)fitPane(s);
  }
  function fitPane(s) {
    if (!s.surface.clientWidth || !s.surface.clientHeight) return;
    const dims = s.fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
    const cols = Math.min(500, Math.max(2, dims.cols));
    const rows = Math.min(300, Math.max(2, dims.rows));
    if (s.term.cols !== cols || s.term.rows !== rows) {
      s.term.resize(cols, rows);
      if (s.ready) send(s, JSON.stringify({cols, rows}));
    }
    if(s===session)$('termSize').textContent = cols + ' × ' + rows;
  }
  // Opening or closing a document, or maximizing a split, resizes an
  // individual surface without necessarily changing the outer #termScreen.
  // Refit only exposed PTYs. fitPane sends a resize only on a cell change.
  const paneSize = new ResizeObserver(fitScreen);
  // The project window may be minimized or the detached window closed
  // before its queued animation frame. A new owner must never wait for it.
  let resizeWindow = null;
  new ResizeObserver(() => {
    const view=screen.ownerDocument.defaultView;
    if(!view || resizeWindow===view)return;
    resizeWindow=view;
    view.requestAnimationFrame(()=>{
      if(resizeWindow!==view)return;
      resizeWindow=null;
      if(!live.hidden && screen.ownerDocument.defaultView===view)layout();
    });
  }).observe(screen);
  new ResizeObserver(revealTab).observe(shellTabs);

  function expand(on) {
    if (!on && window.mossTerm?.mounted) window.mossTerm.exitZen?.();
    $('termLive').classList.toggle('expanded', on);
    $('termFocusShortcuts').hidden = !on || !window.mossShortcuts;
    $('termFocus').setAttribute('aria-pressed', String(on));
    const label = on ? '退出专注模式' : window.mossTerm?.mounted ? '沉浸模式' : '专注模式';
    $('termFocusHint').textContent = on ? '退出专注' : '专注';
    $('termFocus').title = label+' ('+keys.label('terminalFocus')+')';
    $('termFocus').setAttribute('aria-label', label);
    $('termFocus').querySelector('path').setAttribute('d', on
      ? 'M4 9h5V4m6 0v5h5m0 6h-5v5m-6 0v-5H4' : 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5');
    work.inert = on && !window.mossTerm?.floating;
    document.querySelector('.desk-top').inert = work.inert;
    divider.hidden = pin.hidden = on || panel.dataset.mode !== 'split';
  }

  function activate(next, focus=true, placement=null, restoring=false) {
    if (!present(next)) return;
    const host=dockHost();
    dismissNotice(next);
    if(next.finished){next.finished=false;trackCli(next)}
    if (next===session) {
      if (next.collapsed) $('termRestore').click();
      if(host){host.select(dockId(next));layout()}
      if (focus) openSplit();
      return;
    }
    if(!host)panes.select(next,session,placement);
    session = next;
    window.dispatchEvent(new Event('mossdirectorychange'));
    next.visited = ++visit;
    next.collapsed = false;
    closedMode = null;
    if (focus && !onPage()) split = true;
    $('termLast').hidden = true;
    $('termLabel').textContent = next.host==='@local'?'本机':next.host;
    $('termLabel').title = $('termLabel').textContent+' · '+next.root;
    $('termRoot').textContent = $('termRoot').title = next.root;
    $('termState').dataset.state = next.state;
    $('termState').textContent = $('termState').title = next.message;
    $('termCollapse').hidden = !next.ended;
    latest.hidden = true;
    if(host && !restoring)host.select(dockId(next));
    layout();
    if (next.term) {
      markPosition(next);
      if (focus) focusTerminal();
    }
  }

  // Remove the tab before closing its transport. Late onclose, parser and
  // clipboard callbacks cannot write to a replacement shell with the same name.
  function dispose(s) {
    forgetCli(s);
    cancelImage(s);
    sessions.splice(sessions.indexOf(s),1);
    if (session===s) session = null;
    labelVisibility.unobserve(s.button);
    panes.unbindTab(s);
    s.socket?.close();
    if (s.scrollFrame) cancelAnimationFrame(s.scrollFrame);
    paneSize.unobserve(s.surface);
    s.links?.dispose();
    for (const point of s.pendingDirectories || []) point.marker.dispose();
    s.beforeFit?.dispose();
    s.term?.dispose();
    s.heading?.bar.remove();
    s.surface.remove();
  }
  function resetDock() {
    panes.reset();
    review?.close(false);
    split = pinned = returnToBar = false;
    expand(false);
    $('termLast').hidden = true;
    latest.hidden = true;
    $('termState').removeAttribute('data-state');
    for (const id of ['termLabel','termRoot','termState','termSize','termError','termHost','termPath',
                      'termLastLabel','termLastStatus']) {
      $(id).textContent = '';
      $(id).title = '';
    }
    rebuildTabs();
  }
  function leave() {
    probe?.controller.abort();
    probe=null;
    cancelRecovery();
    releases.clear();
    closedMode = lastDetached = returnFocus = null;
    binding = null;
    for(const lane of watches.keys())unwatch(lane);
    laneNames = [];
    window.dispatchEvent(new CustomEvent('mosslab:codex-project',{detail:null}));
    closedPersistent = false;
    window.mossSettings?.close(true);
    setHeight(35);
    for (const s of [...sessions]) dispose(s);
    if (renameDialog.open) renameDialog.close();
    if (sessionDialog.open) sessionDialog.close();
    visit = 0;
    resetDock();
    layout();
  }

  function recentSession() {
    return [...sessions].sort((a,b) => Number(a.ended)-Number(b.ended) || b.visited-a.visited)[0];
  }
  function reconnect(s) {
    if (s.persistent && s.instance && (s.ready || s.disconnected || s.intent==='attach'))
      return {lane:s.lane,mode:s.mode==='shell'?'shell':'codex',intent:'attach',instance:s.instance};
    return {mode:'shell'};
  }
  function retrySlot(s) {
    if(!present(s) || !s.ended)return false;
    if(s.dormant && !s.instance && s.mode!=='shell')return focusCli();
    const req=reconnect(s);
    if(s.mode!=='shell' && req.mode==='shell')return focusCli();
    return start(req.mode,s,req);
  }
  function reconnectLabel() {return '重新连接 Shell';}
  function workspaceNotice(message){
    if(dockHost()?.notify)return dockHost().notify(message);
    if(!live.hidden)imageNotice(message);
    else $('termError').textContent=message;
  }
  function eligibleForRelease(s){
    return s.workspace && s.ready && s.instance && s.mode==='shell' && !s.cli &&
      !s.script && !s.managed && !s.imageJob && !needsAttention(s) &&
      !(s.lane===0 && s.wechatConfigured);
  }
  // The server revalidates the socket, pane identity, attached clients and
  // idle shell state after detach. Closing the app never enters this path.
  function releaseWindow(s,force) {
    const target=binding;
    const pending=agentRequest(target,{action:'release',lane:s.lane,instance:s.instance,force})
      .then(result=>{
        if(target!==binding)return;
        if(result.released){
          if(lastDetached===s.instance)lastDetached=null;
        }else if(force){
          workspaceNotice('未结束终端。请核对会话状态或其他设备的连接。');
        }
      }).catch(()=>{
        if(target===binding)workspaceNotice('未能确认终端是否结束，可在会话中心核对。');
      }).finally(()=>releases.delete(pending));
    releases.add(pending);
  }
  function closeSession(s,mode='auto') {
    if (!present(s)) return false;
    const force=mode==='end';
    if(force&&(!s.workspace || !s.instance || !s.ready))return false;
    const prompt = force
      ? '结束 '+tabName(s)+'？此窗格内正在运行的程序将被中断，操作无法撤销。'
      : '关闭 '+tabName(s)+' 将清空本次输出，前台程序可能停止。确定关闭？';
    if (s.ready && (!s.persistent || force) && !panel.ownerDocument.defaultView.confirm(tr(prompt))) {
      focusTerminal();
      return false;
    }
    cancelRecovery();
    const release=force || mode==='auto' && eligibleForRelease(s);
    if(s.persistent && s.instance && !force)lastDetached=s.instance;
    const host=dockHost();
    let neighbor=host ? null : panes.remove(s);
    dispose(s);
    if(release)releaseWindow(s,force);
    if(host)neighbor=byDockId(host.close(dockId(s)));
    if (sessions.length) {
      rebuildTabs();
      if (!session) {
        if(host&&neighbor?.ended&&connected())neighbor=null;
        const keep=!!host?.folded;
        activate(neighbor||recentSession(),!keep,null,keep);
      }
      else {
        layout();
        focusTerminal();
      }
      return true;
    }
    closedPersistent = !!(s.persistent && (s.ready||s.disconnected));
    closedMode = 'shell';
    resetDock();
    show();
    if (host) {
      if(!host.hasFiles())$('mtSessions').focus({preventScroll:true});
    }
    else if (onPage()) shellButton.focus({preventScroll:true});
    else restoreWorkFocus();
    return true;
  }

  function collapse() {
    if (!session?.ended || session.collapsed) return;
    const focused = panel.ownerDocument.activeElement;
    const moveFocus = live.contains(focused) || shellTabs.contains(focused) || focused===$('termCollapse');
    if(panes.split() && panes.find(session)){
      const neighbor=panes.remove(session);
      activate(neighbor,moveFocus);
      return;
    }
    if (connected()) {
      activate(recentSession(),moveFocus);
      return;
    }
    session.collapsed = true;
    split = pinned = returnToBar = false;
    expand(false);
    $('termLastLabel').textContent = session.name+' · '+session.host;
    $('termLastStatus').textContent = session.message;
    $('termLast').classList.toggle('failed', session.failed);
    show();
    if (moveFocus) (onPage() ? $('termRestore') : $('terminalTab')).focus({preventScroll:true});
  }

  $('termCollapse').onclick = collapse;
  $('termRestore').onclick = () => {
    if (!session?.collapsed) return;
    session.collapsed = false;
    show();
    if (session.term) session.term.refresh(0,session.term.rows-1);
  };

  function end(s, type, message, disconnected=false) {
    if (!present(s) || s.ended) return;
    cancelImage(s);
    const buffer = s.term?.buffer.active;
    const reading = s.term?.hasSelection() ||
      (buffer && buffer.viewportY < buffer.baseY);
    // A failed tmux new-session can also exit nonzero. Retrying that
    // failure must never attach to the unrelated process that won the race.
    const wasReady=s.ready;
    s.disconnected = disconnected && s.ready;
    // After normal exit there is no pane left to reattach. A failed or
    // interrupted reattach, however, must retry only the original identity.
    if(wasReady&&!disconnected)s.intent='auto';
    s.ready = false;
    s.cli='';
    s.wechat=false;
    s.ended = true;
    s.attention = false;
    forgetCli(s);
    s.agent = null;
    if(!disconnected && s.managed)unwatch(s.lane);
    s.failed = type === 'error';
    if (s.term) {
      s.term.options.disableStdin = true;
      s.term.options.cursorBlink = false;
    }
    s.socket?.close();
    state(s,type,message);
    if (session===s)$('termCollapse').hidden = false;
    // A finished interactive shell yields its pane to the document.
    // Keep errors, script output and scrollback under review visible.
    const host=dockHost();
    if(host&&wasReady&&!s.script&&!reading&&!s.failed&&(s.mode==='shell'||s.host!=='@local')){
      if(host.endSession(dockId(s)))return;
    }
    if (session!==s) return;
    if (!s.script && autoCollapse.checked && !s.failed && !reading && !panes.split()) collapse();
  }

  // Only explicit paste actions on the active terminal may send clipboard
  // images. Each transfer lives on that tab's existing, authenticated socket.
  const imageFormats = new Map([['image/png','png'],['image/jpeg','jpg'],['image/webp','webp']]);
  let nextImage = 0, imageTimer;
  function imageNotice(text, failed=false, busy=false) {
    clearTimeout(imageTimer);
    imageStatus.textContent = text;
    imageStatus.classList.toggle('failed',failed);
    imageStatus.hidden = false;
    if (!busy) imageTimer = setTimeout(()=>{ imageStatus.hidden=true; },failed ? 6000 : 2800);
  }

  function cancelImage(s) {
    const job = s.imageJob;
    if (!job) return;
    clearTimeout(job.timer);
    s.imageJob = null;
    send(s,JSON.stringify({image:{id:job.id,cancel:true}}));
    if (s===session) imageStatus.hidden = true;
  }

  function canAttach(s) {
    return !!s?.cli && s.trackCli && Number.isSafeInteger(s.cliGeneration) && visible(s) &&
      s.ready && sameTarget(s) && !program(s)?.blocked &&
      s.socket.readyState===WebSocket.OPEN && !panel.ownerDocument.querySelector('dialog:modal');
  }

  function canAttachCodex(s) {
    return s?.cli==='codex' && canAttach(s);
  }

  function uploadImage(s,file,context='') {
    if (!canAttach(s)) return imageNotice('请在支持图片的 CLI 输入框中粘贴图片。',true);
    if (s.imageJob) return imageNotice('上一张图片仍在上传，按 Esc 可取消。',false,true);
    const format = imageFormats.get(file.type), size = file.size;
    if (!format || !size) return imageNotice('请粘贴 PNG、JPEG 或 WebP 图片。',true);
    if (size > 10*1024*1024) return imageNotice('图片超过 10 MiB，请缩小后再粘贴。',true);
    probeAttachment(s,{format,context,file});
  }

  function probeAttachment(s,fields) {
    const id=++nextImage, generation=s.cliGeneration;
    const job=s.imageJob={id,generation,...fields,visit:s.visited,phase:'probe'};
    job.timer = setTimeout(()=>{
      if (s.imageJob!==job) return;
      cancelImage(s);
      imageNotice(job.tree ? '无法插入路径，请检查文件和当前 Codex 会话。' : '图片上传超时，请重新粘贴。',true);
    },90000);
    // Bind the request to the exact foreground event visible on user action.
    imageNotice('正在确认前台程序 · Esc 取消',false,true);
    send(s,JSON.stringify({image:{id,probe:true,generation}}));
  }

  function stillTarget(s,job) {
    return canAttach(s) && job.visit===s.visited && job.generation===s.cliGeneration &&
      (!job.tree || (s.cli==='codex' && !s.attention)) && s.surface.contains(panel.ownerDocument.activeElement);
  }
  async function sendImage(s,job) {
    job.phase='upload';
    const {file,id,format}=job, size=file.size;
    imageNotice('正在上传图片到 '+s.host+' · Esc 取消',false,true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // Keep each JSON control frame below the 64 KiB WebSocket limit and
      // leave space for terminal input, resizing and output acknowledgments.
      const chunk = 24*1024;
      for (let offset=0;offset<size;offset+=chunk) {
        while (s.imageJob===job && s.socket.bufferedAmount>192*1024) {
          await new Promise(resolve=>setTimeout(resolve,15));
        }
        if (s.imageJob!==job) return;
        if (!stillTarget(s,job)) return cancelImage(s);
        const data = btoa(String.fromCharCode(...bytes.subarray(offset,offset+chunk)));
        send(s,JSON.stringify({image:{id,format,size,offset,data}}));
      }
    } catch {
      if (s.imageJob!==job) return;
      cancelImage(s);
      imageNotice('无法读取或上传图片，请重新粘贴。',true);
    }
  }

  function imageReply(s,reply) {
    const job = s.imageJob;
    if (!job || job.id!==reply.id) return;
    if (!visible(s) || s.visited!==job.visit) return cancelImage(s);
    if (reply.error) {
      const saved=job.path ? '图片已保存到 '+job.path+'，未插入。' : '';
      clearTimeout(job.timer);
      s.imageJob=null;
      if (job.tree) return imageNotice('无法插入路径，请检查文件和当前 Codex 会话。',true);
      return imageNotice(saved+(reply.reason==='notCodex'
        ? '请在支持图片的 CLI 输入框中粘贴图片。'
        : '无法粘贴图片，请检查图片格式、会话限额和课题目录写入权限。'),true);
    }
    if (job.phase==='probe' && reply.ready===true) {
      if (!stillTarget(s,job)) return cancelImage(s);
      if (job.tree) {
        job.phase='insert';
        return send(s,JSON.stringify({image:{id:job.id,insert:true,tree:job.tree}}));
      }
      return sendImage(s,job);
    }
    if (job.phase==='upload') {
      const path=reply.path;
      // Never send arbitrary server text or a newline as terminal input.
      if (typeof path!=='string' || !/^\.mosslab\/images\/\d{8}-\d{6}-[a-f0-9]{16}\.(png|jpg|webp)$/.test(path) ||
          !path.endsWith('.'+job.format)) {
        cancelImage(s);
        return imageNotice('图片保存失败，未插入附件。',true);
      }
      job.path=path;
      if (!stillTarget(s,job)) {
        cancelImage(s);
        return imageNotice('图片已保存到 '+path+'。焦点已离开原输入框，未插入附件。',true);
      }
      // The PTY rechecks the same process and inserts its own path
      // in a single bracketed paste. No shell command or Enter is sent.
      job.phase='insert';
      return send(s,JSON.stringify({image:{id:job.id,insert:true,context:job.context}}));
    } else if (job.phase!=='insert' || reply.inserted!==true) return;
    clearTimeout(job.timer);
    s.imageJob=null;
    if (job.tree) return imageStatus.hidden=true;
    imageNotice('已保存到 '+job.path+'，请确认附件后再发送。');
  }

  // Ctrl+Shift+V and the toolbar button use the asynchronous clipboard API.
  // For mixed spreadsheet content, the normal shortcuts prefer plain text.
  async function readClipboard(s,imageOnly=false) {
    const visit = s.visited, doc = s.surface.ownerDocument;
    const generation=canAttach(s) ? s.cliGeneration : null;
    const active = () => visible(s) && s.ready && s.visited===visit &&
      s.surface.ownerDocument===doc && s.surface.contains(doc.activeElement);
    const sameCli = () => generation!==null && generation===s.cliGeneration && active() && canAttach(s);
    try {
      const clipboard = doc.defaultView.navigator.clipboard;
      if (clipboard.read) {
        const items = await clipboard.read();
        const text = items.find(item=>item.types.includes('text/plain'));
        if (!imageOnly && text) {
          const value = await (await text.getType('text/plain')).text();
          if (value) { if (active()) s.term.paste(value); return; }
        }
        if (!sameCli()) return;
        for (const item of items) {
          const type = item.types.find(t=>imageFormats.has(t));
          if (!type) continue;
          const file = await item.getType(type);
          if (sameCli()) uploadImage(s,file);
          return;
        }
        if (active()) imageNotice('剪贴板里没有支持的图片。可先用 Win+Shift+S 截图。',true);
        return;
      }
      if (imageOnly) return imageNotice('请在支持图片的 CLI 输入框中按 Ctrl+V 粘贴截图。',true);
      const text = await clipboard.readText();
      if (active()) s.term.paste(text);
    } catch {
      if (active()) imageNotice('无法读取剪贴板，请在终端中按 Ctrl+V 粘贴。',true);
    }
  }

  pasteImage.onclick = () => {
    if (!session?.cli || !session.ready) return;
    session.term.focus();
    readClipboard(session,true);
  };

  // Only copy an explicit selection from this terminal.
  const copyStatus=document.createElement('div');
  copyStatus.id='termCopyStatus';
  copyStatus.setAttribute('role','status');
  copyStatus.hidden=true;
  imageStatus.after(copyStatus);
  let gesture=null, copyTimer, copyRequest=0;
  function resetCopy() {
    gesture=null;
    ++copyRequest;
    clearTimeout(copyTimer);
    copyStatus.hidden=true;
  }
  function selectionText(s) {
    return s.term.getSelection();
  }
  function copyNotice(text,failed) {
    copyStatus.textContent=text;
    copyStatus.classList.toggle('failed',failed);
    copyStatus.hidden=false;
    copyTimer=setTimeout(()=>{ copyStatus.hidden=true; },failed ? 4500 : 1400);
  }
  const excerpt=document.createElement('button');
  excerpt.type='button';
  excerpt.onclick=()=>{
    const s=session;
    if(excerpt.hidden || !s?.term || !visible(s) || !shown(s) || !sameTarget(s) ||
       window.mossTerm?.target || document.querySelector('dialog:modal') ||
       panel.ownerDocument.querySelector('dialog:modal'))return;
    resetCopy();
    // Use the live selection, never the clipboard or another pane's buffer.
    const label=defaultName(s);
    const error=projectChat.appendExcerpt(s.id,label,selectionText(s));
    if(error)copyNotice(error,true);
    else if(window.mossTerm?.floating)window.focus();
  };
  excerpt.id='termExcerpt';
  excerpt.hidden=true;
  excerpt.title='将当前窗格选中的文字加入对话草稿，不会发送';
  excerpt.setAttribute('aria-label','摘录到对话草稿');
  excerpt.setAttribute('aria-controls','chatInput');
  excerpt.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 3v-3a2 2 0 0 1-1-2V6a2 2 0 0 1 2-2Z"/><path d="M10 8q-2 1-2 4h2v-1H8m8-3q-2 1-2 4h2v-1h-2"/></svg>';
  // Retain the xterm selection while focusing the toolbar.
  excerpt.onmousedown=e=>e.preventDefault();
  $('termFigure').before(excerpt);
  async function copySelection(s,automatic=false) {
    const text=selectionText(s);
    if (!text || (automatic && !text.trim())) return;
    resetCopy();
    const request=copyRequest;
    let failed=false;
    try { await s.surface.ownerDocument.defaultView.navigator.clipboard.writeText(text); }
    catch { failed=true; }
    if (request!==copyRequest || !visible(s)) return;
    copyNotice(!failed ? '已复制' : automatic
      ? '自动复制失败，请按 '+'Ctrl+Shift+C'+' 手动复制。'
      : '复制失败，请检查剪贴板权限。',failed);
  }
  screen.addEventListener('mousedown',e=>{
    gesture=null;
    const s=session;
    if (e.button!==0 || !e.isTrusted || !s?.term || !visible(s) || !s.surface.contains(e.target)) return;
    if (!e.target.closest('.xterm-screen') ||
               (s.term.modes.mouseTrackingMode!=='none' && !e.shiftKey)) return;
    gesture={s,x:e.clientX,y:e.clientY,word:e.detail>1};
  },true);
  function finishCopy(e) {
    if (!gesture || e.button!==0 || !e.isTrusted || e.currentTarget!==screen.ownerDocument.defaultView) return;
    const {s,x,y,word}=gesture;
    gesture=null;
    if (!visible(s) || panel.ownerDocument.querySelector('dialog:modal') ||
        (!word && Math.hypot(e.clientX-x,e.clientY-y)<3)) return;
    copySelection(s,true);
  }
  function blurCopy(e) {
    if (e.currentTarget===screen.ownerDocument.defaultView) resetCopy();
  }
  // A drag may end outside the terminal but never bubbles across windows.
  function attachCopyListeners(win) {
    win.addEventListener('blur',blurCopy);
    win.addEventListener('mouseup',finishCopy,true);
  }
  attachCopyListeners(window);

  function shortcut(s, e) {
    if (!visible(s)) return false;
    if (s.imageJob && (e.key==='Escape' || e.key==='Enter') && !e.isComposing) {
      e.preventDefault();
      if (e.type==='keydown' && e.key==='Escape') {
        cancelImage(s);
        imageNotice('已取消粘贴图片。');
      }
      return false;
    }
    // Allow WebView2's native paste event to expose the clipboard File.
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code==='KeyV') return false;
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey || !['KeyC','KeyV'].includes(e.code)) return true;
    e.preventDefault();
    if (e.type !== 'keydown') return false;
    if (e.code === 'KeyC') {
      copySelection(s);
    } else if (s.ready && !e.repeat) readClipboard(s);
    return false;
  }

  function openOutputFile(s,path,line,endLine) {
    if (!visible(s) || !sameTarget(s) || panel.ownerDocument.querySelector('dialog:modal')) return;
    const visit=s.visited, request=++previewRequest;
    const show=()=>{
      if (request===previewRequest && visible(s) && visit===s.visited && sameTarget(s) &&
          !panel.ownerDocument.querySelector('dialog:modal')) review.show(path,line,endLine);
    };
    if (review) return show();
    loadReview().then(show).catch(()=>{
      if (request===previewRequest && visible(s)) imageNotice('文件预览加载失败，请再点一次重试。',true);
    });
  }
  function togglePreview() {
    const s=session;
    if (!s || !visible(s)) return;
    if (review && !$('figurePanel').hidden) return review.close();
    // Resolve the current screen only on demand. A split filename and
    // directory in Codex's fallback panel take precedence over a bare name.
    let hit;
    if (s.term && window.figureLinks) {
      hit=window.figureLinks.placeholder(s.term,s.root);
      if (!hit && s.term.hasSelection()) hit=window.figureLinks.parse(s.term.getSelection(),s.root);
    }
    openOutputFile(s,hit?.path,hit?.line,hit?.endLine);
  }
  $('termFigure').onclick=togglePreview;

  // Native TUIs can own the mouse. Intercept only a precise preview gesture
  // before xterm forwards it. Leave text links, drags and other clicks alone.
  function previewGestures(s) {
    const term=s.term;
    return {
      surface:s.surface,
      visit:()=>term===s.term && visible(s) && sameTarget(s) ? s.visited : null,
      osc:()=>s.previewUri,
      pending:s.pendingDirectories,
      open:(path,line,endLine)=>openOutputFile(s,path,line,endLine)
    };
  }
  function markPosition(s, output = false) {
    if (!present(s)) return;
    if (output && !s.ended && !shown(s) && !s.backgroundOutput) {
      s.backgroundOutput = true;
      updateStatus();
    }
    if (s!==session) {
      if (output && s.term.buffer.active.viewportY<s.term.buffer.active.baseY) s.unread = true;
      return;
    }
    if (output && !latest.hidden) s.unread = true;
    if (s.scrollFrame) return;
    s.scrollFrame = requestAnimationFrame(() => {
      s.scrollFrame = 0;
      if (s !== session) return;
      const buffer = s.term.buffer.active;
      const following = buffer.viewportY >= buffer.baseY;
      if (following) s.unread = false;
      if (latest.hidden !== following) latest.hidden = following;
      const label = s.unread ? '↓ 有新输出，回到最新' :
        '↓ 回到最新';
      if (latest.textContent !== label) latest.textContent = label;
    });
  }

  // Only the lightweight path parser is needed by an idle terminal.
  function loadLinks() {
    if (window.figureLinks) return Promise.resolve();
    return linkAssets ??= loadFile('/figure-links.js').catch(error=>{
      linkAssets=null;
      throw error;
    });
  }
  function loadReview() {
    if (!reviewAssets) reviewAssets = Promise.all([
      loadLinks(), loadFile('/figure-review.css'), loadFile('/figure-crop.js'),
      loadFile('/figure-review.js'), loadFile('/figure-window.js')
    ]).then(()=>{
      review = window.createReviewLayout({
        layout:workspace.figure_layout || 'top',
        change:changeFigureLayout,
        warn:text=>imageNotice(text,true),
        prepare() {
          if (!onPage() && !live.classList.contains('expanded')) choosePanel('terminal');
        },
        focus:focusTerminal,
        attach(blob,context) {
          const s=session;
          if (!canAttachCodex(s) || s.imageJob || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(context)) return false;
          s.term.focus();
          uploadImage(s,blob,context);
          return true;
        }
      });
      updateStatus();
    }).catch(error=>{
      reviewAssets=null;
      throw error;
    }).finally(()=>{ $('termFigure').onclick=togglePreview; });
    return reviewAssets;
  }
  function terminalAppearance(){
    const style=getComputedStyle(document.documentElement);
    const color=name=>style.getPropertyValue('--term-'+name).trim();
    const base=color('bg')||'#111e1c';
    // Retain the palette RGB for minimum contrast and inverse video, while
    // leaving default cells clear for the backdrop. ANSI fills stay opaque.
    const theme={background:/^#[0-9a-f]{6}$/i.test(base)?base+'00':base,
      foreground:color('fg'),cursor:color('cursor'),
      selectionBackground:color('selection')};
    const names=['black','red','green','yellow','blue','magenta','cyan','white'];
    for (const [i,value] of color('ansi').split(/\s+/).entries()) theme[names[i]]=value;
    for (const [i,value] of color('bright').split(/\s+/).entries()) {
      const name=names[i];
      theme['bright'+name[0].toUpperCase()+name.slice(1)]=value;
    }
    const {fontSize,fontFamily,lineHeight}=window.MossWorkbench.get();
    return {theme,minimumContrastRatio:Number(color('min-contrast'))||1,
      fontFamily,fontSize,lineHeight,fontWeight:400,fontWeightBold:600};
  }
  let appearanceRevision=0;
  async function refreshAppearance(){
    const appearance=terminalAppearance();
    const signature=JSON.stringify(appearance);
    const revision=++appearanceRevision;
    if(!sessions.some(s=>s.term&&s.appearance!==signature))return;
    await window.MossTerminalAppearance.load(screen.ownerDocument,window.MossWorkbench.get());
    if(revision!==appearanceRevision)return;
    for (const s of sessions) {
      if (!s.term||s.appearance===signature)continue;
      s.term.options=appearance;
      s.appearance=signature;
    }
    fitScreen();
    screen.ownerDocument.defaultView?.requestAnimationFrame?.(fitScreen);
  }
  // Inspect only the visible bottom band, once per rendered frame. Do not
  // mutate PTY bytes, the scrollback, link markers, or the current selection.
  function updateBackdrop(s){
    const {rows,buffer}=s.term;
    const view=buffer.active;
    let dense=false;
    for(let row=rows-1;row>=Math.floor(rows*.76);row--){
      if(view.getLine(view.viewportY+row)?.translateToString(true).trim()){
        dense=true;
        break;
      }
    }
    s.surface.toggleAttribute('data-moss-dense',dense);
  }
  window.addEventListener('mossthemechange',refreshAppearance);
  document.addEventListener('moss-workbench-change',refreshAppearance);
  function createScreen(s) {
    const appearance=terminalAppearance();
    s.appearance=JSON.stringify(appearance);
    const term = s.term = new Terminal({
      scrollback: 50000, smoothScrollDuration: 0, scrollOnUserInput: false,
      cursorBlink: true, cursorStyle: 'bar', allowTransparency: true,
      disableStdin: true, linkHandler: {
        allowNonHttpProtocols:true,
        hover(event,uri,range) { s.previewUri={uri,range}; },
        leave() { s.previewUri=null; },
        activate() {} // Handled once by the shared Ctrl + primary gesture.
      },
      ...appearance
    });
    s.fit = new FitAddon.FitAddon();
    term.loadAddon(s.fit);
    term.onRender(()=>updateBackdrop(s));
    term.open(s.surface);
    paneSize.observe(s.surface);
    s.previewUri=null;
    loadLinks().then(()=>{
      if (!present(s)) return;
      s.links=window.figureLinks.register(term,s.root,previewGestures(s));
    }).catch(()=>{
      if (visible(s)) imageNotice('无法识别终端链接，请用文件预览按钮打开。',true);
    });
    s.surface.addEventListener('paste', e=>{
      const clip = e.clipboardData;
      if (!visible(s) || !s.cli || !clip || clip.getData('text/plain')) return;
      const file = Array.from(clip.files).find(f=>f.type.startsWith('image/'));
      if (!file) return;
      e.preventDefault();
      e.stopPropagation();
      uploadImage(s,file);
    },true);
    // The remote process controls these bytes. Do not render the payload,
    // infer commands, synthesize keystrokes or interpret OSC 9;4 progress.
    if(s.mode==='shell')term.parser.registerOscHandler(7, data=>{
      if(!present(s)||s.ended)return true;
      let cwd=null;
      try{
        const url=new URL(data);
        const path=decodeURIComponent(url.pathname);
        if(data.length<=12288 && url.protocol==='file:' && !url.search && !url.hash &&
            path.length<=4096 && path.startsWith('/') && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069\\]/.test(path))cwd=path;
      }catch{}
      // Preserve the exact row even if the link provider is still loading.
      // URL normalizes dot segments and backslashes. Never use a rewritten
      // path as an origin for a project-relative preview.
      let origin=null;
      try {
        const raw=/^file:\/\/[\w.-]*(\/[^?#\\]*)$/i.exec(data);
        if (cwd && raw && decodeURIComponent(raw[1])===cwd) origin=cwd;
      } catch {}
      if (s.links) s.links.recordDirectory(origin);
      else if (term.registerMarker) {
        const pending=s.pendingDirectories??=[], buffer=term.buffer.active;
        if (pending.at(-1)?.buffer!==buffer || pending.at(-1)?.cwd!==origin) {
          if (pending.length>=64) pending.shift().marker.dispose();
          const marker=term.registerMarker();
          if (marker) pending.push({cwd:origin,buffer,column:buffer.cursorX,marker});
        }
      }
      if(cwd!==s.cwd){
        s.cwd=cwd;
        if(s===session){
          notifyStatus();
          window.dispatchEvent(new Event('mossdirectorychange'));
        }
      }
      return true;
    });
    term.parser.registerOscHandler(9, data => {
      if (data && !/^\d+;/.test(data)) attention(s);
      return true;
    });
    term.parser.registerOscHandler(7501, data => { trackCli(s,{osc:data}); return true; });
    term.onTitleChange(title=>{
      const b=term.buffer.active;
      if(s.cli && b.viewportY===b.baseY)trackCli(s,{title});
    });
    term.onBell(() => attention(s));
    term.onKey(() => { if (s === session){dismissNotice(s);acknowledge()} });
    term.onData(text => input(s, encoder.encode(text)));
    term.onBinary(text => input(s, Uint8Array.from(text, c => c.charCodeAt(0))));
    term.attachCustomKeyEventHandler(e => shortcut(s, e));
    term.onScroll(() => {
      markPosition(s);
      if(!s.cli)return;
      const b=term.buffer.active, reading=b.viewportY<b.baseY;
      if(s.reviewing && !reading)scanCli(s);
      s.reviewing=reading;
    });
    term.onWriteParsed(() => {markPosition(s, true);scanCli(s)});
    if(shown(s))fitScreen();
    if (visible(s)) {
      if (onPage() || panel.contains(panel.ownerDocument.activeElement) || panel.ownerDocument.activeElement===document.body) focusTerminal();
    }
  }

  // Building a slot has no side effects on the server. In particular,
  // restoring the layout is not authorization to launch a shell or agent.
  function addSlot({id,host,root},options,index,dormant=false) {
    const surface=document.createElement('div');
    surface.className='term-surface';
    if(options.mode!=='shell')surface.dataset.lane=options.lane;
    screen.append(surface);
    const s={id,host,root,...options,surface,ready:false,collapsed:false,scrollFrame:0,unread:false,
      dormant,ended:dormant,state:dormant?'closed':'pending',message:dormant?'待连接':'正在连接…'};
    function selectPane(){
      if(!shown(s))return;
      if(session!==s)activate(s,false);
      else dockHost()?.select(dockId(s));
    }
    surface.addEventListener('pointerdown',selectPane,true);
    surface.addEventListener('focusin',selectPane,true);
    if(dormant){
      const reopen=s.reopen=btn('',()=>retrySlot(s));
      reopen.className='mt-dormant';
      Object.assign(reopen.style,{position:'absolute',left:'50%',top:'50%',transform:'translate(-50%,-50%)',
        padding:'8px 14px',background:'var(--term-active,#395548)',borderRadius:'6px'});
      surface.append(reopen);
    }
    makeTab(s);
    sessions.splice(index,0,s);
    return s;
  }

  async function start(mode, retry=null, request={}) {
    const project=settingsProject();
    if (!key || !project?.root || (retry && !present(retry))) return false;
    cancelRecovery();
    const {id, host, root} = project;
    const shell = mode==='shell';
    const lane = shell ? request.lane ?? null : request.lane ?? 0;
    const thread=request.thread ?? null, intent=request.intent ?? 'auto';
    const old = retry || (lane!==null ? codex(lane) : !request.script && intent==='auto' && session?.collapsed && session.mode==='shell' ? session : null);
    if (old && !old.ended) {
      if (intent!=='auto' || thread) return false;
      activate(old);
      return true;
    }
    if (!old && sessions.length>=maxSessions) { showLimit(); return false; }
    if (!shell && intent!=='attach') {
      const pending=checkCodex(), target=probe;
      if (target?.state==='checking') await pending;
      if (target!==probe || !sameTarget(target) || (codex(lane) || null)!==(old || null)) return false;
      if (codexBlocked()) {
        if (live.hidden) choosePanel('terminal');
        else imageNotice($('termProbeStatus').textContent,true);
        return false;
      }
      if (!old && sessions.length>=maxSessions) { showLimit(); return false; }
    }
    if(request.placement && (request.placement.anchor!==session || !present(session) || live.hidden))return false;
    const slotToRestore=old&&panes.find(old);
    const index = old ? sessions.indexOf(old) : sessions.length;
    if (old) dispose(old);
    // Stable digits are also the direct shortcuts. Reuse a free number
    // without renumbering any still-open shell or its remote process.
    let slot = shell ? old?.slot ?? 1 : null;
    if (shell) while (sessions.some(t => t.slot===slot)) slot++;
    const name = shell ? (old?.mode==='shell' && old.name) || 'Shell '+slot : displayName(lane);
    autoCollapse.checked = !!currentProject().terminal_auto_collapse;
    const s = addSlot(project,{mode,name,slot,lane,intent,thread:mode==='resume'?thread:null,
      script:!!request.script,trackCli:!request.script,instance:request.instance||null,
      persistent:intent==='attach',cli:'',wechat:false},index);
    if(slotToRestore)slotToRestore.item=s;
    $('termError').textContent = '';
    rebuildTabs();
    activate(s,true,request.placement);
    // A shortcut can open the dock directly from a focused file preview.
    // Hand focus to the connecting tab until xterm's input is ready.
    if(foreground())s.button.focus({preventScroll:true});
    try {
      assets ??= Promise.all(['/xterm.css','/xterm.js','/addon-fit.js'].map(loadFile));
      await Promise.all([assets,window.MossTerminalAppearance.load(screen.ownerDocument,window.MossWorkbench.get())]);
      if (!present(s) || s.ended) return false;
      createScreen(s);
      const ws = s.socket = new WebSocket('ws://' + location.host + '/api/terminal', 'mosslab.' + key);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        if (!present(s) || s.ended || !sameTarget(s)) { ws.close(); return; }
        const hello={project:id, host, root, mode, cols:s.term.cols, rows:s.term.rows};
        if(request.script)hello.script=request.script;
        else {
          hello.shellFirst=true;
          if(shell)Object.assign(hello,{lane:lane??slot-1,intent:intent==='attach'?'attach':'new'});
          else Object.assign(hello,{lane,thread,intent});
          if(request.instance)hello.instance=request.instance;
          const split=request.placement||request.split;
          const parent=split?.anchor;
          if(shell && intent!=='attach' && present(parent) && parent.ready && parent.workspace && parent.instance)
            hello.split={instance:parent.instance,axis:split.axis};
        }
        if(request.managed===true)hello.managed=true;
        send(s, JSON.stringify(hello));
      };
      ws.onmessage = event => {
        if (!present(s) || s.ended) return;
        if (typeof event.data !== 'string') {
          const bytes = new Uint8Array(event.data);
          // Preserve incomplete UTF-8 and ANSI sequences across packets. Don't
          // give credit back to the server until the parser consumed the bytes.
          s.term.write(bytes, () => send(s, JSON.stringify({ack:bytes.length})));
          return;
        }
        const result = JSON.parse(event.data);
        if (result.shellChoice) {
          if(!sameTarget(s))return ws.close();
          const question='这个工作空间已启用微信审批。要让新建的持久 Shell 在绑定根目录运行 codex 时也接入微信审批吗？确定后沿用审批设置，取消则保留手动命令原样。可在终端设置中更改。';
          const enabled=panel.ownerDocument.defaultView.confirm(host+' · '+root+'\n'+(window.mossLocale?.t(question)??question));
          if(present(s) && sameTarget(s))send(s,JSON.stringify({shellHook:enabled}));
          return;
        }
        if (result.image) imageReply(s,result.image);
        else if (result.foreground) {
          cancelImage(s);
          forgetCli(s);
          s.attention=false;
          s.cli=result.foreground.cli;
          s.cliGeneration=result.foreground.generation;
          s.wechat=!!(s.wechatConfigured && s.cli==='codex' && result.foreground.hooked);
          if(s.cli==='codex' && s.agent)trackCli(s,{report:s.agent});
          else {s.agent=null;scanCli(s)}
          if (s===session) review?.sync(!live.hidden,canAttachCodex(s),true);
          updateStatus();
          notifyTabs();
        } else if (result.ready || result.channel) {
          // A transport connection alone doesn't prove a pane exists.
          if(result.pending) {
            state(s,'connecting','正在核对 tmux 会话…');
            return;
          }
          if(intent==='attach' && (result.channel?.instance!==request.instance ||
              result.channel?.lane!==lane || result.channel?.shell!==shell)){
            end(s,'error','连接中断，请刷新后重新核对目标。',true);
            return;
          }
          s.ready = true;
          if(result.channel){
            s.persistent=true;
            s.lane=result.channel.lane;
            s.instance=result.channel.instance;
            s.workspace=result.channel.workspace===true;
            s.wechatConfigured=result.channel.wechat;
            if(lastDetached===s.instance)lastDetached=null;
            // A new pane can occupy another slot when other clients have
            // reserved our preferred lane. Keep cached layout IDs in sync.
            if(shell && s.workspace && validLane(s.lane) && s.slot!==s.lane+1 &&
                !sessions.some(t=>t.slot===s.lane+1)){
              const oldId=dockId(s), named=s.name!==defaultName(s);
              s.slot=s.lane+1;
              if(!named)s.name=defaultName(s);
              if(s.slot<=5)s.button.setAttribute('aria-keyshortcuts','Control+Alt+'+s.slot);
              else s.button.removeAttribute('aria-keyshortcuts');
              labelTab(s);
              rebuildTabs();
              dockHost()?.rekey(oldId,dockId(s));
            }
            if(request.managed)watch(s.lane);
            else if(!shell && intent==='attach')watch(s.lane,true);
            else unwatch(s.lane);
          }
          s.term.options.disableStdin = false;
          send(s, JSON.stringify({cols:s.term.cols, rows:s.term.rows}));
          state(s,'ready', s.persistent ? '已连接 · tmux' : '已连接');
          if(intent==='attach' && s.persistent){
            imageNotice('已接回原会话，仅恢复服务器保留的近期输出。');
          }
          notifyTabs();
          const focused=panel.ownerDocument.activeElement;
          if (visible(s) && (focused===s.button || panel.contains(focused) ||
              focused===panel.ownerDocument.body)) focusTerminal();
        } else if (result.error) end(s, 'error', result.error, true);
        else if (result.exit === 0) end(s, 'closed', '会话已结束');
        else end(s, 'error', '会话已结束，退出码 ' + result.exit);
      };
      ws.onclose = () => end(s, 'error', '连接已中断，请重新连接。', true);
      return true;
    } catch (err) {
      if (!present(s)) return false;
      assets = null;
      end(s,'error','无法打开终端，请重试或检查本机终端组件。');
      return false;
    }
  }

  $('termBind').onclick = () => $('linkDirectory').click();
  shellButton.onclick=openShell;
  window.addEventListener('mosskeyschange', () => {
    $('termFocus').title = $('termFocus').getAttribute('aria-label')+' ('+keys.label('terminalFocus')+')';
    rebuildTabs();
    updateStatus();
  });
  $('termFocus').onclick = toggleFocus;
  latest.onclick = () => {
    session?.term?.scrollToBottom();
    session?.term?.focus();
  };
  window.addEventListener('pagehide', leave);
  // A directory report is a navigation hint, never an SSH command or a change
  // of the saved project binding. Only the active shell may steer the tree.
  function activeDirectory(){
    const s=session;
    return s?.mode==='shell' && s.ready && sameTarget(s) ? s.cwd || null : null;
  }
  // A user-confirmed script launch must never type into an existing PTY.
  // Bind the saved version to a single new socket. The backend revalidates
  // the file immediately before execution; a retry only opens a plain Shell.
  async function runScript({project,host,root,parts,revision,fingerprint}) {
    if(!key || !foreground() || !sameTarget({id:project,host,root},settingsProject()))
      throw Error('工作目录已切换，请重新打开脚本。');
    if(!Array.isArray(parts) || !parts.length || !parts.every(p=>typeof p==='string'&&p) ||
       typeof revision!=='string' || !revision || typeof fingerprint!=='string' || !fingerprint)
      throw Error('请先保存脚本，再运行。');
    if(sessions.length>=maxSessions)throw Error(limitMessage);
    const script={parts:parts.slice(),revision,fingerprint};
    if(!await start('shell',null,{script}))throw Error('无法打开新的脚本终端，请重试。');
  }
  function insertTreePath(path){
    const s=session;
    if(!canAttachCodex(s) || s.imageJob ||
       s.attention || typeof path!=='string' || /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(path) ||
       !path.startsWith(s.root.replace(/\/+$/,'')+'/') || path.split('/').some(t=>t==='..'||t==='.') ||
       path.length>8192 || s.socket.bufferedAmount>512*1024) return false;
    const tree=path.slice(s.root.replace(/\/+$/,'').length+1);
    if(tree.split('/').some(part=>!part || part.startsWith('.')))return false;
    s.term.focus();
    probeAttachment(s,{tree});
    return true;
  }
  function preview(path){
    const target=binding;
    if(!snapshot().bound || typeof path!=='string' || !path || path.length>4096 ||
       path.split('/').some(p=>!p || p.startsWith('.')) || /[\x00-\x1f\x7f-\x9f\\]/.test(path))return false;
    window.mossTerm?.previewPath?.({host:target.host,absolute:target.root.replace(/\/+$/,'')+'/'+path});
    window.mossTerm?.placeDialog($('fileQuickPreview'),panel.ownerDocument);
    remoteFiles.openTerminal(target,path,null,null,$('termCenter').hidden?$('termCenterStart'):$('termCenter'));
    return true;
  }
  async function agentRequest(target,fields,mobile=false,signal){
    const {id:project,host,root}=target;
    if(binding!==target || !snapshot().bound)throw Error('课题已切换。');
    const res=await fetch('/api/remote/'+(mobile?'mobile':'codex-sessions'),{
      method:'POST',redirect:'error',cache:'no-store',signal,
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key},
      body:JSON.stringify({project,host,root,...fields})
    });
    const data=await res.json();
    if(binding!==target || !snapshot().bound)throw Error('课题已切换。');
    if(!res.ok || data.error)throw Error(data.error||'读取会话失败。');
    return data;
  }
  // Closing only the selected WebSocket detaches its own client. Never issue
  // detach-client -a or touch any other terminal, even on an ambiguous result.
  async function handoff(lane,instance){
    const target=binding, s=codex(lane);
    const ready=()=>s && codex(lane)===s && s.ready && s.persistent && s.instance===instance && s.wechat &&
      !s.imageJob && !program(s)?.blocked && !s.attention && binding===target && snapshot().bound;
    if(!validLane(lane)|| !instance || !ready())throw Error('请先核对当前提示或审批，确认此标签已启用微信和 tmux。');
    const check=async()=>{
      const detail=await agentRequest(target,{action:'inspect'});
      const pane=detail.lanes.find(x=>x.lane===lane);
      if(!detail.wechat || !pane?.wechat || pane.instance!==instance)
        throw Error('未确认原会话或微信启动参数，请刷新会话中心。');
      return pane;
    };
    const contact=async()=>{
      const status=await agentRequest(target,{action:'status'},true);
      if(s.workspace && status.workspaceRouting===false)
        throw Error('请先在设置中修复微信连接，以便按工作空间窗格交接审批。');
      if(!status.enabled||!status.online||!status.contact||status.expired||!status.fastDelivery)
        throw Error('微信审批未就绪，请检查绑定、私聊及后台服务。');
    };
    if(!panel.ownerDocument.defaultView.confirm('将 '+tabName(s)+' 交给微信？仅断开该标签并清空本地输出。请确认已在 /hooks 信任审批钩子。已显示的申请仍需在终端处理，只有之后符合条件的新申请会转发。'))return false;
    await contact();
    const before=await check();
    if(before.clients!==1 || !ready())throw Error('存在其他连接或会话状态发生变化，未断开。');
    if(!closeSession(s,'keep'))return false;
    try{
      for(const delay of [300,700,1500]){
        await new Promise(resolve=>setTimeout(resolve,delay));
        if((await check()).clients===0){
          await contact();
          if((await check()).clients===0)return true;
        }
      }
      throw Error('仍有客户端连接。');
    }catch(err){throw Error('本机已断开，未确认微信接管。'+err.message+' 请刷新或接回检查。')}
  }

  // Observe compact metadata only. Don't persist user text, changes or commands.
  // The expanded inspector owns its own reads while open.
  const watches=new Map(), managedLabels=new Map([
    ['running','运行中'],['approval','待确认'],['input','等待输入'],['idle','空闲'],
    ['completed','本轮已完成'],['failed','本轮失败'],['interrupted','本轮已停止']
  ]);
  function unwatch(lane){
    const w=watches.get(lane);
    if(!w)return;
    clearTimeout(w.timer);w.abort?.abort();watches.delete(lane);
    const s=codex(lane);
    if(s){if(s.agent)forgetCli(s);s.agent=null;s.managed=false;scanCli(s);updateStatus()}
  }
  function observe(lane,reply){
    if(!validLane(lane)||!snapshot().bound || !reply?.managed || !reply.generation)return;
    let w=watches.get(lane);
    if(!w){watch(lane);w=watches.get(lane)}
    if(w.generation && w.generation!==reply.generation)return;
    w.generation=reply.generation;w.misses=0;
    const s=codex(lane), label=managedLabels.get(reply.state);
    if(s?.ready&&s.persistent && (!s.cli||s.cli==='codex')){
      s.managed=true;
      s.agent=label?{label,state:reply.state,turnId:reply.turnId}:null;
      if(s.agent)trackCli(s,{report:s.agent});
      else {forgetCli(s);scanCli(s);updateStatus()}
    }
  }
  function watch(lane,probeOnly=false){
    unwatch(lane);
    const w={target:binding,misses:0};
    watches.set(lane,w);
    const current=()=>watches.get(lane)===w && w.target===binding && snapshot().bound;
    async function tick(){
      if(!current())return;
      if(!$('codexCenter')?.open){
        w.abort=new AbortController();
        try{
          const reply=await agentRequest(w.target,{action:'summary',lane},false,w.abort.signal);
          if(!current())return;
          if(!reply.managed || !reply.generation || (w.generation && reply.generation!==w.generation)){
            if((probeOnly && !w.generation) || ++w.misses>=4 || (w.generation && reply.generation))return unwatch(lane);
          }else if(!$('codexCenter')?.open)observe(lane,reply);
        }catch{
          if(!current())return;
          w.misses++;
          const s=codex(lane);
          if(s?.agent){s.agent=null;forgetCli(s);scanCli(s);updateStatus()}
        }
      }
      if(current())w.timer=setTimeout(tick,w.misses?Math.min(45000,5000*w.misses):12000);
    }
    w.timer=setTimeout(tick,3500+lane*500);
  }
  const center={
    handoff,observe,preview,
    snapshot, setNames, rename:renameLane,
    name:lane=>validLane(lane) ? displayName(lane) : '',
    check:()=>snapshot().bound ? checkCodex() : undefined,
    newShell:()=>snapshot().bound && start('shell',null,{intent:'new'}),
    async launch(lane,mode,thread=null,intent='new',managed=false,instance=null) {
      if (!validLane(lane) || !snapshot().bound || !['shell','codex','resume','fork'].includes(mode) ||
          !['auto','new','attach'].includes(intent) ||
          (thread!==null && (typeof thread!=='string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(thread))) ||
          (intent==='attach' ? (!['shell','codex'].includes(mode) || thread || !instance || managed)
            : (!['resume','fork'].includes(mode) || !thread))) return false;
      return start(mode,null,{lane,thread,managed,instance,intent:thread ? 'new' : intent});
    },
    activate(lane) {
      const s=validLane(lane) && codex(lane);
      if (!s || !snapshot().bound) return false;
      activate(s);
      return true;
    },
    close:lane=>validLane(lane) && snapshot().bound && closeSession(codex(lane),'keep'),
  };
  // Saved layout IDs are never authority to start a PTY. Only attach
  // verified, detached panes, and require a deliberate open for WeChat's
  // primary pane. All ordinary launch paths cancel any overlapping scan.
  function cancelRecovery(){
    recovery?.controller.abort();
    recovery=null;
  }
  function restoreWorkspace(explicit=false){
    if(!snapshot().bound || !foreground() || sessions.some(s=>!s.dormant))return false;
    if(recovery){
      recovery.explicit ||= explicit;
      return recovery.pending;
    }
    const scan=recovery={target:binding,controller:new AbortController(),host:dockHost(),page:onPage(),explicit};
    const current=()=>scan===recovery && binding===scan.target && snapshot().bound &&
      dockHost()===scan.host && foreground() && !window.mossSettings?.visible &&
      !panel.ownerDocument.querySelector('dialog:modal') && (onPage() || scan.explicit&&!scan.page);
    scan.pending=(async()=>{
      await Promise.all([...releases]);
      if(!current())return false;
      let data;
      try{
        // The final close event can arrive just before the remote tmux
        // client detaches. Don't allocate a new pane during that interval.
        const read=()=>agentRequest(scan.target,{action:'workspace'},false,scan.controller.signal);
        const detaching=()=>lastDetached&&scan.explicit&&data.lanes?.some(p=>
          p.instance===lastDetached && p.workspace && (p.attached || p.clients>0));
        data=await read();
        for(const delay of [150,350]){
          if(!current()||!detaching())break;
          await new Promise(resolve=>setTimeout(resolve,delay));
          if(!current())return false;
          data=await read();
        }
        if(current()&&detaching()){
          workspaceNotice('此终端仍有连接。请稍后重试，或在会话中心核对。');
          return false;
        }
      }catch{
        if(current() && scan.explicit)workspaceNotice('无法核对工作空间，请重试或在会话中心查看。');
        return false;
      }
      if(!current() || sessions.some(s=>!s.dormant))return false;
      recovery=null;
      if(data.persistent===false)return scan.explicit && start('shell',shells()[0]);
      if(data.persistent!==true || data.partial || !Array.isArray(data.lanes)){
        if(scan.explicit)workspaceNotice('无法核对工作空间，请重试或在会话中心查看。');
        return false;
      }
      const rows=data.lanes.filter(p=>p.workspace===true && !p.legacy && p.shell===true &&
        validLane(p.lane) && p.attached===false && p.clients===0 &&
        typeof p.instance==='string' && p.instance.length<=100 && /^\d+(?:-\d+){3}$/.test(p.instance))
        .map(p=>({...p,id:'s'+(p.lane+1)}));
      const ids=rows.map(p=>p.id);
      if(new Set(ids).size!==ids.length)return false;
      const previous=session && dockId(session);
      for(const s of [...sessions])if(!ids.includes(dockId(s))){
        if(!scan.host)panes.remove(s);
        dispose(s);
      }
      for(const p of rows){
        const props={lane:p.lane,instance:p.instance,workspace:true,persistent:true,
          wechatConfigured:p.wechat,intent:'attach'};
        const slot=byDockId(p.id);
        if(slot){Object.assign(slot,props);labelTab(slot)}
        else addSlot(settingsProject(),{...props,mode:'shell',slot:p.lane+1,name:'Shell '+(p.lane+1),
          script:false,thread:null},sessions.length,true);
      }
      rebuildTabs();
      const preferred=rows.find(p=>p.instance===lastDetached)?.id ||
        (ids.includes(previous)?previous:ids[0]);
      const tree=createMossLayout.tmuxTree(rows,preferred);
      const visible=scan.host ? scan.host.workspaceTabs(ids,tree,preferred) :
        tree ? createMossLayout({tree,focus:preferred}).leaves().map(n=>n.active) : ids.slice(0,1);
      if(!ids.length){
        layout();
        return scan.explicit && start('shell');
      }
      const focus=scan.explicit?preferred:visible[0]||preferred;
      if(!session)activate(byDockId(focus),false,null,true);
      const candidates=visible.filter(id=>id!==focus);
      if(scan.explicit||visible.includes(focus))candidates.push(focus);
      const pending=candidates.map(byDockId).filter(s=>s &&
        (s.lane!==0 || !s.wechatConfigured || scan.explicit&&dockId(s)===focus)).map(retrySlot);
      if(!scan.host && tree)dock.resume(tree,focus);
      if(!pending.length)return false;
      return (await Promise.all(pending)).some(Boolean);
    })().finally(()=>{if(scan===recovery)recovery=null});
    return scan.pending;
  }
  function selectTab(s) {
    if(s.dormant&&s.mode==='shell')return retrySlot(s);
    activate(s);
  }
  function openShell() {
    if(!foreground()||!key||!settingsProject()?.root)return false;
    const slots=shells().filter(s=>!s.script).sort((a,b)=>b.visited-a.visited);
    // start() registers the slot before loading xterm or opening its socket.
    // Treat a pending handshake as occupied, even on a rapid second click.
    const active=slots.find(s=>!s.ended);
    if(active){
      activate(active);
      if(!active.ready)active.button.focus({preventScroll:true});
      return true;
    }
    if(snapshot().bound && sessions.every(s=>s.dormant))return restoreWorkspace(true);
    const reuse=slots.includes(session)?session:slots.find(s=>s.dormant)||slots[0];
    if(reuse?.instance && (reuse.dormant||reuse.disconnected||reuse.intent==='attach'))return retrySlot(reuse);
    return start('shell',reuse);
  }
  // Persisted data is limited to enumerated shell slots and Codex lanes.
  // Never recover thread IDs, shell input, script paths or PTY output.
  function restoreSlots(ids,selectedId) {
    const project=settingsProject();
    if(!dockHost() || !key || !project?.root || sessions.length || !Array.isArray(ids))return [];
    for(const id of ids.slice(0,maxSessions)){
      if(typeof id!=='string' || !/^[sc](?:0|[1-9]\d?)$/.test(id) || byDockId(id))continue;
      const shell=id[0]==='s', n=Number(id.slice(1));
      if(!validLane(shell?n-1:n))continue;
      addSlot(project,{mode:shell?'shell':'codex',slot:shell?n:null,lane:shell?null:n,
        name:shell?'Shell '+n:displayName(n),intent:!shell&&n?'new':'auto',thread:null,script:false},
        sessions.length,true);
    }
    if(sessions.length){
      rebuildTabs();
      activate(byDockId(selectedId)||sessions[0],false,null,true);
    }
    return sessions.map(dockId);
  }
  const dock={
    openShell,restoreWorkspace,snapshot:panes.snapshot,
    resume(tree,focus){
      // The mixed renderer must release the screen before rebuilding its
      // project layout. Leave unrelated controls and other windows focused.
      if(dockHost() || !sessions.length)return;
      const held=session?.surface.contains(screen.ownerDocument.activeElement);
      const next=panes.resume(tree,focus);
      if(next && next!==session)activate(next,false);
      else layout();
      if(held)focusTerminal();
    },
    list:()=>sessions.map(s=>({
      id:dockId(s),name:s.name,label:tabName(s),kind:s.mode==='shell'?'shell':'codex',
      persistent:s.persistent,workspace:s.workspace,
      ended:s.ended,ready:s.ready,dormant:s.dormant,script:s.script,state:s.state,message:s.message,
      surface:s.surface,tab:s.tab,button:s.button
    })),
    active:()=>session?dockId(session):null,
    activate:(id,focus=true)=>activate(byDockId(id),focus),
    follow:id=>activate(byDockId(id),false,null,true),
    retry:id=>retrySlot(byDockId(id)),
    rename:id=>renameTab(byDockId(id)),
    close:(id,mode)=>closeSession(byDockId(id),mode),
    restore:restoreSlots,
    reorder(ids){
      if(ids.length!==sessions.length||new Set(ids).size!==ids.length)return;
      const next=ids.map(byDockId);
      if(!next.every(present)||next.every((s,i)=>sessions[i]===s))return;
      sessions.splice(0,sessions.length,...next);
      rebuildTabs();
    },
    fit:fitScreen,
    launch(mode,placement){
      if(!dockHost() || !foreground())return false;
      const split=placement && {anchor:byDockId(placement.id),axis:placement.axis};
      return mode==='shell' && start(mode,null,{split,intent:'new'});
    }
  };
  return {show, leave, connected, layout, terminalShortcut, focusTerminal, attachCopyListeners, dock,
    disconnectNotice, prepareSettings, changeFigureLayout, applyFigureLayout, center,activeDirectory,insertTreePath,
    status,runScript};
})();
