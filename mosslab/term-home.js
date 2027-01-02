'use strict';

// All decoration is generated locally. Never interpret stored settings as
// CSS, SVG markup, URLs or filenames.
function mtBackdrop(values) {
  values ??= {};
  return {
    // Old versions wrote background='off' for both a disabled pattern and
    // an explicit forest. Preserve either choice, including legacy records.
    workspaceForest: values.workspaceForest===true ||
      (values.workspaceForest==null && values.background==null),
    backgroundGlobal: values.backgroundGlobal!==false,
    background: ['off','ridge','wave'].includes(values.background) ? values.background :
      values.background==null ? 'off' : 'ridge',
    restoreLayout: values.restoreLayout!==false,
    forestMode: window.mossForest?.mode(values.forestMode)||'theme',
    strength: Number.isInteger(values.strength) ? Math.max(0,Math.min(100,values.strength)) : 42
  };
}

function mtContours(pattern) {
  if (pattern === 'off') return [];
  const wave = pattern === 'wave';
  return Array.from({length:28}, (_,i) => {
    const z = i/27;
    // Interpolate between the high ridgeline and the lower edge.
    return wave
      ? `M0 110 C160 ${160+z*120} 280 ${-90+z*370} 440 ${85+z*55} S600 ${130+z*190} 700 ${42+z*130}`
      : `M0 140 C130 120 170 ${64+z*130} 263 ${99+z*81} S406 ${-50+z*295} 510 ${55+z*108} S588 ${30+z*205} 700 ${84+z*88}`;
  });
}

