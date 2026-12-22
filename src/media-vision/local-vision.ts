// Native in-process VisionPsy2-490M, isolated from Pi's event loop by a
// worker thread. No network, shell, server, or model downloads at inference.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { IMAGE_MAX_BYTES, IMAGE_MAX_MEGAPIXELS, sniffImageMime } from './pipeline-image.js';
export const LOCAL_VISION_MODEL_ID = 'qvac/VisionPsy2-490M';
export const LOCAL_VISION_TIER = 'local-visionpsy2' as const;
export const DEFAULT_LOCAL_VISION_ROOT = resolve(homedir(), '.pi/atlas-local-vision');
type Env = Record<string, string | undefined>;
export const isLocalVisionSelected = (env: Env = process.env): boolean => env.PI_VISION_BACKEND === 'local';
const MODEL = 'VisionPsy2-490M-q4_k_m-imat.gguf', PROJ = 'mmproj-VisionPsy2-490M-q8.gguf';
const TIMEOUT_MS = 90_000, IDLE_MS = 90_000, MAX_PENDING = 24;
export function resolveLocalVisionRoot(env: Env = process.env): string {
  const p = env.PI_VISION_LOCAL_ROOT?.trim();
  return p ? resolve(p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p) : DEFAULT_LOCAL_VISION_ROOT;
}
const runtime = String.raw`
const {parentPort,workerData}=require('node:worker_threads');
const {join}=require('node:path');
globalThis.fetch=async()=>{throw new Error('Network prohibited in local vision worker')};
const addon=require(join(workerData.root,'atlas-vision.node'));
const sharp=require(workerData.sharpPath);
let engine;
parentPort.on('message',async(msg)=>{
 if(msg.close){if(engine)addon.close(engine);engine=undefined;parentPort.close();return;}
 try{
  const raw=Buffer.from(msg.bytes);
  // Normalize only admitted, sniff-verified image buffers: no file/URL input,
  // no animation, no SVG, no EXIF; bound decompression before native inference.
  const jpeg=await sharp(raw,{limitInputPixels:workerData.maxPixels,pages:1,animated:false,failOn:'error'})
    .rotate().resize({width:896,height:896,fit:'inside',withoutEnlargement:true})
    .flatten({background:'#ffffff'}).jpeg({quality:90}).toBuffer();
  if(!engine)engine=addon.load(join(workerData.root,'models',workerData.model),join(workerData.root,'models',workerData.proj));
  const text=addon.describe(engine,jpeg,msg.prompt,192).trim();
  if(!text)throw new Error('Empty local vision description');
  parentPort.postMessage({id:msg.id,text});
 }catch(e){parentPort.postMessage({id:msg.id,error:String(e?.message??e).slice(0,160)});}
});
`;
interface Resident { root: string; worker: Worker; idle?: NodeJS.Timeout; }
let resident: Resident | undefined, queue: Promise<unknown> = Promise.resolve(), next = 0, pending = 0;
function stop(r: Resident, graceful: boolean): void {
  if (r.idle) clearTimeout(r.idle);
  if (resident === r) resident = undefined;
  if (graceful) {
    try { r.worker.postMessage({ close: true }); return; } catch { /* fall through */ }
  }
  void r.worker.terminate().catch(() => undefined);
}
export function closeLocalVision(): void { if (resident) stop(resident, true); }
function acquire(root: string): Resident {
  if (resident?.root === root) {
    if (resident.idle) clearTimeout(resident.idle);
    return resident;
  }
  if (resident) stop(resident, true);
  for (const p of [resolve(root, 'atlas-vision.node'), resolve(root, 'models', MODEL), resolve(root, 'models', PROJ)]) {
    if (!existsSync(p)) throw new Error('Local VisionPsy2 artifacts unavailable');
  }
  const require = createRequire(import.meta.url);
  let sharpPath: string;
  try { sharpPath = require.resolve('sharp'); }
  catch { sharpPath = createRequire(require.resolve('@huggingface/transformers')).resolve('sharp'); }
  const worker = new Worker(runtime, { eval: true, execArgv: [], env: { HOME: homedir() },
    workerData: { root, sharpPath, model: MODEL, proj: PROJ, maxPixels: IMAGE_MAX_MEGAPIXELS * 1_000_000 } });
  const r: Resident = { root, worker };
  worker.on('error', () => { if (resident === r) resident = undefined; });
  worker.on('exit', () => { if (r.idle) clearTimeout(r.idle); if (resident === r) resident = undefined; });
  worker.unref(); resident = r; return r;
}
function run(root: string, bytes: Uint8Array, prompt: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const r = acquire(root), w = r.worker, id = ++next;
  return new Promise((done, reject) => {
    const cleanup = () => {
      clearTimeout(timeout); signal?.removeEventListener('abort', abort);
      w.off('message', onMessage); w.off('error', onError); w.off('exit', onExit); w.unref();
    };
    const fail = (error: Error, terminate = false) => { cleanup(); if (terminate) stop(r, false); reject(error); };
    const abort = () => fail(new DOMException('Aborted','AbortError'), true);
    const onError = (error: Error) => fail(error, true);
    const onExit = (code: number) => fail(new Error('Local vision worker exited ('+code+')'));
    const timeout = setTimeout(() => fail(new Error('Local vision inference timed out'), true), TIMEOUT_MS);
    const onMessage = (msg: {id: number; text?: string; error?: string}) => {
      if (msg.id !== id) return;
      cleanup();
      if (resident === r) { r.idle = setTimeout(() => stop(r,true),IDLE_MS);r.idle.unref(); }
      if (typeof msg.text === 'string' && msg.text.trim()) done(msg.text.trim());
      else reject(new Error(msg.error ?? 'Empty local vision result'));
    };
    signal?.addEventListener('abort',abort,{once:true});
    w.on('message',onMessage);w.once('error',onError);w.once('exit',onExit);
    if(signal?.aborted){abort();return;}
    w.ref();
    try { w.postMessage({id, bytes: Uint8Array.from(bytes), prompt}); }
    catch (e) { fail(e instanceof Error ? e : new Error(String(e)),true); }
  });
}
/** Only internal fixed prompts and sniff-verified image bytes enter the model. */
/** Race a queued job against caller abort so an aborted caller leaves
 * promptly instead of waiting for the shared queue to drain. The queued job
 * itself still re-checks the signal before dispatch. */
function withAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return task;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export async function describeLocalVision(bytes: Uint8Array, mime: string, prompt: string,
    env: Env = process.env, signal?: AbortSignal): Promise<string> {
  if (!isLocalVisionSelected(env)) throw new Error('Local vision not selected');
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength>IMAGE_MAX_BYTES ||
      sniffImageMime(bytes)!==mime) throw new Error('Image admission failed');
  if (pending>=MAX_PENDING) throw new Error('Local vision queue full');
  signal?.throwIfAborted();pending++;
  const job = queue.catch(()=>undefined).then(()=>run(resolveLocalVisionRoot(env),bytes,prompt,signal));
  queue = job;
  // The queue reservation is released when the job settles, not when the
  // caller leaves early: an aborted caller must not free the slot while the
  // queued job still consumes worker resources.
  job.then(() => { pending--; }, () => { pending--; });
  const text = await withAbort(job, signal);
  signal?.throwIfAborted();
  return text;
}
