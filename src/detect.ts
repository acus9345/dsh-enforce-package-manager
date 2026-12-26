/**
 * Package-manager detection and command translation.
 *
 * Finds which JavaScript and Python package managers a project uses (from
 * `packageManager` in package.json, lockfiles, and pyproject sections),
 * recognises dependency-changing commands run with a different manager, and
 * translates them to the project's manager.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export type JsManager = 'npm' | 'pnpm' | 'yarn' | 'bun'
export type PyManager = 'uv' | 'poetry' | 'pipenv' | 'pdm' | 'pip'

/** What a directory tree says about its package managers. */
export interface ProjectManagers {
  js?: { manager: JsManager; evidence: string; dir: string }
  py?: { manager: PyManager; evidence: string; dir: string }
}

const JS_LOCKS: Array<[string, JsManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
]

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    // Missing or unreadable manifests carry no evidence.
    return undefined
  }
}

/**
 * Detect the JavaScript manager for `dir`, walking up to `stopAt`.
 * @param dir - starting directory.
 * @param stopAt - directory where the walk stops (inclusive), usually the workspace root.
 * @returns the manager with its evidence, or undefined.
 */
export function detectJs(dir: string, stopAt: string): ProjectManagers['js'] {
  for (const d of ancestors(dir, stopAt)) {
    const pkg = readText(join(d, 'package.json'))
    if (pkg !== undefined) {
      const m = /"packageManager"\s*:\s*"(npm|pnpm|yarn|bun)@/.exec(pkg)
      if (m !== null) return { manager: m[1] as JsManager, evidence: `"packageManager": "${m[1]}@…" in ${join(d, 'package.json')}`, dir: d }
    }
    const locks = JS_LOCKS.filter(([file]) => existsSync(join(d, file)))
    const managers = new Set(locks.map(([, m]) => m))
    if (managers.size === 1) return { manager: locks[0]![1], evidence: `${locks[0]![0]} in ${d}`, dir: d }
    // Several different lockfiles: ambiguous, do not guess.
    if (managers.size > 1) return undefined
    if (existsSync(join(d, 'pnpm-workspace.yaml'))) return { manager: 'pnpm', evidence: `pnpm-workspace.yaml in ${d}`, dir: d }
  }
  return undefined
}

/**
 * Detect the Python manager for `dir`, walking up to `stopAt`.
 * @param dir - starting directory.
 * @param stopAt - directory where the walk stops.
 * @returns the manager with its evidence, or undefined.
 */
export function detectPy(dir: string, stopAt: string): ProjectManagers['py'] {
  for (const d of ancestors(dir, stopAt)) {
    if (existsSync(join(d, 'uv.lock'))) return { manager: 'uv', evidence: `uv.lock in ${d}`, dir: d }
    if (existsSync(join(d, 'poetry.lock'))) return { manager: 'poetry', evidence: `poetry.lock in ${d}`, dir: d }
    if (existsSync(join(d, 'pdm.lock'))) return { manager: 'pdm', evidence: `pdm.lock in ${d}`, dir: d }
    if (existsSync(join(d, 'Pipfile')) || existsSync(join(d, 'Pipfile.lock'))) return { manager: 'pipenv', evidence: `Pipfile in ${d}`, dir: d }
    const pyproject = readText(join(d, 'pyproject.toml'))
    if (pyproject !== undefined) {
      if (/^\[tool\.poetry\]/m.test(pyproject)) return { manager: 'poetry', evidence: `[tool.poetry] in ${join(d, 'pyproject.toml')}`, dir: d }
      if (/^\[tool\.uv\]/m.test(pyproject)) return { manager: 'uv', evidence: `[tool.uv] in ${join(d, 'pyproject.toml')}`, dir: d }
      if (/^\[tool\.pdm\]/m.test(pyproject)) return { manager: 'pdm', evidence: `[tool.pdm] in ${join(d, 'pyproject.toml')}`, dir: d }
      return undefined
    }
  }
  return undefined
}

/**
 * Where the upward search for `dir` should stop: the git root above it if there
 * is one, otherwise the session workspace (when `dir` is inside it), otherwise
 * `dir` itself. This keeps a stray lockfile in a home folder or drive root from
 * deciding the manager for a project that has none.
 * @param dir - directory the command runs in.
 * @param workspace - the session's workspace directory.
 * @returns the directory to pass as `stopAt`.
 */
export function searchRoot(dir: string, workspace: string): string {
  const start = resolve(dir)
  for (let d = start, i = 0; i < 40; i += 1) {
    if (existsSync(join(d, '.git'))) return d
    const parent = dirname(d)
    if (parent === d) break
    d = parent
  }
  const ws = resolve(workspace)
  const rel = relative(ws, start)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) ? ws : start
}

