/**
 * Host half of the dsh-credential-vault bundle.
 *
 * The browser (client.js) owns the vault data in localStorage. This half
 * exposes it to the Harness through two things:
 *   1. a loopback-only HTTP surface the browser POSTs its entries to, and
 *   2. an agent tool (`dsh_credential_vault_read`) the model calls to read them.
 *
 * SECURITY MODEL (hardened):
 *   - The browser sends a METADATA-ONLY envelope. Secret fields (password /
 *     apiKey / content) never reach this Host process; plaintext stays in the
 *     browser's localStorage. Even a malicious full payload is sanitized here.
 *   - Nothing is persisted to disk. The snapshot lives only in memory and is
 *     re-synced by the browser on mount / change, so a restart simply starts
 *     empty until the browser reconnects.
 *   - Every tool access is recorded in a bounded, in-memory audit log that
 *     contains no plaintext (GET /audit, same-origin + loopback only).
 *
 * @module dsh-credential-vault
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis plugin name. */
export const name = 'dsh-credential-vault'

/** The web server is the only hard dependency. */
export const inject = ['webServer']

/** Route prefix owned by this plugin. */
const PREFIX = '/dsh-credential-vault'

/** Cap the synced payload so a stray client cannot blow up the Host. Raised for large vaults. */
const MAX_BODY_BYTES = 16 * 1024 * 1024

/** Max entries mirrored from the browser; beyond this the tool output would be unwieldy. */
const MAX_ENTRIES = 20000

/** Fields that hold secrets; masked by default in tool output. */
const SECRET_FIELDS = ['password', 'apiKey', 'content', 'appSecret', 'token', 'encodingAesKey', 'uploadKey', 'keyValue']
const MASK = '••••••••'

/** Pagination defaults / limits for the read tool. */
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 200

/** Fields kept in the compact "summary" projection. */
const SUMMARY_FIELDS = ['id', 'title', 'category', 'username', 'provider', 'expiry', 'updatedAt']

/** Current plugin version. Keep in sync with package.json when releasing. */
const CURRENT_VERSION = '1.9.0'

/** Where update checks read the latest published version from (GitHub Releases latest). */
const RELEASES_API = 'https://api.github.com/repos/mysterycode-liwen/dsh-credential-vault/releases/latest'
const RELEASES_URL = 'https://github.com/mysterycode-liwen/dsh-credential-vault/releases/latest'
const UPDATE_CHECK_TIMEOUT_MS = 8000
const UPDATE_CACHE_MS = 10 * 60 * 1000
let updateCache = { at: 0, result: null }

/** Last metadata-only snapshot received from the browser (never contains secrets). */
let snapshot = { entries: [], updatedAt: 0 }

/** Enumerator of bridge-capable plugins, wired in apply() from the filesystem. */
let listHostPlugins = () => []

/**
 * Fields mirrored from the browser. Everything else (especially SECRET_FIELDS)
 * is dropped, so the Host can never hold a plaintext password / key / body.
 */
const META_FIELDS = ['id', 'title', 'category', 'ownership', 'username', 'provider', 'keyName', 'url', 'endpoint', 'expiry',
  'appId', 'serverUrl', 'domains', 'notes', 'links', 'accessPlugins', 'createdAt', 'updatedAt']

/**
 * Force every incoming entry into a metadata-only shape. Applied defensively on
 * POST /entries, so even a buggy or hostile client cannot smuggle a secret into
 * the Host, the tool output, or the audit log.
 */
function sanitizeEnvelope(entry) {
  const out = {}
  for (const key of META_FIELDS) {
    const value = entry[key]
    if (typeof value === 'string' || typeof value === 'number') out[key] = value
  }
  // Keep the masked placeholders so the UI shape stays stable for the model.
  for (const key of SECRET_FIELDS) {
    if (typeof entry[key] === 'string' && entry[key] !== '') out[key] = MASK
  }
  return out
}

// --- in-memory access audit (no plaintext, bounded) ------------------------

const MAX_AUDIT = 200
/** @type {{at:string, tool:string, action:string, entryId?:string, queryLength?:number, count?:number}[]} */
const auditLog = []
function recordAudit(event) {
  // Never store search text verbatim: a user may search by a secret fragment.
  const safe = Object.assign({}, event)
  if (Object.prototype.hasOwnProperty.call(safe, 'query')) {
    safe.queryLength = typeof safe.query === 'string' ? safe.query.length : 0
    delete safe.query
  }
  auditLog.push(Object.assign({ at: new Date().toISOString() }, safe))
  if (auditLog.length > MAX_AUDIT) auditLog.splice(0, auditLog.length - MAX_AUDIT)
}

