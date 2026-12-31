const {test}=require('node:test');
const assert=require('node:assert/strict');
const {runInNewContext}=require('node:vm');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const script=readFileSync(join(__dirname,'../mosslab/term-home.js'),'utf8');

function launcher(display={}) {
  const nodes=new Map(), events=[], calls=[];
  const node=()=>({
    children:[],dataset:{},style:{setProperty(k,v){this[k]=v}},
    classList:{toggle(name,on){this[name]=on}},
    get valueAsNumber(){return Number(this.value)},
    append(...items){this.children.push(...items)},
    replaceChildren(...items){this.children=items},
    setAttribute(k,v){this[k]=v},cloneNode:node,after(){},
    showModal(){this.open=true},close(){this.open=false;this.onclose?.()}
  });
  function $(id) {
    if (!nodes.has(id)) nodes.set(id,node());
    return nodes.get(id);
  }
  $('appTheme').options=[node(),node()];
  $('appTheme').value='light';
  const document={body:node(),createElementNS:node,addEventListener(k,handler){this[k]=handler}};
  document.body.dispatchEvent=e=>events.push(e.type);
  const window={
    mossSettings:{async syncTheme(value){return $('appTheme').value=value??'light'}},
    mossTerm:{
      placeDialog(){},
      display:Promise.resolve(display),
      async command(action,project,{layout}) {
        calls.push([action,project,{...layout}]);
        return {...layout,top:false};
      }
    }
  };
  runInNewContext(script,{window,document,$,Event});
  return {window,$,events,calls,ready:document.DOMContentLoaded};
}

const flushed=()=>new Promise(resolve=>setImmediate(resolve));

test('MossLab shares workspace scenes and respects terminal-only and disabled backgrounds',async()=>{
  const {window,$,calls,ready}=launcher({workspaceForest:true,strength:60});
  await ready();
  const surfaces=[$('landing'),$('desk')];
  for(const surface of surfaces){
    assert.equal(surface.classList['mt-with-forest'],true);
    assert.equal(surface.classList['mt-shared-bg'],true);
    assert.equal(surface.style['--mt-wall-strength'],'0.6');
  }
  await window.mossTermAppearance.reload({background:'wave',strength:25});
  for(const [index,surface] of surfaces.entries()){
    assert.equal(surface.classList['mt-with-forest'],false);
    assert.equal(surface.style['--mt-wall-strength'],'0.25');
    const id=index===0?'mlHomeHills':'mlDeskHills';
    assert.equal(surface.children.find(el=>el.id===id).dataset.pattern,'wave');
  }
  for(const value of [{backgroundGlobal:false},{strength:0},{background:'off'}]){
    await window.mossTermAppearance.reload(value);
    for(const surface of surfaces)assert.equal(surface.classList['mt-shared-bg'],false);
  }
  assert.deepEqual(calls,[]);
});

test('a shared forest defaults on for fresh workspaces and retains explicit background preferences',async()=>{
  const {window,$,calls,ready}=launcher({forestMode:'natural',restoreLayout:true});
  const shared=()=>$('mtWorkspace').classList['mt-shared-bg'];
  await ready();
  assert.equal($('mtPattern').value,'forest');
  assert.equal($('mtBackgroundScope').value,'workspace');
  assert.equal(shared(),true);
  $('mtBackgroundScope').value='terminal';
  $('mtBackgroundScope').onchange();
  await flushed();
  assert.deepEqual(calls,[['display',null,{backgroundGlobal:false}]]);
  assert.equal(shared(),false);
  await window.mossTermAppearance.reload({workspaceForest:true,background:'off',backgroundGlobal:false});
  assert.equal($('mtPattern').value,'forest');
  assert.equal($('mtBackgroundScope').value,'terminal');
  await window.mossTermAppearance.reload({background:'off'});
  assert.equal($('mtPattern').value,'off');
  assert.equal($('mtBackgroundScope').disabled,true);
  assert.equal(shared(),false);
  await window.mossTermAppearance.reload({background:'wave'});
  assert.equal(shared(),true);
  assert.equal($('mtPattern').value,'wave');
  $('mtStrength').value='0';
  $('mtStrength').oninput();
  assert.equal(shared(),false);
  assert.equal(calls.length,1);
});

test('only built-in contour shapes can be restored, and preview is separate from saving',async()=>{
  const {window,$,events,calls,ready}=launcher({background:'url(https://invalid/)',strength:125});
  await ready();
  assert.equal($('mtPattern').value,'ridge');
  assert.equal($('mtPercentage').value,'100%');
  assert.ok($('mtHills').children.every(p=>/^[0-9. MCS-]+$/.test(p.d)));
  const first=$('mtHills').children[0].d;
  $('mtStrength').value='25';
  $('mtStrength').oninput();
  assert.equal($('mtHills').style['--mt-strength'],'0.25');
  assert.deepEqual(calls,[]);
  $('mtPattern').value='wave';
  $('mtPattern').onchange();
  await flushed();
  assert.notEqual($('mtHills').children[0].d,first);
  assert.deepEqual(calls,[['display',null,{background:'wave',strength:25}]]);
  assert.deepEqual(events,['mosstermappearancechange']);
  await window.mossTermAppearance.reload({background:'off',strength:0});
  assert.equal($('mtHills').children.length,0);
  assert.equal($('mtStrength').disabled,true);
  assert.equal($('mtPercentage').value,'0%');
  assert.equal(calls.length,1);
});

