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
  context.self.location ||= new URL('http://localhost:8081/static/js/worker.js');
  context.importScripts = (...files) => {
    for (const file of files) vm.runInContext(fs.readFileSync(path.join(scripts, file), 'utf8'), context);
  };
  vm.runInContext(workerSource, context);
}

test('worker sends API requests to the dashboard origin', async () => {
  for (const origin of ['http://localhost:8081', 'https://dashboard.example.ngrok.app']) {
    const calls = [];
    const context = vm.createContext({
      URL, setTimeout, clearTimeout, btoa,
      self: {location: new URL(origin + '/static/js/worker.js')}, postMessage() {},
      async fetch(address, options) {
        calls.push({url: new URL(address), options});
        return {ok: true, headers: {get: () => null}, json: async () => ({value: []})};
      },
    });
    loadWorker(context);
    await context.request('https://tfs.example.com/tfs/collection', '/_apis/projects', {}, 'Discover', '');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.origin, origin);
    assert.equal(calls[0].url.pathname, '/api/_apis/projects');
    assert.equal(calls[0].options.credentials, 'same-origin');
  }
});

test('configuration requests include same-origin tunnel credentials', async () => {
  const app = fs.readFileSync(path.join(scripts, 'app.js'), 'utf8');
  const start = app.indexOf('async function connect()');
  const end = app.indexOf('function wireEvents()', start);
  assert.ok(start !== -1 && end !== -1);
  let request;
  const context = vm.createContext({
    async fetch(address, options) {
      request = {address, options};
      return {ok: true, json: async () => ({organization: 'https://example.com'})};
    },
    normalizeOrganization: org => org,
    urlRestore: null, preferences: {}, failedOperation: null,
    savePreferences() {}, renderReleasePicker() {}, begin() {},
  });
  vm.runInContext(app.slice(start, end), context);
  await context.connect();
  assert.equal(request.address, '/api/config');
  assert.equal(request.options.credentials, 'same-origin');
});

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
        finishTime: '2025-01-02T12:00:00Z', result: 'succeeded', sourceBranch: 'refs/heads/release/5.6.3',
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
      pipelines, start: '2025-01-01', end: '2025-01-03', release: 'refs/heads/release/5.6.3',
      fromUtc: '2025-01-01T00:00:00Z', toUtc: '2025-01-04T00:00:00Z',
    });

    assert.equal(snapshot.totals.passed, 1);
    assert.equal(snapshot.table[0].name, 'Test');
    assert.equal(snapshot.releases[0].branch, 'refs/heads/release/5.6.3');
    assert.equal(snapshot.releases[0].passed, 1);
    assert.equal(calls.length, 7);
    for (const {url, options} of calls) {
      assert.equal(url.origin, 'http://localhost:8081');
      assert.equal(url.searchParams.get('api-version'), version);
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.headers['X-Azure-Organization'], org);
      assert.equal(options.headers['X-Dashboard-Request'], '1');
      assert.equal(options.credentials, 'same-origin');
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

