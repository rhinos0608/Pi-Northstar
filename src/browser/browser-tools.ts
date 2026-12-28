import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendCallResult } from '../backend.js'
import { isBrowserAutomationDisabled } from './cdp.js'

import { textResult as guardedTextResult } from '../core/tool-output.js'
import { AgentBrowserAdapter } from './agent-browser.js'
import { agentBrowserExecutableConfigured, resolveAgentBrowserExecutable, verifyVersion, type AgentBrowserResolveSeams } from './agent-browser-process.js'
import { parseLoopbackDebugTarget, type LoopbackDebugPolicy } from './loopback-debug-policy.js'
import { LoopbackProxy } from './loopback-proxy.js'
import { ChromeProfileAdapter, type ChromeProfileBridgeTransport } from '../chrome/chrome-profile-adapter.js'
import { ChromeProfileAuth, type ChromeRevokeReason } from '../chrome/chrome-profile-auth.js'
import { ChromeBridgeClient } from '../chrome/chrome-profile-bridge.js'
import type { DnsLookup } from '../network-policy.js'

export type BrowserAction = 'status' | 'tabs' | 'navigate' | 'evaluate' | 'text' | 'html' | 'screenshot' | 'click' | 'type' | 'scroll' | 'close' | 'cookies' | 'set_cookies'

// ── Node package entry preference ──
//
// Single-spawner direction: npm-provided JS entries should run through
// process.execPath (node) instead of bouncing through npm .cmd shims.
// spawnAgentBrowser (src/agent-browser-process.ts) is sibling-owned —
// read-only use here, no edits — so full [node, entry, ...args] argv
// routing waits on that owner. What this call site can do now: prefer the
// package JS entry path over the .bin shim when resolving (on POSIX the
// entry's `#!/usr/bin/env node` shebang already routes via node, no shim).

/** Absolute path of a package JS entry when present, else undefined. */
export function nodePackageEntryPath(
  packageDir: string,
  binJsRelativePath: string,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const entry = join(packageDir, binJsRelativePath)
  return exists(entry) ? entry : undefined
}

/**
 * Prefer the package JS entry run through node: returns
 * [process.execPath, entryJs, ...args] when the entry exists, else falls
 * back to [shimPath, ...args] (shimPath defaults to the unresolved entry).
 */
export function resolveNodePackageEntry(
  packageDir: string,
  binJsRelativePath: string,
  args: readonly string[] = [],
  options: { shimPath?: string; exists?: (path: string) => boolean } = {},
): string[] {
  const exists = options.exists ?? existsSync
  const entry = nodePackageEntryPath(packageDir, binJsRelativePath, exists)
  if (entry !== undefined) return [process.execPath, entry, ...args]
  return [options.shimPath ?? join(packageDir, binJsRelativePath), ...args]
}

const AGENT_BROWSER_PACKAGE_DIR = 'agent-browser'
const AGENT_BROWSER_BIN_JS = join('bin', 'agent-browser.js')

/**
 * Resolve the agent-browser executable preferring the package JS entry
 * (node shebang, no .bin shim bounce) with fallback to the canonical
 * resolver. Explicit operator paths always win, unchanged.
 */
async function resolvePreferredAgentBrowserExecutable(
  explicitPath?: string,
  seams: AgentBrowserResolveSeams = {},
): Promise<string> {
  if (explicitPath) return resolveAgentBrowserExecutable(explicitPath, seams)
  const cwd = seams.cwd ?? process.cwd()
  const exists = seams.exists ?? existsSync
  const entry = nodePackageEntryPath(join(cwd, 'node_modules', AGENT_BROWSER_PACKAGE_DIR), AGENT_BROWSER_BIN_JS, exists)
  if (entry !== undefined) {
    try {
      await verifyVersion(entry)
      return entry
    } catch {
      // Version mismatch or unrunnable entry — fall through to default resolution.
    }
  }
  return resolveAgentBrowserExecutable(undefined, seams)
}

