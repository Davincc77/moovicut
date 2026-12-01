/** /long : page Moovicut Long — rendu, formulaire de demande auteur contre le vrai store. */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extname, normalize } from 'node:path'
import assert from 'node:assert/strict'
import playwright from 'playwright'
import { createRequestStore } from '../server/request-store.mjs'

const { chromium } = playwright
const root = new URL('../.output/public/', import.meta.url)
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' }

const requestFile = join(mkdtempSync(join(tmpdir(), 'long-e2e-')), 'author-requests.jsonl')
const requests = createRequestStore({ filePath: requestFile, perMinute: 5 })

function fileFor (urlPath) {
  const clean = decodeURIComponent((urlPath || '/').split('?')[0])
  const relative = normalize(clean).replace(/^(\.\.[/\\])+/, '')
  const path = join(root.pathname, relative)
  return extname(path) ? path : join(path, 'index.html')
}

const server = createServer(async (request, response) => {
  if (request.url === '/api/requests' && request.method === 'POST') {
    let text = ''
    for await (const chunk of request) text += chunk
    const parsed = requests.parseBody(text)
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    if (parsed.status) { response.writeHead(parsed.status, headers); response.end(JSON.stringify({ error: 'invalid_json' })); return }
    const result = await requests.add({ email: parsed.email, message: parsed.message, website: parsed.website })
    response.writeHead(result.ok ? 200 : result.status, headers)
    response.end(JSON.stringify(result.ok ? { ok: true, id: result.id } : { error: result.status === 429 ? 'rate_limited' : result.status === 507 ? 'request_log_full' : result.reason === 'missing_message' ? 'missing_message' : 'invalid_email' }))
    return
  }
  try {
    const body = await readFile(fileFor(request.url))
    response.writeHead(200, { 'content-type': types[extname(fileFor(request.url))] || 'application/octet-stream' })
    response.end(body)
  } catch {
    response.writeHead(404)
    response.end('Not found')
  }
})

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ bypassCSP: true })
  await page.goto(`${base}/long/`, { waitUntil: 'networkidle' })

  const h1 = await page.locator('h1').first().innerText()
  assert.match(h1, /whole novel/i, `h1: ${h1}`)
  assert.ok((await page.locator('text=How it works').count()) >= 1)

  // A message field exists and is required by the client-side gate.
  assert.ok((await page.locator('#long-message').count()) === 1, 'a message textarea is present')

  // empty submit -> named reason, focus back on the email field, and NOT a byte on the wire
  let requestCalls = 0
  page.on('request', r => { if (r.url().endsWith('/api/requests')) requestCalls++ })
  await page.click('button[type=submit]')
  await page.waitForSelector('p[role=alert]', { timeout: 5000 })
  assert.equal((await page.locator('p[role=alert]').innerText()).trim(), 'Enter your email first.')
  assert.equal(requestCalls, 0, 'the client-side gate must not reach the server')
  assert.ok(await page.evaluate(() => document.activeElement?.id === 'long-email'), 'focus goes back to the email field')

  // email present, message empty -> message_missing reason, focus on the textarea
  await page.fill('#long-email', 'writer@example.com')
  await page.click('button[type=submit]')
  await page.waitForSelector('p[role=alert]', { timeout: 5000 })
  assert.equal((await page.locator('p[role=alert]').innerText()).trim(), 'Please say a few words about your project.')
  assert.equal(requestCalls, 0, 'still no byte on the wire')
  assert.ok(await page.evaluate(() => document.activeElement?.id === 'long-message'), 'focus goes back to the message field')

  // invalid email -> inline error, store untouched
  await page.fill('#long-email', 'not-an-email')
  await page.fill('#long-message', 'A full novel about a lighthouse keeper.')
  await page.click('button[type=submit]')
  await page.waitForSelector('p[role=alert]', { timeout: 5000 })
  const err = await page.locator('p[role=alert]').innerText()
  assert.match(err, /email/i, `error: ${err}`)
  assert.equal(requests.total(), 0)

  // valid email + message -> confirmation + store contains it
  await page.fill('#long-email', 'writer@example.com')
  await page.fill('#long-message', 'A full novel about a lighthouse keeper.')
  await page.click('button[type=submit]')
  await page.waitForSelector('p.long-ok', { timeout: 5000 })
  const ok = await page.locator('p.long-ok').innerText()
  assert.match(ok, /request is in/i, `ok: ${ok}`)
  assert.equal(requests.total(), 1)
  const recs = requests.list()
  assert.equal(recs[0].email, 'writer@example.com')
  assert.equal(recs[0].message, 'A full novel about a lighthouse keeper.')

  // link to the free demo exists
  assert.ok((await page.locator('a:has-text("free story demo")').count()) >= 1)

  // PT locale serves too
  const pt = await browser.newPage({ bypassCSP: true })
  await pt.goto(`${base}/long/?lang=pt`, { waitUntil: 'networkidle' })
  const h1pt = await pt.locator('h1').first().innerText()
  assert.match(h1pt, /romance|romance|romanc|roman/i, `pt h1: ${h1pt}`)
  await pt.close()
} finally {
  await browser.close()
  server.close()
}
console.log('long-page e2e ok')
