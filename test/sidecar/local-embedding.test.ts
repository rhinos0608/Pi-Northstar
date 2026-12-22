import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { DEFAULT_EMBEDDING_MODEL_PATH } from '../../src/sidecar/local-embedding.js';
import { acquireSearchEmbeddings } from '../../src/sidecar/embedding-provider.js';
const key = Symbol.for('pi.local-embeddings.embeddinggemma2.worker.v2');
type Cache = { [key]?: Map<string, Promise<unknown>> };
test('local default lazily embeds and ranks using actual sitemap entrypoint', { skip: !existsSync(DEFAULT_EMBEDDING_MODEL_PATH) }, async () => {
  const global = globalThis as typeof globalThis & Cache;
  assert.equal(global[key]?.size ?? 0, 0);
  const client = await acquireSearchEmbeddings({ EMBEDDING_SIDECAR_BASE_URL: 'https://never.example' });
  assert.equal(global[key]?.size ?? 0, 0);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    assert.equal(String(url), 'https://api.tavily.com/map');
    return Response.json({ results: ['https://docs.example.com/recipes/chocolate-cake','https://docs.example.com/api/authentication','https://docs.example.com/install'] });
  };
  try {
    const { runSitemap } = await import('../../src/web/web-sitemap.js');
    const out = await runSitemap('https://docs.example.com/', {
      env: { TAVILY_API_KEY: 'fixture', EMBEDDING_SIDECAR_BASE_URL: 'https://never.example' },
      query: 'authentication for API requests', lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(out.ranking, 'bm25+embedding+rrf');
    assert.equal(out.urls[0], 'https://docs.example.com/api/authentication');
    assert.equal(calls, 1);
    const vec = await client.embed('authentication <|image|> <|video|> <|audio|>');
    assert.equal(vec.length, 768);
    assert.ok(Math.abs(Math.sqrt(vec.reduce((n,x) => n+x*x,0))-1)<1e-5);
    assert.equal(global[key]?.size, 1);
    assert.equal(calls, 1);
    const { sessionFetchProbeDeps } = await import('../../src/index.js');
    const probe = sessionFetchProbeDeps({model: undefined, modelRegistry: {} as never},undefined,{});
    const pv = await probe.probeEmbed!(['authentication docs', 'API authentication?']);
    assert.equal(pv.length,2); assert.ok(pv.every(v=>v.length===768));
    assert.equal(calls,1);
    console.log('ATLAS_LOCAL_REAL_RANK', out.ranking, out.urls[0], 'native vector',vec.length);
  } finally { client.release(); globalThis.fetch=original; }
});

test('explicit external sidecar remains usable and gets raw input', async () => {
  const original = globalThis.fetch; const seen: string[] = [];
  globalThis.fetch = async (url, init) => {
    seen.push(String(url)); assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture');
    if(String(url).endsWith('/v1/health')) return Response.json({status:'ok'});
    assert.equal(JSON.parse(String(init?.body)).input,'query');
    return Response.json({ data: [{ embedding: [1,0] }] });
  };
  try {
    const client=await acquireSearchEmbeddings({PI_SEARCH_EMBEDDING_BACKEND:'sidecar',EMBEDDING_SIDECAR_BASE_URL:'http://127.0.0.1:9876',EMBEDDING_SIDECAR_API_TOKEN:'fixture'});
    try { assert.deepEqual(Array.from(await client.embed('query')),[1,0]); }
    finally { client.release(); }
    assert.deepEqual(seen,['http://127.0.0.1:9876/v1/health','http://127.0.0.1:9876/v1/embeddings']);
  } finally { globalThis.fetch=original; }
});

test('queued local embedding leaves promptly on caller abort', async () => {
  const { encodeLocal } = await import('../../src/sidecar/local-embedding.js');
  const global = globalThis as typeof globalThis & Cache;
  const path = `/tmp/abort-test-${Date.now()}.onnx`;
  const revision = 'abort-test-revision';
  const cacheKey = JSON.stringify([path, 'q8', revision]);
  // Inject a fake worker runtime into the shared cache so getWorker returns
  // it without spawning; encode is gated so the first call holds the queue.
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const fakeRuntime = {
    encode: async () => { await gate; return [new Float32Array(768)]; },
  };
  const cache = global[key] ?? new Map();
  global[key] = cache;
  cache.set(cacheKey, Promise.resolve(fakeRuntime) as never);
  const controller = new AbortController();
  try {
    const first = encodeLocal(path, revision, ['one'], 1024);
    await new Promise((resolve) => setImmediate(resolve)); // let the first task reach the gate
    const second = encodeLocal(path, revision, ['two'], 1024, controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    // The second caller must leave promptly, while the first job is still
    // queued and the gate is closed.
    await assert.rejects(second, (error: unknown) => error instanceof Error && error.name === 'AbortError');
    // Releasing the gate lets the first call finish; the abandoned queued
    // task re-checks the signal before dispatch and never reaches the
    // worker, and later calls still work (the queue chain is intact).
    releaseFirst();
    const firstVectors = await first;
    assert.equal(firstVectors.length, 1);
    const thirdVectors = await encodeLocal(path, revision, ['three'], 1024);
    assert.equal(thirdVectors.length, 1);
  } finally {
    cache.delete(cacheKey);
  }
});
