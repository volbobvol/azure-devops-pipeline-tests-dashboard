'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scripts = path.join(__dirname, '..', 'static', 'js');
const state = fs.readFileSync(path.join(scripts, 'state.js'), 'utf8');
const workerSource = fs.readFileSync(path.join(scripts, 'worker.js'), 'utf8');
const start = state.indexOf('function normalizeOrganization(input)');
const end = state.indexOf('function readPreferences()', start);
assert.ok(start !== -1 && end !== -1);
const normalize = vm.runInNewContext(state.slice(start, end) + '\nnormalizeOrganization', {URL});

test('normalizes cloud and server collection URLs', () => {
  assert.equal(normalize(' https://dev.azure.com/myorg/ '), 'https://dev.azure.com/myorg');
  assert.equal(normalize('https://tfs.example.com/tfs/ExampleCollection/'), 'https://tfs.example.com/tfs/ExampleCollection');
  assert.equal(normalize('https://tfs.example.com:8443/tfs/My%20Collection/'), 'https://tfs.example.com:8443/tfs/My%20Collection');
  assert.equal(normalize('https://tfs.example.com/'), 'https://tfs.example.com');
});

test('rejects insecure or ambiguous URLs and invalid cloud paths', () => {
  for (const input of [
    'http://tfs.example.com/tfs/ExampleCollection',
    'https://user:password@tfs.example.com/tfs/ExampleCollection',
    'https://tfs.example.com/tfs/ExampleCollection?query=value',
    'https://tfs.example.com/tfs/ExampleCollection#fragment',
    'https://dev.azure.com/',
    'https://dev.azure.com/org/project',
    'https://dev.azure.com:8443/org',
  ]) {
    assert.throws(() => normalize(input), undefined, input);
  }
});

function loadWorker(context) {
  context.importScripts = (...files) => {
    for (const file of files) vm.runInContext(fs.readFileSync(path.join(scripts, file), 'utf8'), context);
  };
  vm.runInContext(workerSource, context);
}

test('countdown follows the worker schedule and reflects waiting and refresh states', async () => {
  let now = 100000, tick, refreshes = 0;
  const messages = [], countdown = {};
  const context = vm.createContext({
    document: {getElementById: () => countdown},
    Date: class extends Date { static now() { return now; } },
    setInterval(callback) { tick = callback; return 1; },
    clearInterval() { tick = null; },
    messages,
    refreshDashboard() { refreshes++; },
  });
  vm.runInContext(state, context);
  vm.runInContext("preferences.auto = true; authenticatedOrg = 'https://example.com'; snapshot = {}; worker = {postMessage: message => messages.push(message)};", context);
  context.scheduleRefresh();
  assert.equal(messages.at(-1).at, now + 3600000);
  assert.equal(countdown.textContent, '(next in 60:00)');
  now += 61000; tick();
  assert.equal(countdown.textContent, '(next in 58:59)');
  await context.handleWorkerMessage({data: {type: 'due'}});
  assert.equal(refreshes, 0);
  assert.equal(countdown.textContent, '(next in 58:59)');
  now += 3539000; tick();
  assert.equal(countdown.textContent, '(next in 0:00)');
  await context.handleWorkerMessage({data: {type: 'due'}});
  assert.equal(refreshes, 1);
  assert.equal(countdown.textContent, '(waiting)');
  assert.equal(tick, null);
  context.scheduleRefresh();
  vm.runInContext('dirty = true', context);
  context.scheduleRefresh();
  assert.equal(messages.at(-1).at, 0);
  assert.equal(countdown.textContent, '(waiting)');
  vm.runInContext("dirty = false; active = {kind: 'load'}", context);
  context.scheduleRefresh();
  assert.equal(countdown.textContent, '(refreshing)');
  vm.runInContext('preferences.auto = false; active = null', context);
  context.scheduleRefresh();
  assert.equal(countdown.textContent, '');
});

