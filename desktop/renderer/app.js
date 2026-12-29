import { createConversation, prependConversation, recentTools, stagePendingInput, settlePendingInput, applyAgentEvent, messageText, imageParts, toolIcon, toolLine, toolTrouble, duration, since, shortPath, kindIcon, workSummary, workBlocks, firstShown, filesChanged, shortReason, stripTerminalSequences as strip, parseToolDiff } from './conversation.mjs';
import { element, icon, markdown } from './markdown.mjs'; import { laneFor, laneInitials } from './lanes.mjs'; import { toolLanes } from './conversation.mjs';
import { readCommand, goalFromStatus } from './command-lens.mjs';
import { refreshSummary } from './catalog-refresh.mjs';
import { createMlSettingsPane } from './ml-settings.mjs';
import { LOCAL_KIND_CHOICES, contextLabel, installedButStopped, kindLabel, serverState, takesModelIds, whereOf } from './local-models.mjs';
import { PICKER_LIMIT, TEAM_ROLES, TEAM_VENDOR_PICKER, formatContext, formatPrice, formatPrices, modelRow, rankModels, readTeam, routeIsSaved, teamOptions } from './team-settings.mjs';
import { KIND_LABELS, providerHue, providerMonogram, rowFacts, sortUpstreams, speedText, upstreamSpeed } from './provider-marks.mjs';
import { indexWorkspace, sidebarGroups } from './session-search.mjs';
import { initSlices } from './slices.mjs';
import { motion } from './motion.mjs';
import { describeTurn, counterText, countdownLeft, isLive, lineName } from './status-line.mjs';
import { createTicker, watchWindowPause } from './ticker.mjs';
import { createArchitecture } from './architecture/index.mjs';

const architecture = createArchitecture();

const api = window.yunuspi;
const $ = id => document.getElementById(id);
let workspace = { projects: [], sessions: [], runtime: [] }, activeId = null, archived = false;
let switchVersion = 0, renderTimer, toastTimer, modalCancel, modalOwner, modalTimer, modalSequence = 0, opening = false, modelsRefresh = null, settingsGoTo = null, teamReload = null;
// The last modelChoices entries, for the saved provider of each model; and the OpenRouter upstream lists fetched while the picker is open.
let routeEntries = null, routesRequested = false, updateStatus = null, updateProgress = '', updateDraw = null;
const upstreamLists = new Map();
const conversations = new Map(), views = new Map(), attachments = new Map(), commandLists = new Map(), extensionQueue = [];
// Sessions whose turn ended while another was open, until they are opened; projects the user folded in the sidebar.
const unseen = new Set(), folded = new Set(readFolded());
function readFolded() { try { const saved = JSON.parse(localStorage.getItem('yunuspi.folded') || '[]'); return Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []; } catch { return []; } }
function saveFolded() { try { localStorage.setItem('yunuspi.folded', JSON.stringify([...folded])); } catch { /* the fold then lasts until the window closes */ } }
const safeError = error => String(error?.message ?? error).replace(/^Error invoking remote method '[^']*': Error: /, '').slice(-1800);
let sessionIndex = indexWorkspace(workspace);
const current = () => sessionIndex.byId.get(activeId);
const projectOf = session => sessionIndex.groups.get(session?.projectId)?.project;
const conversationOf = id => { if (!conversations.has(id)) conversations.set(id, createConversation()); return conversations.get(id); };
const viewOf = id => { if (!views.has(id)) views.set(id, { pinned: true, top: 0, limit: 80, nodes: new Map(), widgets: new Map(), work: new Map(), workLimit: new Map() }); return views.get(id); };
const statsCommands = ['/cost', '/metrics', '/self', '/session'];
const isStatsCommand = text => statsCommands.includes(text.trim());
function passiveStatsPrefix(id, text) {
  const prefix = text.trim();
  return prefix.startsWith('/') && statsCommands.some(command => command.startsWith(prefix)) &&
    !workspace.runtime.some(worker => worker.id === id);
}
function costExplanation(stats) {
  if (stats?.accountingIncomplete) return 'Part of the saved conversation could not be read.';
  const gaps = stats?.costParts?.gaps;
  if (!gaps) return '';
  const sources = ['main', 'delegated', 'helpers'].filter(key => gaps[key]);
  return [gaps.pending ? `${gaps.pending} pending` : '', sources.length ? `Missing prices for ${sources.join(', ')}` : ''].filter(Boolean).join(' · ');
}
// The core's cost label is a compact footer token ("sub", "$?", "$~1.20+?"); spell it out here.
const costText = stats => {
  // No label means the accounting could not be read: say nothing rather than "unknown".
  if (!stats?.costLabel) return '';
  const rawLabel = String(stats.costLabel);
  const label = /^\$~?-/.test(rawLabel) || Number(stats.cost) < 0 || Number(stats.cost?.total) < 0 || Number(stats.totalCost) < 0 ? '$0.00' : rawLabel;
  if (label.startsWith('sub')) return `subscription${label.includes('+?') ? ', some cost unknown' : ''}`;
  if (label === '$?') return 'cost unknown';
  // "$~0.002000" reads as "~$0.0020": the tilde leads, and the figure keeps at most four decimals.
  const figure = label.replace(/^\$(~?)(\d+)\.(\d+)/, (_, tilde, whole, decimals) => `${tilde}$${decimals.length > 4 && Number(`${whole}.${decimals}`) >= 0.0001 ? Number(`${whole}.${decimals}`).toFixed(4) : `${whole}.${decimals}`}`);
  return `${figure.replace(' (sub)', ' incl. subscription').replace('+?', ' + unknown')} total`;
};
const tryAction = task => Promise.resolve().then(task).catch(error => toast(safeError(error), 'error'));
const warming = new Set();

// Notices sit under the top bar, clamp long text and dismiss on click, so they
// never cover the composer's controls.
function toast(message, tone = 'info') {
  const node = $('toast'); node.textContent = message; node.title = message; node.dataset.tone = tone; node.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { node.hidden = true; }, tone === 'error' ? 9000 : 5000);
}
function saveView() {
  if (!activeId) return;
  viewOf(activeId).top = $('conversation').scrollTop;
}
function setEditorDraft(id, value, focus = false) {
  const session = workspace.sessions.find(s => s.id === id); if (!session) return;
  session.draft = value;
  if (activeId === id) { $('prompt').value = value; resizePrompt(); scheduleLens(); if (focus) $('prompt').focus(); }
  tryAction(() => api.updateSession(id, { draft: value }));
}
function syncWorkspace(value) {
  workspace = value;
  sessionIndex = indexWorkspace(value);
  const retained = new Set(workspace.sessions.filter(s => s.state === 'open').map(s => s.id));
  for (const id of commandLists.keys()) if (!retained.has(id)) commandLists.delete(id);
  for (const id of conversations.keys()) if (!retained.has(id)) {
    const view = views.get(id);
    clearHistoryReplay(view);
    conversations.delete(id); attachments.delete(id); view?.nodes.clear();
    if (!sessionIndex.byId.has(id)) views.delete(id);
  }
  for (let index = extensionQueue.length - 1; index >= 0; index--) if (!retained.has(extensionQueue[index].sessionId)) extensionQueue.splice(index, 1);
  if (modalOwner && !retained.has(modalOwner.sessionId)) closeModal(false);
  if (activeId && !retained.has(activeId)) {
    saveView(); clearHistoryReplay(views.get(activeId));
    activeId = null; opening = false; $('prompt').value = ''; $('messages').replaceChildren();
  }
  renderSidebar(); renderChrome(); renderContext();
}
// The five states a session shows, as a shape and a colour: working (a turning ring), needs attention (a diamond),
// finished while another session was open (a square), ready (a dot) and closed or not started (an empty ring).
const MARK_LABEL = { running: 'Working', attention: 'Needs attention', unseen: 'Finished', ready: 'Ready', closed: 'Closed' };
function sessionMark(session) {
  const runtime = sessionIndex.workers.get(session.id);
  if (conversations.get(session.id)?.error) return 'attention';
  if (runtime?.busy) return 'running';
  if (unseen.has(session.id) && session.id !== activeId) return 'unseen';
  return runtime?.status === 'ready' ? 'ready' : 'closed';
}
const sessionMeta = node => [node.dataset.lead, since(Number(node.dataset.at))].filter(Boolean).join(' · ');
const refreshMeta = () => { for (const node of document.querySelectorAll('.session-meta[data-at]')) node.textContent = sessionMeta(node); };
// Relative times need a refresh only while someone can see them; a hidden window does no work and catches up on return.
let metaTimer;
function scheduleMeta() {
  clearTimeout(metaTimer);
  if (document.hidden) return;
  metaTimer = setTimeout(() => { refreshMeta(); scheduleMeta(); }, 30_000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshMeta(); scheduleMeta(); });
