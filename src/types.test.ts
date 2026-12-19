import { assert, test } from 'orca/testing'
import { normalizeLocations } from './types.ts'
import { sourcePreview } from './candidates.ts'

test('normalizes Location and LocationLink results and removes duplicates', () => {
  const range = { start: { line: 2, character: 3 }, end: { line: 2, character: 9 } }
  const targets = normalizeLocations([
    { uri: 'file:///fixture/Service.kt', range },
    { targetUri: 'file:///fixture/Service.kt', targetRange: range, targetSelectionRange: range },
    { uri: 'file:///fixture/Other.java', range }
  ])
  assert.equal(targets.length, 2)
  assert.equal(targets[0].range.start.line, 2)
})

test('candidate preview is read-only source text with adjusted coordinates', () => {
  const range = { start: { line: 20, character: 4 }, end: { line: 20, character: 10 } }
  const preview = sourcePreview(Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'), range, 'Service.kt')
  assert.equal(preview.firstLine, 10)
  assert.equal(preview.range.start.line, 10)
  assert.equal(preview.text.split('\n')[0], 'line 10')
  assert.equal(preview.text.split('\n')[10], 'line 20')
  assert.equal(preview.path, 'Service.kt')
})