for (const [org, version] of [
  ['https://tfs.example.com/tfs/ExampleCollection', '5.0'],
  ['https://dev.azure.com/myorg', '7.1'],
]) {
  test(`discovers and loads results using the correct collection paths for ${org}`, async () => {
    const calls = [];
    const basePath = '/api';
    const responseFor = url => {
      const endpoint = url.pathname.slice(basePath.length);
      if (endpoint === '/_apis/projects') return [{id: 'project', name: 'Project'}];
      if (endpoint === '/project/_apis/build/definitions') return [{id: 1, name: 'Pipeline'}];
      if (endpoint === '/project/_apis/build/builds') return [{
        id: 2, uri: 'vstfs:///Build/Build/2', definition: {id: 1},
        finishTime: '2025-01-02T12:00:00Z', result: 'succeeded',
      }];
      if (endpoint === '/project/_apis/test/runs')
        return url.searchParams.get('$skip') === '0' ? [{id: 3}] : [];
      if (endpoint === '/project/_apis/test/runs/3/results')
        return url.searchParams.get('$skip') === '0' ? [{id: 4, testCaseTitle: 'Test', outcome: 'Passed'}] : [];
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    };
    const context = vm.createContext({
      URL, setTimeout, clearTimeout, btoa,
      self: {}, postMessage() {},
      async fetch(address, options) {
        const url = new URL(address);
        calls.push({url, options});
        return {ok: true, headers: {get: () => null}, json: async () => ({value: responseFor(url)})};
      },
    });
    loadWorker(context);

    const pipelines = await context.discover(org);
    assert.equal(pipelines.length, 1);
    const snapshot = await context.load(org, {
      pipelines, start: '2025-01-01', end: '2025-01-03',
      fromUtc: '2025-01-01T00:00:00Z', toUtc: '2025-01-04T00:00:00Z',
    });

    assert.equal(snapshot.totals.passed, 1);
    assert.equal(snapshot.table[0].name, 'Test');
    assert.equal(calls.length, 7);
    for (const {url, options} of calls) {
      assert.equal(url.origin, 'http://localhost:8081');
      assert.equal(url.searchParams.get('api-version'), version);
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.headers['X-Azure-Organization'], org);
      assert.equal(options.headers['X-Dashboard-Request'], '1');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
    }
  });
}

test('paginates pipeline definitions with an explicit timestamp order', async () => {
  for (const org of ['https://tfs.example.com/tfs/collection', 'https://dev.azure.com/myorg']) {
    const requests = [];
    const continuationToken = '2026-01-02T12:34:56.000Z';
    const context = vm.createContext({
      URL, setTimeout, clearTimeout, btoa,
      self: {}, postMessage() {},
      async fetch(address) {
        const url = new URL(address);
        if (url.pathname.endsWith('/_apis/projects')) {
          return {ok: true, headers: {get: () => null}, json: async () => ({value: [{id: 'project', name: 'Project'}]})};
        }
        requests.push(url);
        const token = url.searchParams.get('continuationToken');
        if (token && !url.searchParams.get('queryOrder')) {
          return {ok: false, status: 400, json: async () => ({message: 'Continuation token timestamp without query order is ambiguous.'})};
        }
        return {
          ok: true,
          headers: {get: () => token ? null : continuationToken},
          json: async () => ({value: token ? [{id: 2, name: 'Second'}] : [{id: 1, name: 'First'}]}),
        };
      },
    });
    loadWorker(context);
    const pipelines = await context.discover(org);
    assert.deepEqual(Array.from(pipelines, pipeline => pipeline.name), ['First', 'Second']);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].searchParams.get('continuationToken'), null);
    assert.equal(requests[1].searchParams.get('continuationToken'), continuationToken);
    for (const request of requests) assert.equal(request.searchParams.get('queryOrder'), 'lastModifiedDescending');
  }
});