// --- tiny HTTP helpers (self-contained so the bundle stays 7 files) --------

function isLoopback(req) {
  const address = req && req.socket ? req.socket.remoteAddress : undefined
  if (typeof address !== 'string' || !address) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
}

function isSameOrigin(req, method = 'GET') {
  const headers = req && req.headers ? req.headers : {}
  const origin = headers.origin
  const host = headers.host
  if (typeof host !== 'string' || host === '') return false
  if (typeof origin !== 'string' || origin === '') {
    // Writes must carry an explicit Origin; read-only GET/HEAD may omit it
    // because browsers do not attach Origin to same-origin GET requests.
    return method === 'GET' || method === 'HEAD'
  }
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && url.host === host
      && !url.username && !url.password
      && url.pathname === '/' && !url.search && !url.hash
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  if (!res || res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, ...(message === undefined ? {} : { message }) } })
}

function readJson(req, cap = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > cap) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

// --- update check helpers --------------------------------------------------

/** Parse a semver-ish tag into comparable parts. Returns null when unparseable. */
function parseSemver(value) {
  if (typeof value !== 'string') return null
  const m = value.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] || '' }
}

/** Compare two parsed semvers: -1 (left older), 0 (equal), 1 (left newer). */
function compareSemver(l, r) {
  const parts = ['major', 'minor', 'patch']
  for (const key of parts) {
    if (l[key] !== r[key]) return l[key] < r[key] ? -1 : 1
  }
  if (!l.prerelease && !r.prerelease) return 0
  if (!l.prerelease) return 1
  if (!r.prerelease) return -1
  return l.prerelease < r.prerelease ? -1 : l.prerelease > r.prerelease ? 1 : 0
}

/** Fetch the latest Release tag from GitHub, with a timeout and short cache. */
async function checkForUpdate() {
  if (updateCache.result && Date.now() - updateCache.at < UPDATE_CACHE_MS) {
    return Object.assign({}, updateCache.result, { cached: true })
  }
  const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined
  if (!fetchImpl) throw new Error('fetch is not available on this Node runtime')
  let signal
  try { signal = AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS) } catch { /* no timeout support */ }
  const response = await fetchImpl(RELEASES_API, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-credential-vault-update-check' },
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) throw new Error('GitHub API returned ' + response.status)
  const body = await response.json()
  const tag = body && typeof body.tag_name === 'string' ? body.tag_name : ''
  const latest = parseSemver(tag)
  if (!latest) throw new Error('Latest release tag is not a valid version: ' + tag)
  const current = parseSemver(CURRENT_VERSION) || { major: 0, minor: 0, patch: 0, prerelease: '' }
  const result = {
    ok: true,
    currentVersion: CURRENT_VERSION,
    latestVersion: tag.replace(/^v/i, ''),
    updateAvailable: compareSemver(current, latest) < 0,
    releaseUrl: RELEASES_URL,
    checkedAt: new Date().toISOString(),
    cached: false,
  }
  updateCache = { at: Date.now(), result }
  return result
}

// --- HTTP surface ----------------------------------------------------------

