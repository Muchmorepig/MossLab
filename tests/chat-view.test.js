const {test} = require('node:test');
const assert = require('node:assert/strict');
const {runInNewContext} = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

const read = runInNewContext(readFileSync(join(__dirname,'../mosslab/chat-view.js'),'utf8')+
  '\nreadChatCompletion', {TextDecoder});
const signal = new AbortController().signal;
function response(...chunks) {
  return new Response(new ReadableStream({
    start(c) {
      for(const chunk of chunks)c.enqueue(Buffer.from(chunk));
      c.close();
    },
  }),{headers:{'Content-Type':'application/x-ndjson; charset=utf-8'}});
}
test('UTF-8 and event boundaries can split at any byte', async()=>{
  const first='## 地钱 🌱\n\n', last='*雄株*\n- Tak-1';
  const bytes=Buffer.from([first,last].map(delta=>JSON.stringify({delta})+'\n').join('')+'{"done":true}\n');
  const parts=[];
  const {reply}=await read(response(...Array.from(bytes,b=>[b])),signal,s=>parts.push(s));
  assert.deepEqual(parts,[first,last]);
  assert.equal(reply,first+last);
});
test('never save truncated, empty, errored or cancelled streams as a reply', async()=>{
  const part='{"delta":"partial"}\n';
  for(const end of ['','{"delta":','invalid\n','{"error":"中断"}\n{"done":true}\n']){
    await assert.rejects(read(response(part,end),signal,()=>{}),/中断/);
  }
  await assert.rejects(read(response('{"done":true}\n'),signal,()=>{}),/未返回/);
  await assert.rejects(read(response(part),AbortSignal.abort(),()=>{}),{name:'AbortError'});
});
test('a complete legacy JSON response is consumed without callbacks or retries',async()=>{
  const {reply}=await read(Response.json({reply:'兼容回答'}),signal,assert.fail);
  assert.equal(reply,'兼容回答');
  await assert.rejects(read(Response.json({error:'请检查设置'},{status:400}),signal,assert.fail),/请检查设置/);
});