export function browserToolConfigured(env: Record<string, string | undefined> = process.env): boolean {
  if (isBrowserAutomationDisabled(env)) return false
  return agentBrowserExecutableConfigured(env.BROWSER_EXECUTABLE_PATH, env)
}

// ── Persistent adapter ──

let _adapter: AgentBrowserAdapter | null = null
let _adapterInit: Promise<AgentBrowserAdapter> | null = null
let _adapterGeneration = 0
let _loopbackPolicy: LoopbackDebugPolicy | null = null
let _loopbackProxy: LoopbackProxy | null = null

// Guards fresh loopback entry to prevent concurrent transitions
let _transitionBusy = false

/** Test-only route seam; production uses the real proxy, resolver and adapter. */
export interface BrowserRouteTestSeams {
  createProxy?: (policy: LoopbackDebugPolicy) => LoopbackProxy
  resolveExecutable?: (explicitPath?: string) => Promise<string>
  createAdapter?: (options: ConstructorParameters<typeof AgentBrowserAdapter>[0]) => AgentBrowserAdapter
}
let _routeSeams: BrowserRouteTestSeams = {}
export function setBrowserRouteSeamsForTest(seams: BrowserRouteTestSeams = {}): void {
  _routeSeams = seams
}

async function getAdapter(env?: Record<string, string | undefined>): Promise<AgentBrowserAdapter | BackendCallResult> {
  if (_loopbackPolicy) {
    // Loopback mode active — never create a normal adapter that could overwrite the confined one
    if (_adapter) return _adapter
    return textResult({ error: 'Loopback mode active but no adapter available. Wait for loopback transition to complete.', failureCategory: 'domain-blocked' })
  }
  if (_adapter) return _adapter
  if (_adapterInit) return _adapterInit
  const generation = _adapterGeneration
  _adapterInit = (async () => {
    try {
      const executablePath = await resolvePreferredAgentBrowserExecutable(env?.BROWSER_EXECUTABLE_PATH)
      if (generation !== _adapterGeneration) throw new Error('Browser session closed during initialization')
      _adapter = new AgentBrowserAdapter({ env, executablePath })
      return _adapter
    } finally {
      if (generation === _adapterGeneration) _adapterInit = null
    }
  })()
  return _adapterInit
}

async function disposeCurrentAdapter(): Promise<void> {
  _adapterGeneration++
  _adapterInit = null
  _loopbackPolicy = null
  const adapter = _adapter
  const proxy = _loopbackProxy
  _adapter = null
  _loopbackProxy = null
  try {
    if (adapter) await adapter.close()
  } finally {
    if (proxy) await proxy.close()
  }
}

export async function closeBrowserSession(): Promise<void> {
  await disposeCurrentAdapter()
  if (_chrome !== null) {
    const chrome = _chrome
    _chrome = null
    await chrome.adapter.shutdown()
  }
}

// ── User-Chromium runtime (bridge-backed, isolated fallback) ──

export interface UserChromeController {
  auth: ChromeProfileAuth
  adapter: ChromeProfileAdapter
}

export interface UserChromeControllerDeps {
  auth?: ChromeProfileAuth | undefined
  bridge?: ChromeProfileBridgeTransport | undefined
  targetInstanceId?: string | undefined
  bridgeToken?: string | (() => string | undefined) | undefined
  now?: (() => number) | undefined
  randomId?: (() => string) | undefined
  dnsLookup?: DnsLookup | undefined
  automationEnabled?: boolean | undefined
}

