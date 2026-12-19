import { assert, test } from 'orca/testing'
import { NavigationHistory } from './history.ts'
import type { LocationSnapshot } from './types.ts'

const target = (name: string, line: number): LocationSnapshot => ({
  uri: `file:///project/${name}.kt`,
  range: { start: { line, character: 2 }, end: { line, character: 8 } }
})

test('back and forward restore locations and a new jump clears forward', () => {
  const history = new NavigationHistory()
  const source = target('Caller', 12)
  const destination = target('Service', 40)
  history.record(source)
  assert.deepEqual(history.move('back', destination), source)
  assert.deepEqual(history.move('forward', source), destination)
  history.move('back', destination)
  history.record(source)
  assert.deepEqual(history.state, { back: true, forward: false })
})
