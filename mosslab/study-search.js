'use strict';

// The palette searches only the open project's already loaded records. File
// lookup, model use and terminal access remain explicit, separate actions.
(()=>{
  const trigger=$('studyFind'),keys=window.mossKeys;
  const t=(zh,en)=>document.documentElement.lang.startsWith('en')?en:zh;
  const normalize=value=>value.normalize('NFKC').toLowerCase().trim();
  const dialog=document.createElement('dialog');
  dialog.id='studySearchDialog';
  dialog.setAttribute('aria-labelledby','studySearchTitle');
  dialog.translate=false;
  dialog.innerHTML=`
    <div class="study-search-head">
      <h2 id="studySearchTitle"></h2>
      <button id="studySearchClose" type="button">Esc</button>
    </div>
    <input id="studySearchInput" type="text" role="combobox" autofocus autocomplete="off"
      spellcheck="false" maxlength="200" aria-controls="studySearchList" aria-expanded="true"
      aria-autocomplete="list" aria-describedby="studySearchStatus">
    <div id="studySearchList" role="listbox"></div>
    <small id="studySearchStatus" role="status"></small>`;
  document.body.append(dialog);
  const input=$('studySearchInput'),list=$('studySearchList'),status=$('studySearchStatus');
  const close=$('studySearchClose');
  let rows=[],matches=[],index=-1,owner=0,generation=0;
  function available(){
    return active>0&&!$('desk').hidden&&(!window.mossTerm?.mounted||window.mossTerm.floating);
  }
  function reset(){
    owner=0;index=-1;rows=[];matches=[];input.value='';
    input.removeAttribute('aria-activedescendant');
    list.replaceChildren();status.textContent='';
  }
  function dismiss(){dialog.close();reset()}
  close.onclick=dismiss;
  dialog.onclose=()=>{if(!dialog.open)reset()};
  dialog.oncancel=e=>{e.preventDefault();dismiss()};
  function desk(tab,options){
    if($('overview').hidden)choosePanel('overview','summary');
    projectHome.enterDesk(tab,options);
  }
  function collect(){
    const actions=t('操作','Action'),entries=[];
    function add(group,title,run,detail='',aliases=''){
      entries.push({group,title,detail,run,search:normalize([group,title,detail,aliases].join(' '))});
    }
    add(actions,t('课题主页','Project home'),()=>choosePanel('overview','summary'),'Alt+1','overview');
    add(actions,t('研究桌面','Research desk'),()=>desk('notes'),'','desk');
    add(actions,t('文献库','Library'),()=>desk('papers'),'','papers 文献 阅读');
    add(actions,t('研究笔记','Research notes'),()=>desk('notes'),'','notes');
    add(actions,t('课题对话','Project chat'),()=>choosePanel('chat'),'Alt+2','讨论 chat');
    add(actions,t('研究历程','Project history'),()=>choosePanel('overview','history'));
    add(actions,t('成果图册','Figure gallery'),()=>choosePanel('overview','gallery'),'','图表 figures');
    add(actions,t('全部研究结果','Project results'),()=>$('allResults').click(),'Alt+8','results');
    add(actions,t('判断变化','Evidence reviews'),()=>choosePanel('overview','review'),'','复评');
    add(actions,t('记忆与权限','Memory and sharing'),()=>choosePanel('overview','memory'),'Alt+4');
    if(!$('deskFileSearch').hidden&&!$('deskFileSearch').disabled)
      add(actions,t('搜索课题文件','Search project files'),()=>$('deskFileSearch').click(),keys.label('fileSearch'),'文件 服务器 本地 files');
    if(!$('terminalTab').hidden)
      add(actions,t('打开 MossTerm','Open MossTerm'),()=>$('studyTerm').click(),'','终端 shell');
    if(!$('studyTheme').hidden)
      add(actions,t('主题中心','Theme center'),()=>$('studyTheme').click(),'','外观 昼夜 theme');
    if(!$('deskShortcuts').hidden)
      add(actions,t('查看快捷键','Keyboard shortcuts'),()=>$('deskShortcuts').click(),keys.label('help'));
    for(const r of window.resultBook.latest()){
      if(r.project!==owner)continue;
      add(t('成果','Result'),r.path.split('/').at(-1),()=>desk('notes',{result:r}),
        ['v'+r.version,r.question].filter(Boolean).join(' · '),r.path);
    }
    for(const d of documents)
      add(t('文献','Paper'),d.title,()=>desk('papers',{docId:d.id}),d.scope||'',d.source);
    for(const n of projectHome.notes())
      add(t('笔记','Note'),n.title,()=>desk('notes',{noteId:n.id}));
    return entries;
  }
  function select(i,scroll=true){
    if(!matches.length)return;
    if(index>=0)list.children[index].setAttribute('aria-selected','false');
    index=(i+matches.length)%matches.length;
    const option=list.children[index];
    option.setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',option.id);
    if(scroll)option.scrollIntoView({block:'nearest'});
  }
  function run(i){
    const entry=matches[i];
    if(!entry||!dialog.open)return;
    const valid=available()&&active===owner&&epoch===generation;
    dismiss();
    if(valid)entry.run();
  }
  function render(){
    const words=normalize(input.value).split(/\s+/);
    const hits=rows.filter(row=>words.every(w=>row.search.includes(w)));
    matches=hits.slice(0,80);index=-1;
    input.removeAttribute('aria-activedescendant');
    list.replaceChildren();
    matches.forEach(({group,title,detail},i)=>{
      const row=textNode('div',''),name=textNode('span',title);
      row.id='studySearchOption'+i;
      row.setAttribute('role','option');row.setAttribute('aria-selected','false');
      row.append(name,textNode('small',group));
      if(detail)row.append(textNode('small',detail));
      row.onmousedown=e=>e.preventDefault();
      row.onclick=()=>run(i);
      row.onpointermove=e=>{if(e.pointerType==='mouse'&&i!==index)select(i,false)};
      list.append(row);
    });
    list.scrollTop=0;select(0,false);
    status.textContent=!hits.length?t('没有匹配项。','No matches.'):
      hits.length>matches.length?t('已显示前 80 项，请缩小范围。','Showing the first 80 matches. Refine your search.'):
      hits.length+t(' 项　↑ ↓ 选择　Enter 打开',' matches　↑ ↓ Select　Enter Open');
  }
  function open(){
    if(!available()||document.querySelector('dialog:modal'))return;
    owner=active;generation=epoch;
    $('studySearchTitle').textContent=t('搜索课题与操作','Search project and actions');
    input.placeholder=t('查找成果、文献、笔记或操作','Find results, papers, notes or actions');
    input.setAttribute('aria-label',input.placeholder);
    list.setAttribute('aria-label',t('匹配项','Matches'));
    close.setAttribute('aria-label',t('关闭搜索','Close search'));
    input.value='';rows=collect();render();
    dialog.showModal();input.focus();
  }
  input.oninput=render;
  input.onkeydown=e=>{
    if(e.defaultPrevented||e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
    if(e.key==='Enter'){e.preventDefault();if(!e.repeat)run(index)}
    if(e.key==='ArrowUp'||e.key==='ArrowDown'){
      e.preventDefault();select(index+(e.key==='ArrowUp'?-1:1));
    }
  };
  trigger.onclick=open;
  trigger.setAttribute('aria-haspopup','dialog');
  trigger.setAttribute('aria-controls',dialog.id);
  function updateHint(){
    const claimed=!!keys.conflict('','Ctrl+K');
    if(claimed)trigger.removeAttribute('aria-keyshortcuts');
    else trigger.setAttribute('aria-keyshortcuts','Control+K');
    trigger.title=t('搜索课题与操作','Search project and actions')+(claimed?'':' (Ctrl+K)');
    const hint=trigger.querySelector('kbd');
    if(hint)hint.hidden=claimed;
  }
  updateHint();
  window.addEventListener('mosskeyschange',updateHint);
  document.addEventListener('keydown',e=>{
    if(e.repeat||!available()||keys.chord(e)!=='Ctrl+K'||keys.action(e)||
        document.querySelector('dialog[open]')||e.target.isContentEditable||
        e.target.closest?.('input,textarea,select,[role=textbox],.xterm,#terminal,#mtWorkspace,.cm-editor'))return;
    e.preventDefault();open();
  });
})();