scheduleMeta();
watchWindowPause();
function renderSidebar() {
  if (activeId) unseen.delete(activeId);
  const query = $('session-search').value.trim();
  const fragment = document.createDocumentFragment();
  for (const { project, sessions } of sidebarGroups(sessionIndex, query, archived, sessionMark)) {
    const group = element('section', 'project-group'), heading = element('div', 'project-heading');
    // A folded project keeps its open session in view, so the list never hides where the user is.
    const isFolded = folded.has(project.id) && !query;
    const toggle = element('button', 'project-toggle'); toggle.type = 'button'; toggle.title = project.path;
    toggle.setAttribute('aria-expanded', String(!isFolded)); toggle.setAttribute('aria-label', `${project.name}, ${sessions.length} ${sessions.length === 1 ? 'session' : 'sessions'}. ${isFolded ? 'Show' : 'Hide'} sessions`);
    toggle.append(icon('down', 'fold-mark'), element('span', 'project-title', project.name), element('span', 'project-count', String(sessions.length)));
    toggle.onclick = () => { if (isFolded) folded.delete(project.id); else folded.add(project.id); saveFolded(); renderSidebar(); };
    heading.append(toggle);
    if (project.archived) {
      const restore = element('button', 'icon-button'); restore.append(icon('restore')); restore.setAttribute('aria-label', `Restore project ${project.name}`); restore.title = 'Restore project'; restore.onclick = () => tryAction(() => api.projectAction(project.id, 'restore')); heading.append(restore);
    } else {
      const add = element('button', 'icon-button'); add.append(icon('plus')); add.setAttribute('aria-label', `New session in ${project.name}`); add.onclick = () => tryAction(() => newSession(project.id));
      const more = element('button', 'icon-button project-menu'); more.append(icon('dots')); more.setAttribute('aria-label', `Actions for project ${project.name}`); more.onclick = () => showProjectMenu(project.id);
      heading.append(add, more);
    }
    heading.dataset.projectId = project.id; group.append(heading);
    for (const session of sessions) {
      if (isFolded && session.id !== activeId) continue;
      const mark = sessionMark(session), label = mark === 'closed' && session.state !== 'closed' ? '' : MARK_LABEL[mark];
      const row = element('div', `session-row${session.id === activeId ? ' active' : ''}`);
      row.dataset.sessionId = session.id;
      const select = element('button', 'session-select');
      const text = element('span', 'session-text'), meta = element('span', 'session-meta');
      meta.dataset.at = String(session.updatedAt); meta.dataset.lead = label && mark !== 'ready' ? label : '';
      meta.textContent = sessionMeta(meta);
      text.append(element('span', 'session-name', session.title), meta);
      const dot = element('span', 'mark'); dot.dataset.mark = mark;
      select.append(dot, text); select.title = `${session.title}${label ? ` · ${label}` : ''}`;
      select.setAttribute('aria-label', `${session.title}${label ? `, ${label.toLowerCase()}` : ''}`);
      if (session.id === activeId) select.setAttribute('aria-current', 'page');
      select.onclick = () => archived ? showSessionMenu(session.id) : tryAction(() => openSession(session.id));
      const more = element('button', 'icon-button row-menu'); more.append(icon('dots')); more.setAttribute('aria-label', `Actions for ${session.title}`); more.onclick = () => showSessionMenu(session.id);
      row.append(select, more); group.append(row);
    }
    fragment.append(group);
  }
  if (!fragment.childNodes.length) fragment.append(element('p', 'empty-hint', query ? 'No matching sessions.' : archived ? 'Nothing archived.' : 'Open a project. Start something.'));
  // Preserve focus during streaming status updates; sidebar controls keep stable
  // semantic identity even though the inexpensive list is rebuilt.
  const focused = document.activeElement?.closest('[data-session-id]');
  const focusedId = focused?.dataset.sessionId;
  const wasMenu = document.activeElement?.classList.contains('row-menu');
  const focusedProject = document.activeElement?.classList.contains('project-toggle') ? document.activeElement.closest('.project-heading')?.dataset.projectId : null;
  $('session-list').replaceChildren(fragment);
  if (focusedProject) $('session-list').querySelector(`[data-project-id="${focusedProject}"] .project-toggle`)?.focus({ preventScroll: true });
  if (focusedId) {
    const replacement = $('session-list').querySelector(`[data-session-id="${focusedId}"] ${wasMenu ? '.row-menu' : '.session-select'}`);
    (replacement ?? $('session-search')).focus({ preventScroll: true });
  }
  $('archive-count').textContent = String(sessionIndex.archiveCount || '');
  $('archive-view').setAttribute('aria-pressed', String(archived));
  $('archive-view').querySelector('span').textContent = archived ? 'All sessions' : 'Archive';
}
// How many of the meter's four steps each thinking level fills.
const THINKING_STEPS = { minimal: 1, low: 1, medium: 2, high: 3, xhigh: 4, max: 4 };
function renderChrome() {
  const session = current(), project = projectOf(session), state = activeId ? conversationOf(activeId) : null;
  const runtime = workspace.runtime.find(r => r.id === activeId);
  const busy = Boolean(state?.busy || runtime?.busy);
  const hasDraft = Boolean($('prompt').value.trim() || attachments.get(activeId)?.length);
  $('project-name').textContent = project?.name || 'Workspace'; $('project-button').title = project?.path || 'Open a project';
  // A long title keeps its start and its last characters and gives up the middle; the full title is the tooltip.
  const title = session?.title || '', tail = title.length > 30 ? 12 : 0;
  $('session-title').hidden = $('crumb-sep').hidden = !session;
  $('session-title').title = title;
  $('session-title').firstElementChild.textContent = tail ? title.slice(0, -tail) : title;
  $('session-title').lastElementChild.textContent = tail ? title.slice(-tail) : '';
  $('session-menu').disabled = !session;
  $('prompt').disabled = !session || opening;
  $('attach').disabled = !session || opening;
  $('send').disabled = !session || !hasDraft || opening || state?.sending;
  $('send').hidden = busy && !hasDraft;
  $('stop').hidden = !busy;
  $('stop').disabled = Boolean(state?.stopping);
  $('stop').querySelector('span').textContent = state?.stopping ? 'Stopping…' : 'Stop';
  $('model-button').disabled = !session || opening || busy;
  $('thinking-button').disabled = !session || opening || busy;
  const model = state?.model || session?.model;
  $('model-button').querySelector('.model-name').textContent = model?.name || model?.id || (opening ? 'Connecting…' : 'Choose model');
  const route = $('model-button').querySelector('.model-route');
  route.textContent = model?.provider || ''; route.hidden = !model?.provider;
  // Ochre only for a provider the person saved for this model; the rest of the chip is neutral.
  route.dataset.saved = String(routeIsSaved(routeEntries, model));
  if (model?.id && !routeEntries && !routesRequested) loadRoutes();
  $('model-button').title = model ? `${model.name || model.id} through ${model.provider}. Choose another model or provider` : 'Choose a model';
  const thinking = state?.thinkingLevel ?? session?.thinkingLevel;
  const level = thinking && thinking !== 'off' ? thinking[0].toUpperCase() + thinking.slice(1) : 'Thinking';
  $('thinking-button').querySelector('.thinking-name').textContent = level;
  $('thinking-button').dataset.steps = String(THINKING_STEPS[thinking] ?? (thinking && thinking !== 'off' ? 2 : 0));
  $('thinking-button').title = thinking ? `Thinking level: ${thinking}. Choose another` : 'Thinking level';
  $('thinking-button').classList.toggle('enabled', Boolean(thinking && thinking !== 'off'));
  // The chip beside the title takes its word from the dock's status line: a turn that waits for the person or
  // for a retry is not "Working".
  renderTurnLine();
  const status = state?.error ? 'error' : busy ? 'working' : opening ? 'connecting' : runtime ? 'ready' : '';
  const asking = turnLine?.kind === 'waiting', retrying = busy && turnLine?.kind === 'retrying';
  $('connection').dataset.status = status;
  $('connection').querySelector('i').dataset.mark = asking ? 'ready' : { error: 'attention', working: 'running', connecting: 'running', ready: 'ready' }[status] || 'closed';
  $('connection').querySelector('span').textContent = asking ? 'Waiting for you' : retrying ? 'Retrying' : { error: 'Needs attention', working: 'Working', connecting: 'Connecting…', ready: 'Ready' }[status] || 'Local workspace';
  const turnStatus = $('turn-status');
  turnStatus.hidden = !busy;
  motion.setWorking(turnStatus, busy ? `${activeId}:${state?.turnStarted ?? ''}` : null);
  motion.watchWelcome($('welcome'));
  renderGoal();
  const error = state?.error || '';
  // A failure stays visible while the turn is marked interrupted: the status line says what happened to the turn, the banner why.
  $('session-error').hidden = !error; $('session-error').querySelector('span').textContent = strip(error);
  const update = session?.versionTransition;
  $('session-update').hidden = !update;
  $('session-update').textContent = update ? `YunusPi updated from ${update.from} to ${update.to}.` : '';
  const peers = project ? workspace.runtime.filter(r => r.id !== activeId && sessionIndex.byId.get(r.id)?.projectId === project.id) : [];
  $('peer-indicator').hidden = !peers.length; $('peer-indicator').querySelector('span').textContent = `${peers.length + 1} sessions`;
  $('peer-indicator').title = 'Same-project sessions share coordination notices and project memory.';
  $('session-caption').textContent = state?.sending ? 'Sending…' : busy ? 'Enter steers the running turn · Alt Enter queues for after it · Esc to stop' : session ? 'Enter to send · Shift Enter for a new line' : 'Local files · persistent project memory';
  const stats = state?.stats;
  // A `~` in the cost label marks an estimate: say so in the tooltip and to a screen reader. Token totals are measured.
  const usage = $('usage-caption'), estimated = Boolean(stats) && String(stats.costLabel ?? '').includes('~');
  usage.textContent = stats ? [`${Number(stats.tokens?.total || 0).toLocaleString()} tokens`, costText(stats)].filter(Boolean).join(' · ') : '';
  usage.title = [estimated ? 'The cost is estimated' : '', costExplanation(stats)].filter(Boolean).join(' · ');
  if (estimated) usage.append(element('span', 'sr-only', ' (estimated)'));
  const eaten = stats?.contextUsage?.percent, pie = $('context-pie');
  pie.hidden = !(typeof eaten === 'number' && Number.isFinite(eaten));
  if (!pie.hidden) {
    const used = Math.round(Math.min(100, Math.max(0, eaten)));
    pie.style.setProperty('--eaten', String(used)); pie.title = `Context about ${used}% used (estimated)`; pie.setAttribute('aria-label', pie.title);
  }
  const recovered = state?.recoveredInput?.length ?? 0;
  $('review-recovered').hidden = !recovered;
  if (recovered) $('review-recovered').textContent = `Recovered messages (${recovered})`;
  $('welcome-project').hidden = Boolean(session);
  $('welcome').hidden = Boolean(state?.messages.length);
  $('welcome').querySelector('h1').textContent = archived ? 'A little room to think.' : 'What are we building?';
  renderRecent();
}
// The welcome screen offers the last three sessions touched, so a returning user is one click from their work.
function renderRecent() {
  const recent = sessionIndex.recent.filter(s => s.id !== activeId).slice(0, 3);
  const box = $('welcome-recent'), signature = JSON.stringify(recent.map(s => [s.id, s.title, s.updatedAt, s.projectId, sessionMark(s)]));
  box.hidden = !recent.length;
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  const list = $('welcome-recent-list'); list.replaceChildren();
  for (const session of recent) {
    const button = element('button', 'recent-row'), text = element('span', 'session-text'), meta = element('span', 'session-meta'), mark = element('i', 'mark');
    button.type = 'button'; mark.dataset.mark = sessionMark(session);
    meta.dataset.at = String(session.updatedAt); meta.dataset.lead = projectOf(session)?.name ?? ''; meta.textContent = sessionMeta(meta);
    text.append(element('span', 'session-name', session.title), meta); button.append(mark, text);
    button.onclick = () => tryAction(() => openSession(session.id)); list.append(button);
  }
}
async function newSession(projectId) {
  if (!projectId) projectId = current()?.projectId || workspace.projects.find(p => !p.archived)?.id;
  if (!projectId) { const project = await api.chooseProject(); if (!project) return; projectId = project.id; }
  archived = false;
  const session = await api.createSession(projectId);
  await openSession(session.id);
}
function clearHistoryReplay(view) {
  if (!view?.replay) return;
  view.replay.length = 0;
  view.replay = undefined;
}
async function openSession(id, reload = false) {
  const cachedConversation = conversationOf(id);
  if (!reload && current()?.id === id && !cachedConversation.error && cachedConversation.historyRevision?.startsWith('worker:')
    && workspace.runtime.some(r => r.id === id)) { hideSidebarOnNarrow(); $('prompt').focus(); return; }
  saveView(); closeCommandMenu(); clearHistoryReplay(views.get(activeId));
  const version = ++switchVersion;
  activeId = id; opening = true;
  const session = workspace.sessions.find(s => s.id === id);
  const pendingView = viewOf(id);
  const replay = [];
  pendingView.replay = replay;
  $('prompt').value = session?.draft || ''; resizePrompt(); lensText = ''; lensReading = null; scheduleLens(); renderAttachments(); $('messages').replaceChildren();
  conversationOf(id).error = '';
  renderSidebar(); renderMessages(true); renderChrome(); hideSidebarOnNarrow();
  try {
    const result = await api.openSession(id, reload ? undefined : cachedConversation.historyRevision);
    if (version !== switchVersion || activeId !== id) return;
    // The worker emits during initialization. get_messages is authoritative at
    // its response boundary, and deltas arriving afterwards continue the reducer.
    const previous = conversationOf(id);
    const state = result.messages ? createConversation(result.messages, result.streamingMessage) : previous;
    if (result.messages) {
      state.historyBefore = result.before; state.historyAnchor = result.anchor; state.hasMore = result.hasMore;
      pendingView.savedGoal = result.goal ?? null;
      for (const input of previous.pendingInputs.values()) {
        // A send waiting on worker startup has not been assigned a worker yet.
        if (input.workerRevision === undefined || (!result.passive && input.workerRevision === result.revision)) stagePendingInput(state, input);
      }
    }
    state.historyRevision = result.revision;
    Object.assign(state, { model: result.state.model, thinkingLevel: result.state.thinkingLevel, busy: result.state.isStreaming,
      stats: result.stats ?? (result.passive && result.messages ? undefined : previous.stats) });
    if (result.messages) {
      for (const item of replay) if (item.event.type === 'notice' || item.sequence > result.sequence) applyAgentEvent(state, item.event);
    }
    clearHistoryReplay(pendingView);
    conversations.set(id, state); viewOf(id).nodes.clear(); $('messages').replaceChildren();
    // Keep eight loaded transcripts when possible. Pending inputs still own
    // their previews while waiting for a worker or sitting in a live queue.
    const live = new Set(workspace.runtime.map(runtime => runtime.id));
    const other = [...conversations.keys()].filter(key => key !== id);
    let cacheSize = other.length + 1;
    for (const oldest of other) {
      if (cacheSize <= 8) break;
      const { pendingInputs } = conversations.get(oldest);
      if (pendingInputs.size && (live.has(oldest) || pendingInputs.values().some(input => input.workerRevision === undefined))) continue;
      conversations.delete(oldest); views.get(oldest)?.nodes.clear(); cacheSize--;
    }
    opening = false; renderMessages(true); renderChrome(); renderActivity(); renderContext(); $('prompt').focus();
    void completeFirstTurn(id, state);
    // Totals come from the transcript, so a reopened session shows its cost before the next turn ends.
    if (!result.passive) refreshStats(id);
    void refreshRecoveredInput(id).catch(error => { if (activeId === id) toast(safeError(error), 'error'); });
    showNextExtension();
  } catch (error) {
    if (version !== switchVersion || activeId !== id) return;
    conversationOf(id).error = safeError(error);
    if (version === switchVersion && activeId === id) { opening = false; renderChrome(); }
  } finally {
    if (pendingView.replay === replay) clearHistoryReplay(pendingView);
  }
}
// Loads what stands before the oldest loaded message, back to the start of the turn it belongs to: a page holds 80
// messages and a turn often has more. False when there was nothing to put it into.
async function loadEarlier(id, state, { pages = Infinity, reopen = true } = {}) {
  $('load-earlier').disabled = true;
  try {
    for (let turn = false; state.hasMore && !turn && pages > 0; pages--) {
      const page = await api.history(id, state.historyBefore, state.historyRevision, state.historyAnchor);
      if (activeId !== id || conversations.get(id) !== state) return false;
      if (page.reset) { if (reopen) await openSession(id, true); return false; }
      prependConversation(state, page.messages); state.historyBefore = page.before; state.historyAnchor = page.anchor; state.hasMore = page.hasMore;
      turn = page.messages.some(message => message.role === 'user');
    }
    return true;
  } catch (error) {
    if (activeId !== id) return false;
    throw error;
  } finally { $('load-earlier').disabled = false; }
}
// A session opens on its last page, which can begin inside a turn; the rest of that turn follows behind the first paint.
async function completeFirstTurn(id, state) {
  if (!state.hasMore || state.messages[0]?.kind === 'user') return;
  const loaded = await loadEarlier(id, state, { pages: 12, reopen: false }).catch(() => false);
  if (loaded) { viewOf(id).loadingEarlier = true; renderMessages(); }
}
// The dock's status line. The words change only with the state, so the live region announces states; the counter
// beside them is repainted by the shared ticker, and only while the line has something that counts.
let turnLine = null, turnLineKey = '', turnFade;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const ticker = createTicker(() => paintTurnLine());
function paintTurnLine() {
  const now = Date.now();
  $('turn-counter').textContent = counterText(turnLine, now);
  for (const node of document.querySelectorAll('.tool-time[data-since]')) node.textContent = duration(now - Number(node.dataset.since));
  if (turnLine?.kind === 'retrying') $('turn-mark').style.setProperty('--sweep', `${Math.round(countdownLeft(turnLine, now) * 360)}deg`);
}
function drawTurnLine() {
  const line = turnLine;
  $('turn-line').toggleAttribute('data-empty', !line);
  $('turn-line').dataset.kind = line?.kind ?? '';
  $('turn-mark').dataset.state = line?.kind ?? '';
  $('turn-text').textContent = line?.text ?? '';
  $('turn-detail').textContent = line?.detail ?? '';
  $('continue-turn').hidden = !line?.action;
  $('turn-line-body').removeAttribute('data-fading');
  paintTurnLine();
}
function renderTurnLine() {
  const state = activeId ? conversations.get(activeId) : null, session = current();
  const busy = Boolean(state?.busy || workspace.runtime.find(r => r.id === activeId)?.busy);
  const waiting = Boolean(activeId) && (modalOwner?.sessionId === activeId || extensionQueue.some(request => request.sessionId === activeId));
  turnLine = activeId ? describeTurn({ state, session, busy, opening, waiting, goalPaused: goalPaused() }) : null;
  const key = turnLine ? `${turnLine.kind}|${turnLine.text}|${turnLine.detail ?? ''}|${turnLine.action ?? ''}` : '';
  if (key !== turnLineKey) {
    const first = !turnLineKey || !key;
    turnLineKey = key;
    clearTimeout(turnFade);
    // A 200 ms cross-fade: the old words leave in the first half and the new ones arrive in the second.
    if (first || reducedMotion.matches) drawTurnLine();
    else { $('turn-line-body').dataset.fading = ''; turnFade = setTimeout(drawTurnLine, 100); }
  } else paintTurnLine();
  ticker.set(busy || isLive(turnLine));
}
function refreshStats(id) {
  const state = conversationOf(id);
  return api.stats(id).then(stats => { if (stats && conversations.get(id) === state) { state.stats = stats; if (activeId === id) { renderChrome(); renderContext(); } } }).catch(() => {});
}
async function refreshRecoveredInput(id) {
  const state = conversations.get(id);
  if (!state) return [];
  const request = (state.recoveryRefresh ?? 0) + 1;
  state.recoveryRefresh = request;
  const entries = await api.recoveredInput(id);
  if (conversations.get(id) === state && state.recoveryRefresh === request) {
    state.recoveredInput = entries;
    if (activeId === id) renderChrome();
  }
  return entries;
}
// One frame at a time: while the window cannot paint, queued frames would pile up and all draw on return.
let framePending = false;
function scheduleRender() {
  if (renderTimer || framePending) return;
  renderTimer = setTimeout(() => { renderTimer = null; framePending = true; requestAnimationFrame(() => { framePending = false; renderMessages(); renderChrome(); renderActivity(); }); }, 60);
}
function imageNodes(images) {
  const group = element('div', 'message-images');
  for (const part of images.slice(0, 8)) {
    const image = element('img'); image.src = `data:${part.mimeType};base64,${part.data}`; image.alt = 'Session image'; image.loading = 'lazy';
    image.onload = () => { if (activeId && viewOf(activeId).pinned) scrollToLatest(); };
    group.append(image);
  }
  return group;
}
// Puts `node` after `previous` inside `parent`, moving it only when it is somewhere else.
function place(node, parent, previous) {
  const next = previous ? previous.nextSibling : parent.firstChild;
  if (next !== node) parent.insertBefore(node, next);
}
// One block of work: a header that says what it came to, and the steps behind it. A block still running
// or with only a step or two stays open; a finished longer one folds to its header, and the user's own
// click on the header wins over both.
const WORK_LIMITED_ABOVE = 24, WORK_FIRST_STEPS = 20;
function renderWork(block, view) {
  const node = view.nodes.get(block.key) || element('section', 'work');
  let head = node.firstElementChild, body = node.lastElementChild;
  if (!head) {
    head = element('button', 'work-head'); head.type = 'button'; body = element('div', 'work-body'); node.append(head, body);
    head.onclick = () => { view.work.set(node.dataset.key, node.dataset.open !== 'true'); renderMessages(); };
  }
  const summary = workSummary(block.steps, block.live);
  const open = block.bare || (view.work.get(block.key) ?? block.live);
  // A block that grew past two steps gets its header while it runs; the steps stay where they were.
  node.dataset.key = block.key; node.dataset.state = summary.state; node.dataset.open = String(open);
  node.classList.toggle('bare', block.bare); head.hidden = block.bare; head.setAttribute('aria-expanded', String(open)); body.hidden = !open;
  const trouble = summary.state === 'failed' ? toolTrouble(summary.last) : '';
  const title = summary.state === 'live' ? 'So far' : summary.state === 'stopped' ? 'Stopped' : `Worked${summary.ms >= 1000 ? ` for ${duration(summary.ms)}` : ''}`;
  const text = summary.phrase;
  const flag = summary.state === 'failed' ? `ended on a failed step${trouble ? `: ${trouble}` : ''}` : summary.failed ? `${summary.failed} failed on the way` : '';
  const signature = JSON.stringify([summary.state, open, title, text, flag, summary.tools, summary.agents, summary.moreAgents]);
  if (head.dataset.signature !== signature) {
    head.dataset.signature = signature;
    const line = element('span', 'work-line'), chips = element('span', 'work-chips');
    for (const part of summary.parts) { const chip = element('span', 'work-chip'); chip.dataset.kind = part.kind; chip.append(icon(kindIcon(part.kind)), document.createTextNode(part.text)); chips.append(chip); }
    if (!open && summary.agents.length) {
      const agents = element('span', 'work-agents');
      for (const { agent, role } of summary.agents) {
        const chip = element('span', 'lane-chip', laneInitials(agent));
        chip.dataset.lane = laneFor(role || agent); chip.title = agent; chip.setAttribute('aria-hidden', 'true'); agents.append(chip);
      }
      if (summary.moreAgents) agents.append(element('span', '', `+${summary.moreAgents}`));
      chips.append(agents);
    }
    line.append(element('b', 'work-title', title), chips);
    const mark = element('i', 'mark work-mark'); mark.dataset.mark = { live: 'running', failed: 'attention', stopped: 'closed', done: 'ready' }[summary.state];
    head.replaceChildren(mark, line);
    if (flag) { const note = element('small', 'work-flag', flag); note.dataset.tone = summary.state === 'failed' ? 'error' : 'warning'; line.append(note); }
    head.append(element('small', 'work-count', `${summary.tools} ${summary.tools === 1 ? 'step' : 'steps'}`), icon('down', 'work-chevron'));
    const agentsLabel = !open && summary.agents.length ? `, ${summary.agents.map(({ agent }) => agent).join(', ')}${summary.moreAgents ? ` and ${summary.moreAgents} more` : ''}` : '';
    head.setAttribute('aria-label', `${title}${text ? `, ${text}` : ''}${flag ? `, ${flag}` : ''}${agentsLabel}. ${open ? 'Hide' : 'Show'} the ${summary.tools} steps`);
  }
  if (!open) view.workLimit.delete(block.key);
  if (open) {
    // A long block draws a bounded window and expands on request, doubling each time, so it stays quick to open.
    // While live, keep the newest steps visible at the bottom; once finished, show from the start.
    const limited = block.steps.length > WORK_LIMITED_ABOVE, limit = view.workLimit.get(block.key) ?? WORK_FIRST_STEPS;
    const shown = limited ? (block.live ? block.steps.slice(-limit) : block.steps.slice(0, limit)) : block.steps, drawn = new Set();
    const hidden = limited ? block.steps.length - shown.length : 0;
    let more = body.querySelector(':scope > .work-more');
    if (hidden > 0 && !more) {
      more = element('button', 'work-more'); more.type = 'button';
      more.onclick = () => { view.workLimit.set(node.dataset.key, (view.workLimit.get(node.dataset.key) ?? WORK_FIRST_STEPS) * 2); renderMessages(); };
    }
    let previous = null;
    if (hidden > 0 && block.live) {
      more.textContent = `Show earlier steps (${hidden} hidden)`;
      place(more, body, previous); previous = more; drawn.add(more);
    }
    for (const step of shown) {
      const child = renderMessage(step, view.nodes.get(step.key)); view.nodes.set(step.key, child);
      place(child, body, previous); previous = child; drawn.add(child);
    }
    if (hidden > 0 && !block.live) {
      more.textContent = `Show more steps (${hidden} remaining)`;
      place(more, body, previous); drawn.add(more);
    }
    for (const child of [...body.children]) if (!drawn.has(child)) child.remove();
  }
  return node;
}
// The quiet action above a tool's output: copies via Electron's preload bridge (falling back to navigator.clipboard),
// says so for a moment, and shows "Copy failed" briefly if rejected.
function copyButton(text) {
  const button = element('button', 'tool-copy', 'Copy'); button.type = 'button'; let timer;
  const flash = label => { button.textContent = label; clearTimeout(timer); timer = setTimeout(() => { button.textContent = 'Copy'; }, 1500); };
  button.onclick = () => {
    const done = typeof api?.copyText === 'function' ? api.copyText(text) : navigator.clipboard?.writeText?.(text);
    if (!done) { flash('Copy failed'); return; }
    Promise.resolve(done).then(() => flash('Copied'), () => flash('Copy failed'));
  };
  return button;
}
function diffView(diff) {
  const region = element('div', 'tool-diff'); region.setAttribute('role', 'region'); region.setAttribute('aria-label', 'File diff'); region.tabIndex = 0;
  for (const { kind, line, text } of diff.rows) {
    const row = element('div', 'diff-row'); row.dataset.kind = kind;
    row.append(element('span', 'diff-num', line), element('span', 'diff-sign', kind === 'add' ? '+' : kind === 'del' ? '−' : ''), element('span', 'diff-code', text));
    region.append(row);
  }
  return region;
}
// What opens under a tool step: its diff when it made one (drawn once the step is opened), else its output.
function toolBody(message, details, diff) {
  const text = strip(message.output);
  if (!diff && !text) return element('pre', 'tool-output', message.status === 'running' ? 'Running…' : 'Complete');
  const body = element('div', 'tool-body'), bar = element('div', 'tool-bar');
  if (!diff) { bar.append(copyButton(text)); body.append(bar, element('pre', 'tool-output', text)); return body; }
  const fill = () => {
    if (body.hasChildNodes()) return;
    bar.append(copyButton(strip(message.diff))); body.append(bar, diffView(diff));
    if (diff.truncated) body.append(element('p', 'tool-note', 'The diff is cut short here; the rest is kept in the session history.'));
    // A plain success line only repeats the step's title; anything else (a failure, per-edit notes) stays readable.
    if (text && !/^Successfully\b[^\n]*$/.test(text)) body.append(element('pre', 'tool-output', text));
  };
  if (details.open) fill();
  details.addEventListener('toggle', () => { if (details.open) fill(); });
  return body;
}
function renderMessage(message, existing) {
  const node = existing || element('article', `message ${message.goal ? `goal-${message.goal.type}` : message.kind}${motion.entranceClass(message, !opening)}`);
  node.dataset.key = message.key;
  if (String(message.revision) === node.dataset.revision && existing) return node;
  const wasOpen = node.querySelector('details')?.open;
  const oldDetails = node.querySelector('.thinking')?.open;
  const laneFocused = node.querySelector('.lane-card > summary') === document.activeElement;
  node.replaceChildren(); node.dataset.revision = String(message.revision);
  if (message.kind === 'tool') {
    const line = toolLine(message), trouble = toolTrouble(message), took = duration(message.at - message.startedAt);
    const details = element('details', 'tool-card'); details.open = wasOpen || false; details.dataset.status = message.status;
    const summary = element('summary'), lanes = toolLanes(message);
    const diff = lanes.length ? null : parseToolDiff(message.diff);
    if (lanes.length) {
      details.classList.add('lane-card');
      if (lanes.length === 1) details.dataset.lane = laneFor(lanes[0].role || lanes[0].agent);
      else details.dataset.multiple = '';
      const rows = element('span', 'lane-rows'), labels = [];
      for (const lane of lanes) {
        const row = element('span', 'lane-row'); row.dataset.state = lane.state; row.dataset.lane = laneFor(lane.role || lane.agent);
        const label = [lane.agent, lane.model, lane.state].filter(Boolean).join(', ');
        row.setAttribute('role', 'group'); row.setAttribute('aria-label', label); labels.push(label);
        const chip = element('span', 'lane-chip', laneInitials(lane.agent)); chip.setAttribute('aria-hidden', 'true');
        const identity = element('span', 'lane-identity'), name = element('span', 'lane-name');
        name.append(element('b', '', lane.agent)); if (lane.model) name.append(element('span', 'lane-model', lane.model));
        identity.append(name); if (lane.task) { const task = element('span', 'lane-task', lane.task); task.title = lane.task; identity.append(task); }
        const status = element('span', 'lane-state'), steps = `${lane.steps} ${lane.steps === 1 ? 'step' : 'steps'}`;
        let stateText;
        if (lane.state === 'running') {
          const mark = element('i', 'mark'); mark.dataset.mark = 'running'; mark.setAttribute('aria-hidden', 'true'); status.append(mark);
          const running = lane.tool ? toolLine({ name: lane.tool, status: 'running' }).verb : 'Running';
          stateText = `${[running, lane.toolDetail].filter(Boolean).join(' ')} · ${steps}`;
        } else if (lane.state === 'done') {
          const tokens = lane.tokens === undefined ? '' : `${lane.tokens.toLocaleString('en', { notation: 'compact', maximumFractionDigits: 1 }).replace(/K$/, 'k')} tokens`;
          const cost = lane.cost === undefined ? '' : lane.cost.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
          stateText = [steps, duration(lane.ms ?? (lanes.length === 1 ? message.at - message.startedAt : undefined)), tokens, cost].filter(Boolean).join(' · ');
        } else if (lane.state === 'error') {
          const where = lane.tool ? [toolLine({ name: lane.tool }).verb, lane.toolDetail].filter(Boolean).join(' ') : lane.toolDetail;
          stateText = where || trouble ? `Failed: ${where || trouble}` : 'Failed';
        }
        else stateText = 'Queued';
        status.append(element('span', '', stateText)); row.append(chip, identity, status); rows.append(row);
      }
      summary.append(rows); summary.setAttribute('aria-label', labels.join('; '));
    } else {
      const title = element('span', 'tool-title');
      // A file step shows the file and its folder; the whole path stays in the tooltip.
      const target = ['read', 'edit'].includes(line.kind) ? line.detail.split(', ').map(path => shortPath(path)).join(', ') : line.detail;
      title.append(element('b', 'tool-verb', line.verb)); if (target) { const detail = element('span', line.code ? 'tool-detail code' : 'tool-detail', target); if (target !== line.detail) detail.title = line.detail; title.append(detail); }
      summary.append(icon(toolIcon(message.name)), title);
      // A tool that is running counts its own time; the shared ticker repaints it every second until it ends.
      const counting = message.status === 'running' && Number.isFinite(message.startedAt) && conversationOf(activeId).busy;
      if (diff) {
        const stat = element('span', 'tool-diff-stat');
        if (diff.added) stat.append(element('span', 'diff-add', `+${diff.added}`));
        if (diff.removed) stat.append(element('span', 'diff-del', `−${diff.removed}`));
        summary.classList.add('has-diff'); summary.append(stat);
      }
      const time = element('small', 'tool-time', counting ? duration(Date.now() - message.startedAt) : took);
      if (counting) time.dataset.since = String(message.startedAt);
      summary.append(time);
      if (trouble) summary.append(element('span', 'tool-trouble', trouble));
      summary.setAttribute('aria-label', `${line.verb} ${line.detail}, ${message.status === 'error' ? `failed${trouble ? `: ${trouble}` : ''}` : message.status}`);
    }
    details.append(summary, toolBody(message, details, diff)); if (message.images?.length) details.append(imageNodes(message.images)); node.append(details);
    if (laneFocused) summary.focus({ preventScroll: true });
  } else if (message.kind === 'notice') {
    node.dataset.tone = message.tone; node.append(icon(message.tone === 'info' ? 'pulse' : 'alert'), element('span', 'notice-text', `${message.text}${message.count > 1 ? `  ×${message.count}` : ''}`));
  } else if (message.kind === 'activity') {
    node.append(activityRow(message.items));
  } else if (message.kind === 'user' && message.goal?.type === 'continuation') {
    node.append(icon('restore'), element('span', 'notice-text', `Goal continuing on its own · step ${message.goal.step} of ${message.goal.limit}${message.goal.open ? ` · ${message.goal.open} criteria open` : ' · closing'}`));
  } else if (message.kind === 'user' && message.goal?.type === 'kickoff') {
    node.append(goalCard(message));
  } else if (message.kind === 'user') {
    if (message.command && messageText(message)) node.append(commandBubble(messageText(message), message.command));
    else if (messageText(message)) node.append(element('div', 'user-bubble', messageText(message)));
    if (imageParts(message).length) node.append(imageNodes(imageParts(message)));
    if (message.optimistic) node.append(element('small', 'empty-hint', message.delivery || 'Queued'));
    if (message.failed) {
      const restore = element('button', 'quiet-button', 'Not sent · restore draft');
      restore.onclick = () => setEditorDraft(activeId, messageText(message) + ($('prompt').value ? `\n\n${$('prompt').value}` : ''), true); node.append(restore);
    }
  } else if (message.kind === 'assistant') {
    const label = element('div', 'assistant-label'); const rat = element('img'); rat.src = 'assets/rat-small.svg'; rat.alt = ''; label.append(rat, element('span', '', 'YunusPi')); node.append(label);
    const thinking = Array.isArray(message.content) ? message.content.filter(p => p?.type === 'thinking' && p.thinking).map(p => p.thinking).join('\n') : '';
    if (thinking) {
      const details = element('details', 'thinking'); details.open = oldDetails || false; details.append(element('summary', '', 'Thought process'), element('div', 'thinking-body', thinking.slice(0, 24000))); node.append(details);
    }
    const body = element('div', 'prose'); body.append(markdown(messageText(message).slice(0, 500_000), url => tryAction(() => api.openExternal(url)))); node.append(body);
    if (imageParts(message).length) node.append(imageNodes(imageParts(message)));
    if (message.error) node.append(message.retried ? element('p', 'retried-hint', `Interrupted (${shortReason(message.error) || 'error'}), so the answer was tried again.`) : element('p', 'empty-hint', strip(message.error)));
  } else {
    if (messageText(message)) node.append(element('p', '', strip(messageText(message))));
    if (imageParts(message).length) node.append(imageNodes(imageParts(message)));
  }
  return node;
}
// Harness lines (JEV, effort, skills, guardian): one quiet row naming what ran, expandable to every line.
function activityRow(items) {
  const counts = new Map();
  for (const item of items) counts.set(item.label, (counts.get(item.label) || 0) + 1);
  const details = element('details', 'harness-row'), summary = element('summary');
  const single = items.length === 1 ? [items[0].label, items[0].detail].filter(Boolean).join(' · ') : [...counts].map(([label, count]) => count > 1 ? `${label} ×${count}` : label).join(' · ');
  summary.append(icon('pulse'), element('span', 'harness-label', 'Harness'), element('span', 'harness-summary', single));
  const list = element('ul', 'harness-list');
  for (const item of items) { const row = element('li'); row.dataset.status = item.status; row.append(element('strong', '', item.label), document.createTextNode(` ${item.detail}`)); list.append(row); }
  details.append(summary, list);
  return details;
}
// A goal kickoff is the harness's message, not the user's: show what was asked, which boosts apply and what counts as done.
function goalCard(message) {
  const goal = message.goal, card = element('section', 'goal-card'), head = element('header');
  head.append(icon('target'), element('strong', '', goal.resumed ? 'Goal resumed' : 'Goal started'), element('small', '', goal.id));
  for (const boost of goal.boosts) head.append(element('span', 'goal-boost', boost));
  card.append(head, element('p', 'goal-words', goal.note ? `Your note: ${goal.note}` : goal.words.length > 700 ? `${goal.words.slice(0, 699)}…` : goal.words));
  const criteria = element('ol', 'goal-criteria');
  for (const criterion of goal.criteria) { const row = element('li'); row.append(element('b', '', criterion.id), document.createTextNode(` ${criterion.text}`)); criteria.append(row); }
  const brief = element('details', 'goal-brief'); brief.append(element('summary', '', 'Full brief sent to the model'), element('div', 'goal-brief-body', messageText(message).slice(0, 60_000)));
  card.append(criteria, brief);
  return card;
}
// A sent command keeps the marks and the reading it had in the composer, so the transcript shows how it was taken.
function commandBubble(text, reading) {
  const bubble = element('div', 'user-bubble command-bubble');
  bubble.append(markedText(text, reading.marks, 'span'));
  const wrap = document.createDocumentFragment(); wrap.append(bubble);
  const line = element('small', 'command-reading', reading.text); line.dataset.tone = reading.tone; wrap.append(line);
  return wrap;
}
function markedText(text, marks, tag = 'mark') {
  const fragment = document.createDocumentFragment(); let cursor = 0;
  for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
    if (mark.start < cursor || mark.end > text.length) continue;
    fragment.append(document.createTextNode(text.slice(cursor, mark.start)));
    const node = element(tag, 'command-token', text.slice(mark.start, mark.end)); node.dataset.kind = mark.kind; fragment.append(node);
    cursor = mark.end;
  }
  fragment.append(document.createTextNode(text.slice(cursor)));
  return fragment;
}
function renderMessages(restore = false) {
  if (!activeId) { $('messages').replaceChildren(); $('load-earlier').hidden = true; renderChrome(); return; }
  const state = conversationOf(activeId), view = viewOf(activeId), scroller = $('conversation');
  const beforeHeight = scroller.scrollHeight, beforeTop = scroller.scrollTop;
  const scrollerTop = scroller.getBoundingClientRect().top;
  const anchor = [...$('messages').children].find(node => node.getBoundingClientRect().bottom > scrollerTop);
  const anchorTop = anchor?.getBoundingClientRect().top;
  const first = firstShown(state.messages, view.limit, state.hasMore);
  const visible = state.messages.slice(first).filter(message => message.kind !== 'assistant' || messageText(message) || imageParts(message).length || (Array.isArray(message.content) && message.content.some(part => part?.type === 'thinking' && part.thinking)));
  const items = workBlocks(visible, state.busy);
  const keep = new Set(visible.map(m => m.key)); for (const item of items) keep.add(item.key);
  for (const [key, node] of view.nodes) if (!keep.has(key)) { node.remove(); view.nodes.delete(key); }
  for (const key of view.work.keys()) if (!keep.has(key)) view.work.delete(key);
  for (const key of view.workLimit.keys()) if (!keep.has(key)) view.workLimit.delete(key);
  let previous = null;
  for (const item of items) {
    const node = item.kind === 'work' ? renderWork(item, view) : renderMessage(item, view.nodes.get(item.key)); view.nodes.set(item.key, node);
    place(node, $('messages'), previous); previous = node;
  }
  $('load-earlier').hidden = !state.hasMore && first === 0;
  renderChrome();
  if (restore) scroller.scrollTop = view.pinned ? scroller.scrollHeight : view.top;
  else if (view.loadingEarlier) {
    if (anchor?.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    else scroller.scrollTop = beforeTop + scroller.scrollHeight - beforeHeight;
    view.loadingEarlier = false;
  }
  else if (view.pinned) scroller.scrollTop = scroller.scrollHeight;
  view.lastClientHeight = scroller.clientHeight;
  updateJumpPosition();
  $('jump-bottom').hidden = view.pinned || !state.messages.length;
}
function scrollToLatest() {
  if (activeId) viewOf(activeId).pinned = true;
  $('conversation').scrollTop = $('conversation').scrollHeight; $('jump-bottom').hidden = true;
}
function updateJumpPosition() {
  const shell = document.querySelector('.conversation-shell').getBoundingClientRect();
  const scroller = $('conversation').getBoundingClientRect();
  $('jump-bottom').style.top = `${Math.max(6, scroller.bottom - shell.top - 42)}px`;
}
function renderActivity() {
  // Read from the transcript, newest first, so a reopened session lists what it did as a running one does.
  const list = $('activity-list'), tools = activeId ? recentTools(conversationOf(activeId)) : [];
  const signature = tools.map(tool => `${tool.key}:${tool.revision}`).join(' ');
  if (list.dataset.signature === signature && list.childElementCount) return;
  list.dataset.signature = signature;
  if (!tools.length) { list.replaceChildren(element('p', 'empty-hint', 'Tool runs and file changes appear here.')); return; }
  const fragment = document.createDocumentFragment(), changed = filesChanged(conversationOf(activeId).messages).reverse();
  if (changed.length) {
    fragment.append(element('h3', 'activity-heading', `Files changed · ${changed.length}`));
    for (const file of changed.slice(0, 40)) {
      const row = element('div', 'activity-row'); row.append(icon('code'));
      const detail = element('div'); detail.append(element('span', 'code', file.path)); if (file.edits > 1) detail.append(element('small', '', `${file.edits} edits`)); row.append(detail); fragment.append(row);
    }
    fragment.append(element('h3', 'activity-heading', 'Steps, newest first'));
  }
  for (const tool of tools) {
    const line = toolLine(tool), trouble = toolTrouble(tool), row = element('div', 'activity-row'); row.dataset.status = tool.status;
    const [lane] = toolLanes(tool);
    if (lane) {
      const chip = element('span', 'lane-chip', laneInitials(lane.agent));
      chip.dataset.lane = laneFor(lane.role || lane.agent); chip.setAttribute('aria-hidden', 'true'); row.append(chip);
    } else row.append(icon(toolIcon(tool.name)));
    const detail = element('div'), note = trouble || (tool.status === 'error' ? 'Failed' : duration(tool.at - tool.startedAt));
    detail.append(element('span', '', `${line.verb} ${line.detail}`.trim())); if (note) detail.append(element('small', '', note)); row.append(detail); fragment.append(row);
  }
  list.replaceChildren(fragment);
}
function contextCard(title, symbol, text) {
  const card = element('div', 'context-card'), heading = element('h3'); heading.append(icon(symbol), document.createTextNode(title)); card.append(heading); if (text) card.append(element('p', '', text)); return card;
}
function renderContext() {
  const fragment = document.createDocumentFragment(), session = current(), project = projectOf(session);
  if (!session) fragment.append(element('p', 'empty-hint', 'Open a session to see its context.'));
  else {
    const state = conversationOf(activeId);
    fragment.append(contextCard('Project', 'folder', project?.path));
    fragment.append(contextCard('Memory', 'memory', 'Session history is private to this conversation. Project notes and the source-linked vector index are shared by sessions in this project.'));
    const peers = workspace.runtime.filter(r => r.id !== activeId && sessionIndex.byId.get(r.id)?.projectId === session.projectId);
    const collaboration = contextCard('Collaboration', 'people', peers.length ? `${peers.length} peer session${peers.length > 1 ? 's' : ''}. Same-project peer notices and overlapping-file safeguards run automatically at agent boundaries.` : 'New sessions in this project automatically join the existing coordination layer.');
    for (const peer of peers) { const p = workspace.sessions.find(s => s.id === peer.id); const button = element('button', 'quiet-button', p.title); button.onclick = () => tryAction(() => openSession(peer.id)); collaboration.append(button); } fragment.append(collaboration);
    const resources = contextCard('Skills & tools', 'compass', 'Available through the harness’s on-demand discovery. Tool schemas enter context when needed.');
    const browse = element('button', 'quiet-button', 'Browse commands'); browse.onclick = () => tryAction(showCommands); resources.append(browse); fragment.append(resources);
    if (state.stats) fragment.append(contextCard('This session', 'chat', `${state.stats.userMessages} requests · ${state.stats.toolCalls} tool calls · ${state.stats.totalMessages} messages`));
    if (state.stats?.costLabel) {
      const parts = Object.entries({ Main: state.stats.costParts?.main, Delegated: state.stats.costParts?.delegated, Helpers: state.stats.costParts?.helpers }).filter(([, cost]) => cost > 0);
      fragment.append(contextCard('Total cost', 'chat', `${[costText(state.stats), costExplanation(state.stats)].filter(Boolean).join(' · ')}${parts.length > 1 ? ` · ${parts.map(([name, cost]) => `${name} $${cost.toFixed(3)}`).join(' · ')}` : ''}`));
    }
    for (const [key, value] of viewOf(activeId).widgets) {
      if (!value) continue;
      fragment.append(contextCard(strip(key).slice(0, 70), 'file', strip(value).slice(0, 1500)));
    }
  }
  $('context-content').replaceChildren(fragment);
}
function resizePrompt() { const prompt = $('prompt'); prompt.style.height = 'auto'; prompt.style.height = `${Math.min(prompt.scrollHeight, Math.min(200, innerHeight * .25))}px`; renderChrome(); }
function renderAttachments() {
  const fragment = document.createDocumentFragment();
  for (const [index, part] of (attachments.get(activeId) || []).entries()) {
    const item = element('div', 'attachment'), image = element('img'); image.src = `data:${part.mimeType};base64,${part.data}`; image.alt = part.name || 'Attached image';
    const remove = element('button'); remove.append(icon('close')); remove.setAttribute('aria-label', `Remove ${part.name || 'image'}`); remove.onclick = () => { attachments.get(activeId).splice(index, 1); renderAttachments(); renderChrome(); };
    item.append(image, remove); fragment.append(item);
  }
  $('attachment-list').replaceChildren(fragment);
}
// A near-miss command is offered back, never sent as typed: Enter (the focused
// button) puts the correction in the composer and sends it.
function offerCorrection(id, check) {
  const fixes = check.fixes.map(fix => fix.to).join(' ');
  modal(`Did you mean ${fixes}?`, content => {
    content.append(element('p', '', `You typed ${check.fixes.map(fix => fix.from).join(', ')}, which is not a command here.`));
    if (check.unrecognized?.length) content.append(element('p', '', `${check.unrecognized.join(', ')} matches no command and stays in the text as words.`));
    content.append(element('pre', 'command-preview', check.text.length > 400 ? `${check.text.slice(0, 399)}…` : check.text));
    const actions = element('div', 'dialog-actions'), keep = element('button', 'quiet-button', 'Keep editing'), use = element('button', 'primary-button', `Use ${fixes}`);
    keep.onclick = () => { closeModal(false); $('prompt').focus(); };
    use.onclick = () => { closeModal(false); setEditorDraft(id, check.text, true); tryAction(() => sendPrompt(null, { checked: true })); };
    actions.append(keep, use); content.append(actions); queueMicrotask(() => use.focus());
  });
}
async function sendPrompt(event, { checked = false, later = false } = {}) {
  event?.preventDefault();
  closeCommandMenu();
  const id = activeId, session = current(); if (!session || opening) return;
  const state = conversationOf(id); if (state.sending) return;
  const message = $('prompt').value.trim(), images = [...(attachments.get(id) || [])];
  if (!message && !images.length) return;
  let reading = null;
  if (/^\/architecture\s*$/.test(message)) { setEditorDraft(id, ''); return architecture.open(); }
  if (/^\/models?(?:\s|$)/.test(message)) { setEditorDraft(id, ''); return showModels(); }
  if (isStatsCommand(message)) { setEditorDraft(id, ''); setWorkbench(true, 'context'); await refreshStats(id); return; }
  if (/^\/(skills|tools|help)\s*$/.test(message)) { setEditorDraft(id, ''); return showCommands(); }
  if (/^\/new\s*$/.test(message)) { setEditorDraft(id, ''); return newSession(session.projectId); }
  const rename = /^\/name(?:\s+([\s\S]+))?$/.exec(message);
  if (rename) { setEditorDraft(id, ''); return rename[1] ? api.updateSession(id, { title: rename[1].trim() }) : renameSession(id); }
  if (!checked && message.startsWith('/')) {
    state.sending = true;
    let check = null;
    try { check = await api.checkCommand(id, message); }
    catch { check = null; } // The send itself reports a runtime that cannot start.
    finally { state.sending = false; }
    if (activeId !== id || $('prompt').value.trim() !== message) return;
    if (check?.fixes?.length) return offerCorrection(id, check);
    if (check?.terminalOnly) { toast(`${check.terminalOnly} works in the terminal app only. Type / to see what works here.`); return; }
    if (check?.unknown) { toast(`${check.unknown} is not a command. Type / to see the commands.`, 'error'); return; }
    // Words that look like commands but are not would reach the model as text: say so once, then Enter sends as typed.
    if (check?.unrecognized?.length && state.strayOffer !== message) {
      state.strayOffer = message;
      toast(`${check.unrecognized.join(', ')} ${check.unrecognized.length > 1 ? 'are not commands' : 'is not a command'}, so it would be sent as plain words. Press Enter again to send as typed.`);
      return;
    }
    reading = readCommand(message, { commands: await commandsFor(id).catch(() => []), check, goal: goalOf(id) });
  }
  state.strayOffer = null;
  session.draft = '';
  $('prompt').value = ''; attachments.set(id, []); renderAttachments(); resizePrompt(); drawLens(null);
  return deliver(id, message, images, reading, true, later);
}
// Sends one message or command and keeps its bubble honest: queued, sent, or failed with the draft restorable.
async function deliver(id, message, images, reading, restoreDraft, later = false) {
  const state = conversationOf(id);
  state.sending = true; state.error = '';
  const optimistic = { key: crypto.randomUUID(), kind: 'user', content: [{ type: 'text', text: message }, ...images.map(({ name, ...part }) => part)], optimistic: true, delivery: state.busy ? later ? 'Queued for after this turn' : 'Steering · read at the next step' : 'Sending…', revision: 0, ...(reading ? { command: reading } : {}) };
  stagePendingInput(state, optimistic); viewOf(id).pinned = true;
  renderMessages();
  try {
    const result = await api.prompt(id, message, images.map(({ name, ...part }) => part), later ? 'followUp' : 'steer', optimistic.key);
    if (result?.disposition === 'handled') settlePendingInput(conversations.get(id) ?? state, optimistic.key, 'handled');
  }
  catch (error) {
    const owner = conversations.get(id) ?? state;
    const failed = settlePendingInput(owner, optimistic.key, 'failed');
    if (failed) owner.error = safeError(error);
    const session = workspace.sessions.find(s => s.id === id);
    if (failed && restoreDraft && session && !session.draft && !(attachments.get(id)?.length)) {
      setEditorDraft(id, message); attachments.set(id, images);
      if (activeId === id) renderAttachments();
    }
  } finally { state.sending = false; if (activeId === id) { renderMessages(); renderChrome(); } }
}

// The goal this session holds: the goal extension's live status line (see goalStatusText) once its runtime
// runs, and before that the last goal snapshot in the saved transcript, so a reopened session shows it at once.
const goalOf = id => !id ? null : workspace.runtime.some(r => r.id === id && r.status === 'ready') ? goalFromStatus(viewOf(id).widgets.get('goal')) : viewOf(id).savedGoal ?? null;
const goalPaused = () => goalOf(activeId)?.status === 'paused';
function renderGoal() {
  const id = activeId, goal = goalOf(id), runtime = workspace.runtime.find(r => r.id === id);
  $('goal-strip').hidden = !goal;
  if (!goal) return;
  const busy = Boolean(conversationOf(id).busy || runtime?.busy);
  const state = goal.status === 'active' ? busy ? 'Goal running' : 'Goal open' : goal.status === 'paused' ? 'Goal paused' : 'Goal stalled';
  const pill = $('goal-pill');
  pill.dataset.status = goal.status === 'active' && busy ? 'running' : goal.status;
  pill.querySelector('span').textContent = `${state} · ${goal.settled}/${goal.total} criteria settled`;
  pill.title = goal.status === 'active' ? busy ? 'Working toward the goal; it continues on its own until every criterion has evidence.' : 'The goal is open but nothing is running. Your next message continues it, or press Resume.' : goal.status === 'paused' ? 'Paused: no automatic continuations until you resume.' : 'Stalled: continuations stopped without new evidence. Retry gives it another try.';
  const action = goal.status === 'blocked' ? 'retry' : !busy ? 'resume' : null;
  $('goal-action').hidden = !action;
  if (action) { $('goal-action').textContent = action === 'retry' ? 'Retry' : 'Resume'; $('goal-action').dataset.command = `/goal ${action}`; }
}
async function runCommand(id, text) {
  if (!id || conversationOf(id).sending) return;
  let check, commands = [];
  try { [commands, check] = await Promise.all([commandsFor(id), api.checkCommand(id, text)]); } catch { /* the send reports a runtime that cannot start */ }
  return deliver(id, text, [], readCommand(text, { commands, check, goal: goalOf(id) }), false);
}
function showGoalMenu() {
  const id = activeId, goal = goalOf(id); if (!goal) return;
  modal('Goal', content => {
    content.append(element('p', '', `${goal.status === 'blocked' ? 'Stalled' : goal.status[0].toUpperCase() + goal.status.slice(1)} · ${goal.settled} of ${goal.total} criteria settled.`));
    const list = element('div', 'dialog-list');
    list.append(actionButton('Show criteria and evidence', 'file', () => runCommand(id, '/goal')));
    if (goal.status !== 'active' || !conversationOf(id).busy) list.append(actionButton(goal.status === 'blocked' ? 'Retry the goal' : 'Resume the goal', 'restore', () => runCommand(id, goal.status === 'blocked' ? '/goal retry' : '/goal resume')));
    if (goal.status === 'active') list.append(actionButton('Pause automatic continuations', 'stop', () => runCommand(id, '/goal pause')));
    list.append(actionButton('Mark achieved', 'check', () => runCommand(id, '/goal done')));
    list.append(element('hr'), actionButton('Clear the goal', 'trash', () => runCommand(id, '/goal clear'), true));
    content.append(list);
  });
}

// Composer lens: commands are marked where they stand and one line says what Enter will do.
// The marks overlay sits behind the transparent textarea with identical metrics.
let lensTimer, lensSequence = 0, lensText = '', lensReading = null;
function drawLens(reading = lensReading, text = $('prompt').value) {
  lensReading = reading; lensText = text;
  const marks = $('prompt-marks');
  // Plain text needs no mirror: the overlay only carries text while there is something to mark.
  marks.replaceChildren(reading?.marks?.length ? markedText(text, reading.marks) : '');
  if (reading?.marks?.length && text.endsWith('\n')) marks.append(document.createTextNode(' '));
  marks.scrollTop = $('prompt').scrollTop;
  const lens = $('command-lens');
  lens.hidden = !reading; if (!reading) return;
  lens.textContent = reading.text; lens.dataset.tone = reading.tone;
}
function scheduleLens() {
  const text = $('prompt').value;
  // Keep only marks the edit did not touch, so they never drift while the core reads the new text.
  let same = 0; while (same < text.length && same < lensText.length && text[same] === lensText[same]) same++;
  drawLens(lensReading && /^\s*\//.test(text) ? { ...lensReading, marks: lensReading.marks.filter(mark => mark.end <= same) } : null, text);
  clearTimeout(lensTimer);
  if (/^\s*\//.test(text) && !isStatsCommand(text) && !passiveStatsPrefix(activeId, text)) lensTimer = setTimeout(() => void updateLens(), 140);
}
async function updateLens() {
  const id = activeId, text = $('prompt').value, sequence = ++lensSequence;
  if (!id || !/^\s*\//.test(text) || isStatsCommand(text) || passiveStatsPrefix(id, text)) return drawLens(null);
  let commands = [], check;
  try { [commands, check] = await Promise.all([commandsFor(id), api.checkCommand(id, text)]); } catch { /* the lens is a reading aid only */ }
  if (sequence !== lensSequence || id !== activeId || text !== $('prompt').value) return;
  drawLens(readCommand(text, { commands, check, goal: goalOf(id) }), text);
}

function closeModal(cancelled = true) {
  clearTimeout(modalTimer); modalTimer = null;
  const cancel = modalCancel; modalCancel = null; modalOwner = null; modelsRefresh = null; settingsGoTo = null; teamReload = null;
  renderChrome();
  $('dialog').classList.remove('wide', 'settings');
  if ($('dialog').open) $('dialog').close();
  $('dialog-content').replaceChildren();
  if (cancelled) cancel?.();
  queueMicrotask(showNextExtension);
}
function modal(title, build, onCancel) {
  if ($('dialog').open) closeModal();
  modalSequence++;
  modalCancel = onCancel; $('dialog-title').textContent = title; $('dialog-content').replaceChildren();
  build($('dialog-content')); $('dialog').showModal();
}
// Opens at once, then fills: a closed session starts its runtime on first use,
// which takes several seconds, and a click must never look ignored meanwhile.
async function loadingModal(title, id, load, build, { passive = false } = {}) {
  const starting = !passive && !workspace.runtime.some(r => r.id === id && r.status === 'ready');
  modal(title, content => {
    const status = element('p', 'dialog-loading'); status.setAttribute('role', 'status');
    const mark = element('span', 'working-mark'); mark.append(element('i'), element('i'), element('i'));
    status.append(mark, element('span', '', starting ? 'Starting this session…' : 'Loading…')); content.append(status);
  });
  const sequence = modalSequence, live = () => sequence === modalSequence && $('dialog').open;
  try {
    const data = await load();
    if (live()) { $('dialog-content').replaceChildren(); build($('dialog-content'), data); }
  } catch (error) {
    if (!live()) return;
    const retry = element('button', 'quiet-button', 'Try again'); retry.onclick = () => tryAction(() => loadingModal(title, id, load, build, { passive }));
    $('dialog-content').replaceChildren(element('p', 'dialog-error', safeError(error)), retry);
  }
}
function showRecoveredInput(id) {
  return loadingModal('Recovered messages', id, () => refreshRecoveredInput(id), (content, entries) => {
    if (!entries.length) { content.append(element('p', 'empty-hint', 'No recovered messages.')); return; }
    const list = element('div', 'dialog-list');
    const more = element('button', 'quiet-button', 'Show more recovered messages');
    let shown = 0;
    function appendPage(focus) {
      const first = shown;
      for (const item of entries.slice(shown, shown + 48)) {
        const images = item.imageCount ? `${item.imageCount} image${item.imageCount === 1 ? '' : 's'}` : '';
        const label = item.preview || images;
        list.append(actionButton(item.preview && images ? `${label} · ${images}` : label, 'chat', () => reviewRecoveredInput(id, item)));
        shown++;
      }
      more.hidden = shown === entries.length;
      if (focus) list.children[first]?.focus();
    }
    more.onclick = () => appendPage(true);
    content.append(list, more);
    appendPage(false);
  }, { passive: true });
}
function reviewRecoveredInput(id, record) {
  return loadingModal('Review recovered message', id,
    () => api.reviewRecoveredInput(id, record.batchId, record.id), (content, item) => {
      const sequence = modalSequence;
      if (item.text) content.append(element('pre', 'command-preview', item.text));
      if (item.images.length) content.append(imageNodes(item.images));
      const actions = element('div', 'dialog-actions');
      const back = element('button', 'quiet-button', 'Back');
      const send = element('button', 'primary-button', 'Send recovered message');
      back.onclick = () => { void showRecoveredInput(id); };
      send.onclick = () => tryAction(async () => {
        send.disabled = true;
        try {
          const result = await api.sendRecoveredInput(id, record.batchId, record.id, item.digest);
          if (modalSequence === sequence && $('dialog').open) closeModal(false);
          if (activeId === id) {
            $('prompt').focus();
            toast(result?.status === 'delivered' ? 'Recovered message delivered.' : 'Recovered message submitted.');
          }
          await refreshRecoveredInput(id);
        } finally { send.disabled = false; }
      });
      actions.append(back, send);
      content.append(actions);
      back.focus();
    }, { passive: true });
}
function actionButton(label, symbol, handler, danger = false) {
  const button = element('button', danger ? 'danger' : ''); button.append(icon(symbol), element('span', '', label)); button.onclick = () => { closeModal(false); tryAction(handler); }; return button;
}
function showProjectMenu(id) {
  const project = workspace.projects.find(p => p.id === id); if (!project) return;
  modal(project.name, content => {
    const list = element('div', 'dialog-list');
    if (project.archived) list.append(actionButton('Restore project', 'restore', () => api.projectAction(id, 'restore')));
    else {
      list.append(actionButton('New session', 'plus', () => newSession(id)));
      const archive = actionButton('Archive project', 'archive', () => api.projectAction(id, 'archive'));
      archive.querySelector('span').append(element('small', '', 'Hides the project and its sessions from the sidebar. Restore it from Archive.'));
      list.append(archive);
    }
    content.append(list);
  });
}
function showSessionMenu(id) {
  const session = workspace.sessions.find(s => s.id === id); if (!session) return;
  if (projectOf(session)?.archived) return showProjectMenu(session.projectId);
  modal(session.title, content => {
    const list = element('div', 'dialog-list');
    if (session.state === 'archived') list.append(actionButton('Restore session', 'restore', () => api.sessionAction(id, 'restore')));
    else {
      list.append(actionButton(session.state === 'closed' ? 'Open session' : 'Close session', session.state === 'closed' ? 'chat' : 'close', () => session.state === 'closed' ? openSession(id) : api.sessionAction(id, 'close')));
      list.append(actionButton('Rename', 'file', () => renameSession(id)));
      list.append(actionButton('Archive session', 'archive', () => api.sessionAction(id, 'archive')));
      list.append(actionButton('Export conversation…', 'export', async () => { await openSession(id); return api.exportSession(id); }));
    }
    list.append(element('hr'), actionButton('Delete session…', 'trash', () => api.sessionAction(id, 'delete'), true)); content.append(list);
  });
}
function renameSession(id) {
  const session = workspace.sessions.find(s => s.id === id); if (!session) return;
  modal('Rename session', content => {
    const form = element('form'), input = element('input'); input.value = session.title; input.maxLength = 120; input.setAttribute('aria-label', 'Session name');
    const actions = element('div', 'dialog-actions'), save = element('button', 'primary-button', 'Save'); save.type = 'submit'; actions.append(save); form.append(input, actions);
    form.onsubmit = event => { event.preventDefault(); tryAction(async () => { await api.updateSession(id, { title: input.value }); closeModal(false); }); }; content.append(form); queueMicrotask(() => { input.focus(); input.select(); });
  });
}
// One row per model id. A model that several providers offer shows each of them on its
// row; choosing one there is remembered for that model and used from then on.
function modelRows(models, current) {
  const byId = new Map();
  for (const entry of models) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  return [...byId.values()].map(entry => {
    const providers = entry.providers?.length ? entry.providers : [entry.provider];
    const active = current?.id === entry.id && providers.includes(current.provider) ? current.provider : providers.includes(entry.preferred) ? entry.preferred : entry.provider;
    const text = `${entry.name || entry.id} ${entry.id} ${providers.map(provider => `${provider} ${provider}/${entry.id}`).join(' ')}`;
    return { ...modelRow(`${active}/${entry.id}`, { name: entry.name, provider: active, id: entry.id }), providers, active, initial: active, preferred: entry.preferred ?? null, upstream: entry.upstream ?? '', upstreams: entry.upstreams ?? [], routes: entry.routes ?? {}, text };
  });
}
// A provider's colour: its hue goes on the element, lightness and chroma come from the stylesheet.
function toned(node, slug) { node.classList.add('tone'); node.style.setProperty('--hue', providerHue(slug)); return node; }
// The small coloured square with the provider's letters; the name is always written beside it.
function providerMark(slug) { const mark = toned(element('span', 'provider-mark', providerMonogram(slug)), slug); mark.setAttribute('aria-hidden', 'true'); return mark; }
const KIND_ICONS = { subscription: 'kind-subscription', api: 'kind-key', router: 'kind-router', local: 'kind-local', auto: 'tune' };
// What a route is, as an icon with its words for the reader that cannot see it.
function routeKindIcon(kind) {
  const holder = element('span', 'route-kind'); holder.title = KIND_LABELS[kind] ?? ''; holder.setAttribute('aria-hidden', 'true'); holder.append(icon(KIND_ICONS[kind] ?? KIND_ICONS.api)); return holder;
}
// Speed and cache numbers that arrive after the picker is drawn: measured on this machine per route, and
// OpenRouter's own per-upstream figures (fetched for the first rows, or cached from an earlier look).
let pickerFacts = { measured: {}, upstreams: {} };
const upstreamDetails = new Map();
function upstreamSpeedOf(id, pinned) {
  const detail = upstreamDetails.get(id) ?? pickerFacts.upstreams[id];
  return detail ? upstreamSpeed(detail, pinned) : null;
}
function factsLine(row) {
  const line = element('span', 'model-facts');
  const facts = rowFacts({ route: row.routes[row.active], measured: pickerFacts.measured[`${row.active}/${row.id}`], upstream: row.active === 'openrouter' ? upstreamSpeedOf(row.id, row.upstream) : null });
  for (const fact of facts) {
    const item = element('span', 'fact'); item.dataset.fact = fact.key; item.title = fact.title;
    item.append(icon(fact.icon), element('span', '', fact.text)); line.append(item);
  }
  line.hidden = !facts.length;
  return line;
}
function modelRowView(row, isCurrent, choose) {
  const item = element('div', 'model-row'); item.dataset.current = String(isCurrent);
  toned(item, row.active);
  const pick = element('button', 'model-pick'); pick.type = 'button';
  const label = element('span', 'model-label'); label.append(element('span', 'model-name', row.name));
  if (row.name !== row.id) label.append(element('code', 'model-id', row.id));
  label.append(factsLine(row));
  pick.append(providerMark(row.active), label); if (isCurrent) pick.append(icon('check'));
  // Choosing a provider other than the one the row opened on is a decision worth remembering.
  pick.onclick = () => choose(pick, row.active, row.active !== row.initial);
  const routes = element('div', 'model-routes');
  const routeLabel = provider => { const kind = row.routes[provider]?.kind; return kind ? routeKindIcon(kind) : null; };
  if (row.providers.length > 1) {
    routes.setAttribute('role', 'group'); routes.setAttribute('aria-label', `Provider for ${row.name}. Left and Right arrows change it`);
    for (const provider of row.providers) {
      const chip = toned(element('button', 'route-chip'), provider); chip.type = 'button'; chip.setAttribute('aria-pressed', String(provider === row.active));
      const kind = routeLabel(provider); if (kind) chip.append(kind);
      chip.append(element('span', '', provider));
      if (kind) chip.title = KIND_LABELS[row.routes[provider].kind];
      if (provider === row.preferred) chip.dataset.saved = 'true';
      chip.onclick = () => choose(chip, provider, true); routes.append(chip);
    }
  } else {
    const fixed = toned(element('span', 'route-fixed'), row.active), kind = routeLabel(row.active);
    if (kind) fixed.append(kind);
    fixed.append(element('span', '', row.active)); routes.append(fixed);
  }
  item.append(pick, routes);
  // Without the upstream catalog bridge, only the saved slugs can be offered.
  if (row.active === 'openrouter' && (row.upstreams.length || api.modelUpstreams)) item.append(upstreamControl(row, () => refreshFacts(item)));
  return item;
}
function refreshFacts(item) {
  const row = item._row; if (!row) return;
  item.querySelector('.model-facts')?.replaceWith(factsLine(row));
}
// Loads the routes the composer chip reads: the saved provider of each model.
function loadRoutes() {
  routesRequested = true;
  api.modelChoices(activeId ?? undefined).then(choices => rememberChoices(choices.models)).catch(error => toast(safeError(error), 'error'));
}
function rememberChoices(models) { routeEntries = models; renderChrome(); }
// A provider the person just saved shows as saved at once, before the next catalog refresh.
function markPreferred(id, provider) { for (const entry of routeEntries ?? []) if (entry.id === id) entry.preferred = provider; renderChrome(); }
// One fetch per model and picker opening. A failed fetch is not kept, so opening the control again retries it.
function fetchUpstreams(id) {
  if (!upstreamLists.has(id)) {
    upstreamLists.set(id, api.modelUpstreams(id).then(result => {
      if (result?.error) upstreamLists.delete(id);
      return result ?? {};
    }, error => { upstreamLists.delete(id); return { error: safeError(error) }; }));
  }
  return upstreamLists.get(id);
}
// The OpenRouter upstream a model is pinned to. Its list is fetched when the control opens, never when the picker draws.
function upstreamControl(row, onDetails = () => {}) {
  const wrap = element('div', 'route-upstreams');
  const toggle = element('button', 'route-upstream-toggle'); toggle.type = 'button'; toggle.setAttribute('aria-expanded', 'false');
  const panel = element('div', 'route-upstream-panel'); panel.hidden = true; panel.setAttribute('role', 'group'); panel.setAttribute('aria-label', `OpenRouter upstreams for ${row.name}`);
  const sorter = element('div', 'route-upstream-sort'); sorter.setAttribute('role', 'group'); sorter.setAttribute('aria-label', 'Sort upstreams by');
  const rows = element('div', 'route-upstream-rows'), status = element('p', 'route-upstream-status'), keyHint = element('p', 'route-upstream-status'); status.setAttribute('role', 'status');
  panel.append(sorter, rows, status, keyHint); wrap.append(toggle, panel);
  let sortBy = 'price', last = {};
  for (const [key, text] of [['price', 'Price'], ['speed', 'Speed']]) {
    const button = element('button', 'route-sort', text); button.type = 'button'; button.dataset.sort = key; button.setAttribute('aria-pressed', String(key === sortBy));
    button.onclick = () => { sortBy = key; for (const other of sorter.children) other.setAttribute('aria-pressed', String(other === button)); draw(last); };
    sorter.append(button);
  }
  const showPinned = () => { toggle.textContent = row.upstream ? `Upstream: ${row.upstream}` : 'Upstream: any'; };
  const markPinned = () => { for (const button of rows.querySelectorAll('.route-upstream-row')) button.setAttribute('aria-pressed', String(button.dataset.slug === (row.upstream || ''))); };
  const pin = slug => tryAction(async () => {
    await api.setModelUpstream(row.id, slug || null);
    row.upstream = slug; showPinned(); markPinned(); onDetails();
  });
  const fact = (iconName, text, title) => { const node = element('span', 'fact'); node.title = title; node.append(icon(iconName), element('span', '', text)); return node; };
  // Saved slugs stay usable while the catalog loads or after it fails.
  const draw = (result, pending = false) => {
    last = result;
    const fetched = Array.isArray(result?.upstreams) ? result.upstreams : [], details = result?.upstreamDetails ?? {};
    const slugs = sortUpstreams([...new Set([...fetched, ...row.upstreams, row.upstream].filter(slug => typeof slug === 'string' && slug))], details, sortBy);
    sorter.hidden = slugs.length < 2;
    rows.replaceChildren(...[{ slug: '', detail: {} }, ...slugs.map(slug => ({ slug, detail: details[slug] ?? {} }))].map(({ slug, detail }) => {
      const button = element('button', 'route-upstream-row'); button.type = 'button'; button.dataset.slug = slug;
      const name = element('span', 'route-upstream-name');
      if (slug) { toned(button, slug); name.append(providerMark(slug)); }
      name.append(element('span', '', (typeof detail.name === 'string' && detail.name) || slug || 'Any upstream'));
      button.append(name);
      if (slug) {
        const meta = element('span', 'route-upstream-meta');
        const speed = [speedText(detail.tokensPerSecond), Number.isFinite(detail.firstTokenMs) ? `${(detail.firstTokenMs / 1000).toFixed(1)} s to first token` : ''].filter(Boolean);
        const line = element('span', 'route-upstream-speed');
        line.append(fact('speed', speed.join(' · ') || 'speed not reported', 'Median over the last 30 minutes, reported by OpenRouter'));
        meta.append(line);
        const facts = element('span', 'route-upstream-facts');
        const price = formatPrices(detail); if (price) facts.append(fact('price', price, 'Price per million tokens'));
        if (Number.isFinite(detail.cacheReadPrice) && detail.cacheReadPrice > 0) facts.append(fact('cache', `cache ${formatPrice(detail.cacheReadPrice)}`, 'Price per million cached input tokens read'));
        if (detail.implicitCaching === true) facts.append(fact('cache', 'implicit caching', 'The provider caches repeated prompts without being asked'));
        const context = formatContext(detail.context); if (context) facts.append(fact('context', context, 'Context window in tokens'));
        if (typeof detail.quantization === 'string' && detail.quantization) facts.append(element('span', 'fact quant', detail.quantization));
        if (facts.childNodes.length) meta.append(facts);
        button.append(meta);
      }
      button.onclick = () => pin(slug);
      return button;
    }));
    const error = typeof result?.error === 'string' ? result.error : '';
    status.classList.toggle('dialog-error', Boolean(error));
    status.textContent = error || (pending ? 'Loading upstreams…' : slugs.length ? '' : 'No upstreams are listed for this model.');
    keyHint.textContent = !pending && result?.hasApiKey === false ? 'Add an OpenRouter key to see provider speeds.' : '';
    markPinned();
  };
  toggle.onclick = () => {
    const willOpen = panel.hidden;
    panel.hidden = !willOpen; toggle.setAttribute('aria-expanded', String(willOpen));
    if (!willOpen) return;
    if (!api.modelUpstreams) return draw({});
    draw({}, true);
    fetchUpstreams(row.id).then(result => { rememberUpstreams(row.id, result); draw(result); onDetails(); });
  };
  showPinned();
  return wrap;
}
function rememberUpstreams(id, result) { if (result?.upstreamDetails && Object.keys(result.upstreamDetails).length) upstreamDetails.set(id, result.upstreamDetails); }
async function showModels() {
  const id = activeId; if (!id) return;
  upstreamLists.clear();
  await loadingModal('Choose a model', id, () => api.modelChoices(id), (content, choices) => {
    let { models, current } = choices;
    rememberChoices(models);
    $('dialog').classList.add('wide');
    const search = element('input', 'dialog-search'); search.type = 'search'; search.placeholder = 'Search models or providers'; search.setAttribute('aria-label', 'Search models');
    const list = element('div', 'dialog-list model-list');
    const choose = (button, provider, remember) => tryAction(async () => {
      const row = button.closest('.model-row')._row;
      button.disabled = true; button.setAttribute('aria-busy', 'true');
      try { if (remember) { await api.setModelProvider(row.id, provider); markPreferred(row.id, provider); } await api.setModel(id, provider, row.id); closeModal(false); }
      finally { button.disabled = false; button.removeAttribute('aria-busy'); }
    });
    const draw = () => {
      const live = conversationOf(id).model, shown = live ? { provider: live.provider, id: live.id } : current;
      const rows = modelRows(models, shown), ranked = rankModels(rows, search.value, shown ? `${shown.provider}/${shown.id}` : '');
      if (!search.value.trim()) ranked.sort((a, b) => Number(b.id === 'auto' && b.active === 'auto') - Number(a.id === 'auto' && a.active === 'auto'));
      const fragment = document.createDocumentFragment();
      for (const row of ranked.slice(0, PICKER_LIMIT)) {
        const view = modelRowView(row, row.id === shown?.id, choose); view._row = row; fragment.append(view);
      }
      if (ranked.length > PICKER_LIMIT) fragment.append(element('p', 'empty-hint', `${ranked.length - PICKER_LIMIT} more: type to narrow`));
      if (!ranked.length) fragment.append(element('p', 'empty-hint', 'No configured models match. Add a provider in Settings.'));
      list.replaceChildren(fragment);
    };
    modelsRefresh = value => { models = value.models; current = value.current; draw(); };
    // Numbers that never block the picker: measured speeds first, then OpenRouter's for the first rows.
    const updateRows = id => { for (const item of list.querySelectorAll('.model-row')) if (item._row && (id === undefined || item._row.id === id)) refreshFacts(item); };
    const prefetch = async () => {
      if (!api.modelUpstreams) return;
      const wanted = [...new Set([...list.querySelectorAll('.model-row')].slice(0, 8).filter(item => item._row.active === 'openrouter' && !upstreamSpeedOf(item._row.id, item._row.upstream)).map(item => item._row.id))];
      const worker = async () => { for (let id; (id = wanted.shift()) !== undefined;) { const result = await fetchUpstreams(id); if (!$('dialog').open) return; rememberUpstreams(id, result); updateRows(id); } };
      await Promise.all([worker(), worker()]);
    };
    if (api.modelFacts) api.modelFacts().then(facts => { if (!$('dialog').open) return; pickerFacts = { measured: facts?.measured ?? {}, upstreams: facts?.upstreams ?? {} }; updateRows(); return prefetch(); }).catch(() => {});
    else prefetch();
    const step = (event, from) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const picks = [...list.querySelectorAll('.model-pick')], next = picks[(from ? picks.indexOf(from) : -1) + (event.key === 'ArrowDown' ? 1 : -1)];
      if (next || (from && event.key === 'ArrowUp')) { event.preventDefault(); (next || search).focus(); }
    };
    // Left and Right move the row's provider; Enter then picks that model through it.
    const turn = (event, item) => {
      const row = item._row, offered = row.providers;
      if (offered.length < 2 || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
      const next = offered[Math.min(offered.length - 1, Math.max(0, offered.indexOf(row.active) + (event.key === 'ArrowRight' ? 1 : -1)))];
      event.preventDefault(); if (next === row.active) return;
      row.active = next;
      const fresh = modelRowView(row, item.dataset.current === 'true', choose); fresh._row = row; item.replaceWith(fresh); fresh.querySelector('.model-pick').focus();
    };
    search.oninput = draw; search.onkeydown = event => step(event, null);
    list.onkeydown = event => { const pick = event.target.closest('.model-pick'); if (pick) { step(event, pick); turn(event, pick.closest('.model-row')); } };
    // Under the list: Refresh catalogs and the way to add a local server or endpoint, which swaps this dialog's list for the add form.
    const footer = catalogRefreshControl(), add = element('button', 'quiet-button catalog-action');
    add.type = 'button'; add.append(icon('plus'), element('span', '', 'Add a local server or endpoint'));
    footer.querySelector('.catalog-refresh-button').after(add);
    // Installed but not running: one line each, above the list, once the harness has looked (the list never waits for it).
    const notices = element('div'), title = $('dialog-title').textContent, sequence = modalSequence;
    const showList = () => { $('dialog-title').textContent = title; content.replaceChildren(search, notices, list, footer); draw(); search.focus(); };
    add.onclick = () => {
      $('dialog-title').textContent = 'Add a local server or endpoint';
      const created = localServerForm({ onBack: showList, onAdded: async () => { await api.refreshCatalogs(id); if (sequence === modalSequence && $('dialog').open) showList(); } });
      content.replaceChildren(created.form); created.focus();
    };
    api.localModels('installs').then(installs => {
      if (sequence !== modalSequence || !$('dialog').open) return;
      for (const install of installs.filter(item => installedButStopped(item) && item.modelCount > 0)) notices.append(startNotice(install, () => api.refreshCatalogs(id)));
    }).catch(() => {});
    content.append(search, notices, list, footer); draw(); search.focus();
  });
}
async function showThinking() {
  const id = activeId; if (!id) return;
  await loadingModal('Thinking level', id, () => api.models(id), (content, { levels }) => { const list = element('div', 'dialog-list'), current = conversationOf(id).thinkingLevel; for (const level of levels) { const button = actionButton(level[0].toUpperCase() + level.slice(1), 'brain', async () => { await api.setThinking(id, level); conversationOf(id).thinkingLevel = level; renderChrome(); }); if (level === current) button.setAttribute('aria-current', 'true'); list.append(button); } content.append(list); });
}
// The session's commands, fetched once per runtime. Menus list commands, then
// skills, with /goal first: it is the one command a task needs. Shortcut
// commands the harness marks hidden still work when typed and are read by the
// command lens; they are just not advertised. A chainable command that is not
// hidden (an extension's own) gets its own group.
function commandsFor(id) {
  // Terminal-only commands cannot run here, so they are not offered.
  if (!commandLists.has(id)) commandLists.set(id, api.commands(id).then(result => [...result.commands.filter(c => !c.interactiveOnly && c.name !== 'architecture'), { name: 'architecture', description: 'See how YunusPi works.' }]).catch(error => { commandLists.delete(id); throw error; }));
  return commandLists.get(id);
}
const COMMAND_GROUPS = [
  { key: 'command', title: 'Commands', note: '/goal keeps working until the result holds; it chooses its own standards.', symbol: 'compass' },
  { key: 'boost', title: 'Standards', note: 'Optional. Add one to a goal to insist on it.', symbol: 'link' },
  { key: 'skill', title: 'Skills', note: 'Load one guide into the session.', symbol: 'file' },
];
const groupOf = command => command.name === 'goal' ? 'command' : command.chainable ? 'boost' : command.source === 'skill' ? 'skill' : 'command';
const listed = commands => commands.filter(c => !c.hidden).sort((a, b) => (b.name === 'goal') - (a.name === 'goal'));
const passiveCommands = [
  { name: 'goal', description: 'Keep working until the goal holds.' },
  ...statsCommands.map(command => ({ name: command.slice(1), description: 'Show recorded session usage.' })),
];
function commandOption(command, symbol) {
  const button = element('button'), detail = element('span', '', `/${command.name}`);
  detail.append(element('small', '', command.description || command.source)); button.append(icon(symbol), detail);
  return button;
}
async function showCommands() {
  const id = activeId; if (!id) { toast('Open a project session first.'); return; }
  await loadingModal('Skills & commands', id, () => commandsFor(id), (content, commands) => {
    const search = element('input', 'dialog-search'); search.type = 'search'; search.placeholder = 'Find a skill or command'; search.setAttribute('aria-label', 'Search skills and commands'); const list = element('div', 'dialog-list');
    const draw = () => {
      list.replaceChildren();
      const query = search.value.toLocaleLowerCase();
      const matches = listed(commands).filter(c => `${c.name} ${c.description ?? ''}`.toLocaleLowerCase().includes(query));
      for (const group of COMMAND_GROUPS) {
        const members = matches.filter(c => groupOf(c) === group.key).slice(0, 150);
        if (!members.length) continue;
        const heading = element('div', 'command-group'); heading.append(element('strong', '', group.title), element('span', '', group.note)); list.append(heading);
        for (const command of members) {
          const button = commandOption(command, group.symbol); if (group.key === 'boost') button.classList.add('boost');
          button.onclick = () => { closeModal(false); setEditorDraft(id, `/${command.name} `, true); }; list.append(button);
        }
      }
      if (!list.childNodes.length) list.append(element('p', 'empty-hint', 'No command matches.'));
    }; search.oninput = draw; content.append(search, list); draw(); search.focus();
  });
}

// Slash menu: typing /… at the start lists commands; after a chainable one,
// typing /… again lists the others that can still join it.
let commandMenu = null, commandMenuRequest = 0;
function slashContext() {
  const prompt = $('prompt'); if (prompt.selectionStart !== prompt.selectionEnd) return null;
  const before = prompt.value.slice(0, prompt.selectionStart);
  const lead = /^\/([\w:-]*)$/.exec(before);
  if (lead) return { kind: 'command', query: lead[1].toLocaleLowerCase(), from: 0 };
  const head = /^\/([\w-]+)\s/.exec(prompt.value), token = /(?:^|\s)\/([\w-]*)$/.exec(before);
  if (head && token) return { kind: 'chain', head: head[1], query: token[1].toLocaleLowerCase(), from: before.length - token[1].length - 1 };
  return null;
}
function closeCommandMenu() {
  commandMenu = null; commandMenuRequest++;
  $('command-menu').hidden = true; $('command-menu').replaceChildren();
  $('prompt').setAttribute('aria-expanded', 'false'); $('prompt').removeAttribute('aria-activedescendant');
}
function rankCommands(commands, query) {
  const score = c => c.name.toLocaleLowerCase().startsWith(query) ? 0 : c.name.toLocaleLowerCase().includes(query) ? 1 : 2;
  return commands.filter(c => score(c) < 2 || (query.length > 1 && (c.description ?? '').toLocaleLowerCase().includes(query))).sort((a, b) => score(a) - score(b));
}
async function updateCommandMenu() {
  const id = activeId, request = ++commandMenuRequest;
  const text = $('prompt').value;
  if (!id || isStatsCommand(text) || !slashContext()) return closeCommandMenu();
  let commands;
  try { commands = passiveStatsPrefix(id, text) && !commandLists.has(id) ? passiveCommands : await commandsFor(id); }
  catch { if (request === commandMenuRequest) closeCommandMenu(); return; }
  const context = slashContext();
  if (request !== commandMenuRequest || id !== activeId || !context) return request === commandMenuRequest ? closeCommandMenu() : undefined;
  const sections = [];
  if (context.kind === 'command') {
    const ranked = rankCommands(listed(commands), context.query);
    for (const group of COMMAND_GROUPS) {
      if (group.key === 'skill' && context.query.length < 2) continue;
      const members = ranked.filter(c => groupOf(c) === group.key).slice(0, group.key === 'boost' ? 8 : 6);
      if (members.length) sections.push({ group, members });
    }
  } else if (commands.find(c => c.name === context.head)?.chainable) {
    const present = new Set([...$('prompt').value.matchAll(/(?:^|\s)\/([\w-]+)/g)].map(match => match[1].toLocaleLowerCase()));
    const members = commands.filter(c => c.chainable && !present.has(c.name) && c.name.startsWith(context.query));
    if (members.length) sections.push({ group: { ...COMMAND_GROUPS.find(group => group.key === 'boost'), note: `Joins /${context.head} in the same message.` }, members });
  }
  if (!sections.length) return closeCommandMenu();
  commandMenu = { context, items: sections.flatMap(section => section.members), index: 0 };
  const fragment = document.createDocumentFragment();
  let position = 0;
  for (const { group, members } of sections) {
    const heading = element('div', 'command-group'); heading.setAttribute('role', 'presentation'); heading.append(element('strong', '', group.title), element('span', '', group.note)); fragment.append(heading);
    for (const command of members) {
      const option = element('div', `command-option${group.key === 'boost' ? ' boost' : ''}`), index = position++;
      option.id = `command-option-${index}`; option.setAttribute('role', 'option');
      const detail = element('span', '', `/${command.name}`); detail.append(element('small', '', command.description || command.source));
      option.append(icon(group.symbol), detail);
      option.onmousedown = event => event.preventDefault();
      option.onclick = () => { commandMenu.index = index; acceptCommand(); };
      fragment.append(option);
    }
  }
  $('command-menu').replaceChildren(fragment); $('command-menu').hidden = false;
  $('prompt').setAttribute('aria-expanded', 'true');
  highlightCommand();
}
function highlightCommand() {
  if (!commandMenu) return;
  for (const option of $('command-menu').querySelectorAll('[role="option"]')) {
    const selected = option.id === `command-option-${commandMenu.index}`;
    option.setAttribute('aria-selected', String(selected));
    if (selected) option.scrollIntoView({ block: 'nearest' });
  }
  $('prompt').setAttribute('aria-activedescendant', `command-option-${commandMenu.index}`);
}
function acceptCommand() {
  if (!commandMenu || !activeId) return;
  const command = commandMenu.items[commandMenu.index], prompt = $('prompt'), { from } = commandMenu.context;
  const after = prompt.value.slice(prompt.selectionStart).replace(/^\S*/, '');
  const insert = `/${command.name} `, value = prompt.value.slice(0, from) + insert + after.replace(/^\s+/, '');
  closeCommandMenu();
  setEditorDraft(activeId, value, true);
  prompt.selectionStart = prompt.selectionEnd = from + insert.length;
}
// Refresh catalogs: every provider (OpenRouter, Friendli, DeepInfra, …) is asked for its model list
// again, past the freshness windows the app keeps on its own, so models released since show up in
// every picker. The result is written beside the button; `onDone` redraws the list the caller shows.
function catalogRefreshControl(onDone) {
  const wrap = element('div', 'catalog-refresh'), button = element('button', 'quiet-button catalog-refresh-button'), label = element('span', '', 'Refresh catalogs'), status = element('p', 'catalog-refresh-status');
  button.type = 'button'; button.append(icon('restore'), label);
  button.title = 'Ask every provider for its current model list';
  status.setAttribute('role', 'status');
  button.onclick = async () => {
    button.disabled = true; button.setAttribute('aria-busy', 'true'); label.textContent = 'Refreshing…'; status.textContent = ''; delete status.dataset.tone;
    try {
      const result = await api.refreshCatalogs(activeId ?? undefined), summary = refreshSummary(result);
      await onDone?.(result);
      status.textContent = summary.text; status.dataset.tone = summary.tone;
    } catch (error) { status.textContent = safeError(error); status.dataset.tone = 'warn'; }
    finally { button.disabled = false; button.removeAttribute('aria-busy'); label.textContent = 'Refresh catalogs'; }
  };
  wrap.append(button, status);
  return wrap;
}
// Team: the model that takes each kind of delegated work. Each choice is saved the
// moment it is made, through the harness's own settings writer; the dialog keeps no copy.
function teamSection() {
  const section = element('div', 'team-section');
  const pickers = new Map();
  const groups = {};
  for (const [key, title] of [['delegation', 'Delegation Models'], ['decision', 'Decision Models'], ['policy', 'Policies & Budgets']]) {
    const group = element('div', 'team-section-group'), header = element('div', 'team-group-header');
    header.append(element('h4', '', title));
    if (key === 'decision') header.append(element('span', 'team-group-badge', 'Auto uses configured providers'));
    group.append(header); section.append(group); groups[key] = group;
  }
  let load = () => Promise.resolve();
  section.prepend(catalogRefreshControl(() => load()));
  let open = null;
  const close = () => { if (!open) return; open.panel.hidden = true; open.toggle.setAttribute('aria-expanded', 'false'); open = null; };
  for (const role of [...TEAM_ROLES, TEAM_VENDOR_PICKER]) {
    const label = element('label', '', role.title), toggle = element('button', 'team-picker'), current = element('span', '', 'Loading…'), hint = element('small', 'team-hint', role.hint);
    toggle.type = 'button'; toggle.id = `team-${role.key}`; toggle.disabled = true; label.htmlFor = toggle.id;
    hint.id = `${toggle.id}-hint`; toggle.setAttribute('aria-describedby', hint.id); toggle.setAttribute('aria-expanded', 'false');
    const markSlot = element('span', 'team-mark'); toggle.append(markSlot, current, icon('down'));
    const panel = element('div', 'team-panel'), search = element('input', 'dialog-search'), list = element('div', 'dialog-list');
    panel.hidden = true; search.type = 'search'; search.placeholder = 'Search models or providers…'; search.setAttribute('aria-label', `Search models for ${role.title}`);
    panel.append(search, list);
    // A model picker ends with the way to add a server: it opens the Local models tab on its form.
    if (!role.fixed) {
      const more = element('div', 'catalog-refresh'), addServer = element('button', 'quiet-button catalog-action');
      addServer.type = 'button'; addServer.append(icon('plus'), element('span', '', 'Add a local server or endpoint'));
      addServer.onclick = () => { close(); settingsGoTo?.('local', 'local-kind'); };
      more.append(addServer); panel.append(more);
    }
    // A fixed picker (two options) has no search; its options are tabbable buttons.
    search.hidden = Boolean(role.fixed);
    const picker = { role, toggle, current, markSlot, panel, search, list, options: [], rows: [], saved: role.fixed ? role.options[0].value : role.first.value };
    const draw = () => {
      list.replaceChildren();
      const ranked = role.decisionOnly && !search.value.trim() ? picker.rows : rankModels(picker.rows, search.value, picker.saved);
      const visible = ranked.slice(0, PICKER_LIMIT);
      const off = role.decisionOnly && ranked.length > PICKER_LIMIT ? ranked.find(row => row.value === 'off') : null;
      if (off && !visible.includes(off)) visible.push(off);
      for (const { option, name, label, provider } of visible) {
        const button = element('button'), text = element('span', '', name);
        if (provider && option.value.includes('/')) { toned(button, provider); button.append(providerMark(provider)); }
        if (option.description) text.append(element('small', 'team-option-meta', option.description));
        else if (name !== label) text.append(element('small', '', label));
        button.classList.toggle('selected', option.value === picker.saved);
        button.type = 'button'; button.append(text);
        if (option.value === picker.saved) button.append(icon('check'));
        button.onclick = () => choose(picker, option);
        list.append(button);
      }
      if (ranked.length > PICKER_LIMIT) list.append(element('p', 'empty-hint', `${ranked.length - PICKER_LIMIT} more: type to narrow`));
      if (!list.childNodes.length) list.append(element('p', 'empty-hint', 'No model matches.'));
    };
    picker.draw = draw;
    search.oninput = draw;
    panel.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); toggle.focus(); }
    };
    search.onkeydown = event => {
      if (event.key === 'Enter') { event.preventDefault(); list.querySelector('button')?.click(); }
    };
    toggle.onclick = () => {
      if (open === picker) { close(); return; }
      close(); open = picker; panel.hidden = false; toggle.setAttribute('aria-expanded', 'true');
      search.value = ''; draw();
      (role.fixed ? list.querySelector('button') : search).focus();
    };
    const row = element('div', 'team-row'); row.append(label, toggle, hint, panel);
    pickers.set(role.key, picker); (role.fixed ? groups.policy : role.decisionOnly ? groups.decision : groups.delegation).append(row);
  }
  const show = picker => { const option = picker.options.find(o => o.value === picker.saved); const slash = picker.saved.indexOf('/'); picker.markSlot.replaceChildren(...(!picker.role.fixed && slash > 0 ? [providerMark(picker.saved.slice(0, slash))] : [])); picker.current.textContent = option ? (option.name ? `${option.name} · ${option.label}` : option.label) : picker.saved; };
  // Saved the moment it is chosen; on failure the earlier choice stays shown.
  const choose = (picker, option) => {
    close(); picker.toggle.focus();
    if (option.value === picker.saved) return;
    const before = picker.saved; picker.saved = option.value; show(picker); picker.toggle.setAttribute('aria-busy', 'true');
    void api.setTeam(picker.role.key, option.value)
      .catch(error => { if (picker.saved === option.value) { picker.saved = before; show(picker); } toast(safeError(error), 'error'); })
      .finally(() => picker.toggle.removeAttribute('aria-busy'));
  };
  // The quota points: a number field shaped like the pickers. Saved when it changes; on failure the earlier value returns.
  const points = element('input', 'team-number'), pointsLabel = element('label', '', 'ChatGPT quota per session'), pointsHint = element('small', 'team-hint', 'Weekly quota points one session may use before helpers switch to legwork. 0 means never.');
  points.type = 'number'; points.min = '0'; points.step = '1'; points.id = 'team-subscriptionPoints'; points.disabled = true; pointsLabel.htmlFor = points.id;
  pointsHint.id = `${points.id}-hint`; points.setAttribute('aria-describedby', pointsHint.id);
  points.onchange = () => {
    const before = points.dataset.saved;
    if (!points.validity.valid || points.value === '') { points.value = before; return; }
    points.setAttribute('aria-busy', 'true');
    void api.setTeam('subscriptionPoints', points.value)
      .then(saved => { points.dataset.saved = points.value = String(saved.subscriptionPoints); })
      .catch(error => { points.value = before; toast(safeError(error), 'error'); })
      .finally(() => points.removeAttribute('aria-busy'));
  };
  { const row = element('div', 'team-row'); row.append(pointsLabel, points, pointsHint); groups.policy.append(row); }
  // A saved value the list does not reach stays chosen, shown as its raw provider/id.
  // Only the newest read is drawn: the first read and the one after Refresh catalogs can finish in either order.
  let latestLoad = 0;
  load = () => { const mine = ++latestLoad; return api.teamSettings().then(({ team, models, selectors, decisionModels }) => {
    if (!$('dialog').open || mine !== latestLoad) return;
    for (const role of [...TEAM_ROLES, TEAM_VENDOR_PICKER]) {
      const picker = pickers.get(role.key);
      picker.saved = team[role.key];
      picker.options = role.fixed ? role.options.map(option => ({ ...option, selected: option.value === picker.saved })) : teamOptions(role, models, picker.saved, selectors, decisionModels);
      picker.saved = picker.options.find(option => option.selected)?.value ?? picker.saved;
      picker.rows = picker.options.map(option => ({ ...modelRow(option.value, { name: option.name || option.label, label: option.label }), option }));
      show(picker); picker.toggle.disabled = false;
    }
    points.dataset.saved = points.value = String(team.subscriptionPoints); points.disabled = false;
  }); };
  // Adding a server on the Local models tab reads this list again, so the new models can be chosen here.
  teamReload = () => load().catch(() => {});
  // A failed read after Refresh catalogs reaches the button, which says so beside it; the first read toasts.
  load().catch(error => { if ($('dialog').open) toast(safeError(error), 'error'); });
  return section;
}
// A setting reads as its name and a line of what it does on the left, and its control on the right.
function settingRow(name, note, control, id = '') {
  const row = element('div', 'setting-row'), text = element('div', 'setting-text');
  text.append(element('b', 'setting-name', name)); if (id) text.append(element('code', 'setting-id', id)); if (note) text.append(element('small', 'setting-note', note));
  row.append(text); if (control) row.append(control);
  return row;
}
function updatesSection() {
  const section = element('div', 'updates-section'), status = element('p', 'settings-note'), details = element('p', 'setting-value');
  const actions = element('div', 'update-actions'), check = element('button', 'quiet-button', 'Check for updates'), apply = element('button', 'primary-button', 'Update now');
  status.setAttribute('role', 'status'); check.type = apply.type = 'button';
  const draw = () => {
    const s = updateStatus;
    details.textContent = `Current: ${s?.currentVersion || workspace.version || 'unknown'}${s?.currentCommit ? ` · ${s.currentCommit.slice(0, 8)}` : ''}${s?.latestVersion || s?.latestCommit ? `  |  Latest: ${s.latestVersion || 'unknown'}${s.latestCommit ? ` · ${s.latestCommit.slice(0, 8)}` : ''}` : ''}`;
    status.textContent = updateProgress || (!s ? 'Check for updates.' : s.status === 'offline' ? 'Offline. Connect to check for updates.' : s.status === 'error' ? `Could not check: ${s.error || 'try again'}` : s.available ? 'An update is available.' : 'YunusPi is up to date.');
    apply.hidden = !(s?.status === 'ok' && s.available); apply.disabled = ['Downloading…', 'Installing & restarting…'].includes(updateProgress);
    $('update-available').hidden = !(s?.status === 'ok' && s.available);
  };
  updateDraw = draw; check.onclick = async () => { check.disabled = true; try { updateStatus = await api.checkUpdate(); updateProgress = ''; } catch (error) { updateProgress = safeError(error); } finally { check.disabled = false; draw(); } };
  apply.onclick = async () => { apply.disabled = true; try { await api.applyUpdate(updateStatus?.latestCommit); } catch (error) { updateProgress = safeError(error); draw(); } };
  actions.append(check, apply); section.append(element('h4', 'settings-subhead', 'Updates'), details, status, actions); draw(); return section;
}
function generalPane() {
  const pane = element('div', 'settings-rows');
  const data = element('button', 'quiet-button', 'Open folder'); data.onclick = () => tryAction(() => api.openData());
  const imported = element('button', 'quiet-button', 'Import…'); imported.onclick = () => { closeModal(false); tryAction(importSession); };
  pane.append(updatesSection());
  pane.append(settingRow('Workspace data', 'Sessions, drafts and settings are stored in a folder on this computer.', data), settingRow('Import a session', 'Add a session you already have to this workspace.', imported));
  const form = element('form', 'credentials-form'), providerLabel = element('label', '', 'Provider ID'), provider = element('input'); provider.id = 'provider-id'; provider.placeholder = 'openai, anthropic, openrouter…'; provider.autocomplete = 'off'; providerLabel.htmlFor = provider.id;
  const keyLabel = element('label', '', 'API key'), key = element('input'); key.id = 'provider-key'; key.type = 'password'; key.autocomplete = 'new-password'; keyLabel.htmlFor = key.id;
  const status = element('p', 'form-status'); status.setAttribute('role', 'status'); const actions = element('div', 'dialog-actions'), save = element('button', 'primary-button', 'Save provider'); save.type = 'submit'; actions.append(save);
  form.append(providerLabel, provider, keyLabel, key, status, actions);
  form.onsubmit = event => { event.preventDefault(); save.disabled = true; void api.saveCredential(provider.value.trim(), key.value).then(() => { key.value = ''; status.textContent = 'Saved. Reconnect a session to load the provider.'; }).catch(error => { status.textContent = safeError(error); }).finally(() => { save.disabled = false; }); };
  pane.append(element('h4', 'settings-subhead', 'Provider keys'), element('p', 'settings-note', 'Existing provider credentials are reused. Add an API key to the harness’s locked credential store.'), form);
  return pane;
}
// Routes the user has saved: a provider chosen for a model, an OpenRouter upstream pinned for it. Each can be cleared here.
function modelsPane() {
  const pane = element('div', 'settings-rows'), list = element('div', 'saved-routes');
  const note = text => { const line = element('p', 'empty-hint', text); line.setAttribute('role', 'status'); return line; };
  const clear = (label, run) => { const button = element('button', 'quiet-button', label); button.onclick = () => { button.disabled = true; tryAction(run).finally(() => { button.disabled = false; }); }; return button; };
  const draw = ({ models }) => {
    rememberChoices(models);
    const saved = new Map();
    for (const entry of models) if ((entry.preferred || entry.upstream) && !saved.has(entry.id)) saved.set(entry.id, entry);
    list.replaceChildren();
    if (!saved.size) { list.append(note('No saved routes. When you pick a provider for a model, or pin an OpenRouter upstream, it is kept here.')); return; }
    const refresh = () => api.modelChoices(activeId ?? undefined).then(draw);
    for (const entry of [...saved.values()].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id))) {
      const controls = element('div', 'setting-controls'), facts = [];
      if (entry.preferred) { facts.push(`through ${entry.preferred}`); controls.append(clear('Clear provider', async () => { await api.setModelProvider(entry.id, null); await refresh(); })); }
      if (entry.upstream) { facts.push(`pinned to ${entry.upstream} on OpenRouter`); controls.append(clear('Clear upstream', async () => { await api.setModelUpstream(entry.id, null); await refresh(); })); }
      list.append(settingRow(entry.name || entry.id, facts.join(', '), controls, entry.name && entry.name !== entry.id ? entry.id : ''));
    }
  };
  list.append(note('Loading…'));
  const load = () => api.modelChoices(activeId ?? undefined).then(draw).catch(error => {
    const retry = element('button', 'quiet-button', 'Try again'); retry.onclick = () => { list.replaceChildren(note('Loading…')); load(); };
    list.replaceChildren(element('p', 'dialog-error', safeError(error)), retry);
  });
  load();
  modelsRefresh = value => draw(value);
  pane.append(element('p', 'settings-note', 'The provider a model runs through, and the OpenRouter upstream it is pinned to. Choose them in the model picker.'), list);
  return pane;
}
// Local and self-hosted servers. The harness finds LM Studio and Ollama on this computer by itself and decides what every
// server lists; these pieces only show it. The one thing that runs a program is a click on Start. They serve Settings > Local
// models, the model picker and the Team pickers alike.
const localStatus = (tag = 'p') => { const line = element(tag, 'local-state'); line.setAttribute('role', 'status'); return line; };
const setLocalState = (line, state) => { line.textContent = state.text; line.dataset.tone = state.tone; };
function localModelList(models) {
  const list = element('ul', 'local-models');
  for (const model of models) {
    const item = element('li'), name = element('code', 'setting-id', model.id), size = element('span', 'local-context', contextLabel(model.contextWindow));
    item.append(name, size);
    if (model.tooSmall) item.append(element('small', 'local-flag', 'Too small for YunusPi'));
    list.append(item);
  }
  return list;
}
function startButton(install) {
  const button = element('button', 'quiet-button', 'Start'); button.type = 'button'; button.setAttribute('aria-label', `Start ${install.name}`);
  return button;
}
// Asks the harness to start the program, with the button busy meanwhile. Resolves to { ok, message }; a refusal such as
// a command to run by hand arrives as ok: false with its message.
async function startInstall(install, button) {
  button.disabled = true; button.setAttribute('aria-busy', 'true'); button.textContent = 'Starting…';
  try { return await api.localModels('start', { kind: install.kind }); }
  finally { button.disabled = false; button.removeAttribute('aria-busy'); button.textContent = 'Start'; }
}
// One line above the model list: a program that is installed and has models on disk, with its server down.
function startNotice(install, onStarted) {
  const line = element('div', 'catalog-refresh'), say = element('p', 'catalog-note', `${install.name} is not running.`), start = startButton(install);
  say.setAttribute('role', 'status'); start.classList.add('catalog-action');
  if (!install.canStart) { start.hidden = true; say.textContent = `${say.textContent} ${install.startHint}`.trim(); }
  start.onclick = async () => {
    delete say.dataset.tone;
    try {
      const answer = await startInstall(install, start);
      if (!answer.ok) { say.textContent = answer.message || `${install.name} did not start.`; say.dataset.tone = 'warn'; return; }
      await onStarted(); line.remove();
    } catch (error) { say.textContent = safeError(error); say.dataset.tone = 'warn'; }
  };
  line.append(say, start);
  return line;
}
// The form that adds a server or endpoint: Test asks it without saving; Add saves it, then `onAdded` reads the model lists again.
// `onBack` adds a Back button where the form replaces another view. Returns the form and a way to put the cursor in it.
function localServerForm({ onAdded, onBack } = {}) {
  const form = element('form', 'local-form'), field = (label, control, wide = false) => { const wrap = element('div', wide ? 'local-field wide' : 'local-field'), tag = element('label', '', label); control.id ||= `local-${label.toLowerCase().replace(/[^a-z]+/g, '-')}`; tag.htmlFor = control.id; wrap.append(tag, control); return wrap; };
  const kind = element('select'), name = element('input'), address = element('input'), models = element('input'), key = element('input'), context = element('input');
  for (const choice of LOCAL_KIND_CHOICES) kind.append(Object.assign(element('option', '', choice.label), { value: choice.kind }));
  name.autocomplete = 'off'; address.type = 'url'; address.required = true; address.autocomplete = 'off'; address.spellcheck = false;
  models.autocomplete = 'off'; models.spellcheck = false; models.placeholder = 'Optional, comma separated';
  key.type = 'password'; key.autocomplete = 'new-password'; context.inputMode = 'numeric'; context.autocomplete = 'off'; context.placeholder = 'Optional, in tokens';
  const modelsField = field('Model ids', models, true);
  const follow = () => { address.placeholder = LOCAL_KIND_CHOICES.find(choice => choice.kind === kind.value).placeholder; modelsField.hidden = !takesModelIds(kind.value); };
  kind.onchange = follow; follow();
  const result = localStatus('div'), actions = element('div', 'dialog-actions'), test = element('button', 'quiet-button', 'Test'), add = element('button', 'primary-button', 'Add server');
  test.type = 'button'; add.type = 'submit';
  const draft = () => ({ kind: kind.value, name: name.value, baseUrl: address.value.trim(), contextWindow: context.value, key: key.value, models: takesModelIds(kind.value) ? models.value : '' });
  const busy = on => { for (const button of [test, add]) { button.disabled = on; if (on) button.setAttribute('aria-busy', 'true'); else button.removeAttribute('aria-busy'); } };
  const say = (text, tone) => { const line = element('p', 'local-state', text); line.dataset.tone = tone; return line; };
  test.onclick = () => {
    if (!address.reportValidity()) return;
    busy(true); result.replaceChildren(element('p', 'local-state', 'Asking the server…'));
    api.localModels('test', { draft: draft() }).then(probe => {
      const state = serverState({ kind: kind.value, implicit: false }, probe), reached = probe.ok && probe.models.length;
      result.replaceChildren(say(reached ? `Reached it: ${state.text}` : state.text, state.tone), ...state.notes.map(note => element('p', 'setting-note', note)), ...(reached ? [localModelList(probe.models)] : []));
    }).catch(error => { result.replaceChildren(say(safeError(error), 'warn')); }).finally(() => busy(false));
  };
  form.onsubmit = event => {
    event.preventDefault(); busy(true);
    api.localModels('add', { draft: draft() }).then(async () => {
      for (const control of [name, address, models, key, context]) control.value = '';
      result.replaceChildren(say('Added. The model list is updating.', 'ok'));
      await onAdded?.();
    }).catch(error => { result.replaceChildren(say(safeError(error), 'warn')); }).finally(() => busy(false));
  };
  if (onBack) { const back = element('button', 'quiet-button', 'Back to models'); back.type = 'button'; back.onclick = onBack; actions.append(back); }
  actions.append(test, add);
  form.append(field('Kind', kind), field('Name', name), field('Address', address, true), modelsField, field('API key', key), field('Context length', context), result, actions);
  return { form, focus: () => kind.focus() };
}
// Settings > Local models. A server is asked when this tab opens, on Check again and on Test; LM Studio and Ollama also
// say whether they are installed and, if their server is down, offer to start it.
function localModelsPane() {
  const pane = element('div', 'settings-rows'), issues = element('div', 'local-issues'), rows = element('div', 'saved-routes');
  // After a change the harness is asked again for every model list, in the background, so every picker shows the new models.
  const reloadPicker = () => { void api.refreshCatalogs(activeId ?? undefined).then(() => teamReload?.()).catch(() => {}); };

  const detect = element('input', 'local-check'); detect.type = 'checkbox'; detect.id = 'local-detect'; detect.disabled = true;
  const detectRow = settingRow('Find LM Studio and Ollama on this computer', 'Looked for on start and whenever model lists refresh. Nothing starts or loads until you choose a model.', detect);
  detectRow.querySelector('.setting-name').id = 'local-detect-name'; detect.setAttribute('aria-labelledby', 'local-detect-name');

  let latest = 0, turnedOff = false;
  // `installs` resolves to what the harness found of LM Studio and Ollama (an empty list when it could not say).
  const serverRow = (server, token, installs) => {
    const row = element('div', 'setting-row local-row'), text = element('div', 'setting-text'), line = localStatus(), controls = element('div', 'setting-controls');
    text.append(element('b', 'setting-name', server.name), element('small', 'setting-note', server.name === kindLabel(server.kind) ? whereOf(server) : `${kindLabel(server.kind)} · ${whereOf(server)}`), line);
    const detail = element('div', 'local-detail'); detail.hidden = true;
    const toggle = element('button', 'quiet-button', 'Models'); toggle.type = 'button'; toggle.hidden = true; toggle.setAttribute('aria-expanded', 'false');
    toggle.onclick = () => { detail.hidden = !detail.hidden; toggle.setAttribute('aria-expanded', String(!detail.hidden)); };
    // A detected program can be started from its row; what Start answers, and how to start it by hand, is said under the state.
    let install;
    const start = startButton({ name: server.name }), hint = element('small', 'setting-note'), failure = localStatus();
    start.hidden = hint.hidden = failure.hidden = true; failure.dataset.tone = 'warn';
    start.onclick = () => {
      failure.hidden = true;
      startInstall(install, start).then(async answer => {
        if (answer.ok) { await load(); reloadPicker(); return; }
        failure.textContent = answer.message || `${install.name} did not start.`; failure.hidden = false;
      }).catch(error => { failure.textContent = safeError(error); failure.hidden = false; });
    };
    if (server.implicit) { text.append(hint, failure); controls.append(start); }
    controls.append(toggle);
    if (!server.implicit) {
      const remove = element('button', 'quiet-button', 'Remove'); remove.type = 'button'; remove.setAttribute('aria-label', `Remove ${server.name}`);
      remove.onclick = () => { remove.disabled = true; tryAction(async () => { await api.localModels('remove', { id: server.id }); await load(); reloadPicker(); }).finally(() => { remove.disabled = false; }); };
      controls.append(remove);
    }
    row.append(text, controls, detail);
    setLocalState(line, serverState(server, undefined));
    const ask = () => Promise.all([api.localModels('probe', { id: server.id }), server.implicit ? installs : undefined]).then(([probe, found]) => {
      if (token !== latest || !$('dialog').open) return;
      install = found?.find(item => item.kind === server.kind);
      const state = serverState(server, probe, install), stopped = server.implicit && probe.absent && installedButStopped(install);
      setLocalState(line, state);
      start.hidden = !(stopped && install.canStart);
      hint.textContent = stopped && !install.canStart ? install.startHint : ''; hint.hidden = !hint.textContent;
      detail.replaceChildren();
      for (const note of state.notes) detail.append(element('p', 'setting-note', note));
      if (probe.ok && probe.models.length) { detail.append(localModelList(probe.models)); toggle.hidden = false; }
      if (state.refused) detail.append(keyForm(server, ask)), detail.hidden = false;
    }).catch(error => { if (token === latest) setLocalState(line, { text: safeError(error), tone: 'warn' }); });
    void ask();
    return row;
  };
  // A server that refused the request gets its key here; it is stored with the provider keys, never in settings.
  const keyForm = (server, again) => {
    const form = element('form', 'local-key'), label = element('label', '', `API key for ${server.name}`), input = element('input'), save = element('button', 'quiet-button', 'Save key'), result = localStatus();
    input.type = 'password'; input.autocomplete = 'new-password'; input.id = `local-key-${server.id}`; label.htmlFor = input.id; save.type = 'submit';
    form.onsubmit = event => {
      event.preventDefault(); save.disabled = true;
      api.localModels('saveKey', { id: server.id, key: input.value }).then(() => { input.value = ''; return again(); }).catch(error => { result.textContent = safeError(error); result.dataset.tone = 'warn'; }).finally(() => { save.disabled = false; });
    };
    form.append(label, input, save, result);
    return form;
  };
  const load = () => {
    const token = ++latest, installs = api.localModels('installs').catch(() => []);
    return api.localModels('list').then(state => {
      if (token !== latest || !$('dialog').open) return;
      detect.checked = state.autoDetect; turnedOff = state.off; detect.disabled = state.off;
      issues.replaceChildren(...(state.off ? ['Local models are turned off by PI_LOCAL_MODELS=off.'] : []).concat(state.issues).map(message => element('p', 'local-issue', message)));
      rows.replaceChildren(...state.servers.map(server => serverRow(server, token, installs)));
      if (!state.servers.length) { const empty = element('p', 'empty-hint', 'No servers yet. Add one below.'); empty.setAttribute('role', 'status'); rows.append(empty); }
    }).catch(error => {
      if (token !== latest) return;
      const retry = element('button', 'quiet-button', 'Try again'); retry.onclick = () => { rows.replaceChildren(); void load(); };
      rows.replaceChildren(element('p', 'dialog-error', safeError(error)), retry);
    });
  };
  detect.onchange = () => {
    const wanted = detect.checked; detect.disabled = true;
    api.localModels('auto', { on: wanted }).then(() => { reloadPicker(); return load(); })
      .catch(error => { detect.checked = !wanted; toast(safeError(error), 'error'); })
      .finally(() => { detect.disabled = turnedOff; });
  };

  const check = element('button', 'quiet-button catalog-refresh-button', 'Check again'); check.type = 'button'; check.prepend(icon('restore'));
  check.onclick = async () => { check.disabled = true; try { await load(); } finally { check.disabled = false; } };

  const created = localServerForm({ onAdded: async () => { await load(); reloadPicker(); } });
  load();
  const head = element('div', 'catalog-refresh'); head.append(check);
  pane.append(detectRow, issues, head, rows, element('h4', 'settings-subhead', 'Add a server or endpoint'), created.form);
  return pane;
}
function showSettings() {
  modal('Settings', content => {
    $('dialog').classList.add('settings');
    const sections = [['general', 'General', generalPane], ['team', 'Team', teamSection], ['models', 'Models', modelsPane], ['local', 'Local models', localModelsPane], ['ml', 'Smart controls', () => createMlSettingsPane({ api, element, settingRow, safeError, toast })]];
    const layout = element('div', 'settings-layout'), nav = element('div', 'settings-nav'), panes = element('div', 'settings-panes');
    nav.setAttribute('role', 'tablist'); nav.setAttribute('aria-label', 'Settings sections');
    const tabs = sections.map(([key, label, build], index) => {
      const tab = element('button', 'settings-tab', label); tab.type = 'button'; tab.id = `settings-tab-${key}`; tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', `settings-pane-${key}`);
      const pane = element('section', 'settings-pane'); pane.id = `settings-pane-${key}`; pane.setAttribute('role', 'tabpanel'); pane.setAttribute('aria-labelledby', tab.id); pane.tabIndex = -1;
      pane.append(element('h3', 'settings-title', label), build()); panes.append(pane); nav.append(tab);
      return { tab, pane, index };
    });
    const select = (index, focus = false) => { for (const item of tabs) { const on = item.index === index; item.tab.setAttribute('aria-selected', String(on)); item.tab.tabIndex = on ? 0 : -1; item.pane.hidden = !on; } if (focus) tabs[index].tab.focus(); };
    nav.onkeydown = event => {
      const move = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key], at = tabs.findIndex(item => item.tab === document.activeElement);
      if (move === undefined || at < 0) return;
      event.preventDefault(); select((at + move + tabs.length) % tabs.length, true);
    };
    for (const item of tabs) item.tab.onclick = () => select(item.index);
    // Another part of Settings (a Team picker) can send the person to a tab and to a control on it.
    settingsGoTo = (key, focusId) => { select(sections.findIndex(([name]) => name === key)); document.getElementById(focusId)?.focus(); };
    select(0);
    layout.append(nav, panes); content.append(layout);
  });
}
async function importSession() { const session = await api.importSession(); if (session) { archived = false; await openSession(session.id); } }
function showProjects() {
  modal('Projects', content => {
    const list = element('div', 'dialog-list');
    for (const project of workspace.projects.filter(p => !p.archived)) list.append(actionButton(project.name, 'folder', () => newSession(project.id)));
    list.append(element('hr'), actionButton('Open another project…', 'plus', async () => { const project = await api.chooseProject(); if (project) await newSession(project.id); })); content.append(list);
  });
}
function setSidebar(open) {
  if (open && innerWidth <= 850 && !$('workbench').hidden) setWorkbench(false);
  if (innerWidth <= 850) { $('app').classList.toggle('sidebar-open', open); $('app').classList.remove('sidebar-hidden'); $('sidebar-scrim').hidden = !open; }
  else { $('app').classList.toggle('sidebar-hidden', !open); $('app').classList.remove('sidebar-open'); $('sidebar-scrim').hidden = true; }
  $('sidebar-toggle').setAttribute('aria-expanded', String(open));
  updatePanelInert();
  if (open && innerWidth <= 850) $('new-session').focus();
}
function hideSidebarOnNarrow() { if (innerWidth <= 850) setSidebar(false); }
function setWorkbench(open, tab = 'activity') {
  if (open && innerWidth <= 850) setSidebar(false);
  $('workbench').hidden = !open; $('workbench-toggle').setAttribute('aria-expanded', String(open));
  if (open) setTab(tab);
  updatePanelInert();
  if (open && innerWidth <= 1200) $('workbench-close').focus();
}
function updatePanelInert() {
  const sidebar = innerWidth <= 850 && $('app').classList.contains('sidebar-open');
  const workbench = innerWidth <= 1200 && !$('workbench').hidden;
  $('main').inert = sidebar || workbench;
  $('sidebar').inert = workbench && !sidebar;
  $('workbench-scrim').hidden = !workbench;
  $('workbench').setAttribute('role', workbench ? 'dialog' : 'complementary');
  if (workbench) $('workbench').setAttribute('aria-modal', 'true'); else $('workbench').removeAttribute('aria-modal');
}
function setTab(tab) {
  for (const name of ['activity', 'context']) { const selected = name === tab; $(`${name}-tab`).setAttribute('aria-selected', String(selected)); $(`${name}-tab`).tabIndex = selected ? 0 : -1; $(`${name}-panel`).hidden = !selected; }
  if (tab === 'context') renderContext(); else renderActivity();
}
function showNextExtension() {
  if ($('dialog').open || opening) return;
  const index = extensionQueue.findIndex(q => q.sessionId === activeId); if (index < 0) return;
  const request = extensionQueue.splice(index, 1)[0], { sessionId, event } = request;
  const respond = response => tryAction(() => api.extensionResponse(sessionId, { id: event.id, ...response }));
  modal(strip(event.title || 'YunusPi'), content => {
    if (event.message) content.append(element('p', '', strip(event.message)));
    if (event.method === 'select') {
      const list = element('div', 'dialog-list');
      for (const option of event.options || []) list.append(actionButton(strip(option), 'check', () => respond({ value: option }))); content.append(list);
    } else if (event.method === 'confirm') {
      const actions = element('div', 'dialog-actions');
      for (const [label, confirmed] of [['Cancel', false], ['Continue', true]]) { const button = element('button', confirmed ? 'primary-button' : 'quiet-button', label); button.onclick = () => { closeModal(false); respond({ confirmed }); }; actions.append(button); } content.append(actions);
    } else {
      const form = element('form'), input = element(event.method === 'editor' ? 'textarea' : 'input'); input.value = event.prefill || ''; input.placeholder = event.placeholder || ''; input.setAttribute('aria-label', event.title || 'Response');
      const actions = element('div', 'dialog-actions'), save = element('button', 'primary-button', 'Continue'); save.type = 'submit'; actions.append(save); form.append(input, actions); form.onsubmit = e => { e.preventDefault(); closeModal(false); respond({ value: input.value }); }; content.append(form);
    }
  }, () => respond({ cancelled: true }));
  modalOwner = { sessionId, requestId: event.id };
  renderChrome();
  if (event.timeout) modalTimer = setTimeout(() => { if (modalOwner?.requestId === event.id && $('dialog').open) closeModal(); }, Math.min(event.timeout, 2_147_483_647));
}
function extensionRequest(sessionId, event, sequence) {
  const view = viewOf(sessionId);
  // Notices land in the conversation, where they stay readable, instead of a toast that fades in seconds.
  if (event.method === 'notify') {
    const notice = { type: 'notice', text: strip(event.message), tone: event.notifyType };
    view.replay?.push({ event: notice, sequence });
    applyAgentEvent(conversationOf(sessionId), notice);
    if (sessionId === activeId) scheduleRender();
    return;
  }
  if (event.method === 'setWidget') {
    if (!event.widgetLines) view.widgets.delete(event.widgetKey); else { if (view.widgets.size >= 16 && !view.widgets.has(event.widgetKey)) view.widgets.delete(view.widgets.keys().next().value); view.widgets.set(event.widgetKey, event.widgetLines.join('\n')); }
    if (sessionId === activeId) renderContext(); return;
  }
  if (event.method === 'setStatus') {
    if (event.statusText) view.widgets.set(event.statusKey, event.statusText); else view.widgets.delete(event.statusKey);
    if (event.statusKey === 'goal' && sessionId === activeId) { renderGoal(); renderTurnLine(); }
    return;
  }
  if (event.method === 'set_editor_text') { setEditorDraft(sessionId, event.text || ''); return; }
  if (['select', 'confirm', 'input', 'editor'].includes(event.method)) {
    if (extensionQueue.length >= 32) { tryAction(() => api.extensionResponse(sessionId, { id: event.id, cancelled: true })); return; }
    extensionQueue.push({ sessionId, event });
    if (sessionId !== activeId) toast(`${workspace.sessions.find(s => s.id === sessionId)?.title || 'Another session'} needs input.`);
    showNextExtension();
  }
}
async function handleShortcut(action) {
  switch (action) {
    case 'newSession': return newSession();
    case 'openProject': { const project = await api.chooseProject(); if (project) return newSession(project.id); break; }
    case 'closeSession': if (activeId) return api.sessionAction(activeId, 'close'); break;
    case 'importSession': return importSession();
    case 'settings': return showSettings();
    case 'search': setSidebar(true); sessionSearch.focus(); sessionSearch.select(); break;
    case 'sidebar': setSidebar(innerWidth <= 850 ? !$('app').classList.contains('sidebar-open') : $('app').classList.contains('sidebar-hidden')); break;
    case 'help': modal('Keyboard shortcuts', content => { for (const [key, value] of [['Ctrl / ⌘ N', 'New session'], ['Ctrl / ⌘ O', 'Open project'], ['Ctrl / ⌘ K', 'Find sessions'], ['Ctrl / ⌘ B', 'Toggle sidebar'], ['Ctrl / ⌘ W', 'Close session'], ['Ctrl / ⌘ ,', 'Settings'], ['Ctrl Shift A', 'How YunusPi works'], ['Enter', 'Send; while a turn runs, steer it'], ['Alt Enter', 'Queue for after the running turn'], ['Shift Enter', 'New line'], ['Escape', 'Close dialog or stop turn']]) { const row = element('p'); row.append(element('kbd', '', key), document.createTextNode(`  ${value}`)); content.append(row); } }); break;
  }
}

