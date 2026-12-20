// LibreCode frontend — vanilla JS, no build step.
/* global document, fetch, WebSocket, setTimeout, FileReader, URL, CodeMirror */

const S = {
  view: 'sessions',
  sessionId: null,
  session: null,       // full doc of the selected session
  state: { config: {}, personas: [], templates: [], sessions: [], mcp: {}, consent: [] },
  ws: null,
  wsOk: false,
  consentQueue: [],
  consentOpen: false,
  mcpReconnecting: false,
  // shoes turn constructor: the draft the human-LLM is writing (or editing an
  // LLM-drafted prefill). origin 'human' | 'llm' survives edits — an edited
  // LLM draft is still LLM-originated; only a fresh draft is 'human'.
  turnDraft: null,     // { blocks: [...], origin: 'human'|'llm' }
  shoesDraftStream: null, // { kind: 'reasoning'|'text', text } while LLM 接续 streams
  // the constructor's tool catalog: what must outlive a rebuild of the view
  // (a doc broadcast tears the panel down). Reset at a turn boundary.
  catUI: null,          // { forSession, open, q }
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '');

// UI localization (i18n.js, packs in /locales). tr = translate with {param}
// interpolation; tOr = translate a protocol value (status, role) falling back
// to the raw value when no key exists. api() sends the language as
// Accept-Language so server error messages follow the UI language.
const tr = (key, params) => window.I18N.t(key, params);
const tOr = (key, fallback) => {
  const s = tr(key);
  return s === key ? fallback : s;
};

// markdown rendering for assistant text blocks (marked + DOMPurify, vendored).
// GFM tables/code; single newlines are line breaks — that's how chat models write.
if (window.marked) marked.setOptions({ gfm: true, breaks: true });

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null) continue;
    if (k === 'class') n.className = v;
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null) continue;
    n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return n;
}

async function api(method, path, body) {
  const headers = { 'accept-language': window.I18N.lang() };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    // ApiError responses carry their i18n key as `code`; callers that need to
    // branch on the failure kind (e.g. "file not found") read e.code
    const e = new Error(json.error || `${res.status} ${res.statusText}`);
    if (json.code) e.code = json.code;
    throw e;
  }
  return json;
}

let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

const err = (e) => toast(String(e?.message || e));

// small boxed "?" with a tooltip: hover shows it, click toggles it (for touch)
function helpTip(text) {
  const tip = el('span', { class: 'tip' }, text);
  const icon = el('span', {
    class: 'help',
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); box.classList.toggle('open'); },
  }, '?');
  const box = el('span', { class: 'hw' }, icon, tip);
  return box;
}

// ---------------------------------------------------------------- websocket
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  S.ws = ws;
  ws.onopen = () => { S.wsOk = true; paintWs(); };
  ws.onclose = () => {
    S.wsOk = false; paintWs();
    setTimeout(connectWs, 2000);
  };
  ws.onerror = () => { try { ws.close(); } catch { /* noop */ } };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleEvent(msg);
  };
}

function handleEvent(msg) {
  switch (msg.type) {
    case 'hello':
      S.state = msg.state;
      // the session being viewed is gone (deleted from another tab or through
      // the API): drop the whole view of it, not only the selection —
      // sessionView renders whatever S.session holds, and a stale doc keeps a
      // header, a transcript and a constructor that can only answer 404
      if (S.sessionId && !S.state.sessions.find((s) => s.id === S.sessionId)) {
        S.sessionId = null; S.session = null;
        S.turnDraft = null; S.shoesDraftStream = null; S.catUI = null;
      }
      if (S.sessionId && !S.session) selectSession(S.sessionId, false);
      renderAll();
      break;
    case 'session.doc': {
      const i = S.state.sessions.findIndex((s) => s.id === msg.session.id);
      if (i >= 0) S.state.sessions[i] = msg.session;
      else S.state.sessions.push(msg.session);
      // while a transcript write of ours is in flight, ignore broadcasts: they may
      // carry the pre-write snapshot and would clobber the optimistic local edit
      if (S.sessionId === msg.session.id && transcriptWrites === 0) {
        const stick = nearBottom();
        S.session = msg.session;
        if (S.view === 'sessions') { renderMain(); if (stick) scrollToBottom(); }
      }
      renderSessionList();
      break;
    }
    case 'session.delta':
      if (S.sessionId === msg.sessionId && S.view === 'sessions') applyDelta(msg);
      break;
    case 'session.status': {
      const s = S.state.sessions.find((x) => x.id === msg.sessionId);
      if (s) s.status = msg.status;
      if (S.session?.id === msg.sessionId) {
        S.session.status = msg.status;
        if (S.view === 'sessions') refreshSessionHeader();
      }
      renderSessionList();
      break;
    }
    case 'personas.updated':
      S.state.personas = msg.personas;
      if (S.view === 'personas') renderMain();
      if (S.view === 'sessions' && S.session) refreshSessionHeader();
      break;
    case 'templates.updated':
      S.state.templates = msg.templates;
      if (S.view === 'templates') renderMain();
      break;
    case 'consent.request':
      S.consentQueue.push(msg);
      maybeShowConsent();
      break;
    case 'consent.resolved':
      if (S.consentOpen?.consentId === msg.consentId) closeConsent();
      break;
    case 'mcp.status':
      S.state.mcp = msg.status;
      if (S.view === 'mcp') renderMain();
      break;
    case 'alarms.updated':
      S.state.alarms = msg.alarms;
      if (S.view === 'alarms') renderMain();
      break;
    case 'config.updated':
      S.state.config = msg.config;
      if (S.view === 'settings') renderMain();
      break;
    // shoes LLM 接续: the draft never enters the transcript — deltas stream
    // into the constructor's live area, 'ready' replaces the editable prefill.
    case 'shoes-draft.delta': {
      if (S.session?.id !== msg.sessionId || !S.session.shoes) break;
      const st = S.shoesDraftStream;
      if (st && st.kind === msg.kind) st.text += msg.text;
      else S.shoesDraftStream = { kind: msg.kind, text: msg.text };
      const live = document.getElementById('shoesDraftLive');
      if (live) {
        live.hidden = false;
        live.textContent += msg.text;
        if (nearBottom()) scrollToBottom();
      } else if (S.view === 'sessions') {
        renderMain(); // constructor was torn down (e.g. by a doc event); rebuild it
      }
      break;
    }
    case 'shoes-draft.ready':
      if (S.session?.id === msg.sessionId && S.session.shoes) {
        S.shoesDraftStream = null;
        // the prefill is the user's to edit; submitting is the only way any of
        // it (text or tool_use) reaches the transcript or executes
        S.turnDraft = { forSession: S.session.id, blocks: msg.blocks || [], origin: 'llm' };
        if (S.view === 'sessions') { renderMain(); scrollToBottom(); }
      }
      break;
    case 'shoes-draft.error':
      if (S.session?.id === msg.sessionId && S.session.shoes) {
        S.shoesDraftStream = null;
        if (S.view === 'sessions') renderMain();
        // server-localized codes (the incomplete-draft guards) win over the
        // raw provider-error strings
        toast(msg.code ? tOr(msg.code, String(msg.error || 'draft failed')) : (msg.error || 'draft failed'));
      }
      break;
    default:
  }
}

function nearBottom() {
  const t = $('#transcript');
  return t ? t.scrollHeight - t.scrollTop - t.clientHeight < 120 : true;
}
function scrollToBottom() {
  const t = $('#transcript');
  if (t) t.scrollTop = t.scrollHeight;
}

// live streaming: append text into the last block of the given kind, creating as needed
function applyDelta(msg) {
  const t = $('#transcript');
  if (!t) return;
  let art = t.querySelector(`[data-mid="${msg.messageId}"]`);
  if (!art) {
    art = renderMessage({
      id: msg.messageId, role: 'assistant', blocks: [], createdAt: Date.now(), streaming: true,
    });
    t.append(art);
  }
  let blk = null;
  for (const b of art.querySelectorAll('.blk')) {
    if (b.dataset.kind === msg.kind) blk = b;
  }
  if (!blk) {
    blk = renderBlock({ id: 'b_pending_' + msg.kind, type: msg.kind, text: '' }, { streaming: true });
    art.querySelector('.blocks').append(blk);
  }
  const pre = blk.querySelector('.pre');
  if (pre) {
    pre.textContent += msg.text;
    if (nearBottom()) scrollToBottom();
  }
}

// ---------------------------------------------------------------- rendering
function renderAll() {
  renderNav();
  renderSessionList();
  renderMain();
}

function renderNav() {
  for (const b of $('#nav').querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.view === S.view);
  }
}

function statusDot(st) {
  return el('span', { class: `dot ${st === 'running' ? 'run' : st === 'stopping' ? 'stop' : 'on'}`, title: tOr(`status.${st}`, st) });
}

function renderSessionList() {
  const box = $('#sessionList');
  box.replaceChildren();
  const newBtn = el('button', { class: 'hbtn newbtn', onclick: openNewSessionModal }, tr('ses.new'));
  box.append(newBtn);
  for (const s of S.state.sessions) {
    box.append(el('div', {
      class: 'ses-item' + (s.id === S.sessionId ? ' active' : ''),
      dataset: { sid: s.id },
      role: 'button',
      tabindex: '0',
      onclick: () => selectSession(s.id),
      onkeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectSession(s.id); }
      },
    },
    statusDot(s.status),
    el('span', { class: 'nm' }, s.name || s.id),
    s.shoes ? el('span', { class: 'shoe-tag', title: tr('ns.shoes') }, tr('ses.shoesBadge')) : null,
    s.group ? el('span', { class: 'grp', title: tr('ses.groupTip', { g: s.group }) }, `(${s.group})`) : null,
    ));
  }
}

async function selectSession(id, rerender = true) {
  try {
    S.sessionId = id;
    S.session = await api('GET', `/api/sessions/${id}`);
  } catch (e) {
    S.sessionId = null; S.session = null;
    return err(e);
  }
  // the turn constructor draft belongs to the session it was written in
  S.turnDraft = null;
  S.shoesDraftStream = null;
  if (S.view !== 'sessions') {
    S.view = 'sessions';
    renderNav();
  }
  if (rerender) { renderSessionList(); renderMain(); scrollToBottom(); }
}

function paintWs() {
  $('#wsDot').className = `dot ${S.wsOk ? 'on' : 'off'}`;
}

// Transient view state a rebuild must carry over. An element opts in with
// data-keep="<key>": its focus and caret (text controls) and its scroll
// position are read from the outgoing view right before renderMain replaces
// it, and put back on the same key in the new one. Without this a doc
// broadcast that lands while the user types in the tool catalog pulls the
// keyboard away and discards their scroll.
const kept = new Map(); // key -> { focus: { start, end } | null, top, left }

function snapshotKept(root) {
  kept.clear();
  const active = document.activeElement;
  for (const elm of root.querySelectorAll('[data-keep]')) {
    kept.set(elm.dataset.keep, {
      focus: elm === active && typeof elm.selectionStart === 'number'
        ? { start: elm.selectionStart, end: elm.selectionEnd } : null,
      top: elm.scrollTop,
      left: elm.scrollLeft,
    });
  }
}

function restoreKept(root) {
  for (const [key, k] of kept) {
    const elm = root.querySelector(`[data-keep="${key}"]`);
    if (!elm) continue;
    if (k.top || k.left) { elm.scrollTop = k.top; elm.scrollLeft = k.left; }
    if (k.focus) {
      elm.focus({ preventScroll: true });
      try { elm.setSelectionRange(k.focus.start, k.focus.end); } catch { /* not a text control */ }
    }
  }
  kept.clear();
}

function renderMain() {
  // mirror the view for CSS: the mobile session strip exists only in the
  // sessions view, and media queries cannot see S.view any other way
  document.body.dataset.view = S.view;
  const main = $('#main');
  snapshotKept(main); // before the clear: the old DOM is the only record of it
  main.replaceChildren();
  switch (S.view) {
    case 'sessions': main.append(sessionView()); scrollToBottom(); break;
    case 'personas': main.append(personasView()); break;
    case 'templates': main.append(templatesView()); break;
    case 'mcp': main.append(mcpView()); break;
    case 'alarms': main.append(alarmsView()); break;
    case 'settings': main.append(settingsView()); break;
    default:
  }
  restoreKept(main);
}

// ---------------------------------------------------------------- session view
function sessionHeader(s) {
  const wrap = (label, child, extra = '') => el('span', { style: `display:inline-flex;flex-direction:column;${extra}` },
    el('span', { class: 'meta-lbl' }, label), child);

  const personaSel = el('select', {
    onchange: async (e) => {
      try { await api('PUT', `/api/sessions/${s.id}`, { personaId: e.target.value }); } catch (er) { err(er); }
    },
  },
  S.state.personas.map((p) => el('option', { value: p.id, selected: p.id === s.personaId ? '' : null }, `${p.name} (${p.model})`)));

  const mkInput = (key, label, extra) => wrap(label, el('input', {
    type: 'text', value: s[key] ?? '',
    onchange: async (e) => {
      try { await api('PUT', `/api/sessions/${s.id}`, { [key]: e.target.value }); } catch (er) { err(er); }
    },
  }), extra);

  return el('div', { class: 'ses-header', id: 'sesHeader' },
    el('span', { class: 'title' }, s.name || s.id),
    s.shoes ? el('span', { class: 'shoe-tag', title: tr('ns.shoes') }, tr('ses.shoesBadge')) : null,
    wrap(tr('ses.lbl.persona'), personaSel, 'flex:1 1 220px;max-width:360px'),
    mkInput('name', tr('ses.lbl.name'), 'width:130px'),
    mkInput('group', tr('ses.lbl.group'), 'width:90px'),
    mkInput('cwd', tr('ses.lbl.cwd'), 'flex:1 1 200px;max-width:360px'),
    // shoes only: the teacher model for "LLM 起草（含批评）" — per-session,
    // default follows the persona; click to change
    s.shoes ? wrap(tr('ses.lbl.teacher'), el('button', {
      class: 'hbtn',
      style: 'max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
      title: tr('shoes.teacherTip'),
      onclick: () => openTeacherModal(S.session),
    }, s.teacher ? `${s.teacher.provider} / ${s.teacher.model}` : tr('shoes.teacherFollow')), 'width:250px') : null,
    // simulated time: which clock fills ${TIME} in the persona's system
    // prompt. Off = the machine clock. The control itself never reaches the
    // model — only the expanded time does, formatted the same either way.
    wrap(tr('ses.lbl.simTime'), (() => {
      const cb = el('input', { type: 'checkbox', title: tr('ses.simTimeTip') });
      const input = el('input', { type: 'datetime-local', value: s.simTime || '', title: tr('ses.simTimeTip'), style: 'width:180px;flex:none' });
      const save = async () => {
        input.disabled = !cb.checked;
        if (!cb.checked) {
          try { await api('PUT', `/api/sessions/${s.id}`, { simTime: null }); } catch (e) { err(e); }
          return;
        }
        // checked with no value yet: keep the box checked and the input
        // editable, so the operator can type the time; it saves on fill
        if (!input.value) return toast(tr('ses.simTimeEmpty'));
        try { await api('PUT', `/api/sessions/${s.id}`, { simTime: input.value }); } catch (e) { err(e); }
      };
      cb.addEventListener('change', save);
      input.addEventListener('change', save);
      if (s.simTime) { cb.checked = true; } else { input.disabled = true; }
      return el('span', { style: 'display:inline-flex;align-items:center;gap:6px' }, cb, input);
    })(), 'width:260px'),
    el('span', { id: 'statusWrap', style: 'display:inline-flex;align-items:center;gap:6px' }, statusDot(s.status), el('span', { style: 'font-size:12px' }, tOr(`status.${s.status}`, s.status))),
    el('button', { class: 'hbtn', onclick: () => downloadExport('') }, tr('ses.exportJson')),
    el('button', { class: 'hbtn', onclick: () => downloadExport('.md') }, tr('ses.exportMd')),
    s.shoes ? el('button', { class: 'hbtn', title: tr('ses.exportDpoTip'), onclick: downloadDpoExport }, tr('ses.exportDpo')) : null,
    el('button', { class: 'hbtn', onclick: importIntoSession }, tr('ses.import')),
    s.status !== 'idle' ? el('button', { class: 'hbtn danger', onclick: () => api('POST', `/api/sessions/${s.id}/stop`).catch(err) }, tr('ses.stop')) : null,
    s.rollbackCount > 0 ? el('button', { class: 'hbtn', title: tr('ses.restoreTip'), onclick: restoreLastRollback }, tr('ses.restore')) : null,
    el('button', { class: 'hbtn danger', onclick: deleteSession }, tr('ses.delete')),
  );
}

