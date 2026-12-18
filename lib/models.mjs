// magpie's models as catalogue families: one family per magpie model, one variant
// per reasoning level, each variant one entry of Antigravity's model picker.
import { createHash } from 'node:crypto'

export const ID_PREFIX = 'magpie-'
const DEFAULT_CONTEXT = 200000
const DEFAULT_OUTPUT = 32768
// Smaller windows are speech, embedding or image models, not ones an agent can run on.
const MIN_CONTEXT = 16000
// magpie's Gemini gateway translates none/minimal to low and ultra to max.
// Reserve their old ids, but never offer them as distinct choices or route an
// old selection to a different effort. Persistent has its own Responses path.
const EFFORT_ALIASES = new Set(['none', 'minimal', 'ultra'])
const LEVEL_NAMES = {
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High',
  xhigh: 'Extra High', max: 'Max', ultra: 'Ultra',
}

function positive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function levelName(level) {
  return LEVEL_NAMES[level] ?? level.charAt(0).toUpperCase() + level.slice(1)
}

export function splitEffort(wire) {
  const dash = wire.lastIndexOf('-')
  const effort = wire.slice(dash + 1)
  return dash > 0 && Object.hasOwn(LEVEL_NAMES, effort) ? { model: wire.slice(0, dash), effort } : { model: wire }
}

// One model as magpie describes it: the agent connect() shape
// ({id, name, context, output, images, efforts}) or the gateway's /v1/models shape.
export function normalizeModel(m) {
  if (!m || typeof m.id !== 'string' || !m.id.trim()) return undefined
  const efforts = Array.isArray(m.efforts) ? m.efforts
    : Array.isArray(m.reasoning_levels) ? m.reasoning_levels : []
  const images = typeof m.images === 'boolean' ? m.images
    : Array.isArray(m.modalities?.input) ? m.modalities.input.includes('image') : false
  const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim()
    : typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : m.id
  return {
    id: m.id.trim(),
    name,
    context: positive(m.context ?? m.context_window ?? m.context_length),
    output: positive(m.output ?? m.max_output_tokens),
    images,
    efforts: [...new Set(efforts.filter(e => typeof e === 'string' && /^[a-z0-9_-]{1,20}$/.test(e)))],
  }
}

export function slugOf(ref) {
  return ref.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '') || 'model'
}

function namesFor(f) {
  const owner = createHash('sha256').update(f.ref).digest('hex')
  const base = ID_PREFIX + slugOf(f.ref)
  const hashed = `${base}-${owner.slice(0, 6)}`
  const claims = id => [[id, owner], ...f.efforts.map(e => [`${id}-${e}`, `${owner}:${e}`])]
  return { f, owner, base, hashed, claims }
}

// Older files have numbers but no owners. A unique hashed binding identifies a
// family, leaving its plain name for the other side of the clash. If more than
// one model can still claim a saved choice, null reserves it for neither, even
// after the user hides one of them. Keep the number under that same old id.
function migrateNames(names, owners, bindings, saved) {
  const legacy = new Map()
  for (const key of Object.keys(bindings ?? {})) if (!owners.has(key)) legacy.set(key, [])
  if (!legacy.size) return
  for (const n of names) {
    for (const id of saved.has(n.owner) ? [saved.get(n.owner)] : [n.base, n.hashed]) {
      if (owners.has(id) && owners.get(id) !== n.owner) continue
      for (const [key, value] of n.claims(id)) legacy.get(key)?.push({ n, id, value })
    }
  }
  const hashed = new Set()
  for (const matches of legacy.values()) {
    if (matches.length === 1 && matches[0].id === matches[0].n.hashed) hashed.add(matches[0].n)
  }
  const known = []
  for (const [key, matches] of legacy) {
    const possible = matches.filter(({ n, id }) => !hashed.has(n) || id === n.hashed)
    if (!possible.length) continue
    owners.set(key, possible.length === 1 ? possible[0].value : null)
    if (possible.length === 1) known.push(possible[0])
  }
  // A saved level also establishes its family's name, if the name is free.
  for (const { n, id } of known) {
    if (!owners.has(id)) owners.set(id, n.owner)
    if (owners.get(id) === n.owner) saved.set(n.owner, id)
  }
}

// The families of magpie's models. A family's id is `magpie-<provider>-<model>`; a
// variant is `<family>-<level>`, the way Antigravity's picker joins a family and a
// level, or the family id itself for a model without levels. The endpoint supplies
// its placeholder pool so the same names stay reserved across filters and restarts.
export function groupsFor(models, pool) {
  const seen = new Set()
  const families = []
  for (const raw of models || []) {
    const m = normalizeModel(raw)
    if (!m || seen.has(m.id)) continue
    if (m.context && m.context < MIN_CONTEXT) continue
    seen.add(m.id)
    const provider = m.id.includes('/') ? m.id.slice(0, m.id.indexOf('/')) : 'magpie'
    families.push({
      ref: m.id,
      // magpie's label names the provider already ("Grok 4.7 · Acme's API")
      label: m.name.includes(' · ') ? m.name : `${m.name} · ${provider}`,
      context: m.context || DEFAULT_CONTEXT,
      output: m.output || DEFAULT_OUTPUT,
      images: m.images,
      efforts: m.efforts,
    })
  }
  // Sort new arrivals only for naming. An absent model still owns both its group
  // and its variants: e.g. p/m-high and the high variant of p/m need distinct ids.
  const owners = new Map(pool?.owners)
  const names = [...families].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)).map(namesFor)
  const saved = new Map([...owners].map(([id, owner]) => [owner, id]))
  migrateNames(names, owners, pool?.bindings, saved)
  const clash = ([key, value]) => owners.has(key) && owners.get(key) !== value
  for (const { f, owner, base, hashed, claims } of names) {
    let id = saved.get(owner) || base
    let suffix = 2
    while (!saved.has(owner) && claims(id).some(clash)) {
      id = id === base ? hashed : `${hashed}-${suffix++}`
    }
    // A newly added level can overlap an existing model. Omit that level,
    // keeping the established group and every other level at their original ids.
    for (const claim of claims(id)) if (!clash(claim)) owners.set(...claim)
    f.efforts = f.efforts.filter(e => !EFFORT_ALIASES.has(e) && owners.get(`${id}-${e}`) === `${owner}:${e}`)
    f.group = id
    f.variants = f.efforts.length
      ? f.efforts.map(e => ({ id: `${id}-${e}`, effort: e, label: `${f.label} (${levelName(e)})` }))
      : [{ id, effort: '', label: f.label }]
  }
  pool?.rememberOwners(owners)
  return families
}

const indexes = new WeakMap()

// The magpie model and level an entry id stands for, if it is one of these families'.
export function resolveVariant(modelId, families) {
  if (typeof modelId !== 'string' || !modelId.startsWith(ID_PREFIX)) return undefined
  let index = indexes.get(families)
  if (!index) {
    index = new Map()
    for (const f of families) for (const v of f.variants) index.set(v.id, { ref: f.ref, effort: v.effort, group: f })
    indexes.set(families, index)
  }
  return index.get(modelId)
}
