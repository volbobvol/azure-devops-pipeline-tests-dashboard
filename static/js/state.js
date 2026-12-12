'use strict';
const $ = id => document.getElementById(id);
const PREF_KEY = 'pipeline-dashboard-preferences-v1';
const DB_NAME = 'pipeline-test-dashboard-v1';
let preferences = {organization: '', selected: [], range: '7', start: '', end: '', release: '', auto: false, tablePipeline: '', tableTest: '', pageSize: '25', sort: 'pipeline', direction: 1};
let snapshot = null, pipelines = [], authenticatedOrg = '', worker, active = null, requestId = 0;
let failedOperation = null, authPaused = false, dirty = false, selectionVersion = 0, page = 1, storageMessages = new Set();
let snapshotWrites = Promise.resolve();
let nextRefreshAt = 0, countdownTimer = null;
const panelIds = ['settings', 'panelSummary', 'panelExecutions', 'dailyValues', 'panelReleases', 'releaseValues', 'panelTests'];
let urlReady = false, urlRestore = null;

function readUrlState() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('view')) return null;
  const invalid = () => { throw new Error('The dashboard link is invalid or unsupported.'); };
  let view;
  try { view = JSON.parse(params.get('view')); } catch (_) { return invalid(); }
  const strings = values => Array.isArray(values) && values.every(value => typeof value === 'string');
  const selection = value => value && strings(value.selected) &&
    ['7', '30', 'custom'].includes(value.range) && typeof value.start === 'string' &&
    typeof value.end === 'string' && typeof value.release === 'string';
  if (!view || view.version !== 1 || typeof view.organization !== 'string' ||
      !selection(view.selection) || !view.panels || !panelIds.every(id => typeof view.panels[id] === 'boolean') ||
      typeof view.pickerSearch !== 'string' || typeof view.tablePipeline !== 'string' ||
      typeof view.tableTest !== 'string' || !['25', '50', '100'].includes(view.pageSize) ||
      !['pipeline', 'name', 'avgDuration', 'successRate', 'lastOutcome', 'buildNumber'].includes(view.sort) ||
      ![-1, 1].includes(view.direction) || !Number.isSafeInteger(view.page) || view.page < 1 ||
      typeof view.auto !== 'boolean') return invalid();
  try { if (normalizeOrganization(view.organization) !== view.organization) return invalid(); } catch (_) { return invalid(); }
  if (view.applied !== null) {
    const applied = view.applied;
    if (!selection(applied) || !applied.selected.length || typeof applied.timezone !== 'string' ||
        typeof applied.fromUtc !== 'string' || typeof applied.toUtc !== 'string' ||
        !Number.isFinite(Date.parse(applied.fromUtc)) || !Number.isFinite(Date.parse(applied.toUtc)) ||
        Date.parse(applied.fromUtc) >= Date.parse(applied.toUtc)) return invalid();
    try {
      datesFor('custom', applied.start, applied.end);
      new Intl.DateTimeFormat('en', {timeZone: applied.timezone});
    } catch (_) { return invalid(); }
  }
  return view;
}
function appliedUrlScope(scope) {
  return {selected: scope.pipelines.map(p => p.key), range: scope.range, start: scope.start, end: scope.end,
    release: scope.release || '', fromUtc: scope.fromUtc, toUtc: scope.toUtc, timezone: scope.timezone};
}
function syncUrl() {
  if (!urlReady || !authenticatedOrg) return;
  const view = {version: 1, organization: authenticatedOrg,
    selection: {selected: preferences.selected, range: $('range').value, start: $('start').value, end: $('end').value, release: preferences.release},
    applied: snapshot ? appliedUrlScope(snapshot.scope) : urlRestore?.applied || null,
    panels: Object.fromEntries(panelIds.map(id => [id, $(id).open])),
    pickerSearch: $('pickerSearch').value, tablePipeline: preferences.tablePipeline, tableTest: preferences.tableTest,
    pageSize: preferences.pageSize, sort: preferences.sort === 'duration' ? 'avgDuration' :
      preferences.sort === 'outcome' ? 'pipeline' : preferences.sort,
    direction: preferences.direction, page, auto: preferences.auto};
  const url = new URL(location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  params.set('view', JSON.stringify(view));
  url.hash = params.toString();
  history.replaceState(null, '', url);
}
function restoreUrlScope(selection) {
  const chosen = selection.selected.map(key => pipelines.find(pipeline => pipeline.key === key));
  if (chosen.some(pipeline => !pipeline)) throw new Error('A pipeline in the dashboard link is unavailable or inaccessible.');
  if (!chosen.length) throw new Error('Select at least one pipeline.');
  return chosen;
}
function selectionMatchesScope(scope) {
  return preferences.range === scope.range && preferences.release === (scope.release || '') &&
    JSON.stringify([...preferences.selected].sort()) === JSON.stringify(scope.pipelines.map(p => p.key).sort()) &&
    (scope.range !== 'custom' || (preferences.start === scope.start && preferences.end === scope.end));
}
function loadUrlSelection() {
  try {
    const applied = urlRestore.applied;
    const scope = applied ? {...applied, pipelines: restoreUrlScope(applied), organization: authenticatedOrg} : makeScope();
    begin('load', scope);
  } catch (error) { $('settings').open = true; $('status').textContent = error.message; urlRestore = null; }
}

function notice(message) { storageMessages.add(message); $('storageNotice').textContent = [...storageMessages].join(' '); }
function clearNotice(message) { storageMessages.delete(message); $('storageNotice').textContent = [...storageMessages].join(' '); }
function normalizeOrganization(input) {
  let url;
  try { url = new URL(input.trim()); } catch (_) { throw new Error('Enter a valid HTTPS organization or collection URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Use an HTTPS organization or collection URL without credentials, query, or fragment.');
  if (url.hostname === 'dev.azure.com' && (url.port || !/^\/[A-Za-z0-9][A-Za-z0-9._-]*\/?$/.test(url.pathname)))
    throw new Error('Use https://dev.azure.com followed by a single organization name.');
  return url.origin + url.pathname.replace(/\/+$/, '');
}
function readPreferences() {
  try {
    const probe = PREF_KEY + '-probe';
    localStorage.setItem(probe, 'ok');
    if (localStorage.getItem(probe) !== 'ok') throw new Error('readback');
    localStorage.removeItem(probe);
    const saved = localStorage.getItem(PREF_KEY);
    if (saved) preferences = {...preferences, ...JSON.parse(saved)};
  } catch (_) { notice('Preferences could not be read or saved in browser storage.'); }
}
function savePreferences() {
  try { localStorage.setItem(PREF_KEY, JSON.stringify(preferences)); }
  catch (_) { notice('Preferences could not be saved in browser storage.'); }
  syncUrl();
}
function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('snapshots');
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Database blocked'));
    request.onsuccess = () => resolve(request.result);
  });
}
async function databaseRequest(mode, action) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', mode), store = tx.objectStore('snapshots');
    const request = action(store);
    let result;
    request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || request.error); };
  });
}
async function readSnapshot() {
  try {
    await databaseRequest('readwrite', store => store.put('ok', 'probe'));
    if (await databaseRequest('readonly', store => store.get('probe')) !== 'ok') throw new Error('readback');
    await databaseRequest('readwrite', store => store.delete('probe'));
    return await databaseRequest('readonly', store => store.get('snapshot'));
  } catch (_) { notice('The offline snapshot could not be read or saved in IndexedDB.'); return null; }
}
async function saveSnapshot(data) {
  try {
    snapshotWrites = snapshotWrites.catch(() => {}).then(() => databaseRequest('readwrite', store => store.put(data, 'snapshot')));
    await snapshotWrites;
    clearNotice('The offline snapshot could not be read or saved in IndexedDB.');
    clearNotice('The refreshed dashboard is usable, but its offline snapshot could not be saved.');
  } catch (_) { notice('The refreshed dashboard is usable, but its offline snapshot could not be saved.'); }
}
function clearLegacyPatCookies() {
  try {
    const names = document.cookie.split(';').map(part => part.trim().split('=')[0]).filter(name => name.startsWith('pipeline_dashboard_pat_'));
    for (const name of names) document.cookie = name + '=; Max-Age=0; SameSite=Strict; path=/';
    if (document.cookie.split(';').some(part => names.includes(part.trim().split('=')[0]))) throw new Error('Cookie removal failed');
  } catch (_) { notice('A previously remembered PAT cookie could not be removed. Remove it in browser settings.'); }
}
function makeWorker() {
  if (worker) worker.terminate();
  worker = new Worker('/static/js/worker.js');
  worker.onmessage = handleWorkerMessage;
  worker.onerror = () => {
    showError({status: -1, operation: 'Start background worker', endpoint: '', permission: ''});
    active = null;
    worker.terminate(); worker = null;
    setBusy(false);
    setRefreshSchedule(0);
  };
}
function setBusy(busy) {
  $('apply').disabled = busy; $('refresh').disabled = busy; $('populateReleases').disabled = busy;
}
function cancelActive() {
  if (!active) return;
  active = null; requestId++; makeWorker(); setBusy(false);
  $('status').textContent = 'Changes are pending. Apply to load the new selection.';
}
function markDirty() {
  dirty = true; selectionVersion++;
  urlRestore = null;
  cancelActive();
  scheduleRefresh();
  syncUrl();
}
function formatDay(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}
function datesFor(range, start, end) {
  if (range !== 'custom') {
    const today = new Date(); end = formatDay(today);
    today.setDate(today.getDate() - (Number(range) - 1)); start = formatDay(today);
  }
  const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(value + 'T00:00:00').getTime()) && formatDay(new Date(value + 'T00:00:00')) === value;
  if (!valid(start) || !valid(end) || start > end) throw new Error('Choose a valid start and end date, with start on or before end.');
  const from = new Date(start + 'T00:00:00'), to = new Date(end + 'T00:00:00');
  to.setDate(to.getDate() + 1);
  return {start, end, fromUtc: from.toISOString(), toUtc: to.toISOString()};
}
function syncDates() {
  const custom = $('range').value === 'custom';
  $('start').disabled = $('end').disabled = !custom;
  if (!custom) { const dates = datesFor($('range').value, '', ''); $('start').value = dates.start; $('end').value = dates.end; }
}
function selectedPipelines() {
  const selected = new Set(preferences.selected);
  return pipelines.filter(p => selected.has(p.key));
}
function makeScope() {
  const dates = datesFor($('range').value, $('start').value, $('end').value);
  const chosen = selectedPipelines();
  if (!chosen.length) throw new Error('Select at least one pipeline.');
  return {...dates, organization: authenticatedOrg, pipelines: chosen, range: $('range').value, release: $('release').value,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Browser local time'};
}
function begin(kind, scope) {
  if (active) return;
  if (!authenticatedOrg) { $('settings').open = true; $('status').textContent = 'Connect to the local server before refreshing.'; return; }
  if ((kind === 'load' || kind === 'releases') && scope.organization !== authenticatedOrg) {
    $('settings').open = true; $('status').textContent = 'Apply a selection for the connected organization before refreshing.'; return;
  }
  active = {kind, scope, id: ++requestId, version: selectionVersion};
  if (!worker) {
    try { makeWorker(); }
    catch (_) { showError({status: -1, operation: 'Start background worker', endpoint: '', permission: ''}); active = null; setRefreshSchedule(0); return; }
  }
  setBusy(true);
  setRefreshSchedule(0);
  $('status').textContent = kind === 'discover' ? 'Discovering projects and pipelines...' :
    kind === 'releases' ? 'Finding repositories and release branches...' : 'Reading completed pipeline runs...';
  worker.postMessage({type: kind, id: active.id, org: authenticatedOrg, scope});
}
function updateRefreshCountdown() {
  let text = '';
  if (preferences.auto) {
    if (nextRefreshAt) {
      const seconds = Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000));
      text = `(next in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')})`;
    } else text = active?.kind === 'load' ? '(refreshing)' : '(waiting)';
  }
  $('refreshCountdown').textContent = text;
}
function setRefreshSchedule(at) {
  nextRefreshAt = at;
  if (worker) worker.postMessage({type: 'schedule', at});
  clearInterval(countdownTimer); countdownTimer = null;
  updateRefreshCountdown();
  if (at) countdownTimer = setInterval(updateRefreshCountdown, 1000);
}
function scheduleRefresh() {
  setRefreshSchedule(worker && preferences.auto && authenticatedOrg && snapshot && !active && !dirty && !authPaused ? Date.now() + 3600000 : 0);
}
function showError(error) {
  failedOperation = active ? {kind: active.kind, scope: active.scope, version: active.version} : failedOperation;
  $('banner').hidden = false;
  $('retry').hidden = false;
  let detail = error.operation + (error.endpoint ? ' (' + error.endpoint + ')' : '') + '.';
  if (error.status === 401) { $('bannerTitle').textContent = 'Authentication failed. Azure DevOps rejected the PAT.'; detail += ' Update .env and restart the local server.'; authPaused = true; }
  else if (error.status === 403) { $('bannerTitle').textContent = 'Access denied.'; detail += error.permission ? ' Required permission: ' + error.permission + '.' : ''; }
  else if (error.status === 0) { $('bannerTitle').textContent = 'Connection could not be verified.'; detail += ' Start the local Python server and open http://localhost:8081/ in this browser.'; }
  else { $('bannerTitle').textContent = 'Azure DevOps request failed.'; detail += error.status > 0 ? ' HTTP ' + error.status + '.' : ' The response or background worker was invalid.'; }
  if (error.apiVersion) detail += ' API version: ' + error.apiVersion + '.';
  if (error.detail) detail += ' Server message: ' + error.detail;
  if (snapshot && failedOperation?.kind === 'load') detail += ' Refresh failed at ' + new Date().toLocaleString() + '. Showing data from ' + new Date(snapshot.refreshedAt).toLocaleString() + '.';
  $('bannerDetail').textContent = detail;
  if (!snapshot) $('settings').open = true;
  $('status').textContent = snapshot ? 'The previous dashboard has not been replaced.' : 'No dashboard data has been loaded.';
}
function clearError() { $('banner').hidden = true; failedOperation = null; authPaused = false; }
async function handleWorkerMessage(event) {
  const msg = event.data;
  if (msg.type === 'ready') return;
  if (msg.type === 'due') {
    if (!nextRefreshAt || Date.now() < nextRefreshAt) return;
    setRefreshSchedule(0);
    if (!active && !dirty && preferences.auto && !authPaused) refreshDashboard();
    return;
  }
  if (msg.type === 'progress') { if (active?.kind === 'load') $('status').textContent = msg.text; return; }
  if (!active || msg.id !== active.id) return;
  if (msg.type === 'error') {
    const loadAfterReleaseFailure = active.kind === 'releases' && urlRestore;
    showError(msg.error); active = null; setBusy(false); makeWorker();
    if (loadAfterReleaseFailure) loadUrlSelection();
    else scheduleRefresh();
    return;
  }
  if (msg.type === 'discovered') {
    pipelines = msg.pipelines;
    active = null; setBusy(false);
    renderPicker();
    $('status').textContent = 'Connected. Select pipelines and dates, then Apply.';
    if (failedOperation?.kind === 'discover') clearError();
    if (urlRestore) {
      try {
        const applied = urlRestore.applied;
        if (!urlRestore.selection.selected.length && !applied) {
          urlRestore = null; scheduleRefresh(); return;
        }
        const selected = restoreUrlScope(urlRestore.selection.selected.length ? urlRestore.selection : applied);
        if (applied) restoreUrlScope(applied);
        begin('releases', {organization: authenticatedOrg, pipelines: selected});
      } catch (error) {
        $('settings').open = true; $('status').textContent = error.message;
        urlRestore = null; scheduleRefresh();
      }
      return;
    }
    scheduleRefresh(); return;
  }
  if (msg.type === 'releases') {
    preferences.releaseCatalog = {organization: active.scope.organization,
      pipelineKeys: active.scope.pipelines.map(p => p.key).sort(), branches: msg.branches};
    active = null; setBusy(false); savePreferences(); renderReleasePicker();
    if (failedOperation?.kind === 'releases') clearError();
    $('status').textContent = `Found ${msg.branches.length} release branch(es). Select a release and Apply.` +
      (msg.missing.length ? ' No completed builds found for: ' + msg.missing.join(', ') + '.' : '');
    if (urlRestore) {
      if (msg.missing.length) notice('No completed builds found while populating releases for: ' + msg.missing.join(', ') + '.');
      loadUrlSelection();
      return;
    }
    scheduleRefresh(); return;
  }
  if (msg.type === 'loaded') {
    snapshot = msg.snapshot;
    const restoring = !!urlRestore;
    active = null; setBusy(false); dirty = restoring && !selectionMatchesScope(snapshot.scope);
    if (failedOperation?.kind === 'load') clearError();
    renderSnapshot();
    if (!restoring) $('settings').open = false;
    urlRestore = null;
    $('status').textContent = dirty ? 'Dashboard refreshed. Apply pending selection changes to refresh.' : 'Dashboard refreshed.';
    syncUrl();
    scheduleRefresh();
    await saveSnapshot(snapshot);
  }
}
