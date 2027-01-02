'use strict';

// The host owns connections and routing. The terminal, tree and preview keep
// their existing objects throughout a window change, including the live PTYs.
window.mossTerm=(()=>{
  const fragment=new URLSearchParams(location.hash.slice(1));
  const key=window.mossTerminalKey || fragment.get('terminal');
  const standalone=window.mossStartTerm || fragment.get('mode')==='mossterm';
  const nativeFrame=window.mossNativeFrame===true && window===window.top;
  delete window.mossNativeFrame;
  delete window.mossStartTerm;
  if(!key)return null;
  const child=window.mossSpace;
  delete window.mossSpace;
  const home=$('mtHome'), root=$('mtRoot'), host=$('mtHost'), form=$('mtForm');
  const frame=$('mtWorkspace'), body=$('mtBody'), server=$('server'), terminal=$('terminal');
  const title=document.title, defaults={local:'',ssh:''};
  const moves=new Map();
  let target=null, popup=null, pending=null, parked=null, local=false, version=0;
  let syncStyle, unlinkLocale, caption, busy=false, origin=null;
  const fields=serverCheck(host,root,'Term',$('mtStatus'),$('mtError'),
    [$('mtConnect'),$('mtLab'),$('mtSsh'),$('mtLocal'),$('mtCloseForm')]);
  const error=err=>{$('mtError').textContent=err.message};
  const mounted=()=>!frame.hidden;
  const element=id=>popup?.getElementById(id);
  async function command(action,p,fields={}){
    const payload={...fields,action};
    if(p)Object.assign(payload,{project:p.id,host:p.host,root:p.root});
    const res=await fetch('/api/mossterm',{method:'POST',keepalive:!!(fields.layout?.deck||fields.layout?.reading||fields.layout?.workRatio||fields.layout?.outlineWidth!==undefined),
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key},body:JSON.stringify(payload)});
    const data=await res.json();
    if(!res.ok)throw Object.assign(Error(data.error||'无法完成连接操作'),{sshSetup:data.ssh_setup===true});
    return data;
  }
  const display=command('display').catch(()=>({}));
  const spaces=createTermWorkspace({frame,command,display,child,key});
  function select(on){
    defaults[local?'local':'ssh']=root.value;
    local=on;
    fields.clear();
    $('mtLocal').setAttribute('aria-pressed',String(on));
    $('mtSsh').setAttribute('aria-pressed',String(!on));
    $('mtHostRow').hidden=$('mtCheck').hidden=on;
    host.required=!on;
    root.value=defaults[on?'local':'ssh'];
    root.placeholder=on?'/Users/…':'/data/projects';
    $('mtStartTitle').textContent=on?'本机工作空间':'连接服务器';
    $('mtRootLabel').textContent=on?'本机工作目录':'服务器工作目录';
    $('mtHelp').textContent=on?'在本机 Shell 中运行已安装的命令行工具。需要 Python 3，无需 SSH。':
      '使用本机 OpenSSH 配置。'+(canSetUpSsh?'首次连接可用密码配置免密登录。':'请先配置免密登录。');
  }
  function showForm(visible){
    form.hidden=!visible;
    $('mtHistory').hidden=visible;
    for(const [button,selected] of [[$('mtLocal'),local],[$('mtSsh'),!local]]){
      button.setAttribute('aria-expanded',String(visible&&selected));
    }
  }
  function chooseConnection(on){
    select(on);
    showForm(true);
    (on?root:host).focus();
  }
  $('mtLocal').onclick=()=>chooseConnection(true);
  $('mtSsh').onclick=()=>chooseConnection(false);
  $('mtCloseForm').onclick=()=>{
    fields.clear();showForm(false);
    $(local?'mtLocal':'mtSsh').focus();
  };
  form.addEventListener('keydown',e=>{
    if(e.key==='Escape')$('mtCloseForm').click();
  });
  async function run(task){
    if(busy || $('mtConnect').disabled)return;
    busy=true;fields.clear();fields.busy(true);
    $('mtRecent').inert=$('mtProjects').inert=true;
    try{await task()}catch(err){error(err)}
    finally{
      $('mtStatus').textContent='';
      $('mtRecent').inert=$('mtProjects').inert=false;
      fields.busy(false);busy=false;
    }
  }
  // Returning to the launcher can leave a linked project running in MossLab.
  // Only a switch to another binding should invoke MossLab's leave guards.
  function releaseParked(){
    if(!parked)return true;
    if(remoteFiles.busy()&&!confirm('下载还在进行。确定切换工作目录？'))return false;
    $('backHome').click();
    if($('landing').hidden)return false;
    $('landing').hidden=true;
    remoteFiles.cancelTransfer();
    parked=null;
    return true;
  }
  function recentList(list,items,project){
    list.replaceChildren();
    if(!items.length && !project)list.append(textNode('p','打开目录后，可以在这里再次连接。'));
    for(const p of items){
      const row=textNode('div',''),open=textNode('button','');
      row.className='mt-row';open.className='mt-recent';
      const name=project?p.name:p.root.split('/').filter(Boolean).at(-1)||'/';
      const path=(p.local_shell?'本机':p.host)+' · '+p.root;
      open.title=name+' · '+path;
      const icon=$(p.local_shell?'mtLocal':'mtSsh').querySelector('svg').cloneNode(true);
      open.append(icon,textNode('strong',name),textNode('small',path));row.append(open);
      open.onclick=()=>{
        if(busy || $('mtConnect').disabled)return;
        if(project)return run(async()=>{
          if(parked && p.id===parked.id && p.host===parked.host && p.root===parked.root){
            parked=null;
            mount();
            return;
          }
          if(!releaseParked())return;
          await openProject(p.id);
          if(!currentProject()?.root){home.hidden=true;document.title=title;return}
          mount();
        });
        select(!!p.local_shell);
        host.value=local?'':p.host;root.value=p.root;form.requestSubmit();
      };
      if(!project){
        const forget=textNode('button','×');
        forget.className='mt-forget';
        forget.title='从最近打开中移除 '+open.title;
        forget.setAttribute('aria-label',forget.title);
        forget.onclick=()=>run(async()=>{
          const notice=p.local_shell?'':' 若启用了 tmux，移除后将无法用该记录接回会话。';
          if(!confirm('移除 '+open.title+' 的连接记录？不会删除目录或文件。'+notice))return;
          recentList(list,(await command('forget',p)).targets,false);
        });
        row.append(forget);
      }
      list.append(row);
    }
  }
  function showHome(){
    const seq=++version, fromLab=!$('landing').hidden;
    document.title='MossTerm';
    $('landing').hidden=$('desk').hidden=true;
    showForm(false);
    home.hidden=false;
    run(async()=>{
      const [data,lab]=await Promise.all([command('list'),request('/api/workspace').catch(()=>null)]);
      if(seq!==version)return;
      if(lab&&!parked)workspace=lab;
      $('mtLocal').hidden=!data.local_supported;
      if(data.local_supported && !defaults.local)defaults.local=data.home;
      if(!local && !root.value)select(data.local_supported && (data.targets[0]?.local_shell ?? true));
      recentList($('mtRecent'),data.targets,false);
      const linked=(lab?.projects||[]).filter(p=>p.host && p.root).reverse();
      $('mtLinked').hidden=!linked.length;
      if(fromLab||parked)$('mtLinked').open=true;
      recentList($('mtProjects'),linked,true);
    });
  }
  form.onsubmit=e=>{
    e.preventDefault();
    run(async()=>{
      if(!releaseParked())return;
      const spec={root:root.value.trim(),host:host.value.trim()};
      $('mtStatus').textContent=local?'正在读取目录…':'正在连接并读取目录…';
      try{
        const result=local?await command('local',null,{root:spec.root}):
          await fields.save('connect',spec,(action,data)=>command(action,null,data));
        target=result.target;
        mount(result.page);
      }catch(err){
        showForm(true);
        throw err;
      }
    });
  };
  $('mtLab').onclick=()=>{
    version++;home.hidden=true;document.title=title;
    if(parked){
      parked=null;
      $('desk').hidden=false;
      choosePanel('terminal');
      return;
    }
    $('landing').hidden=false;
    loadProjects();
  };
  $('mtSwitch').prepend($('backHome').querySelector('.moss-mark').cloneNode(true));
  $('mtSwitch').onclick=()=>leaveWorkspace(false);
  $('mtReturnLab').onclick=()=>leaveWorkspace(true);
  function leaveWorkspace(toLab){
    if(!spaces.canLeave()||!remoteFiles.canLeave())return;
    if(!target){
      parked=currentProject();
      dock();
      remoteFiles.closePreview(true);
      showHome();
      return;
    }
    if(projectTerminal.connected()&&!confirm(projectTerminal.disconnectNotice()+'确定切换目录？'))return;
    if(remoteFiles.busy()&&!confirm('下载还在进行。确定切换工作目录？'))return;
    window.mtDock.unmount();
    remoteFiles.cancelTransfer();
    remoteFiles.closePreview(true);projectTerminal.leave();unmount();
    if(toLab)$('mtLab').click();
    else showHome();
  }
  function move(node,destination){
    if(!node)return;
    if(!moves.has(node)){
      const mark=document.createComment('MossTerm');
      node.before(mark);moves.set(node,mark);
    }
    destination.append(node);
  }
  // Shared dialogs should open in the window where the action originated.
  function placeDialog(node,doc){
    if(popup && !node.open && node.ownerDocument!==doc)move(node,doc.body);
  }
  const sidebar=mosstermSidebar(frame,command);
  function scriptOutput(show){
    frame.classList.toggle('mt-output',show);
    window.mtDock.scriptOutput(show);
  }
  $('mtScriptBack').onclick=()=>{
    scriptOutput(false);
    if(window.mtDock.back())return;
    $('fileView')?.querySelector('.mt-script-source')?.focus({preventScroll:true});
  };
  $('mtSearch').onclick=()=>window.openMossTermSearch($('mtSearch').ownerDocument);
  // Copy static styles and mirror lazy xterm/figure stylesheet loads only.
  // No application scripts, capability, terminal data or API keys are copied.
  function linkWindow(doc){
    const locale=window.mossLocale?.attach(doc),keys=window.mossSettings?.attach?.(doc);
    unlinkLocale=()=>{locale?.();keys?.()};
    const copy=node=>{
      if(node.matches?.('style,link[rel=stylesheet]'))doc.head.append(node.cloneNode(true));
    };
    const theme=()=>{
      doc.documentElement.dataset.theme=document.documentElement.dataset.theme||'light';
      window.mossThemeCenter?.mirror(doc);
      window.MossWorkbench?.mirror(doc);
    };
    theme();
    document.querySelectorAll('style,link[rel=stylesheet]').forEach(copy);
    syncStyle=new MutationObserver(records=>{
      for(const event of records)for(const node of event.addedNodes)copy(node);
      theme();
    });
    syncStyle.observe(document.head,{childList:true});
    syncStyle.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme','data-moss-scene','data-moss-tone','data-moss-presentation']});
    for(const id of ['termSessionsDialog','termRenameDialog','mobileDialog','codexCenter','termLimitNotice',
        'fileTransfer']){
      move($(id),doc.body);
    }
    projectTerminal.attachCopyListeners(doc.defaultView);
    doc.addEventListener('keydown',projectTerminal.terminalShortcut,true);
    doc.addEventListener('keydown',e=>{
      if(doc.querySelector('dialog:modal'))return;
      if(mossKeys.match(e,'help')){
        e.preventDefault();if(!e.repeat)mossShortcuts.open('terminal',doc);
      }else if(mossKeys.match(e,'codexCenter')&&!$('termCenter').hidden){
        e.preventDefault();if(!e.repeat)$('termCenter').click();
      }else if(mossKeys.match(e,'fileSearch')){
        e.preventDefault();if(!e.repeat)$('mtSearch').click();
      }
      if(!window.mtDock.enabled&&e.key==='Escape'&&!e.defaultPrevented&&
        !terminal.contains(e.target)&&remoteFiles.previewing())$('fileClose')?.click();
    });
    doc.addEventListener('click',e=>{
      if(e.target.closest?.('#fileSearchAgain,#projectFileSearch'))$('mtSearch').click();
    });
    doc.defaultView.addEventListener('pagehide',()=>{if(popup===doc)dock(false)},{once:true});
  }
  // Only the main Windows document receives the native flag. Ordinary
  // browsers, nested workspaces and preview windows keep their own chrome.
  function closeDetached(win){
    if(!win || win.closed)return;
    try{
      if(win.ipc?.postMessage){win.ipc.postMessage('close');return}
    }catch{}
    win.close();
  }
  function installCaption(doc,lab=false){
    const win=doc.defaultView;
    if(!nativeFrame || !win.ipc?.postMessage)return;
    const main=doc===document, kind=lab?'ml-native':'mt-native';
    const control=id=>doc.getElementById((lab?'lab':'mt')+id);
    const send=action=>{
      if(lab || (frame.ownerDocument===doc && (main || popup===doc)))
        win.ipc.postMessage(main?'mt-frame:'+action:action);
    };
    doc.body.classList.add(kind);
    const bar=lab?doc.querySelector('.desk-header'):doc.getElementById('mtBar');
    const close=control('WindowClose');
    close.title=main?'关闭窗口':'关闭独立窗口并收回终端';
    close.setAttribute('aria-label',close.title);
    const listeners=new AbortController(), options={signal:listeners.signal};
    control('Minimize').addEventListener('click',()=>send('minimize'),options);
    control('Maximize').addEventListener('click',()=>send('maximize'),options);
    close.addEventListener('click',()=>main?send('close'):dock(),options);
    function dragRegion(scope,nested=false){
      let origin;
      const blank=e=>{
        if(!e.isTrusted || e.button!==0 ||
          e.target.closest('button,input,textarea,select,a,[draggable=true],#mtCaption,.mt-doc-tab,.session-tab,.mt-console-strip'))return false;
        if(lab)return bar.contains(e.target);
        return !!e.target.closest('#mtBar,.mt-top-line') ||
          (nested && e.target===scope && e.clientY<bar.getBoundingClientRect().height);
      };
      scope.addEventListener('mousedown',e=>{
        origin=blank(e)?[e.clientX,e.clientY]:null;
      },options);
      scope.addEventListener('mousemove',e=>{
        if(!origin||!e.isTrusted||e.buttons!==1){origin=null;return}
        if(Math.hypot(e.clientX-origin[0],e.clientY-origin[1])<3)return;
        origin=null;send('drag');
      },options);
      scope.addEventListener('mouseup',()=>{origin=null},options);
      scope.addEventListener('dblclick',e=>{if(blank(e))send('maximize')},options);
    }
    dragRegion(lab?bar:frame);
    // Additional directories paint the middle of the same title row.
    // Bind their empty area in the owner, without exposing any IPC to them.
    if(main&&!lab)frame.addEventListener('load',e=>{
      const view=e.target;
      if(!view.matches?.('iframe.mt-child') || view.parentElement!==frame)return;
      const childDoc=view.contentDocument;
      if(!childDoc || childDoc.location.origin!==location.origin ||
        childDoc.location.pathname!=='/mossterm-space.html')return;
      const workspace=childDoc.getElementById('mtWorkspace');
      if(!workspace)return;
      childDoc.body.classList.add('mt-native-child');
      dragRegion(workspace,true);
    },{...options,capture:true});
    const edges=[];
    for(const edge of ['n','e','s','w','ne','nw','se','sw']){
      const handle=doc.createElement('div');
      handle.className='mt-edge mt-'+edge;
      handle.style.cursor=edge+'-resize';
      handle.setAttribute('aria-hidden','true');
      handle.addEventListener('mousedown',e=>{
        if(e.isTrusted&&e.button===0){e.preventDefault();send('resize-'+edge)}
      },options);
      edges.push(handle);
      doc.body.append(handle);
    }
    listeners.signal.addEventListener('abort',()=>{
      for(const el of edges)el.remove();
      doc.body.classList.remove(kind);
      if(!main)doc.documentElement.classList.remove('mt-maximized');
    },{once:true});
    return listeners;
  }

  // Both workspaces share the same Windows frame. Changing the active workspace
  // swaps only the controls, so a maximised or docked window keeps its bounds.
  if(nativeFrame&&window.ipc?.postMessage){
    const desk=$('desk'), controls=$('mtCaption').cloneNode(true);
    controls.id='labCaption';
    for(const button of controls.querySelectorAll('button'))button.id=button.id.replace(/^mt/,'lab');
    desk.querySelector('.desk-actions').append(controls);
    let visible=false, labCaption;
    function syncFrame(){
      const now=!desk.hidden;
      if(visible!==now){
        visible=now;
        window.ipc.postMessage(now?'mt-frame:enter':'mt-frame:leave');
        if(!now)document.documentElement.classList.remove('mt-maximized');
      }
      if(now&&!document.body.classList.contains('mt-only')){
        labCaption??=installCaption(document,true);
      }else if(labCaption){
        labCaption.abort();
        labCaption=null;
      }
    }
    const observer=new MutationObserver(syncFrame);
    observer.observe(desk,{attributes:true,attributeFilter:['hidden']});
    observer.observe(document.body,{attributes:true,attributeFilter:['class']});
    syncFrame();
  }
  function mount(page,doc){
    const p=currentProject();
    if(!p?.root||mounted())return;
    const win=doc?.defaultView||window;
    home.hidden=$('landing').hidden=true;
    $('desk').hidden=false;
    if(doc){
      popup=doc;
      doc.body.classList.add('mt-detached');
      linkWindow(doc);
      move(frame,doc.body);
    }else{
      document.body.classList.add('mt-only');
      move(frame,$('desk'));
    }
    const display=doc||document;
    display.body.classList.toggle('mt-local',!!p.local_shell);
    display.title='MossTerm · '+p.name;
    move(server,body);move(terminal,body);
    frame.hidden=terminal.hidden=server.hidden=false;
    caption=installCaption(display);
    $('mtDock').hidden=!!target;
    $('mtReturnLab').hidden=!target||!!child;
    $('mtKind').textContent=p.local_shell?'本机':'SSH · '+p.host;
    $('mtPath').textContent=$('mtPath').title=p.root;
    if(!remoteFiles.previewing() && (!server.querySelector('#tree details') || page || nasPanel?.selected()))renderTree(page);
    window.MossWorkbench.bind(p);
    sidebar.mount(p);
    move($('mtLocation'),$('termStatusBar'));
    $('termStatusBar').prepend($('mtLocation'));
    spaces.mount(p,!!doc);
    if(doc){
      // Keep the project window usable while the original controls live in the popup.
      if($('termLive').classList.contains('expanded'))$('termFocus').click();
      choosePanel('overview');
    }
    projectTerminal.show('terminal');
    window.mtDock.mount(p);
    win.requestAnimationFrame(()=>projectTerminal.layout());
  }
  function unmount(close=true){
    if(pending){closeDetached(pending);pending=null}
    if(!mounted())return;
    const win=popup?.defaultView;
    if($('appSettings')?.ownerDocument===frame.ownerDocument)window.mossSettings?.close(true);
    const returning=window.mtDock.unmount();
    spaces.unmount();
    if($('termLive').classList.contains('expanded'))$('termFocus').click();
    caption?.abort();caption=null;
    window.MossWorkbench.unbind();
    sidebar.unmount();
    syncStyle?.disconnect();
    unlinkLocale?.();unlinkLocale=null;
    if(popup)popup.querySelectorAll('dialog[open]').forEach(d=>d.close());
    for(const [node,mark] of [...moves].reverse())mark.replaceWith(node);
    moves.clear();popup=null;target=null;origin=null;
    document.body.classList.remove('mt-only','mt-local');
    frame.hidden=server.hidden=true;
    document.title=title;
    if(returning)projectTerminal.dock.resume(returning.tree,returning.focus);
    if(close)closeDetached(win);
  }
  // Inline switching borrows the live tree and PTYs, leaving the selected
  // project view (including its open desk tab and scroll position) in place.
  function openProjectWorkspace(){
    if(popup){popup.defaultView.focus();return true}
    if(pending||child||mounted()||!currentProject()?.root||$('desk').hidden)return false;
    if($('termLive').classList.contains('expanded'))$('termFocus').click();
    origin={
      section:document.querySelector('#tabs [data-panel][aria-current="page"]')?.dataset.panel||'overview',
      focus:document.activeElement,
      scroll:$('projectSummary').scrollTop
    };
    mount();
    return mounted();
  }
  function dock(close=true){
    const back=origin;
    unmount(close);
    if(back?.section==='overview'){
      projectTerminal.show('overview');
      $('projectSummary').scrollTop=back.scroll;
      window.focus();
      (back.focus?.isConnected && back.focus!==document.body ? back.focus : $('studyTerm'))?.focus({preventScroll:true});
      return;
    }
    choosePanel(back?.section||'terminal');
    window.focus();
    if(!back||back.section==='terminal')projectTerminal.focusTerminal();
  }
  $('mtDock').onclick=()=>dock();
  function detach(){
    if(pending||mounted())return;
    const p=currentProject();
    if(!p?.root){$('termBind').click();return}
    pending=window.open('/mossterm-window.html','_blank','popup,width=1190,height=800,resizable=yes');
    const child=pending;
    let attempts=0;
    function ready(){
      if(child!==pending)return;
      if(!child||child.closed||attempts++>150){
        pending=null;closeDetached(child);
        alert('未能打开 MossTerm 窗口，请允许本机弹出窗口后重试。');return;
      }
      try{
        if(child.location.href===location.origin+'/mossterm-window.html' && child.document.body){
          pending=null;
          if(currentProject()!==p||$('desk').hidden){closeDetached(child);return}
          mount(null,child.document);return;
        }
      }catch{pending=null;closeDetached(child);return}
      setTimeout(ready,30);
    }
    ready();
  }
  function route(section){
    if(!mounted())return false;
    if(popup){
      if(section==='terminal'||section==='server'){dock();if(section==='server')choosePanel('server');return true}
      return false;
    }
    if(section==='server')sidebar.show();
    else if(section==='terminal')projectTerminal.show('terminal');
    return true;
  }
  const launch=textNode('button','打开 MossTerm');
  launch.id='mtLaunch';launch.type='button';launch.onclick=showHome;
  launch.prepend($('terminalTab').querySelector('svg').cloneNode(true));
  $('createStart').after(launch);
  function addButton(id,before,label){
    const button=$('mtDetachButton').content.firstElementChild.cloneNode(true);
    button.id=id;button.onclick=detach;
    if(label)button.append(label);
    $(before).before(button);
  }
  addButton('mtDetachStart','termStartSettings','独立窗口');
  addButton('mtDetachLive','termFocus');

  // Keep the embedded drawer narrow enough to share the file page. Resolve
  // permissions and availability at open time, including CLI-only actions.
  const extra=textNode('button','···'), menuTools=document.createElement('div');
  extra.id='termDrawerMore';extra.type='button';extra.title='更多终端操作';
  extra.setAttribute('aria-label',extra.title);extra.setAttribute('aria-haspopup','true');
  menuTools.id='termDrawerTools';menuTools.setAttribute('popover','auto');
  $('termFocus').before(extra,menuTools);
  extra.onclick=()=>{
    menuTools.replaceChildren();
    for(const [id,label] of [['termCenter','会话中心'],
      ['termFigure','按路径查看文件'],['termExcerpt','摘录终端内容'],['termPasteImage','粘贴图片']]){
      const source=$(id);
      if(!source||source.hidden)continue;
      const item=textNode('button',label);
      item.type='button';item.disabled=source.disabled;item.title=source.title;
      item.onclick=()=>{menuTools.hidePopover();extra.focus({preventScroll:true});source.click()};
      menuTools.append(item);
    }
    menuTools.showPopover();
    const b=extra.getBoundingClientRect();
    menuTools.style.left=Math.max(4,b.right-menuTools.offsetWidth)+'px';
    menuTools.style.top=Math.max(4,b.top-menuTools.offsetHeight-4)+'px';
    menuTools.querySelector('button:enabled')?.focus({preventScroll:true});
  };
  window.addEventListener('pagehide',()=>{if(popup)unmount()});
  if(child){
    $('landing').hidden=true;
    document.addEventListener('DOMContentLoaded',async()=>{
      try{
        target=child.target;
        workspace=await request('/api/workspace');
        mount(child.page);
        child.ready();
      }catch{child.failure()}
    },{once:true});
  }else if(standalone){
    $('landing').hidden=true;
    document.addEventListener('DOMContentLoaded',showHome,{once:true});
  }
  return {command,display,element,route,openProjectWorkspace,scriptOutput,takeSpace:spaces.takeSpace,reveal:spaces.reveal,forwardTransfer:spaces.forwardTransfer,toggleZen:spaces.toggleZen,
    openLayout:spaces.openOptions,exitZen:spaces.exitZen,applyDisplay:spaces.applyDisplay,otherWork:spaces.otherWork,toggleTree:sidebar.toggle,resetTreeWidth:sidebar.resetWidth,previewPath:sidebar.previewPath,unmount,placeDialog,get target(){return target},
    get foreground(){return !mounted() || (!$('mtStage').hidden && !window.frameElement?.hidden)},
    get mounted(){return mounted()},get floating(){return !!popup}};
})();

