import { assert, test } from 'orca/testing'
import { compareVersions, parseJdtArchive, parseJdtVersions, parseKotlinRelease } from './install-free.ts'

const RELEASES = `### Kotlin LSP and VSC extension releases

### v271.3588.0
- extension v0.0.162
 * [Download for macOS-arm64](https://download.jetbrains.com/language-server/kotlin-server/271.3588.0/kotlin-server-0.0.162-mac-aarch64.vsix) | checksum
 * [Download for Linux-x64](https://download.jetbrains.com/language-server/kotlin-server/271.3588.0/kotlin-server-0.0.162-linux-amd64.vsix) | checksum
 * [Download for macOS-arm64](https://download.jetbrains.com/language-server/kotlin-server/271.3588.0/kotlin-server-271.3588.0-aarch64.sit)

### v263.7084.0
 * [Download for Linux-x64](https://download.jetbrains.com/language-server/kotlin-server/263.7084.0/kotlin-server-0.0.27-linux-amd64.vsix)
`

test('parses the latest kotlin-lsp release and the platform vsix link', () => {
  const release = parseKotlinRelease(RELEASES, 'linux-amd64')
  assert.equal(release.version, '271.3588.0')
  assert.equal(release.url, 'https://download.jetbrains.com/language-server/kotlin-server/271.3588.0/kotlin-server-0.0.162-linux-amd64.vsix')
  assert.equal(parseKotlinRelease(RELEASES, 'mac-aarch64').url.endsWith('kotlin-server-0.0.162-mac-aarch64.vsix'), true)
})

test('compares dotted versions numerically', () => {
  assert.equal(compareVersions('271.3588.0', '263.7084.0') > 0, true)
  assert.equal(compareVersions('1.9.0', '1.64.0') < 0, true)
  assert.equal(compareVersions('1.64.0', '1.64.0'), 0)
  assert.equal(compareVersions('1.64', '1.64.0'), 0)
})

test('parses JDT.LS milestone versions and archive names', () => {
  const listing = "<a href='/jdtls/milestones/1.9.0'> 1.9.0</a><a href='/jdtls/milestones/1.64.0'> 1.64.0</a><a href='/jdtls/milestones/repository'> repository</a>"
  assert.deepEqual(parseJdtVersions(listing), ['1.9.0', '1.64.0'])
  assert.deepEqual(parseJdtVersions(listing).sort(compareVersions).pop(), '1.64.0')
  assert.equal(parseJdtArchive('<a href="jdt-language-server-1.64.0-202512070933.tar.gz">tar</a>'), 'jdt-language-server-1.64.0-202512070933.tar.gz')
})
