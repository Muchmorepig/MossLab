'use strict';

window.studyAgenda=(()=>{
  const home=$('agendaContent'),sheet=$('agendaSheet'),count=$('agendaCount');
  const A=AgendaState,ui=AgendaView;
  const field=k=>$('ag-'+k);
  const value=k=>field(k).value.trim();
  const required=k=>{if(!value(k)){field(k).focus();throw Error('请补充此项内容。')}return value(k)};
  const live=s=>current===s&&s.gen===epoch&&s.project===active;
  const conflict='研究议程已在其他窗口更新。请先保留草稿，然后重新读取。';
  let current;
  function render(s){
    if(!live(s))return;
    const d=s.data;
    count.textContent=Math.min(d.reminders,d.items.filter(it=>A.active(it)&&it.unread).length);
    count.hidden=count.textContent==='0'||!d.mode;
    if(!$('researchAgenda').hidden)home.innerHTML=ui.page(s);
    if(projectHome.currentView()==='summary')projectHome.updateAgenda();
  }
  function say(s,message){
    if(!live(s))return;
    s.message=message;
    if(field('status'))field('status').textContent=message;
  }
  function fail(s,error){
    if(!live(s))return;
    if(sheet.open&&field('error'))field('error').textContent=error.message;
    else{
      say(s,error.message);
      if(!field('status'))home.textContent=error.message;
      const retry=btn('重新读取',()=>open());
      (field('status')||home).append(' ',retry);
    }
  }
  function pop(s,action,id='',n){
    if(!live(s))return;
    const {cl,html}=ui.panel(s,action,id,n);
    sheet.className=cl;sheet.innerHTML=html;
    if(!sheet.open)sheet.showModal();
    $('agendaSheetHeading').focus({preventScroll:true});
    s.formDirty=false;
  }
  function close(){
    if(sheet.open)sheet.close();
    sheet.replaceChildren();
    if(current){current.formDirty=false;current.prepared=null}
  }
  sheet.addEventListener('input',()=>{if(current)current.formDirty=true});
  sheet.addEventListener('cancel',e=>{e.preventDefault();close()});
  function leave(){
    const s=current;
    if(s){
      clearInterval(s.clock);clearTimeout(s.timer);
      s.controller.abort();
    }
    current=null;close();home.replaceChildren();count.hidden=true;
  }
  function enqueue(s,task){
    if(!s)return;
    s.queue=s.queue.then(()=>live(s)&&task()).catch(err=>fail(s,err));
    return s.queue;
  }
  async function read(s){
    const res=await api('agenda',{action:'sources'},s.project);
    if(!live(s))throw Error('课题已切换。');
    if(res.revision!==s.revision)throw Error(conflict);
    s.base=res.sources;s.truncated=res.truncated;
    s.rows=A.projectSources(s.data,s.base);
  }
  async function save(s,d){
    if(!live(s))throw Error('课题已切换。');
    if(new Blob([JSON.stringify(d)]).size>4*1024*1024)throw Error('议程超过 4 MiB。请先整理补充材料或缩短内容，原记录未修改。');
    const result=await api('agenda',{action:'write',revision:s.revision,data:d},s.project);
    if(!live(s))throw Error('课题已切换。');
    s.data=d;s.revision=result.revision;s.rows=A.projectSources(d,s.base);
    render(s);
  }
  // Only the user-supplied search expression goes to the literature provider.
  // The agenda never imports, publishes, runs a shell, or writes project memory.
  async function literature(query,signal){
    const params=new URLSearchParams({query:paperQuery(query),format:'json',resultType:'core',pageSize:'12',sort:'P_PDATE_D desc'});
    const res=await fetch(epmc+'/search?'+params,{credentials:'omit',referrerPolicy:'no-referrer',
      signal:AbortSignal.any([signal,AbortSignal.timeout(25000)])});
    if(!res.ok)throw Error('Europe PMC 返回 HTTP '+res.status);
    const hits=(await res.json()).resultList?.result;
    if(!Array.isArray(hits))throw Error('文献服务没有返回有效的结果。');
    return hits.slice(0,12).filter(r=>r.id&&r.source&&r.title).map(r=>{
      const key=encodeURIComponent(r.source)+'/'+encodeURIComponent(r.id);
      const source=r.doi?'https://doi.org/'+encodeURI(r.doi):'https://europepmc.org/article/'+key;
      const text=plain(r.abstractText);
      return {id:'watch:'+key+':v1',kind:'paper',title:plain(r.title).slice(0,350),text:text.slice(0,1800),
        group:'paper:'+source.toLowerCase(),truncated:text.length>1800,created:'',ref:{id:key,version:1,source,scope:'Europe PMC 摘要'}};
    });
  }
  const options=(d,manual=false)=>({manual,mode:d.mode,interests:d.interests});
  function subset(s,focus){
    if(focus==='all')return s.rows;
    const h=s.rows.find(r=>r.id===focus);
    if(!h)throw Error('假设已经更新，请重新选择。');
    return s.rows.filter(r=>r.id===focus||r.kind==='review'&&r.ref.hypothesis===h.ref.id||
      !['hypothesis','review'].includes(r.kind));
  }
  function reviewSummary(n,changed,truncated){
    return '核对了 '+n+' 条材料，'+(changed.length?'更新了 '+changed.length+' 条线索。':'没有需要更新的判断。')+
      (truncated?'部分资料为节选，请核对原记录。':'');
  }
  async function scan(s,focus){
    const now=Date.now(),manual=!!focus;
    if(!s.ready)return;
    const d=structuredClone(s.data);
    const awake=A.wake(d,now);
    if(!manual&&!d.mode){
      if(awake)await save(s,d);
      return;
    }
    await read(s);
    const scheduled=!manual&&A.due(d,now);
    if(scheduled){
      // Reserve an attempt before contacting a service. Concurrent windows
      // cannot spend the same budget or fire the same due check twice.
      d.next=now+d.interval*A.day;
      const useModel=d.model&&A.budgetLeft(d,now)>0;
      if(useModel)d.spent=[...d.spent.filter(t=>now-t<A.day),now];
      await save(s,structuredClone(d));
      if(d.scope.papers&&d.query){
        try{
          d.papers=await literature(d.query,s.controller.signal);
          A.status(d,'Europe PMC 追踪返回 '+d.papers.length+' 条记录。',now);
        }catch(e){A.status(d,'文献追踪未完成，保留上次结果。'+e.message,now)}
      }
      if(!live(s))return;
      if(useModel){
        try{
          const rows=A.projectSources(d,s.base);
          const packet=AgendaModel.prepare(rows,{mode:d.mode,limit:3});
          if(!packet.count){
            d.spent.pop();
            throw Error('没有可发送的资料，本轮不计入额度。');
          }
          const proposals=await AgendaModel.run(packet,{model:d.model,signal:s.controller.signal,automatic:true});
          const ids=A.merge(d,proposals,rows,now,d.model);
          A.status(d,'本机模型回顾更新了 '+ids.length+' 条线索。',now);
        }catch(e){A.status(d,'本机模型回顾未完成。'+e.message,now)}
      }
    }
    if(!live(s))return;
    const rows=manual?subset(s,focus):A.projectSources(d,s.base);
    const stamp=await hash(JSON.stringify([d.mode,d.interests,d.scope,rows.map(r=>r.id)]));
    if(!live(s))return;
    if(!manual&&!scheduled&&stamp===d.seen){
      if(awake)await save(s,d);
      return;
    }
    if(!manual&&!scheduled&&!rows.length&&!d.seen)return;
    const proposals=AgendaCore.analyze(rows,options(d,manual)).filter(c=>!manual||focus==='all'||c.sourceIds.includes(focus));
    const ids=A.merge(d,proposals,rows,now);
    const note=reviewSummary(rows.length,ids,s.truncated);
    if(!manual||focus==='all')d.seen=stamp;
    A.status(d,(scheduled?'定期回顾 · ':manual?'手动复评 · ':'资料变化 · ')+note,now);
    if(manual){s.selected=ids[0]||'';s.filter='all';s.tab='moss'}
    await save(s,d);
    if(manual){close();say(s,note)}
  }
  function open(){
    leave();
    const s=current={gen:epoch,project:active,queue:Promise.resolve(),controller:new AbortController(),
      data:A.defaults(),base:[],rows:[],models:[],tab:'moss',filter:'all',message:'',selected:''};
    home.textContent='正在读取课题议程…';
    enqueue(s,async()=>{
      const r=await api('agenda',{action:'read'},s.project);
      if(!live(s))return;
      s.revision=r.revision;
      if(r.data)s.data=r.data;
      s.ready=true;
      if(s.data.mode)await scan(s);
      else await read(s);
      render(s);
    });
    s.clock=setInterval(()=>{
      if(!live(s)||!s.ready||sheet.open||document.hidden)return;
      if(A.due(s.data,Date.now())||s.data.items.some(x=>x.pause?.until<=Date.now()))enqueue(s,()=>scan(s));
    },60000);
  }
  function changed(){
    const s=current;
    if(!s)return;
    clearTimeout(s.timer);
    s.timer=setTimeout(()=>enqueue(s,()=>scan(s)),550);
  }
  function show(){
    const s=current;
    if(!s)return;
    window.mossStudy?.draw();
    if(s.ready)render(s);
    enqueue(s,async()=>{
      if(!s.ready)return;
      if(s.data.mode)await scan(s);
      else await read(s);
      render(s);
    });
  }
  function goSource(s,index){
    const row=s.rows.find(r=>r.id===s.data.sources[index].id);
    if(!row)throw Error('原记录已更新或当前范围不可用。');
    if(row.kind==='hypothesis'){
      const h=hypothesisHistory.items().find(x=>x.id===row.ref.id);
      if(h){close();hypothesisHistory.view(h,$('projectAgendaTab'),row.ref.version);return}
    }
    if(row.kind==='result'){
      const result=window.resultBook.versions().find(x=>x.id===row.ref.id);
      if(result){close();window.resultBook.showRecord(result,$('projectAgendaTab'));return}
      const j=s.data.observations.findIndex(x=>x.id===row.id);
      if(j>=0)return pop(s,'obs',String(j));
    }
    if(row.kind==='paper'){
      const j=s.data.papers.findIndex(x=>x.id===row.id);
      if(j>=0)return pop(s,'paper',String(j));
      close();return readDoc(row.ref.id);
    }
    throw Error('暂时无法打开原记录。请在研究笔记中核对。');
  }
  async function handle(s,action,id='',n){
    const d=structuredClone(s.data),it=d.items.find(x=>x.id===id),now=Date.now();
    const plan=d.plans.find(p=>p.id===id);
    let message='',rescan=false,after='';
    switch(action){
      case 'close':close();return;
      case 'reload':open();return;
      case 'brief':close();choosePanel('overview','edit');return;
      case 'track':close();choosePanel('research');openResearchTab('exploreSavedTab');return;
      case 'source':return goSource(s,id);
      case 'find':
        close();choosePanel('research');openResearchTab('exploreSearchTab');
        $('onlineQuery').value=d.papers[id].title;$('onlineQuery').focus();return;
      case 'tab':case 'apply':
        if(action==='tab')s.tab=id;
        else{s.tab='moss';s.filter=id}
        close();s.message='';render(s);return;
      case 'select':
        s.selected=id;it.unread=false;home.parentElement.parentElement.scrollTop=0;break;
      case 'review':
        if(it.unread){it.unread=false;await save(s,d)}
        pop(s,action,id);return;
      case 'star':it.star=!it.star;break;
      case 'hide':it.hidden=true;it.unread=false;message='已关闭提醒，可从筛选中恢复。';break;
      case 'snooze':{
        const until=value('until'),days=Number(until)||0;
        it.pause={newMaterial:until==='material',days,until:days?now+days*A.day:0,note:value('reason')};
        it.unread=false;message='已暂缓这条线索。';break;
      }
      case 'resume':
        it.hidden=false;it.pause=null;s.selected=id;s.tab='moss';s.filter='all';break;
      case 'note':
        it.notes.push({text:required('note'),at:now});after='review';break;
      case 'opine':
        it.opinions.push({stance:value('stance'),note:required('reason'),version:it.versions.length,at:now});
        it.unread=false;after='review';break;
      case 'memory':{
        const op=it.opinions[n],v=it.versions[op.version-1];
        const text=[v.title,'我的判断 · '+op.stance,op.note].join('\n');
        if($('memoryText').value.length+text.length+2>$('memoryText').maxLength)throw Error('请先精简课题记忆。');
        close();rememberReply(text);return;
      }
      case 'insert':{
        const input=$('chatInput'),text=(input.value?'\n\n':'')+required('chat');
        if(input.readOnly||input.disabled)throw Error('对话尚未就绪。');
        if(input.value.length+text.length>input.maxLength)throw Error('请先精简对话草稿。');
        close();choosePanel('chat');
        input.setRangeText(text,input.value.length,input.value.length,'end');
        input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();return;
      }
      case 'copyDraft':
        await navigator.clipboard.writeText(sheet.querySelector('.sheetBody').innerText);
        if(live(s)&&sheet.open)field('error').textContent='已复制验证草稿。';return;
      case 'accept':case 'savePlan':case 'editPlan':{
        if(it&&d.plans.some(p=>p.src===it.id))throw Error('这条线索已经加入计划。');
        const update={title:required('title'),goal:required('goal'),done:!!field('done')?.checked,at:now};
        if(plan)Object.assign(plan,update);
        else d.plans.unshift({...update,id:crypto.randomUUID(),src:it?.id,version:it?.versions.length});
        if(it)it.unread=false;
        message='计划已保存，尚未执行。';break;
      }
      case 'remove':d.plans=d.plans.filter(p=>p.id!==id);break;
      case 'switch':
        d.mode=Number(id);d.seen='';rescan=true;break;
      case 'models':{
        const names=await AgendaModel.localModels(s.controller.signal);
        if(!live(s)||!field('model'))return;
        s.models=names;
        const list=field('model'),old=list.value;
        list.replaceChildren(new Option('不使用模型',''),...names.map(name=>new Option(name,name)));
        list.value=names.includes(old)?old:'';
        field('error').textContent='检测到 '+names.length+' 个本机模型。';return;
      }
      case 'configure':{
        for(const k of Object.keys(d.scope))d.scope[k]=field(k).checked;
        d.reminders=Number(value('reminders'));d.interests=value('interests');
        const interval=Number(value('interval'));
        const query=field('online').checked?required('query'):'';
        if(query&&(!interval||!d.scope.papers))throw Error('请同时启用课题文献和定期回顾，或取消联网追踪。');
        if(query)paperQuery(query);
        if(query!==d.query)d.papers=[];
        d.model=value('model');d.budget=Number(value('budget'));
        if(interval!==d.interval)d.next=interval?now+interval*A.day:0;
        d.query=query;d.interval=interval;
        rescan=true;message='设置已保存。';break;
      }
      case 'saveMaterial':{
        if(!d.scope.results)throw Error('请在协作设置中启用成果和补充材料。');
        const title=required('title'),text=required('data'),group=value('group');
        if(d.observations.some(r=>r.title===title&&r.text===text&&r.group===(group?'manual:'+group:'')))throw Error('这份材料已登记。');
        const ref={id:'material-'+crypto.randomUUID(),note:text,question:title,version:1,latest:true};
        d.observations.unshift({id:'result:'+ref.id+':v1',kind:'result',title,text,created:new Date(now).toISOString(),group:group?'manual:'+group:'',ref});
        rescan=true;message=d.mode?'材料已保存。':'材料已保存。可以发起手动复评。';break;
      }
      case 'dropYes':d.observations.splice(Number(id),1);rescan=true;break;
      case 'rebuild':
        await read(s);s.past=AgendaCore.replay(s.rows,options(d,true)).map(v=>({v}));
        pop(s,'past','',0);return;
      case 'manual':await read(s);pop(s,'manual');return;
      case 'local':return scan(s,value('focus'));
      case 'preview':case 'previewLocal':{
        const focus=value('focus');
        await read(s);
        const rows=subset(s,focus);
        const packet=AgendaModel.prepare(rows,{mode:d.mode,limit:3});
        if(!packet.count)throw Error('还没有可供模型复评的材料。');
        const config=action==='preview'?await AgendaModel.configured(s.project):null;
        if(action==='preview'&&!config)throw Error('请先在对话页配置并选择课题模型。');
        if(!live(s)||!sheet.open)return;
        s.prepared={packet,config,rows,focus,model:config?null:d.model};
        pop(s,action);return;
      }
      case 'run':{
        const {packet,config,model,rows,focus}=s.prepared;
        await read(s);
        if(JSON.stringify(rows)!==JSON.stringify(subset(s,focus)))throw Error('可用资料已变化，请重新预览。');
        if(!s.prepared)return;
        field('error').textContent='模型正在核对资料…';
        const result=await AgendaModel.run(packet,{config,model,project:s.project,consent:true,signal:s.controller.signal});
        if(!live(s))return;
        const proposals=result.filter(r=>focus==='all'||r.sourceIds.includes(focus));
        const ids=A.merge(d,proposals,rows,now,model||config.model);
        message='模型复评 · '+reviewSummary(packet.count,ids,true);
        A.status(d,message,now);s.selected=ids[0]||'';s.tab='moss';s.filter='all';break;
      }
      default:pop(s,action,id,n);return;
    }
    await save(s,d);
    if(!live(s))return;
    close();say(s,message);
    if(after)pop(s,after,id);
    if(rescan){
      if(d.mode)await scan(s);
      else await read(s);
    }
  }
  function click(e){
    const button=e.target.closest('button[data-ag]'),s=current;
    if(!button||!s?.ready)return;
    const args=button.dataset.ag.split(':'),fromPage=home.contains(button);
    if(args[0]==='close'){close();return}
    button.disabled=true;
    enqueue(s,async()=>{
      try{if(button.isConnected||fromPage&&!sheet.open)await handle(s,...args)}
      finally{button.disabled=false}
    });
  }
  for(const element of [home,sheet])element.addEventListener('click',click);
  function overview(watching){
    const s=current;
    if(!s?.ready||!live(s))return [];
    if(!watching)return s.data.plans.filter(p=>!p.done).map(p=>({
      title:p.title,state:'验证计划',open:()=>{
        s.tab='mine';choosePanel('overview','agenda');pop(s,'plan',p.id);
      }
    }));
    if(!s.data.mode)return [];
    return A.visible(s.data).filter(it=>it.unread).slice(0,s.data.reminders).map(it=>({
      title:A.latest(it).title,state:'新线索',open:()=>{
        s.tab='moss';s.filter='all';s.selected=it.id;choosePanel('overview','agenda');
      }
    }));
  }
  return {open,leave,show,changed,overview,editing:()=>!!(sheet.open&&current?.formDirty)};
})();