test('a rejected update restores the last saved pattern and shared theme',async()=>{
  const {window,$,events,ready}=launcher({background:'wave',strength:20});
  await ready();
  $('mtAppearanceButton').onclick();
  assert.equal($('mtAppearance').open,true);
  $('mtTheme').value='dark';
  await $('mtTheme').onchange();
  assert.equal($('appTheme').value,'dark');
  window.mossSettings.syncTheme=window.mossTerm.command=async()=>{throw Error('offline')};
  $('mtTheme').value='light';
  await $('mtTheme').onchange();
  assert.equal($('mtTheme').value,'dark');
  $('mtPattern').value='off';
  $('mtPattern').onchange();
  await flushed();
  assert.equal($('mtPattern').value,'wave');
  assert.equal($('mtStrength').disabled,false);
  assert.equal($('mtAppearanceNotice').textContent,'offline');
  assert.deepEqual(events,['mosstermappearancechange']);
});

test('local preview reads only the selected prefix and ignores closed selections',async()=>{
  const {window,$,calls}=launcher();
  const picker=$('mtReadFile');
  const rendered=[];
  window.fileContent={render(s,kind,data,size){
    rendered.push([s.file.name,kind,data.byteLength,size]);
    assert.equal(s.file.paths.lossy,true);
  }};
  const MiB=1024*1024;
  function choose(name) {
    picker.files=[{name,size:5*MiB,slice:(from,to)=>new Blob([new Uint8Array(to-from)])}];
    return picker.onchange();
  }
  const pending=choose('ignored.txt');
  $('mtReadClose').onclick();
  await pending;
  await choose('table.TSV');
  $('mtReadClose').onclick();
  await choose('notes.md');
  $('mtReadClose').onclick();
  assert.deepEqual(rendered,[['table.TSV','table',2*MiB,5*MiB],['notes.md','md',MiB/2,5*MiB]]);
  assert.equal($('mtReadName').textContent,'');
  assert.equal(picker.value,'');
  assert.deepEqual(calls,[]);
});

test('local clock blends through all four phases and reduced motion uses still palettes',()=>{
  const window={};
  runInNewContext(readFileSync(join(__dirname,'../mosslab/term-landscape.js'),'utf8'),{window});
  const {colors,mode}=window.mossForest;
  const at=(hour,minute=0,reduce=false)=>colors('natural',false,new Date(2026,4,18,hour,minute),reduce);
  assert.equal(mode('https://invalid.invalid/'),'theme');
  assert.equal(colors('theme',false),at(6,30));
  assert.equal(colors('theme',true),at(23));
  assert.equal(at(0),at(23,59));
  assert.equal(colors('day'),at(12));
  assert.equal(colors('dusk'),at(18));
  const twilight=at(19,30);
  assert.ok(twilight.stars>0&&twilight.stars<1);
  assert.ok(twilight.ridges.every(c=>/^#[0-9a-f]{6}$/.test(c)));
  assert.equal(at(19,12,true),at(18));
  assert.equal(at(20,1,true),at(23));
  for(let i=0;i<1440;i++){
    const palette=at(0,i);
    assert.ok(palette.height>=100&&palette.height<=210);
    assert.ok(palette.stars>=0&&palette.stars<=1);
  }
});

test('restore choice and forest toggles patch the display record independently',async()=>{
  const {window,$,ready,calls}=launcher({restoreLayout:false});
  await ready();
  assert.equal(window.mossTermAppearance.restoreLayout,false);
  $('mtRestoreLayout').checked=true;
  $('mtRestoreLayout').onchange();
  $('mtNatural').onclick();
  $('mtPattern').value='forest';
  $('mtPattern').onchange();
  $('mtPattern').value='wave';
  $('mtPattern').onchange();
  await flushed();
  assert.deepEqual(calls.map(x=>x[2]),[
    {restoreLayout:true},{forestMode:'natural'},
    {background:'off',strength:42,workspaceForest:true},
    {background:'wave',strength:42,workspaceForest:false}
  ]);
  assert.equal(window.mossTermAppearance.restoreLayout,true);
  window.mossTerm.command=async()=>{throw Error('write failed')};
  $('mtRestoreLayout').checked=false;
  $('mtRestoreLayout').onchange();
  await flushed();
  assert.equal(window.mossTermAppearance.restoreLayout,true);
  assert.equal($('mtRestoreError').textContent,'write failed');
});