test('explains connection failures while retaining the previous snapshot', () => {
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
  assert.match(detail, /Start the Python server/);
  assert.match(detail, /tunnel connection/);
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

test('filters exact release builds while comparing latest test outcomes within every release', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(scripts, 'aggregate.js'), 'utf8'), context);
  const pipeline = {key: 'one', label: 'Pipeline 1', projectId: 'project'};
  const otherPipeline = {key: 'two', label: 'Pipeline 2', projectId: 'project'};
  const branch = 'refs/heads/release/5.6.3';
  const result = (runId, id, name, outcome, completedDate) => ({
    runId, result: {id, testCaseTitle: name, outcome, durationInMs: 1000, completedDate},
  });
  const passed = result(1, 1, 'A', 'Passed', '2025-01-02T10:00:00Z');
  const builds = [
    {id: 1, pipeline, sourceBranch: branch, finishTime: '2025-01-01T12:00:00', results: [
      passed, passed, result(1, 2, 'Old', 'Failed'), result(1, 3, 'Skipped', 'NotExecuted'),
    ]},
    {id: 2, pipeline, sourceBranch: branch, finishTime: '2025-01-02T12:00:00', results: [
      result(2, 1, 'A', 'Failed', '2025-01-02T09:00:00Z'),
    ]},
    {id: 3, pipeline, sourceBranch: 'refs/heads/release/5.6.10', finishTime: '2025-01-03T12:00:00', results: [
      result(3, 1, 'A', 'Failed'), result(3, 2, 'Old', 'Passed'),
    ]},
    {id: 4, pipeline, sourceBranch: 'refs/heads/main', finishTime: '2025-01-03T14:00:00', results: [
      result(4, 1, 'Main only', 'Passed'),
    ]},
    {id: 5, pipeline: otherPipeline, sourceBranch: branch, finishTime: '2025-01-02T12:00:00', results: [
      result(5, 1, 'A', 'Failed'),
    ]},
    {id: 6, pipeline, sourceBranch: 'refs/heads/release/empty', finishTime: '2025-01-02T13:00:00', results: []},
    {id: 7, pipeline, sourceBranch: 'refs/heads/release/', finishTime: '2025-01-02T13:00:00', results: []},
    {id: 8, pipeline, sourceBranch: 'refs/heads/release/outside', finishTime: '2024-12-31T12:00:00', results: []},
    {id: 9, pipeline, finishTime: '2025-01-02T13:00:00', results: []},
  ];
  const scope = {start: '2025-01-01', end: '2025-01-03', release: branch};
  const selected = context.aggregate(scope, builds);
  assert.deepEqual(JSON.parse(JSON.stringify(selected.releases)), [
    {branch, label: '5.6.3', tests: 4, passed: 1, failed: 2},
    {branch: 'refs/heads/release/5.6.10', label: '5.6.10', tests: 2, passed: 1, failed: 1},
    {branch: 'refs/heads/release/empty', label: 'empty', tests: 0, passed: 0, failed: 0},
  ]);
  assert.equal(selected.totals.builds, 3);
  assert.equal(selected.totals.passed, 1);
  assert.equal(selected.totals.failed, 3);
  assert.equal(selected.table.length, 4);
  assert.equal(selected.testSummary.passed, 1);
  assert.equal(selected.testSummary.failed, 2);
  assert.equal(selected.testSummary.duration, 4000);
  assert.equal(selected.latestRun.buildId, 5);
  assert.equal(selected.daily[2].builds, 0);
  const a = selected.table.find(row => row.pipeline === pipeline.label && row.name === 'A');
  assert.equal(a.lastOutcome, 'Passed');
  assert.equal(a.buildId, 2);
  assert.equal(a.successRate, 50);
  const all = context.aggregate({...scope, release: ''}, builds);
  assert.equal(all.totals.builds, 8);
  assert.ok(all.table.some(row => row.name === 'Main only'));
  assert.equal(JSON.stringify(all.releases), JSON.stringify(selected.releases));
  const missing = context.aggregate({...scope, release: 'refs/heads/release/missing'}, builds);
  assert.equal(missing.totals.builds, 0);
  assert.equal(missing.table.length, 0);
  assert.equal(missing.latestRun, null);
  assert.equal(missing.scope.release, 'refs/heads/release/missing');
  assert.equal(JSON.stringify(missing.releases), JSON.stringify(selected.releases));
});

