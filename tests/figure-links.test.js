'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../mosslab/figure-links.js'),'utf8'),{window, TextEncoder});
const {resolve, register} = window.figureLinks;
const root = '/data/实验';

test('only paths inside the project resolve, with literal UTF-8 component names', () => {
  assert.equal(resolve('/data/实验/组 1/图.PDF',root+'/'),'组 1/图.PDF');
  assert.equal(resolve('  "./foo/a b.png" ',root),'foo/a b.png');
  assert.equal(resolve('foo/./bar.SVG',root),'foo/bar.SVG');
  assert.equal(resolve('/a.tiff','/'),'a.tiff');
  for (const name of ['a.png','a.jpg','a.JPEG','a.webp','a.tif','a.pdf']) assert.equal(resolve(name,root),name);
  for (const name of ['../a.pdf', '/data/实验2/a.pdf', '/tmp/a.pdf', 'a/../x.pdf', './.git/a.pdf', '.foo.pdf',
    'file:///tmp/a.pdf', 'https://site/a.pdf', '//host/a.pdf', 'a.pdf?name=b.pdf', 'a.pdf.zip', 'a.pdf\n',
    '~/a.pdf', 'a\\b.pdf', 'a\u202eb.pdf', 'results//a.pdf', 'x'.repeat(252)+'.pdf']) assert.equal(resolve(name,root),null,name);
});

// A physical xterm row is made of cells, including zero-width continuation
// cells and empty cells used for padding before a wrapped wide character.
function terminal(rows, cols=100, codex=false) {
  const lines = rows.map((row, i) => {
    const cells = [];
    for (const ch of row) {
      const width = ch.codePointAt(0)>255 ? 2 : 1;
      cells.push({getWidth:()=>width, getChars:()=>ch});
      if (width===2) cells.push({getWidth:()=>0, getChars:()=>''});
    }
    assert.ok(cells.length<=cols);
    return {isWrapped:i>0, getCell:x=>cells[x] || {getWidth:()=>1, getChars:()=>''}};
  });
  let provider;
  const opened = [];
  const disposable = {dispose() {provider=null;}};
  const term = {cols, buffer:{active:{getLine:i=>lines[i]}}, registerLinkProvider(p){provider=p;return disposable;}};
  assert.equal(register(term, root, (path,line,endLine)=>opened.push(line?[path,line,endLine]:path),codex),disposable);
  return {opened, links(y=1){
    let links;
    provider.provideLinks(y, result=>{ links = Array.from(result); });
    return links;
  }};
}

test('Markdown, quoted filenames, CJK punctuation and explicit Ctrl+click', () => {
  const {links,opened} = terminal(['已生成：`图 1.pdf`、[图](./plots/A.png) 和 “图 B.jpg”。']);
  const found = links();
  assert.deepEqual(found.map(l=>l.text),['图 1.pdf','./plots/A.png','图 B.jpg']);
  for (const link of found) link.activate({ctrlKey:false});
  assert.deepEqual(opened,[]);
  for (const link of found) link.activate({ctrlKey:true});
  assert.deepEqual(opened,['图 1.pdf','plots/A.png','图 B.jpg']);
});

test('exclude URLs, hidden paths and traversal, including Markdown labels', () => {
  const {links} = terminal(['[图.pdf](https://a.com/a.pdf) ../bad.jpg /tmp/a.pdf .private/b.pdf https://a/x.png']);
  assert.deepEqual(links(),[]);
});

test('link ranges target just the destination, including parentheses and spaces', () => {
  const {links} = terminal(['![a](figures/plot (old).png), **plot.pdf**. [abc.webp]']);
  const found = links();
  assert.deepEqual(found.map(l=>l.text),['figures/plot (old).png','plot.pdf','abc.webp']);
  assert.equal(found[0].range.start.x,6);
  assert.equal(found[0].range.end.x,27);
});