test('shows a server diagnostic for a rejected pipeline request', async () => {
  const messages = [];
  const context = vm.createContext({
    URL, setTimeout, clearTimeout, btoa,
    self: {}, postMessage: message => messages.push(message),
    async fetch(address) {
      if (new URL(address).pathname.endsWith('/_apis/projects')) {
        return {ok: true, headers: {get: () => null}, json: async () => ({value: [{id: 'project', name: 'Project'}]})};
      }
      return {
        ok: false, status: 400,
        json: async () => ({message: 'Unsupported version. <script>alert(1)</script>'}),
      };
    },
  });
  loadWorker(context);
  await context.self.onmessage({data: {type: 'discover', id: 1, org: 'https://tfs.example.com/tfs/collection'}});
  const error = messages.find(message => message.type === 'error').error;
  assert.equal(error.status, 400);
  assert.equal(error.endpoint, '/project/_apis/build/definitions');
  assert.equal(error.apiVersion, '5.0');
  assert.ok(error.detail.includes('Unsupported version.'));

  const nodes = new Map();
  const showErrorStart = state.indexOf('function showError(error)');
  const showErrorEnd = state.indexOf('function clearError()', showErrorStart);
  assert.ok(showErrorStart !== -1 && showErrorEnd !== -1);
  const ui = vm.createContext({
    $: id => {
      if (!nodes.has(id)) nodes.set(id, {});
      return nodes.get(id);
    },
    active: null, failedOperation: null, snapshot: null, authPaused: false,
  });
  vm.runInContext(state.slice(showErrorStart, showErrorEnd), ui);
  ui.showError(error);
  assert.match(nodes.get('bannerDetail').textContent, /HTTP 400\. API version: 5\.0\. Server message: Unsupported version/);
  assert.ok(nodes.get('bannerDetail').textContent.includes('<script>alert(1)</script>'));
});

test('reports when the server does not return a readable error message', async () => {
  const context = vm.createContext({
    URL, setTimeout, clearTimeout, btoa,
    self: {}, postMessage() {},
    async fetch() { return {ok: false, status: 400, json: async () => { throw new SyntaxError('Not JSON'); }}; },
  });
  loadWorker(context);
  await assert.rejects(
    context.request('https://tfs.example.com/tfs/collection', '/_apis/projects', {}, 'Discover', ''),
    error => error.status === 400 && error.detail === 'The server did not return a readable error message.',
  );
});

test('removes previously remembered PAT cookies without touching other cookies', () => {
  const cookies = new Map([['pipeline_dashboard_pat_123', 'old'], ['pipeline_dashboard_pat_456', 'old'], ['other', 'keep']]);
  const document = {
    get cookie() { return [...cookies].map(([key, value]) => `${key}=${value}`).join('; '); },
    set cookie(value) { cookies.delete(value.split('=')[0]); },
  };
  const begin = state.indexOf('function clearLegacyPatCookies()');
  const end = state.indexOf('function makeWorker()', begin);
  const context = vm.createContext({document, notice: message => { throw new Error(message); }});
  vm.runInContext(state.slice(begin, end), context);
  context.clearLegacyPatCookies();
  assert.deepEqual([...cookies], [['other', 'keep']]);
});

