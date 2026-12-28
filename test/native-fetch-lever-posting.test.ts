import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agenticBrowse, dispatchFetch } from '../src/native-fetch.js';
import { callNativeTool as callRegisteredTool } from '../src/native-tools.js';
import { parseLeverPostingUrl } from '../src/web/access/lever-posting-url.js';
import { semanticCrawl } from '../src/web/web.js';

// Exercise the fetch.read executor directly: the command wrapper does not expose the HTTP fixture seam.
const callNativeTool = (_name: string, args: Record<string, unknown>, options: Parameters<typeof dispatchFetch>[1]) => dispatchFetch(args, options);

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const hosted = `https://jobs.lever.co/fictional-board/${id}`;
const api = `https://api.lever.co/v0/postings/fictional-board/${id}?mode=json`;

test('Lever URL parsing normalizes explicit HTTPS default port and canonicalizes posting identity', () => {
  assert.deepEqual(parseLeverPostingUrl(`https://JOBS.LEVER.CO:443/fictional-board/${id.toUpperCase()}?utm_source=test&ref=directory`), {
    url: hosted,
    apiUrl: api,
    site: 'fictional-board',
    id,
  });
});
const lookup = async () => [{ address: '93.184.216.34', family: 4 as const }];
const fixture = {
  id, hostedUrl: hosted, text: 'Fictional Systems Engineer',
  categories: { location: 'Remote (Example)', commitment: 'Contract', team: 'Tools', department: 'Engineering' },
  workplaceType: 'hybrid', descriptionPlain: 'DO_NOT_RETURN_DESCRIPTION', applyUrl: `${hosted}/apply`,
};

function fetchWith(response: Response, visits: string[]) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    visits.push(String(input));
    assert.equal(String(input), api);
    assert.equal(init?.redirect, 'manual');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.method, 'GET');
    return response;
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const opts = (fetchImpl: typeof fetch) => ({ env: {}, lookup, rawFetchImpl: fetchImpl });

for (const url of [hosted, `${hosted}?utm_source=newsletter&ref=homepage`, `${hosted}?lever-source=LinkedIn`]) {
  test(`fetch.read observes exact fictional Lever posting (${url === hosted ? 'canonical' : 'tracking'})`, async () => {
    const visits: string[] = [];
    const result = await callNativeTool('fetch', { url }, opts(fetchWith(json(fixture), visits) as typeof fetch));
    assert.deepEqual(visits, [api]);
    const details = result.details as Record<string, unknown>;
    assert.equal(details.state, 'observed');
    assert.equal(details.id, id);
    assert.equal(details.site, 'fictional-board');
    assert.equal(details.location, 'Remote (Example)');
    assert.equal(details.commitment, 'Contract');
    assert.equal(details.workplaceType, 'hybrid');
    assert.match(String(details.observedAt), /^\d{4}-\d\d-\d\dT/);
    assert.ok(!JSON.stringify(result).includes('DO_NOT_RETURN_DESCRIPTION'));
    assert.ok(!JSON.stringify(result).includes('/apply'));
    assert.equal((details.northstar as { sources: Array<{ backend: string }> }).sources[0]?.backend, 'lever-postings-api');
  });
}

test('fetch.read EU-hosted fictional posting uses only documented EU API host', async () => {
  const euUrl = hosted.replace('jobs.lever.co', 'jobs.eu.lever.co');
  const euApi = api.replace('api.lever.co', 'api.eu.lever.co');
  const visits: string[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    visits.push(String(url));
    assert.equal(init?.redirect, 'manual');
    return json({ ...fixture, hostedUrl: euUrl });
  };
  const result = await callNativeTool('fetch', { url: euUrl }, opts(fetchImpl as typeof fetch));
  assert.deepEqual(visits, [euApi]);
  assert.equal((result.details as { state: string }).state, 'observed');
});

test('fetch.read preserves generic public Lever board index/root reads', async () => {
  for (const url of ['https://jobs.lever.co/', 'https://jobs.lever.co/fictional-board', 'https://jobs.lever.co/fictional-board/?location=Remote', 'https://jobs.lever.co/fictional-board?team=Tools&department=Engineering&commitment=Contract']) {
    const visits: string[] = [];
    const result = await callNativeTool('fetch', { url }, {
      env: {}, rawFetchImpl: fetchWith(json(fixture), visits) as typeof fetch,
      fetchPageText: async () => '<html><title>Example board</title><body>Generic board index</body></html>',
    });
    assert.match(JSON.stringify(result), /Generic board index/);
    assert.deepEqual(visits, []);
  }
});

test('fetch.read distinguishes missing posting from upstream failure', async () => {
  const visits: string[] = [];
  const missing = await callNativeTool('fetch', { url: hosted }, opts(fetchWith(new Response('', { status: 404 }), visits) as typeof fetch));
  assert.equal((missing.details as { state: string }).state, 'unavailable');
  const gone = await callNativeTool('fetch', { url: hosted }, opts(fetchWith(new Response('', { status: 410 }), visits) as typeof fetch));
  assert.equal((gone.details as { state: string }).state, 'unavailable');
  assert.deepEqual(visits, [api, api]);
  await assert.rejects(() => callNativeTool('fetch', { url: hosted }, opts(fetchWith(new Response('', { status: 503 }), visits) as typeof fetch)), /Lever posting upstream failure/);
});

