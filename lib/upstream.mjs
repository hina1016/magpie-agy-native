// Requests to magpie's gateway, and the Bun fallback for Google's Cloud Code endpoint.
// Google's default transport is Go (google-transport.mjs).
//
// fetch is used for magpie and fallback: the daemon runs on magpie's own Bun, whose node:https
// does not honour custom agents, while fetch behaves the same in Bun and Node and
// takes a proxy in Bun (`proxy`). fetch hands back decoded bodies, so a forwarded
// reply never carries the upstream's content-encoding.
import { googleProxyEnv } from './child-env.mjs'

export const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
])

// The supervisor selects the plugin option first, then the host's HTTPS_PROXY.
export function proxyFrom(option, env = process.env) {
  const value = (typeof option === 'string' && option.trim()) || googleProxyEnv(env)
  if (!value) return undefined
  // A malformed proxy must block forwarding, never silently cause a direct request.
  if (/[\x00-\x1f\x7f]/.test(value)) return null
  try {
    const url = new URL(value)
    if (!/^https?:\/\//i.test(value) || !url.hostname || url.port === '0' || url.pathname !== '/' || url.search || url.hash) return null
    return url.href
  } catch {
    return null
  }
}

// Request headers to pass on, from a node:http IncomingMessage's raw header list.
export function requestHeaders(rawHeaders) {
  const headers = []
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase()
    if (name.startsWith('x-agy-native-')) continue
    if (!HOP_BY_HOP.has(name)) headers.push({ name: rawHeaders[i], value: rawHeaders[i + 1] })
  }
  return headers
}

// Response headers to pass back: the body is re-sent as decoded, chunked bytes.
export function responseHeaders(headers) {
  const out = {}
  for (const [name, value] of headers) {
    if (HOP_BY_HOP.has(name) || name === 'content-encoding' || name === 'set-cookie') continue
    out[name] = value
  }
  return out
}

// Each fallback owns its agent. Never reuse credentials across proxy settings.
export async function proxyAgent(proxy) {
  if (typeof globalThis.Bun !== 'undefined') return { proxy }
  const { ProxyAgent } = await import('undici')
  return { dispatcher: new ProxyAgent(proxy) }
}

export async function send(url, { method = 'POST', headers, body, signal, agent } = {}) {
  const init = { method, headers, signal, redirect: 'manual' }
  if (body && body.length && method !== 'GET' && method !== 'HEAD') init.body = body
  // Also disable ambient proxies on Bun versions that honor this flag.
  if (agent) Object.assign(init, await agent)
  else if (typeof globalThis.Bun !== 'undefined') init.proxy = false
  return fetch(url, init)
}

// Writes a fetch Response body to a node:http response, honouring backpressure.
export async function pipeBody(body, res, signal, observe) {
  if (!body) return
  for await (const chunk of body) {
    if (signal?.aborted) break
    if (!res.write(chunk)) await drained(res)
    observe?.(chunk)
  }
}

export function drained(res) {
  return new Promise(resolve => {
    const done = () => {
      res.off?.('drain', done)
      res.off?.('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}
