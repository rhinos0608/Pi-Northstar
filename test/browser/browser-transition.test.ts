import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browser, closeBrowserSession, resetUserChromeForTest, setBrowserRouteSeamsForTest, type UserChromeController } from '../../src/browser/browser-tools.js'
import type { AgentBrowserAdapter } from '../../src/browser/agent-browser.js'
import type { LoopbackProxy } from '../../src/browser/loopback-proxy.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const env = { BROWSER_EXECUTABLE_PATH: '/fake/agent-browser' }
const target = { action: 'navigate', url: 'http://127.0.0.1:31987/' }
function fakeAdapter(onClose: () => Promise<void> = async () => {}): AgentBrowserAdapter {
  return {
    execute: async () => ({ content: [], details: { ok: true } }),
    close: onClose,
  } as unknown as AgentBrowserAdapter
}
function fakeProxy(start: () => Promise<string>, close: () => Promise<void>): LoopbackProxy {
  return { start, close } as unknown as LoopbackProxy
}

test('close invalidates a transition waiting for proxy start', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); await closeBrowserSession() })
  const started = deferred<void>()
  const release = deferred<string>()
  let closed = 0
  let constructed = 0
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => { started.resolve(); return release.promise }, async () => { closed++ }),
    resolveExecutable: async () => '/fake/agent-browser',
    createAdapter: () => { constructed++; return fakeAdapter() },
  })
  const pending = browser(target, { env })
  await started.promise
  await browser({ action: 'close' }, { env })
  release.resolve('http://127.0.0.1:12345')
  await pending
  assert.equal(constructed, 0, 'closed transition must not publish an adapter')
  assert.equal(closed, 1, 'unpublished proxy must be closed')
})

test('close during executable resolution closes the started proxy before resolver release', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); await closeBrowserSession() })
  const resolving = deferred<void>()
  const release = deferred<string>()
  let proxyCloses = 0
  let dispatches = 0
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => { proxyCloses++ }),
    resolveExecutable: async () => { resolving.resolve(); return release.promise },
    createAdapter: () => ({
      execute: async () => { dispatches++; return { content: [], details: {} } },
      close: async () => {},
    } as unknown as AgentBrowserAdapter),
  })
  const pending = browser(target, { env })
  await resolving.promise
  await browser({ action: 'close' }, { env })
  assert.equal(proxyCloses, 1, 'close must synchronously capture and release the listening proxy')
  release.resolve('/fake/agent-browser')
  await pending
  assert.equal(proxyCloses, 1, 'transition cleanup must not close an already-claimed proxy twice')
  assert.equal(dispatches, 0, 'stale transition must not dispatch after close')
})

test('close after adapter publication prevents stale navigation and releases both resources', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); await closeBrowserSession() })
  const closeDone = deferred<void>()
  let dispatches = 0
  let adapterCloses = 0
  let proxyCloses = 0
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => { proxyCloses++ }),
    resolveExecutable: async () => '/fake/agent-browser',
    createAdapter: () => {
      // Runs after synchronous publication, before run() resumes from its await.
      queueMicrotask(() => { void browser({ action: 'close' }, { env }).then(() => closeDone.resolve()) })
      return {
        execute: async () => { dispatches++; return { content: [], details: {} } },
        close: async () => { adapterCloses++ },
      } as unknown as AgentBrowserAdapter
    },
  })
  const result = await browser(target, { env })
  await closeDone.promise
  assert.equal(result.failureCategory, 'domain-blocked')
  assert.equal(dispatches, 0, 'closed transition must not dispatch navigation')
  assert.equal(adapterCloses, 1)
  assert.equal(proxyCloses, 1)
})

test('ordinary calls cannot access user Chrome or create a normal adapter while loopback resolution is pending', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); resetUserChromeForTest(null); await closeBrowserSession() })
  const resolving = deferred<void>()
  const release = deferred<string>()
  let created = 0
  let chromeAccesses = 0
  resetUserChromeForTest({
    auth: { canExecute: () => { chromeAccesses++; return true } },
    adapter: { setAutomationEnabled: () => { chromeAccesses++ } },
  } as unknown as UserChromeController)
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => {}),
    resolveExecutable: async () => { resolving.resolve(); return release.promise },
    createAdapter: () => { created++; return fakeAdapter() },
  })
  const pending = browser(target, { env })
  await resolving.promise
  const ordinary = await browser({ action: 'status' }, { env })
  assert.equal(created, 0, 'ordinary call must not construct an unconfined adapter')
  assert.equal(chromeAccesses, 0, 'neither navigation nor calls during transition may consult user Chrome')
  assert.equal(ordinary.failureCategory, 'domain-blocked')
  release.resolve('/fake/agent-browser')
  await pending
  assert.equal(created, 1)
})

test('disposing an old adapter cannot close a proxy published by a later transition', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); await closeBrowserSession() })
  const closing = deferred<void>()
  const releaseClose = deferred<void>()
  let count = 0
  const closed: number[] = []
  setBrowserRouteSeamsForTest({
    createProxy: () => { const id = ++count; return fakeProxy(async () => 'http://127.0.0.1:12345', async () => { closed.push(id) }) },
    resolveExecutable: async () => '/fake/agent-browser',
    createAdapter: () => fakeAdapter(count === 1 ? async () => { closing.resolve(); await releaseClose.promise } : undefined),
  })
  await browser(target, { env })
  const close = browser({ action: 'close' }, { env })
  await closing.promise
  const next = browser(target, { env })
  await next
  releaseClose.resolve()
  await close
  assert.deepEqual(closed, [1], 'late old close must not take the new proxy')
})

