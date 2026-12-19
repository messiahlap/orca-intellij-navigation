import { start } from './sync.ts'
import { CodeEditor, SourcePreview, languageFor } from './code-editor.ts'
import type { NavigationKind, Position, Preview, Range, SemanticSpan, Target } from '../src/types.ts'

async function run(): Promise<void> {
const isMac = /Mac/.test(navigator.platform)
document.body.innerHTML = `
  <div id="toolbar">
    <button id="back" title="${isMac ? 'Cmd+[' : 'Ctrl+Alt+Left'}">←</button>
    <button id="forward" title="${isMac ? 'Cmd+]' : 'Ctrl+Alt+Right'}">→</button>
    <span class="separator"></span>
    <button data-nav="definition">Definition <kbd>F12</kbd></button>
    <button data-nav="implementation">Implementations <kbd>${isMac ? '⌘⌥B' : 'Ctrl+Alt+B'}</kbd></button>
    <button data-nav="references">References <kbd>Shift+F12</kbd></button>
    <button id="reindex" title="Back up the current cache and rebuild all IntelliJ indexes for this project">Rebuild indexes</button>
    <button id="reconnect" title="Reconnect without deleting IntelliJ indexes">Restart LSP</button>
    <span id="file"></span>
  </div>
  <div id="code" aria-label="Source code"></div>
  <div id="status"><span id="status-text">Identifying file…</span><button id="setup" hidden>Set up IntelliJ LSP…</button><button id="license" hidden>Activate license…</button><button id="eula" hidden>Accept EULA…</button></div>
  <div id="confirm-rebuild" hidden>
    <div id="confirm-box" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
      <strong id="confirm-title">Rebuild all IntelliJ indexes?</strong>
      <p>The current project cache will be backed up, the language server will restart, and a full project import will start.</p>
      <div><button id="confirm-cancel">Cancel</button><button id="confirm-start">Rebuild indexes</button></div>
    </div>
  </div>
  <div id="confirm-eula" hidden>
    <div class="confirm-box" role="dialog" aria-modal="true" aria-labelledby="eula-title">
      <strong id="eula-title">Accept the JetBrains EULA?</strong>
      <p>IntelliJ LSP is proprietary JetBrains software. Read the EULA.txt shipped in your server distribution (next to bin/intellij-server) before accepting. The plugin records your acceptance in its settings and never accepts on your behalf without this click.</p>
      <div><button id="eula-cancel">Cancel</button><button id="eula-accept">I have read and accept the EULA</button></div>
    </div>
  </div>
  <div id="setup-dialog" hidden>
    <div class="confirm-box setup-box" role="dialog" aria-modal="true" aria-labelledby="setup-title">
      <strong id="setup-title">Set up IntelliJ LSP</strong>
      <p>Navigation needs the JetBrains IntelliJ LSP server (proprietary JetBrains software, about 430 MB download, subject to the EULA.txt in its distribution).</p>
      <div class="setup-actions"><button id="setup-download">Download and install</button></div>
      <p>Or use an existing installation — absolute path to <code>bin/intellij-server</code>:</p>
      <input id="setup-path" aria-label="IntelliJ LSP executable path" placeholder="/path/to/server/bin/intellij-server">
      <div class="setup-actions"><button id="setup-cancel">Cancel</button><button id="setup-use">Use this server</button></div>
      <p id="setup-progress"></p>
    </div>
  </div>
  <div id="license-dialog" hidden>
    <div class="confirm-box setup-box" role="dialog" aria-modal="true" aria-labelledby="license-title">
      <strong id="license-title">Activate IntelliJ LSP license</strong>
      <p>IntelliJ LSP needs an active JetBrains license (IntelliJ IDEA Ultimate or All Products Pack) or an anonymous trial.</p>
      <div class="setup-actions"><button id="license-login">Sign in with JetBrains Account</button><button id="license-trial">Start anonymous trial</button></div>
      <div id="license-signin" hidden>
        <p>Open this sign-in page and paste the code it shows below:</p>
        <p><a id="license-url" target="_blank" rel="noreferrer"></a></p>
        <input id="license-code-input" aria-label="JetBrains sign-in code" placeholder="Sign-in code">
        <div class="setup-actions"><button id="license-confirm">Confirm sign-in</button></div>
      </div>
      <div class="setup-actions"><button id="license-cancel">Cancel</button></div>
      <p id="license-progress"></p>
    </div>
  </div>
  <div id="picker" hidden>
    <div id="picker-box">
      <input id="filter" aria-label="Filter navigation candidates" placeholder="Filter candidates">
      <div id="candidate-layout"><div id="candidates"></div><div id="preview-pane"><pre id="preview"></pre><div id="preview-code" hidden></div></div></div>
      <div id="picker-help">↑↓ select · Enter open · Esc close · read-only preview</div>
    </div>
  </div>`
const style = document.createElement('style')
style.textContent = `
  :root { color-scheme: dark; font-family: var(--orca-font-sans); }
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: grid; grid-template-rows: 38px 1fr 26px; background: #2b2b2b; color: var(--orca-foreground); overflow: hidden; }
  #toolbar { display: flex; align-items: center; gap: 5px; padding: 5px 8px; border-bottom: 1px solid #444; background: #3c3f41; }
  button { border: 1px solid #555; border-radius: 4px; background: #3c3f41; color: #ddd; padding: 4px 8px; cursor: pointer; }
  button:hover:not(:disabled) { background: #4c5052; }
  button:disabled { opacity: .4; cursor: default; }
  kbd { color: #999; margin-left: 5px; font: 10px var(--orca-font-mono); }
  .separator { width: 1px; height: 20px; background: #555; margin: 0 3px; }
  #file { margin-left: auto; color: #aaa; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #code { min-height: 0; width: 100%; height: 100%; overflow: hidden; background: #2b2b2b; }
  #status { display: flex; align-items: center; gap: 10px; padding: 5px 10px; border-top: 1px solid #444; background: #3c3f41; color: #bbb; font-size: 11px; white-space: nowrap; overflow: hidden; }
  #status-text { overflow: hidden; text-overflow: ellipsis; }
  #status.error { color: #ff8070; }
  #eula, #setup, #license { margin-left: auto; padding: 1px 8px; font-size: 11px; background: #214283; border-color: #3560a0; color: white; flex-shrink: 0; }
  #eula, #license { margin-left: 0; }
  #picker, #confirm-rebuild, #confirm-eula, #setup-dialog, #license-dialog { position: fixed; inset: 0; z-index: 5; background: #0008; display: grid; place-items: center; padding: 30px; }
  #confirm-rebuild[hidden], #confirm-eula[hidden], #setup-dialog[hidden], #license-dialog[hidden] { display: none; }
  #confirm-box, .confirm-box { width: min(460px, 90vw); padding: 22px; border: 1px solid #666; border-radius: 7px; background: #2b2b2b; box-shadow: 0 12px 50px #0009; }
  #confirm-box p, .confirm-box p { color: #bbb; line-height: 1.5; }
  #confirm-box div, .confirm-box div { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }
  #confirm-start, #eula-accept, #setup-download, #setup-use, #license-login, #license-confirm { background: #214283; border-color: #3560a0; color: white; }
  #license-code-input { width: 100%; padding: 6px 9px; border: 1px solid #555; border-radius: 4px; outline: none; background: #3c3f41; color: #ddd; font: 12px var(--orca-font-mono); }
  #license-url { color: #7aa5e8; font: 11px var(--orca-font-mono); word-break: break-all; }
  #license-progress { min-height: 18px; color: #a9b7c6; font-size: 12px; white-space: pre-wrap; }
  #license-signin[hidden] { display: none; }
  .setup-box { width: min(540px, 92vw); }
  .setup-box code { font-family: var(--orca-font-mono); }
  #setup-path { width: 100%; padding: 6px 9px; border: 1px solid #555; border-radius: 4px; outline: none; background: #3c3f41; color: #ddd; font: 12px var(--orca-font-mono); }
  #setup-progress { min-height: 18px; color: #a9b7c6; font-size: 12px; white-space: pre-wrap; }
  #picker[hidden] { display: none; }
  #picker-box { width: min(1100px, 95vw); height: min(680px, 85vh); display: grid; grid-template-rows: 42px 1fr 28px; background: #2b2b2b; border: 1px solid #666; border-radius: 7px; overflow: hidden; box-shadow: 0 12px 50px #0009; }
  #filter { margin: 7px; padding: 5px 9px; border: 1px solid #555; border-radius: 4px; outline: none; background: #3c3f41; color: #ddd; }
  #candidate-layout { min-height: 0; display: grid; grid-template-columns: minmax(260px, 42%) 1fr; border-top: 1px solid #444; }
  #candidates { overflow: auto; border-right: 1px solid #444; }
  .candidate { display: block; width: 100%; text-align: left; border: 0; border-radius: 0; padding: 8px 12px; font: 12px var(--orca-font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .candidate.selected { background: #214283; color: white; }
  #preview { margin: 0; padding: 12px; overflow: auto; color: #a9b7c6; background: #252525; font: 12px/1.5 var(--orca-font-mono); white-space: pre-wrap; }
  #preview[hidden] { display: none; }
  #preview-pane { min-height: 0; display: grid; }
  #preview-pane > * { grid-area: 1 / 1; min-height: 0; }
  #preview-code { overflow: auto; background: #252525; }
  #preview-code[hidden] { display: none; }
  #picker-help { padding: 6px 10px; color: #999; background: #3c3f41; font-size: 11px; }
  #picker-box.path-mode { width: min(760px, 92vw); height: auto; max-height: 420px; grid-template-rows: 1fr 28px; }
  .path-mode #candidate-layout { display: flex; flex-direction: column; border-top: 0; }
  .path-mode #preview-pane { order: -1; }
  .path-mode #candidates { max-height: 320px; border-right: 0; }
  .path-mode #preview { display: block; padding: 14px 16px 8px; background: #2b2b2b; color: #ddd; font: 600 13px var(--orca-font-sans); white-space: normal; }
  .path-mode .candidate { padding: 12px 16px; border-top: 1px solid #414141; color: #a9b7c6; }
  .path-mode .candidate:first-child { background: #214283; color: white; }
  .path-mode .candidate:hover { background: #4c5052; color: white; }
`
document.head.append(style)
const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T
const doc = await start()
let code: CodeEditor
let connected = false
let busy = false
let currentRange: Range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
let allTargets: Target[] = []
let targets: Target[] = []
let labels: string[] = []
let selected = 0
let syncTimer: ReturnType<typeof setTimeout> | undefined
let pathChoice: ((path: string | null) => void) | undefined
const previewView = new SourcePreview($('preview-code'))

function showPreviewText(message: string): void {
  $('preview-code').hidden = true
  $('preview').hidden = false
  $('preview').textContent = message
}
function showPreviewCode(preview: Preview): void {
  $('preview').hidden = true
  $('preview-code').hidden = false
  previewView.show(preview)
}

function status(message: string, error = false): void {
  $('status-text').textContent = message
  $('status').classList.toggle('error', error)
  $('eula').hidden = !(error && message.includes('EULA.txt'))
  $('setup').hidden = !(error && message.includes('absolute IntelliJ LSP executable path'))
  $('license').hidden = !(error && message.includes('JetBrains license'))
}
function request<T>(name: string, input: unknown = {}, timeoutMs = 120_000): Promise<T> {
  return orca.plugin.request(name, input as never, { timeoutMs }) as Promise<T>
}
function offsetPosition(offset: number): Position {
  const before = code.value.slice(0, offset).split('\n')
  return { line: before.length - 1, character: before[before.length - 1].length }
}
function range(): Range {
  return { start: offsetPosition(code.selectionStart), end: offsetPosition(code.selectionEnd) }
}
function offset(point: Position): number {
  const lines = code.value.split('\n')
  return lines.slice(0, point.line).reduce((total, line) => total + line.length + 1, 0) + Math.min(point.character, lines[point.line]?.length ?? 0)
}
function reveal(target: { range: Range; scrollTop?: number }): void {
  currentRange = target.range
  code.setSelectionRange(offset(target.range.start), offset(target.range.end))
  if (target.scrollTop !== undefined) code.scrollTop = target.scrollTop
  else code.reveal(offset(target.range.start))
  code.focus()
}
function updateButtons(state?: { back: boolean; forward: boolean }): void {
  if (state) {
    $<HTMLButtonElement>('back').disabled = !state.back
    $<HTMLButtonElement>('forward').disabled = !state.forward
  }
  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((button) => { button.disabled = !connected || busy })
}
async function attach(path?: string): Promise<void> {
  try {
    const result = await request<any>('attach', { text: doc.value, ...(path ? { path } : {}) })
    if (result.candidates) {
      const choice = await choosePath(result.candidates)
      if (choice) return attach(choice)
      throw new Error('Choose a file to connect IntelliJ LSP')
    }
    $('file').textContent = result.path
    code.setLanguage(languageFor(result.path))
    connected = true
    void refreshSemantic()
    void refreshHierarchy()
    updateButtons()
    if (result.selection) reveal({ range: result.selection, scrollTop: result.scrollTop })
  } catch (error) {
    status(String(error instanceof Error ? error.message : error), true)
  }
}
async function refreshHierarchy(): Promise<void> {
  if (!connected) return
  const text = code.value
  const offsets = code.declarationOffsets()
  if (!offsets.length) { code.setHierarchyOffsets([]); return }
  try {
    const result = await request<{ positions: Position[] }>('hierarchy', { text, positions: offsets.map(offsetPosition) })
    if (text === code.value) code.setHierarchyOffsets(result.positions.map(offset))
  } catch { /* keep the previous icons until the next probe */ }
}
async function refreshSemantic(): Promise<void> {
  if (!connected) return
  const text = code.value
  try {
    const result = await request<{ spans: SemanticSpan[] }>('semantic', { text })
    if (text === code.value) code.setSemanticSpans(result.spans)
  } catch (error) { status(`Semantic highlighting: ${error instanceof Error ? error.message : String(error)}`, true) }
}
async function navigate(kind: NavigationKind): Promise<void> {
  if (!connected || busy) return
  busy = true
  updateButtons()
  currentRange = range()
  status(`Resolving ${kind}…`)
  try {
    const result = await request<any>('navigate', { kind, text: doc.value, position: currentRange.start, range: currentRange, scrollTop: code.scrollTop })
    if (result.opened) return status(`Opened ${kind}`)
    allTargets = result.targets
    labels = result.labels
    if (!allTargets.length) return status(`No ${kind} results`)
    openPicker()
    status(`${allTargets.length} ${kind} result${allTargets.length === 1 ? '' : 's'}`)
  } catch (error) { status(String(error instanceof Error ? error.message : error), true) }
  finally { busy = false; updateButtons() }
}
async function ancestors(position: number): Promise<void> {
  if (!connected || busy) return
  busy = true
  updateButtons()
  currentRange = range()
  status('Resolving supertypes…')
  try {
    const result = await request<any>('ancestors', { text: doc.value, position: offsetPosition(position), range: currentRange, scrollTop: code.scrollTop })
    if (result.opened) return status('Opened supertype')
    allTargets = result.targets
    labels = result.labels
    if (!allTargets.length) return status('No supertypes resolved')
    openPicker()
    status(`${allTargets.length} supertype result${allTargets.length === 1 ? '' : 's'}`)
  } catch (error) { status(String(error instanceof Error ? error.message : error), true) }
  finally { busy = false; updateButtons() }
}
function choosePath(paths: string[]): Promise<string | null> {
  $('picker').hidden = false
  $('picker-box').classList.add('path-mode')
  $('filter').hidden = true
  showPreviewText('Several files have identical content. Choose a file for IntelliJ LSP:')
  $('picker-help').textContent = 'Click a file to connect · Esc cancel'
  $('candidates').replaceChildren(...paths.map((path) => {
    const button = document.createElement('button')
    button.className = 'candidate'
    button.textContent = path
    button.onclick = () => { closePicker(); pathChoice?.(path); pathChoice = undefined }
    return button
  }))
  return new Promise((resolve) => { pathChoice = resolve })
}
function openPicker(): void {
  $('picker-box').classList.remove('path-mode')
  $('picker-help').textContent = '↑↓ select · Enter open · Esc close · read-only preview'
  $('filter').hidden = false
  $<HTMLInputElement>('filter').value = ''
  selected = 0
  targets = [...allTargets]
  $('picker').hidden = false
  renderCandidates()
  $<HTMLInputElement>('filter').focus()
}
function closePicker(): void {
  $('picker').hidden = true
  code.focus()
}
function renderCandidates(): void {
  const query = ($('filter') as HTMLInputElement).value.toLowerCase().trim()
  targets = allTargets.filter((target, index) => `${labels[index]} ${target.uri}`.toLowerCase().includes(query))
  selected = Math.max(0, Math.min(selected, targets.length - 1))
  $('candidates').replaceChildren(...targets.map((target, index) => {
    const button = document.createElement('button')
    button.className = `candidate${index === selected ? ' selected' : ''}`
    button.textContent = labels[allTargets.indexOf(target)]
    button.title = target.uri
    button.onclick = () => { selected = index; void openSelected() }
    button.onmousemove = () => { if (selected !== index) { selected = index; renderCandidates() } }
    return button
  }))
  const target = targets[selected]
  if (!target) { showPreviewText('No matches'); return }
  void request<Preview>('preview', { target }).then((preview) => {
    if (targets[selected] !== target) return
    showPreviewCode(preview)
  }).catch((error) => { showPreviewText(String(error)) })
  document.querySelector('.candidate.selected')?.scrollIntoView({ block: 'nearest' })
}
async function openSelected(): Promise<void> {
  const target = targets[selected]
  if (!target) return
  try { await request('open-target', { target }); closePicker() } catch (error) { status(String(error), true) }
}
async function history(direction: 'back' | 'forward'): Promise<void> {
  currentRange = range()
  try { await request('history', { direction, range: currentRange, scrollTop: code.scrollTop }) } catch (error) { status(String(error), true) }
}

code = new CodeEditor(
  $('code'),
  doc.value,
  doc.readOnly,
  languageFor(/(?:public\s+(?:final\s+)?class|import\s+java\.)/.test(doc.value) ? 'file.java' : 'file.kt'),
  () => void navigate('definition'),
  (offset) => request<{ ok: boolean }>('probe', { text: doc.value, position: offsetPosition(offset) }).then((result) => result.ok),
  (offset, kind) => {
    code.setSelectionRange(offset, offset)
    if (kind === 'ancestors') void ancestors(offset)
    else void navigate(kind)
  }
)
code.onChange(() => {
  doc.change(code.value)
  if (syncTimer) clearTimeout(syncTimer)
  if (connected) syncTimer = setTimeout(() => {
    void request('sync', { text: doc.value }).then(() => { void refreshSemantic(); void refreshHierarchy() }).catch((error) => status(String(error), true))
  }, 500)
})
doc.onReplace((value) => { code.value = value })
document.addEventListener('keydown', (event) => {
  if (!$('confirm-rebuild').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); $('confirm-rebuild').hidden = true }
    return
  }
  if (!$('confirm-eula').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); $('confirm-eula').hidden = true }
    return
  }
  if (!$('setup-dialog').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); $('setup-dialog').hidden = true }
    return
  }
  if (!$('license-dialog').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); $('license-dialog').hidden = true; void request('license-cancel').catch(() => {}) }
    return
  }
  if (!$('picker').hidden) {
    if (event.key === 'Escape') { event.preventDefault(); closePicker(); pathChoice?.(null); pathChoice = undefined }
    else if (event.key === 'ArrowDown') { event.preventDefault(); selected++; renderCandidates() }
    else if (event.key === 'ArrowUp') { event.preventDefault(); selected--; renderCandidates() }
    else if (event.key === 'Enter') { event.preventDefault(); void openSelected() }
    return
  }
  const mod = isMac ? event.metaKey : event.ctrlKey
  if (event.key === 'F12' && event.shiftKey) { event.preventDefault(); void navigate('references') }
  else if (event.key === 'F12' || mod && !event.altKey && event.key.toLowerCase() === 'b') { event.preventDefault(); void navigate('definition') }
  else if (mod && event.altKey && event.key.toLowerCase() === 'b') { event.preventDefault(); void navigate('implementation') }
  else if (isMac && mod && event.key === '[') { event.preventDefault(); void history('back') }
  else if (isMac && mod && event.key === ']') { event.preventDefault(); void history('forward') }
  else if (!isMac && event.ctrlKey && event.altKey && event.key === 'ArrowLeft') { event.preventDefault(); void history('back') }
  else if (!isMac && event.ctrlKey && event.altKey && event.key === 'ArrowRight') { event.preventDefault(); void history('forward') }
})
document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((button) => { button.onclick = () => void navigate(button.dataset.nav as NavigationKind) })
$<HTMLButtonElement>('back').onclick = () => void history('back')
$<HTMLButtonElement>('forward').onclick = () => void history('forward')
$<HTMLButtonElement>('reconnect').onclick = () => { void request('reconnect').then(() => status('IntelliJ LSP connected; indexes preserved')).catch((error) => status(String(error), true)) }
$<HTMLButtonElement>('reindex').onclick = () => {
  $('confirm-rebuild').hidden = false
  $<HTMLButtonElement>('confirm-cancel').focus()
}
$<HTMLButtonElement>('confirm-cancel').onclick = () => { $('confirm-rebuild').hidden = true }
$<HTMLButtonElement>('confirm-start').onclick = () => {
  $('confirm-rebuild').hidden = true
  status('Preparing to rebuild project indexes…')
  void request<{ message: string }>('reindex').then((result) => status(result.message)).catch((error) => status(String(error), true))
}
$<HTMLButtonElement>('eula').onclick = () => {
  $('confirm-eula').hidden = false
  $<HTMLButtonElement>('eula-accept').focus()
}
$<HTMLButtonElement>('eula-cancel').onclick = () => { $('confirm-eula').hidden = true }
$<HTMLButtonElement>('eula-accept').onclick = () => {
  $('confirm-eula').hidden = true
  $('eula').hidden = true
  status('EULA accepted. Starting IntelliJ LSP…')
  void request('accept-eula').catch((error) => status(String(error instanceof Error ? error.message : error), true))
}
$<HTMLButtonElement>('setup').onclick = () => {
  $('setup-dialog').hidden = false
  $('setup-progress').textContent = ''
  $<HTMLButtonElement>('setup-download').focus()
}
$<HTMLButtonElement>('setup-cancel').onclick = () => { $('setup-dialog').hidden = true }
$<HTMLButtonElement>('setup-download').onclick = () => {
  $<HTMLButtonElement>('setup-download').disabled = true
  $('setup-progress').textContent = 'Starting download…'
  void request('install-server', {}, 600_000).then(() => {
    $('setup-dialog').hidden = true
    status('IntelliJ LSP installed and connected')
  }).catch((error) => {
    $('setup-progress').textContent = String(error instanceof Error ? error.message : error)
  }).finally(() => { $<HTMLButtonElement>('setup-download').disabled = false })
}
$<HTMLButtonElement>('setup-use').onclick = () => {
  const serverPath = $<HTMLInputElement>('setup-path').value.trim()
  void request('set-server-path', { serverPath }).then(() => {
    $('setup-dialog').hidden = true
    status('IntelliJ LSP connected')
  }).catch((error) => { $('setup-progress').textContent = String(error instanceof Error ? error.message : error) })
}
orca.plugin.on('setup-progress', (value) => { $('setup-progress').textContent = (value as { message: string }).message })
$<HTMLButtonElement>('license').onclick = () => {
  $('license-dialog').hidden = false
  $('license-signin').hidden = true
  $('license-progress').textContent = ''
  $<HTMLInputElement>('license-code-input').value = ''
  $<HTMLButtonElement>('license-login').focus()
}
$<HTMLButtonElement>('license-login').onclick = () => {
  $<HTMLButtonElement>('license-login').disabled = true
  $('license-progress').textContent = 'Starting JetBrains sign-in…'
  void request<{ url: string }>('license-login').then((result) => {
    const link = $<HTMLAnchorElement>('license-url')
    link.href = result.url
    link.textContent = result.url
    $('license-signin').hidden = false
    $('license-progress').textContent = ''
    $<HTMLInputElement>('license-code-input').focus()
  }).catch((error) => {
    $('license-progress').textContent = String(error instanceof Error ? error.message : error)
  }).finally(() => { $<HTMLButtonElement>('license-login').disabled = false })
}
$<HTMLButtonElement>('license-confirm').onclick = () => {
  const code = $<HTMLInputElement>('license-code-input').value.trim()
  $<HTMLButtonElement>('license-confirm').disabled = true
  $('license-progress').textContent = 'Confirming sign-in…'
  void request('license-code', { code }).then(() => {
    $('license-dialog').hidden = true
    status('JetBrains license activated; IntelliJ LSP connected')
  }).catch((error) => {
    $('license-progress').textContent = String(error instanceof Error ? error.message : error)
  }).finally(() => { $<HTMLButtonElement>('license-confirm').disabled = false })
}
$<HTMLButtonElement>('license-trial').onclick = () => {
  $<HTMLButtonElement>('license-trial').disabled = true
  $('license-progress').textContent = 'Starting anonymous trial…'
  void request('license-trial').then(() => {
    $('license-dialog').hidden = true
    status('Trial started; IntelliJ LSP connected')
  }).catch((error) => {
    $('license-progress').textContent = String(error instanceof Error ? error.message : error)
  }).finally(() => { $<HTMLButtonElement>('license-trial').disabled = false })
}
$<HTMLButtonElement>('license-cancel').onclick = () => {
  $('license-dialog').hidden = true
  void request('license-cancel').catch(() => {})
}
$('filter').addEventListener('input', () => { selected = 0; renderCandidates() })
orca.plugin.on('history', (state) => updateButtons(state as { back: boolean; forward: boolean }))
orca.plugin.on('status', (value) => { const state = value as { message: string; ready: boolean }; connected = state.ready; status(state.message, !state.ready); updateButtons(); if (state.ready) { void refreshSemantic(); void refreshHierarchy() } })
orca.plugin.on('reveal', (target) => reveal(target as { range: Range; scrollTop?: number }))
await attach()
}

void run()
