/**
 * Plugin Hub registry — AGH plugin entry.
 *
 * Upstream Plugin Hub `registry` (0.5.0) is a pure TypeScript library: it resolves
 * exact plugin versions from semver selectors and dist-tags, excludes yanked
 * builds, topologically orders profile bundles from `before` / `after`
 * constraints, validates an author-confirmed bundle sequence, resolves a whole
 * profile against plugin records, and reports entry id conflicts. It performs
 * local deterministic computation only — it never calls the network and never
 * hosts packages.
 *
 * AGH has no "library import" surface, so the same deterministic functions are
 * exposed as five read-only tools plus one bundled skill that explains the
 * resolution rules. Behaviour (error codes, yanked exclusion, tag fallback,
 * stable topological order, duplicate detection) is translated one-to-one from
 * the upstream module; the only change is that inputs arrive as JSON arguments
 * and results leave as JSON text.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')

/* ------------------------------------------------------------------ */
/* Schema helpers (TypeBox-compatible shapes, no runtime dependency).  */
/* ------------------------------------------------------------------ */

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const arrayOf = (items) => ({ [Kind]: 'Array', type: 'array', items })
const looseObject = (description) => ({
  [Kind]: 'Object',
  type: 'object',
  properties: {},
  additionalProperties: true,
  ...(description ? { description } : {}),
})
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const TEXT = (text) => ({ content: [{ type: 'text', text }] })
const FAIL = (text) => ({ content: [{ type: 'text', text }], isError: true })

const READ_ONLY = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

class RegistryResolutionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RegistryResolutionError'
    this.code = code
  }
}

function failure(error) {
  if (error instanceof RegistryResolutionError) {
    return FAIL(`${error.code}: ${error.message}`)
  }
  return FAIL(`REGISTRY_INPUT_INVALID: ${(error && error.message) || String(error)}`)
}

/* ------------------------------------------------------------------ */
/* Version primitives (npm-compatible subset used by the registry).    */
/* ------------------------------------------------------------------ */

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = VERSION_RE.exec(value.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
    raw: value.trim(),
  }
}

function isValidVersion(value) {
  return parseVersion(value) !== null
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left)
  const rightNumeric = /^\d+$/.test(right)
  if (leftNumeric && rightNumeric) return Number(left) - Number(right)
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) throw new RegistryResolutionError('VERSION_NOT_FOUND', `invalid version comparison: ${left} / ${right}`)
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    if (a.pre[index] === undefined) return -1
    if (b.pre[index] === undefined) return 1
    const diff = compareIdentifiers(a.pre[index], b.pre[index])
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  return 0
}

export function isGreaterVersion(left, right) {
  if (!isValidVersion(left) || !isValidVersion(right)) return false
  return compareVersions(left, right) > 0
}

