import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRateLimiter, handleAgentHttp, isAgentPath, isLimitedPath, publicOrigin, clientAddress, readLimitedBody } from './agent-api.mjs'
import { createCounterShutdown, createVisitStore, visitCounterPath, tokensMatch } from './visits.mjs'
import { createWaitlistStore } from './waitlist.mjs'
import { createRequestStore, requestStorePath } from './request-store.mjs'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8'
}

// Durcissement 23-11 : le site est 100% same-origin (aucun iframe, aucune
// police externe) sauf le beacon Cloudflare Insights. unsafe-inline est
// requis par le payload Nuxt inline dans index.html.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests"
].join('; ')

const SECURITY = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': CSP,
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'
}

export function resolveStaticRoot(env = process.env, root = rootDir) {
  if (env.STATIC_ROOT) return resolve(env.STATIC_ROOT)
  const generated = join(root, '.output', 'public')
  if (existsSync(join(generated, 'index.html'))) return generated
  const dist = join(root, 'dist')
  if (existsSync(join(dist, 'index.html'))) return dist
  return generated
}

const LOCALES = new Set(['en', 'zh', 'zh-Hans', 'ru', 'de', 'fr', 'ja', 'it', 'ko', 'es', 'pt', 'tr'])
const STUDIO_PATHS = new Set([
  '/dashboard/ai-video/home',
  '/pricing',
  '/profile',
  '/developers',
  '/login',
  '/signin',
  '/auth',
  '/auth/login',
  '/auth/signin',
  '/auth/callback',
  '/desktop'
])
const KEPT_PAGES = new Set(['privacy', 'terms', 'content-policy', 'faq', 'studio', 'agents', 'credits', 'readme'])

function withoutTrailingSlash(pathname) {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1)
  return pathname || '/'
}

export function legacyRedirectTarget(pathname, search = '') {
  let path = pathname || '/'
  let fromShotboard = false
  if (path === '/shotboard' || path === '/shotboard/') {
    path = '/'
    fromShotboard = true
  } else if (path.startsWith('/shotboard/')) {
    path = path.slice('/shotboard'.length) || '/'
    fromShotboard = true
  }
  const normalized = withoutTrailingSlash(path)
  let target = ''
  if (STUDIO_PATHS.has(normalized)) target = '/studio'
  else {
    const parts = normalized.split('/').filter(Boolean)
    if (parts.length && LOCALES.has(parts[0])) {
      const rest = `/${parts.slice(1).join('/')}`
      if (parts.length === 1) target = '/'
      else if (STUDIO_PATHS.has(rest)) target = '/studio'
      else if (parts.length === 2 && KEPT_PAGES.has(parts[1])) target = `/${parts[1]}`
    }
  }
  if (!target && fromShotboard) target = normalized
  if (!target || (!fromShotboard && withoutTrailingSlash(pathname) === target)) return ''
  return `${target}${search || ''}`
}

export function legacyShotboardTarget(pathname, search = '') {
  return legacyRedirectTarget(pathname, search)
}

function insideRoot(root, candidate) {
  const file = resolve(candidate)
  if (file !== root && !file.startsWith(root + sep)) return ''
  if (existsSync(file) && statSync(file).isFile()) return file
  return ''
}

export function staticFile(staticRoot, urlPath) {
  let decoded
  try { decoded = decodeURIComponent(String(urlPath || '/').split('?')[0]) } catch { return '' }
  if (decoded.includes('\0')) return ''
  const relative = decoded.replace(/^\/+/, '')
  if (relative.split('/').includes('..')) return ''
  const root = resolve(staticRoot)
  const extension = extname(relative)
  const candidates = []
  if (relative) candidates.push(join(root, relative))
  if (!extension) {
    candidates.push(join(root, relative, 'index.html'))
    if (relative) candidates.push(join(root, `${relative}.html`))
  }
  for (const candidate of candidates) {
    const file = insideRoot(root, candidate)
    if (file) return file
  }
  return ''
}

function send(response, status, headers, body, method) {
  response.writeHead(status, headers)
  response.end(method === 'HEAD' ? undefined : body)
}

