'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../mosslab/cli-activity.js');

function tracker(cli='codex') {
  const observer = create();
  return (now, event={}) => observer.update({cli,generation:1,now,...event});
}
const marker = (state, kind) => ({
  osc:'state='+state+':app=codex'+(kind ? ':kind='+kind : '')
});
const report = (state, turnId='turn-one') => ({report:{state,turnId}});
const work = marker('working');
const wait = marker('blocked','permission');
const finish = marker('done');
const prompt = ['› Ask Codex to do anything', 'gpt-5.4 high · /lab', '? for shortcuts'];
const running = ['• Working (12s • esc to interrupt)', '', ...prompt];
const menu = [
  'Would you like to run the following command?', '$ echo hello',
  '› 1. Yes, proceed (y)', "2. Yes, and don't ask again (p)",
  '3. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel'
];

test('only a verified foreground in this PTY can show program state', () => {
  const step = tracker();
  for (const cli of ['', 'shell','vim','other','toString', undefined]) {
    const result = step(0,{cli,...wait,lines:menu,title:'Codex: Working',report:{state:'approval'}});
    assert.equal(result.state,'');
    assert.equal(result.notify,'');
  }
  for (const generation of [-1,0,'1',undefined,Infinity,2**53]) {
    assert.equal(step(0,{generation,...wait}).state,'');
  }
  for (const osc of ['state=blocked:app=claude:kind=permission',
    'state=working:app=codex:kind=permission','state=done:app=codex:id=startup/trust',
    'state=blocked:app=codex:kind=permission:command=run','x'.repeat(181),null]) {
    assert.equal(step(0,{osc}).state,'');
  }
  assert.equal(step(0,wait).notify,'permission');
  assert.equal(step(1,{generation:2}).state,'');
});

test('pending completion is scoped to one process on one terminal', () => {
  const a = tracker(), b = tracker();
  a(0,work);
  assert.equal(a(1,finish).delay,1500);
  assert.equal(b(2,finish).delay,null);
  assert.equal(a(3,{generation:2}).delay,null);
  assert.equal(a(3000,{generation:2}).notify,'');
  assert.equal(b(3000).notify,'');
  b(3001,work);
  b(3002,finish);
  b(3003,{cli:''});
  assert.equal(b(6000).notify,'');
});

test('completion waits for a quiet lifecycle, not a quiet cursor', () => {
  const step = tracker();
  assert.equal(step(0,marker('idle')).delay,null);
  assert.equal(step(1,finish).delay,null);
  assert.equal(step(2,work).state,'working');
  assert.equal(step(100,marker('idle')).delay,1500);
  assert.equal(step(500,finish).delay,1100);
  assert.equal(step(1500,{lines:running,output:true,title:'Codex: Working'}).delay,100);
  assert.equal(step(1599).notify,'');
  assert.equal(step(1600).notify,'done');
  assert.equal(step(1700,finish).delay,null);
  assert.equal(step(4000,marker('idle')).notify,'');
});

test('new work, errors and clearing the foreground cancel provisional completion', () => {
  const step = tracker();
  step(0,work);
  step(50,finish);
  assert.equal(step(1549,work).delay,null);
  assert.equal(step(1800).notify,'');
  step(1801,finish);
  assert.equal(step(1950,marker('error')).notify,'error');
  assert.equal(step(4000,marker('error')).notify,'');
  step(4050,work);
  step(4100,finish);
  assert.equal(step(4150,{osc:'state=clear'}).state,'');
  assert.equal(step(7000).notify,'');
});

test('attention is immediate, scoped to the current dialog, and not repeated on repaint', () => {
  const step = tracker();
  step(0,work);
  const first = step(10,wait);
  assert.equal(first.state,'permission');
  assert.equal(first.notify,'permission');
  assert.equal(first.source,'osc');
  assert.equal(first.inferred,false);
  assert.equal(step(20,wait).notify,'');
  assert.equal(step(30,{output:true,lines:prompt}).state,'permission');
  step(40,work);
  assert.equal(step(50,wait).notify,'permission');
  step(60,work);
  assert.equal(step(70,marker('blocked','question')).notify,'question');
  step(80,work);
  assert.equal(step(90,marker('blocked','auth')).notify,'auth');
  step(100,work);
  step(110,{osc:wait.osc+':id=startup/hooks'});
  assert.equal(step(120,marker('idle')).state,'permission');
  assert.equal(step(130,{osc:'state=clear:id=startup/trust'}).state,'permission');
  assert.equal(step(140,{osc:'state=clear:id=startup/hooks'}).state,'idle');
});

test('managed reports, raw markers and screen hints coalesce into one notice per edge', () => {
  const step = tracker();
  assert.equal(step(0,report('running')).state,'working');
  assert.equal(step(100,report('approval')).notify,'permission');
  assert.equal(step(110,wait).notify,'');
  assert.equal(step(120,{lines:menu}).notify,'');
  assert.equal(step(130,report('running')).state,'working');
  assert.equal(step(140,report('input')).notify,'question');
  step(150,report('running'));
  assert.equal(step(200,report('completed')).delay,1500);
  assert.equal(step(220,finish).delay,1480);
  assert.equal(step(1550,report('completed')).delay,150);
  assert.equal(step(1700).notify,'done');
  assert.equal(step(1900,report('completed')).notify,'');
  step(2000,report('running','turn-two'));
  step(2200,report('completed','turn-two'));
  assert.equal(step(2300,report('interrupted','turn-two')).delay,null);
  assert.equal(step(5000).notify,'');
  assert.equal(step(5100,report('approval','turn-three')).notify,'permission');
  assert.equal(step(5200,report('approval','turn-four')).notify,'permission');
});