test('populates repository releases from latest builds without date limits and deduplicates repositories', async () => {
  const calls = [], messages = [];
  const context = vm.createContext({URL, setTimeout, clearTimeout, self: {}, postMessage: message => messages.push(message),
    async fetch(address) {
      const url = new URL(address); calls.push(url);
      const token = url.searchParams.get('continuationToken');
      const items = url.pathname.endsWith('/build/builds')
        ? url.searchParams.get('definitions') === '3' ? [] : [{repository: {id: 'repo-1', type: 'TfsGit'}}]
        : token ? [{name: 'refs/heads/release/5.6.10'}, {name: 'refs/heads/release/5.6.3'}]
          : [{name: 'refs/heads/release/5.6.3'}, {name: 'refs/heads/main'}, {name: 'refs/heads/release/'}];
      return {ok: true, headers: {get: () => !url.pathname.endsWith('/build/builds') && !token ? 'next' : null},
        json: async () => ({value: items})};
    },
  });
  loadWorker(context);
  const pipelines = [1, 2, 3].map(id => ({key: String(id), definitionId: id, projectId: 'project', label: 'Pipeline ' + id}));
  await context.self.onmessage({data: {type: 'releases', id: 8, org: 'https://example.com', scope: {pipelines}}});
  const response = messages.find(message => message.type === 'releases');
  assert.equal(response.id, 8);
  assert.deepEqual(Array.from(response.branches), ['refs/heads/release/5.6.3', 'refs/heads/release/5.6.10']);
  assert.deepEqual(Array.from(response.missing), ['Pipeline 3']);
  const builds = calls.filter(url => url.pathname.endsWith('/build/builds'));
  assert.equal(builds.length, 3);
  for (const url of builds) {
    assert.equal(url.searchParams.get('$top'), '1');
    assert.equal(url.searchParams.get('queryOrder'), 'finishTimeDescending');
    assert.equal(url.searchParams.get('statusFilter'), 'completed');
    assert.equal(url.searchParams.has('minTime'), false);
    assert.equal(url.searchParams.has('maxTime'), false);
  }
  const refs = calls.filter(url => url.pathname.endsWith('/refs'));
  assert.equal(refs.length, 2);
  assert.equal(refs[0].pathname, '/api/project/_apis/git/repositories/repo-1/refs');
  assert.equal(refs[0].searchParams.get('filter'), 'heads/release/');
  assert.equal(refs[1].searchParams.get('continuationToken'), 'next');
});

test('reports repository discovery and permission failures explicitly', async () => {
  const context = vm.createContext({URL, setTimeout, clearTimeout, self: {}, postMessage() {}});
  loadWorker(context);
  const scope = {pipelines: [{projectId: 'project', definitionId: 1, label: 'Pipeline'}]};
  context.request = async () => ({items: [{repository: {id: 'external', type: 'GitHub'}}]});
  await assert.rejects(context.populateReleases('https://example.com', scope),
    error => error.detail.includes('Azure Repos Git'));
  context.request = async () => ({items: [{repository: {id: 'repo', type: 'TfsGit'}}]});
  context.continuation = async () => { throw context.failure(403, 'Read release branches', '/refs', 'Code: Read'); };
  await assert.rejects(context.populateReleases('https://example.com', scope),
    error => error.status === 403 && error.permission === 'Code: Read');
});

test('stores discovered releases for the selected pipelines without replacing the dashboard', async () => {
  const nodes = new Map(), saved = [];
  const context = vm.createContext({document: {getElementById: id => {
    if (!nodes.has(id)) nodes.set(id, {});
    return nodes.get(id);
  }}, saved});
  vm.runInContext(state + `
    preferences.organization = 'https://example.com';
    preferences.selected = ['two', 'one'];
    snapshot = {unchanged: true};
    dirty = true;
    active = {kind: 'releases', id: 8, scope: {organization: preferences.organization,
      pipelines: [{key: 'two'}, {key: 'one'}]}};
    savePreferences = () => saved.push(JSON.stringify(preferences));
    scheduleRefresh = () => {};
    function renderReleasePicker() {}
  `, context);
  const message = {type: 'releases', id: 7, branches: ['refs/heads/release/5.6.3'], missing: []};
  await context.handleWorkerMessage({data: message});
  assert.equal(saved.length, 0);
  await context.handleWorkerMessage({data: {...message, id: 8}});
  const preferences = JSON.parse(saved[0]);
  assert.deepEqual(preferences.releaseCatalog, {organization: 'https://example.com',
    pipelineKeys: ['one', 'two'], branches: ['refs/heads/release/5.6.3']});
  assert.equal(vm.runInContext('snapshot.unchanged && dirty && active === null', context), true);
  assert.equal(nodes.get('populateReleases').disabled, false);
  assert.match(nodes.get('status').textContent, /Found 1 release branch/);
});