test('explains local server failures while retaining the previous snapshot', () => {
  const nodes = new Map();
  const showErrorStart = state.indexOf('function showError(error)');
  const showErrorEnd = state.indexOf('function clearError()', showErrorStart);
  assert.ok(showErrorStart !== -1 && showErrorEnd !== -1);
  const ui = vm.createContext({
    $: id => {
      if (!nodes.has(id)) nodes.set(id, {});
      return nodes.get(id);
    },
    active: {kind: 'load', scope: {}, version: 1}, failedOperation: null,
    snapshot: {refreshedAt: '2025-01-02T12:00:00Z'}, authPaused: false,
  });
  vm.runInContext(state.slice(showErrorStart, showErrorEnd), ui);
  ui.showError({status: 0, operation: 'Read test runs', endpoint: '/project/_apis/test/runs'});
  const detail = nodes.get('bannerDetail').textContent;
  assert.match(detail, /Start the local Python server/);
  assert.match(detail, /http:\/\/localhost:8081\//);
  assert.match(detail, /Showing data from/);
});

test('aggregates distinct tests across builds and pipelines, including attempts only once', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(scripts, 'aggregate.js'), 'utf8'), context);
  const pipeline = {key: 'one', label: 'Pipeline 1', projectId: 'project'};
  const otherPipeline = {key: 'two', label: 'Pipeline 2', projectId: 'project'};
  const result = (runId, id, name, outcome, durationInMs) => ({
    runId, result: {id, testCaseTitle: name, outcome, durationInMs},
  });
  const a = result(10, 1, 'A', 'Passed', 1000);
  const builds = [
    {id: 1, pipeline, finishTime: '2025-01-01T12:00:00', results: [
      a, a, result(10, 2, 'A', 'Failed', 3000), result(10, 3, 'Old', 'Failed', null),
    ]},
    {id: 2, pipeline, finishTime: '2025-01-02T12:00:00', results: [
      result(11, 1, 'A', 'Passed', 2000), result(11, 2, 'A', 'NotExecuted', null),
      result(11, 3, 'Skipped', 'NotExecuted', '  '), result(11, 4, 'Invalid duration', 'Failed', -1),
      result(11, 5, 'Invalid duration', 'Failed', true),
    ]},
    {id: 3, pipeline: otherPipeline, finishTime: '2025-01-02T12:00:00', results: [
      result(12, 1, 'A', 'Failed', 4000), result(12, 2, 'Passing', 'Passed', 0),
    ]},
  ];
  const snapshot = context.aggregate({start: '2025-01-01', end: '2025-01-02'}, builds);
  const row = (pipelineName, name) => snapshot.table.find(r => r.pipeline === pipelineName && r.name === name);
  assert.equal(snapshot.table.length, 6);
  assert.equal(snapshot.totals.passed, 3);
  assert.equal(snapshot.testSummary.passed, 1);
  assert.equal(snapshot.testSummary.failed, 3);
  assert.equal(snapshot.testSummary.duration, 4000);
  assert.equal(snapshot.testSummary.missingDuration, 4);
  assert.equal(snapshot.testSummary.tests, 6);
  assert.equal(row('Pipeline 1', 'A').avgDuration, 2000);
  assert.equal(row('Pipeline 1', 'A').successRate, 200 / 3);
  assert.equal(row('Pipeline 1', 'Old').outcome, 'Not run');
  assert.equal(row('Pipeline 1', 'Old').lastOutcome, 'Failed');
  assert.equal(row('Pipeline 1', 'Old').successRate, 0);
  assert.equal(row('Pipeline 1', 'Old').avgDuration, null);
  assert.equal(row('Pipeline 1', 'Skipped').successRate, null);
  assert.equal(row('Pipeline 1', 'Skipped').avgDuration, null);
  assert.equal(row('Pipeline 1', 'Invalid duration').avgDuration, null);
  assert.equal(row('Pipeline 2', 'A').successRate, 0);
  assert.equal(row('Pipeline 2', 'Passing').successRate, 100);
  assert.equal(row('Pipeline 2', 'Passing').avgDuration, 0);
});

test('summarizes each test by its latest execution rather than the latest build', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(scripts, 'aggregate.js'), 'utf8'), context);
  const pipeline = {key: 'one', label: 'Pipeline', projectId: 'project'};
  const entry = (runId, id, name, outcome, durationInMs, completedDate, runTime) => ({
    runId, runTime, result: {id, testCaseTitle: name, outcome, durationInMs, completedDate},
  });
  const latestA = entry(1, 1, 'A', 'Passed', 1000, '2025-01-02T11:59:00Z');
  const builds = [
    {id: 2, pipeline, finishTime: '2025-01-02T13:00:00Z', results: [
      entry(2, 1, 'A', 'Failed', 9000, '2025-01-02T11:50:00Z'),
      entry(30, 2, 'C', 'Passed', 8000, null, '2025-01-02T11:10:00Z'),
      entry(29, 2, 'C', 'Failed', 3000, null, '2025-01-02T11:20:00Z'),
      entry(29, 3, 'D', 'NotExecuted', 600, null, '2025-01-02T11:20:00Z'),
    ]},
    {id: 1, pipeline, finishTime: '2025-01-02T12:00:00Z', results: [
      latestA, latestA, entry(1, 2, 'B', 'Failed', null, '2025-01-02T11:30:00Z'),
    ]},
  ];
  const snapshot = context.aggregate({start: '2025-01-02', end: '2025-01-02'}, builds);
  const summary = snapshot.testSummary;
  const row = name => snapshot.table.find(r => r.name === name);
  assert.equal(row('A').outcome, 'Failed');
  assert.equal(row('A').lastOutcome, 'Passed');
  assert.equal(row('B').lastOutcome, 'Failed');
  assert.equal(row('D').lastOutcome, 'NotExecuted');
  assert.equal(summary.tests, 4);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.duration, 4600);
  assert.equal(summary.missingDuration, 1);
  const empty = context.aggregate({start: '2025-01-02', end: '2025-01-02'}, []).testSummary;
  assert.equal(empty.tests, 0);
  assert.equal(empty.duration, 0);
});

