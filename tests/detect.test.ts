import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'
import { checkArgv, detectJs, detectPy, searchRoot, type ProjectManagers } from '../src/detect.ts'
import { simpleCommands } from '../src/shared/shell.ts'

const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-'))
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  return dir
}

// Each temp project is its own root, so nothing above it (a stray lockfile in
// the home folder, say) can leak into the result.
const detectJsHere = (files: Record<string, string>) => { const d = project(files); return detectJs(d, d) }
const detectPyHere = (files: Record<string, string>) => { const d = project(files); return detectPy(d, d) }

test('JS detection: packageManager field beats lockfiles', () => {
  const d = project({ 'package.json': '{"packageManager":"pnpm@9.12.0"}', 'package-lock.json': '{}' })
  assert.equal(detectJs(d, d)?.manager, 'pnpm')
})

test('JS detection: lockfiles, workspace file, nested packages, ambiguity', () => {
  assert.equal(detectJsHere({ 'yarn.lock': '' })?.manager, 'yarn')
  assert.equal(detectJsHere({ 'bun.lock': '' })?.manager, 'bun')
  const mono = project({ 'pnpm-workspace.yaml': 'packages: [apps/*]', 'apps/web/package.json': '{}' })
  assert.equal(detectJs(join(mono, 'apps/web'), mono)?.manager, 'pnpm')
  assert.equal(detectJsHere({ 'yarn.lock': '', 'package-lock.json': '{}' }), undefined)
  assert.equal(detectJsHere({ 'package.json': '{}' }), undefined)
})

test('the search stops at the workspace or git root, not at a parent lockfile', () => {
  const home = project({ 'package-lock.json': '{}', 'app/package.json': '{}', 'repo/.git/HEAD': '', 'repo/pkg/package.json': '{}' })
  const app = join(home, 'app')
  assert.equal(searchRoot(app, app), app)
  assert.equal(detectJs(app, searchRoot(app, app)), undefined)
  const pkg = join(home, 'repo', 'pkg')
  assert.equal(searchRoot(pkg, pkg), join(home, 'repo'))
  assert.equal(detectJs(pkg, searchRoot(pkg, pkg)), undefined)
  // A monorepo package opened on its own still finds the workspace above it.
  const mono = project({ '.git/HEAD': '', 'pnpm-workspace.yaml': 'packages: [apps/*]', 'apps/web/package.json': '{}' })
  const web = join(mono, 'apps', 'web')
  assert.equal(detectJs(web, searchRoot(web, web))?.manager, 'pnpm')
  // A `cd` outside the workspace stops at the target directory.
  assert.equal(searchRoot(app, join(home, 'elsewhere')), app)
})

test('Python detection', () => {
  assert.equal(detectPyHere({ 'uv.lock': '' })?.manager, 'uv')
  assert.equal(detectPyHere({ 'poetry.lock': '' })?.manager, 'poetry')
  assert.equal(detectPyHere({ 'pyproject.toml': '[tool.poetry]\nname="x"' })?.manager, 'poetry')
  assert.equal(detectPyHere({ 'Pipfile': '' })?.manager, 'pipenv')
  assert.equal(detectPyHere({ 'pyproject.toml': '[project]\nname="x"' }), undefined)
})

const js = (manager: 'npm' | 'pnpm' | 'yarn' | 'bun'): ProjectManagers => ({ js: { manager, evidence: 'x', dir: '/' } })
const py = (manager: 'uv' | 'poetry' | 'pipenv' | 'pdm'): ProjectManagers => ({ py: { manager, evidence: 'x', dir: '/' } })
const suggest = (cmd: string, m: ProjectManagers): string | undefined => {
  const [s] = simpleCommands(cmd)
  return checkArgv(s!.argv, m, s!.text)?.suggestion
}

test('JS translations', () => {
  assert.equal(suggest('npm install zod', js('pnpm')), 'pnpm add zod')
  assert.equal(suggest('npm i -D vitest @types/node', js('pnpm')), 'pnpm add -D vitest @types/node')
  assert.equal(suggest('npm install', js('yarn')), 'yarn install')
  assert.equal(suggest('npm ci', js('pnpm')), 'pnpm install --frozen-lockfile')
  assert.equal(suggest('yarn add react -D', js('npm')), 'npm install -D react')
  assert.equal(suggest('pnpm remove lodash', js('bun')), 'bun remove lodash')
  assert.equal(suggest('yarn', js('pnpm')), 'pnpm install')
  assert.equal(suggest('npm uninstall left-pad', js('yarn')), 'yarn remove left-pad')
})

test('JS: the right manager, global installs, and scripts are allowed', () => {
  assert.equal(suggest('pnpm add zod', js('pnpm')), undefined)
  assert.equal(suggest('npm i -g typescript', js('pnpm')), undefined)
  assert.equal(suggest('npm run build', js('pnpm')), undefined)
  assert.equal(suggest('npm test', js('yarn')), undefined)
  assert.equal(suggest('npx tsc', js('pnpm')), undefined)
})