function* ancestors(dir: string, stopAt: string): Generator<string> {
  let d = resolve(dir)
  const stop = resolve(stopAt)
  for (let i = 0; i < 40; i += 1) {
    yield d
    if (d === stop || existsSync(join(d, '.git'))) return
    const parent = dirname(d)
    if (parent === d) return
    d = parent
  }
}

/** A dependency-changing command and its translation. */
export interface Mismatch {
  ecosystem: 'js' | 'py'
  used: string
  expected: string
  /** The offending simple command. */
  command: string
  /** The equivalent command for the project's manager. */
  suggestion: string
}

/** Parsed JS package-manager intent. */
interface JsIntent {
  action: 'install-all' | 'ci' | 'add' | 'remove' | 'update' | 'dlx'
  packages: string[]
  dev: boolean
  global: boolean
  exact: boolean
  optional: boolean
  peer: boolean
  /** Folder the command targets (`--prefix`, `-C`, `--cwd`, `--dir`). */
  dir?: string
  /** npm/yarn workspace or pnpm filter the command targets. */
  workspace?: string
}

/** Flags that take a value, per source manager; the value must not be read as a package. */
const JS_VALUE_FLAGS: Record<JsManager, Record<string, 'dir' | 'workspace' | 'skip'>> = {
  npm: { '--prefix': 'dir', '-C': 'dir', '-w': 'workspace', '--workspace': 'workspace', '--registry': 'skip', '--cache': 'skip', '--tag': 'skip', '--userconfig': 'skip', '--omit': 'skip', '--include': 'skip', '--loglevel': 'skip', '--audit-level': 'skip', '--before': 'skip', '--cpu': 'skip', '--os': 'skip', '--libc': 'skip', '--fetch-retries': 'skip', '--fetch-timeout': 'skip', '--install-strategy': 'skip', '--maxsockets': 'skip', '--node-options': 'skip', '--otp': 'skip', '--proxy': 'skip', '--https-proxy': 'skip', '--save-prefix': 'skip', '--script-shell': 'skip' },
  pnpm: { '-C': 'dir', '--dir': 'dir', '--filter': 'workspace', '-F': 'workspace', '--registry': 'skip', '--store-dir': 'skip', '--loglevel': 'skip', '--reporter': 'skip', '--network-concurrency': 'skip', '--child-concurrency': 'skip', '--modules-dir': 'skip', '--lockfile-dir': 'skip', '--virtual-store-dir': 'skip', '--cpu': 'skip', '--os': 'skip', '--libc': 'skip' },
  yarn: { '--cwd': 'dir', '--registry': 'skip', '--mode': 'skip', '--network-timeout': 'skip', '--network-concurrency': 'skip', '--modules-folder': 'skip', '--cache-folder': 'skip', '--mutex': 'skip' },
  bun: { '--cwd': 'dir', '--registry': 'skip', '--backend': 'skip', '--cache-dir': 'skip', '--network-concurrency': 'skip', '--omit': 'skip', '--linker': 'skip' },
}

const JS_ACTIONS: Record<JsManager, Record<string, JsIntent['action']>> = {
  npm: { install: 'add', i: 'add', in: 'add', add: 'add', isntall: 'add', ci: 'ci', 'clean-install': 'ci', uninstall: 'remove', remove: 'remove', rm: 'remove', un: 'remove', r: 'remove', update: 'update', up: 'update', upgrade: 'update' },
  pnpm: { install: 'add', i: 'add', add: 'add', remove: 'remove', rm: 'remove', uninstall: 'remove', un: 'remove', update: 'update', up: 'update', upgrade: 'update' },
  yarn: { install: 'install-all', add: 'add', remove: 'remove', upgrade: 'update', up: 'update' },
  bun: { install: 'add', i: 'add', add: 'add', a: 'add', remove: 'remove', rm: 'remove', update: 'update' },
}

