import { EmbeddingClient } from './embedding-client.js';
import { acquireEmbeddingSidecar } from './shared-sidecar.js';
import { LocalEmbeddingClient } from './local-embedding.js';
export interface SearchEmbeddingProvider {
  embed(text: string): Promise<Float32Array>;
  embedBatch(texts: string[]): Promise<Float32Array[]>;
  release(): void;
}
export async function acquireSearchEmbeddings(env: Record<string, string | undefined>, signal?: AbortSignal): Promise<SearchEmbeddingProvider> {
  const mode = env.PI_SEARCH_EMBEDDING_BACKEND ?? 'local';
  if (mode === 'local') {
    const client = new LocalEmbeddingClient(env.PI_SEARCH_EMBEDDING_LOCAL_PATH, signal);
    return { embed: text => client.embed(text), embedBatch: texts => client.embedBatch(texts), release: () => undefined };
  }
  if (mode !== 'sidecar') throw new Error('PI_SEARCH_EMBEDDING_BACKEND must be local or sidecar');
  const acquired = await acquireEmbeddingSidecar(env);
  try {
    const client = new EmbeddingClient({
      baseUrl: acquired.baseUrl,
      ...(acquired.apiToken !== undefined ? { apiToken: acquired.apiToken } : env.EMBEDDING_SIDECAR_API_TOKEN !== undefined ? { apiToken: env.EMBEDDING_SIDECAR_API_TOKEN } : {}),
      ...(acquired.apiTokenProvider !== undefined ? { apiTokenProvider: acquired.apiTokenProvider } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (acquired.external) await client.health();
    return { embed: text => client.embed(text), embedBatch: texts => client.embedBatch(texts), release: acquired.release };
  } catch (error) {
    acquired.release(); throw error;
  }
}
