'use strict';

// Presentation only. Sources, personal notes and project names are untrusted text.
window.experienceView=(()=>{
  const modes=['手动记录','辅助学习','持续学习'];
  const groups=['待确认','已采纳','已搁置'];
  const kinds=['科学判断','分析方法','工作偏好'];
  const paths={
    add:'M5 12h14M12 5v14', back:'M20 12H4m7-7-7 7 7 7', down:'m6 9 6 6 6-6',
    link:'M6 18 18 6M7 6h11v11', close:'m6 6 12 12M6 18 18 6', check:'m4 12 5 5L20 6',
    settings:'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z',
    lab:'M9 3h6m-5 0v7L4 20q0 1 1 1h14q1 0 1-1l-6-10V3M8 15h8',
    chart:'M4 3v17h17M9 16v-4m5 4V6m5 10V9',
    edit:'m4 16 12-12a2.83 2.83 0 0 1 4 4L8 20l-5 1zM14 6l4 4',
    history:'M3 4v6h6m-6 0a9 9 0 1 1 2 8m7-11v5l3 2',
    clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
    scan:'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5M4 12h16',
    except:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12h8',
    spark:'m10 5 2 6 6 2-6 2-2 6-2-6-6-2 6-2zM18 2v6m-3-3h6',
    bookmark:'M6 3h12v18l-6-4-6 4z',
    chat:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2ZM7 9h10M7 13h6',
    shield:'M12 3 4 6v5q0 7 8 10 8-3 8-10V6zM9 12l2 2 4-4'
  };
  const icon=k=>k?`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[k]}"/></svg>`:'';
  const esc=v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  const button=(action,label,mark='',cls='',attrs='')=>`<button type="button" data-go="${esc(action)}" class="${cls}" ${attrs}>${icon(mark)}${label}</button>`;
  const bar=(left,right)=>`<div class="ml-pair ml-bar"><div class="ml-tools">${left}</div><div class="ml-tools">${right}</div></div>`;
  const heading=(title,hint='',back='返回研究经验')=>`<div class="ml-heading">
    ${button('back',back,'back','ml-link')}<h1>${esc(title)}</h1><p class="ml-sub">${esc(hint)}</p></div>`;
  const details=d=>`<dl>${[['scan','适用条件',d.when],['except','例外情况',d.except],['history','重新核对',d.recheck]]
    .map(([mark,name,v])=>`<dt>${icon(mark)}${name}</dt><dd>${esc(v||'尚未填写')}</dd>`).join('')}</dl>`;
  const inset=(title,value,mark='bookmark')=>`<div class="ml-inset">${icon(mark)}<div><b>${esc(title)}</b><p>${esc(value)}</p></div></div>`;
  const alert='<div class="ml-alert" role="alert" hidden></div>';
  const notice=s=>s.info?`<div class="ml-notice" role="status"><span>${esc(s.info)}</span>
    ${s.canUndo?button('undo','撤销','','ml-link'):''}${button('dismiss','','close','','aria-label="关闭提示"')}</div>`:'';
  const get=(s,key)=>s.rows.find(r=>r.key===key);
  const nameOf=(s,id)=>s.projects.find(p=>String(p.id)===String(id))?.name||'课题 #'+id;
  const chip=d=>`<span class="ml-kind">${icon(['lab','chart','settings'][d.category])}${esc(kinds[d.category])}</span>`;
  const meta=d=>`<span class="ml-meta">${chip(d)}<span>${esc(d.src.short)}</span>
    ${d.group===1?' · v'+d.versions.length:''}
    ${d.target?'<em>建议修订</em>':d.paused?'<em>已停用</em>':d.grants.length?`<em>已授权 ${d.grants.length} 个课题</em>`:''}</span>`;

  function item(s,d){
    const key=d.key;
    if(s.focus!==key)return `<article class="ml-box ml-fold">${button('open:'+key,
      `<span>${meta(d)}<strong>${esc(d.title)}</strong></span>${icon('down')}`,'','','aria-expanded="false"')}</article>`;
    const old=d.target&&get(s,d.target);
    const conflict=d.target&&(!old||old.group!==1||old.paused||old.versions.length!==d.baseVersion);
    const disabled=conflict?'disabled':'';
    let actions='';
    if(d.group===0){
      actions=bar(button('ignore:'+key,d.target?'保留原版':'忽略')+button('later:'+key,'稍后再看','clock'),
        button('edit:'+key,'编辑','edit','ml-outline',disabled)+button('accept:'+key,d.target?'确认更新':'采纳到本课题','check','primary',disabled));
    }else if(d.group===1){
      actions=bar(button('history:'+key,'版本与权限','history','ml-link'),
        button('edit:'+key,'修订','edit','ml-outline')+(d.paused?button('toggle:'+key,'重新启用','check','primary'):button('try:'+key,'试用提醒','chat','primary')));
    }else actions=bar(esc(d.reason||'已搁置'),button('restore:'+key,'移回待确认','history','ml-outline'));
    return `<article class="ml-box ml-active">
      <div class="ml-pair">${meta(d)}${button('source:'+key,'查看来源'+icon('link'),'','ml-link')}</div>
      <h2>${esc(d.title)}</h2>
      ${old?`<div class="ml-old"><b>原经验 · v${old.versions.length}</b><p>${esc(old.reminder)}</p>${details(old)}</div>`:''}
      ${conflict?`<p class="ml-alert">${old?.paused?'原经验已停用，请先重新启用。':'原经验已变更，无法用这条建议覆盖新版。请保留原版并重新核对。'}</p>`:''}
      ${inset(d.target?'建议改为':d.group===1?(d.paused?'已停用的提醒':'下次提醒'):'建议记住',d.reminder,d.group===1?'bookmark':'spark')}
      ${details(d)}${actions}</article>`;
  }

  function list(s){
    const {rows,filter,mode,scope,shared}=s;
    const visible=rows.filter(r=>r.group===filter);
    const received=filter===1&&shared.length?`<h3>其他课题授权的摘要 · 仅供参考</h3>${shared.map(d=>`<article class="ml-box">
      <div class="ml-meta">${chip(d)} ${esc(nameOf(s,d.owner))} · v${esc(d.version)}</div>
      <h2>${esc(d.title)}</h2>${inset('授权摘要',d.reminder)}${details(d)}</article>`).join('')}`:'';
    const canScan=mode!==0&&scope[0];
    const empty=`<div class="ml-empty"><h3>${['暂无待确认的经验','还没有采纳经验','暂时没有搁置的经验'][filter]}</h3>
      <p class="ml-sub">${[mode?'从已允许的来源整理建议，采纳后才能用于提醒。':'可手动记录，也可以在学习设置中开启辅助学习。','手动记录可先存为待确认，核对后再采纳。','选择「稍后再看」或「忽略」的建议可在这里重新打开。'][filter]}</p>
      ${filter===0&&canScan?button('scan','整理已有复评','history','ml-outline'):filter?button('filter:0','返回待确认','back','ml-outline'):button('filter:1','查看已采纳','','ml-outline')}</div>`;
    return `<div class="ml-pair ml-title"><h1>研究经验</h1><div class="ml-tools">
      ${button('settings',mode?modes[mode]:'仅手动','settings','','aria-label="学习设置 · '+modes[mode]+'"')}
      ${button('add','手动记录','add','primary')}</div></div>
      <div class="ml-tabs" role="group" aria-label="经验状态">${groups.map((g,i)=>button('filter:'+i,
        `${g}<span>${rows.filter(r=>r.group===i).length}</span>`,'','',`aria-pressed="${i===filter}"`)).join('')}</div>
      <div class="ml-stack">${notice(s)}${visible.length?visible.map(d=>item(s,d)).join(''):received?'':empty}${received}</div>
      <div class="ml-pair ml-footer">${button('legacy','个人空间中的研究经验'+icon('link'),'','ml-link')}
        <div class="ml-tools">${canScan&&(visible.length||filter!==0)?button('scan','整理已有复评','history'):''}${button('refresh','刷新')}</div>
      </div>`;
  }

  function editor(s){
    const d=s.draft,existing=!!d.key,active=d.group===1;
    const field=(name,label,placeholder,long=false,required=false)=>`<label>${label}${required?' *':''}
      ${long?`<textarea rows="2" name="${name}" maxlength="500" placeholder="${placeholder}" ${required?'required':''}>${esc(d[name])}</textarea>`:
        `<input name="${name}" maxlength="180" placeholder="${placeholder}" value="${esc(d[name])}" ${required?'required':''}>`}</label>`;
    const select=(label,name,options,value)=>`<label>${label}<select name="${name}">${options.map((v,i)=>
      `<option value="${i}" ${i===value?'selected':''}>${esc(v)}</option>`).join('')}</select></label>`;
    const index=s.sources.findIndex(src=>src.kind===d.src.kind&&src.id===d.src.id);
    return heading(existing?(active?'修订经验':'编辑待确认的经验'):'手动记录',
      active?'保存新版本会撤回旧版的跨课题授权。历史记录仍可回看。':'仅限本课题。采纳经验不会改写原判断，也不会增加证据数。')+
      `<form id="ml-editor" class="ml-stack" autocomplete="off">${notice(s)}
        <div class="ml-grid">${select('经验类型','category',kinds,d.category)}
        ${existing?`<div class="ml-sub">来源<br>${esc(d.src.short)}</div>`:select('关联来源','src',s.sources.map(x=>x.short),index)}</div>
        <p class="ml-sub" data-cite ${d.src.quote?'':'hidden'}>${esc(d.src.quote)}</p>
        ${field('title','经验标题','给这条经验起一个简短的名字',false,true)}
        ${field('reminder','下次提醒我','例如，比较两组样本前先核对分组与发育阶段。',true,true)}
        ${field('when','适用条件','何时应该想起这条经验？',false,true)}
        <div class="ml-grid">${field('except','例外情况','什么情况下不适用？',true)}
        ${field('recheck','重新核对','出现什么变化时需要重看？',true)}</div>
        ${alert}${bar(button('back','取消'),(active?'':button('save',existing?'保存修改':'存为待确认','','ml-outline'))+
          button('saveUse',active?'保存新版本':d.target?'确认更新':'采纳到本课题','check','primary'))}</form>`;
  }

  function settings(s){
    const {mode,scope}=s.settings;
    const tips=['你挑选来源并起草经验。','从允许的来源整理建议，逐条交给你确认。','用新资料复核相关经验，等你确认后才更新。'];
    const permissions=[['已保存的假设复评','判断、异议与待核对的问题'],['我标记的对话','只使用选中的研究者原话'],['我选中的成果备注','只读备注与版本号，不读取原文件']];
    return heading('学习设置',nameOf(s,s.project)+' · 仅本课题')+`<div class="ml-stack">${notice(s)}
      <div role="group" class="ml-options" aria-label="选择学习方式">${modes.map((m,i)=>`<label class="ml-choice">
        <input type="radio" name="ml-learn" value="${i}" ${mode===i?'checked':''}>
        <span><b>${m}</b><span class="ml-sub">${tips[i]}</span></span></label>`).join('')}</div>
      ${mode?`<section class="ml-box ml-stack"><h3>允许提炼的来源</h3>
        ${permissions.map(([label,hint],i)=>`<label class="ml-check"><input type="checkbox" data-scope="${i}" ${scope[i]?'checked':''}>
        <span>${label}<span class="ml-sub">　${hint}</span></span></label>`).join('')}</section>`:
        '<p>停止生成新建议。仍可手动提炼复评、对话或成果，已有记录保留。</p>'}
      ${mode===2?'<p class="ml-sub">只有新复评、你标记的对话和选中的成果备注会触发核对。已有经验在确认修订前继续生效。</p>':''}
      <div class="ml-meta">${icon('shield')}仅在本机整理，不读取终端历史，不向模型发送资料。</div>
      ${alert}${bar(button('back','取消'),button('apply','保存设置','check','primary'))}</div>`;
  }

  function source(s,d){
    const x=d.src;
    return heading('经验来源',x.short)+`<div class="ml-stack"><article class="ml-box">
      <h2>${esc(x.name||x.short)}</h2>${x.quote?inset('记录原文',x.quote,'chat'):''}
      <p class="ml-sub">${esc(x.extra)}</p></article>
      <section><h3>${s.reason?'为什么建议记录':'提炼的经验'}</h3><p>${esc(s.reason||d.reminder)}</p></section>
      ${bar(button('back','返回查看','back','ml-link'),d.group===0&&!d.target?button('edit:'+d.key,'编辑经验','edit','ml-outline'):'')}</div>`;
  }
  const destinations=(s,d)=>s.projects.filter(p=>String(p.id)!==String(s.project)&&!d.grants.includes(String(p.id)));
  function history(s,d){
    const log=d.versions.map((v,i)=>`<div class="ml-event">
      <div class="ml-meta">v${i+1} · ${esc(v.src.short)} ${Number.isFinite(Date.parse(v.created))?new Date(v.created).toLocaleString('zh-CN'):''}
        ${i===d.versions.length-1?'<strong>当前版本</strong>':''}</div>
      <h3>${esc(v.title)}</h3><p>${esc(v.reminder)}</p>
      <details><summary>查看条件与出处</summary>${details(v)}
        <p class="ml-sub">${esc(v.src.name)}</p><p>${esc(v.src.quote)}</p><p class="ml-sub">${esc(v.src.extra)}</p></details></div>`).reverse().join('');
    return heading('版本与权限',d.title)+`<div class="ml-stack">${notice(s)}
      <section class="ml-box">
        <div class="ml-pair"><div><h3>本课题提醒 · ${d.paused?'已停用':'已启用'}</h3>
          <p class="ml-sub">停用后停止提醒，并撤回跨课题授权。</p></div>
          ${button('toggle:'+d.key,d.paused?'重新启用':'停用提醒','','ml-outline')}</div>
        <div class="ml-pair ml-bar"><div><h3>跨课题引用</h3><p class="ml-sub">${d.grants.length?'仅授权 v'+d.versions.length+' 的摘要':'尚未授权其他课题'}</p></div>
          ${button('permission:'+d.key,'预览授权','link','ml-outline',d.paused||!destinations(s,d).length?'disabled':'')}</div>
        ${s.projects.length<2?'<p class="ml-sub">尚无其他课题可授权。</p>':''}
        ${d.grants.map(id=>`<div class="ml-pair">${esc(nameOf(s,id))}${button('unshare:'+d.key+':'+id,'撤回授权','','ml-link')}</div>`).join('')}
      </section><h3>历史版本</h3><div class="ml-log">${log}</div></div>`;
  }
  function permission(s,d){
    const choices=destinations(s,d);
    return heading('授权预览','仅授权所选课题查看当前版本的摘要。','返回权限')+`<div class="ml-stack">${notice(s)}
      <label>接收课题<select name="destination">${choices.map(p=>`<option value="${esc(p.id)}">${esc(p.name)} · #${esc(p.id)}</option>`).join('')}</select></label>
      <section class="ml-box"><div class="ml-meta">${chip(d)} ${esc(nameOf(s,s.project))} · v${d.versions.length}</div>
      <h2>${esc(d.title)}</h2>${inset('授权摘要',d.reminder)}${details(d)}</section>
      <p class="ml-sub">仅作方法参考。原始对话、引文和成果文件留在本课题。修订后需重新授权。</p>${alert}
      ${bar(button('back','取消'),button('share:'+d.key,'授权此版本','check','primary',choices.length&&!d.paused?'':'disabled'))}</div>`;
  }

  function trial(d){
    if(d.paused)return heading('提醒已停用','重新启用后才可试用。','返回已采纳')+
      button('history:'+d.key,'版本与权限','history','ml-outline');
    return heading('下次提问时','模拟对话 · 仅本机预览 · 不会发送给模型','返回已采纳')+`<div class="ml-stack">
      <p class="ml-mine">这次研究中，有什么值得我提前检查？</p>
      <section class="ml-box"><div class="ml-pair"><span class="ml-kind">${icon('bookmark')}你的研究经验 · v${d.versions.length}</span>
      ${button('history:'+d.key,'版本与权限','history','ml-link')}</div>
      <h2>${esc(d.title)}</h2><p>${esc(d.reminder)}</p>${inset('为什么在此处提醒',d.when,'scan')}
      ${d.except?`<p class="ml-sub">例外　${esc(d.except)}</p>`:''}
      ${bar(button('skip','本次不引用'),button('include','预览本次引用','','ml-outline'))}</section></div>`;
  }
  function include(d){
    return heading('本次引用预览','模拟对话 · 资料不会发送','返回提醒')+`<div class="ml-stack">
      <section class="ml-box"><h3>本次附带的经验</h3>${inset('方法参考 · 不计为证据',d.reminder)}${details(d)}</section>
      <p class="ml-sub">只附带经验和使用条件，不附带历史对话或原始文件。下一次提问将重新选择。</p>
      ${bar(button('back','取消'),button('included','本次选用','check','primary'))}</div>`;
  }
  return s=>{
    const d=get(s,s.selected);
    switch(s.page){
      case 'editor':return editor(s);
      case 'settings':return settings(s);
      case 'source':return source(s,d);
      case 'history':return history(s,d);
      case 'permission':return permission(s,d);
      case 'try':return trial(d);
      case 'include':return include(d);
      default:return list(s);
    }
  };
})();
