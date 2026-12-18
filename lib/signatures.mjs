// The reasoning state magpie hands back on a tool call (its thoughtSignature) means
// nothing to Google, yet the language server keeps it in the conversation and would
// send it to Google if the user switched to a Google model halfway. So the language
// server is given the stand-in Google documents for signatures from elsewhere
// (skip_thought_signature_validator), and the real value waits in a vault until the
// conversation goes back to magpie.
//
// Match the session, model, tool and arguments, plus the call id when it survives
// the round trip. A missing id is safe only when the signatures agree.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { replaceFile } from './paths.mjs'

export const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator'
const DAY = 24 * 60 * 60 * 1000

// The language server keeps a signature as bytes and hands it back in standard
// base64, so the stand-in comes back as skip/thought/signature/validator. Either
// spelling of base64, with or without padding, is the stand-in.
const base64Of = text => text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
const STAND_IN = base64Of(PLACEHOLDER_SIGNATURE)
export function isStandIn(signature) {
  return typeof signature === 'string' && base64Of(signature) === STAND_IN
}

export function canonicalJSON(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

const digest = value => createHash('sha256').update(canonicalJSON(value)).digest('base64url')
const nonempty = value => typeof value === 'string' && value.trim() !== ''

// A standalone vault can serve one conversation. The proxy always supplies a
// scope, and an incomplete scope cannot match or populate any conversation.
// Separate key prefixes leave old global entries unreachable until they expire.
function fingerprints(call, scope) {
  if (scope !== undefined && (!nonempty(scope?.sessionId) || !nonempty(scope?.model))) return []
  if (!nonempty(call.name) || (call.id != null && call.id !== '' && !nonempty(call.id))) return []
  const fn = digest([scope?.sessionId, scope?.model, call.name, call.args ?? {}])
  const keys = [`tool ${fn}`]
  if (nonempty(call.id)) keys.unshift(`call ${digest([fn, call.id])}`)
  return keys
}

export class SignatureVault {
  constructor(file, { limit = 5000, keepDays = 30 } = {}) {
    this.file = file
    this.limit = Math.max(0, limit)
    this.keepFor = keepDays * DAY
    this.entries = new Map() // fingerprint -> {sig, at}
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (saved?.v === 1 && Array.isArray(saved.entries)) {
        for (const [key, sig, at] of saved.entries) {
          if (typeof key === 'string' && typeof sig === 'string') this.entries.set(key, { sig, at: Number.isFinite(at) ? at : 0 })
        }
      }
    } catch {}
    if (this.#prune()) this.#save()
  }

  // Before a reply reaches the language server: each tool call's own signature is
  // put away and the stand-in takes its place. Returns how many were put away.
  hide(parts, scope) {
    let kept = 0
    let changed = false
    const at = Date.now()
    for (const part of parts || []) {
      const call = part?.functionCall
      if (!call) continue
      const original = part.thoughtSignature
      part.thoughtSignature = PLACEHOLDER_SIGNATURE
      const keys = fingerprints(call, scope)
      if (!keys.length) continue
      const sig = nonempty(original) && !isStandIn(original) ? original : ''
      // An empty value records an unsigned call or conflicting signatures. Keep
      // it across restarts so that even a later signed call cannot lend its
      // signature to an older, otherwise indistinguishable call.
      for (const key of keys) {
        const old = this.entries.get(key)
        const conflict = old && old.at > at - this.keepFor && old.sig !== sig
        this.entries.delete(key)
        this.entries.set(key, { sig: conflict ? '' : sig, at })
      }
      if (this.entries.get(keys[0]).sig) kept++
      changed = true
    }
    if (changed) {
      this.#prune()
      this.#save()
    }
    return kept
  }

  // Before a history goes to magpie: each stand-in becomes the signature it took
  // the place of, or goes, when there is none to put back.
  restore(contents, scope) {
    if (this.#prune()) this.#save()
    let restored = 0
    let dropped = 0
    for (const content of contents || []) {
      for (const part of content?.parts || []) {
        if (!part?.functionCall || !isStandIn(part.thoughtSignature)) continue
        // Only a missing id permits the tool-only lookup. An unknown id belongs
        // to a different call even when the tool and arguments are identical.
        const [key] = fingerprints(part.functionCall, scope)
        const found = this.entries.get(key)
        if (found?.sig) {
          part.thoughtSignature = found.sig
          restored++
        } else {
          delete part.thoughtSignature
          dropped++
        }
      }
    }
    return { restored, dropped }
  }

  #prune() {
    const size = this.entries.size
    const oldest = Date.now() - this.keepFor
    for (const [key, entry] of this.entries) {
      if (entry.at <= oldest) this.entries.delete(key)
    }
    // Map order is insertion order, and hide() re-inserts what it touches.
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value)
    return size !== this.entries.size
  }

  #save() {
    if (!this.file) return
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, entries: [...this.entries].map(([key, e]) => [key, e.sig, e.at]) }), { mode: 0o600 })
      replaceFile(tmp, this.file)
    } catch {}
  }
}
