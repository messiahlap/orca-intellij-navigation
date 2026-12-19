import { assert, test } from 'orca/testing'
import { methodDeclarations, sourcePreview, supertypePositions } from './candidates.ts'
import type { Range } from './types.ts'

const range = (line: number): Range => ({ start: { line, character: 6 }, end: { line, character: 12 } })

test('preview extracts the whole method block with 10 lines of context', () => {
  const text = ['class Service {', '  fun call() {', '    println("a")', '    println("b")', '  }', '  fun other() {', '  }', '}'].join('\n')
  const preview = sourcePreview(text, range(1), 'Service.kt')
  assert.equal(preview.text, text)
  assert.equal(preview.firstLine, 0)
  assert.deepEqual(preview.range.start, { line: 1, character: 6 })
})

test('preview includes annotations and handles expression bodies without braces', () => {
  const text = Array.from({ length: 40 }, (_, index) => `fun f${index}() = ${index}`)
  text[19] = '@Deprecated("old")'
  const preview = sourcePreview(text.join('\n'), range(20), 'Answer.kt')
  assert.equal(preview.firstLine, 9)
  assert.equal(preview.text.split('\n').length, 22)
  assert.equal(preview.text.split('\n')[10], '@Deprecated("old")')
  assert.deepEqual(preview.range.start, { line: 11, character: 6 })
})

test('supertypePositions finds Kotlin supertypes and skips constructor arguments', () => {
  const text = 'class DefaultGreeter(val prefix: String) : Greeter, fixture.Marker() {'
  const positions = supertypePositions(text, { line: 0, character: 6 })
  assert.deepEqual(positions, [
    { line: 0, character: text.indexOf('Greeter,') },
    { line: 0, character: text.indexOf('Marker') }
  ])
})

test('methodDeclarations finds Kotlin and Java declarations and ignores calls', () => {
  const kotlin = ['interface Greeter {', '  fun greet(): String', '}', 'fun caller() {', '  greet()', '}'].join('\n')
  assert.deepEqual(methodDeclarations(kotlin, 'greet'), [{ start: { line: 1, character: 6 }, end: { line: 1, character: 11 } }])
  const java = ['public interface Greeter {', '  String greet();', '}', 'class Caller {', '  void run() {', '    greeter.greet();', '  }', '}'].join('\n')
  assert.deepEqual(methodDeclarations(java, 'greet'), [{ start: { line: 1, character: 9 }, end: { line: 1, character: 14 } }])
})

test('supertypePositions handles Java extends/implements and rejects plain classes', () => {
  const text = 'public class JavaBridge extends Base implements Marker, java.io.Serializable {'
  const positions = supertypePositions(text, { line: 0, character: 13 })
  assert.deepEqual(positions, [
    { line: 0, character: text.indexOf('Base') },
    { line: 0, character: text.indexOf('Marker') },
    { line: 0, character: text.indexOf('Serializable') }
  ])
  assert.deepEqual(supertypePositions('class Plain {', { line: 0, character: 6 }), [])
})
