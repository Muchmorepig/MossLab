'use strict';

// Device preferences and gallery selection are independent. Preserve the
// user's manual theme while following the light of a landscape.
window.mossThemeCenter=(()=>{
  const plants=['moss','ginkgo','bamboo','fern'];
  const gallery=[
   ['stars','星空','Milky Way','#101e38 #394d79 #868ab5 #d1d7ec'],
   ['moss','微苔','Moss','#173f35 #597c41 #a4b364 #f1ebbf'],
   ['ginkgo','银杏','Ginkgo','#494635 #ae7431 #e2ac4a #fbe8b9'],
   ['bamboo','竹林','Bamboo','#143931 #3f7466 #98bb9d #e5efcd'],
   ['fern','蕨影','Fern','#193e38 #427569 #86af86 #d1ddbc'],
   ['forest','山林','Forest','#214a43 #649082 #a4bdb2 #e7ebdc'],
   ['sea','瀚海','Ocean','#425b68 #8aa5aa #dfb398 #f6e3bd'],
   ['aurora','极光','Aurora','#0a303b #27616a #58ac94 #b1dab0'],
   ['dune','流沙','Dunes','#985846 #c48059 #e9b782 #f6e5bd'],
   ['snow','雪原','Snowfield','#415a7a #99b5cc #dbdfe3 #f9d2c7']
  ].map(([id,name,en,sw])=>({id,name,en,palette:sw.split(' ')}));

  const glyphs={
    palette:'M18.6 15.2a3.8 3.8 0 0 0 3-4C21.4 6 17.5 2.8 12 2.8a9.4 9.4 0 0 0 0 18.8c2.4 0 3.1-1.4 2.1-3.2-1.4-2.1-.2-3.2 1.9-3.2ZM7 11h.4M10 7.5h.4M15.2 7.8h.4M18 11h.4',
    monitor:'M2 4H22V17H2ZM9 21h6M12 17v4',
    terminal:'M3 4H21V20H3ZM7 9l3 3-3 3M13 15h4',
    plus:'M5 12h14M12 5v14',
    x:'M6 6l12 12M18 6 6 18',
    check:'m4 12 5 5L20 6',
    left:'m15 6-6 6 6 6',
    right:'m9 6 6 6-6 6',
    heart:'M12 21 4 13C-2 6 6 0 12 7 18 0 26 6 20 13Z',
    sliders:'M4 6h7m4 0h5M4 12h2m4 0h10M4 18h10m4 0h2M15 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M10 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    folder:'M2 6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2ZM2 9h20',
    file:'M5 3H15L19 7V21H5ZM14 3v5h5',
    clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 6v6l4 2',
    play:'m6 3 14 9L6 21Z',
    max:'M3 8V3h5M16 3h5v5M3 16v5h5M16 21h5v-5',
    refresh:'M20 10a8 8 0 1 0-.4 6M20 4v6h-6',
    moon:'M20.9 14a9.1 9.1 0 0 1-11-11A9.3 9.3 0 1 0 20.9 14Z',
    sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v3m0 16v3M1 12h3m16 0h3M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2',
    dawn:'M2 17h20M5 21h14M6 17a6 6 0 0 1 12 0M12 8V2M9 5l3-3 3 3M4 9l2 2m12 0 2-2',
    dusk:'M2 17h20M5 21h14M6 17a6 6 0 0 1 12 0M12 8V2M9 5l3 3 3-3M4 9l2 2m12 0 2-2',
    gallery:'M3 4H21V20H3ZM3 17l6-7 6 7 3-3 3 3M17 8a1.4 1.4 0 1 0 0 .1',
    trash:'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7'
  };
  function icon(name,size=18){return `<svg class="ic" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${glyphs[name]}"/></svg>`}


  const byId=id=>gallery.find(g=>g.id===id);
  const command=(action,fields)=>window.mossTerm.command(action,null,fields);
  const commit=layout=>window.mossTermAppearance.commit(layout);
  const dark=()=>['dark','one-dark-pro','night-flat'].includes(document.documentElement.dataset.theme);
  const defaults={scene:'forest',art:'ink',forestMode:'theme',followScene:false,
    strength:42,workspaceForest:true,backgroundGlobal:true,background:'off'};
  let state={...defaults},saved=[],favorites=new Set(),active=null,photo='',pendingId='';
  let dialog,resize,filter='all',view='hub',english=false,clock;
  const t=(cn,en)=>english?en:cn;
  const label=item=>item.id.startsWith('custom:')?item.name:t(item.name,item.en);
  const lookup=id=>byId(id)||saved.find(x=>x.id===id);
  const following=()=>state.followScene===true;
  const current=()=>active||byId(state.scene)||byId('forest');
  const appearance=(time=state.forestMode)=>{
    if(state.forestMode!==time){
      state.forestMode=time;
      refresh();
    }
    return {scene:active?.scene||current().id,art:state.art,image:photo,followScene:following()};
  };
  function resolvedTheme(){
    if(!following())return null;
    return window.mossForest.isNight(appearance(),state.forestMode,false)?'dark':'light';
  }
  function mirror(doc){
    const root=doc.documentElement,colors=active?.palette;
    const name=following()?(photo?'photo':active?.scene||current().id):'';
    // Warm and Night pin brightness, not the photo's accent colors.
    const tone=colors?colors.join(' '):'';
    if(root.dataset.mossScene!==name)root.dataset.mossScene=name;
    if(root.dataset.mossTone!==tone)root.dataset.mossTone=tone;
    if(tone){
      root.style.setProperty('--mt-tone-light',colors[0]);
      root.style.setProperty('--mt-tone-dark',colors[4]);
    }else{
      root.style.removeProperty('--mt-tone-light');
      root.style.removeProperty('--mt-tone-dark');
    }
  }
  function refresh(){
    mirror(document);
    window.mossSettings?.refreshTheme?.();
    const value=following()?'scene':window.mossSettings?.preferredTheme;
    if(value)for(const id of ['appTheme','mtTheme']){
      const el=$(id);
      if(el)el.value=value;
    }
  }
  async function catalog(){
    const list=await command('themes');
    saved=list.saved;
    favorites=new Set(list.favorites);
  }
  const imageFor=async item=>item.mode==='colors'?'':(await command('theme-image',{id:item.id})).image;
  // Fetch a photo only when it is in use. Keep bytes out of the display
  // object, workspace history, DOM attributes and connection messages.
  function receive(value,draw){
    state={...defaults,...value};
    const id=state.scene;
    if(active?.id!==id){active=null;photo=''}
    if(!id.startsWith('custom:'))pendingId='';
    else if(!active&&pendingId!==id){
      pendingId=id;
      (async()=>{
        if(!lookup(id))await catalog();
        const item=lookup(id);
        if(!item)return;
        const image=await imageFor(item);
        if(state.scene!==id)return;
        active=item;photo=image;
        refresh();draw();render();
      })().catch(report).finally(()=>{if(pendingId===id)pendingId=''});
    }
    refresh();
  }
  async function setTheme(theme){
    if(theme!=='scene')await window.mossSettings.syncTheme(theme);
    try{await commit({followScene:theme==='scene'})}
    finally{refresh()}
  }
  async function select(id){
    const item=lookup(id);
    if(!item)return;
    const layout={scene:id,art:state.art,workspaceForest:true,background:'off',followScene:true,
      forestMode:state.forestMode==='theme'?'base':state.forestMode};
    if(!state.strength)layout.strength=defaults.strength;
    if(item.mode){
      const image=await imageFor(item);
      Object.assign(layout,{forestMode:item.forestMode,strength:item.strength,
        art:item.art,followScene:item.theme==='scene'});
      if(!layout.followScene)await window.mossSettings.syncTheme(item.theme);
      const prior=active,oldPhoto=photo;
      active=item;photo=image;
      try{await commit(layout)}
      catch(error){active=prior;photo=oldPhoto;refresh();throw error}
    }else await commit(layout);
  }
  function report(error){
    const notice=dialog?.querySelector('#mtThemeNotice')||$('mtAppearanceNotice');
    if(notice)notice.textContent=error.message;
  }
  const find=selector=>dialog.querySelector(selector);
  const phases=[
    ['base','gallery','原色','Original'],['dawn','dawn','晨雾','Dawn'],
    ['day','sun','晴昼','Day'],['dusk','dusk','暮霞','Dusk'],
    ['night','moon','松月','Night'],['natural','clock','自然昼夜','Natural cycle']
  ];
  function button(attrs,svg,title,text=''){
    return `<button type="button" ${attrs} aria-label="${title}" title="${title}">${icon(svg,17)}${text}</button>`;
  }
  function shell(){
    const filters=[['all','精选场景','Featured'],['plants','植物','Plants'],['mine','我的主题','My themes'],['favorites','收藏','Favorites']];
    const brand=$('mtBrand').querySelector('svg').outerHTML;
    const name=$('mtHome').hidden&&$('mtWorkspace')?.hidden?'MossLab':'MossTerm';
    const heading=t('主题中心','Theme center');
    // All markup here is static UI. Saved theme names use textContent.
    dialog.innerHTML=`
      <header class="tc-bar">
        <strong>${brand}${name}</strong>
        <nav>${[['hub',heading],['launch',t('启动页','Launcher')],['desk',t('工作空间','Workspace')]].map(([key,title])=>
          `<button data-view="${key}">${title}</button>`).join('')}</nav>
        <div>
          ${button('id="mtToggleSkin"','moon',t('切换深浅色','Toggle light and dark'))}
          ${button('id="mtCreateTheme"','plus',t('创建主题','Create theme'),`<span>${t('创建主题','Create theme')}</span>`)}
          ${button('id="mtThemeDone"','x',t('关闭主题中心','Close theme center'))}
        </div>
      </header>
      <div id="mtThemeNotice" role="alert"></div>
      <div class="tc-scroll">
        <section class="tc-hero">
          <canvas aria-hidden="true"></canvas><i class="tc-meteor"></i>
          <div class="tc-title">
            <small></small><h1></h1>
            <div class="tc-actions">
              ${button('data-view="launch"','play',t('预览启动页','Preview launcher'),t('预览启动页','Preview launcher'))}
              ${button('id="mtThemeAdjust" aria-expanded="false"','sliders',t('调整主题','Customize'),t('调整主题','Customize'))}
            </div>
          </div>
          <div class="tc-light">
            ${phases.map(([key,svg,cn,en])=>button(`data-time="${key}"`,svg,t(cn,en))).join('')}
          </div>
          <div class="tc-corner">
            ${button('id="mtThemeFavorite"','heart',t('收藏','Favorite'))}
            ${button('id="mtArtView"','max',t('查看完整风景','Full landscape'))}
          </div>
          <div class="tc-sample" inert>
            <section class="tc-launch">${brand}<strong>MossTerm</strong>
              <div>${icon('monitor')}${t('连接服务器','Connect to server')} ${icon('terminal')}${t('本机终端','Local terminal')}</div>
              <p>${icon('folder')}${t('打开文件','Open file')}</p>
            </section>
            <section class="tc-desk">
              <aside>${brand} MossTerm<hr> ${icon('folder')} figures<br>${icon('folder')} src<br>${icon('file')} Results.md</aside>
              <section><div>${icon('file')} Results.md</div><h2>${t('分析结果','Results')}</h2><hr><p>${t('样本分布与表达趋势','Sample distribution and expression trends')}</p>
                <div class="tc-lines"></div></section>
              <section>${icon('terminal')} Shell 1<hr><code>❯ ls<br><b>figures &nbsp; src</b> &nbsp; Results.md<br><br>❯ ▏</code></section>
            </section>
          </div>
          <div class="tc-jump">
            ${button('data-step="-1"','left',t('上一场景','Previous'))}
            ${button('data-view="hub"','palette',heading,heading)}
            ${button('data-step="1"','right',t('下一场景','Next'))}
          </div>
          ${button('class="tc-back" data-view="hub"','x',t('返回','Back'))}
        </section>
        <section class="tc-adjust" hidden>
          <label>${t('界面配色','Interface')}<select id="mtSceneSkin"></select></label>
          <label>${t('场景光色','Lighting')}<select id="mtSceneLight"></select></label>
          <label>${t('显示范围','Background')}<select id="mtSceneScope">
            <option value="workspace">${t('整个工作空间','Workspace')}</option>
            <option value="terminal">${t('仅终端','Terminal only')}</option>
            <option value="off">${t('仅启动页','Launcher only')}</option>
          </select></label>
          <label>${t('背景强度','Intensity')} <output></output><input type="range" min="0" max="100" id="mtSceneStrength"></label>
        </section>
        <div class="tc-catalog">
          <div class="tc-tools"><nav>${filters.map(([key,cn,en])=>`<button data-filter="${key}">${t(cn,en)}</button>`).join('')}</nav>
            <div><button data-art="ink">${t('清绘','Ink')}</button><button data-art="print">${t('插画','Illustration')}</button></div>
          </div>
          <div class="tc-grid"></div>
          <footer>
            ${button('id="mtThemeReset"','refresh',t('恢复默认','Reset'),t('恢复默认','Reset'))}
            ${button('id="mtDeleteTheme"','trash',t('删除主题','Delete theme'),t('删除主题','Delete theme'))}
            <div id="mtDeletePrompt" hidden>${t('删除此主题及保存的照片？','Delete this theme and its photo?')}
              <button id="mtCancelDeleteTheme">${t('取消','Cancel')}</button>
              <button id="mtConfirmDeleteTheme">${t('删除','Delete')}</button>
            </div>
          </footer>
        </div>
      </div>`;
    for(const [name,id] of [['Skin','appTheme'],['Light','mtForestMode']]){
      const target=find('#mtScene'+name);
      for(const option of $(id).options)target.append(option.cloneNode(true));
    }
  }

  function items(){
    if(filter==='mine')return saved;
    if(filter==='plants')return gallery.filter(g=>plants.includes(g.id));
    if(filter==='favorites')return [...gallery,...saved].filter(g=>favorites.has(g.id));
    return gallery;
  }
  let observer;
  function grid(){
    const area=find('.tc-grid'),doc=dialog.ownerDocument;
    observer?.disconnect();
    area.replaceChildren();
    const choices=items();
    if(!choices.length){
      const hint=doc.createElement('p');
      hint.textContent=filter==='mine'?t('导入一张照片，创建自己的主题。','Create a theme from your own photo.'):
        t('点击场景上的爱心，即可在此收藏。','Select the heart on a scene to save it here.');
      area.append(hint);
      return;
    }
    for(const item of choices){
      const tile=doc.createElement('article');
      const selected=state.scene===item.id,liked=favorites.has(item.id);
      const star=t(liked?'取消收藏':'收藏',liked?'Remove favorite':'Favorite');
      tile.innerHTML=`<button class="tc-pick" aria-pressed="${selected}">
          <span class="tc-img">${selected?icon('check',16):''}</span>
          <span class="tc-name"><b></b><span></span></span>
        </button>${button(`class="tc-like" aria-pressed="${liked}"`,'heart',star)}`;
      const pick=tile.firstElementChild,frame=tile.querySelector('.tc-img');
      pick.dataset.scene=item.id;
      pick.title=tile.querySelector('b').textContent=label(item);
      tile.lastElementChild.dataset.favorite=item.id;
      for(const color of item.palette){
        const dot=doc.createElement('i');
        dot.style.backgroundColor=color;
        tile.querySelector('.tc-name span').append(dot);
      }
      if(!item.mode||item.mode==='colors'){
        const image=doc.createElement('img');
        const base=byId(item.scene||item.id)||byId('forest');
        const style=(item.mode&&!selected?item.art:state.art)==='print'?'print':'ink';
        image.alt='';image.src='/scenes/'+base.id+'-'+style+'.webp';
        frame.prepend(image);
      }else{
        const canvas=doc.createElement('canvas');
        canvas.dataset.photo=item.id;
        frame.prepend(canvas);
        observer.observe(canvas);
      }
      area.append(tile);
    }
  }
  async function thumb(canvas){
    const item=lookup(canvas.dataset.photo);
    if(!item||!canvas.isConnected)return;
    const image=item===active?photo:await imageFor(item);
    if(canvas.isConnected)await window.mossForest.preview(canvas,{image},'base',false);
  }
  function paint(){
    if(!dialog?.open)return;
    const canvas=find('.tc-hero canvas');
    const art=appearance(),mode=state.forestMode;
    const dim=window.mossForest.isNight(art,mode,dark());
    dialog.classList.toggle('tc-night',dim);
    dialog.classList.toggle('tc-stars',art.scene==='stars'&&!art.image&&dim);
    window.mossForest.preview(canvas,art,mode,dark(),view==='full'?'contain':'cover');
    clearTimeout(clock);
    if(mode==='natural')clock=setTimeout(paint,60100-new Date().getSeconds()*1000);
  }
  function render(){
    if(!dialog?.open)return;
    const item=current();
    dialog.dataset.view=view;
    dialog.dataset.scene=state.scene;
    dialog.dataset.art=state.art;
    find('.tc-title small').textContent=item.mode?'MY MOSS':english?item.name:item.en.toUpperCase();
    find('h1').textContent=label(item);
    find('#mtThemeFavorite').setAttribute('aria-pressed',String(favorites.has(state.scene)));
    find('#mtThemeFavorite').title=t(favorites.has(state.scene)?'取消收藏':'收藏',favorites.has(state.scene)?'Remove favorite':'Favorite');
    find('#mtToggleSkin').innerHTML=icon(dark()?'sun':'moon');
    find('#mtDeleteTheme').hidden=!item.mode;
    find('#mtDeletePrompt').hidden=true;
    find('#mtSceneSkin').value=following()?'scene':$('appTheme').value;
    find('#mtSceneLight').value=state.forestMode;
    find('#mtSceneScope').value=!state.workspaceForest?'off':state.backgroundGlobal?'workspace':'terminal';
    find('#mtSceneStrength').value=state.strength;
    find('output').textContent=state.strength+'%';
    dialog.style.setProperty('--tc-opacity',state.workspaceForest&&state.backgroundGlobal?state.strength/100:0);
    for(const [key,val] of Object.entries({view,filter,art:state.art,time:state.forestMode})){
      for(const el of dialog.querySelectorAll('button[data-'+key+']')){
        el.setAttribute('aria-pressed',String(el.dataset[key]===val));
      }
    }
    if(view==='hub')grid();
    paint();
  }
  function studio(){
    window.mossThemeStudio.open({owner:dialog.ownerDocument,english,scenes:gallery,
      initial:{...state,scene:appearance().scene,theme:find('#mtSceneSkin').value},
      save:async payload=>{
        const {id}=await command('theme-save',payload);
        await catalog();
        await select(id);
        filter='mine';view='hub';render();
      }});
  }
  async function action(btn){
    const d=btn.dataset;
    if(d.view){view=d.view;find('.tc-scroll').scrollTop=0}
    else if(d.filter){
      filter=d.filter;
      if(filter==='plants'&&!plants.includes(state.scene))await select('moss');
    }
    else if(d.scene)await select(d.scene);
    else if(d.step){
      const list=items().length?items():gallery;
      const i=list.findIndex(g=>g.id===state.scene);
      await select(list[(i+list.length+Number(d.step))%list.length].id);
    }else if(d.art){
      // Original and painterly photos are saved as finished images. The
      // style switch returns to their landscape without editing the photo.
      const layout={art:d.art};
      if(photo&&active)Object.assign(layout,{scene:active.scene,followScene:true});
      if(filter==='mine')filter='all';
      await commit(layout);
    }
    else if(d.time)await commit({forestMode:d.time});
    else if(d.favorite||btn.id==='mtThemeFavorite'){
      const id=d.favorite||state.scene,favorite=!favorites.has(id);
      await command('theme-favorite',{id,favorite});
      if(favorite)favorites.add(id);else favorites.delete(id);
    }else switch(btn.id){
      case 'mtThemeDone':dialog.close();return;
      case 'mtToggleSkin':await setTheme(dark()?'light':'dark');break;
      case 'mtCreateTheme':studio();return;
      case 'mtThemeAdjust':{
        const box=find('.tc-adjust');
        box.hidden=!box.hidden;
        btn.setAttribute('aria-expanded',String(!box.hidden));
        if(!box.hidden)box.scrollIntoView({block:'nearest'});
        return;
      }
      case 'mtArtView':view='full';break;
      case 'mtThemeReset':await commit(defaults);filter='all';break;
      case 'mtDeleteTheme':find('#mtDeletePrompt').hidden=false;find('#mtCancelDeleteTheme').focus();return;
      case 'mtCancelDeleteTheme':find('#mtDeletePrompt').hidden=true;return;
      case 'mtConfirmDeleteTheme':
        await command('theme-delete',{id:state.scene});
        await catalog();
        await window.mossTermAppearance.reload();
        document.body.dispatchEvent(new Event('mosstermappearancechange'));
        filter='all';
        break;
    }
    render();
  }
  async function adjust(el){
    switch(el.id){
      case 'mtSceneSkin':await setTheme(el.value);break;
      case 'mtSceneLight':await commit({forestMode:el.value});break;
      case 'mtSceneScope':
        await commit({workspaceForest:el.value!=='off',background:'off',backgroundGlobal:el.value!=='terminal'});
        break;
      case 'mtSceneStrength':await commit({strength:el.valueAsNumber});break;
    }
    render();
  }
  function open(owner){
    if(dialog?.open)return;
    english=$('appLanguage').value==='en';
    filter='all';view='hub';
    const node=dialog=owner.createElement('dialog');
    node.id='mtThemeCenter';
    node.setAttribute('translate','no');
    node.setAttribute('aria-label',t('主题中心','Theme center'));
    owner.body.append(node);
    shell();
    const win=owner.defaultView;
    observer=new win.IntersectionObserver(entries=>{
      for(const {target,isIntersecting} of entries)if(isIntersecting){
        observer.unobserve(target);
        thumb(target).catch(report);
      }
    });
    resize=new win.ResizeObserver(paint);
    resize.observe(find('.tc-hero'));
    node.oncancel=e=>{
      if(view!=='hub'){e.preventDefault();view='hub';render()}
    };
    node.onclose=()=>{
      if(node===dialog){
        clearTimeout(clock);
        observer.disconnect();resize.disconnect();dialog=null;
      }
      node.remove();
    };
    let tail=Promise.resolve();
    const run=fn=>{
      tail=tail.then(async()=>{
        if(!node.open)return;
        find('#mtThemeNotice').textContent='';
        await fn();
      }).catch(report);
    };
    node.onclick=e=>{
      const btn=e.target.closest('button');
      if(btn)run(()=>action(btn));
    };
    node.onchange=e=>run(()=>adjust(e.target));
    node.oninput=e=>{
      if(e.target.id==='mtSceneStrength')find('output').textContent=e.target.value+'%';
    };
    node.onkeydown=e=>{
      if(view!=='full'||!['ArrowLeft','ArrowRight'].includes(e.key))return;
      e.preventDefault();
      find('[data-step="'+(e.key==='ArrowLeft'?-1:1)+'"]').click();
    };
    node.showModal();
    render();
    run(async()=>{
      await Promise.all([catalog(),window.mossTermAppearance.reload()]);
      render();
    });
  }
  document.addEventListener('DOMContentLoaded',()=>{
    if(!window.mossTerm){
      $('mtThemes').hidden=$('mtThemeCenterOpen').hidden=true;
      return;
    }
    for(const name of ['appTheme','mtTheme']){
      const option=document.createElement('option');
      option.value='scene';option.textContent='跟随场景';
      $(name).append(option);
    }
    for(const name of ['mtThemes','mtThemeCenterOpen','labThemes']){
      const btn=$(name);
      btn.hidden=false;
      btn.onclick=()=>open(btn.ownerDocument);
    }
    // Separate application processes use different loopback ports. Read
    // the shared local database once on return, never on every animation.
    window.addEventListener('focus',()=>{
      if(!dialog?.open&&!document.querySelector('dialog[open]'))window.mossTermAppearance.reload();
    });
  },{once:true});
  window.addEventListener('mossscenetime',()=>{refresh();paint()});
  return {open,appearance,receive,following,resolvedTheme,setTheme,mirror};
})();