test('renders release selection, comparison series, empty data, and legacy snapshot guidance', () => {
  function node(tag) {
    return {tag, children: [], style: {}, append(...children) { this.children.push(...children); },
      replaceChildren() { this.children = []; }, setAttribute(name, value) { this[name] = value; }};
  }
  const nodes = new Map();
  const ui = vm.createContext({
    document: {createElement: node, createElementNS: (_namespace, tag) => node(tag)},
    $: id => {
      if (!nodes.has(id)) nodes.set(id, node('div'));
      return nodes.get(id);
    },
    preferences: {organization: 'https://example.com', selected: [], release: 'refs/heads/release/missing'},
    snapshot: {scope: {organization: 'https://example.com', pipelines: []}, releases: [
      {branch: 'refs/heads/release/5.6.3', label: '5.6.3', tests: 3, passed: 2, failed: 1},
    ]},
  });
  vm.runInContext(fs.readFileSync(path.join(scripts, 'render.js'), 'utf8'), ui);
  ui.renderReleasePicker(); ui.renderReleaseChart();
  assert.deepEqual(nodes.get('release').children.map(option => option.value),
    ['', 'refs/heads/release/5.6.3', 'refs/heads/release/missing']);
  assert.equal(nodes.get('release').value, 'refs/heads/release/missing');
  assert.match(nodes.get('release').children[2].textContent, /not in loaded data/);
  ui.preferences.releaseCatalog = {organization: 'https://example.com', pipelineKeys: [],
    branches: ['refs/heads/release/5.6.3', 'refs/heads/release/unbuilt']};
  ui.renderReleasePicker();
  assert.deepEqual(nodes.get('release').children.map(option => option.value),
    ['', 'refs/heads/release/5.6.3', 'refs/heads/release/unbuilt', 'refs/heads/release/missing']);
  assert.deepEqual(nodes.get('releaseRows').children[0].children.map(td => td.textContent), ['5.6.3', '3', '2', '1']);
  const svg = nodes.get('releaseChart');
  assert.equal(svg.style.display, '');
  assert.deepEqual(svg.children.filter(child => child.tag === 'polyline').map(line => line.stroke),
    ['#737b85', '#087c50', '#b3261e']);
  assert.deepEqual(svg.children.filter(child => child.tag === 'circle').map(circle => circle.children[0].textContent),
    ['5.6.3 · tests: 3', '5.6.3 · passed: 2', '5.6.3 · failed: 1']);
  assert.equal(nodes.get('releaseNote').textContent, '');
  ui.snapshot.releases = [];
  ui.renderReleaseChart();
  assert.equal(svg.style.display, 'none');
  assert.match(nodes.get('releaseNote').textContent, /No release branch builds/);
  assert.equal(nodes.get('releaseRows').children.length, 0);
  delete ui.snapshot.releases;
  ui.renderReleaseChart();
  assert.match(nodes.get('releaseNote').textContent, /Refresh to load release statistics/);
  ui.preferences.organization = 'https://another.example.com'; ui.preferences.release = '';
  ui.renderReleasePicker();
  assert.equal(nodes.get('release').children.length, 1);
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
    '\nrenderReleasePicker = () => {}; renderLatestRun = () => {}; renderChart = () => {}; renderReleaseChart = () => {}; renderTable = () => {};', ui);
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
      removeAttribute(name) { delete this[name]; },
    };
  }
  const nodes = new Map();
  const sortButtons = ['pipeline', 'name', 'avgDuration', 'successRate', 'lastOutcome', 'buildNumber'].map(sort => ({
    dataset: {sort}, parentElement: node('th'),
  }));
  const ui = vm.createContext({
    document: {createElement: node, querySelectorAll: () => sortButtons},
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
  assert.deepEqual(sortButtons.map(button => button.parentElement['aria-sort']),
    [undefined, undefined, undefined, 'descending', undefined, undefined]);
  const rows = nodes.get('testRows').children;
  assert.deepEqual(rows.map(row => row.children[0].textContent), ['1', '2', '3']);
  assert.deepEqual(rows.map(row => row.children[2].children[0].textContent), [longName, 'Never', 'Unknown']);
  assert.equal(rows[0].children[2].title, longName);
  assert.equal(rows[0].children[2].children[0].tag, 'bdi');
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
  ui.preferences.direction = 1; ui.renderTable();
  assert.equal(sortButtons[3].parentElement['aria-sort'], 'ascending');
  assert.deepEqual(nodes.get('testRows').children.map(row => row.children[2].children[0].textContent), ['Never', longName, 'Unknown']);
  ui.preferences.direction = -1;
  ui.preferences.pageSize = '2'; ui.page = 2;
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[0].textContent, '3');
  assert.equal(nodes.get('testRows').children[0].children[2].children[0].textContent, 'Unknown');
  ui.preferences.tableTest = 'never'; ui.page = 1;
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[0].textContent, '1');
  assert.equal(nodes.get('testRows').children[0].children[2].children[0].textContent, 'Never');
  ui.preferences.tableTest = ''; ui.preferences.pageSize = '25'; ui.preferences.sort = 'lastOutcome'; ui.preferences.direction = 1;
  ui.renderTable();
  assert.deepEqual(sortButtons.map(button => button.parentElement['aria-sort']),
    [undefined, undefined, undefined, undefined, 'ascending', undefined]);
  assert.deepEqual(nodes.get('testRows').children.map(row => row.children[2].children[0].textContent), ['Never', 'Unknown', longName]);
  ui.preferences.tableTest = ''; ui.preferences.pageSize = '25'; ui.preferences.sort = 'outcome'; ui.preferences.direction = 1;
  ui.renderTable();
  assert.equal(sortButtons[0].parentElement['aria-sort'], 'ascending');
  assert.equal(sortButtons[4].parentElement['aria-sort'], undefined);
  assert.deepEqual(nodes.get('testRows').children.map(row => row.children[2].children[0].textContent), [longName, 'Never', 'Unknown']);
  ui.preferences.tableTest = 'no match';
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[0].colSpan, 7);
  ui.preferences.tableTest = ''; ui.snapshot.tableVersion = 2;
  ui.renderTable();
  assert.equal(nodes.get('testRows').children[0].children[5].textContent, '—');
  assert.match(nodes.get('testTableNote').textContent, /Refresh to load last-run results/);
  assert.equal(nodes.get('testTableNote').hidden, false);
  ui.snapshot.tableVersion = undefined;
  ui.preferences.sort = 'avgDuration'; ui.preferences.direction = -1;
  ui.renderTable();
  assert.equal(sortButtons[2].parentElement['aria-sort'], 'descending');
  assert.equal(sortButtons[0].parentElement['aria-sort'], undefined);
  assert.equal(nodes.get('testRows').children[0].children[0].colSpan, 7);
  assert.match(nodes.get('testRows').children[0].children[0].textContent, /Refresh to load/);
});


