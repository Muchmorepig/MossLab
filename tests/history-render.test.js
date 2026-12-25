'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
class Element {
  constructor(tag) {
    this.tag=tag;
    this.style={setProperty(k,v){this[k]=v;}};
    this.dataset={};
    this.children=[];
  }
  setAttribute(k,v){this[k]=v;}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;}
  set textContent(text){this.children=[text];}
  get textContent(){return this.children.map(child=>child.textContent??child).join('');}
  *nodes(){
    yield this;
    for (const child of this.children) if (child instanceof Element) yield* child.nodes();
  }
}
const document={createElement:tag=>new Element(tag),createDocumentFragment:()=>new Element('fragment')};
const window={getSelection:()=>({isCollapsed:true})};
for (const asset of ['figure-links','history-render']) {
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../mosslab/'+asset+'.js'),'utf8'),
    {window,document,TextEncoder,getComputedStyle:()=>({getPropertyValue:()=>'#123456 #abcdef'})});
}
function render(text,runs=[],raw=false) {
  const view=new Element('div'), opened=[];
  window.mossHistory.render(view,text,runs,'/lab',hit=>opened.push(hit),raw);
  const nodes=[...view.nodes()];
  return {view,opened,nodes,links:nodes.filter(n=>n.role==='link')};
}
test('one line per tmux row with copyable prose, literal commands and clickable Markdown labels',()=>{
  const text=['## 报告','  > 结论 **强**','  >','  > q < 0.05，见 [参照](notes.md#L3-L6)',
    '  > n >= 1','```sh','  > out.txt','  > two.txt','echo **literal**','```','    > alone.log','  >> log.txt'].join('\n');
  const {view,nodes,links,opened}=render(text);
  assert.equal(view.textContent,'报告\n结论 强\n\nq < 0.05，见 参照\nn >= 1\nsh\n  > out.txt\n  > two.txt\necho **literal**\n\n    > alone.log\n  >> log.txt');
  assert.equal(nodes.find(n=>n.tag==='strong').textContent,'强');
  const link=links.find(l=>l.textContent==='参照');
  link.onclick();
  assert.deepEqual(opened.map(h=>[h.path,h.line,h.endLine]),[['notes.md',3,6]]);
  window.getSelection=()=>({isCollapsed:false});
  link.onclick();
  assert.equal(opened.length,1);
  window.getSelection=()=>({isCollapsed:true});
  assert.equal(render(text,[],true).view.textContent,text);
});
test('terminal attributes remain aligned across CJK, emoji, link and Markdown boundaries',()=>{
  const text='🌿 **说明** `a.md`\n项目\n排序';
  const {nodes,view,links}=render(text,[[5,7,1,1],[11,15,6,256+0x405060],[17,19,24,245]]);
  assert.equal(view.textContent,'🌿 说明 a.md\n项目\n排序');
  const bold=nodes.find(n=>n.style.fontWeight==='bold');
  assert.equal(bold.textContent,'说明');
  assert.equal(bold.style.color,'var(--history-1,inherit)');
  assert.equal(links[0].textContent,'a.md');
  const underlined=nodes.find(n=>n.style.fontStyle==='italic');
  assert.equal(underlined.style.textDecoration,'underline');
  assert.equal(underlined.style.color,'#405060');
  assert.equal(underlined.textContent,'a.md');
  assert.equal(nodes.find(n=>n.style.opacity==='.78').textContent,'项目');
});
test('no live HTML or web navigation and no shortening of terminal file references',()=>{
  const text='<em>literal</em> [remote](https://host/a.md) [no](../out.md)\n• Results.md (Results.md#L241)\n\n**待审核**';
  const {view,nodes,links}=render(text);
  assert.equal(view.textContent,text.replace('**待审核**','待审核'));
  assert.ok(nodes.every(n=>n.tag!=='em' && n.tag!=='a'));
  assert.deepEqual(links.map(l=>l.textContent),['Results.md','Results.md#L241']);
});

test('Markdown-wrapped filenames show the label and retain the destination anchor',()=>{
  const {links,view}=render('[`Results.md`](Results.md#L199)');
  assert.equal(view.textContent,'Results.md');
  assert.equal(links[0].title,'预览 Results.md · 第 199 行');
});
