// SHA-256-verified, app-private Outrider CLI runtime provisioning.
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultRunner, type CommandRunner } from './exec'

export interface RuntimeArtifact {
  name: string
  sha256: string
}

export interface RuntimeReleaseManifest {
  version: string
  artifacts: Record<string, RuntimeArtifact>
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

export interface InstallRuntimeOptions {
  manifest?: RuntimeReleaseManifest
  platform?: NodeJS.Platform
  arch?: string
  extractRunner?: CommandRunner
}

export interface InstallRuntimeResult {
  path: string
  version: string
}

export const VERSION_RE = /^v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/
const SHA256_RE = /^[a-f0-9]{64}$/
const SAFE_ARCHIVE_RE = /^outrider_[A-Za-z0-9_.-]+\.(?:tar\.gz|zip)$/
const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 60_000
const RELEASE_DOWNLOAD_BASE = 'https://github.com/appetizers-io/outrider/releases/download'

const inFlightInstalls = new Map<string, Promise<InstallRuntimeResult>>()

function resolveManifestPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(here, '..', 'release', 'runtime.json'),
    path.resolve(here, 'release', 'runtime.json')
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return candidates[0]
}

export function getPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const sysMap: Partial<Record<NodeJS.Platform, string>> = {
    darwin: 'darwin',
    linux: 'linux',
    win32: 'windows'
  }
  const archMap: Record<string, string> = {
    arm64: 'arm64',
    x64: 'amd64'
  }
  const sys = sysMap[platform]
  const normalizedArch = archMap[arch]
  return sys && normalizedArch ? `${sys}_${normalizedArch}` : ''
}

export function getBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'outrider.exe' : 'outrider'
}

export function readRuntimeRelease(manifestPath?: string): RuntimeReleaseManifest {
  const filePath = manifestPath ?? resolveManifestPath()
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<RuntimeReleaseManifest>
    const version = typeof raw.version === 'string' ? raw.version : ''
    const artifacts: Record<string, RuntimeArtifact> = {}
    if (raw.artifacts && typeof raw.artifacts === 'object') {
      for (const [key, val] of Object.entries(raw.artifacts)) {
        if (
          val &&
          typeof val === 'object' &&
          typeof val.name === 'string' &&
          typeof val.sha256 === 'string'
        ) {
          artifacts[key] = { name: val.name, sha256: val.sha256 }
        }
      }
    }
    return { version, artifacts }
  } catch {
    return { version: '', artifacts: {} }
  }
}

export function getPrivateRuntimePath(
  stateDir: string,
  manifest?: RuntimeReleaseManifest,
  platform: NodeJS.Platform = process.platform
): string | null {
  const release = manifest ?? readRuntimeRelease()
  if (!VERSION_RE.test(release.version)) return null
  return path.join(stateDir, 'runtime', release.version, getBinaryName(platform))
}

function validateArtifact(
  release: RuntimeReleaseManifest,
  platformKey: string
): { version: string; artifact: RuntimeArtifact } {
  if (!VERSION_RE.test(release.version)) {
    throw new Error('Invalid pinned runtime version in release/runtime.json')
  }
  if (!platformKey) {
    throw new Error('Unsupported operating system or architecture for pinned Outrider runtime')
  }
  const artifact = release.artifacts[platformKey]
  if (!artifact) {
    throw new Error(
      `No pinned Outrider runtime artifact for platform ${platformKey}. Install outrider manually on PATH.`
    )
  }
  const semver = release.version.slice(1)
  const expectedExt = platformKey.startsWith('windows_') ? 'zip' : 'tar.gz'
  const expectedName = `outrider_${semver}_${platformKey}.${expectedExt}`
  if (
    !SAFE_ARCHIVE_RE.test(artifact.name) ||
    artifact.name !== expectedName ||
    !SHA256_RE.test(artifact.sha256)
  ) {
    throw new Error('Invalid runtime release manifest entry')
  }
  return { version: release.version, artifact }
}

export function canInstallPinnedRuntime(
  manifest?: RuntimeReleaseManifest,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): boolean {
  const release = manifest ?? readRuntimeRelease()
  const platformKey = getPlatformKey(platform, arch)
  try {
    validateArtifact(release, platformKey)
    return true
  } catch {
    return false
  }
}

async function downloadAndVerify(
  url: string,
  destPath: string,
  expectedSha256: string,
  fetchFn: FetchFn
): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  try {
    const response = await fetchFn(url, { signal: controller.signal, redirect: 'follow' })
    if (!response.ok) {
      throw new Error(`Failed to download Outrider runtime (HTTP ${response.status})`)
    }

    const hash = crypto.createHash('sha256')
    const chunks: Uint8Array[] = []
    let totalBytes = 0

    if (response.body) {
      const reader = response.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          totalBytes += value.byteLength
          if (totalBytes > MAX_DOWNLOAD_BYTES) {
            throw new Error('Outrider runtime download exceeds size limit')
          }
          hash.update(value)
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer())
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error('Outrider runtime download exceeds size limit')
      }
      hash.update(buf)
      chunks.push(buf)
    }

    const actualSha256 = hash.digest('hex')
    const expectedBuf = Buffer.from(expectedSha256, 'hex')
    const actualBuf = Buffer.from(actualSha256, 'hex')
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      throw new Error(
        `Outrider runtime SHA-256 checksum mismatch (expected ${expectedSha256}, got ${actualSha256}); nothing was installed`
      )
    }

    fs.writeFileSync(destPath, Buffer.concat(chunks))
  } finally {
    clearTimeout(timer)
  }
}

