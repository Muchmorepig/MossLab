'use strict';
// Parse the full answer once, outside the WebView's input/render thread.
// All output tags come from the bundled renderer. No raw HTML, active URLs,
// provider-defined attributes, external images or syntax highlighting scripts.
importScripts('/markdown-it.js');
const md = self.markdownit({html:false,linkify:false,typographer:false,maxNesting:20});
md.renderer.rules.link_open = md.renderer.rules.link_close = ()=>'';
md.renderer.rules.image = (tokens,i)=>md.utils.escapeHtml(tokens[i].content);
md.renderer.rules.table_open = ()=>'<div class="chat-table" tabindex="0"><table>';
md.renderer.rules.table_close = ()=>'</table></div>';

function blocks(text) {
  const env={}, tokens=md.parse(text,env);
  const groups=[];
  let start=0, cost=0;
  // Break only between complete top-level blocks. References, lists and
  // fenced code can span many lines and must not be reparsed in isolation.
  for(let i=0;i<tokens.length;i++){
    const t=tokens[i];
    cost+=1+(t.children?.length||0)+t.content.length/20;
    if(t.level!==0 || t.nesting===1)continue;
    if(cost<300 && i+1<tokens.length)continue;
    // An unusually complex single table/list can otherwise expand into
    // hundreds of thousands of DOM nodes. Keep the complete text accessible.
    if(cost>7000)return null;
    groups.push(md.renderer.render(tokens.slice(start,i+1),md.options,env));
    start=i+1;cost=0;
  }
  return start===tokens.length && groups.length && groups.length<=128 ? groups : null;
}

self.onmessage=({data:text})=>{
  let result=null;
  try { result=blocks(text); } catch { /* fall back to text */ }
  self.postMessage(result);
};
