'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const layout=require('../mosslab/term-layout.js');

function workspace() {
  const l=layout();
  for(const id of ['s1','c0','s2','f:analysis/plot.R','f:heatmap.pdf','f:table.csv'])l.add(id);
  return l;
}
function coherent(l, expected) {
  assert.deepEqual(l.ids().sort(),expected.slice().sort());
  for(const leaf of l.leaves())assert.ok(leaf.tabs.includes(leaf.active));
  assert.equal(l.find(l.focus).active,l.focus);
}
test('open, reorder, split, merge and close keep unique tabs and a valid focus',()=>{
  const l=workspace(), ids=l.ids();
  assert.equal(l.leaves().length,3);
  l.order(['s2','c0','s1']);
  assert.deepEqual(l.find('s1').tabs,['s2','c0','s1']);
  l.move('s2','s1','left');
  l.move('f:table.csv','f:heatmap.pdf','bottom');
  assert.equal(l.leaves().length,5);
  l.move('s2','f:table.csv','center','f:table.csv');
  assert.deepEqual(l.find('s2').tabs,['s2','f:table.csv']);
  l.move('s2','s2','right');
  coherent(l,ids);
  for(const id of ids)l.remove(id);
  coherent(l,['start']);
});
test('layout presets keep all documents and focus, maximize is reversible',()=>{
  const l=workspace(), ids=l.ids();
  for(const [preset,count] of [['single',1],['side',3],['four',4],['wide',3]]){
    l.select('c0');
    l.preset(preset);
    assert.equal(l.leaves().length,count);
    coherent(l,ids);
    l.maximize('f:heatmap.pdf');
    assert.equal(l.solo,true);
    l.maximize('f:heatmap.pdf');
    assert.equal(l.solo,false);
  }
});
test('snapshots preserve split ratios and zoom without drafts or commands',()=>{
  const l=workspace(), order=['s1','c0','s2'];
  l.tree.ratio=.62;
  l.find('c0').command='private';
  l.find('f:analysis/plot.R').draft='private';
  const snap=l.serialize(order,{'f:heatmap.pdf':1.5,'f:previous.png':2});
  l.remove('c0');
  assert.equal(JSON.stringify(snap).includes('private'),false);
  assert.deepEqual(snap.zoom,{'f:heatmap.pdf':1.5});
  const restored=layout(JSON.parse(JSON.stringify(snap)));
  assert.equal(restored.tree.ratio,.62);
  assert.deepEqual(restored.serialize(order,snap.zoom),snap);
  coherent(restored,workspace().ids());
});
test('opening the first shell replaces the launcher without disturbing an editor',()=>{
  const l=layout();
  l.add('f:plot.py');l.add('s1');
  coherent(l,['s1','f:plot.py']);
  l.substitute('s1','start');
  coherent(l,['start','f:plot.py']);
});

test('four and duo put existing shells and Codex on opposite sides without creating sessions',()=>{
  const l=workspace(), ids=l.ids();
  l.preset('four');
  assert.equal(l.tree.axis,'x');
  assert.equal(l.tree.a.a,l.find('f:analysis/plot.R'));
  assert.equal(l.tree.b.a,l.find('f:heatmap.pdf'));
  assert.equal(l.tree.a.b,l.find('s1'));
  assert.equal(l.tree.a.b,l.find('s2'));
  assert.equal(l.tree.b.b,l.find('c0'));
  coherent(l,ids);
  l.preset('duo');
  assert.equal(l.tree.b.axis,'x');
  assert.equal(l.tree.b.a,l.find('s1'));
  assert.equal(l.tree.b.b,l.find('c0'));
  coherent(l,ids);
  const one=layout();
  one.add('s1');
  one.preset('duo');
  coherent(one,['s1']);
});
