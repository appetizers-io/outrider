import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  compareSemver,
  parseChecksums,
  parseVersionTag,
  updateCatalog,
  updatePluginAndRuntime
} from './prepare_orca_release.mjs'

const SAMPLE_CHECKSUMS = [
  `${'a'.repeat(64)}  outrider_0.5.0_darwin_amd64.tar.gz`,
  `${'b'.repeat(64)}  outrider_0.5.0_darwin_arm64.tar.gz`,
  `${'c'.repeat(64)}  outrider_0.5.0_linux_amd64.tar.gz`,
  `${'d'.repeat(64)}  outrider_0.5.0_linux_arm64.tar.gz`,
  `${'e'.repeat(64)}  outrider_0.5.0_windows_amd64.zip`,
  `${'f'.repeat(64)} *outrider_0.5.0_windows_arm64.zip`
].join('\n')

function makeFixtureRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outrider-orca-rel-'))
  fs.mkdirSync(path.join(dir, 'apps', 'orca', 'release'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'apps', 'orca', 'orca-plugin.json'),
    JSON.stringify({ id: 'outrider', version: '0.4.0' }, null, 2)
  )
  fs.writeFileSync(
    path.join(dir, 'orca-catalog.json'),
    JSON.stringify(
      {
        catalogVersion: 2,
        owner: 'appetizers-io',
        name: 'Appetizers Orca Plugins',
        plugins: [
          {
            id: 'appetizers-io.outrider',
            source: { kind: 'git', url: 'https://github.com/appetizers-io/outrider', ref: 'v0.4.0', path: 'apps/orca' },
            releases: [{ version: '0.4.0', commit: '1'.repeat(40), contentHash: '2'.repeat(64) }]
          }
        ]
      },
      null,
      2
    )
  )
  return dir
}

test('parseVersionTag validates tags and extracts semver', () => {
  assert.deepEqual(parseVersionTag('v0.5.0'), { tag: 'v0.5.0', semver: '0.5.0' })
  assert.throws(() => parseVersionTag('0.5.0'), /Invalid release tag/)
  assert.throws(() => parseVersionTag('v0.5'), /Invalid release tag/)
})

test('compareSemver orders versions correctly', () => {
  assert.ok(compareSemver('0.4.0', '0.5.0') < 0)
  assert.equal(compareSemver('0.5.0', '0.5.0'), 0)
  assert.ok(compareSemver('1.0.0', '0.9.9') > 0)
})

test('parseChecksums extracts all 6 platform archives and rejects incomplete checksums', () => {
  const lock = parseChecksums(SAMPLE_CHECKSUMS, 'v0.5.0')
  assert.equal(lock.version, 'v0.5.0')
  assert.deepEqual(Object.keys(lock.artifacts), [
    'darwin_amd64',
    'darwin_arm64',
    'linux_amd64',
    'linux_arm64',
    'windows_amd64',
    'windows_arm64'
  ])
  assert.equal(lock.artifacts.windows_arm64.sha256, 'f'.repeat(64))

  assert.throws(
    () => parseChecksums(SAMPLE_CHECKSUMS.split('\n').slice(0, 5).join('\n'), 'v0.5.0'),
    /Expected 6 platform runtime archives/
  )
})

test('updatePluginAndRuntime updates manifest version and writes runtime.json while refusing downgrades', () => {
  const rootDir = makeFixtureRoot()
  const { manifest, runtimeLock } = updatePluginAndRuntime({
    rootDir,
    versionTag: 'v0.5.0',
    checksumsText: SAMPLE_CHECKSUMS
  })
  assert.equal(manifest.version, '0.5.0')
  assert.equal(runtimeLock.version, 'v0.5.0')

  const writtenManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'apps/orca/orca-plugin.json'), 'utf8'))
  const writtenRuntime = JSON.parse(fs.readFileSync(path.join(rootDir, 'apps/orca/release/runtime.json'), 'utf8'))
  assert.equal(writtenManifest.version, '0.5.0')
  assert.equal(writtenRuntime.artifacts.darwin_arm64.name, 'outrider_0.5.0_darwin_arm64.tar.gz')

  assert.throws(
    () =>
      updatePluginAndRuntime({
        rootDir,
        versionTag: 'v0.3.0',
        checksumsText: SAMPLE_CHECKSUMS.replaceAll('0.5.0', '0.3.0')
      }),
    /Refusing to downgrade/
  )
})

test('updateCatalog pins source.ref and prepends deduplicated release entry', () => {
  const rootDir = makeFixtureRoot()
  const catalog = updateCatalog({
    rootDir,
    catalogRef: 'orca-v0.5.0',
    releaseEntryPayload: {
      ok: true,
      result: {
        entry: { version: '0.5.0', commit: '9'.repeat(40), contentHash: '8'.repeat(64) }
      }
    }
  })

  assert.equal(catalog.plugins[0].source.ref, 'orca-v0.5.0')
  assert.equal(catalog.plugins[0].releases.length, 2)
  assert.equal(catalog.plugins[0].releases[0].version, '0.5.0')
  assert.equal(catalog.plugins[0].releases[1].version, '0.4.0')
})
