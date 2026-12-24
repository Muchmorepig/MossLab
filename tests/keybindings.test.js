const {test} = require('node:test');
const assert = require('node:assert/strict');
const {runInNewContext} = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const source=readFileSync(join(__dirname,'../mosslab/keybindings.js'),'utf8');

function registry(){
  const events={};
  const window={addEventListener:(type,fn)=>{events[type]=fn},dispatchEvent:()=>{}};
  runInNewContext(source,{window,Event,document:{querySelectorAll:()=>[]}});
  window.mossSettings={saveShortcuts:async data=>window.mossKeys.apply(data)};
  return {keys:window.mossKeys,events};
}
const search={key:'p',code:'KeyP',ctrlKey:true,altKey:true};
test('physical, key-only and Windows modifier variants match the search key',()=>{
  const {keys,events}=registry();
  for(const variant of [{},{code:''},{code:'Unidentified',key:'P'},{code:'',key:'',keyCode:80},
      {key:'π',getModifierState:()=>true}])
    assert.equal(keys.action({...search,...variant}),'fileSearch');
  for(const variant of [{metaKey:true},{isComposing:true},{keyCode:229},{defaultPrevented:true},{shiftKey:true}])
    assert.equal(keys.action({...search,...variant}),undefined);
  events.keydown({code:'AltRight',key:'AltGraph'});
  assert.equal(keys.action({...search,getModifierState:()=>true}),undefined);
  events.blur();
  assert.equal(keys.action(search),'fileSearch');
});
test('prevent editing conflicts and keep immutable shortcuts out of the registry',()=>{
  const {keys}=registry();
  for(const key of ['Ctrl+C','Ctrl+Alt+3','Ctrl+Shift+V','Ctrl+S','Alt+4','p','Alt+F4'])
    assert.ok(keys.conflict('fileSearch',key));
  assert.match(keys.conflict('fileSearch','Ctrl+Alt+M'),/Codex/);
  assert.equal(keys.conflict('fileSearch','Ctrl+Shift+F'),'');
  assert.equal(keys.action({key:'?',ctrlKey:true,shiftKey:true}),'help');
  keys.apply({help:'Ctrl+Alt+P'});
  assert.equal(keys.action(search),'fileSearch');
});
test('reassign, reuse a released chord, reset and survive an unsuccessful save',async()=>{
  const {keys}=registry();
  await keys.save('fileSearch','Ctrl+Shift+P');
  assert.equal(keys.action(search),undefined);
  assert.equal(keys.action({...search,altKey:false,shiftKey:true}),'fileSearch');
  assert.equal(keys.aria('fileSearch'),'Control+Shift+P');
  await keys.save('help','Ctrl+Alt+P');
  await assert.rejects(keys.save('fileSearch',keys.original('fileSearch')));
  assert.equal(keys.action(search),'help');
  await keys.save(null);
  assert.equal(keys.customized(),false);
  assert.equal(keys.action(search),'fileSearch');
});