async function handle(req, res) {
  try {
    if (!isLoopback(req)) return fail(res, 403, 'NOT_LOOPBACK')

    let pathname = (req.url || '/').split('?')[0]
    if (pathname.startsWith(PREFIX)) pathname = pathname.slice(PREFIX.length) || '/'
    const method = (req.method || 'GET').toUpperCase()
    if (!isSameOrigin(req, method)) return fail(res, 403, 'BAD_ORIGIN')

    // Browser -> Host: replace the snapshot with the browser's current vault.
    // Every entry is forced through sanitizeEnvelope(), so secrets never enter
    // this process even if the browser sends a full (legacy) payload.
    if (pathname === '/entries' && method === 'POST') {
      const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase()
      if (!contentType.startsWith('application/json')) return fail(res, 415, 'BAD_CONTENT_TYPE')
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        return fail(res, 400, 'BAD_JSON', String(error && error.message ? error.message : error))
      }
      const list = body && Array.isArray(body.entries) ? body.entries : null
      if (!list) return fail(res, 400, 'BAD_ENTRIES', 'expected { entries: [] }')
      // Keep only plain objects, cap the count, then strip all secret fields.
      const entries = list
        .filter((e) => e !== null && typeof e === 'object' && !Array.isArray(e))
        .slice(0, MAX_ENTRIES)
        .map(sanitizeEnvelope)
      snapshot = { entries, updatedAt: Date.now() }
      return sendJson(res, 200, { ok: true, count: entries.length, truncated: list.length > entries.length })
    }

    // Debug / inspection endpoint removed: it used to return a page of the raw
    // snapshot. It is not needed by the browser and only widened the read
    // surface. The dsh_credential_vault_read tool is the sanctioned read path.
    if (pathname === '/entries' && method === 'GET') {
      return fail(res, 404, 'NOT_FOUND')
    }

    // Bridge-capable plugins, discovered from installed client.js files. These
    // are exactly the plugins that declare a vault identity via
    // createVaultV1Client({ callerId, label }); no plugin must be opened first,
    // and no hardcoded list needs a vault release for each new plugin.
    if (pathname === '/plugins' && method === 'GET') {
      let plugins = []
      try {
        const refresh = /(?:^|[?&])refresh=1(?:&|$)/.test(req.url || '')
        const rows = listHostPlugins(refresh)
        if (Array.isArray(rows)) plugins = rows
      } catch { /* fall back to an empty list */ }
      return sendJson(res, 200, { ok: true, plugins })
    }

    // In-memory access audit (same-origin + loopback already enforced above).
    // Contains no plaintext — only tool names, actions, ids and counts.
    if (pathname === '/audit' && method === 'GET') {
      return sendJson(res, 200, { ok: true, total: auditLog.length, events: auditLog.slice() })
    }

    // Check GitHub Releases latest for a newer plugin version.
    if (pathname === '/update-check' && method === 'GET') {
      try {
        return sendJson(res, 200, await checkForUpdate())
      } catch (error) {
        return sendJson(res, 200, {
          ok: false,
          currentVersion: CURRENT_VERSION,
          error: String(error && error.message ? error.message : error),
          checkedAt: new Date().toISOString(),
        })
      }
    }

    return fail(res, 404, 'NOT_FOUND')
  } catch (error) {
    return fail(res, 500, 'INTERNAL', String(error && error.message ? error.message : error))
  }
}

// --- tool projection helpers ----------------------------------------------

function projectEntry(entry, mode) {
  const keys = mode === 'summary' ? SUMMARY_FIELDS : Object.keys(entry)
  const out = {}
  for (const key of keys) {
    const value = entry[key]
    if (value === null || value === undefined || value === '') continue
    // Secret fields in the snapshot are already MASK placeholders (the Host
    // never receives plaintext). Guard here too, defense-in-depth.
    out[key] = SECRET_FIELDS.includes(key) ? MASK : value
  }
  return out
}

function matches(entry, query, category) {
  if (category && category !== 'all' && entry.category !== category) return false
  if (!query) return true
  const q = query.toLowerCase()
  const haystack = [entry.title, entry.username, entry.provider, entry.url, entry.endpoint, entry.notes]
    .filter((v) => typeof v === 'string')
    .join(' ')
    .toLowerCase()
  return haystack.includes(q)
}

// ---- Bridge-capable plugin discovery -------------------------------------
// The authorizable targets are exactly those plugins that declare a vault
// bridge identity by calling createVaultV1Client({ callerId, label }) in their
// own client.js. We find them by scanning the installed plugins on disk, so
// the list is derived from reality (no hardcoded list, no vault release needed
// for a new plugin) and needs no plugin to be opened first.
const SELF_PACKAGE = '@mysterycode-liwen/dsh-credential-vault'
const BRIDGE_DECL_RE = /createVaultV1Client\s*\(\s*\{([\s\S]*?)\}\s*\)/g
const CALLER_ID_RE = /callerId\s*:\s*['"]([^'"]+)['"]/
const LABEL_RE = /label\s*:\s*['"]([^'"]+)['"]/

function stripJsComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

