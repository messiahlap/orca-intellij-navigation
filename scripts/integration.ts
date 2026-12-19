import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { IntelliJLsp } from '../src/intellij-lsp.ts'
import type { NavigationKind, Position, Target } from '../src/types.ts'

const serverPath = process.env.INTELLIJ_SERVER_PATH
if (!serverPath) throw new Error('Set INTELLIJ_SERVER_PATH to the IntelliJ LSP bin/intellij-server executable')
if (process.env.INTELLIJ_ACCEPT_EULA !== '1') throw new Error('Read the server EULA.txt and set INTELLIJ_ACCEPT_EULA=1 to run this integration test')

async function document(root: string, relative: string): Promise<{ uri: string; text: string }> {
  const file = path.join(root, relative)
  return { uri: pathToFileURL(file).href, text: await readFile(file, 'utf8') }
}
function at(text: string, symbol: string, occurrence = 0): Position {
  let index = -1
  for (let i = 0; i <= occurrence; i++) index = text.indexOf(symbol, index + 1)
  assert.ok(index >= 0, `Missing ${symbol} occurrence ${occurrence}`)
  const before = text.slice(0, index).split('\n')
  return { line: before.length - 1, character: before.at(-1)!.length + Math.min(2, symbol.length - 1) }
}
async function navigate(server: IntelliJLsp, doc: { uri: string; text: string }, position: Position, kind: NavigationKind): Promise<Target[]> {
  let last: Target[] = []
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    last = await server.navigate(doc.uri, doc.text, position, kind)
    if (last.length) return last
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  throw new Error(`${kind} returned no locations after project import`)
}
function ends(targets: Target[], suffix: string): void {
  assert.ok(targets.some((target) => decodeURIComponent(target.uri).endsWith(suffix)), `Expected ${suffix}; got ${targets.map((target) => target.uri).join(', ')}`)
}

async function checkProject(fixture: string, jdkReference: string): Promise<void> {
  const root = path.resolve('fixtures', fixture)
  const logs: string[] = []
  const server = new IntelliJLsp({
    root,
    serverPath: serverPath!,
    acceptEula: true,
    projectJavaHome: process.env.INTELLIJ_PROJECT_JAVA_HOME,
    log: (message) => { logs.push(message); console.error(`[${fixture}] ${message}`) }
  })
  try {
    const caller = await document(root, 'src/main/kotlin/fixture/Caller.kt')
    ends(await navigate(server, caller, at(caller.text, 'JavaBridge'), 'definition'), 'JavaBridge.java')
    console.log(`PASS ${fixture}: Kotlin -> Java definition`)

    const javaCaller = await document(root, 'src/main/java/fixture/JavaCaller.java')
    ends(await navigate(server, javaCaller, at(javaCaller.text, 'DefaultGreeter'), 'definition'), 'DefaultGreeter.kt')
    console.log(`PASS ${fixture}: Java -> Kotlin definition`)

    const greeter = await document(root, 'src/main/java/fixture/Greeter.java')
    ends(await navigate(server, greeter, at(greeter.text, 'greet'), 'implementation'), 'DefaultGreeter.kt')
    console.log(`PASS ${fixture}: Java interface -> Kotlin implementation`)

    const kotlin = await document(root, 'src/main/kotlin/fixture/DefaultGreeter.kt')
    const references = await navigate(server, kotlin, at(kotlin.text, 'DefaultGreeter'), 'references')
    ends(references, 'JavaCaller.java')
    ends(references, 'Caller.kt')
    console.log(`PASS ${fixture}: mixed Kotlin/Java references`)

    ends(await navigate(server, kotlin, at(kotlin.text, 'DefaultGreeter'), 'implementation'), 'ReversingGreeter.kt')
    console.log(`PASS ${fixture}: open Kotlin class -> Kotlin subclass implementation`)

    const semantic = await server.semanticTokens(kotlin.uri, kotlin.text)
    assert.ok(semantic.some((span) => span.type === 'class' && kotlin.text.slice(span.from, span.from + span.length) === 'DefaultGreeter'), `Expected IntelliJ class semantic token for DefaultGreeter; got ${JSON.stringify(semantic)}`)
    console.log(`PASS ${fixture}: IntelliJ semantic class tokens`)
    const constant = semantic.find((span) => kotlin.text.slice(span.from, span.from + span.length) === 'FIXTURE_LIMIT')
    assert.ok(constant && (constant.modifiers.some((modifier) => ['const', 'constant'].includes(modifier)) || (constant.modifiers.includes('readonly') && constant.modifiers.includes('static'))), `Expected const modifiers for FIXTURE_LIMIT; got ${JSON.stringify(constant)}`)
    console.log(`PASS ${fixture}: IntelliJ semantic constant modifiers`)

    const selected = logs.find((message) => message.startsWith('JDK: selected '))
    assert.ok(selected?.includes('from .idea') && selected.includes(`(${jdkReference})`), `Expected automatic .idea JDK ${jdkReference}; got ${selected ?? 'no selection log'}`)
    const selectedHome = selected!.match(/^JDK: selected (.+) from /)?.[1]
    const serverLogPath = logs.map((message) => message.match(/Log file: (.*)/)?.[1]).find(Boolean)
    assert.ok(selectedHome && serverLogPath, 'Missing JDK home or server log path')
    const serverLog = await readFile(serverLogPath, 'utf8')
    assert.ok(serverLog.includes(selectedHome), `IntelliJ server log does not confirm project JDK ${selectedHome}`)
    console.log(`PASS ${fixture}: automatic project JDK ${selected}; confirmed by IntelliJ server log`)

    await server.dispose()
    const reconnected = new IntelliJLsp({
      root,
      serverPath: serverPath!,
      acceptEula: true,
      projectJavaHome: process.env.INTELLIJ_PROJECT_JAVA_HOME,
      log: (message) => console.error(`[${fixture}] ${message}`)
    })
    const started = Date.now()
    ends(await reconnected.navigate(caller.uri, caller.text, at(caller.text, 'JavaBridge'), 'definition'), 'JavaBridge.java')
    console.log(`PASS ${fixture}: warm reconnect with persistent indexes (${Date.now() - started}ms)`)
    await reconnected.stopServer()
  } finally { await server.stopServer() }
}

await checkProject('mixed', 'homebrew-25')
await checkProject('mixed21', 'temurin-21.0.8')