test('fetch.read rejects malformed, apply, credentialed and query-authority Lever URLs before dispatch', async () => {
  const visits: string[] = [];
  let genericFallbackCalls = 0;
  const options = {
    ...opts(fetchWith(json(fixture), visits) as typeof fetch),
    fetchPageText: async () => { genericFallbackCalls += 1; throw new Error('generic fallback must not run'); },
  };
  for (const url of [`${hosted}/apply`, `${hosted}?key=private`, `https://user:pass@jobs.lever.co/fictional-board/${id}`, `http://jobs.lever.co/fictional-board/${id}`, `https://jobs.lever.co/fictional-board/not-a-uuid`, `${hosted}#apply`, hosted.replace('jobs.lever.co', 'jobs.lever.co.')]) {
    await assert.rejects(() => callNativeTool('fetch', { url }, options), (error: Error & { code?: string }) => {
      assert.match(error.message, /Unsupported Lever posting URL/);
      assert.equal(error.code, 'invalid_input');
      return true;
    });
  }
  for (const args of [
    { url: hosted, mode: 'raw' }, { url: hosted, query: 'engineering' }, { url: hosted, searchQuery: 'engineering' },
    { url: hosted, prompt: 'role?' }, { url: hosted, siteMap: false }, { url: hosted, topK: 1 },
    { url: hosted, maxChars: 100 }, { url: hosted, maxPages: 1 }, { url: hosted, followLinks: false },
    { urls: [hosted], mode: 'answer', prompt: 'role?' }, { urls: ['https://example.org', hosted] },
  ]) {
    await assert.rejects(() => callNativeTool('fetch', args, options), /Lever posting supports only queryless readable fetch/);
  }
  await assert.rejects(() => agenticBrowse({ url: hosted, maxChars: 20 }, options), /Lever posting supports only queryless readable fetch/);
  await assert.rejects(() => callNativeTool('fetch', { url: 'https://jobs.lever.co/fictional-board?key=private' }, options), (error: Error & { code?: string }) => error.code === 'invalid_input');
  assert.deepEqual(visits, []);
  assert.equal(genericFallbackCalls, 0);
});

test('fetch.read rejects empty titles and oversized or malformed API bodies without exposing raw content', async () => {
  for (const response of [json({ ...fixture, text: '  ' }), json({ ...fixture, text: '' }), new Response('SECRET_BODY', { headers: { 'content-type': 'application/json', 'content-length': '1000001' } }), new Response('SECRET_BODY', { headers: { 'content-type': 'application/json' } }), new Response('x'.repeat(1_000_001), { headers: { 'content-type': 'application/json' } })]) {
    const visits: string[] = [];
    await assert.rejects(() => callNativeTool('fetch', { url: hosted }, opts(fetchWith(response, visits) as typeof fetch)), (error: Error) => {
      assert.ok(!error.message.includes('SECRET_BODY'));
      return true;
    });
    assert.deepEqual(visits, [api]);
  }
});