function assertSafeArchiveEntry(entry: string, binName: string): boolean {
  const normalized = entry.replace(/\\/g, '/')
  if (normalized.startsWith('/') || normalized.includes('..')) {
    return false
  }
  return normalized === binName || normalized === `./${binName}`
}

async function extractBinarySafely(
  archivePath: string,
  extractDir: string,
  binName: string,
  isZip: boolean,
  extractRunner: CommandRunner
): Promise<string> {
  if (isZip) {
    // Prefer bsdtar on Windows (built-in on Windows 10/11); fall back to PowerShell Expand-Archive.
    const tarRes = await extractRunner('tar', ['-xf', archivePath, '-C', extractDir, binName], {
      timeoutMs: 30_000
    })
    if (tarRes.code !== 0) {
      const psScript = `Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force`
      const psRes = await extractRunner(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', psScript, archivePath, extractDir],
        { timeoutMs: 30_000 }
      )
      if (psRes.code !== 0) {
        throw new Error(
          `Failed to extract Outrider runtime zip: ${psRes.stderr || tarRes.stderr || 'unknown error'}`
        )
      }
    }
  } else {
    const listRes = await extractRunner('tar', ['-tzf', archivePath], { timeoutMs: 30_000 })
    if (listRes.code !== 0) {
      throw new Error(`Failed to inspect Outrider runtime archive: ${listRes.stderr || 'tar failed'}`)
    }
    const entries = listRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const matches = entries.filter((entry) => assertSafeArchiveEntry(entry, binName))
    if (matches.length !== 1) {
      throw new Error(`Outrider runtime archive must contain exactly one ${binName} executable`)
    }
    const extractRes = await extractRunner(
      'tar',
      ['-xzf', archivePath, '-C', extractDir, matches[0]],
      { timeoutMs: 30_000 }
    )
    if (extractRes.code !== 0) {
      throw new Error(
        `Failed to extract Outrider runtime archive: ${extractRes.stderr || 'tar failed'}`
      )
    }
  }

  const candidate = path.join(extractDir, binName)
  if (!fs.existsSync(candidate)) {
    throw new Error(`Extracted archive did not contain ${binName}`)
  }
  const stat = fs.lstatSync(candidate)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Extracted runtime entry is not a regular file')
  }
  const realExtractDir = fs.realpathSync(extractDir)
  const realCandidate = fs.realpathSync(candidate)
  if (path.dirname(realCandidate) !== realExtractDir) {
    throw new Error('Extracted runtime path escaped extraction directory')
  }
  return candidate
}

async function performInstall(
  stateDir: string,
  privatePath: string,
  version: string,
  artifact: RuntimeArtifact,
  platform: NodeJS.Platform,
  runner: CommandRunner,
  fetchFn: FetchFn,
  extractRunner: CommandRunner
): Promise<InstallRuntimeResult> {
  const targetDir = path.dirname(privatePath)
  const binName = getBinaryName(platform)
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 })

  const tempDir = fs.mkdtempSync(path.join(targetDir, '.install-'))
  try {
    const archivePath = path.join(tempDir, artifact.name)
    const url = `${RELEASE_DOWNLOAD_BASE}/${version}/${artifact.name}`
    await downloadAndVerify(url, archivePath, artifact.sha256, fetchFn)

    const extractDir = path.join(tempDir, 'extract')
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 })

    const extractedBin = await extractBinarySafely(
      archivePath,
      extractDir,
      binName,
      artifact.name.endsWith('.zip'),
      extractRunner
    )

    if (platform !== 'win32') {
      fs.chmodSync(extractedBin, 0o755)
    }

    const compat = await runner(extractedBin, ['crew', 'scan', '--help'], { timeoutMs: 10_000 })
    if (compat.code !== 0 || !compat.stdout.includes('--state-dir')) {
      throw new Error(
        `Downloaded Outrider runtime failed compatibility check: ${(compat.stderr || compat.stdout).trim() || 'missing --state-dir'}`
      )
    }

    fs.renameSync(extractedBin, privatePath)
    return { path: privatePath, version }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function installPinnedRuntime(
  stateDir: string,
  runner: CommandRunner = defaultRunner,
  fetchFn: FetchFn = globalThis.fetch,
  options: InstallRuntimeOptions = {}
): Promise<InstallRuntimeResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const release = options.manifest ?? readRuntimeRelease()
  const platformKey = getPlatformKey(platform, arch)
  const { version, artifact } = validateArtifact(release, platformKey)

  const privatePath = getPrivateRuntimePath(stateDir, release, platform)
  if (!privatePath) {
    throw new Error('Could not compute private runtime install path')
  }

  const existing = inFlightInstalls.get(privatePath)
  if (existing) {
    return existing
  }

  const extractRunner = options.extractRunner ?? defaultRunner
  const promise = performInstall(
    stateDir,
    privatePath,
    version,
    artifact,
    platform,
    runner,
    fetchFn,
    extractRunner
  ).finally(() => {
    inFlightInstalls.delete(privatePath)
  })

  inFlightInstalls.set(privatePath, promise)
  return promise
}
