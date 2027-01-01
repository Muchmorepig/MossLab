'use strict';

// Terminal output is untrusted. Never execute shell syntax, follow external
// URLs, or issue terminal input to open a file.
window.figureLinks = (() => {
  const extension = /\.(?:pdf|png|jpe?g|webp|svg|tiff?)$/i;
  // Keep the dedicated figure reader's whitelist separate from file previews.
  const source = /\.(?:md|markdown|txt|log|out|err|jsonl?|ya?ml|toml|ini|xml|py|r|sh|bed|gtf|gff3?|vcf|fa|fasta|fna|fq|fastq|sam|rmd|qmd|csv|tsv|tab)$/i;
  const quotes = new Map([['"', '"'], ["'", "'"], ['`','`'], ['“','”'], ['‘','’']]);
  const pairs = new Map([...quotes, ['(',')'], ['[',']'], ['<','>'], ['（','）'], ['【','】'], ['《','》'], ['「','」']]);
  const closers = new Set(pairs.values());
  const unsafe = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
  const encoder = new TextEncoder();

  function resolvePath(text, root, allowed, cwd) {
    if (typeof text!=='string' || !root?.startsWith('/') || unsafe.test(text)) return null;
    let path = text.trim();
    if (quotes.has(path[0]) && quotes.get(path[0]) === path.at(-1)) path = path.slice(1,-1);
    if (!allowed.test(path) || /[\\:?#*]|^\/\/|^~(?:\/|$)/.test(path)) return null;
    // Missing reports preserve the project-root rule. A reported directory
    // outside the project must not resolve to a same-named project file.
    if (!path.startsWith('/') && cwd!==undefined) {
      if (typeof cwd!=='string' || !cwd.startsWith('/') || unsafe.test(cwd)) return null;
      const dir=cwd.replace(/\/$/,'');
      const base=root.replace(/\/+$/,'');
      if (dir!==base && (!dir.startsWith(base+'/') || /[\\:?#*]/.test(dir.slice(base.length)))) return null;
      path=dir+'/'+path;
    }
    if (path.startsWith('/')) {
      const prefix = root.replace(/\/+$/, '') + '/';
      if (!path.startsWith(prefix)) return null;
      path = path.slice(prefix.length);
    }
    const parts = path.split('/').filter(part => part !== '.');
    if (parts.length > 257 || parts.some(p => !p || p.startsWith('.') || encoder.encode(p).length > 255)) return null;
    return parts.join('/');
  }

  function resolve(text,root) {
    return resolvePath(text,root,extension);
  }
  const anchor = /(?:#L([1-9]\d{0,8})(?:-L?([1-9]\d{0,8}))?|:([1-9]\d{0,8})(?::[1-9]\d{0,8})?)$/i;
  function reference(text,root,cwd) {
    const suffix = anchor.exec(text);
    const line = suffix ? Number(suffix[1] || suffix[3]) : null;
    const endLine = suffix?.[2] ? Number(suffix[2]) : null;
    if (endLine && endLine<line) return null;
    const name = suffix ? text.slice(0,suffix.index) : text;
    const path = resolvePath(name,root,source,cwd) ||
      (!line && (resolvePath(name,root,extension,cwd) || resolvePath(name,root,/\.xlsx$/i,cwd)));
    return path ? {path,line,endLine} : null;
  }

  // Keep terminal offsets in the original string. Only decode the destination,
  // and only after the boundaries of the link have been established.
  const markdownOpen = /!?\[(?:\\.|[^\[\]\\])*\]\(/y;
  function closing(value,start) {
    const open=value[start], close=pairs.get(open);
    let depth=1;
    for (let i=start+1; i<value.length; i++) {
      if (value[i]==='\\') i++;
      else if (value[i]===close) { if (!--depth) return i; }
      else if (value[i]===open) depth++;
    }
    return -1;
  }
  function destination(text,root,markdown,cwd) {
    if (text.startsWith('file:')) return fromFileUri(text,root);
    text=text.replace(/\\([ ()\[\]_`"'])/g,'$1');
    if (markdown && text.includes('%')) {
      try { text=decodeURIComponent(text); } catch { return null; }
    }
    if (/[<>|]|\$\(|\$\{|%(?:2e|2f|5c|0[0-9a-f])/i.test(text)) return null;
    return reference(text,root,cwd);
  }
  function candidate(value,start,end,root,markdown=false,directory) {
    if (markdown) {
      // A Markdown title belongs to the link, never to its file name.
      const title=/ ["'][^"']*["']$/.exec(value.slice(start,end));
      if (title) end=start+title.index;
    }
    // Codex may put the code span or emphasis inside prose parentheses.
    // Strip only bounded outer formatting, preserving the displayed offset.
    for (let depth=0; depth<3 && start<end; depth++) {
      while (start<end && /\s/.test(value[start])) start++;
      while (start<end && /\s/.test(value[end-1])) end--;
      const emphasis=value.slice(start,start+2);
      if ((emphasis==='**' || emphasis==='__') && value.slice(end-2,end)===emphasis) { start+=2; end-=2; }
      else if (pairs.get(value[start])===value[end-1]) { start++; end--; }
      else break;
    }
    if (start>=end) return null;
    const text=value.slice(start,end);
    const target=destination(text,root,markdown,directory?.(start));
    return target && {text,offset:start,...target};
  }
  // Path fields accept one complete reference, including unquoted spaces.
  // Never salvage a basename from a rejected URL or an out-of-project path.
  function parse(value,root) {
    if (typeof value!=='string' || value.length>8192 || unsafe.test(value)) return null;
    value=value.trim();
    markdownOpen.lastIndex=0;
    const markdown=markdownOpen.test(value);
    const start=markdown ? markdownOpen.lastIndex : 0;
    if (markdown && closing(value,start-1)!==value.length-1) return null;
    if (!markdown && pairs.has(value[0]) && value.at(-1)===pairs.get(value[0])
        && closing(value,0)!==value.length-1) return null;
    const hit=candidate(value,start,markdown?value.length-1:value.length,root,markdown);
    return hit ? {path:hit.path,line:hit.line,endLine:hit.endLine} : null;
  }

  // xterm link ranges are one-based, inclusive cell positions. JS regexes
  // return UTF-16 offsets, including two offsets for a supplementary glyph.
  function logicalLine(term, y) {
    const buffer = term.buffer.active;
    let first = y - 1;
    while (first > 0 && buffer.getLine(first)?.isWrapped) {
      if (y - first > 256) return null;
      first--;
    }
    let text = '';
    const positions = [];
    for (let row = first; ; row++) {
      const line = buffer.getLine(row);
      if (!line || row - first > 256) return null;
      const next = buffer.getLine(row + 1);
      for (let x = 0; x < term.cols; x++) {
        const cell = line.getCell(x), width = cell?.getWidth();
        if (!width) continue;
        const glyph = cell.getChars();
        // A double-width character at the right edge may leave one null
        // padding cell before its continuation on the next physical line.
        if (!glyph && x === term.cols-1 && next?.isWrapped && next.getCell(0)?.getWidth() === 2) continue;
        const pos = {x:x+1, y:row+1};
        text += glyph || ' ';
        if (text.length > 8192) return null;
        while (positions.length < text.length) positions.push(pos);
      }
      if (!next?.isWrapped) break;
    }
    return {text, positions};
  }

  // Scan each row once, including adjacent CJK punctuation. Consume Markdown
  // labels and destinations together, even if the destination is rejected.
  const separator=/[\s,;，。；：、！？…|]/;
  const listStart=/[(（][^()（）,;，；、]+[,;，；、]/y;
  const prose=/(?:[•●]|[\u3400-\u9fff]+(?=\.\/)|(?:请查看|详见|参见|已保存到|已保存至|和|或|与)(?=[a-zA-Z0-9_./]))/y;
  const external=/(?!file:\/\/\/)(?:[a-z][a-z\d+.-]*:\/\/|\/\/)[^\s，。；、！？]+/iy;
  const explicit=/(?:\.{0,2}\/|~\/|file:\/\/\/)/y;
  function* scan(value,root,directory) {
    if (typeof value!=='string' || value.length>8192 || !value.includes('.')) return;
    let i=0;
    while (i<value.length) {
      const ch=value[i];
      if (separator.test(ch) || (closers.has(ch) && !pairs.has(ch))) { i++; continue; }
      // Comparisons such as q < 0.05 and n<=10 do not open an angle link.
      if (ch==='<' && (/[\s=+\-\d]/.test(value[i+1] || '') ||
          (value[i+1]==='.' && /\d/.test(value[i+2])))) { i++; continue; }
      prose.lastIndex=external.lastIndex=i;
      if (prose.test(value)) { i=prose.lastIndex; continue; }
      if (external.test(value)) { i=external.lastIndex; continue; }
      markdownOpen.lastIndex=i;
      if (markdownOpen.test(value)) {
        const start=markdownOpen.lastIndex, end=closing(value,start-1);
        if (end<0) break;
        const hit=candidate(value,start,end,root,true,directory);
        if (hit) {
          hit.markdown={from:i,to:end+1,label:value.slice(i+(ch==='!'?2:1),start-2)};
          yield hit;
        }
        i=end+1;
        continue;
      }
      const start=i;
      if (pairs.has(ch)) {
        markdownOpen.lastIndex=i+1;
        if (markdownOpen.test(value)) { i++; continue; }
        // A list inside one pair of parentheses is not a single filename.
        listStart.lastIndex=i;
        if (listStart.test(value) && candidate(value,i+1,listStart.lastIndex-1,root)) { i++; continue; }
        const end=closing(value,i);
        if (end<0) break;
        i=end+1;
        if (quotes.has(ch) && (value[i]==='#' || value[i]===':')) {
          while (i<value.length && !separator.test(value[i]) && !closers.has(value[i])) i++;
        }
      } else {
        explicit.lastIndex=i;
        const rooted=explicit.test(value);
        while (i<value.length) {
          if (separator.test(value[i])) {
            // An explicit path can contain a space. Don't turn the tail of
            // "/outside/unrelated folder/name.md" into a project file.
            if (rooted && value[i]===' ' && /[\p{L}\d_(]/u.test(value[i+1] || '') &&
                !/[^/.]\.\w+[#:\dL-]*$/i.test(value.slice(Math.max(start,i-48),i))) { i++; continue; }
            break;
          }
          if (value[i]==='\\' && i+1<value.length) { i+=2; continue; }
          if (i>start && value[i]==='!' && value[i+1]==='[') break;
          if (value[i]==="'" && /[a-z]/i.test(value[i-1]) && /[a-z]/i.test(value[i+1])) { i++; continue; }
          if (pairs.has(value[i]) || closers.has(value[i])) {
            // Keep literal parentheses in plot(v2).pdf, but split adjacent
            // references like Results.md(Results.md#L241).
            if (value[i]==='(' || value[i]==='[') {
              const end=closing(value,i);
              if (end<0) { i=value.length; break; }
              if (/[/$=?:]/.test(value[i-1]) || /[./_-]/.test(value[end+1] || '')) { i=end+1; continue; }
            }
            break;
          }
          i++;
        }
      }
      let end=i;
      while (end>start && /[.!:]/.test(value[end-1])) end--;
      const hit=candidate(value,start,end,root,false,directory);
      if (hit) yield hit;
    }
  }
  // Codex prints the filename and directory on different physical rows.
  // Keep pane boundaries in xterm cells, even with wide text in the other pane.
  const noPreview='No preview available for this file';
  function panels(term,y) {
    const row=term.buffer.active.getLine(y-1);
    if (!row) return [];
    const parts=[];
    let left=1, start=0, end=0, text='';
    for (let x=1; x<=term.cols+1; x++) {
      const cell=x<=term.cols && row.getCell(x-1);
      if (cell && !cell.getWidth()) continue;
      const ch=cell && (cell.getChars() || ' ');
      if (x>term.cols || /^[│┃║]$/.test(ch)) {
        parts.push({left,right:x-1,start,end,text:text.replace(/ +$/,''),y,wrapped:row.isWrapped});
        left=x+(cell ? cell.getWidth() : 1);
        start=end=0;
        text='';
      } else {
        if (ch!==' ') {
          if (!start) start=x;
          end=x+cell.getWidth()-1;
        }
        if (start) text+=ch;
      }
    }
    return parts;
  }

  function preview(term,root,y=0) {
    const blocked=[], buffer=term.buffer.active, first=(buffer.viewportY ?? 0)+1;
    const last=first+term.rows-1;
    if (!Number.isInteger(last) || last<first || (y && (y<first || y>last))) return {blocked};
    const visible=n=>n>=first && n<=last ? buffer.getLine(n-1) : null;
    const contains=(n,s)=>{
      const row=visible(n);
      if (!row) return false;
      return row.translateToString ? row.translateToString(true).includes(s)
        : panels(term,n).some(p=>p.text.includes(s));
    };
    if (y) {
      // The heading can have scrolled out of view. Do not guess that the
      // basename refers to a different file in the project root.
      if (contains(y+1,'in /')) {
        for (const p of panels(term,y+1)) if (p.text.startsWith('in /')) blocked.push(p);
      }
      // Ordinary hover queries need only the nearby rows.
      if (![y,y-1,y-2,y-3].some(n=>contains(n,noPreview))) return {blocked};
    }
    let count=0, match=null;
    for (let n=first; n<=last; n++) {
      if (!contains(n,noPreview)) continue;
      for (const head of panels(term,n)) {
        if (!head.text.includes(noPreview)) continue;
        count++;
        if (y>=n && y<=n+3) blocked.push(head);
        if (count!==1 || n+3>last || head.text!==noPreview || head.wrapped) continue;
        const samePane=row=>panels(term,row).find(p=>p.left===head.left && p.right===head.right && !p.wrapped);
        const blank=samePane(n+1), file=samePane(n+2), dir=samePane(n+3);
        if (blank?.text!=='' || file?.start!==head.start || dir?.start!==head.start ||
            file.end===term.cols || dir.end===term.cols || visible(n+4)?.isWrapped) continue;
        // Accept only complete literal components. No shell syntax, shortening,
        // URI decoding, relative directories or rescue of a rejected basename.
        // The exact configured root is trusted and may contain spaces or
        // apostrophes. Constrain the portion supplied by the terminal.
        if (typeof root!=='string' || !root.startsWith('/')) continue;
        const prefix='in '+root.replace(/\/+$/,'')+'/';
        if (!dir.text.startsWith(prefix) || !/^[\p{L}\p{M}\p{N}_.+-]+$/u.test(file.text) ||
            !/^(?:[\p{L}\p{M}\p{N}_.+-]+\/)*$/u.test(dir.text.slice(prefix.length))) continue;
        const full=dir.text.slice(3)+file.text;
        if (full.includes('...') || full.includes('/.')) continue;
        const target=reference(full,root);
        if (target) match={target,head,file};
      }
    }
    return {blocked,match:count===1 ? match : null};
  }

  function placeholder(term,root) {
    return preview(term,root).match?.target ?? null;
  }
  function placeholderAtCell(term,root,x,y) {
    const hit=preview(term,root,y).match;
    return hit && [hit.head,hit.file].some(p=>p.y===y && x>=p.start && x<=p.end) ? hit.target : null;
  }
  function* rowLinks(term,root,y,directory) {
    const {match,blocked}=preview(term,root,y);
    if (match) {
      const p=[match.head,match.file].find(p=>p.y===y);
      if (p) yield {...match.target,text:p.text,start:{x:p.start,y},end:{x:p.end,y},preview:true};
    }
    const line=logicalLine(term,y);
    if (!line) return;
    const origin=offset=>directory?.(line.positions[offset]);
    for (const hit of scan(line.text,root,origin)) {
      const start=line.positions[hit.offset], end=line.positions[hit.offset+hit.text.length-1];
      if (y<start.y || y>end.y || blocked.some(p=>(start.y<y || start.x<=p.right) &&
          (end.y>y || end.x>=p.left))) continue;
      yield {...hit,start,end};
    }
  }
  function atCell(term,root,x,y,directory) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x<1 || x>term.cols || y<1) return null;
    const top=term.buffer.active.viewportY ?? 0;
    if (y<=top || y>top+term.rows) return null;
    for (const {start,end,path,line,endLine} of rowLinks(term,root,y,directory)) {
      if ((y>start.y || x>=start.x) && (y<end.y || x<=end.x)) return {path,line,endLine};
    }
    return null;
  }
  // The sole activation path for text, Codex fallback panels and OSC 8.
  // A mouse-tracking TUI must see ordinary mouse input unmodified. Consume
  // the complete press/release pair only on a verified Ctrl + primary click.
  function register(term, root, {surface,visit,osc,open,pending=[]}) {
    // The marker tracks xterm's buffer row through scrollback and reflow.
    // One marker per directory change, never one per line or per prompt.
    const records=new Map();
    function recordDirectory(cwd,buffer=term.buffer.active,column=buffer.cursorX??0,marker) {
      if (marker?.isDisposed || !term.registerMarker) return;
      if (!records.has(buffer)) records.set(buffer,{points:[]});
      const history=records.get(buffer), points=history.points;
      const last=points.at(-1);
      if (last && last.cwd===cwd) { marker?.dispose(); return; }
      marker ??= term.registerMarker();
      if (!marker) return;
      const point={cwd,column,marker};
      points.push(point);
      marker.onDispose(()=>{
        const i=points.indexOf(point);
        if (i<0) return;
        // A trimmed prompt can still have following lines in scrollback.
        if (i===0 && buffer.type==='normal' && buffer.baseY>0) history.prefix=cwd;
        points.splice(i,1);
      });
      // Bound allocations even if a program emits untrusted OSC 7 in a loop.
      if (points.length>1024) {
        points.shift().marker.dispose();
        delete history.prefix;
      }
    }
    for (const {cwd,buffer,column,marker} of pending.splice(0)) recordDirectory(cwd,buffer,column,marker);
    function directory({x,y},buffer=term.buffer.active) {
      const history=records.get(buffer);
      if (history) {
        for (let i=history.points.length-1; i>=0; i--) {
          const {marker,column,cwd}=history.points[i];
          if (marker.line<y-1 || (marker.line===y-1 && column<x)) return cwd;
        }
        if ('prefix' in history) return history.prefix;
      }
      // A TUI inherits the launching prompt. While the alternate screen
      // is visible its parent buffer is inactive and cannot acquire new rows.
      if (buffer.type==='alternate' && term.buffer.normal) {
        const normal=term.buffer.normal;
        return directory({x:normal.cursorX+1,y:normal.baseY+normal.cursorY+1},normal);
      }
    }
    let press=null;
    function target(e) {
      if (e.button!==0 || !e.ctrlKey || e.metaKey || e.shiftKey || e.altKey ||
          e.detail>1 || term.hasSelection()) return null;
      const session=visit();
      if (session==null) return null;
      const box=e.target.closest('.xterm-screen')?.getBoundingClientRect();
      if (!box?.width || !box.height) return null;
      const x=1+Math.floor((e.clientX-box.left)*term.cols/box.width);
      const row=1+Math.floor((e.clientY-box.top)*term.rows/box.height);
      if (x<1 || x>term.cols || row<1 || row>term.rows) return null;
      const buffer=term.buffer.active, top=buffer.viewportY, y=top+row;
      // A terminal hyperlink may use any label. Never substitute the label
      // of an unsupported, external or out-of-root OSC 8 destination.
      const link=osc();
      const explicit=link && link.range.start.y===y && link.range.end.y===y &&
        x>=link.range.start.x && x<=link.range.end.x;
      const hit=explicit ? fromFileUri(link.uri,root) : atCell(term,root,x,y,directory);
      return hit && {hit,session,buffer,top,uri:explicit ? link.uri : null};
    }
    function consume(e) {
      e.preventDefault();
      e.stopPropagation();
    }
    function down(e) {
      const start=target(e);
      press=start && {...start,x:e.clientX,y:e.clientY};
      if (press) consume(e);
    }
    function move(e) {
      if (press && (!e.ctrlKey || Math.hypot(e.clientX-press.x,e.clientY-press.y)>4))
        press.cancelled=true;
    }
    function up(e) {
      const start=press;
      press=null;
      if (!start || e.button!==0) return;
      consume(e);
      if (start.cancelled || Math.hypot(e.clientX-start.x,e.clientY-start.y)>4) return;
      const end=target(e);
      if (!end || start.session!==end.session || start.buffer!==end.buffer ||
          start.top!==end.top || start.uri!==end.uri) return;
      const {path,line,endLine}=start.hit;
      if (path===end.hit.path && line===end.hit.line && endLine===end.hit.endLine)
        open(path,line,endLine);
    }
    function cancel() { press=null; }
    const handlers={mousedown:down, mousemove:move, mouseup:up, mouseleave:cancel, pointercancel:cancel};
    for (const [type,handler] of Object.entries(handlers)) surface.addEventListener(type,handler,true);
    // xterm still draws hover decorations. Re-running its activate callback
    // after capture must never open another preview or bypass the gesture.
    const provider=term.registerLinkProvider({
      provideLinks(y, callback) {
        callback(Array.from(rowLinks(term,root,y,directory),({text,start,end})=>({
          text,range:{start,end},activate(){}
        })));
      }
    });
    return {recordDirectory, dispose() {
      cancel();
      for (const {points} of records.values()) {
        for (const {marker} of points.splice(0)) marker.dispose();
      }
      records.clear();
      for (const [type,handler] of Object.entries(handlers)) surface.removeEventListener(type,handler,true);
      provider.dispose();
    }};
  }
  // An OSC 8 file link can shadow the plain text link provider. Only use
  // its absolute path on the current SSH project. Never launch a URL.
  function fromFileUri(uri,root) {
    if (typeof uri!=='string' || !uri.startsWith('file:///') || uri.includes('?')) return null;
    try {
      const [name,anchor,...extra]=uri.slice(7).split('#');
      if (extra.length || (anchor!==undefined && !/^L[1-9]\d{0,8}(?:-L?[1-9]\d{0,8})?$/i.test(anchor))) return null;
      const path=decodeURIComponent(name);
      if (/[#?:]/.test(path)) return null;
      return reference(path+(anchor ? '#'+anchor : ''),root);
    } catch { return null; }
  }
  return {register, resolve, fromFileUri, parse, scan, placeholder, placeholderAtCell, atCell};
})();
