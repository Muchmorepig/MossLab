'use strict';

// The host owns connections and routing. The terminal, tree and preview keep
// their existing objects throughout a window change, including the live PTYs.
window.mossTerm=(()=>{
  const fragment=new URLSearchParams(location.hash.slice(1));
  const key=window.mossTerminalKey || fragment.get('terminal');
  const standalone=window.mossStartTerm || fragment.get('mode')==='mossterm';
  delete window.mossStartTerm;
  if(!key)return null;
  const home=$('mtHome'), root=$('mtRoot'), host=$('mtHost'), form=$('mtForm');
  const frame=$('mtWorkspace'), body=$('mtBody'), server=$('server'), terminal=$('terminal');
  const title=document.title, defaults={local:'',ssh:''};
  const moves=new Map();
  let target=null, popup=null, pending=null, local=false, version=0;
  let syncStyle, resize, compact, busy=false;
  const fields=serverCheck(host,root,'Term',$('mtStatus'),$('mtError'),
    [$('mtConnect'),$('mtLab'),$('mtSsh'),$('mtLocal')]);
  const error=err=>{$('mtError').textContent=err.message};
  const mounted=()=>!frame.hidden;
  const element=id=>popup?.getElementById(id);
  async function command(action,p,fields={}){
    const payload={...fields,action};
    if(p)Object.assign(payload,{project:p.id,host:p.host,root:p.root});
    const res=await fetch('/api/mossterm',{method:'POST',
      headers:{'Content-Type':'application/json','X-MossLab-SSH':key},body:JSON.stringify(payload)});
    const data=await res.json();
    if(!res.ok)throw Object.assign(Error(data.error||'无法完成连接操作'),{sshSetup:data.ssh_setup===true});
    return data;
  }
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
    $('mtRootLabel').textContent=on?'本机工作目录':'服务器工作目录';
    $('mtHelp').textContent=on?'在此电脑上使用 Shell 和已安装的 Codex。需要 Python 3，无需 SSH。':
      '使用本机 OpenSSH 配置。'+(canSetUpSsh?'首次连接可用密码配置免密登录。':'请先配置免密登录。');
  }
  $('mtLocal').onclick=()=>select(true);
  $('mtSsh').onclick=()=>select(false);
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
  function recentList(list,items,project){
    list.replaceChildren();
    if(!items.length && !project)list.append(textNode('p','打开目录后，可以在这里再次连接。'));
    for(const p of items){
      const row=textNode('div',''),open=textNode('button','');
      row.className='mt-row';open.className='mt-recent';
      const name=project?p.name:p.local_shell?'本机':p.host;
      const path=project?p.host+' · '+p.root:p.root;
      open.title=name+' · '+path;
      open.append(textNode('strong',name),textNode('small',path));row.append(open);
      open.onclick=()=>{
        if(busy || $('mtConnect').disabled)return;
        if(project)return run(async()=>{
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
    const seq=++version;
    document.title='MossTerm';
    $('landing').hidden=$('desk').hidden=true;
    home.hidden=false;
    run(async()=>{
      const [data,lab]=await Promise.all([command('list'),request('/api/workspace')]);
      if(seq!==version)return;
      workspace=lab;
      $('mtLocal').hidden=!data.local_supported;
      if(data.local_supported && !defaults.local)defaults.local=data.home;
      if(!local && !root.value)select(data.local_supported && (data.targets[0]?.local_shell ?? true));
      recentList($('mtRecent'),data.targets,false);
      const linked=lab.projects.filter(p=>p.host && p.root).reverse();
      $('mtProjectsTitle').hidden=!linked.length;
      recentList($('mtProjects'),linked,true);
    });
  }
  form.onsubmit=e=>{
    e.preventDefault();
    run(async()=>{
      const spec={root:root.value.trim(),host:host.value.trim()};
      $('mtStatus').textContent=local?'正在读取目录…':'正在连接并读取目录…';
      const result=local?await command('local',null,{root:spec.root}):
        await fields.save('connect',spec,(action,data)=>command(action,null,data));
      target=result.target;
      mount(result.page);
    });
  };
  $('mtLab').onclick=()=>{
    version++;home.hidden=true;$('landing').hidden=false;
    document.title=title;loadProjects();
  };
  $('mtSwitch').onclick=()=>{
    if(projectTerminal.connected()&&!confirm(projectTerminal.disconnectNotice()+'确定切换目录？'))return;
    if(remoteFiles.busy()&&!confirm('下载还在进行。确定切换工作目录？'))return;
    remoteFiles.closePreview();projectTerminal.leave();unmount();showHome();
  };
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
  function tree(show){
    frame.classList.toggle('mt-tree-off',!show);
    frame.classList.toggle('mt-tree-on',show);
    $('mtTree').setAttribute('aria-expanded',String(show));
  }
  function toggleTree(){tree(frame.classList.contains('mt-tree-off'))}
  $('mtTree').onclick=toggleTree;
  $('mtSearch').onclick=()=>window.openMossTermSearch($('mtSearch').ownerDocument);
  body.addEventListener('click',e=>{
    if(compact?.matches && e.target.closest('.remote-open,#termLive,#termStart'))tree(false);
  });
  // Copy static styles and mirror lazy xterm/figure stylesheet loads only.
  // No application scripts, capability, terminal data or API keys are copied.
  function linkWindow(doc){
    const copy=node=>{
      if(node.matches?.('style,link[rel=stylesheet]'))doc.head.append(node.cloneNode(true));
    };
    const theme=()=>doc.documentElement.dataset.theme=document.documentElement.dataset.theme||'light';
    theme();
    document.querySelectorAll('style,link[rel=stylesheet]').forEach(copy);
    syncStyle=new MutationObserver(records=>{
      for(const event of records)for(const node of event.addedNodes)copy(node);
      theme();
    });
    syncStyle.observe(document.head,{childList:true});
    syncStyle.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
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
      if(e.key==='Escape'&&!doc.querySelector('dialog:modal')&&remoteFiles.previewing())$('fileClose').click();
    });
    doc.addEventListener('click',e=>{
      if(e.target.closest?.('#fileSearchAgain,#projectFileSearch'))$('mtSearch').click();
    });
    doc.defaultView.addEventListener('pagehide',()=>{if(popup===doc)dock(false)},{once:true});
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
    $('mtSwitch').hidden=!target;
    $('mtDock').hidden=!!target;
    $('mtKind').textContent=p.local_shell?'本机':'SSH · '+p.host;
    $('mtPath').textContent=$('mtPath').title=p.root;
    compact=win.matchMedia('(max-width:760px)');
    resize=()=>tree(!compact.matches);
    compact.addEventListener('change',resize);resize();
    if(!remoteFiles.previewing() && (!server.querySelector('#tree details') || page || nasPanel?.selected()))renderTree(page);
    if(doc){
      // Keep the project window usable while the original controls live in the popup.
      if($('termLive').classList.contains('expanded'))$('termFocus').click();
      choosePanel('overview');
    }
    projectTerminal.show('terminal');
    win.requestAnimationFrame(()=>projectTerminal.layout());
  }
  function unmount(close=true){
    if(pending){pending.close();pending=null}
    if(!mounted())return;
    const win=popup?.defaultView;
    if($('termLive').classList.contains('expanded'))$('termFocus').click();
    compact.removeEventListener('change',resize);
    syncStyle?.disconnect();
    if(popup)popup.querySelectorAll('dialog[open]').forEach(d=>d.close());
    for(const [node,mark] of [...moves].reverse())mark.replaceWith(node);
    moves.clear();popup=null;target=null;compact=null;
    document.body.classList.remove('mt-only','mt-local');
    frame.hidden=server.hidden=true;
    document.title=title;
    if(close && win && !win.closed)win.close();
  }
  function dock(close=true){
    unmount(close);choosePanel('terminal');
    window.focus();projectTerminal.focusTerminal();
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
        pending=null;child?.close();
        alert('未能打开 MossTerm 窗口，请允许本机弹出窗口后重试。');return;
      }
      try{
        if(child.location.href===location.origin+'/mossterm-window.html' && child.document.body){
          pending=null;
          if(currentProject()!==p||$('desk').hidden){child.close();return}
          mount(null,child.document);return;
        }
      }catch{pending=null;child.close();return}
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
    if(section==='server')tree(true);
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
  window.addEventListener('pagehide',()=>{if(popup)unmount()});
  if(standalone){
    $('landing').hidden=true;
    document.addEventListener('DOMContentLoaded',showHome,{once:true});
  }
  return {command,element,route,toggleTree,unmount,placeDialog,get target(){return target},
    get mounted(){return mounted()},get floating(){return !!popup}};
})();