// status changes must be visible immediately (the stop button appears on running),
// without re-rendering the transcript DOM, which may hold un-flushed streaming deltas
function refreshSessionHeader() {
  const old = document.getElementById('sesHeader');
  if (old && S.session && S.view === 'sessions') old.replaceWith(sessionHeader(S.session));
}

function sessionView() {
  if (!S.session) {
    return el('div', { class: 'view placeholder' },
      el('h2', null, tr('ses.none.title')),
      el('p', null, tr('ses.none.body')));
  }
  const s = S.session;
  const idle = s.status === 'idle';

  const header = sessionHeader(s);

  const transcript = el('div', { id: 'transcript' });
  for (let i = 0; i < s.transcript.length; i++) {
    const m = s.transcript[i];
    if (m.bad && m.role === 'assistant') {
      // a marked-bad turn renders as ONE collapsed strip covering the whole
      // unit (assistant + its tool results); the loop skips the rest of it
      const end = unitEndLocal(s.transcript, i);
      transcript.append(renderBadUnit(s, i, end, idle));
      i = end - 1;
      continue;
    }
    transcript.append(renderMessage(m, { idle }));
  }
  if (s.transcript.length === 0) {
    transcript.append(el('div', { style: 'color:var(--dim);padding:10px 2px' }, tr('ses.empty')));
  }

  const ta = el('textarea', { id: 'composerTa', placeholder: tr('composer.ph') });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendComposer();
    }
  });

  const composer = el('div', { id: 'composer' },
    ta,
    el('div', { class: 'row' },
      el('button', { class: 'hbtn primary', onclick: sendComposer }, tr('composer.send')),
      // continue: re-run the loop on the transcript as-is (no new user message).
      // Lit when the transcript does not end with a completed assistant message:
      // after rollback + edit, or after shaping assistant turns by hand.
      (() => {
        const last = s.transcript[s.transcript.length - 1];
        const endsComplete = !last
          || (last.role === 'assistant' && !(last.blocks || []).some((b) => b.type === 'tool_use'));
        const canContinue = idle && !endsComplete;
        return el('button', {
          class: 'hbtn',
          disabled: canContinue ? null : '',
          title: canContinue
            ? tr('composer.continueTip.on')
            : endsComplete ? tr('composer.continueTip.complete')
              : tr('composer.continueTip.busy'),
          onclick: async () => {
            if (!S.sessionId) return;
            try { await api('POST', `/api/sessions/${S.sessionId}/continue`); } catch (e) { err(e); }
          },
        }, tr('composer.continue'));
      })(),
      el('button', { class: 'hbtn', onclick: () => openMessageEditor(s, s.transcript.length, null) }, tr('composer.insert')),
      el('span', { class: 'hint' }, idle ? '' : tr('composer.busyHint')),
    ),
  );

  const bottom = s.shoes ? shoesConstructor(s) : composer;
  return el('div', { style: 'display:flex;flex-direction:column;height:100%' }, header, transcript, bottom);
}

// ---------------------------------------------------------------- shoes: turn constructor
// The human is the LLM: this is where they write their turn — reasoning, text
// and real tool calls. One submit = one assistant message; its tool_use blocks
// execute through the same server path as the agent loop. LLM 接续 prefills
// the constructor with exactly one completion; execution still waits for the
// submit click.
function shoesConstructor(s) {
  const idle = s.status === 'idle';
  if (!S.turnDraft || S.turnDraft.forSession !== s.id) {
    S.turnDraft = { forSession: s.id, blocks: [], origin: 'human' };
  }
  const td = S.turnDraft;

  const be = blockEditorList(td.blocks);

  // read-only stream of the running LLM draft; flips into the editor on ready
  const live = el('pre', { id: 'shoesDraftLive', class: 'pre draft-live' });
  if (S.shoesDraftStream) live.textContent = S.shoesDraftStream.text;
  else live.hidden = true;

  const drafting = S.shoesDraftStream != null;
  const canAct = idle && !drafting;
  const box = el('div', { id: 'shoesTurn' },
    // head: what this panel is, who wrote the draft, the two actions — the
    // primary action sits last (far right)
    el('div', { class: 'row head' },
      el('strong', { class: 'title' }, tr('shoes.turnTitle')),
      el('span', { class: 'origin-tag', title: tr('shoes.originTip') }, tr(td.origin === 'llm' ? 'shoes.origin.llm' : 'shoes.origin.human')),
      drafting ? el('span', { class: 'hint' }, tr('shoes.drafting')) : null,
      el('span', { class: 'spacer' }),
      el('button', {
        class: 'hbtn',
        disabled: canAct ? null : '',
        title: tr('shoes.llmContinueTip'),
        onclick: () => requestShoesDraft(),
      }, tr('shoes.llmContinue')),
      // the critics draft: only meaningful while the transcript ends in
      // rejected turns — the trailing bads and their reasons go to the
      // teacher model, which redrafts the turn that should land instead
      el('button', {
        class: 'hbtn',
        disabled: canAct ? null : '',
        hidden: hasTrailingBadRun(s) ? null : '',
        title: tr('shoes.criticsDraftTip'),
        onclick: () => requestShoesDraft(true),
      }, tr('shoes.criticsDraft')),
      // the rejected-candidate exit: land this turn as bad (reason required)
      // instead of submitting it live — kept as DPO evidence, tools inert
      el('button', {
        class: 'hbtn',
        disabled: canAct ? null : '',
        title: tr('shoes.submitBadTip'),
        onclick: () => submitShoesTurnAsBad(be),
      }, tr('shoes.submitBad')),
      el('button', {
        class: 'hbtn primary',
        disabled: canAct ? null : '',
        title: tr('shoes.turnHint'),
        onclick: () => submitShoesTurn(be),
      }, tr('shoes.submit')),
    ),
    // the semantics of a submission, stated once on its own dim line
    el('div', { class: 'hint turn-hint' }, tr('shoes.turnHint')),
    toolCatalogPanel({ onInsert: (t) => be.insertToolUse(t), state: catUI(s) }),
    be.root,
    el('div', { class: 'add-blk' },
      ['reasoning', 'text', 'tool_use'].map((tp) => el('button', {
        class: 'hbtn', onclick: () => be.addBlock(tp),
        disabled: drafting ? '' : null,
      }, `+ ${tp}`)),
      // file editor entry: hand-edit a file in a GUI, emit the equivalent
      // edit_file / write_file calls as tool_use blocks (§4.6)
      el('button', {
        class: 'hbtn',
        disabled: canAct ? null : '',
        title: tr('shoes.feTip'),
        onclick: openFileEditor,
      }, tr('shoes.fileEditor'))),
    live,
  );
  return box;
}

async function submitShoesTurn(be) {
  const s = S.session;
  if (!s?.shoes || s.status !== 'idle' || S.shoesDraftStream) return;
  // rule-side pre-check mirroring the server's validation — the server stays
  // the authority; this just spares a round trip for the common typo
  const blocks = be.collect().filter((b) => b.type !== 'tool_result');
  // catalog for schema checks; an unreachable catalog only costs the
  // precheck — the server still validates structurally
  let entries = [];
  try { entries = catalogEntries(await fetchTools()); } catch { /* keep empty */ }
  for (const b of blocks) {
    if (b.type === 'tool_use') {
      const name = String(b.name || '').trim();
      if (!name) return toast(tr('toast.toolNameRequired'));
      if (typeof b.args === 'string') return toast(tr('toast.argsJson', { name }));
      const t = entries.find((x) => x.name === name);
      if (t) {
        const bad = AF.firstBlocking(AF.validate(t.parameters, b.args));
        if (bad) return toast(tr('toast.argsInvalid', { name, msg: issueText(bad) }));
      }
    }
  }
  const filled = blocks.filter((b) => (b.type === 'reasoning' || b.type === 'text') ? b.text.trim() !== '' : true);
  if (!filled.length) return toast(tr('toast.turnEmpty'));
  try {
    await api('POST', `/api/sessions/${s.id}/shoes-turn`, { blocks: filled, origin: S.turnDraft.origin });
    S.turnDraft = { forSession: s.id, blocks: [], origin: 'human' };
    S.catUI = null; // a new turn starts with the catalog closed: the view belongs to the result
    renderMain();
    scrollToBottom();
  } catch (e) { err(e); }
}

async function requestShoesDraft(critics = false) {
  const s = S.session;
  if (!s?.shoes || s.status !== 'idle' || S.shoesDraftStream) return;
  // "drafting" is marked BEFORE the request leaves. The draft's WS events can
  // arrive (and finish) before this function's await resumes; a stream object
  // assigned afterwards would never be cleared again and the constructor
  // would stay disabled for good.
  S.shoesDraftStream = { kind: 'reasoning', text: '' };
  S.catUI = null; // the incoming draft is what the constructor now shows
  renderMain(); // open the live area; deltas append into it directly
  scrollToBottom();
  try {
    // literal true only: a bare `onclick: requestShoesDraft` would hand the
    // click event in as `critics`, and a truthy object switched every plain
    // continue onto the critics path (which needs a trailing bad run)
    await api('POST', `/api/sessions/${s.id}/shoes-draft`, { critics: critics === true });
    // nothing to undo on success: 'shoes-draft.ready' has already cleared
    // the stream (or clears it when the draft finishes)
  } catch (e) {
    // a failed request: only a stream still open on the same session is this
    // one's to clear — 'ready' may have closed it already (the prefill must
    // stay), and another session may have been selected meanwhile
    if (S.session?.id === s.id && S.shoesDraftStream) {
      S.shoesDraftStream = null;
      renderMain();
    }
    err(e);
  }
}

// ---------------------------------------------------------------- shoes: file editor
// Edit a file in a GUI instead of by command: on finish, the equivalent
// edit_file / write_file calls are generated into the turn constructor as
// editable tool_use blocks. Nothing is written to disk until the turn is
// submitted and the blocks execute through the one real path. CodeMirror 5
// (classic scripts) and jsdiff (ESM) are mounted from node_modules under
// /vendor/cm and /vendor/jsdiff.
let jsdiffPromise = null;
const getJsDiff = () => {
  if (!jsdiffPromise) jsdiffPromise = import('/vendor/jsdiff/index.js').catch(() => null);
  return jsdiffPromise;
};

const FE_MODE_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'javascript', tsx: 'javascript',
  json: 'application/json',
  md: 'markdown', markdown: 'markdown',
  html: 'htmlmixed', htm: 'htmlmixed', vue: 'htmlmixed',
  css: 'css',
  py: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  yml: 'yaml', yaml: 'yaml',
  xml: 'xml', svg: 'xml',
};
const feModeFor = (p) => FE_MODE_BY_EXT[String(p).split('.').pop().toLowerCase()] ?? null;

function openFileEditor() {
  const s = S.session;
  if (!s?.shoes || s.status !== 'idle' || S.shoesDraftStream) return;
  const modal = $('#modal');
  const pathIn = el('input', {
    type: 'text', placeholder: 'src/app.js',
    style: 'width:100%;font-family:var(--mono);font-size:12px;padding:5px 7px',
  });
  const open = async () => {
    const p = pathIn.value.trim();
    if (!p) return toast(tr('shoes.fePathRequired'));
    openBtn.disabled = true;
    try {
      // opening an existing file records a real read_file turn first — the
      // journal must show the read before the edits that build on it — then
      // the editor opens on exactly what that read returned. A missing file
      // is a normal answer (200, exists:false): the next step is offering to
      // create it, and modeling that branch as a 404 made the browser log a
      // console error on the main flow
      const r = await api('POST', `/api/sessions/${s.id}/file-open`, { path: p });
      if (r.exists === false) feConfirmCreate(s.id, p);
      else feEditorStep(s.id, p, String(r.content ?? ''), false);
    } catch (e) { err(e); } finally { openBtn.disabled = false; }
  };
  pathIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') open(); });
  modalDirty = () => pathIn.value.trim() !== '';
  const openBtn = el('button', { class: 'hbtn primary', onclick: open }, tr('shoes.feOpen'));
  modal.replaceChildren(
    el('h3', null, tr('shoes.feTitle')),
    el('label', { style: 'display:block;margin:2px 0 6px' }, tr('shoes.fePathLabel')),
    pathIn,
    el('div', { class: 'hint', style: 'margin-top:6px' }, tr('shoes.fePathHint')),
    el('div', { class: 'foot' },
      el('span', { class: 'spacer' }),
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
      openBtn,
    ),
  );
  $('#modalBack').hidden = false;
  pathIn.focus();
}

function feConfirmCreate(sessionId, p) {
  const modal = $('#modal');
  modalDirty = null;
  modal.replaceChildren(
    el('h3', null, tr('shoes.feTitle')),
    el('p', null, tr('shoes.feNewFile', { path: p })),
    el('div', { class: 'foot' },
      el('span', { class: 'spacer' }),
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
      el('button', { class: 'hbtn primary', onclick: () => feEditorStep(sessionId, p, '', true) }, tr('shoes.feCreate')),
    ),
  );
}

function feEditorStep(sessionId, p, content, isNew) {
  if (!window.CodeMirror) return toast(tr('shoes.feLibFail'));
  const modal = $('#modal');
  const host = el('div', { class: 'fe-host' });
  modal.className = 'modal-fe';
  modal.replaceChildren(
    el('h3', null,
      el('span', null, tr(isNew ? 'shoes.feNewTitle' : 'shoes.feEditTitle')),
      el('code', { class: 'fe-path-tag' }, p),
      isNew ? el('span', { class: 'fe-badge' }, tr('shoes.feNewBadge')) : null,
    ),
    host,
    el('div', { class: 'foot' },
      el('span', { class: 'hint' }, tr('shoes.feFootHint')),
      el('span', { class: 'spacer' }),
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
      el('button', { class: 'hbtn primary', onclick: generate }, tr('shoes.feGenerate')),
    ),
  );
  $('#modalBack').hidden = false;
  // CodeMirror must be built after the modal is visible, or it measures zero
  const cm = CodeMirror(host, {
    value: content,
    mode: feModeFor(p),
    lineNumbers: true,
    indentUnit: 2,
  });
  requestAnimationFrame(() => cm.refresh());
  cm.focus();
  const original = content;
  modalDirty = () => cm.getValue() !== original;

  async function generate() {
    const cur = cm.getValue();
    if (isNew) {
      // a new file is one write_file, empty content included — creating an
      // empty file is a legitimate operation
      if (insertFeBlocks(sessionId, [{ name: 'write_file', args: { path: p, content: cur } }])) {
        toast(tr('shoes.feGeneratedWriteNew'));
      }
      return;
    }
    if (cur === original) return toast(tr('shoes.feNoChanges'));
    const lib = await getJsDiff();
    if (!lib) return toast(tr('shoes.feDiffFail'));
    const plan = FileDiff.computeEdits(original, cur, lib.diffLines);
    if (plan.kind === 'none') return toast(tr('shoes.feNoChanges'));
    if (plan.kind === 'write') {
      // rare fallback: the edits could not be split into unique replacements
      if (insertFeBlocks(sessionId, [{ name: 'write_file', args: { path: p, content: plan.content } }])) {
        toast(tr('shoes.feGeneratedWrite'));
      }
      return;
    }
    if (insertFeBlocks(sessionId, plan.edits.map((e) => ({
      name: 'edit_file',
      args: { path: p, old_text: e.old_text, new_text: e.new_text },
    })))) {
      toast(tr('shoes.feGenerated', { n: plan.edits.length }));
    }
  }
}