/** Instantiate-compatible controller: same adapter/auth/bridge shapes as slash registration. */
export function createUserChromeController(deps?: UserChromeControllerDeps): UserChromeController {
  const auth =
    deps?.auth ??
    new ChromeProfileAuth({
      ...(deps?.now ? { now: deps.now } : {}),
      ...(deps?.randomId ? { randomId: deps.randomId } : {}),
      automationEnabled: deps?.automationEnabled ?? true,
    })
  if (deps?.automationEnabled !== undefined && deps?.auth !== undefined) {
    auth.setAutomationEnabled(deps.automationEnabled)
  }
  const bridge = deps?.bridge ?? new ChromeBridgeClient()
  const adapter = new ChromeProfileAdapter({
    auth,
    bridge,
    ...(deps?.targetInstanceId !== undefined ? { targetInstanceId: deps.targetInstanceId } : {}),
    ...(deps?.bridgeToken !== undefined ? { bridgeToken: deps.bridgeToken } : {}),
    ...(deps?.now ? { now: deps.now } : {}),
    ...(deps?.randomId ? { randomId: deps.randomId } : {}),
    ...(deps?.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
  })
  return { auth, adapter }
}

let _chrome: UserChromeController | null = null

/** Canonical lazy singleton. Syncs the automation kill switch on every access. */
export function getUserChromeController(env: Record<string, string | undefined> = process.env): UserChromeController {
  if (_chrome === null) {
    _chrome = createUserChromeController({ automationEnabled: !isBrowserAutomationDisabled(env) })
    return _chrome
  }
  _chrome.adapter.setAutomationEnabled(!isBrowserAutomationDisabled(env))
  return _chrome
}

/** Test-only seam: replace or clear the lazy singleton. */
export function resetUserChromeForTest(controller?: UserChromeController | null): void {
  _chrome = controller ?? null
}

export function userChromeStatus(env?: Record<string, string | undefined>): { state: string; backend: 'user-chrome' | 'isolated'; expiresAt?: number | null } {
  const state = getUserChromeController(env).auth.status()
  if (state.state === 'authorized') return { state: state.state, backend: 'user-chrome', expiresAt: state.expiresAt }
  return { state: state.state, backend: 'isolated' }
}

export async function authorizeUserChrome(
  ttlMs: number | null,
  confirmed: boolean,
  env?: Record<string, string | undefined>,
  targetInstanceId?: string | undefined,
): Promise<BackendCallResult> {
  return getUserChromeController(env).adapter.authorize(ttlMs, confirmed, targetInstanceId)
}

export async function revokeUserChrome(
  reason: ChromeRevokeReason = 'user',
  env?: Record<string, string | undefined>,
): Promise<BackendCallResult> {
  return getUserChromeController(env).adapter.revoke(reason)
}

/** Renew the companion lease when inside the renewal window; no-op otherwise. */
export async function renewUserChromeLeaseIfDue(env?: Record<string, string | undefined>): Promise<BackendCallResult> {
  const controller = getUserChromeController(env)
  if (!controller.auth.leaseRenewalDue()) return textResult({ ok: true, renewed: false })
  return controller.adapter.renewLease()
}

// ── Main entry point ──

export async function browser(
  args: Record<string, unknown>,
  options: { signal?: AbortSignal; env?: Record<string, string | undefined> } = {},
): Promise<BackendCallResult> {
  const env = options.env ?? process.env

  if (isBrowserAutomationDisabled(env)) {
    return textResult({ ok: false, message: 'Browser automation disabled by PI_SEARCH_BROWSER_AUTOMATION. Set it to 1 or unset to enable.' })
  }

  const chrome = authorizedUserChrome(args, env)
  if (chrome) return executeUserChrome(chrome, args, options.signal)
  return agentBrowserRoute(args, options)
}

/** A confined session or a loopback navigation must never consult user Chrome. */
function requiresIsolatedBrowser(args: Record<string, unknown>): boolean {
  if (_transitionBusy || _loopbackPolicy !== null) return true
  const action = typeof args.action === 'string' ? args.action : ''
  const url = typeof args.url === 'string' ? args.url : ''
  return action === 'navigate' && url !== '' && parseLoopbackDebugTarget(url) !== null
}

function authorizedUserChrome(args: Record<string, unknown>, env: Record<string, string | undefined>): UserChromeController | null {
  if (requiresIsolatedBrowser(args)) return null
  const chrome = getUserChromeController(env)
  return chrome.auth.canExecute() ? chrome : null
}

async function executeUserChrome(chrome: UserChromeController, args: Record<string, unknown>, signal?: AbortSignal): Promise<BackendCallResult> {
  if (args.action === 'close') await disposeCurrentAdapter()
  return chrome.adapter.execute(args, { ...(signal ? { signal } : {}) })
}

// ── Agent-browser route ──

async function agentBrowserRoute(
  args: Record<string, unknown>,
  options: { signal?: AbortSignal; env?: Record<string, string | undefined> },
): Promise<BackendCallResult> {
  const env = options.env ?? process.env
  const action = typeof args.action === 'string' ? args.action : ''
  const url = typeof args.url === 'string' ? args.url.trim() : ''

  // Reject credentialed URLs — prevents bypass of loopback detection.
  // Parse the URL so '@' in the path/query does not false-positive.
  if (url) {
    let hasCredentials = false
    try {
      const parsedUrl = new URL(url)
      hasCredentials = parsedUrl.username !== '' || parsedUrl.password !== ''
    } catch { /* invalid URL handled downstream */ }
    if (hasCredentials) {
      return textResult({
        error: 'URLs with credentials (user:pass@host) are not allowed. Remove userinfo from the URL.',
        failureCategory: 'domain-blocked',
      })
    }
  }

  if (_transitionBusy && action !== 'close') {
    return textResult({ error: 'Loopback transition already in progress', failureCategory: 'domain-blocked' })
  }

  // Detect loopback navigate: parse target, start proxy if needed
  if (action === 'navigate' && url) {
    const policy = parseLoopbackDebugTarget(url)
    if (policy) {
      // Loopback navigate requested
      if (_loopbackPolicy && _adapter) {
        // Already in loopback mode — check same origin
        if (_loopbackPolicy.origin !== policy.origin) {
          return textResult({
            error: `Different loopback origin rejected. Close confined session before navigating elsewhere. Current: ${_loopbackPolicy.origin}, requested: ${policy.origin}`,
            failureCategory: 'domain-blocked',
          })
        }
        // Same origin — reuse adapter, navigate
        return _adapter.execute(args, { env, ...(options.signal ? { signal: options.signal } : {}) })
      }

      return enterLoopbackSession(policy, args, env, options.signal)
    }
  }

  // Close action: clean up loopback state + adapter
  if (action === 'close') {
    await disposeCurrentAdapter()
    return textResult('Browser session closed')
  }

  // Non-navigate action: if in loopback mode, validate the adapter is loopback
  if (_loopbackPolicy && _adapter) {
    // Loopback mode active — all actions go through the confined adapter
    return _adapter.execute(args, { env, ...(options.signal ? { signal: options.signal } : {}) })
  }

  const adapterOrResult = await getAdapter(env)
  if (isAgentBrowserAdapter(adapterOrResult)) {
    return adapterOrResult.execute(args, { env, ...(options.signal ? { signal: options.signal } : {}) })
  }
  return adapterOrResult
}

function enterLoopbackSession(
  policy: LoopbackDebugPolicy,
  args: Record<string, unknown>,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<BackendCallResult> {
  return new LoopbackTransition(policy, args, env, signal).run()
}

/** Owns the staged resources until navigation succeeds or the transition is discarded. */
class LoopbackTransition {
  // Reserve before the first await; close/abort invalidate this generation.
  private readonly disposing: Promise<void>
  private readonly generation: number
  private proxy: LoopbackProxy | null = null
  private adapter: AgentBrowserAdapter | null = null
  private published = false
  private proxyPublished = false
  private retain = false

  constructor(
    private readonly policy: LoopbackDebugPolicy,
    private readonly args: Record<string, unknown>,
    private readonly env: Record<string, string | undefined>,
    private readonly signal?: AbortSignal,
  ) {
    _transitionBusy = true
    this.disposing = disposeCurrentAdapter()
    this.generation = _adapterGeneration
  }

  private readonly onAbort = (): void => {
    if (this.generation === _adapterGeneration) _adapterGeneration++
  }

  private checkCurrent(): void {
    if (this.generation !== _adapterGeneration || this.signal?.aborted) {
      throw new Error('Loopback transition cancelled')
    }
  }

  private async acquireProxy(): Promise<string> {
    this.proxy = _routeSeams.createProxy?.(this.policy) ?? new LoopbackProxy(this.policy)
    const proxyUrl = await this.proxy.start()
    this.checkCurrent()
    // Publish teardown ownership before executable resolution, which may remain
    // pending after close. The policy gate keeps ordinary calls isolated.
    _loopbackProxy = this.proxy
    _loopbackPolicy = this.policy
    this.proxyPublished = true
    return proxyUrl
  }

  private async createAndPublishAdapter(proxyUrl: string): Promise<AgentBrowserAdapter> {
    this.checkCurrent()
    const executablePath = await (_routeSeams.resolveExecutable?.(this.env.BROWSER_EXECUTABLE_PATH) ?? resolvePreferredAgentBrowserExecutable(this.env.BROWSER_EXECUTABLE_PATH))
    this.checkCurrent()
    const adapter = (_routeSeams.createAdapter ?? ((opts) => new AgentBrowserAdapter(opts)))({
      env: this.env,
      executablePath,
      loopbackMode: { proxyUrl, origin: this.policy.origin },
    })
    this.adapter = adapter
    // The policy and proxy are already published; expose the adapter only once
    // its executable has resolved and the confined adapter exists.
    _adapter = adapter
    this.published = true
    return adapter
  }

  private async navigate(adapter: AgentBrowserAdapter): Promise<BackendCallResult> {
    this.checkCurrent()
    const result = await adapter.execute(this.args, { env: this.env, ...(this.signal ? { signal: this.signal } : {}) })
    this.checkCurrent()
    this.retain = true
    return result
  }

  async run(): Promise<BackendCallResult> {
    this.signal?.addEventListener('abort', this.onAbort, { once: true })
    try {
      await this.disposing
      this.checkCurrent()
      const proxyUrl = await this.acquireProxy()
      const adapter = await this.createAndPublishAdapter(proxyUrl)
      return await this.navigate(adapter)
    } catch (err) {
      return textResult({ ok: false, error: `Loopback transition failed: ${err instanceof Error ? err.message : String(err)}`, failureCategory: 'domain-blocked' })
    } finally {
      this.signal?.removeEventListener('abort', this.onAbort)
      try {
        if (!this.retain) await this.discard()
      } finally {
        _transitionBusy = false
      }
    }
  }

  /** Claim resources before awaiting teardown so a later transition cannot take them. */
  private claimAdapterForCleanup(): AgentBrowserAdapter | null {
    if (!this.adapter || (this.published && _adapter !== this.adapter)) return null
    if (this.published) {
      _adapter = null
      _loopbackPolicy = null
    }
    return this.adapter
  }

  private claimProxyForCleanup(): LoopbackProxy | null {
    if (!this.proxy || (this.proxyPublished && _loopbackProxy !== this.proxy)) return null
    if (this.proxyPublished) {
      _loopbackProxy = null
      if (_loopbackPolicy === this.policy) _loopbackPolicy = null
    }
    return this.proxy
  }

  /** Release only resources still owned by this transition; a later close may have taken them. */
  private async discard(): Promise<void> {
    const adapter = this.claimAdapterForCleanup()
    const proxy = this.claimProxyForCleanup()
    try {
      if (adapter) await adapter.close()
    } finally {
      if (proxy) await proxy.close()
    }
  }
}

/** Narrowing guard for the adapter/result union returned by getAdapter. */
function isAgentBrowserAdapter(value: AgentBrowserAdapter | BackendCallResult): value is AgentBrowserAdapter {
  return typeof (value as AgentBrowserAdapter).execute === 'function'
}

// ── Helpers ──

function textResult(data: unknown): BackendCallResult {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2) ?? String(data)
  const result = guardedTextResult(text, data)
  if (typeof data === 'object' && data !== null && 'failureCategory' in data) {
    return { ...result, failureCategory: (data as Record<string, unknown>).failureCategory }
  }
  return result
}
