#!/usr/bin/env node
// Updates apps/orca/orca-plugin.json, apps/orca/release/runtime.json, and orca-catalog.json
// for a published Outrider binary release. Pure Node ESM with zero external dependencies.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION_TAG_RE = /^v(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/
const CHECKSUM_LINE_RE = /^([a-f0-9]{64})\s+\*?(outrider_[A-Za-z0-9_.-]+)$/
const SYSTEMS = ['darwin', 'linux', 'windows']
const ARCHES = ['amd64', 'arm64']

export function parseVersionTag(versionTag) {
  if (typeof versionTag !== 'string') {
    throw new Error(`Invalid release tag: ${String(versionTag)}`)
  }
  const match = VERSION_TAG_RE.exec(versionTag.trim())
  if (!match) {
    throw new Error(`Invalid release tag: ${versionTag}`)
  }
  return { tag: match[0], semver: match[1] }
}

export function compareSemver(a, b) {
  const toParts = (v) =>
    String(v)
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10))
  const pa = toParts(a)
  const pb = toParts(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function parseChecksums(checksumsText, versionTag) {
  const { tag, semver } = parseVersionTag(versionTag)
  const artifacts = {}
  for (const rawLine of String(checksumsText).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = CHECKSUM_LINE_RE.exec(line)
    if (!match) continue
    const [, digest, filename] = match
    for (const system of SYSTEMS) {
      for (const arch of ARCHES) {
        const ext = system === 'windows' ? 'zip' : 'tar.gz'
        if (filename === `outrider_${semver}_${system}_${arch}.${ext}`) {
          artifacts[`${system}_${arch}`] = { name: filename, sha256: digest }
        }
      }
    }
  }
  const keys = Object.keys(artifacts).sort()
  if (keys.length !== 6) {
    throw new Error(
      `Expected 6 platform runtime archives in checksums.txt for ${tag}, found ${keys.length}: ${keys.join(', ')}`
    )
  }
  const sortedArtifacts = {}
  for (const k of keys) {
    sortedArtifacts[k] = artifacts[k]
  }
  return { version: tag, artifacts: sortedArtifacts }
}

export function updatePluginAndRuntime({ rootDir, versionTag, checksumsText }) {
  const { tag, semver } = parseVersionTag(versionTag)
  const runtimeLock = parseChecksums(checksumsText, tag)

  const manifestPath = path.join(rootDir, 'apps', 'orca', 'orca-plugin.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (compareSemver(manifest.version, semver) > 0) {
    throw new Error(`Refusing to downgrade Orca plugin from ${manifest.version} to ${semver}`)
  }
  manifest.version = semver
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const runtimePath = path.join(rootDir, 'apps', 'orca', 'release', 'runtime.json')
  fs.mkdirSync(path.dirname(runtimePath), { recursive: true })
  fs.writeFileSync(runtimePath, `${JSON.stringify(runtimeLock, null, 2)}\n`, 'utf8')

  return { manifest, runtimeLock }
}

export function updateCatalog({ rootDir, catalogRef, releaseEntryPayload }) {
  const parsed =
    typeof releaseEntryPayload === 'string'
      ? JSON.parse(releaseEntryPayload)
      : releaseEntryPayload
  if (!parsed?.ok || !parsed?.result?.entry) {
    throw new Error(`release-entry payload invalid: ${JSON.stringify(parsed)}`)
  }
  const entry = parsed.result.entry

  const catalogPath = path.join(rootDir, 'orca-catalog.json')
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
  const plugin = catalog.plugins?.[0]
  if (!plugin || !plugin.source) {
    throw new Error('orca-catalog.json is missing plugins[0].source')
  }
  if (catalogRef) {
    plugin.source.ref = catalogRef
  }
  const existing = (plugin.releases ?? []).filter(
    (r) => r.version !== entry.version && r.commit !== entry.commit
  )
  plugin.releases = [entry, ...existing]
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8')
  return catalog
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        args[key] = true
      } else {
        args[key] = next
        i++
      }
    }
  }
  return args
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const mode = args.mode || 'all'
  const rootDir = path.resolve(String(args.root || '.'))

  if (mode === 'plugin' || mode === 'all') {
    if (!args.version || !args.checksums) {
      throw new Error('Usage: prepare_orca_release.mjs --mode plugin|all --root <dir> --version <vX.Y.Z> --checksums <file>')
    }
    const checksumsText = fs.readFileSync(path.resolve(String(args.checksums)), 'utf8')
    updatePluginAndRuntime({ rootDir, versionTag: String(args.version), checksumsText })
  }

  if (mode === 'catalog' || mode === 'all') {
    if (!args['release-entry']) {
      throw new Error('Usage: prepare_orca_release.mjs --mode catalog|all --root <dir> --release-entry <file> [--catalog-ref <ref>]')
    }
    const releaseEntryPayload = fs.readFileSync(path.resolve(String(args['release-entry'])), 'utf8')
    updateCatalog({
      rootDir,
      catalogRef: args['catalog-ref'] ? String(args['catalog-ref']) : undefined,
      releaseEntryPayload
    })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