// the generated blocks land in the constructor's live draft — the draft is
// the state, so a mid-edit rebuild of the view never matters — and the
// constructor re-renders from it
function insertFeBlocks(sessionId, calls) {
  const s = S.session;
  if (!s || s.id !== sessionId || !S.turnDraft || S.turnDraft.forSession !== sessionId) {
    closeModal(true);
    toast(tr('shoes.feTargetGone'));
    return false;
  }
  for (const c of calls) {
    S.turnDraft.blocks.push({
      type: 'tool_use',
      callId: `call_${Math.random().toString(36).slice(2, 8)}`,
      name: c.name,
      args: c.args,
    });
  }
  closeModal(true);
  renderMain();
  scrollToBottom();
  return true;
}

async function sendComposer() {
  const ta = $('#composerTa');
  const text = ta.value.trim();
  if (!text || !S.sessionId) return;
  ta.value = '';
  try {
    await api('POST', `/api/sessions/${S.sessionId}/message`, { text });
  } catch (e) { err(e); }
}

async function deleteSession() {
  if (!S.sessionId || !confirm(tr('confirm.deleteSession'))) return;
  try {
    await api('DELETE', `/api/sessions/${S.sessionId}`);
    S.sessionId = null; S.session = null;
    renderMain(); renderSessionList();
  } catch (e) { err(e); }
}

function downloadExport(suffix) {
  if (!S.sessionId) return;
  const a = document.createElement('a');
  a.href = `/api/sessions/${S.sessionId}/export${suffix}`;
  a.click();
}

function importIntoSession() {
  if (!S.sessionId) return;
  if (S.session?.status !== 'idle') return toast(tr('toast.stopBeforeImport'));
  const inp = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
  inp.onchange = () => {
    const f = inp.files?.[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = async () => {
      try {
        const doc = JSON.parse(String(r.result));
        const transcript = Array.isArray(doc) ? doc : doc.transcript;
        await api('PUT', `/api/sessions/${S.sessionId}/import`, Array.isArray(doc) ? doc : { transcript });
      } catch (e) { err(e); }
    };
    r.readAsText(f);
  };
  document.body.append(inp);
  inp.click();
  inp.remove();
}

// ---------------------------------------------------------------- message & block rendering
function renderMessage(m, opts = {}) {
  const idle = opts.idle !== false;
  const canEdit = idle && !m.streaming;
  const art = el('article', { class: `msg ${m.role}`, dataset: { mid: m.id }, tabindex: '0' });

  const head = el('div', { class: 'msg-head' },
    el('span', { class: 'role' }, tOr(`role.${m.role}`, m.role)),
    m.origin ? el('span', { class: 'origin-tag' }, tr(m.origin === 'llm' ? 'shoes.origin.llm' : 'shoes.origin.human')) : null,
    m.fromSession ? el('span', null, tr('msg.from', { name: m.fromSession.name, id: m.fromSession.id })) : null,
    m.streaming ? el('span', null, tr('msg.streaming')) : null,
    m.updatedAt ? el('span', null, tr('msg.edited')) : null,
    el('span', { class: 'acts' },
      canEdit ? el('button', { title: tr('act.editTip'), onclick: () => editMessage(m) }, tr('act.edit')) : null,
      canEdit ? el('button', { title: tr('act.beforeTip'), onclick: () => openMessageEditor(S.session, idxOf(m), null) }, tr('act.before')) : null,
      canEdit ? el('button', { title: tr('act.afterTip'), onclick: () => openMessageEditor(S.session, idxOf(m) + 1, null) }, tr('act.after')) : null,
      canEdit ? el('button', { title: tr('act.upTip'), onclick: () => moveMessage(m, -1) }, tr('act.up')) : null,
      canEdit ? el('button', { title: tr('act.downTip'), onclick: () => moveMessage(m, 1) }, tr('act.down')) : null,
      canEdit ? el('button', { title: tr('act.rollbackTip'), onclick: () => rollbackMessage(m) }, tr('act.rollback')) : null,
      canEdit && S.session?.shoes && m.role === 'assistant' && !m.bad
        ? el('button', { title: tr('turn.markTip'), onclick: () => markTurnBad(m.id) }, tr('turn.mark')) : null,
      canEdit && S.session?.shoes && m.role === 'assistant' && !m.bad
        ? el('button', { title: tr('turn.addBadTip'), onclick: () => openTurnBadModal(m.id) }, tr('turn.addBad')) : null,
      canEdit ? el('button', { title: tr('act.delTip'), onclick: () => deleteMessage(m) }, tr('act.del')) : null,
    ),
  );

  const blocks = el('div', { class: 'blocks' });
  for (const b of m.blocks || []) blocks.append(renderBlock(b, { streaming: m.streaming, role: m.role }));

  art.append(head, blocks);
  return art;
}

function idxOf(m) {
  return S.session.transcript.findIndex((x) => x.id === m.id);
}

// ---------------------------------------------------------------- bad turns
// A marked-bad turn (unit: the assistant message + its tool results) renders
// as one collapsed strip — dead-end evidence, inspected on demand. The
// reason is always visible; the blocks sit behind the expand toggle.
function renderBadUnit(s, i, end, idle) {
  const asst = s.transcript[i];
  const blocks = el('div', { class: 'blocks' });
  blocks.hidden = true;
  for (const m of s.transcript.slice(i, end)) {
    for (const b of m.blocks || []) blocks.append(renderBlock(b, { role: m.role }));
  }
  const toggleBtn = el('button', {
    onclick: () => {
      blocks.hidden = !blocks.hidden;
      toggleBtn.textContent = tr(blocks.hidden ? 'turn.expand' : 'turn.collapse');
    },
  }, tr('turn.expand'));
  return el('article', { class: 'msg assistant bad-strip', dataset: { mid: asst.id } },
    el('div', { class: 'msg-head' },
      el('span', { class: 'role' }, tr('role.assistant')),
      el('span', { class: 'bad-badge' }, tr('turn.bad')),
      asst.origin ? el('span', { class: 'origin-tag' }, tr(asst.origin === 'llm' ? 'shoes.origin.llm' : 'shoes.origin.human')) : null,
      el('span', { class: 'bad-reason' }, tr('turn.reasonLabel', { reason: asst.badReason ?? '' })),
      el('span', { class: 'acts' },
        toggleBtn,
        idle ? el('button', { title: tr('turn.addBadTip'), onclick: () => openTurnBadModal(asst.id) }, tr('turn.addBad')) : null,
        idle ? el('button', { title: tr('turn.editReasonTip'), onclick: () => openBadReasonEdit(asst) }, tr('turn.editReason')) : null,
        idle ? el('button', { title: tr('turn.unmarkTip'), onclick: () => unmarkTurnBad(asst.id) }, tr('turn.unmark')) : null,
        idle ? el('button', { class: 'danger', title: tr('turn.delTip'), onclick: () => deleteTurnUnit(asst.id) }, tr('turn.del')) : null,
      ),
    ),
    blocks,
  );
}

// mirrors the server's turnUnitEnd: the unit is the assistant message plus
// the tool-result message immediately after it (only when it carries tool_use)
function unitEndLocal(transcript, i) {
  const m = transcript[i];
  const next = transcript[i + 1];
  if (next?.role === 'tool' && (m.blocks || []).some((b) => b.type === 'tool_use')) return i + 2;
  return i + 1;
}

// does the transcript end inside a rejected run? (a bad assistant, or the
// tool results of one) — the only state in which the critics-draft button
// means anything
function hasTrailingBadRun(s) {
  const t = s.transcript;
  const n = t.length;
  if (!n) return false;
  const last = t[n - 1];
  if (last.role === 'assistant') return !!last.bad;
  if (last.role === 'tool') {
    const prev = t[n - 2];
    return !!prev && prev.role === 'assistant' && !!prev.bad;
  }
  return false;
}

// The shoes teacher model: which model runs "LLM 起草（含批评）" when the
// transcript's tail holds rejected turns. A per-session field, null = follow
// the persona's own model. The picker itself is the shared modelFieldGroup —
// one provider+model control for the persona editor and this modal (DRY).
function openTeacherModal(s) {
  const modal = $('#modal');
  modal.className = '';
  modal.replaceChildren();
  const f = (label, input) => el('div', null, el('label', { class: 'f' }, label), input);
  // prefill with the persona's own values so "跟随人设" shows something concrete
  const persona = S.state.personas.find((p) => p.id === s.personaId);
  const d = s.teacher
    || { provider: persona?.provider || 'tinfoil', model: persona?.model || '', baseUrl: persona?.baseUrl || '' };
  const mf = modelFieldGroup(d);
  const followChk = el('input', { type: 'checkbox', checked: s.teacher ? null : '' });
  const syncFields = () => mf.setEnabled(!followChk.checked);
  followChk.addEventListener('change', syncFields);
  syncFields();
  const initial = { follow: !s.teacher, provider: d.provider || '', model: d.model || '', baseUrl: d.baseUrl || '' };
  modalDirty = () => {
    if (followChk.checked !== initial.follow) return true;
    if (followChk.checked) return false;
    const t = mf.read();
    return t.provider !== initial.provider || t.model !== initial.model || t.baseUrl !== initial.baseUrl;
  };
  const btn = el('button', { class: 'hbtn primary' }, tr('ed.save'));
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const teacher = followChk.checked ? null : mf.read();
      if (teacher && !teacher.model) return toast(tr('err.teacher.invalid'));
      await api('PUT', `/api/sessions/${s.id}`, { teacher });
      closeModal(true);
    } catch (e) {
      err(e);
    } finally {
      btn.disabled = false;
    }
  });
  modal.append(el('div', null,
    el('h3', null, tr('shoes.teacherTitle')),
    el('label', { class: 'f', style: 'display:flex;gap:8px;align-items:center' },
      followChk, el('span', null, tr('shoes.teacherFollowChk'))),
    el('div', { class: 'hint', style: 'margin:4px 0 10px' }, tr('shoes.teacherHint')),
    f(tr('pe.provider'), mf.provSel),
    f(el('span', null, tr('pe.model'), helpTip(tr('pe.closedHelp'))), el('span', null, mf.modelIn, mf.modelList)),
    f(tr('pe.baseUrl'), mf.baseUrlIn),
    el('div', { class: 'foot' },
      el('span', { class: 'spacer' }),
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
      btn,
    ),
  ));
  $('#modalBack').hidden = false;
}

function markTurnBad(mid) {
  const s = S.session;
  if (!s?.shoes || s.status !== 'idle') return;
  openReasonModal(tr('turn.markTitle'), async (reason) => {
    await api('POST', `/api/sessions/${s.id}/turns/${mid}/bad`, { reason });
  });
}

function openBadReasonEdit(m) {
  openReasonModal(tr('turn.editReasonTitle'), async (reason) => {
    await api('PUT', `/api/sessions/${S.session.id}/turns/${m.id}/bad`, { reason });
  }, m.badReason ?? '');
}

async function unmarkTurnBad(mid) {
  try { await api('DELETE', `/api/sessions/${S.session.id}/turns/${mid}/bad`); } catch (e) { err(e); }
}

async function deleteTurnUnit(mid) {
  if (!confirm(tr('turn.confirmDelete'))) return;
  try { await api('DELETE', `/api/sessions/${S.session.id}/turns/${mid}`); } catch (e) { err(e); }
}

// the shared reason dialog (mark / edit reason / submit-as-bad): a required
// free-text reason. The callback performs the API call; errors surface via
// err() and leave the modal open for correction.
function openReasonModal(title, onSubmit, initial = '') {
  const modal = $('#modal');
  modal.replaceChildren();
  const ta = el('textarea', { rows: 3, style: 'width:100%', placeholder: tr('turn.reasonPh') }, esc(initial));
  const btn = el('button', { class: 'hbtn primary' }, tr('turn.save'));
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    const reason = ta.value.trim();
    if (!reason) return toast(tr('toast.turnReasonRequired'));
    btn.disabled = true;
    try {
      await onSubmit(reason);
      closeModal(true);
    } catch (e) {
      err(e);
    } finally {
      btn.disabled = false;
    }
  });
  modal.append(el('div', null,
    el('h3', null, title),
    el('label', { class: 'f' }, tr('turn.reasonLabel2')),
    ta,
    el('div', { class: 'foot' },
      el('span', { class: 'spacer' }),
      btn,
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
    ),
  ));
  watchModalDirty(modal);
  $('#modalBack').hidden = false;
}

// hand-author a bad turn at an earlier position: the shared block editor
// plus a required reason. It lands before the slot's live good turn, as a
// dead leaf — its tool_use blocks never execute.
function openTurnBadModal(beforeMid) {
  const s = S.session;
  if (!s?.shoes) return;
  if (s.status !== 'idle') return toast(tr('toast.stopBeforeEdit'));
  const modal = $('#modal');
  modal.replaceChildren();
  const draftBlocks = [{ type: 'text', text: '' }];
  const be = blockEditorList(draftBlocks);
  const ta = el('textarea', { rows: 2, style: 'width:100%', placeholder: tr('turn.reasonPh') });
  const btn = el('button', { class: 'hbtn primary' }, tr('turn.saveBad'));
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const blocks = be.collect()
        .filter((b) => b.type !== 'tool_result')
        .filter((b) => (b.type === 'reasoning' || b.type === 'text') ? b.text.trim() !== '' : true);
      if (!blocks.length) return toast(tr('toast.turnEmpty'));
      if (!blocks.some((b) => b.type === 'text' || b.type === 'tool_use')) return toast(tr('err.shoes.reasoningOnly'));
      const reason = ta.value.trim();
      if (!reason) return toast(tr('toast.turnReasonRequired'));
      await api('POST', `/api/sessions/${s.id}/turn-bad`, { before: beforeMid, blocks, reason });
      closeModal(true);
    } catch (e) {
      err(e);
    } finally {
      btn.disabled = false;
    }
  });
  modal.append(el('div', null,
    el('h3', null, tr('turn.appendTitle')),
    el('div', { class: 'hint' }, tr('turn.appendHint')),
    el('label', { class: 'f' }, tr('ed.blocks')),
    be.root,
    el('div', { class: 'add-blk' },
      ['reasoning', 'text', 'tool_use'].map((tp) => el('button', { class: 'hbtn', onclick: () => be.addBlock(tp) }, `+ ${tp}`))),
    el('label', { class: 'f' }, tr('turn.reasonLabel2')),
    ta,
    el('div', { class: 'foot' },
      el('span', { class: 'spacer' }),
      btn,
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
    ),
  ));
  watchModalDirty(modal);
  $('#modalBack').hidden = false;
}

// the constructor's "submit as bad": the candidate was tried and rejected —
// land it as a bad turn with its reason in one step, directly at the front
function submitShoesTurnAsBad(be) {
  const s = S.session;
  if (!s?.shoes || s.status !== 'idle' || S.shoesDraftStream) return;
  const blocks = be.collect()
    .filter((b) => b.type !== 'tool_result')
    .filter((b) => (b.type === 'reasoning' || b.type === 'text') ? b.text.trim() !== '' : true);
  if (!blocks.length) return toast(tr('toast.turnEmpty'));
  if (!blocks.some((b) => b.type === 'text' || b.type === 'tool_use')) return toast(tr('err.shoes.reasoningOnly'));
  openReasonModal(tr('turn.markTitle'), async (reason) => {
    await api('POST', `/api/sessions/${s.id}/turn-bad`, { before: null, blocks, reason });
    S.turnDraft = { forSession: s.id, blocks: [], origin: 'human' };
    S.catUI = null;
    // turn-bad never changes status, so no follow-up WS event is guaranteed to
    // re-render after this reset — do it here or the editor keeps stale blocks
    renderMain();
    scrollToBottom();
  });
}

function downloadDpoExport() {
  if (!S.sessionId) return;
  const a = document.createElement('a');
  a.href = `/api/sessions/${S.sessionId}/export-dpo`;
  a.click();
}

