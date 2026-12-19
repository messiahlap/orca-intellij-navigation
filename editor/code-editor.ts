import { basicSetup } from 'codemirror'
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension, type Range as CMRange } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, lineNumbers, type DecorationSet } from '@codemirror/view'
import { java } from '@codemirror/lang-java'
import type { Position, Preview, SemanticSpan } from '../src/types.ts'
import { StreamLanguage } from '@codemirror/language'
import { kotlin } from '@codemirror/legacy-modes/mode/clike'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'

const setSemantic = StateEffect.define<DecorationSet>()
const semantic = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setSemantic)) return effect.value
    return value.map(transaction.changes)
  },
  provide: (field) => Prec.lowest(EditorView.decorations.from(field))
})

const setHierarchy = StateEffect.define<DecorationSet>()
const hierarchyLines = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setHierarchy)) return effect.value
    return value.map(transaction.changes)
  },
  provide: (field) => EditorView.decorations.from(field)
})

function declarationOffsets(state: EditorState): number[] {
  const offsets = []
  for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
    const line = state.doc.line(lineNumber)
    const match = /(?:\b(class|interface|object)\s+([A-Za-z_$][\w$]*)|\bfun\s+(?:<[^>]+>\s+)?(?:[\w$.<>?]+\.)?([A-Za-z_$][\w$]*)\s*\()/.exec(line.text)
    const name = match?.[2] ?? match?.[3]
    if (match && name) {
      offsets.push(line.from + match.index + match[0].lastIndexOf(name))
      continue
    }
    const javaMethod = /^\s*(?:[\w$@<>,.[\]?]+\s+)+([A-Za-z_$][\w$]*)\s*\(/.exec(line.text)
    if (javaMethod && !/^\s*(?:return|if|for|while|switch|catch|new|throw|else|do)\b/.test(line.text)) {
      offsets.push(line.from + javaMethod.index + javaMethod[0].lastIndexOf(javaMethod[1]))
    }
  }
  return offsets
}

function hierarchyLineDecorations(state: EditorState, offsets: number[]): DecorationSet {
  const lines = [...offsets].sort((a, b) => a - b).map((position) =>
    Decoration.line({ class: 'cm-hierarchy-line', attributes: { 'data-symbol-offset': String(position) } }).range(state.doc.lineAt(position).from))
  return Decoration.set(lines)
}

const ancestorLines = StateField.define<DecorationSet>({
  create: (state) => ancestorLineDecorations(state),
  update: (value, transaction) => transaction.docChanged ? ancestorLineDecorations(transaction.state) : value,
  provide: (field) => EditorView.decorations.from(field)
})

function ancestorLineDecorations(state: EditorState): DecorationSet {
  const lines: CMRange<any>[] = []
  const push = (state: EditorState, lineNumber: number, position: number): void => {
    lines.push(Decoration.line({ class: 'cm-ancestor-line', attributes: { 'data-symbol-offset': String(position) } }).range(state.doc.line(lineNumber).from))
  }
  for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
    const line = state.doc.line(lineNumber)
    const declaration = /\b(?:class|interface|object)\s+([A-Za-z_$][\w$]*)/.exec(line.text)
    if (declaration) {
      const rest = line.text.slice(declaration.index + declaration[0].length).replace(/\([^)]*\)/g, '')
      if (/:\s*[A-Za-z_$]/.test(rest) || /\b(?:extends|implements)\s+[A-Za-z_$]/.test(rest)) {
        push(state, lineNumber, line.from + declaration.index + declaration[0].lastIndexOf(declaration[1]))
      }
      continue
    }
    const override = /\boverride\s+(?:suspend\s+)?fun\s+(?:<[^>]+>\s+)?(?:[\w$.<>?]+\.)?([A-Za-z_$][\w$]*)\s*\(/.exec(line.text)
    if (override) {
      push(state, lineNumber, line.from + override.index + override[0].lastIndexOf(override[1]))
      continue
    }
    if (!/^\s*@Override\b/.test(line.text)) continue
    for (let next = lineNumber + 1; next <= Math.min(state.doc.lines, lineNumber + 3); next++) {
      const text = state.doc.line(next).text
      if (/^\s*@/.test(text)) continue
      const match = /([A-Za-z_$][\w$]*)\s*\(/.exec(text)
      if (match && !/^(?:if|for|while|switch|catch|new|return)$/.test(match[1])) {
        push(state, lineNumber, state.doc.line(next).from + match.index + match[0].lastIndexOf(match[1]))
      }
      break
    }
  }
  return Decoration.set(lines)
}

const setLinks = StateEffect.define<DecorationSet>()
const links = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setLinks)) return effect.value
    return transaction.docChanged ? Decoration.none : value
  },
  provide: (field) => EditorView.decorations.from(field)
})

const ideaHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword], color: '#cc7832', fontWeight: 'bold' },
  { tag: [tags.string, tags.special(tags.string)], color: '#6a8759' },
  { tag: [tags.number, tags.bool, tags.null], color: '#6897bb' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#808080', fontStyle: 'italic' },
  { tag: [tags.className, tags.typeName], color: '#ffc66d' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#56a8f5' },
  { tag: [tags.propertyName], color: '#9876aa' },
  { tag: [tags.annotation, tags.meta], color: '#bbb529' },
  { tag: [tags.operator, tags.punctuation, tags.brace, tags.bracket, tags.paren], color: '#a9b7c6' }
])

