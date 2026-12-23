// Run with node --test tests/figure-crop.test.js. No browser or SSH required.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {runInNewContext} = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const code = readFileSync(join(__dirname,'../mosslab/figure-crop.js'),'utf8');

function fixture(dimensions={width:2000,height:1000}) {
  const states = [], draws = [], window = {};
  const document = {createElement:()=>({
    style:{},clientWidth:500,clientHeight:250,
    append(el) {this.child=el; el.parentNode=this;},
    remove() {this.parentNode=null;},
    setAttribute() {},setPointerCapture() {},
    getBoundingClientRect:()=>({left:50,top:-100,width:500,height:250}),
    getContext:()=>({drawImage:(...args)=>draws.push(args)}),
    toBlob:(callback,type)=>callback(new Blob(['test'],{type}))
  })};
  runInNewContext(code,{window,document});
  const stage = document.createElement();
  stage.firstElementChild={matches:()=>true,...dimensions};
  const crop = window.figureCrop.bind(stage,state=>states.push(state));
  crop.start();
  const pointer = (action,clientX,clientY,pointerId=1) => stage.child['on'+action]({
    pointerId,clientX,clientY,isPrimary:true,button:0,preventDefault(){}
  });
  return {stage,crop,pointer,draws,states};
}

test('reverse drag maps viewport positions to the scrolled HiDPI page', async ()=>{
  const {stage,crop,pointer,draws,states} = fixture();
  pointer('pointerdown',425,100);
  pointer('pointermove',175,25);
  pointer('pointerup',175,25);
  pointer('lostpointercapture');
  assert.equal(states.at(-1),'selected');
  assert.equal(draws.length,0);
  const {blob,region} = await crop.capture();
  assert.equal(blob.type,'image/png');
  assert.equal(region,'距左 25%–75%，距顶 50%–80%');
  assert.deepEqual(draws[0],[stage.firstElementChild,500,500,1000,300,0,0,1000,300]);
  crop.cancel();
  assert.equal(crop.active(),false);
  assert.equal(states.at(-1),'off');
});

test('clamps the crop to actual image pixels and limits PNG dimensions', async ()=>{
  const {crop,pointer,draws} = fixture({width:500,height:250,naturalWidth:16000,naturalHeight:8000});
  pointer('pointerdown',50,-100);
  pointer('pointerup',900,500);
  await crop.capture();
  const [,x,y,w,h,,,ow,oh] = draws[0];
  assert.deepEqual([x,y,w,h],[0,0,16000,8000]);
  assert.ok(ow>0 && oh>0 && ow*oh<=2200000 && ow<=4096);
});

test('rejects small, interrupted and stale crops', async ()=>{
  const {stage,crop,pointer,states} = fixture();
  pointer('pointerdown',100,5);
  pointer('pointerup',102,30);
  await assert.rejects(crop.capture(),/框选/);
  pointer('pointerdown',100,5);
  pointer('pointercancel');
  pointer('pointerup',200,30);
  assert.equal(states.at(-1),'drawing');
  pointer('pointerdown',100,5);
  pointer('pointerup',200,30,2);
  assert.equal(states.at(-1),'drawing');
  pointer('pointerup',200,30);
  const pending = crop.capture();
  stage.firstElementChild = {};
  await assert.rejects(pending,/选区已变化/);
  crop.dispose();
  crop.start();
  assert.equal(crop.active(),false);
  await assert.rejects(crop.capture(),/框选/);
});