const PARTIAL_RE = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parsePartial(text) {
  const match = PARTIAL_RE.exec(String(text).trim())
  if (!match) return null
  const num = (token) => (token === undefined || /^[xX*]$/.test(token) ? null : Number(token))
  return {
    major: num(match[1]),
    minor: num(match[2]),
    patch: num(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

const cmp = (left, right) => {
  const a = typeof left === 'string' ? parseVersion(left) : left
  const b = typeof right === 'string' ? parseVersion(right) : right
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    if (a.pre[index] === undefined) return -1
    if (b.pre[index] === undefined) return 1
    const diff = compareIdentifiers(a.pre[index], b.pre[index])
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  return 0
}

const triple = (major, minor, patch, pre = []) => ({ major, minor, patch, pre })

function lowerBound(partial) {
  return triple(partial.major ?? 0, partial.minor ?? 0, partial.patch ?? 0, partial.pre)
}

function upperForCaret(partial) {
  const { major, minor, patch } = partial
  if (major === null) return null
  if (major > 0) return triple(major + 1, 0, 0)
  if (minor === null) return triple(1, 0, 0)
  if (minor > 0) return triple(0, minor + 1, 0)
  if (patch === null) return triple(0, 1, 0)
  if (patch > 0) return triple(0, 0, patch + 1)
  return triple(0, 0, 1)
}

function upperForTilde(partial) {
  const { major, minor } = partial
  if (major === null) return null
  if (minor === null) return triple(major + 1, 0, 0)
  return triple(major, minor + 1, 0)
}

function upperForPartial(partial) {
  const { major, minor } = partial
  if (major === null) return null
  if (partial.patch !== null) return triple(partial.major, partial.minor, partial.patch + 1)
  if (minor === null) return triple(major + 1, 0, 0)
  return triple(major, minor + 1, 0)
}

const gte = (version, bound) => cmp(version, bound) >= 0
const lt = (version, bound) => cmp(version, bound) < 0

function testComparator(version, op, partial) {
  const lower = lowerBound(partial)
  switch (op) {
    case '^': {
      const upper = upperForCaret(partial)
      return gte(version, lower) && (upper === null || lt(version, upper))
    }
    case '~': {
      const upper = upperForTilde(partial)
      return gte(version, lower) && (upper === null || lt(version, upper))
    }
    case '>=':
      return gte(version, lower)
    case '>':
      if (partial.patch === null) {
        const strictLower = partial.minor === null ? triple((partial.major ?? 0) + 1, 0, 0) : triple(partial.major, partial.minor + 1, 0)
        return gte(version, strictLower)
      }
      return cmp(version, lower) > 0
    case '<':
      return cmp(version, lower) < 0
    case '<=': {
      if (partial.patch === null) {
        const strictUpper = partial.minor === null ? triple((partial.major ?? 0) + 1, 0, 0) : triple(partial.major, partial.minor + 1, 0)
        return lt(version, strictUpper)
      }
      return cmp(version, lower) <= 0
    }
    case '=':
    default: {
      if (partial.patch !== null) return cmp(version, lower) === 0
      const upper = upperForPartial(partial)
      return gte(version, lower) && (upper === null || lt(version, upper))
    }
  }
}

function branchAllowsPrerelease(branch, version) {
  const target = parseVersion(version)
  if (!target) return false
  for (const token of branch.split(/\s+/)) {
    const partial = parsePartial(token.replace(/^[\^~<>=]+/, ''))
    if (!partial || partial.pre.length === 0) continue
    if (partial.major === target.major && partial.minor === target.minor && partial.patch === target.patch) return true
  }
  return false
}

function testBranch(version, branch) {
  const trimmed = branch.trim()
  if (trimmed === '' || trimmed === '*' || /^[xX]$/.test(trimmed)) {
    return parseVersion(version).pre.length === 0
  }
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed)
  if (hyphen) {
    const from = parsePartial(hyphen[1])
    const to = parsePartial(hyphen[2])
    if (!from || !to) return false
    const upper = to.patch !== null ? triple(to.major, to.minor, to.patch, to.pre) : upperForPartial(to)
    return gte(version, lowerBound(from)) && (upper === null || cmp(version, upper) <= 0)
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  for (const token of tokens) {
    const match = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token)
    if (!match) return false
    const partial = parsePartial(match[2])
    if (!partial) return false
    if (!testComparator(version, match[1] || '=', partial)) return false
  }
  return true
}

export function satisfies(version, range) {
  if (!isValidVersion(version)) return false
  const pre = parseVersion(version).pre.length > 0
  return String(range)
    .split('||')
    .some((branch) => {
      if (pre && !branchAllowsPrerelease(branch, version)) return false
      return testBranch(version, branch)
    })
}

export function maxSatisfying(versions, range) {
  const candidates = versions.filter((version) => satisfies(version, range))
  if (candidates.length === 0) return null
  return [...candidates].sort((left, right) => compareVersions(right, left))[0]
}

/* ------------------------------------------------------------------ */
/* Registry operations (translated from the upstream module).          */
/* ------------------------------------------------------------------ */

function assertRecord(plugin) {
  if (!plugin || typeof plugin !== 'object') {
    throw new RegistryResolutionError('PACKAGE_NOT_FOUND', 'plugin record is required')
  }
  if (!Array.isArray(plugin.versions)) {
    throw new RegistryResolutionError('PACKAGE_NOT_FOUND', 'plugin record must carry a versions array')
  }
}

function usableVersions(plugin) {
  return plugin.versions.filter(
    (version) => version && typeof version.version === 'string' && isValidVersion(version.version) && version.yanked !== true,
  )
}

export function resolvePluginVersion(plugin, selector = 'latest') {
  assertRecord(plugin)
  const available = usableVersions(plugin)
  const distTags = plugin.distTags && typeof plugin.distTags === 'object' ? plugin.distTags : {}
  const tagged = typeof distTags[selector] === 'string' ? distTags[selector] : undefined
  const requested = tagged ?? selector

  if (typeof requested === 'string' && isValidVersion(requested)) {
    const exact = available.find((version) => version.version === requested.trim() || version.version === requested)
    if (exact) return exact
  }

  const range = requested === 'latest' ? '*' : String(requested ?? '')
  const resolved = maxSatisfying(
    available.map((version) => version.version),
    range,
  )
  if (resolved) {
    return available.find((version) => version.version === resolved)
  }

  throw new RegistryResolutionError(
    'VERSION_NOT_FOUND',
    `${plugin.packageName || 'plugin'} has no non-yanked version matching ${selector}`,
  )
}

export function sortedVersions(plugin) {
  assertRecord(plugin)
  return [...usableVersions(plugin)].sort((left, right) => compareVersions(right.version, left.version))
}

function bundleName(bundle) {
  if (!bundle || typeof bundle.packageName !== 'string' || bundle.packageName.trim() === '') {
    throw new RegistryResolutionError('DUPLICATE_BUNDLE', 'every bundle needs a non-empty packageName')
  }
  return bundle.packageName
}

const listOf = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [])

export function orderProfileBundles(bundles) {
  if (!Array.isArray(bundles)) throw new RegistryResolutionError('DUPLICATE_BUNDLE', 'bundles must be an array')
  const byName = new Map()
  const inputOrder = new Map()
  for (const [index, bundle] of bundles.entries()) {
    const name = bundleName(bundle)
    if (byName.has(name)) {
      throw new RegistryResolutionError('DUPLICATE_BUNDLE', `Profile contains ${name} more than once`)
    }
    byName.set(name, bundle)
    inputOrder.set(name, index)
  }

  const outgoing = new Map()
  const indegree = new Map()
  for (const name of byName.keys()) {
    outgoing.set(name, new Set())
    indegree.set(name, 0)
  }

  const addEdge = (from, to) => {
    if (!byName.has(from) || !byName.has(to) || from === to) return
    const targets = outgoing.get(from)
    if (targets.has(to)) return
    targets.add(to)
    indegree.set(to, (indegree.get(to) ?? 0) + 1)
  }

  for (const bundle of bundles) {
    const name = bundle.packageName
    for (const target of listOf(bundle.before)) addEdge(name, target)
    for (const target of listOf(bundle.after)) addEdge(target, name)
  }

  const byInputOrder = (left, right) => inputOrder.get(left) - inputOrder.get(right)
  const ready = [...byName.keys()].filter((name) => indegree.get(name) === 0).sort(byInputOrder)
  const ordered = []

  while (ready.length > 0) {
    const current = ready.shift()
    ordered.push(byName.get(current))
    for (const target of outgoing.get(current) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1
      indegree.set(target, next)
      if (next === 0) {
        ready.push(target)
        ready.sort(byInputOrder)
      }
    }
  }

  if (ordered.length !== bundles.length) {
    const cycle = [...byName.keys()].filter((name) => (indegree.get(name) ?? 0) > 0)
    throw new RegistryResolutionError('ORDER_CYCLE', `Profile bundle order contains a cycle: ${cycle.join(', ')}`)
  }

  return ordered
}

/** Validate an author-confirmed Profile sequence without changing it. */
export function validateProfileBundleOrder(bundles) {
  if (!Array.isArray(bundles)) throw new RegistryResolutionError('ORDER_CONSTRAINT', 'bundles must be an array')
  const positions = new Map()
  for (const [index, bundle] of bundles.entries()) {
    const name = bundleName(bundle)
    if (positions.has(name)) {
      throw new RegistryResolutionError('DUPLICATE_BUNDLE', `Profile contains ${name} more than once`)
    }
    positions.set(name, index)
  }
  for (const [index, bundle] of bundles.entries()) {
    for (const target of listOf(bundle.before)) {
      const targetIndex = positions.get(target)
      if (targetIndex === undefined || index >= targetIndex) {
        throw new RegistryResolutionError('ORDER_CONSTRAINT', `${bundle.packageName} must appear before ${target}`)
      }
    }
    for (const target of listOf(bundle.after)) {
      const targetIndex = positions.get(target)
      if (targetIndex === undefined || index <= targetIndex) {
        throw new RegistryResolutionError('ORDER_CONSTRAINT', `${bundle.packageName} must appear after ${target}`)
      }
    }
  }
  return [...bundles]
}

function pluginIndex(plugins) {
  const index = new Map()
  if (plugins instanceof Map) {
    for (const [name, record] of plugins) index.set(name, record)
    return index
  }
  if (Array.isArray(plugins)) {
    for (const record of plugins) {
      if (record && typeof record.packageName === 'string') index.set(record.packageName, record)
    }
    return index
  }
  if (plugins && typeof plugins === 'object') {
    for (const [name, record] of Object.entries(plugins)) index.set(name, record)
    return index
  }
  return index
}

export function resolveProfile(profile, plugins) {
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.bundles)) {
    throw new RegistryResolutionError('PACKAGE_NOT_FOUND', 'profile must carry a bundles array')
  }
  const registry = pluginIndex(plugins)
  const ordered = validateProfileBundleOrder(profile.bundles)
  const bundles = ordered.map((reference) => {
    if (reference.sourceKind === 'builtin' && reference.version) {
      return {
        packageName: reference.packageName,
        selector: reference.selector ?? 'builtin',
        version: reference.version,
        installSpec: reference.installSpec ?? `builtin:${reference.packageName}@${reference.version}`,
        integrity: reference.integrity,
        sourceKind: 'builtin',
      }
    }
    const plugin = registry.get(reference.packageName)
    if (!plugin) {
      throw new RegistryResolutionError(
        'PACKAGE_NOT_FOUND',
        `Profile references unknown package ${reference.packageName}`,
      )
    }
    const version = reference.version
      ? (plugin.versions ?? []).find((candidate) => candidate.version === reference.version && candidate.yanked !== true)
      : resolvePluginVersion(plugin, reference.selector ?? 'latest')
    if (!version) {
      throw new RegistryResolutionError(
        'VERSION_NOT_FOUND',
        `${reference.packageName} has no non-yanked version ${reference.version}`,
      )
    }
    const source = version.source && typeof version.source === 'object' ? version.source : {}
    return {
      packageName: reference.packageName,
      selector: reference.selector ?? 'latest',
      version: version.version,
      installSpec: reference.installSpec ?? source.installSpec,
      integrity: reference.integrity ?? (source.kind === 'github' ? undefined : source.integrity),
      sourceKind: reference.sourceKind ?? source.kind,
    }
  })

  return { profileVersion: profile.version, bundles }
}

