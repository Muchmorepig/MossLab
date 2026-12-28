'use strict';

// Capture the native launch capability before terminal.js clears it. Nothing
// selected here is persisted in the browser or sent through the terminal.
window.contextShare=(()=>{
  const token=window.mossTerminalKey||new URLSearchParams(location.hash.slice(1)).get('terminal')||window.mossContextCompat;
  delete window.mossContextCompat;
  const headers={'Content-Type':'application/json'};
  if(token)headers['X-MossLab-SSH']=token;
  const dialog=document.createElement('dialog');
  dialog.id='contextShare';
  dialog.setAttribute('aria-labelledby','csTitle');
  dialog.innerHTML=`
    <div class="cs-top">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="m7 8 2.5 2.5L7 13m5 0h4M9 20h6m-3-3v3"/></svg>
      <div><h2 id="csTitle">共享给 Codex CLI</h2><div id="csName"></div></div>
      <button id="csRefresh" title="重新读取本机内容和服务器状态，重置勾选">刷新</button>
      <button id="csClose" aria-label="关闭共享窗口" title="关闭 (Esc)">×</button>
    </div>
    <div id="csScroll">
      <div id="csServer">
        <div class="cs-line"><strong>SSH 目标</strong><span id="csRemote" role="status"></span></div>
        <bdi id="csTarget"></bdi>
        <small id="csPath"></small>
        <small id="csWarning"></small>
      </div>
      <div id="csSelect">
        <div class="cs-line"><h3>课题资料</h3><small>仅限本机已保存的版本</small></div>
        <div id="csList">
          <div id="csProjectRows"></div>
          <div class="cs-line"><h3>个人记忆</h3><button id="csPersonal">打开个人空间</button></div>
          <small>在个人空间添加记忆，启用并设为「可手动引用」后，在此逐条勾选。</small>
          <div id="csMemoryRows"></div>
        </div>
        <small id="csSkipped"></small>
      </div>
      <div id="csReview" hidden>
        <div class="cs-line"><h3>将要发送的全文</h3><small id="csSize"></small></div>
        <pre id="csContent" tabindex="0" aria-label="共享内容预览"></pre>
        <p id="csReplace"></p>
        <p>请确认信任这台服务器和课题目录。MossLab 会在课题的 AGENTS.md 中加入读取指引，将正文以明文保存在远端用户的私有主目录中。Codex 可能把内容发送给模型。</p>
        <small>修改本机资料后需重新发布。请在课题根目录新启动 Codex，已有会话不会自动更新。</small>
      </div>
      <div id="csRemove" hidden>
        <h3>撤回当前课题的共享？</h3>
        <p>将移除这台服务器上的共享副本和 MossLab 的读取指引。本机资料和已经读取过内容的会话不会删除。</p>
      </div>
    </div>
    <div id="csStatus" role="status"></div>
    <div class="cs-footer">
      <button id="csLink" hidden>关联服务器目录</button>
      <button id="csRevoke" hidden>撤回共享</button>
      <small id="csCount"></small>
      <button id="csBack" hidden>返回选择</button>
      <button id="csPreview" class="primary" disabled>本机预览</button>
      <button id="csPublish" class="primary" hidden>确认发布</button>
      <button id="csConfirmRevoke" hidden>确认撤回</button>
    </div>`;
  document.body.append(dialog);
  const el=id=>document.getElementById('cs'+id);
  const selected=()=>Array.from(el('List').querySelectorAll('input:checked'),input=>input.dataset.key);
  let target, remote, preview, mode, busy, sequence=0;
  function valid(){
    const p=currentProject();
    return dialog.open && target && !$('desk')?.hidden && p?.id===target.project &&
      p.host===target.host && p.root===target.root;
  }
  function status(text='',error=false){
    el('Status').textContent=text;
    el('Status').classList.toggle('cs-error',error);
  }
  async function request(action,fields={}){
    const res=await fetch('/api/remote/context',{method:'POST',headers,cache:'no-store',
      body:JSON.stringify({...target,action,...fields})});
    const body=await res.json();
    if(!res.ok||body.error)throw Error(body.error||'无法完成本次操作。');
    return body;
  }
  function controls(){
    const picking=mode==='select', writing=busy==='write', count=selected().length;
    el('Select').hidden=!picking;
    el('Review').hidden=mode!=='review';
    el('Remove').hidden=mode!=='remove';
    el('Back').hidden=picking||!mode;
    el('Publish').hidden=mode!=='review';
    el('ConfirmRevoke').hidden=mode!=='remove';
    el('Preview').hidden=!picking;
    el('Revoke').hidden=!picking||!remote?.active;
    el('Count').textContent=picking?'已选 '+count+' 项':'';
    el('Preview').disabled=!!busy||!count;
    el('Refresh').disabled=writing||busy==='read';
    el('Close').disabled=writing;
    el('Publish').disabled=!!busy||!preview||!remote;
    el('ConfirmRevoke').disabled=!!busy||!remote?.active;
    el('Back').disabled=writing;
    el('Revoke').disabled=!!busy;
  }
  function showRemote(data){
    if(!data?.version||typeof data.active!=='boolean')throw Error('服务器状态异常，请刷新后重试。');
    remote=data;
    const time=data.updated?new Date(data.updated).toLocaleString('zh-CN',{hour12:false}):'';
    el('Remote').textContent=data.active?'已共享'+(time?' · '+time:''):'未共享';
    el('Remote').classList.toggle('cs-live',data.active);
    el('Warning').textContent=data.warning||'';
    el('Path').textContent=data.active?data.path:'';
  }
  function rows({items,skipped}){
    const groups={project:'',global:'全局',scoped:'当前课题'};
    for(const {group,key,label,text} of items){
      if(!Object.hasOwn(groups,group))continue;
      const row=document.createElement('label'), input=document.createElement('input');
      input.type='checkbox';input.dataset.key=key;input.checked=group==='project';
      const detail=document.createElement('span');
      detail.append(textNode('strong',label));
      if(groups[group])detail.append(textNode('small',groups[group]));
      detail.append(textNode('span',text));
      row.append(input,detail);
      el(group==='project'?'ProjectRows':'MemoryRows').append(row);
    }
    if(!el('ProjectRows').childElementCount)el('ProjectRows').append(textNode('small','暂无可共享的课题内容。'));
    if(!el('MemoryRows').childElementCount)el('MemoryRows').append(textNode('small','暂无可选记忆。'));
    el('Skipped').textContent=skipped?'已略过 '+skipped+' 项可能敏感或过长的内容。':'';
  }
  function reset(){
    sequence++;
    mode='select';busy=preview=null;
    el('Content').textContent='';
    el('Scroll').scrollTop=0;
    status();controls();
  }
  function clear(){
    reset();remote=null;
    for(const id of ['ProjectRows','MemoryRows','Skipped','Warning','Path','Remote'])el(id).replaceChildren();
    el('Remote').classList.remove('cs-live');
  }
  async function refresh(){
    if(!valid()||busy==='write')return;
    clear();busy='read';controls();
    const seq=sequence;
    el('Remote').textContent='正在检查…';
    // Revocation stays available even if the local memory store is unreadable.
    const [local,server]=await Promise.allSettled([request('list'),request('status')]);
    if(seq!==sequence||!valid())return;
    const errors=[];
    if(local.status==='fulfilled')rows(local.value);
    else errors.push(local.reason.message);
    try{
      if(server.status==='rejected')throw server.reason;
      showRemote(server.value);
    }catch(err){
      el('Remote').textContent='状态未知';
      errors.push(err.message);
    }
    if(errors.length)status(errors.join(' ')+' 请刷新后重试。',true);
    busy=null;controls();
  }
  async function review(){
    if(!valid()||busy||mode!=='select')return;
    const keys=selected();
    if(!keys.length)return;
    const seq=++sequence;
    busy='preview';controls();
    try{
      const {content}=await request('preview',{keys});
      if(seq!==sequence||!valid())return;
      if(!content)throw Error('没有可供发布的内容。');
      preview={keys,content};
      el('Content').textContent=content;
      el('Size').textContent=keys.length+' 项 · '+(new TextEncoder().encode(content).length/1024).toFixed(1)+' KiB';
      el('Replace').textContent=remote?.active?'本次发布会替换此目录现有的共享副本，包括其他设备发布的内容。':'';
      el('Publish').textContent=remote?.active?'确认覆盖':'确认发布';
      mode='review';busy=null;controls();
      if(remote)status();
      el('Content').focus({preventScroll:true});
      el('Scroll').scrollTop=el('Content').scrollTop=0;
    }catch(err){
      if(seq===sequence&&valid()){busy=null;status(err.message,true);controls()}
    }
  }
  async function write(action){
    const publishing=action==='publish';
    if(!valid()||busy||!remote||(publishing?mode!=='review'||!preview:mode!=='remove'||!remote.active))return;
    const seq=++sequence;
    busy='write';controls();status(publishing?'正在发布…':'正在撤回…');
    try{
      const result=await request(action,{expected:remote.version,...(publishing?preview:{})});
      if(seq!==sequence||!valid())return;
      showRemote(result);
      reset();
      status(publishing?'已发布。请在课题根目录新启动 Codex。':'已撤回。已读取内容的旧会话仍可能保留副本。');
      el('Close').focus();
    }catch(err){
      if(seq!==sequence||!valid())return;
      remote=null;reset();
      el('Remote').classList.remove('cs-live');
      el('Remote').textContent='状态待核对';
      el('Path').textContent=el('Warning').textContent='';
      status(err.message+' 请先刷新，核对远端状态后再操作。',true);
      el('Refresh').focus();
    }
  }
  function open(){
    if(dialog.open)return;
    const p=currentProject();
    if(!p)return;
    target={project:p.id,host:p.host,root:p.root};
    el('Name').textContent=p.name;
    const enabled=!!token;
    const bound=!!(p.host&&p.root);
    el('Target').textContent=bound?p.host+' · '+p.root:'';
    el('Server').hidden=el('Refresh').hidden=!(enabled&&bound);
    el('Link').hidden=!enabled||bound;
    dialog.showModal();
    if(enabled&&bound)refresh();
    else{
      clear();mode=null;controls();
      status(enabled?'请先为当前课题关联 Linux 服务器目录。':'请从桌面版或 SSH 专用地址打开。');
    }
  }
  dialog.oncancel=e=>{if(busy==='write')e.preventDefault()};
  dialog.onclose=()=>{
    if(dialog.open)return;
    clear();target=null;
    el('Target').textContent=el('Name').textContent='';
  };
  el('List').onchange=()=>{
    if(mode!=='select'||busy==='read'||busy==='write')return;
    sequence++;busy=preview=null;
    if(remote)status();
    controls();
  };
  el('Back').onclick=()=>{reset();(el('Preview').disabled?el('Refresh'):el('Preview')).focus()};
  el('Preview').onclick=review;
  el('Publish').onclick=()=>write('publish');
  el('Revoke').onclick=()=>{
    if(!valid()||busy||!remote?.active)return;
    mode='remove';status();controls();el('Back').focus();
  };
  el('ConfirmRevoke').onclick=()=>write('revoke');
  el('Refresh').onclick=refresh;
  el('Close').onclick=()=>dialog.close();
  el('Link').onclick=()=>{dialog.close();$('linkDirectory')?.click()};
  el('Personal').onclick=()=>{
    if(!valid())return;
    const id=target.project;
    dialog.close();window.personalSpace?.open(id);
  };
  window.addEventListener('mosslab:codex-project',()=>{if(dialog.open&&!valid())dialog.close()});
  document.addEventListener('personal-context-changed',()=>{if(valid()&&mode)refresh()});
  return {open};
})();