test('fetch.read rejects mismatched identity, redirect and invalid JSON without page fallback', async () => {
  const visits: string[] = [];
  for (const response of [json({ ...fixture, id: 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee' }), json({ ...fixture, hostedUrl: `${hosted}/apply` }), new Response('', { status: 302, headers: { location: `${hosted}/apply` } }), new Response('not-json', { headers: { 'content-type': 'application/json' } })]) {
    await assert.rejects(() => callNativeTool('fetch', { url: hosted }, opts(fetchWith(response, visits) as typeof fetch)));
  }
  assert.equal(visits.length, 4);
  assert.ok(visits.every((url) => url === api));
});

test('registered ranked fetch.read preserves terminal Lever rejection with one HTTP visit', async () => {
  const originalFetch = globalThis.fetch;
  const visits: string[] = [];
  globalThis.fetch = async (input: string | URL | Request) => {
    visits.push(String(input));
    return new Response('', { status: 302, headers: { location: hosted } });
  };
  try {
    await assert.rejects(
      () => callRegisteredTool('fetch', { url: 'https://example.org/page', query: 'engineering' }, {
        env: { PI_SEARCH_EMBEDDING_ENABLED: '0' }, lookup,
      }),
      (error: Error & { code?: string }) => error.code === 'invalid_input',
    );
    assert.deepEqual(visits, ['https://example.org/page']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('BFS crawl loop preserves terminal Lever rejection after one HTTP visit', async () => {
  const originalFetch = globalThis.fetch;
  const visits: string[] = [];
  globalThis.fetch = async (input: string | URL | Request) => {
    visits.push(String(input));
    return new Response('', { status: 302, headers: { location: hosted } });
  };
  try {
    await assert.rejects(
      () => semanticCrawl({ source: { type: 'url', url: 'https://example.org/page' }, query: 'engineering', followLinks: true }, {
        env: { PI_SEARCH_EMBEDDING_ENABLED: '0', PI_SEARCH_SCRAPLING_ENABLED: '0' }, lookup,
      }),
      (error: Error & { code?: string }) => error.code === 'invalid_input',
    );
    assert.deepEqual(visits, ['https://example.org/page']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('registered fetch.read handler preserves named API provenance with fictional fixture', async () => {
  const originalFetch = globalThis.fetch;
  const visits: string[] = [];
  globalThis.fetch = fetchWith(json(fixture), visits) as typeof fetch;
  try {
    const result = await callRegisteredTool('fetch', { url: hosted }, { env: {}, lookup });
    assert.deepEqual(visits, [api]);
    const command = (result.details as { northstarCommand: { outcome: string; data: { site: string; id: string; state: string } } }).northstarCommand;
    assert.equal(command.outcome, 'success');
    assert.equal(command.data.site, 'fictional-board');
    assert.equal(command.data.id, id);
    assert.equal(command.data.state, 'observed');
    await assert.rejects(() => callRegisteredTool('fetch', { url: hosted, maxChars: 20 }, { env: {}, lookup }), /Lever posting supports only queryless readable fetch/);
    assert.deepEqual(visits, [api]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('registered fetch.read refuses named Lever posting and apply redirect targets before the second raw request', async () => {
  for (const destination of [hosted, `${hosted}/apply`]) {
    const originalFetch = globalThis.fetch;
    const visits: string[] = [];
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      visits.push(String(input));
      assert.equal(init?.redirect, 'manual');
      if (visits.length === 1) {
        return new Response('', { status: 302, headers: { location: destination } });
      }
      return new Response('<html><body>should not be fetched</body></html>', { headers: { 'content-type': 'text/html' } });
    };
    try {
      await assert.rejects(
        () => callRegisteredTool('fetch', { url: 'https://jobs.lever.co/fictional-board', mode: 'raw' }, { env: {}, lookup }),
        (error: Error & { code?: string }) => error.code === 'invalid_input',
      );
      assert.deepEqual(visits, ['https://jobs.lever.co/fictional-board']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test('generic fetch.read refuses a redirect to a named Lever posting before the second request', async () => {
  const originalFetch = globalThis.fetch;
  const visits: string[] = [];
  globalThis.fetch = async (input: string | URL | Request) => {
    visits.push(String(input));
    return new Response('', { status: 302, headers: { location: hosted } });
  };
  try {
    await assert.rejects(
      () => callRegisteredTool('fetch', { url: 'https://example.org/redirect' }, { env: {}, lookup }),
      (error: Error & { code?: string }) => error.code === 'invalid_input',
    );
    assert.deepEqual(visits, ['https://example.org/redirect']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('registered fetch.read blocks named Lever redirect in disabled Scrapling fallback before second request', async () => {
  const originalFetch = globalThis.fetch;
  const visits: string[] = [];
  globalThis.fetch = async (input: string | URL | Request) => {
    visits.push(String(input));
    return new Response('', { status: 302, headers: { location: hosted } });
  };
  try {
    await assert.rejects(
      () => callRegisteredTool('fetch', { url: 'https://example.org/redirect' }, {
        env: { PI_SEARCH_SCRAPLING_ENABLED: '0' }, lookup,
      }),
      (error: Error & { code?: string }) => error.code === 'invalid_input',
    );
    assert.deepEqual(visits, ['https://example.org/redirect']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetch.read blocks DNS-private API destination before transport; non-Lever URL stays generic', async () => {
  const visits: string[] = [];
  const privateOptions = { env: {}, lookup: async () => [{ address: '127.0.0.1', family: 4 as const }], rawFetchImpl: fetchWith(json(fixture), visits) as typeof fetch };
  await assert.rejects(() => callNativeTool('fetch', { url: hosted }, privateOptions));
  assert.deepEqual(visits, []);
  const ordinary = await callNativeTool('fetch', { url: 'https://example.org/article' }, { env: {}, fetchPageText: async () => '<html><title>Ordinary</title><body>Generic page</body></html>' });
  assert.match(JSON.stringify(ordinary), /Generic page/);
  const spoof = await callNativeTool('fetch', { url: `https://jobs.lever.co.evil.example/fictional-board/${id}` }, { env: {}, fetchPageText: async () => '<html><body>Unrelated host</body></html>' });
  assert.match(JSON.stringify(spoof), /Unrelated host/);
});

test('fetch.read removes inline data URI from bounded posting fields', async () => {
  const title = 'Fictional position data:text/html;base64,PHNjcmlwdD4=';
  const result = await callNativeTool('fetch', { url: hosted }, opts(fetchWith(json({ ...fixture, text: title }), []) as typeof fetch));
  assert.ok(!JSON.stringify(result).includes('PHNjcmlwdD4='));
});