export function detectEntryIdConflicts(versions) {
  if (!Array.isArray(versions)) throw new RegistryResolutionError('PACKAGE_NOT_FOUND', 'versions must be an array')
  const owners = new Map()
  for (const item of versions) {
    if (!item || typeof item.packageName !== 'string') continue
    const entryIds = Array.isArray(item.version?.entryIds) ? item.version.entryIds : []
    for (const entryId of new Set(entryIds.filter((id) => typeof id === 'string'))) {
      const packages = owners.get(entryId) ?? []
      packages.push(item.packageName)
      owners.set(entryId, packages)
    }
  }
  return [...owners.entries()]
    .filter(([, packages]) => packages.length > 1)
    .map(([entryId, packages]) => ({ entryId, packages }))
}

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

const BUNDLE_HINT =
  'Each bundle is { packageName, selector?, version?, installSpec?, integrity?, sourceKind?, before: string[], after: string[] }.'

const pluginRecordSchema = looseObject(
  'Plugin record: { packageName, distTags?: { [tag]: version }, versions: [{ version, yanked?, source?: { kind, installSpec, integrity }, entryIds?: string[] }] }.',
)

function json(value) {
  return TEXT(JSON.stringify(value, null, 2))
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'hub_resolve_version',
    description:
      'Resolve one exact non-yanked plugin version from a semver selector or dist-tag. The selector is first looked up in distTags (so "next" may map to a release candidate), then treated as an exact version, then as a semver range (latest = highest stable release). Yanked builds are never selected. Returns the matching version record as JSON, or an error code such as VERSION_NOT_FOUND.',
    parameters: obj({
      plugin: pluginRecordSchema,
      selector: str({
        description: 'Dist-tag name, exact version, or semver range. Defaults to "latest".',
        default: 'latest',
      }),
    }, ['plugin']),
    meta: { ...READ_ONLY },
    execute(args) {
      try {
        const selector = typeof args?.selector === 'string' && args.selector.trim() !== '' ? args.selector.trim() : 'latest'
        return json(resolvePluginVersion(args?.plugin, selector))
      } catch (error) {
        return failure(error)
      }
    },
  })

  ctx.tools.register({
    name: 'hub_order_bundles',
    description:
      `Topologically order Profile bundles from their before/after constraints, keeping the author input order as the tie-break. Rejects duplicate package names (DUPLICATE_BUNDLE) and dependency cycles (ORDER_CYCLE). ${BUNDLE_HINT}`,
    parameters: obj({
      bundles: arrayOf(looseObject(BUNDLE_HINT)),
    }, ['bundles']),
    meta: { ...READ_ONLY },
    execute(args) {
      try {
        return json(orderProfileBundles(Array.isArray(args?.bundles) ? args.bundles : []))
      } catch (error) {
        return failure(error)
      }
    },
  })

  ctx.tools.register({
    name: 'hub_validate_bundle_order',
    description:
      `Validate an author-confirmed Profile sequence without reordering it: every before/after target must exist and sit on the required side. Returns the unchanged bundle list, or ORDER_CONSTRAINT / DUPLICATE_BUNDLE. ${BUNDLE_HINT}`,
    parameters: obj({
      bundles: arrayOf(looseObject(BUNDLE_HINT)),
    }, ['bundles']),
    meta: { ...READ_ONLY },
    execute(args) {
      try {
        return json(validateProfileBundleOrder(Array.isArray(args?.bundles) ? args.bundles : []))
      } catch (error) {
        return failure(error)
      }
    },
  })

  ctx.tools.register({
    name: 'hub_resolve_profile',
    description:
      'Resolve a whole Profile into exact install specs: validates the bundle sequence, resolves every non-builtin reference against the supplied plugin records, and keeps installSpec/integrity/sourceKind for each bundle. Builtin references resolve from their own version without a registry record. Returns { profileVersion, bundles }, or PACKAGE_NOT_FOUND / VERSION_NOT_FOUND / ORDER_CONSTRAINT.',
    parameters: obj({
      profile: looseObject('Profile version: { version, bundles: [...] }.'),
      plugins: arrayOf(pluginRecordSchema),
    }, ['profile']),
    meta: { ...READ_ONLY },
    execute(args) {
      try {
        return json(resolveProfile(args?.profile, Array.isArray(args?.plugins) ? args.plugins : []))
      } catch (error) {
        return failure(error)
      }
    },
  })

  ctx.tools.register({
    name: 'hub_entry_id_conflicts',
    description:
      'Report entry ids claimed by more than one package before a profile is applied. Input is a list of { packageName, version } where version carries entryIds; a shared entry id is reported once with every owning package. Returns [] when there is no conflict.',
    parameters: obj({
      versions: arrayOf(
        obj({
          packageName: str({ description: 'Package that owns the version record.' }),
          version: looseObject('Version record carrying entryIds: string[].'),
        }, ['packageName']),
      ),
    }, ['versions']),
    meta: { ...READ_ONLY },
    execute(args) {
      try {
        return json(detectEntryIdConflicts(Array.isArray(args?.versions) ? args.versions : []))
      } catch (error) {
        return failure(error)
      }
    },
  })

  registerSkills(ctx)
}