test('close during confined navigate tears down only its isolated resources', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); resetUserChromeForTest(null); await closeBrowserSession() })
  const executing = deferred<void>()
  const release = deferred<void>()
  let adapterCloses = 0
  let proxyCloses = 0
  let chromeCalls = 0
  let chromeAccesses = 0
  const chrome = {
    auth: { canExecute: () => { chromeAccesses++; return true } },
    adapter: { setAutomationEnabled: () => { chromeAccesses++ }, execute: async () => { chromeCalls++; return { content: [], details: {} } } },
  } as unknown as UserChromeController
  resetUserChromeForTest(chrome)
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => { proxyCloses++ }),
    resolveExecutable: async () => '/fake/agent-browser',
    createAdapter: () => ({
      execute: async () => { executing.resolve(); await release.promise; return { content: [], details: {} } },
      close: async () => { adapterCloses++ },
    } as unknown as AgentBrowserAdapter),
  })
  const pending = browser(target, { env })
  await executing.promise
  await browser({ action: 'close' }, { env })
  assert.equal(chromeAccesses, 0, 'loopback navigation and confined close must not consult user Chrome')
  assert.equal(chromeCalls, 0, 'close during loopback must not dispatch to user Chrome')
  release.resolve()
  const result = await pending
  assert.equal(result.failureCategory, 'domain-blocked')
  assert.equal(adapterCloses, 1)
  assert.equal(proxyCloses, 1)
  await browser({ action: 'status' }, { env })
  assert.equal(chromeAccesses, 2, 'ordinary calls may consult the authorized controller after confinement ends')
  assert.equal(chromeCalls, 1, 'user Chrome remains usable after isolated session closes')
})

test('failed adapter teardown still closes the owned proxy', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); await closeBrowserSession() })
  let proxyCloses = 0
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => { proxyCloses++ }),
    resolveExecutable: async () => '/fake/agent-browser',
    createAdapter: () => fakeAdapter(async () => { throw new Error('adapter close failed') }),
  })
  await browser(target, { env })
  await assert.rejects(browser({ action: 'close' }, { env }), /adapter close failed/)
  assert.equal(proxyCloses, 1)
})

test('failed fresh navigate clears ownership and closes proxy even if adapter teardown rejects', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); await closeBrowserSession() })
  let proxyCloses = 0
  let constructed = 0
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => { proxyCloses++ }),
    resolveExecutable: async () => '/fake/agent-browser',
    createAdapter: () => {
      constructed++
      if (constructed === 1) {
        return {
          execute: async () => { throw new Error('navigate failed') },
          close: async () => { throw new Error('adapter close failed') },
        } as unknown as AgentBrowserAdapter
      }
      return fakeAdapter()
    },
  })
  await assert.rejects(browser(target, { env }), /adapter close failed/)
  assert.equal(proxyCloses, 1)
  const next = await browser(target, { env })
  assert.equal(next.failureCategory, undefined, 'failed transition must not leave stale confinement or busy state')
  assert.equal(constructed, 2)
})

test('failed resolver releases loopback policy so ordinary calls can recover', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); resetUserChromeForTest(null); await closeBrowserSession() })
  const resolving = deferred<void>()
  const release = deferred<string>()
  let proxyCloses = 0
  let adaptersCreated = 0
  let chromeCalls = 0
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => { proxyCloses++ }),
    resolveExecutable: async () => { resolving.resolve(); return release.promise },
    createAdapter: () => { adaptersCreated++; return fakeAdapter() },
  })
  const pending = browser(target, { env })
  try {
    await resolving.promise
    release.reject(new Error('resolver failed'))
    const failed = await pending
    assert.equal(failed.failureCategory, 'domain-blocked')
    assert.equal(proxyCloses, 1)
    resetUserChromeForTest({
      auth: { canExecute: () => true },
      adapter: {
        setAutomationEnabled: () => {},
        execute: async () => { chromeCalls++; return { content: [], details: { ok: true } } },
      },
    } as unknown as UserChromeController)
    const ordinary = await browser({ action: 'status' }, { env })
    assert.equal(ordinary.failureCategory, undefined)
    assert.equal(chromeCalls, 1, 'ordinary calls must recover their normal route after proxy cleanup')
    assert.equal(adaptersCreated, 0)
  } finally {
    release.resolve('/fake/agent-browser')
    await pending
  }
})

test('abort during executable resolution prevents publishing and cleans up proxy', async (t) => {
  await closeBrowserSession()
  t.after(async () => { setBrowserRouteSeamsForTest(); await closeBrowserSession() })
  const resolving = deferred<void>()
  const release = deferred<string>()
  const controller = new AbortController()
  let closed = 0
  let created = 0
  setBrowserRouteSeamsForTest({
    createProxy: () => fakeProxy(async () => 'http://127.0.0.1:12345', async () => { closed++ }),
    resolveExecutable: async () => { resolving.resolve(); return release.promise },
    createAdapter: () => { created++; return fakeAdapter() },
  })
  const pending = browser(target, { env, signal: controller.signal })
  await resolving.promise
  controller.abort()
  release.resolve('/fake/agent-browser')
  await pending
  assert.equal(created, 0)
  assert.equal(closed, 1)
})
