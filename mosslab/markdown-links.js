'use strict';

// Resolve Markdown destinations as data. Only the existing project reader
// opens files, with its own binding and symlink checks on every request.
window.markdownLinks = (() => {
  const source=/\.(?:md|markdown|txt|log|out|err|jsonl?|ya?ml|toml|ini|xml|py|r|sh|bed|gtf|gff3?|vcf|fa|fasta|fna|fq|fastq|sam|rmd|qmd|csv|tsv|tab)$/i;
  const binary=/\.(?:pdf|png|jpe?g|webp|svg|tiff?|xlsx)$/i;
  const unsafe=/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff\ufeff]/u;
  const drive=/^[a-z]:[\\/]/i;
  const reserved=/^(?:con|aux|nul|prn|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
  const encoder=new TextEncoder();

  function resolve(href,relative,root='') {
    if (typeof href!=='string' || !href || href.length>8192 || href!==href.trim()) return null;
    let name,fragment;
    try {
      if (unsafe.test(decodeURIComponent(href))) return null;
      if (/^https?:\/\//i.test(href)) {
        if (/[\\\s]/.test(href) || /^https?:\/\/[/@]/i.test(href)) return null;
        const url=new URL(href);
        return url.hostname && !url.username && !url.password ? {kind:'web',url:url.href} : null;
      }
      const [path,hash='',...extra]=href.split('#');
      if (extra.length || /%2f/i.test(path)) return null;
      name=decodeURIComponent(path);
      fragment=decodeURIComponent(hash);
    } catch { return null; }

    if (typeof relative!=='string' || !relative || typeof root!=='string' || unsafe.test(root)) return null;
    const windows=drive.test(root) || root.startsWith('\\\\') || root.startsWith('//');
    const normalize=s=>windows ? s.replaceAll('\\','/') : s;
    const valid=part=>part && !part.startsWith('.') && !/[\\:?#*<>|]/.test(part) && !unsafe.test(part)
      && encoder.encode(part).length<=255 && !(windows && (reserved.test(part) || /[. ]$|"/.test(part)));
    let parts=normalize(relative).split('/');
    if (parts.length>257 || !parts.every(valid)) return null;
    if (!source.test(name || relative) && !binary.test(name || relative)) return null;
    if (name) {
      name=normalize(name);
      if (/^\/\/|^~(?:\/|$)|%[0-9a-f]{2}/i.test(name)) return null;
      if (name.startsWith('/') || drive.test(name)) {
        const prefix=normalize(root).replace(/\/+$/,'')+'/';
        if (!root || !(windows ? name.toLowerCase().startsWith(prefix.toLowerCase()) : name.startsWith(prefix))) return null;
        name=name.slice(prefix.length);
        parts=[];
      } else parts.pop();
      for (const part of name.split('/')) {
        if (part==='.') continue;
        if (part==='..') {
          if (!parts.pop()) return null;
        } else if (valid(part) && parts.length<257) parts.push(part);
        else return null;
      }
    }

    const path=parts.join('/');
    const lines=/^L([1-9]\d{0,8})(?:-L?([1-9]\d{0,8}))?$/i.exec(fragment);
    const line=lines ? Number(lines[1]) : null, endLine=lines?.[2] ? Number(lines[2]) : null;
    if (lines) {
      if (!source.test(path) || (endLine && endLine<line)) return null;
      fragment='';
    } else if (fragment && (!/\.(?:md|markdown)$/i.test(path) || /^L\d+(?:-L?\d*)?$/i.test(fragment))) return null;
    return {kind:'file',path,line,endLine,fragment};
  }
  return {resolve};
})();
