'use strict';

// Keep the launch capability and PTY data outside the workspace and its exports.
window.projectTerminal = (() => {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const key = window.mossTerminalKey || fragment.get('terminal');
  delete window.mossTerminalKey;
  if (fragment.has('terminal')) history.replaceState(null, '', location.pathname);
  $('terminalTab').hidden = false;

  let session = null;
  let assets;
  const encoder = new TextEncoder();
  const screen = $('termScreen');
  const searchBar = $('termSearch');
  const query = $('termQuery');
  const latest = $('termLatest');
  const autoCollapse = $('termAutoCollapse');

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

  // One persistent screen. Only its layout changes when the reader or another
  // project tab is active. An ended, archived session is separate from a live
  // terminal whose screen has simply been tucked away.
  const panel = $('terminal'), live = $('termLive'), peek = $('termPeek');
  const bar = $('termStatusBar'), details = $('termDetails'), connection = $('termConnection');
  const settings = $('termSettingsDialog'), showStatus = $('termShowStatus');
  const divider = $('termDivider'), pin = $('termPin'), alert = $('termAlert');
  const onPage = () => $('terminalTab').hasAttribute('aria-current');
  let previous = 'chat', split = false, pinned = false, ratio = 35;
  let returnFocus = null, returnToBar = false;
  // A deliberate close keeps only the launch choice in this project. Never
  // keep a WebSocket, terminal buffer or queued input for the next connection.
  let closedMode = null;
  const launchButtons = {shell:$('termShell'), codex:$('termCodex'), resume:$('termResume')};
  const launchLabels = {shell:'打开 Shell',codex:'启动 Codex',resume:'继续会话'};
  const reconnectLabels = {shell:'重新连接 Shell', codex:'重新连接 Codex', resume:'重新选择会话'};

  // Only enum values from OSC 7501 reach the UI. A startup dialog has its
  // own lifecycle and can block an otherwise idle foreground Codex process.
  const programLabels = new Map([
    ['working','运行中'], ['idle','空闲'], ['done','已完成'], ['error','任务出错'],
    ['permission','待确认'], ['question','等待输入'], ['auth','等待登录'], ['blocked','待查看'],
  ]);
  function programStatus(s, data) {
    if (s !== session || s.ended || data.length > 180) return;
    const report = /^state=(?:(working|idle|done|error|blocked):app=codex(?::kind=(permission|question|auth))?|clear)(?::id=(startup\/(?:trust|hooks|update)))?$/.exec(data);
    if (!report) return;
    const [,state,kind,id] = report;
    const info = state && {state, blocked:state==='blocked', label:programLabels.get(kind || state)};
    if (id) {
      if (info?.blocked) { s.dialog = {...info,id}; s.attention = false; }
      else if (!state && s.dialog?.id===id) s.dialog = null;
      else return;
    } else {
      if (s.program?.blocked || !state) s.attention = false;
      s.program = info;
    }
    updateStatus();
  }
  function program() { return session?.dialog || session?.program; }

  function updateStatus() {
    const report = program();
    const pending = !!(session?.attention || report?.blocked);
    $('terminalTab').classList.toggle('attention', pending);
    peek.classList.toggle('attention', pending);
    alert.hidden = !pending;
    alert.textContent = report?.blocked ? report.label : '待查看';
    $('termProgram').textContent = report && !report.blocked ? 'Codex · ' + report.label : '';
    const p = currentProject();
    const label = $('termPeekLabel'), indicator = $('termPeekState');
    const action = $('termAction'), hint = $('termPeekKey');
    label.textContent = session ? $('termLabel').textContent : p?.host ? 'SSH · ' + p.host : 'SSH 终端';
    label.title = label.textContent;
    const status = $('termState');
    indicator.dataset.state = report?.state==='error'
      ? 'error' : status.dataset.state || '';
    const activity = session?.backgroundOutput && status.dataset.state==='ready' ? ' · 有新输出' : '';
    const idle = !p?.root ? '未关联服务器' : closedMode ? '已关闭' : '未连接';
    indicator.textContent = pending ? alert.textContent : report?.label || (session ? status.textContent + activity : idle);
    indicator.title = indicator.textContent;
    peek.disabled = onPage() && live.hidden && !closedMode;
    action.parentElement.hidden = peek.disabled;
    action.textContent = closedMode ? reconnectLabels[closedMode] : session?.collapsed ? '连接选项' : session?.ended ? '查看输出'
      : session ? '查看终端' : '打开终端';
    hint.hidden = peek.disabled || !!closedMode;
    hint.textContent = pending ? 'Ctrl+Alt+J' : 'Ctrl+`';
    peek.title = peek.disabled ? '请在上方选择连接方式' :
      action.textContent + (hint.hidden ? '' : ' (' + hint.textContent + ')');
  }

  function attention(s) {
    if (s !== session || s.ended || s.attention || program()?.blocked) return;
    if (document.hasFocus() && screen.contains(document.activeElement) && latest.hidden) return;
    s.attention = true;
    updateStatus();
  }

  function acknowledge() {
    if (!session?.attention) return;
    session.attention = false;
    updateStatus();
  }

  function layout() {
    const page = onPage();
    const available = session && !session.collapsed;
    const mode = page ? 'page' : split ? 'split' : 'bar';
    bar.hidden = workspace.terminal_status_bar === false;
    panel.hidden = mode === 'bar' && bar.hidden;
    panel.dataset.mode = mode;
    $('termStart').hidden = !page || !!available;
    live.hidden = !available || mode === 'bar';
    peek.hidden = !live.hidden;
    details.hidden = live.hidden;
    // When the bottom strip is disabled, keep connection errors and program
    // status visible in the toolbar without duplicating live regions.
    const target = bar.hidden ? $('termInline') : details;
    if (connection.parentElement !== target) target.prepend(connection);
    if (!live.hidden) session.backgroundOutput = false;
    peek.setAttribute('aria-expanded', String(!live.hidden));
    divider.hidden = pin.hidden = mode !== 'split' || !available || live.classList.contains('expanded');
    pin.setAttribute('aria-pressed', String(pinned));
    pin.querySelector('span').textContent = pinned ? '已固定' : '固定';
    pin.title = pinned ? '取消固定' : '固定终端，切换工作区时保持展开';
    updateStatus();
    if (!live.hidden) fitScreen();
  }

  function openSettings() {
    showStatus.checked = workspace.terminal_status_bar !== false;
    $('termSettingsError').textContent = '';
    settings.showModal();
  }
  for (const id of ['termStartSettings','termLiveSettings','termSettings']) $(id).onclick = openSettings;
  $('termSettingsClose').onclick = () => settings.close();
  settings.onclose = () => {
    if (!live.hidden) focusTerminal();
    else if (!onPage()) restoreWorkFocus();
    else $('termStartSettings').focus({preventScroll:true});
  };
  showStatus.onchange = async () => {
    const project = currentProject();
    $('termSettingsError').textContent = '';
    showStatus.disabled = true;
    try {
      const result = await request('/api/research/terminal-settings', {project:project.id, status_bar:showStatus.checked});
      workspace.terminal_status_bar = result.status_bar;
      layout();
    } catch {
      showStatus.checked = workspace.terminal_status_bar !== false;
      $('termSettingsError').textContent = '状态栏设置未保存，请重试。';
    } finally {
      showStatus.disabled = false;
    }
  };

  function focusTerminal(reveal = false) {
    if (live.hidden || document.querySelector('dialog:modal')) return;
    const term = session?.term;
    if (reveal && (session?.attention || program()?.blocked)) {
      // Only explicit navigation to a notification can jump past scrollback.
      if (!searchBar.hidden) closeSearch();
      term?.scrollToBottom();
      acknowledge();
    }
    if (searchBar.hidden) term?.focus();
    else query.focus({preventScroll:true});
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
    split = pinned = returnToBar = false;
    expand(false);
    if (onPage()) choosePanel(previous);
    else layout();
    if (restore) restoreWorkFocus();
  }

  function toggleFocus() {
    const entering = !live.classList.contains('expanded');
    if (entering) {
      returnToBar = live.hidden;
      if (live.hidden) openSplit();
    }
    expand(entering);
    if (!entering && returnToBar) minimize();
    else focusTerminal(entering);
  }
  peek.onclick = () => {
    if (closedMode) start(closedMode);
    else if (!session || session.collapsed) choosePanel('terminal');
    else openSplit();
  };
  alert.onclick = () => focusTerminal(true);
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
  document.addEventListener('keydown', e => {
    if ($('desk').hidden || !e.ctrlKey || e.metaKey || e.isComposing ||
        e.getModifierState('AltGraph') || document.querySelector('dialog:modal')) return;
    const toggle = e.code==='Backquote' && !e.shiftKey && !e.altKey;
    const focus = e.code==='KeyJ' && e.shiftKey && !e.altKey;
    const jump = e.code==='KeyJ' && e.altKey && !e.shiftKey;
    const available = session && !session.collapsed;
    if (!toggle && (!available || (!focus && !jump))) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (!available) choosePanel(onPage() ? previous : 'terminal');
    else if (focus) toggleFocus();
    else if (jump || live.hidden) openSplit();
    else minimize();
  }, true);

  function show(section) {
    if (section && section!=='terminal') {
      previous = section;
      split = pinned;
      returnToBar = false;
      expand(false);
    }
    layout();
    if (!onPage()) return;
    if (session && !session.collapsed) {
      focusTerminal();
      return;
    }
    const p = currentProject();
    const bound = !!p?.root;
    $('termHost').textContent = p?.host || '';
    $('termPath').textContent = p?.root || '';
    $('termDestination').hidden = !bound;
    $('termBind').hidden = bound;
    $('termLast').hidden = !session?.collapsed;
    $('termPreference').hidden = !bound || !key;
    autoCollapse.checked = !!p?.terminal_auto_collapse;
    for (const [mode,button] of Object.entries(launchButtons)) {
      button.hidden = !bound || !key;
      button.classList.toggle('primary', mode === (closedMode || 'codex'));
      button.textContent = mode === closedMode ? reconnectLabels[mode] : launchLabels[mode];
    }
    $('termIntro').textContent = !bound
      ? '关联服务器上的课题目录，之后就能在这里运行 Codex 或使用 Shell。'
      : closedMode ? '会话已关闭。重新连接将在当前课题目录中开启新会话。'
      : session?.collapsed ? '可回看上次输出，或在当前课题目录中开启新会话。'
      : '在课题目录中启动远程会话。上翻查看历史时，新输出会留在下方。';
    $('termTip').textContent = !bound
      ? '沿用本机 OpenSSH 的主机别名、密钥或 agent。'
      : !key ? '请使用 MossLab 启动时打印的 SSH 专用地址打开终端。'
      : session?.collapsed ? '启动新会话或离开课题会清空上次输出。'
      : '保留最近 50,000 行。离开课题后清空本机终端记录。';
  }

  autoCollapse.onchange = async () => {
    const project = currentProject();
    const value = autoCollapse.checked;
    autoCollapse.disabled = true;
    $('termError').textContent = '';
    try {
      await request('/api/research/terminal-settings', {project:project.id, auto_collapse:value});
      if (currentProject()?.id === project.id) {
        currentProject().terminal_auto_collapse = value;
        autoCollapse.checked = value;
      }
    } catch {
      if (currentProject()?.id === project.id) {
        autoCollapse.checked = !!currentProject().terminal_auto_collapse;
        $('termError').textContent = '自动收起设置未保存，请重试。';
      }
    } finally {
      autoCollapse.disabled = false;
    }
  };

  function connected() { return !!session && !session.ended; }

  function state(kind, text) {
    $('termState').dataset.state = kind;
    $('termState').textContent = $('termState').title = text;
    updateStatus();
  }

  function send(s, data) {
    if (s === session && s.socket?.readyState === WebSocket.OPEN) s.socket.send(data);
  }

  function input(s, bytes) {
    if (s !== session || !s.ready || s.ended || !bytes.length) return;
    if (s.socket.bufferedAmount + bytes.length > 1024 * 1024) {
      state('error', '输入过长或发送队列已满，本次输入未发送。请稍后分段粘贴。');
      return;
    }
    for (let i = 0; i < bytes.length; i += 32768) send(s, bytes.subarray(i, i + 32768));
  }

  function fitScreen() {
    const s = session;
    if (!s?.fit || !screen.clientWidth || !screen.clientHeight) return;
    const dims = s.fit.proposeDimensions();
    if (!dims) return;
    const cols = Math.min(500, Math.max(2, dims.cols));
    const rows = Math.min(300, Math.max(2, dims.rows));
    if (s.term.cols !== cols || s.term.rows !== rows) {
      s.term.resize(cols, rows);
      if (s.ready) send(s, JSON.stringify({cols, rows}));
    }
    $('termSize').textContent = cols + ' × ' + rows;
  }
  let resizeFrame = 0;
  new ResizeObserver(() => {
    if (resizeFrame) return;
    resizeFrame = requestAnimationFrame(() => { resizeFrame = 0; fitScreen(); });
  }).observe(screen);

  function expand(on) {
    $('termLive').classList.toggle('expanded', on);
    $('termFocus').setAttribute('aria-pressed', String(on));
    const label = on ? '退出专注模式' : '专注模式';
    $('termFocusHint').textContent = on ? '退出专注' : '专注';
    $('termFocus').title = label + ' (Ctrl+Shift+J)';
    $('termFocus').setAttribute('aria-label', label);
    $('termFocus').querySelector('path').setAttribute('d', on
      ? 'M4 9h5V4m6 0v5h5m0 6h-5v5m-6 0v-5H4' : 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5');
    work.inert = on;
    document.querySelector('.desk-top').inert = on;
    divider.hidden = pin.hidden = on || panel.dataset.mode !== 'split';
  }

  function release() {
    const s = session;
    session = null;
    split = pinned = returnToBar = false;
    s?.socket?.close();
    s?.term?.dispose();
    if (s?.scrollFrame) cancelAnimationFrame(s.scrollFrame);
    expand(false);
    screen.replaceChildren();
    $('termLast').hidden = true;
    $('terminalTab').classList.remove('live');
    latest.hidden = searchBar.hidden = true;
    query.value = '';
    $('termRoot').title = '';
    $('termState').removeAttribute('data-state');
    $('termState').title = '';
    for (const id of ['termLabel','termRoot','termState','termSize','termResults','termError','termHost','termPath',
                      'termLastLabel','termLastStatus']) {
      $(id).textContent = '';
    }
  }

  function leave() {
    closedMode = returnFocus = null;
    setHeight(35);
    release();
    layout();
  }

  function closeSession() {
    if (!connected()) return;
    const s = session;
    if (s.ready && !confirm('关闭 SSH 会话将清空本次输出，远程前台程序可能停止。确定关闭？')) {
      focusTerminal();
      return;
    }
    closedMode = s.mode;
    release();
    show();
    if (onPage()) launchButtons[closedMode].focus({preventScroll:true});
    else restoreWorkFocus();
  }

  // Hide the existing xterm instance in place. Disposing or replaying its buffer
  // would lose the viewport, search selection and any output still being parsed.
  function collapse() {
    if (!session?.ended || session.collapsed) return;
    const moveFocus = $('termLive').contains(document.activeElement);
    session.collapsed = true;
    split = pinned = returnToBar = false;
    expand(false);
    $('termLastLabel').textContent = $('termLabel').textContent;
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
    // The final rows may have been parsed while the panel was hidden.
    const term = session.term;
    if (term) term.refresh(0, term.rows - 1);
  };

  function end(s, type, message) {
    if (session !== s || s.ended) return;
    const buffer = s.term?.buffer.active;
    const reading = !searchBar.hidden || s.term?.hasSelection() ||
      (buffer && buffer.viewportY < buffer.baseY);
    s.ready = false;
    s.ended = true;
    s.attention = false;
    s.program = s.dialog = null;
    s.failed = type === 'error';
    s.message = message;
    if (s.term) {
      s.term.options.disableStdin = true;
      s.term.options.cursorBlink = false;
    }
    s.socket?.close();
    $('terminalTab').classList.remove('live');
    $('termStop').hidden = true;
    $('termRetry').hidden = false;
    $('termCollapse').hidden = false;
    state(type, message);
    if (autoCollapse.checked && !s.failed && !reading) collapse();
  }

  function openSearch() {
    if (!session?.term) return;
    searchBar.hidden = false;
    query.focus();
    query.select();
  }
  function closeSearch() {
    searchBar.hidden = true;
    $('termResults').textContent = '';
    session?.term?.focus();
  }
  function find(previous) {
    if (!session?.search || !query.value) return;
    const search = session.search;
    // Only search on explicit navigation. No full-buffer rescans as text arrives.
    const found = previous ? search.findPrevious(query.value) : search.findNext(query.value);
    $('termResults').textContent = found ? '' : '未找到';
    query.focus();
  }

  function shortcut(s, e) {
    if (!e.ctrlKey || !e.shiftKey || !['KeyF','KeyC','KeyV'].includes(e.code)) return true;
    e.preventDefault();
    if (e.type !== 'keydown') return false;
    if (e.code === 'KeyF') openSearch();
    else if (e.code === 'KeyC') {
      if (s.term.hasSelection()) navigator.clipboard.writeText(s.term.getSelection())
        .catch(() => state('error', '无法复制，请检查剪贴板权限。'));
    } else if (s.ready) {
      navigator.clipboard.readText().then(text => {
        if (session === s && s.ready) s.term.paste(text);
      }).catch(() => state('error', '无法读取剪贴板，请用 Ctrl+V 粘贴。'));
    }
    return false;
  }

  function markPosition(s, output = false) {
    if (session !== s) return;
    if (output && !s.ended && !peek.hidden && !s.backgroundOutput) {
      s.backgroundOutput = true;
      updateStatus();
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
      const label = s.unread ? '↓ 有新输出，回到最新' : '↓ 回到最新';
      if (latest.textContent !== label) latest.textContent = label;
    });
  }

  function createScreen(s) {
    const term = s.term = new Terminal({
      scrollback: 50000, smoothScrollDuration: 0, scrollOnUserInput: false,
      cursorBlink: true, cursorStyle: 'bar', fontSize: 15, lineHeight: 1.24,
      fontFamily: '"Cascadia Mono", Consolas, "DejaVu Sans Mono", "Microsoft YaHei", monospace',
      disableStdin: true, linkHandler: {activate() {}},
      theme: {
        background:'#111e1c', foreground:'#e0eae4', cursor:'#c2efa8', selectionBackground:'#527663',
        black:'#243631', red:'#ff9791', green:'#9ddb96', yellow:'#f8d78b', blue:'#8fbdf4',
        magenta:'#d8adf4', cyan:'#7ad5c3', white:'#dfebe3', brightBlack:'#91aaa0'
      }
    });
    s.fit = new FitAddon.FitAddon();
    s.search = new SearchAddon.SearchAddon();
    term.loadAddon(s.fit);
    term.loadAddon(s.search);
    term.open(screen);
    // The remote process controls these bytes. Do not render the payload,
    // infer commands, synthesize keystrokes or interpret OSC 9;4 progress.
    term.parser.registerOscHandler(9, data => {
      if (data && !/^\d+;/.test(data)) attention(s);
      return true;
    });
    term.parser.registerOscHandler(7501, data => { programStatus(s, data); return true; });
    term.onBell(() => attention(s));
    term.onKey(() => { if (s === session) acknowledge(); });
    term.onData(text => input(s, encoder.encode(text)));
    term.onBinary(text => input(s, Uint8Array.from(text, c => c.charCodeAt(0))));
    term.attachCustomKeyEventHandler(e => shortcut(s, e));
    term.onScroll(() => markPosition(s));
    term.onWriteParsed(() => markPosition(s, true));
    fitScreen();
    if (!live.hidden && (onPage() || document.activeElement === document.body)) focusTerminal();
  }

  async function start(mode) {
    if (session?.ended) release();
    if (session || !key) return;
    const {id, host, root} = currentProject();
    if (!root) return;
    closedMode = null;
    split = !onPage();
    autoCollapse.checked = !!currentProject().terminal_auto_collapse;
    const s = session = {mode, ready:false, ended:false, collapsed:false, scrollFrame:0, unread:false};
    $('termCollapse').hidden = true;
    $('termRetry').hidden = true;
    $('termStop').hidden = false;
    layout();
    $('termLabel').textContent = (mode === 'shell' ? 'Shell' : 'Codex') + ' · ' + host;
    $('termRoot').textContent = $('termRoot').title = root;
    $('termError').textContent = '';
    $('terminalTab').classList.add('live');
    state('pending', '正在连接…');
    try {
      assets ??= Promise.all(['/xterm.css','/xterm.js','/addon-fit.js','/addon-search.js'].map(loadFile));
      await assets;
      if (session !== s || s.ended) return;
      createScreen(s);
      const ws = s.socket = new WebSocket('ws://' + location.host + '/api/terminal', 'mosslab.' + key);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        send(s, JSON.stringify({project:id, host, root, mode, cols:s.term.cols, rows:s.term.rows}));
      };
      ws.onmessage = event => {
        if (session !== s || s.ended) return;
        if (typeof event.data !== 'string') {
          const bytes = new Uint8Array(event.data);
          // Preserve incomplete UTF-8 and ANSI sequences across packets. Don't
          // give credit back to the server until the parser consumed the bytes.
          s.term.write(bytes, () => send(s, JSON.stringify({ack:bytes.length})));
          return;
        }
        const result = JSON.parse(event.data);
        if (result.ready) {
          s.ready = true;
          s.term.options.disableStdin = false;
          send(s, JSON.stringify({cols:s.term.cols, rows:s.term.rows}));
          state('ready', '已连接');
          if (!live.hidden && searchBar.hidden && (panel.contains(document.activeElement) ||
              document.activeElement === document.body)) focusTerminal();
        } else if (result.error) end(s, 'error', result.error);
        else if (result.exit === 0) end(s, 'closed', '会话已结束');
        else end(s, 'error', '会话已结束，退出码 ' + result.exit);
      };
      ws.onclose = () => end(s, 'error', '连接已中断，请重新连接。');
    } catch (err) {
      if (session !== s) return;
      assets = null;
      leave();
      show();
      $('termError').textContent = '无法打开终端，请检查本机终端组件后重试。';
    }
  }

  $('termBind').onclick = () => $('linkDirectory').click();
  for (const [mode,button] of Object.entries(launchButtons)) button.onclick = () => start(mode);
  $('termRetry').onclick = () => { if (session?.ended) start(session.mode); };
  $('termFind').onclick = openSearch;
  $('termPrev').onclick = () => find(true);
  $('termNext').onclick = () => find(false);
  $('termCloseSearch').onclick = closeSearch;
  query.oninput = () => { $('termResults').textContent = ''; };
  query.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); find(e.shiftKey); }
    if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
  };
  $('termFocus').title = '专注模式 (Ctrl+Shift+J)';
  $('termFocus').onclick = toggleFocus;
  $('termStop').onclick = closeSession;
  latest.onclick = () => {
    session?.term?.scrollToBottom();
    session?.term?.focus();
  };
  window.addEventListener('pagehide', leave);
  return {show, leave, connected, layout};
})();
