import type { Position, Preview, Range, Target } from './types.ts'

export function sourcePreview(text: string, range: Range, file: string): Preview {
  const lines = text.split(/\r?\n/)
  let firstLine = Math.max(0, Math.min(range.start.line, lines.length - 1))
  while (firstLine > 0 && /^\s*@/.test(lines[firstLine - 1])) firstLine--
  const declaration = range.start.line
  let lastLine = Math.min(lines.length, Math.max(range.end.line + 1, declaration + 1))
  let openLine = -1
  let openCharacter = -1
  for (let line = declaration; line < Math.min(lines.length, declaration + 10); line++) {
    const character = lines[line].indexOf('{')
    if (character >= 0) { openLine = line; openCharacter = character; break }
  }
  if (openLine >= 0) {
    let depth = 0
    let closed = false
    for (let line = openLine; line < lines.length && !closed; line++) {
      const from = line === openLine ? openCharacter : 0
      for (let character = from; character < lines[line].length; character++) {
        if (lines[line][character] === '{') depth++
        else if (lines[line][character] === '}') {
          depth--
          if (depth === 0) { lastLine = line + 1; closed = true; break }
        }
      }
    }
  }
  if (lastLine - firstLine > 300) lastLine = firstLine + 300
  firstLine = Math.max(0, firstLine - 10)
  lastLine = Math.min(lines.length, lastLine + 10)
  return {
    path: file,
    text: lines.slice(firstLine, lastLine).join('\n').slice(0, 150_000),
    firstLine,
    range: {
      start: { ...range.start, line: range.start.line - firstLine },
      end: { ...range.end, line: range.end.line - firstLine }
    }
  }
}

export function filterTargets(targets: Target[], labels: Map<string, string>, query: string): Target[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  return targets.filter((target) => words.every((word) => `${labels.get(target.uri) ?? ''} ${target.uri}`.toLowerCase().includes(word)))
}

export function methodDeclarations(text: string, name: string): Range[] {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return []
  const lines = text.split(/\r?\n/)
  const declaration = new RegExp(`(?:\\bfun\\s+(?:<[^>]+>\\s+)?(?:[\\w$.<>?]+\\.)?|(?:^|\\s)(?:[\\w$@<>,.\\[\\]?]+\\s+)+)(${name})\\s*\\(`)
  const ranges: Range[] = []
  for (let line = 0; line < lines.length; line++) {
    const match = declaration.exec(lines[line])
    if (!match || match[1] !== name) continue
    const character = match.index + match[0].lastIndexOf(name)
    ranges.push({ start: { line, character }, end: { line, character: character + name.length } })
  }
  return ranges
}

export function supertypePositions(text: string, position: Position): Position[] {
  const lines = text.split(/\r?\n/)
  if (!/\b(class|interface|object)\s+[A-Za-z_$][\w$]*/.test(lines[position.line] ?? '')) return []
  const chars: { char: string; point: Position }[] = []
  for (let line = position.line; line < Math.min(lines.length, position.line + 10); line++) {
    for (let character = 0; character < lines[line].length; character++) chars.push({ char: lines[line][character], point: { line, character } })
    if (lines[line].includes('{')) break
  }
  const signature = chars.map((entry) => entry.char).join('')
  let start = -1
  const java = /\b(extends|implements)\b/.exec(signature)
  if (java) start = java.index + java[0].length
  else {
    let depth = 0
    for (let index = 0; index < chars.length; index++) {
      const char = chars[index].char
      if (char === '(') depth++
      else if (char === ')') depth--
      else if (char === ':' && depth === 0) { start = index + 1; break }
    }
  }
  if (start < 0) return []
  const positions: Position[] = []
  let depth = 0
  let expectName = true
  for (let index = start; index < chars.length && positions.length < 20; index++) {
    const char = chars[index].char
    if (char === '{') break
    if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) expectName = true
    else if (/[A-Za-z_$]/.test(char)) {
      const match = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/.exec(signature.slice(index))
      if (match) {
        if ((match[0] === 'extends' || match[0] === 'implements') && depth === 0) expectName = true
        else if (expectName) {
          positions.push(chars[index + match[0].lastIndexOf('.') + 1].point)
          expectName = false
        }
        index += match[0].length - 1
      }
    }
  }
  return positions
}
