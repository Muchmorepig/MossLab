'use strict';

// Keep source labels in Chinese. Translate only UI text, never HTML, form
// values, terminal output, or the document a user is reading or editing.
window.mossLocale = (() => {
  const english = Object.assign(Object.create(null), window.mossLabEnglish, window.mossTermEnglish, {
    '界面语言 / Language':'Interface language',
    '放弃以下脚本中未保存的改动？':'Discard unsaved changes to these scripts?',
    '设置已保存。':'Settings saved.',
    '工作空间与布局':'Workspace and layout',
    '打开或切换到 Shell':'Open or focus Shell',
    '本机终端':'Local terminal',
    '打开 Shell':'Open Shell',
    '恢复终端':'Show terminal',
    '文稿目录':'Outline',
    '设计语言':'Design language','课题资料':'Project materials','搜索课题与操作':'Find records and actions',
    '当前配色':'Current palette','纸面':'Paper','侧栏':'Sidebar','选中':'Selection','强调':'Accent','正文':'Text',
    '辅助文字':'Secondary text','阅读与操作':'Reading and controls','衬线体 · 课题与问题':'Serif · Titles',
    '无衬线体 · 正文与操作':'Sans serif · Reading and controls','等宽体 · 路径与代码':'Monospace · Paths and code',
    '近期判断':'Recent decisions','复评证据':'Review evidence','对照成果':'Compare results',
    '保存复评后，在这里回看判断与依据。':'Your saved reviews and reasons will appear here.',
    '切换侧栏':'Toggle sidebar','专注模式':'Focus mode','研究桌面':'Research desk',
    '成果图册':'Results gallery','当前问题':'Current question','继续研究':'Continue research',
    '讨论问题':'Discuss','关键图表':'Key figure','研究进展':'Progress','全部历程':'All history',
    'Moss 的观察':'Moss observations','登记研究结果':'Register result',
    '把第一份结果放到桌面上':'Add your first result',
    '登记已有的图表或数据表，随时回看它对应的问题和版本。':'Register a figure or table to track its research question and versions.',
    '记录研究方向与计划':'Record a direction and plan','查看判断变化':'Review changes',
    '本次已暂缓提醒，仍可查看待确认的记录。':'Snoozed for this visit. The review queue is still available.',
    '新对话中明确的计划和决定，会先在这里等你核对。':'Plans and decisions from new discussions appear here for your review.',
    '当前研究计划':'Current plan','暂缓提醒':'Snooze','查看计划':'View plan','查看问题':'View question',
    '这项研究想回答什么问题？':'What question does this project address?',
    '从课题概况开始，记录研究方向、计划和已有数据。':'Record your research direction, plans and existing data in the project brief.'
  });
  const patterns = [
    [/^放弃 (.+) 中未保存的改动？$/, 'Discard unsaved changes to $1?'],
    [/^关闭 (.+) 将清空本次输出，前台程序可能停止。确定关闭？$/, 'Close $1? This clears its output and may stop the foreground program.'],
    [/^断开 (.+) 会清空本地输出，此会话将保留在服务器的 tmux 中。要结束会话，请返回 Codex 输入 \/exit。确定断开？$/, 'Disconnect $1? Local output will be cleared. The tmux session will stay on the server. To end it, enter /exit in Codex.'],
    [/^上移 (.+)$/, 'Move $1 up'], [/^下移 (.+)$/, 'Move $1 down'],
    [/^第 (\d+) 行$/, 'Line $1'], [/^第 (\d+)–(\d+) 行$/, 'Lines $1–$2'],
    [/^(.+) · 只读$/, '$1 · Read only'],
    [/^(.+) · 拖动分屏，双击聚焦$/, '$1 · Drag to split, double-click to focus'],
    [/^(.+) · 双击重命名 · 拖动或聚焦后 Alt\+Shift\+←\/→ 排序 · 拖至窗格边缘分屏$/, '$1 · Double-click to rename · Drag or press Alt+Shift+←/→ to reorder · Drag to an edge to split'],
    [/^当前为 (.+)，按 Esc 取消。$/, 'Currently $1. Press Esc to cancel.'],
    [/^关闭 (.+)$/, 'Close $1'], [/^重新连接 (.+)$/, 'Reconnect $1'],
    [/^从最近打开中移除 (.+)$/, 'Remove $1 from recent workspaces'],
    [/^(.+) · 双击专注阅读$/, '$1 · Double-click for focus mode'],
    [/^下载 (.+)$/, 'Download $1'], [/^预览 (.+)$/, 'Preview $1'],
    [/^第 (\d+) 页，共 (\d+) 页$/, 'Page $1 of $2'],
    [/^已保存 (\d+:\d+)$/, 'Saved $1'], [/^未保存 (\d+:\d+)$/, 'Unsaved $1']
  ];
  let language = 'zh-CN';
  function t(value) {
    if (language !== 'en' || !value || !/[\u3400-\u9fff]/.test(value)) return value;
    const key = value.trim();
    let result = english[key];
    if (!result && key.length < 512) {
      const shortcut = key.match(/^(.+?) (\([^)]+\))$/);
      if (shortcut && english[shortcut[1]]) result = english[shortcut[1]]+' '+shortcut[2];
      else for (const [re, replacement] of patterns) {
        if (re.test(key)) {result = key.replace(re, replacement); break;}
      }
    }
    return result ? value.replace(key, () => result) : value;
  }

  const protectedContent = [
    'script','style','svg','canvas','pre','code','[translate=no]','[dir=auto]','[contenteditable]',
    '.xterm','.term-history','.term-surface','#termRoot','#termPath','#termLabel','#termProgram',
    '.session-tab [role=tab]','.session-tab button:first-child','.mt-shortcut','.mt-layout-row [translate=no]','.remote-md','.remote-text','.remote-table','.file-grid',
    '.mt-reader-body','.mt-outline-list','.md-outline','.mt-script-view',
    '.mt-tab-target','.mt-drag-label','.mt-recent','#mtTabs','#mtPath','#mtSessionName',
    '#tree','#treeLocation','#fileTitle','#filePath','[data-mt-field=fileTitle]','[data-mt-field=filePath]',
    '#pathAbsolute','#pathRelative','#projectName','#projectList','#focusTitle','#focusText','#focusVersion','#overviewMeta','#projectAgenda',
    '#projectHistory','#projectDetails','#projectResources','#reviewPreview','#previousValue',
    '#chatMessages','#chatThreadList','#chatThreadTitle','#chatModelName','#chatDocList',
    '#sshProjectName','option:not([value])'
  ].join(',');
  const attributes = ['title','placeholder','aria-label','aria-description'];
  // Remember the exact original per node. Never reverse-translate English
  // supplied by the user, even if it happens to match a translated label.
  const originals = new WeakMap();
  function label(node, attr) {
    const value = attr ? node.getAttribute(attr) : node.data;
    const labels = originals.get(node), prev = labels?.[attr];
    const source = prev && prev.result === value ? prev.source : value;
    const result = t(source);
    if (result !== source) {
      if (!labels) originals.set(node, Object.create(null));
      originals.get(node)[attr] = {source,result};
    } else if (prev) delete labels[attr];
    if (result === value) return;
    if (attr) node.setAttribute(attr, result);
    else node.data = result;
  }
  function visit(node) {
    if (node.nodeType === 3) return label(node, '');
    if (node.nodeType !== 1 || node.matches(protectedContent)) return;
    for (const attr of attributes) if (node.hasAttribute(attr)) label(node, attr);
    if (node.localName === 'textarea') return;
    for (const child of node.childNodes) visit(child);
  }
  function update(records) {
    for (const r of records) {
      const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (!el?.isConnected || el.closest(protectedContent) || el.localName==='textarea' && !r.attributeName) continue;
      if (r.type === 'childList') {
        for (const node of r.addedNodes) if (node.parentNode === el) visit(node);
      } else label(r.target, r.attributeName || '');
    }
  }
  const windows = new Map();
  function render(doc, observer) {
    observer.disconnect();
    doc.documentElement.lang = language;
    visit(doc.body);
    if (language === 'en') observer.observe(doc.body, {
      subtree:true, childList:true, characterData:true, attributes:true, attributeFilter:attributes
    });
  }
  function attach(doc) {
    const observer = new MutationObserver(update);
    windows.set(doc, observer);
    doc.documentElement.lang = language;
    if (language === 'en') render(doc, observer);
    return () => {observer.disconnect(); windows.delete(doc);};
  }
  function apply(next) {
    const changed = language !== next;
    language = next === 'en' ? 'en' : 'zh-CN';
    for (const [doc, observer] of windows) {
      for (const id of ['mtLanguage','appLanguage']) {
        const select = doc.getElementById(id);
        if (select) select.value = language;
      }
      if (changed) render(doc, observer);
    }
  }
  attach(document);
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('mosslab-ui-language') : null;
  if (channel) channel.onmessage = ({data}) => {
    if (data === 'zh-CN' || data === 'en') apply(data);
  };
  const home = document.getElementById('mtLanguage');
  home.onchange = async () => {
    home.disabled = true;
    try {await window.mossSettings.syncLanguage(home.value);}
    catch (err) {
      home.value = language;
      document.getElementById('mtAppearanceNotice').textContent = err.message;
    } finally {home.disabled = false;}
  };
  return {attach, apply, t, set(next){apply(next); channel?.postMessage(language);}};
})();