function celebrateTurn() {
  motion.celebrate(document);
}

api.onEvent(value => {
  switch (value.type) {
    case 'workspace': syncWorkspace(value.data); break;
    case 'power_resume': refreshMeta(); scheduleMeta(); scheduleRender(); break;
    case 'update_status': updateStatus = value.status; $('update-available').hidden = !(updateStatus?.status === 'ok' && updateStatus.available); updateDraw?.(); break;
    case 'update_progress': updateProgress = ({ downloading: 'Downloading…', installing: 'Installing & restarting…', restarting: 'Installing & restarting…', error: value.message || 'Update failed.' })[value.stage] || ''; updateDraw?.(); break;
    case 'update_result': toast(value.result?.ok ? `Updated to ${String(value.result.sha || '').slice(0, 8)}.` : `Update failed: ${value.result?.error || 'Unknown error'}`, value.result?.ok ? 'info' : 'error'); break;
    case 'session_stopping': {
      const state = conversationOf(value.sessionId);
      state.stopping = Boolean(value.stopping ?? true);
      if (activeId === value.sessionId) { renderChrome(); if (!state.stopping) $('prompt').focus(); }
      break;
    }
    case 'agent_end': {
      const state = conversationOf(value.sessionId); state.stopping = false;
      applyAgentEvent(state, { type: 'agent_end', aborted: true });
      if (activeId === value.sessionId) { renderMessages(); renderChrome(); $('prompt').focus(); }
      break;
    }
    case 'modelChoices': rememberChoices(value.models); modelsRefresh?.(value); break;
    case 'prompt-dispatched': {
      const input = conversations.get(value.sessionId)?.pendingInputs.get(value.id);
      if (input) input.workerRevision = value.revision;
      break;
    }
    case 'agent': {
      if (value.event.type === 'desktop_input_delivered') {
        void refreshRecoveredInput(value.sessionId).catch(() => {});
        break;
      }
      if (value.event.type === 'extension_ui_closed') {
        for (let index = extensionQueue.length - 1; index >= 0; index--) if (extensionQueue[index].event.id === value.event.id && extensionQueue[index].sessionId === value.sessionId) extensionQueue.splice(index, 1);
        if (modalOwner?.requestId === value.event.id && modalOwner.sessionId === value.sessionId) closeModal(false);
      }
      else if (value.event.type === 'extension_ui_request') extensionRequest(value.sessionId, value.event, value.sequence);
      else {
        const view = viewOf(value.sessionId);
        if (value.event.type === 'agent_start') view.lastStopReason = null;
        if (value.event.type === 'agent_end' && conversationOf(value.sessionId).stopping) { conversationOf(value.sessionId).stopping = false; if (activeId === value.sessionId) $('prompt').focus(); }
        if (value.event.type === 'message_end' && value.event.message?.role === 'assistant') view.lastStopReason = value.event.message.stopReason;
        if (value.event.type === 'agent_end' && value.sessionId === activeId && view.lastStopReason === 'stop') celebrateTurn();
        view.replay?.push({ event: value.event, sequence: value.sequence });
        applyAgentEvent(conversationOf(value.sessionId), value.event);
        if (value.event.type === 'agent_end' && value.sessionId !== activeId) { unseen.add(value.sessionId); renderSidebar(); }
      }
      // The end of a turn is the moment its steps fold. Draw it now rather than
      // after the debounce, so the transcript never lags behind the stop signal.
      if (value.sessionId === activeId) { if (value.event.type === 'agent_end') renderMessages(); else scheduleRender(); }
      break;
    }
    case 'state': {
      const state = conversationOf(value.sessionId);
      Object.assign(state, { model: value.data.model, thinkingLevel: value.data.thinkingLevel, busy: value.data.isStreaming });
      if (!state.stats) refreshStats(value.sessionId);
      if (value.sessionId === activeId) renderChrome(); break;
    }
    case 'stats': conversationOf(value.sessionId).stats = value.data; if (value.sessionId === activeId) { renderChrome(); renderContext(); } break;
    case 'failure': if (value.sessionId) {
      for (let index = extensionQueue.length - 1; index >= 0; index--) if (extensionQueue[index].sessionId === value.sessionId) extensionQueue.splice(index, 1);
      if (modalOwner?.sessionId === value.sessionId) closeModal(false);
      const state = conversationOf(value.sessionId); state.error = safeError(value.message); state.busy = false;
      if (value.sessionId === activeId) {
        renderChrome();
        void refreshRecoveredInput(value.sessionId).catch(error => toast(safeError(error), 'error'));
      }
      renderSidebar();
    } else toast(value.message); break;
    case 'shortcut': if (!architecture.isOpen) tryAction(() => handleShortcut(value.action)); break;
    case 'open-session': tryAction(() => openSession(value.sessionId)); break;
  }
});
$('architecture-open').onclick = $('architecture-welcome').onclick = () => architecture.open();
$('new-session').onclick = () => tryAction(() => newSession());
$('add-project').onclick = $('welcome-project').onclick = () => tryAction(async () => { const project = await api.chooseProject(); if (project) await newSession(project.id); });
$('project-button').onclick = showProjects;
$('session-menu').onclick = () => { if (activeId) showSessionMenu(activeId); };
const sessionSearch = $('session-search');
sessionSearch.title = 'Search titles and projects. Try project:docs, id:abc, is:working, is:attention, is:finished, is:open or is:closed.';
sessionSearch.setAttribute('aria-description', sessionSearch.title + ' Use the arrow keys to browse and Enter to select.');
sessionSearch.setAttribute('aria-controls', 'session-list');
const searchPrompt = sessionSearch.placeholder;
sessionSearch.onfocus = () => { sessionSearch.placeholder = 'Try project:docs or is:working'; };
sessionSearch.onblur = () => { sessionSearch.placeholder = searchPrompt; };
sessionSearch.oninput = renderSidebar;
function navigateSessions(event) {
  const inSearch = event.target === sessionSearch;
  if (!inSearch && !event.target.matches('.session-select')) return;
  if (event.key === 'Escape') {
    // A search dismissal must never reach the document's stop-turn shortcut.
    event.stopPropagation();
    if (event.isComposing) return;
    event.preventDefault();
    if (sessionSearch.value) {
      sessionSearch.value = ''; renderSidebar(); sessionSearch.focus();
    } else {
      hideSidebarOnNarrow();
      ($('prompt').disabled ? $('sidebar-toggle') : $('prompt')).focus();
    }
    return;
  }
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (inSearch && event.key === 'Enter') {
    event.preventDefault();
    $('session-list').querySelector('.session-select')?.click();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const rows = [...$('session-list').querySelectorAll('.session-select')];
    const next = rows.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
    (next < 0 ? sessionSearch : rows[next])?.focus();
  }
}
sessionSearch.onkeydown = $('session-list').onkeydown = navigateSessions;
$('archive-view').onclick = () => { archived = !archived; renderSidebar(); };
$('settings').onclick = showSettings;
$('update-available').onclick = showSettings;
$('composer').onsubmit = event => { event.preventDefault(); tryAction(() => sendPrompt()); };
$('prompt').oninput = () => {
  resizePrompt();
  scheduleLens();
  if (!activeId) return;
  const text = $('prompt').value;
  setEditorDraft(activeId, text);
  if (isStatsCommand(text)) { closeCommandMenu(); return; }
  void updateCommandMenu();
  if (passiveStatsPrefix(activeId, text)) return;
  // Typing is intent to send: start a closed session's runtime now so the
  // send (and the model menu) does not wait for it. Browsing alone never does.
  if (!warming.has(activeId) && !workspace.runtime.some(r => r.id === activeId)) {
    const id = activeId; warming.add(id);
    api.warm(id).catch(() => {}).finally(() => warming.delete(id));
  }
};
$('prompt').onkeydown = event => {
  if (commandMenu && !event.isComposing) {
    const count = commandMenu.items.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); commandMenu.index = (commandMenu.index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count; highlightCommand(); return; }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') { event.preventDefault(); acceptCommand(); return; }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeCommandMenu(); return; }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); tryAction(() => sendPrompt(undefined, { later: event.altKey })); }
};
$('prompt').addEventListener('click', () => { if (commandMenu || slashContext()) void updateCommandMenu(); });
$('prompt').addEventListener('scroll', () => { $('prompt-marks').scrollTop = $('prompt').scrollTop; }, { passive: true });
$('goal-pill').onclick = showGoalMenu;
$('goal-action').onclick = () => tryAction(() => runCommand(activeId, $('goal-action').dataset.command));
$('prompt').addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== $('prompt')) closeCommandMenu(); }, 0));
$('stop').onclick = () => { if (activeId) tryAction(() => api.abort(activeId)); };
$('model-button').onclick = () => tryAction(showModels);
$('thinking-button').onclick = () => tryAction(showThinking);
$('attach').onclick = () => { const id = activeId; if (!id) return; tryAction(async () => { const images = await api.chooseImages(); const next = [...(attachments.get(id) || []), ...images]; if (next.length > 6) throw Error('Attach at most six images.'); attachments.set(id, next); if (activeId === id) { renderAttachments(); renderChrome(); } }); };
$('retry-session').onclick = () => { if (activeId) tryAction(() => openSession(activeId)); };
$('continue-turn').onclick = () => {
  if (!activeId) return;
  const id = activeId, button = $('continue-turn');
  button.disabled = true;
  conversationOf(id).resuming = true; renderTurnLine();
  void tryAction(async () => {
    await api.continueTurn(id);
    if (activeId === id) await openSession(id, true);
  }).finally(() => { button.disabled = false; });
};
$('review-recovered').onclick = () => { if (activeId) void showRecoveredInput(activeId); };
$('conversation').addEventListener('scroll', () => {
  if (!activeId) return;
  const scroller = $('conversation'), view = viewOf(activeId);
  if (view.lastClientHeight === undefined || view.lastClientHeight === scroller.clientHeight) view.pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 70;
  view.lastClientHeight = scroller.clientHeight; view.top = scroller.scrollTop;
  $('jump-bottom').hidden = view.pinned || !conversationOf(activeId).messages.length;
}, { passive: true });
$('jump-bottom').onclick = scrollToLatest;
$('load-earlier').onclick = () => tryAction(async () => {
  const id = activeId; if (!id) return;
  const state = conversationOf(id), view = viewOf(id), first = firstShown(state.messages, view.limit, state.hasMore), drawn = state.messages.length - first;
  if (state.hasMore && first === firstShown(state.messages, Infinity, true) && !await loadEarlier(id, state)) return;
  view.limit = drawn + 80; view.loadingEarlier = true; if (activeId === id) renderMessages();
});
$('sidebar-toggle').onclick = () => handleShortcut('sidebar');
$('sidebar-close').onclick = $('sidebar-scrim').onclick = () => { setSidebar(false); $('sidebar-toggle').focus(); };
$('workbench-toggle').onclick = () => setWorkbench($('workbench').hidden);
$('workbench-close').onclick = () => { setWorkbench(false); $('workbench-toggle').focus(); };
$('workbench-scrim').onclick = $('workbench-close').onclick;
for (const tab of ['activity', 'context']) {
  $(`${tab}-tab`).onclick = () => setTab(tab);
  $(`${tab}-tab`).onkeydown = event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const next = tab === 'activity' ? 'context' : 'activity'; setTab(next); $(`${next}-tab`).focus(); } };
}
$('dialog-close').onclick = () => closeModal();
$('toast').onclick = () => { clearTimeout(toastTimer); $('toast').hidden = true; };
$('dialog').addEventListener('cancel', event => { event.preventDefault(); closeModal(); });
$('dialog').addEventListener('click', event => { if (event.target === $('dialog')) { const r = $('dialog').getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) closeModal(); } });
document.addEventListener('keydown', event => {
  if (architecture.isOpen) return;
  if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'a') { event.preventDefault(); architecture.open(); return; }
  const panel = innerWidth <= 850 && $('app').classList.contains('sidebar-open') ? $('sidebar') : innerWidth <= 1200 && !$('workbench').hidden ? $('workbench') : null;
  if (event.key === 'Tab' && !$('dialog').open && panel) {
    const controls = [...panel.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex="0"]')].filter(node => node.tabIndex >= 0 && node.getClientRects().length && !node.closest('[hidden]'));
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
  }
  if (event.key === 'Escape' && !$('dialog').open) {
    if ($('app').classList.contains('sidebar-open')) { setSidebar(false); $('sidebar-toggle').focus(); }
    else if (!$('workbench').hidden) { setWorkbench(false); $('workbench-toggle').focus(); }
    else if (activeId && conversationOf(activeId).busy) tryAction(() => api.abort(activeId));
  }
});
for (const suggestion of document.querySelectorAll('[data-suggest]')) suggestion.onclick = () => tryAction(async () => {
  if (!activeId) await newSession();
  if (!activeId) return;
  setEditorDraft(activeId, { goal: '/goal ', explore: 'Explore this project and explain how its main parts fit together.', build: 'Help me build ', improve: 'Find and fix the most useful improvements in this project.' }[suggestion.dataset.suggest], true);
});
let narrow = innerWidth <= 850;
new ResizeObserver(() => {
  updateJumpPosition();
  if (activeId && viewOf(activeId).pinned) scrollToLatest();
}).observe($('conversation'));
window.addEventListener('resize', () => { if (narrow !== (innerWidth <= 850)) { narrow = innerWidth <= 850; setSidebar(!narrow); } updatePanelInert(); resizePrompt(); if (activeId && viewOf(activeId).pinned) scrollToLatest(); });
document.addEventListener('dragover', event => { event.preventDefault(); });
async function attachFiles(files) {
  const id = activeId; if (!id || opening) { toast('Open a session before attaching images.'); return; }
  const selected = [...files];
  if (selected.some(file => !/^image\/(png|jpeg|webp|gif)$/.test(file.type))) throw Error('Attach PNG, JPEG, WebP or GIF images.');
  if (selected.length + (attachments.get(id)?.length || 0) > 6 || selected.reduce((sum, file) => sum + file.size, 0) > 10 * 1024 * 1024) throw Error('Attach up to six images, at most 10 MiB together.');
  const images = await Promise.all(selected.map(file => new Promise((resolve, reject) => {
    const reader = new FileReader(); reader.onerror = () => reject(Error('This image could not be read.'));
    reader.onload = () => resolve({ type: 'image', mimeType: file.type, data: String(reader.result).split(',')[1], name: file.name || 'Pasted image' }); reader.readAsDataURL(file);
  })));
  const combined = [...(attachments.get(id) || []), ...images];
  if (combined.reduce((sum, image) => sum + image.data.length, 0) > 14_000_000) throw Error('Attachments together must be smaller than 10 MiB.');
  attachments.set(id, combined);
  if (activeId === id) { renderAttachments(); renderChrome(); }
}
document.addEventListener('drop', event => { event.preventDefault(); if (event.dataTransfer?.files.length) tryAction(() => attachFiles(event.dataTransfer.files)); });
$('prompt').addEventListener('paste', event => { if (event.clipboardData?.files.length) { event.preventDefault(); tryAction(() => attachFiles(event.clipboardData.files)); } });
setSidebar(!narrow);
initSlices({ scroller: $('conversation'), messages: $('messages'), rail: $('slice-rail'), crumb: $('slice-crumb') });
try { const initial = await api.snapshot(); updateStatus = initial.updateStatus; $('update-available').hidden = !(updateStatus?.status === 'ok' && updateStatus.available); syncWorkspace(initial); if (workspace.activeId) await openSession(workspace.activeId); else renderChrome(); }
catch (error) { toast(safeError(error)); }
renderActivity();
