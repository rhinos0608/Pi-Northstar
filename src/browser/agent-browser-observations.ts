import type { ImageContent } from '@earendil-works/pi-ai';
import type { BackendCallResult } from '../backend.js';
import { jsonTextResult, textResult } from '../core/tool-output.js';
import { runCommand, runScreenshot, type AgentBrowserProcessOptions } from './agent-browser-process.js';

type SanitizeError = (message: string) => string;

/** Observation execution uses already-admitted session options; no resource ownership. */
export type BrowserObservation = (
  options: AgentBrowserProcessOptions,
  sanitizeErrorMessage: SanitizeError,
  assertOpen: () => void,
) => Promise<BackendCallResult>;

function renderText(value: unknown, raw: unknown): BackendCallResult {
  return textResult(typeof value === 'string' ? value : JSON.stringify(value ?? ''), { raw });
}

async function readEvaluatedText(expression: string, merged: AgentBrowserProcessOptions, sanitize: SanitizeError, errorMessage: string): Promise<BackendCallResult> {
  const result = await runCommand(['eval', expression], merged);
  if (!result.success) return jsonTextResult({ ok: false, error: sanitize(result.error ?? errorMessage) });
  // Eval results are wrapped in the --json envelope under result.
  const data = result.data as { result?: unknown } | undefined;
  return renderText(data?.result ?? result.data, result.data);
}

export async function readPageText(merged: AgentBrowserProcessOptions, sanitize: SanitizeError, assertOpen: () => void): Promise<BackendCallResult> {
  const result = await runCommand(['read', '--json'], merged);
  if (!result.success) {
    assertOpen();
    return readEvaluatedText('document.body.innerText', merged, sanitize, 'Page text read failed');
  }
  const data = result.data as { content?: string; text?: string } | undefined;
  // read --json returns page text under content; tolerate legacy text.
  return renderText(data?.content ?? data?.text ?? result.data, result.data);
}

export function readPageHtml(merged: AgentBrowserProcessOptions, sanitize: SanitizeError): Promise<BackendCallResult> {
  return readEvaluatedText('document.documentElement.outerHTML', merged, sanitize, 'HTML read failed');
}

export async function readScreenshot(merged: AgentBrowserProcessOptions, sanitizeErrorMessage: SanitizeError): Promise<BackendCallResult> {
  const shotResult = await runScreenshot(merged);
  if ('error' in shotResult) {
    return jsonTextResult({ error: sanitizeErrorMessage(shotResult.error) });
  }

  const image: ImageContent = {
    type: 'image',
    mimeType: shotResult.mediaType,
    data: shotResult.data,
  };

  return {
    content: [image],
    details: {
      mediaType: shotResult.mediaType,
      width: shotResult.width,
      height: shotResult.height,
      byteLength: shotResult.byteLength,
    },
  };
}

export async function readTabs(merged: AgentBrowserProcessOptions, sanitizeErrorMessage: SanitizeError): Promise<BackendCallResult> {
  const result = await runCommand(['tab', 'list', '--json'], merged);
  if (!result.success) {
    return jsonTextResult({ error: sanitizeErrorMessage(result.error || 'Failed to get tabs') });
  }
  const data = result.data as { tabs?: unknown[] } | undefined;
  const tabs = Array.isArray(data?.tabs) ? data.tabs : (Array.isArray(result.data) ? result.data : []);
  return jsonTextResult(tabs);
}

async function readPageMetadata(field: 'url' | 'title', merged: AgentBrowserProcessOptions, sanitize: SanitizeError): Promise<BackendCallResult> {
  const result = await runCommand(['get', field], merged);
  if (!result.success) return jsonTextResult({ ok: false, error: sanitize(result.error ?? 'Command failed') });
  const data = result.data as Partial<Record<typeof field, string>> | undefined;
  return renderText(data?.[field] ?? result.data, result.data);
}

export function readCurrentUrl(merged: AgentBrowserProcessOptions, sanitize: SanitizeError): Promise<BackendCallResult> {
  return readPageMetadata('url', merged, sanitize);
}

export function readCurrentTitle(merged: AgentBrowserProcessOptions, sanitize: SanitizeError): Promise<BackendCallResult> {
  return readPageMetadata('title', merged, sanitize);
}