test('shared URLs restore pending and applied selections and automatically discover releases and data', async () => {
  const app = fs.readFileSync(path.join(scripts, 'app.js'), 'utf8').replace(/\ninitialize\(\);\s*$/, '');
  const org = 'https://example.com', keyA = JSON.stringify(['project', '1']), keyB = JSON.stringify(['project', '2']);
  const pipelineA = {key: keyA, projectId: 'project', definitionId: 1, label: 'A'};
  const pipelineB = {key: keyB, projectId: 'project', definitionId: 2, label: 'B'};
  const scope = {organization: org, pipelines: [pipelineA], range: 'custom', start: '2025-01-01', end: '2025-01-03',
    fromUtc: '2024-12-31T23:00:00.000Z', toUtc: '2025-01-03T23:00:00.000Z',
    timezone: 'Europe/Vienna', release: 'refs/heads/release/1'};
  function createUi(address) {
    const nodes = new Map(), messages = [], storage = new Map();
    const node = id => {
      if (!nodes.has(id)) nodes.set(id, {value: '', open: false, checked: false, events: {},
        addEventListener(type, handler) { this.events[type] = handler; }});
      return nodes.get(id);
    };
    const location = new URL(address);
    const context = vm.createContext({
      URL, URLSearchParams, Intl, location, messages, setInterval: () => 1, clearInterval() {},
      document: {getElementById: node, querySelectorAll: () => [], addEventListener() {}},
      history: {replaceState(_state, _title, url) { location.href = url.href; }},
      localStorage: {getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key)},
      fetch: async () => ({ok: true, json: async () => ({organization: org})}),
    });
    vm.runInContext(state + '\n' + app + `
      clearLegacyPatCookies = () => {};
      readSnapshot = () => { throw new Error('URL must not load a local snapshot'); };
      saveSnapshot = async () => {};
      renderPicker = () => {};
      renderReleasePicker = () => { $('release').value = preferences.release; };
      renderSnapshot = () => {};
      renderTable = () => {};
      makeWorker = () => { worker = {postMessage: message => messages.push(message), terminate() {}}; };
    `, context);
    return {context, node, location, messages, storage};
  }
  const sender = createUi('http://localhost:8081/');
  sender.context.scope = scope;
  sender.node('range').value = 'custom'; sender.node('start').value = '2025-02-01'; sender.node('end').value = '2025-02-02';
  sender.node('pickerSearch').value = 'B & test';
  for (const id of ['settings', 'panelSummary', 'panelExecutions', 'dailyValues', 'panelReleases', 'releaseValues', 'panelTests']) sender.node(id).open = true;
  sender.node('panelSummary').open = false; sender.node('releaseValues').open = false;
  vm.runInContext(`authenticatedOrg = '${org}'; urlReady = true; snapshot = {scope};
    preferences = {...preferences, organization: authenticatedOrg, selected: [${JSON.stringify(keyB)}],
      range: 'custom', start: '2025-02-01', end: '2025-02-02', release: 'refs/heads/release/2',
      tablePipeline: 'B', tableTest: 'foo & bar', pageSize: '50', sort: 'successRate', direction: -1, auto: true};
    page = 2; syncUrl();`, sender.context);
  const view = JSON.parse(new URLSearchParams(sender.location.hash.slice(1)).get('view'));
  assert.equal(view.applied.selected[0], keyA);
  assert.equal(view.selection.selected[0], keyB);
  assert.equal(view.page, 2);
  assert.ok(!sender.location.href.includes('PAT'));

  const recipient = createUi(sender.location.href);
  recipient.storage.set('pipeline-dashboard-preferences-v1', JSON.stringify({organization: 'https://other.example.com', selected: ['wrong']}));
  await recipient.context.initialize();
  let request = recipient.messages.find(message => message.type === 'discover');
  assert.ok(request);
  await recipient.context.handleWorkerMessage({data: {type: 'discovered', id: request.id, pipelines: [pipelineA, pipelineB]}});
  request = recipient.messages.find(message => message.type === 'releases');
  assert.deepEqual(Array.from(request.scope.pipelines, pipeline => pipeline.key), [keyB]);
  await recipient.context.handleWorkerMessage({data: {type: 'releases', id: request.id, branches: ['refs/heads/release/2'], missing: []}});
  request = recipient.messages.find(message => message.type === 'load');
  assert.deepEqual(Array.from(request.scope.pipelines, pipeline => pipeline.key), [keyA]);
  assert.equal(request.scope.fromUtc, scope.fromUtc);
  assert.equal(request.scope.timezone, scope.timezone);
  await recipient.context.handleWorkerMessage({data: {type: 'loaded', id: request.id, snapshot: {scope: request.scope}}});
  assert.equal(vm.runInContext('dirty', recipient.context), true);
  assert.equal(recipient.node('panelSummary').open, false);
  assert.equal(recipient.node('releaseValues').open, false);
  assert.equal(recipient.node('settings').open, true);
  assert.equal(recipient.node('pickerSearch').value, 'B & test');
  assert.equal(recipient.node('tableTest').value, 'foo & bar');
  assert.equal(vm.runInContext('page', recipient.context), 2);
  assert.match(recipient.node('status').textContent, /pending selection/);
  recipient.node('tableTest').value = 'changed';
  recipient.node('tableTest').events.input();
  const updated = JSON.parse(new URLSearchParams(recipient.location.hash.slice(1)).get('view'));
  assert.equal(updated.tableTest, 'changed');
  assert.equal(updated.page, 1);
  assert.equal(updated.applied.selected[0], keyA);

  const withoutCodePermission = createUi(sender.location.href);
  await withoutCodePermission.context.initialize();
  request = withoutCodePermission.messages.find(message => message.type === 'discover');
  await withoutCodePermission.context.handleWorkerMessage({data: {type: 'discovered', id: request.id, pipelines: [pipelineA, pipelineB]}});
  request = withoutCodePermission.messages.find(message => message.type === 'releases');
  await withoutCodePermission.context.handleWorkerMessage({data: {type: 'error', id: request.id,
    error: {status: 403, operation: 'Read release branches', permission: 'Code: Read'}}});
  request = withoutCodePermission.messages.find(message => message.type === 'load');
  assert.ok(request, 'data loading continues after release discovery fails');
  await withoutCodePermission.context.handleWorkerMessage({data: {type: 'loaded', id: request.id, snapshot: {scope: request.scope}}});
  assert.equal(withoutCodePermission.node('banner').hidden, false);
  assert.match(withoutCodePermission.node('bannerDetail').textContent, /Code: Read/);
});

