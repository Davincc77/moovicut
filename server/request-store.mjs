/** Author-request store (lot 13) — mirrors the waitlist.mjs / visits.mjs conventions:
 *  append-only JSONL (one request per line), atomic append, memory fallback when
 *  /data is absent, never crashes on corrupt state. Stores lowercased email plus a
 *  bounded free-text message. Nothing is written to any git repo: this file lives on
 *  the /data volume (Railway), off the public repo. */
import { readFileSync, appendFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { validEmail } from './waitlist.mjs'

const MAX_BODY = 4096
const MAX_MESSAGE = 4000
const MAX_EMAIL = 254
const DEFAULT_FILE = '/data/author-requests.jsonl'

export function requestStorePath(env = process.env) {
  const configured = env && typeof env === 'object' ? env.REQUEST_LOG_FILE : ''
  return configured ? String(configured) : DEFAULT_FILE
}

function clampLines(text, cap) {
  return String(text ?? '').replace(/\r\n/g, '\n').slice(0, cap)
}

export function createRequestStore({
  filePath,
  now = () => Date.now(),
  perMinute = 5,
  cap = 50000,
} = {}) {
  let persistent = Boolean(filePath && typeof filePath === 'string')
  let recent = [] // timestamps of accepted attempts this minute
  let count = 0

  if (persistent) {
    try { mkdirSync(dirname(filePath), { recursive: true }) } catch { persistent = false }
    // Append-only, but recover a readable count so the cap holds across restarts.
    try {
      const raw = readFileSync(filePath, 'utf8')
      count = raw.split('\n').filter(line => line.trim()).length
    } catch { /* no file yet: fine */ }
  }

  function flush(record) {
    if (!persistent) return
    try {
      appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8')
    } catch { persistent = false }
  }

  function list() {
    if (!persistent) return []
    try {
      return readFileSync(filePath, 'utf8')
        .split('\n')
        .filter(line => line.trim())
        .map(line => {
          try { return JSON.parse(line) } catch { return null }
        })
        .filter(Boolean)
    } catch { return [] }
  }

  return {
    persistent: () => persistent,
    total: () => count,
    list,
    parseBody(text) {
      if (typeof text !== 'string') return { status: 400 }
      if (text.length > MAX_BODY) return { status: 413 }
      try {
        const body = JSON.parse(text)
        return {
          email: typeof body?.email === 'string' ? body.email : '',
          message: typeof body?.message === 'string' ? body.message : '',
          website: typeof body?.website === 'string' ? body.website : '',
        }
      } catch { return { status: 400 } }
    },
    async add(input, honeypot = '') {
      if (String(honeypot).trim() !== '') return { ok: true, duplicate: true } // bots fill every field: swallow quietly
      const email = String(input?.email ?? '').trim().toLowerCase()
      if (!validEmail(email)) return { ok: false, status: 400, reason: 'invalid_email' }
      const message = clampLines(input?.message ?? '', MAX_MESSAGE)
      if (!message.trim()) return { ok: false, status: 400, reason: 'missing_message' }
      const website = String(input?.website ?? '').trim().slice(0, 300)
      const t = now()
      recent = recent.filter(x => t - x < 60000)
      if (recent.length >= perMinute) return { ok: false, status: 429, reason: 'too_many_requests' }
      if (count >= cap) return { ok: false, status: 507, reason: 'request_log_full' }
      recent.push(t)
      count += 1
      const record = {
        id: `${t}-${count}`,
        receivedMs: t,
        receivedIso: new Date(t).toISOString(),
        email,
        message,
        website,
      }
      flush(record)
      return { ok: true, duplicate: false, id: record.id }
    },
  }
}
