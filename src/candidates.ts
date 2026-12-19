import type { Preview, Range, Target } from './types.ts'

export function sourcePreview(text: string, range: Range, file: string): Preview {
  const lines = text.split(/\r?\n/)
  const firstLine = Math.max(0, range.start.line - 12)
  const lastLine = Math.min(lines.length, Math.max(range.end.line + 13, firstLine + 30))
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
