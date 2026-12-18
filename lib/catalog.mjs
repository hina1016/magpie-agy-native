// magpie's models in the model catalogue Google sends Antigravity's language server
// (v1internal:fetchAvailableModels). The response is a FetchAvailableModelsResponse,
// as the language server's own protobuf descriptors name its fields (2.36.0):
//
//   models           entry id → ModelDetails: displayName, model (the enum),
//                    apiProvider, modelProvider, maxTokens, maxOutputTokens, …
//   groupedModels    family id → ModelVariantList: the families the picker gives a
//                    level menu, as {thinkingSuffix, thinkingDisplayName} levels
//   agentModelSorts  the picker's lists; it shows the first group of the one named
//                    "Recommended" (the model selector in the app's renderer)
//
// Google's entries pass as they are, and magpie's come after them.
import { levelName } from './models.mjs'
import { placeholderEnum, placeholderNumber, BAND } from './placeholders.mjs'

// The language server sets a conversation's compaction point at maxTokens -
// max(maxOutputTokens, 40000), and takes at most 256000 of it for an entry whose
// apiProvider is GOOGLE_VERTEX, GOOGLE_GEMINI or ANTHROPIC_VERTEX
// (utils.GetCheckpointConfig, 2.36.0). Under this provider the model's window counts.
export const DEFAULT_API_PROVIDER = 'API_PROVIDER_OPENAI_RESPONSES_VERTEX'
export const CAPPED_API_PROVIDERS = new Set([
  'API_PROVIDER_GOOGLE_VERTEX', 'API_PROVIDER_GOOGLE_GEMINI', 'API_PROVIDER_ANTHROPIC_VERTEX',
])
export const DEFAULT_MAX_ENTRIES = 120

// ModelDetails for one variant. maxOutputTokens leaves at least half the window to
// the conversation.
function describe(family, variant, n, apiProvider) {
  return {
    displayName: variant.label,
    model: placeholderEnum(n),
    apiProvider,
    modelProvider: 'MODEL_PROVIDER_GOOGLE',
    maxTokens: family.context,
    maxOutputTokens: Math.max(1024, Math.min(family.output, Math.floor(family.context / 2))),
    supportsImages: family.images,
    supportsThinking: variant.effort !== '',
    recommended: true,
    // magpie keeps its own allowances; Google's quota has nothing to say of these
    quotaInfo: { remainingFraction: 1 },
    tagTitle: 'magpie',
    tagDescription: `magpie · ${family.ref}`,
  }
}

// The level a family's menu starts on: high, else the one in the middle.
function startLevel(efforts) {
  return efforts.includes('high') ? 'high' : efforts[Math.floor((efforts.length - 1) / 2)]
}

// The sorts with ids added to the first group of "Recommended" (else of the first
// sort). A catalogue without sorts is left without: the picker then lists every
// model, magpie's among them.
function intoRecommended(sorts, ids) {
  if (!Array.isArray(sorts) || !sorts.length || !ids.length) return sorts
  let at = sorts.findIndex(s => String(s?.displayName ?? '').toLowerCase() === 'recommended')
  if (at < 0) at = 0
  return sorts.map((sort, i) => {
    if (i !== at) return sort
    const groups = Array.isArray(sort?.groups) && sort.groups.length ? sort.groups : [{ modelIds: [] }]
    const [head, ...rest] = groups
    const have = new Set(head?.modelIds ?? [])
    return { ...sort, groups: [{ ...head, modelIds: [...(head?.modelIds ?? []), ...ids.filter(id => !have.has(id))] }, ...rest] }
  })
}

// Experiments can arrive before the catalogue. Apply the same whole-family
// limit on that first poll and use the actual placed entries once known.
export function selectFamilies(families, maxEntries, google = {}, googleFamilies = {}) {
  const limit = Math.min(
    Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES,
    BAND.to - BAND.from + 1)

  // Whole families, in magpie's order, while they fit; none that would shadow Google's.
  const clash = id => Object.hasOwn(google, id) || Object.hasOwn(googleFamilies, id)
  const chosen = []
  const skipped = []
  let room = limit
  for (const f of families) {
    if (clash(f.group) || f.variants.some(v => clash(v.id))) {
      skipped.push({ ref: f.ref, why: 'clash' })
    } else if (f.variants.length > room) {
      skipped.push({ ref: f.ref, why: 'maxEntries' })
    } else {
      chosen.push(f)
      room -= f.variants.length
    }
  }
  return { chosen, skipped }
}

export function injectCatalogue(catalogue, families, pool, options = {}) {
  const apiProvider = options.apiProvider || DEFAULT_API_PROVIDER
  const google = catalogue?.models && typeof catalogue.models === 'object' ? catalogue.models : {}
  const googleFamilies = catalogue?.groupedModels && typeof catalogue.groupedModels === 'object' ? catalogue.groupedModels : {}
  const { chosen, skipped } = selectFamilies(families, options.maxEntries, google, googleFamilies)
  const offered = []
  if (!chosen.length) return { catalogue, added: [], skipped, offered }

  const googleNumbers = Object.values(google).map(e => placeholderNumber(e?.model)).filter(Number.isInteger)
  const numbers = pool.bind(chosen.flatMap(f => f.variants.map(v => v.id)), googleNumbers)
  const models = { ...google }
  const groupedModels = { ...googleFamilies }
  const added = []
  for (const f of chosen) {
    const placed = f.variants.filter(v => numbers.has(v.id))
    if (placed.length < f.variants.length) skipped.push({ ref: f.ref, why: 'placeholders' })
    if (!placed.length) continue
    const levels = placed.map(v => v.effort).filter(Boolean)
    offered.push({ ...f, variants: placed, efforts: levels })
    for (const v of placed) {
      models[v.id] = describe(f, v, numbers.get(v.id), apiProvider)
      added.push(v.id)
    }
    if (levels.length) {
      groupedModels[f.group] = {
        displayName: f.label,
        supportedThinkingLevels: levels.map(e => ({ thinkingSuffix: e, thinkingDisplayName: levelName(e) })),
        defaultThinkingSuffix: startLevel(levels),
      }
    }
  }
  return {
    catalogue: { ...catalogue, models, groupedModels, agentModelSorts: intoRecommended(catalogue.agentModelSorts, added) },
    added,
    skipped,
    offered,
  }
}
