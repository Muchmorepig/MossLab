'use strict';

// Terminal output is untrusted. Never execute shell syntax, follow external
// URLs, or issue terminal input to open a file.
window.figureLinks = (() => {
  const extension = /\.(?:pdf|png|jpe?g|webp|svg|tiff?)$/i;
  // Keep the dedicated figure reader's whitelist separate from file previews.
  const source = /\.(?:md|markdown|txt|log|out|err|jsonl?|ya?ml|toml|ini|xml|py|r|sh|bed|gtf|gff3?|vcf|fa|fasta|fna|fq|fastq|sam|rmd|qmd|csv|tsv|tab)$/i;
  const quotes = new Map([['"', '"'], ["'", "'"], ['`','`'], ['“','”'], ['‘','’']]);
  const encoder = new TextEncoder();

  function resolvePath(text, root, allowed) {
    if (typeof text !== 'string' || !root?.startsWith('/') ||
        /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)) return null;
    let path = text.trim();
    if (quotes.has(path[0]) && quotes.get(path[0]) === path.at(-1)) path = path.slice(1,-1);
    if (!allowed.test(path) || /[\\:?#*]|^\/\/|^~(?:\/|$)/.test(path)) return null;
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
  function reference(text,root) {
    const suffix = /(?:#L([1-9]\d{0,8})(?:-L?([1-9]\d{0,8}))?|:([1-9]\d{0,8}))$/i.exec(text);
    const line = suffix ? Number(suffix[1] || suffix[3]) : null;
    const endLine = suffix?.[2] ? Number(suffix[2]) : null;
    if (endLine && endLine<line) return null;
    const name = suffix ? text.slice(0,suffix.index) : text;
    const path = resolvePath(name,root,source) ||
      (!line && (resolve(name,root) || resolvePath(name,root,/\.xlsx$/i)));
    return path ? {path,line,endLine} : null;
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

  // Consume the label as well as the destination of Markdown links so a
  // link such as [plot.pdf](https://...) never opens a different local file.
  const tokens = /!?\[[^\[\]]*\]\(((?:[^()]|\([^()]*\))*)\)|"[^"]*"|'[^']*'|`[^`]*`|“[^”]*”|‘[^’]*’|[^\s,;，。；：、！？“”‘’"`']+/gu;
  function* scan(value,root) {
    if (value.length>8192 || !value.includes('.')) return;
    for (const match of value.matchAll(tokens)) {
      let text = match[1] ?? match[0];
      let offset = match.index + (match[1] === undefined ? 0 : match[0].indexOf('](')+2);
      const leading = text.match(/^[<(（【\[]+/)?.[0].length || 0;
      text = text.slice(leading).replace(/[>）)】\].!:]+$/u,'');
      offset += leading;
      if (text.startsWith('**') && text.endsWith('**')) {
        text = text.slice(2,-2);
        offset += 2;
      }
      if (quotes.has(text[0]) && quotes.get(text[0]) === text.at(-1)) {
        text = text.slice(1,-1);
        offset++;
      }
      const target = reference(text,root);
      if (target) yield {text,offset,...target};
    }
  }
  function register(term, root, onOpen, singleClick=false) {
    return term.registerLinkProvider({
      provideLinks(y, callback) {
        const line = logicalLine(term, y);
        if (!line) return callback([]);
        const links = [];
        for (const {text,offset,path,line:row,endLine} of scan(line.text,root)) {
          const start = line.positions[offset], end = line.positions[offset + text.length - 1];
          if (y < start.y || y > end.y) continue;
          links.push({text, range:{start,end}, activate(event) {
            if (singleClick || event.ctrlKey || event.metaKey) onOpen(path,row,endLine);
          }});
        }
        callback(links);
      }
    });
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
  return {register, resolve, fromFileUri, scan};
})();
