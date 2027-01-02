'use strict';
// Only desktop windows and this launch's private URL can access saved connections.
// The plain HTTP and Python clients keep their existing manual configuration.
window.mossSettings = (() => {
  const token = window.mossTerminalKey || new URLSearchParams(location.hash.slice(1)).get('terminal');
  if (!token) return null;
  const dialog = $('appSettings'), menu = $('modelMenu'), trigger = $('chatSettings');
  const editor = $('modelDialog'), keyDialog = $('keyDialog');
  const temporary = new Map(); // Non-Windows compatibility only, never written to storage.
  let catalog, prefs, editing, keyService, listing, busy = false;
  const service = id => catalog.services.find(s => s.id===id);
  const model = id => catalog.models.find(m => m.id===id);
  const choices = id => catalog.models.filter(m => m.service_id===id);
  const hasKey = s => s.has_key || temporary.has(s.id);
  const ready = s => !s.needs_key || hasKey(s);
  const badge = s => s.key_error?'密钥不可用':s.has_key?'密钥已保存':temporary.has(s.id)?'本次已填写':s.needs_key?'待补充密钥':s.provider==='ollama'?'无需密钥':'添加密钥';
  const sessionAuth = id => temporary.has(id)?{api_key:temporary.get(id)}:{};
  const endpoint = s => ({provider:s.provider,base_url:s.base_url,service_id:s.id});
  const policy = () => catalog.persistent?
    'API 密钥保存在本机 Windows 凭据管理器。同一连接下的模型共用密钥。':
    '当前平台仅在此窗口中使用密钥。Windows 桌面版支持重启后自动读取。';
  const notice = (message,failed=false) => {
    stat('settingsNotice',message);
    $('settingsNotice').classList.toggle('pref-danger',failed);
  };
  function item(tag,cls,text=''){
    const node = textNode(tag,text);
    node.className = cls;
    return node;
  }
  function info(label,detail){
    const box = item('div','pref-info');
    box.append(textNode('strong',label),textNode('small',detail));
    return box;
  }
  function mark(s){
    return item('span','pref-mark '+s.provider,s.provider==='ollama'?'PC':'API');
  }
  async function post(route,body,signal,read){
    const response = await fetch('/api/'+route,{
      method:'POST',headers:{'Content-Type':'application/json','X-MossLab-SSH':token},
      body:JSON.stringify(body),signal
    });
    if(read)return read(response);
    const data=await response.json();
    if(!response.ok)throw Error(data.error||'请重试。');
    return data;
  }
  function selection(){
    const m=model(catalog.selected);
    return m?{...endpoint(service(m.service_id)),model:m.model,label:m.label}:null;
  }
  function accept(data){
    catalog=data;
    for(const id of temporary.keys())if(!service(id))temporary.delete(id);
    for(const el of document.querySelectorAll('.credentialPolicy'))el.textContent=policy();
  }
  async function load(project){
    const [data] = await Promise.all([post('chat/settings',{action:'list',project}),initial]);
    if(project!==active)return null;
    accept(data);
    return selection();
  }
  async function change(action,fields={},key=''){
    const project=active;
    if(busy)throw Error('正在保存设置，请稍候。');
    if(project && trigger.disabled)throw Error('请在当前对话完成后再修改模型。');
    busy=true;
    if(project)$('chatSend').disabled=true;
    try{
      if(key && catalog.persistent && key.length>2560)throw Error('Windows 凭据管理器最多可保存 2560 字节的 API 密钥。');
      if(key && !/^[!-~]+$/.test(key))throw Error('API 密钥不能包含空格或非英文符号。');
      const auth=key?(catalog.persistent?{api_key:key}:{needs_key:true}):{};
      const data=await post('chat/settings',{action,project:project||null,...fields,...auth});
      if(project!==active)return;
      accept(data);
      if(key && !catalog.persistent)temporary.set(fields.service_id||model(data.saved_id).service_id,key);
      if(action==='forget')temporary.delete(fields.service_id);
      if(project)projectChat.setModel(project,selection());
      if(!dialog.hidden)renderModels();
    }finally{busy=false;if(project && project===active)$('chatSend').disabled=false}
  }
  function complete(config,messages,signal,read){
    if(busy)throw Error('正在保存模型，请稍后再发送。');
    const s=service(config.service_id);
    if(!s||!ready(s)){
      if(s)openKey(s);
      throw Error('请先在“模型与密钥”中补充此连接的 API 密钥。');
    }
    return post('chat/complete',{...endpoint(s),model:config.model,messages,...sessionAuth(s.id),stream:!!read},signal,read);
  }
  function renderModels(){
    stat('modelScope',active?'所有课题共用模型列表，'+currentProject().name+' 单独记住上次选择。':'添加服务后，可为新课题指定默认模型。');
    const groups=$('modelGroups');
    groups.replaceChildren();
    if(!catalog.models.length){
      const empty=info('还没有添加模型','添加一个 OpenAI 兼容 API 或本机 Ollama 连接，即可在对话中选择模型。');
      empty.classList.add('pref-card');
      groups.append(empty);
    }
    for(const s of catalog.services){
      const card=item('div','pref-card pref-service');
      const head=item('div','pref-line pref-head');
      const manage=btn(badge(s),()=>openKey(s));
      manage.className='keyBadge';
      manage.title='管理 '+s.name+' 的 API 密钥';
      if(!ready(s))manage.classList.add('pref-danger');
      head.append(mark(s),info(s.name,s.base_url),manage);
      card.append(head);
      for(const m of choices(s.id)){
        const row=item('div','pref-line pref-model');
        row.append(info(m.label,m.model));
        if(active){
          if(m.id===catalog.selected)row.append(item('span','pref-current','使用中'));
          else row.append(btn('使用',()=>select(m)));
        }
        const edit=btn('编辑',()=>openEditor(m));
        edit.className='editModel';
        row.append(edit);
        card.append(row);
      }
      groups.append(card);
    }
    $('defaultModel').replaceChildren(new Option('手动选择',''),...catalog.models.map(m=>
      new Option(m.label+' · '+service(m.service_id).name,m.id)));
    $('defaultModel').value=catalog.default_id??'';
  }
  $('defaultModel').onchange=async e=>{
    try{
      await change('default',{id:Number(e.target.value)||null});
      notice('已更新新课题默认模型。');
    }catch(error){renderModels();notice(error.message,true)}
  };
  function closeMenu(){
    menu.hidden=true;
    trigger.setAttribute('aria-expanded','false');
  }
  async function select(m){
    const s=service(m.service_id);
    closeMenu();
    if(!ready(s)){openKey(s,m);return}
    try{
      await change('select',{id:m.id});
      if(!dialog.hidden)dismiss();
      if(tab==='chat')$('chatInput').focus();
    }catch(error){if(!dialog.hidden)notice(error.message,true);else stat('chatStatus',error.message)}
  }
  function toggleMenu(){
    if(!menu.hidden){closeMenu();return}
    if(!catalog.models.length){openEditor();return}
    menu.replaceChildren();
    for(const m of catalog.models){
      const s=service(m.service_id), option=btn('',()=>select(m));
      option.dataset.modelId=m.id;
      option.append(mark(s),info(m.label,s.name+' · '+m.model+(!ready(s)?' · 待补充密钥':'')));
      if(m.id===catalog.selected){
        option.setAttribute('aria-current','true');
        option.append(textNode('span','✓'));
      }
      menu.append(option);
    }
    const add=btn('＋ 添加模型',()=>{closeMenu();openEditor()});
    add.id='quickAddModel';
    menu.append(add,btn('管理模型与密钥',()=>openSettings('models')));
    menu.hidden=false;
    trigger.setAttribute('aria-expanded','true');
    menu.querySelector('[aria-current]')?.scrollIntoView({block:'nearest'});
  }
  trigger.onclick=toggleMenu;
  trigger.setAttribute('aria-controls','modelMenu');
  closeMenu();
  for(const name of ['pointerdown','focusin'])document.addEventListener(name,e=>{
    if(!menu.hidden&&!$('modelSwitcher').contains(e.target))closeMenu();
  });
  $('modelSwitcher').onkeydown=e=>{
    if(e.key==='Escape'&&!menu.hidden){closeMenu();trigger.focus();e.preventDefault();return}
    if(!['ArrowDown','ArrowUp'].includes(e.key))return;
    e.preventDefault();
    if(menu.hidden)toggleMenu();
    if(menu.hidden)return;
    const options=[...menu.children], start=options.indexOf(document.activeElement);
    options[start<0?(e.key==='ArrowDown'?0:options.length-1):
      (start+(e.key==='ArrowDown'?1:-1)+options.length)%options.length].focus();
  };
  function resetList(){
    listing?.abort();listing=null;
    $('listChatModels').disabled=false;
    $('modelChoices').replaceChildren();
    stat('modelStatus');
  }
  function changeService(){
    resetList();
    const s=service(Number($('chatService').value));
    $('newConnection').hidden=!!s;
    $('chatBase').required=!s;
    $('chatKey').value='';
    $('chatModel').value='';
    $('chatProvider').value=s?.provider||'openai';
    changeProvider();
    if(s){
      $('chatBase').value=s.base_url;
      stat('serviceDetail',s.base_url+' · '+badge(s));
    }else stat('serviceDetail','');
  }
  function changeProvider(){
    resetList();
    const local=$('chatProvider').value==='ollama';
    $('chatBase').value=local?'http://127.0.0.1:11434':'';
    $('chatBase').placeholder=local?'http://127.0.0.1:11434':'https://api.example.org/v1';
    stat('chatBaseHint',local?'不含 /api/chat。远端请使用 HTTPS 或 SSH 隧道。':'仅填写基础地址，不含 /chat/completions。远端请使用 HTTPS。');
    $('chatKey').value='';
    $('chatModel').value='';
  }
  function openEditor(m){
    editing=m;
    $('modelForm').reset();
    $('servicePicker').hidden=!catalog.services.length;
    editor.querySelector('label[for=chatModel]').textContent='模型 ID';
    $('aliasRow').hidden=$('serviceNameRow').hidden=false;
    $('chatService').replaceChildren(...catalog.services.map(s=>new Option(s.name+' · '+s.base_url,s.id)),new Option('＋ 新建服务连接',''));
    $('chatService').disabled=!!m;
    $('chatService').value=m?.service_id||model(catalog.selected)?.service_id||catalog.services[0]?.id||'';
    changeService();
    stat('modelTitle',m?'编辑模型':'添加模型');
    stat('editorHint',m?'编辑将对所有使用该模型的课题生效。更换服务地址请新建连接。':'可以直接填写模型 ID。获取模型列表不会发送课题内容。');
    $('chatKey').placeholder='无需鉴权的服务可留空';
    $('chatKey').maxLength=4096;
    $('chatModel').value=m?.model||'';
    $('modelAlias').value=m?.label===m?.model?'':m?.label||'';
    $('removeModel').hidden=!m;
    $('saveModelOnly').hidden=!active;
    stat('saveChatSettings',active?'保存并使用':'保存模型');
    editor.showModal();
    editor.scrollTop=0;
  }
  function readConnection(){
    const s=service(Number($('chatService').value));
    if(s)return endpoint(s);
    const config={provider:$('chatProvider').value,base_url:$('chatBase').value.trim().replace(/\/+$/,'')};
    projectChat.checkBase(config);
    return config;
  }
  $('chatService').onchange=changeService;
  $('chatProvider').onchange=changeProvider;
  $('chatBase').oninput=()=>{resetList();$('chatKey').value='';$('chatModel').value=''};
  $('chatKey').oninput=resetList;
  editor.onclose=()=>{resetList();$('chatKey').value=''};
  $('listChatModels').onclick=async()=>{
    resetList();
    const controller=listing=new AbortController();
    $('listChatModels').disabled=true;
    stat('modelStatus','正在读取模型列表…');
    try{
      const c=readConnection();
      const auth=c.service_id?sessionAuth(c.service_id):{api_key:$('chatKey').value.trim()};
      const {models}=await post('chat/models',{...c,...auth},controller.signal);
      if(listing!==controller)return;
      $('modelChoices').replaceChildren(...models.map(m=>new Option(m,m)));
      if(models.length&&!$('chatModel').value.trim())$('chatModel').value=models[0];
      stat('modelStatus',models.length?'找到 '+models.length+' 个模型，可在模型名称中选择或直接输入。':'未找到模型，请直接输入模型 ID。');
    }catch(e){if(listing===controller)stat('modelStatus',e.message+' 也可直接输入模型 ID。')}
    finally{if(listing===controller){listing=null;$('listChatModels').disabled=false}}
  };
  $('modelForm').onsubmit=async e=>{
    e.preventDefault();
    resetList();
    const form=e.target;
    form.inert=true;
    try{
      const c=readConnection(),use=!!active&&e.submitter!==$('saveModelOnly');
      const fields={...c,id:editing?.id,model:$('chatModel').value.trim(),label:$('modelAlias').value.trim(),use};
      if(!c.service_id){
        fields.name=$('serviceName').value.trim();
        if(catalog.services.some(s=>s.name===(fields.name||new URL(c.base_url).hostname))){
          throw Error('已有同名连接，请使用不同的连接名称或复用原连接。');
        }
      }
      await change('save',fields,$('chatKey').value.trim());
      editor.close();
      if(use){
        if(!dialog.hidden)dismiss();
        if(tab==='chat')$('chatInput').focus();
      }else if(!dialog.hidden)notice('模型已保存。');
      else stat('chatStatus','模型已保存，可在左上角切换。');
    }catch(err){stat('modelStatus',err.message)}
    finally{form.inert=false}
  };
  $('removeModel').onclick=async()=>{
    const last=choices(editing.service_id).length===1;
    const warning=last?'这是此连接的最后一个模型，连接和本机密钥也会移除。':'同一连接的其他模型和密钥会保留。';
    if(!confirm('从所有课题移除“'+editing.label+'”？'+warning+' 已有问答会保留。'))return;
    try{await change('delete',{id:editing.id});editor.close();notice('已移除模型，原有对话记录已保留。')}
    catch(e){stat('modelStatus',e.message)}
  };
  $('addModel').onclick=()=>openEditor();

  let pendingModel;
  function openKey(s,next){
    keyService=s;
    pendingModel=next;
    stat('keyName',s.name);
    stat('keyHost',s.base_url);
    stat('keyModels',choices(s.id).map(m=>m.label).join('、'));
    stat('keyPrompt',hasKey(s)?'更换密钥':'添加密钥');
    stat('keyNotice',s.key_error||'');
    $('forgetKey').hidden=!hasKey(s);
    $('replacementKey').value='';
    $('replacementKey').placeholder=hasKey(s)?'已保存 · 输入新密钥进行替换':'请输入 API 密钥';
    $('saveKey').textContent=catalog.persistent?'保存密钥':'本次使用';
    keyDialog.showModal();
    $('replacementKey').focus();
  }
  keyDialog.onclose=()=>{$('replacementKey').value=''};
  $('keyForm').onsubmit=async e=>{
    e.preventDefault();
    const key=$('replacementKey').value.trim();
    if(!key){stat('keyNotice','请填写有效密钥。');return}
    try{
      await change('key',{service_id:keyService.id},key);
      keyDialog.close();
      if(pendingModel)await select(pendingModel);
      else notice(catalog.persistent?'已保存，新密钥会在下一次请求时生效。':'密钥已在本窗口生效。');
    }catch(err){stat('keyNotice',err.message)}
  };
  $('forgetKey').onclick=async()=>{
    if(!confirm('移除此连接的密钥？所有共用此连接的模型都需要重新填写密钥。此操作不会在服务商处注销密钥。'))return;
    try{
      await change('forget',{service_id:keyService.id});
      keyDialog.close();
      notice('已移除密钥，保留连接和模型。');
    }catch(err){stat('keyNotice',err.message)}
  };
  for(const d of [dialog,editor,keyDialog])d.addEventListener('cancel',e=>{if(busy)e.preventDefault()});

  const media=matchMedia('(prefers-color-scheme: dark)');
  function applyTheme(){
    if(!prefs)return;
    const scene=window.mossThemeCenter?.resolvedTheme();
    const theme=scene||(prefs.theme==='auto'?(media.matches?'dark':'light'):prefs.theme);
    if(document.documentElement.dataset.theme===theme)return;
    document.documentElement.dataset.theme=theme;
    window.dispatchEvent(new Event('mossthemechange'));
  }
  media.addEventListener('change',()=>{if(prefs)applyTheme()});
  function applyLanguage(language,changed=false){
    const value=language==='en'?'en':'zh-CN';
    if(prefs)prefs.language=value;
    $('appLanguage').value=value;
    // Only an explicit, persisted change should notify the other windows.
    if(changed)window.mossLocale.set(value);
    else window.mossLocale.apply(value);
  }
  function preferences(data,languageChanged=false){
    prefs=data;
    window.mossKeys.apply(data.shortcuts);
    applyTheme();
    projectChat.setHistory(prefs.history);
    $('appTheme').value=window.mossThemeCenter?.following()?'scene':prefs.theme;
    $('navIconsOnly').checked=!!prefs.nav_icons_only;
    document.documentElement.dataset.navIcons=String(!!prefs.nav_icons_only);
    $('chatHistoryLimit').value=prefs.history;
    $('settingsBar').checked=prefs.status_bar;
    $('settingsCliAlerts').checked=prefs.cli_alerts!==false;
    if(workspace.figure_layout!==prefs.figure_layout)window.projectTerminal?.applyFigureLayout(prefs.figure_layout);
    syncFigureLayout(prefs.figure_layout);
    $('defaultFolder').value=prefs.default_location;
    workspace.default_location=prefs.default_location;
    if(workspace.terminal_status_bar!==prefs.status_bar){
      workspace.terminal_status_bar=prefs.status_bar;
      if(window.projectTerminal&&!$('desk').hidden)window.projectTerminal.layout();
    }
    applyLanguage(data.language,languageChanged);
  }
  function syncFigureLayout(value){
    workspace.figure_layout=value||'top';
    if(prefs)prefs.figure_layout=workspace.figure_layout;
    $('termFigureLayout').value=workspace.figure_layout;
  }
  const initial=post('preferences',{}).then(preferences).catch(()=>{});
  async function savePrefs(fields,control,propagate=false){
    control.disabled=true;
    try{
      preferences(await post('preferences',fields),!!fields.language);
      if(fields.theme)document.body.dispatchEvent(new Event('mosstermappearancechange'));
      if(fields.location)stat('defaultPath','当前默认位置　'+prefs.default_location);
      notice('设置已保存。');
    }catch(e){
      const path=$('defaultFolder').value;
      if(prefs)preferences(prefs);
      else if(fields.language)applyLanguage('zh-CN');
      if(fields.location)$('defaultFolder').value=path;
      notice(e.message,true);
      if(propagate)throw e;
    }finally{control.disabled=false}
  }
  $('navIconsOnly').onchange=e=>savePrefs({nav_icons_only:e.target.checked},e.target);
  $('appTheme').onchange=async e=>{
    const select=e.target;
    if(select.value!=='scene'&&!window.mossThemeCenter?.following())return savePrefs({theme:select.value},select);
    select.disabled=true;
    try{await window.mossThemeCenter.setTheme(select.value)}
    catch(err){notice(err.message,true)}
    finally{select.disabled=false}
  };
  $('appLanguage').onchange=e=>savePrefs({language:e.target.value},e.target);
  $('chatHistoryLimit').onchange=e=>savePrefs({history:Number(e.target.value)},e.target);
  const alertChannel=typeof BroadcastChannel==='function' ? new BroadcastChannel('mosslab-cli-alerts') : null;
  function syncAlerts(enabled){
    if(prefs)prefs.cli_alerts=enabled;
    $('settingsCliAlerts').checked=enabled;
    if(!enabled)window.dispatchEvent(new Event('mosslab:mute-cli'));
  }
  if(alertChannel)alertChannel.onmessage=({data})=>{if(typeof data==='boolean')syncAlerts(data)};
  $('settingsCliAlerts').onchange=async e=>{
    const el=e.target;
    await savePrefs({cli_alerts:el.checked},el);
    syncAlerts(el.checked);
    alertChannel?.postMessage(el.checked);
  };
  $('settingsBar').onchange=e=>savePrefs({status_bar:e.target.checked},e.target);
  $('termFigureLayout').onchange=e=>{
    if(active)window.projectTerminal.changeFigureLayout(e.target.value);
    else savePrefs({figure_layout:e.target.value},e.target);
  };
  $('defaultFolderForm').onsubmit=e=>{
    e.preventDefault();
    savePrefs({location:$('defaultFolder').value.trim()},e.submitter||$('defaultFolder'));
  };
  $('toChat').onclick=()=>{dismiss();choosePanel('chat');$('chatInput').focus()};
  // Keep the same settings controls when a terminal moves between windows.
  const sections=[...$('settingsNav').querySelectorAll('[data-pref]')];
  function renderHints(){
    const keys=window.mossKeys, keysBox=$('settingsHints');
    const names=$('settingsWorkspace').hidden
      ? ['fileSearch','terminalToggle','help'] : ['terminalTreeQuick','terminalToggle','terminalFocus','help'];
    const settings=item('div','pref-line');
    settings.append(textNode('span','显示设置'),textNode('kbd','Ctrl+,'));
    keysBox.replaceChildren(settings,...names.map(name=>{
      const row=item('div','pref-line');
      row.append(textNode('span',keys.title(name)),textNode('kbd',keys.label(name)));
      return row;
    }));
  }
  function updateAppearance(){
    const center=window.mossThemeCenter;
    $('settingsBackground').hidden=!center || !window.mossTerm;
    if(!$('settingsBackground').hidden){
      const {scene,art,image}=center.appearance();
      const background=$('mtPattern').value;
      const preset=background==='off'||!$('mtStrength').valueAsNumber?'off':
        background!=='forest'||image||$('mtBackgroundScope').value!=='workspace'?'':
        scene==='forest'&&art==='print'?'print':art==='ink'?scene:'';
      for(const b of dialog.querySelectorAll('[data-background]'))
        b.setAttribute('aria-pressed',String(b.dataset.background===preset));
    }
    const values=window.MossWorkbench?.get();
    for(const box of dialog.querySelectorAll('.pref-workbench'))box.hidden=!values;
    if(!values)return;
    window.MossTerminalAppearance.sync(values);
    for(const name of ['tone','ratio']){
      for(const b of dialog.querySelectorAll('[data-'+name+']'))
        b.setAttribute('aria-pressed',String(b.dataset[name]===String(values[name])));
    }
    for(const b of dialog.querySelectorAll('[data-ratio]'))b.disabled=!values.bound;
    $('settingsUnbound').hidden=values.bound;
    $('settingsResetWidths').disabled=!values.bound;
    const project=$('desk').hidden?null:currentProject();
    $('layoutScope').textContent=!project?'默认布局':project.id<0?'当前目录':'当前课题';
    $('layoutProject').textContent=project?.id<0?project.root:project?.name||'';
    const ratio=Math.round(values.ratio);
    $('settingsRatio').textContent=values.bound?ratio+' ∶ '+(100-ratio):'';
  }
  // Use the theme centre's display queue: this changes only the artwork, not
  // the selected UI palette, account, custom themes or day/night schedule.
  async function paintBackground(id){
    const patch={background:'off',workspaceForest:id!=='off'};
    if(patch.workspaceForest){
      patch.scene=id==='fern'?'fern':'forest';
      patch.art=id==='print'?'print':'ink';
      patch.backgroundGlobal=true;
      if(!$('mtStrength').valueAsNumber)patch.strength=42;
    }
    await window.mossTermAppearance.commit(patch);
  }
  for(const b of dialog.querySelectorAll('.pref-grid button')){
    b.onclick=async()=>{
      const {background,tone,ratio}=b.dataset;
      b.disabled=true;
      try{
        notice('');
        if(background)await paintBackground(background);
        else await window.MossWorkbench.update(tone?{tone}:{ratio:Number(ratio)});
      }catch(e){notice(e.message,true)}
      finally{b.disabled=false;updateAppearance()}
    };
  }
  $('settingsResetWidths').onclick=async()=>{
    notice('');
    try{await window.MossWorkbench.resetWidths()}
    catch(e){notice(e.message,true)}
  };
  const refresh=()=>{if(!dialog.hidden)updateAppearance()};
  document.addEventListener('moss-workbench-change',refresh);
  document.body.addEventListener('mosstermappearancechange',refresh);
  window.addEventListener('mosskeyschange',()=>{if(!dialog.hidden)renderHints()});
  function panel(section){
    notice('');
    // Keep old deep links valid without a second tab for the same controls.
    const group=section==='workspace'?'appearance':section==='context'?'models':section;
    for(const b of sections){
      const current=b.dataset.pref===group;
      $('pref-'+b.dataset.pref).hidden=!current || section==='workspace';
      if(current)b.setAttribute('aria-current','page');
      else b.removeAttribute('aria-current');
    }
    $('pref-workspace').hidden=section!=='workspace';
    if(section==='ssh'){
      window.projectTerminal.prepareSettings();
      const project=$('desk').hidden?null:currentProject();
      $('settingsConnection').hidden=!project?.root;
      $('settingsHost').textContent=project?.local_shell?'本机':project?.host||'';
      $('settingsPath').textContent=project?.root||'';
    }
    if(section==='general')renderHints();
    updateAppearance();
    $('settingsMain').scrollTop=0;
    if(section==='context')$('pref-context').scrollIntoView({block:'nearest'});
  }
  for(const b of sections)b.onclick=()=>panel(b.dataset.pref);
  document.addEventListener('DOMContentLoaded',()=>window.MossTerminalAppearance.controls(),{once:true});
  $('settingsBackdrop').onclick=()=>window.mossTermAppearance.open(dialog.ownerDocument);
  async function openTerminalText(owner=document){
    await openSettings('appearance',owner);
    if(dialog.hidden || dialog.ownerDocument!==owner || $('pref-appearance').hidden)return;
    $('terminalText').scrollIntoView({block:'start'});
    $('terminalFonts').querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
  }
  $('terminalFontSummary').onclick=()=>openTerminalText(dialog.ownerDocument);
  $('settingsWorkspace').onclick=()=>window.mossTerm.openLayout();
  $('settingsBack').onclick=()=>{
    if($('settingsNav').inert)return;
    panel('appearance');
    $('settingsWorkspace').focus();
  };
  $('settingsNav').onkeydown=e=>{
    if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
    const visible=sections.filter(b=>b.getClientRects().length);
    const index=visible.indexOf(e.target);
    if(index===-1)return;
    e.preventDefault();
    const n=e.key==='Home'?0:e.key==='End'?visible.length-1:
      (index+(['ArrowLeft','ArrowUp'].includes(e.key)?-1:1)+visible.length)%visible.length;
    visible[n].focus();
    visible[n].click();
  };
  // Keep one transient settings tab outside the terminal and file lists.
  // Switching away retains the section, scroll offset and unfinished edits.
  const strip=$('settingsTabStrip'), tabButton=$('settingsTab'), homeBar=$('settingsHomeBar');
  const mobile=$('mobileDialog'), frame=dialog.querySelector('.settings-frame');
  let opened=false, opening=0, backFocus=null, headerSize=null, mobileView=null;
  const covered=[];
  function expose(){
    for(const node of covered.splice(0))node.inert=false;
    headerSize?.disconnect();
    headerSize=null;
  }
  function pause(){
    if(dialog.hidden)return;
    dialog.hidden=true;
    tabButton.setAttribute('aria-selected','false');
    expose();
  }
  function resume(){
    const owner=dialog.ownerDocument;
    if(!opened || !dialog.hidden)return;
    const term=dialog.classList.contains('pref-terminal');
    const dock=term && !$('mtStage').hidden;
    const lab=!term && !$('desk').hidden && !$('desk').classList.contains('study-focus') &&
      !owner.querySelector('#termLive.expanded');
    const host=dock && !$('mtWorkspace').classList.contains('mt-zen')?$('termTabs'):lab?$('tabs'):homeBar;
    backFocus=owner.activeElement;
    strip.hidden=false;
    if(strip.parentNode!==host)host.append(strip);
    const container=dock?$('mtBody'):owner.body;
    if(dialog.parentNode!==container)container.append(dialog);
    if(lab){
      const header=$('desk').querySelector('.desk-top');
      const resize=()=>dialog.style.setProperty('--pref-top',Math.max(0,header.getBoundingClientRect().bottom)+'px');
      headerSize=new ResizeObserver(resize);
      headerSize.observe(header);
      resize();
    }else dialog.style.removeProperty('--pref-top');
    const blocked=dock?'#termPanes,.mt-deck':lab?'#desk > main,#terminal':'#landing,#mtHome,#desk,#mtWorkspace';
    for(const node of owner.querySelectorAll(blocked)){
      if(node.inert || node.contains(dialog) || node.contains(host))continue;
      node.inert=true;
      covered.push(node);
    }
    dialog.hidden=false;
    tabButton.setAttribute('aria-selected','true');
    strip.scrollIntoView({block:'nearest',inline:'nearest'});
    focusPage();
  }
  function focusPage(){
    const focus=frame.inert?tabButton:$('settingsNav').querySelector('[aria-current=page]');
    focus?.focus({preventScroll:true});
  }
  function closeMobile(force=false){
    if(!mobileView)return true;
    if(!force && !mobileView.canLeave())return false;
    mobileView.dispose();
    mobileView=null;
    mobile.hidden=true;
    $('mobileFoot').hidden=true;
    if(!force){
      $('settingsMain').scrollTop=0;
      $('termMobile').focus();
    }
    return true;
  }
  function openMobile(view){
    if(!opened || dialog.hidden)return;
    closeMobile(true);
    mobileView=view;
    $('pref-ssh').append(mobile);
    $('settingsDone').before($('mobileFoot'));
    mobile.hidden=$('mobileFoot').hidden=false;
    $('settingsMain').scrollTop=0;
    $('mobileClose').focus({preventScroll:true});
  }
  function dismiss(force=false){
    if(!opened)return true;
    if(!force && (busy || $('closeSettings').inert || !dialog.dispatchEvent(new Event('cancel',{cancelable:true}))))return false;
    if(!closeMobile(force))return false;
    const focused=!dialog.hidden;
    pause();
    ++opening;
    opened=false;
    frame.inert=false;
    strip.hidden=true;
    homeBar.append(strip);
    dialog.ownerDocument.body.append(dialog);
    if(focused && backFocus?.isConnected && !force)backFocus.focus({preventScroll:true});
    backFocus=null;
    dialog.dispatchEvent(new Event('close'));
    return true;
  }
  tabButton.onclick=resume;
  $('closeSettings').onclick=$('settingsDone').onclick=()=>dismiss();
  $('mobileClose').onclick=()=>closeMobile();
  async function openSettings(section='general',owner=document){
    if(opened){
      if(owner!==dialog.ownerDocument){
        dialog.ownerDocument.defaultView.focus();
        resume();
        return;
      }
      resume();
      if(section!=='general' && !$('settingsNav').inert)panel(section);
      return;
    }
    window.mossTerm?.placeDialog(dialog,owner);
    const term=window.mossTerm?.mounted && owner===$('mtWorkspace').ownerDocument;
    $('settingsWorkspace').hidden=!term;
    dialog.classList.toggle('pref-terminal',!!term);
    $('settingsHeading').textContent=term?'MossTerm 设置':'MossLab 设置';
    window.MossWorkbench?.bind($('desk').hidden?null:currentProject());
    for(const advanced of dialog.querySelectorAll('details[open]'))advanced.open=false;
    const generation=++opening;
    closeMenu();
    $('toChat').hidden=!active;
    panel(section);
    opened=frame.inert=true;
    resume();
    try{
      const [data,settings]=await Promise.all([
        post('chat/settings',{action:'list',project:active||null}),post('preferences',{})
      ]);
      if(generation!==opening)return;
      accept(data);
      $('addModel').disabled=$('defaultModel').disabled=false;
      preferences(settings);
      renderHints();
      updateAppearance();
      renderModels();
    }catch(e){
      if(generation!==opening)return;
      notice(e.message,true);
      $('addModel').disabled=!catalog;
      $('defaultModel').disabled=!catalog;
    }finally{
      if(generation===opening){
        frame.inert=false;
        if(!dialog.hidden)focusPage();
      }
    }
  }
  for(const button of [$('deskSettings'),$('landingSettings')]){
    button.hidden=false;
    button.onmousedown=e=>{if(e.button===0)e.preventDefault()};
    button.onclick=()=>openSettings();
  }
  for(const button of [$('termStartSettings'),$('termSettings')]){
    button.hidden=false;
    button.onclick=()=>openSettings('general',button.ownerDocument);
  }
  function attach(owner){
    const win=owner.defaultView;
    const onKey=e=>{
      if(e.defaultPrevented || e.isComposing || e.keyCode===229 || owner.querySelector('dialog:modal,:popover-open'))return;
      const ctrl=e.ctrlKey&&!e.altKey&&!e.shiftKey&&!e.metaKey;
      if(ctrl && (e.code==='Comma'||e.key===',')){
        e.preventDefault();e.stopPropagation();
        openSettings('general',owner);
        return;
      }
      if(dialog.hidden || dialog.ownerDocument!==owner)return;
      if(e.key==='Escape' || (ctrl && e.code==='KeyW')){
        e.preventDefault();e.stopPropagation();
        if(e.repeat)return;
        if(e.key==='Escape' && mobileView && !$('pref-ssh').hidden)closeMobile();
        else dismiss();
        return;
      }
      if(ctrl && e.code==='Backquote'){
        pause();
        return;
      }
      // Don't let the covered workspace treat a preference keystroke as
      // a global command, e.g. Alt+digit or Ctrl+W on the previous file.
      if(e.altKey && /^Digit[0-9]$/.test(e.code))e.stopPropagation();
    };
    function onNavigate(e){
      if(!opened || owner!==dialog.ownerDocument || strip.contains(e.target) || dialog.contains(e.target))return;
      if(e.target.closest('#mtSwitch,#mtDock,#mtReturnLab,#studyTerm,#backHome,#deskProjects button,#studyFocus')){
        if(!dismiss()){e.preventDefault();e.stopPropagation()}
      }else if(e.target.closest('#termTabs button,#mtSessions,#mtTabs button,#tabs [data-panel],#tree .remote-open,.mt-hide-console')){
        pause();
      }
    }
    win.addEventListener('keydown',onKey,true);
    owner.addEventListener('click',onNavigate,true);
    return ()=>{
      win.removeEventListener('keydown',onKey,true);
      owner.removeEventListener('click',onNavigate,true);
    };
  }
  attach(document);
  const label = t => choices(t.service_id).find(m=>m.model===t.model)?.label;
  async function saveShortcuts(shortcuts){
    await initial;
    const saved=await post('preferences',{shortcuts});
    if(prefs)prefs.shortcuts=saved.shortcuts;
    window.mossKeys.apply(saved.shortcuts);
    applyLanguage(saved.language);
  }
  async function syncLanguage(language){
    await initial;
    await savePrefs({language},$('appLanguage'),true);
    return prefs.language;
  }
  // The standalone appearance picker shares the same theme and media-query listener.
  // A read refreshes the theme after another workspace changed it on this device.
  async function syncTheme(theme){
    await initial;
    const data=await post('preferences',theme ? {theme} : {});
    if(!prefs)preferences(data);
    else {
      prefs.theme=data.theme;
      $('appTheme').value=window.mossThemeCenter?.following()?'scene':data.theme;
      applyTheme();
      applyLanguage(data.language);
    }
    return data.theme;
  }
  return {attach,close:dismiss,openMobile,get visible(){return !dialog.hidden},load,complete,closeMenu,label,syncFigureLayout,saveShortcuts,syncTheme,syncLanguage,openSettings,openTerminalText,refreshTheme:applyTheme,get preferredTheme(){return prefs?.theme}};
})();