test('wrapped CJK paths use inclusive, 1-based xterm cells, not JS offsets', () => {
  const {links,opened} = terminal(['图: /data/', '实验/图😀.', 'pdf。'],10);
  for (let i=1;i<=3;i++) {
    const [link] = links(i);
    assert.equal(link.text,'/data/实验/图😀.pdf');
    assert.equal(link.range.start.x,5);
    assert.equal(link.range.start.y,1);
    assert.equal(link.range.end.x,3);
    assert.equal(link.range.end.y,3);
    link.activate({ctrlKey:true});
  }
  assert.deepEqual(opened,Array(3).fill('图😀.pdf'));
});

test('explicit file links stay bound to the current SSH root',()=>{
  const {fromFileUri}=window.figureLinks;
  assert.equal(fromFileUri('file:///data/实验/a%20b.pdf',root).path,'a b.pdf');
  for (const url of ['file://elsewhere/data/实验/test.pdf','https://example.org/test.pdf',
    'file:///tmp/test.pdf','file:///data/实验/%2e%2e/secret.pdf','file:///data/实验/x%0Ay.pdf',
    'file:///data/实验/%zz.pdf','file:///data/实验/.hidden/a.pdf']) assert.equal(fromFileUri(url,root),null);
});

test('Codex opens file and line references on a single click in prose',()=>{
  const {links,opened}=terminal(['第 241–247 行 (Results_academic_humanizer.md#L241)，(Results.md#L199) 和 (figures/22_Fig5d_RNA_ATAC_TOGCN_by_day.pdf)。'],160,true);
  const found=links();
  assert.deepEqual(found.map(l=>l.text),['Results_academic_humanizer.md#L241','Results.md#L199','figures/22_Fig5d_RNA_ATAC_TOGCN_by_day.pdf']);
  for (const link of found) link.activate({});
  assert.deepEqual(opened,[['Results_academic_humanizer.md',241,null],['Results.md',199,null],'figures/22_Fig5d_RNA_ATAC_TOGCN_by_day.pdf']);
  assert.equal(resolve('Results.md',root),null);
});

test('history, wrapped terminals and OSC 8 understand the same source anchors',()=>{
  const {scan,fromFileUri}=window.figureLinks;
  const row='  > [结果](草图 A.md#L241-L247) 或 scripts/run.R:39，counts.tsv、table.xlsx';
  const files=[...scan(row,root)];
  for (const hit of files) assert.equal(row.slice(hit.offset,hit.offset+hit.text.length),hit.text);
  assert.deepEqual(files.map(hit=>[hit.path,hit.line,hit.endLine]),[
    ['草图 A.md',241,247],['scripts/run.R',39,null],['counts.tsv',null,null],['table.xlsx',null,null]
  ]);
  const hit=fromFileUri('file:///data/实验/草图%20A.md#L241-L247',root);
  assert.deepEqual([hit.path,hit.line,hit.endLine],['草图 A.md',241,247]);
  const {links,opened}=terminal(['> notes.md','#L241-L247'],10,true);
  assert.equal(links(2)[0].range.start.x,3);
  links(2)[0].activate({});
  assert.deepEqual(opened,[['notes.md',241,247]]);
});

test('untrusted terminal links stay within the SSH project and supported preview types',()=>{
  const {scan,fromFileUri}=window.figureLinks;
  for (const invalid of ['../demo.md#L22','[notes.md](https://x/notes.md#L2)','/tmp/report.md#L2',
    'notes.md#L2-L1','notes.md#L0','notes.md#L7z','foo.pdf#L1','foo.xlsx#L2',
    'file:///tmp/a.md','notes.md?file=x.md','.ssh/p.txt','/data/实验/../a.md','~/a.md','script.exe']) {
    assert.deepEqual([...scan(invalid,root)],[],invalid);
  }
  for (const invalid of ['file:///data/实验/%2e%2e/a.md#L2','file://host/data/实验/a.md#L2',
    'file:///data/实验/a.md#L1#L2','https://host/a.md','file:///data/实验/.ssh/k.md','file:///tmp/a.md#L1'])
    assert.equal(fromFileUri(invalid,root),null,invalid);
});
