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
        <div><h2 id="centerHeading">会话中心</h2><div id="centerTarget"></div></div>
      </div>
      <button id="centerRefresh" title="刷新会话与占用信息">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6"/></svg>刷新
      </button>
      <button id="centerNew" class="primary">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg>新建 Shell
      </button>
      <button id="centerClose" aria-label="关闭会话中心" title="关闭 (Esc)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>
      </button>
    </div>
    <div id="centerScroll">
      <div class="cc-heading cc-current-heading">
        <h3 id="centerCurrent" tabindex="-1">当前会话</h3><span id="centerCount"></span>
        <button type="button" id="centerEndLegacy" hidden>结束空闲旧 Shell…</button>
      </div>
      <div id="centerLive"></div>
      <form id="centerRename" hidden>
        <label for="centerName">标签名</label>
        <input id="centerName" maxlength="24" placeholder="例如 数据分析、绘图或报告" autocomplete="off">
        <button type="submit" class="primary">保存</button>
        <button type="button" id="centerCancel">取消</button>
        <small id="centerNameHint"></small>
      </form>
      <p id="centerStatus" role="status"></p>
      <p id="centerHandoff" role="status" hidden></p>
      <section id="centerTools" aria-labelledby="ccTitle" hidden>
        <div class="cc-heading">
          <h3 id="ccTitle"></h3>
          <button id="ccReload" type="button">刷新</button>
          <button id="ccExit" type="button">收起</button>
        </div>
        <p id="ccSummary"></p>
        <div id="ccTabs" class="cc-actions" role="group" aria-label="任务详情"></div>
        <div id="ccDisplay"></div>
        <div id="ccCompose" hidden>
          <textarea id="ccDraft" rows="2" maxlength="6000" autocomplete="off" spellcheck="false"
            placeholder="发送到此会话。忙碌时可排队，也可直接补充当前任务。" aria-label="给选中的 Codex 发送消息"></textarea>
          <div class="cc-actions">
            <button id="ccAdd" class="primary" type="button">加入队列</button>
            <button id="ccSteer" type="button">补充本轮</button>
            <button id="ccInterrupt" type="button">停止本轮</button>
          </div>
        </div>
        <p id="ccMessage" role="status"></p>
      </section>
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
  const tools=$('centerTools'), display=$('ccDisplay'), tabs=$('ccTabs'), draft=$('ccDraft');
  const handoffNote=$('centerHandoff'), message=$('ccMessage');
  const states={idle:'空闲',running:'运行中',approval:'待审批',input:'等待回答',
    completed:'本轮已完成',failed:'本轮失败',interrupted:'已中断',unknown:'状态未知'};
  const statuses=new Map();
  let detail=null, collection=null, nextCollection, handoff=null;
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
    const response=await fetch('/api/remote/codex-sessions',{method:'POST',signal,redirect:'error',cache:'no-store',
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key},
      body:JSON.stringify({project,host,root,...fields})});
    const body=await response.json();
    if(!response.ok)throw Error(body.error||'读取会话失败。');
    return body;
  }
  const reader=window.mossConversationReader({
    dialog,request,valid,
    primary(thread) {
      const snapshot=api().snapshot();
      return historyAction(thread,snapshot,reason(snapshot));
    },
    back(thread,scroll){
      $('centerScroll').scrollTop=scroll;
      const row=[...historyList.children].find(item=>item.dataset.thread===thread.id);
      (row?.querySelector('[data-action=read]') || filter).focus({preventScroll:true});
    },
    close(){if(canLeave())dialog.close()}
  });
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
    clearTasks();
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
    return Array.from({length:snapshot.max},(_,lane)=>lane).find(l=>!lanes.has(l));
  }
  function reason(s) {
    if(handoff)return handoff.ending?'正在结束终端…':'正在核对微信交接状态…';
    if(detail?.writing)return '正在等待 Codex 确认…';
    if(s.blocked)return $('termProbeStatus').textContent || '暂时无法启动 Codex，请先检测。';
    if(s.full)return '终端标签已满。请先关闭一个不再使用的标签。';
    if(scan)return '正在检查服务器上的会话…';
    if(freeLane(s)==null)return '工作空间已满，请接回已有窗口或结束不再需要的终端。';
    return '';
  }
  function button(text,action,fn,why='',title='') {
    const b=node('button',text);
    b.type='button'; b.dataset.action=action;
    b.disabled=!!why;b.title=why||title||text;
    b.onclick=()=>{if(valid(binding))fn()};
    return b;
  }
  function go(lane,mode,thread=null,intent='new',useManaged=false,instance=null) {
    const target=binding;
    if(!valid(target)||lane==null||!canLeave())return;
    dialog.close();
    api().launch(lane,mode,thread,intent,useManaged,instance).then(ok=>{
      if(!ok && valid(target) && !dialog.ownerDocument.querySelector('dialog:modal'))open();
    });
  }
  function focus(lane) {
    if(!canLeave())return;
    dialog.close();api().activate(lane);
  }
  function attach(lane,s) {
    const item=s.items.find(x=>x.lane===lane);
    const pane=paneAt(lane);
    const why=!pane?.instance?'请刷新后再接回':pane.attached?'其他窗口已连接':s.full&&!item?'请先关闭一个标签':'';
    return button('接回','attach',()=>{
      if(item?.ended && !item.dormant && !dialog.ownerDocument.defaultView.confirm('接回时会清空该标签的旧输出。继续？'))return;
      go(lane,pane.shell?'shell':'codex',null,'attach',false,pane.instance);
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
  // Keep only a short status per lane. Commands, drafts and output are scoped
  // to this dialog and this exact remote process, never to a reusable lane.
  const paneAt=lane=>data?.lanes?.find(p=>p.lane===lane);
  const samePane=p=>!!p && !!p.instance && paneAt(p.lane)?.instance===p.instance;
  function current(d){
    return d===detail && dialog.open && valid(d.target) && samePane(d.pane);
  }
  function canLeave(){
    if(detail?.writing || handoff)return false;
    return !draft.value || dialog.ownerDocument.defaultView.confirm('离开此会话将清除未发送的草稿。继续？');
  }
  function closeTools(){
    clearTimeout(detail?.timer);
    detail?.read?.abort();
    detail=null;
    tools.hidden=true;draft.value='';
    display.replaceChildren();tabs.replaceChildren();
    $('ccTitle').textContent=$('ccSummary').textContent=message.textContent='';
  }
  function clearTasks(){
    reader.dismiss();
    clearTimeout(nextCollection);
    collection?.abort();collection=null;
    statuses.clear();closeTools();
    handoff=null;handoffNote.hidden=true;handoffNote.textContent='';
  }
  function setMessage(text,failed=false){
    message.textContent=text;
    message.classList.toggle('cc-error',failed);
  }
  function remember(pane,reply){
    if(pane.generation && reply?.generation!==pane.generation)reply=null;
    const state=reply?.managed && Object.hasOwn(states,reply.state)?reply.state:'unknown';
    const count=reply?.canQueue===false?null:Array.isArray(reply?.queue)?reply.queue.length:reply?.queueCount??null;
    const prev=statuses.get(pane.lane);
    statuses.set(pane.lane,{state,count});
    if(reply?.managed && reply.generation && reply.threadId)api().observe(pane.lane,reply);
    if(prev?.state!==state||prev?.count!==count)renderLive(api().snapshot());
  }
  async function collect(target,lanes){
    // Never issue a burst of SSH connections for five simultaneous sessions.
    if(!lanes.some(p=>p.managed)||!dialog.open||!valid(target))return;
    const controller=collection=new AbortController();
    const selected=p=>detail?.mode==='status' && detail.pane.lane===p.lane;
    for(const pane of lanes){
      if(!pane.managed || !pane.instance || selected(pane))continue;
      let result;
      try{
        result=await request(target,{action:'summary',lane:pane.lane},controller.signal);
      }catch{}
      if(controller!==collection || !dialog.open || !valid(target) || !samePane(pane))return;
      if(!selected(pane))remember(pane,result);
    }
    if(controller===collection){
      collection=null;
      nextCollection=setTimeout(()=>collect(target,lanes),15000);
    }
  }
  const sections={queue:'队列',plan:'计划',commands:'命令',diff:'变更',results:'结果',context:'上下文'};
  const allowWrite=(d,r)=>!!(d && (!d.read||d.background) && !d.writing && !scan && !handoff && !d.stale &&
    r?.managed && r.generation && r.threadId && Object.hasOwn(states,r.state) && r.state!=='unknown' && current(d));
  function updateControls(){
    const d=detail;
    if(!d)return;
    const r=d.value, ready=allowWrite(d,r), text=!!draft.value.trim();
    $('ccReload').disabled=!!(scan||d.read||d.writing||handoff||d.stale);
    $('ccExit').disabled=!!d.writing;
    draft.readOnly=!!d.writing;
    $('ccAdd').textContent=['idle','completed','failed','interrupted'].includes(r?.state) && !r.queue?.length?'发送任务':'加入队列';
    $('ccAdd').disabled=!(ready&&text&&r.canQueue);
    $('ccSteer').disabled=!(ready&&text&&r.canSteer&&r.turnId&&r.turnId===d.draftTurn&&r.state==='running');
    $('ccSteer').title=text&&d.draftTurn!==r?.turnId?'轮次已切换，请重新输入或加入队列。':'仅补充开始编辑时的当前轮次';
    $('ccInterrupt').disabled=!(ready&&r.canInterrupt&&r.turnId);
    for(const b of display.querySelectorAll('[data-action=cancel]'))b.disabled=!(ready&&r.canQueue);
  }
  function renderSection(d){
    const r=d.value;
    for(const b of tabs.children)b.setAttribute('aria-pressed',String(b.dataset.action===d.tab));
    const key=JSON.stringify([d.tab,r?.[d.tab],r?.canQueue]);
    if(d.rendered===key)return;
    d.rendered=key;
    display.replaceChildren();
    if(!r)return;
    if(d.tab==='queue'){
      for(const q of r.queue||[]){
        const row=node('div',null,'cc-task');
        row.append(node('span',q.text || '已排队的消息'));
        if(q.id && r.canQueue)row.append(button('撤回','cancel',()=>write(d,'cancel',q.id)));
        display.append(row);
      }
      if(!display.childElementCount)display.append(node('p',r.canQueue?'暂无排队任务。':'此版本未提供可用的队列接口。'));
    }else if(d.tab==='commands'){
      for(const c of r.commands||[]){
        const row=node('div',null,'cc-task');
        row.append(node('code',c.command),node('small',c.exitCode==null?'未返回退出码':'退出码 '+c.exitCode));
        display.append(row);
      }
    }else if(d.tab==='results'){
      for(const path of r.results||[]){
        if(typeof path!=='string'||!path||path.split('/').some(s=>!s||s==='..'||s==='.')||/[\x00-\x1f\x7f]/.test(path))continue;
        const entry=button(path,'preview',()=>{
          if(!current(d) || !canLeave())return;
          dialog.close();
          if(!api().preview(path))dialog.ownerDocument.defaultView.alert('文件预览暂不可用，请在工作目录中打开。');
        });
        entry.title='预览 '+path;
        display.append(entry);
      }
    }else if(r[d.tab])display.append(node('pre',r[d.tab]));
    if(!display.childElementCount)display.append(node('p','本轮暂无可用的'+sections[d.tab]+'信息。'));
  }
  function showTools(pane,mode){
    if(!samePane(pane)||!canLeave())return;
    closeTools();
    const d=detail={target:binding,pane,mode,tab:'queue'};
    const peek=mode==='peek';
    tools.hidden=false;
    $('ccTitle').textContent=api().name(pane.lane)+(peek?' · 只读快照':' · 托管任务');
    tabs.hidden=$('ccCompose').hidden=peek;
    if(!peek){
      for(const [id,label] of Object.entries(sections)){
        tabs.append(button(label,id,()=>{d.tab=id;renderSection(d);updateControls()}));
      }
    }
    renderLive(api().snapshot());
    readTools(d);
    tools.scrollIntoView({block:'nearest'});
  }
  async function readTools(d,background=false){
    if(!current(d)||d.stale||d.writing||d.read||scan)return;
    clearTimeout(d.timer);
    const peek=d.mode==='peek', controller=d.read=new AbortController();
    d.background=background;
    if(!d.value)$('ccSummary').textContent=peek?'正在读取快照，不接入终端…':'正在读取托管状态…';
    updateControls();
    try{
      const {lane,instance}=d.pane;
      const reply=await request(d.target,peek?{action:'peek',lane,instance}:{action:'status',lane},controller.signal);
      if(!current(d)||d.read!==controller)return;
      if(reply.error)throw Error(reply.error);
      if(peek){
        $('ccSummary').textContent='只读 · '+new Date().toLocaleTimeString('zh-CN')+' · 不接管输入，不改变审批去向。';
        display.replaceChildren(node('pre',reply.text||'暂无输出'));
        display.scrollTop=display.scrollHeight;
        return;
      }
      if(!reply.managed || !reply.threadId || !reply.generation)throw Error(reply.message||'托管接口未就绪，请在终端检查 Codex 或刷新会话。');
      if((d.pane.generation&&reply.generation!==d.pane.generation) ||
         (d.identity && (reply.generation!==d.identity.generation || reply.threadId!==d.identity.threadId))){
        d.stale=true;
        throw Error('会话或对话已更换，已停止控制。请刷新会话列表并重新选择目标。');
      }
      d.identity={generation:reply.generation,threadId:reply.threadId};
      d.value=reply;
      remember(d.pane,reply);
      const state=statuses.get(lane).state;
      $('ccSummary').textContent=[states[state],'对话 '+reply.threadId.slice(-8),
        reply.canQueue?'排队 '+(reply.queue?.length??0)+' 条':'队列不可用',reply.message].filter(Boolean).join(' · ');
      renderSection(d);
      d.misses=0;
    }catch(e){
      if(!current(d)||d.read!==controller)return;
      d.value=null;d.rendered='';d.misses=(d.misses||0)+1;
      if(!peek)remember(d.pane,null);
      display.replaceChildren();
      $('ccSummary').textContent=e.message||'连接中断，请刷新后重新核对目标。';
    }finally{
      if(current(d)&&d.read===controller){
        d.read=null;updateControls();
        // Retry reads only. Keep an uncertain submission and its draft intact.
        if(!peek&&!d.stale){
          const delay=d.misses?Math.min(30000,4000*d.misses):6000;
          d.timer=setTimeout(()=>readTools(d,true),delay);
        }
      }
    }
  }
  async function write(d,action,queueId){
    const r=d.value;
    if(!allowWrite(d,r))return;
    const fields={action,lane:d.pane.lane,...d.identity};
    if(action==='steer'||action==='interrupt'){
      if(!r.turnId || (action==='steer' ? !r.canSteer||r.state!=='running'||r.turnId!==d.draftTurn : !r.canInterrupt))return;
      fields.turnId=r.turnId;
    }else if(!r.canQueue)return;
    if(action==='add'||action==='steer'){
      if(!draft.value.trim())return;
      fields.text=draft.value.trim();
      if(new TextEncoder().encode(fields.text).length>6000)return setMessage('消息超过 6000 个 UTF-8 字节，请缩短内容。',true);
    }else if(action==='cancel'){
      if(!queueId||!r.queue?.some(item=>item.id===queueId))return;
      fields.queueId=queueId;
    }
    if((action==='cancel'||action==='interrupt')&&!dialog.ownerDocument.defaultView.confirm(
      action==='cancel'?'撤回这条尚未开始的消息？':'停止 '+api().name(d.pane.lane)+' 的当前轮次？已提交的服务器作业可能仍在运行。'))return;
    // A passive refresh must not consume a click or overwrite its result.
    clearTimeout(d.timer);
    d.read?.abort();d.read=null;
    d.writing=true;
    setMessage('等待 Codex 确认…');
    updateControls();render();
    try{
      // Never replay writes after a timeout. Refresh with a separate read.
      const reply=await request(d.target,fields);
      if(!current(d))return;
      if(reply.error||reply.generation!==r.generation||reply.threadId!==r.threadId)
        throw Error(reply.error||'未收到原对话的确认。');
      if(fields.text){draft.value='';delete d.draftTurn}
      setMessage(reply.message||({add:'已提交给 Codex。',steer:'已补充本轮。',cancel:'已撤回。',interrupt:'已请求停止本轮。'})[action]);
    }catch(e){
      const reason=e.message||'未确认操作结果。';
      if(current(d))setMessage(reason+(/重复提交/.test(reason)?'':' 请核对终端和队列，避免重复提交。'),true);
    }finally{
      if(current(d)){
        d.writing=false;
        render();
        readTools(d);
      }
    }
  }
  $('ccReload').onclick=()=>{if(detail)readTools(detail)};
  $('ccExit').onclick=()=>{if(canLeave()){closeTools();renderLive(api().snapshot())}};
  draft.oninput=()=>{
    if(!detail)return;
    if(!draft.value.trim())delete detail.draftTurn;
    else if(!Object.hasOwn(detail,'draftTurn'))detail.draftTurn=detail.value?.turnId;
    updateControls();
  };
  $('ccAdd').onclick=()=>write(detail,'add');
  $('ccSteer').onclick=()=>write(detail,'steer');
  $('ccInterrupt').onclick=()=>write(detail,'interrupt');
  async function giveToPhone(pane){
    if(!samePane(pane)||!canLeave())return;
    const target=binding,job=handoff={};
    handoffNote.hidden=false;
    handoffNote.textContent='正在核对本机连接和服务器会话…';
    handoffNote.classList.remove('cc-error');
    closeTools();render();
    try{
      const ok=await api().handoff(pane.lane,pane.instance);
      if(!valid(target)||job!==handoff)return;
      handoffNote.hidden=!ok;
      handoffNote.textContent=ok?api().name(pane.lane)+' 已脱离终端。只有后续符合条件的审批会转到微信。':'';
    }catch(e){
      if(!valid(target)||job!==handoff)return;
      handoffNote.classList.add('cc-error');
      handoffNote.textContent=e.message||'未确认交接，请核对终端和微信状态。';
    }finally{
      if(valid(target)&&job===handoff){handoff=null;if(dialog.open)inspect()}
    }
  }
  // Removing output or disconnecting is local. Never promote a row action
  // to ending a process just because the server still reports the same lane.
  async function closeLocal(item) {
    const target=binding, detach=item.ready && item.persistent;
    const slot=api().snapshot().items.find(s=>s.lane===item.lane);
    if(!slot || slot.instance!==item.instance || slot.ready!==item.ready ||
       slot.ended!==item.ended || slot.dormant || handoff || detail?.writing)return;
    if(detach && !canLeave())return;
    const area=$('centerScroll'), scroll=area.scrollTop;
    if(!api().close(item.lane) || !valid(target) || !dialog.open)return;
    if(edit===item.lane)endRename();
    if(detach)closeTools();
    render();
    area.scrollTop=scroll;
    $('centerCurrent').focus({preventScroll:true});
    if(!detach)return;
    await inspect();
    // The SSH client can finish detaching just after the first read.
    const previous=data, pane=paneAt(item.lane);
    if(!pane?.attached || pane.instance!==item.instance)return;
    await new Promise(resolve=>setTimeout(resolve,550));
    if(dialog.open && valid(target) && previous===data && !scan && !handoff && !detail)inspect();
  }
  function localButton(item) {
    const label=item.ended?'移除记录':item.ready && item.persistent?'断开':'关闭标签';
    return button(label,'close',()=>closeLocal(item),handoff||detail?.writing?'请稍候':'',
      item.ended?'仅移除本机标签和输出，保留服务器会话及对话历史':label);
  }
  const legacyReasons={
    attached:'仍有客户端连接，请先断开。',
    busy:'检测到运行中或暂停的任务，已保留。',
    protected:'此会话受保护，请接回后检查。',
    primary:'微信主会话受保护，请接回后处理。',
    unknown:'无法确认空闲状态，请接回后检查。',
    changed:'会话已变化，请刷新后核对。'
  };
  function legacyBlock(pane,snapshot) {
    if(!pane?.legacy || !pane.shell || pane.workspace || !samePane(pane))return 'changed';
    if(pane.attached || pane.clients!==0 ||
       snapshot.items.some(s=>s.lane===pane.lane && s.instance===pane.instance && !s.ended))return 'attached';
    if(pane.lane===0 && pane.wechat)return 'primary';
    if(pane.managed)return 'protected';
    if(data.history.some(h=>h.locked && h.lane===pane.lane))return 'busy';
    return pane.canEndLegacy===true?'':pane.endLegacyReason || 'unknown';
  }
  function availableLegacy(s) {
    return (data?.lanes||[]).filter(p=>!legacyBlock(p,s));
  }
  async function endLegacy(panes) {
    if(scan || handoff || !panes.length || !canLeave())return;
    const target=binding, snapshot=api().snapshot();
    if(panes.some(p=>legacyBlock(p,snapshot)))return;
    const tr=text=>window.mossLocale?.t(text)??text;
    const labels=panes.map(p=>{
      const item=snapshot.items.find(s=>s.instance===p.instance);
      const name='Shell '+(p.lane+1);
      return item?.name && item.name!==name?name+' ('+item.name+')':name;
    }).join(', ');
    const prompt=tr('结束以下旧版 Shell？')+'\n'+labels+'\n\n'+
      tr('将丢失这些 Shell 的终端输出和环境。仅结束经再次核实为空闲的会话。');
    if(!dialog.ownerDocument.defaultView.confirm(prompt))return;
    const job=handoff={ending:true};
    const current=()=>valid(target) && dialog.open && job===handoff;
    handoffNote.hidden=true;
    closeTools();render();
    let ended=0, uncertain=false, skippedReason='';
    try{
      // Only process the exact instances listed at confirmation. A new scan
      // or a reused lane must never expand the scope of a bulk action.
      for(const pane of panes){
        if(!current())return;
        const reason=legacyBlock(pane,api().snapshot());
        if(reason){skippedReason=reason;continue}
        const result=await request(target,{action:'endLegacy',lane:pane.lane,
          instance:pane.instance,confirmed:true});
        if(!current())return;
        if(result.released!==true){skippedReason=result.reason;continue}
        ended++;
        const slot=api().snapshot().items.find(s=>s.lane===pane.lane);
        if(slot?.dormant && slot.instance===pane.instance)api().close(pane.lane);
      }
    }catch{
      // An SSH error leaves the outcome uncertain. Never retry a write.
      uncertain=true;
    }finally{
      if(current()){
        handoff=null;
        handoffNote.hidden=false;
        handoffNote.classList.toggle('cc-error',uncertain || ended!==panes.length);
        if(uncertain)handoffNote.textContent='操作结果未确认，已停止清理。请刷新核对。';
        else if(!ended && panes.length===1)
          handoffNote.textContent=legacyReasons[skippedReason]||legacyReasons.unknown;
        else handoffNote.textContent='已结束 '+ended+' 个旧版 Shell，跳过 '+(panes.length-ended)+' 个。';
        $('centerCurrent').focus({preventScroll:true});
        inspect();
      }
    }
  }
  $('centerEndLegacy').onclick=()=>endLegacy(availableLegacy(api().snapshot()));
  async function endPane(pane,name){
    if(scan||!samePane(pane)||!canLeave())return;
    const prompt='结束 '+name+'？此窗格内正在运行的程序将被中断，操作无法撤销。';
    if(!dialog.ownerDocument.defaultView.confirm(window.mossLocale?.t(prompt)??prompt))return;
    const target=binding,job=handoff={ending:true};
    handoffNote.hidden=true;
    closeTools();render();
    try{
      const result=await request(target,{action:'release',lane:pane.lane,instance:pane.instance,force:true});
      if(!valid(target)||job!==handoff)return;
      if(result.released){
        const slot=api().snapshot().items.find(item=>item.lane===pane.lane);
        if(slot?.dormant && slot.instance===pane.instance)api().close(pane.lane);
      }else throw Error('未结束终端。请核对会话状态或其他设备的连接。');
    }catch(e){
      if(!valid(target)||job!==handoff)return;
      handoffNote.hidden=false;
      handoffNote.classList.add('cc-error');
      handoffNote.textContent=e.message||'未能确认终端是否结束，可在会话中心核对。';
    }finally{
      if(valid(target)&&job===handoff){handoff=null;if(dialog.open)inspect()}
    }
  }
  function renderLive(s) {
    const local=new Map(s.items.map(item=>[item.lane,item]));
    const panes=new Map((data?.lanes||[]).map(item=>[item.lane,item]));
    const urgent=lane=>!!local.get(lane)?.attention||['approval','input'].includes(statuses.get(lane)?.state);
    const lanes=[...new Set([...local.keys(),...panes.keys()])].sort((a,b)=>Number(urgent(b))-Number(urgent(a))||a-b);
    const active=dialog.ownerDocument.activeElement;
    const refocus=live.contains(active)&&active.dataset.action;
    const selectedLane=refocus && active.closest('article').dataset.lane;
    const blocked=scan||handoff||detail?.writing?'请稍候':'';
    const content=document.createDocumentFragment();
    for(const lane of lanes){
      const sameNumber=local.get(lane), pane=panes.get(lane);
      // A regular, non-persistent CLI can occupy the same number locally as
      // a detached tmux pane. Never put one process's controls on the other.
      const separate=!!(pane && sameNumber && (!sameNumber.persistent || (sameNumber.instance && pane.instance!==sameNumber.instance)));
      const item=separate?null:sameNumber;
      const other=pane&&(!item||item.ended);
      const shell=pane?.shell||item?.shell;
      const name=shell ? item?.name || 'Shell '+(lane+1) : api().name(lane);
      if(separate){
        const label=sameNumber.name || name;
        const {row,actions}=line(label+(sameNumber.persistent?' · 本机标签':' · 普通连接'),sameNumber.active?'当前标签':'本机标签',
          sameNumber.state||'正在连接',sameNumber.attention?'warn':'');
        row.dataset.lane=lane;
        if(sameNumber.active)row.classList.add('cc-current');
        actions.append(button(sameNumber.ended?'查看输出':'切换','focus',()=>focus(lane)),
          localButton(sameNumber));
        content.append(row);
      }
      const writer=data?.history.find(h=>h.locked && h.lane===lane);
      const managedState=statuses.get(lane);
      const meta=[lane===0?'主会话':'会话 '+(lane+1),item?.cli, pane?.legacy?'旧版 tmux':pane?.managed?'托管':pane||item?.persistent?'tmux':'普通连接',
        managedState?.count!=null?'排队 '+managedState.count+' 条':'',
        writer?.title || (pane?when(pane.created):''),item?.active?'当前标签':''].filter(Boolean);
      const state=states[managedState?.state] || (other?(pane.attached?'其他窗口已连接':'后台保留'):item?.state||'正在连接');
      const {row,actions}=line(separate?name+' · tmux':name,meta.join(' · '),state,urgent(lane)?'warn':
        managedState?.state==='failed'?'cc-error':managedState?.state==='unknown'||item?.ended&&!other?'':'live');
      const pending=managedState?.state==='approval'||item?.state==='待确认';
      const phone=data?.wechat&&pane?.wechat;
      const route=phone&&!pane.attached&&(!shell||!lane||writer)?'微信审批已配置 · 仅限已接入的 Codex':pending||item?.wechat?'审批 · Codex 终端':'';
      if(route)row.querySelector('.cc-copy').append(node('small',route,'cc-route'));
      row.dataset.lane=lane;
      if(item?.active)row.classList.add('cc-current');
      if(separate&&!sameNumber.ended)row.querySelector('.cc-copy').append(node('small','关闭同编号的普通标签后可接回。'));
      else if(other)actions.append(attach(lane,s));
      if(item&&!item.dormant)actions.append(button(item.ended?'查看输出':'切换','focus',()=>focus(lane)));
      if(pane?.instance){
        for(const mode of (pane.managed?['status','peek']:['peek'])){
          const peek=mode==='peek',selected=detail?.pane.lane===lane&&detail.mode===mode;
          const b=button(peek?'只读查看':'任务',mode,()=>showTools(pane,mode),blocked,
            peek?'查看当前快照，不接管终端和审批':'查看执行过程、发送任务和管理队列');
          b.setAttribute('aria-controls','centerTools');
          b.setAttribute('aria-expanded',String(selected));
          actions.append(b);
        }
        if(phone&&pane.attached&&item?.persistent&&item.ready&&item.wechat&&!item.ended){
          actions.append(button('交给微信','handoff',()=>giveToPhone(pane),
            pending?'先在终端处理当前审批，再交给微信。':blocked,'脱离此会话后，确认后续符合条件的审批可转到微信'));
        }
        if(pane.workspace && !pane.legacy && !pane.attached && pane.clients===0 && !item?.ready)
          actions.append(button('结束终端…','end',()=>endPane(pane,name),blocked));
        if(pane.legacy && pane.shell && !pane.attached && !item?.ready){
          const code=legacyBlock(pane,s);
          const why=code?(legacyReasons[code]||legacyReasons.unknown):'';
          if(why)row.querySelector('.cc-copy').append(node('small',why,'cc-protected'));
          actions.append(button('结束旧 Shell…','end-legacy',()=>endLegacy([pane]),blocked||why));
        }
      }
      if(!shell)actions.append(button('重命名','rename',()=>startRename(lane)));
      if(item&&!item.dormant)actions.append(localButton(item));
      content.append(row);
    }
    if(!lanes.length)content.append(node('p',scan?'正在查找可接回的会话…':'暂无打开的会话。可新建 Shell 或继续下方的课题对话。','cc-empty'));
    live.replaceChildren(content);
    if(refocus)live.querySelector('[data-lane="'+selectedLane+'"] [data-action="'+refocus+'"]')?.focus({preventScroll:true});
    const kept=[...panes.values()].filter(p=>p.attached===false).length;
    $('centerEndLegacy').hidden=availableLegacy(s).length<2;
    $('centerEndLegacy').disabled=!!blocked;
    $('centerCount').textContent='本机标签 '+s.total+' · 后台保留 '+kept;
  }
  function historyAction(h,s,why){
    const local=s.items.find(x=>x.lane===h.lane&&!x.ended);
    const pane=data.lanes.find(x=>x.lane===h.lane);
    if(h.locked&&local&&pane&&!local.persistent)
      return button('核对会话','conflict',()=>{},'该编号对应多个连接，请在上方分别核对。');
    if(h.locked&&local)return button('切换','focus',()=>focus(local.lane));
    if(h.locked&&pane)return attach(pane.lane,s);
    return button('继续','resume',()=>go(freeLane(api().snapshot()),'resume',h.id),
      h.locked?'该对话正在其他进程中打开':why,'在独立终端中继续这条对话');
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
      const owner=h.locked?[h.owner||'未知进程',h.pid?'PID '+h.pid:''].filter(Boolean).join(' · '):'';
      const meta=[owner,when(h.updated),h.id.slice(-8)].filter(Boolean).join(' · ');
      const text=h.locked?'占用中':h.locked===false?'未见占用':'占用未知';
      const {row,actions}=line(h.title||'未命名对话',meta,text,h.locked?'warn':'');
      row.dataset.thread=h.id;row.dataset.locked=String(h.locked??'unknown');
      row.querySelector('small').title=meta+' · '+h.id;
      row.querySelector('strong').setAttribute('translate','no');
      actions.append(button('阅读','read',()=>{
        if(scan||detail?.writing||handoff||!data?.history.includes(h))return;
        reader.open(binding,h,$('centerScroll').scrollTop);
      },scan||detail?.writing||handoff?'请稍候':''),historyAction(h,s,why));
      if(data.tmux&&!h.locked)actions.append(button('托管继续','managedResume',
        ()=>go(freeLane(api().snapshot()),'resume',h.id,'new',true),why,'在新的托管会话中继续这条对话'));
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
    fresh.disabled=s.full||!!(handoff||detail?.writing);
    fresh.title=fresh.disabled?'请先完成当前操作或关闭一个标签':'在当前工作目录新建 Shell';
    refresh.disabled=!!(scan||handoff||detail?.writing);
    $('centerScroll').setAttribute('aria-busy',String(!!scan));
    status.textContent=[error,saveError,why,data&&!data.tmux?'服务器未检测到 tmux，可继续使用原生 Codex。':'',
      data?.wechat?'微信新任务仅发送到主会话。':''].filter(Boolean).join(' ');
    status.classList.toggle('cc-error',!!(error||saveError));
    renderLive(s);
    renderHistory(s,why);
    reader.updatePrimary();
  }
  async function inspect() {
    if(detail?.writing||handoff)return;
    if(detail){
      if(!canLeave())return;
      closeTools();
    }
    clearTimeout(nextCollection);
    collection?.abort();collection=null;statuses.clear();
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
      if(scan===controller) {
        scan=null;render();
        if(data&&dialog.open&&valid(target))collect(target,data.lanes);
      }
    }
  }
  function open(){
    if(!valid(binding)||!api().snapshot().bound||dialog.ownerDocument.querySelector('dialog:modal'))return;
    window.mossSettings?.closeMenu();
    $('centerTarget').textContent=currentProject().name+' · '+binding.host;
    $('centerTarget').title=binding.root;
    filter.value='';onlyLocked=false;data=null;endRename();clearTasks();
    dialog.showModal();
    $('centerScroll').scrollTop=0;
    inspect();filter.focus({preventScroll:true});
  }
  dialog.oncancel=e=>{
    if(reader.active){e.preventDefault();reader.back()}
    else if(edit!=null){e.preventDefault();endRename()}
    else if(!canLeave())e.preventDefault();
  };
  dialog.onclose=()=>{
    if(dialog.open)return;
    scan?.abort();scan=data=null;
    clearTasks();
    live.replaceChildren();historyList.replaceChildren();
    filter.value=alias.value='';
  };
  $('centerClose').onclick=()=>{if(canLeave())dialog.close()};
  refresh.onclick=inspect;
  fresh.onclick=()=>{
    if(!valid(binding)||!canLeave())return;
    dialog.close();
    api().newShell();
  };
  locked.onclick=()=>{onlyLocked=!onlyLocked;render()};
  filter.oninput=render;
  $('termCenterStart').onclick=$('termCenter').onclick=open;
  window.addEventListener('mosslab:codex-tabs',render);
  window.addEventListener('keydown',e=>{
    if(!window.mossKeys.match(e,'codexCenter')||!valid(binding)||
       document.querySelector('dialog:modal:not(#codexCenter)'))return;
    e.preventDefault();e.stopPropagation();
    if(!e.repeat){if(dialog.open)$('centerClose').click();else open()}
  },true);
})();