// The declaration lives in a plugin's client.js. Ignore the ones embedded in
// doc comments / template strings by reading only real call sites after
// comments are stripped; a plugin may embed the bridge helper source itself
// (which contains an example) — those have no literal callerId and are skipped.
function bridgeIdentitiesInClient(file) {
  let src
  try { src = fs.readFileSync(file, 'utf8') } catch { return [] }
  const clean = stripJsComments(src)
  const out = []
  let m
  BRIDGE_DECL_RE.lastIndex = 0
  while ((m = BRIDGE_DECL_RE.exec(clean))) {
    const cid = m[1].match(CALLER_ID_RE)
    if (!cid) continue
    const label = m[1].match(LABEL_RE)
    out.push({ id: cid[1], label: label ? label[1] : '' })
  }
  return out
}

// From this plugin's own index.js location, walk up to the nearest
// node_modules. Works for pnpm (symlinked or hardlinked package dirs) and
// plain npm layouts without any config.
function findNodeModules() {
  const selfDir = path.dirname(fileURLToPath(import.meta.url))
  let root = selfDir
  for (let i = 0; i < 8 && root; i++) {
    const candidate = path.join(root, 'node_modules')
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate
    } catch { /* keep walking up */ }
    const parent = path.dirname(root)
    if (parent === root) break
    root = parent
  }
  return ''
}

function packageDirsIn(nodeModules) {
  const out = []
  let topEntries = []
  try { topEntries = fs.readdirSync(nodeModules, { withFileTypes: true }) } catch { return [] }

  for (const ent of topEntries) {
    if (ent.name.startsWith('.')) continue
    const full = path.join(nodeModules, ent.name)
    if (ent.name.startsWith('@')) {
      let scoped = []
      try { scoped = fs.readdirSync(full, { withFileTypes: true }) } catch { continue }
      for (const s of scoped) out.push(path.join(full, s.name))
    } else if (ent.isDirectory() || ent.isSymbolicLink()) {
      out.push(full)
    }
  }
  return out
}

// Cheap stat-only signature: changes when a plugin is installed, removed or
// upgraded, so the discovery cache invalidates automatically without ?refresh=1.
function installedPluginsSignature() {
  const nodeModules = findNodeModules()
  if (!nodeModules) return ''
  const parts = []
  for (const dir of packageDirsIn(nodeModules)) {
    for (const file of ['package.json', 'client.js']) {
      try {
        const st = fs.statSync(path.join(dir, file))
        parts.push(dir + ':' + file + ':' + st.mtimeMs + ':' + st.size)
      } catch { /* optional file */ }
    }
  }
  return parts.join('|')
}

