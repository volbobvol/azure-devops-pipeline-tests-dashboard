'use strict';
function failure(status, operation, endpoint, permission) {
  return {status, operation, endpoint, permission};
}
async function request(org, path, params, operation, permission) {
  const url = new URL('/api' + path, self.location.origin);
  const apiVersion = new URL(org).hostname === 'dev.azure.com' ? '7.1' : '5.0';
  for (const [key, value] of Object.entries({...params, 'api-version': apiVersion})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    let response;
    try {
      response = await fetch(url.href, {headers: {'X-Dashboard-Request': '1', 'X-Azure-Organization': org}, credentials: 'same-origin', redirect: 'error', cache: 'no-store'});
    } catch (_) {
      if (attempt < 3) { await pause(500 * 2 ** attempt); continue; }
      throw failure(0, operation, path, permission);
    }
    if (response.ok) {
      let data;
      try { data = await response.json(); } catch (_) { throw failure(-1, operation, path, permission); }
      if (!data || !Array.isArray(data.value)) throw failure(-1, operation, path, permission);
      return {items: data.value, token: response.headers.get('x-ms-continuationtoken')};
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      const retry = response.headers.get('retry-after');
      const seconds = Number(retry);
      const delay = retry ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry) - Date.now()) : 500 * 2 ** attempt;
      await pause(Number.isFinite(delay) ? Math.max(0, delay) : 500 * 2 ** attempt);
      continue;
    }
    let message;
    try {
      const body = await response.json();
      message = typeof body?.message === 'string' ? body.message.trim() : '';
    } catch (_) { message = ''; }
    const detail = message ? message.slice(0, 1000) : 'The server did not return a readable error message.';
    throw {...failure(response.status, operation, path, permission), apiVersion, detail};
  }
}
async function continuation(org, path, params, operation, permission) {
  const items = [], seen = new Set();
  let token;
  do {
    const page = await request(org, path, {...params, continuationToken: token}, operation, permission);
    items.push(...page.items);
    token = page.token;
    if (token && seen.has(token)) throw failure(-1, operation, path, permission);
    if (token) seen.add(token);
  } while (token);
  return items;
}
async function offsetPages(org, path, params, operation) {
  const items = [], top = 1000, seen = new Set();
  let skip = 0;
  for (;;) {
    const page = await request(org, path, {...params, '$skip': skip, '$top': top}, operation, 'Test Management: Read');
    if (!page.items.length) break;
    for (const item of page.items) {
      if (item.id == null || seen.has(String(item.id))) throw failure(-1, operation, path, 'Test Management: Read');
      seen.add(String(item.id));
    }
    items.push(...page.items);
    skip += page.items.length;
  }
  return items;
}
async function mapLimited(items, limit, fn) {
  const output = new Array(items.length);
  let index = 0;
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, async () => {
    for (;;) {
      const current = index++;
      if (current >= items.length) break;
      output[current] = await fn(items[current], current);
    }
  }));
  return output;
}