function renderBlock(b, opts = {}) {
  if (b.type === 'reasoning') {
    const blk = el('div', { class: 'blk reasoning collapsed', dataset: { kind: 'reasoning', bid: b.id } },
      el('div', {
        class: 'rlbl', onclick: (e) => { e.target.closest('.blk').classList.toggle('collapsed'); },
      }, tr('blk.thinking')),
      el('div', { class: 'pre' }, esc(b.text)),
    );
    if (opts.streaming) blk.classList.remove('collapsed');
    return blk;
  }
  if (b.type === 'text') {
    const box = el('div', { class: 'blk text', dataset: { kind: 'text', bid: b.id } });
    if (opts.role === 'assistant') {
      // assistant answers render as markdown; model output is untrusted, so the
      // html passes DOMPurify before insertion. Falls back to plain text when
      // the vendored libs failed to load.
      const html = (window.marked && window.DOMPurify)
        ? DOMPurify.sanitize(marked.parse(String(b.text ?? '')), { USE_PROFILES: { html: true } })
        : null;
      if (html != null) {
        const md = el('div', { class: 'md' });
        md.innerHTML = html;
        box.append(md);
      } else box.append(el('div', { class: 'pre' }, esc(b.text)));
    } else {
      box.append(el('div', { class: 'pre' }, esc(b.text)));
    }
    return box;
  }
  if (b.type === 'tool_use') {
    // args object → indented, highlighted JSON; anything else (a raw string
    // from a hand edit) stays exactly as stored
    const argsPre = el('div', { class: 'pre' });
    if (b.args !== null && typeof b.args === 'object') fillJson(argsPre, JSON.stringify(b.args, null, 2));
    else argsPre.textContent = pretty(b.args);
    return el('div', { class: 'blk tooluse', dataset: { kind: 'tooluse', bid: b.id } },
      el('div', {
        class: 'tr-head',
        onclick: (e) => { e.currentTarget.closest('.blk').classList.toggle('collapsed'); },
      },
      el('span', null, tr('blk.toolCall', { name: b.name })),
      el('span', { class: 'st ok' }, b.callId)),
      argsPre);
  }
  // tool_result — display-time pretty-print (see toolResultPre)
  const fmt = toolResultPre(b.text);
  const blk = el('div', {
    class: `blk toolresult ${b.ok ? '' : 'err'}${fmt.length > 900 ? ' collapsed' : ''}`,
    dataset: { kind: 'toolresult', bid: b.id },
  },
  el('div', {
    class: 'tr-head',
    onclick: (e) => { e.currentTarget.closest('.blk').classList.toggle('collapsed'); },
  },
  el('span', null, tr('blk.toolResult')),
  el('span', { class: `st ${b.ok ? 'ok' : 'no'}` }, b.ok ? tr('blk.ok') : tr('blk.error')),
  el('span', null, b.toolUseId)),
  fmt.node);
  return blk;
}

const pretty = (v) => {
  try { return typeof v === 'string' ? v : JSON.stringify(v, null, 2); } catch { return String(v); }
};

// ---------------------------------------------------------------- result display
// Tool results are often one long JSON line. JsonFmt (lib/jsonfmt.js — a
// pure rule, tested under node) decides what is JSON and re-indents it;
// highlight.js (vendored at /vendor/highlight.min.js, like marked and
// DOMPurify) colors the tokens. Its HTML is escaped by the library and still
// passes DOMPurify — the same gate as the markdown path — because tool
// output is untrusted; without the vendored libs the text is shown plain.
// The stored block text is never modified.
const JF = window.JsonFmt;

// JSON text → sanitized highlighted HTML, or null when it stays plain
const jsonHtml = (text) => {
  try {
    if (!window.hljs || !window.DOMPurify || text.length > JF.COLOR_MAX) return null;
    return DOMPurify.sanitize(
      hljs.highlight(text, { language: 'json', ignoreIllegals: true }).value,
      { USE_PROFILES: { html: true } });
  } catch { return null; }
};

// fill a .pre element with JSON text: highlighted when possible, plain
// otherwise. Only sanitized highlight.js output or text nodes go in.
function fillJson(box, text) {
  const html = jsonHtml(text);
  if (html != null) box.insertAdjacentHTML('beforeend', html);
  else box.append(document.createTextNode(text));
  return box;
}

// one tool_result text → { node: the .pre element, length: displayed size }
function toolResultPre(raw) {
  const f = JF.format(raw);
  const box = el('div', { class: 'pre' });
  if (!f.json) { box.textContent = f.text; return { node: box, length: f.length }; }
  // the shell-style status line stays out of the JSON: dim, on its own line
  if (f.prefix) box.append(el('div', { class: 'j-pre' }, f.prefix));
  fillJson(box, f.indented);
  return { node: box, length: f.length };
}

// whole-transcript PUT helper — every edit funnels through here.
// While a write is in flight, incoming session.doc broadcasts are ignored (they may
// be pre-write snapshots); afterwards we resync from the server to settle any race.
let transcriptWrites = 0;
async function putTranscript() {
  transcriptWrites++;
  try {
    await api('PUT', `/api/sessions/${S.session.id}/transcript`, { transcript: S.session.transcript });
  } catch (e) {
    err(e);
  } finally {
    transcriptWrites--;
  }
  if (transcriptWrites === 0 && S.session) {
    try {
      S.session = await api('GET', `/api/sessions/${S.session.id}`);
      if (S.view === 'sessions') renderMain();
    } catch { /* keep local view */ }
  }
}

async function editMessage(m) {
  openMessageEditor(S.session, idxOf(m), structuredClone(m));
}

async function deleteMessage(m) {
  const i = idxOf(m);
  if (i < 0) return;
  S.session.transcript.splice(i, 1);
  await putTranscript();
}

async function moveMessage(m, dir) {
  const i = idxOf(m);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= S.session.transcript.length) return;
  const arr = S.session.transcript;
  [arr[i], arr[j]] = [arr[j], arr[i]];
  await putTranscript();
}

// roll back the conversation to a message (inclusive); the removed tail can be
// restored once from the session header
let rollbackBusy = false;
async function rollbackMessage(m) {
  if (rollbackBusy) return;
  const i = idxOf(m);
  if (i < 0) return;
  const n = S.session.transcript.length - i - 1;
  if (n <= 0) return toast(tr('toast.nothingAfter'));
  if (!confirm(tr('confirm.rollback', { n }))) return;
  rollbackBusy = true;
  try {
    await api('POST', `/api/sessions/${S.session.id}/rollback`, { messageId: m.id });
  } catch (e) {
    err(e);
  } finally {
    rollbackBusy = false;
  }
}

async function restoreLastRollback() {
  if (!S.session) return;
  try {
    const r = await api('POST', `/api/sessions/${S.session.id}/restore`);
    if (!r.restored) toast(tr('toast.nothingToRestore'));
  } catch (e) { err(e); }
}

// ---------------------------------------------------------------- tool catalog
// GET /api/tools is the single source for autocomplete, the catalog panel and
// (server-side) shoes-turn validation. Cached for the page's lifetime; the
// panel's ↻ refetches. peekTools hands the cached copy to a rebuilt panel in
// the same tick, so the list is laid out when its scroll position is put back.
let toolsCache = null;
async function fetchTools(force = false) {
  if (toolsCache && !force) return toolsCache;
  toolsCache = await api('GET', '/api/tools');
  return toolsCache;
}
const peekTools = () => toolsCache;
function catalogEntries(cat) {
  const out = (cat?.builtin || []).map((t) => ({ ...t, server: null }));
  for (const [srv, st] of Object.entries(cat?.servers || {})) {
    for (const t of st.tools || []) out.push({ ...t, server: srv, state: st.state });
  }
  return out;
}

// parameter JSON Schema rendered as a flat table: property, type, required,
// field description — the same data the provider sees, nothing maintained twice.
function schemaHint(tool) {
  const params = tool.parameters || {};
  const props = params.properties || {};
  const req = new Set(params.required || []);
  const keys = [...new Set([...Object.keys(props), ...req])];
  if (!keys.length) {
    return el('div', { class: 'sch' }, el('span', { class: 'hint' }, tr('cat.noParams')));
  }
  const tbl = el('table', { class: 'tbl sch-tbl' });
  for (const k of keys) {
    const p = props[k] || {};
    tbl.append(el('tr', null,
      el('td', null, el('code', null, k)),
      el('td', null, esc(p.type || '—')),
      el('td', null, req.has(k) ? el('span', { class: 'st-err' }, tr('cat.required')) : ''),
      el('td', null, esc(p.description || '')),
    ));
  }
  return el('div', { class: 'sch' }, el('div', { class: 'hint', style: 'margin:3px 0' }, tr('cat.params')), tbl);
}