/* ------------------------------------------------------------------ */
/* Bundled skill                                                       */
/* ------------------------------------------------------------------ */

const SKILL_NAME = 'profile-resolution'
const SKILL_DESCRIPTION =
  '解析插件版本与 Profile 编排：semver 选择器、dist-tag、撤回版本排除、bundle 顺序约束与入口 id 冲突。'

const SKILL_FALLBACK = `# Profile resolution

Use this skill when pinning plugin versions for a profile, ordering profile bundles,
or checking entry id ownership before applying a profile.

## Tools

- \`hub_resolve_version\` — selector to one exact non-yanked version.
- \`hub_order_bundles\` — topological order from before/after constraints.
- \`hub_validate_bundle_order\` — check a confirmed sequence without reordering.
- \`hub_resolve_profile\` — resolve a whole profile into install specs.
- \`hub_entry_id_conflicts\` — list entry ids claimed by more than one package.

## Rules

- Yanked versions are never resolved; pin an explicit replacement instead.
- A selector is tried as a dist-tag, then as an exact version, then as a semver range.
- \`latest\` means the highest stable (non-prerelease) version.
- before/after reference other bundles in the same profile, not external packages.
- Prefer \`hub_validate_bundle_order\` once an author has confirmed an order.
`

function registerSkills(ctx) {
  if (!ctx?.skills || typeof ctx.skills.register !== 'function') return
  let body = SKILL_FALLBACK
  try {
    body = readFileSync(join(ROOT, 'skills', SKILL_NAME, 'SKILL.md'), 'utf8')
  } catch {
    body = SKILL_FALLBACK
  }
  ctx.skills.register({ name: SKILL_NAME, description: SKILL_DESCRIPTION, body })
}

/**
 * Named plugin export. AGH loads `agnes.plugins[0].export` and calls
 * `plugin.apply(ctx)`, so the export is an object carrying an `apply` method.
 */
export const main = { apply }
