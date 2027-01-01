(() => {
  'use strict';
  const clamp=(x,lo=0,hi=255)=>Math.max(lo,Math.min(hi,x));
  const light=([r,g,b])=>.27*r+.62*g+.11*b;
  const chroma=c=>Math.max(...c)-Math.min(...c);
  const hex=c=>'#'+c.map(x=>Math.round(clamp(x)).toString(16).padStart(2,'0')).join('');
  const pause=()=>new Promise(done=>setTimeout(done,0));
  const distance=(a,b)=>.30*(a[0]-b[0])**2+.52*(a[1]-b[1])**2+.18*(a[2]-b[2])**2;
  function paletteFrom(pixels,w,h){
    const samples=[],step=Math.max(1,Math.round(Math.sqrt(w*h/5600)));
    for(let y=0;y<h;y+=step)for(let x=0;x<w;x+=step){
      const i=4*(y*w+x);
      samples.push([pixels[i],pixels[i+1],pixels[i+2]]);
    }
    samples.sort((a,b)=>light(a)-light(b));
    let colors=[.05,.26,.50,.74,.95].map(t=>samples[Math.floor(t*samples.length)]);
    // Quantize a small sample, giving colorful regions a little extra weight.
    for(let pass=0;pass<8;pass++){
      const acc=colors.map(()=>[0,0,0,0]);
      for(const c of samples){
        let k=0,d=Infinity;
        for(let j=0;j<5;j++){
          const v=distance(c,colors[j]);
          if(v<d){ d=v; k=j; }
        }
        const weight=1+chroma(c)/100;
        for(let j=0;j<3;j++) acc[k][j]+=c[j]*weight;
        acc[k][3]+=weight;
      }
      colors=acc.map(([r,g,b,n],i)=>n?[r/n,g/n,b/n]:colors[i]);
    }
    colors.sort((a,b)=>light(a)-light(b));
    const spread=light(colors[4])-light(colors[0]);
    const blend=clamp((142-spread)/154,0,.72);
    const palette=colors.map((c,k)=>hex(c.map(x=>x+(36+47*k-light(c))*blend)));
    // Bound lightness at both ends to keep controls readable on plain photos.
    for(const [k,y] of [[0,90],[4,176]]) {
      const c=colors[k],l=light(c);
      if(k===0 && l>y)palette[k]=hex(c.map(v=>v*y/l));
      if(k===4 && l<y)palette[k]=hex(c.map(v=>v+(255-v)*(y-l)/(255-l)));
    }
    return {palette};
  }

  // Soft Kuwahara filter. Summed areas keep the cost independent of brush
  // size. Weighting the four quadrants by variance keeps contours intact.
  function paint(frame){
    const {data:p,width:w,height:h}=frame, stride=w+1,n=stride*(h+1);
    const red=new Uint32Array(n),green=new Uint32Array(n),blue=new Uint32Array(n);
    const square=new Uint32Array(n),luma=new Uint8Array(w*h);
    for(let y=0,i=0;y<h;y++){
      let a=0,b=0,c=0,d=0;
      for(let x=0,j=(y+1)*stride+1;x<w;x++,i++,j++){
        const r=p[i*4],g=p[i*4+1],v=p[i*4+2],l=(r*3+g*6+v)/10;
        luma[i]=l;
        red[j]=red[j-stride]+(a+=r);
        green[j]=green[j-stride]+(b+=g);
        blue[j]=blue[j-stride]+(c+=v);
        square[j]=square[j-stride]+(d+=Math.round(l*l));
      }
    }
    const radius=clamp(Math.round(Math.max(w,h)/215),2,7);
    const total=(m,a,b,c,d)=>(m[d]-m[b]-m[c]+m[a])>>>0;
    for(let y=0,i=0;y<h;y++){
      const top=Math.max(0,y-radius),bottom=Math.min(h,y+radius+1);
      for(let x=0;x<w;x++,i++){
        const left=Math.max(0,x-radius),right=Math.min(w,x+radius+1);
        let rr=0,gg=0,bb=0,ws=0;
        for(let k=0;k<4;k++){
          const x0=k&1?x:left,x1=k&1?right:x+1,y0=k&2?y:top,y1=k&2?bottom:y+1;
          const a=y0*stride+x0,b=y0*stride+x1,c=y1*stride+x0,d=y1*stride+x1;
          const inv=1/((x1-x0)*(y1-y0));
          const r=total(red,a,b,c,d)*inv,g=total(green,a,b,c,d)*inv,v=total(blue,a,b,c,d)*inv;
          const l=.3*r+.6*g+.1*v;
          const variance=Math.max(0,total(square,a,b,c,d)*inv-l*l);
          const weight=1/(1+(variance/82)**2);
          rr+=r*weight;gg+=g*weight;bb+=v*weight;ws+=weight;
        }
        const r=rr/ws,g=gg/ws,b=bb/ws;
        const l=.3*r+.6*g+.1*b;
        const edge=Math.abs(luma[x>0?i-1:i]-luma[x+1<w?i+1:i])
                  +Math.abs(luma[y>0?i-w:i]-luma[y+1<h?i+w:i]);
        // Quantize value more than chroma. Cool shadows and warm paper whites.
        const q=l*.32+Math.round(l/18)*18*.68;
        const paper=20+q*.87-Math.min(14,edge*.13);
        const t=l/255;
        p[4*i]=paper+(r-l)*.94-4+16*t;
        p[4*i+1]=paper+(g-l)*.90+7-3*t;
        p[4*i+2]=paper+(b-l)*.88+16-25*t;
      }
    }
    return frame;
  }

  function grain(frame){
    const p=frame.data;
    let seed=21337,prev=0;
    for(let i=0;i<p.length;i+=4){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      const noise=(seed>>>16)/4096-8;
      const amount=noise+.24*prev;
      p[i]+=amount;p[i+1]+=amount;p[i+2]+=amount;prev=noise;
    }
    return frame;
  }


  // Strip metadata, flatten transparency and leave room for the settings envelope.
  function encode(canvas) {
    for (const quality of [.93, .82, .7, .55]) {
      const jpeg = canvas.toDataURL('image/jpeg', quality);
      if (jpeg.startsWith('data:image/jpeg;base64,') && jpeg.length <= 4000000) return jpeg;
    }
    throw new Error('JPEG');
  }

  async function buildPhoto(doc, file, current) {
    const win = doc.defaultView;
    const canvas = doc.createElement('canvas'), small = doc.createElement('canvas');
    const ctx = canvas.getContext('2d', {willReadFrequently: true});
    const brush = small.getContext('2d', {willReadFrequently: true});
    let photo, url;
    try {
      if (win.createImageBitmap) {
        photo = await win.createImageBitmap(file);
      } else {
        photo = new win.Image();
        url = win.URL.createObjectURL(file);
        photo.src = url;
        await photo.decode();
      }
      if (!current()) return;
      const w = photo.width, h = photo.height;
      if (!w || !h || !ctx || !brush) throw new Error('Pixels');
      const scale = Math.min(1, 1920 / Math.max(w, h));
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      ctx.fillStyle = '#f7f5ee';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(photo, 0, 0, canvas.width, canvas.height);
      photo.close?.();
      photo = null;

      const original = encode(canvas);
      await pause();
      if (!current()) return;
      const size = Math.min(1, 1120 / Math.max(canvas.width, canvas.height));
      small.width = Math.max(1, Math.round(canvas.width * size));
      small.height = Math.max(1, Math.round(canvas.height * size));
      brush.imageSmoothingQuality = 'high';
      brush.drawImage(canvas, 0, 0, small.width, small.height);
      const frame = brush.getImageData(0, 0, small.width, small.height);
      const {palette} = paletteFrom(frame.data, small.width, small.height);
      const thumbnail = doc.createElement('canvas');
      thumbnail.width = 96;
      thumbnail.height = 64;
      const ratio = Math.max(96 / small.width, 64 / small.height);
      const tw = small.width * ratio, th = small.height * ratio;
      thumbnail.getContext('2d').drawImage(small, (96 - tw) / 2, (64 - th) / 2, tw, th);
      brush.putImageData(paint(frame), 0, 0);
      await pause();
      if (!current()) return;
      ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
      ctx.putImageData(grain(ctx.getImageData(0, 0, canvas.width, canvas.height)), 0, 0);
      return {palette, thumbnail, original, art: encode(canvas)};
    } finally {
      if (url) win.URL.revokeObjectURL(url);
      photo?.close?.();
      canvas.width = small.width = 0;
    }
  }

  function open({owner: doc = document, initial = {}, scenes, save, english = false}) {
    const previous = doc.getElementById('mtThemeStudio');
    if (previous?.open) return previous;
    previous?.remove();
    const t = (zh, en) => english ? en : zh;
    const win = doc.defaultView;
    const sceneName = s => t(s.name, s.en);
    const modes = {
      original: t('原图', 'Original'),
      art: t('意绘', 'Painterly'),
      colors: t('取色', 'Palette'),
    };
    const notes = {
      original: t('保留照片的光影与细节，并从中提取界面配色。', 'Keep the photograph’s detail and use its colors for the interface.'),
      art: t('柔化照片细节，保留山脊和水岸的轮廓，叠加细微的纸张纹理。', 'Soften fine details, preserve the contours of ridges and shores, and add a subtle paper grain.'),
      colors: t('选择一幅风景，搭配照片中的颜色。只保存配色和场景。', 'Choose a landscape to pair with the photo’s colors. Only the palette and scene will be saved.'),
    };
    const art = initial.art === 'print' ? 'print' : 'ink';
    const forestMode = initial.forestMode || 'natural';
    const label = t('我的风景', 'My landscape');
    let scene = scenes.find(s => s.id === initial.scene) || scenes[0];
    let theme = ['light', 'dark'].includes(initial.theme) ? initial.theme : 'scene';
    let mode = 'art', shot = null, reading = false, saving = false, revision = 0;
    const dialog = doc.createElement('dialog');
    dialog.id = 'mtThemeStudio';
    dialog.setAttribute('translate', 'no');
    dialog.setAttribute('lang', t('zh-CN', 'en'));
    dialog.setAttribute('aria-labelledby', 'mtStudioTitle');
    dialog.innerHTML = `
      <div class="mts-head">
        <h2 id="mtStudioTitle">${t('创建主题', 'Create theme')}</h2>
        <button type="button" class="mts-icon" data-dismiss aria-label="${t('关闭','Close')}">×</button>
      </div>
      <div class="mts-body">
        <div class="mts-view">
          <div class="mts-visual">
            <canvas role="img" aria-label="${t('启动页预览','Start page preview')}"></canvas>
            <button type="button" id="mtStudioDemo">${t('用示例图体验','Try sample photo')}</button>
          </div>
          <div class="mts-row">
            <strong id="mtStudioCaption"></strong>
            <div id="mtStudioPalette" role="group" aria-label="${t('提取的颜色','Extracted colors')}"></div>
          </div>
          <p id="mtStudioNote">${t('启动页铺满画面，进入工作空间后背景自动淡化。','The image fills the start page and fades into the workspace background.')}</p>
          <div id="mtStudioScenes" role="group" aria-label="${t('背景场景','Background scene')}" hidden></div>
        </div>
        <div class="mts-tools">
          <div class="mts-segment" role="group" aria-label="${t('照片处理方式','Photo treatment')}">
            <button type="button" data-mode="original">${modes.original}</button>
            <button type="button" data-mode="art">${modes.art}</button>
            <button type="button" data-mode="colors">${modes.colors}</button>
          </div>
          <div class="mts-row">
            <input type="file" id="mtStudioPhoto" accept="image/jpeg,image/png,image/webp,image/avif,image/bmp,image/gif" hidden>
            <button type="button" id="mtStudioPick" autofocus></button>
            <button type="button" id="mtStudioClear" class="mts-icon" aria-label="${t('清除照片', 'Clear photo')}" hidden>×</button>
          </div>
          <p id="mtStudioHelp"></p>
          <div class="mts-row">
            <span id="mtStudioChoice">${t('界面配色','Interface')}</span>
            <div class="mts-segment" role="group" aria-labelledby="mtStudioChoice">
              <button type="button" data-choice="light">${t('暖白','Warm')}</button>
              <button type="button" data-choice="dark">${t('苔夜','Night')}</button>
              <button type="button" data-choice="scene">${t('随场景','Scene')}</button>
            </div>
          </div>
          <label class="mts-row" for="mtStudioStrength">${t('工作区背景','Workspace opacity')}
            <input id="mtStudioStrength" type="range" min="0" max="100">
            <output for="mtStudioStrength"></output>
          </label>
          <label for="mtStudioName">${t('主题名称','Theme name')}</label>
          <input id="mtStudioName" type="text" maxlength="22" autocomplete="off" value="${label}">
          <p id="mtStudioError" role="status"></p>
        </div>
      </div>
      <div class="mts-foot">
        <small>${t('照片仅在本机处理','Photos are processed on this device.')}</small>
        <button type="button" data-dismiss>${t('取消','Cancel')}</button>
        <button type="button" id="mtStudioSave">${t('保存并应用','Save and apply')}</button>
      </div>`;
    const $ = selector => dialog.querySelector(selector);
    const preview = $('.mts-visual canvas'), gallery = $('#mtStudioScenes');
    const demo = $('#mtStudioDemo'), pick = $('#mtStudioPick'), clear = $('#mtStudioClear');
    const input = $('#mtStudioPhoto'), error = $('#mtStudioError'), apply = $('#mtStudioSave');
    const strength = $('#mtStudioStrength'), name = $('#mtStudioName');
    strength.value = initial.strength ?? 16;
    strength.oninput = () => { $('output').value = strength.value + '%'; };
    strength.oninput();
    for (const s of scenes) {
      const button = doc.createElement('button'), img = doc.createElement('img');
      button.type = 'button';
      button.dataset.scene = s.id;
      button.title = sceneName(s);
      img.alt = '';
      img.loading = 'lazy';
      img.src = '/scenes/' + encodeURIComponent(s.id) + '-' + art + '.webp';
      button.append(img, sceneName(s));
      gallery.appendChild(button);
    }

    function appearance() {
      return {scene: scene.id, art, image: mode === 'colors' ? '' : shot?.[mode] || ''};
    }

    function draw() {
      if (!dialog.open) return;
      const data = appearance();
      const dark = theme === 'dark' || (theme === 'scene' && window.mossForest.isNight(data, forestMode, false));
      window.mossForest.preview(preview, data, forestMode, dark);
    }

    function refresh() {
      demo.hidden = reading || !!shot;
      clear.hidden = !reading && !shot;
      pick.disabled = reading || saving;
      apply.disabled = reading || saving;
      dialog.setAttribute('aria-busy', String(reading || saving));
      $('#mtStudioHelp').textContent = notes[mode];
      $('#mtStudioCaption').textContent = !shot ? sceneName(scene) + t(' · 当前场景', ' · Current scene')
        : mode === 'colors' ? sceneName(scene) + t(' · 照片配色', ' · Photo palette')
        : modes[mode] + t('预览', ' preview');
      $('#mtStudioNote').hidden = mode === 'colors';
      gallery.hidden = mode !== 'colors';
      for (const attr of ['mode', 'choice', 'scene']) {
        for (const button of dialog.querySelectorAll('[data-' + attr + ']')) {
          const active = button.dataset[attr] === {mode, choice: theme, scene: scene.id}[attr];
          button.setAttribute('aria-pressed', String(active));
        }
      }
      pick.replaceChildren();
      if (shot) pick.append(shot.thumbnail);
      pick.append(reading ? t('正在提取颜色…', 'Processing photo…')
        : shot ? t('更换照片', 'Replace photo') : t('导入风景照片', 'Import landscape photo'));
      const swatches = $('#mtStudioPalette');
      swatches.replaceChildren();
      for (const color of shot?.palette || []) {
        const chip = doc.createElement('span');
        chip.style.backgroundColor = color;
        chip.title = color;
        chip.setAttribute('aria-label', color);
        swatches.append(chip);
      }
      draw();
    }

    async function importPhoto(file) {
      if (!file || saving || reading) return;
      const seq = ++revision;
      const current = () => seq === revision && dialog.open;
      reading = true;
      error.textContent = '';
      refresh();
      try {
        if (file === 'demo') {
          const response = await win.fetch('/scenes/sea-print.webp');
          if (!response.ok) throw new Error('Sample');
          file = await response.blob();
        }
        if (!current()) return;
        // WebView2 may omit a MIME type for formats without a Windows association.
        const supported = file.type ? /^image\/(jpeg|jpg|png|webp|avif|bmp|gif)$/i.test(file.type)
          : /\.(jpe?g|png|webp|avif|bmp|gif)$/i.test(file.name);
        if (!file.size || !supported) {
          throw new Error('Format');
        }
        const result = await buildPhoto(doc, file, current);
        if (current()) shot = result;
      } catch {
        if (current()) error.textContent = t('无法读取照片，请尝试较小的 JPG、PNG 或 WebP。', 'Try a smaller JPG, PNG or WebP image.');
      } finally {
        if (current()) {
          reading = false;
          refresh();
        }
      }
    }

    apply.onclick = async () => {
      if (reading || saving) return;
      if (!shot) {
        error.textContent = t('请先导入风景照片，或使用示例图。', 'Import a photo or try the sample first.');
        pick.focus();
        return;
      }
      if (!name.value.trim()) {
        error.textContent = t('请为主题取一个名字。', 'Enter a theme name.');
        name.focus();
        return;
      }
      const payload = {
        ...appearance(), name: name.value.trim(), mode, theme, forestMode,
        strength: Number(strength.value), palette: [...shot.palette],
      };
      saving = true;
      error.textContent = '';
      dialog.setAttribute('aria-busy', 'true');
      dialog.querySelectorAll('button, input').forEach(el => { el.disabled = true; });
      try {
        await save(payload);
        dialog.close();
      } catch (e) {
        saving = false;
        dialog.querySelectorAll('button, input').forEach(el => { el.disabled = false; });
        error.textContent = e?.message || t('无法保存主题，请重试。', 'Could not save the theme. Please try again.');
        refresh();
      }
    };
    name.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        apply.click();
      }
    };
    dialog.onclick = e => {
      const button = e.target.closest('button');
      if (!button || saving) return;
      const d = button.dataset;
      if ('dismiss' in d) return dialog.close();
      if (button === pick) return input.click();
      if (button === demo) return importPhoto('demo');
      if (button === clear) {
        revision++;
        reading = false;
        shot = null;
      } else if (d.mode) mode = d.mode;
      else if (d.choice) theme = d.choice;
      else if (d.scene) scene = scenes.find(s => s.id === d.scene) || scene;
      else return;
      error.textContent = '';
      refresh();
    };
    input.onchange = () => {
      const file = input.files[0];
      input.value = '';
      importPhoto(file);
    };
    dialog.ondragover = e => {
      e.preventDefault();
      e.stopPropagation();
      if (!reading && !saving && e.dataTransfer.types.includes('Files')) {
        e.dataTransfer.dropEffect = 'copy';
        pick.classList.add('mts-over');
      }
    };
    dialog.ondragleave = e => {
      if (!dialog.contains(e.relatedTarget)) pick.classList.remove('mts-over');
    };
    dialog.ondrop = e => {
      e.preventDefault();
      e.stopPropagation();
      pick.classList.remove('mts-over');
      importPhoto(e.dataTransfer.files[0]);
    };
    const observer = new win.ResizeObserver(draw);
    dialog.oncancel = e => { if (saving) e.preventDefault(); };
    dialog.onclose = () => {
      revision++;
      observer.disconnect();
      shot = null;
      dialog.remove();
    };
    doc.body.append(dialog);
    dialog.showModal();
    refresh();
    observer.observe(preview);
    return dialog;
  }

  window.mossThemeStudio = {open};
})();
