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
  const starts = [$('termShell'), $('termCodex'), $('termResume')];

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

  function show() {
    if (session && !session.collapsed) {
      fitScreen();
      if (searchBar.hidden) session.term?.focus();
      else query.focus();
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
    for (const b of starts) b.hidden = !bound || !key;
    $('termIntro').textContent = !bound
      ? '关联服务器上的课题目录，之后就能在这里运行 Codex 或使用 Shell。'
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
    $('termState').textContent = text;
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
    $('termFocus').title = label;
    $('termFocus').setAttribute('aria-label', label);
    $('termFocus').querySelector('path').setAttribute('d', on
      ? 'M4 9h5V4m6 0v5h5m0 6h-5v5m-6 0v-5H4' : 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5');
    if (!$('termLive').hidden) session?.term?.focus();
  }

  function leave() {
    const s = session;
    session = null;
    s?.socket?.close();
    s?.term?.dispose();
    if (s?.scrollFrame) cancelAnimationFrame(s.scrollFrame);
    expand(false);
    screen.replaceChildren();
    $('termStart').hidden = false;
    $('termLive').hidden = $('termLast').hidden = true;
    $('terminalTab').classList.remove('live');
    latest.hidden = searchBar.hidden = true;
    query.value = '';
    $('termRoot').title = '';
    for (const id of ['termLabel','termRoot','termState','termSize','termResults','termError','termHost','termPath',
                      'termLastLabel','termLastStatus']) {
      $(id).textContent = '';
    }
  }

  // Hide the existing xterm instance in place. Disposing or replaying its buffer
  // would lose the viewport, search selection and any output still being parsed.
  function collapse() {
    if (!session?.ended || session.collapsed) return;
    const moveFocus = $('termLive').contains(document.activeElement);
    session.collapsed = true;
    $('termLive').hidden = true;
    expand(false);
    $('termLastLabel').textContent = $('termLabel').textContent;
    $('termLastStatus').textContent = session.message;
    $('termLast').classList.toggle('failed', session.failed);
    $('termStart').hidden = false;
    show();
    if (moveFocus) $('termRestore').focus({preventScroll:true});
  }

  $('termCollapse').onclick = collapse;
  $('termRestore').onclick = () => {
    if (!session?.collapsed) return;
    session.collapsed = false;
    $('termStart').hidden = true;
    $('termLive').hidden = false;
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
    s.failed = type === 'error';
    s.message = message;
    if (s.term) {
      s.term.options.disableStdin = true;
      s.term.options.cursorBlink = false;
    }
    s.socket?.close();
    $('terminalTab').classList.remove('live');
    $('termStop').hidden = true;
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
    term.onData(text => input(s, encoder.encode(text)));
    term.onBinary(text => input(s, Uint8Array.from(text, c => c.charCodeAt(0))));
    term.attachCustomKeyEventHandler(e => shortcut(s, e));
    term.onScroll(() => markPosition(s));
    term.onWriteParsed(() => markPosition(s, true));
    fitScreen();
    if (!$('terminal').hidden) term.focus();
  }

  async function start(mode) {
    if (session?.collapsed) leave();
    if (session || !key) return;
    const {id, host, root} = currentProject();
    if (!root) return;
    const s = session = {ready:false, ended:false, collapsed:false, scrollFrame:0, unread:false};
    $('termStart').hidden = $('termCollapse').hidden = true;
    $('termLive').hidden = $('termStop').hidden = false;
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
          if (!$('terminal').hidden && searchBar.hidden) s.term.focus();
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
  $('termCodex').onclick = () => start('codex');
  $('termShell').onclick = () => start('shell');
  $('termResume').onclick = () => start('resume');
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
  $('termFocus').onclick = () => expand(!$('termLive').classList.contains('expanded'));
  $('termStop').onclick = () => {
    if (!connected()) return;
    if (!session.ready) { leave(); show(); return; }
    if (confirm('断开 SSH 后，前台程序可能停止。确认断开？')) end(session, 'closed', '已断开');
  };
  latest.onclick = () => {
    session?.term?.scrollToBottom();
    session?.term?.focus();
  };
  window.addEventListener('pagehide', leave);
  return {show, leave, connected};
})();
