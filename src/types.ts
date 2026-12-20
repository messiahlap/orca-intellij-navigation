export type Position = { line: number; character: number }
export type Range = { start: Position; end: Position }
export type NavigationKind = 'definition' | 'implementation' | 'references'
export type Target = { uri: string; range: Range }
export type LocationSnapshot = Target & { scrollTop?: number }
export type AttachResult = { uri: string; path: string; root: string; selection: Range | null; scrollTop?: number; engine?: 'free' | 'intellij' }
export type Preview = { path: string; text: string; firstLine: number; range: Range }
export type SemanticSpan = { from: number; length: number; type: string; modifiers: string[] }
export type NavigationServer = {
  start(): Promise<void>
  sync(uri: string, text: string): Promise<void>
  semanticTokens(uri: string, text: string): Promise<SemanticSpan[]>
  navigate(uri: string, text: string, position: Position, kind: NavigationKind): Promise<Target[]>
  dispose(): Promise<void>
  stopServer(): Promise<void>
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function normalizeLocations(value: unknown): Target[] {
  const items = Array.isArray(value) ? value : value ? [value] : []
  const targets: Target[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const uri = entry.uri ?? entry.targetUri
    const range = entry.range ?? entry.targetSelectionRange ?? entry.targetRange
    if (typeof uri !== 'string' || !validRange(range)) continue
    targets.push({ uri, range })
  }
  return [...new Map(targets.map((target) => [`${target.uri}:${target.range.start.line}:${target.range.start.character}:${target.range.end.line}:${target.range.end.character}`, target])).values()]
}

function validRange(value: unknown): value is Range {
  if (!value || typeof value !== 'object') return false
  const range = value as Range
  return [range.start, range.end].every((point) => point && Number.isInteger(point.line) && Number.isInteger(point.character) && point.line >= 0 && point.character >= 0)
}
