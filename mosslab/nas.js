'use strict';

// Reuse the tree and file readers. The server resolves an opaque binding for
// each operation, so a file row cannot be replayed against a different share.
window.nasPanel = (() => {
  if (!window.remoteFiles.authorized) return;
  const request = window.remoteFiles.nasRequest;
  const sources = new Map();
  const dialog = $('nasDialog'), mode = $('nasMode'), root = $('nasRoot');
  const tree = $('tree'), path = $('treeLocation');
  let version = 0, mounted = null, windows = false;
  let drafts, previousMode;
  $('fileSource').hidden = false;

  function select(nas) {
    window.remoteFiles.closePreview();
    version++;
    const project = currentProject();
    if (project) sources.set(project.id,nas);
    $('useNas').setAttribute('aria-pressed',String(nas));
    $('useServer').setAttribute('aria-pressed',String(!nas));
    $('linkDirectory').hidden = nas;
    $('linkNas').hidden = $('unlinkNas').hidden = true;
    $('fileHelp').hidden = $('refreshTree').hidden = true;
    tree.replaceChildren();
    mounted = null;
  }
  function render(project, location, initial) {
    // Only called after checking the source version. A path or preview may
    // have been opened while the old binding was being disconnected.
    window.remoteFiles.closePreview();
    mounted = location;
    project.has_nas = !!mounted;
    $('linkNas').hidden = false;
    $('linkNas').textContent = mounted ? '更改 NAS' : '连接 NAS';
    $('unlinkNas').hidden = $('refreshTree').hidden = $('fileHelp').hidden = !mounted;
    tree.replaceChildren();
    if (!mounted) {
      path.textContent = '连接电脑可访问的共享文件夹，或选择服务器上已挂载的 NAS 目录。';
      return;
    }
    const source = {
      id:project.id, nas:mounted.binding, root:mounted.root,
      host:mounted.host ? 'NAS · '+mounted.host : 'NAS'
    };
    locationText(source,[]);
    const label = source.root.split(/[\\/]/).filter(Boolean).pop() || '/';
    const folder = folderNode(source,label,[],[],initial);
    tree.append(folder);
    folder.open = true;
  }
  async function open() {
    const project = currentProject();
    if (!project) return;
    select(true);
    const token = version;
    path.textContent = '正在读取 NAS 设置…';
    try {
      const data = await request({project:project.id,action:'status'});
      if (token!==version || project.id!==currentProject()?.id) return;
      windows = data.windows;
      render(project,data.location);
    } catch (err) {
      if (token!==version) return;
      path.textContent = err.message;
      $('refreshTree').hidden = false;
    }
  }
  $('useNas').onclick = open;
  $('useServer').onclick = () => renderTree();

  function changeMode() {
    if (previousMode) drafts[previousMode] = root.value;
    previousMode = mode.value;
    root.value = drafts[mode.value];
    const ssh = mode.value==='ssh';
    $('nasHostRow').hidden = $('nasHost').disabled = !ssh;
    $('nasHost').required = ssh;
    $('chooseNas').hidden = ssh || !window.ipc?.postMessage;
    $('nasRootLabel').textContent = ssh ? '服务器挂载路径' : '共享目录';
    root.placeholder = ssh || !windows ? '/mnt/nas/research' : '\\\\NAS\\research 或 Z:\\课题';
    $('nasHint').textContent = ssh
      ? '使用已配置密钥或 agent 的 SSH 主机，填写该主机上可读的绝对路径。远端需有 Python 3。'
      : windows
        ? '请先在 Windows 文件资源管理器中登录 NAS，再选择共享文件夹或填写映射盘路径。'
        : '请先在操作系统中挂载共享文件夹，再填写其绝对路径。';
    $('nasStatus').textContent = '';
  }
  mode.onchange = changeMode;
  $('linkNas').onclick = () => {
    const project = currentProject();
    const ssh = !!mounted?.host;
    $('nasHeading').textContent = mounted ? '更改 NAS' : '连接 NAS';
    $('nasProject').textContent = project.name;
    $('nasHost').value = mounted?.host || project.host || '';
    mode.value = ssh ? 'ssh' : 'share';
    previousMode = null;
    drafts = {share:'',ssh:''};
    drafts[mode.value] = mounted?.root || '';
    changeMode();
    dialog.showModal();
  };
  $('closeNas').onclick = () => dialog.close();
  dialog.oncancel = e => { if ($('nasBind').disabled) e.preventDefault(); };
  $('nasForm').onsubmit = async e => {
    e.preventDefault();
    const project = currentProject(), token = version;
    const change = {
      action:'connect', project:project.id, nas:mounted?.binding || null,
      mode:mode.value, root:root.value.trim(), host:mode.value==='ssh' ? $('nasHost').value.trim() : ''
    };
    const controls = [...e.target.elements].filter(el=>!el.disabled);
    controls.forEach(el=>el.disabled=true);
    const status = $('nasStatus');
    status.classList.remove('error');
    status.textContent = '正在验证并读取目录…';
    try {
      const data = await request(change);
      dialog.close();
      if (token===version && currentProject()?.id===project.id) render(project,data.location,data.page);
    } catch (err) {
      status.classList.add('error');
      status.textContent = err.message;
    } finally {
      controls.forEach(el=>el.disabled=false);
    }
  };
  $('unlinkNas').onclick = async () => {
    if (!mounted || !confirm('解除此课题与 NAS 目录的关联？所有原文件都会保留。')) return;
    const project = currentProject(), token = version;
    $('unlinkNas').disabled = true;
    try {
      await request({action:'disconnect',project:project.id,nas:mounted.binding});
      if (token===version && currentProject()?.id===project.id) render(project,null);
    } catch (err) {
      if (token===version) path.textContent = err.message;
    } finally {
      $('unlinkNas').disabled = false;
    }
  };
  return {
    show() {
      const p = currentProject();
      if (p && (sources.get(p.id) ?? (p.has_nas && !p.root))) open();
      else renderTree();
    },
    open, selected:()=>$('useNas').getAttribute('aria-pressed')==='true',
    markServer:()=>select(false)
  };
})();
