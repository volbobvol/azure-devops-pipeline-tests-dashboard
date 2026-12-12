'use strict';
function renderPicker() {
  const root = $('pipelinePicker'); root.replaceChildren();
  const search = $('pickerSearch').value.toLocaleLowerCase();
  const groups = new Map();
  for (const p of pipelines.filter(item => item.label.toLocaleLowerCase().includes(search))) {
    if (!groups.has(p.projectId)) {
      const fieldset = document.createElement('fieldset'), legend = document.createElement('legend');
      legend.textContent = p.projectName; fieldset.append(legend); root.append(fieldset); groups.set(p.projectId, fieldset);
    }
    const label = document.createElement('label'), box = document.createElement('input');
    box.type = 'checkbox'; box.checked = preferences.selected.includes(p.key);
    box.addEventListener('change', () => {
      const set = new Set(preferences.selected); box.checked ? set.add(p.key) : set.delete(p.key);
      preferences.selected = [...set]; savePreferences(); markDirty(); renderReleasePicker();
    });
    label.append(box, document.createTextNode(' ' + (p.path !== '\\' ? p.path + '\\' : '') + p.name));
    groups.get(p.projectId).append(label);
  }
  if (!root.childElementCount) root.textContent = pipelines.length ? 'No pipelines match the search.' : 'No accessible pipeline definitions found.';
}
function el(tag, text, className) {
  const node = document.createElement(tag); node.textContent = text; if (className) node.className = className; return node;
}
function renderReleasePicker() {
  const select = $('release'); select.replaceChildren();
  const all = el('option', 'All branches'); all.value = ''; select.append(all);
  const keys = JSON.stringify([...preferences.selected].sort()), catalog = preferences.releaseCatalog;
  const loaded = snapshot?.scope.organization === preferences.organization &&
    JSON.stringify(snapshot.scope.pipelines.map(p => p.key).sort()) === keys ? snapshot.releases || [] : [];
  const branches = catalog?.organization === preferences.organization && JSON.stringify(catalog.pipelineKeys) === keys ? catalog.branches : [];
  const releases = [...new Map([...loaded, ...branches.map(branch => ({branch, label: branch.slice('refs/heads/release/'.length)}))]
    .map(release => [release.branch, release])).values()].sort((a, b) => a.branch.localeCompare(b.branch, undefined, {numeric: true}));
  for (const release of releases) {
    const option = el('option', release.label); option.value = release.branch; select.append(option);
  }
  if (preferences.release && !releases.some(release => release.branch === preferences.release)) {
    const option = el('option', preferences.release + ' (not in loaded data)');
    option.value = preferences.release; select.append(option);
  }
  select.value = preferences.release;
}
function buildTestsLink(projectId, buildId, label) {
  const link = el('a', label);
  link.href = snapshot.scope.organization + '/' + encodeURIComponent(projectId) + '/_build/results?buildId=' + encodeURIComponent(buildId) + '&view=ms.vss-test-web.build-test-results-tab';
  link.target = '_blank'; link.rel = 'noopener noreferrer';
  return link;
}
function renderLatestRun() {
  const container = $('latestRun'); container.replaceChildren();
  container.append(el('strong', 'Last completed pipeline run in selected scope'));
  if (!snapshot.latestRun) {
    const message = snapshot.totals.builds === 0 ? 'No pipeline runs in this period.' : 'Refresh to load last-run details for this saved snapshot.';
    container.append(el('div', message));
    return;
  }
  const run = snapshot.latestRun;
  const results = {succeeded: 'Succeeded', partiallySucceeded: 'Partially succeeded', failed: 'Failed', canceled: 'Canceled', none: 'None', unknown: 'Unknown'};
  const details = el('div', '');
  details.append(document.createTextNode(run.pipeline + ' · Build '), buildTestsLink(run.projectId, run.buildId, run.buildNumber),
    document.createTextNode(' · ' + (results[run.result] || run.result) + ' · Finished ' + new Date(run.finishTime).toLocaleString()));
  container.append(details);
  const counts = run.counts;
  container.append(el('div', counts.passed + ' passed · ' + counts.failed + ' failed · ' + counts.other + ' other' +
    (counts.passed + counts.failed + counts.other === 0 ? ' · No published tests' : '')));
}
function renderSnapshot() {
  if (!snapshot) { $('dashboard').hidden = true; return; }
  $('dashboard').hidden = false;
  const scope = snapshot.scope;
  $('scope').textContent = scope.organization + ' | ' + scope.start + ' to ' + scope.end + ' (' + scope.timezone + ') | ' +
    (scope.release || 'All branches') + ' | ' + scope.pipelines.map(p => p.label).join(', ');
  $('lastRefresh').textContent = 'Last successful refresh: ' + new Date(snapshot.refreshedAt).toLocaleString();
  const metrics = $('metrics'); metrics.replaceChildren();
  const summary = snapshot.testSummary;
  const duration = summary && summary.tests && summary.missingDuration === summary.tests ? null : summary?.duration;
  for (const [label, value] of [
    ['Completed pipeline runs', String(snapshot.totals.builds)],
    ['Passed unique tests', summary ? String(summary.passed) : '—'],
    ['Failed unique tests', summary ? String(summary.failed) : '—'],
    ['Total duration of unique tests', summary ? totalDurationText(duration) : '—'],
  ]) {
    const div = el('div', '', 'metric'); div.append(el('strong', value), el('span', label)); metrics.append(div);
  }
  $('summaryNote').textContent = summary
    ? 'Based on the latest execution of each test per pipeline in the selected period.' +
      (summary.missingDuration ? ` Duration is unavailable for ${summary.missingDuration} test(s); the total includes only available durations.` : '')
    : 'Refresh to load the latest-test summary for this saved snapshot.';
  renderReleasePicker(); renderLatestRun(); renderChart(); renderReleaseChart(); renderTable();
}
function svgNode(tag, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}
function renderLineChart(svg, values, series, labelKey, spacing = 38) {
  svg.replaceChildren();
  const width = Math.max(700, values.length * spacing + 80), height = 260;
  const left = Math.max(54, spacing / 2), right = width - Math.max(18, spacing / 2), top = 18, bottom = 205;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`); svg.style.minWidth = width + 'px';
  const max = values.reduce((highest, value) => Math.max(highest, ...series.map(([key]) => value[key])), 1);
  const step = Math.max(1, Math.ceil(max / 5)), ceiling = Math.ceil(max / step) * step;
  const x = i => values.length === 1 ? (left + right) / 2 : left + i * (right - left) / (values.length - 1);
  const y = n => bottom - n / ceiling * (bottom - top);
  for (let tick = 0; tick <= ceiling; tick += step) {
    svg.append(svgNode('line', {x1: left, y1: y(tick), x2: right, y2: y(tick), stroke: '#d8e1eb'}), svgNode('text', {x: left - 8, y: y(tick) + 4, 'text-anchor': 'end', fill: '#42566c', 'font-size': 12}, String(tick)));
  }
  for (const [key, color, dash] of series) {
    svg.append(svgNode('polyline', {points: values.map((d, i) => `${x(i)},${y(d[key])}`).join(' '), fill: 'none', stroke: color, 'stroke-width': 3, 'stroke-dasharray': dash}));
    values.forEach((d, i) => {
      const circle = svgNode('circle', {cx: x(i), cy: y(d[key]), r: 3, fill: color});
      circle.append(svgNode('title', {}, `${d[labelKey]} · ${key}: ${d[key]}`)); svg.append(circle);
    });
  }
  const stride = labelKey === 'date' ? Math.max(1, Math.ceil(values.length / 12)) : 1;
  values.forEach((value, i) => { if (i % stride === 0 || i === values.length - 1) svg.append(svgNode('text', {x: x(i), y: 225, 'text-anchor': 'middle', fill: '#42566c', 'font-size': 11}, value[labelKey])); });
}
function renderReleaseChart() {
  const releases = snapshot.releases, svg = $('releaseChart');
  svg.replaceChildren(); $('releaseRows').replaceChildren();
  $('releaseNote').textContent = !releases ? 'Refresh to load release statistics for this saved snapshot.' :
    !releases.length ? 'No release branch builds in the selected pipelines and period.' : '';
  svg.style.display = releases?.length ? '' : 'none';
  if (!releases?.length) return;
  const spacing = releases.reduce((width, release) => Math.max(width, release.label.length * 7 + 24), 100);
  renderLineChart(svg, releases, [['tests', '#737b85', ''], ['passed', '#087c50', ''], ['failed', '#b3261e', '6 4']], 'label', spacing);
  for (const release of releases) {
    const tr = document.createElement('tr');
    for (const value of [release.label, release.tests, release.passed, release.failed]) tr.append(el('td', String(value)));
    $('releaseRows').append(tr);
  }
}
function renderChart() {
  const days = snapshot.daily;
  renderLineChart($('chart'), days, [['passed', '#087c50', ''], ['failed', '#b3261e', '6 4']], 'date');
  const tbody = $('dailyRows'); tbody.replaceChildren();
  for (const day of days) {
    const coverage = !day.builds ? 'No pipeline runs' : day.noTests === day.builds ? 'Builds ran but published no tests' : day.failed === 0 ? 'Tests ran with zero failures' : 'Tests published';
    const tr = document.createElement('tr');
    tr.className = !day.builds ? 'no-runs' : day.failed ? 'has-failures' : 'no-failures';
    for (const value of [day.date, day.builds, day.passed, day.failed, day.other, coverage + (day.noTests && day.noTests !== day.builds ? ` (${day.noTests} builds without tests)` : '')]) tr.append(el('td', String(value)));
    tbody.append(tr);
  }
}
function durationText(ms) {
  if (ms === null) return 'N/A';
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(2) + ' s';
  return Math.floor(ms / 60000) + 'm ' + ((ms % 60000) / 1000).toFixed(1) + 's';
}
function totalDurationText(ms) {
  if (ms === null) return 'N/A';
  if (ms < 3600000) return durationText(ms);
  return Math.floor(ms / 3600000) + 'h ' + Math.floor(ms % 3600000 / 60000) + 'm ' + ((ms % 60000) / 1000).toFixed(1) + 's';
}
function successRateText(rate) {
  if (rate === null) return 'N/A';
  if (rate > 0 && rate < 0.1) return '<0.1%';
  if (rate > 99.9 && rate < 100) return '>99.9%';
  return rate.toFixed(1) + '%';
}
function renderTable() {
  if (!snapshot) return;
  const tbody = $('testRows'); tbody.replaceChildren();
  const sort = preferences.sort === 'duration' ? 'avgDuration' : preferences.sort === 'outcome' ? 'pipeline' : preferences.sort, direction = preferences.direction;
  document.querySelectorAll('[data-sort]').forEach(button => {
    if (button.dataset.sort === sort) button.parentElement.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
    else button.parentElement.removeAttribute('aria-sort');
  });
  const note = $('testTableNote');
  note.hidden = snapshot.tableVersion !== 2;
  note.textContent = note.hidden ? '' : 'Refresh to load last-run results for this saved snapshot.';
  if (snapshot.tableVersion !== 2 && snapshot.tableVersion !== 3) {
    const tr = document.createElement('tr'), td = el('td', 'Refresh to load test averages and success rates for this saved snapshot.');
    td.colSpan = 7; tr.append(td); tbody.append(tr);
    $('pageInfo').textContent = 'Refresh required';
    $('previous').disabled = $('next').disabled = true;
    return;
  }
  const p = preferences.tablePipeline.toLocaleLowerCase(), t = preferences.tableTest.toLocaleLowerCase();
  const rows = snapshot.table.filter(row => row.pipeline.toLocaleLowerCase().includes(p) && row.name.toLocaleLowerCase().includes(t));
  rows.sort((a, b) => {
    let comparison;
    if (sort === 'avgDuration' || sort === 'successRate') {
      if (a[sort] === null || b[sort] === null) return a[sort] === b[sort] ? 0 : a[sort] === null ? 1 : -1;
      comparison = a[sort] - b[sort];
    } else comparison = String(a[sort]).localeCompare(String(b[sort]), undefined, {numeric: true, sensitivity: 'base'});
    return comparison * direction || a.pipeline.localeCompare(b.pipeline) || a.name.localeCompare(b.name);
  });
  const size = Number(preferences.pageSize) || 25, pages = Math.max(1, Math.ceil(rows.length / size));
  page = Math.min(page, pages);
  const pageStart = (page - 1) * size;
  for (const [index, row] of rows.slice(pageStart, pageStart + size).entries()) {
    const tr = document.createElement('tr');
    const name = el('td', '', 'test-name'); name.title = row.name; name.append(el('bdi', row.name));
    tr.append(el('td', String(pageStart + index + 1)), el('td', row.pipeline), name, el('td', durationText(row.avgDuration)));
    const rate = el('td', successRateText(row.successRate), 'success-rate');
    if (row.successRate !== null) rate.style.backgroundColor = `hsl(${row.successRate * 1.2} 60% 92%)`;
    tr.append(rate);
    const outcome = snapshot.tableVersion === 3 ? row.lastOutcome : null;
    const normalized = outcome?.toLowerCase();
    const outcomeText = normalized === 'passed' ? 'Passed' : normalized === 'failed' ? 'Failed' : outcome || '—';
    tr.append(el('td', outcomeText, normalized === 'passed' || normalized === 'failed' ? 'last-outcome-' + normalized : ''));
    const td = document.createElement('td');
    td.append(buildTestsLink(row.projectId, row.buildId, row.buildNumber)); tr.append(td); tbody.append(tr);
  }
  if (!rows.length) { const tr = document.createElement('tr'), td = el('td', 'No matching tests.'); td.colSpan = 7; tr.append(td); tbody.append(tr); }
  $('pageInfo').textContent = `Page ${page} of ${pages} · ${rows.length} tests`;
  $('previous').disabled = page <= 1; $('next').disabled = page >= pages;
}
