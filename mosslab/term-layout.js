'use strict';

// A leaf selects one tab. Views and live PTYs are deliberately not part of
// the model, so a layout operation cannot move, fork or restart a process.
function createMossLayout(initial, preferredRatio=.6) {
  const validRatio=n=>Number.isFinite(n)&&n>=.05&&n<=.95;
  if(!validRatio(preferredRatio))preferredRatio=.6;
  const leaf = id => ({tabs:[id],active:id});
  const branch = (a,b,axis,ratio=.5) => ({a,b,axis,ratio});
  const isFile = id => id.startsWith('f:');
  const isTerminal = id => /^[sc]\d{1,2}$/.test(id);
  const script = id => isFile(id) && /\.(py|r|sh)$/i.test(id);
  let tree = initial?.tree || leaf('start'), focus = initial?.focus || 'start';
  let solo = initial?.solo || false;
  const leaves = (n=tree) => n.tabs ? [n] : [...leaves(n.a),...leaves(n.b)];
  const ids = () => leaves().flatMap(n=>n.tabs);
  const find = id => leaves().find(n=>n.tabs.includes(id));
  // Document order is independent of screen position. Moving an editor
  // between splits must not move its tab out from under the pointer.
  let documents=initial?.documents?.slice() || ids().filter(isFile);
  function files(){
    const opened=ids().filter(isFile);
    documents=documents.filter(id=>opened.includes(id));
    for(const id of opened)if(!documents.includes(id))documents.push(id);
    return documents.slice();
  }
  function reorderFile(id,before){
    files();
    if(!documents.includes(id)||id===before)return;
    documents.splice(documents.indexOf(id),1);
    const index=documents.indexOf(before);
    documents.splice(index<0?documents.length:index,0,id);
  }
  function replace(old, next, n=tree) {
    if(n===old)return next;
    if(n.tabs)return n;
    n.a=replace(old,next,n.a);
    n.b=replace(old,next,n.b);
    return !n.a?n.b:!n.b?n.a:n;
  }
  function select(id) {
    const n=find(id);
    if(!n)return;
    n.active=focus=id;
  }
  function remove(id) {
    const n=find(id);
    if(!n)return;
    const pos=n.tabs.indexOf(id);
    n.tabs.splice(pos,1);
    if(!n.tabs.length){
      tree=replace(n,null)||leaf('start');
      if(focus===id)focus=leaves()[0].active;
    }else{
      if(n.active===id)n.active=n.tabs[Math.min(pos,n.tabs.length-1)];
      if(focus===id)focus=n.active;
    }
    if(leaves().length===1)solo=false;
  }
  function substitute(id, other) {
    const n=find(id);
    if(!n||find(other))return;
    n.tabs[n.tabs.indexOf(id)]=other;
    if(n.active===id)n.active=other;
    if(focus===id)focus=other;
  }
  function move(id, target, edge='center', before=null) {
    const old=find(id), n=find(target);
    if(!n || old===n && (n.tabs.length===1 || before===id))return;
    if(old)remove(id);
    if(edge==='center'){
      const pos=n.tabs.indexOf(before);
      n.tabs.splice(pos<0?n.tabs.length:pos,0,id);
    }else{
      const first=['top','left'].includes(edge), axis=['left','right'].includes(edge)?'x':'y';
      tree=replace(n,first?branch(leaf(id),n,axis):branch(n,leaf(id),axis));
      solo=false;
    }
    select(id);
  }
  function add(id, preferred=focus) {
    if(find(id))return select(id);
    if(isTerminal(id)&&find('start')) {
      substitute('start',id);select(id);return;
    }
    // Normal opens stay in the last document group, regardless of type.
    // Explicit moves, splits and presets remain in control of the geometry.
    const sameKind=t=>isFile(t)===isFile(id);
    const anchor=preferred&&sameKind(preferred)&&find(preferred) ? preferred :
      leaves().find(n=>sameKind(n.active))?.active || ids().find(sameKind);
    if(anchor)return move(id,anchor);
    // Reserve the lower part of the first group for a real terminal.
    // The dormant 'start' leaf is never painted or given its own tab.
    const added=leaf(id);
    tree=isFile(id)?branch(added,tree,'y',preferredRatio):branch(tree,added,'y',preferredRatio);
    solo=false;
    select(id);
  }
  // Collapse a pane visually without altering split ratios, tab groups,
  // dormant sessions or their restore targets. Keep resize handles stable.
  function visible(hidden,n=tree) {
    if(n.tabs) {
      if(!hidden(n.active))return n;
      const active=n.tabs.find(t=>!hidden(t));
      return active?{...n,active}:null;
    }
    const a=visible(hidden,n.a),b=visible(hidden,n.b);
    if(!a||!b)return a||b;
    return a===n.a&&b===n.b?n:{...n,a,b,source:n};
  }
  // Keep independent file and terminal groups intact. Reproject a custom
  // arrangement only when the user explicitly asks for a horizontal preset.
  function rowSplit(){
    if(tree.axis==='y' && leaves(tree.a).every(n=>n.tabs.every(isFile)) &&
       leaves(tree.b).every(n=>n.tabs.every(t=>!isFile(t))))return tree;
    return null;
  }
  function setPreferredRatio(ratio){
    if(validRatio(ratio))preferredRatio=ratio;
  }
  function setRatio(ratio){
    if(!validRatio(ratio))return;
    preferredRatio=ratio;
    solo=false;
    if(rowSplit()){tree.ratio=ratio;return}
    if(!ids().some(isFile)||ids().every(isFile))return;
    function project(n,file){
      if(n.tabs){
        const tabs=n.tabs.filter(id=>isFile(id)===file);
        if(!tabs.length)return null;
        return {tabs,active:tabs.includes(n.active)?n.active:tabs[0]};
      }
      const a=project(n.a,file), b=project(n.b,file);
      return a&&b?branch(a,b,n.axis,n.ratio):a||b;
    }
    tree=branch(project(tree,true),project(tree,false),'y',ratio);
  }
  function preset(mode) {
    const list=ids(), original=focus;
    const group=a=>a.length?{tabs:a,active:a.includes(original)?original:a[0]}:null;
    const files=group(list.filter(script)), previews=group(list.filter(t=>isFile(t)&&!script(t)));
    const terminals=list.filter(t=>!isFile(t));
    const join=(a,b,axis,r)=>a&&b?branch(a,b,axis,r):a||b;
    // Keep Codex beside the shells if possible, without starting a new process.
    const shells=terminals.filter(t=>!t.startsWith('c')), codex=terminals.filter(t=>t.startsWith('c'));
    const pair=shells.length&&codex.length?[shells,codex]:[terminals.slice(0,-1),terminals.slice(-1)];
    const [left,right]=pair.map(group);
    const bottom=group(terminals);
    if(mode==='single')tree=group(list);
    else if(['bottom','top','left','right'].includes(mode)){
      const docs=join(files,previews,'x',.52), first=mode==='top'||mode==='left';
      const axis=mode==='top'||mode==='bottom'?'y':'x';
      const size=axis==='y' ? preferredRatio : .55;
      tree=first?join(bottom,docs,axis,1-size):join(docs,bottom,axis,size);
    }
    else if(mode==='side')tree=join(join(files,bottom,'y',.57),previews,'x',.54);
    else if(mode==='duo')tree=join(join(files,previews,'x',.52),join(left,right,'x',.53),'y',.4);
    else if(mode==='four' && left && right)
      tree=join(join(files,left,'y',.60),join(previews,right,'y',.60),'x',.515);
    else tree=join(join(files,previews,'x',.52),bottom,'y',.59);
    solo=false;
  }
  function order(list) {
    for(const n of leaves()){
      const sorted=list.filter(id=>n.tabs.includes(id));
      if(sorted.length===n.tabs.filter(isTerminal).length)
        n.tabs=n.tabs.map(t=>isTerminal(t)?sorted.shift():t);
    }
  }
  function serialize(ordered, scales) {
    // Exclude private tab state such as viewers, buffers and drag handles.
    function write(n){
      return n.tabs?{tabs:[...n.tabs],active:n.active}:
        {a:write(n.a),b:write(n.b),axis:n.axis,ratio:n.ratio};
    }
    const zoom={};
    for(const id of ids())if(isFile(id)&&scales[id])zoom[id]=scales[id];
    const deck={tree:write(tree),focus,solo,order:ordered,zoom};
    // Legacy layouts need no extra field. Only store an explicit permutation.
    const order=files(),list=ids().filter(isFile);
    if(order.some((id,i)=>id!==list[i]))deck.documents=order;
    return deck;
  }
  return {leaves,ids,files,reorderFile,visible,find,add,remove,select,move,substitute,preset,order,serialize,rowSplit,setRatio,setPreferredRatio,
    get tree(){return tree},get focus(){return focus},get solo(){return solo},
    maximize(id){if(find(id)){solo=!solo||id!==focus;select(id)}},
    unzoom(){solo=false}};
}
// Reconstruct only the selected tmux window. Other windows remain tabs.
// A missing or ambiguous rectangle must never hide or duplicate a session.
createMossLayout.tmuxTree=function(rows,focus){
  const parent=rows.find(row=>row.id===focus);
  if(!parent || !/^@\d+$/.test(parent.window))return null;
  const same=rows.filter(row=>row.window===parent.window);
  if(same.length<2 || same.some(p=>![p.left,p.top,p.width,p.height].every(Number.isSafeInteger) ||
      p.left<0 || p.top<0 || p.width<1 || p.height<1))return null;
  const others=rows.filter(p=>p.window!==parent.window).map(p=>p.id);
  function read(group,depth){
    if(group.length===1){
      const active=group[0].id;
      return {tabs:active===focus?[active,...others]:[active],active};
    }
    if(depth>=9)return null;
    // tmux splits leave a full-width or full-height separator. Look for
    // that gap, preferring a balanced cut for long rows of equal panes.
    for(const [axis,pos,size] of [['x','left','width'],['y','top','height']]){
      const sorted=group.slice().sort((a,b)=>a[pos]-b[pos]);
      const edge=p=>p[pos]+p[size];
      let end=edge(sorted[0]), cut=0;
      for(let i=1;i<sorted.length;i++){
        if(end<sorted[i][pos] && Math.abs(i-group.length/2)<Math.abs(cut-group.length/2))cut=i;
        end=Math.max(end,edge(sorted[i]));
      }
      if(!cut)continue;
      const a=read(sorted.slice(0,cut),depth+1),b=read(sorted.slice(cut),depth+1);
      if(!a||!b)return null;
      const ratio=(sorted[cut][pos]-sorted[0][pos])/(end-sorted[0][pos]);
      return {a,b,axis,ratio:Math.max(.05,Math.min(.95,ratio))};
    }
    return null;
  }
  return read(same,0);
};
if(typeof module!=='undefined')module.exports=createMossLayout;
