import { assert, test } from 'orca/testing'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { crossLanguageTargets, identifierAt } from './cross-language.ts'
import type { NavigationServer } from './types.ts'

test('identifierAt reads a Java identifier at the cursor', () => {
  assert.equal(identifierAt('public interface Greeter {', { line: 0, character: 20 }), 'Greeter')
})

test('cross-language implementation verifies supertypes through the Kotlin server', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cross-language-'))
  try {
    await writeFile(path.join(root, 'DefaultGreeter.kt'), 'class DefaultGreeter : Greeter\n')
    const sourceUri = 'file:///fixture/Greeter.java'
    const server: NavigationServer = {
      async start() {},
      async sync() {},
      async semanticTokens() { return [] },
      async navigate(uri, _text, position, _kind) {
        if (position.line === 0 && position.character === 23) return [{ uri: sourceUri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } } }]
        return [{ uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 20 } } }]
      },
      async dispose() {},
      async stopServer() {}
    }
    const targets = await crossLanguageTargets('implementation', root, server, sourceUri, 'interface Greeter', { line: 0, character: 11 })
    assert.equal(targets.length, 1)
    assert.equal(targets[0].range.start.character, 6)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
