// Settings > ML Intelligence. All measurements come from the persisted snapshot.
export function formatTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '0';
  if (value < 1000) return Math.round(value).toLocaleString('en');
  const units = value >= 1e9 ? [1e9, 'b'] : value >= 1e6 ? [1e6, 'm'] : [1e3, 'k'];
  return `${(value / units[0]).toFixed(1).replace(/\.0$/, '')}${units[1]}`;
}

export function createMlSettingsPane({ api, element, settingRow, safeError, toast }) {
  const pane = element('div', 'settings-rows');
  const issues = element('div', 'local-issues');
  const head = element('div', 'catalog-refresh');
  const summary = element('p', 'local-state'); summary.setAttribute('role', 'status');
  const rows = element('div', 'settings-rows');
  const button = label => { const node = element('button', 'quiet-button', label); node.type = 'button'; return node; };
  const refresh = button('Refresh'), all = button('Disable all'), reset = button('Reset learning');
  all.disabled = true; reset.disabled = true;
  head.append(refresh, all, reset);
  pane.append(issues, summary, head, rows);
  let current, pending = false, latest = 0;
  const call = (op, args) => api.ml(op, args);
  const busy = value => {
    pending = value;
    for (const control of pane.querySelectorAll('button, input, select')) control.disabled = value || (!current && (control === all || control === reset)) || (control.dataset.requiresEnabled === 'true' && control.dataset.enabled !== 'true');
  };
  const run = async (op, args) => {
    if (pending) return;
    ++latest;
    busy(true);
    try { const state = await call(op, args); draw(state); }
    catch (error) { toast(safeError(error), 'error'); throw error; }
    finally { busy(false); }
  };
  const draw = state => {
    current = state;
    issues.replaceChildren(...(state.off ? [element('p', 'local-issue', 'ML intelligence is turned off by PI_ML.')] : []));
    const t = state.totals;
    summary.textContent = `${t.enabledCount} of ${t.totalCount} enabled · ${t.activeCount} active, ${t.shadowCount} shadow · ${formatTokens(t.estimatedTokensSaved)} estimated tokens saved · ${formatTokens(t.totalDecisions)} decisions`;
    all.disabled = pending; reset.disabled = pending;
    all.textContent = state.algorithms.every(item => item.enabled) ? 'Disable all' : 'Enable all';
    rows.replaceChildren(...state.algorithms.map(item => {
      const controls = element('div', 'setting-controls');
      const check = element('input', 'local-check'); check.type = 'checkbox'; check.checked = item.enabled;
      const select = element('select'); select.setAttribute('aria-label', `Mode for ${item.name}`);
      const setSelectValue = (el, val) => {
        for (const opt of el.querySelectorAll('option')) opt.selected = opt.value === val;
        try { el.value = val; } catch {}
      };
      for (const [value, label] of [['active', 'Active'], ['shadow', 'Shadow (observe only)']]) {
        const option = element('option', '', label); option.value = value; option.selected = value === item.mode; select.append(option);
      }
      setSelectValue(select, item.mode); select.dataset.requiresEnabled = 'true'; select.dataset.enabled = String(item.enabled); select.disabled = !item.enabled;
      const clear = button('Reset'); clear.setAttribute('aria-label', `Reset learning for ${item.name}`);
      controls.append(check, select, clear);
      const row = settingRow(item.name, item.summary, controls);
      const name = row.querySelector('.setting-name'); name.id = `ml-name-${item.id}`; check.setAttribute('aria-labelledby', name.id);
      const text = row.querySelector('.setting-text');
      const algorithm = element('small', 'setting-note', item.algorithm);
      text.insertBefore(algorithm, text.querySelector('.setting-note'));
      const stats = item.stats || {};
      const decisions = typeof stats.totalDecisions === 'number' && Number.isFinite(stats.totalDecisions) && stats.totalDecisions > 0 ? stats.totalDecisions : 0;
      const saved = typeof stats.estimatedTokensSaved === 'number' && Number.isFinite(stats.estimatedTokensSaved) && stats.estimatedTokensSaved > 0 ? stats.estimatedTokensSaved : 0;
      const status = item.enabled ? (item.mode === 'shadow' ? 'Shadow' : 'Active') : 'Off';
      const line = element('p', 'local-state', decisions ? `${status} · ${formatTokens(decisions)} decisions · ~${formatTokens(saved)} tokens saved` : `${status} · Ready — learns automatically as you work`);
      line.setAttribute('role', 'status'); text.append(line);
      check.onchange = () => { const wanted = check.checked; void run('toggle', { id: item.id, enabled: wanted }).catch(() => { check.checked = !wanted; }); };
      select.onchange = () => { const before = item.mode; void run('setMode', { id: item.id, mode: select.value }).catch(() => { setSelectValue(select, before); }); };
      clear.onclick = () => { void run('reset', { id: item.id }).catch(() => {}); };
      return row;
    }));
  };
  const load = async () => {
    if (pending) return;
    const token = ++latest; refresh.disabled = true;
    try { const state = await call('list'); if (token === latest) draw(state); }
    catch (error) {
      if (token !== latest) return;
      current = undefined; summary.textContent = ''; issues.replaceChildren(); all.disabled = true; reset.disabled = true;
      const retry = button('Try again'); retry.onclick = () => { void load(); };
      rows.replaceChildren(element('p', 'dialog-error', safeError(error)), retry);
    } finally { if (token === latest) refresh.disabled = false; }
  };
  refresh.onclick = () => { void load(); };
  all.onclick = () => { if (current) void run('setAll', { enabled: !current.algorithms.every(item => item.enabled) }).catch(() => {}); };
  reset.onclick = () => { void run('reset', {}).catch(() => {}); };
  void load();
  return pane;
}

export const mlSettingsPane = createMlSettingsPane;
