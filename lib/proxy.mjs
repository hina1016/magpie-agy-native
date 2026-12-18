// The local Cloud Code endpoint Antigravity's language server is pointed at with
// CLOUD_CODE_URL. Requests go on to Google with their bodies unchanged (sent again by
// its own Go net/http helper, google-transport.mjs), with three exceptions:
//
// - v1internal:fetchAvailableModels: magpie's models are added to Google's catalogue,
//   whose own entries stay as they are (catalog.mjs);
// - v1internal:listExperiments: magpie's entries join the Orchestrator roles, Teamwork can
//   inherit the parent model, and flag polls are kept on Cloud Code (flags.mjs);
// - a generation for one of magpie's entries: magpie's gateway serves it, and it never
//   reaches Google. It is rebuilt from the inner Gemini request alone: the Cloud Code
//   envelope (project, labels) and every header of the language server's, its Google
//   token included, stay behind (gemini.mjs).
//
// Nothing is logged of a request but the model each turn went to and its outcome.
//
// Only Antigravity and agy on this computer may use it (callerRefusal): a web page
// can reach 127.0.0.1 as well, and would otherwise spend magpie's models through it.
import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { ID_PREFIX, groupsFor, resolveVariant } from './models.mjs'
import { injectCatalogue, selectFamilies } from './catalog.mjs'
import { ROLES_FLAG, AICODE_MENDEL_FLAG, injectRoles, inheritTeamworkModel, keepMendelOnCloudCode } from './flags.mjs'
import { PlaceholderPool } from './placeholders.mjs'
import { SignatureVault } from './signatures.mjs'
import { magpieRequest, magpiePath, sseEvent, SSEParser, partsOf, errorMessage, cloudCodeError } from './gemini.mjs'
import { send, proxyFrom, requestHeaders, responseHeaders, pipeBody, drained } from './upstream.mjs'
import { createGoogleTransport } from './google-transport.mjs'
import { googleGeneration, createGoogleUsageReader, reportGoogleUsage } from './google-usage.mjs'
import { NAME, VERSION, HEALTH_PATH, EXIT_PATH, HANDOVER_PATH, SUPERVISOR_HEADER, readJSON, connected, gatewayOf, optionsOf, optionsKey, isCloudCode } from './paths.mjs'

const MAX_BODY = 64 * 1024 * 1024
const CATALOGUE_PATH = '/v1internal:fetchAvailableModels'
const EXPERIMENTS_PATH = '/v1internal:listExperiments'
const GENERATE_PATH = /^\/v1internal:(streamGenerateContent|generateContent)$/
// The plugin's own routes, which don't count as Antigravity's requests in flight.
const CONTROL_PATHS = new Set([HEALTH_PATH, EXIT_PATH, HANDOVER_PATH])

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('request body over 64 MiB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseJSON(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'))
  } catch {
    return undefined
  }
}

function sendError(res, status, message) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(cloudCodeError(status, message))
}

function pathOf(url) {
  try {
    return new URL(url || '/', 'http://localhost').pathname
  } catch {
    return ''
  }
}

function causeOf(error) {
  // An arbitrary transport error can contain a URL, proxy credentials or headers.
  const code = error?.cause?.code || error?.code
  if (code === 'AGY_INVALID_PROXY') return 'invalid HTTP proxy'
  return typeof code === 'string' && /^(?:E[A-Z]{2,24}|UND_ERR_[A-Z_]{2,32})$/.test(code) ? code : 'transport error'
}

export function magpieHeaders(state) {
  const gateway = gatewayOf(state)
  if (!gateway) throw new Error('magpie gateway is unavailable')
  const headers = {
    'content-type': 'application/json',
    'user-agent': `${NAME}/${VERSION}`,
  }
  if (gateway.gatewayKey) headers.authorization = `Bearer ${gateway.gatewayKey}`
  return headers
}

// Antigravity's language server and agy (Go clients) name the endpoint by the address
// in CLOUD_CODE_URL, 127.0.0.1 and its port, and send none of a browser's marks; their
// requests carry Content-Type application/json (both seen through a recording port,
// 2026-11-29 and 2026-12-01). The plugin's own requests go through node:http
// (local.mjs), which adds nothing either. A browser's requests do carry the marks:
// Origin on every POST, Sec-Fetch-* on every request to loopback in Chrome, Firefox
// and Safari, and a page behind a name rebound to 127.0.0.1 sends that name as Host.
// A browser can POST without asking first only as text/plain, a form or no type at
// all, so a generation has to be JSON as well.
const LOOPBACK_NAMES = ['127.0.0.1', 'localhost']

