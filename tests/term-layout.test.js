'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const layout=require('../mosslab/term-layout.js');

test('tmux restores the focused window geometry and keeps other windows as tabs',()=>{
  const rows=[
    {id:'s32',window:'@1',left:0,top:0,width:40,height:30},
    {id:'s11',window:'@1',left:41,top:0,width:39,height:15},
    {id:'s21',window:'@1',left:41,top:16,width:39,height:14},
    {id:'s3',window:'@2',left:0,top:0,width:80,height:30}
  ];
  const tree=layout.tmuxTree(rows,'s11');
  assert.equal(tree.axis,'x');
  assert.equal(tree.b.axis,'y');
  assert.deepEqual(tree.b.a,{tabs:['s11','s3'],active:'s11'});
  assert.equal(tree.a.active,'s32');
  assert.equal(tree.b.b.active,'s21');
  assert.equal(layout.tmuxTree(rows,'s3'),null);
  rows[2].top=0;
  assert.equal(layout.tmuxTree(rows,'s11'),null);
  const model=layout();
  model.add('s32');model.add('c31');
  assert.deepEqual(model.ids(),['s32','c31']);
});

function workspace() {
  const l=layout();
  for(const id of ['s1','c0','s2','f:analysis/plot.R','f:heatmap.pdf','f:table.csv'])l.add(id);
  l.move('f:analysis/plot.R','f:heatmap.pdf','left');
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

test('one header keeps file order across pane moves, presets and restore',()=>{
  const l=layout();
  l.add('s1');l.add('f:plot.pdf');
  assert.equal(l.tree.axis,'y');
  assert.equal(l.tree.a,l.find('f:plot.pdf'));
  assert.equal(l.tree.ratio,.6);
  l.add('f:stats.csv');
  l.reorderFile('f:stats.csv','f:plot.pdf');
  const order=['f:stats.csv','f:plot.pdf'];
  assert.deepEqual(l.files(),order);
  assert.equal(l.tree.a.active,'f:stats.csv');
  for(const [mode,axis,side] of [['left','x','a'],['right','x','b'],['top','y','a'],['bottom','y','b']]){
    l.preset(mode);
    assert.equal(l.tree.axis,axis);
    assert.equal(l.tree[side],l.find('s1'));
    assert.deepEqual(l.files(),order);
    coherent(l,[...order,'s1']);
  }
  const restored=layout(l.serialize(['s1'],{}));
  assert.deepEqual(restored.files(),order);
  restored.move('f:plot.pdf','s1','top');
  assert.deepEqual(restored.files(),order);
  restored.remove('f:stats.csv');
  assert.deepEqual(restored.files(),['f:plot.pdf']);
  restored.preset('single');
  restored.add('f:plot.R');
  assert.equal(restored.leaves().length,1);
  coherent(restored,['f:plot.pdf','s1','f:plot.R']);
});

test('temporarily hiding terminal leaves preserves the tree, tab selection and split ratios',()=>{
  const l=workspace(), terminals=id=>!id.startsWith('f:');
  l.tree.ratio=.37;
  const before=JSON.stringify(l.tree);
  const projection=l.visible(terminals);
  assert.equal(l.leaves(projection).length,2);
  assert.ok(l.leaves(projection).every(n=>!terminals(n.active)));
  assert.equal(l.visible(()=>false),l.tree);
  assert.equal(JSON.stringify(l.tree),before);
  assert.equal(layout().visible(terminals),null);
  const mixed=layout({tree:{tabs:['s1','f:x.md'],active:'s1'},focus:'s1'});
  assert.equal(mixed.visible(terminals).active,'f:x.md');
  assert.equal(mixed.tree.active,'s1');
});

test('file clicks reuse the active group, explicit splits keep their shape and idle leaves disappear',()=>{
  const l=layout(),hidden=id=>id==='start';
  l.add('f:plot.py',null); // The dock has no primary file on its first click.
  assert.equal(l.visible(hidden).active,'f:plot.py');
  l.add('f:result.md');
  assert.deepEqual(l.visible(hidden).tabs,['f:plot.py','f:result.md']);
  l.move('f:result.md','f:plot.py','right');
  l.select('f:plot.py');
  l.add('f:table.csv');
  assert.equal(l.find('f:plot.py'),l.find('f:table.csv'));
  assert.equal(l.find('f:result.md').active,'f:result.md');
  const split=l.visible(hidden);
  l.add('s1');
  assert.equal(l.leaves().length,3);
  l.add('f:plot.pdf','f:result.md');
  assert.equal(l.find('f:result.md').active,'f:plot.pdf');
  l.substitute('s1','start');
  assert.equal(l.visible(hidden),split);
  assert.equal(l.visible(hidden).axis,'x');
});

test('reading, collaboration, coding and terminal presets reuse the same panes',()=>{
  const l=workspace(), ids=l.ids();
  l.preset('duo');
  const docs=l.tree.a, consoles=l.tree.b;
  for(const ratio of [.7,.6,.5,.25]){
    l.setRatio(ratio);
    assert.equal(l.rowSplit().ratio,ratio);
    assert.equal(l.tree.a,docs);
    assert.equal(l.tree.b,consoles);
    coherent(l,ids);
  }
  l.setRatio(NaN);l.setRatio(10);
  assert.equal(l.tree.ratio,.25);
  l.maximize('s1');l.setRatio(.7);
  assert.equal(l.solo,false);
  const next=layout(l.serialize(['s1','s2','c0'],{}));
  assert.equal(next.rowSplit().ratio,.7);
  coherent(next,ids);
});

test('an explicit preset separates mixed tabs, preserving focus and document order',()=>{
  const l=workspace(), ids=l.ids();
  l.reorderFile('f:table.csv','f:analysis/plot.R');
  const docs=l.files();
  for(const mode of ['single','four','left','right','top']){
    l.select('f:heatmap.pdf');
    l.preset(mode);
    assert.equal(l.rowSplit(),null);
    l.setRatio(.5);
    assert.equal(l.rowSplit(),l.tree);
    assert.equal(l.focus,'f:heatmap.pdf');
    assert.deepEqual(l.files(),docs);
    coherent(l,ids);
  }
});

test('first file spans a pre-existing terminal split and deferred ratio applies to it',()=>{
  const l=layout();
  l.add('s1');l.add('c0');
  l.move('c0','s1','right');
  const terminals=l.tree;
  l.setRatio(.7);
  assert.equal(l.tree,terminals);
  l.add('f:notes.md');
  assert.equal(l.rowSplit().ratio,.7);
  assert.equal(l.tree.b,terminals);
  l.remove('f:notes.md');
  assert.equal(l.tree,terminals);
  coherent(l,['s1','c0']);
});
