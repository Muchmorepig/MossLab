'use strict';

// Terminal output is untrusted. Never execute shell syntax, follow external
// URLs, or issue terminal input to open a figure.
window.figureLinks = (() => {
  const extension = /\.(?:pdf|png|jpe?g|webp|svg|tiff?)$/i;
  const quotes = new Map([['"', '"'], ["'", "'"], ['`','`'], ['“','”'], ['‘','’']]);
  const encoder = new TextEncoder();

  function resolve(text, root) {
    if (typeof text !== 'string' || !root?.startsWith('/') ||
        /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)) return null;
    let path = text.trim();
    if (quotes.has(path[0]) && quotes.get(path[0]) === path.at(-1)) path = path.slice(1,-1);
    if (!extension.test(path) || /[\\:?#*]|^\/\/|^~(?:\/|$)/.test(path)) return null;
    if (path.startsWith('/')) {
      const prefix = root.replace(/\/+$/, '') + '/';
      if (!path.startsWith(prefix)) return null;
      path = path.slice(prefix.length);
    }
    const parts = path.split('/').filter(part => part !== '.');
    if (parts.length > 257 || parts.some(p => !p || p.startsWith('.') || encoder.encode(p).length > 255)) return null;
    return parts.join('/');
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
  function register(term, root, onOpen) {
    return term.registerLinkProvider({
      provideLinks(y, callback) {
        const line = logicalLine(term, y);
        if (!line) return callback([]);
        const links = [];
        for (const match of line.text.matchAll(tokens)) {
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
          const path = resolve(text, root);
          if (!path) continue;
          const start = line.positions[offset], end = line.positions[offset + text.length - 1];
          if (y < start.y || y > end.y) continue;
          links.push({text, range:{start,end}, activate(event) {
            if (event.ctrlKey || event.metaKey) onOpen(path);
          }});
        }
        callback(links);
      }
    });
  }
  // An OSC 8 file link can shadow the plain text link provider. Only use
  // its absolute path on the current SSH project. Never launch a URL.
  function fromFileUri(uri,root) {
    if (typeof uri!=='string' || !uri.startsWith('file:///') || /[?#]/.test(uri)) return null;
    try { return resolve(decodeURIComponent(uri.slice(7)),root); }
    catch { return null; }
  }
  return {register, resolve, fromFileUri};
})();