// A path from an OSC report or a saved bookmark is only a lookup hint.
// Never construct remote requests, run cd, or resolve symlinks from it.
function mosstermRelative(root,path){
  if(typeof path!=='string'||!path.startsWith('/')||path.length>4096||
     /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(path))return null;
  const base=root.replace(/\/+$/,''), full=path.replace(/\/+$/,'');
  if(full===base)return '.';
  if(!full.startsWith(base+'/'))return null;
  const relative=full.slice(base.length+1);
  return relative.split('/').every(part=>part&&!part.startsWith('.'))?relative:null;
}

function mosstermSidebar(frame,command){
  const files=$('projectFiles'), list=$('tree'), menu=$('mtFileMenu'), button=$('mtTree');
  list.before($('mtFileTools').content);
  const close=$('mtTreeDone');
  // The location is also the root label until a subdirectory is selected.
  // Preserve the real details element, its lazy loader and the path dialog.
  const rootToggle=document.createElement('button');
  rootToggle.id='mtRootToggle';rootToggle.type='button';
  rootToggle.setAttribute('aria-controls','tree');
  rootToggle.setAttribute('aria-label',rootToggle.title='展开或收起根目录');
  const rootFolder=()=>list.querySelector(':scope > details');
  function syncRoot(){
    rootToggle.setAttribute('aria-expanded',String(!!rootFolder()?.open));
  }
  rootToggle.onclick=()=>rootFolder()?.querySelector('summary')?.click();
  list.addEventListener('toggle',e=>{if(e.target.parentNode===list)syncRoot()},true);
  const grip=$('mtGrip'), shade=$('mtShade'), follow=$('mtFollow'), note=$('mtTreeNote');
  let ctx, writes=Promise.resolve(), locating=0, hideTimer, followTimer;
  function message(text=''){
    clearTimeout(hideTimer);
    note.textContent=text;note.hidden=!text;
    if(text)hideTimer=setTimeout(()=>{note.hidden=true},5000);
  }
  function update(patch){
    const state=ctx;
    Object.assign(state.layout,patch);
    Object.assign(state.dirty,patch);
    writes=writes.then(()=>command('tree-layout',state.target,{layout:patch}))
      .catch(()=>{if(ctx===state)message('未能保存文件树设置，当前窗口仍可使用。')});
  }
  function width(px){
    if(px)frame.style.setProperty('--mt-width',px+'px');
    else frame.style.removeProperty('--mt-width');
    if(files.clientWidth)grip.setAttribute('aria-valuenow',String(files.offsetWidth));
  }
  function display(show){
    frame.classList.toggle('mt-tree-off',!show);
    frame.classList.toggle('mt-tree-on',show);
    const drawer=show&&ctx.compact.matches;
    const label=(show?'收起':'展开')+'文件树';
    button.setAttribute('aria-expanded',String(show));
    button.setAttribute('aria-label',label);
    const shortcuts=['terminalTreeQuick','terminalTree'].filter(id=>mossKeys.aria(id));
    const hint=' ('+shortcuts.map(mossKeys.label).join(' / ')+')';
    button.setAttribute('aria-keyshortcuts',shortcuts.map(mossKeys.aria).join(' '));
    button.title=label+hint;
    close.title='收起文件树'+hint;
    if(show)close.setAttribute('aria-keyshortcuts',button.getAttribute('aria-keyshortcuts'));
    shade.hidden=!drawer;
    if(!show){
      ++locating;
      if(files.contains(ctx.doc.activeElement))button.focus({preventScroll:true});
    }else{
      width(ctx.layout.width);
      scheduleFollow();
    }
  }
  function show(on=true){
    if(!ctx)return;
    if(!ctx.compact.matches)update({visible:on});
    display(on);
    if(on&&ctx.compact.matches)($('mtTreeMore')||close).focus({preventScroll:true});
  }
  function toggle(){
    if(frame.classList.contains('mt-zen')){window.mossTerm.exitZen();show(true);return}
    show(frame.classList.contains('mt-tree-off'));
  }
  function resize(){display(!ctx.compact.matches&&ctx.layout.visible)}
  button.onclick=toggle;
  shade.onclick=close.onclick=()=>{show(false);button.focus({preventScroll:true})};
  list.addEventListener('click',e=>{
    if(ctx?.compact.matches&&e.target.closest('.remote-open'))show(false);
  });
  function shortcut(e){
    if(!ctx||window.mossTerm?.foreground===false||e.defaultPrevented||e.isComposing||e.keyCode===229||ctx.doc.querySelector('dialog:modal,:popover-open'))return;
    const immersive=frame.classList.contains('mt-zen');
    const drawer=!immersive&&e.key==='Escape'&&!shade.hidden;
    const action=mossKeys.action(e);
    if(!drawer&&action!=='terminalTree'&&action!=='terminalTreeQuick')return;
    // xterm uses a hidden textarea. Capture the shortcut before it can become
    // a PTY byte, but keep editing commands in actual text inputs untouched.
    const terminal=e.target.closest?.('#termScreen .xterm textarea');
    if(!drawer&&!terminal&&e.target.closest?.('input,textarea,select,[contenteditable]'))return;
    e.preventDefault();e.stopPropagation();
    if(e.repeat)return;
    if(immersive){
      window.mossTerm.exitZen();
      show(true);
      return;
    }
    const restore=!shade.hidden&&ctx.returnFocus;
    ctx.returnFocus=ctx.compact.matches&&shade.hidden?terminal:null;
    toggle();
    if(restore?.isConnected)restore.focus({preventScroll:true});
  }
  window.addEventListener('mosskeyschange',()=>{
    if(ctx)display(frame.classList.contains('mt-tree-on'));
  });

  function setWidth(value,save){
    const px=value===null?null:Math.max(190,Math.min(560,Math.floor(ctx.win.innerWidth*.42),Math.round(value)));
    width(px);
    if(save)update({width:px});
  }
  grip.onpointerdown=e=>{
    if(e.button!==0||ctx.compact.matches)return;
    e.preventDefault();grip.setPointerCapture(e.pointerId);
  };
  grip.onpointermove=e=>{
    if(grip.hasPointerCapture(e.pointerId))setWidth(e.clientX-files.getBoundingClientRect().left,false);
  };
  grip.onpointerup=e=>{
    if(grip.hasPointerCapture(e.pointerId))setWidth(e.clientX-files.getBoundingClientRect().left,true);
  };
  grip.onpointercancel=()=>{if(ctx)width(ctx.layout.width)};
  grip.ondblclick=()=>setWidth(null,true);
  grip.onkeydown=e=>{
    if(!['ArrowLeft','ArrowRight','Home'].includes(e.key))return;
    e.preventDefault();
    setWidth(e.key==='Home'?null:files.offsetWidth+(e.key==='ArrowRight'?16:-16),true);
  };
  $('mtFold').onclick=()=>{
    ++locating;
    for(const node of list.querySelectorAll('details details[open]'))node.open=false;
    locationText(ctx.target,[]);
  };
  $('mtExpand').onclick=()=>{
    ++locating;
    for(const node of list.querySelectorAll('details')){
      if(treeEntries.get(node)?.loaded)node.open=true;
    }
  };

  function previewPath(paths){
    if(!ctx||paths.nas||paths.local||paths.lossy||paths.host!==ctx.target.host)return;
    ctx.selected=mosstermRelative(ctx.target.root,paths.absolute);
    if(!ctx.selected)return;
    list.querySelector('[data-mt-current]')?.removeAttribute('data-mt-current');
    for(const row of list.querySelectorAll('.remote-row')){
      const current=treeEntries.get(row)?.paths?.relative===ctx.selected;
      row.toggleAttribute('data-mt-current',current);
    }
    if(ctx.compact.matches&&!shade.hidden)show(false);
  }
  function highlight(item){
    list.querySelector('[data-mt-current]')?.removeAttribute('data-mt-current');
    item.setAttribute('data-mt-current','');
    item.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  // Listing pages hold 200 rows each. Bound I/O and cancel stale walks on
  // directory switch, refresh, manual collapse, or a newer navigation action.
  async function reveal(relative,automatic=false){
    const seq=++locating, root=list.querySelector(':scope > details');
    if(!root||!relative)return;
    const current=()=>ctx&&seq===locating&&list.contains(root);
    let item=root, prefix='', pages=automatic?0:5;
    const missing=()=>{if(!automatic&&current())message('找不到该路径，请刷新或在对应目录显示更多。')};
    const parts=relative==='.'?[]:relative.split('/');
    if(parts.length>(automatic?12:64))return missing();
    for(const name of parts){
      const parent=treeEntries.get(item);
      if(!parent?.expand)return missing();
      await parent.expand();
      if(!current())return;
      prefix=prefix?prefix+'/'+name:name;
      const find=()=>Array.from(item.lastElementChild.children).find(row=>{
        const paths=treeEntries.get(row)?.paths;
        return paths&&!paths.lossy&&paths.relative===prefix;
      });
      let child=find();
      while(!child&&pages-->0){
        const next=parent.more();
        if(!next)break;
        await next;
        if(!current())return;
        child=find();
      }
      if(!child)return missing();
      item=child;
    }
    if(!current())return;
    const info=treeEntries.get(item);
    if(automatic&&!info.expand)return;
    if(info.expand)info.expand();
    treeEntries.get(item.closest('details'))?.showLocation();
    highlight(item.matches('details')?item.firstElementChild:item);
  }
  $('mtLocate').onclick=()=>{
    if(ctx.selected)reveal(ctx.selected);
    else message('请先在当前工作目录中预览文件。');
  };
  function scheduleFollow(){
    clearTimeout(followTimer);
    if(!ctx?.layout.follow||!frame.classList.contains('mt-tree-on'))return;
    ++locating;
    followTimer=setTimeout(()=>{
      const path=projectTerminal.activeDirectory?.();
      if(ctx?.layout.follow&&frame.classList.contains('mt-tree-on'))
        reveal(mosstermRelative(ctx.target.root,path),true);
    },350);
  }
  window.addEventListener('mossdirectorychange',scheduleFollow);
  function updateFollow(){
    const enabled=ctx.layout.follow;
    follow.setAttribute('aria-pressed',String(enabled));
    follow.title=enabled?'正在跟随 Shell，点击固定当前目录':'固定当前目录，点击跟随 Shell';
  }
  follow.onclick=()=>{
    ++locating;
    update({follow:!ctx.layout.follow});updateFollow();
    if(ctx.layout.follow){
      if(!mosstermRelative(ctx.target.root,projectTerminal.activeDirectory?.()))
        message('等待 Shell 报告工作目录内的路径。');
      scheduleFollow();
    }else message('已固定文件树，不再跟随 Shell。');
  };

  const choices=$('mtChoices');
  function option(label,action,isPath=false){
    const choice=textNode('button',label);
    if(isPath)choice.translate=false;
    choice.type='button';
    choice.onclick=()=>{menu.close();action()};
    choices.append(choice);
  }
  function popup(title,x,y){
    $('mtMenuTitle').textContent=title;
    menu.showModal();
    menu.style.left=Math.max(6,Math.min(x,ctx.win.innerWidth-menu.offsetWidth-6))+'px';
    menu.style.top=Math.max(6,Math.min(y,ctx.win.innerHeight-menu.offsetHeight-6))+'px';
  }
  menu.onclick=e=>{
    if(e.target===menu)menu.close();
  };
  function star(path){
    const old=ctx.layout.favorites;
    const next=old.includes(path)?old.filter(saved=>saved!==path):[...old,path];
    const bytes=s=>new TextEncoder().encode(s).length;
    if(next.length>24||bytes(path)>4096||bytes(JSON.stringify(next))>64000)
      return message('最多收藏 24 项，路径总长度不能超过 64 KB。');
    update({favorites:next});
    message(next.length>old.length?'已收藏':'已取消收藏');
  }
  $('mtFavorites').onclick=e=>{
    const box=($('mtTreeMore')||e.currentTarget).getBoundingClientRect();
    choices.replaceChildren();
    for(const path of ctx.layout.favorites){
      option(path,()=>reveal(path),true);
      option('移除收藏',()=>star(path));
    }
    if(!ctx.layout.favorites.length)option('右键单击文件或目录即可收藏',()=>{});
    menu.classList.add('mt-stars');
    popup('收藏',box.left,box.bottom);
  };
  list.addEventListener('contextmenu',e=>{
    if(!ctx||!ctx.ready)return;
    const row=e.target.closest('summary,.remote-row');
    if(!row)return;
    const item=row.matches('summary')?row.parentElement:row;
    const info=treeEntries.get(item);
    if(!info||info.paths.nas)return;
    e.preventDefault();
    const {paths}=info, relative=paths.relative;
    choices.replaceChildren();menu.classList.remove('mt-stars');
    if(!info.expand){
      option('预览',()=>row.querySelector('.remote-open').click());
      if(window.mtDock.enabled&&!paths.lossy&&relative!=='.'&&mosstermRelative(ctx.target.root,paths.absolute)===relative){
        const open=row.querySelector('.remote-open');
        option('在右侧打开',()=>window.mtDock.openBeside(relative,open,'right'));
        option('在下方打开',()=>window.mtDock.openBeside(relative,open,'bottom'));
        option('在独立窗口打开',()=>window.mtDock.openBeside(relative,open,'window'));
      }
      option('下载',()=>row.querySelector('.remote-save').click());
    }
    option('查看并复制路径',()=>remoteFiles.showPaths(paths,frame.ownerDocument));
    if(!paths.lossy&&relative!=='.'&&mosstermRelative(ctx.target.root,paths.absolute)===relative){
      option(ctx.layout.favorites.includes(relative)?'取消收藏':'添加到收藏',()=>star(relative));
      option('插入当前 Codex 草稿',()=>{
        if(!projectTerminal.insertTreePath?.(paths.absolute))
          return message('请先切换到已连接的 Codex 会话。');
        if(ctx.compact.matches)show(false);
      });
    }
    popup(relative,e.clientX,e.clientY);
  });

  function mount(project){
    const doc=frame.ownerDocument, win=doc.defaultView;
    const {id,host,root}=project;
    const state=ctx={doc,win,compact:win.matchMedia('(max-width:760px)'),target:{id,host,root,local_shell:project.local_shell},
      layout:{visible:true,width:null,follow:false,favorites:[]},dirty:{}};
    $('treeLocation').before(rootToggle);syncRoot();
    message();resize();updateFollow();
    state.compact.addEventListener('change',resize);
    doc.addEventListener('keydown',shortcut,true);
    $('mtFavorites').disabled=true;
    writes.then(()=>command('tree-layout',state.target)).then(saved=>{
      if(state!==ctx)return;
      state.layout={...state.layout,...saved,...state.dirty};
      if(!state.compact.matches)resize();
      updateFollow();scheduleFollow();
    }).catch(()=>{
      if(ctx===state)message('无法读取文件树偏好，已使用默认布局。');
    }).finally(()=>{
      if(ctx===state){state.ready=true;$('mtFavorites').disabled=false}
    });
  }
  function unmount(){
    rootToggle.remove();
    ++locating;clearTimeout(followTimer);
    if(menu.open)menu.close();
    ctx.compact.removeEventListener('change',resize);
    ctx.doc.removeEventListener('keydown',shortcut,true);
    ctx=null;
  }
  return {toggle,show,previewPath,mount,unmount,resetWidth(){if(!ctx)return false;setWidth(null,true);return true}};
}
