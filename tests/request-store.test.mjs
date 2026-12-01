/** Author-request store unit tests (lot 13). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequestStore } from '../server/request-store.mjs'

const dir = () => mkdtempSync(join(tmpdir(), 'requests-'))

test('add persists a JSONL record with email + message', async () => {
  const file = join(dir(), 'author-requests.jsonl')
  let t = 1000
  const store = createRequestStore({ filePath: file, now: () => t })
  const r = await store.add({ email: 'Ada@Example.com', message: 'Add sticker rendering please' })
  assert.equal(r.ok, true)
  assert.ok(r.id)
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  const rec = JSON.parse(lines[0])
  assert.equal(rec.email, 'ada@example.com')
  assert.equal(rec.message, 'Add sticker rendering please')
  assert.equal(rec.receivedMs, 1000)
})

test('missing message is rejected with missing_message', async () => {
  const store = createRequestStore({ filePath: join(dir(), 'r.jsonl') })
  const r = await store.add({ email: 'a@b.co', message: '   ' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'missing_message')
  assert.equal(r.status, 400)
})

test('invalid email rejected', async () => {
  const store = createRequestStore({ filePath: join(dir(), 'r.jsonl') })
  const r = await store.add({ email: 'nope', message: 'hi' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'invalid_email')
})

test('honeypot swallowed quietly, nothing written', async () => {
  const file = join(dir(), 'r.jsonl')
  const store = createRequestStore({ filePath: file })
  const r = await store.add({ email: 'a@b.co', message: 'hi' }, 'bot-filled')
  assert.equal(r.ok, true)
  assert.equal(r.duplicate, true)
  assert.equal(store.total(), 0)
})

test('message truncated to cap', async () => {
  const file = join(dir(), 'r.jsonl')
  const store = createRequestStore({ filePath: file })
  const r = await store.add({ email: 'a@b.co', message: 'x'.repeat(9000) })
  assert.equal(r.ok, true)
  const rec = JSON.parse(readFileSync(file, 'utf8').trim().split('\n')[0])
  assert.equal(rec.message.length, 4000)
})

test('rate limit: >5 per minute gets 429', async () => {
  const file = join(dir(), 'r.jsonl')
  let t = 0
  const store = createRequestStore({ filePath: file, now: () => t, perMinute: 5 })
  for (let i = 0; i < 5; i++) assert.equal((await store.add({ email: `p${i}@ex.io`, message: 'msg' })).ok, true)
  const blocked = await store.add({ email: 'p99@ex.io', message: 'msg' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.status, 429)
  t += 61000
  assert.equal((await store.add({ email: 'later@ex.io', message: 'msg' })).ok, true)
})

test('cap 507 when full', async () => {
  const file = join(dir(), 'r.jsonl')
  let t = 0
  const store = createRequestStore({ filePath: file, now: () => t, perMinute: 1000, cap: 2 })
  await store.add({ email: 'a@ex.io', message: 'm' }); t += 1
  await store.add({ email: 'b@ex.io', message: 'm' }); t += 1
  const full = await store.add({ email: 'c@ex.io', message: 'm' })
  assert.equal(full.ok, false)
  assert.equal(full.status, 507)
})

test('count recovers across restarts from existing file', async () => {
  const file = join(dir(), 'r.jsonl')
  const store = createRequestStore({ filePath: file })
  await store.add({ email: 'a@ex.io', message: 'one' })
  // New store on the same file must know its count.
  const reopened = createRequestStore({ filePath: file })
  assert.equal(reopened.total(), 1)
})

test('oversized body rejected before parse', () => {
  const store = createRequestStore({ filePath: join(dir(), 'r.jsonl') })
  assert.equal(store.parseBody('x'.repeat(5000)).status, 413)
  assert.equal(store.parseBody('{"email":"a@b.co","message":"hi"}').email, 'a@b.co')
  assert.equal(store.parseBody('{"email":"a@b.co","message":"hi"}').message, 'hi')
  assert.equal(store.parseBody('nope{').status, 400)
})
