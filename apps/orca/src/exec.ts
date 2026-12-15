// Subprocess execution, PATH discovery, and Outrider environment doctor checks.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { DoctorCheck, DoctorReport } from './protocol'
import { defaultStateDir, runConfigCheck } from './outrider-cli'
import { canInstallPinnedRuntime, getPrivateRuntimePath, readRuntimeRelease } from './runtime'

const execFileAsync = promisify(execFile)

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  options?: { cwd?: string; input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }
) => Promise<CommandResult>

export const defaultRunner: CommandRunner = async (cmd, args, options = {}) => {
  try {
    const child = execFileAsync(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? buildEnv(),
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024
    })
    if (options.input !== undefined && child.child.stdin) {
      child.child.stdin.write(options.input)
      child.child.stdin.end()
    }
    const { stdout, stderr } = await child
    return { code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const exitCode = typeof e.code === 'number' ? e.code : 1
    return {
      code: exitCode,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? '')
    }
  }
}

export function buildEnv(): NodeJS.ProcessEnv {
  const home = os.homedir()
  const existing = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extras =
    process.platform === 'win32'
      ? [path.join(home, '.local', 'bin')]
      : [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
  const deduped = Array.from(new Set([...existing, ...extras]))
  return {
    ...process.env,
    PATH: deduped.join(path.delimiter)
  }
}

export function findExecutableOnPath(name: string, env = buildEnv()): string | null {
  const binName = process.platform === 'win32' && !name.endsWith('.exe') ? `${name}.exe` : name
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, binName)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // continue
    }
  }
  return null
}

export function findOrcaBin(env: NodeJS.ProcessEnv = buildEnv()): string | null {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv
  const fromPath =
    findExecutableOnPath(process.platform === 'linux' ? 'orca-ide' : 'orca', env) ||
    findExecutableOnPath('orca', env)
  if (fromPath) return fromPath
  if (process.platform === 'darwin') {
    for (const candidate of [
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      path.join(os.homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca')
    ]) {
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return null
}

export async function discoverOutrider(
  configuredBin?: string,
  runner: CommandRunner = defaultRunner,
  stateDir: string = defaultStateDir()
): Promise<{ ready: boolean; path: string; version: string; reason?: string }> {
  const env = buildEnv()
  const home = os.homedir()
  const binName = process.platform === 'win32' ? 'outrider.exe' : 'outrider'
  const privateRuntime = getPrivateRuntimePath(stateDir)
  const candidates = Array.from(
    new Set(
      [
        configuredBin?.trim(),
        process.env.OUTRIDER_BIN?.trim(),
        findExecutableOnPath('outrider', env),
        path.join(home, '.local', 'bin', binName),
        '/opt/homebrew/bin/outrider',
        '/usr/local/bin/outrider',
        privateRuntime
      ].filter((c): c is string => Boolean(c))
    )
  )

  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue
    } catch {
      continue
    }
    const scanHelp = await runner(candidate, ['crew', 'scan', '--help'], { timeoutMs: 10_000, env })
    const promptHelp = await runner(candidate, ['crew', 'session-prompt', '--help'], {
      timeoutMs: 10_000,
      env
    })
    const captureHelp = await runner(candidate, ['crew', 'capture', '--help'], {
      timeoutMs: 10_000,
      env
    })
    if (
      scanHelp.code === 0 &&
      scanHelp.stdout.includes('--state-dir') &&
      promptHelp.code === 0 &&
      promptHelp.stdout.includes('ownership') &&
      captureHelp.code === 0 &&
      captureHelp.stdout.includes('--pr')
    ) {
      const ver = await runner(candidate, ['--version'], { timeoutMs: 10_000, env })
      const versionMatch = /\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?/.exec(ver.stdout)
      return {
        ready: true,
        path: candidate,
        version: versionMatch?.[0] ?? 'unknown'
      }
    }
  }

  return {
    ready: false,
    path: configuredBin?.trim() || '',
    version: '',
    reason: 'Compatible outrider binary not found on PATH or ~/.local/bin'
  }
}

export async function runDoctor(
  configuredBin: string | undefined,
  stateDir: string,
  scanConfig: Record<string, unknown> | null,
  runner: CommandRunner = defaultRunner
): Promise<DoctorReport> {
  const env = buildEnv()
  const runtime = await discoverOutrider(configuredBin, runner, stateDir)
  const release = readRuntimeRelease()
  const pinnedVersion = release.version || ''
  const canInstallRuntime = !runtime.ready && canInstallPinnedRuntime(release)
  const checks: DoctorCheck[] = [
    {
      name: 'outrider',
      ready: runtime.ready,
      detail: runtime.ready
        ? `${runtime.path} (v${runtime.version})`
        : runtime.reason || 'Not found',
      ...(runtime.ready
        ? {}
        : {
            help: canInstallRuntime
              ? `Install the pinned Outrider runtime (${pinnedVersion}) below, install outrider on PATH or ~/.local/bin, or set outriderBin in plugin settings.`
              : 'Install outrider on PATH or ~/.local/bin, or set outriderBin in plugin settings.'
          })
    }
  ]

  const gitPath = findExecutableOnPath('git', env)
  let gitOk = false
  let gitDetail = 'Not found'
  if (gitPath) {
    const res = await runner(gitPath, ['--version'], { timeoutMs: 10_000, env })
    gitOk = res.code === 0
    gitDetail = gitOk ? res.stdout.trim() : res.stderr.trim() || 'git failed'
  }
  checks.push({
    name: 'git',
    ready: gitOk,
    detail: gitDetail,
    ...(gitOk ? {} : { help: 'Install Git so Outrider can fetch PR commits into Orca worktrees.' })
  })

  const ghPath = findExecutableOnPath('gh', env)
  let ghOk = false
  let ghDetail = 'Not found'
  if (ghPath) {
    const res = await runner(ghPath, ['auth', 'status', '--hostname', 'github.com'], {
      timeoutMs: 15_000,
      env
    })
    ghOk = res.code === 0
    ghDetail = ghOk ? 'Authenticated to github.com' : (res.stderr || res.stdout).trim().slice(0, 180)
  }
  checks.push({
    name: 'gh',
    ready: ghOk,
    detail: ghDetail,
    ...(ghOk ? {} : { help: 'Install GitHub CLI and run `gh auth login`.' })
  })

  if (runtime.ready && scanConfig) {
    const cfgCheck = await runConfigCheck(runtime.path, scanConfig, stateDir, runner)
    checks.push({
      name: 'config',
      ready: cfgCheck.ok,
      detail: cfgCheck.ok ? 'Valid Outrider scan configuration' : cfgCheck.error || 'Invalid config',
      ...(cfgCheck.ok ? {} : { help: 'Check repository settings in the Repos tab.' })
    })
  }

  return {
    ready: checks.every((c) => c.ready),
    binaryPath: runtime.path,
    binaryVersion: runtime.version,
    stateDir,
    canInstallRuntime,
    pinnedVersion,
    checks
  }
}