function cacheControl(file, root) {
  const relative = file.slice(root.length)
  if (relative.includes(`${sep}_nuxt${sep}`)) return 'public, max-age=31536000, immutable'
  if (extname(file) === '.html') return 'no-cache'
  if (relative.includes(`${sep}media${sep}`) || relative.includes(`${sep}brand${sep}`)) return 'public, max-age=2592000'
  return 'public, max-age=3600'
}

export function createProdServer({ staticRoot, logger = () => {}, limiter = createRateLimiter(), visits = createVisitStore({}), waitlist = createWaitlistStore({}), requests = createRequestStore({}), adminToken = '' } = {}) {
  const root = resolve(staticRoot)
  return createServer(async (request, response) => {
    let url
    try { url = new URL(request.url || '/', 'http://localhost') } catch {
      send(response, 400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }, 'Bad request', request.method)
      return
    }
    const { pathname, search } = url
    logger(`${request.method} ${pathname}`)
    // Ne jamais renvoyer le shell SPA pour les chemins en points (probing .env,
    // .git, .aws…). .well-known reste servi (ACME/security.txt).
    if (pathname !== '/.well-known' && pathname.split('/').some(seg => seg.startsWith('.') && seg.length > 1 && !seg.startsWith('.well-known'))) {
      send(response, 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }, 'Not found', request.method)
      return
    }
    if (isLimitedPath(pathname) && request.method !== 'OPTIONS' && !limiter.allow(clientAddress(request.headers, request.socket?.remoteAddress))) {
      send(response, 429, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '60', ...SECURITY }, JSON.stringify({ error: 'rate_limited', message: 'Too many requests from this address. Try again in a minute.' }), request.method)
      return
    }
    if (isAgentPath(pathname)) {
      await handleAgentHttp(request, response, { pathname, searchParams: url.searchParams, origin: publicOrigin(request.headers), limiter: { allow: () => true } })
      return
    }
    if (pathname === '/api/long/waitlist') {
      const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }
      if (request.method !== 'POST') {
        send(response, 405, jsonHeaders, JSON.stringify({ error: 'method_not_allowed' }), request.method)
        return
      }
      let text = ''
      try { text = await readLimitedBody(request, 4096) || '' } catch {
        send(response, 413, jsonHeaders, JSON.stringify({ error: 'too_large' }), request.method)
        return
      }
      const parsed = waitlist.parseBody(text)
      if (parsed.status) {
        send(response, parsed.status, jsonHeaders, JSON.stringify({ error: parsed.status === 413 ? 'too_large' : 'invalid_json' }), request.method)
        return
      }
      const result = await waitlist.add(parsed.email, parsed.website)
      if (result.ok) {
        send(response, 200, jsonHeaders, JSON.stringify({ ok: true, duplicate: result.duplicate }), request.method)
      } else {
        send(response, result.status, jsonHeaders, JSON.stringify({ error: result.status === 429 ? 'rate_limited' : result.status === 507 ? 'waitlist_full' : 'invalid_email' }), request.method)
      }
      return
    }
    if (pathname === '/api/requests') {
      const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }
      if (request.method !== 'POST') {
        send(response, 405, jsonHeaders, JSON.stringify({ error: 'method_not_allowed' }), request.method)
        return
      }
      let text = ''
      try { text = await readLimitedBody(request, 4096) || '' } catch {
        send(response, 413, jsonHeaders, JSON.stringify({ error: 'too_large' }), request.method)
        return
      }
      const parsed = requests.parseBody(text)
      if (parsed.status) {
        send(response, parsed.status, jsonHeaders, JSON.stringify({ error: parsed.status === 413 ? 'too_large' : 'invalid_json' }), request.method)
        return
      }
      const result = await requests.add({ email: parsed.email, message: parsed.message, website: parsed.website })
      if (result.ok) {
        send(response, 200, jsonHeaders, JSON.stringify({ ok: true, id: result.id }), request.method)
      } else {
        send(response, result.status, jsonHeaders, JSON.stringify({ error: result.status === 429 ? 'rate_limited' : result.status === 507 ? 'request_log_full' : result.reason === 'missing_message' ? 'missing_message' : 'invalid_email' }), request.method)
      }
      return
    }
    if (pathname === '/api/admin/requests') {
      const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        send(response, 405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD', 'cache-control': 'no-store', ...SECURITY }, 'Method not allowed', request.method)
        return
      }
      const auth = String(request.headers['x-admin-token'] || '')
      if (!tokensMatch(auth, adminToken)) {
        send(response, 401, jsonHeaders, JSON.stringify({ error: 'unauthorized' }), request.method)
        return
      }
      send(response, 200, jsonHeaders, JSON.stringify({ total: requests.total(), persistent: requests.persistent(), requests: requests.list() }), request.method)
      return
    }
    if (pathname === '/api/visits') {
      const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }
      if (request.method === 'GET' || request.method === 'HEAD') {
        send(response, 200, jsonHeaders, JSON.stringify(visits.publicTotal()), request.method)
        return
      }
      if (request.method === 'POST') {
        let payload = {}
        try { payload = JSON.parse(await readLimitedBody(request, 4096) || '{}') } catch {
          send(response, 400, jsonHeaders, JSON.stringify({ error: 'invalid_json' }), request.method)
          return
        }
        const result = visits.record({
          address: clientAddress(request.headers, request.socket?.remoteAddress),
          userAgent: request.headers['user-agent'] || '',
          path: payload.path,
          referrer: payload.referrer,
          purpose: `${request.headers.purpose || ''} ${request.headers['sec-purpose'] || ''}`,
          webdriver: payload.webdriver
        })
        send(response, 200, jsonHeaders, JSON.stringify(result), request.method)
        return
      }
      send(response, 405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD, POST', 'cache-control': 'no-store', ...SECURITY }, 'Method not allowed', request.method)
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      send(response, 405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD', 'cache-control': 'no-store', ...SECURITY }, 'Method not allowed', request.method)
      return
    }
    if (pathname === '/healthz') {
      send(response, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...SECURITY }, 'ok', request.method)
      return
    }
    const redirect = legacyRedirectTarget(pathname, search)
    if (redirect) {
      send(response, 301, { location: redirect, 'cache-control': 'no-store', ...SECURITY }, '', request.method)
      return
    }
    let file = staticFile(root, pathname)
    if (!file) {
      const extension = extname(pathname)
      if (pathname.startsWith('/_nuxt/') || (extension && extension !== '.html')) {
        send(response, 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', ...SECURITY }, 'Not found', request.method)
        return
      }
      file = staticFile(root, '/200.html') || staticFile(root, '/index.html')
    }
    if (!file) {
      send(response, 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', ...SECURITY }, 'Not found', request.method)
      return
    }
    const type = TYPES[extname(file).toLowerCase()] || 'application/octet-stream'
    response.writeHead(200, { 'content-type': type, 'cache-control': cacheControl(file, root), ...SECURITY })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    const stream = createReadStream(file)
    stream.on('error', () => {
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY })
      response.end()
    })
    stream.pipe(response)
  })
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const staticRoot = resolveStaticRoot()
  const counterFile = visitCounterPath()
  const visits = createVisitStore({ filePath: counterFile })
  const waitlist = createWaitlistStore({ filePath: process.env.LONG_WAITLIST_FILE || '/data/long-waitlist.json' })
  const requests = createRequestStore({ filePath: requestStorePath() })
  const adminToken = process.env.REQUEST_ADMIN_TOKEN || ''
  const server = createProdServer({ staticRoot, visits, waitlist, requests, adminToken })
  const shutdown = createCounterShutdown(visits, { close: callback => server.close(callback) })
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  const port = Number(process.env.PORT || 3000)
  server.listen(port, () => {
    console.log(`Moovicut listening on ${port}, serving ${staticRoot}. Visit storage: ${visits.persistent() ? counterFile : 'memory until the /data volume is mounted'}.`)
  })
}
