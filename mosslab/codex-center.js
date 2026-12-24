'use strict';

// Load before terminal.js consumes the one-time launch fragment. No session
// data, command lines, terminal text or SSH capability go into localStorage.
(() => {
  const key=window.mossTerminalKey || new URLSearchParams(location.hash.slice(1)).get('terminal');
  if(!key) return;
  const api=()=>window.projectTerminal.center;
  const dialog=document.createElement('dialog');
  dialog.id='codexCenter';
  dialog.setAttribute('aria-labelledby','centerHeading');
  dialog.innerHTML=`
    <div class="cc-top">
      <div class="cc-identity">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="15" height="14" rx="2"/><path d="m7 10 3 3-3 3m5 0h2M7 3h12a2 2 0 0 1 2 2v11"/></svg>
        <div><h2 id="centerHeading">Codex 会话中心</h2><div id="centerTarget"></div></div>
      </div>
      <button id="centerRefresh" title="刷新会话与占用信息">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6"/></svg>刷新
      </button>
      <button id="centerNew" class="primary">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg>新建 Codex
      </button>
      <button id="centerClose" aria-label="关闭会话中心" title="关闭 (Esc)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>
      </button>
    </div>
    <div id="centerScroll">
      <div class="cc-heading"><h3>当前会话</h3><span id="centerCount"></span></div>
      <div id="centerLive"></div>
      <form id="centerRename" hidden>
        <label for="centerName">标签名</label>
        <input id="centerName" maxlength="24" placeholder="例如 数据分析、绘图或报告" autocomplete="off">
        <button type="submit" class="primary">保存</button>
        <button type="button" id="centerCancel">取消</button>
        <small id="centerNameHint"></small>
      </form>
      <p id="centerStatus" role="status"></p>
      <div class="cc-heading cc-history">
        <h3>课题对话</h3>
        <button id="centerLocked" aria-pressed="false">仅看占用</button>
        <div class="cc-search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>
          <input id="centerFilter" type="search" placeholder="搜索标题、编号或进程" aria-label="搜索历史会话" autocomplete="off">
        </div>
      </div>
      <div id="centerReport"></div>
      <div id="centerHistory"></div>
    </div>
    <footer>
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.5"/></svg>
      并行会话共享课题文件，建议分别指定输出目录。创建分支会保留原对话记录。
    </footer>`;
  document.body.append(dialog);
  const live=$('centerLive'), historyList=$('centerHistory'), status=$('centerStatus');
  const rename=$('centerRename'), alias=$('centerName'), filter=$('centerFilter');
  const fresh=$('centerNew'), refresh=$('centerRefresh'), locked=$('centerLocked');
  let binding, scan, data, edit=null, onlyLocked=false, error='', saveError='', version=0;
  let saving=Promise.resolve();
  const valid=target=>target && target===binding && !$('desk').hidden &&
    currentProject()?.id===target.id && currentProject()?.host===target.host && currentProject()?.root===target.root;
  function node(tag,text,cls) {
    const item=document.createElement(tag);
    if(text!=null)item.textContent=text;
    if(cls)item.className=cls;
    return item;
  }
  async function request(target,fields,signal) {
    const {id:project,host,root}=target;
    const response=await fetch('/api/remote/codex-sessions',{method:'POST',signal,
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key},
      body:JSON.stringify({project,host,root,...fields})});
    const body=await response.json();
    if(!response.ok)throw Error(body.error||'读取会话失败。');
    return body;
  }
  // Queue label updates so an earlier save cannot overwrite a later rename.
  window.addEventListener('mosslab:codex-renamed',({detail})=>{
    const target=binding, seq=++version;
    if(!valid(target))return;
    saving=saving.then(()=>request(target,{action:'rename',...detail})).then(()=>{
      if(valid(target) && seq===version)saveError='';
    }).catch(()=>{
      if(valid(target))saveError='标签名只在本次打开时有效，未能保存到本机。';
    }).finally(()=>{if(dialog.open)render()});
  });
  window.addEventListener('mosslab:codex-project',({detail})=>{
    if(dialog.open)dialog.close();
    scan?.abort();
    data=scan=null;saveError='';
    const target=binding=detail, seq=++version;
    $('termCenterStart').hidden=$('termCenter').hidden=!target;
    if(!target)return;
    saving.then(()=>request(target,{action:'names'})).then(reply=>{
      if(valid(target)&&seq===version)api().setNames(reply.names);
    }).catch(()=>{}); // A fresh inspection also loads the names.
  });
  function freeLane(snapshot) {
    const lanes=new Set([...snapshot.items,...(data?.lanes||[])].map(x=>x.lane));
    return [0,1,2,3,4].find(l=>!lanes.has(l));
  }
  function reason(s) {
    if(s.blocked)return $('termProbeStatus').textContent || '暂时无法启动 Codex，请先检测。';
    if(s.full)return '终端标签已满。请先关闭一个不再使用的标签。';
    if(scan)return '正在检查服务器上的会话…';
    if(freeLane(s)==null)return '5 个位置均已使用。可接回已有会话，或在其中输入 /exit 结束。';
    return '';
  }
  function button(text,action,fn,why='',title='') {
    const b=node('button',text);
    b.type='button'; b.dataset.action=action;
    b.disabled=!!why;b.title=why||title||text;
    b.onclick=()=>{if(valid(binding))fn()};
    return b;
  }
  function go(lane,mode='codex',thread=null,intent='new') {
    const target=binding;
    if(!valid(target)||lane==null)return;
    dialog.close();
    api().launch(lane,mode,thread,intent).then(ok=>{
      if(!ok && valid(target) && !document.querySelector('dialog:modal'))open();
    });
  }
  function focus(lane) {
    dialog.close();api().activate(lane);
  }
  function attach(lane,s) {
    const item=s.items.find(x=>x.lane===lane);
    const why=s.blocked?'请检查 Codex 是否可用':s.full&&!item?'请先关闭一个标签':'';
    return button('接回','attach',()=>{
      if(item?.ended && !confirm('接回时会清空该标签的旧输出。继续？'))return;
      go(lane,'codex',null,'attach');
    },why,'重新连接仍在服务器上运行的 tmux 会话');
  }
  function when(seconds) {
    const d=new Date(seconds*1000);
    return seconds&&Number.isFinite(d.getTime())?d.toLocaleString('zh-CN',
      {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'';
  }
  function line(label,meta,state,tone='') {
    const row=node('article'), main=node('div',null,'cc-copy'), actions=node('div',null,'cc-actions');
    const title=node('strong',label), sub=node('small',meta);
    title.title=label;sub.title=meta;
    main.append(title,sub);
    row.append(node('span',state,'cc-state '+tone),main,actions);
    return {row,actions};
  }
  function startRename(lane) {
    edit=lane;rename.hidden=false;
    alias.value=api().name(lane);
    $('centerNameHint').textContent='仅修改本机的终端标签名，留空可恢复默认。';
    alias.focus();alias.select();
  }
  function endRename(){
    rename.hidden=true;edit=null;
  }
  rename.onsubmit=e=>{
    e.preventDefault();
    if(edit==null || !valid(binding))return;
    if(!api().rename(edit,alias.value)){
      $('centerNameHint').textContent='请使用不同的名称，避开默认的 Codex 和 Shell 编号。';
      alias.focus();return;
    }
    const lane=edit;
    endRename();render();
    live.querySelector('[data-lane="'+lane+'"] [data-action="rename"]')?.focus();
  };
  $('centerCancel').onclick=endRename;
  function renderLive(s) {
    const local=new Map(s.items.map(item=>[item.lane,item]));
    const panes=new Map((data?.lanes||[]).map(item=>[item.lane,item]));
    const lanes=[...new Set([...local.keys(),...panes.keys()])].sort();
    const content=document.createDocumentFragment();
    for(const lane of lanes){
      const item=local.get(lane), pane=panes.get(lane);
      const other=pane&&(!item||item.ended);
      const name=api().name(lane);
      const writer=data?.history.find(h=>h.locked && h.lane===lane);
      const meta=[lane===0?'主会话':'Codex '+(lane+1), pane||item?.persistent?'tmux':'普通连接',
        writer?.title || (pane?when(pane.created):''),item?.active?'当前标签':''].filter(Boolean);
      const state=other?(pane.attached?'其他窗口已连接':'后台保留'):item?.state||'正在连接';
      const {row,actions}=line(name,meta.join(' · '),state,item?.attention?'warn':item?.ended&&!other?'':'live');
      row.dataset.lane=lane;
      if(item?.active)row.classList.add('cc-current');
      if(other)actions.append(attach(lane,s));
      if(item)actions.append(button(item.ended?'查看输出':'切换','focus',()=>focus(lane)));
      actions.append(button('重命名','rename',()=>startRename(lane)));
      if(item)actions.append(button(item.ready&&item.persistent?'断开':'关闭','close',()=>{
        dialog.close();api().close(lane);
      }));
      content.append(row);
    }
    if(!lanes.length)content.append(node('p',scan?'正在查找可接回的会话…':'暂无打开的会话。可新建 Codex 或继续下方的课题对话。','cc-empty'));
    live.replaceChildren(content);
    $('centerCount').textContent='终端标签（含 Shell） '+s.total+' / '+s.max;
  }
  function renderHistory(s,why) {
    const query=filter.value.trim().toLowerCase(), rows=data?.history||[];
    const count=rows.filter(r=>r.locked).length;
    locked.textContent='仅看占用 · '+count;
    locked.setAttribute('aria-pressed',String(onlyLocked));
    const report=[];
    if(count)report.push('对话被占用时，可切回原会话或创建分支。关闭占用程序后可刷新。');
    if(data && !data.diagnostics && rows.length)report.push('服务器未提供完整锁信息，继续时由 Codex 检查。');
    if(data?.partial)report.push('仅显示部分结果，最多 60 条近期对话。');
    $('centerReport').textContent=report.join(' ');
    const content=document.createDocumentFragment();
    for(const h of rows){
      if(onlyLocked&&!h.locked)continue;
      if(query && ![h.title,h.owner,h.id,h.pid].join(' ').toLowerCase().includes(query))continue;
      const local=s.items.find(x=>x.lane===h.lane&&!x.ended);
      const pane=data.lanes.find(x=>x.lane===h.lane);
      const owner=h.locked?[h.owner||'未知进程',h.pid?'PID '+h.pid:''].filter(Boolean).join(' · '):'';
      const meta=[owner,when(h.updated),h.id.slice(-8)].filter(Boolean).join(' · ');
      const text=h.locked?'占用中':h.locked===false?'未见占用':'占用未知';
      const {row,actions}=line(h.title||'未命名对话',meta,text,h.locked?'warn':'');
      row.dataset.thread=h.id;row.dataset.locked=String(h.locked??'unknown');
      row.querySelector('small').title=meta+' · '+h.id;
      if(h.locked&&local)actions.append(button('切换','focus',()=>focus(local.lane)));
      else if(h.locked&&pane)actions.append(attach(pane.lane,s));
      else actions.append(button('继续','resume',()=>go(freeLane(api().snapshot()),'resume',h.id),
          h.locked?'该对话正在其他进程中打开':why,'在独立终端中继续这条对话'));
      actions.append(button('分支','fork',()=>go(freeLane(api().snapshot()),'fork',h.id),why,'从现有记录创建新对话，后续消息独立保存'));
      content.append(row);
    }
    if(!content.childElementCount)content.append(node('p',scan?'正在读取当前课题的历史记录…':
      error?'历史记录暂不可用。':query?'没有匹配的对话，请更换关键词。':
      onlyLocked?'未发现占用中的对话。':'当前课题暂无历史对话。','cc-empty'));
    historyList.replaceChildren(content);
  }
  function render() {
    if(!dialog.open||!valid(binding))return;
    const s=api().snapshot(), why=reason(s);
    fresh.disabled=!!why;fresh.title=why||'使用下一个空闲位置打开独立的 Codex';
    refresh.disabled=!!scan;
    $('centerScroll').setAttribute('aria-busy',String(!!scan));
    status.textContent=[error,saveError,why,data?.wechat?'微信新任务仅发送到主会话。':''].filter(Boolean).join(' ');
    status.classList.toggle('cc-error',!!(error||saveError));
    renderLive(s);
    renderHistory(s,why);
  }
  async function inspect() {
    scan?.abort();
    const target=binding, controller=scan=new AbortController(), seq=version;
    error='';
    api().check();
    render();
    try{
      await saving;
      const reply=await request(target,{action:'inspect'},controller.signal);
      if(!valid(target)||controller!==scan||!dialog.open)return;
      data=reply;
      if(seq===version)api().setNames(reply.names);
    }catch(e){
      if(scan===controller && valid(target)){
        data=null;
        error=e.message||'无法刷新会话，请稍后重试。';
      }
    }finally{
      if(scan===controller) {scan=null;render()}
    }
  }
  function open(){
    if(!valid(binding)||!api().snapshot().bound||document.querySelector('dialog:modal'))return;
    window.mossSettings?.closeMenu();
    $('centerTarget').textContent=currentProject().name+' · '+binding.host;
    $('centerTarget').title=binding.root;
    filter.value='';onlyLocked=false;data=null;endRename();
    dialog.showModal();
    $('centerScroll').scrollTop=0;
    inspect();filter.focus({preventScroll:true});
  }
  dialog.oncancel=e=>{if(edit!=null){e.preventDefault();endRename()}};
  dialog.onclose=()=>{
    if(dialog.open)return;
    scan?.abort();scan=data=null;
    live.replaceChildren();historyList.replaceChildren();
    filter.value=alias.value='';
  };
  $('centerClose').onclick=()=>dialog.close();
  refresh.onclick=inspect;
  fresh.onclick=()=>go(freeLane(api().snapshot()));
  locked.onclick=()=>{onlyLocked=!onlyLocked;render()};
  filter.oninput=render;
  $('termCenterStart').onclick=$('termCenter').onclick=open;
  window.addEventListener('mosslab:codex-tabs',render);
  window.addEventListener('keydown',e=>{
    if(!window.mossKeys.match(e,'codexCenter')||!valid(binding)||
       document.querySelector('dialog:modal:not(#codexCenter)'))return;
    e.preventDefault();e.stopPropagation();
    if(!e.repeat){if(dialog.open)dialog.close();else open()}
  },true);
})();
