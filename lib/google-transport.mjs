// Go carries Google traffic. An in-flight request is never replayed; only new
// requests after an observed process exit may use a fresh helper.
import { createGoTransport } from './go-transport.mjs'
import { send as sendUpstream, proxyAgent, proxyFrom } from './upstream.mjs'

export function createGoogleTransport({ origin, proxy, log = () => {}, executable, env, spawnProcess } = {}) {
  const local = (() => { try { return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(origin).hostname) } catch { return false } })()
  if (local) proxy = ''
  else if (proxy !== null) proxy = proxyFrom(proxy, {})
  let go
  let agent
  let kind = 'starting'
  let starting
  let closed = false
  let restarting

  function make() {
    go = createGoTransport({ origin, proxy, executable, env, spawnProcess, log })
  }

  function invalidProxy() {
    kind = 'invalid-proxy'
    log('error', 'Google transport: invalid HTTP proxy, forwarding disabled')
  }

  function initialize() {
    if (closed) return Promise.reject(new Error('Google transport is closed'))
    if (!starting) {
      if (proxy === null) {
        invalidProxy()
        starting = Promise.resolve()
        return starting
      }
      if (!go) make()
      starting = go.start().then(
        () => { kind = 'go'; log('info', 'Google transport: Go net/http, ALPN http/1.1') },
        error => {
          if (error?.code === 'AGY_INVALID_PROXY') return invalidProxy()
          kind = 'bun-fallback'
          log('warn', 'Google transport: Go unavailable, using Bun fetch with different TLS and headers')
        },
      )
    }
    return starting
  }

  async function restart() {
    if (closed) throw new Error('Google transport is closed')
    if (restarting) return restarting
    restarting = (async () => {
      kind = 'restarting'
      const old = go
      starting = undefined
      go = undefined
      await old.close()
      make()
      await initialize()
      restarting = undefined
    })()
    return restarting
  }

  async function send(request) {
    await initialize()
    if (kind === 'go' && !go.running) kind = 'go-crashed'
    if (kind === 'go-crashed') await restart()
    if (kind === 'go') return go.send(request)
    if (kind === 'invalid-proxy') throw Object.assign(new Error('invalid HTTP proxy'), { code: 'AGY_INVALID_PROXY' })
    if (kind !== 'bun-fallback') throw new Error('Google transport is restarting')
    const headers = new Headers()
    for (const header of request.headers || []) headers.append(header.name, header.value)
    if (proxy) agent ??= proxyAgent(proxy)
    return sendUpstream(origin + request.pathAndQuery, {
      method: request.method || 'POST', headers, body: request.body, signal: request.signal, agent,
    })
  }

  initialize()
  return {
    start: initialize,
    get kind() { return kind === 'go' && go && !go.running ? 'go-crashed' : kind },
    get healthy() { return !closed && kind === 'go' && go?.running },
    send,
    close() {
      closed = true
      return Promise.all([go?.close(), agent?.then(a => a.dispatcher?.close(), () => {})])
    },
  }
}
