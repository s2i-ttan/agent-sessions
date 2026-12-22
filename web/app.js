import { connectSharedEvents } from './live-events.js';

const $ = id => document.getElementById(id);
const agents = { claude: ['Claude', '✳'], codex: ['Codex', '◇'], pi: ['Pi', 'π'], agy: ['Agy', '✧'] };
const routeColors = { claude: '#cc752f', codex: '#228669', pi: '#5869d3', agy: '#9760a9' };
const label = key => agents[key]?.[0] || 'Agent';
const api = '/api/';
const count = n => Number(n ?? 0).toLocaleString();
const fmtCost = n => (n === null || n === undefined || !Number.isFinite(Number(n))) ? '—' : `$${Number(n).toFixed(n >= 10 ? 2 : 3)}`;
const fmtBytes = n => (n === null || n === undefined) ? 'memory' : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
const fmtDur = ms => !ms ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

const MSG_PAGE_SIZE = 100;
const stopsPerPage = 5;

const state = {
  view: 'map',
  agent: '',
  project: '',
  sort: 'updated',
  starredOnly: false,
  showChildren: false,
  items: [],
  stats: null,
  detail: null,
  renderedMessages: MSG_PAGE_SIZE,
  activeTurn: null,
  promptAgent: '',
  promptProject: '',
  promptKind: 'substantive',
  promptTab: 'top',
  promptItems: [],
  topPrompts: [],
  skills: [],
  templates: [],
  promptLoaded: false,
  insightsTab: 'overview',
  dailyMetric: 'cost',
  dailySeries: [],
  insightsLoaded: {},
};

let listVersion = 0, statsVersion = 0, detailVersion = 0, promptVersion = 0;
let searchTimer, promptSearchTimer, updateTimer, noteTimer, annSaveTimer;
let stops = [], selectedStop = '', selectedLine = '', mapPage = 0, tourTimer = 0;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function renderHighlighted(text) {
  if (!text) return '';
  return escapeHtml(text).replace(/\[\[H\]\]([\s\S]*?)\[\[\/H\]\]/g, '<mark>$1</mark>');
}
function mark(key) {
  return `<span aria-hidden="true" class="mark ${Object.hasOwn(agents, key) ? key : ''}">${agents[key]?.[1] || '•'}</span>`;
}
async function request(path, options) {
  const r = await fetch(api + path, options);
  if (!r.ok) {
    const err = new Error(`Request failed (${r.status})`);
    err.status = r.status;
    throw err;
  }
  return r;
}
function notice(message) {
  const box = $('reader').open ? $('reader-note') : $('notice');
  clearTimeout(noteTimer);
  $('notice').textContent = $('reader-note').textContent = '';
  box.textContent = message;
  noteTimer = setTimeout(() => { box.textContent = ''; }, 3800);
}
async function copy(value, name) {
  try {
    await navigator.clipboard.writeText(value);
    notice(name + ' copied');
  } catch {
    notice('Copy failed. Check clipboard access.');
  }
}

function syncUrl(extra = {}) {
  const p = new URLSearchParams();
  if (state.view !== 'map') p.set('view', state.view);
  if (state.view === 'index') {
    if (state.agent) p.set('agent', state.agent);
    if (state.project) p.set('project', state.project);
    if ($('query').value.trim()) p.set('q', $('query').value.trim());
  } else if (state.view === 'prompts') {
    if (state.promptAgent) p.set('agent', state.promptAgent);
    if (state.promptProject) p.set('project', state.promptProject);
    if ($('prompt-query').value.trim()) p.set('q', $('prompt-query').value.trim());
  }
  if ($('reader').open) {
    if (state.activeTurn) {
      p.set('session', state.activeTurn.ref.sessionId);
      p.set('turn', `${state.activeTurn.ref.seq}:${state.activeTurn.ref.rev}`);
    } else if (state.detail?.session?.id) {
      p.set('session', state.detail.session.id);
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v) p.set(k, v); else p.delete(k);
  }
  const qs = p.toString();
  history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
}

// ── Agents & Projects ──
function drawAgents() {
  const s = state.stats;
  $('agents').innerHTML = ['', ...Object.keys(agents)].map(k =>
    `<button type="button" class="agent" data-agent="${k}" aria-pressed="${k === state.agent}">${k ? mark(k) : ''}${k ? label(k) : 'All agents'}${s ? ` <small>${count(k ? s.byAgent[k] || 0 : s.total)}</small>` : ''}</button>`
  ).join('');
}

