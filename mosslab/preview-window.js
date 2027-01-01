'use strict';

// The opener owns the file state and every authenticated action. Move the
// live viewer, not an HTML copy: paged workbooks, PDF scale and script drafts
// belong to that instance. The new window only receives a fixed, blank URL.
window.mtPreviewWindow = (() => {
  const path = '/preview-window.html';
  const sessions = new Map(), bindings = new WeakMap();
  const blocked = '无法打开独立预览。请允许本机弹出窗口，再点击 ↗ 重试。';
  const floating = pane => sessions.has(pane);
  function report(options) {
    if (options.onError) options.onError(blocked);
    else options.pane.ownerDocument.defaultView?.alert(blocked);
  }
  function closeWindow(win) {
    if (!win || win.closed) return;
    try {
      if (win.ipc?.postMessage) { win.ipc.postMessage('close'); return; }
    } catch {}
    try { win.close(); } catch {}
  }
  function syncStyle(s, doc) {
    const {source} = s;
    const theme=()=>{
      doc.documentElement.dataset.theme=source.documentElement.dataset.theme||'light';
      window.mossThemeCenter?.mirror(doc);
      window.MossWorkbench?.mirror(doc);
    };
    theme();
    s.pendingStyles = 0;
    // Only copy application styles, never scripts, settings or URL fragments.
    for (const node of source.querySelectorAll('style,link[rel="stylesheet"]')) {
      const copy = node.cloneNode(true);
      if (copy.localName === 'link') {
        // A viewer with no layout yet would silently clamp its scroll to 0.
        s.pendingStyles++;
        copy.onload = copy.onerror = () => { s.pendingStyles--; };
      }
      doc.head.append(copy);
    }
    const observer = new MutationObserver(theme);
    observer.observe(source.documentElement, {attributes:true, attributeFilter:['data-theme','data-moss-scene','data-moss-tone','data-moss-presentation']});
    const detach=window.mossLocale?.attach(doc);
    return {disconnect(){observer.disconnect();detach?.()}};
  }
  function preserveScroll(pane) {
    const states = [...pane.querySelectorAll('#fileView,[data-mt-field="fileView"],#mtReadContent,textarea,.remote-md pre')]
      .map(el => [el, el.scrollTop, el.scrollLeft]);
    return () => {
      for (const [el, top, left] of states) {
        if (pane.contains(el)) { el.scrollTop = top; el.scrollLeft = left; }
      }
    };
  }
  function dock(pane, close=true) {
    const s = sessions.get(pane);
    if (!s) return;
    sessions.delete(pane);
    clearTimeout(s.timer);
    clearInterval(s.watch);
    s.style?.disconnect();
    s.title?.disconnect();
    s.removeBackground?.();
    try {
      if (!s.mark) return;
      const restore = preserveScroll(pane);
      if (s.dialog) pane.close();
      pane.hidden = s.hidden;
      pane.inert = s.inert;
      // The workspace can reflow or park the entire host while the viewer
      // is away. Let its owner place the pane again if the slot has gone.
      if (s.mark.parentNode) s.mark.replaceWith(pane);
      else { pane.remove(); s.source.adoptNode(pane); }
      s.options.onDock?.(pane);
      restore();
    } finally {
      if (close) closeWindow(s.win);
    }
  }
  function dockAll() {
    for (const pane of [...sessions.keys()]) dock(pane);
  }
  function mount(s, doc) {
    const {pane, name} = s.options;
    doc.body.className = 'mt-preview-child';
    s.removeBackground = window.mossTermAppearance?.attachPreview?.(doc);
    const title = pane.querySelector('#mtReadName,#fileTitle,[data-mt-field="fileTitle"]');
    const update = () => {
      const text = (typeof name === 'function' ? name() : name) || title?.textContent || '文件预览';
      doc.title = 'MossTerm · ' + String(text).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'').slice(0, 180);
    };
    update();
    if (title) {
      s.title = new MutationObserver(update);
      s.title.observe(title, {childList:true,subtree:true,characterData:true});
    }
    // WebView2 asks the child to return the viewer before it processes
    // Alt+F4. Browsers also fire pagehide on closing or navigating away.
    s.win.mtRecallPreview = () => {
      if (sessions.get(pane) === s) dock(pane, false);
    };
    s.win.addEventListener('pagehide', s.win.mtRecallPreview, {once:true});
    doc.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && !doc.querySelector(':popover-open') &&
          !e.target.closest?.('input,textarea,select,[contenteditable],dialog:not(#mtReadDialog)')) {
        e.preventDefault(); dock(pane);
      }
    });
    const restore = preserveScroll(pane);
    s.mark = s.source.createComment('MossTerm preview');
    pane.before(s.mark);
    s.hidden = pane.hidden;
    s.inert = pane.inert;
    s.dialog = pane.localName === 'dialog';
    if (s.dialog) pane.close();
    doc.body.append(pane);
    pane.hidden = false;
    pane.inert = false;
    if (s.dialog) pane.show();
    s.options.onFloat?.(pane);
    restore();
    s.win.focus();
    // An abrupt WebView or browser close may omit pagehide.
    s.watch = setInterval(() => {
      if (s.win.closed && sessions.get(pane) === s) dock(pane, false);
    }, 500);
  }
  function open(options) {
    const {pane} = options;
    options = {...bindings.get(pane)?.options, ...options};
    const active = sessions.get(pane);
    if (active) {
      if (!active.win.closed) { active.win.focus(); return true; }
      dock(pane, false);
    }
    if (options.valid && !options.valid()) return false;
    const source = pane.ownerDocument;
    const features = 'popup,width=940,height=760,resizable=yes';
    // Open synchronously with the initiating click. Do not
    // replace the original pane until the same-origin URL has loaded.
    let win;
    try { win = source.defaultView.open(path, '_blank', features); } catch {}
    if (!win || win.closed) { report(options); return false; }
    const s = {win, source, options};
    sessions.set(pane, s);
    let checks = 0;
    function ready() {
      if (sessions.get(pane) !== s) return;
      if (options.valid && !options.valid()) { dock(pane); return; }
      try {
        if (!win.closed && checks++ < 160) {
          if (win.location.href === location.origin + path && win.document.body) {
            if (!s.style) s.style = syncStyle(s, win.document);
            if (!s.pendingStyles) { mount(s, win.document); return; }
          }
          s.timer = setTimeout(ready, 30); return;
        }
      } catch {}
      dock(pane);
      report(options);
    }
    ready();
    return true;
  }
  function attach(options) {
    const {pane, handle} = options;
    bindings.get(pane)?.dispose();
    const doc = pane.ownerDocument;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'mt-preview-pop';
    button.title = '在独立窗口打开预览';
    button.setAttribute('aria-label',button.title);
    button.textContent = '↗';
    button.onclick = () => open({pane});
    const back = doc.createElement('button');
    back.type = 'button';
    back.className = 'mt-preview-dock';
    back.title = '收回预览 (Esc)';
    back.textContent = '收回预览';
    back.onclick = () => dock(pane);
    const actions = handle.querySelector('.file-actions-end');
    if (actions) actions.prepend(button, back);
    else if (handle.lastElementChild) handle.lastElementChild.before(button, back);
    else handle.append(button, back);
    function dispose() {
      if (bindings.get(pane)?.dispose !== dispose) return;
      bindings.delete(pane);
      button.onclick = back.onclick = null;
      button.remove(); back.remove();
      dock(pane);
    }
    bindings.set(pane, {options, dispose});
    return dispose;
  }

  // The one-file launch preview stays read-only and never becomes a workspace.
  document.addEventListener('DOMContentLoaded', () => {
    const pane = document.getElementById('mtReadDialog');
    if (!pane || !window.mossSettings) return;
    const home = document.getElementById('mtHome');
    const read = document.getElementById('mtRead');
    const hint = document.getElementById('mtReadHint');
    let previousHint;
    attach({
      pane, handle:pane.querySelector('.mt-dialog-heading'),
      valid:() => pane.open,
      onError(reason) {
        if (hint.textContent !== reason) previousHint = hint.textContent;
        hint.textContent = reason;
      },
      onFloat() {
        if (hint.textContent === blocked) hint.textContent = previousHint;
      },
      onDock() {
        if (!home.hidden && !pane.open) pane.showModal();
      }
    });
    read.addEventListener('click', e => {
      const active = sessions.get(pane);
      if (!active) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (active.win.closed) dock(pane, false);
      else active.win.focus();
    }, true);
  }, {once:true});
  window.addEventListener('pagehide', dockAll);
  return {open, attach, dock, dockAll, floating};
})();
