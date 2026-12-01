import test from 'node:test'
import assert from 'node:assert/strict'
import { detectProse } from '../app/utils/prose-detect.js'

// MOO-BUG-1a : a leading negation must not become its own character,
// and it must not split a real name into a "Not X" ghost.

test('a leading negation is never a person on its own', () => {
  const d = detectProse('Not the conductor. Not the passenger. Elias Brandt is the conductor.')
  const names = (d.characters || []).map(person => person.name)
  assert.ok(!names.includes('Not'), `'Not' must not be a character: ${JSON.stringify(names)}`)
  assert.ok(names.includes('Elias Brandt'), `expected Elias Brandt in ${JSON.stringify(names)}`)
})

test('a negation in front of a real name does not create a "Not X" ghost', () => {
  const d = detectProse('Mara Voss had spent eleven years on the Aurora Line. Not Mara Voss, who had spent eleven years forgetting the war, waited at the station.')
  const names = (d.characters || []).map(person => person.name)
  assert.ok(names.includes('Mara Voss'), `expected 'Mara Voss': ${JSON.stringify(names)}`)
  assert.ok(!names.some(n => n.startsWith('Not ')), `no 'Not X' ghost: ${JSON.stringify(names)}`)
})
