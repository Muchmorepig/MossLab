'use strict';

// Display hints only. The PTY host supplies the foreground identity separately.
// Neither a status marker nor a piece of terminal text authorizes any action.
(() => {
  const quietMs = 1500;
  const clients = new Set(['codex','claude','gemini']);
  const needsInput = new Set(['permission','question','auth','blocked']);
  const managed = new Map([
    ['running','working'], ['working','working'], ['approval','permission'],
    ['input','question'], ['idle','idle'], ['completed','done'], ['done','done'],
    ['failed','error'], ['error','error'], ['interrupted','interrupted']
  ]);

  function oscStatus(cli, text) {
    if (typeof text !== 'string' || text.length > 180) return;
    const match = /^state=(?:clear|(idle|working|done|error|blocked):app=(codex|claude|gemini)(?::kind=(permission|question|auth))?)(?::id=(startup\/(?:trust|hooks|update)))?$/.exec(text);
    if (!match) return;
    const [, state, app, kind, id] = match;
    if (app && app !== cli || (kind || id) && state && state !== 'blocked') return;
    return {state:kind || state || '', id};
  }

  function titleStatus(cli, text) {
    if (typeof text !== 'string' || text.length > 512) return;
    const title = text.trim();
    if (cli === 'gemini') {
      if (/^◇\s+Ready(?: \(.*\))?$/.test(title)) return 'idle';
      if (/^✋\s+Action Required(?: \(.*\))?$/.test(title)) return 'blocked';
      if (/^(?:⏲|✦)\s+Working(?:…|\.\.\.)/.test(title)) return 'working';
    }
    if (cli === 'claude' && /^✳\s+Claude Code$/.test(title)) return 'idle';
    if (cli !== 'gemini' && /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?:\s|$)/u.test(title)) return 'working';
    const app = {codex:'Codex',claude:'Claude Code',gemini:'Gemini CLI'}[cli];
    const parts = title.split(/\s+(?:[-|·—])\s+|:\s+/);
    if (parts.length !== 2 || !parts.includes(app)) return;
    const label = parts[parts[0] === app ? 1 : 0];
    if (/^(?:Working|Running|Thinking)(?:…|\.\.\.)?$/i.test(label)) return 'working';
    if (/^(?:Ready|Idle)$/i.test(label)) return 'idle';
  }

  // Only recognize combinations of controls at the *end* of the live viewport.
  // An answer quoting a previous menu or containing "approval" is not a prompt.
  function screenStatus(cli, input) {
    const rows = input.slice(-24).filter(row => typeof row === 'string')
      .map(row => row.slice(0,512).trim()).filter(Boolean);
    const tail = rows.slice(-4).join(' ');
    if (/↓ Back to bottom · esc|↑\/↓ to scroll.*pgup\/pgdn|(?:q (?:to quit|close)|esc browse prompts).*f3 find|ctrl\+o to (?:collapse|expand transcript)/i.test(tail)) return 'review';
    if (cli === 'codex') {
      const prompt = rows.findLastIndex(s=>/^›(?:\s|$)/.test(s));
      if (prompt < 0) return;
      if (/^press enter to confirm or esc to cancel$/i.test(rows.at(-1)) &&
          /^› \d+\. /.test(rows[prompt])) {
        const choices = rows.slice(-6,-1);
        if (rows.slice(0,prompt).some(s=>/^would you like to (?:run the following command|make the following edits|allow .+)\?$/i.test(s)) &&
            choices.some(s=>/^(?:› )?1\. Yes, proceed \(y\)/i.test(s)) &&
            choices.some(s=>/^(?:› )?\d+\. No, and tell Codex .*\(esc\)$/i.test(s))) return 'permission';
      }
      if (/enter to submit answers?.*esc to /i.test(rows.at(-1)) &&
          rows.slice(0,prompt).some(s=>/^Question \d+\/\d+\b/i.test(s)) &&
          /^› (?:\d+\. |Type your answer)/.test(rows[prompt])) return 'question';
      if (prompt < rows.length-4) return;
      const before = rows.slice(Math.max(0,prompt-3),prompt).join(' ');
      if (/\(\d+[smh][^()]*esc to interrupt\)/i.test(before)) return 'working';
      const footer = rows.slice(prompt+1).join(' ');
      if (/\? for shortcuts|^gpt-[\w.-]+ .*·|\bcontext \d+% left/i.test(footer)) return 'idle';
    } else if (cli === 'claude') {
      const prompt = rows.findLastIndex(s=>s.startsWith('❯'));
      if (/esc to cancel/i.test(rows.at(-1)) && rows.some(s=>/^do you want to (?:proceed|allow .+)\?$/i.test(s)) &&
          /^❯\s*\d+\. (?:Yes|No)\b/.test(rows[prompt]) &&
          rows.some(s=>/^\d+\. (?:Yes|No)\b/.test(s))) return 'permission';
      if (rows.slice(-8).some(s=>/^[✻✶✢✽✳·*]\s+.{1,80}(?:…|\.\.\.).*esc to interrupt/i.test(s))) return 'working';
      if (/\? for shortcuts/i.test(tail) && rows.slice(-5).some(s=>/^❯(?:\s|$)/.test(s))) return 'idle';
    } else if (cli === 'gemini') {
      if (/^╰─+╯/.test(rows.at(-1)) && rows.slice(-10).some(s=>/^│\s*Apply this change\?/.test(s)) &&
          rows.slice(-8).some(s=>/^│\s*● \d+\. /.test(s)) &&
          /No, suggest changes \(esc\)/.test(tail)) return 'permission';
      if (/\(esc to (?:cancel|interrupt),?\s*\d+s\)/i.test(tail)) return 'working';
      if (/Type your message or @path\/to\/file/i.test(tail) && /(?:sandbox|\/model|context left)/i.test(tail)) return 'idle';
    }
  }

  function create() {
    let cli, generation, state, source, dialog, osc, report, turn, reviewing, busy, deadline;
    function reset(name, gen) {
      cli = name;
      generation = gen;
      state = source = osc = report = turn = '';
      dialog = deadline = null;
      reviewing = busy = false;
    }
    reset('', 0);

    function update(event) {
      const now = event.now ?? performance.now();
      const valid = clients.has(event.cli) && Number.isSafeInteger(event.generation) && event.generation > 0;
      if (!valid) reset('', 0);
      else if (cli !== event.cli || generation !== event.generation) reset(event.cli, event.generation);

      let notify = '';
      if (cli) {
        const marker = oscStatus(cli, event.osc);
        if (marker?.id) {
          if (marker.state) dialog = marker;
          else if (dialog?.id === marker.id) dialog = null;
        } else if (marker) {
          osc = marker.state;
          // A prior managed poll can be seconds old. Surface a new request
          // immediately, but never let an OSC dismiss a managed request.
          if (needsInput.has(osc) && !needsInput.has(report)) report = '';
        }
        if (event.report === null) report = '';
        if (event.report && managed.has(event.report.state)) {
          report = managed.get(event.report.state);
          osc = '';
          const id = event.report.turnId;
          if (typeof id === 'string' && id && id.length <= 256) {
            if (turn && id !== turn && !(source === 'osc' && state === report)) {
              // A short turn can start and finish entirely between two polls.
              // A first observation on reconnect is only a baseline.
              busy = report === 'done';
              state = '';
              deadline = null;
            }
            turn = id;
          }
        }
        const lines = Array.isArray(event.lines);
        const screen = lines && !event.reviewing && !dialog && !osc && !report
          ? screenStatus(cli,event.lines) : undefined;
        if (lines || event.reviewing !== undefined) reviewing = !!event.reviewing || screen === 'review';
        const title = !reviewing && titleStatus(cli,event.title);
        const next = dialog?.state || report || osc || (!reviewing && screen) || title;
        if (next) {
          source = dialog ? 'osc' : report ? 'report' : osc ? 'osc' : screen ? 'screen' : 'title';
          if (next === 'working') {
            busy = true;
            deadline = null;
          } else if (next === 'done' || next === 'idle') {
            // Redraws, repeated idle markers and status polling must not shift
            // the deadline. A new working edge cancels a provisional finish.
            if (busy && deadline === null) deadline = now + quietMs;
          } else {
            deadline = null;
            if (needsInput.has(next) && state !== next) notify = next;
            if (next === 'interrupted' || next === 'error') {
              if (next === 'error' && state !== next) notify = next;
              busy = false;
            }
          }
          state = next === 'interrupted' ? 'idle' : next;
        } else if (marker || event.report === null) {
          state = source = '';
          deadline = null;
          busy = false;
        } else if (!reviewing && lines && event.output && source === 'screen' && deadline !== null) {
          // The inferred idle prompt vanished while output was streaming.
          state = 'working';
          deadline = null;
        }
        if (deadline !== null && now >= deadline) {
          deadline = null;
          busy = false;
          notify = 'done';
        }
      }
      return {state,source,inferred:source === 'screen' || source === 'title',notify,
        delay:deadline === null ? null : Math.ceil(deadline-now)};
    }
    return {update};
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = {create};
  else window.mossCliActivity = {create};
})();
