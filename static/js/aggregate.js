'use strict';
function localDay(value) {
  const d = new Date(value);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}
function testIdentity(result) {
  const title = result.testCaseTitle || result.testCase?.name || result.automatedTestName || '(Unnamed test)';
  return JSON.stringify([result.automatedTestId || result.testCase?.id || '', result.automatedTestStorage || '', result.automatedTestName || '', title]);
}
function testName(result) {
  const title = result.testCaseTitle || result.testCase?.name || result.automatedTestName || '(Unnamed test)';
  const qualified = result.automatedTestName || '';
  const storage = result.automatedTestStorage || '';
  const name = qualified && qualified !== title ? qualified + ' — ' + title : title;
  return name + (storage ? ' [' + storage + ']' : '');
}
function isLaterBuild(build, previous) {
  if (!previous) return true;
  const difference = Date.parse(build.finishTime) - Date.parse(previous.finishTime);
  return difference > 0 || (difference === 0 && (Number(build.id) > Number(previous.id) ||
    (Number(build.id) === Number(previous.id) && build.pipeline.projectId > previous.pipeline.projectId)));
}
function isLaterExecution(execution, previous) {
  if (!previous) return true;
  return execution.time > previous.time || (execution.time === previous.time &&
    (Number(execution.runId) > Number(previous.runId) ||
      (Number(execution.runId) === Number(previous.runId) && Number(execution.id) > Number(previous.id))));
}
function aggregate(scope, builds) {
  const groups = new Map();
  const formatter = scope.timezone ? new Intl.DateTimeFormat('en-US', {timeZone: scope.timezone, year: 'numeric', month: '2-digit', day: '2-digit'}) : null;
  const buildDay = formatter ? value => {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(value)).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } : localDay;
  for (const build of builds) {
    const branch = build.sourceBranch, day = buildDay(build.finishTime);
    if (day < scope.start || day > scope.end || typeof branch !== 'string' || !/^refs\/heads\/release\/.+$/.test(branch)) continue;
    if (!groups.has(branch)) groups.set(branch, []);
    groups.get(branch).push(build);
  }
  const releases = [...groups].sort(([a], [b]) => a.localeCompare(b, undefined, {numeric: true})).map(([branch, items]) => {
    const summary = aggregateBuilds(scope, items, buildDay).testSummary;
    return {branch, label: branch.slice('refs/heads/release/'.length), tests: summary.tests, passed: summary.passed, failed: summary.failed};
  });
  return {...aggregateBuilds(scope, scope.release ? builds.filter(build => build.sourceBranch === scope.release) : builds, buildDay), releases};
}
function aggregateBuilds(scope, builds, buildDay = localDay) {
  const days = {};
  for (let d = new Date(scope.start + 'T12:00:00'); localDay(d) <= scope.end; d.setDate(d.getDate() + 1)) {
    days[localDay(d)] = {date: localDay(d), builds: 0, noTests: 0, passed: 0, failed: 0, other: 0};
  }
  const latest = new Map(), rows = new Map(), seen = new Set();
  let latestBuild = null, latestRun = null;
  for (const build of builds) {
    const key = build.pipeline.key, day = days[buildDay(build.finishTime)];
    if (!day) continue;
    day.builds++;
    if (isLaterBuild(build, latest.get(key))) latest.set(key, build);
    const counts = {passed: 0, failed: 0, other: 0};
    let count = 0;
    for (const entry of build.results) {
      const r = entry.result, unique = JSON.stringify([build.pipeline.projectId, entry.runId, r.id]);
      if (seen.has(unique)) continue;
      seen.add(unique); count++;
      const outcome = String(r.outcome || 'Unspecified');
      if (outcome.toLowerCase() === 'passed') { day.passed++; counts.passed++; }
      else if (outcome.toLowerCase() === 'failed') { day.failed++; counts.failed++; }
      else { day.other++; counts.other++; }
      const rowKey = JSON.stringify([key, testIdentity(r)]);
      let row = rows.get(rowKey);
      if (!row) {
        row = {pipeline: build.pipeline.label, name: testName(r), pipelineKey: key,
          disambiguator: r.automatedTestId || r.testCase?.id || '', attempts: [],
          durationSum: 0, durationCount: 0, passed: 0, failed: 0};
        rows.set(rowKey, row);
      }
      const durationValue = r.durationInMs;
      const numericDuration = typeof durationValue === 'number' || (typeof durationValue === 'string' && durationValue.trim() !== '')
        ? Number(durationValue) : NaN;
      const duration = Number.isFinite(numericDuration) && numericDuration >= 0 ? numericDuration : null;
      if (duration !== null) { row.durationSum += duration; row.durationCount++; }
      if (outcome.toLowerCase() === 'passed') row.passed++;
      else if (outcome.toLowerCase() === 'failed') row.failed++;
      const time = [r.completedDate, r.lastUpdatedDate, r.startedDate, r.createdDate, entry.runTime, build.finishTime]
        .map(value => Date.parse(value)).find(Number.isFinite);
      const execution = {outcome, duration, time, runId: entry.runId, id: r.id};
      if (isLaterExecution(execution, row.latestExecution)) row.latestExecution = execution;
      row.attempts.push({buildId: build.id, outcome,
        time: r.completedDate || r.lastUpdatedDate || r.startedDate || r.createdDate || '', runId: entry.runId, id: r.id});
    }
    if (!count) day.noTests++;
    if (isLaterBuild(build, latestBuild)) {
      latestBuild = build;
      latestRun = {buildId: build.id, projectId: build.pipeline.projectId, pipeline: build.pipeline.label,
        buildNumber: build.buildNumber || String(build.id), finishTime: build.finishTime, result: build.result || 'unknown', counts};
    }
  }
  const testSummary = {passed: 0, failed: 0, duration: 0, missingDuration: 0, tests: rows.size};
  const table = [...rows.values()].map(row => {
    const execution = row.latestExecution;
    if (execution.outcome.toLowerCase() === 'passed') testSummary.passed++;
    else if (execution.outcome.toLowerCase() === 'failed') testSummary.failed++;
    if (execution.duration === null) testSummary.missingDuration++;
    else testSummary.duration += execution.duration;
    const build = latest.get(row.pipelineKey);
    const attempts = row.attempts.filter(a => String(a.buildId) === String(build.id)).sort((a, b) =>
      (Date.parse(a.time) || 0) - (Date.parse(b.time) || 0) || Number(a.runId) - Number(b.runId) || Number(a.id) - Number(b.id));
    const attempt = attempts.at(-1);
    return {pipeline: row.pipeline, name: row.name, outcome: attempt ? attempt.outcome : 'Not run', lastOutcome: execution.outcome,
      avgDuration: row.durationCount ? row.durationSum / row.durationCount : null,
      successRate: row.passed + row.failed ? 100 * row.passed / (row.passed + row.failed) : null,
      buildNumber: build.buildNumber || String(build.id), buildId: build.id, projectId: build.pipeline.projectId,
      pipelineKey: row.pipelineKey, disambiguator: row.disambiguator};
  });
  const nameCounts = new Map();
  for (const row of table) {
    const key = JSON.stringify([row.pipelineKey, row.name]);
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }
  for (const row of table) {
    if (nameCounts.get(JSON.stringify([row.pipelineKey, row.name])) > 1) row.name += ' [ID: ' + row.disambiguator + ']';
    delete row.pipelineKey; delete row.disambiguator;
  }
  const daily = Object.values(days);
  return {scope, daily, table, tableVersion: 3, latestRun, testSummary, totals: daily.reduce((sum, day) => {
    for (const key of ['builds', 'noTests', 'passed', 'failed', 'other']) sum[key] += day[key];
    return sum;
  }, {builds: 0, noTests: 0, passed: 0, failed: 0, other: 0}), refreshedAt: new Date().toISOString()};
}
