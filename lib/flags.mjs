// Model choices for Orchestrator and Teamwork in v1internal:listExperiments.

// Orchestrator Settings, and the Orchestrator menu of the model picker, offer for
// each role the catalogue entries whose id (less a -low/-medium/-high/-xhigh/-max
// suffix) this flag lists: a JSON string, {"orchestrators": [...], "executors": [...]}.
// magpie's ids join its lists after Google's own, so Google's stay the defaults.
export const ROLES_FLAG = 'orchestrator-model-roles'

// Once this flag is true the language server polls its flags from
// aicode.googleapis.com, which CLOUD_CODE_URL doesn't move, and its next poll brings
// the roles back without magpie's ids. Kept false, its polls stay on Cloud Code's
// listExperiments: the route every language server starts on.
export const AICODE_MENDEL_FLAG = 'use-aicode-mendel'

// The picker strips common effort suffixes even on a model whose name ends
// in one. Other levels (e.g. persistent) can be matched as the whole id.
export function roleIds(families) {
  const ids = new Set()
  for (const family of families) {
    ids.add(family.group)
    for (const { id } of family.variants) {
      ids.add(id)
      ids.add(id.replace(/-(low|medium|high|xhigh|max)$/, ''))
    }
  }
  return [...ids]
}

export function injectRoles(response, families, roles = 'both') {
  const result = { response, found: false, added: 0 }
  if (roles === 'off' || !families.length || !Array.isArray(response?.flags)) return result
  const ids = roleIds(families)
  const flags = response.flags.map(flag => {
    if (flag?.name !== ROLES_FLAG || typeof flag.stringValue !== 'string') return flag
    result.found = true
    let value
    try {
      value = JSON.parse(flag.stringValue)
    } catch {
      return flag
    }
    if (!Array.isArray(value?.orchestrators) || !Array.isArray(value?.executors)) return flag
    const extend = list => list.concat(ids.filter(id => !list.includes(id)))
    result.added = ids.length
    return {
      ...flag,
      stringValue: JSON.stringify({
        ...value,
        orchestrators: roles === 'both' ? extend(value.orchestrators) : value.orchestrators,
        executors: extend(value.executors),
      }),
    }
  })
  if (result.added) result.response = { ...response, flags }
  return result
}

// agy 1.6 can force a Google model even for an explicit inherit request.
// Only change that choice for clients already offered Teamwork. Leave account
// eligibility and the models of unrelated worker types untouched.
// If inheritance is already enabled, still signal support to the caller so
// that future polls stay on Cloud Code and respect the same setting.
export function inheritTeamworkModel(response) {
  const flags = response?.flags
  const name = 'disable-teamwork-forced-flash-model'
  if (!Array.isArray(flags) || !flags.some(f => f?.name === 'enable-teamwork-subagent' && f.boolValue === true) ||
    !flags.some(f => f?.name === name && typeof f.boolValue === 'boolean')) return response
  return {
    ...response,
    flags: flags.map(f => f?.name === name && f.boolValue === false ? { ...f, boolValue: true } : f),
  }
}

export function keepMendelOnCloudCode(response) {
  if (!Array.isArray(response?.flags) || !response.flags.some(f => f?.name === AICODE_MENDEL_FLAG && f.boolValue === true)) {
    return { response, changed: false }
  }
  return {
    response: { ...response, flags: response.flags.map(f => (f?.name === AICODE_MENDEL_FLAG ? { ...f, boolValue: false } : f)) },
    changed: true,
  }
}
