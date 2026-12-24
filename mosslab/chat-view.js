'use strict';

// Accept both the incremental relay and the original JSON response. Never
// treat an interrupted stream as a complete answer or re-submit a prompt.
async function readChatCompletion(response,signal,append){
  const interrupted='回复中断，未保存本轮对话。请检查连接后重试。';
  if(!response.ok || !response.headers.get('Content-Type')?.startsWith('application/x-ndjson')){
    const data=await response.json();
    if(!response.ok)throw Error(data.error || '连接失败，请检查模型设置。');
    if(typeof data.reply!=='string' || !data.reply.trim())throw Error(interrupted);
    return data;
  }
  const reader=response.body.getReader(), decode=new TextDecoder('utf-8',{fatal:true});
  const pieces=[];
  let buffer='', size=0, complete=false;
  try{
    while(!complete){
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      signal.throwIfAborted();
      if(done)throw Error(interrupted);
      const lines=(buffer+decode.decode(value,{stream:true})).split('\n');
      buffer=lines.pop();
      if(buffer.length>1000000)throw Error(interrupted);
      for(const line of lines){
        if(!line.trim())continue;
        const frame=JSON.parse(line);
        if(typeof frame.error==='string')throw Error(frame.error);
        if(frame.done===true){complete=true;break}
        if(typeof frame.delta!=='string')throw Error(interrupted);
        size+=frame.delta.length;
        if(size>200000)throw Error('模型回答超过 10 万字符。');
        if(frame.delta){pieces.push(frame.delta);append(frame.delta);}
      }
    }
    const reply=pieces.join('').trim();
    if(!reply)throw Error('模型未返回可显示的回答。');
    return {reply};
  }catch(e){
    if(signal.aborted)signal.throwIfAborted();
    if(e instanceof TypeError || e instanceof SyntaxError)throw Error(interrupted);
    throw e;
  }finally{
    reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

function createChatView(scroller,log,nearLatest,scrollToLatest){
  // Keep the viewport stable when an older reply finishes formatting.
  function change(node,mutate){
    const follow=nearLatest();
    const above=!follow && node.getBoundingClientRect().bottom<=scroller.getBoundingClientRect().top;
    const previous=above?scroller.scrollHeight:0;
    mutate();
    if(follow)scrollToLatest();
    else if(above)scroller.scrollTop+=scroller.scrollHeight-previous;
  }

  // While the model is writing, append only the new text. Seal the previous
  // run at a newline so layout never reflows a growing 100k-character node.
  function appendText(node,text){
    let tail=node.lastChild?.lastChild;
    while(text){
      if(!tail || tail.length>=4096){
        tail=document.createTextNode('');
        const span=document.createElement('span');
        span.className='chat-run';
        span.append(tail);node.append(span);
      }
      let n=Math.min(text.length,8192-tail.length);
      if(text.length+tail.length>4096){
        const end=text.lastIndexOf('\n',n-1);
        if(end>=0)n=end+1;
        if(n<text.length && /[\uD800-\uDBFF]/.test(text[n-1]))n--;
      }
      tail.appendData(text.slice(0,n));
      text=text.slice(n);
    }
  }

  function live(article){
    const label=article.lastChild;
    const node=document.createElement('div');
    node.className='chat-stream';
    node.setAttribute('aria-live','off');
    article.append(node);
    let queued='', frame=0, count=0;
    const start=performance.now();
    const clock=setInterval(()=>{
      if(!log.contains(article)){clearInterval(clock);return}
      label.textContent='等待模型回复 · '+Math.floor((performance.now()-start)/1000)+' 秒';
    },1000);
    function flush(){
      frame=0;
      if(!queued || !log.contains(article))return;
      change(article,()=>{
        appendText(node,queued);
        count+=queued.length;
        label.textContent='正在生成 · '+count.toLocaleString()+' 字符';
        queued='';
      });
    }
    function stop(){
      clearInterval(clock);clearTimeout(frame);queued='';frame=0;
    }
    return {
      append(text){
        if(!count)clearInterval(clock);
        queued+=text;
        if(!frame)frame=setTimeout(flush,48);
      },
      finish(reply){
        clearInterval(clock);clearTimeout(frame);
        if(!count)queued=reply;
        flush();
        label.textContent='正在保存…';
      },
      stop,node
    };
  }

  let worker,active,deadline,disabled=false;
  const waiting=new Map(), visible=new Set();
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries){
      const node=entry.target;
      if(!waiting.has(node))continue;
      if(entry.isIntersecting)visible.add(node);
      else visible.delete(node);
    }
    next();
  },{root:scroller,rootMargin:'600px 0px'});

  function reset(){
    clearTimeout(deadline);
    worker?.terminate();worker=active=null;
    waiting.clear();visible.clear();observer.disconnect();
  }
  function release(job){
    if(active!==job)return;
    active=null;
    next();
  }
  function finish(job,groups){
    if(active!==job)return;
    clearTimeout(deadline);
    const {node,text}=job;
    if(!log.contains(node))return release(job);
    if(!Array.isArray(groups)){
      if(node.classList.contains('chat-lazy'))change(node,()=>{
        node.classList.remove('chat-lazy');
        node.replaceChildren();appendText(node,text);
      });
      return release(job);
    }
    const fragment=document.createDocumentFragment();
    let i=0;
    function batch(){
      if(active!==job || !log.contains(node))return release(job);
      const start=performance.now();
      do{
        const section=document.createElement('div');
        section.className='chat-block';
        // Generated solely by /chat-markdown.js with raw HTML disabled.
        section.innerHTML=groups[i++];
        fragment.append(section);
      }while(i<groups.length && performance.now()-start<5);
      if(i<groups.length){setTimeout(batch,0);return;}
      change(node,()=>{
        node.classList.remove('chat-lazy');
        node.classList.add('chat-formatted');
        node.replaceChildren(fragment);
      });
      release(job);
    }
    batch();
  }
  function next(){
    if(active || !visible.size)return;
    const node=visible.values().next().value;
    const job=active={node,text:waiting.get(node)};
    waiting.delete(node);visible.delete(node);observer.unobserve(node);
    if(disabled)return finish(job,null);
    function fail(){
      if(job!==active)return;
      worker?.terminate();worker=null;
      finish(job,null);
    }
    try{
      worker??=new Worker('/chat-markdown.js');
      worker.onmessage=event=>finish(job,event.data);
      worker.onerror=event=>{event.preventDefault();disabled=true;fail();};
      deadline=setTimeout(fail,6000);
      worker.postMessage(job.text);
    }catch{disabled=true;fail();}
  }
  function render(node,text,previous){
    // A history page may contain 50 long answers. Keep off-screen entries
    // lightweight and only queue work as the reader approaches them.
    if(previous?.firstChild)node.append(...previous.childNodes);
    else if(text.length>6000){
      node.classList.add('chat-lazy');
      node.textContent='正在排版长回复…';
    }else node.textContent=text;
    if(!node.classList.contains('chat-lazy') && !/[\n\r#*~_|>\x60[\]!+-]|^\s*\d+[.)]\s/.test(text))return;
    waiting.set(node,text);
    observer.observe(node);
  }
  return {change,live,render,reset};
}
