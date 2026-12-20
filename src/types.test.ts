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

test('keeps external dependency uris from all supported servers', () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }
  const uris = [
    'jar:///home/user/.gradle/caches/modules-2/files-2.1/com.google.guava/guava/33.0.0-jre/hash/guava-33.0.0-jre.jar!/com/google/common/collect/ImmutableList.class',
    'jrt:///opt/jbr!/java.base/java/lang/StringBuilder.class',
    'jdt://contents/java.base/java.lang/String.class'
  ]
  const targets = normalizeLocations([
    ...uris.map((uri) => ({ uri, range })),
    { targetUri: uris[0], targetRange: range, targetSelectionRange: range }
  ])
  assert.deepEqual(targets.map((target) => target.uri), uris)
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