test('Python translations', () => {
  assert.equal(suggest('pip install requests', py('uv')), 'uv add requests')
  assert.equal(suggest('python -m pip install "fastapi>=0.110"', py('poetry')), "poetry add 'fastapi>=0.110'")
  assert.equal(suggest('pip3 uninstall flask', py('pdm')), 'pdm remove flask')
  assert.equal(suggest('pip install -e .', py('uv')), 'uv sync')
  assert.match(suggest('pip install -r requirements.txt', py('uv'))!, /^uv add -r requirements\.txt/)
  assert.equal(suggest('uv pip install requests', py('uv')), undefined)
  assert.equal(suggest('pip list', py('uv')), undefined)
  assert.equal(suggest('pip install requests', {}), undefined)
})

test('simpleCommands tracks cd', () => {
  const cmds = simpleCommands('cd apps/web && npm install zod; echo done')
  assert.deepEqual(cmds.map(c => [c.argv[0], c.cd]), [['npm', ['apps/web']], ['echo', ['apps/web']]])
})

test('options before or around the subcommand are translated, not mistaken for packages', () => {
  const pm = (manager: 'npm' | 'pnpm' | 'yarn' | 'bun'): ProjectManagers => ({ js: { manager, evidence: 'e', dir: '/' } })
  const s = (cmd: string, to: 'npm' | 'pnpm' | 'yarn' | 'bun'): string | undefined => checkArgv(cmd.split(' '), pm(to), cmd)?.suggestion
  assert.equal(s('npm install --prefix packages/web', 'pnpm'), 'pnpm -C packages/web install')
  assert.equal(s('npm i -w web react', 'pnpm'), 'pnpm --filter web add react')
  assert.equal(s('npm i -w web react', 'yarn'), 'yarn workspace web add react')
  assert.equal(s('pnpm --filter web add react', 'npm'), 'npm -w web install react')
  assert.equal(s('yarn --cwd app add x', 'npm'), 'npm --prefix app install x')
  assert.equal(s('yarn --frozen-lockfile', 'pnpm'), 'pnpm install')
  assert.equal(s('npm --version', 'pnpm'), undefined)
})

test('pip installs of tooling or into the user site are left alone', () => {
  const pm: ProjectManagers = { py: { manager: 'uv', evidence: 'e', dir: '/' } }
  for (const cmd of ['pip install --upgrade pip', 'pip3 install -U uv', 'pip install --user pipx']) assert.equal(checkArgv(cmd.split(' '), pm, cmd), undefined, cmd)
  assert.equal(checkArgv('pip install httpx'.split(' '), pm, 'pip install httpx')?.suggestion, 'uv add httpx')
})

test('PowerShell spellings: npm.cmd, full paths, & and Set-Location', () => {
  const pm: ProjectManagers = { js: { manager: 'pnpm', evidence: 'e', dir: '/' }, py: { manager: 'uv', evidence: 'e', dir: '/' } }
  const s = (cmd: string): Array<string | undefined> => simpleCommands(cmd).map(c => checkArgv(c.argv, pm, c.text)?.suggestion)
  assert.deepEqual(s('npm.cmd install zod'), ['pnpm add zod'])
  assert.deepEqual(s('& "C:\\Program Files\\nodejs\\npm.cmd" i -D vitest'), ['pnpm add -D vitest'])
  assert.deepEqual(s('C:\\Python312\\Scripts\\pip.exe install httpx'), ['uv add httpx'])
  const moved = simpleCommands('Set-Location web; npm i react')
  assert.deepEqual(moved.map(c => c.cd), [['web']])
})

test('pip inline -r/--requirement/--editable flags and subshell cd are handled', () => {
  assert.match(suggest('pip install --requirement=dev.txt', py('uv'))!, /^uv add -r dev\.txt/)
  assert.match(suggest('pip install -rdev.txt', py('uv'))!, /^uv add -r dev\.txt/)
  assert.equal(suggest('pip install --editable=.', py('uv')), 'uv sync')
  assert.equal(suggest('pip install -e.', py('uv')), 'uv sync')

  const subshell = simpleCommands('(cd apps/web && npm install zod)')
  assert.deepEqual(subshell.map(c => [c.argv, c.cd]), [[['npm', 'install', 'zod'], ['apps/web']]])
})

