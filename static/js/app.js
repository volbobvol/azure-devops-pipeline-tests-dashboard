'use strict';
function refreshDashboard() {
  if (!snapshot) { $('settings').open = true; $('status').textContent = 'Select pipelines and Apply first.'; return; }
  if (dirty) { $('settings').open = true; $('status').textContent = 'Apply your pending selection before refreshing.'; return; }
  const old = snapshot.scope;
  if (authenticatedOrg && authenticatedOrg !== old.organization) { $('settings').open = true; $('status').textContent = 'Apply a selection for the connected organization before refreshing.'; return; }
  const dates = old.range === 'custom' ? datesFor('custom', old.start, old.end) : datesFor(old.range, '', '');
  begin('load', {...old, ...dates, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Browser local time'});
}
async function connect() {
  let response;
  try {
    response = await fetch('/api/config', {headers: {'X-Dashboard-Request': '1'}, credentials: 'same-origin', cache: 'no-store'});
  } catch (_) {
    failedOperation = {kind: 'connect'};
    showError({status: 0, operation: 'Connect to local server', endpoint: '/api/config'}); return;
  }
  if (!response.ok) {
    failedOperation = {kind: 'connect'};
    showError({status: response.status, operation: 'Connect to local server', endpoint: '/api/config'}); return;
  }
  let org;
  try { org = normalizeOrganization((await response.json()).organization); }
  catch (_) {
    failedOperation = {kind: 'connect'};
    showError({status: -1, operation: 'Read local server configuration', endpoint: '/api/config'}); return;
  }
  if (urlRestore && urlRestore.organization !== org) {
    authenticatedOrg = org; urlReady = false;
    notice('The dashboard link belongs to a different organization. Configure the local server for that organization and reload.');
    $('status').textContent = 'The linked dashboard was not loaded.';
    return;
  }
  if (preferences.organization && preferences.organization !== org) { preferences.selected = []; preferences.release = ''; pipelines = []; markDirty(); }
  authenticatedOrg = org;
  preferences.organization = org; savePreferences();
  renderReleasePicker();
  if (failedOperation?.kind === 'connect') clearError();
  authPaused = false;
  if (failedOperation?.kind === 'load' && failedOperation.scope.organization === org && failedOperation.version === selectionVersion) {
    begin('load', failedOperation.scope);
  } else begin('discover');
}
function wireEvents() {
  $('populateReleases').addEventListener('click', () => {
    const chosen = selectedPipelines();
    if (!chosen.length) { $('status').textContent = 'Select at least one pipeline before populating releases.'; return; }
    begin('releases', {organization: authenticatedOrg, pipelines: chosen});
  });
  $('apply').addEventListener('click', () => {
    if (!authenticatedOrg) { $('status').textContent = 'Connect to the local server before applying a selection.'; return; }
    try {
      const scope = makeScope();
      preferences.selected = scope.pipelines.map(p => p.key);
      preferences.release = scope.release;
      preferences.range = $('range').value; preferences.start = $('start').value; preferences.end = $('end').value; savePreferences();
      begin('load', scope);
    } catch (error) { $('status').textContent = error.message; }
  });
  $('refresh').addEventListener('click', refreshDashboard);
  $('retry').addEventListener('click', () => {
    if (!failedOperation) return;
    if (failedOperation.kind === 'connect') { connect(); return; }
    if ((failedOperation.kind === 'load' || failedOperation.kind === 'releases') && failedOperation.version !== selectionVersion) {
      $('settings').open = true; $('status').textContent = 'Selection changed after the failed refresh. Apply the new selection.'; return;
    }
    begin(failedOperation.kind, failedOperation.scope);
  });
  $('clear').addEventListener('click', async () => {
    if (!confirm('Clear saved settings and the offline snapshot?')) return;
    cancelActive(); clearLegacyPatCookies(); snapshot = null; dirty = false; urlRestore = null; urlReady = true;
    preferences = {organization: authenticatedOrg, selected: [], range: '7', start: '', end: '', release: '', auto: false, tablePipeline: '', tableTest: '', pageSize: '25', sort: 'pipeline', direction: 1};
    scheduleRefresh();
    try { localStorage.removeItem(PREF_KEY); } catch (_) { notice('Saved preferences could not be cleared.'); }
    try {
      snapshotWrites = snapshotWrites.catch(() => {}).then(() => databaseRequest('readwrite', store => store.delete('snapshot')));
      await snapshotWrites;
    } catch (_) { notice('The saved snapshot could not be cleared.'); }
    $('tablePipeline').value = $('tableTest').value = '';
    $('auto').checked = false; $('range').value = '7'; $('pageSize').value = '25'; syncDates();
    $('scope').textContent = 'No dashboard loaded'; $('lastRefresh').textContent = 'No successful refresh yet'; $('dashboard').hidden = true;
    $('pickerSearch').value = ''; page = 1;
    $('settings').open = true; $('status').textContent = 'Saved data cleared where browser storage allowed.'; clearError(); renderPicker(); renderReleasePicker(); syncUrl();
  });
  $('pickerSearch').addEventListener('input', () => { renderPicker(); syncUrl(); });
  $('release').addEventListener('change', () => {
    preferences.release = $('release').value; savePreferences(); markDirty();
  });
  for (const id of ['range', 'start', 'end']) $(id).addEventListener('change', () => {
    if (id === 'range') syncDates();
    preferences.range = $('range').value; preferences.start = $('start').value; preferences.end = $('end').value; savePreferences(); markDirty();
  });
  $('auto').addEventListener('change', () => { preferences.auto = $('auto').checked; savePreferences(); scheduleRefresh(); });
  for (const [id, key] of [['tablePipeline', 'tablePipeline'], ['tableTest', 'tableTest'], ['pageSize', 'pageSize']]) $(id).addEventListener('input', () => {
    preferences[key] = $(id).value; page = 1; savePreferences(); renderTable();
  });
  document.querySelectorAll('[data-sort]').forEach(button => button.addEventListener('click', () => {
    const key = button.dataset.sort;
    preferences.direction = preferences.sort === key ? -preferences.direction : 1; preferences.sort = key; page = 1; savePreferences(); renderTable();
  }));
  $('previous').addEventListener('click', () => { page--; renderTable(); syncUrl(); });
  $('next').addEventListener('click', () => { page++; renderTable(); syncUrl(); });
  for (const id of panelIds) $(id).addEventListener('toggle', syncUrl);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { updateRefreshCountdown(); if (worker) worker.postMessage({type: 'checkDue'}); }
  });
}
async function initialize() {
  readPreferences();
  clearLegacyPatCookies();
  let invalidUrl = false;
  try { urlRestore = readUrlState(); }
  catch (error) { invalidUrl = true; notice(error.message); }
  if (urlRestore) {
    const view = urlRestore;
    preferences = {...preferences, organization: view.organization, ...view.selection, auto: view.auto,
      tablePipeline: view.tablePipeline, tableTest: view.tableTest, pageSize: view.pageSize,
      sort: view.sort, direction: view.direction, releaseCatalog: null};
    page = view.page; $('pickerSearch').value = view.pickerSearch;
    for (const id of panelIds) $(id).open = view.panels[id];
  }
  $('range').value = preferences.range;
  $('start').value = preferences.start; $('end').value = preferences.end; syncDates();
  if (urlRestore) { $('start').value = urlRestore.selection.start; $('end').value = urlRestore.selection.end; }
  $('auto').checked = preferences.auto; $('tablePipeline').value = preferences.tablePipeline; $('tableTest').value = preferences.tableTest; $('pageSize').value = preferences.pageSize;
  updateRefreshCountdown();
  $('timezone').textContent = 'Local timezone: ' + (Intl.DateTimeFormat().resolvedOptions().timeZone || 'browser local time');
  wireEvents();
  renderReleasePicker();
  try { makeWorker(); } catch (_) { showError({status: -1, operation: 'Start background worker', endpoint: '', permission: ''}); }
  snapshot = urlRestore || invalidUrl ? null : await readSnapshot();
  if (snapshot) {
    const savedKeys = snapshot.scope.pipelines.map(p => p.key).sort();
    const selectedKeys = [...preferences.selected].sort();
    dirty = preferences.organization !== snapshot.scope.organization || preferences.range !== snapshot.scope.range ||
      preferences.release !== (snapshot.scope.release || '') ||
      JSON.stringify(savedKeys) !== JSON.stringify(selectedKeys) ||
      (preferences.range === 'custom' && (preferences.start !== snapshot.scope.start || preferences.end !== snapshot.scope.end));
    renderSnapshot(); $('settings').open = false; $('status').textContent = dirty ? 'Saved dashboard. Apply pending selection changes to refresh.' : 'Saved dashboard. Connecting to local server.';
  }
  urlReady = !invalidUrl;
  await connect();
  if (invalidUrl && authenticatedOrg) urlReady = true;
}
initialize();
