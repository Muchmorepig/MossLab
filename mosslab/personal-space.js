'use strict';
// The personal space belongs to the local workspace, even when opened from a project.
window.personalSpace = (() => {
  const pc = window.PersonalContext;
  const prompts = {
    identity: '专业背景、职业阶段，或希望如何称呼你',
    preferences: '写作、绘图和分析时的习惯',
    expertise: '熟悉的方法、软件与知识领域',
    interests: '最想持续关注的科学问题',
    goals: '未来想完成的工作或职业规划',
    experience: '尝试过的方法、收获与教训',
    resources: '可用数据与计算资源，请勿记录密钥',
    thinking: '判断证据或检验假设的方法'
  };
  const paths = {
    identity:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4.5 21a7.5 6 0 0 1 15 0',
    preferences:'M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    expertise:'M2 9l10-5 10 5-10 5zM6 11v6q6 4 12 0v-6m4-2v7',
    interests:'M12 21V10m0 1C6 11 3 8 3 3c5 0 9 2 9 8m0 6c0-5 3-8 9-8 0 5-3 8-9 8',
    goals:'M5 21V4m0 0c6-4 9 3 15 0v10c-6 3-9-4-15 0',
    experience:'M4 7H2V3m0 4a10 10 0 1 1 1 11M12 7v5l4 2',
    resources:'M3 6c0-5 18-5 18 0S3 11 3 6m0 0v12c0 5 18 5 18 0V6M3 12c0 5 18 5 18 0',
    thinking:'M9 17c0-3-4-4-4-8a7 7 0 1 1 14 0c0 4-4 5-4 8zM10 21h4'
  };
  const tabs = {Profile:'个人档案', Memory:'记忆管理', Review:'待确认', Settings:'学习与数据'};
  const accessLabels = {private:'仅自己可见', ask:'可手动引用'};
  const statuses = {active:'已启用', disabled:'已停用', pending:'待确认'};
  const el = (tag, text='', name='') => {
    const node = document.createElement(tag);
    node.textContent = text;
    if(name) node.className = name;
    return node;
  };
  const action = (name, label, fn, style='') => {
    const button = el('button', label, style);
    button.type = 'button';
    button.dataset.action = name;
    button.onclick = fn;
    return button;
  };
  const stamp = iso => new Date(iso).toLocaleString('zh-CN',{hour12:false});
  const projectName = id => workspace.projects.find(p=>p.id===id)?.name || '课题 #'+id;
  const scope = e => e.needsScope ? '需重新指定课题' : e.projectId ? projectName(e.projectId) : '全部课题';
  const summary = e => [pc.categories[e.category], scope(e), accessLabels[e.access], statuses[e.status]].join(' · ');
  const selectOptions = (select, values) => {
    select.replaceChildren(...Object.entries(values).map(([key,value])=>new Option(value,key)));
  };
  const projects = select => {
    for(const p of workspace.projects) select.add(new Option(p.name,p.id));
  };
  let snapshot, project, tab, busy=false;
  const panel = el('dialog');
  panel.id='personalSpace';
  panel.className='pc-dialog';
  panel.setAttribute('aria-labelledby','pcTitle');
  panel.innerHTML=`
    <div class="pc-layout">
      <div class="pc-side">
        <h2 id="pcTitle">个人空间</h2>
        <nav aria-label="个人空间"></nav>
        <small>保存在本机<br>由你决定分享范围</small>
      </div>
      <div class="pc-main">
        <div class="pc-top">
          <h2 id="pcHeading"></h2>
          <button class="primary" id="pcNew">＋ 添加记忆</button>
          <button id="pcClose" aria-label="关闭个人空间" title="关闭个人空间">×</button>
        </div>
        <p id="pcNotice" role="status"></p>
        <div class="pc-scroll">
          <div id="pcProfile">
            <p>这里展示适用于全部课题的档案。点击下方栏目，随时补充或修正。</p>
            <div class="pc-grid"></div>
          </div>
          <div id="pcRecords" hidden>
            <p id="pcListHint"></p>
            <div class="pc-filters">
              <input type="search" id="pcFind" aria-label="搜索记忆" placeholder="搜索内容、来源或课题">
              <select id="pcFilter" aria-label="筛选类别"></select>
              <select id="pcProject" aria-label="筛选课题"></select>
            </div>
            <div id="pcList"></div>
          </div>
          <div id="pcOptions" hidden>
            <p>资料保存在本机数据库中，由当前工作台的各个课题共用。你可以限制单条记忆的适用范围和引用权限。</p>
            <div class="pc-box">
              <label><span>从课题对话学习<small>只在本机从新问题中提取候选记忆。请在「待确认」中审核，确认前不会用于模型对话。</small></span><input type="checkbox" id="pcLearn" role="switch"></label>
              <label><span>推荐相关记忆<small>根据问题和当前课题推荐允许引用的记忆。只有你本轮勾选的条目才会随问题发送。</small></span><input type="checkbox" id="pcSuggest" role="switch"></label>
            </div>
            <h3>导入与导出</h3>
            <p>JSON 备份含所有课题范围的个人记忆、待确认条目与历史版本。导出文件为明文，请妥善保管。Markdown 便于阅读。</p>
            <div class="pc-row">
              <button id="pcJson">导出 JSON</button><button id="pcMarkdown">导出 Markdown</button>
              <button id="pcImport">导入 JSON</button><input type="file" id="pcImportFile" accept=".json,application/json" hidden>
            </div>
            <small>导入内容需重新确认。已有记忆和本机设置保持不变。</small>
          </div>
        </div>
      </div>
    </div>`;
  const editor = el('dialog');
  editor.id='pcEditor';
  editor.className='pc-dialog';
  editor.setAttribute('aria-labelledby','pcEditorTitle');
  editor.innerHTML=`
    <form>
      <h2 id="pcEditorTitle"></h2>
      <small id="pcOrigin"></small>
      <div class="pc-pair">
        <label>类别<select id="pcCategory"></select></label>
        <label>适用范围<select id="pcScope" required></select></label>
      </div>
      <label>内容<textarea id="pcText" rows="5" maxlength="2000" required></textarea></label>
      <label>引用权限<select id="pcPermission"></select></label>
      <small id="pcExplain"></small>
      <p role="alert"></p>
      <div class="pc-row pc-end">
        <button type="button" id="pcCancel">取消</button><button class="primary" id="pcSave">保存</button>
      </div>
    </form>`;
  const confirm = el('dialog');
  confirm.id='pcPrompt';
  confirm.className='pc-dialog';
  confirm.setAttribute('aria-labelledby','pcPromptTitle');
  confirm.innerHTML=`
    <h2 id="pcPromptTitle"></h2>
    <p id="pcPromptBody"></p><div id="pcExtra"></div>
    <p role="alert"></p>
    <div class="pc-row pc-end">
      <button id="pcBack" autofocus>取消</button><button class="primary" id="pcConfirm"></button>
    </div>`;
  document.body.append(panel, editor, confirm);
  const at = id => document.getElementById('pc'+id);
  const filters = [at('Find'), at('Filter'), at('Project')];
  const note = (text='', error=false)=>{
    at('Notice').textContent=text;
    at('Notice').classList.toggle('pc-danger',error);
  };
  function prompt(title, body, label, run, danger=false){
    at('PromptTitle').textContent=title;
    at('PromptBody').textContent=body;
    at('Confirm').textContent=label;
    at('Confirm').classList.toggle('pc-destructive',danger);
    at('Confirm').onclick=run;
    at('Extra').replaceChildren();
    confirm.querySelector('[role=alert]').textContent='';
    confirm.showModal();
  }
  at('Back').onclick=()=>confirm.close();
  at('Close').onclick=()=>panel.close();
  at('Cancel').onclick=()=>editor.close();
  for(const dialog of [panel,editor,confirm]) dialog.oncancel=e=>{if(busy)e.preventDefault()};
  // Erase private content on close, including any unsaved drafts and export text.
  panel.onclose=()=>{
    snapshot=null;
    at('List').replaceChildren();
    panel.querySelector('.pc-grid').replaceChildren();
    at('Find').value='';
    note();
  };
  editor.onclose=()=>{
    editor.querySelector('form').onsubmit=null;
    at('Text').value=at('Origin').textContent='';
  };
  confirm.onclose=()=>{
    at('Confirm').onclick=null;
    at('Extra').replaceChildren();
    at('PromptBody').textContent='';
  };
  async function change(op, message, modal, after){
    if(busy)return;
    busy=true;
    const owner=modal||panel;
    const error=owner.querySelector('[role=alert]');
    if(error)error.textContent='';
    owner.inert=true;
    try{
      snapshot=await pc.change(snapshot,op);
      if(modal)modal.close();
      if(after)after();
      render();
      note(message);
    }catch(err){
      if(error)error.textContent=err.message;
      else{
        note(err.message,true);
        at('Learn').checked=snapshot.data.settings.learn;
        at('Suggest').checked=snapshot.data.settings.suggest;
      }
    }finally{owner.inert=false;busy=false}
  }
  function edit(e, category, scopeId){
    const review=e?.status==='pending';
    at('EditorTitle').textContent=review?'确认记忆':e?'编辑记忆':'添加记忆';
    at('Save').textContent=review?'确认并启用':'保存';
    at('Origin').textContent=e?[e.source,stamp(e.updatedAt)].join(' · '):'每条记忆记录一件事，便于以后单独修正或停用。';
    at('Category').value=e?.category||category||'identity';
    at('Text').value=e?.text||'';
    const scopeSelect=at('Scope');
    scopeSelect.replaceChildren(new Option('全部课题','global'));
    projects(scopeSelect);
    const id=e?e.projectId:scopeId;
    if(e?.needsScope || (id&&!workspace.projects.some(p=>p.id===id))){
      scopeSelect.add(new Option('请重新选择',''),0);
      scopeSelect.value='';
    }else scopeSelect.value=id||'global';
    at('Permission').value=e?.access||'private';
    at('Permission').onchange=()=>{
      at('Explain').textContent=at('Permission').value==='private'?
        '保存在个人空间，不会出现在对话的引用列表。':'可在适用课题中手动勾选。每轮都需重新选择，再发送给当前模型。';
    };
    at('Permission').onchange();
    editor.querySelector('[role=alert]').textContent='';
    editor.querySelector('form').onsubmit=event=>{
      event.preventDefault();
      const entry={
        text:at('Text').value.trim(), category:at('Category').value, access:at('Permission').value,
        projectId:scopeSelect.value==='global'?null:Number(scopeSelect.value),
        status:e?.status==='disabled'?'disabled':'active'
      };
      if(e)entry.id=e.id;
      change({type:'upsert',entry},review?'已确认，记忆可在「记忆管理」中查看。':'记忆已保存。',editor,()=>{
        if(!review&&(tab!=='Profile'||entry.projectId||!prompts[entry.category]))jump('Memory');
      });
    };
    editor.showModal();
    at('Text').focus();
  }
  editor.onkeydown=e=>{
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'){
      e.preventDefault();
      if(!busy&&!e.isComposing)editor.querySelector('form').requestSubmit();
    }
  };
  function replace(pending, targets){
    const select=el('select'), original=el('p','','pc-note');
    select.id='pcTarget';
    select.setAttribute('aria-label','要修正的记忆');
    for(const e of targets)select.add(new Option(pc.categories[e.category]+' · '+e.text.slice(0,60),e.id));
    select.onchange=()=>{
      const chosen=targets.find(e=>e.id===select.value);
      original.textContent=summary(chosen)+'\n'+chosen.text;
    };
    select.onchange();
    prompt('修正已有记忆','选择同一适用范围内的旧记忆。保留原记忆的权限和历史，更新类别、内容与来源。','确认修正',
      ()=>change({type:'replace',id:pending.id,targetId:select.value},'记忆已修正。',confirm));
    at('Extra').append(select,original,el('strong','修正为'),el('p',pc.categories[pending.category]+' · '+pending.source+'\n'+pending.text,'pc-note'));
  }
  function memory(e){
    const item=el('article','','pc-entry'), meta=el('div','','pc-meta'), actions=el('div','','pc-row');
    item.dataset.id=e.id;
    meta.append(el('strong',pc.categories[e.category]),el('span',scope(e)),el('span',accessLabels[e.access]));
    if(e.status==='disabled')meta.append(el('span','已停用'));
    const origin=el('small',e.source+' · '+stamp(e.updatedAt));
    origin.title='创建于 '+stamp(e.createdAt)+'，更新于 '+stamp(e.updatedAt);
    item.append(meta,el('p',e.text,'pc-note'),origin,actions);
    if(e.status==='pending'){
      actions.append(action('accept','审核并确认',()=>edit(e),'primary'));
      const targets=snapshot.data.entries.filter(t=>t.status!=='pending'&&t.projectId===e.projectId);
      if(!e.needsScope&&targets.length)actions.append(action('replace','修正已有记忆',()=>replace(e,targets)));
      actions.append(action('reject','忽略',()=>change({type:'remove',id:e.id},'已移除这条候选记忆。'),'pc-link'));
    }else{
      const disabled=e.status==='disabled';
      actions.append(action('edit','编辑',()=>edit(e)),
        action(disabled?'enable':'disable',disabled?'启用':'停用',()=>change({
          type:'upsert',entry:{...e,status:disabled?'active':'disabled'}
        }, disabled?'已启用。':'已停用，无法在对话中引用。')),
        action('delete','删除',()=>prompt('删除记忆？','将删除此条记忆和全部历史版本。已有对话、备份和模型已收到的内容不受影响。','删除',
          ()=>change({type:'remove',id:e.id},'记忆和历史版本已删除。',confirm),true),'pc-link pc-danger'));
    }
    if(e.versions.length){
      const history=el('details');
      history.append(el('summary','历史版本（'+e.versions.length+'）'));
      e.versions.forEach((v,index)=>{
        const version=el('div');
        version.append(el('small',summary(v)),el('p',v.text,'pc-note'),el('small',v.source+' · '+stamp(v.updatedAt)),
          action('restore','恢复此版本',()=>prompt('恢复此版本？','只恢复类别、内容和来源。适用范围、权限与启用状态保持不变。\n\n'+pc.categories[v.category]+' · '+v.source+'\n'+v.text,'恢复',
            ()=>change({type:'restore',id:e.id,index},'已恢复历史版本。',confirm)),'pc-link'));
        history.append(version);
      });
      item.append(history);
    }
    return item;
  }
  function renderRecords(){
    const queue=tab==='Review';
    const q=at('Find').value.trim().toLowerCase(), category=at('Filter').value, id=at('Project').value;
    const visible=snapshot.data.entries.filter(e=>
      (e.status==='pending')===queue &&
      (!category||e.category===category) &&
      (!id||(id==='global'?!e.projectId&&!e.needsScope:e.projectId===Number(id))) &&
      (!q||[e.text,e.source,scope(e),pc.categories[e.category]].some(s=>s.toLowerCase().includes(q)))
    ).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
    const list=at('List');
    list.replaceChildren();
    if(!visible.length){
      list.append(el('p',filters.some(f=>f.value)?'没有符合筛选条件的记忆。':
        queue?'目前没有待确认的记忆。':'暂无记忆，点击右上角添加。','pc-empty'));
      return;
    }
    let index=0;
    const more=action('more','加载更多',()=>{
      more.remove();
      list.append(...visible.slice(index,index+30).map(memory));
      index+=30;
      if(index<visible.length)list.append(more);
    });
    more.onclick();
  }
  function renderProfile(){
    const grid=panel.querySelector('.pc-grid');
    grid.replaceChildren();
    for(const [key,hint] of Object.entries(prompts)){
      const notes=snapshot.data.entries.filter(e=>!e.projectId&&e.status==='active'&&e.category===key)
        .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
      const button=action(key,'',()=>{
        if(!notes.length)return edit(null,key,null);
        jump('Memory',key,'global');
        render();
      });
      const icon=el('span');
      icon.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+paths[key]+'"/></svg>';
      const title=el('strong',pc.categories[key]);
      title.append(el('span',notes.length?notes.length+' 条  ›':'＋'));
      button.append(icon,title,el('span',notes.length?notes[0].text:hint,notes.length?'pc-saved':''));
      grid.append(button);
    }
  }
  function jump(name, category='', scopeValue=''){
    tab=name;
    at('Find').value='';
    at('Filter').value=category;
    at('Project').value=scopeValue;
    panel.querySelector('.pc-scroll').scrollTop=0;
    note();
  }
  function render(){
    const {entries,settings}=snapshot.data;
    const count=entries.filter(e=>e.status==='pending').length;
    at('TabReview').textContent=tabs.Review+(count?' · '+count:'');
    for(const name of Object.keys(tabs)){
      const trigger=at('Tab'+name);
      if(name===tab)trigger.setAttribute('aria-current','page');
      else trigger.removeAttribute('aria-current');
    }
    at('Heading').textContent=tabs[tab];
    at('New').hidden=tab==='Settings'||tab==='Review';
    at('Profile').hidden=tab!=='Profile';
    at('Records').hidden=tab!=='Memory'&&tab!=='Review';
    at('Options').hidden=tab!=='Settings';
    if(tab==='Profile')renderProfile();
    if(tab==='Memory'||tab==='Review'){
      at('ListHint').textContent=tab==='Review'?
        '检查来源、适用范围和引用权限。未经确认的内容不会提供给模型。':
        '这里列出全部个人记忆，包括限定于某个课题的条目。停用后仍可保留历史。';
      renderRecords();
    }
    at('Learn').checked=settings.learn;
    at('Suggest').checked=settings.suggest;
  }
  for(const [key,title] of Object.entries(tabs)){
    const trigger=action(key,title,()=>{jump(key);render()});
    trigger.id='pcTab'+key;
    panel.querySelector('nav').append(trigger);
  }
  selectOptions(at('Category'),pc.categories);
  selectOptions(at('Filter'),{'':'全部类别',...pc.categories});
  selectOptions(at('Permission'),accessLabels);
  filters.forEach(f=>{f.oninput=renderRecords});
  at('New').onclick=()=>{
    const id=at('Project').value;
    edit(null,at('Filter').value,id==='global'||tab==='Profile'?null:id?Number(id):project);
  };
  at('Learn').onchange=at('Suggest').onchange=()=>change({
    type:'settings',settings:{learn:at('Learn').checked,suggest:at('Suggest').checked}
  },'偏好已保存。');
  at('Import').onclick=()=>at('ImportFile').click();
  at('ImportFile').onchange=async event=>{
    const file=event.target.files[0], before=snapshot;
    event.target.value='';
    if(!file)return;
    if(file.size>4*1024*1024)return note('请选择不超过 4 MiB 的 JSON 文件。',true);
    try{
      const data=JSON.parse(await file.text());
      if(before!==snapshot||!panel.open)return;
      if(data?.schema!==1||!Array.isArray(data.entries))throw Error();
      prompt('导入个人记忆？','文件「'+file.name+'」包含 '+data.entries.length+' 条记录。新条目将作为私密候选加入待确认列表，原有记忆和设置保持不变。','导入',
        ()=>change({type:'import',data},'导入完成。请逐条核对内容和适用范围。',confirm,()=>jump('Review')));
    }catch{note('无法读取文件，请选择 MossLab 导出的 JSON 备份。',true)}
  };
  async function saveFile(json){
    const data=snapshot.data;
    const content=json?JSON.stringify(data):pc.markdown(data,workspace.projects);
    const name='MossLab-Personal-'+new Date().toISOString().slice(0,10)+(json?'.json':'.md');
    const blob=new Blob([content],{type:json?'application/json':'text/markdown;charset=utf-8'});
    if(!window.ipc?.postMessage){
      const a=el('a');
      a.href=URL.createObjectURL(blob);
      a.download=name;
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),60000);
      return;
    }
    if(window.showSaveFilePicker){
      try{
        const handle=await window.showSaveFilePicker({suggestedName:name});
        const stream=await handle.createWritable();
        await stream.write(blob);
        await stream.close();
        if(panel.open)note('文件已保存。');
        return;
      }catch(err){if(err.name==='AbortError')return}
    }
    if(!panel.open)return;
    const area=el('textarea');
    area.value=content; area.readOnly=true; area.rows=8;
    area.setAttribute('aria-label','导出内容');
    prompt('复制导出内容','当前窗口无法直接保存文件，请将以下文本保存为 '+name+'。','复制',async()=>{
      area.select();
      try{await navigator.clipboard.writeText(content);confirm.close();note('已复制个人档案，请妥善保管。')}
      catch{confirm.querySelector('[role=alert]').textContent='请按 Ctrl+C 手动复制。'}
    });
    at('Extra').append(area);
  }
  at('Json').onclick=()=>saveFile(true);
  at('Markdown').onclick=()=>saveFile(false);
  async function open(projectId, view){
    if(panel.open)return;
    project=projectId||null;
    selectOptions(at('Project'),{'':'全部范围',global:'全部课题通用'});
    projects(at('Project'));
    if(view==='experience')jump('Memory','experience',String(project));
    else jump(view==='pending'?'Review':'Profile');
    const layout=panel.querySelector('.pc-layout');
    layout.hidden=true;
    const loading=el('div','正在读取个人空间…','pc-loading');
    panel.append(loading);
    panel.showModal();
    try{
      const data=await pc.read();
      if(!panel.open||!loading.isConnected)return;
      snapshot=data;
      render();
      layout.hidden=false;
      loading.remove();
      at('Tab'+tab).focus();
    }catch(err){
      loading.textContent='无法读取个人空间。'+err.message;
      loading.append(action('close','关闭',()=>panel.close()));
    }
  }
  panel.addEventListener('close',()=>panel.querySelector('.pc-loading')?.remove());
  return {open};
})();