function isJSON(contentType) {
  return String(contentType ?? '').split(';')[0].trim().toLowerCase() === 'application/json'
}

const canonical = name => name.replace(/(^|-)([a-z])/g, (_, dash, letter) => dash + letter.toUpperCase())

// Name only the offending header. A value could include a private URL or token.
export function callerRefusal(headers = {}, { port, pathname = '' } = {}) {
  const host = String(headers.host ?? '').trim().toLowerCase()
  if (!LOOPBACK_NAMES.some(name => host === `${name}:${port}`)) return 'Host'
  if (headers.origin !== undefined) return 'Origin'
  const mark = Object.keys(headers).filter(name => name.startsWith('sec-fetch-')).sort()[0]
  if (mark) return /^sec-fetch-(site|mode|dest|user|storage-access)$/.test(mark) ? canonical(mark) : 'Sec-Fetch-*'
  if (GENERATE_PATH.test(pathname) && !isJSON(headers['content-type'])) {
    return 'Content-Type'
  }
  return undefined
}

function sameToken(given, token) {
  if (typeof given !== 'string' || typeof token !== 'string' || !token) return false
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

// onExit: asked to stop now. onHandover: asked to hand over to a successor (see
// handover.mjs). onIdle: the last of Antigravity's requests in flight has finished.
export function createProxy({ stateFile, dataDir, options: rawOptions = {}, log = () => {}, token, onExit, onHandover, onIdle, googleTransport } = {}) {
  const options = optionsOf(rawOptions)
  const upstream = options.upstream
  const fingerprint = optionsKey(options, token)
  const proxy = proxyFrom(options.proxy)
  const google = upstream ? googleTransport || createGoogleTransport({ origin: upstream, proxy, log })
    : { kind: 'invalid-upstream' }
  if (!upstream) log('error', 'Unsupported Cloud Code upstream. Check the upstream option.')
  // A successor can spend minutes waiting to listen while the previous
  // endpoint still writes both files. Read them only when we start serving.
  let pool, vault
  // lastSupervisor: the last health check from magpie's plugin host, which counts as
  // one at the start (daemon.mjs retires an endpoint magpie has left behind).
  const stats = { started: Date.now(), lastRequest: 0, lastSupervisor: Date.now(), forwarded: 0, served: 0, catalogues: 0 }
  let inFlight = 0
  let leaving = 0
  let cache = { key: '', state: {}, groups: [] }
  // The catalogue and the flags are fetched again every minute or so; their lines
  // are written when what they say changes, not each time.
  const said = new Map()
  function logChange(key, level, message) {
    if (said.get(key) === message) return
    said.set(key, message)
    log(level, message)
  }

  // magpie rewrites the state file when the row is switched or its models change.
  function current() {
    let stat
    try {
      stat = fs.statSync(stateFile)
    } catch {
      cache = { key: '', state: {}, groups: [] }
      return cache
    }
    const key = `${stat.mtimeMs}:${stat.size}`
    if (key !== cache.key) {
      const raw = readJSON(stateFile, {})
      // Do not keep a local key or unrelated fields from a pre-upgrade row.
      const state = { ...gatewayOf(raw), models: raw?.models }
      pool ??= new PlaceholderPool(path.join(dataDir, 'placeholders.json'))
      cache = { key, state, groups: groupsFor(Array.isArray(state?.models) ? state.models : [], pool) }
    }
    return cache
  }

  function rewriteCatalogue(text) {
    const { state, groups } = current()
    if (!connected(state) || !groups.length) return undefined
    let catalogue
    try {
      catalogue = JSON.parse(text)
    } catch {
      log('warn', 'the model catalogue is not JSON; passed on as it is')
      return undefined
    }
    if (!catalogue || typeof catalogue !== 'object' || !catalogue.models || typeof catalogue.models !== 'object') {
      log('warn', 'the model catalogue has no models map; passed on as it is')
      return undefined
    }
    try {
      const result = injectCatalogue(catalogue, groups, pool, { apiProvider: options.apiProvider, maxEntries: options.maxEntries })
      cache.offered = result.offered
      stats.catalogues++
      const left = result.skipped.length ? `, ${result.skipped.length} left out (${[...new Set(result.skipped.map(s => s.why))].join(', ')})` : ''
      logChange('catalogue', 'info', `catalogue: ${Object.keys(catalogue.models).length} Google entries, ${result.added.length} magpie entries added${left}`)
      return JSON.stringify(result.catalogue)
    } catch {
      log('error', 'catalogue passed on unchanged')
      return undefined
    }
  }

  function rewriteExperiments(text) {
    const { state, groups, offered } = current()
    const roles = options.orchestrator !== 'off'
    const inherit = options.teamwork === 'inherit'
    if (!connected(state) || !groups.length || (!roles && !inherit)) return undefined
    let response
    try {
      response = JSON.parse(text)
    } catch {
      return undefined
    }
    const visible = offered ?? selectFamilies(groups, options.maxEntries).chosen
    if (!visible.length) return undefined
    const result = injectRoles(response, visible, options.orchestrator)
    if (roles && !result.added) {
      logChange('roles', 'warn', `listExperiments sent no usable ${ROLES_FLAG} flag; Orchestrator roles left as Google sent them`)
    }
    const out = inherit ? inheritTeamworkModel(result.response) : result.response
    if (inherit) {
      const active = out !== result.response
      logChange('teamwork', active ? 'info' : 'warn', active
        ? 'Teamwork: children can inherit the parent model'
        : 'Teamwork: no supported model choice in listExperiments, keeping native behaviour')
    }
    if (out === response) return undefined
    // Otherwise the next poll goes to AICode, losing both choices.
    const kept = keepMendelOnCloudCode(out)
    if (result.added) {
      const count = visible.reduce((n, f) => n + f.variants.length, 0)
      logChange('roles', 'info', `Orchestrator roles: ${count} magpie entries offered as ${options.orchestrator === 'both' ? 'orchestrator and executor' : 'executor'}` +
        (kept.changed ? `; ${AICODE_MENDEL_FLAG} kept false, so flag polls stay on Cloud Code` : ''))
    }
    return JSON.stringify(kept.response)
  }

  const REWRITERS = { [CATALOGUE_PATH]: rewriteCatalogue, [EXPERIMENTS_PATH]: rewriteExperiments }

  async function forward(req, res, body, pathname, generation) {
    // Never send an authenticated Cloud Code call to a local test server or
    // an arbitrary upstream. Reject the whole request instead of stripping
    // headers and forwarding the user's conversation without authentication.
    if (!upstream || (!isCloudCode(upstream) && (req.headers.authorization !== undefined ||
      req.headers.cookie !== undefined || req.headers['x-goog-api-key'] !== undefined))) {
      sendError(res, 502, 'Google authentication requires a supported HTTPS Cloud Code upstream. Check the upstream option.')
      return
    }
    const started = Date.now()
    const controller = new AbortController()
    let finished = false
    res.on('close', () => {
      if (!finished) controller.abort()
    })
    let response
    try {
      response = await google.send({
        method: req.method, pathAndQuery: req.url, headers: requestHeaders(req.rawHeaders), body, signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted) return
      log('warn', `${req.method} ${pathname}: Cloud Code endpoint unreachable (${causeOf(error)})`)
      sendError(res, 502, `${NAME} could not reach ${upstream}: ${causeOf(error)}`)
      return
    }
    stats.forwarded++
    const headers = responseHeaders(response.headers)
    const rewrite = REWRITERS[pathname]
    if (rewrite && response.status === 200) {
      const text = await response.text()
      const out = rewrite(text) ?? text
      finished = true
      res.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(out) })
      res.end(out)
      return
    }
    res.writeHead(response.status, headers)
    const usage = generation ? createGoogleUsageReader() : undefined
    try {
      await pipeBody(response.body, res, controller.signal, usage?.push)
    } catch (error) {
      if (!controller.signal.aborted) log('warn', `${req.method} ${pathname}: reply from Google broke off (${causeOf(error)})`)
      res.destroy()
      return
    }
    finished = true
    res.end()
    if (!usage || controller.signal.aborted) return
    const counts = usage.end()
    if (!counts) return
    const { state } = current()
    if (!connected(state)) return
    const record = {
      ...generation, ...counts, t: new Date(started).toISOString(), ms: Math.max(0, Date.now() - started), status: response.status,
    }
    reportGoogleUsage(state, magpieHeaders(state), record, log).catch(() => log('warn', 'Google usage report failed'))
  }

  async function serveMagpie(res, envelope, variant, stream, state) {
    const label = `${envelope.requestType || 'request'} ${envelope.model} → ${variant.ref}${variant.effort ? ' @' + variant.effort : ''}`
    if (!connected(state)) {
      sendError(res, 400, `${variant.ref} is a magpie model, and ${NAME} is switched off in magpie. Pick another model.`)
      return
    }
    const request = envelope.request
    if (!request || typeof request !== 'object' || !Array.isArray(request.contents)) {
      sendError(res, 400, `${NAME}: the request has no contents`)
      return
    }
    const body = magpieRequest(request, variant.effort)
    const signatureScope = { sessionId: request.sessionId, model: variant.ref }
    vault ??= new SignatureVault(path.join(dataDir, 'signature-vault.json'))
    vault.restore(body.contents, signatureScope)
    const url = state.gatewayUrl.replace(/\/+$/, '') + magpiePath(variant.ref, stream)
    const headers = magpieHeaders(state)
    // One conversation stays with the account that answered it while its cache is warm.
    if (typeof request.sessionId === 'string' && request.sessionId) headers['x-magpie-session'] = `agy-${request.sessionId}`
    const controller = new AbortController()
    let finished = false
    res.on('close', () => {
      if (!finished) controller.abort()
    })
    const started = Date.now()
    let response
    try {
      response = await send(url, { method: 'POST', headers, body: Buffer.from(JSON.stringify(body)), signal: controller.signal })
    } catch (error) {
      if (controller.signal.aborted) return
      log('warn', `${label}: magpie unreachable (${causeOf(error)})`)
      sendError(res, 400, `magpie is not reachable at ${state.gatewayUrl} (${causeOf(error)}). Is magpie running?`)
      return
    }
    if (response.status !== 200) {
      const text = await response.text().catch(() => '')
      const localAuth = response.status === 401 && !headers.authorization
      const message = localAuth ? 'magpie answered 401. This plugin uses a keyless loopback connection. Check whether magpie requires local authentication.'
        : errorMessage(response.status, text)
      // A provider error can quote the prompt. Only the caller gets its detail.
      log('warn', `${label}: magpie answered ${response.status}`)
      // A status the language server doesn't retry, so a billed request isn't repeated.
      sendError(res, 400, `${variant.ref}: ${message}`)
      return
    }
    stats.served++
    let usage
    if (!stream) {
      const json = await response.json().catch(() => undefined)
      if (!json || typeof json !== 'object') {
        sendError(res, 502, `${variant.ref}: magpie's reply is not JSON`)
        return
      }
      vault.hide(partsOf(json), signatureScope)
      usage = json.usageMetadata
      finished = true
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ response: json }))
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      const parser = new SSEParser()
      const decoder = new TextDecoder()
      let failed = false
      const emit = async data => {
        let chunk
        try {
          chunk = JSON.parse(data)
        } catch {
          return
        }
        if (chunk?.error) {
          failed = true
          return
        }
        vault.hide(partsOf(chunk), signatureScope)
        if (chunk.usageMetadata) usage = chunk.usageMetadata
        if (!res.write(sseEvent(chunk))) await drained(res)
      }
      try {
        for await (const bytes of response.body) {
          for (const data of parser.push(decoder.decode(bytes, { stream: true }))) await emit(data)
          if (failed) break
        }
        if (!failed) {
          for (const data of parser.push(decoder.decode())) await emit(data)
          for (const data of parser.end()) await emit(data)
        }
      } catch (error) {
        if (controller.signal.aborted) return
        failed = true
      }
      if (failed) {
        // The stream has started, so the language server can only see it break off.
        log('warn', `${label}: stream broke off`)
        controller.abort()
        res.destroy()
        return
      }
      finished = true
      res.end()
    }
    const tokens = usage ? `, ${usage.promptTokenCount ?? '?'} in / ${usage.candidatesTokenCount ?? '?'} out` : ''
    log('info', `${label}: ${Date.now() - started} ms${tokens}`)
  }

  async function handle(req, res) {
    const url = req.url || '/'
    const refused = callerRefusal(req.headers, { port: server.address()?.port, pathname: pathOf(url) })
    if (refused) {
      // once for each kind of caller, not for every request it makes
      logChange('refused', 'warn', `refused a request with ${refused}: only Antigravity and agy on this computer may use ${NAME}`)
      sendError(res, 403, `${NAME} serves only Antigravity and agy on this computer`)
      return
    }
    if (!url.startsWith('/') || url.startsWith('//')) {
      sendError(res, 400, 'only Cloud Code paths are served here')
      return
    }
    const pathname = new URL(url, 'http://localhost').pathname
    if (pathname === HEALTH_PATH && req.method === 'GET') {
      // Startup may outlast the short local health timeout; report the phase.
      if (req.headers[SUPERVISOR_HEADER]) stats.lastSupervisor = Date.now()
      const { state, groups } = current()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({
        ok: true, name: NAME, version: VERSION, pid: process.pid, port: options.port, upstream,
        connected: connected(state), models: groups.length, googleTransport: google.kind || 'custom', optionsKey: fingerprint, ...stats,
        inFlight, handover: true, leaving: leaving > 0,
      }))
      return
    }
    if (pathname === EXIT_PATH || pathname === HANDOVER_PATH) {
      if (req.method !== 'POST' || !sameToken(req.headers['x-agy-native-token'], token)) {
        sendError(res, 403, 'not allowed')
        return
      }
      if (pathname === EXIT_PATH) {
        res.writeHead(204)
        res.end()
        setTimeout(() => onExit?.(), 50)
        return
      }
      leaving ||= Date.now()
      res.writeHead(202, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ inFlight }))
      setTimeout(() => onHandover?.(), 0)
      return
    }
    stats.lastRequest = Date.now()
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      sendError(res, 413, error.message)
      return
    }
    const generate = GENERATE_PATH.exec(pathname)
    if (generate) {
      const envelope = parseJSON(body)
      const model = envelope?.model
      if (typeof model === 'string' && model.startsWith(ID_PREFIX)) {
        const { state, groups } = current()
        const variant = resolveVariant(model, groups)
        if (variant) {
          await serveMagpie(res, envelope, variant, generate[1] === 'streamGenerateContent', state)
          return
        }
        if (!connected(state)) {
          sendError(res, 400, `${model} is a magpie model, and ${NAME} is switched off in magpie. Pick another model.`)
          return
        }
        sendError(res, 400, `magpie no longer offers ${model}. Pick another model.`)
        return
      }
      // Which of Google's models each turn went to, so a run's roles can be traced
      // (the Orchestrator's planner and its executors); never what was said.
      log('info', `${envelope?.requestType || 'request'} ${typeof model === 'string' ? model : '?'} → Google`)
      if (typeof model === 'string' && model.trim() && connected(current().state)) {
        return forward(req, res, body, pathname, googleGeneration(envelope, body, req.headers['user-agent']))
      }
    }
    await forward(req, res, body, pathname)
  }

  const server = http.createServer((req, res) => {
    if (!CONTROL_PATHS.has(pathOf(req.url))) {
      inFlight++
      let done = false
      res.once('close', () => {
        if (done) return
        done = true
        if (--inFlight === 0) onIdle?.()
      })
    }
    handle(req, res).catch(() => {
      log('error', `${req.method} ${pathOf(req.url)}: request failed`)
      sendError(res, 502, 'Local endpoint request failed')
    })
  })
  // Generations are long-lived streams.
  server.requestTimeout = 0
  server.timeout = 0

  return {
    server,
    stats,
    options,
    current,
    get inFlight() {
      return inFlight
    },
    get leaving() {
      return leaving > 0
    },
    // Can be tried again after it fails: a successor tries the port until it is free.
    listen(port = options.port, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        const onError = error => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          resolve(server.address())
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, host)
      })
    },
    close() {
      const transport = google.close?.() || Promise.resolve()
      return Promise.all([
        new Promise(resolve => {
          server.close(() => resolve())
          server.closeAllConnections?.()
        }),
        transport,
      ]).then(() => {})
    },
  }
}