test('invalid dashboard links and unavailable pipelines are reported', async () => {
  const nodes = new Map();
  const context = vm.createContext({URL, URLSearchParams, Intl, location: new URL('http://localhost:8081/#view=invalid'),
    document: {getElementById(id) { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); }}});
  vm.runInContext(state, context);
  assert.throws(() => context.readUrlState(), /invalid or unsupported/);
  vm.runInContext(`authenticatedOrg = 'https://example.com'; urlRestore = {selection: {selected: ['missing']}, applied: null};
    active = {kind: 'discover', id: 1}; renderPicker = () => {}; scheduleRefresh = () => {};`, context);
  await context.handleWorkerMessage({data: {type: 'discovered', id: 1, pipelines: []}});
  assert.match(nodes.get('status').textContent, /unavailable or inaccessible/);
});

test('release and daily statistics use the shared scope timezone', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(scripts, 'aggregate.js'), 'utf8'), context);
  const pipeline = {key: 'p', projectId: 'p', label: 'Pipeline'};
  const result = context.aggregate({start: '2025-01-02', end: '2025-01-02', timezone: 'Europe/Vienna', release: ''}, [{
    id: 1, pipeline, finishTime: '2025-01-01T23:30:00Z', sourceBranch: 'refs/heads/release/1', results: [],
  }]);
  assert.equal(result.daily[0].builds, 1);
  assert.equal(result.releases.length, 1);
});
