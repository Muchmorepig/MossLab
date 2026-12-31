'use strict';

// Only explicit file actions may read the filesystem. Opening a project is a
// local database read, even when its original SSH host is offline.
window.resultBook=(()=>{
  const dialog=$('resultDialog'), form=$('resultForm'), detail=$('resultDetail');
  const filter=$('resultFilter'), save=$('saveResult'), status=$('resultStatus');
  const fields=['question','script','input','parameters','command','note'];
  const field=k=>$('result'+k[0].toUpperCase()+k.slice(1));
  const files=[['path','fingerprint','结果文件'],['script','script_fingerprint','分析脚本'],['input','input_fingerprint','输入文件']];
  const identify=({location:l,path})=>JSON.stringify([l.local,l.nas,l.host,l.root,path]);
  const source=l=>l.local|| (l.nas?'NAS':l.host+' · '+l.root);
  const name=r=>r.path.split('/').at(-1);
  const question=r=>r.question||'待归类';
  const date=r=>new Date(r.created).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'});
  const authorized=()=>window.remoteFiles?.authorized;
  const snapshots=new Map();
  let records=[], session=null, serial=0, loadError='';
  function notify(message='',error=false){
    status.textContent=message;
    status.classList.toggle('error',error);
  }
  function tab(charts){
    $('resultsTab').setAttribute('aria-pressed',String(!charts));
    $('chartsTab').setAttribute('aria-pressed',String(charts));
    $('chartLibrary').hidden=!charts;
    $('resultLibrary').hidden=charts;
  }
  $('resultsTab').onclick=()=>tab(false);
  $('chartsTab').onclick=()=>tab(true);
  $('allResults').onclick=()=>{tab(false);choosePanel('templates');filter.focus()};
  $('refreshResults').onclick=()=>refresh();
  filter.onchange=render;
  function showList(items){
    records=items;
    snapshots.clear();
    const previous=filter.value;
    filter.replaceChildren(new Option('全部研究问题',''));
    const questions=new Map();
    for(const r of items){
      const key=identify(r);
      if(!snapshots.has(key))snapshots.set(key,[]);
      snapshots.get(key).push(r);
      questions.set(String(r.question_id||0),question(r));
    }
    for(const [id,title] of questions)filter.add(new Option(title,id));
    filter.value=questions.has(previous)?previous:'';
    render();
    projectHome.updateAgenda();
    window.hypothesisHistory?.resultsChanged();
  }
  function row(r,compact){
    const b=btn('',()=>showRecord(r,b)), label=textNode('span','');
    b.className='result-row';
    label.append(textNode('strong',compact?question(r):name(r)),
      textNode('small',compact?name(r):source(r.location)+'  /  '+r.path));
    const meta=textNode('span','v'+r.version);
    meta.className='result-meta';
    if(!r.bound)meta.append(textNode('small','目录已变更'));
    else if(!r.fingerprint||!r.script_fingerprint||!r.input_fingerprint)meta.append(textNode('small','来源待补'));
    else if(!compact)meta.append(textNode('small',date(r)));
    b.append(label,meta);
    b.title=r.path+' · '+date(r);
    return b;
  }
  function render(){
    const home=$('recentResults'), book=$('resultList');
    home.replaceChildren();book.replaceChildren();
    const items=[...snapshots.values()];
    if(loadError){
      for(const dest of [home,book])dest.append(textNode('small',loadError),btn('重试',()=>refresh()));
      return;
    }
    if(!items.length){
      home.append(textNode('span','从一张已有的图开始，记下它回答的问题。'),btn('登记结果',()=>edit()));
      book.append(textNode('p','可从文件预览中登记，也可直接填写课题内的相对路径。'));
      return;
    }
    for(const [r] of items.slice(0,3))home.append(row(r,true));
    // Under a question filter, use the latest version that answered that
    // question. Reclassification must not make a historical answer vanish.
    const groups=new Map();
    for(const history of items){
      const r=filter.value?history.find(x=>String(x.question_id||0)===filter.value):history[0];
      if(!r)continue;
      if(!groups.has(r.question_id))groups.set(r.question_id,[]);
      groups.get(r.question_id).push(r);
    }
    for(const list of groups.values()){
      const group=textNode('section','');
      group.append(textNode('h2',question(list[0])),...list.map(r=>row(r,false)));
      book.append(group);
    }
  }
  async function refresh(){
    if(!active)return;
    const n=++serial, gen=epoch;
    try{
      const data=await api('results',{action:'list'});
      if(n!==serial || gen!==epoch)return;
      loadError='';showList(data.records);
    }catch(e){
      if(n===serial && gen===epoch){loadError='研究结果读取失败。'+e.message;render();projectHome.updateAgenda()}
    }
  }
  function open(){
    tab(false);filter.value='';loadError='';showList([]);
    $('recentResults').textContent='正在读取本地记录…';
    refresh();
  }
  function stop(){
    session?.controller.abort();session=null;
    form.reset();detail.replaceChildren();$('resultFile').replaceChildren();
    $('knownQuestions').replaceChildren();$('resultSource').replaceChildren();notify();
  }
  function leave(){
    ++serial;if(dialog.open)dialog.close();
    stop();records=[];snapshots.clear();
    for(const el of [filter,$('recentResults'),$('resultList')])el.replaceChildren();
  }
  function begin(title,editing,origin){
    stop();
    const s=session={project:active,gen:epoch,origin,controller:new AbortController()};
    stat('resultTitle',title);form.hidden=!editing;detail.hidden=editing;
    if(!dialog.open){
      window.mossTerm?.placeDialog(dialog,origin?.ownerDocument||document);
      dialog.showModal();
    }
    dialog.scrollTop=0;
    return s;
  }
  const valid=s=>s===session && s.gen===epoch && s.project===active && dialog.open;
  function dismiss(){
    if(session?.dirty && !dialog.ownerDocument.defaultView.confirm('放弃未保存的研究记录？'))return;
    if(session?.busy)return;
    dialog.close();
  }
  dialog.oncancel=e=>{e.preventDefault();dismiss()};
  $('closeResult').onclick=$('cancelResult').onclick=dismiss;
  dialog.onclose=()=>{
    if(dialog.open)return;
    const origin=session?.origin;
    stop();
    if(origin?.isConnected)origin.focus({preventScroll:true});
    else if(tabVisible())$('resultsTab').focus({preventScroll:true});
    else if(!$('projectSummary').hidden)$('allResults').focus({preventScroll:true});
  };
  function tabVisible(){return !$('templates').hidden && !$('desk').hidden}
  function addLine(label,value,cls=''){
    const line=textNode('div','');line.className='result-line '+cls;
    line.append(textNode('small',label),typeof value==='string'?textNode('span',value):value);
    detail.append(line);
  }
  function showRecord(r,origin,message=''){
    const s=begin('研究结果',false,origin);
    s.record=r;
    const versions=snapshots.get(identify(r))||[r];
    const picker=document.createElement('select');
    picker.id='resultVersion';picker.setAttribute('aria-label','查看结果版本');
    for(const v of versions)picker.add(new Option('v'+v.version+'  ·  '+date(v),String(v.id)));
    picker.value=String(r.id);
    picker.onchange=()=>showRecord(versions[picker.selectedIndex],origin);
    detail.append(textNode('h3',question(r)),picker);
    addLine('原始目录',source(r.location));
    for(const [key,stamp,title] of files){
      if(!r[key]){addLine(title,'待补充');continue}
      const info=textNode('div','');
      if(r.bound && authorized() && !$('fileQuickPreview')?.open){
        const preview=btn(r[key],async()=>{
          preview.disabled=true;
          try{await window.remoteFiles.openResult(r.project,r.location,r[key],preview,r[stamp])}
          catch(e){if(valid(s))notify(e.message,true)}
          finally{preview.disabled=false}
        });
        preview.className='result-link';preview.title='预览当前文件';
        info.append(preview);
      }else info.append(textNode('span',r[key]));
      const mark=r[stamp];
      const tip=textNode('small',!mark?'指纹待补':mark.startsWith('stat:')?'仅文件信息 · 大于 64 MiB':
        mark.startsWith('sha256:')?'SHA-256  '+mark.slice(7,19)+'…':'其他指纹');
      tip.title=mark;info.append(tip);addLine(title,info);
    }
    addLine('关键参数',r.parameters||'待补充');
    if(r.command)addLine('候选命令',r.command,'result-code');
    if(r.note)addLine('观察与取舍',r.note);
    detail.append(textNode('small','历史版本保留当时的来源记录。预览打开原位置的当前文件。'));
    const bar=textNode('div','');bar.className='actions';
    if(dialog.ownerDocument===document && !$('hypothesisDialog').open){
      const linked=textNode('div','');
      linked.id='hypRelated';linked.dataset.result=String(r.id);detail.append(linked);
      window.hypothesisHistory.related();
      const link=btn('关联假设',()=>window.hypothesisHistory.fromResult(r,link));
      link.id='resultHypothesis';bar.append(link);
      if(!$('fileQuickPreview')?.open){
        window.evidenceReviews?.attachResult(r,detail,bar);
        if(r.note?.trim()){
          const capture=manual=>{
            if(!valid(s))return;
            dialog.close();
            window.experience.extractResult(r,versions.at(-1).id,manual);
          };
          bar.append(btn('提炼经验',()=>capture(true)));
          if(window.experience.canMarkResult())bar.append(btn('从备注学习',()=>capture(false)));
        }
      }
    }
    if(r.bound && authorized()){
      const check=btn('核对来源',async()=>{
        check.disabled=true;notify('正在核对指定文件…');
        const report=[];
        try{
          for(const [key,stamp,title] of files){
            if(!r[key] || !r[stamp]){report.push(title+'待补充');continue}
            try{
              const now=await fingerprint(s,r,key);
              if(!valid(s))return;
              if(now!==r[stamp])report.push(title+'已变化，请复核');
              else if(now.startsWith('stat:'))report.push(title+'的文件信息一致，未比对内容');
            }catch(e){
              if(!valid(s))return;
              report.push(title+'未核对成功。'+e.message);
            }
          }
          if(valid(s))notify(report.join('。\n')||'三个文件的内容指纹与本版本一致。',report.some(t=>/变化|未核对成功/.test(t)));
        }finally{check.disabled=false}
      });
      check.id='checkResult';bar.append(check);
    }
    if(r.bound && r.id===versions[0].id){
      const revise=btn('补充来源',()=>edit(r,origin));
      revise.id='editResult';revise.className='primary';bar.append(revise);
    }
    detail.append(bar);
    if(!r.bound)notify('原目录已解除关联。保留本版本记录，不在新目录中查找同名文件。',true);
    else if(message)notify(message);
  }
  function capture(body,path,fingerprint,origin){
    if(!active || body.project!==active)return;
    // The quick viewer can sit on top of a historical record. Reopen the
    // editor above it, but never replace a draft in another window.
    if(dialog.open){
      if(!form.hidden || dialog.ownerDocument!==origin.ownerDocument){
        dialog.ownerDocument.defaultView.focus();
        return;
      }
      dialog.close();
    }
    const {host,root,nas,local}=body;
    const location=nas?{nas}:local?{local}:{host,root};
    const file={location,path,fingerprint}, old=snapshots.get(identify(file))?.[0];
    edit(old,origin,file);
  }
  $('newResult').onclick=e=>edit(null,e.currentTarget);
  function edit(old,origin,file){
    const s=begin(old?'保存新版本':'记为研究结果',true,origin);
    s.file=file||old;
    s.old=old;
    const manual=!s.file;
    $('resultManual').hidden=!manual;
    $('resultPath').required=manual;
    $('resultPath').disabled=!manual;
    $('resultFile').hidden=manual;
    const project=currentProject();
    if(manual){
      s.locations=[];
      $('resultOffline').checked=!authorized();
      $('resultOffline').disabled=!authorized();
      if(projectFolder)s.locations.push({local:projectFolder});
      if(project?.host&&project.root&&project.id===active)s.locations.push({host:project.host,root:project.root});
      for(const [i,loc] of s.locations.entries())$('resultSource').add(new Option(source(loc),String(i)));
      if(!s.locations.length)notify('请先设置本地课题文件夹或关联服务器目录。',true);
    }else{
      $('resultFile').append(textNode('strong',s.file.path),textNode('small',source(s.file.location)));
    }
    const choices=new Set(records.map(r=>r.question).filter(Boolean));
    for(const item of window.hypothesisHistory?.items()||[]){
      const title=item.versions[0].question;
      if(title.length<=240)choices.add(title);
    }
    for(const h of hypotheses){
      try{const q=JSON.parse(h).question;if(typeof q==='string' && q.length<=240)choices.add(q)}
      catch{/* Ignore damaged legacy notes. */}
    }
    $('knownQuestions').replaceChildren(...[...choices].map(q=>new Option(q,q)));
    const changed=file?.fingerprint && old?.fingerprint && file.fingerprint!==old.fingerprint;
    if(old)for(const k of fields)field(k).value=changed&&k!=='question'?'':old[k];
    $('resultSources').open=!!old;
    if(changed)notify('文件与上一版本不同。请为新图核对来源，旧版本保留原记录。');
    save.disabled=manual&&!s.locations.length;
    save.textContent=old?'保存新版本':'保存结果';
    (manual?$('resultPath'):$('resultQuestion')).focus();
  }
  form.oninput=()=>{
    if(!session)return;
    session.dirty=true;session.confirmation=null;
    save.textContent=session.old?'保存新版本':'保存结果';notify();
  };
  function fingerprint(s,item,key){
    return window.remoteFiles.checkResult(s.project,item.location,item[key],s.controller.signal);
  }
  function pathValue(value){
    const path=value.replaceAll('\\','/');
    if(!path.trim() || /[:\x00-\x1f\x7f]/.test(path) || path.split('/').some(p=>!p||p.startsWith('.')||new TextEncoder().encode(p).length>255))
      throw Error('请输入目录内的相对路径，不包含盘符、隐藏目录或上级目录。');
    return path;
  }
  form.onsubmit=async e=>{
    e.preventDefault();
    const s=session;
    if(!s || s.busy || !valid(s))return;
    s.busy=true;save.disabled=true;notify('正在记录来源…');
    const inputs=[...form.querySelectorAll('input:not(:disabled),textarea,select')];
    try{
      if(s.file?.path.includes('\\'))throw Error('文件名含反斜杠，无法无损记录此路径。');
      const r={action:'save',location:s.file?.location||s.locations[$('resultSource').value],
        path:pathValue(s.file?.path||$('resultPath').value),base:s.old?.id||0};
      const prev=snapshots.get(identify(r))?.[0];
      if(!s.file && prev)throw Error('此路径已有记录，请在「成果」中打开该结果，再补充来源或登记新版本。');
      for(const k of fields)r[k]=field(k).value;
      for(const k of ['script','input'])if(r[k])r[k]=pathValue(r[k]);
      inputs.forEach(el=>el.disabled=true);
      const warnings=[];
      for(const [key,stamp,title] of files){
        if(!r[key])continue;
        if(key==='path' && s.file?.fingerprint){
          // Never replace the original preview's digest with the current file.
          r[stamp]=s.file.fingerprint;continue;
        }
        const previous=s.old?.[key]===r[key]?s.old[stamp]:'';
        r[stamp]=previous;
        if(!authorized() || (!s.file && $('resultOffline').checked))continue;
        try{
          r[stamp]=await fingerprint(s,r,key);
          if(previous && previous!==r[stamp])warnings.push(title+'已变化，将使用它当前的指纹。');
        }catch{
          warnings.push(title+'暂时无法读取。'+(previous?'保留上次指纹。':'将只记录路径。'));
        }
        if(!valid(s))return;
      }
      const signature=JSON.stringify([r,warnings]);
      if(warnings.length && signature!==s.confirmation){
        s.confirmation=signature;notify(warnings.join('\n')+'\n确认后再次保存。',true);
        save.textContent='确认保存';return;
      }
      if(!valid(s))return;
      const data=await api('results',r,s.project);
      if(!valid(s))return;
      ++serial;loadError='';filter.value='';showList(data.records);
      const saved=snapshots.get(identify(r))[0];
      showRecord(saved,s.origin,saved.id===s.old?.id?'与上次记录相同，未新增版本。':'已保存到本机课题 · v'+saved.version);
    }catch(e){if(valid(s))notify(e.message,true)}
    finally{
      inputs.forEach(el=>el.disabled=false);
      s.busy=false;save.disabled=false;
    }
  };
  const latest=()=>loadError?[]:Array.from(snapshots.values(),versions=>versions[0]);
  return {capture,open,leave,refresh,latest,showRecord,current:()=>dialog.open&&session?.record?{record:session.record,origin:session.origin}:null,versions:()=>loadError?[]:records,editing:()=>!!(session?.dirty||session?.busy)};
})();