window.mossTermAppearance = (() => {
  if (!window.mossSettings) return null;
  const dialog=$('mtAppearance'), theme=$('mtTheme'), pattern=$('mtPattern');
  const strength=$('mtStrength'), notice=$('mtAppearanceNotice');
  const scope=$('mtBackgroundScope'), workspace=$('mtWorkspace'), terminal=$('terminal');
  const mode=$('mtForestMode'), restore=$('mtRestoreLayout'), restoreError=$('mtRestoreError');
  const landscape=window.mossForest?.mount();
  // The same dialog is used from the launcher and the detached workspace.
  document.body.append(dialog);
  theme.append(...Array.from($('appTheme').options, option=>option.cloneNode(true)));
  const hills=$('mtHills'), live=hills.cloneNode(), start=hills.cloneNode(), wide=hills.cloneNode();
  live.id='mtTermHills';
  start.id='mtStartHills';
  wide.id='mtWorkspaceHills';
  $('mtStage').append(wide);
  $('termScreen').after(live);
  $('termStart').append(start);
  const surfaces=new Map([[workspace,wide]]);
  for(const [id,owner] of [['mlHomeHills','landing'],['mlDeskHills','desk']]){
    const copy=hills.cloneNode();
    copy.id=id;
    $(owner).append(copy);
    surfaces.set($(owner),copy);
  }

  let saved=mtBackdrop(), requestedForest=false, revision=0, writes=Promise.resolve();
  function draw() {
    const forest=pattern.value==='forest', background=forest?'off':pattern.value;
    const enabled=pattern.value!=='off' && strength.valueAsNumber>0;
    const shared=enabled && scope.value==='workspace';
    terminal.classList.toggle('mt-artwork',enabled);
    for(const surface of surfaces.keys()){
      surface.classList.toggle('mt-shared-bg',shared);
      surface.classList.toggle('mt-with-forest',forest && strength.valueAsNumber>0);
      surface.style.setProperty('--mt-wall-strength',String(strength.valueAsNumber/100));
    }
    const scene=window.mossThemeCenter?.appearance(mode.value);
    landscape?.(mode.value,strength.valueAsNumber,scene);
    $('mtNatural').setAttribute('aria-pressed',String(mode.value==='natural'));
    strength.disabled=scope.disabled=pattern.value==='off';
    $('mtScopeHint').hidden=scope.disabled||scope.value==='terminal';
    $('mtPercentage').value=strength.value+'%';
    for (const svg of [hills,live,start,...surfaces.values()]) {
      svg.style.setProperty('--mt-strength',String(strength.valueAsNumber/100));
      if (svg.dataset.pattern===background) continue;
      svg.dataset.pattern=background;
      svg.replaceChildren(...mtContours(background).map((shape,i)=>{
        const line=document.createElementNS(svg.namespaceURI,'path');
        line.setAttribute('d',shape);
        line.setAttribute('opacity',String(1-i/33));
        return line;
      }));
    }
  }
  function attachPreview(doc) {
    const body=doc.body, copy=wide.cloneNode(), detach=landscape?.attach(doc);
    delete copy.dataset.pattern;
    body.append(copy);
    surfaces.set(body,copy);
    draw();
    return ()=>{
      surfaces.delete(body);
      copy.remove();
      detach?.();
    };
  }
  function apply(value) {
    if(value!==saved)window.mossThemeCenter?.receive(value,draw);
    saved=mtBackdrop(value);
    requestedForest=saved.workspaceForest;
    pattern.value=requestedForest?'forest':saved.background;
    scope.value=saved.backgroundGlobal?'workspace':'terminal';
    mode.value=saved.forestMode;
    restore.checked=saved.restoreLayout;
    strength.value=String(saved.strength);
    draw();
  }
  const changed=()=>document.body.dispatchEvent(new Event('mosstermappearancechange'));
  async function reload(layout) {
    const seq=++revision;
    await writes;
    const [display,current]=await Promise.allSettled([
      layout ?? window.mossTerm.command('display'),window.mossSettings.syncTheme()
    ]);
    if (seq!==revision) return;
    if (display.status==='fulfilled') apply(display.value);
    if (current.status==='fulfilled') theme.value=window.mossThemeCenter?.following()?'scene':current.value;
  }
  document.addEventListener('DOMContentLoaded',async()=>{
    if (!window.mossTerm) return;
    const initial=revision;
    const display=await window.mossTerm.display.catch(()=>null);
    if (revision===initial) apply(display||{});
  },{once:true});
  theme.onchange=async()=>{
    theme.disabled=true;
    notice.textContent='';
    try {
      if(theme.value==='scene'||window.mossThemeCenter?.following()){
        await window.mossThemeCenter.setTheme(theme.value);
      }else{
        await window.mossSettings.syncTheme(theme.value);
        changed();
      }
    } catch(error) {
      theme.value=$('appTheme').value;
      notice.textContent=error.message;
    } finally { theme.disabled=false; }
  };
  function save(layout,feedback=notice) {
    const seq=++revision;
    feedback.textContent='';
    draw();
    writes=writes.then(async()=>{
      try {
        const data=await window.mossTerm.command('display',null,{layout});
        saved=mtBackdrop({...saved,...data});
        if (seq===revision) changed();
      } catch(error) {
        if (seq===revision) {
          apply(saved);
          feedback.textContent=error.message;
        }
      }
    });
  }
  // Share the serial queue with the older quick controls. No scene change
  // can overwrite a concurrent workspace layout or launch a connection.
  function commit(layout) {
    const seq=++revision;
    const result=writes.then(async()=>{
      const data=await window.mossTerm.command('display',null,{layout});
      if(seq===revision){
        apply(data);
        changed();
      }
    });
    writes=result.catch(()=>{});
    return result;
  }
  strength.oninput=draw;
  scope.onchange=()=>save({backgroundGlobal:scope.value==='workspace'});
  pattern.onchange=strength.onchange=()=>{
    const forest=pattern.value==='forest';
    const patch={background:forest?'off':pattern.value,strength:strength.valueAsNumber};
    if(forest||requestedForest||saved.workspaceForest)patch.workspaceForest=forest;
    requestedForest=forest;
    save(patch);
  };
  mode.onchange=()=>save({forestMode:mode.value});
  $('mtNatural').onclick=()=>{
    mode.value=mode.value==='natural'?'theme':'natural';
    save({forestMode:mode.value},restoreError);
  };
  restore.onchange=()=>save({restoreLayout:restore.checked},restoreError);
  function open(owner=document) {
    if (dialog.open) return dialog.ownerDocument.defaultView.focus();
    window.mossTerm.placeDialog(dialog,owner);
    theme.value=$('appTheme').value;
    notice.textContent='';
    dialog.showModal();
  }
  $('mtAppearanceClose').onclick=()=>dialog.close();
  $('mtAppearanceButton').onclick=()=>open();
  apply(saved);
  return {open,reload,attachPreview,commit,get restoreLayout(){return restore.checked}};
})();

// A browser file selection grants access to one file, never its directory.
// It is read-only, never uploaded, and deliberately absent from recent SSH targets.
function mtReadKind(name) {
  const ext=name.toLowerCase().split('.').at(-1);
  if (ext==='pdf') return 'pdf';
  if (['png','jpg','jpeg','gif','webp'].includes(ext)) return 'image';
  if (['csv','tsv','tab'].includes(ext)) return 'table';
  if (['md','markdown'].includes(ext)) return 'md';
  if (['xlsx','xls','doc','docx','ppt','pptx'].includes(ext)) return 'office';
  return 'text';
}

