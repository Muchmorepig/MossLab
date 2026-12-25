'use strict';
// Only researcher statements can seed automatic changes. No access to a chat
// service, model reply, terminal log, private profile or file tree is needed.
const ProjectSuggestions=(()=>{
  const kinds={
    direction:'研究方向',plan:'研究计划',datasets:'已有数据',
    decision:'研究决策',observation:'研究观察',conclusion:'已确认结论',hypothesis:'待验证假设',note:'研究笔记'
  };
  const patterns=[
    ['hypothesis',/^(?:研究假设|假设[：:]|我(?:们)?(?:推测|怀疑|猜测|假设)|(?:we|I) hypothesize\b)/i],
    ['direction',/^(?:(?:我(?:们)?的?|本课题的?|本项目的?)?(?:研究方向|研究目标|科学问题|核心问题|主要研究|旨在)|我(?:们)?(?:想|希望)研究|our (?:aim|objective)\b)/i],
    ['plan',/^(?:下(?:一)?步|接下来|后续|当前计划|研究计划|准备开展|计划[：:]|(?:我(?:们)?|本课题)(?:下一步|接下来|计划|将要|准备|打算)|(?:we|I) (?:will|plan to)\b)/i],
    ['decision',/^(?:更正|修正|改为|研究决策|(?:我(?:们)?|本课题|当前阶段|这次|目前|本轮)?(?:暂时|先(?:不|做|看|分析|用|处理|考虑)|决定|只考虑|不再)|(?:we|I) decided\b)/i],
    ['datasets',/^(?:已有数据|数据清单|我的(?:数据|样本)|(?:我(?:们)?(?:手里|目前|现在|还|已经)?有|现有|本课题(?:有|包含)).*(?:数据|测序|样本|重复|组学|文库|[DR]NA|[ -]seq)|(?:I|we) have .*(?:data|samples))/i],
    ['observation',/^(?:研究观察|实验结果|结果显示|分析结果|已确认结论|(?:我(?:们)?)?(?:已经|已)?(?:完成了?|做完了?|发现了?|观察到|得到的结果)|(?:I|we) (?:found|observed|completed)\b)/i],
  ];
  const privacy=typeof module!=='undefined'?require('./personal-core.js'):PersonalContext;
  function eligible(t){
    return !t.personal && Number.isSafeInteger(t.id) && t.id>0 && privacy.canLearn(t.question);
  }
  function extract(turn){
    if(!eligible(turn))return [];
    const items=[];
    for(const raw of turn.question.split(/(?<=[。！？!?；;\n])|\.\s+/u)){
      const text=raw.trim().replace(/[。！!；;]$/u,'');
      if(text.length<5||text.length>400||/[?？]|(?:吗|么|呢)$|是否|如何|怎么|能否|可否/.test(text))continue;
      if(/^(?:我(?:计划|准备|打算)|I plan to).{0,15}(?:申请|求职|面试|入职|毕业|apply for)/i.test(text))continue;
      const rule=patterns.find(([,pattern])=>pattern.test(text));
      if(rule)items.push({kind:rule[0],text,source:'对话 #'+turn.id+' · 研究者原话',turn:turn.id});
      if(items.length===5)break;
    }
    return items;
  }
  function grounded(turns,result,model){
    const items=[];
    for(const r of (Array.isArray(result?.items)?result.items:[]).slice(0,12)){
      const turn=turns.find(t=>t.id===r?.id && eligible(t));
      if(!turn||!patterns.some(([name])=>name===r.kind)||typeof r.quote!=='string'||typeof r.text!=='string')continue;
      const text=r.text.trim(),quote=r.quote.trim();
      if(!text||text.length>600||quote.length<5||quote.length>600||!turn.question.includes(quote))continue;
      items.push({kind:r.kind,text,quote,turn:turn.id,source:'对话 #'+turn.id+' · 本机模型 '+model.slice(0,128)});
    }
    return items;
  }
  function key(value){
    return value.normalize('NFKC').replace(/[\s。.!！]+$/u,'').replace(/\s+/gu,' ').trim().toLowerCase();
  }
  function compose(target,mode,original,addition){
    const value=addition.trim();
    if(!value)return '';
    const heading='## '+kinds[target];
    const sameHeading=original.match(/^#{1,6} .+$/gm)?.at(-1)===heading;
    const entry=(sameHeading&&mode==='append')||['direction','plan','datasets'].includes(target)?value:'## '+kinds[target]+'\n\n'+value;
    return mode==='append'&&original.trim()?original.trimEnd()+'\n\n'+entry:entry;
  }
  return Object.freeze({kinds,eligible,extract,grounded,key,compose});
})();
if(typeof module!=='undefined')module.exports=ProjectSuggestions;