// tool name input with rule-driven autocomplete over the catalog: substring
// match on call name, original name, description or server — no semantics,
// no ranking. Enter or click fills the sanitized call name.
function toolNameField(value, { onPick } = {}) {
  const input = el('input', {
    type: 'text', placeholder: tr('ed.ph.toolName'), value: esc(value),
    style: 'width:60%;margin-bottom:6px;font-family:var(--mono)',
    autocomplete: 'off', spellcheck: 'false',
  });
  const drop = el('div', { class: 'ac-drop' });
  const wrap = el('div', { class: 'ac' }, input, drop);
  let items = [];
  let sel = -1;

  const close = () => { drop.classList.remove('open'); drop.replaceChildren(); items = []; sel = -1; };
  const paintSel = () => [...drop.children].forEach((c, i) => c.classList.toggle('sel', i === sel));
  const openList = (entries) => {
    items = entries;
    sel = entries.length ? 0 : -1;
    drop.replaceChildren(...entries.map((t, i) => el('div', {
      class: 'ac-item' + (i === 0 ? ' sel' : ''),
      onmousedown: (e) => { e.preventDefault(); pick(t); },
    },
    el('span', { class: 'ac-name' }, t.name),
    el('span', { class: 'ac-srv' }, t.server || tr('cat.builtin')),
    el('span', { class: 'ac-desc' }, String(t.description || '').split('\n')[0].slice(0, 90)),
    )));
    drop.classList.toggle('open', entries.length > 0);
  };
  const pick = (t) => {
    input.value = t.name;
    close();
    onPick?.(t);
  };
  const query = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) return close();
    fetchTools().then((cat) => {
      openList(catalogEntries(cat).filter((t) =>
        t.name.toLowerCase().includes(q)
        || (t.originalName || '').toLowerCase().includes(q)
        || (t.description || '').toLowerCase().includes(q)
        || (t.server || '').toLowerCase().includes(q)).slice(0, 12));
    }).catch(() => { /* catalog unreachable: name stays hand-typed */ });
  };
  input.addEventListener('input', query);
  input.addEventListener('focus', query);
  input.addEventListener('keydown', (e) => {
    if (!drop.classList.contains('open')) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, items.length - 1); paintSel(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); paintSel(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (items[sel]) pick(items[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  return { wrap, input };
}

// collapsible catalog: server layer (all MCP servers + state, plus the
// builtin group) and tool layer (call name, original name, description,
// schema), with substring search across everything. Every tool carries an
// insert button — onInsert typically adds a prefilled tool_use block.
// Catalog UI state per session, created on demand and owned by S (like
// S.turnDraft): it outlives renderMain and is dropped at a turn boundary.
function catUI(s) {
  if (!S.catUI || S.catUI.forSession !== s.id) S.catUI = { forSession: s.id, open: false, q: '' };
  return S.catUI;
}

function toolCatalogPanel({ onInsert, state: ui }) {
  // the data this panel instance shows. Open/closed and the query live in
  // `ui` — S.catUI — because they must outlive this instance: a doc broadcast
  // rebuilds the whole view. A warm cache is read synchronously so the list
  // is complete when the view's kept scroll position is restored.
  let cat = peekTools();
  // results container: render() replaces its children wholesale
  const body = el('div', { class: 'cat-body', dataset: { keep: 'cat-body' } });
  // the search box is a sibling of the results, never inside them — a node
  // that replaceChildren tears out loses focus, so putting it in body made
  // every keystroke the last one that typed
  const searchIn = el('input', {
    type: 'text', class: 'cat-search', placeholder: tr('cat.search'),
    dataset: { keep: 'cat-search' },
    oninput: () => { ui.q = searchIn.value; render(); },
  });
  searchIn.value = ui.q;
  // fetch on first open; a failed fetch closes the panel again
  const load = async () => {
    if (cat) return;
    render(); // the box opens on a placeholder until the catalog arrives
    try { cat = await fetchTools(); } catch (e) { err(e); ui.open = false; }
    render();
  };
  const toggleBtn = el('button', {
    class: 'hbtn',
    onclick: async () => {
      ui.open = !ui.open;
      // load() renders only on its fetch path; a warm cache returns without
      // touching the DOM, so this render() is what actually opens the box
      if (ui.open && !cat) await load();
      render();
      if (ui.open) searchIn.focus(); // a no-op if a failed load closed the panel
    },
  }, `${tr('cat.title')} ▾`);
  const refreshBtn = el('button', {
    class: 'hbtn', title: tr('cat.refresh'),
    onclick: async () => {
      try { cat = await fetchTools(true); render(); } catch (e) { err(e); }
    },
  }, '↻');

  const toolRow = (t) => {
    const detail = el('div', { class: 'cat-detail' },
      el('div', { class: 'cat-desc' }, esc(t.description || '')),
      schemaHint(t),
    );
    return el('div', {
      class: 'cat-tool',
      onclick: (e) => {
        if (e.target.closest('button')) return;
        detail.classList.toggle('open');
      },
    },
    el('span', { class: 'cat-name' }, t.name),
    t.originalName && t.originalName !== t.name ? el('span', { class: 'cat-orig' }, `= ${t.originalName}`) : null,
    el('button', { class: 'hbtn', title: tr('cat.insertTip'), onclick: () => onInsert(t) }, tr('cat.insert')),
    detail,
    );
  };

  const group = (label, tools, state) => el('div', { class: 'cat-group' },
    el('div', { class: 'cat-group-head' },
      el('span', { class: 'cat-group-name' }, label),
      state && state !== 'connected' ? el('span', { class: 'st-err' }, `${state}${''}`) : null,
      el('span', { class: 'hint' }, tr('cat.toolsN', { n: tools.length })),
    ),
    ...tools.map(toolRow),
  );

  const render = () => {
    toggleBtn.textContent = `${tr('cat.title')} ${ui.open ? '▴' : '▾'}`;
    searchIn.classList.toggle('open', ui.open);
    body.classList.toggle('open', ui.open);
    if (!ui.open) return body.replaceChildren();
    if (!cat) return body.replaceChildren(el('div', { class: 'hint', style: 'padding:6px 2px' }, '…'));
    const q = searchIn.value.trim().toLowerCase();
    const match = (t) => !q
      || String(t.name || '').toLowerCase().includes(q)
      || String(t.originalName || '').toLowerCase().includes(q)
      || String(t.description || '').toLowerCase().includes(q);
    const groups = [];
    const builtinTools = (cat.builtin || []).filter(match);
    if (builtinTools.length) groups.push(group(tr('cat.builtin'), builtinTools));
    for (const [srv, st] of Object.entries(cat.servers || {})) {
      // a query naming the server shows its whole tool list
      const tools = (st.tools || []).filter((t) => match(t)
        || (!q || srv.toLowerCase().includes(q)));
      if (tools.length) groups.push(group(srv, tools, st.state));
    }
    // replaceChildren takes nodes, not arrays: a list must be spread (an
    // array passed whole is coerced to the string "[object ...]")
    body.replaceChildren(...(groups.length
      ? groups
      : [el('div', { class: 'hint', style: 'padding:6px 2px' }, tr('cat.noResults'))]));
  };

  render();
  // a rebuild that finds the catalog open must fill it: this instance starts
  // without data even though the query and scroll position were carried over
  if (ui.open) load();
  const panel = el('div', { class: 'cat-panel' },
    el('div', { class: 'row' }, toggleBtn, refreshBtn, el('span', { class: 'hint' }, tr('cat.hint'))),
    searchIn,
    body,
  );
  return panel;
}

  // template picker filtered by material kind (module-level so the message
  // editor's system-template row and the shared block editor both use it)
  function templateSelect(kind, onpick) {
    const list = S.state.templates.filter((t) => (t.kind || 'reasoning') === kind);
    const sel = el('select', { style: 'width:auto;font-size:11.5px' },
      el('option', { value: '' }, tr('ed.insertTpl', { kind: tr(`tplkind.${kind}`) })),
      list.map((t) => el('option', { value: t.id }, t.name)));
    sel.onchange = () => {
      const t = list.find((x) => x.id === sel.value);
      if (t) onpick(t.text);
      sel.value = '';
    };
    return sel;
  }

// ---------------------------------------------------------------- args form
// The tool_use args editor: a schema-generated form ⇄ raw JSON, with live
// field-level validation. Pure rules live in lib/argsform.js (window.ArgsForm
// — the exact file the smoke suite tests under node); everything here is DOM
// and locale. The message editor and the shoes turn constructor both get it
// through blockEditorList, so the hand-holding is not shoes-specific.
const AF = window.ArgsForm;

// one issue → one localized sentence; used by the summary lines, the block
// head chip tooltip and the submit gate toast
const issueText = (iss) => {
  const field = iss.path || 'args';
  if (iss.kind === 'required') return tr('af.vRequired', { field });
  if (iss.kind === 'enum') return tr('af.vEnum', { field, opts: (iss.opts || []).map((o) => JSON.stringify(o)).join(' | ') });
  if (iss.kind === 'extra') return tr('af.vExtra', { field });
  return tr('af.vType', { field, want: iss.want, got: iss.got });
};

function argsEditor(b, { onValidity } = {}) {
  // edit mode lives non-enumerably on the block: sync()/rebuild() keep it
  // across re-renders, while JSON.stringify / structuredClone / the API
  // never see it (nothing internal ever reaches a save or the server)
  const mode = () => {
    const d = Object.getOwnPropertyDescriptor(b, '_afMode');
    if (d) return d.value;
    const m = (typeof b.args === 'object' && b.args !== null) ? 'form' : 'json';
    Object.defineProperty(b, '_afMode', { value: m, writable: true, enumerable: false, configurable: true });
    return m;
  };
  const setMode = (m) => {
    Object.defineProperty(b, '_afMode', { value: m, writable: true, enumerable: false, configurable: true });
  };

  let tool = null;   // catalog entry for the current tool name (null = unknown)
  let jsonTa = null; // live JSON textarea (json mode / no-schema fallback)
  let jsonDeb = null;

  const bar = el('div', { class: 'af-bar' });
  const body = el('div', { class: 'af-body' });
  const sum = el('div', { class: 'af-sum' });
  const root = el('div', { class: 'af' }, bar, body, sum);

  // the live object the form mutates (form mode's source of truth)
  const argsObj = () => {
    if (typeof b.args !== 'object' || b.args === null || Array.isArray(b.args)) b.args = {};
    return b.args;
  };

  // current args as collect() sees them: the live object in form mode; in
  // JSON mode whatever the textarea parses to. An unparseable or non-object
  // text comes back as the raw string — exactly the shape the submit
  // precheck already toasts on
  const getArgs = () => {
    if (tool && mode() === 'form') return argsObj();
    const t = String((jsonTa && jsonTa.value) ?? pretty(b.args) ?? '').trim();
    if (!t) return {};
    try {
      const p = JSON.parse(t);
      return (p && typeof p === 'object' && !Array.isArray(p)) ? p : t;
    } catch { return t; }
  };

  // recompute validation → summary lines + block-head chip. Cheap enough to
  // run on every keystroke; never re-renders fields (that would eat focus)
  const refresh = () => {
    const issues = [];
    const args = getArgs();
    if (typeof args === 'string') {
      try { JSON.parse(args); } catch (e) { issues.push({ kind: 'syntax', detail: e.message, blocked: true }); }
    } else if (tool) {
      issues.push(...AF.validate(tool.parameters, args));
    }
    const blocking = issues.some((i) => i.blocked);
    const state = !tool ? 'dim' : blocking ? 'err' : issues.length ? 'warn' : 'ok';
    sum.replaceChildren();
    if (tool) {
      if (!issues.length) sum.append(el('div', { class: 'af-line ok' }, `✓ ${tr('af.ok')}`));
      for (const i of issues) {
        const line = el('div', { class: `af-line ${i.blocked ? 'err' : 'warn'}` });
        line.textContent = `${i.blocked ? '✗' : '⚠'} ${i.kind === 'syntax' ? tr('af.vSyntax', { detail: i.detail }) : issueText(i)}`;
        sum.append(line);
      }
    }
    onValidity?.(state, issues);
  };

  // ---- controls ------------------------------------------------------

  // scalar leaf control (string / number / boolean / enum). set(undefined)
  // means "not provided" — the caller decides whether that deletes a key or
  // splices an array item
  const scalarControl = (p, kind, get, set) => {
    if (kind === 'string') {
      // auto-growing textarea: one line for `command`, many for `content`
      const ta = el('textarea', { class: 'fstr', rows: '1' });
      ta.value = String(get() ?? '');
      const grow = () => { ta.rows = Math.min(14, Math.max(1, ta.value.split('\n').length)); };
      grow();
      ta.addEventListener('input', () => { set(ta.value === '' ? undefined : ta.value); grow(); refresh(); });
      return ta;
    }
    if (kind === 'number') {
      const inp = el('input', { type: 'number', step: 'any', class: 'fnum' });
      if (typeof get() === 'number') inp.value = String(get());
      inp.addEventListener('input', () => {
        const t = inp.value.trim();
        if (t === '') set(undefined);
        else { const n = Number(t); set(Number.isNaN(n) ? t : n); } // NaN is practically impossible with type=number; keeping the string lets validation flag it
        refresh();
      });
      return inp;
    }
    if (kind === 'boolean') {
      const chk = el('input', { type: 'checkbox', class: 'fbool' });
      chk.checked = get() === true;
      chk.addEventListener('change', () => { set(chk.checked); refresh(); });
      return chk;
    }
    // enum: the select maps option index back to the original (possibly
    // non-string) value
    const opts = Array.isArray(p.enum) ? p.enum : [];
    const sel = el('select', { class: 'fenum' },
      el('option', { value: '' }, tr('af.unset')),
      opts.map((o, i) => el('option', { value: String(i), selected: get() === o ? '' : null }, String(o))));
    sel.addEventListener('change', () => {
      const v = sel.value;
      set(v === '' ? undefined : opts[Number(v)]);
      refresh();
    });
    return sel;
  };

  // raw JSON editor for one field: complex schemas (oneOf/$ref/free-form),
  // or a live value the typed control cannot hold
  const jsonControl = (get, set) => {
    const ta = el('textarea', { class: 'fjson', rows: '2', placeholder: 'JSON' });
    ta.value = get() === undefined ? '' : String(pretty(get()));
    ta.addEventListener('input', () => {
      const t = ta.value.trim();
      if (t === '') { set(undefined); refresh(); return; }
      try { set(JSON.parse(t)); } catch { set(ta.value); } // unparsed text stays a string: declared types get flagged
      refresh();
    });
    return ta;
  };

  // one object level: declared fields (+ required-but-undeclared ones), then
  // the container's extra keys as reviewable, removable rows
  const renderFields = (props, required, container, prefix) => {
    const box = el('div', { class: 'af-fields' });
    const declared = new Set(Object.keys(props || {}));
    const req = new Set(required || []);
    for (const k of [...new Set([...declared, ...req])]) {
      box.append(fieldRow((props || {})[k] || {}, k, container, prefix, req.has(k)));
    }
    const extras = Object.keys(container).filter((k) => !declared.has(k) && !req.has(k));
    if (extras.length) {
      box.append(el('div', { class: 'hint af-extras' }, tr('af.extras')));
      for (const k of extras) box.append(extraRow(k, container, prefix));
    }
    return box;
  };

  const fieldRow = (p, key, container, prefix, req) => {
    const kind = AF.kindOf(p);
    const get = () => container[key];
    const set = (v) => { if (v === undefined) delete container[key]; else container[key] = v; };
    const wrap = el('div', { class: 'fgrp' });
    const ctlBox = el('div', { class: 'fcontrol' });
    const renderCtl = () => {
      ctlBox.replaceChildren();
      const v = get();
      if (kind === 'complex' || !AF.holds(kind, v)) ctlBox.append(jsonControl(get, set));
      else if (kind === 'array') ctlBox.append(arrayControl(p, key, get, set, AF.pathJoin(prefix, key), req));
      else if (kind === 'object') ctlBox.append(objectControl(p, key, get, set, AF.pathJoin(prefix, key), req));
      else ctlBox.append(scalarControl(p, kind, get, set));
    };
    renderCtl();
    wrap.append(
      el('div', { class: 'flabel' },
        el('code', null, key),
        el('span', { class: 'ftag' }, AF.typeName(p)),
        req ? el('span', { class: 'fmark', title: tr('af.required') }, '*') : null),
      ctlBox,
    );
    // el() skips null children; the native append() renders null as the text
    // "null" — so the optional description is appended separately
    if (p.description) wrap.append(el('div', { class: 'fdesc' }, String(p.description)));
    return wrap;
  };

  const arrayControl = (p, key, get, set, path, req) => {
    const holder = el('div');
    const items = (p && typeof p === 'object' && typeof p.items === 'object') ? p.items : {};
    const kind = AF.kindOf(items);
    // null starts flagged ("should be number/enum") so an added item demands
    // attention instead of silently carrying a plausible-but-wrong value
    const emptyFor = () => ({ string: '', number: null, boolean: false, enum: null, object: {}, array: [], complex: null })[kind];
    const renderArr = () => {
      const arr = get();
      const box = el('div', { class: 'farr' });
      arr.forEach((v, i) => {
        const row = el('div', { class: 'arr-item' });
        const iget = () => arr[i];
        // clearing an item removes it (same "cleared = not provided" rule as
        // scalar fields); a structural change re-renders the list
        const iset = (nv) => { if (nv === undefined) { arr.splice(i, 1); renderArr(); } else arr[i] = nv; refresh(); };
        if (kind === 'complex' || !AF.holds(kind, v)) row.append(el('div', { class: 'fcontrol', style: 'flex:1' }, jsonControl(iget, iset)));
        else if (kind === 'object') row.append(el('div', { class: 'fnested', style: 'flex:1' }, renderFields(items.properties || {}, items.required || [], v, AF.pathIdx(path, i))));
        else row.append(el('div', { class: 'fcontrol', style: 'flex:1' }, scalarControl(items, kind, iget, iset)));
        row.append(el('button', { class: 'hbtn af-x', title: tr('af.removeItem'), onclick: () => { arr.splice(i, 1); renderArr(); refresh(); } }, '✕'));
        box.append(row);
      });
      box.append(el('button', { class: 'hbtn arr-add', onclick: () => { arr.push(emptyFor()); renderArr(); refresh(); } }, tr('af.addItem')));
      holder.replaceChildren(box);
    };
    const render = () => {
      const v = get();
      if (v === undefined) {
        if (req) { set([]); return render(); } // present-but-empty satisfies required; item checks take it from there
        holder.replaceChildren(el('button', { class: 'hbtn af-enable', onclick: () => { set([]); render(); refresh(); } }, tr('af.enable', { field: key })));
        return;
      }
      renderArr();
    };
    render();
    return holder;
  };

  const objectControl = (p, key, get, set, path, req) => {
    const holder = el('div');
    const render = () => {
      const v = get();
      if (v === undefined) {
        if (req) { set({}); return render(); }
        holder.replaceChildren(el('button', { class: 'hbtn af-enable', onclick: () => { set({}); render(); refresh(); } }, tr('af.enable', { field: key })));
        return;
      }
      const grp = el('div', { class: 'fnested' }, renderFields(p.properties || {}, p.required || [], v, path));
      if (!req) grp.append(el('button', { class: 'hbtn af-x', style: 'margin-top:5px', onclick: () => { set(undefined); render(); refresh(); } }, tr('af.disable')));
      holder.replaceChildren(grp);
    };
    render();
    return holder;
  };

  const extraRow = (key, container) => {
    const row = el('div', { class: 'fgrp extra' },
      el('div', { class: 'flabel' },
        el('code', null, key),
        el('span', { class: 'ftag' }, tr('af.extraTag')),
        el('span', { style: 'flex:1' }),
        el('button', { class: 'hbtn af-x', title: tr('af.removeExtra'), onclick: () => { delete container[key]; row.remove(); refresh(); } }, '✕')));
    row.append(el('div', { class: 'fcontrol' }, jsonControl(
      () => container[key],
      (v) => { if (v === undefined) delete container[key]; else container[key] = v; },
    )));
    return row;
  };

  // ---- mode chrome ---------------------------------------------------

  const jsonArea = () => {
    const ta = el('textarea', { class: 'fargs', rows: '3', placeholder: tr('ed.ph.toolArgs') });
    ta.value = b.args === undefined ? '' : String(pretty(b.args));
    ta.addEventListener('input', () => {
      b.args = ta.value; // raw text; getArgs() parses on demand
      clearTimeout(jsonDeb);
      jsonDeb = setTimeout(refresh, 250);
    });
    return ta;
  };

  const renderBody = () => {
    body.replaceChildren();
    jsonTa = null;
    const useForm = !!tool && mode() === 'form';
    if (!useForm) {
      // the schema table stays the doc for hand-writing JSON
      if (tool) body.append(schemaHint(tool));
      jsonTa = jsonArea();
      body.append(jsonTa);
      if (!tool) body.append(el('div', { class: 'hint', style: 'margin-top:4px' }, tr('af.noSchema')));
      return;
    }
    const params = tool.parameters || {};
    const props = params.properties || {};
    const req = params.required || [];
    if (!Object.keys(props).length && !req.length) {
      body.append(el('div', { class: 'hint' }, tr('af.noParams')));
      return;
    }
    body.append(renderFields(props, req, argsObj(), ''));
  };

  const fmt = () => {
    if (!jsonTa) return;
    const t = jsonTa.value.trim();
    if (!t) return;
    try { jsonTa.value = pretty(JSON.parse(t)); b.args = jsonTa.value; refresh(); }
    catch (e) { toast(tr('af.vSyntax', { detail: e.message })); }
  };

  const switchMode = (m) => {
    if (!tool || m === mode()) return;
    if (m === 'form') {
      const cur = getArgs();
      if (typeof cur === 'string') {
        try { JSON.parse(cur); } catch (e) { return toast(tr('af.vSyntax', { detail: e.message })); }
        // parsed, but not an object (array/number/…) — the server rejects those too
        return toast(tr('toast.argsJson', { name: tool.name }));
      }
      b.args = cur;
    } else {
      b.args = getArgs(); // freeze the live object into the textarea prefill
    }
    setMode(m);
    renderBar(); renderBody(); refresh();
  };

  const renderBar = () => {
    const m = mode();
    bar.replaceChildren(
      el('button', { class: `af-seg${m === 'form' ? ' active' : ''}`, disabled: tool ? null : '', onclick: () => switchMode('form') }, tr('af.modeForm')),
      el('button', { class: `af-seg${m === 'json' ? ' active' : ''}`, disabled: tool ? null : '', onclick: () => switchMode('json') }, tr('af.modeJson')),
      el('span', { style: 'flex:1' }),
    );
    // the format button exists only in JSON mode (or with no schema); appended
    // after the rebuild — a null argument to replaceChildren renders as text
    if (m === 'json' || !tool) bar.append(el('button', { class: 'hbtn', onclick: fmt }, tr('af.fmt')));
  };

  // schema change: tool picked from the autocomplete, a hand-typed name
  // resolved, or the name cleared. A fresh pick lands in form mode with the
  // schema's defaults prefilled — that is the hand-holding moment
  const setTool = (t, picked) => {
    tool = t;
    if (picked && typeof b.args !== 'string') {
      setMode('form');
      if (typeof b.args !== 'object' || b.args === null) b.args = {};
      if (!Object.keys(b.args).length) b.args = { ...AF.defaults(tool.parameters || {}) };
    }
    renderBar(); renderBody(); refresh();
  };

  renderBar(); renderBody(); refresh();
  return { root, getArgs, setTool };
}

// ---------------------------------------------------------------- block editor
// Shared block-row editor: the message editor modal and the shoes turn
// constructor both render through it. tool_use rows get the rule-IDE
// treatment (catalog autocomplete + live schema hints); tool_result rows
// stay plain — results are execution output, hand-crafted only in the editor.
// The passed-in blocks array is mutated in place: DOM input events write back
// into the block objects, so the owner's state (e.g. S.turnDraft) stays live.
function blockEditorList(blocks, opts = {}) {
  const arr = Array.isArray(blocks) ? blocks : [];
  const root = el('div');

  const blkEditor = (b, i) => {
    const box = el('div', { class: 'blk-editor' });
    let field;
    let nameField = null; // tool_use: name autocomplete input (_collect reads it)
    let afEd = null;      // tool_use: schema args editor (_collect reads it)
    let chip = null;      // tool_use: live validity lamp shown in the block head
    if (b.type === 'reasoning' || b.type === 'text') {
      field = el('textarea', { oninput: (e) => { b.text = e.target.value; } }, esc(b.text ?? ''));
    } else if (b.type === 'tool_use') {
      // rule IDE: name autocomplete + schema-generated args form with live
      // field validation — all from the one catalog endpoint
      chip = el('span', { class: 'af-chip dim', title: '' }, '–');
      const applyTool = (t, picked) => afEd.setTool(t, picked);
      afEd = argsEditor(b, {
        onValidity: (state, issues) => {
          chip.className = `af-chip ${state}`;
          chip.textContent = state === 'ok' ? '✓' : state === 'err' ? '✗' : state === 'warn' ? '⚠' : '–';
          chip.title = issues.length
            ? issues.map((i) => (i.kind === 'syntax' ? tr('af.vSyntax', { detail: i.detail }) : issueText(i))).join('\n')
            : tr('af.ok');
        },
      });
      nameField = toolNameField(b.name ?? '', {
        // picking from the dropdown sets input.value programmatically, which
        // fires no 'input' event — sync the block and the args editor here
        onPick: (t) => { b.name = t.name; applyTool(t, true); },
      });
      const lookupTool = async (name) => {
        if (!name) return applyTool(null);
        try {
          const entries = catalogEntries(await fetchTools());
          if (nameField.input.value.trim() !== name) return; // stale lookup
          applyTool(entries.find((x) => x.name === name) || null);
        } catch { /* offline catalog: JSON by hand, name stays hand-typed */ }
      };
      nameField.input.addEventListener('input', () => {
        b.name = nameField.input.value;
        lookupTool(nameField.input.value.trim());
      });
      field = el('div', null, nameField.wrap, afEd.root);
      (async () => { const n = String(b.name ?? '').trim(); if (n) await lookupTool(n); })();
    } else {
      const idIn = el('input', {
        type: 'text', placeholder: tr('ed.ph.toolUseId'), style: 'margin-bottom:6px;width:100%',
        oninput: (e) => { b.toolUseId = e.target.value; },
      }, esc(b.toolUseId ?? ''));
      const okChk = el('input', { type: 'checkbox', checked: b.ok !== false ? '' : null, onchange: (e) => { b.ok = e.target.checked; } });
      field = el('div', null,
        idIn,
        el('textarea', { placeholder: tr('ed.ph.resultText'), oninput: (e) => { b.text = e.target.value; } }, esc(b.text ?? '')),
        el('label', { class: 'checkrow' }, okChk, tr('ed.okExit')),
      );
    }

    const head = el('div', { class: 'blk-head' },
      el('span', { class: 'tp' }, b.type),
      b.type === 'reasoning' ? templateSelect('reasoning', (txt) => { field.value = txt; b.text = txt; }) : null,
      b.type === 'tool_use' ? chip : null,
      el('span', { style: 'flex:1' }),
      el('span', { class: 'blk-acts' },
        el('button', { title: tr('ed.blkUpTip'), onclick: () => { sync(); if (i > 0) { arr.splice(i, 1); arr.splice(i - 1, 0, b); rebuild(); } } }, tr('ed.blkUp')),
        el('button', { title: tr('ed.blkDownTip'), onclick: () => { sync(); if (i < arr.length - 1) { arr.splice(i, 1); arr.splice(i + 1, 0, b); rebuild(); } } }, tr('ed.blkDown')),
        el('button', { title: tr('ed.blkRemoveTip'), onclick: () => { sync(); arr.splice(i, 1); rebuild(); } }, tr('ed.blkRemove')),
      ),
    );
    box.append(head, field);
    box._collect = () => {
      if (b.type === 'reasoning' || b.type === 'text') return { type: b.type, text: field.value };
      if (b.type === 'tool_use') {
        // args come from the args editor (form object or JSON textarea
        // parse); the edit mode rides along non-enumerably so a rebuild
        // keeps it while saves and the API never see it
        const out = { type: 'tool_use', callId: b.callId || `call_${Math.random().toString(36).slice(2, 8)}`, name: nameField.input.value, args: afEd.getArgs() };
        const d = Object.getOwnPropertyDescriptor(b, '_afMode');
        if (d) Object.defineProperty(out, '_afMode', { value: d.value, writable: true, enumerable: false, configurable: true });
        return out;
      }
      return { type: 'tool_result', toolUseId: field.querySelector('input').value, ok: field.querySelector('input[type=checkbox]').checked, text: field.querySelector('textarea').value };
    };
    return box;
  };

  const sync = () => {
    const cur = [...root.querySelectorAll('.blk-editor')].map((e) => e._collect());
    arr.splice(0, arr.length, ...cur);
  };

  const rebuild = () => {
    root.replaceChildren(...arr.map((b, i) => blkEditor(b, i)));
    opts.onDirty?.();
  };

  const collect = () => [...root.querySelectorAll('.blk-editor')].map((e) => e._collect());
  const setBlocks = (nb) => {
    arr.splice(0, arr.length, ...structuredClone(nb || []));
    rebuild();
  };
  const addBlock = (tp) => {
    sync();
    arr.push(tp === 'reasoning' ? { type: 'reasoning', text: '' }
      : tp === 'text' ? { type: 'text', text: '' }
        : tp === 'tool_use' ? { type: 'tool_use', callId: `call_${Math.random().toString(36).slice(2, 8)}`, name: '', args: {} }
          : { type: 'tool_result', toolUseId: '', ok: true, text: '' });
    rebuild();
  };
  // catalog insert: prefilled call name, args skeleton {} — required fields
  // are never auto-filled; the schema hint and validation name what's missing
  const insertToolUse = (tool) => {
    sync();
    arr.push({ type: 'tool_use', callId: `call_${Math.random().toString(36).slice(2, 8)}`, name: tool.name, args: {} });
    rebuild();
  };

  rebuild();
  return { root, collect, setBlocks, addBlock, insertToolUse, blocks: arr };
}

function openMessageEditor(session, index, existing) {
  if (session.status !== 'idle') return toast(tr('toast.stopBeforeEdit'));
  const isNew = !existing;
  const draft = existing || { id: 'm_' + Math.random().toString(36).slice(2, 10), role: 'user', blocks: [{ type: 'text', text: '' }], createdAt: Date.now() };
  const modal = $('#modal');
  modal.replaceChildren();

  const body = el('div');

  const roleSel = el('select', { style: 'width:auto' },
    ['user', 'assistant', 'system', 'developer', 'tool'].map((r) => el('option', { value: r, selected: r === draft.role ? '' : null }, r)));

  // system/developer turns get their own template material: a pick appends a
  // text block carrying the template text (edit/remove it like any block).
  const sysTemplateBox = el('span', { style: 'display:inline-flex;align-items:center;gap:6px' });
  const refreshSysTemplates = () => {
    const r = roleSel.value;
    sysTemplateBox.replaceChildren();
    if (r === 'system' || r === 'developer') {
      sysTemplateBox.append(
        el('span', { class: 'hint' }, tr('ed.sysTemplate')),
        templateSelect('system', appendTextBlock),
      );
    }
  };
  roleSel.addEventListener('change', refreshSysTemplates);

  // the shared block editor — same component the shoes turn constructor uses.
  // tool_use rows get catalog autocomplete + schema hints here too: transcript
  // editing is where crafted agent tails are authored, so it is an IDE row.
  const be = blockEditorList(draft.blocks);
  const blocksBox = be.root;

  // system/developer template picks append a text block through the shared editor
  const appendTextBlock = (txt) => {
    be.setBlocks([...be.collect(), { type: 'text', text: txt }]);
  };
  refreshSysTemplates();

  body.append(
    el('h3', null, isNew ? tr('ed.insertAt', { index }) : tr('ed.editMsg')),
    el('label', { class: 'f' }, tr('ed.role')),
    el('div', { class: 'row', style: 'align-items:center;gap:8px' }, roleSel, sysTemplateBox),
    el('label', { class: 'f' }, tr('ed.blocks')),
    blocksBox,
    el('div', { class: 'add-blk' },
      ['reasoning', 'text', 'tool_use', 'tool_result'].map((tp) => el('button', {
        class: 'hbtn',
        onclick: () => be.addBlock(tp),
      }, `+ ${tp}`))),
    el('div', { class: 'foot' },
      el('span', { class: 'spacer' }),
      (() => {
        // save is async (PUT + resync); a double click would run the body twice and
        // insert two copies of the same draft (same id) — disable while saving
        const btn = el('button', { class: 'hbtn primary' }, tr('ed.save'));
        btn.addEventListener('click', async () => {
          if (btn.disabled) return;
          btn.disabled = true;
          try {
            const blocks = be.collect()
              .filter((b) => (b.type === 'reasoning' || b.type === 'text') ? b.text.trim() !== '' : true);
            if (!blocks.length) return toast(tr('toast.noBlocks'));
            const msg = { ...draft, role: roleSel.value, blocks };
            delete msg.streaming;
            if (!isNew) msg.updatedAt = Date.now();
            const t = structuredClone(session.transcript);
            if (isNew) t.splice(Math.max(0, Math.min(index, t.length)), 0, msg);
            else {
              const i = t.findIndex((x) => x.id === draft.id);
              if (i < 0) return toast(tr('toast.messageVanished'));
              t[i] = msg;
            }
            S.session.transcript = t;
            await putTranscript();
            closeModal(true);
          } catch (e) {
            err(e);
          } finally {
            btn.disabled = false;
          }
        });
        return btn;
      })(),
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
    ),
  );

  // unsaved changes guard: Escape / cancel on a dirty draft asks before discarding
  const canon = (blocks) => JSON.stringify(blocks.map((b) => ({
    type: b.type, text: b.text, callId: b.callId, name: b.name, args: b.args, toolUseId: b.toolUseId, ok: b.ok,
  })));
  const originalSig = canon(draft.blocks) + '|' + draft.role;
  modalDirty = () => canon(be.collect()) + '|' + roleSel.value !== originalSig;

  modal.append(body);
  $('#modalBack').hidden = false;
}

let modalDirty = null; // () => true when closing would lose unsaved input

// generic dirty watcher for static forms: compare every control against its opening value
function watchModalDirty(root) {
  const controls = [...root.querySelectorAll('input, textarea, select')].filter((c) => c.type !== 'file');
  const initial = controls.map((c) => (c.type === 'checkbox' ? c.checked : c.value));
  modalDirty = () => controls.some((c, i) => (c.type === 'checkbox' ? c.checked : c.value) !== initial[i]);
}

function closeModal(force = false) {
  if (!force && modalDirty && modalDirty()) {
    if (!confirm(tr('confirm.discard'))) return;
  }
  modalDirty = null;
  $('#modalBack').hidden = true;
  const m = $('#modal');
  m.replaceChildren();
  m.className = ''; // a variant class (e.g. modal-fe) must not leak into the next modal
}

// ---------------------------------------------------------------- consent modal
function maybeShowConsent() {
  if (S.consentOpen) return;
  const next = S.consentQueue.shift();
  if (!next) return;
  S.consentOpen = next;
  const { consentId, payload } = next;
  const modal = $('#modal');
  // optional context lines: only the fields the payload actually carries.
  // Filtered to real elements — a null/undefined child of replaceChildren
  // would render as the text "null"
  const optLines = [
    payload.persona ? el('p', { style: 'color:var(--dim);font-size:12.5px' }, tr('consent.persona', { name: payload.persona.name, model: payload.persona.model })) : null,
    payload.name ? el('p', { style: 'color:var(--dim);font-size:12.5px' }, tr('consent.name', { name: payload.name })) : null,
    payload.group ? el('p', { style: 'color:var(--dim);font-size:12.5px' }, tr('consent.group', { group: payload.group })) : null,
  ].filter(Boolean);
  modal.replaceChildren(
    el('h3', null, tr('consent.title')),
    el('p', null, tr('consent.body', { name: payload.sessionName, id: payload.sessionId })),
    el('label', { class: 'f' }, tr('consent.instruction')),
    el('pre', { class: 'pre', style: 'font-family:var(--mono);white-space:pre-wrap;background:var(--bg3);padding:10px;border-radius:8px;border:1px solid var(--line)' }, esc(payload.instruction)),
    ...optLines,
    el('p', { style: 'color:var(--dim);font-size:11.5px' }, tr('consent.autoDismiss')),
    el('div', { class: 'foot' },
      el('button', {
        class: 'hbtn primary',
        onclick: async () => {
          try { await api('POST', `/api/consent/${consentId}`, { approve: true }); } catch (e) { err(e); }
          closeConsent();
        },
      }, tr('consent.approve')),
      el('button', {
        class: 'hbtn danger',
        onclick: async () => {
          try { await api('POST', `/api/consent/${consentId}`, { approve: false }); } catch (e) { err(e); }
          closeConsent();
        },
      }, tr('consent.deny')),
    ),
  );
  $('#modalBack').hidden = false;
}

function closeConsent() {
  S.consentOpen = false;
  closeModal();
  maybeShowConsent();
}

// ---------------------------------------------------------------- new session modal
function openNewSessionModal() {
  const modal = $('#modal');
  const personaSel = el('select', null, S.state.personas.map((p) => el('option', { value: p.id }, `${p.name} (${p.model})`)));
  const nameIn = el('input', { type: 'text', placeholder: tr('ns.ph.name') });
  const groupIn = el('input', { type: 'text', placeholder: tr('ns.ph.group') });
  const msgTa = el('textarea', { class: 'f', placeholder: tr('ns.ph.opening') });
  const goalTa = el('textarea', { class: 'f', placeholder: tr('ns.ph.goal') });
  const importIn = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
  // shoes toggle: the session is born from a goal and never auto-runs — every
  // turn after it is hand-written in the turn constructor
  const shoesLbl = el('label', { class: 'checkrow' },
    el('input', { type: 'checkbox', onchange: (e) => syncShoes(e.target.checked) }),
    tr('ns.shoes'));
  const msgRow = el('div', null, el('label', { class: 'f' }, tr('ns.opening')), msgTa);
  const goalRow = el('div', null, el('label', { class: 'f' }, tr('ns.goal')), goalTa);
  goalRow.hidden = true;
  const syncShoes = (on) => { msgRow.hidden = on; goalRow.hidden = !on; };
  let imported = null;
  importIn.onchange = () => {
    const f = importIn.files?.[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => {
      try {
        const doc = JSON.parse(String(r.result));
        imported = Array.isArray(doc) ? doc : doc.transcript;
        nameIn.value = nameIn.value || doc?.session?.name || '';
        groupIn.value = groupIn.value || doc?.session?.group || '';
        toast(tr('toast.transcriptLoaded', { n: imported.length }));
      } catch (e) { err(e); }
    };
    r.readAsText(f);
  };

  modal.replaceChildren(
    el('h3', null, tr('ns.title')),
    el('label', { class: 'f' }, tr('ns.persona')),
    personaSel,
    el('label', { class: 'f' }, tr('ns.name')),
    nameIn,
    el('label', { class: 'f' }, tr('ns.group')),
    groupIn,
    shoesLbl,
    msgRow,
    goalRow,
    el('div', { class: 'foot' },
      el('button', { class: 'hbtn', onclick: () => importIn.click() }, tr('ns.import')),
      importIn,
      el('span', { class: 'spacer' }),
      (() => {
        const btn = el('button', { class: 'hbtn primary' }, tr('ns.create'));
        btn.addEventListener('click', async () => {
          if (btn.disabled) return;
          btn.disabled = true;
          try {
            const shoes = shoesLbl.querySelector('input').checked;
            const s = await api('POST', '/api/sessions', {
              personaId: personaSel.value,
              name: nameIn.value || undefined,
              group: groupIn.value || undefined,
              shoes: shoes || undefined,
              goal: shoes ? goalTa.value.trim() || undefined : undefined,
              message: shoes ? undefined : msgTa.value.trim() || undefined,
              transcript: imported || undefined,
            });
            closeModal(true);
            await selectSession(s.id);
          } catch (e) {
            err(e);
          } finally {
            btn.disabled = false;
          }
        });
        return btn;
      })(),
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
    ),
  );
  watchModalDirty(modal);
  $('#modalBack').hidden = false;
}

// ---------------------------------------------------------------- personas view
function firstRegistryModel() {
  const reg = S.state.config.providers || {};
  for (const pc of Object.values(reg)) {
    if (Array.isArray(pc?.models) && pc.models.length) return pc.models[0];
  }
  return '';
}
function personasView() {
  const v = el('div', { class: 'view' });
  v.append(el('h2', null, tr('pv.title')),
    el('div', { class: 'desc' }, tr('pv.desc')));
  for (const p of S.state.personas) {
    v.append(el('div', { class: 'card' },
      el('h3', null, `${p.name} `, el('span', { style: 'color:var(--dim);font-weight:400;font-size:12px' }, `${p.provider}, ${p.model}`)),
      el('div', { class: 'sub' }, p.description || ''),
      p.mcpServers && Object.values(p.mcpServers).includes(false)
        ? el('div', { class: 'sub' }, tr('pv.mcpHint', {
          n: Object.values(p.mcpServers).filter((v) => v === false).length,
        }))
        : null,
      p.systemPrompt ? el('pre', null, esc(p.systemPrompt).slice(0, 300) + (esc(p.systemPrompt).length > 300 ? '...' : '')) : null,
      el('div', { class: 'foot', style: 'display:flex;gap:8px' },
        el('button', { class: 'hbtn', onclick: () => openPersonaEditor(p) }, tr('act.edit')),
        el('button', { class: 'hbtn danger', onclick: async () => {
          if (!confirm(tr('confirm.deletePersona', { name: p.name }))) return;
          try { await api('DELETE', `/api/personas/${p.id}`); } catch (e) { err(e); }
        } }, tr('ses.delete')),
      ),
    ));
  }
  v.append(el('button', { class: 'hbtn primary', onclick: () => openPersonaEditor(null) }, tr('pv.new')));
  return v;
}

// The one provider+model picker: the persona editor and the shoes teacher
// model share this control (DRY) — registry-driven provider list, an
// unreachable provider pinned instead of silently re-aimed, per-provider
// model datalist, compat baseUrl, and the closed-model guidance tip. Each
// instance gets its own datalist id so several can live in the DOM at once.
let modelFieldSeq = 0;
function modelFieldGroup(d = {}) {
  const registry = S.state.config.providers || {};
  const listId = `modelList${++modelFieldSeq}`;
  const provOptions = Object.entries(registry).map(([id, pc]) =>
    el('option', { value: id, selected: d.provider === id ? '' : null }, `${id}${pc?.label ? ` (${pc.label})` : ''}`));
  if (!Object.keys(registry).length) {
    provOptions.push(el('option', { value: 'tinfoil', selected: d.provider !== 'openai-compat' ? '' : null }, 'tinfoil'));
  }
  // keep an unreachable provider value visible instead of silently re-aiming
  // the persona at whatever the select happens to show first
  if (d.provider && d.provider !== 'openai-compat' && !registry[d.provider]) {
    provOptions.push(el('option', { value: d.provider, selected: '' }, tr('pe.unknownProvider', { id: d.provider })));
  }
  const provSel = el('select', null,
    ...provOptions,
    el('option', { value: 'openai-compat', selected: d.provider === 'openai-compat' ? '' : null }, tr('pe.compatOpt')));
  if (!provSel.value) provSel.value = 'tinfoil';
  const modelIn = el('input', { type: 'text', value: esc(d.model || ''), list: listId });
  const modelList = el('datalist', { id: listId });
  const fillModelList = () => {
    const src = provSel.value === 'openai-compat' ? [] : registry[provSel.value]?.models || [];
    modelList.replaceChildren(...src.map((m) => el('option', { value: m })));
  };
  fillModelList();
  provSel.addEventListener('change', fillModelList);
  const baseUrlIn = el('input', { type: 'text', value: esc(d.baseUrl || ''), placeholder: 'http://127.0.0.1:8000/v1' });
  return {
    provSel, modelIn, modelList, baseUrlIn,
    read: () => ({ provider: provSel.value, model: modelIn.value.trim(), baseUrl: baseUrlIn.value.trim() }),
    setEnabled(on) { provSel.disabled = modelIn.disabled = baseUrlIn.disabled = !on; },
  };
}

async function openPersonaEditor(p) {
  const isNew = !p;
  const d = p || { name: '', model: firstRegistryModel(), provider: 'tinfoil' };
  const modal = $('#modal');
  const f = (label, input) => el('div', null, el('label', { class: 'f' }, label), input);

  // persona-level MCP server switches. The list comes from the shared tool
  // catalog (global on purpose — it is also this editor's data source) and
  // is fetched BEFORE the modal is built, so watchModalDirty snapshots the
  // checkboxes together with the other controls. Stored semantics mirror
  // the server: only an explicit false is off; a server missing from the
  // stored map (one configured after the last save) is on. Catalog
  // unreachable: the section degrades to a note and saving leaves the
  // stored field untouched.
  let mcpCat = null;
  try { mcpCat = await fetchTools(); } catch { mcpCat = null; }
  const mcpSummary = el('span', { style: 'color:var(--dim);font-size:11px' });
  const paintSummary = () => {
    let on = 0;
    let tools = 0;
    for (const r of mcpRows) {
      if (r.box.checked) { on++; tools += (r.st.tools || []).length; }
    }
    mcpSummary.textContent = tr('pe.mcpSummary', { on, total: mcpRows.length, tools });
  };
  const setAll = (v) => {
    for (const r of mcpRows) r.box.checked = v;
    paintSummary();
  };
  const mcpRows = [];
  for (const [srv, st] of Object.entries(mcpCat?.servers || {})) {
    const box = el('input', { type: 'checkbox', checked: d.mcpServers?.[srv] !== false ? '' : null });
    box.addEventListener('change', paintSummary);
    mcpRows.push({ srv, st, box });
  }
  paintSummary();
  const mcpBody = mcpRows.length ? el('div', null,
    el('div', { class: 'desc' }, tr('pe.mcpServersDesc')),
    el('div', { style: 'display:flex;gap:8px;align-items:center;margin:6px 0' },
      el('button', { class: 'hbtn', onclick: () => setAll(true) }, tr('pe.mcpAll')),
      el('button', { class: 'hbtn', onclick: () => setAll(false) }, tr('pe.mcpNone')),
      mcpSummary,
    ),
    el('div', { style: 'max-height:200px;overflow:auto;border:1px solid var(--line);border-radius:6px;padding:6px 8px' },
      ...mcpRows.map((r) => el('label', {
        style: 'display:flex;gap:8px;align-items:center;padding:2px 0;cursor:pointer',
        title: r.st.error || r.st.state || '',
      },
      r.box,
      el('span', { style: 'font-family:var(--mono);font-size:12px' }, r.srv),
      el('span', { style: 'color:var(--dim);font-size:11px;margin-left:auto' }, `${r.st.state} (${(r.st.tools || []).length})`)))),
  ) : el('div', { class: 'desc' }, tr('pe.mcpUnavailable'));

  const nameIn = el('input', { type: 'text', value: esc(d.name) });
  const descIn = el('input', { type: 'text', value: esc(d.description || '') });
  const mf = modelFieldGroup(d);
  const provSel = mf.provSel;
  const modelIn = mf.modelIn;
  const baseUrlIn = mf.baseUrlIn;
  const tempIn = el('input', { type: 'number', step: '0.1', value: d.sampling?.temperature ?? 0.3 });
  const topPIn = el('input', { type: 'number', step: '0.05', value: d.sampling?.topP ?? '' });
  const maxTokIn = el('input', { type: 'number', value: d.sampling?.maxTokens ?? 8192 });
  const maxStepsIn = el('input', { type: 'number', value: d.maxSteps ?? 32 });
  const rModeSel = el('select', null, [
    ['inline', tr('pe.rMode.inline')],
    ['field', tr('pe.rMode.field')],
    ['drop', tr('pe.rMode.drop')],
  ].map(([v, label]) => el('option', { value: v, selected: v === (d.sampling?.reasoningMode || 'inline') ? '' : null }, label)));
  const rFieldIn = el('input', { type: 'text', value: esc(d.sampling?.reasoningField || 'reasoning_content') });
  const extraTa = el('textarea', { class: 'f', style: 'min-height:60px' }, esc(pretty(d.sampling?.extra || {})));
  const sysTa = el('textarea', { class: 'f', style: 'min-height:180px' }, esc(d.systemPrompt || ''));
  const initTa = el('textarea', { class: 'f', style: 'min-height:100px' }, esc(pretty(d.initialTranscript || [])));
  const parseThinkIn = el('input', { type: 'checkbox', checked: d.parseThink !== false ? '' : null });

  modal.replaceChildren(
    el('h3', null, isNew ? tr('pe.new') : tr('pe.edit', { name: d.name })),
    f(tr('pe.name'), nameIn),
    f(tr('pe.description'), descIn),
    f(tr('pe.provider'), provSel),
    f(el('span', null, tr('pe.model'), helpTip(tr('pe.closedHelp'))), el('span', null, modelIn, mf.modelList)),
    f(tr('pe.baseUrl'), baseUrlIn),
    el('div', { style: 'display:flex;gap:12px' },
      el('div', { style: 'flex:1' }, f(tr('pe.temperature'), tempIn)),
      el('div', { style: 'flex:1' }, f(tr('pe.topP'), topPIn)),
      el('div', { style: 'flex:1' }, f(tr('pe.maxTokens'), maxTokIn)),
    ),
    el('div', { style: 'display:flex;gap:12px' },
      el('div', { style: 'flex:1' }, f(tr('pe.maxSteps'), maxStepsIn)),
      el('div', { style: 'flex:1' }, f(tr('pe.reasoningMode'), rModeSel)),
    ),
    f(tr('pe.rField'), rFieldIn),
    f(tr('pe.extra'), extraTa),
    el('label', { class: 'checkrow' }, parseThinkIn, tr('pe.parseThink')),
    f(tr('pe.sysPrompt'), sysTa),
    el('div', { class: 'hint', style: 'margin:-6px 0 10px' }, tr('pe.sysPromptTip')),
    f(tr('pe.initTranscript'), initTa),
    f(tr('pe.mcpServers'), mcpBody),
    el('div', { class: 'foot' },
      el('span', { class: 'spacer' }),
      el('button', {
        class: 'hbtn primary',
        onclick: async () => {
          let extra = {};
          try { extra = JSON.parse(extraTa.value || '{}'); } catch { return toast(tr('toast.extraJson')); }
          let init = [];
          try { init = JSON.parse(initTa.value || '[]'); } catch { return toast(tr('toast.initJson')); }
          const body = {
            name: nameIn.value.trim() || 'unnamed',
            description: descIn.value,
            provider: provSel.value,
            model: modelIn.value.trim(),
            baseUrl: baseUrlIn.value.trim(),
            sampling: {
              temperature: tempIn.value === '' ? undefined : Number(tempIn.value),
              topP: topPIn.value === '' ? undefined : Number(topPIn.value),
              maxTokens: Number(maxTokIn.value) || undefined,
              reasoningMode: rModeSel.value,
              reasoningField: rFieldIn.value.trim() || 'reasoning_content',
              extra,
            },
            systemPrompt: sysTa.value,
            initialTranscript: init,
            maxSteps: Number(maxStepsIn.value) || undefined,
            parseThink: parseThinkIn.checked,
            // the full current picture; absent when the catalog was
            // unreachable, so the PUT keeps the stored map
            ...(mcpRows.length ? { mcpServers: Object.fromEntries(mcpRows.map((r) => [r.srv, r.box.checked])) } : {}),
          };
          try {
            if (isNew) await api('POST', '/api/personas', body);
            else await api('PUT', `/api/personas/${d.id}`, body);
            closeModal(true);
          } catch (e) { err(e); }
        },
      }, tr('ed.save')),
      el('button', { class: 'hbtn', onclick: () => closeModal() }, tr('ed.cancel')),
    ),
  );
  watchModalDirty(modal);
  $('#modalBack').hidden = false;
}

// ---------------------------------------------------------------- templates view
function templatesView() {
  const v = el('div', { class: 'view' });
  v.append(el('h2', null, tr('tv.title')),
    el('div', { class: 'desc' }, tr('tv.desc')));

  const editor = (t) => {
    const nameIn = el('input', { type: 'text', value: esc(t.name) });
    const ta = el('textarea', { class: 'f', style: 'min-height:110px' }, esc(t.text));
    const kindSel = el('select', { style: 'width:auto;font-size:11.5px' },
      ['reasoning', 'system'].map((k) => el('option', { value: k, selected: k === (t.kind || 'reasoning') ? '' : null }, k)));
    return el('div', { class: 'card' },
      el('h3', null, nameIn),
      el('div', { class: 'row', style: 'align-items:center;gap:8px;margin-bottom:8px' },
        el('span', { class: 'hint' }, tr('tv.kind')), kindSel),
      ta,
      el('div', { style: 'display:flex;gap:8px;margin-top:10px' },
        (() => {
          const btn = el('button', { class: 'hbtn primary' }, tr('ed.save'));
          btn.addEventListener('click', async () => {
            if (btn.disabled) return;
            btn.disabled = true;
            try {
              const body = { name: nameIn.value.trim() || 'unnamed', kind: kindSel.value, text: ta.value };
              if (t.id) await api('PUT', `/api/templates/${t.id}`, body);
              else await api('POST', '/api/templates', body);
            } catch (e) {
              err(e);
            } finally {
              btn.disabled = false;
            }
          });
          return btn;
        })(),
        t.id ? el('button', {
          class: 'hbtn danger', onclick: async () => {
            if (!confirm(tr('confirm.deleteTemplate', { name: t.name }))) return;
            try { await api('DELETE', `/api/templates/${t.id}`); } catch (e) { err(e); }
          },
        }, tr('ses.delete')) : null,
      ),
    );
  };

  const section = (title, kind, desc) => {
    const list = S.state.templates.filter((t) => (t.kind || 'reasoning') === kind);
    v.append(el('h3', { style: 'margin:18px 0 6px' }, `${title} (${list.length})`),
      el('div', { class: 'desc', style: 'margin-bottom:8px' }, desc));
    for (const t of list) v.append(editor(t));
  };
  section(tr('tv.section.reasoning'), 'reasoning', tr('tv.secDesc.reasoning'));
  section(tr('tv.section.system'), 'system', tr('tv.secDesc.system'));

  v.append(el('button', { class: 'hbtn primary', onclick: () => {
    // placeholder only; POST on save. The broadcast replaces the list afterwards.
    S.state.templates.push({ id: null, kind: 'reasoning', name: 'New template', text: '' });
    renderMain();
  } }, tr('tv.new')));
  return v;
}

// ---------------------------------------------------------------- mcp view
async function reconnectAllMcp() {
  if (S.mcpReconnecting) return;
  S.mcpReconnecting = true;
  renderMain();
  try {
    await api('POST', '/api/mcp/reconnect');
  } catch (e) {
    err(e);
  } finally {
    S.mcpReconnecting = false;
    renderMain();
  }
}

function mcpView() {
  const v = el('div', { class: 'view' });
  v.append(el('h2', null, tr('mv.title')),
    el('div', { class: 'desc' }, tr('mv.desc')));

  const tbl = el('table', { class: 'tbl' },
    el('tr', null, ['name', 'transport', 'target', 'state', 'tools', 'error'].map((h) => el('th', null, tr(`mv.th.${h}`)))));
  for (const [name, st] of Object.entries(S.state.mcp || {})) {
    const def = (S.state.config.mcpServers || {})[name] || {};
    const target = def.transport === 'stdio' ? `${def.command} ${(def.args || []).join(' ')}` : (def.url || '');
    tbl.append(el('tr', null,
      el('td', null, name),
      el('td', null, def.transport || 'stdio'),
      el('td', null, el('code', null, esc(target))),
      el('td', null, st.state === 'connected' ? el('span', { class: 'st-ok' }, tr('mv.connected')) : el('span', { class: 'st-err' }, st.state)),
      el('td', null, String((st.tools || []).length)),
      el('td', null, st.error ? el('span', { class: 'st-err' }, esc(st.error).slice(0, 120)) : ''),
    ));
  }
  if (!Object.keys(S.state.mcp || {}).length) {
    tbl.append(el('tr', null, el('td', { colspan: 6, style: 'color:var(--dim)' }, tr('mv.none'))));
  }
  v.append(tbl, el('div', { style: 'margin:14px 0' },
    el('button', {
      class: 'hbtn primary',
      disabled: S.mcpReconnecting ? '' : null,
      onclick: reconnectAllMcp,
    }, S.mcpReconnecting ? tr('mv.reconnecting') : tr('mv.reconnectAll'))));

  // add server form
  const nameIn = el('input', { type: 'text', placeholder: tr('mv.th.name') });
  const typeSel = el('select', null, el('option', { value: 'stdio' }, 'stdio'), el('option', { value: 'http' }, 'http'));
  const cmdIn = el('input', { type: 'text', placeholder: tr('mv.ph.cmd') });
  const urlIn = el('input', { type: 'text', placeholder: 'http://host:port/mcp' });
  const showTransport = () => {
    cmdIn.parentElement.style.display = typeSel.value === 'stdio' ? '' : 'none';
    urlIn.parentElement.style.display = typeSel.value === 'http' ? '' : 'none';
  };
  typeSel.onchange = showTransport;
  v.append(el('div', { class: 'card' },
    el('h3', null, tr('mv.addTitle')),
    el('div', { style: 'display:flex;gap:12px' },
      el('div', { style: 'flex:1' }, el('label', { class: 'f' }, tr('mv.th.name')), nameIn),
      el('div', { style: 'width:110px' }, el('label', { class: 'f' }, tr('mv.th.transport')), typeSel),
    ),
    el('div', null, el('label', { class: 'f' }, tr('mv.stdioCmd')), cmdIn),
    el('div', null, el('label', { class: 'f' }, tr('mv.httpUrl')), urlIn),
    el('div', { style: 'margin-top:12px' }, el('button', {
      class: 'hbtn primary',
      onclick: async () => {
        const name = nameIn.value.trim();
        if (!name) return toast(tr('toast.nameRequired'));
        const def = typeSel.value === 'stdio'
          ? { transport: 'stdio', command: cmdIn.value.trim().split(/\s+/)[0], args: cmdIn.value.trim().split(/\s+/).slice(1) }
          : { transport: 'http', url: urlIn.value.trim() };
        try {
          await api('PUT', '/api/config', { mcpServers: { [name]: def } });
          renderMain();
        } catch (e) { err(e); }
      },
    }, tr('mv.add')),
  )));
  showTransport();
  return v;
}

// ---------------------------------------------------------------- alarms view
function fmtWhen(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso || '');
  return new Date(t).toLocaleString();
}

function alarmsView() {
  const v = el('div', { class: 'view' });
  v.append(el('h2', null, tr('av.title')),
    el('div', { class: 'desc' }, tr('av.desc')));

  const alarms = S.state.alarms || [];
  const tbl = el('table', { class: 'tbl' },
    el('tr', null, ['session', 'schedule', 'next', 'message', ''].map((h) => el('th', null, h ? tr(`av.th.${h}`) : ''))));
  for (const a of alarms) {
    tbl.append(el('tr', null,
      el('td', null, esc(a.sessionName || a.sessionId)),
      el('td', null, el('code', null, esc(a.schedule))),
      el('td', null, esc(a.nextAt ? fmtWhen(a.nextAt) : '–')),
      el('td', null, esc(String(a.message || '')).slice(0, 120)),
      el('td', null, el('button', {
        class: 'hbtn',
        onclick: async () => { try { await api('DELETE', `/api/alarms/${a.id}`); } catch (e) { err(e); } },
      }, tr('av.cancel'))),
    ));
  }
  if (!alarms.length) tbl.append(el('tr', null, el('td', { colspan: 5, style: 'color:var(--dim)' }, tr('av.none'))));
  tbl.style.marginBottom = '20px';
  v.append(tbl);

  // new alarm: a session, a message, and one schedule string — a cron
  // expression or a one-shot ISO timestamp, the server tells the two apart
  const cur = S.sessionId || S.state.sessions[0]?.id;
  const sessSel = el('select', {},
    S.state.sessions.map((s) => el('option', { value: s.id, selected: s.id === cur ? '' : null }, s.name)));
  const schedIn = el('input', { placeholder: tr('av.schedulePh'), style: 'width:100%' });
  const msgIn = el('input', { placeholder: tr('av.msgPh'), style: 'width:100%' });
  v.append(el('div', { class: 'card' },
    el('h3', null, tr('av.newTitle')),
    el('div', { style: 'display:flex;gap:12px;flex-wrap:wrap' },
      el('div', { style: 'flex:1;min-width:150px' }, el('label', { class: 'f' }, tr('av.session')), sessSel),
      el('div', { style: 'flex:1.5;min-width:220px' }, el('label', { class: 'f' }, tr('av.schedule')), schedIn),
    ),
    el('div', { style: 'margin-top:8px' }, el('label', { class: 'f' }, tr('av.message')), msgIn),
    el('div', { style: 'margin-top:12px' }, el('button', {
      class: 'hbtn primary',
      onclick: async () => {
        try {
          await api('POST', '/api/alarms', {
            sessionId: sessSel.value,
            schedule: schedIn.value.trim() || undefined,
            message: msgIn.value,
          });
          msgIn.value = ''; schedIn.value = '';
        } catch (e) { err(e); }
      },
    }, tr('av.create'))),
  ));
  return v;
}

// ---------------------------------------------------------------- settings view
function settingsView() {
  const v = el('div', { class: 'view' });
  const c = S.state.config;
  v.append(el('h2', null, tr('sv.title')));

  // ---- inference providers registry ----
  // Rows are edited in place; "+ add provider" appends one; delete removes it.
  // The whole map is sent on save; server replaces its registry with it and
  // preserves stored API keys when the field comes back masked or empty.
  const provRows = el('div');
  const providerRow = (id, pc) => {
    const isNew = id.startsWith('new-provider-');
    const idIn = el('input', { type: 'text', value: isNew ? '' : esc(id), placeholder: 'my-provider', disabled: isNew ? null : '' });
    const labelIn = el('input', { type: 'text', value: esc(pc.label || '') });
    const typeSel = el('select', null,
      el('option', { value: 'openai-compat', selected: pc.type !== 'tinfoil' ? '' : null }, 'openai-compat'),
      el('option', { value: 'tinfoil', selected: pc.type === 'tinfoil' ? '' : null }, tr('sv.tinfoilOpt')));
    const baseUrlIn = el('input', { type: 'text', value: esc(pc.baseUrl || ''), placeholder: 'https://api.fireworks.ai/inference/v1' });
    const keyIn = el('input', { type: 'password', placeholder: pc.hasApiKey ? tr('sv.keySaved', { key: pc.apiKey }) : tr('sv.keyNotSet') });
    const modelsTa = el('textarea', { class: 'f', style: 'min-height:70px' }, esc((pc.models || []).join('\n')));
    const card = el('div', { class: 'card', 'data-prov-row': id },
      el('div', { style: 'display:flex;gap:12px;align-items:flex-end' },
        el('div', { style: 'flex:1' }, el('label', { class: 'f' }, tr('sv.idLbl')), idIn),
        el('div', { style: 'flex:1' }, el('label', { class: 'f' }, tr('sv.labelLbl')), labelIn),
        el('div', { style: 'width:160px' }, el('label', { class: 'f' }, tr('sv.typeLbl')), typeSel),
      ),
      el('div', { style: 'display:flex;gap:12px' },
        el('div', { style: 'flex:1' }, el('label', { class: 'f' }, tr('sv.baseUrlLbl')), baseUrlIn),
        el('div', { style: 'flex:1' }, el('label', { class: 'f' }, tr('sv.keyLbl')), keyIn),
      ),
      el('label', { class: 'f' }, tr('sv.modelsLbl')),
      modelsTa,
      el('div', { class: 'foot' },
        el('span', { class: 'sub' }, tr('sv.modelsHint')),
        el('span', { class: 'spacer' }),
        el('button', {
          class: 'hbtn danger',
          onclick: () => {
            const inUse = (S.state.personas || []).filter((p) => p.provider === id).length;
            if (inUse) return toast(tr('toast.personaInUse', { n: inUse, id }));
            if (!confirm(tr('confirm.removeProvider', { id }))) return;
            card.remove();
          },
        }, tr('sv.remove')),
      ),
    );
    return card;
  };
  const rebuildProvRows = () => {
    const reg = c.providers || {};
    provRows.replaceChildren(...Object.entries(reg).map(([id, pc]) => providerRow(id, pc)));
  };
  rebuildProvRows();

  v.append(el('div', { class: 'card' },
    el('h3', null, tr('sv.provTitle')),
    el('div', { class: 'sub' }, tr('sv.provDesc')),
    provRows,
    el('button', {
      class: 'hbtn',
      onclick: () => {
        let n = 1;
        while ($('[data-prov-row="new-provider-' + n + '"]')) n++;
        provRows.append(providerRow(`new-provider-${n}`, { label: '', type: 'openai-compat', baseUrl: '', models: [] }));
      },
    }, tr('sv.addProvider')),
  ));
  const userIn = el('input', { type: 'text', value: esc(c.execution?.user || 'librecode') });
  const modeSel = el('select', null, ['auto', 'sudo', 'direct'].map((m) => el('option', { value: m, selected: m === (c.execution?.mode || 'auto') ? '' : null }, m)));
  const workdirIn = el('input', { type: 'text', value: esc(c.execution?.workdir || ''), placeholder: tr('sv.ph.workdir') });
  const timeoutIn = el('input', { type: 'number', value: c.execution?.timeoutMs || 180000 });
  const maxStepsIn = el('input', { type: 'number', value: c.defaults?.maxSteps || 32 });
  const hostIn = el('input', { type: 'text', value: esc(c.server?.host || '127.0.0.1') });
  const portIn = el('input', { type: 'number', value: c.server?.port || 7788 });

  v.append(el('div', { class: 'card' },
    el('h3', null, tr('sv.execTitle')),
    el('div', { class: 'sub' }, tr('sv.execDesc', { mode: esc(c.execution?.mode || 'auto'), user: esc(c.execution?.user || 'librecode') })),
    el('label', { class: 'f' }, tr('sv.agentAccount')),
    userIn,
    el('label', { class: 'f' }, tr('sv.modeLbl')),
    modeSel,
    el('label', { class: 'f' }, tr('sv.workdirLbl')),
    workdirIn,
    el('label', { class: 'f' }, tr('sv.timeoutLbl')),
    timeoutIn,
    el('label', { class: 'f' }, tr('sv.maxStepsLbl')),
    maxStepsIn,
  ));

  v.append(el('div', { class: 'card' },
    el('h3', null, tr('sv.serverTitle')),
    el('div', { class: 'sub' }, tr('sv.serverDesc')),
    el('div', { style: 'display:flex;gap:12px' },
      el('div', { style: 'flex:1' }, el('label', { class: 'f' }, tr('sv.host')), hostIn),
      el('div', { style: 'width:120px' }, el('label', { class: 'f' }, tr('sv.port')), portIn),
    ),
  ));

  v.append(el('button', {
    class: 'hbtn primary',
    onclick: async (ev) => {
      const btn = ev.currentTarget;
      // collect the providers registry from the card rows
      const providers = {};
      const seen = new Set();
      // a rejected save must be loud: flash the offending row, not just a toast
      const reject = (card, key, params) => {
        card.scrollIntoView({ block: 'center' });
        card.classList.remove('invalid');
        void card.offsetWidth; // restart the flash
        card.classList.add('invalid');
        setTimeout(() => card.classList.remove('invalid'), 4000);
        return toast(tr(key, params));
      };
      for (const card of provRows.querySelectorAll('[data-prov-row]')) {
        const [idIn] = card.querySelectorAll('input[type=text]');
        const inputs = card.querySelectorAll('input');
        const labelIn = inputs[1];
        const typeSel = card.querySelector('select');
        const baseUrlIn = inputs[2];
        const keyIn = card.querySelector('input[type=password]');
        const modelsTa = card.querySelector('textarea');
        const id = idIn.value.trim().toLowerCase();
        // an untouched "+ add" row (nothing typed anywhere) is an abandoned
        // scaffold, not an entry: drop it instead of blocking the whole save
        if (card.dataset.provRow.startsWith('new-provider-')
          && !id && !labelIn.value.trim() && !baseUrlIn.value.trim()
          && !keyIn.value.trim() && !modelsTa.value.trim()) continue;
        if (!id) return reject(card, 'toast.providerIdMissing');
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) return reject(card, 'toast.badProviderId', { id });
        if (seen.has(id)) return reject(card, 'toast.dupeProviderId', { id });
        if (id === 'openai-compat') return reject(card, 'toast.reservedCompat');
        if (id === 'tinfoil' && typeSel.value !== 'tinfoil') return reject(card, 'toast.tinfoilReserved');
        if (typeSel.value === 'openai-compat' && !baseUrlIn.value.trim()) return reject(card, 'toast.providerNeedsBaseUrl', { id });
        seen.add(id);
        const entry = {
          label: labelIn.value.trim(),
          type: typeSel.value,
          baseUrl: baseUrlIn.value.trim(),
          models: modelsTa.value.split('\n').map((l) => l.trim()).filter(Boolean),
        };
        // only send a key when the user typed a new one; masked/empty means keep
        if (keyIn.value.trim() && !keyIn.value.startsWith('••••')) entry.apiKey = keyIn.value.trim();
        providers[id] = entry;
      }
      const patch = {
        providers,
        execution: {
          user: userIn.value.trim() || 'librecode',
          mode: modeSel.value,
          workdir: workdirIn.value.trim(),
          timeoutMs: Number(timeoutIn.value) || 180000,
        },
        defaults: { maxSteps: Number(maxStepsIn.value) || 32 },
        server: { host: hostIn.value.trim(), port: Number(portIn.value) || 7788 },
      };
      btn.disabled = true;
      try {
        // apply the saved config locally right away: switching views before the
        // WS broadcast lands must still show the saved registry, not the old one
        S.state.config = await api('PUT', '/api/config', patch);
        toast(tr('toast.savedRestart'));
      } catch (e) { err(e); }
      finally { btn.disabled = false; }
    },
  }, tr('sv.save')));
  return v;
}

// ---------------------------------------------------------------- boot
$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  S.view = b.dataset.view;
  renderNav();
  renderMain();
});
// no click-to-dismiss on the backdrop: a stray click must not discard typed input.
// closing happens only via the modal's own buttons (and Escape, which asks first
// when there are unsaved changes).
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !S.consentOpen) closeModal();
});

document.addEventListener('click', (e) => {
  for (const w of document.querySelectorAll('.hw.open')) {
    if (!w.contains(e.target)) w.classList.remove('open');
  }
});

(async function boot() {
  paintWs();
  // language packs first: every render below depends on tr()
  await window.I18N.init();
  const langSel = $('#langSel');
  for (const l of window.I18N.languages()) {
    langSel.append(el('option', { value: l.id, selected: l.id === window.I18N.lang() ? '' : null }, l.label));
  }
  langSel.value = window.I18N.lang();
  langSel.addEventListener('change', () => window.I18N.setLang(langSel.value));
  // language switch re-renders everything dynamic; static text is handled by i18n.js
  window.I18N.onChange(() => renderAll());
  try {
    S.state = await api('GET', '/api/state');
  } catch (e) { err(e); }
  if (S.state.sessions?.length) await selectSession(S.state.sessions[S.state.sessions.length - 1].id, false);
  renderAll();
  connectWs();
})();