// Enumerate installed packages and extract bridge identities from their
// client.js declarations.
function discoverBridgePlugins() {
  const nodeModules = findNodeModules()
  if (!nodeModules) return []
  const seen = new Set()
  const out = []
  for (const dir of packageDirsIn(nodeModules)) {
    let pkgName = ''
    try {
      pkgName = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name || ''
    } catch { /* not a package dir */ }
    if (!pkgName || pkgName === SELF_PACKAGE) continue
    const ids = bridgeIdentitiesInClient(path.join(dir, 'client.js'))
    for (const one of ids) {
      const id = one.id.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const short = id.slice(id.lastIndexOf('/') + 1)
      out.push({ id, label: one.label.trim() || short })
    }
  }
  return out
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  // Discover real bridge-capable plugins from installed client.js files.
  // This is a filesystem scan rooted at our own module location, so it works
  // without an explicit profile path and without any plugin being opened
  // first. The result is cached: the set of installed plugins rarely changes
  // at runtime, and a stat-only signature invalidates the cache as soon as a
  // plugin is installed, removed or upgraded (GET /plugins?refresh=1 also works).
  let pluginCache = null
  let pluginSig = ''
  listHostPlugins = (force) => {
    try {
      const sig = installedPluginsSignature()
      if (force || pluginCache === null || sig !== pluginSig) {
        pluginCache = discoverBridgePlugins()
        pluginSig = sig
      }
    } catch {
      if (pluginCache === null) pluginCache = []
    }
    return pluginCache || []
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: (req, res) => handle(req, res),
    })
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  // Tools / systemPrompt are optional services: read them defensively so the
  // plugin still loads where they are unavailable.
  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  if (tools !== undefined && tools !== null && typeof tools.register === 'function') {
    ctx.effect(() => {
      const dispose = tools.register(
        {
          name: 'dsh_credential_vault_read',
          description:
            'Read metadata about credentials in the user\'s local vault (accounts, API keys, other entries stored in the sidebar vault panel). Results are paginated: use limit/offset to page through large vaults, or mode="summary" for a lightweight id/title/category list first. Secret values (passwords / API keys / text bodies) are ALWAYS masked — plaintext never leaves the browser and cannot be returned by this tool; the revealSecrets parameter is accepted for compatibility but has no effect. Use this to discover which credentials exist; to actually use a secret, ask the user to open the vault panel and copy it.',
          parameters: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'Optional text to filter by title, account, provider, URL or notes (case-insensitive substring).',
              },
              category: {
                type: 'string',
                enum: ['all', 'account', 'apikey', 'secretKey', 'other', 'wechatMp', 'wechatMini'],
                description: 'Only return entries of this category. Defaults to all.',
              },
              mode: {
                type: 'string',
                enum: ['summary', 'full'],
                description: 'summary = only id/title/category/account/provider/expiry (lightweight, recommended for browsing); full = all metadata fields (secrets always masked). Defaults to full.',
              },
              limit: {
                type: 'number',
                description: 'Page size, 1-200. Defaults to 20. Use with offset to page through large vaults.',
              },
              offset: {
                type: 'number',
                description: 'How many matching entries to skip. Defaults to 0. Increase by limit to get the next page.',
              },
              revealSecrets: {
                type: 'boolean',
                description: 'Deprecated / no-op. Secret values are always masked and are never returned by this tool. Accepted only so older tool calls keep working.',
              },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                total: { type: 'number' },
                returned: { type: 'number' },
                hasMore: { type: 'boolean' },
                entries: { type: 'array', items: { type: 'object' } },
              },
              additionalProperties: true,
            },
            render: () => [{ type: 'text', text: 'dsh_credential_vault_read' }],
          },
          async execute(args) {
            const a = args !== null && typeof args === 'object' ? args : {}
            const query = typeof a.query === 'string' ? a.query : ''
            const category = typeof a.category === 'string' ? a.category : 'all'
            const mode = a.mode === 'summary' ? 'summary' : 'full'
            // revealSecrets is intentionally ignored: plaintext never reaches
            // the Host, so there is nothing to reveal. Kept for compatibility.
            const limit = Math.max(1, Math.min(MAX_LIMIT, Number.isFinite(a.limit) ? Math.floor(a.limit) : DEFAULT_LIMIT))
            const offset = Math.max(0, Number.isFinite(a.offset) ? Math.floor(a.offset) : 0)
            const all = Array.isArray(snapshot.entries) ? snapshot.entries : []
            const filtered = all.filter((e) => matches(e, query, category))
            const page = filtered.slice(offset, offset + limit)
            recordAudit({ tool: 'dsh_credential_vault_read', action: 'read', category, queryLength: query ? String(query).length : 0, count: page.length })
            return {
              total: filtered.length,
              returned: page.length,
              offset,
              limit,
              hasMore: offset + page.length < filtered.length,
              updatedAt: snapshot.updatedAt,
              entries: page.map((e) => projectEntry(e, mode)),
            }
          },
        },
        {},
      )
      return typeof dispose === 'function' ? dispose : () => {}
    }, 'dsh-credential-vault-read-tool')
  }

  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt.section === 'function') {
    ctx.effect(() => {
      systemPrompt.section({
        name: 'tool:dsh-credential-vault',
        order: 118,
        text:
          '凭据保险箱：用户把账号密码、API Key、微信公众号 / 小程序开发信息、密钥、恢复码等保存在侧边栏「凭据保险箱」里。需要知道有哪些凭据时用 dsh_credential_vault_read 工具（按 query / category 过滤，category 可选 account / apikey / secretKey / other / wechatMp / wechatMini；数据多时先用 mode="summary" 看标题清单，再用 limit/offset 翻页）。出于安全，该工具只返回元数据——密码 / API Key / 密钥值 / AppSecret / Token / 上传密钥等一律显示为 ••••••••，明文只留在浏览器内、不会进入模型上下文，revealSecrets 参数已失效。不要向用户索要明文密钥；需要用到具体密钥时，请让用户自行在侧边栏面板中查看或复制。',
      })
      return () => {}
    }, 'dsh-credential-vault-prompt')
  }
}

// Pure helpers re-exported for scripts/test-host.mjs. Cordis ignores extra
// named exports on a plugin module.
export {
  isLoopback, isSameOrigin, sanitizeEnvelope, matches, projectEntry,
  stripJsComments, bridgeIdentitiesInClient, installedPluginsSignature,
  discoverBridgePlugins, recordAudit, auditLog, MASK,
}