function drawProjects() {
  const s = state.stats;
  if (!s) return;
  const q = $('project-search').value.trim().toLowerCase();
  const rows = [{ name: 'All projects', cwd: '', count: s.total }, ...s.projects];
  const names = new Set(), dupes = new Set();
  for (const p of s.projects) {
    if (names.has(p.name)) dupes.add(p.name);
    names.add(p.name);
  }
  $('projects').innerHTML = rows.flatMap((p, i) => {
    const key = i ? (p.cwd || p.projectRoot || p.name) : '';
    if (i && !(p.name + ' ' + key).toLowerCase().includes(q)) return [];
    const sub = i
      ? (p.costUsd != null ? `${fmtCost(p.costUsd)} reported` : (p.outputTokens ? `${count(p.outputTokens)} out tok` : 'No cost reported'))
      : '';
    return `<button type="button" class="project" title="${escapeHtml(key || p.name)}" data-project="${escapeHtml(key)}" aria-pressed="${state.project === key}"><span aria-hidden="true" class="folder"></span><span>${escapeHtml(dupes.has(p.name) ? key : p.name || key)}${i ? `<small class="usage-total">${escapeHtml(sub)}</small>` : ''}</span><small>${count(p.count)}</small></button>`;
  }).join('');

  // Populate prompts project selector cleanly while preserving selection.
  const sel = $('prompt-project');
  const prevVal = state.promptProject || sel.value;
  const opts = ['<option value="">All projects</option>'];
  for (const p of s.projects) {
    const val = p.projectRoot || p.cwd || p.name;
    opts.push(`<option value="${escapeHtml(val)}">${escapeHtml(dupes.has(p.name) ? val : p.name)}</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.value = prevVal;
}

async function stats() {
  const v = ++statsVersion;
  try {
    const data = await (await request('stats')).json();
    if (v !== statsVersion) return;
    state.stats = data;
    $('project-count').textContent = count(data.projects.length);
    const scanning = data.scanStatus?.running ? ` (scanning ${data.scanStatus.done}/${data.scanStatus.total})` : '';
    $('footprint').textContent = `${count(data.total)} sessions across ${count(data.projects.length)} projects${scanning}`;
    drawAgents();
    drawProjects();
  } catch {
    if (v === statsVersion) $('footprint').textContent = 'Index unavailable. Use Rescan to retry.';
  }
}

// ── Session index ──
function sessionParams(append) {
  const range = $('range').value;
  const p = new URLSearchParams({ limit: 30, offset: append ? state.items.length : 0, sort: state.sort });
  if (state.agent) p.set('agent', state.agent);
  if (state.project) p.set('project', state.project);
  if ($('query').value.trim()) p.set('q', $('query').value.trim());
  if (state.showChildren) p.set('includeChildren', 'true');
  if (state.starredOnly) p.set('starred', 'true');
  if (range !== 'all') p.set('from', range === 'today' ? new Date().setHours(0, 0, 0, 0) : Date.now() - Number(range) * 86400000);
  return p;
}

function drawList(total) {
  const now = day.format(Date.now());
  let prev = '';
  $('list').innerHTML = state.items.map((s, i) => {
    const date = day.format(s.updatedAt);
    const heading = prev !== date ? `<h3 class="date-head">${date === now ? 'Today' : date}<small>${state.sort === 'cost' ? 'By cost' : state.sort === 'relevance' ? 'By relevance' : 'Last updated'}</small></h3>` : '';
    prev = date;
    const totalCost =
      s.costUsd != null || s.childrenCostUsd != null
        ? (s.costUsd || 0) + (s.childrenCostUsd || 0)
        : null;
    const badges = [
      s.starred ? '<span class="badge star">★</span>' : '',
      s.childCount > 0 ? `<span class="badge">${count(s.childCount)} ${s.childCount === 1 ? 'subtask' : 'subtasks'}</span>` : '',
      totalCost != null ? `<span class="badge cost">${fmtCost(totalCost)}</span>` : '',
      s.toolErrors > 0 ? `<span class="badge err">${count(s.toolErrors)} ${s.toolErrors === 1 ? 'error' : 'errors'}</span>` : '',
      s.archived ? '<span class="badge subtle">Archived</span>' : '',
    ].join('');
    const snippet = s.matchSnippet ? `<span class="match-snippet">${renderHighlighted(s.matchSnippet)}</span>` : '';
    return `${heading}<button type="button" class="entry" data-index="${i}">${mark(s.agent)}<span><span class="title">${escapeHtml(s.customTitle || s.title || 'Untitled session')}</span>${snippet}<span class="session-meta"><b>${label(s.agent)}</b><span aria-hidden="true">/</span><span class="loc">${escapeHtml(s.projectName || s.cwd || 'No project')}</span><span>${count(s.messageCount)} msgs</span>${badges}</span></span><time>${clock.format(s.updatedAt)}</time></button>`;
  }).join('') || '<p class="empty">No sessions found. Try another search or clear the filters.</p>';
  $('matches').textContent = count(total);
  $('more').hidden = state.items.length >= total;
}

async function sessions(append = false) {
  const v = ++listVersion;
  $('reset').hidden = !state.agent && !state.project && !$('query').value && $('range').value === 'all' && !state.starredOnly && !state.showChildren;
  try {
    const data = await (await request('sessions?' + sessionParams(append))).json();
    if (v !== listVersion) return;
    state.items = append ? [...new Map([...state.items, ...data.items].map(s => [s.id, s])).values()] : data.items;
    drawList(data.total);
  } catch {
    if (v !== listVersion) return;
    $('list').innerHTML = '<p class="empty">Could not load sessions. <button type="button" id="retry">Try again</button></p>';
    $('more').hidden = true;
    $('matches').textContent = '';
  }
}

function refilter() {
  clearTimeout(searchTimer);
  $('list').textContent = 'Finding sessions…';
  $('matches').textContent = '';
  $('more').hidden = true;
  syncUrl();
  sessions();
}

// ── Reader (Full session + Single-turn + Tree + Annotations + Outline + Find) ──
function setReaderMode(mode) {
  const isTurn = mode === 'turn';
  $('turn-view').hidden = !isTurn;
  $('full-view').hidden = isTurn;
  $('reader-mode-label').textContent = isTurn ? 'Single turn preview' : 'Transcript';
  $('toggle-reader-mode').hidden = !isTurn && !state.activeTurn;
  $('toggle-reader-mode').textContent = isTurn ? 'View full session' : 'Back to turn';
}

function renderAnnotationBar(ann) {
  $('reader-annotation').hidden = false;
  $('ann-star').setAttribute('aria-pressed', String(Boolean(ann?.starred)));
  $('ann-star').textContent = ann?.starred ? '★ Starred' : '☆ Star';
  $('ann-tags').value = (ann?.tags || []).join(', ');
  $('ann-note').value = ann?.note || '';
  $('ann-status').textContent = '';
}

async function saveAnnotation(sessionId) {
  const tags = $('ann-tags').value.split(',').map(t => t.trim()).filter(Boolean);
  const body = {
    starred: $('ann-star').getAttribute('aria-pressed') === 'true',
    tags,
    note: $('ann-note').value,
  };
  $('ann-status').textContent = 'Saving…';
  try {
    const saved = await (await request(`sessions/${encodeURIComponent(sessionId)}/annotation`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })).json();
    if (state.detail?.session?.id === sessionId) state.detail.annotation = saved;
    $('ann-status').textContent = 'Saved';
    setTimeout(() => { if ($('ann-status').textContent === 'Saved') $('ann-status').textContent = ''; }, 1500);
    // Reflect star change inside list immediately.
    const row = state.items.find(s => s.id === sessionId);
    if (row) { row.starred = saved.starred; row.tags = saved.tags; }
  } catch {
    $('ann-status').textContent = 'Save failed';
  }
}

function renderTreeBar(detail) {
  const parts = [];
  if (detail.parent) {
    parts.push(`<span>Parent:</span><button type="button" data-jump-session="${escapeHtml(detail.parent.id)}">↑ ${escapeHtml(detail.parent.title)}</button>`);
  }
  if (detail.children?.length) {
    parts.push(`<span>Subtasks (${detail.children.length}):</span>`);
    for (const c of detail.children) {
      const cost = c.costUsd != null ? ` ${fmtCost(c.costUsd)}` : '';
      const err = c.toolErrors ? ` · ${c.toolErrors} err` : '';
      parts.push(`<button type="button" data-jump-session="${escapeHtml(c.id)}">${escapeHtml(c.title)}${escapeHtml(cost + err)}</button>`);
    }
  }
  $('reader-tree').hidden = parts.length === 0;
  $('reader-tree').innerHTML = parts.join('');
}

function highlightInText(html, term) {
  if (!term) return html;
  const escapedTerm = escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${escapedTerm})`, 'gi');
  return html.split(/(<[^>]+>)/g).map(part => part.startsWith('<') ? part : part.replace(re, '<mark>$1</mark>')).join('');
}

function renderMessages(scrollToIndex = null) {
  if (!state.detail) return;
  const showTools = $('tools').checked, showThinking = $('thinking').checked;
  const findTerm = $('reader-find').value.trim();
  const allMsgs = state.detail.messages;
  if (scrollToIndex !== null && scrollToIndex >= state.renderedMessages) {
    state.renderedMessages = Math.min(allMsgs.length, scrollToIndex + 40);
  }
  const slice = allMsgs.slice(0, state.renderedMessages);
  let matchCount = 0;

  const html = slice.map((m, i) => {
    if (m.role === 'tool' && !showTools) return '';
    let body = m.role === 'tool' ? `<pre>${escapeHtml(m.text)}</pre>` : renderMarkdownSafe(m.text);
    if (findTerm && (m.text || '').toLowerCase().includes(findTerm.toLowerCase())) {
      matchCount++;
      body = highlightInText(body, findTerm);
    }
    const details = (title, t) => `<details><summary>${escapeHtml(title)}</summary><pre>${escapeHtml(t)}</pre></details>`;
    const notes = showThinking && m.thinking ? details('Thinking', m.thinking) : '';
    const calls = showTools ? (m.toolCalls || []).map(t => details(t.name || 'Tool call', [typeof t.args === 'string' ? t.args : JSON.stringify(t.args, null, 2), t.output].filter(Boolean).join('\n\n'))).join('') : '';
    if (!body && !calls && !notes) return '';
    const hlClass = scrollToIndex === i ? ' highlight-msg' : '';
    return `<article id="msg-${i}" class="${hlClass}"><div class="msg-head"><strong>${escapeHtml(({ user: 'You', assistant: label(state.detail.session.agent), tool: 'Tool output', summary: 'Summary' })[m.role] || m.role)}</strong><button type="button" data-message="${i}">Copy message</button></div>${notes}<div class="body">${body}</div>${calls}</article>`;
  }).join('');

  $('messages').innerHTML = html || '<p>No messages to show with these settings.</p>';
  $('reader-load-more').hidden = state.renderedMessages >= allMsgs.length;
  $('reader-load-more').textContent = `Load more messages (${allMsgs.length - state.renderedMessages} remaining)`;
  $('reader-find-count').hidden = !findTerm;
  if (findTerm) $('reader-find-count').textContent = `${matchCount} shown`;

  if (scrollToIndex !== null) {
    requestAnimationFrame(() => {
      document.getElementById(`msg-${scrollToIndex}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }
}

async function openSession(id, scrollToIndex = null) {
  const version = ++detailVersion;
  state.detail = null;
  state.activeTurn = null;
  state.renderedMessages = MSG_PAGE_SIZE;
  $('reader-find').value = '';
  $('reader-title').textContent = 'Opening session…';
  for (const k of ['meta', 'actions', 'messages', 'reader-note', 'reader-outline-list']) $(k).replaceChildren();
  $('usage').hidden = $('options').hidden = $('reader-outline').hidden = $('reader-tree').hidden = $('reader-annotation').hidden = true;
  $('usage').open = false;
  setReaderMode('full');
  if (!$('reader').open) $('reader').showModal();
  $('reader').scrollTop = 0;

  try {
    const data = await (await request('sessions/' + encodeURIComponent(id))).json();
    if (version !== detailVersion) return;
    state.detail = data;
    const s = data.session;
    $('reader-title').textContent = data.annotation?.customTitle || s.title || 'Untitled session';
    const costText = data.metrics?.costUsd != null ? fmtCost(data.metrics.costUsd) : null;
    $('meta').textContent = [label(s.agent), s.cwd || s.projectRoot || s.projectName, s.gitBranch, s.model, costText, day.format(s.updatedAt)].filter(Boolean).join(' / ');
    renderTreeBar(data);
    renderAnnotationBar(data.annotation);
    const resumeLabel = s.agent === 'agy' ? 'Copy session ID' : 'Copy resume command';
    $('actions').innerHTML =
      '<button type="button" data-copy="handoff">Copy handoff</button>' +
      '<button type="button" data-copy="full">Copy Markdown</button>' +
      (s.resumeCmd || s.externalId ? `<button type="button" data-copy="resumeCmd">${resumeLabel}</button>` : '') +
      (s.sourcePath ? '<button type="button" data-copy="sourcePath">Copy file path</button>' : '');
    const usage = Object.entries(s.tokensByModel || {}).filter(([, t]) => Number.isFinite(t) && t > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    $('usage').hidden = !usage.length;
    $('usage').querySelector('ul').innerHTML = usage.map(([model, tokens]) => `<li>${escapeHtml(model)}: ${count(tokens)} tokens</li>`).join('');
    $('options').hidden = false;
    $('reader-outline').hidden = !(data.outline?.length > 1);
    $('reader-outline-list').innerHTML = (data.outline || []).map(o =>
      `<li><button type="button" data-outline-idx="${o.messageIndex}">#${o.seq + 1} ${escapeHtml(o.preview)}</button></li>`
    ).join('');
    renderMessages(scrollToIndex);
    syncUrl();
  } catch {
    if (version === detailVersion) $('reader-title').textContent = 'Could not open this session. Close and try again.';
  }
}

async function openTurn(sessionId, seq, rev) {
  const version = ++detailVersion;
  state.activeTurn = null;
  $('reader-title').textContent = 'Loading turn…';
  $('meta').textContent = '';
  $('actions').replaceChildren();
  $('usage').hidden = $('options').hidden = $('reader-outline').hidden = $('reader-tree').hidden = $('reader-annotation').hidden = true;
  setReaderMode('turn');
  if (!$('reader').open) $('reader').showModal();
  $('reader').scrollTop = 0;

  try {
    const qs = rev ? `?rev=${encodeURIComponent(rev)}` : '';
    const r = await fetch(`${api}sessions/${encodeURIComponent(sessionId)}/turns/${seq}${qs}`);
    if (version !== detailVersion) return;
    if (r.status === 409 && rev) {
      const err = await r.json();
      $('reader-title').textContent = 'Session updated since indexed';
      $('turn-meta').textContent = `Revision mismatch. Refreshing turn with latest revision (${err.currentRev || 'current'})…`;
      return openTurn(sessionId, seq, undefined);
    }
    if (!r.ok) throw new Error('Turn load failed');
    const turn = await r.json();
    state.activeTurn = turn;
    $('reader-title').textContent = turn.sessionTitle || 'Untitled session';
    $('meta').textContent = [label(turn.agent), turn.projectRoot || turn.cwd, day.format(turn.createdAt)].filter(Boolean).join(' / ');
    $('turn-meta').textContent = `Turn #${turn.ref.seq + 1} · ${turn.replyState.replace('_', ' ')} · ${turn.toolCallCount} tool calls (${turn.toolErrorCount} errors)${turn.truncated ? ' · truncated' : ''}`;
    $('turn-assistant-label').textContent = label(turn.agent);
    $('turn-question').innerHTML = renderMarkdownSafe(turn.question);
    $('turn-reply').innerHTML = turn.reply ? renderMarkdownSafe(turn.reply) : `<p class="muted-note">No assistant text reply (${escapeHtml(turn.replyState)}).</p>`;
    $('turn-prev').disabled = turn.previousSeq === null;
    $('turn-next').disabled = turn.nextSeq === null;
    syncUrl();
  } catch {
    if (version === detailVersion) $('reader-title').textContent = 'Could not load this turn.';
  }
}

$('reader').onclose = () => {
  detailVersion++;
  state.detail = null;
  state.activeTurn = null;
  $('messages').replaceChildren();
  syncUrl({ session: '', turn: '' });
};
$('tools').onchange = $('thinking').onchange = () => renderMessages();
$('reader-find').oninput = () => renderMessages();
$('reader-load-more').onclick = () => { state.renderedMessages += MSG_PAGE_SIZE; renderMessages(); };
$('reader-outline-list').onclick = e => {
  const b = e.target.closest('[data-outline-idx]');
  if (b) renderMessages(Number(b.dataset.outlineIdx));
};
$('reader-tree').onclick = e => {
  const b = e.target.closest('[data-jump-session]');
  if (b) openSession(b.dataset.jumpSession);
};
$('ann-star').onclick = () => {
  const next = $('ann-star').getAttribute('aria-pressed') !== 'true';
  $('ann-star').setAttribute('aria-pressed', String(next));
  $('ann-star').textContent = next ? '★ Starred' : '☆ Star';
  if (state.detail?.session?.id) saveAnnotation(state.detail.session.id);
};
for (const id of ['ann-tags', 'ann-note']) {
  $(id).oninput = () => {
    clearTimeout(annSaveTimer);
    if (state.detail?.session?.id) {
      annSaveTimer = setTimeout(() => saveAnnotation(state.detail.session.id), 600);
    }
  };
}
$('toggle-reader-mode').onclick = () => {
  if (!$('turn-view').hidden && state.activeTurn) {
    openSession(state.activeTurn.ref.sessionId, state.activeTurn.messageIndex);
  } else if (state.activeTurn) {
    setReaderMode('turn');
  }
};
$('turn-prev').onclick = () => { if (state.activeTurn?.previousSeq !== null) openTurn(state.activeTurn.ref.sessionId, state.activeTurn.previousSeq, state.activeTurn.ref.rev); };
$('turn-next').onclick = () => { if (state.activeTurn?.nextSeq !== null) openTurn(state.activeTurn.ref.sessionId, state.activeTurn.nextSeq, state.activeTurn.ref.rev); };
$('turn-copy').onclick = async () => {
  if (!state.activeTurn) return;
  try {
    const md = await (await request(`sessions/${encodeURIComponent(state.activeTurn.ref.sessionId)}/turns/${state.activeTurn.ref.seq}?format=markdown`)).text();
    await copy(md, 'Turn Markdown');
  } catch { notice('Turn export failed.'); }
};
$('turn-open-full').onclick = () => {
  if (state.activeTurn) openSession(state.activeTurn.ref.sessionId, state.activeTurn.messageIndex);
};
$('actions').onclick = async e => {
  const k = e.target.dataset.copy, s = state.detail?.session;
  if (!k || !s) return;
  if (k === 'full' || k === 'handoff') {
    try { await copy(await (await request('sessions/' + encodeURIComponent(s.id) + '/export?mode=' + k)).text(), k === 'full' ? 'Markdown' : 'Handoff'); }
    catch { notice('Export failed. Try again.'); }
  } else if (k === 'resumeCmd' && s.agent === 'agy') {
    await copy(s.externalId, 'Session ID');
  } else {
    await copy(s[k], k === 'resumeCmd' ? 'Resume command' : 'File path');
  }
};
$('messages').onclick = e => {
  if (e.target.matches('.code-copy')) copy(e.target.closest('.code-wrap').querySelector('code').textContent, 'Code');
  if (e.target.hasAttribute('data-message')) {
    const m = state.detail.messages[e.target.dataset.message];
    copy(m.text || m.thinking || JSON.stringify(m.toolCalls), 'Message');
  }
};

// ── Index controls ──
$('query').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(refilter, 180); };
$('range').onchange = refilter;
$('sort').onchange = () => { state.sort = $('sort').value; refilter(); };
$('show-children').onchange = () => { state.showChildren = $('show-children').checked; refilter(); };
$('starred-only').onclick = () => {
  state.starredOnly = !state.starredOnly;
  $('starred-only').setAttribute('aria-pressed', String(state.starredOnly));
  refilter();
};
$('project-search').oninput = drawProjects;
$('agents').onclick = e => { const b = e.target.closest('[data-agent]'); if (b) { state.agent = b.dataset.agent; drawAgents(); $('agents').querySelector('[aria-pressed=true]').focus(); refilter(); } };
$('projects').onclick = e => { const b = e.target.closest('[data-project]'); if (b) { state.project = b.dataset.project; drawProjects(); $('projects').querySelector('[aria-pressed=true]').focus(); refilter(); } };
$('reset').onclick = () => {
  state.agent = state.project = $('query').value = $('project-search').value = '';
  state.starredOnly = state.showChildren = false;
  state.sort = 'updated';
  $('range').value = 'all'; $('sort').value = 'updated'; $('show-children').checked = false;
  $('starred-only').setAttribute('aria-pressed', 'false');
  drawAgents(); drawProjects(); refilter();
};
$('more').onclick = () => sessions(true);
$('list').onclick = e => {
  const row = e.target.closest('[data-index]');
  if (row) openSession(state.items[row.dataset.index].id);
  else if (e.target.id === 'retry') sessions();
};

// ── Route map (full GET /api/routes) ──
function buildStopsFromRoutes(lines) {
  const projects = new Map();
  for (const l of lines) {
    const key = l.projectRoot || l.cwd || l.projectName;
    if (!key || !Object.hasOwn(agents, l.agent)) continue;
    if (!projects.has(key)) {
      projects.set(key, {
        key,
        name: l.projectName || key.split('/').filter(Boolean).pop() || key,
        source: l.projectSource || '',
        lines: new Map(),
        latestByAgent: [],
        costUsd: null,
        totalCount: 0,
      });
    }
    const p = projects.get(key);
    p.lines.set(l.agent, (p.lines.get(l.agent) || 0) + l.count);
    p.totalCount += l.count;
    if (l.costUsd != null) p.costUsd = (p.costUsd ?? 0) + l.costUsd;
    p.latestByAgent.push({ agent: l.agent, ...l.latest });
  }
  for (const p of projects.values()) {
    p.latestByAgent.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return [...projects.values()].sort((a, b) => b.lines.size - a.lines.size || b.totalCount - a.totalCount || a.key.localeCompare(b.key));
}

const visibleStops = () => {
  const q = $('map-search').value.trim().toLowerCase();
  return stops.filter(p => ($('scope').value === 'all' || p.lines.size > 1) && (!q || (p.name + ' ' + p.key).toLowerCase().includes(q)));
};
const currentStop = () => stops.find(p => p.key === selectedStop);
function stopTour() {
  clearInterval(tourTimer); tourTimer = 0;
  $('tour').innerHTML = '<span aria-hidden="true">▶</span> Play tour';
  $('tour').setAttribute('aria-pressed', 'false');
}

function drawMap() {
  const all = visibleStops();
  mapPage = Math.max(0, Math.min(mapPage, Math.ceil(all.length / stopsPerPage) - 1));
  const offset = mapPage * stopsPerPage, page = all.slice(offset, offset + stopsPerPage);
  $('trail-section').hidden = $('map-layout').hidden = !page.length;
  $('map-status').hidden = !!page.length;
  $('tour').disabled = all.length < 2;
  if (!page.length) {
    stopTour();
    $('map-status').textContent = stops.length ? 'No matching projects. Try All projects or clear the filter.' : 'No mapped projects yet.';
    return;
  }
  const p = page.find(x => x.key === selectedStop) || page[0];
  selectedStop = p.key;
  if (!p.lines.has(selectedLine)) selectedLine = '';
  $('map-prev').disabled = !mapPage;
  $('map-next').disabled = offset + page.length >= all.length;
  $('map-page').textContent = `${offset + 1}–${offset + page.length} of ${all.length}`;
  drawPlot(page);
  drawSpot(p);
  drawTrail(p);
}

function drawPlot(page) {
  const svg = $('plot'), width = Math.max(254, Math.round(svg.getBoundingClientRect().width)), h = 260;
  const compact = width < 490, left = compact ? 75 : 108, right = width - (compact ? Math.min(132, width * .36) : Math.min(206, width * .29));
  const gap = right - left, keys = Object.keys(agents), ys = i => 32 + i * 65, yp = i => page.length === 1 ? h / 2 : 25 + i * (h - 50) / (page.length - 1);
  const paths = [], signals = [], inputs = [], outputs = [];
  for (const [ai, a] of keys.entries()) {
    const y = ys(ai), tone = routeColors[a];
    const first = page.findIndex(p => p.lines.has(a));
    const active = page.find(p => p.key === selectedStop)?.lines.has(a) && (!selectedLine || selectedLine === a);
    inputs.push(`<g class="port ${active ? 'lit' : ''}" style="--line:${tone}" ${first < 0 ? 'opacity=".45"' : `role="button" tabindex="0" data-line="${a}" aria-label="Inspect ${label(a)} sessions"`}><rect x="0" y="${y - 17}" width="${left + 3}" height="34" rx="8"/><circle cx="13" cy="${y}" r="8"/><text class="glyph" x="13" y="${y + 4}" text-anchor="middle">${agents[a][1]}</text><text x="27" y="${y + 4}">${label(a)}</text></g>`);
    for (const [i, p] of page.entries()) {
      if (!p.lines.has(a)) continue;
      const target = yp(i), lit = p.key === selectedStop && (!selectedLine || selectedLine === a);
      const d = `M ${left - 3} ${y} C ${left + gap * .4} ${y}, ${right - gap * .42} ${target}, ${right} ${target}`;
      const el = `<g class="edge ${lit ? 'lit' : ''}" data-stop="${i}" data-line="${a}" style="--line:${tone}"><title>${escapeHtml(label(a) + ' / ' + p.name + ': ' + p.lines.get(a) + ' sessions')}</title><path class="rail" d="${d}"/>${lit ? `<path class="signal" pathLength="100" d="${d}"/>` : ''}<path class="hit" d="${d}"/></g>`;
      (lit ? signals : paths).push(el);
    }
  }
  page.forEach((p, i) => {
    const y = yp(i), active = p.key === selectedStop, available = width - right - 29, size = compact ? 11 : 13;
    const max = Math.max(5, Math.floor(available / (size * .58))), short = p.name.length > max ? p.name.slice(0, max - 1) + '…' : p.name;
    outputs.push(`<g class="destination ${active ? 'lit' : ''}" role="button" tabindex="0" data-stop="${i}" aria-label="Inspect ${escapeHtml(p.key)}" aria-pressed="${active}"><title>${escapeHtml(p.key)}</title><rect x="${right - 9}" y="${y - 20}" width="${width - right + 7}" height="40" rx="10"/><circle cx="${right}" cy="${y}" r="5"/><text x="${right + 12}" y="${y - 1}" font-size="${size}">${escapeHtml(short)}</text><text x="${right + 12}" y="${y + 13}" class="station-caption">${p.lines.size} ${p.lines.size === 1 ? 'agent' : 'agents'} · ${count(p.totalCount)}</text></g>`);
  });
  svg.setAttribute('viewBox', `0 0 ${width} ${h}`);
  svg.innerHTML = paths.join('') + signals.join('') + inputs.join('') + outputs.join('');
}

function drawSpot(p) {
  $('spot-name').textContent = p.name;
  $('spot-path').textContent = p.key;
  $('spot-path').title = p.key;
  const srcMap = { tools: 'inferred', prompt: 'inferred', general: 'general', scratch: 'scratch' };
  const srcTag = srcMap[p.source];
  $('spot-source').hidden = !srcTag;
  $('spot-source').textContent = srcTag || '';
  $('spot-count').textContent = `${count(p.totalCount)} sessions${p.costUsd != null ? ` · ${fmtCost(p.costUsd)} reported` : ''}`;
  $('spot-lines').innerHTML = [...p.lines].sort((a, b) => b[1] - a[1]).map(([a, n]) =>
    `<button type="button" class="line-meter" data-line="${a}" style="--line:${routeColors[a]};--length:${100 * n / p.totalCount}%" aria-pressed="${a === selectedLine}"><span>${label(a)}</span><i aria-hidden="true"></i><b>${count(n)}</b></button>`
  ).join('');
  const s = p.latestByAgent.find(x => !selectedLine || x.agent === selectedLine);
  if (s) {
    $('recent').innerHTML = `<small>Latest ${selectedLine ? label(selectedLine) + ' ' : ''}conversation</small><button type="button" class="latest" title="${escapeHtml(s.title)}">${escapeHtml(s.title || 'Untitled session')}</button>`;
    $('recent').querySelector('button').onclick = () => { stopTour(); openSession(s.id); };
  }
  $('open-index').textContent = selectedLine ? `Browse ${label(selectedLine)} sessions` : 'Browse project sessions';
}

function drawTrail(project) {
  const sessions = [...project.latestByAgent].reverse();
  $('trail-caption').textContent = `Latest session per agent in ${project.name}, from oldest update to newest.`;
  $('trail').innerHTML = sessions.map((s, i) =>
    `<li style="--line:${routeColors[s.agent]}"><button type="button" data-trail="${i}" title="${escapeHtml(s.title)}"><span class="trail-head">${mark(s.agent)}<b>${label(s.agent)}</b></span><time>${day.format(s.updatedAt)}</time><span class="trail-title">${escapeHtml(s.title || 'Untitled session')}</span></button></li>`
  ).join('');
  $('trail').onclick = e => {
    const b = e.target.closest('[data-trail]');
    if (b) { stopTour(); openSession(sessions[b.dataset.trail].id); }
  };
}

async function loadMap() {
  stopTour();
  $('refresh-map').disabled = true;
  $('map-scope').textContent = 'Loading all indexed project routes…';
  try {
    const data = await (await request('routes')).json();
    stops = buildStopsFromRoutes(data.lines || []);
    if (!stops.some(p => p.lines.size > 1)) $('scope').value = 'all';
    $('map-scope').textContent = `${count(data.indexedTotal)} indexed top-level sessions across ${count(stops.length)} projects (${count(data.unmappedCount)} unmapped). Updated ${clock.format(Date.now())}.`;
    drawMap();
  } catch {
    if (!stops.length) { $('map-status').hidden = false; $('map-status').textContent = 'Could not load routes. Use Update map to retry.'; }
    $('map-scope').textContent = stops.length ? 'Update failed. Showing previous map.' : 'The session index is still available.';
  } finally {
    $('refresh-map').disabled = false;
  }
}

// ── Prompts, Skills & Templates ──
function drawPromptAgents() {
  $('prompt-agents').innerHTML = ['', ...Object.keys(agents)].map(k =>
    `<button type="button" class="agent" data-prompt-agent="${k}" aria-pressed="${k === state.promptAgent}">${k ? mark(k) : ''}${k ? label(k) : 'All agents'}</button>`
  ).join('');
}

function promptParams(append) {
  const range = $('prompt-range').value;
  const p = new URLSearchParams({ limit: 50, offset: append ? state.promptItems.length : 0, topLimit: 20, kind: state.promptKind });
  if (state.promptAgent) p.set('agent', state.promptAgent);
  if (state.promptProject) p.set('project', state.promptProject);
  if ($('prompt-query').value.trim()) p.set('q', $('prompt-query').value.trim());
  if (range !== 'all') p.set('from', range === 'today' ? new Date().setHours(0, 0, 0, 0) : Date.now() - Number(range) * 86400000);
  return p;
}

function drawTopPrompts() {
  const max = state.topPrompts[0]?.count || 1;
  $('top-prompt-count').textContent = count(state.topPrompts.length);
  $('top-prompts').innerHTML = state.topPrompts.map((p, i) =>
    `<li class="top-prompt-item"><span class="top-rank">#${i + 1}</span><div class="top-prompt-main"><button type="button" class="top-prompt-btn" data-top-idx="${i}" title="${escapeHtml(p.text)}">${escapeHtml(p.text)}</button><div class="top-prompt-meta"><i class="top-bar" style="--pct:${Math.round(100 * p.count / max)}%" aria-hidden="true"></i><span>${count(p.count)}×</span><span>${count(p.sessionCount)} ${p.sessionCount === 1 ? 'session' : 'sessions'}</span></div></div><div class="btn-col"><button type="button" class="prompt-copy" data-top-copy="${i}">Copy</button><button type="button" class="prompt-copy" data-top-save="${i}">Save</button></div></li>`
  ).join('') || '<li class="empty">No prompts found yet.</li>';
}

function drawPromptList(total) {
  const now = day.format(Date.now());
  let prev = '';
  $('prompt-list').innerHTML = state.promptItems.map((p, i) => {
    const date = day.format(p.createdAt);
    const heading = prev !== date ? `<h3 class="date-head">${date === now ? 'Today' : date}<small>Prompt time</small></h3>` : '';
    prev = date;
    const tagBadge = p.tag ? `<span class="badge">${escapeHtml(p.tag)}</span>` : (p.kind !== 'substantive' ? `<span class="badge subtle">${escapeHtml(p.kind)}</span>` : '');
    return `${heading}<div class="prompt-row">${mark(p.agent)}<button type="button" class="prompt-row-open" data-prompt-idx="${i}"><span class="prompt-text">${escapeHtml(p.text)}</span><span class="session-meta"><b>${label(p.agent)}</b><span aria-hidden="true">/</span><span class="loc">${escapeHtml(p.projectName || p.cwd || 'No project')}</span><span aria-hidden="true">/</span><span class="loc">${escapeHtml(p.sessionTitle || 'Untitled session')}</span>${tagBadge}</span></button><div class="prompt-row-side"><time>${clock.format(p.createdAt)}</time><button type="button" class="prompt-copy" data-prompt-copy="${i}">Copy</button><button type="button" class="prompt-copy" data-prompt-save="${i}">Save template</button></div></div>`;
  }).join('') || '<p class="empty">No prompts found. Try another search or clear the filters.</p>';
  $('prompt-matches').textContent = count(total);
  $('prompt-more').hidden = state.promptItems.length >= total;
}

async function loadPrompts(append = false) {
  const v = ++promptVersion;
  $('prompt-reset').hidden = !state.promptAgent && !state.promptProject && !$('prompt-query').value && $('prompt-range').value === 'all' && state.promptKind === 'substantive';
  try {
    const data = await (await request('prompts?' + promptParams(append))).json();
    if (v !== promptVersion) return;
    state.promptLoaded = true;
    state.topPrompts = data.top;
    state.promptItems = append ? [...state.promptItems, ...data.items] : data.items;
    drawTopPrompts();
    drawPromptList(data.total);
    if (state.promptTab === 'skills') loadSkills();
    if (state.promptTab === 'templates') loadTemplates();
  } catch {
    if (v !== promptVersion) return;
    $('prompt-list').innerHTML = '<p class="empty">Could not load prompts. <button type="button" id="prompt-retry">Try again</button></p>';
    $('prompt-more').hidden = true;
  }
}

async function loadSkills() {
  try {
    const p = new URLSearchParams();
    if (state.promptAgent) p.set('agent', state.promptAgent);
    if (state.promptProject) p.set('project', state.promptProject);
    const data = await (await request('prompts/skills?' + p)).json();
    state.skills = data.items || [];
    $('skills-count').textContent = count(state.skills.length);
    $('skills-list').innerHTML = state.skills.map(s =>
      `<li class="top-prompt-item"><span class="badge">${escapeHtml(s.kind)}</span><div class="top-prompt-main"><strong>${escapeHtml(s.tag)}</strong><div class="top-prompt-meta"><span>${count(s.count)}×</span><span>${count(s.sessionCount)} sessions</span><span>${count(s.projectCount)} projects</span></div></div></li>`
    ).join('') || '<li class="empty">No skills or commands recorded yet.</li>';
  } catch { $('skills-list').innerHTML = '<li class="empty">Could not load skills.</li>'; }
}

async function loadTemplates() {
  try {
    const data = await (await request('templates')).json();
    state.templates = data.items || [];
    $('templates-count').textContent = count(state.templates.length);
    $('templates-list').innerHTML = state.templates.map((t, i) =>
      `<div class="template-card"><h4>${escapeHtml(t.title)}</h4><p>${escapeHtml(t.body)}</p><div class="template-actions"><span>Used ${count(t.useCount)}×</span><button type="button" class="prompt-copy" data-tpl-copy="${i}">Copy</button><button type="button" class="prompt-copy" data-tpl-del="${escapeHtml(t.id)}">Delete</button></div></div>`
    ).join('') || '<p class="empty">No saved templates yet. Click "Save template" on any prompt.</p>';
  } catch { $('templates-list').innerHTML = '<p class="empty">Could not load templates.</p>'; }
}

async function savePromptAsTemplate(text, sourceSessionId = null) {
  const title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Prompt template';
  try {
    await request('templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, body: text, sourceSessionId }),
    });
    notice('Saved to templates');
    if (state.promptTab === 'templates') loadTemplates();
  } catch { notice('Could not save template.'); }
}

function refilterPrompts() {
  clearTimeout(promptSearchTimer);
  syncUrl();
  loadPrompts();
}

// ── Insights ──
function insightsParams() {
  const p = new URLSearchParams();
  if ($('insights-agent').value) p.set('agent', $('insights-agent').value);
  const r = $('insights-range').value;
  if (r !== 'all') p.set('from', String(Date.now() - Number(r) * 86400000));
  return p;
}

function drawDailyChart() {
  const series = state.dailySeries;
  if (!series.length) { $('daily-chart').innerHTML = '<p class="empty">No usage events in this window.</p>'; return; }
  const metric = state.dailyMetric;
  const w = 780, h = 180, padL = 48, padB = 24, padT = 10, plotW = w - padL - 10, plotH = h - padT - padB;
  const vals = series.map(d => metric === 'cost' ? (d.costUsd ?? 0) : metric === 'output' ? d.output : d.sessions);
  const maxVal = Math.max(...vals, 1e-6);
  const barW = Math.max(3, Math.floor(plotW / series.length) - 2);
  const order = Object.keys(agents);

  const bars = series.map((d, idx) => {
    const x = padL + idx * (plotW / series.length);
    let yCur = padT + plotH;
    const segs = order.map(a => {
      const part = d.byAgent?.[a];
      const v = !part ? 0 : metric === 'cost' ? (part.costUsd ?? 0) : metric === 'output' ? part.output : part.sessions;
      if (v <= 0) return '';
      const bh = (v / maxVal) * plotH;
      yCur -= bh;
      return `<rect x="${x.toFixed(1)}" y="${yCur.toFixed(1)}" width="${barW}" height="${Math.max(1, bh).toFixed(1)}" fill="${routeColors[a]}" rx="1"><title>${escapeHtml(`${d.day} · ${label(a)}: ${metric === 'cost' ? fmtCost(v) : count(v)}`)}</title></rect>`;
    }).join('');
    const lbl = idx === 0 || idx === series.length - 1 || idx === Math.floor(series.length / 2)
      ? `<text x="${(x + barW / 2).toFixed(1)}" y="${h - 6}" text-anchor="middle">${d.day.slice(5)}</text>` : '';
    return segs + lbl;
  }).join('');

  const topLabel = metric === 'cost' ? fmtCost(maxVal) : count(Math.round(maxVal));
  $('daily-chart').innerHTML = `<svg class="svg-chart" viewBox="0 0 ${w} ${h}"><text x="${padL - 6}" y="${padT + 9}" text-anchor="end">${topLabel}</text><text x="${padL - 6}" y="${padT + plotH}" text-anchor="end">0</text><line x1="${padL}" y1="${padT + plotH}" x2="${w - 10}" y2="${padT + plotH}" stroke="#dce1ea"/>${bars}</svg>`;
}

function drawHeatmap(data) {
  const dailyMap = new Map((data.daily || []).map(d => [d.day, d.prompts]));
  const maxD = Math.max(...dailyMap.values(), 1);
  const cells = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const totalDays = 180;
  for (let i = totalDays - 1; i >= 0; i--) {
    const dt = new Date(today.getTime() - i * 86400000);
    const dk = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    const v = dailyMap.get(dk) || 0;
    const col = Math.floor((totalDays - 1 - i) / 7);
    const row = dt.getDay();
    const alpha = v === 0 ? 0.08 : 0.25 + 0.75 * Math.min(1, v / maxD);
    cells.push(`<rect x="${col * 13}" y="${row * 13}" width="11" height="11" rx="2" fill="rgba(57,77,193,${alpha.toFixed(2)})"><title>${dk}: ${v} prompts</title></rect>`);
  }
  const cols = Math.ceil(totalDays / 7);
  $('activity-heatmap').innerHTML = `<svg class="svg-chart" viewBox="0 0 ${cols * 13} ${7 * 13}">${cells.join('')}</svg>`;

  const matrix = data.weekHour || [];
  let maxW = 1;
  for (const r of matrix) for (const v of r) if (v > maxW) maxW = v;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const wCells = [];
  for (let r = 0; r < 7; r++) {
    wCells.push(`<text x="26" y="${r * 16 + 12}" text-anchor="end">${days[r]}</text>`);
    for (let c = 0; c < 24; c++) {
      const v = matrix[r]?.[c] || 0;
      const alpha = v === 0 ? 0.08 : 0.25 + 0.75 * (v / maxW);
      wCells.push(`<rect x="${32 + c * 14}" y="${r * 16 + 2}" width="12" height="13" rx="2" fill="rgba(34,134,105,${alpha.toFixed(2)})"><title>${days[r]} ${c}:00 — ${v} prompts</title></rect>`);
    }
  }
  $('weekhour-heatmap').innerHTML = `<svg class="svg-chart" viewBox="0 0 ${32 + 24 * 14} ${7 * 16 + 4}">${wCells.join('')}</svg>`;
}

async function loadOverview() {
  const qs = insightsParams();
  const [ov, daily, heat, models] = await Promise.all([
    request('analytics/overview?' + qs).then(r => r.json()),
    request('analytics/daily?' + qs).then(r => r.json()),
    request('analytics/heatmap?' + qs).then(r => r.json()),
    request('analytics/models?' + qs).then(r => r.json()),
  ]);
  $('kpi-grid').innerHTML = [
    ['Sessions', `${count(ov.topLevelSessions)}`, `${count(ov.childSessions)} child sessions`],
    ['Substantive prompts', count(ov.substantivePrompts), `${count(ov.linesAdded)} / -${count(ov.linesRemoved)} lines`],
    ['Reported cost', fmtCost(ov.reportedCostUsd), `${ov.costCoveragePct}% sessions report cost`],
    ['Cache hit rate', `${ov.cacheHitRatePct}%`, `${count(ov.tokens.output)} output tokens`],
    ['Tool error rate', `${ov.toolErrorRatePct}%`, `${count(ov.toolErrors)} / ${count(ov.toolCalls)} calls`],
  ].map(([lbl, val, sub]) => `<div class="kpi-card"><div class="kpi-label">${lbl}</div><div class="kpi-val">${val}</div><div class="kpi-sub">${sub}</div></div>`).join('');

  state.dailySeries = daily.series || [];
  drawDailyChart();
  drawHeatmap(heat);

  $('models-table').innerHTML = `<table class="data-table"><thead><tr><th>Model</th><th>Sess</th><th>Calls</th><th>Output</th><th>Cache %</th><th>Cost</th><th>Err %</th></tr></thead><tbody>${(models.models || []).map(m =>
    `<tr><td>${escapeHtml(m.model)}</td><td>${count(m.sessions)}</td><td>${count(m.calls)}</td><td>${count(m.output)}</td><td>${m.cacheHitRatePct}%</td><td>${fmtCost(m.costUsd)}</td><td>${m.toolErrorRatePct}%</td></tr>`
  ).join('') || '<tr><td colspan="7">No usage data</td></tr>'}</tbody></table>`;

  $('top-cost-list').innerHTML = (ov.topCostSessions || []).map(s =>
    `<div class="simple-row"><button type="button" class="row-btn" data-open-sess="${escapeHtml(s.id)}">${escapeHtml(s.title)}</button><span class="badge cost">${fmtCost(s.costUsd)}</span></div>`
  ).join('') || '<p class="empty">No reported costs in this window.</p>';
}

async function loadToolsAndFriction() {
  const qs = insightsParams();
  const [tools, friction, files] = await Promise.all([
    request('analytics/tools?' + qs).then(r => r.json()),
    request('analytics/friction?' + qs).then(r => r.json()),
    request('files?' + qs).then(r => r.json()),
  ]);
  $('tools-kind-table').innerHTML = `<table class="data-table"><thead><tr><th>Kind</th><th>Calls</th><th>Errors</th><th>Err %</th></tr></thead><tbody>${(tools.byKind || []).map(t =>
    `<tr><td>${escapeHtml(t.kind)}</td><td>${count(t.calls)}</td><td>${count(t.errors)}</td><td>${t.errorRatePct}%</td></tr>`
  ).join('')}</tbody></table>`;
  $('tools-fail-table').innerHTML = `<table class="data-table"><thead><tr><th>Target</th><th>Name</th><th>Errors</th><th>Err %</th></tr></thead><tbody>${(tools.topFailingTargets || []).map(t =>
    `<tr><td>${escapeHtml(t.target)}</td><td>${escapeHtml(t.name)}</td><td>${count(t.errors)}</td><td>${t.errorRatePct}%</td></tr>`
  ).join('') || '<tr><td colspan="4">No failing targets</td></tr>'}</tbody></table>`;
  $('tools-name-table').innerHTML = `<table class="data-table"><thead><tr><th>Tool</th><th>Kind</th><th>Calls</th><th>Err %</th></tr></thead><tbody>${(tools.byName || []).map(t =>
    `<tr><td>${escapeHtml(t.name)}</td><td>${escapeHtml(t.kind)}</td><td>${count(t.calls)}</td><td>${t.errorRatePct}%</td></tr>`
  ).join('')}</tbody></table>`;
  $('friction-list').innerHTML = (friction.items || []).slice(0, 15).map(f =>
    `<div class="simple-row"><button type="button" class="row-btn" data-open-sess="${escapeHtml(f.sessionId)}">${escapeHtml(f.title)}</button><span class="badge err">score ${f.score}</span></div>`
  ).join('') || '<p class="empty">No friction signals detected.</p>';
  $('hotspot-files').innerHTML = `<table class="data-table"><thead><tr><th>File</th><th>R</th><th>E</th><th>W</th><th>Sessions</th><th>Agents</th></tr></thead><tbody>${(files.files || []).map(f =>
    `<tr><td><button type="button" class="row-btn" data-file-path="${escapeHtml(f.path)}">${escapeHtml(f.path)}</button></td><td>${f.reads}</td><td>${f.edits}</td><td>${f.writes}</td><td>${f.sessionCount}</td><td>${escapeHtml((f.agents || []).join(', '))}</td></tr>`
  ).join('') || '<tr><td colspan="6">No file targets recorded</td></tr>'}</tbody></table>`;
}

async function loadArena() {
  const qs = insightsParams();
  const data = await (await request('analytics/arena?' + qs)).json();
  const groups = data.groups || [];
  $('arena-list').innerHTML = groups.map(g =>
    `<div class="arena-card" data-arena-key="${escapeHtml(g.key)}"><header><div><p class="arena-prompt">${escapeHtml(g.promptPreview)}</p><span class="muted-note">${count(g.sessionCount)} sessions · ${count(g.modelCount)} model(s) · ${day.format(g.latestUpdatedAt)}</span></div><button type="button" class="secondary-btn" data-arena-expand="${escapeHtml(g.key)}">Compare</button></header><div class="arena-detail" hidden></div></div>`
  ).join('') || '<p class="empty">No repeated opening prompts found across multiple top-level sessions.</p>';
}

async function loadHealth() {
  const h = await (await request('health/data')).json();
  $('health-panel').innerHTML = `
    <div class="insight-card">
      <h3>Index &amp; parser status</h3>
      <p class="muted-note">Parser v${h.parserVersion} · index.db: ${fmtBytes(h.dbSizeBytes)} · user.db: ${fmtBytes(h.userDbSizeBytes)} · Scanning: ${h.scanStatus?.running ? `${h.scanStatus.done}/${h.scanStatus.total}` : 'idle'}</p>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Agent</th><th>Indexed</th><th>Unupgraded</th><th>Bad lines</th><th>Latest version</th><th>Watch dir</th></tr></thead><tbody>${(h.agents || []).map(a =>
        `<tr><td>${label(a.agent)}</td><td>${count(a.indexed)}</td><td>${count(a.unupgraded)}</td><td>${count(a.badLines)}</td><td>${escapeHtml(a.latestVersion || '—')}</td><td>${a.dirs.map(d => `${d.exists ? '✓' : '×'} ${escapeHtml(d.path)}`).join('<br>')}</td></tr>`
      ).join('')}</tbody></table></div>
    </div>
    <div class="insight-card">
      <h3>Top unknown record types</h3>
      ${(h.unknownTypesTop || []).length ? `<table class="data-table"><thead><tr><th>Type</th><th>Count</th></tr></thead><tbody>${h.unknownTypesTop.map(u => `<tr><td>${escapeHtml(u.type)}</td><td>${count(u.count)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted-note">None detected.</p>'}
    </div>`;
}

async function loadInsightsSection(tab = state.insightsTab) {
  try {
    if (tab === 'overview') await loadOverview();
    else if (tab === 'tools') await loadToolsAndFriction();
    else if (tab === 'arena') await loadArena();
    else if (tab === 'health') await loadHealth();
  } catch {
    notice('Could not load insights data.');
  }
}

// ── Navigation & Events ──
function showWorkspace(view) {
  state.view = view;
  for (const [k, tabId, viewId] of [
    ['map', 'map-tab', 'route-view'],
    ['index', 'index-tab', 'index-view'],
    ['prompts', 'prompts-tab', 'prompts-view'],
    ['insights', 'insights-tab', 'insights-view'],
  ]) {
    const active = view === k;
    $(viewId).hidden = !active;
    $(tabId).setAttribute('aria-pressed', String(active));
  }
  if (view !== 'map') stopTour(); else if (stops.length) drawMap();
  if (view === 'prompts' && !state.promptLoaded) loadPrompts();
  if (view === 'insights') loadInsightsSection(state.insightsTab);
  syncUrl();
}

$('map-tab').onclick = () => showWorkspace('map');
$('index-tab').onclick = () => showWorkspace('index');
$('prompts-tab').onclick = () => showWorkspace('prompts');
$('insights-tab').onclick = () => showWorkspace('insights');
$('footer-health-btn').onclick = () => {
  state.insightsTab = 'health';
  document.querySelectorAll('[data-itab]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.itab === 'health')));
  for (const t of ['overview', 'tools', 'arena', 'health']) $(`itab-${t}`).hidden = t !== 'health';
  showWorkspace('insights');
};

$('refresh-map').onclick = loadMap;
$('map-search').oninput = () => { mapPage = 0; drawMap(); };
$('scope').onchange = () => { stopTour(); mapPage = 0; selectedLine = ''; drawMap(); };
for (const [id, step] of [['map-prev', -1], ['map-next', 1]]) {
  $(id).onclick = () => { stopTour(); mapPage += step; selectedLine = ''; drawMap(); };
}
$('plot').onclick = e => {
  const g = e.target.closest('[data-stop],[data-line]'); if (!g) return;
  stopTour();
  const page = visibleStops().slice(mapPage * stopsPerPage, (mapPage + 1) * stopsPerPage), a = g.dataset.line;
  const p = g.hasAttribute('data-stop') ? page[Number(g.dataset.stop)] : (currentStop()?.lines.has(a) ? currentStop() : page.find(x => x.lines.has(a)));
  if (!p) return;
  selectedLine = a && (selectedStop !== p.key || selectedLine !== a) ? a : '';
  selectedStop = p.key; drawMap();
};
$('plot').onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role=button]')) { e.preventDefault(); e.target.dispatchEvent(new MouseEvent('click', { bubbles: true })); } };
$('spot-lines').onclick = e => { const b = e.target.closest('[data-line]'); if (!b) return; stopTour(); selectedLine = selectedLine === b.dataset.line ? '' : b.dataset.line; drawMap(); };
$('open-index').onclick = () => {
  const p = currentStop(); if (!p) return;
  state.project = p.key; state.agent = selectedLine; $('query').value = $('project-search').value = ''; $('range').value = 'all';
  drawProjects(); drawAgents(); showWorkspace('index'); refilter();
};
$('open-project-prompts').onclick = () => {
  const p = currentStop(); if (!p) return;
  state.promptProject = p.key; state.promptAgent = selectedLine; $('prompt-project').value = p.key;
  drawPromptAgents(); showWorkspace('prompts'); refilterPrompts();
};
$('tour').onclick = () => {
  if (tourTimer) { stopTour(); return; }
  $('tour').innerHTML = '<span aria-hidden="true">Ⅱ</span> Pause tour'; $('tour').setAttribute('aria-pressed', 'true');
  const advance = () => {
    const all = visibleStops(); if (!all.length) { stopTour(); return; }
    const i = (all.findIndex(p => p.key === selectedStop) + 1) % all.length;
    mapPage = Math.floor(i / stopsPerPage); selectedStop = all[i].key; selectedLine = ''; drawMap();
  };
  advance(); tourTimer = setInterval(advance, 4200);
};
document.addEventListener('visibilitychange', () => { if (document.hidden) stopTour(); });
let plotWidth = 0;
new ResizeObserver(([entry]) => { const w = Math.round(entry.contentRect.width); if (w && w !== plotWidth) { plotWidth = w; if (!$('map-layout').hidden && !$('route-view').hidden) drawMap(); } }).observe($('plot'));

// Prompts events
drawPromptAgents();
$('prompt-query').oninput = () => { clearTimeout(promptSearchTimer); promptSearchTimer = setTimeout(refilterPrompts, 180); };
$('prompt-project').onchange = () => { state.promptProject = $('prompt-project').value; refilterPrompts(); };
$('prompt-kind').onchange = () => { state.promptKind = $('prompt-kind').value; refilterPrompts(); };
$('prompt-range').onchange = refilterPrompts;
$('prompt-agents').onclick = e => { const b = e.target.closest('[data-prompt-agent]'); if (b) { state.promptAgent = b.dataset.promptAgent; drawPromptAgents(); refilterPrompts(); } };
$('prompt-reset').onclick = () => {
  state.promptAgent = state.promptProject = $('prompt-query').value = '';
  state.promptKind = 'substantive'; $('prompt-kind').value = 'substantive'; $('prompt-project').value = ''; $('prompt-range').value = 'all';
  drawPromptAgents(); refilterPrompts();
};
$('prompt-more').onclick = () => loadPrompts(true);
document.querySelectorAll('[data-ptab]').forEach(btn => {
  btn.onclick = () => {
    state.promptTab = btn.dataset.ptab;
    document.querySelectorAll('[data-ptab]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    for (const k of ['top', 'skills', 'templates']) $(`ptab-${k}`).hidden = k !== state.promptTab;
    if (state.promptTab === 'skills') loadSkills();
    if (state.promptTab === 'templates') loadTemplates();
  };
});
$('top-prompts').onclick = e => {
  const c = e.target.closest('[data-top-copy]'); if (c) { copy(state.topPrompts[c.dataset.topCopy].text, 'Prompt'); return; }
  const sv = e.target.closest('[data-top-save]'); if (sv) { const p = state.topPrompts[sv.dataset.topSave]; savePromptAsTemplate(p.text, p.latestSessionId); return; }
  const btn = e.target.closest('[data-top-idx]'); if (btn) { const p = state.topPrompts[btn.dataset.topIdx]; openTurn(p.latestSessionId, p.latestSeq, p.latestRev); }
};
$('prompt-list').onclick = e => {
  const c = e.target.closest('[data-prompt-copy]'); if (c) { copy(state.promptItems[c.dataset.promptCopy].text, 'Prompt'); return; }
  const sv = e.target.closest('[data-prompt-save]'); if (sv) { const p = state.promptItems[sv.dataset.promptSave]; savePromptAsTemplate(p.text, p.sessionId); return; }
  const openBtn = e.target.closest('[data-prompt-idx]'); if (openBtn) { const p = state.promptItems[openBtn.dataset.promptIdx]; openTurn(p.sessionId, p.seq, p.rev); return; }
  if (e.target.id === 'prompt-retry') loadPrompts();
};
$('templates-list').onclick = async e => {
  const c = e.target.closest('[data-tpl-copy]');
  if (c) {
    const t = state.templates[c.dataset.tplCopy];
    await copy(t.body, 'Template');
    void request(`templates/${encodeURIComponent(t.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ incrementUse: true }) }).then(() => loadTemplates()).catch(() => {});
    return;
  }
  const d = e.target.closest('[data-tpl-del]');
  if (d) {
    try { await request(`templates/${encodeURIComponent(d.dataset.tplDel)}`, { method: 'DELETE' }); loadTemplates(); } catch { notice('Delete failed.'); }
  }
};

// Insights events
document.querySelectorAll('[data-itab]').forEach(btn => {
  btn.onclick = () => {
    state.insightsTab = btn.dataset.itab;
    document.querySelectorAll('[data-itab]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    for (const k of ['overview', 'tools', 'arena', 'health']) $(`itab-${k}`).hidden = k !== state.insightsTab;
    loadInsightsSection(state.insightsTab);
  };
});
$('insights-agent').onchange = $('insights-range').onchange = () => loadInsightsSection(state.insightsTab);
document.querySelectorAll('[data-daily-metric]').forEach(btn => {
  btn.onclick = () => {
    state.dailyMetric = btn.dataset.dailyMetric;
    document.querySelectorAll('[data-daily-metric]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    drawDailyChart();
  };
});
$('insights-view').onclick = async e => {
  const openSess = e.target.closest('[data-open-sess]');
  if (openSess) { openSession(openSess.dataset.openSess); return; }
  const fp = e.target.closest('[data-file-path]');
  if (fp) {
    const drawer = $('file-sessions-drawer');
    drawer.hidden = false;
    drawer.textContent = 'Loading sessions…';
    try {
      const data = await (await request(`files?path=${encodeURIComponent(fp.dataset.filePath)}`)).json();
      drawer.innerHTML = `<strong>${escapeHtml(data.query)}</strong>` + (data.sessions || []).map(s =>
        `<div class="simple-row"><button type="button" class="row-btn" data-open-sess="${escapeHtml(s.sessionId)}">${label(s.agent)} · ${escapeHtml(s.title)}</button><span>${s.reads}R / ${s.edits}E / ${s.writes}W</span></div>`
      ).join('');
    } catch { drawer.textContent = 'Could not load sessions for this file.'; }
    return;
  }
  const exp = e.target.closest('[data-arena-expand]');
  if (exp) {
    const card = exp.closest('[data-arena-key]');
    const box = card.querySelector('.arena-detail');
    if (!box.hidden) { box.hidden = true; return; }
    box.hidden = false; box.textContent = 'Loading comparison…';
    try {
      const d = await (await request(`analytics/arena/${encodeURIComponent(exp.dataset.arenaExpand)}`)).json();
      box.innerHTML = `<table class="data-table"><thead><tr><th>Agent / Model</th><th>Effort</th><th>Turns</th><th>Dur</th><th>Out</th><th>Cost</th><th>Err</th><th>Edited</th><th>Reply</th><th>Winner</th></tr></thead><tbody>${d.sessions.map(s =>
        `<tr class="${s.arenaWinner ? 'winner-row' : ''}"><td><button type="button" class="row-btn" data-open-sess="${escapeHtml(s.id)}">${label(s.agent)} · ${escapeHtml(s.model)}</button></td><td>${escapeHtml(s.effort || '—')}</td><td>${s.turns}</td><td>${fmtDur(s.durationMs)}</td><td>${count(s.output)}</td><td>${fmtCost(s.costUsd)}</td><td>${s.toolErrors}</td><td>${s.filesEdited}</td><td><div class="arena-reply">${escapeHtml(s.lastReply || '—')}</div></td><td><button type="button" class="prompt-copy" data-arena-win="${escapeHtml(s.id)}" data-arena-won="${s.arenaWinner}">${s.arenaWinner ? '★ Winner' : 'Mark'}</button></td></tr>`
      ).join('')}</tbody></table>`;
    } catch { box.textContent = 'Could not load comparison.'; }
    return;
  }
  const win = e.target.closest('[data-arena-win]');
  if (win) {
    const next = win.dataset.arenaWon !== 'true';
    try {
      await request(`sessions/${encodeURIComponent(win.dataset.arenaWin)}/annotation`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ arenaWinner: next }),
      });
      win.dataset.arenaWon = String(next);
      win.textContent = next ? '★ Winner' : 'Mark';
      win.closest('tr')?.classList.toggle('winner-row', next);
    } catch { notice('Could not update winner.'); }
  }
};

// Global actions & live SSE
$('rescan').onclick = async () => {
  const b = $('rescan'); b.disabled = true; b.textContent = 'Scanning…';
  try {
    const result = await (await request('rescan', { method: 'POST' })).json();
    await Promise.all([stats(), sessions(), loadMap(), state.promptLoaded ? loadPrompts() : Promise.resolve()]);
    notice(`Scanned ${count(result.scanned)} files`);
  } catch { notice('Scan failed. Check the local server and try again.'); }
  finally { b.innerHTML = '<span aria-hidden="true">⟳</span> Rescan'; b.disabled = false; }
};
document.addEventListener('keydown', e => {
  if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !$('reader').open && !['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) {
    e.preventDefault(); showWorkspace('index'); $('query').focus();
  }
});

connectSharedEvents({
  onStatus(online) { $('live').textContent = online ? 'Live index' : 'Reconnecting'; $('live').classList.toggle('online', online); },
  onUpdate() {
    clearTimeout(updateTimer);
    updateTimer = setTimeout(() => {
      stats();
      loadMap();
      if (state.items.length <= 30 && !$('query').value.trim()) sessions();
      if (state.promptLoaded && !$('prompts-view').hidden && state.promptItems.length <= 50 && !$('prompt-query').value.trim()) loadPrompts();
    }, 400);
  },
});

// Restore URL state on initial load.
const initParams = new URLSearchParams(location.search);
const initView = initParams.get('view');
const initAgent = initParams.get('agent') || '';
const initProject = initParams.get('project') || '';
const initQ = initParams.get('q') || '';
if (initView === 'index') { state.agent = initAgent; state.project = initProject; $('query').value = initQ; }
else if (initView === 'prompts') { state.promptAgent = initAgent; state.promptProject = initProject; $('prompt-query').value = initQ; }
drawAgents(); drawPromptAgents();
stats(); sessions(); loadMap();
if (initView && ['map', 'index', 'prompts', 'insights'].includes(initView)) showWorkspace(initView);
const initSession = initParams.get('session');
const initTurn = initParams.get('turn');
if (initSession && initTurn) {
  // Turn rev itself contains a colon (e.g. "3:v2:abcdef..."), so split only on the first colon.
  const sep = initTurn.indexOf(':');
  const seqStr = sep >= 0 ? initTurn.slice(0, sep) : initTurn;
  const rev = sep >= 0 ? initTurn.slice(sep + 1) : '';
  openTurn(initSession, Number(seqStr), rev || undefined);
} else if (initSession) {
  openSession(initSession);
}

// ── Safe Markdown renderer (escapes HTML before applying formatting) ──
function sanitizeEscapedHref(escapedUrl) {
  const cut = escapedUrl.split(/&quot;|&#39;|&lt;|&gt;/)[0];
  return /^https?:\/\//i.test(cut) ? cut : '';
}
function formatInlineMarkdown(escapedLine) {
  const codeSpans = [], linkSpans = [];
  let s = escapedLine.replace(/`([^`\n]+)`/g, (_m, code) => { const idx = codeSpans.length; codeSpans.push(`<code>${code}</code>`); return `\u0000ICODE_${idx}\u0000`; });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (full, lbl, rawUrl) => {
    const safeHref = sanitizeEscapedHref(rawUrl); if (!safeHref) return full;
    const idx = linkSpans.length; linkSpans.push(`<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${lbl}</a>`); return `\u0000ILINK_${idx}\u0000`;
  });
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (full, prefix, rawUrl) => {
    let cleanUrl = rawUrl, trailing = '';
    const tm = cleanUrl.match(/([.,;:!?]+)$/); if (tm) { trailing = tm[1]; cleanUrl = cleanUrl.slice(0, -trailing.length); }
    const safeHref = sanitizeEscapedHref(cleanUrl); if (!safeHref) return full;
    const idx = linkSpans.length; linkSpans.push(`<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${safeHref}</a>`); return `${prefix}\u0000ILINK_${idx}\u0000${trailing}`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000ILINK_(\d+)\u0000/g, (_m, i) => linkSpans[Number(i)] ?? '');
  s = s.replace(/\u0000ICODE_(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)] ?? '');
  return s;
}
function splitTableCells(line) { let s = line.trim(); if (s.startsWith('|')) s = s.slice(1); if (s.endsWith('|')) s = s.slice(0, -1); return s.split('|').map(c => c.trim()); }
function isTableSeparator(line) { const t = line.trim(); if (!t.includes('|') || !t.includes('-')) return false; const cells = splitTableCells(t); return cells.length >= 1 && cells.every(c => /^:?-{2,}:?$/.test(c)); }
function parseTableAlignments(sepLine) { return splitTableCells(sepLine).map(c => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'); }
function renderCodeBlockHtml(block) {
  const cleanCode = block.code.replace(/\n$/, ''), lineCount = cleanCode === '' ? 1 : cleanCode.split('\n').length;
  const lang = block.lang ? escapeHtml(block.lang) : 'text';
  return `<div class="code-wrap"><div class="code-bar"><span><span class="code-lang">${lang}</span> · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}</span><button class="code-copy" type="button">Copy</button></div><pre><code>${escapeHtml(cleanCode)}</code></pre></div>`;
}
function renderMarkdownSafe(raw) {
  if (!raw) return '';
  const normalized = String(raw).replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  const codeBlocks = [];
  const withPlaceholders = normalized.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length; codeBlocks.push({ lang: (lang || '').trim().split(/\s+/)[0] || '', code }); return `\n\u0000CODEBLOCK_${idx}\u0000\n`;
  });
  const lines = escapeHtml(withPlaceholders).split('\n'), htmlParts = [];
  let listType = null, quoteBuf = [], paraBuf = [];
  const flushPara = () => { if (paraBuf.length) { htmlParts.push(`<p>${paraBuf.map(formatInlineMarkdown).join('<br />')}</p>`); paraBuf = []; } };
  const flushList = () => { if (listType) { htmlParts.push(`</${listType}>`); listType = null; } };
  const flushQuote = () => { if (quoteBuf.length) { htmlParts.push(`<blockquote>${quoteBuf.map(formatInlineMarkdown).join('<br />')}</blockquote>`); quoteBuf = []; } };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const cbMatch = line.match(/^\s*\u0000CODEBLOCK_(\d+)\u0000\s*$/);
    if (cbMatch) { flushAll(); const block = codeBlocks[Number(cbMatch[1])]; if (block) htmlParts.push(renderCodeBlockHtml(block)); continue; }
    if (line.trim() === '') { flushAll(); continue; }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushAll(); htmlParts.push('<hr />'); continue; }
    const heading = line.match(/^\s*(#{1,4})\s+(.+)$/);
    if (heading) { flushAll(); htmlParts.push(`<h${heading[1].length}>${formatInlineMarkdown(heading[2].trim())}</h${heading[1].length}>`); continue; }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushAll(); const headers = splitTableCells(line), aligns = parseTableAlignments(lines[i + 1]); i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|') && !/^\s*\u0000CODEBLOCK_\d+\u0000\s*$/.test(lines[i])) { bodyRows.push(splitTableCells(lines[i])); i++; }
      i--;
      const ths = headers.map((h, idx) => `<th${aligns[idx] && aligns[idx] !== 'left' ? ` style="text-align:${aligns[idx]}"` : ''}>${formatInlineMarkdown(h)}</th>`).join('');
      const trs = bodyRows.map(row => `<tr>${headers.map((_h, c) => `<td${aligns[c] && aligns[c] !== 'left' ? ` style="text-align:${aligns[c]}"` : ''}>${formatInlineMarkdown(row[c] ?? '')}</td>`).join('')}</tr>`).join('');
      htmlParts.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
      continue;
    }
    const qm = line.match(/^\s*&gt;\s?(.*)$/);
    if (qm) { flushPara(); flushList(); quoteBuf.push(qm[1]); continue; }
    flushQuote();
    const ul = line.match(/^\s*[-*]\s+(.+)$/);
    if (ul) { flushPara(); if (listType !== 'ul') { flushList(); htmlParts.push('<ul>'); listType = 'ul'; } htmlParts.push(`<li>${formatInlineMarkdown(ul[1])}</li>`); continue; }
    const ol = line.match(/^\s*\d+\.\s+(.+)$/);
    if (ol) { flushPara(); if (listType !== 'ol') { flushList(); htmlParts.push('<ol>'); listType = 'ol'; } htmlParts.push(`<li>${formatInlineMarkdown(ol[1])}</li>`); continue; }
    flushList(); paraBuf.push(line);
  }
  flushAll();
  return htmlParts.join('').replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx) => { const b = codeBlocks[Number(idx)]; return b ? renderCodeBlockHtml(b) : ''; });
}
