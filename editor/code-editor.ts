import { basicSetup } from 'codemirror'
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view'
import { java } from '@codemirror/lang-java'
import type { SemanticSpan } from '../src/types.ts'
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

const hierarchyLines = StateField.define<DecorationSet>({
  create: (state) => hierarchyLineDecorations(state),
  update: (value, transaction) => transaction.docChanged ? hierarchyLineDecorations(transaction.state) : value,
  provide: (field) => EditorView.decorations.from(field)
})

function hierarchyLineDecorations(state: EditorState): DecorationSet {
  const lines = []
  for (let lineNumber = 1; lineNumber <= state.doc.lines; lineNumber++) {
    const line = state.doc.line(lineNumber)
    const match = /(?:\b(class|interface|object)\s+([A-Za-z_$][\w$]*)|\bfun\s+(?:<[^>]+>\s+)?(?:[\w$.<>?]+\.)?([A-Za-z_$][\w$]*)\s*\()/.exec(line.text)
    const name = match?.[2] ?? match?.[3]
    if (!match || !name) continue
    const position = line.from + match.index + match[0].lastIndexOf(name)
    lines.push(Decoration.line({ class: 'cm-hierarchy-line', attributes: { 'data-symbol-offset': String(position) } }).range(line.from))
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

  constructor(parent: HTMLElement, value: string, readOnly: boolean, extension: Extension, private onDefinitionClick: () => void, private probe: (offset: number) => Promise<boolean>, private onHierarchy: (position: number, kind: 'definition' | 'implementation') => void) {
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
          EditorView.domEventHandlers({
            mousedown: (event, view) => {
              const line = (event.target as HTMLElement).closest('.cm-hierarchy-line')
              if (!line) return false
              const bounds = line.getBoundingClientRect()
              if (event.clientX - bounds.left > 24) return false
              const position = Number(line.getAttribute('data-symbol-offset'))
              if (!Number.isInteger(position) || position < 0) return false
              event.preventDefault()
              onHierarchy(position, 'implementation')
              return true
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
  '.cm-hierarchy-line': { position: 'relative', paddingLeft: '18px' },
  '.cm-hierarchy-line::before': { content: '"↓"', position: 'absolute', left: '0', color: '#7a9e7e', cursor: 'pointer', fontWeight: 'bold' },
  '.cm-hierarchy-line:hover::before': { color: '#a8d5a2' }
}, { dark: true })

export function languageFor(file: string): Extension {
  return file.endsWith('.java') ? java() : StreamLanguage.define(kotlin)
}
