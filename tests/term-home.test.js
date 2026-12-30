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