function parseJs(manager: JsManager, argv: string[]): JsIntent | undefined {
  // `pnpm --filter web add x`, `yarn --cwd app add x`: move options that precede the subcommand after it.
  const leading: string[] = []
  let at = 0
  while (at < argv.length && argv[at]!.startsWith('-')) {
    const a = argv[at]!
    leading.push(a)
    at += 1
    if (JS_VALUE_FLAGS[manager][a] !== undefined && at < argv.length) leading.push(argv[at++]!)
  }
  const args = [...argv.slice(at, at + 1), ...leading, ...argv.slice(at + 1)]
  const sub = args[0]
  const yarnInstall = manager === 'yarn' && sub !== undefined && args.every(x => ['--frozen-lockfile', '--immutable', '--pure-lockfile', '--prefer-offline', '--check-files'].includes(x))
  if (sub === undefined || yarnInstall) return manager === 'yarn' ? { action: 'install-all', packages: [], dev: false, global: false, exact: false, optional: false, peer: false } : undefined
  const action = JS_ACTIONS[manager][sub]
  if (action === undefined) return undefined
  const rest = args.slice(1)
  const flag = (...names: string[]): boolean => rest.some(a => names.includes(a))
  const packages: string[] = []
  let dir: string | undefined
  let workspace: string | undefined
  const valueFlags = JS_VALUE_FLAGS[manager]
  for (let k = 0; k < rest.length; k += 1) {
    const a = rest[k]!
    const [name, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined]
    const kind = valueFlags[name]
    if (kind !== undefined) {
      const value = inline ?? rest[(k += 1)]
      if (kind === 'dir') dir = value
      if (kind === 'workspace') workspace = value
      continue
    }
    if (!a.startsWith('-')) packages.push(a)
  }
  const global = flag('-g', '--global', '--location=global', 'global')
  const intent: JsIntent = {
    action: action === 'add' && packages.length === 0 ? 'install-all' : action,
    packages,
    dev: flag('-D', '--save-dev', '--dev', '-d'),
    global,
    exact: flag('-E', '--save-exact', '--exact'),
    optional: flag('-O', '--save-optional', '--optional'),
    // `-P` is --peer in yarn, but --save-prod (the default) in npm and pnpm.
    peer: flag('--save-peer', '--peer') || (manager === 'yarn' && flag('-P')),
    ...(dir === undefined ? {} : { dir }),
    ...(workspace === undefined ? {} : { workspace }),
  }
  return intent
}

