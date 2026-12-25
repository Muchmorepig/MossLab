'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const window={};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../mosslab/markdown-links.js'),'utf8'),
  {window,URL,TextEncoder});
const {resolve}=window.markdownLinks;
const root='/data/实验', current='文章/草稿/Results.md';

test('relative links start in the current Markdown document directory',()=>{
  for (const [href,target,line=null,endLine=null,fragment=''] of [
    ['#%E6%80%BB%E7%BB%93','文章/草稿/Results.md',null,null,'总结'],
    ['#L1-versus-L2',current,null,null,'L1-versus-L2'],
    ['#L241-L247',current,241,247],
    ['./图%20A%20(1).PDF','文章/草稿/图 A (1).PDF'],
    ['../方法.markdown#样本%20统计','文章/方法.markdown',null,null,'样本 统计'],
    ['../../流程/./run.R#L8','流程/run.R',8],
    ['./同级/../数据.csv#L5-7','文章/草稿/数据.csv',5,7],
    ['../../表格.xlsx','表格.xlsx'],
    ['/data/%E5%AE%9E%E9%AA%8C/figures/图.svg','figures/图.svg']
  ]) {
    assert.deepEqual({...resolve(href,current,root+'/')},{kind:'file',path:target,line,endLine,fragment},href);
  }
  assert.equal(resolve('../x.md',current).path,'文章/x.md');
  assert.equal(resolve('/x.md',current),null);
  assert.equal(resolve('/x.md',current,'/').path,'x.md');
});

test('local Windows paths are scoped to the mounted drive and root',()=>{
  const local='D:\\项目 A\\研究', doc='资料\\说明.md';
  for (const href of ['../数据.tsv','..%5C数据.tsv','d:/项目%20a/研究/数据.tsv','D:\\项目 A\\研究\\数据.tsv']) {
    assert.equal(resolve(href,doc,local).path,'数据.tsv',href);
  }
  for (const href of ['D:数据.tsv','C:/项目 A/研究/数据.tsv','D:/项目 A/研究2/数据.tsv','/数据.tsv',
    'D:/项目 A/研究/../数据.tsv','%5C%5C外部服务器%5C共享%5C数据.tsv','..%5C..%5C数据.tsv',
    'NUL.txt','LPT1.csv','draft./doc.md','folder%20/doc.md','x:stream.md']) {
    assert.equal(resolve(href,doc,local),null,href);
  }
});

test('invalid links, traversal and encoded controls fail closed',()=>{
  for (const href of [null,{},'', ' ../ok.md','../../../outside.md','../../../实验/again.md',
    '/data/实验2/a.md','/data/实验/../a.md','/tmp/p.pdf','../../.secret/doc.md','./%2Ehidden/file.pdf',
    'x/.git/../public.md','a//b.md','//host/file.md','\\\\host\\file.md','%2Ftmp%2Ffile.md',
    '%2e%2e/%2e%2e/%2e%2e/doc.md','%252e%252e/trick.md','bad%ZZ.md','bad%C0%AE.md',
    'bad%00.md','bad%0a.txt','bad\u202e.txt','bad.md#%0d','x.md?file=a.md','foo.md#L0',
    'foo.md#L7-L2','plot.pdf#L1','book.xlsx#L1','raw.bin','script.html','a.md#b#c','~/notes.md',
    'javascript:alert(1)','data:text/html,test.md','ftp://host/a.md','mailto:user@test.md',
    'file:///data/实验/file.md','file://host/a.md','javascript%3Aevil.md','🐢'.repeat(65)+'.txt']) {
    assert.equal(resolve(href,current,root),null,String(href));
  }
  for (const invalid of ['/absolute.md','../docs/report.md','.hidden/report.md','docs//file.md']) {
    assert.equal(resolve('a.md',invalid,root),null,invalid);
  }
});

test('web targets are explicit HTTP(S) URLs with no embedded credentials',()=>{
  for (const href of ['https://example.org/docs#top','http://example.org:8080/fig%201.png?q=%2F']) {
    assert.deepEqual({...resolve(href,current,root)},{kind:'web',url:href});
  }
  for (const bad of ['http:///x.md','https://user:pass@example.org/note.md','https://host/%0a',
    'https://bad host','https:\\\\bad.example','https://example.org\\@bad.host/','//example.org/a.md']) {
    assert.equal(resolve(bad,current,root),null,bad);
  }
});