function token(state: EditorState, offset: number): { from: number; to: number } | undefined {
  const doc = state.doc.toString()
  if (!/[A-Za-z0-9_$]/.test(doc[offset] ?? '')) return undefined
  let from = offset
  let to = offset + 1
  while (from > 0 && /[A-Za-z0-9_$]/.test(doc[from - 1])) from--
  while (to < doc.length && /[A-Za-z0-9_$]/.test(doc[to])) to++
  return from === to || !/[A-Za-z_$]/.test(doc[from]) ? undefined : { from, to }
}

export class CodeEditor {
  readonly view: EditorView
  private readOnly = new Compartment()
  private language = new Compartment()
  private changeListener: (() => void) | undefined
  private replacing = false
  private generation = 0
  private probeTimer: ReturnType<typeof setTimeout> | undefined
  private probeCache = new Map<string, boolean>()

  constructor(parent: HTMLElement, value: string, readOnly: boolean, extension: Extension, private onDefinitionClick: () => void, private probe: (offset: number) => Promise<boolean>, private onHierarchy: (position: number, kind: 'implementation' | 'ancestors') => void) {
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          this.language.of(extension),
          ideaTheme,
          syntaxHighlighting(ideaHighlight),
          this.readOnly.of(EditorState.readOnly.of(readOnly)),
          hierarchyLines,
          ancestorLines,
          EditorView.domEventHandlers({
            mousedown: (event, view) => {
              const line = (event.target as HTMLElement).closest('.cm-hierarchy-line, .cm-ancestor-line')
              if (!line) return false
              const x = event.clientX - line.getBoundingClientRect().left
              const position = Number(line.getAttribute('data-symbol-offset'))
              if (!Number.isInteger(position) || position < 0) return false
              if (line.classList.contains('cm-ancestor-line') && x <= 16) {
                event.preventDefault()
                onHierarchy(position, 'ancestors')
                return true
              }
              if (line.classList.contains('cm-hierarchy-line') && x > 16 && x <= 34) {
                event.preventDefault()
                onHierarchy(position, 'implementation')
                return true
              }
              return false
            }
          }),
          links,
          semantic,
          this.navigationPlugin(),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !this.replacing) {
              this.generation++
              this.probeCache.clear()
              this.changeListener?.()
            }
          })
        ]
      })
    })
    this.view.dispatch({})
  }

  private navigationPlugin(): Extension {
    const owner = this
    return ViewPlugin.fromClass(class {
      constructor(private view: EditorView) {
        this.view.dom.addEventListener('mousemove', (event) => this.hover(event))
        this.view.dom.addEventListener('mouseleave', () => this.clear())
        this.view.dom.addEventListener('mousedown', (event) => {
          if (event.button !== 0 || (!event.metaKey && !event.ctrlKey)) return
          const at = this.view.posAtCoords({ x: event.clientX, y: event.clientY })
          if (at === null) return
          this.view.dispatch({ selection: { anchor: at } })
          event.preventDefault()
          owner.onDefinitionClick()
        })
        window.addEventListener('keyup', () => this.clear())
      }
      hover(event: MouseEvent): void {
        if (!event.metaKey && !event.ctrlKey) return this.clear()
        const offset = this.view.posAtCoords({ x: event.clientX, y: event.clientY })
        if (offset === null) return this.clear()
        const range = token(this.view.state, offset)
        if (!range) return this.clear()
        const key = `${owner.generation}:${range.from}:${range.to}`
        if (owner.probeCache.has(key)) return this.paint(range, owner.probeCache.get(key)!)
        clearTimeout(owner.probeTimer)
        owner.probeTimer = setTimeout(() => {
          const generation = owner.generation
          void owner.probe(range.from).then((ok) => {
            if (generation !== owner.generation) return
            owner.probeCache.set(key, ok)
            this.paint(range, ok)
          }).catch(() => {})
        }, 160)
      }
      paint(range: { from: number; to: number }, ok: boolean): void {
        const decoration = ok ? Decoration.mark({ class: 'cm-navigation-link' }) : Decoration.mark({ class: '' })
        this.view.dispatch({ effects: setLinks.of(ok ? Decoration.set([decoration.range(range.from, range.to)]) : Decoration.none) })
      }
      clear(): void {
        clearTimeout(owner.probeTimer)
        this.view.dispatch({ effects: setLinks.of(Decoration.none) })
      }
    }, { eventHandlers: {} })
  }

  get value(): string { return this.view.state.doc.toString() }
  set value(text: string) {
    this.replacing = true
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text } })
    this.replacing = false
  }
  set readOnlyValue(value: boolean) { this.view.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(value)) }) }
  setLanguage(extension: Extension): void { this.view.dispatch({ effects: this.language.reconfigure(extension) }) }
  declarationOffsets(): number[] { return declarationOffsets(this.view.state) }
  setHierarchyOffsets(offsets: number[]): void {
    this.view.dispatch({ effects: setHierarchy.of(hierarchyLineDecorations(this.view.state, offsets)) })
  }
  setSemanticSpans(spans: SemanticSpan[]): void {
    const decorations = spans.filter((span) => span.from >= 0 && span.from + span.length <= this.view.state.doc.length).map((span) => {
      const constant = span.modifiers.some((modifier) => ['const', 'constant'].includes(modifier)) || (span.modifiers.includes('readonly') && span.modifiers.includes('static'))
      const type = constant ? 'constant' : ['class', 'interface', 'enum', 'struct', 'annotation', 'type'].includes(span.type) ? 'class' : ['function', 'method'].includes(span.type) ? 'function' : ['property', 'enumMember'].includes(span.type) ? 'property' : undefined
      const color = type === 'class' ? '#ffc66d' : type === 'function' ? '#56a8f5' : '#9876aa'
      const style = `color: ${color}${type === 'constant' ? '; font-style: italic' : ''}`
      return type ? Decoration.mark({ class: `cm-semantic-${type}`, attributes: { style } }).range(span.from, span.from + span.length) : undefined
    }).filter((value) => value !== undefined)
    this.view.dispatch({ effects: setSemantic.of(Decoration.set(decorations, true)) })
  }
  onChange(listener: () => void): void { this.changeListener = listener }
  get selectionStart(): number { return this.view.state.selection.main.from }
  get selectionEnd(): number { return this.view.state.selection.main.to }
  setSelectionRange(from: number, to: number): void { this.view.dispatch({ selection: { anchor: from, head: to } }) }
  get scrollTop(): number { return this.view.scrollDOM.scrollTop }
  set scrollTop(value: number) { this.view.scrollDOM.scrollTop = value }
  get clientHeight(): number { return this.view.scrollDOM.clientHeight }
  focus(): void { this.view.focus() }
  reveal(from: number): void { this.view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'center' }) }) }
}

const ideaTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: '#2b2b2b', color: '#a9b7c6', fontSize: '13px' },
  '.cm-content': { caretColor: '#ddd', padding: '12px 0', fontFamily: 'var(--orca-font-mono)' },
  '.cm-scroller': { fontFamily: 'var(--orca-font-mono)', lineHeight: '1.55' },
  '.cm-gutters': { backgroundColor: '#313335', color: '#777', border: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: '#323232' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#214283' },
  '.cm-navigation-link': { textDecoration: 'underline', textUnderlineOffset: '3px', cursor: 'pointer', color: '#56a8f5' },
  '.cm-semantic-class': { color: '#ffc66d' },
  '.cm-semantic-function': { color: '#56a8f5' },
  '.cm-semantic-property': { color: '#9876aa' },
  '.cm-semantic-constant': { color: '#9876aa', fontStyle: 'italic' },
  '.cm-hierarchy-line, .cm-ancestor-line': { position: 'relative', paddingLeft: '34px' },
  '.cm-hierarchy-line::before': { content: '"↓"', position: 'absolute', left: '16px', color: '#7a9e7e', cursor: 'pointer', fontWeight: 'bold' },
  '.cm-hierarchy-line:hover::before': { color: '#a8d5a2' },
  '.cm-ancestor-line::after': { content: '"↑"', position: 'absolute', left: '0', color: '#56a8f5', cursor: 'pointer', fontWeight: 'bold' },
  '.cm-ancestor-line:hover::after': { color: '#8ec6ff' },
  '.cm-preview-target': { backgroundColor: '#214283', borderRadius: '2px' }
}, { dark: true })

export function languageFor(file: string): Extension {
  return file.endsWith('.java') ? java() : StreamLanguage.define(kotlin)
}

const setPreviewTarget = StateEffect.define<DecorationSet>()
const previewTarget = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setPreviewTarget)) return effect.value
    return value.map(transaction.changes)
  },
  provide: (field) => EditorView.decorations.from(field)
})

export class SourcePreview {
  private view: EditorView
  private language = new Compartment()
  private numbering = new Compartment()

  constructor(parent: HTMLElement) {
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '',
        extensions: [
          this.numbering.of([]),
          this.language.of([]),
          ideaTheme,
          syntaxHighlighting(ideaHighlight),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          previewTarget
        ]
      })
    })
  }

  show(preview: Preview): void {
    const lines = preview.text.split('\n')
    const toOffset = (point: Position): number =>
      lines.slice(0, point.line).reduce((total, line) => total + line.length + 1, 0) + Math.min(point.character, lines[point.line]?.length ?? 0)
    const from = toOffset(preview.range.start)
    const to = toOffset(preview.range.end)
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: preview.text },
      effects: [
        this.language.reconfigure(languageFor(preview.path)),
        this.numbering.reconfigure(lineNumbers({ formatNumber: (lineNumber) => String(preview.firstLine + lineNumber) })),
        setPreviewTarget.of(to > from ? Decoration.set([Decoration.mark({ class: 'cm-preview-target' }).range(from, to)]) : Decoration.none)
      ]
    })
  }
}
