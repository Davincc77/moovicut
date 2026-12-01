/** /long author-request form: a silent button is a dead button. Golds traced by hand BEFORE the code
 *  (tests/fixtures/long-form-golds.json); the file is pinned by sha256 so a quiet edit alerts by name.
 *  The pin was computed by node AND by mechacut.studio /api/v1/hash/digest (same hex). Re-bake = new hex + a reason. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { requestGate } from '../app/utils/waitlist-form.js'

const GOLDS_FILE = 'tests/fixtures/long-form-golds.json'
const GOLDS_SHA256 = '0f84dd3f19985f68ad41b5aa22522afa581e6eb962eb7f31a9000e8154bc43b0'
const golds = JSON.parse(readFileSync(GOLDS_FILE, 'utf8'))

test('gold file is pinned', () => {
  assert.equal(createHash('sha256').update(readFileSync(GOLDS_FILE, 'utf8'), 'utf8').digest('hex'), GOLDS_SHA256)
})

for (const gold of golds.cases) {
  test(`requestGate: ${gold.name}`, () => {
    assert.deepEqual(requestGate(gold.email, gold.message), gold.gate)
  })
}

test('requestGate never judges the format: the server is the single judge', () => {
  const source = readFileSync('app/utils/waitlist-form.js', 'utf8')
  assert.doesNotMatch(source, /RegExp|\.test\(|\.match\(|'@'|"@"/)
})

test('/long shows the gold message for an empty submit, without a request, and puts focus back on the field', () => {
  const page = readFileSync('app/pages/long.vue', 'utf8')
  assert.match(page, /requestGate\(email\.value, message\.value\)/)
  assert.ok(page.includes(`t('${golds.message.email_missing}')`), 'the gold wording is the catalog key')
  assert.ok(page.includes(`t('${golds.message.message_missing}')`), 'the message-missing gold wording is the catalog key')
  assert.match(page, /messageInput\)\.value\?\.focus\(\)/)
  assert.doesNotMatch(page, /if \(!email\.value\.trim\(\)\) return/, 'the silent early return is gone')
  // The form must post to the request endpoint, not the old waitlist one.
  assert.match(page, /fetch\('\/api\/requests'/)
  assert.doesNotMatch(page, /api\/long\/waitlist/)
})
