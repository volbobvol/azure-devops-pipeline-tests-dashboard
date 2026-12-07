'use strict';
importScripts('api.js', 'aggregate.js');
let timer = null;
let dueAt = 0;
async function pause(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) await new Promise(resolve => setTimeout(resolve, Math.min(until - Date.now(), 2147483647)));
}
function schedule(at) {
  clearTimeout(timer);
  dueAt = at || 0;
  if (dueAt) timer = setTimeout(checkDue, Math.min(Math.max(0, dueAt - Date.now()), 2147483647));
}
function checkDue() {
  if (!dueAt) return;
  if (Date.now() >= dueAt) { dueAt = 0; postMessage({type: 'due'}); }
  else schedule(dueAt);
}
async function discover(org) {
  const projects = await continuation(org, '/_apis/projects', {'$top': 100}, 'Discover projects', 'Project and Team: Read');
  const groups = await mapLimited(projects, 4, async project => {
    const path = '/' + encodeURIComponent(project.id) + '/_apis/build/definitions';
    const definitions = await continuation(org, path, {'$top': 100, queryOrder: 'lastModifiedDescending'}, 'Discover pipelines in ' + project.name, 'Build: Read');
    return definitions.map(def => ({projectId: project.id, projectName: project.name, definitionId: def.id, name: def.name, path: def.path || '\\',
      key: JSON.stringify([project.id, String(def.id)]), label: project.name + ' / ' + (def.path && def.path !== '\\' ? def.path + '\\' : '') + def.name}));
  });
  return groups.flat();
}
async function load(org, scope) {
  const projects = new Map();
  for (const pipeline of scope.pipelines) {
    if (!projects.has(pipeline.projectId)) projects.set(pipeline.projectId, []);
    projects.get(pipeline.projectId).push(pipeline);
  }
  const groups = await mapLimited([...projects.values()], 4, async pipelines => {
    const path = '/' + encodeURIComponent(pipelines[0].projectId) + '/_apis/build/builds';
    const list = await continuation(org, path, {definitions: pipelines.map(p => p.definitionId).join(','), statusFilter: 'completed',
      minTime: new Date(Date.parse(scope.fromUtc) - 1).toISOString(), maxTime: scope.toUtc, queryOrder: 'finishTimeDescending', '$top': 100},
      'Read builds in ' + pipelines[0].projectName, 'Build: Read');
    const byId = new Map(pipelines.map(p => [String(p.definitionId), p]));
    return list.filter(b => b.finishTime && new Date(b.finishTime).getTime() >= Date.parse(scope.fromUtc) && new Date(b.finishTime).getTime() < Date.parse(scope.toUtc) && byId.has(String(b.definition?.id)))
      .map(b => ({id: b.id, uri: b.uri, buildNumber: b.buildNumber, finishTime: b.finishTime, result: b.result, pipeline: byId.get(String(b.definition.id))}));
  });
  const seenBuilds = new Set();
  const builds = groups.flat().filter(b => {
    const key = JSON.stringify([b.pipeline.projectId, b.id]);
    if (seenBuilds.has(key)) return false;
    seenBuilds.add(key); return true;
  });
  let completed = 0;
  await mapLimited(builds, 4, async build => {
    const prefix = '/' + encodeURIComponent(build.pipeline.projectId) + '/_apis/test/runs';
    if (!build.uri) throw failure(-1, 'Read test runs for ' + build.pipeline.label, prefix, 'Test Management: Read');
    const runs = await offsetPages(org, prefix, {buildUri: build.uri}, 'Read test runs for ' + build.pipeline.label);
    build.results = [];
    for (const run of runs) {
      const results = await offsetPages(org, prefix + '/' + encodeURIComponent(run.id) + '/results', {}, 'Read test results for ' + build.pipeline.label);
      for (const result of results) build.results.push({runId: run.id, runTime: run.completedDate || run.lastUpdatedDate || run.startedDate || run.createdDate, result});
    }
    postMessage({type: 'progress', text: 'Reading build ' + (++completed) + ' of ' + builds.length});
  });
  return aggregate(scope, builds);
}
self.onmessage = async event => {
  const msg = event.data;
  if (msg.type === 'schedule') { schedule(msg.at); return; }
  if (msg.type === 'checkDue') { checkDue(); return; }
  try {
    if (msg.type === 'discover') postMessage({type: 'discovered', id: msg.id, pipelines: await discover(msg.org)});
    if (msg.type === 'load') postMessage({type: 'loaded', id: msg.id, snapshot: await load(msg.org, msg.scope)});
  } catch (error) {
    postMessage({type: 'error', id: msg.id, error: error && typeof error.status === 'number' ? error : failure(-1, msg.type === 'discover' ? 'Discover projects and pipelines' : 'Refresh dashboard', '', '')});
  }
};
postMessage({type: 'ready'});
