'use strict';

// A disposable worker keeps slow decodes off the terminal's input thread.
self.window=self; // UTIF exposes its browser global through window.
importScripts('/pako.js','/utif.js');
self.onmessage = ({data}) => {
  try {
    const [page] = UTIF.decode(data);
    const w = page.t256[0], h = page.t257[0];
    if (!Number.isInteger(w) || !Number.isInteger(h) || w<1 || h<1 ||
        w*h>16000000 || Math.max(w,h)>16000 || page.t277?.[0]>4 ||
        page.t258?.some(n=>n>16)) throw Error();
    UTIF.decodeImage(data,page);
    const rgba = UTIF.toRGBA8(page);
    if (rgba.length !== w*h*4) throw Error();
    self.postMessage({w,h,rgba},[rgba.buffer]);
  } catch {
    self.postMessage({error:true});
  }
};