function mtReadSetup() {
  const picker=$('mtReadFile'), dialog=$('mtReadDialog');
  const view=$('mtReadContent'), tools=$('mtReadTools'), hint=$('mtReadHint');
  let current=null;
  $('mtRead').onclick=()=>picker.click();
  $('mtReadClose').onclick=()=>dialog.close();
  dialog.onclose=()=>{
    if (dialog.open || window.mtPreviewWindow?.floating(dialog)) return;
    current?.dispose?.();
    current=null;
    view.replaceChildren();
    view.className='';
    tools.replaceChildren();
    tools.hidden=true;
    hint.textContent=$('mtReadName').textContent='';
  };
  async function pdfPreview(s,data) {
    const pdf=await import('/pdf.mjs');
    if (s!==current) return;
    pdf.GlobalWorkerOptions.workerSrc='/pdf.worker.mjs';
    const loading=pdf.getDocument({data,isEvalSupported:false,useSystemFonts:true,
      enableXfa:false,maxImageSize:32000000,stopAtErrors:true});
    s.dispose=()=>loading.destroy().catch(()=>{});
    const doc=await loading.promise;
    if (s!==current) return;
    const previous=textNode('button','上一页'), next=textNode('button','下一页');
    tools.append(previous,next);
    tools.hidden=doc.numPages===1;
    let index=1;
    async function paint(number) {
      index=number;
      previous.disabled=next.disabled=true;
      try {
        const page=await doc.getPage(index);
        if (s!==current) return;
        const {width,height}=page.getViewport({scale:1});
        const scale=Math.min(2*view.clientWidth/width,5000/Math.max(width,height),
          Math.sqrt(10000000/(width*height)));
        const viewport=page.getViewport({scale});
        const canvas=document.createElement('canvas');
        canvas.width=Math.ceil(viewport.width);
        canvas.height=Math.ceil(viewport.height);
        canvas.setAttribute('aria-label','第 '+index+' 页');
        await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
        page.cleanup();
        if (s!==current) return;
        view.replaceChildren(canvas);
        view.scrollTo(0,0);
        hint.textContent='第 '+index+' 页，共 '+doc.numPages+' 页';
      } catch {
        if (current===s) {
          view.textContent='无法读取第 '+index+' 页。';
          hint.textContent='共 '+doc.numPages+' 页';
        }
      } finally {
        previous.disabled=index<=1;
        next.disabled=index>=doc.numPages;
      }
    }
    previous.onclick=()=>paint(index-1);
    next.onclick=()=>paint(index+1);
    await paint(1);
  }
  picker.onchange=async()=>{
    const file=picker.files[0];
    picker.value='';
    if (!file) return;
    const kind=mtReadKind(file.name), ext=file.name.toLowerCase().split('.').at(-1);
    const s=current={file:{name:file.name,ext,relative:file.name,paths:{lossy:true}}};
    $('mtReadName').textContent=file.name;
    hint.textContent='正在本机读取…';
    dialog.showModal();
    try {
      if (kind==='office') throw Error('本机快览不支持此格式。工作空间中的 XLSX 可通过文件树按工作表查看。');
      if (kind==='image'||kind==='pdf') {
        if (file.size>64*1024*1024) throw Error('本机快览支持 64 MiB 以内的图片和 PDF。');
        if (kind==='pdf') await pdfPreview(s,await file.arrayBuffer());
        else {
          const img=new Image(), url=URL.createObjectURL(file);
          s.dispose=()=>URL.revokeObjectURL(url);
          img.alt=file.name;
          img.src=url;
          await img.decode();
          if (current!==s) return;
          view.replaceChildren(img);
          hint.textContent=img.naturalWidth+' × '+img.naturalHeight+' · 只读';
        }
      } else {
        const limit=kind==='table'?2*1024:kind==='md'?512:1024;
        const data=await file.slice(0,limit*1024).arrayBuffer();
        if (current!==s) return;
        await window.fileContent.render(s,kind,data,file.size,{view,tools,hint,isCurrent:()=>current===s});
      }
    } catch(error) {
      if (s!==current) return;
      hint.textContent='本机只读预览';
      view.textContent=error.name==='PasswordException'?'此 PDF 需要密码，请在本机阅读器中打开。':
        error.name==='Error'?error.message:'无法读取此文件。';
    }
  };
}
if (window.mossSettings) mtReadSetup();