test('uses test run completion time when results omit execution timestamps', async () => {
  const context = vm.createContext({URL, setTimeout, clearTimeout, btoa, self: {}, postMessage() {}});
  loadWorker(context);
  const pipeline = {key: 'one', label: 'Pipeline', projectId: 'project', projectName: 'Project', definitionId: 1};
  context.continuation = async () => [{id: 1, uri: 'build-uri', definition: {id: 1}, finishTime: '2025-01-02T13:00:00Z'}];
  context.offsetPages = async (_org, endpoint) => {
    if (endpoint.endsWith('/runs')) return [
      {id: 10, completedDate: '2025-01-02T12:00:00Z'},
      {id: 11, completedDate: '2025-01-02T11:00:00Z'},
    ];
    return [{id: 1, testCaseTitle: 'A', outcome: endpoint.includes('/10/') ? 'Passed' : 'Failed',
      durationInMs: endpoint.includes('/10/') ? 7000 : 99000}];
  };
  const snapshot = await context.load('https://example.com', {pipelines: [pipeline], start: '2025-01-02', end: '2025-01-02',
    fromUtc: '2025-01-02T00:00:00Z', toUtc: '2025-01-03T00:00:00Z'});
  assert.equal(snapshot.testSummary.passed, 1);
  assert.equal(snapshot.testSummary.failed, 0);
  assert.equal(snapshot.testSummary.duration, 7000);
});

test('renders latest-test summary and identifies missing or unavailable durations', () => {
  function node() {
    return {children: [], append(...children) { this.children.push(...children); }, replaceChildren() { this.children = []; }};
  }
  const nodes = new Map();
  const ui = vm.createContext({
    document: {createElement: node},
    $: id => {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    },
    snapshot: {scope: {organization: 'https://example.com', start: '2025-01-01', end: '2025-01-02', timezone: 'UTC', pipelines: []},
      refreshedAt: '2025-01-02T00:00:00Z', totals: {builds: 2},
      testSummary: {passed: 1, failed: 1, duration: 3602000, missingDuration: 1, tests: 3}},
  });
  vm.runInContext(fs.readFileSync(path.join(scripts, 'render.js'), 'utf8') +
    '\nrenderLatestRun = () => {}; renderChart = () => {}; renderTable = () => {};', ui);
  ui.renderSnapshot();
  const metrics = nodes.get('metrics').children;
  assert.deepEqual(metrics.map(metric => metric.children[0].textContent), ['2', '1', '1', '1h 0m 2.0s']);
  assert.deepEqual(metrics.map(metric => metric.children[1].textContent),
    ['Completed pipeline runs', 'Passed unique tests', 'Failed unique tests', 'Total duration of unique tests']);
  assert.match(nodes.get('summaryNote').textContent, /unavailable for 1 test/);
  ui.snapshot.testSummary.missingDuration = 3;
  ui.renderSnapshot();
  assert.equal(nodes.get('metrics').children[3].children[0].textContent, 'N/A');
  delete ui.snapshot.testSummary;
  ui.renderSnapshot();
  assert.equal(nodes.get('metrics').children[1].children[0].textContent, '—');
  assert.match(nodes.get('summaryNote').textContent, /Refresh to load/);
});

