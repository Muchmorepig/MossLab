'use strict';

// Only these bundled faces are accepted. Never interpolate a font name from
// an imported project, a shell or a saved preference into a CSS declaration.
window.MossTerminalAppearance=(()=>{
  const families={
    jetbrains:'JetBrains Mono',cascadia:'Cascadia Code',plex:'IBM Plex Mono',
    source:'Source Code Pro',fira:'Fira Code'
  };
  const defaults={terminalFont:'jetbrains',terminalFontSize:16,terminalLineHeight:135,
    terminalBoldDirectories:true,terminalArtwork:76};
  const valid={
    terminalFont:value=>Object.hasOwn(families,value),
    terminalFontSize:value=>Number.isInteger(value)&&value>=12&&value<=22,
    terminalLineHeight:value=>[120,135,155].includes(value),
    terminalBoldDirectories:value=>typeof value==='boolean',
    terminalArtwork:value=>Number.isInteger(value)&&value>=0&&value<=100
  };
  function patch(values){
    return Object.fromEntries(Object.keys(valid).filter(k=>valid[k](values[k])).map(k=>[k,values[k]]));
  }
  function read(device){
    // Keep existing explicit Small and Large choices until an exact size is saved.
    const legacy=device.terminalSize==='small'?13:device.terminalSize==='large'?17:defaults.terminalFontSize;
    const prefs={...defaults,terminalFontSize:legacy,...patch(device)};
    const fontName=families[prefs.terminalFont];
    const fontFamily='"'+fontName+'", Consolas, Menlo, "DejaVu Sans Mono", "Microsoft YaHei", "PingFang SC", monospace';
    return {...prefs,fontName,fontFamily,fontSize:prefs.terminalFontSize,lineHeight:prefs.terminalLineHeight/100};
  }
  function mirror(html,prefs){
    html.style.setProperty('--term-font-family',prefs.fontFamily);
    html.style.setProperty('--term-font-size',String(prefs.fontSize));
    html.style.setProperty('--term-line-height',String(prefs.lineHeight));
    html.style.setProperty('--moss-terminal-artwork',String(prefs.terminalArtwork/100));
    html.dataset.mossBoldDirectories=String(prefs.terminalBoldDirectories);
  }
  // xterm measures the width of a cell synchronously. Wait for both weights
  // before it measures, including when switching a live shell to a new face.
  async function load(doc,{fontName,fontSize}){
    if(!doc.fonts)return;
    try{
      await Promise.all([400,600].map(weight=>doc.fonts.load(weight+' '+fontSize+'px "'+fontName+'"','0MW')));
    }catch(error){
      console.warn('Using the system monospace fallback',error);
    }
  }
  function controls(){
    const ui=window.MossWorkbench;
    const list=$('terminalFonts');
    for(const [key,name] of Object.entries(families)){
      const b=document.createElement('button');
      b.type='button';b.dataset.font=key;b.setAttribute('aria-label',name);
      const sample=document.createElement('code');
      sample.style.fontFamily='"'+name+'",monospace';
      sample.textContent='0O 1lI {}';
      sample.setAttribute('aria-hidden','true');
      b.append(name,sample);
      b.onclick=()=>ui.update({terminalFont:key});
      list.append(b);
    }
    for(const button of $('terminalSpacing').querySelectorAll('[data-height]')){
      button.onclick=()=>ui.update({terminalLineHeight:Number(button.dataset.height)});
    }
    for(const key of ['terminalFontSize','terminalArtwork']){
      const slider=$(key);
      slider.oninput=()=>ui.preview({[key]:slider.valueAsNumber});
      slider.onchange=()=>ui.update({[key]:slider.valueAsNumber});
    }
    const step=by=>ui.update({terminalFontSize:ui.get().fontSize+by});
    $('terminalSmaller').onclick=()=>step(-1);
    $('terminalLarger').onclick=()=>step(1);
    $('terminalBoldDirectories').onchange=e=>ui.update({terminalBoldDirectories:e.target.checked});
    $('terminalTextReset').onclick=()=>ui.update(defaults);
  }
  function sync(prefs){
    for(const button of $('terminalFonts').children)
      button.setAttribute('aria-pressed',String(button.dataset.font===prefs.terminalFont));
    for(const button of $('terminalSpacing').children)
      button.setAttribute('aria-pressed',String(Number(button.dataset.height)===prefs.terminalLineHeight));
    $('terminalFontSize').value=prefs.fontSize;
    $('terminalFontSizeLabel').value=prefs.fontSize+' px';
    $('terminalSmaller').disabled=prefs.fontSize<=12;
    $('terminalLarger').disabled=prefs.fontSize>=22;
    $('terminalBoldDirectories').checked=prefs.terminalBoldDirectories;
    $('terminalArtwork').value=prefs.terminalArtwork;
    $('terminalArtworkLabel').value=prefs.terminalArtwork+'%';
    $('terminalFontSummary').textContent=prefs.fontName+' · '+prefs.fontSize+' px';
  }
  return {patch,read,mirror,load,controls,sync};
})();
