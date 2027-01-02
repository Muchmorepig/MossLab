'use strict';

// Load only on demand. Keep the SSH binding fixed for the life of this settings page.
// A late answer from the last project (or its scan) may never update a new one.
window.openMobileSettings = ({id, name, host, root}, key, loadFile) => {
  const dialog = $('mobileDialog');
  const persistent = $('mobilePersistent'), wechat = $('mobileWechat');
  const receipts = $('mobileReceipts');
  const shellHook=$('mobileShellHook');
  let savedReceipts=false, savedHook=true;
  const native = $('mobileNative'), tasks = $('mobileTasks');
  const scan = $('mobilePair'), verify = $('mobileVerify'), code = $('mobileCode');
  const note = $('mobileNote'), error = $('mobileError'), status = $('mobileStatus');
  const diagnostics = $('mobileDiagnostics'), repair = $('mobileRepair');
  let prefs, server, active, nonce, timer, changed=false, saving=false;
  // Forwarding and task routing belong to the remote project binding.
  let savedNative = false, savedTasks = false;
  const needsUpdate = () => !server?.nativeAvailable || server.quickReplies !== true ||
    server.pacedDelivery !== true || server.queuedDelivery !== true || server.fastDelivery === false || server.workspaceRouting === false;

  function render() {
    const busy = !!active || !!nonce, locked = busy || !prefs;
    const bound = server?.bound && !server.expired;
    changed = prefs && (persistent.checked !== prefs.persistent || wechat.checked !== prefs.wechat ||
      (wechat.checked && (shellHook.checked!==savedHook || native.checked !== savedNative || tasks.checked !== savedTasks || receipts.checked !== savedReceipts)));
    persistent.disabled = locked || (!persistent.checked && !server?.tmux);
    wechat.disabled = locked || (!wechat.checked && !(persistent.checked && bound && server.tmux));
    $('mobileShellHookRow').hidden=!wechat.checked;
    shellHook.disabled=locked||!wechat.checked;
    $('mobileNativeRow').hidden = $('mobileTasksRow').hidden = !wechat.checked;
    $('mobileReceiptRow').hidden = !wechat.checked || !tasks.checked;
    receipts.disabled = locked || !wechat.checked || !bound || !tasks.checked;
    $('mobileTaskHint').hidden = !wechat.checked || !tasks.checked;
    native.disabled = tasks.disabled = locked || !wechat.checked || !bound || !server.tmux;
    $('mobileSave').disabled = locked || !changed ||
      (wechat.checked && (!persistent.checked || !bound || !server.tmux));
    $('mobileRefresh').disabled = busy;
    $('mobileBind').hidden = !server || !!bound || !!nonce;
    $('mobileUnbind').hidden = !server?.bound || !!nonce;
    $('mobileBind').disabled = $('mobileUnbind').disabled = busy;
    diagnostics.hidden = !bound || !!nonce;
    repair.disabled = !bound || busy;
    $('mobileQuick').hidden = !bound || server.quickReplies !== true || !server.pending.length;
    $('mobileSetup').hidden = !wechat.checked;
    $('mobileAccount').textContent = !server ? '可刷新状态，检查远端环境。'
      : server.expired ? '登录已失效，请重新绑定。'
      : !bound ? '使用专用 ClawBot。请勿复用正在运行的 OpenClaw 机器人。'
      : !server.contact ? '已绑定。请私聊 ClawBot 发送「待审批」。'
      : server.starting ? '后台已启动，正在等待微信响应。'
      : !server.online ? '已绑定，微信服务离线。审批将交回 Codex。'
      : '已建立私聊，同一服务器账号共用绑定。';
    if (!busy) {
      note.textContent = !changed && bound && server.workspaceRouting === false
        ? '新工作空间需更新微信审批组件，更新前由电脑终端审批。请在没有待审批项时点击「修复微信连接」，无需重新绑定。'
        : !changed && bound && server.fastDelivery === false
        ? '自动切换审批尚未就绪。处理完待办后点「修复微信连接」更新，无需重新绑定。'
        : !changed && bound && needsUpdate()
        ? '处理完待审批请求后，点「修复微信连接」。无需改开关或重新保存。'
        : !changed ? '开关按课题保存。绑定和解绑立即生效。'
        : prefs.wechat && !wechat.checked ? '保存后将撤销本课题的微信待审批请求。'
        : !persistent.checked ? '已有 tmux 会话会继续运行，需手动退出。'
        : wechat.checked && needsUpdate() ? '保存时会自动更新微信服务，保留已有绑定。'
        : tasks.checked && !savedTasks ? '保存后请等当前工作结束退出 Codex，再输入 codex resume 继续对话。'
        : '保存后对新建的 Shell 生效。';
    }
  }

  function post(action, data, options) {
    return fetch('/api/remote/mobile', {
      method:'POST', redirect:'error', cache:'no-store', ...options,
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key},
      body:JSON.stringify({project:id,host,root,action,...data})
    });
  }
  function cancelScan(revoke = true) {
    clearTimeout(timer);
    if (nonce && revoke) post('cancel',{nonce},{keepalive:true}).catch(()=>{});
    nonce = null;
    scan.hidden = verify.hidden = true;
    code.value = '';
    $('mobileQR').width = 0;
    $('mobileScan').textContent = '';
  }

  // Serialize all operations including long polls. Closing the dialog also
  // discards the QR, one-time code and nonce instead of persisting them.
  async function run(message, operation) {
    if (active || dialog.hidden) return;
    const request = active = new AbortController();
    const { signal } = request;
    error.textContent = '';
    note.textContent = message;
    render();
    async function api(action, data = {}) {
      const response = await post(action, data, {signal});
      const result = await response.json();
      if (signal.aborted || dialog.hidden) throw Error();
      if (!response.ok || result.error) throw Error(result.error || '操作失败，请重试。');
      return result;
    }
    try {
      const success = await operation(api, signal);
      if (!signal.aborted && !dialog.hidden) {
        active = null;
        render();
        if (success) note.textContent = success;
      }
    } catch (err) {
      if (signal.aborted || dialog.hidden) return;
      active = null;
      cancelScan();
      render();
      error.textContent = err instanceof TypeError || err instanceof SyntaxError
        ? '连接中断。请刷新状态后重试。' : err.message || '无法完成设置，请重试。';
    }
  }

  function records(node, rows, empty) {
    const list = node.querySelector('ul');
    list.replaceChildren();
    for (const row of rows) {
      const item = document.createElement('li');
      const label = document.createElement('small');
      label.textContent = [Number.isInteger(row.lane)?("Codex "+(row.lane+1)):"", row.code || row.id, row.decision, row.delivery, row.time].filter(Boolean).join(' · ');
      const command = document.createElement('code');
      command.textContent = row.command;
      item.append(label, command);
      list.append(item);
    }
    if (!rows.length) list.textContent = empty;
  }

  function showDiagnostics(info) {
    const list = diagnostics.querySelector('dl');
    list.replaceChildren();
    for (const [field,label] of [['listener','后台服务'],['poll','微信连接'],['inbound','收到私聊'],
                                 ['outbound','发送回复'],['session','Codex 会话'],['hook','Codex 审批'],
                                 ['delivery','近期审批'],['tasks','微信任务']]) {
      const value = info?.[field];
      if (typeof value!=='string' || !value.trim()) continue;
      const title = document.createElement('dt'), detail = document.createElement('dd');
      title.textContent = label;
      detail.textContent = value;
      list.append(title, detail);
    }
    const hint = list.childElementCount
      ? '「已提交」仅表示微信接口接受了请求，手机是否收到请在微信中确认。'
      : '当前服务未提供诊断信息。';
    const upgrade = needsUpdate()
      ? (server.queuedDelivery === undefined || !server.nativeAvailable ? '当前为旧版服务。' : '') +
        '连续审批服务需更新。处理完待办后点「修复微信连接」，保留绑定和课题设置。'
      : '';
    const sessionHint = server.enabled
      ? '接回旧会话不会加载新钩子。等工作结束后输入 /exit，在新的持久 Shell 中执行 codex resume 并用 /hooks 核对。'
      : '';
    $('mobileDiagnosticsHint').textContent = upgrade + sessionHint + hint;
  }

  async function refresh(api, reload = false) {
    if (reload || !prefs) {
      prefs = await api('prefs');
      persistent.checked = prefs.persistent;
      wechat.checked = prefs.wechat;
      shellHook.checked = savedHook = prefs.shellHook!==false;
      native.checked = savedNative = false;
      tasks.checked = savedTasks = false;
      receipts.checked = savedReceipts = false;
    }
    server = null;
    status.textContent = '正在检查服务器…';
    status.classList.remove('available');
    diagnostics.hidden = true;
    $('mobileActivity').hidden = $('mobileHistory').hidden = true;
    try {
      server = await api('status');
    } catch (err) {
      if (!dialog.hidden && active) status.textContent = '无法检查服务器';
      throw err;
    }
    // Another project or device can revoke a shared binding. Never silently
    // authorize a new account with the previous account's local preference.
    if (!server.bound || server.expired || (prefs.wechat && server.enabled === false)) {
      wechat.checked = prefs.wechat = false;
      native.checked = savedNative = false;
      tasks.checked = savedTasks = false;
      receipts.checked = savedReceipts = false;
    } else {
      // A manual status refresh must preserve each unsaved switch independently.
      const editedNative = native.checked !== savedNative, editedTasks = tasks.checked !== savedTasks;
      const enabled = prefs.wechat && server.enabled === true;
      savedNative = enabled && server.native === true;
      savedTasks = enabled && server.tasks === true;
      const editedReceipts=receipts.checked!==savedReceipts;
      savedReceipts=savedTasks && server.notifications===true;
      if(!editedReceipts || !savedTasks && !editedTasks)receipts.checked=savedReceipts;
      if (!editedNative) native.checked = wechat.checked && savedNative;
      if (!editedTasks) tasks.checked = wechat.checked && savedTasks;
    }
    status.textContent = (server.tmux ? 'tmux 可用' : '未找到 tmux') + ' · ' +
      (server.expired ? '微信已过期' : !server.bound ? '微信未绑定' : server.online ? '微信在线' : server.starting ? '正在连接微信' : '微信离线');
    const upgrade=server.bound && !server.expired && needsUpdate();
    if (upgrade) status.textContent += ' · 请点「修复微信连接」';
    status.classList.toggle('available', server.tmux && (!server.bound || (server.online && !upgrade)));
    if (server.bound && !server.expired) showDiagnostics(server.diagnostics);
    records($('mobilePending'), server.pending, '');
    records($('mobileHistory'), server.history, '暂无审批记录');
    $('mobilePending').hidden = !server.pending.length;
    $('mobileHistory').hidden = !server.history.length;
    $('mobileActivity').hidden = false;
  }

  function drawQR(url) {
    // Encode locally. Never fetch the login link or pass it to an image service.
    const qr = window.qrcode(0,'M');
    qr.addData(url);
    qr.make();
    const canvas = $('mobileQR'), count = qr.getModuleCount(), unit = 8;
    canvas.height = canvas.width = (count+8)*unit;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle = '#000';
    for (let r=0; r<count; r++) for (let c=0; c<count; c++) {
      if (qr.isDark(r,c)) ctx.fillRect((c+4)*unit,(r+4)*unit,unit,unit);
    }
  }
  function poll(digits) {
    run('等待微信确认…', async api => {
      const response = api('poll', digits ? {nonce, verify_code:digits} : {nonce});
      digits = '';
      const result = await response;
      if (result.status==='confirmed') {
        cancelScan(false);
        await refresh(api);
        return '扫码已确认。请给 ClawBot 发「待审批」，再开启本课题的微信审批并保存。';
      }
      if (result.status==='need_verifycode') {
        $('mobileScan').textContent = '请完成微信验证';
        verify.hidden = false;
        code.focus();
        return '请输入微信显示的数字验证码。';
      }
      if (!['wait','scaned'].includes(result.status)) {
        throw Error(result.status==='expired' ? '二维码已过期，请重新扫码。' : '未能确认登录，请重新扫码。');
      }
      if (result.status!=='wait') $('mobileScan').textContent = '已扫码，请在微信确认登录';
      timer = setTimeout(poll, 1600);
    });
  }

  $('mobileBind').onclick = () => run('正在生成专用登录二维码…', async (api,signal) => {
    if (!window.qrcode) await loadFile('/qrcode.js');
    if (signal.aborted || dialog.hidden) return;
    const result = await api('begin');
    if (!result.url || !result.nonce) throw Error('无法取得登录二维码，请重试。');
    drawQR(result.url);
    nonce = result.nonce;
    $('mobileScan').textContent = '请用微信扫码';
    scan.hidden = false;
    scan.scrollIntoView({block:'center'});
    timer = setTimeout(poll, 1200);
    return '请在微信确认登录。';
  });
  verify.onsubmit = event => {
    event.preventDefault();
    const digits = code.value;
    code.value = '';
    if (!nonce || !/^[0-9]{1,12}$/.test(digits)) return;
    verify.hidden = true;
    poll(digits);
  };
  $('mobileStop').onclick = () => {
    active?.abort();
    active = null;
    cancelScan();
    render();
    $('mobileBind').focus();
  };
  $('mobileUnbind').onclick = () => {
    if (!confirm('解除绑定会停止此服务器账号下所有课题的微信审批和微信任务接收。确定解绑？')) return;
    run('正在解除绑定…', async api => {
      await api('unbind');
      await refresh(api, true);
      return '已解除服务器账号的微信绑定。';
    });
  };
  $('mobileRefresh').onclick = () => run('刷新中…', api=>refresh(api));
  repair.onclick = () => run('正在更新并重启微信服务，请稍候，可能需要几十秒。', async api => {
    const result = await api('repair');
    if (result.ok !== true) throw Error('未能确认服务更新，请刷新状态后重试。');
    await refresh(api);
    if (!server.bound || server.expired) throw Error('微信绑定已变更，请刷新状态。');
    if (needsUpdate()) throw Error('尚未确认连续审批服务已生效。请稍后刷新状态，若仍未就绪，请再次点「修复微信连接」。');
    return server.contact ? '已确认连续审批服务运行中，无需重新绑定。'
      : '已确认连续审批服务运行中。请重新私聊 ClawBot 发送「待审批」。';
  });
  const save = () => run(wechat.checked && needsUpdate()
    ? '正在更新微信服务并保存，可能需要几十秒…' : '正在保存…', async api => {
    const requested = wechat.checked && native.checked, receiveTasks = wechat.checked && tasks.checked;
    const enablingTasks = receiveTasks && !savedTasks, notify=receiveTasks && receipts.checked;
    prefs = await api('save',{persistent:persistent.checked,wechat:wechat.checked,shellHook:shellHook.checked,native:requested,tasks:receiveTasks,notifications:notify});
    persistent.checked = prefs.persistent;
    wechat.checked = prefs.wechat;
    savedHook = shellHook.checked;
    native.checked = savedNative = requested;
    tasks.checked = savedTasks = receiveTasks;
    receipts.checked = savedReceipts = notify;
    await refresh(api);
    if (prefs.wechat && needsUpdate()) throw Error('设置已保存，连续审批服务尚未就绪。请点「修复微信连接」。');
    if (requested !== savedNative) throw Error('服务器未确认转发范围，请刷新状态或修复微信连接。');
    if (receiveTasks !== savedTasks) throw Error('服务器未确认微信任务设置，请刷新状态或修复微信连接。');
    if (notify !== savedReceipts) throw Error('服务器未确认任务通知设置，请刷新或修复微信连接。');
    if (prefs.wechat && !savedHook) return '已保存。手动输入的 codex 命令保持原样。';
    if (enablingTasks) return '已保存。等工作结束再退出旧主会话。在新的主会话中执行 codex resume 继续对话，用 /hooks 核对钩子。';
    if (prefs.wechat) return '已保存。在新建的持久 Shell 中启动 Codex，用 /hooks 核对并信任钩子。';
    return prefs.persistent ? '已保存。新建的 Shell 将使用 tmux。' : '已保存。已有 tmux 会话需手动退出。';
  });
  $('mobileSave').onclick = async () => {
    saving=true;
    try{await save()}finally{saving=false}
  };
  persistent.onchange = () => {
    if (!persistent.checked) wechat.checked = native.checked = tasks.checked = receipts.checked = false;
    render();
  };
  wechat.onchange = () => {
    if (!wechat.checked) native.checked = tasks.checked = receipts.checked = false;
    $('mobileSetup').open = wechat.checked && !prefs.wechat;
    render();
  };
  tasks.onchange=()=>{if(!tasks.checked)receipts.checked=false;render()};
  shellHook.onchange = native.onchange = receipts.onchange = render;
  function canLeave(){
    if(saving)return false;
    const message='微信审批设置尚未保存，要放弃修改吗？';
    return !changed || dialog.ownerDocument.defaultView.confirm(window.mossLocale?.t(message)??message);
  }
  function dispose(){
    window.removeEventListener('pagehide',dispose);
    active?.abort();
    active=null;
    cancelScan();
    diagnostics.hidden=true;
    diagnostics.querySelector('dl').replaceChildren();
    $('mobilePending').querySelector('ul').replaceChildren();
    $('mobileHistory').querySelector('ul').replaceChildren();
  }
  window.addEventListener('pagehide',dispose,{once:true});

  $('mobileProject').querySelector('strong').textContent = name+' · '+host;
  $('mobileProject').querySelector('small').textContent = root;
  persistent.checked = wechat.checked = native.checked = tasks.checked = receipts.checked = false;
  $('mobileActivity').hidden = $('mobileSetup').hidden = $('mobileHistory').hidden = true;
  diagnostics.querySelector('details').open = $('mobileSetup').open = $('mobileHistory').open = false;
  status.textContent = '读取课题设置…';
  window.mossSettings.openMobile({dispose,canLeave});
  run('正在检查服务器…', api=>refresh(api));
};