test('screen-only Codex needs a live control cluster, not words quoted in output', () => {
  const step = tracker();
  for (const lines of [
    ['This is an approval prompt','Yes, proceed','Press enter to confirm or esc to cancel'],
    [...menu, ...prompt], [...menu, '› new prompt'],
    [menu[0], menu[2], menu.at(-1)], [...menu, ...Array(25).fill('')],
    ['Would you like to make the following edits?', 'Yes', 'Press enter to confirm or esc to cancel']
  ]) assert.notEqual(step(0,{lines}).state,'permission');
  const status = step(10,{lines:menu});
  assert.equal(status.state,'permission');
  assert.equal(status.inferred,true);
  assert.equal(status.notify,'permission');
  assert.equal(step(20,{lines:menu}).notify,'');
  step(30,{lines:running});
  const question = ['Question 1/2 (2 unanswered)', 'Which?', '› 1. Foo', '2. Bar',
    'tab to add notes | enter to submit answer | esc to interrupt'];
  assert.equal(step(40,{lines:question}).notify,'question');
  assert.notEqual(tracker()(50,{lines:[...question,...prompt]}).state,'question');
});

test('reviewing scrollback or transcript does not reinterpret old terminal prompts', () => {
  const step = tracker();
  assert.equal(step(0,{lines:running}).state,'working');
  assert.equal(step(5,{lines:menu,reviewing:true}).state,'working');
  assert.equal(step(15,{title:'Codex: idle'}).delay,null);
  const transcript = [...menu,'↑/↓ to scroll · pgup/pgdn to page', 'q close · f3 find · esc browse prompts'];
  assert.equal(step(20,{lines:transcript}).state,'working');
  assert.equal(step(30,{lines:['↓ Back to bottom · esc', ...prompt]}).state,'working');
  assert.equal(step(40,{lines:prompt,reviewing:false}).delay,1500);
  assert.equal(step(1540).notify,'done');
  assert.equal(step(1600,{reviewing:true,...wait}).notify,'permission');
});

test('streaming output invalidates a vanishing inferred prompt, redraws do not', () => {
  const step = tracker();
  step(0,{lines:running});
  step(1,{lines:prompt});
  assert.equal(step(2,{lines:['still writing'],output:true}).delay,null);
  assert.equal(step(2000).notify,'');
  assert.equal(step(2050,{lines:prompt}).delay,1500);
  assert.equal(step(2100,{lines:prompt,output:true}).delay,1450);
  assert.equal(step(3550).notify,'done');
});

test('CLI-specific titles and controls are fallback hints only', () => {
  const c = tracker('claude'), g = tracker('gemini');
  assert.equal(c(0,{title:'My working notes'}).state,'');
  assert.equal(c(1,{title:'Gemini CLI | Working'}).state,'');
  assert.equal(c(2,{title:'Claude Code | Working'}).source,'title');
  assert.equal(c(3,{title:'✳ Claude Code'}).delay,1500);
  assert.equal(c(1503).notify,'done');
  assert.equal(c(1510,{lines:['✻ Thinking… (2s · esc to interrupt)','❯','? for shortcuts']}).state,'working');
  assert.equal(c(1520,{lines:['❯','? for shortcuts']}).state,'idle');
  assert.equal(g(0,{title:'⏲  Working… (work)'}).state,'working');
  assert.equal(g(10,{title:'✋  Action Required (work)'}).notify,'blocked');
  assert.equal(g(20,{title:'◇  Ready (work)'}).delay,1500);
  assert.equal(g(30,{...report('running'),title:'Gemini CLI | Idle'}).source,'report');
  assert.equal(g(40,{report:null,lines:['Run (esc to cancel, 10s)']}).state,'working');
});

test('a managed poll cannot delay an OSC request or repeat it on catch-up', () => {
  const step = tracker();
  step(0,report('running'));
  assert.equal(step(10,wait).notify,'permission');
  assert.equal(step(20,report('approval','turn-two')).notify,'');
  assert.equal(step(30,work).state,'permission');
  assert.equal(step(40,report('running','turn-two')).state,'working');
  assert.equal(step(50,wait).notify,'permission');
  assert.equal(step(60,report('input','turn-two')).notify,'question');
});

test('a new managed turn completed between polls has one delayed notice', () => {
  const step = tracker();
  assert.equal(step(0,report('completed')).delay,null);
  assert.equal(step(12000,report('completed')).delay,null);
  assert.equal(step(24000,report('completed','turn-two')).delay,1500);
  assert.equal(step(25500).notify,'done');
  assert.equal(step(36000,report('completed','turn-two')).notify,'');
});

test('approval fallback never reuses a stale menu above a new prompt', () => {
  const claude = ['Do you want to proceed?', '❯ 1. Yes', '2. No', 'Esc to cancel'];
  const gemini = ['│ Apply this change?', '│ ● 1. Allow once', '│ 2. No, suggest changes (esc)', '╰───╯'];
  for (const [cli, lines] of [['claude',claude],['gemini',gemini]]) {
    assert.equal(tracker(cli)(0,{lines}).notify,'permission');
    assert.equal(tracker(cli)(0,{lines:[...lines,'❯ new request']}).notify,'');
  }
});
