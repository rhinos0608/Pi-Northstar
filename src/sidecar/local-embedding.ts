import { homedir } from 'node:os';
import { resolve } from 'node:path';

const REVISION = 'daa72c51243991dfcaf9f9137d2c573d8f7790c0';
export const DEFAULT_EMBEDDING_MODEL_PATH = resolve(homedir(), '.pi/local-embeddings/embeddinggemma-2-q8');
export const EMBEDDING_DIMENSIONS = 768;
export function embeddingIdentity(path = DEFAULT_EMBEDDING_MODEL_PATH): string {
  return `embeddinggemma-2:${REVISION}:q8:768:search-result-v1:${resolve(path)}`;
}

// Keep this shared protocol identical in SmartRead and Atlas. One worker and
// one native ONNX session per model path/revision in each Pi process.
import { Worker } from "node:worker_threads";
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
globalThis.fetch = async () => { throw new Error("Network prohibited in local embedding worker"); };
let loading;
async function load() {
  if (!loading) loading = (async () => {
    const { AutoConfig, AutoModel, AutoTokenizer } = await import(workerData.transformersUrl);
    const config = await AutoConfig.from_pretrained(workerData.path, { local_files_only: true });
    Object.assign(config, { vision_config: null, audio_config: null });
    const tokenizer = await AutoTokenizer.from_pretrained(workerData.path, { local_files_only: true });
    const model = await AutoModel.from_pretrained(workerData.path, {
      config, device: "cpu", dtype: "q8", local_files_only: true,
      session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
    });
    return { model, tokenizer };
  })().catch(error => { loading = undefined; throw error; });
  return loading;
}
parentPort.on("message", async ({ id, texts, maxLength }) => {
  try {
    const { model, tokenizer } = await load();
    const lengths = texts.map(text => tokenizer(text, { padding: false, truncation: true, max_length: maxLength }).input_ids.dims[1]);
    const rows = [];
    // Bound padded tokens, not just documents. Long inputs retain the same
    // truncation limit but cannot inflate all four rows to that length.
    for (let i = 0; i < texts.length;) {
      let end = i, longest = 0;
      while (end < texts.length && end-i < 4) {
        const candidate = Math.max(longest, lengths[end]);
        if (end > i && candidate * (end-i+1) > 2048) break;
        longest = candidate; end++;
      }
      const batch = texts.slice(i, end);
      const tokens = tokenizer(batch, { padding: true, truncation: true, max_length: maxLength });
      const output = await model(tokens);
      const tensor = output.sentence_embedding;
      if (!tensor || tensor.dims.length !== 2 || tensor.dims[0] !== batch.length || tensor.dims[1] !== 768) throw new Error("Invalid EmbeddingGemma 2 shape");
      for (let j=0;j<batch.length;j++) {
        const vector = Float32Array.from(tensor.data.slice(j*768,(j+1)*768));
        const norm = Math.hypot(...vector);
        if (!Number.isFinite(norm) || norm <= 0) throw new Error("Invalid EmbeddingGemma 2 vector");
        for (let k=0;k<vector.length;k++) vector[k] /= norm;
        rows.push(vector);
      }
      i = end;
    }
    parentPort.postMessage({ id, rows }, rows.map(row => row.buffer));
  } catch (error) { parentPort.postMessage({ id, error: String(error?.message ?? error) }); }
});
`;
type WorkerRuntime = { encode(texts: string[], maxLength: number, signal?: AbortSignal): Promise<Float32Array[]> };
// A stalled native load/inference must never wedge the process-global queue or
// hold Pi alive forever. The first request includes lazy model load, so the
// bound is generous; termination on expiry lets the next request respawn.
const REQUEST_TIMEOUT_MS = 120_000;
const SHARED = Symbol.for("pi.local-embeddings.embeddinggemma2.worker.v2");
const QUEUE = Symbol.for("pi.local-embeddings.embeddinggemma2.worker.queue.v2");
const globalCache = globalThis as typeof globalThis & {
  [SHARED]?: Map<string, Promise<WorkerRuntime>>;
  [QUEUE]?: { tail: Promise<unknown> };
};
function getWorker(path: string, revision: string): Promise<WorkerRuntime> {
  const cache = globalCache[SHARED] ??= new Map();
  const key = JSON.stringify([path, "q8", revision]);
  const previous = cache.get(key);
  if (previous) return previous;
  const pending = Promise.resolve().then(() => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true, execArgv: [],
      workerData: { path, transformersUrl: import.meta.resolve("@huggingface/transformers") },
    });
    let current: { id: number; resolve: (rows: Float32Array[]) => void; reject: (error: Error) => void } | undefined;
    let next = 0, dead = false;
    let settle: (() => void) | undefined;
    const fail = (error: Error) => {
      dead = true;
      settle?.();
      if (cache.get(key) === pending) cache.delete(key);
      const request = current; current = undefined; request?.reject(error);
      // Terminate so a stalled worker cannot hold the queue or the process.
      void worker.terminate().catch(() => undefined);
    };
    worker.on("error", fail);
    worker.on("exit", code => fail(new Error("Local embedding worker exited (" + code + ")")));
    worker.on("message", (message: { id: number; rows?: Float32Array[]; error?: string }) => {
      if (!current || message.id !== current.id) return;
      const request = current; current = undefined; worker.unref();
      settle?.();
      if (message.error || !message.rows) request.reject(new Error(message.error ?? "No embedding rows returned"));
      else request.resolve(message.rows);
    });
    // An idle embedding worker must not keep Pi alive.
    worker.unref();
    return {
      encode(texts: string[], maxLength: number, signal?: AbortSignal) {
        if (dead) return Promise.reject(new Error("Local embedding worker is unavailable"));
        if (current) return Promise.reject(new Error("Concurrent request bypassed local embedding queue"));
        return new Promise<Float32Array[]>((resolve, reject) => {
          const id = ++next;
          current = { id, resolve, reject };
          worker.ref();
          const timer = setTimeout(() => fail(new Error("Local embedding request timed out")), REQUEST_TIMEOUT_MS);
          const onAbort = () => fail(new DOMException("Aborted", "AbortError"));
          settle = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); settle = undefined; };
          signal?.addEventListener("abort", onAbort, { once: true });
          try { worker.postMessage({ id, texts, maxLength }); }
          catch (error) { current = undefined; worker.unref(); settle(); fail(error instanceof Error ? error : new Error(String(error))); }
        });
      },
    };
  });
  cache.set(key, pending);
  void pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
  return pending;
}
/** Race a queued task against caller abort so an aborted caller leaves
 * promptly instead of waiting for the shared queue to drain. */
function withAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return task;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export async function encodeLocal(path: string, revision: string, texts: string[], maxLength: number, signal?: AbortSignal): Promise<Float32Array[]> {
  const vectors: Float32Array[] = [];
  for (let i=0; i<texts.length; i+=4) {
    signal?.throwIfAborted();
    const batch = texts.slice(i,i+4);
    const queue = globalCache[QUEUE] ??= { tail: Promise.resolve() };
    const task = queue.tail.catch(() => undefined).then(async () => {
      signal?.throwIfAborted();
      return (await getWorker(path, revision)).encode(batch, maxLength, signal);
    });
    queue.tail = task;
    // Leave promptly when the caller aborts instead of waiting for the shared
    // queue to drain; the queued task still re-checks the signal before
    // dispatch, so an abandoned request never reaches the worker.
    vectors.push(...await withAbort(task, signal));
  }
  signal?.throwIfAborted();
  return vectors;
}

export class LocalEmbeddingClient {
  readonly identity: string;
  constructor(private readonly path = DEFAULT_EMBEDDING_MODEL_PATH, private readonly signal?: AbortSignal) {
    this.identity = embeddingIdentity(path);
  }
  async embed(text: string): Promise<Float32Array> { return (await this.encode([text], true))[0]!; }
  async embedBatch(texts: string[]): Promise<Float32Array[]> { return this.encode(texts, false); }
  private async encode(texts: string[], query: boolean): Promise<Float32Array[]> {
    const formatted = texts.map(text => (query ? 'task: search result | query: ' : 'title: none | text: ') + text.slice(0,8192).replace(/<\|(image|video|audio)\|>/g, '< |$1| >'));
    return encodeLocal(resolve(this.path.replace(/^~(?=\/)/, homedir())), REVISION, formatted, 1024, this.signal);
  }
}
