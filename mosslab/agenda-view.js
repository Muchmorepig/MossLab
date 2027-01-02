"use strict";

const AgendaView=(()=>{
  /* Lucide 0.468.0
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
  */
  const icons={
    "plus": "<path d=\"M5 12h14\" />\n  <path d=\"M12 5v14\" />",
    "list-filter": "<path d=\"M3 6h18\" />\n  <path d=\"M7 12h10\" />\n  <path d=\"M10 18h4\" />",
    "check": "<path d=\"M20 6 9 17l-5-5\" />",
    "telescope": "<path d=\"m10.065 12.493-6.18 1.318a.934.934 0 0 1-1.108-.702l-.537-2.15a1.07 1.07 0 0 1 .691-1.265l13.504-4.44\" />\n  <path d=\"m13.56 11.747 4.332-.924\" />\n  <path d=\"m16 21-3.105-6.21\" />\n  <path d=\"M16.485 5.94a2 2 0 0 1 1.455-2.425l1.09-.272a1 1 0 0 1 1.212.727l1.515 6.06a1 1 0 0 1-.727 1.213l-1.09.272a2 2 0 0 1-2.425-1.455z\" />\n  <path d=\"m6.158 8.633 1.114 4.456\" />\n  <path d=\"m8 21 3.105-6.21\" />\n  <circle cx=\"12\" cy=\"13\" r=\"2\" />",
    "messages-square": "<path d=\"M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z\" />\n  <path d=\"M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1\" />",
    "chevron-left": "<path d=\"m15 18-6-6 6-6\" />",
    "chevron-right": "<path d=\"m9 18 6-6-6-6\" />",
    "sprout": "<path d=\"M7 20h10\" />\n  <path d=\"M10 20c5.5-2.5.8-6.4 3-10\" />\n  <path d=\"M9.5 9.4c1.1.8 1.8 2.2 2.3 3.7-2 .4-3.5.4-4.8-.3-1.2-.6-2.3-1.9-3-4.2 2.8-.5 4.4 0 5.5.8z\" />\n  <path d=\"M14.1 6a7 7 0 0 0-1.1 4c1.9-.1 3.3-.6 4.3-1.4 1-1 1.6-2.3 1.7-4.6-2.7.1-4 1-4.9 2z\" />",
    "history": "<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\" />\n  <path d=\"M3 3v5h5\" />\n  <path d=\"M12 7v5l4 2\" />",
    "bell-off": "<path d=\"M10.268 21a2 2 0 0 0 3.464 0\" />\n  <path d=\"M17 17H4a1 1 0 0 1-.74-1.673C4.59 13.956 6 12.499 6 8a6 6 0 0 1 .258-1.742\" />\n  <path d=\"m2 2 20 20\" />\n  <path d=\"M8.668 3.01A6 6 0 0 1 18 8c0 2.687.77 4.653 1.707 6.05\" />",
    "bell": "<path d=\"M10.268 21a2 2 0 0 0 3.464 0\" />\n  <path d=\"M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326\" />",
    "chevron-down": "<path d=\"m6 9 6 6 6-6\" />",
    "flask-conical": "<path d=\"M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2\" />\n  <path d=\"M6.453 15h11.094\" />\n  <path d=\"M8.5 2h7\" />",
    "list-checks": "<path d=\"m3 17 2 2 4-4\" />\n  <path d=\"m3 7 2 2 4-4\" />\n  <path d=\"M13 6h8\" />\n  <path d=\"M13 12h8\" />\n  <path d=\"M13 18h8\" />",
    "bookmark": "<path d=\"m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z\" />",
    "git-compare": "<circle cx=\"18\" cy=\"18\" r=\"3\" />\n  <circle cx=\"6\" cy=\"6\" r=\"3\" />\n  <path d=\"M13 6h3a2 2 0 0 1 2 2v7\" />\n  <path d=\"M11 18H8a2 2 0 0 1-2-2V9\" />",
    "ellipsis": "<circle cx=\"12\" cy=\"12\" r=\"1\" />\n  <circle cx=\"19\" cy=\"12\" r=\"1\" />\n  <circle cx=\"5\" cy=\"12\" r=\"1\" />",
    "file-spreadsheet": "<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\" />\n  <path d=\"M14 2v4a2 2 0 0 0 2 2h4\" />\n  <path d=\"M8 13h2\" />\n  <path d=\"M14 13h2\" />\n  <path d=\"M8 17h2\" />\n  <path d=\"M14 17h2\" />",
    "goal": "<path d=\"M12 13V2l8 4-8 4\" />\n  <path d=\"M20.561 10.222a9 9 0 1 1-12.55-5.29\" />\n  <path d=\"M8.002 9.997a5 5 0 1 0 8.9 2.02\" />",
    "refresh-cw": "<path d=\"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8\" />\n  <path d=\"M21 3v5h-5\" />\n  <path d=\"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16\" />\n  <path d=\"M8 16H3v5\" />",
    "file-text": "<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\" />\n  <path d=\"M14 2v4a2 2 0 0 0 2 2h4\" />\n  <path d=\"M10 9H8\" />\n  <path d=\"M16 13H8\" />\n  <path d=\"M16 17H8\" />",
    "settings": "<path d=\"M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z\" />\n  <circle cx=\"12\" cy=\"12\" r=\"3\" />",
    "layers": "<path d=\"M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z\" />\n  <path d=\"M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12\" />\n  <path d=\"M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17\" />",
    "hand": "<path d=\"M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2\" />\n  <path d=\"M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2\" />\n  <path d=\"M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8\" />\n  <path d=\"M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15\" />",
    "x": "<path d=\"M18 6 6 18\" />\n  <path d=\"m6 6 12 12\" />",
    "book-open": "<path d=\"M12 7v14\" />\n  <path d=\"M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z\" />",
    "clock-3": "<circle cx=\"12\" cy=\"12\" r=\"10\" />\n  <polyline points=\"12 6 12 12 16.5 12\" />",
    "table-2": "<path d=\"M9 3H5a2 2 0 0 0-2 2v4m6-6h10a2 2 0 0 1 2 2v4M9 3v18m0 0h10a2 2 0 0 0 2-2V9M9 21H5a2 2 0 0 1-2-2V9m0 0h18\" />",
    "pen-line": "<path d=\"M12 20h9\" />\n  <path d=\"M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z\" />",
    "shield-check": "<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\" />\n  <path d=\"m9 12 2 2 4-4\" />",
    "notebook-pen": "<path d=\"M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4\" />\n  <path d=\"M2 6h4\" />\n  <path d=\"M2 10h4\" />\n  <path d=\"M2 14h4\" />\n  <path d=\"M2 18h4\" />\n  <path d=\"M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z\" />",
    "settings-2": "<path d=\"M20 7h-9\" />\n  <path d=\"M14 17H5\" />\n  <circle cx=\"17\" cy=\"17\" r=\"3\" />\n  <circle cx=\"7\" cy=\"7\" r=\"3\" />",
    "search": "<circle cx=\"11\" cy=\"11\" r=\"8\" />\n  <path d=\"m21 21-4.3-4.3\" />"
};

  const {latest,visible,replay}=AgendaState;
  const modes=['科研助理','科研合作者','独立探索'];
  const kinds={review:'假设复评',rediscover:'重看旧线索',explore:'探索问题'};
  const types={result:'成果',hypothesis:'假设',review:'证据复核',note:'研究笔记',experience:'研究经验',brief:'课题概况',paper:'文献'};
  const filters={all:'全部线索',star:'我的收藏',review:'假设复评',rediscover:'重看旧线索',explore:'探索问题',tentative:'值得关注 · 证据尚弱'};
  const scopes={results:'已登记的成果、备注和议程中的补充材料',hypotheses:'假设、预测与证据复核记录',notes:'课题概况、笔记和已确认的研究经验',papers:'本课题文献库及追踪到的公开摘要'};
  const safe=x=>String(x??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
  const date=x=>Number.isFinite(+new Date(x))?new Date(x).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'';
  const i=name=>`<svg viewBox="0 0 24 24" class="ic" aria-hidden="true">${icons[name]||icons.sprout}</svg>`;
  const b=(action,content,cl='',hint='',attrs='')=>`<button type="button" data-ag="${safe(action)}" class="${cl}" ${hint?'title="'+safe(hint)+'" aria-label="'+safe(hint)+'"':''} ${attrs}>${content}</button>`;
  const icon=(name,action,hint,c='')=>b(action,i(name),'square '+c,hint);
  const pri=(action,label,ic='')=>b(action,(ic?i(ic):'')+label,'primary');
  const sec=(action,label,ic='')=>b(action,(ic?i(ic):'')+label,'outline');
  const link=(action,label,ic='')=>b(action,(ic?i(ic):'')+label,'link');
  const badge=s=>`<span class="tag">${safe(s)}</span>`;
  const fine=s=>`<p class="fine">${safe(s)}</p>`;
  const block=(label,txt)=>`<div class="inset"><h4>${safe(label)}</h4><p>${safe(txt)}</p></div>`;
  const record=(action,ic,title,desc='',meta='')=>b(action,`<span class="thumb">${i(ic)}</span><span class="grow"><span class="recTitle">${safe(title)}</span><span class="recDesc">${safe(desc)}</span></span>${meta?'<span class="sm">'+safe(meta)+'</span>':''}${i('chevron-right')}`,'ag-record');
  const empty=(title,desc,actions='')=>`<div class="ag-card empty">${i('notebook-pen')}<h3>${safe(title)}</h3>${fine(desc)}<div class="flow">${actions}</div></div>`;
  const field=(key,title,value='',limit=1600,line=false,placeholder='')=>`<label class="field" for="ag-${key}">${title}</label>`+
    (line?`<input id="ag-${key}" type="text" maxlength="${limit}" value="${safe(value)}" placeholder="${safe(placeholder)}">`:
      `<textarea id="ag-${key}" rows="4" maxlength="${limit}" placeholder="${safe(placeholder)}">${safe(value)}</textarea>`);
  const pick=(key,label,opts,sel)=>`<label class="field" for="ag-${key}">${label}</label><select id="ag-${key}">`+
    opts.map(([v,t])=>`<option value="${safe(v)}" ${String(v)===String(sel)?'selected':''}>${safe(t)}</option>`).join('')+'</select>';
  const check=(key,title,on)=>`<label class="tick"><input id="ag-${key}" type="checkbox" ${on?'checked':''}>${title}</label>`;
  const cancel=()=>b('close','取消','muted');
  const score=(v)=>`<div class="flow">${badge('科学价值 '+v.value+'/5')}${badge('证据强度 '+v.evidence+'/5')}${badge('兴趣相关 '+v.interest+'/5')}</div>`+fine(v.reason);
  const lead=v=>badge(kinds[v.kind])+`<h3>${safe(v.title)}</h3>`;
  const sources=(d,v,aliases=[])=>[...v.sourceIds,...(v.duplicateIds||[]),...aliases.filter(r=>r.key===v.key).map(r=>r.id)].map(id=>d.sources.find(s=>s.id===id)).filter(Boolean);
  const join=(d,it)=>{
    const plan=d.plans.find(p=>p.src===it.id);
    return plan?sec('plan:'+plan.id,'已加入计划','check'):pri('join:'+it.id,'加入我的计划','plus');
  };
  function plot({labels,lines}){
    const values=lines.flatMap(l=>l.values);
    if(!values.length||!values.every(Number.isFinite))return '';
    const lo=Math.min(...values),hi=Math.max(...values);
    const scale=Math.max(Math.abs(lo),Math.abs(hi))||1;
    const a=lo===hi?-1:lo/scale,z=lo===hi?1:hi/scale;
    const x=n=>53+418*n/Math.max(1,labels.length-1);
    const y=v=>152-134*(v/scale-a)/(z-a);
    const ticks=Array.from({length:5},(_,k)=>`<path d="M49 ${152-k*33.5}h428" stroke="var(--line)" stroke-dasharray="4 5"/>
      <text x="42" y="${156-k*33.5}" text-anchor="end">${Number(((a+(z-a)*k/4)*scale).toPrecision(3))}</text>`);
    const show=lines.slice(0,2);
    const draw=(l,j)=>`<g class="series-${j}"><polyline points="${l.values.map((v,k)=>x(k)+','+y(v)).join(' ')}" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/>
      ${l.values.map((v,k)=>`<circle cx="${x(k)}" cy="${y(v)}" r="${labels.length>36?2:4.5}" stroke="var(--paper)" stroke-width="1.6" fill="currentColor"><title>${safe(labels[k]+' · '+l.name+' '+v)}</title></circle>`).join('')}</g>`;
    const legend=show.map((l,j)=>`<span class="series-${j}"><i></i>${safe(l.name)}</span>`).join('');
    return `<div class="chartbox"><div class="between"><strong>观测值</strong><div class="flow legend">${legend}</div></div>
      <svg class="ag-chart" viewBox="0 0 500 188" role="img" aria-label="${safe(show.map(l=>l.name).join('、'))} 的观测值">${ticks.join('')}
      ${labels.map((t,k)=>k%Math.ceil(labels.length/7)?'':`<text x="${x(k)}" y="176" text-anchor="middle">${safe(t.slice(0,7))}</text>`).join('')}
      ${show.map(draw).join('')}</svg>${fine((lines.length>2?'仅绘前两列 · ':'')+'按记录顺序等距展示，未检验显著性。')}</div>`;
  }
  function table({labels,lines}){
    return `<div class="dataBox"><table><thead><tr><th>观测点</th>${lines.map(l=>'<th>'+safe(l.name)+'</th>').join('')}</tr></thead><tbody>`+
      labels.map((t,k)=>'<tr><th>'+safe(t)+'</th>'+lines.map(l=>'<td>'+safe(l.values[k])+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
  }
  function feature(d,it){
    const v=latest(it),op=it.opinions.at(-1),rows=sources(d,v,it.aliases);
    const left=v.series?plot(v.series):`<div class="material"><h4>为什么现在值得看</h4>${fine(v.reason)}
      ${rows.slice(0,2).map(r=>record('evidence:'+it.id,'file-text',r.title,types[r.kind])).join('')}</div>`;
    return `<article class="ag-card focus"><div class="between">
      <div class="meta"><strong>${i('sprout')}Moss 的观察</strong>${kinds[v.kind]} · ${date(v.at)}</div>
      <div class="tools">${icon('bookmark','star:'+it.id,it.star?'取消收藏':'收藏线索',it.star?'saved':'')}${icon('ellipsis','more:'+it.id,'更多操作')}</div></div>
      <h2>${safe(v.title)}</h2><p class="summary">${safe(v.summary)}</p>
      <div class="twos">${left}<div class="reason">
        <div class="change"><span>${v.kind==='review'?'原预测或判断':'此前记录'}</span><p>${safe(v.prior)}</p></div>
        <div class="change new"><span>Moss 的新判断</span><p>${safe(v.judgment)}</p></div>
        ${link('review:'+it.id,'查看判断变化'+i('chevron-right'))}</div></div>
      ${op?block('我的判断 · '+op.stance,op.note):''}
      <div class="cardFoot">${link('evidence:'+it.id,rows.length+' 条来源'+i('chevron-right'),'layers')}
      <div class="flow right">${b('pause:'+it.id,'暂缓','muted')}${sec('chat:'+it.id,'与 Moss 讨论','messages-square')}${join(d,it)}</div></div>
    </article>`;
  }
  function page(s){
    const d=s.data,list=visible(d,s.filter),later=d.items.filter(it=>it.pause&&!it.hidden);
    const top=`<div class="between headline"><h1>研究议程</h1><div class="tools">${sec('mode',modes[d.mode]+i('chevron-down'),'sprout')}${sec('replay','历史回放','history')}${icon('settings-2','settings','协作设置')}</div></div>`;
    const tabs=[['moss','Moss 的议程',list.length],['mine','我的计划',d.plans.length],['later','已暂缓',later.length]];
    let body=top+'<div class="tabs">'+tabs.map(([key,t,n])=>b('tab:'+key,t+(n?' <span>'+n+'</span>':''),s.tab===key?'is':'','',`aria-pressed="${s.tab===key}"`)).join('')+
      (s.tab==='mine'?link('add','新计划','plus'):link('filter',s.filter==='all'?'筛选':'已筛选','list-filter'))+'</div>';
    body+='<div id="ag-status" role="status">'+safe(s.message)+'</div>';
    if(s.tab==='mine')return body+fine('在这里编辑验证思路，确认后由你执行。课题概况中的原计划单独保留。')+
      (d.plans.length?'<div class="ag-card list">'+d.plans.map(p=>record('plan:'+p.id,p.done?'check':'goal',p.title,p.done?'已完成':p.goal.slice(0,110),p.src?'来自议程':'我的计划')).join('')+'</div>':empty('还没有研究计划','从 Moss 的提议中选择，或直接写下你的想法。',sec('add','新计划','plus')))+
      (brief.plan?block('课题概况 · 已有计划',brief.plan)+link('brief','编辑课题概况'):'');
    if(s.tab==='later')return body+(later.length?'<div class="ag-card list">'+later.map(it=>`<div class="between">${record('pause:'+it.id,'clock-3',latest(it).title,(it.pause.until?date(it.pause.until):it.pause.newMaterial?'等相关新材料':'手动恢复')+' '+it.pause.note)}${sec('resume:'+it.id,'恢复')}</div>`).join('')+'</div>':
      empty('没有暂缓的议题','可以等新材料出现，或指定重新关注的时间。',sec('tab:moss','返回议程')));
    if(d.mode===0)body+=fine('手动模式已开启。已有判断会保留，只有你发起复评时才会生成新观察。');
    const it=list.find(x=>x.id===s.selected)||list[0];
    if(it){
      const rest=list.filter(x=>x!==it);
      body+=feature(d,it);
      if(rest.length)body+=`<div class="lower"><h3>其他研究线索</h3><div class="ag-card list">${rest.map(x=>{
        const a=latest(x);
        return record('select:'+x.id,x.star?'bookmark':({review:'git-compare',rediscover:'history',explore:'telescope'})[a.kind],a.title,
          [x.unread?'未读':'',kinds[a.kind],date(a.at)].filter(Boolean).join(' · '),a.value>=4&&a.evidence<3?'值得追踪 · 待验证':a.engine);
      }).join('')}</div></div>`;
    }else body+=empty(s.filter==='all'?'还没有值得提醒的线索':'当前筛选下没有线索',
      '登记研究假设和成果，或补充一张带表头的观测表。Moss 会对照原预测，检查反例和其他解释。',
      (s.filter==='all'?sec('track','查看研究假设'):sec('filter','切换筛选'))+pri('material','补充材料','plus'));
    return body+`<div class="between lower">${link('log','复评记录','history')}<div class="flow">${it?link('material','补充材料','plus'):''}${link('manual','手动复评','refresh-cw')}</div></div>`;
  }

  function details(s,action,id,n){
    const d=s.data,it=d.items.find(item=>item.id===id),v=it&&latest(it);
    const key=t=>t+':'+id;
    const plan=d.plans.find(p=>p.id===id);
    const opinions=it?.opinions||[];
    const version=it?.versions[n]||v;
    const close=sec('close','关闭');
    const log=(label,txt)=>`<div class="log"><h4>${safe(label)}</h4><p>${safe(txt)}</p></div>`;
    const choose=(options,current,go)=>options.map(([value,name,desc,ic])=>record(go+':'+value,ic||'list-filter',name,desc,value===current?'已选':'')).join('');
    switch(action){
      case 'review':return ['判断变化',lead(v)+
        log('此前记录',v.prior)+log('新增材料',v.summary)+log('Moss 独立判断 · '+v.engine,v.judgment)+
        link(key('evidence'),'核对证据来源','layers')+'<hr>'+
        block('反例与混杂因素',v.challenge)+block('还有哪些解释？',v.alternative)+block('什么会改变判断？',v.next)+
        score({...v,interest:it.interest??v.interest})+link(key('timeline'),'回看这条线索的 '+it.versions.length+' 次判断','history')+
        '<hr><h3>我的判断</h3>'+(!opinions.length?fine('尚未表态。可以认可反例，同时保留对解释的异议。'):'')+
        opinions.map((op,j)=>block(op.stance+' · 第 '+op.version+' 次复评 · '+date(op.at),op.note)+link(key('memory')+':'+j,'加入课题记忆草稿')).reverse().join('')+
        it.notes.map(r=>block('讨论笔记 · '+date(r.at),r.text)).join('')+
        fine('你的判断与 Moss 的判断分别保存。只有你在记忆页核对并保存后，内容才会写入课题记忆。'),
        sec(key('decide'),'记录我的判断','pen-line')+join(d,it)];
      case 'evidence':{
        const rows=sources(d,version,n==null?it.aliases:[]);
        const groups=rows.filter(r=>r.group).map(r=>r.group);
        return ['证据来源',lead(version)+fine('以下为复评时的版本和摘录。记录条数不等于独立样本数。'+
          (new Set(groups).size<groups.length?'有同源记录，不能重复计作独立证据。':''))+
          (version.series?table(version.series):'')+rows.map(r=>{
            const cite=version.citations?.find(c=>c.id===r.id);
            const jump=s.rows.some(row=>row.id===r.id)&&(['result','hypothesis','paper'].includes(r.kind));
            return block(types[r.kind]+' · '+r.title+(r.truncated?'（节选）':''),r.text)+
              fine(r.id+(r.group?' · 来源组 '+r.group:'')+(r.ref.source?' · '+r.ref.source:''))+
              (cite?block('Moss 引用的原文',cite.quote):'')+(jump?link('source:'+d.sources.indexOf(r),'查看原始记录','file-text'):'');
          }).join(''),close,'wide'];
      }
      case 'decide':return ['记录我的判断',lead(v)+block('Moss 的判断',v.judgment)+
        pick('stance','我对这次复评的意见',['保留异议','同意这次复评','暂时无法判断'].map(t=>[t,t]),'保留异议')+
        field('reason','我的依据或需要重新核对的条件'),cancel()+pri(key('opine'),'保存判断')];
      case 'more':return ['管理这条线索',lead(v)+record(key('star'),'bookmark',it.star?'取消收藏':'收藏线索')+
        record(key('decide'),'pen-line','记录我的判断')+record(key('pause'),'clock-3','暂缓并设置条件')+
        record(key('hide'),'bell-off','不再提醒这条线索','可以从筛选中恢复'),close,'center'];
      case 'pause':return ['暂缓线索',lead(v)+pick('until','重新关注的条件',
        [['material','相关新材料出现时'],['7','一周后'],['30','30 天后'],['manual','等我手动恢复']],
        it.pause?.days||(!it.pause||it.pause.newMaterial?'material':'manual'))+field('reason','备注（可选）',it.pause?.note),
        (it.pause?sec(key('resume'),'现在恢复'):cancel())+pri(key('snooze'),'保存暂缓条件'),'center'];
      case 'chat':return ['与 Moss 讨论',lead(v)+fine('准备一条可编辑的对话草稿。仅在你点击对话页的发送按钮后才会交给模型。')+
        field('chat','讨论内容',[v.title,v.summary,'Moss 的判断：'+v.judgment,'其他解释：'+v.alternative,'请指出最有力的反例，并说明怎样区分这些解释。'].join('\n'),4000)+
        field('note','我的讨论笔记（仅在本地保存）')+link(key('note'),'保存讨论笔记','notebook-pen'),cancel()+pri(key('insert'),'放入对话草稿')];
      case 'plan':case 'join':case 'add':{
        const title=plan?.title??v?.title??'',goal=plan?.goal??v?.plan??'';
        return [plan?'我的计划':v?'加入我的计划':'新建研究计划',
          (v?block('Moss 的提议',v.judgment):'')+field('title','计划名称',title,500,true)+field('goal','验证思路',goal,4000)+
          (plan?check('done','已完成',plan.done)+(plan.src?link('review:'+plan.src,'回看关联判断'):''):'')+
          fine('只保存到当前课题的个人计划。不会提交任务或修改记忆。'),
          (plan?b(key('delete'),'移除计划','muted')+sec(key('draft'),'验证草稿'):cancel())+
          pri((plan?'editPlan:':v?'accept:':'savePlan:')+id,plan?'保存修改':v?'确认加入':'保存计划'),'center'];
      }
      case 'delete':return ['移除计划',block('即将移除',plan.title)+fine('相关线索和历史判断都会保留。'),cancel()+pri(key('remove'),'确认移除'),'center'];
      case 'draft':{
        const src=d.items.find(x=>x.id===plan.src),original=src?.versions[plan.version-1];
        return ['验证方案 · 草稿',block(plan.title,plan.goal)+(original?
          block('需要核对的材料',sources(d,original).map(r=>r.title+' · '+r.id).join('\n'))+
          block('干扰因素',original.challenge)+block('区分解释的条件',original.next):'')+
          fine('由你核对输入、方法与资源后决定是否执行。此处不会运行命令。'),
          sec(key('plan'),'返回计划')+pri('copyDraft','复制草稿')];
      }
      case 'filter':return ['筛选议程',choose(Object.entries(filters),s.filter,'apply')+
        '<hr><h4>不再提醒</h4>'+(d.items.filter(x=>x.hidden).map(x=>record('resume:'+x.id,'bell',latest(x).title,'点击恢复')).join('')||fine('没有关闭提醒的线索。')),close];
      case 'mode':return ['协作模式',fine('每个课题单独设置。已有判断会保留，计划和执行仍由你决定。')+
        choose(modes.map((name,j)=>[j,name,['仅在你发起复评时工作，停止定期检查。','跟进新成果、已保存的假设和直接相关的旧线索。','进一步探索跨资料关联，保留证据较弱的高价值问题。'][j],['hand','sprout','telescope'][j]]),d.mode,'switch'),
        link('settings','资料与预算设置','settings')+close,'center'];
      case 'settings':return ['协作设置',link('mode',modes[d.mode]+' · 切换协作模式','sprout')+
        '<h3>可关注的资料</h3>'+Object.entries(scopes).map(([k,t])=>check(k,t,d.scope[k])).join('')+
        fine('仅使用当前课题已登记的内容。关闭后不再用于新复评，历史判断保留当时的摘录。不会扫描目录、终端和对话。')+
        field('interests','个人兴趣关键词（只影响兴趣相关度）',d.interests,200,true)+
        pick('reminders','侧栏提醒上限',[[0,'静默'],[1,'只提示首要线索'],[3,'最多 3 条'],[5,'最多 5 条']],d.reminders)+
        '<hr><h3>定期回顾</h3>'+pick('interval','仅在课题打开时检查，到期后下次打开补查一次',[[0,'关闭'],[1,'每天'],[7,'每周'],[30,'每 30 天']],d.interval)+
        fine('手动模式会暂停定期回顾。资料变化时的本地规则检查无需模型。')+
        pick('model','回顾时使用的本机 Ollama 模型',[['','不使用模型'],...[...new Set([d.model,...s.models].filter(Boolean))].map(m=>[m,m])],d.model)+
        link('models','检测本机模型','refresh-cw')+
        pick('budget','定期调用模型的 24 小时上限',[[1,'1 次'],[2,'2 次'],[3,'3 次']],d.budget)+
        field('query','Europe PMC 追踪词（可留空）',d.query,240,true)+check('online','允许定期向 Europe PMC 发送上面的检索词',!!d.query)+
        fine('联网追踪还需开启文献和定期回顾。每轮仅检索一次，保留最近一批最多 12 条摘要，不发送课题材料。课题模型每次都需单独确认。'),
        cancel()+pri('configure','保存设置')];
      case 'material':return ['补充材料',fine('保存为当前课题的议程材料，用于复评。也可以直接在成果图册的备注里登记观测表。')+
        field('title','关联问题或材料标题','',300,true)+field('data','观察记录或数据表','',3000,false,'日龄,Treatment,Control\n0,1,1\n3,3,2\n6,2,5')+
        fine('支持 CSV、TSV 和 Markdown 表。第一列为观测点，后两列为同量纲数据。')+
        field('group','来源组（同一批材料请填同一标识）','',100,true)+
        (d.observations.length?'<hr><h4>已补充的材料</h4>'+d.observations.map((r,k)=>record('obs:'+k,'table-2',r.title,date(r.created))).join(''):''),
        cancel()+pri('saveMaterial','保存材料')];
      case 'obs':return ['补充材料',block(d.observations[id].title,d.observations[id].text)+fine(d.observations[id].group),
        close+sec(key('drop'),'移除材料')];
      case 'drop':return ['移除补充材料',fine('不再用于复评。以往的判断和来源摘录仍然保留。'),cancel()+pri(key('dropYes'),'确认移除'),'center'];
      case 'manual':return ['手动复评',
        fine('本次可用 '+s.rows.length+' 条材料。'+(s.truncated?'有资料因数量或长度限制只读取了部分内容。':''))+
        pick('focus','复评范围',[['all','当前授权范围内的全部资料'],...s.rows.filter(r=>r.kind==='hypothesis'&&r.ref.latest).map(r=>[r.id,r.title+' · '+r.id])],'all')+
        block('本地规则','对照预测和实际观测，查找反例、旧线索及其他解释。相同材料不重复提醒。')+
        sec('local','本地规则复评','refresh-cw')+
        '<hr><h3>使用模型独立审阅</h3>'+fine('先审阅将要发送的材料，再决定是否发送。只接受附有可核对原文的判断。')+
        (d.model?sec('previewLocal','预览本机模型输入'):'')+sec('preview','预览课题模型输入'),
        link('settings','协作设置')+close];
      case 'preview':case 'previewLocal':{
        const {packet,config,model}=s.prepared;
        return ['核对本次发送',block('目标模型',config?[config.label!==config.model&&config.label,config.model,config.base_url].filter(Boolean).join('\n'):model+' · 本机 Ollama')+
          fine('共 '+packet.count+' 条节选。可能包含未发表的内容，请核对目标服务和以下完整提示。')+
          block('本次全部内容',packet.preview),cancel()+pri('run','仅发送这一次'),'wide'];
      }
      case 'timeline':case 'replay':case 'step':case 'past':{
        const list=replay(d).filter(r=>!id||r.item.id===id);
        const past=action==='past';
        const events=past?s.past:list;
        const j=n==null?events.length-1:Math.min(events.length-1,Math.max(0,+n));
        const event=events[j];
        const move=pos=>(past?'past':'step')+':'+id+':'+pos;
        const at=event?.v;
        return [past?'按材料日期重建':'历史回放',(!event?fine('暂无可回放的判断。'):
          `<div class="between">${j?link(move(j-1),'上一步','chevron-left'):'<span></span>'}${badge((j+1)+' / '+events.length)}${j+1<events.length?link(move(j+1),'下一步'+i('chevron-right')):'<span></span>'}</div>`+
          fine(date(at.at)+' · '+(past?'按当时可用材料推演，不写入真实记录':at.engine+' · 已保存的判断'))+
          lead(at)+log('原始预测或记录',at.prior)+log('当时可见的材料',at.summary)+(at.series?plot(at.series):'')+block('Moss 的判断',at.judgment)+
          block('还需核实',at.next)+(past?fine(at.sourceIds.join(' · ')):link('evidence:'+event.item.id+':'+event.n,'核对当时的来源','layers')))+
          (past?fine('只使用有日期的记录，逐步加入材料。不拆分同一次登记的数据表。'):''),
          (past?sec('replay','实际记录'):sec('rebuild','按材料日期重建'))+close,'wide'];
      }
      case 'log':return ['复评记录',
        block('当前课题',modes[d.mode]+' · '+s.rows.length+' 条可用资料'+(s.truncated?' · 部分资料已截断':'')+
          (d.interval&&d.mode?' · 下次回顾 '+date(d.next):' · 定期回顾已暂停'))+
        (d.papers.length?'<h4>最近追踪的文献</h4>'+d.papers.map((r,j)=>record('paper:'+j,'book-open',r.title)).join(''):'')+
        (d.runs.map(r=>log(date(r.at),r.note)).join('')||fine('暂无新的复评记录。')),sec('reload','重新读取')+close];
      case 'paper':return ['追踪文献',block(d.papers[id].title,d.papers[id].text)+fine(d.papers[id].ref.source),
        close+sec(key('find'),'去文献库检索')];
    }
  }
  function panel(s,action,id='',n){
    const [heading,body,buttons='',cl='']=details(s,action,id,n);
    return {cl,html:`<div class="sheetHead"><h2 id="agendaSheetHeading" tabindex="-1">${safe(heading)}</h2>${icon('x','close','关闭窗口')}</div>
      <div class="sheetBody">${body}</div><div id="ag-error" role="alert"></div><div class="sheetBar">${buttons}</div>`};
  }
  return {page,panel,date};
})();
