'use strict';

// Keep the selection in page coordinates, independent of scrolling, device
// scale and CSS zoom. Only the source pixels, never the overlay, are uploaded.
window.figureCrop = (() => {
  function bind(stage, onChange) {
    const layer = document.createElement('div'), box = document.createElement('div');
    layer.className = 'figure-crop-layer';
    layer.setAttribute('aria-hidden','true');
    box.className = 'figure-crop-box';
    layer.append(box);
    let source, drag, region, disposed = false;

    function point(event) {
      const rect = layer.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const clamp = v => Math.max(0,Math.min(1,v));
      return {
        x:clamp((event.clientX-rect.left)/rect.width),
        y:clamp((event.clientY-rect.top)/rect.height)
      };
    }
    function reset() {
      drag = region = null;
      box.hidden = true;
      onChange('drawing');
    }
    function start() {
      if (disposed) return;
      const target = stage.firstElementChild;
      if (!target?.matches('canvas,img')) return;
      source = target;
      if (layer.parentNode!==stage) stage.append(layer);
      reset();
    }
    function cancel() {
      if (!source) return;
      source = drag = region = null;
      layer.remove();
      onChange('off');
    }

    layer.onpointerdown = event => {
      if (!source || drag || event.button!==0 || !event.isPrimary) return;
      const origin = point(event);
      if (!origin) return;
      event.preventDefault();
      layer.setPointerCapture(event.pointerId);
      reset();
      drag = {id:event.pointerId,origin};
    };
    function draw(event) {
      const end = point(event);
      if (!end) return null;
      const {x,y} = drag.origin;
      const left = Math.min(x,end.x), top = Math.min(y,end.y);
      const width = Math.abs(end.x-x), height = Math.abs(end.y-y);
      box.hidden = false;
      Object.assign(box.style,{
        left:left*100+'%',top:top*100+'%',width:width*100+'%',height:height*100+'%'
      });
      return {left,top,right:Math.max(x,end.x),bottom:Math.max(y,end.y)};
    }
    layer.onpointermove = event => {
      if (event.pointerId===drag?.id) draw(event);
    };
    layer.onpointerup = event => {
      if (event.pointerId!==drag?.id) return;
      const area = draw(event);
      if (!area || (area.right-area.left)*layer.clientWidth<3 ||
          (area.bottom-area.top)*layer.clientHeight<3) return reset();
      drag = null;
      region = area;
      onChange('selected');
    };
    layer.onpointercancel = layer.onlostpointercapture = event => {
      if (event.pointerId===drag?.id) reset();
    };

    async function capture() {
      const target = source, area = region;
      const valid = () => target && area && target===stage.firstElementChild &&
        target===source && area===region && layer.parentNode===stage;
      if (!valid()) throw Error('请重新框选需要修改的区域。');
      const w = target.naturalWidth ?? target.width, h = target.naturalHeight ?? target.height;
      if (!w || !h) throw Error('图像尚未加载完成，请稍后重试。');
      const x = Math.floor(area.left*w), y = Math.floor(area.top*h);
      const width = Math.ceil(area.right*w)-x, height = Math.ceil(area.bottom*h)-y;
      // Stay below the 10 MiB PNG limit even for high-entropy RGBA data.
      const scale = Math.min(1,4096/Math.max(width,height),Math.sqrt(2200000/(width*height)));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1,Math.floor(width*scale));
      canvas.height = Math.max(1,Math.floor(height*scale));
      let blob;
      try {
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(target,x,y,width,height,0,0,canvas.width,canvas.height);
        blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
      } catch {
        throw Error('无法截取当前图像，请重新打开后再试。');
      } finally {
        canvas.width = canvas.height = 0;
      }
      if (!valid()) throw Error('选区已变化，请重新框选。');
      if (!blob?.size || blob.size>10*1024*1024) throw Error('无法生成截图，请缩小选区再试。');
      const pct = value => Math.round(value*1000)/10+'%';
      return {blob,region:'距左 '+pct(area.left)+'–'+pct(area.right)+'，距顶 '+pct(area.top)+'–'+pct(area.bottom)};
    }
    function dispose() {
      disposed = true;
      cancel();
    }
    return {start,cancel,active:()=>!!source,capture,dispose};
  }
  return {bind};
})();