test('renders and sorts period statistics, and requires refresh for older snapshots', () => {
  const longName = 'Always.' + 'long.test.name.'.repeat(20);
  function node(tag) {
    return {
      tag, children: [], style: {}, dataset: {},
      append(...children) { this.children.push(...children); },
      replaceChildren() { this.children = []; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const nodes = new Map();
  const ui = vm.createContext({
    document: {createElement: node, querySelectorAll: () => []},
    $: id => {
      if (!nodes.has(id)) nodes.set(id, node('div'));
      return nodes.get(id);
    },
    preferences: {tablePipeline: '', tableTest: '', sort: 'successRate', direction: -1, pageSize: '25'},
    page: 1,
    snapshot: {scope: {organization: 'https://example.com'}, tableVersion: 3, table: [
      {pipeline: 'P', name: 'Never', lastOutcome: 'failed', avgDuration: 1000, successRate: 0, projectId: 'p', buildId: 1, buildNumber: '1'},
      {pipeline: 'P', name: 'Unknown', lastOutcome: 'NotExecuted', avgDuration: null, successRate: null, projectId: 'p', buildId: 1, buildNumber: '1'},
      {pipeline: 'P', name: longName, lastOutcome: 'pAssed', avgDuration: 2000, successRate: 100, projectId: 'p', buildId: 1, buildNumber: '1'},
    ]},
  });
  vm.runInContext(fs.readFileSync(path.join(scripts, 'render.js'), 'utf8'), ui);
  ui.renderTable();
  const rows = nodes.get('testRows').children;
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['1', '2', '3']);
  assert.deepEqual(rows.map(row => row.children[2].textContent), [longName, 'Never', 'Unknown']);
  assert.equal(rows[0].children[2].title, longName);
  assert.equal(rows[0].children.length, 7);
  assert.equal(rows[0].children[3].textContent, '2.00 s');
  assert.equal(rows[0].children[4].textContent, '100.0%');
  assert.equal(rows[0].children[4].style.backgroundColor, 'hsl(120 60% 92%)');
  assert.equal(rows[1].children[4].style.backgroundColor, 'hsl(0 60% 92%)');
  assert.equal(rows[2].children[3].textContent, 'N/A');
  assert.equal(rows[2].children[4].textContent, 'N/A');
  assert.equal(rows[0].children[5].textContent, 'Passed');
  assert.equal(rows[0].children[5].className, 'last-outcome-passed');
  assert.equal(rows[1].children[5].textContent, 'Failed');
  assert.equal(rows[1].children[5].className, 'last-outcome-failed');
  assert.equal(rows[2].children[5].textContent, 'NotExecuted');
  assert.equal(rows[2].children[5].className, undefined);
  assert.equal(nodes.get('testTableNote').hidden, true);
  assert.equal(ui.successRateText(0.01), '<0.1%');
  assert.equal(ui.successRateText(99.99), '>99.9%');
  ui.preferences.pageSize = '2'; ui.page = 2;
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[0].textContent, '3');
  assert.equal(nodes.get('testRows').children[0].children[2].textContent, 'Unknown');
  ui.preferences.tableTest = 'never'; ui.page = 1;
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[0].textContent, '1');
  assert.equal(nodes.get('testRows').children[0].children[2].textContent, 'Never');
  ui.preferences.tableTest = ''; ui.preferences.pageSize = '25'; ui.preferences.sort = 'lastOutcome'; ui.preferences.direction = 1;
  ui.renderTable();
  assert.deepEqual(nodes.get('testRows').children.map(row => row.children[2].textContent), ['Never', 'Unknown', longName]);
  ui.preferences.tableTest = ''; ui.preferences.pageSize = '25'; ui.preferences.sort = 'outcome'; ui.preferences.direction = 1;
  ui.renderTable();
  assert.deepEqual(nodes.get('testRows').children.map(row => row.children[2].textContent), [longName, 'Never', 'Unknown']);
  ui.preferences.tableTest = 'no match';
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[0].colSpan, 7);
  ui.preferences.tableTest = ''; ui.snapshot.tableVersion = 2;
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[5].textContent, '—');
  assert.match(nodes.get('testTableNote').textContent, /Refresh to load last-run results/);
  assert.equal(nodes.get('testTableNote').hidden, false);
  ui.snapshot.tableVersion = undefined;
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[0].colSpan, 7);
  assert.match(nodes.get('testRows').children[0].children[0].textContent, /Refresh to load/);
});