/** Run the plugin's hook on a command in a pnpm + uv repo whose `api` folder is an npm project. */
const decide = async (command: string, tool = 'bash'): Promise<string> => {
  const root = project({
    'repo/.git/HEAD': '', 'repo/pnpm-lock.yaml': '', 'repo/uv.lock': '', 'repo/package.json': '{}',
    'repo/api/package.json': '{}', 'repo/api/package-lock.json': '{}', 'repo/my app/package.json': '{}',
  })
  let hook: ((exec: unknown, next: () => Promise<unknown>) => Promise<{ kind: string; reason?: string }>) | undefined
  apply({ on: (_event: string, f: typeof hook) => { hook = f } } as never, { mode: 'deny', javascript: true, python: true, shellTools: ['bash', 'pwsh'] })
  const exec = { name: tool, arguments: { command }, agent: { session: { header: { cwd: join(root, 'repo') } } } }
  const result = await hook!(exec, async () => ({ kind: 'allow' }))
  return result.kind === 'allow' ? 'allow' : result.reason!.split('\n').at(-1)!.trim()
}

test('text that only mentions an install is not a command', async () => {
  for (const command of [
    'git commit -m "docs: clone it; npm install works"',
    'echo "run: cd app && npm install zod"',
    'cat > README.md <<EOF\n# Setup\nnpm install\nEOF',
    "printf 'one\nnpm install\n' > notes.txt",
    'ls # && npm install',
  ]) assert.equal(await decide(command), 'allow', command)
  assert.equal(await decide("@'\ndon't\nnpm install\n'@ | Set-Content README.md", 'pwsh'), 'allow')
})

test('the directory follows subshells, popd, cd - and Set-Location -Path', async () => {
  for (const command of ['(cd api && npm ci) && pnpm install', 'pushd api && npm ci && popd && pnpm install', 'cd api && npm ci && cd - && pnpm install', 'cd -- api && npm ci']) {
    assert.equal(await decide(command), 'allow', command)
  }
  assert.equal(await decide('(cd api && npm ci) && npm install zod'), 'pnpm add zod')
  assert.equal(await decide('Set-Location -Path api; npm install', 'pwsh'), 'allow')
  assert.equal(await decide('Push-Location api; npm ci; Pop-Location; npm install', 'pwsh'), 'pnpm install')
})

test('a cd to somewhere unknown or outside the repo does not use the repo manager', async () => {
  for (const command of ['cd "$(mktemp -d)" && npm install zod', 'cd $(mktemp -d) && npm install zod', 'cd ~/other && npm install', 'cd "$HOME/other" && npm install']) {
    assert.equal(await decide(command), 'allow', command)
  }
})

test('--prefix and -C are checked against the folder they name', async () => {
  for (const command of ['npm --prefix api ci', 'npm install --prefix api zod', 'npm -C api install']) assert.equal(await decide(command), 'allow', command)
  assert.equal(await decide('pnpm -C api install'), 'npm --prefix api install')
  assert.equal(await decide('npm install --prefix "my app" zod'), "pnpm -C 'my app' add zod")
})

test('redirections, comments and line continuations do not end up in the suggestion', async () => {
  assert.equal(await decide('npm install 2>&1 | tail -5'), 'pnpm install')
  assert.equal(await decide('npm install zod > log.txt 2>&1'), 'pnpm add zod')
  assert.equal(await decide('npm install # deps'), 'pnpm install')
  assert.equal(await decide('npm install \\\n  zod \\\n  react'), 'pnpm add zod react')
  assert.equal(await decide('pip install requests 2>&1'), 'uv add requests')
  assert.equal(await decide('npm install `\n  zod *> log.txt', 'pwsh'), 'pnpm add zod')
})

test('suggested packages are quoted, and option values are not packages', () => {
  assert.equal(suggest('npm install "react@>=18"', js('pnpm')), "pnpm add 'react@>=18'")
  assert.equal(suggest('pip install "foo; python_version<\'3.9\'"', py('uv')), 'uv add "foo; python_version<\'3.9\'"')
  assert.equal(suggest('npm install --loglevel error', js('pnpm')), 'pnpm install')
  assert.equal(suggest('pip install --trusted-host pypi.org requests', py('uv')), 'uv add requests')
})

test('peer, optional and prod flags use the target manager\'s spelling', () => {
  assert.equal(suggest('npm i --save-peer react', js('pnpm')), 'pnpm add --save-peer react')
  assert.equal(suggest('npm i -O fsevents', js('pnpm')), 'pnpm add -O fsevents')
  assert.equal(suggest('npm i -P zod', js('pnpm')), 'pnpm add zod')
  assert.equal(suggest('yarn add -P react', js('npm')), 'npm install --save-peer react')
  assert.equal(suggest('pnpm add -O fsevents', js('yarn')), 'yarn add --optional fsevents')
  assert.equal(suggest('npm i --location=global typescript', js('pnpm')), undefined)
})

test('an install behind &, a keyword or a wrapper is still seen', async () => {
  for (const command of ['npm run build & npm install zod', 'if true; then npm install zod; fi', '{ npm install zod; }', 'env CI=1 npm install zod', 'FOO="a b" npm install zod', 'sudo -E npm install zod']) {
    assert.equal(await decide(command), 'pnpm add zod', command)
  }
  assert.equal(await decide('if (Test-Path package.json) { npm install zod }', 'pwsh'), 'pnpm add zod')
})