/** Quote a word for the suggested command when the shell would split it or read `>=18` as a redirection. */
function quote(word: string): string {
  if (/^[\w@%+:,./^-]+$/.test(word) || word.startsWith('$')) return word
  return /['$]/.test(word) ? `"${word}"` : `'${word}'`
}

function renderJs(target: JsManager, i: JsIntent): string {
  // npm and pnpm share the `--save-*` flags; yarn and bun use the short names.
  const saves = target === 'npm' || target === 'pnpm'
  const flags = [i.dev ? '-D' : '', i.exact ? (target === 'yarn' ? '--exact' : '-E') : '', i.optional ? (saves ? '-O' : '--optional') : '', i.peer ? (saves ? '--save-peer' : '--peer') : ''].filter(Boolean)
  const pkgs = i.packages.map(quote).join(' ')
  const dir = quote(i.dir ?? '')
  const where = i.dir !== undefined
    ? { npm: `--prefix ${dir}`, pnpm: `-C ${dir}`, yarn: `--cwd ${dir}`, bun: `--cwd ${dir}` }[target]
    : i.workspace !== undefined
      ? { npm: `-w ${i.workspace}`, pnpm: `--filter ${i.workspace}`, yarn: `workspace ${i.workspace}`, bun: `--filter ${i.workspace}` }[target]
      : ''
  const join = (...parts: string[]): string => parts.filter(Boolean).join(' ').replace(/^(npm|pnpm|yarn|bun) /, () => (where === '' ? `${target} ` : `${target} ${where} `))
  switch (i.action) {
    case 'install-all': return join(`${target} install`)
    case 'ci': return join({ npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile  # Yarn Berry: yarn install --immutable', bun: 'bun install --frozen-lockfile' }[target])
    case 'add': return join(target === 'npm' ? 'npm install' : `${target} add`, ...flags, pkgs)
    case 'remove': return join(target === 'npm' ? 'npm uninstall' : `${target} remove`, pkgs)
    case 'update': return join(target === 'yarn' ? 'yarn upgrade' : `${target} update`, pkgs)
    default: return join(`${target} install`)
  }
}

/** Parsed pip intent. */
interface PyIntent {
  action: 'add' | 'remove' | 'requirements' | 'editable'
  packages: string[]
  requirements?: string
  upgrade: boolean
}

function parsePip(args: string[]): PyIntent | undefined {
  const sub = args[0]
  const rest = args.slice(1)
  if (sub === 'uninstall') return { action: 'remove', packages: rest.filter(a => !a.startsWith('-')), upgrade: false }
  if (sub !== 'install') return undefined
  // Installing into the user site, or upgrading the installers themselves, is not a project dependency.
  if (rest.includes('--user')) return undefined
  const r = rest.findIndex(a => a === '-r' || a === '--requirement' || a.startsWith('--requirement=') || (a.startsWith('-r') && a.length > 2))
  if (r !== -1) {
    const arg = rest[r]!
    const reqFile = arg.startsWith('--requirement=') ? arg.slice('--requirement='.length)
      : arg.startsWith('-r') && arg.length > 2 ? arg.slice(2)
      : rest[r + 1]
    return { action: 'requirements', packages: [], requirements: reqFile || 'requirements.txt', upgrade: false }
  }
  if (rest.some(a => a === '-e' || a === '--editable' || a.startsWith('--editable=') || (a.startsWith('-e') && a.length > 2))) {
    return { action: 'editable', packages: [], upgrade: false }
  }
  const valueFlags = new Set(['-i', '--index-url', '--extra-index-url', '-c', '--constraint', '-t', '--target', '--python-version', '--platform', '-f', '--find-links',
    '--trusted-host', '--timeout', '--retries', '--proxy', '--progress-bar', '--log', '--cache-dir', '--src', '--prefix', '--root', '--no-binary', '--only-binary', '--abi', '--implementation', '--root-user-action', '--exists-action', '--cert', '--client-cert', '-C', '--config-settings', '--upgrade-strategy', '--report'])
  const packages: string[] = []
  for (let k = 0; k < rest.length; k += 1) {
    const a = rest[k]!
    if (valueFlags.has(a)) { k += 1; continue }
    if (!a.startsWith('-')) packages.push(a)
  }
  if (packages.length === 0) return undefined
  if (packages.every(p => /^(?:pip|setuptools|wheel|uv|pipx|virtualenv|poetry|pdm|pipenv)(?:[<>=!~].*)?$/i.test(p))) return undefined
  if (packages.some(p => p === '.' || p.startsWith('./') || p.startsWith('/'))) return { action: 'editable', packages: [], upgrade: false }
  return { action: 'add', packages, upgrade: rest.includes('-U') || rest.includes('--upgrade') }
}

function renderPy(target: PyManager, i: PyIntent): string {
  const pkgs = i.packages.map(quote).join(' ')
  switch (i.action) {
    case 'add': return { uv: `uv add ${pkgs}`, poetry: `poetry add ${pkgs}`, pipenv: `pipenv install ${pkgs}`, pdm: `pdm add ${pkgs}`, pip: `pip install ${pkgs}` }[target]
    case 'remove': return { uv: `uv remove ${pkgs}`, poetry: `poetry remove ${pkgs}`, pipenv: `pipenv uninstall ${pkgs}`, pdm: `pdm remove ${pkgs}`, pip: `pip uninstall ${pkgs}` }[target]
    case 'requirements': return { uv: `uv add -r ${i.requirements}  # or, to install without recording: uv pip install -r ${i.requirements}`, poetry: `poetry add $(cat ${i.requirements})  # or run the project's install: poetry install`, pipenv: `pipenv install -r ${i.requirements}`, pdm: `pdm import ${i.requirements}`, pip: `pip install -r ${i.requirements}` }[target]
    case 'editable': return { uv: 'uv sync', poetry: 'poetry install', pipenv: 'pipenv install -e .', pdm: 'pdm install', pip: 'pip install -e .' }[target]
  }
}

const JS_MANAGERS = new Set<string>(['npm', 'pnpm', 'yarn', 'bun'])

/** `C:\\Program Files\\nodejs\\npm.cmd` and `pip.exe` are npm and pip. */
const programName = (argv: string[]): string => (argv[0] ?? '').split(/[/\\]/).at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '')

/**
 * Check one simple command (argv) against the detected managers.
 * @param argv - program and arguments.
 * @param managers - detected project managers.
 * @param text - raw command text, for reporting.
 * @returns the mismatch, or undefined when the command is fine.
 */
export function checkArgv(argv: string[], managers: ProjectManagers, text: string): Mismatch | undefined {
  const prog = programName(argv)
  if (managers.js !== undefined && JS_MANAGERS.has(prog) && prog !== managers.js.manager) {
    const intent = parseJs(prog as JsManager, argv.slice(1))
    if (intent !== undefined && !intent.global) {
      return { ecosystem: 'js', used: prog, expected: managers.js.manager, command: text, suggestion: renderJs(managers.js.manager, intent) }
    }
  }
  if (managers.py !== undefined && managers.py.manager !== 'pip') {
    let pipArgs: string[] | undefined
    if (/^pip3?(\.\d+)?$/.test(prog)) pipArgs = argv.slice(1)
    else if (/^python(\d+(\.\d+)?)?$/.test(prog) && argv[1] === '-m' && argv[2] === 'pip') pipArgs = argv.slice(3)
    if (pipArgs !== undefined) {
      const intent = parsePip(pipArgs)
      if (intent !== undefined) return { ecosystem: 'py', used: 'pip', expected: managers.py.manager, command: text, suggestion: renderPy(managers.py.manager, intent) }
    }
  }
  return undefined
}

/**
 * The folder a JavaScript command names itself (`npm --prefix api ci`), whose
 * manager counts instead of the one for the directory the command runs in.
 * @param argv - program and arguments.
 * @returns the folder as written, or undefined.
 */
export function jsTargetDir(argv: string[]): string | undefined {
  const prog = programName(argv)
  return JS_MANAGERS.has(prog) ? parseJs(prog as JsManager, argv.slice(1))?.dir : undefined
}
