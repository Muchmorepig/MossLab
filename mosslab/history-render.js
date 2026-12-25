'use strict';

// A tmux capture mixes terminal rows, commands and prose. Keep one physical
// row per line, with literal newlines for Range.toString() and fixed scroll
// offsets. The only interactive elements are validated project file links.
window.mossHistory=(()=>{
  function palette(view) {
    const css=getComputedStyle(document.documentElement);
    const colors=['ansi','bright'].flatMap(k=>css.getPropertyValue('--term-'+k).trim().split(/\s+/));
    colors.forEach((c,i)=>view.style.setProperty('--history-'+i,c));
  }
  function foreground(fg) {
    if (fg<16) return 'var(--history-'+fg+',inherit)';
    if (fg>=256) return '#'+(fg-256).toString(16).padStart(6,'0');
    if (fg>=232) {
      const light=8+10*(fg-232);
      return 'rgb('+[light,light,light]+')';
    }
    const steps=[0,95,135,175,215,255], index=fg-16;
    return 'rgb('+[steps[Math.floor(index/36)],steps[Math.floor(index/6)%6],steps[index%6]]+')';
  }
  function styled(flags,fg) {
    const node=document.createElement('span');
    if (flags&1) node.style.fontWeight='bold';
    if (flags&2) node.style.fontStyle='italic';
    if (flags&4 || flags&16) node.style.textDecoration=flags&4 ?
      (flags&16?'underline line-through':'underline'):'line-through';
    if (flags&8) node.style.opacity='.78';
    if (fg>=0) node.style.color=foreground(fg);
    return node;
  }
  function fileLink(hit,open) {
    const link=document.createElement('span');
    link.className='term-path';
    link.setAttribute('role','link');
    link.tabIndex=0;
    link.title='预览 '+hit.path+(hit.line?' · 第 '+hit.line+' 行':'');
    link.onclick=()=>{if (window.getSelection()?.isCollapsed) open(hit);};
    link.onkeydown=e=>{if (e.key==='Enter') {e.preventDefault();open(hit);}};
    return link;
  }
  function render(view,text,styles,root,open,raw=false) {
    const dom=document.createDocumentFragment();
    const lines=text.split('\n');
    const quotes=lines.map(line=>/^([ \t]*)>(?:[ \t]|$)/.exec(line));
    const runs=raw?[]:styles || [];
    let at=0, offset=0, linksLeft=2000, inlineLeft=4096, fence='';
    // Style offsets refer to the unmodified capture. Move forward even when
    // Markdown delimiters have been omitted from the displayed text.
    function write(parent,start,end) {
      let i=offset+start;
      end+=offset;
      while (i<end) {
        while (at<runs.length && runs[at][1]<=i) at++;
        const run=runs[at];
        if (!run || run[0]>i) {
          const stop=run?Math.min(end,run[0]):end;
          parent.append(text.slice(i,stop));
          i=stop;
        } else {
          const stop=Math.min(end,run[1]), span=styled(run[2],run[3]);
          span.textContent=text.slice(i,stop);
          parent.append(span);
          i=stop;
        }
      }
    }
    for (let n=0;n<lines.length;n++) {
      const line=lines[n], quote=quotes[n];
      if (n) dom.append('\n');
      let row=dom, start=0;
      if (!raw) {
        const marker=/^\s*(?:•\s+)?(`{3,}|~{3,})(.*)$/.exec(line);
        if (marker && (!fence || (marker[1].startsWith(fence) && !marker[2].trim()))) {
          fence=fence?'':marker[1];
          row=document.createElement('span');
          row.className='history-fence';
          row.textContent=marker[2].trim();
          dom.append(row);
          offset+=line.length+1;
          continue;
        }
        const heading=/^(\s*(?:•\s+)?)(#{1,6})[ \t]+(?=\S)/.exec(line);
        const quoted=quote && (quotes[n-1]?.[1]===quote[1] || quotes[n+1]?.[1]===quote[1]);
        if (fence || quoted || heading) {
          row=document.createElement('span');
          row.className=fence?'history-code':quoted?'history-quote':'history-heading';
          dom.append(row);
          if (!fence) start=quoted?quote[0].length:heading[0].length;
        }
      }
      const format=!raw && !fence && line.length<=8192;
      const files=[];
      if (window.figureLinks && linksLeft) {
        for (const hit of window.figureLinks.scan(line,root)) {
          const md=format && hit.markdown;
          const left=md?md.from:hit.offset, right=md?md.to:hit.offset+hit.text.length;
          if (left<start) continue;
          files.push({hit,left,right,md});
          if (!--linksLeft) break;
        }
      }
      // Intersect inline markup with detected files. A code-styled or bold
      // filename remains clickable without exposing its Markdown punctuation.
      let index=0;
      function part(parent,left,right) {
        while (index<files.length && files[index].left<right) {
          const file=files[index++];
          if (file.left<left) continue;
          write(parent,left,file.left);
          const link=fileLink(file.hit,open);
          if (file.md?.label) link.textContent=file.md.label
            .replace(/^`([^`]+)`$/,'$1').replace(/\\([\[\]()_*\\])/g,'$1');
          else write(link,file.hit.offset,file.hit.offset+file.hit.text.length);
          parent.append(link);
          left=file.right;
        }
        write(parent,left,right);
      }
      if (format && inlineLeft) {
        const inline=/(`+)([^`]+?)\1|([*]{2}|~~|__)(?=\S)(.+?)\3|(?<![\w*])([*])([^*\s](?:[^*]*[^*\s])?)\5(?![\w*])/g;
        inline.lastIndex=start;
        let match;
        while ((match=inline.exec(line))) {
          const before=match.index, end=inline.lastIndex;
          // A delimiter inside a path is part of the filename.
          if (files.some(f=>f.left<end && f.right>before && !(before<f.left && end>f.right))) continue;
          part(row,start,before);
          const tag=match[1]?'code':match[5]?'em':match[3]==='~~'?'s':'strong';
          const node=document.createElement(tag), trim=(match[1]||match[3]||match[5]).length;
          part(node,before+trim,end-trim);
          row.append(node);
          start=end;
          if (!--inlineLeft) break;
        }
      }
      part(row,start,line.length);
      offset+=line.length+1;
    }
    view.replaceChildren(dom);
    view.dataset.mode=raw?'source':'reading';
    palette(view);
  }
  return {render,palette};
})();
