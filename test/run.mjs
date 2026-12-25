/**
 * Test runner.
 *
 * One file, no dependencies, no fixtures beyond what the modules themselves can
 * build (docs/v1-09 §6). It runs against `node:test`, so `node --test` and plain
 * `node test/run.mjs` both work.
 *
 * The rule this suite is built around: every test states a fact that would be a
 * BUG if it stopped being true. A test that only restates the implementation
 * ("parse() calls split()") is worse than no test, because it will happily pass
 * after the behaviour changes.
 *
 * The one thing it deliberately does NOT do is touch a real profile. Packing is
 * exercised against a profile-shaped fixture built in a temp directory, and
 * installing is exercised only up to the read-only plan stage (docs/v1-09 §5,
 * note on step 13: writing to a profile needs a real one, and that is a manual
 * step, not a unit test).
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import hostSemver from 'semver'

import * as semver from '../lib/semver.js'
import * as yaml from '../lib/yaml.js'
import * as pluginsTxt from '../lib/plugins-txt.js'
import * as redact from '../lib/redact.js'
import * as tar from '../lib/tar.js'
import * as fsx from '../lib/fsx.js'
import * as profile from '../lib/profile.js'
import * as configMerge from '../lib/config-merge.js'
import * as defaults from '../lib/defaults.js'
import * as errors from '../lib/errors.js'
import { planPlugins, buildMetadata, dshRangeOf, platformOf, writeModpack, matchPostInstall } from '../lib/packer.js'

/** A scratch directory that is removed even when a test throws. */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-modpack-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------- semver ----

test('semver: prerelease ranges and the exact upper bound DSH needs', () => {
  // The DSH runtime ships prereleases (0.2.3-alpha.2), so a range that excludes
  // prereleases would reject the very version it is meant to describe.
  assert.equal(semver.satisfies('0.2.3-alpha.2', '>=0.2.3-0 <0.3.0', { includePrerelease: true }), true)
  // `0.3.0-alpha.1` is BELOW `<0.3.0` under SemVer §11.4 (a prerelease
  // precedes its release), so it is inside the range. node-semver agrees; the
  // range still keeps the next minor's releases out, which is the point.
  assert.equal(semver.satisfies('0.3.0-alpha.1', '>=0.2.3-0 <0.3.0', { includePrerelease: true }), true)
  assert.equal(semver.satisfies('0.3.0', '>=0.2.3-0 <0.3.0', { includePrerelease: true }), false)
  assert.equal(semver.satisfies('0.2.9', '>=0.2.3-0 <0.3.0'), true)
  // Without the flag a prerelease only matches when the range names a
  // prerelease of the SAME core — `0.2.3-0` covers `0.2.3-alpha.2`, but
  // `0.2.4-alpha.2` falls outside because no comparator mentions 0.2.4.
  assert.equal(semver.satisfies('0.2.3-alpha.2', '>=0.2.3-0 <0.3.0'), true)
  assert.equal(semver.satisfies('0.2.4-alpha.2', '>=0.2.3-0 <0.3.0'), false)
  // The packer must pass the flag, otherwise a future 0.2.4-alpha build of DSH
  // would be refused by the very range written to admit it.
  assert.equal(semver.satisfies('0.2.4-alpha.2', '>=0.2.3-0 <0.3.0', { includePrerelease: true }), true)
})

test('semver: caret and tilde behave like npm', () => {
  assert.equal(semver.satisfies('1.9.9', '^1.2.3'), true)
  assert.equal(semver.satisfies('2.0.0', '^1.2.3'), false)
  // ^0.x is NOT ^1.x: a 0.x minor bump is a breaking change by convention.
  assert.equal(semver.satisfies('0.5.0', '^0.4.1'), false)
  assert.equal(semver.satisfies('0.4.9', '^0.4.1'), true)
  assert.equal(semver.satisfies('1.2.9', '~1.2.3'), true)
  assert.equal(semver.satisfies('1.3.0', '~1.2.3'), false)
})

test('semver: an unsupported range is reported, not silently treated as no-match', () => {
  // The distinction matters: "does not match" is a decision, "cannot tell" is a
  // reason to warn the user. Collapsing them would hide a pack that cannot work.
  // The return value names WHICH alternative could not be read, so a caller can
  // quote it back to the user instead of saying "bad range" about a good one.
  assert.equal(semver.unsupportedRange('1.2.x'), '1.2.x')
  assert.equal(semver.unsupportedRange('1.2.3 - 2.0.0'), '1.2.3 - 2.0.0')
  assert.equal(semver.unsupportedRange('^1.2.3'), null)
  assert.equal(semver.unsupportedRange('>=1.0.0 <2.0.0'), null)
  // `||` is supported, and one bad branch still poisons the whole range.
  assert.equal(semver.unsupportedRange('^1.2.3 || 2.x'), '2.x')
})

test('semver: rangeFromVersions keeps a single version exact and widens only when it must', () => {
  assert.equal(semver.rangeFromVersions(['1.4.2'], () => true), '1.4.2')
  // Everything compatible: one caret covers it.
  assert.equal(semver.rangeFromVersions(['1.4.2', '1.9.0'], () => true), '^1.4.2')
  // A major straddle cannot be spelled with a caret without over-promising.
  assert.equal(semver.rangeFromVersions(['1.4.2', '2.1.0'], () => true), '>=1.4.2 <3.0.0')
})

test('semver: compare orders prereleases below their release', () => {
  assert.equal(semver.compare('1.0.0-alpha.1', '1.0.0'), -1)
  assert.equal(semver.compare('1.0.0-alpha.1', '1.0.0-alpha.2'), -1)
  assert.equal(semver.compare('1.0.0', '1.0.0'), 0)
})

// ------------------------------------------------------------------ yaml ----

test('yaml: a key containing a colon is a key, not the end of an entry', () => {
  // Real keys look like `include:mnemon-strategy-auto-capture:`. Splitting on the
  // first colon loses everything after it; splitting on the last colon loses the
  // next entry. The colon that ends a key is the first one followed by a space
  // or end-of-line — this is the bug that made an 884-line patch parse as 9
  // entries instead of 20.
  const text = ['- id: include:thing:', '  config:', '    a: 1', '- id: second'].join('\n')
  const parsed = yaml.parse(text)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].id, 'include:thing:')
  assert.deepEqual(parsed[0].config, { a: 1 })
  assert.equal(parsed[1].id, 'second')
})

test('yaml: an unsupported construct throws instead of being guessed at', () => {
  // A wrong guess here corrupts the user's configuration file on the next write.
  assert.throws(() => yaml.parse('a: &anchor 1\n'), yaml.YamlUnsupported)
  assert.throws(() => yaml.parse('a: *alias\n'), yaml.YamlUnsupported)
  assert.throws(() => yaml.parse('a: !!str 1\n'), yaml.YamlUnsupported)
})

test('yaml: block scalars are read, because whole bundle layers use them', () => {
  // A parser that refuses these skips the layer silently, and a skipped layer is
  // an entire bundle's worth of entries missing from config attribution.
  assert.deepEqual(yaml.parse('a: |\n  one\n  two\n'), { a: 'one\ntwo\n' })
  assert.deepEqual(yaml.parse('a: |-\n  one\n  two\n'), { a: 'one\ntwo' })
  assert.deepEqual(yaml.parse('a: >\n  one\n  two\n'), { a: 'one two\n' })
  // An expression folded across lines is the shape dsh-mnemon ships.
  const folded = yaml.parse('a: !!js >-\n  (() => {\n    return 1\n  })()\n')
  assert.ok(folded.a instanceof yaml.JsExpression)
  assert.equal(folded.a.expression, '(() => {\n  return 1\n})()')
  // And it survives a round trip as the tag, not as a quoted string.
  assert.equal(yaml.scalarToYaml(folded.a), '!!js (() => {\n  return 1\n})()')
})

test('yaml: serialize then parse round-trips the value', () => {
  const value = [
    { id: 'a', config: { list: [1, 2], nested: { yes: true, nothing: null }, text: 'has # hash' } },
    { id: 'b', disabled: true },
  ]
  const text = yaml.serialize(value)
  assert.deepEqual(yaml.parse(text), value)
})

test('yaml: locateEntries reports the line span of each entry', () => {
  const text = ['# header', '- id: a', '  config:', '    x: 1', '', '- id: b'].join('\n')
  const located = yaml.locateEntries(text)
  assert.deepEqual(located.map((row) => row.id), ['a', 'b'])
  assert.equal(located[0].startLine, 1)
  assert.equal(located[0].endLine, 4)
})

// ------------------------------------------------------------ plugins.txt ----

test('plugins.txt: a git commit fragment is not a version pin', () => {
  // `git+ssh://git@host/repo.git#abc1234` — the `#` belongs to the spec. Treating
  // it as the pin separator would turn the commit into a version string.
  const spec = 'git+ssh://git@github.com/x/y.git#abc1234'
  const parsed = pluginsTxt.parseLine(`${spec}  # 1.2.3`, 1)
  assert.equal(parsed.spec, spec)
  assert.equal(parsed.pin, '1.2.3')

  const bare = pluginsTxt.parseLine(spec, 1)
  assert.equal(bare.spec, spec)
  assert.equal(bare.pin, undefined)
})

test('plugins.txt: spec shapes are classified in an order that cannot mislead', () => {
  // A tarball URL must not be read as a git URL, and a path must win over both.
  assert.equal(pluginsTxt.classifySpec('./vendor/x-1.0.0.tar.gz'), 'path')
  assert.equal(pluginsTxt.classifySpec('https://example.com/x.tgz'), 'tarball')
  assert.equal(pluginsTxt.classifySpec('git+https://github.com/a/b.git'), 'git')
  assert.equal(pluginsTxt.classifySpec('git@github.com:a/b.git'), 'git')
  assert.equal(pluginsTxt.classifySpec('@scope/name@^1.2.0'), 'registry')
  assert.equal(pluginsTxt.classifySpec('name'), 'registry')
})

test('plugins.txt: a scoped package with a range containing spaces survives', () => {
  // DSH's own bundle ranges look like `>=0.2.3-0 <0.3.0` — a space inside a spec.
  const parsed = pluginsTxt.parseLine('@scope/name@>=0.2.3-0 <0.3.0', 1)
  assert.equal(parsed.spec, '@scope/name@>=0.2.3-0 <0.3.0')
  assert.equal(pluginsTxt.packageNameOf(parsed.spec), '@scope/name')
})

test('plugins.txt: serialize is a fixed point', () => {
  const rows = [{ spec: '@a/b@^1.0.0', pin: '1.2.3' }, { spec: 'c', pin: undefined }]
  const text = pluginsTxt.serialize(rows)
  assert.deepEqual(pluginsTxt.parse(text).plugins.map((row) => [row.spec, row.pin]), [
    ['@a/b@^1.0.0', '1.2.3'],
    ['c', undefined],
  ])
})

// ---------------------------------------------------------------- redact ----

test('redact: secret-looking keys are blanked, lookalikes are not', () => {
  // `monkey` ends in "key" and is not a secret. Getting this wrong either leaks a
  // password or silently destroys a configuration field.
  assert.equal(redact.isSecretKey('password'), true)
  assert.equal(redact.isSecretKey('hub.token'), true)
  assert.equal(redact.isSecretKey('apiKey'), true)
  assert.equal(redact.isSecretKey('monkey'), false)
  assert.equal(redact.isSecretKey('keys'), false)
  assert.equal(redact.isSecretKey('keywords'), false)
  assert.equal(redact.isSecretKey('publicKey'), false)
  assert.equal(redact.isSecretKey('timeoutMs'), false)
})

test('redact: blanking keeps the shape so a config stays loadable', () => {
  // A string replaced by an object, or a missing key, would break the plugin that
  // reads this configuration. An empty string is the "not configured" value every
  // plugin already handles.
  const input = { password: 'hunter2', hub: { token: 'abc', url: 'http://x' }, list: [1, 2] }
  const result = redact.redactValue(input)
  assert.deepEqual(result.value, { password: '', hub: { token: '', url: 'http://x' }, list: [1, 2] })
  assert.deepEqual(result.redacted.sort(), ['hub.token', 'password'])
})

test('redact: the three modes actually differ (audit: all must not be auto)', () => {
  // auto's word-segment rules catch leading and trailing derivatives
  // (tokenRefreshInterval, tokenMapStore) but keep a key where the sensitive
  // word is buried mid-name (storeTokenMap — both neighbours are words).
  const target = { storeTokenMap: 'mem', monkey: 'primate', password: 'x' }
  const auto = redact.redactValue(target)
  assert.deepEqual(auto.value, { storeTokenMap: 'mem', monkey: 'primate', password: '' })
  // all is opt-in paranoia: any key CONTAINING a five-letter secret word goes,
  // while the vetoes (monkey is not a key) still hold.
  const all = redact.redactValue(target, { expandKeys: true })
  assert.deepEqual(all.value, { storeTokenMap: '', monkey: 'primate', password: '' })
  assert.deepEqual(all.redacted.sort(), ['password', 'storeTokenMap'])
  // none keeps every value but still blanks value-shaped secrets: an unmasked
  // credential is never what anyone meant.
  const shaped = { storeTokenMap: 'mem', note: 'bearer sk-abcdef0123456789' }
  const none = redact.redactValue(shaped, { redactSecrets: false })
  assert.deepEqual(none.value, { storeTokenMap: 'mem', note: '' })
  assert.deepEqual(none.redacted, ['note'])
})

test('redact: a secret value under an innocent key is still caught', () => {
  assert.equal(redact.looksSecret('ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), true)
  assert.equal(redact.looksSecret('sk-live-abcdefghijklmnop'), true)
  assert.equal(redact.looksSecret('hello world'), false)
})

test('redact: none mode writes everything, including credentials', () => {
  // This mode exists for private packs. Its whole point is to NOT strip.
  const result = redact.redactValue({ password: 'x' }, { redactSecrets: false })
  assert.deepEqual(result.value, { password: 'x' })
  assert.deepEqual(result.redacted, [])
})

// ------------------------------------------------------------------- tar ----

test('tar: a long path is split across name and prefix, not truncated', () => {
  // ustar has 100 bytes of name and 155 of prefix. Truncating would write a file
  // under the wrong name; refusing would make modpacks of deep trees impossible.
  const deep = `package/${'a'.repeat(60)}/${'b'.repeat(60)}/file.js`
  assert.ok(deep.length > 100)
  const buffer = tar.createTar([{ path: deep, content: 'hello' }])
  const read = tar.readTar(buffer)
  assert.equal(read.entries.length, 1)
  assert.equal(read.entries[0].path, deep)
  assert.equal(read.entries[0].content.toString(), 'hello')
})

test('tar: an entry whose path cannot fit is refused rather than written wrong', () => {
  // 300 bytes with a single slash: name would be 299 (>100) and prefix 0, and
  // there is no other split point, so no ustar header can hold it.
  const impossible = `${'q'.repeat(299)}/x`
  assert.throws(() => tar.createTar([{ path: impossible, content: '' }]), /too long for ustar/)
})

test('tar: readTar refuses entry types it cannot represent', () => {
  // Silently skipping a symlink would silently produce an incomplete archive.
  const buffer = tar.createTar([{ path: 'a', content: 'x' }])
  buffer[156] = '2'.charCodeAt(0) // '2' = symlink
  // Fix the checksum so the refusal is about the type, not a corrupt header.
  const header = buffer.subarray(0, 512)
  for (let index = 148; index < 156; index += 1) header[index] = 0x20
  let sum = 0
  for (const byte of header) sum += byte
  const octal = sum.toString(8).padStart(6, '0')
  for (let index = 0; index < 6; index += 1) header[148 + index] = octal.charCodeAt(index)
  header[154] = 0
  header[155] = 0x20
  assert.throws(() => tar.readTar(buffer))
})

// ------------------------------------------------------------------ fsx ----

test('fsx: an atomic write replaces the file and leaves no temp behind', (t) => {
  const dir = scratch(t)
  const file = join(dir, 'x.json')
  fsx.writeAtomic(file, 'one')
  fsx.writeAtomic(file, 'two')
  assert.equal(readFileSync(file, 'utf8'), 'two')
  assert.deepEqual(fsx.listFiles(dir).map((entry) => entry.path), ['x.json'])
})

test('fsx: isInside rejects a sibling that merely shares a prefix', () => {
  // Path checks written with startsWith pass `/a/eve` for root `/a/ev` — the
  // classic traversal bug.
  assert.equal(fsx.isInside('/a/ev', '/a/ev/b'), true)
  assert.equal(fsx.isInside('/a/ev', '/a/eve'), false)
})

test('fsx: slugify produces an identifier, not a filename with spaces', () => {
  assert.equal(fsx.slugify('My Pack v1.2'), 'my-pack-v1.2')
  assert.equal(fsx.slugify('  '), 'modpack')
  assert.equal(fsx.slugify('  ', 'untitled'), 'untitled')
})

// --------------------------------------------------------------- profile ----

/** A minimal profile: a manifest and a patch file, shaped like a real one. */
function makeProfile(t, dependencies, patch) {
  const dir = join(scratch(t), 'profile')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'test-profile',
    dependencies,
    dsh: { profile: { bundles: Object.keys(dependencies) } },
  }, null, 2))
  // A real profile always has the package installed; without it the packer
  // cannot read a version and (correctly) refuses to include the plugin.
  for (const [name, spec] of Object.entries(dependencies)) {
    const installed = join(dir, 'node_modules', name)
    mkdirSync(installed, { recursive: true })
    const literal = /^\d+\.\d+\.\d+$/.exec(String(spec))?.[0]
    writeFileSync(join(installed, 'package.json'), JSON.stringify({
      name,
      version: literal ?? '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2))
  }
  if (patch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  return dir
}

test('profile: DSH-provided bundles are separated from user dependencies', (t) => {
  const dir = makeProfile(t, {
    '@deepseek-ai/dsh-base': '^0.2.3',
    '@deepseek-ai/dsh-web-app': '^0.2.3',
    'dsh-mine': '^1.0.0',
  })
  const listed = profile.listUserPackages(dir)
  assert.deepEqual(listed.plugins.map((row) => row.name), ['dsh-mine'])
  assert.deepEqual(listed.builtinBundles.map((row) => row.name).sort(), [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
  ])
})

test('profile: dependency shapes are told apart without guessing', () => {
  assert.equal(profile.classifyDependency('^1.0.0').kind, 'registry')
  assert.equal(profile.classifyDependency('git+https://github.com/a/b.git#abc').kind, 'git')
  assert.equal(profile.classifyDependency('link:/home/x/y').kind, 'link')
  assert.equal(profile.classifyDependency('file:./x-1.0.0.tgz').kind, 'file')
})

// ---------------------------------------------------------- config-merge ----

test('config-merge: a profile entry replaces the bundle config wholesale', () => {
  // This mirrors how DSH composes patches: `config` is replaced, not deep-merged.
  // A deep merge would resurrect defaults the profile deliberately cleared.
  const bundle = { storePath: '', hub: { url: '', token: '', timeoutMs: 8000 }, tools: true }
  const profileConfig = { hub: { url: 'http://x', token: 't' }, tools: false }
  // Two different questions, two different functions:
  //  - effectiveEntries: what DSH will actually RUN (config replaced wholesale)
  //  - deepMergeForDisplay: what a human expects to SEE (defaults filled in)
  const layers = [{ source: 'bundle', entries: [{ id: 'x', config: bundle }] },
    { source: 'profile', entries: [{ id: 'x', config: profileConfig }] }]
  const effective = configMerge.effectiveEntries(layers).get('x')
  assert.deepEqual(effective.config, { hub: { url: 'http://x', token: 't' }, tools: false })
  assert.equal(effective.config.hub.timeoutMs, undefined)
  assert.deepEqual(effective.sources, ['bundle', 'profile'])

  // The display view fills the default in, which is exactly why it must never
  // be used to build an export.
  const displayed = configMerge.deepMergeForDisplay(bundle, profileConfig)
  assert.equal(displayed.hub.timeoutMs, 8000)
  assert.equal(displayed.hub.url, 'http://x')
})

test('config-merge: both entry shapes in a patch are found', () => {
  const text = [
    '- id: direct',
    '  config:',
    '    a: 1',
    '- insert:',
    '    - id: nested',
    '      name: some-package',
  ].join('\n')
  const rows = configMerge.entriesOfPatchText(text, 'x.yml')
  assert.deepEqual(rows.map((row) => row.id), ['direct', 'nested'])
  assert.equal(rows[1].name, 'some-package')
})

test('config-merge: a missing variable is reported, not silently emptied', () => {
  const result = configMerge.substituteVariables({ url: '${have}', token: '${missing}' }, { have: 'v' })
  assert.equal(result.value.url, 'v')
  assert.equal(result.value.token, '${missing}')
  assert.deepEqual(result.missing, ['missing'])
})

// --------------------------------------------------------- packer (pure) ----

test('packer: the compiled DSH version becomes a range that admits its prereleases', () => {
  assert.equal(dshRangeOf('0.2.3-alpha.2'), '>=0.2.3-0 <0.3.0')
  assert.equal(dshRangeOf('0.2.3'), '>=0.2.3 <0.3.0')
  // A major version must not produce an upper bound of 1.0.0 for 0.x.
  assert.equal(dshRangeOf('1.4.0'), '>=1.4.0 <2.0.0')
})

test('packer: platforms use the words the packer writes, not Node\'s internal names', () => {
  // `win32` is a Node internal. A pack that says `win32` would never match the
  // `windows` a human writes in metadata, so the vocabulary is translated once.
  assert.equal(platformOf('win32', 'x64'), 'windows-x64')
  assert.equal(platformOf('linux', 'arm64'), 'linux-arm64')
  assert.equal(platformOf('darwin', 'arm64'), 'darwin-arm64')
})

test('packer: metadata carries what a reader needs and nothing private', (t) => {
  const metadata = buildMetadata({
    name: 'test-pack',
    author: 'Tester',
    description: 'a pack',
    dshVersion: '0.2.3-alpha.2',
    platforms: ['linux-x64'],
  })
  assert.equal(metadata.schemaVersion, 1)
  assert.equal(metadata.name, 'test-pack')
  assert.equal(metadata.author, 'Tester')
  assert.equal(metadata.dsh.version, '>=0.2.3-0 <0.3.0')
  assert.deepEqual(metadata.platforms, ['linux-x64'])
  // An absolute path or an email in metadata would leak the packer's machine.
  const text = JSON.stringify(metadata)
  assert.equal(text.includes(process.env.HOME ?? '/home/'), false)
  assert.equal(text.includes('@'), false)
})

test('packer: planning skips the bundles DSH itself provides', (t) => {
  const dir = makeProfile(t, {
    '@deepseek-ai/dsh-base': '^0.2.3',
    '@deepseek-ai/dsh-web-app': '^0.2.3',
    'dsh-mine': '^1.0.0',
    'dsh-git': 'git+https://github.com/a/b.git#abc',
  }, ['- id: mine', '  config:', '    a: 1'].join('\n'))
  const plan = planPlugins(dir, {})
  assert.deepEqual(plan.entries.map((row) => row.name).sort(), ['dsh-git', 'dsh-mine'])
  assert.equal(plan.skipped.length, 2)
  const shapes = plan.entries.reduce((acc, row) => {
    acc[row.shape] = (acc[row.shape] ?? 0) + 1
    return acc
  }, {})
  assert.deepEqual(shapes, { git: 1, registry: 1 })
})

// --------------------------------------------------------------- defaults ----

test('defaults: git plugins keep their URL unless someone opts in', () => {
  // Decision Q1. A tarball of a git plugin hides the provenance that makes a pack
  // reviewable, and the commit already fixes the content.
  assert.equal(defaults.DEFAULTS.vendorGit, false)
  assert.equal(defaults.DEFAULTS.saveExact, false)
  assert.equal(defaults.DEFAULTS.redact, 'auto')
})

test('defaults: a volatile reference is unwrapped to a plain value', () => {
  const config = { saveExact: { get: () => true }, redact: 'all' }
  const resolved = defaults.resolveConfig(config)
  assert.equal(resolved.saveExact, true)
  assert.equal(resolved.redact, 'all')
  assert.equal(resolved.vendorGit, false)
})

test('defaults: an unknown redact mode falls back instead of reaching the disk', () => {
  assert.equal(defaults.resolveConfig({ redact: 'sometimes' }).redact, 'auto')
  assert.equal(defaults.resolveConfig({ snapshotDays: 0 }).snapshotDays, 30)
  assert.equal(defaults.resolveConfig({ snapshotDays: '7' }).snapshotDays, 7)
})

test('defaults: the schema module and the plain defaults agree on every key', async () => {
  // Two sources of truth, one test: a field added to one and forgotten in the
  // other would show up as a settings row that does nothing.
  const { Config } = await import('../lib/schema.js')
  if (Config === undefined) return // schemastery absent: nothing to compare.
  // schemastery's toJSON is a reference graph, not a tree: the root is one of
  // `refs`, named by `uid`, and every nested schema is a number pointing into it.
  const shape = Config.toJSON()
  const root = shape.refs[String(shape.uid)]
  const keys = Object.keys(root.dict).sort()
  assert.deepEqual(keys, [...defaults.SETTING_KEYS].sort())
  // Every field must be volatile, or the Host builds a form with no rows in it.
  const inert = keys.filter((key) => shape.refs[String(root.dict[key])]?.meta?.volatile !== true)
  assert.deepEqual(inert, [], 'a field without .volatile() never reaches the settings form')
})

test('config: a volatile field is read at use time, not snapshotted at startup', async () => {
  // The regression this guards: `apply` once captured `resolveConfig(config)` in a
  // local. `settings.mutate` writes through the volatile reference, so the page
  // showed the new value while every tool kept using the startup one — a write
  // that reports success and changes nothing.
  let stored = false
  const volatile = { get: () => stored, [Symbol.for('cosmokit.volatile.write')]: (next) => { stored = next } }
  const config = { vendorGit: volatile, snapshotDays: 30 }
  const readVendorGit = () => defaults.resolveConfig(config).vendorGit

  assert.equal(readVendorGit(), false)
  stored = true
  assert.equal(readVendorGit(), true, 'a later read must see the value the page wrote')
  // And a non-volatile sibling keeps working through the same call.
  assert.equal(defaults.resolveConfig(config).snapshotDays, 30)
})

test('services: a plugin manager reachable only through ctx.get() still reaches the tools', async () => {
  // The regression this guards is invisible: cordis serves services through a
  // Proxy trap, not as own enumerable properties, so `{ ...ctx }` carried none
  // of them. `hasPluginManager` then answered false, every version lookup
  // degraded to `^<installed>`, and each pack reported success with quietly
  // worse output. Nothing threw, so only an assertion on the wire shape catches
  // it.
  const { createTools } = await import('../lib/tools.js')
  const services = {
    pluginManager: {
      // `hasPluginManager` requires these two, because a manager without them
      // could be read from but never written through.
      installBundle: async () => ({ application: 'applied' }),
      inspect: async () => ({ status: 'refused', problem: 'not-found', reason: 'stub' }),
      registries: async () => ({ registry: 'r', fallbackRegistries: [], resolved: [] }),
    },
  }
  const viaGetOnly = {
    get(name) {
      if (name === 'pluginManager') return services.pluginManager
      if (name === 'profileContext') return { name: 'web', dir: '/tmp/dsh-modpack-fixture' }
      return undefined
    },
  }
  const spread = { ...viaGetOnly }
  assert.equal(spread.pluginManager, undefined, 'a spread must be shown to lose the service, or this test proves nothing')

  // The shape lib/index.js builds: getters that re-read on every access.
  const reachable = {
    get pluginManager() { return viaGetOnly.get('pluginManager') },
    get profileContext() { return viaGetOnly.get('profileContext') },
  }
  const tool = createTools(reachable, {}, {}).find((item) => item.name === 'modpack_registries')
  const result = await tool.execute({}, {})
  assert.equal(result.ok, true, `expected the registry read to succeed, got ${JSON.stringify(result)}`)
  assert.equal(result.registry, 'r')
})

test('services: a cordis sibling-fiber context (property access throws) still reaches the tools', async () => {
  // In the running Host the plugin-manager bundle and this plugin are SIBLING
  // fibers under the loader. Cordis resolves ctx.<name> by walking up the fiber
  // tree only, cannot see the sibling, and THROWS `cannot get property
  // "pluginManager" without inject` instead of returning undefined — reproduced
  // against the vendored cordis (deepseek-harness/vendor/cordis). 0.3.2 probed
  // the property first, so modpack_pack died with reason "internal" before the
  // ctx.get() fallback ever ran. This proxy mimics that trap exactly.
  const { createTools } = await import('../lib/tools.js')
  const { servicesOf } = await import('../lib/index.js')
  const store = {
    pluginManager: {
      installBundle: async () => ({ application: 'applied' }),
      inspect: async () => ({ status: 'refused', problem: 'not-found', reason: 'stub' }),
      registries: async () => ({ registry: 'sibling', fallbackRegistries: [], resolved: [] }),
    },
    profileContext: { name: 'web', dir: '/tmp/dsh-modpack-fixture' },
  }
  const siblingCtx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'get') {
        return (name) => {
          if (typeof name !== 'string' || !(name in store)) return undefined
          return store[name]
        }
      }
      if (prop in target) return target[prop]
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
  assert.throws(
    () => siblingCtx.pluginManager,
    /without inject/,
    'the mock must be shown to throw like the real trap, or this test proves nothing',
  )

  const tools = createTools(servicesOf(siblingCtx), {}, {})
  const tool = tools.find((item) => item.name === 'modpack_registries')
  const result = await tool.execute({}, {})
  assert.equal(result.ok, true, `expected the registry read to succeed, got ${JSON.stringify(result)}`)
  assert.equal(result.registry, 'sibling')
})

// ----------------------------------------------------------------- errors ----

test('errors: a reason code is a closed set, so callers can switch on it', () => {
  assert.equal(errors.isReason('missing-metadata'), true)
  assert.equal(errors.isReason('something-nobody-added'), false)
  const error = new errors.ModpackError('missing-metadata', 'no metadata.json')
  assert.equal(error.reason, 'missing-metadata')
  assert.equal(error instanceof Error, true)
})

// --------------------------------------------------------- pack (integrated) ----

test('pack: the produced directory is a valid modpack and parses back', async (t) => {
  const dir = makeProfile(t, {
    '@deepseek-ai/dsh-base': '^0.2.3',
    '@deepseek-ai/dsh-web-app': '^0.2.3',
    'dsh-mine': '^1.0.0',
  }, [
    '# a comment the packer must preserve in spirit',
    '- id: mine',
    '  name: dsh-mine',
    '  config:',
    '    password: hunter2',
    '    url: http://localhost',
  ].join('\n'))

  // `createTools` wants the profile context; the pack path only reads its fields.
  const { createTools } = await import('../lib/tools.js')
  const tools = createTools(
    { profileContext: { name: 'test', dir, home: dirname(dir), installAnchor: undefined, version: '0.2.3' } },
    defaults.DEFAULTS,
  )
  const pack = tools.find((tool) => tool.name === 'modpack_pack')
  assert.notEqual(pack, undefined)

  const root = join(scratch(t), 'pack')
  const result = await pack.execute({ root, name: 'test-pack', description: 'a pack', author: 'Tester' }, {})
  assert.equal(result.ok, true, JSON.stringify(result))

  // The manifest is the contract with a reader, so validate it as one.
  const metadata = JSON.parse(readFileSync(join(root, 'metadata.json'), 'utf8'))
  assert.equal(metadata.name, 'test-pack')
  assert.equal(metadata.author, 'Tester')
  assert.equal(metadata.counts.plugins, 1)

  const plugins = pluginsTxt.parse(readFileSync(join(root, 'plugins.txt'), 'utf8'))
  assert.deepEqual(plugins.plugins.map((row) => row.spec), ['dsh-mine@^1.0.0'])

  // The password must not survive packing, and the harmless sibling must.
  const fragments = fsx.listFiles(join(root, 'cordis-patch'))
    .map((entry) => readFileSync(join(root, 'cordis-patch', entry.path), 'utf8'))
  const joined = fragments.join('\n')
  assert.equal(joined.includes('hunter2'), false)
  assert.equal(joined.includes('http://localhost'), true)

  // And the self-check agrees.
  const finalize = tools.find((tool) => tool.name === 'modpack_finalize')
  const checked = await finalize.execute({ root }, {})
  assert.equal(checked.ok, true, JSON.stringify(checked))
})

test('pack: the tarball named in plugins.txt is the one that was written', async (t) => {
  // A scoped package is the case that breaks: `@scope/name` has a `/` in it, and
  // a second naming rule for the file silently produces a pack that references a
  // tarball it never wrote.
  const dependencies = { '@scope/thing': 'link:./local-thing', 'keep': '^1.0.0' }
  const profile = makeProfile(t, dependencies, '[]\n')
  // `link:./local-thing` resolves against the profile directory, which is where
  // pnpm ran; putting it anywhere else makes the spec a dead path.
  const local = join(profile, 'local-thing')
  mkdirSync(local, { recursive: true })
  writeFileSync(join(local, 'package.json'), JSON.stringify({ name: '@scope/thing', version: '2.1.0' }))

  const root = join(scratch(t), 'out')
  const { createTools } = await import('../lib/tools.js')
  const tools = createTools(
    { profileContext: { name: 'test', dir: profile, home: dirname(profile), installAnchor: undefined, version: '0.2.3' } },
    defaults.DEFAULTS,
  )
  const pack = await tools.find((tool) => tool.name === 'modpack_pack')
    .execute({ root, name: 'vendored', description: 'd', author: 'a' }, {})
  assert.equal(pack.ok, true, pack.error)

  const lines = pluginsTxt.parse(readFileSync(join(root, 'plugins.txt'), 'utf8')).plugins
  // A vendored line reads as a path spec (`./vendor/…`), which is what pnpm needs.
  const vendored = lines.find((line) => line.spec.startsWith('./vendor/'))
  assert.ok(vendored, `the local dependency should be vendored; got ${JSON.stringify(lines.map((line) => line.spec))}`)
  const onDisk = fsx.listFiles(join(root, 'vendor')).map((entry) => `./vendor/${entry.path}`)
  assert.ok(onDisk.includes(vendored.spec), `${vendored.spec} is not in ${JSON.stringify(onDisk)}`)

  // And the pack's own validator agrees.
  const inspected = await tools.find((tool) => tool.name === 'modpack_inspect').execute({ root }, {})
  assert.equal(inspected.ok, true, JSON.stringify(inspected.errors))
})

const GIT_COMMIT = 'a'.repeat(40)

test('pack: vendorGit archives a git dependency instead of keeping its URL', async (t) => {
  // The default keeps the URL (decision D5). `vendorGit` flips it — and the
  // setting backs the argument: the settings page writes `vendorGit`, so a
  // pack built without passing the flag must still archive when the
  // configuration says so (audit #35 ①: the flag existed but resolvePluginSpec
  // never read it, and the git branch never archived).
  const profile = makeProfile(t, { 'dsh-git-one': `git+https://example.invalid/dsh-git-one.git#${GIT_COMMIT}`, keep: '^1.0.0' })
  // makeProfile stamps version 1.0.0 for non-semver specs; give the installed
  // copy a version worth naming in a tarball.
  writeFileSync(join(profile, 'node_modules', 'dsh-git-one', 'package.json'), JSON.stringify({
    name: 'dsh-git-one',
    version: '3.2.1',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  const root = join(scratch(t), 'out')

  const { createTools } = await import('../lib/tools.js')
  const base = { profileContext: { name: 'test', dir: profile, home: dirname(profile), installAnchor: undefined, version: '0.2.3' } }
  const pack = async (config) => {
    const out = join(scratch(t), `out-${Math.random().toString(36).slice(2, 8)}`)
    const tools = createTools(base, config)
    const result = await tools.find((tool) => tool.name === 'modpack_pack')
      .execute({ root: out, name: 'git-pack', description: 'd', author: 'a' }, {})
    assert.equal(result.ok, true, JSON.stringify(result))
    return { tools, result, out }
  }

  // Explicit argument archives.
  const archived = await pack(defaults.DEFAULTS)
  const argResult = await archived.tools.find((tool) => tool.name === 'modpack_pack')
    .execute({ root, name: 'git-pack', description: 'd', author: 'a', vendorGit: true }, {})
  assert.equal(argResult.ok, true, argResult.error)
  const lines = pluginsTxt.parse(readFileSync(join(root, 'plugins.txt'), 'utf8')).plugins
  const vendored = lines.find((line) => line.spec.startsWith('./vendor/'))
  assert.ok(vendored, `vendorGit must archive the git entry; got ${JSON.stringify(lines.map((row) => row.spec))}`)
  assert.equal(vendored.spec, './vendor/dsh-git-one-3.2.1.tar.gz')
  const onDisk = fsx.listFiles(join(root, 'vendor')).map((entry) => `./vendor/${entry.path}`)
  assert.ok(onDisk.includes(vendored.spec), `${vendored.spec} is not in ${JSON.stringify(onDisk)}`)
  assert.equal(argResult.vendored, 1, JSON.stringify(argResult))
  const inspected = await archived.tools.find((tool) => tool.name === 'modpack_inspect').execute({ root }, {})
  assert.equal(inspected.ok, true, JSON.stringify(inspected.errors))

  // Without the flag the URL survives, commit and all.
  const kept = pluginsTxt.parse(readFileSync(join(archived.out, 'plugins.txt'), 'utf8')).plugins
  assert.ok(
    kept.some((row) => row.spec.includes(`#${GIT_COMMIT}`)),
    `the default must keep the git URL; got ${JSON.stringify(kept.map((row) => row.spec))}`,
  )

  // The configured default archives with no argument at all.
  const configured = await pack({ ...defaults.DEFAULTS, vendorGit: true })
  const configuredLines = pluginsTxt.parse(readFileSync(join(configured.out, 'plugins.txt'), 'utf8')).plugins
  assert.ok(
    configuredLines.some((row) => row.spec.startsWith('./vendor/')),
    `config.vendorGit must reach the packer without an argument; got ${JSON.stringify(configuredLines.map((row) => row.spec))}`,
  )
})

test('pack: the configured linkMode decides without an argument', async (t) => {
  // `linkMode` is the settings-page path: no tool argument, only the
  // configuration. `vendor` must skip the registry probe entirely (the
  // decision is already made), `auto` must run it and record one decision
  // row per link entry (audit #35 ①: only the argument was ever read).
  const dependencies = { '@scope/thing': 'link:./local-thing', keep: '^1.0.0' }
  const profile = makeProfile(t, dependencies, '[]\n')
  const local = join(profile, 'local-thing')
  mkdirSync(local, { recursive: true })
  writeFileSync(join(local, 'package.json'), JSON.stringify({ name: '@scope/thing', version: '2.1.0' }))

  const { createTools } = await import('../lib/tools.js')
  const base = { profileContext: { name: 'test', dir: profile, home: dirname(profile), installAnchor: undefined, version: '0.2.3' } }
  const packOnce = async (config) => {
    const out = join(scratch(t), `out-${Math.random().toString(36).slice(2, 8)}`)
    const tools = createTools(base, config)
    const result = await tools.find((tool) => tool.name === 'modpack_pack')
      .execute({ root: out, name: 'link-pack', description: 'd', author: 'a' }, {})
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
  }

  const vendor = await packOnce({ ...defaults.DEFAULTS, linkMode: 'vendor' })
  assert.deepEqual(vendor.links, [], 'linkMode "vendor" from config must skip the probe, with no argument passed')

  const auto = await packOnce(defaults.DEFAULTS)
  assert.equal(auto.links.length, 1, `linkMode "auto" must record a decision row; got ${JSON.stringify(auto.links)}`)
  assert.equal(auto.links[0].name, '@scope/thing')
})

test('pack_metadata: counts come from the pack and identity is preserved', async (t) => {
  // The metadata tool used to read THIS machine's profile for its counts and
  // hardcode configured/vendored/postInstall to 0, then stamp today's
  // platform over a pack built for several (audit #35 ①).
  const profile = makeProfile(t, { 'dsh-git-one': `git+https://example.invalid/dsh-git-one.git#${GIT_COMMIT}`, keep: '^1.0.0' }, [
    '# a bundle patch the fragment counter can count',
    '- id: git-one',
    '  name: dsh-git-one',
  ].join('\n'))
  writeFileSync(join(profile, 'node_modules', 'dsh-git-one', 'package.json'), JSON.stringify({
    name: 'dsh-git-one',
    version: '3.2.1',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  const { createTools } = await import('../lib/tools.js')
  const tools = createTools(
    { profileContext: { name: 'test', dir: profile, home: dirname(profile), installAnchor: undefined, version: '0.2.3' } },
    defaults.DEFAULTS,
  )
  const packTool = tools.find((tool) => tool.name === 'modpack_pack')
  const metaTool = tools.find((tool) => tool.name === 'modpack_pack_metadata')
  const root = join(scratch(t), 'pack')
  const packed = await packTool.execute(
    { root, name: 'meta-pack', description: 'd', author: 'Tester', vendorGit: true, variables: { TOKEN: 'reader supplies this' } },
    {},
  )
  assert.equal(packed.ok, true, JSON.stringify(packed))
  const written = JSON.parse(readFileSync(join(root, 'metadata.json'), 'utf8'))
  const createdAt = written.createdAt
  const platforms = written.platforms

  const result = await metaTool.execute({ root }, {})
  assert.equal(result.ok, true, JSON.stringify(result))
  const metadata = result.metadata
  // Counts are counted from the pack: 2 plugins.txt rows, 1 vendored tarball,
  // one fragment file, no post-install script.
  assert.equal(metadata.counts.plugins, 2, JSON.stringify(metadata.counts))
  assert.equal(metadata.counts.vendored, 1, JSON.stringify(metadata.counts))
  assert.equal(metadata.counts.configured, 1, JSON.stringify(metadata.counts))
  assert.equal(metadata.counts.postInstall, 0, JSON.stringify(metadata.counts))
  // Identity survives the rewrite.
  assert.equal(metadata.author, 'Tester')
  assert.equal(metadata.createdAt, createdAt, 'createdAt must not be rewritten')
  assert.deepEqual(metadata.platforms, platforms, 'the original platform list must survive')
  assert.equal(metadata.variables.TOKEN, 'reader supplies this', 'variables must survive a metadata-only rewrite')
  // And the pack still validates.
  const inspected = await tools.find((tool) => tool.name === 'modpack_inspect').execute({ root }, {})
  assert.equal(inspected.ok, true, JSON.stringify(inspected.errors))
})

test('uninstall: a dry run writes nothing, not even the safety snapshot', async (t) => {
  // The dry-run promise is "nothing is written"; taking the before-snapshot
  // anyway leaves a directory the user never asked for (audit #35 ①). A real
  // run snapshots even when nothing needs removing — that is the safety net.
  const profile = makeProfile(t, { keep: '^1.0.0' })
  const { createTools } = await import('../lib/tools.js')
  const { uninstallModpack } = await import('../lib/installer.js')
  const tools = createTools(
    { profileContext: { name: 'test', dir: profile, home: dirname(profile), installAnchor: undefined, version: '0.2.3' } },
    defaults.DEFAULTS,
  )
  const root = join(scratch(t), 'pack')
  const packed = await tools.find((tool) => tool.name === 'modpack_pack')
    .execute({ root, name: 'dry-pack', description: 'd', author: 'a' }, {})
  assert.equal(packed.ok, true, JSON.stringify(packed))

  const dry = await uninstallModpack(root, undefined, { profileDir: profile, dryRun: true })
  assert.equal(dry.ok, true, JSON.stringify(dry))
  assert.equal(fsx.isDirectory(join(profile, '.dsh-modpack-snapshots')), false, 'a dry run must not create a snapshot')

  // The real run snapshots FIRST, before touching anything — that is the
  // safety net this test pins. (The removal itself then fails on the mock
  // profile: there is no plugin manager to talk to. Its outcome is not the
  // fact under test; the snapshot existing before any removal is.)
  const real = await uninstallModpack(root, undefined, { profileDir: profile })
  assert.equal(fsx.isDirectory(join(profile, '.dsh-modpack-snapshots')), true, 'a real run always snapshots first')
})

test('vendor: a symlink inside the package is archived, one that escapes is not', async (t) => {
  const { vendorDirectory } = await import('../lib/packer.js')
  const fsx = await import('../lib/fsx.js')
  const { readTar } = await import('../lib/tar.js')
  const { gunzipSync } = await import('node:zlib')

  const root = join(tmpdir(), `modpack-symlink-${process.pid}-${Date.now()}`)
  fsx.ensureDir(join(root, 'pkg', 'lib'))
  t.after(() => fsx.removeTree(root))

  fsx.writeJsonAtomic(join(root, 'pkg', 'package.json'), {
    name: '@t/syn', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  fsx.writeAtomic(join(root, 'pkg', 'lib', 'real.js'), 'console.log(1)\n')
  // Inside → the reader can reproduce the bytes, so flatten it.
  symlinkSync(join('real.js'), join(root, 'pkg', 'lib', 'alias.js'))
  // Outside → archiving the bytes would ship a file the author never published.
  fsx.writeAtomic(join(root, 'secret.txt'), 'not mine to ship\n')
  symlinkSync(join(root, 'secret.txt'), join(root, 'pkg', 'escape.txt'))

  // A `link:` dependency is how such a package reaches a profile, so this is the
  // shape that matters: the source directory is reached through a symlink.
  symlinkSync(join(root, 'pkg'), join(root, 'linked'))

  const result = vendorDirectory(join(root, 'out'), {
    name: '@t/syn', target: join(root, 'linked'), targetDir: join(root, 'linked'),
  })
  assert.equal(result.files, 3, 'package.json, lib/real.js and lib/alias.js')

  const tar = readTar(gunzipSync(readFileSync(join(root, 'out', 'vendor', 't__syn-1.0.0.tar.gz'))))
  const paths = tar.entries.map((entry) => entry.path).sort()
  assert.deepEqual(paths, ['package/lib/alias.js', 'package/lib/real.js', 'package/package.json'])
  // The flattened name holds the target's bytes, not a link entry.
  const alias = tar.entries.find((entry) => entry.path === 'package/lib/alias.js')
  assert.equal(alias.content.toString('utf8'), 'console.log(1)\n')
  assert.ok(result.warnings.some((warning) => warning.includes('escape.txt') && warning.includes('outside')))
})

test('install: a blank shipped secret does not overwrite a value the reader filled in', async () => {
  // The pack ships `""` for every redacted key: it had nothing to ship. Writing
  // that blank over a profile whose patch already holds a typed password is a
  // silent data loss — the file looks fine and the credential is gone.
  const pw = await import('../lib/profile-writer.js')
  const existing = { password: 'typed', hub: { token: 'tok', url: 'http://old' }, keep: 'old' }
  const incoming = { password: '', hub: { token: '', url: '' }, keep: 'new' }
  const { config, kept } = pw.keepFilledSecrets(existing, incoming, ['password', 'hub.token'])
  assert.equal(config.password, 'typed')
  assert.equal(config.hub.token, 'tok')
  // Not redacted: the pack's opinion lands, or the install half-applies.
  assert.equal(config.hub.url, '')
  assert.equal(config.keep, 'new')
  assert.deepEqual(kept.sort(), ['hub.token', 'password'])
  // A blank existing value is not "filled in": a reinstall stays byte-identical.
  const again = pw.keepFilledSecrets({ password: '' }, { password: '' }, ['password'])
  assert.equal(again.config.password, '')
  assert.deepEqual(again.kept, [])
  // A field the profile never had is not invented either.
  const missing = pw.keepFilledSecrets({}, { hub: { token: '' } }, ['hub.token'])
  assert.equal(missing.config.hub.token, '')
})

test('plugins: a registry dependency has no name in it, so one is never printed alone', async () => {
  // pnpm writes `"@scope/thing": "0.4.22"` — the value is a bare version. Any
  // report built from the value alone says `0.4.22 -> 0.4.22`, which is a row
  // nobody can install and a name nobody can look up.
  const packer = await import('../lib/packer.js')
  assert.equal(
    packer.specForDisplay({ name: '@scope/thing', dependency: '0.4.22', shape: 'registry' }),
    '@scope/thing',
  )
  assert.equal(
    packer.specForDisplay({ name: '@deepseek-ai/dsh-base', dependency: null, shape: 'installation' }),
    '@deepseek-ai/dsh-base',
  )
  // A self-describing spec is passed through untouched: its value IS the spec.
  const git = 'git+https://github.com/o/r.git#0123456789abcdef0123456789abcdef01234567'
  assert.equal(packer.specForDisplay({ name: 'r', dependency: git, shape: 'git' }), git)
  assert.equal(
    packer.specForDisplay({ name: 'x', dependency: './vendor/x-1.0.0.tar.gz', shape: 'vendor' }),
    './vendor/x-1.0.0.tar.gz',
  )
})

test('schema: resolves schemastery from the profile, not from beside the sources', async (t) => {
  // A `link:`-installed plugin is resolved through its REAL path, so a bare
  // import of schemastery looks beside the sources and their ancestors — never
  // in the profile that linked it. This test pins the anchor that fixes it.
  const schema = await import('../lib/schema.js')
  const fsx = await import('../lib/fsx.js')
  const root = join(tmpdir(), `modpack-schema-${process.pid}-${Date.now()}`)
  fsx.ensureDir(join(root, 'node_modules', '@deepseek-ai', 'schemastery'))
  t.after(() => fsx.removeTree(root))

  // A schemastery stand-in: just enough shape for buildConfig to run.
  fsx.writeJsonAtomic(join(root, 'node_modules', '@deepseek-ai', 'schemastery', 'package.json'), {
    name: '@deepseek-ai/schemastery', version: '0.0.0', type: 'module', main: 'index.js',
    exports: { '.': './index.js' },
  })
  fsx.writeAtomic(join(root, 'node_modules', '@deepseek-ai', 'schemastery', 'index.js'), `
const chain = () => {
  const self = {}
  self.default = () => self
  self.volatile = () => self
  self.toJSON = () => ({ type: 'object' })
  return self
}
const z = {
  boolean: () => chain(),
  number: () => chain(),
  union: () => chain(),
  object: (shape) => ({ shape, toJSON: () => ({ type: 'object', dict: shape }) }),
}
export default z
`)
  // The factories are exercised directly: the module publishes its own schema
  // from the installation at import time, so what a test can control is the
  // two pure steps it is built from.
  const z = schema.loadSchemasteryFrom(join(root, 'package.json'))
  assert.ok(z !== undefined, 'the anchor must find the copy it links')
  const built = schema.buildConfig(z)
  // A schema is published by identity: it is the object the registry snapshots,
  // and its only requirement is that it can describe itself.
  assert.equal(typeof built.toJSON, 'function', 'a built schema is published as-is')
  // Resolution is honest about what it can see: an anchor whose lookup chain has
  // no schemastery answers undefined rather than reaching for a global.
  const bare = join(tmpdir(), `modpack-bare-${process.pid}-${Date.now()}`)
  fsx.ensureDir(bare)
  t.after(() => fsx.removeTree(bare))
  fsx.writeJsonAtomic(join(bare, 'package.json'), { name: 'bare', version: '1.0.0' })
  assert.equal(schema.loadSchemasteryFrom(join(bare, 'package.json')), undefined)
})

test('patch: appending to a fresh profile drops the [] placeholder', async () => {
  const { mergePatchText } = await import('../lib/profile-writer.js')
  const { parse } = await import('../lib/yaml.js')

  // The bug this guards: a new profile's patch file is the flow scalar `[]`.
  // Appending below it built two YAML roots, so the parser kept only the last
  // entry and every earlier one vanished without an error.
  const template = '# Your patch layer for this dsh profile.\n# a top-level YAML array.\n[]\n'
  const merged = mergePatchText(template, [
    { ids: ['web'], yaml: '- id: web\n  config:\n    a: 1\n' },
    { ids: ['other'], yaml: '- id: other\n  config:\n    b: 2\n' },
  ])
  const value = parse(merged.text)
  assert.ok(Array.isArray(value), 'the merged file must parse as one sequence')
  assert.equal(value.length, 2)
  assert.equal(value[0].id, 'web')
  assert.equal(value[1].id, 'other')
  // The comments above it survive — they are DSH's own explanation of the layer.
  assert.match(merged.text, /# a top-level YAML array\./)
  assert.doesNotMatch(merged.text, /^\[\]$/m)
})

test('plugins-txt: a git spec names its repository, so no line is nameless', async () => {
  const { packageNameOf, classifySpec } = await import('../lib/plugins-txt.js')

  // The bug this guards: every git line resolved to `null`, and the installer
  // then wrote a literal "null" key into package.json — one per git plugin.
  assert.equal(classifySpec('git+https://github.com/o/dsh-thing.git#abc'), 'git')
  assert.equal(packageNameOf('git+https://github.com/o/dsh-thing.git#abc'), 'dsh-thing')
  assert.equal(packageNameOf('git+https://github.com/o/dsh-thing.git'), 'dsh-thing')
  assert.equal(packageNameOf('git+ssh://git@github.com/o/repo.git#abc'), 'repo')
  assert.equal(packageNameOf('git@github.com:o/repo.git'), 'repo')
  assert.equal(packageNameOf('o/repo#abc1234'), 'repo')
  // A commit hash must never leak into the name.
  assert.equal(packageNameOf('git+https://github.com/o/x.git#0123456789abcdef0123456789abcdef01234567'), 'x')

  // A file path still names no package — that is what the tarball reader is for.
  assert.equal(packageNameOf('./vendor/x-1.0.0.tar.gz'), null)
})

test('install: a vendored tarball is installed under its real package name', async (t) => {
  const installer = await import('../lib/installer.js')
  const packer = await import('../lib/packer.js')
  const fsx = await import('../lib/fsx.js')
  const root = join(tmpdir(), `modpack-vname-${process.pid}-${Date.now()}`)
  fsx.ensureDir(root)
  t.after(() => fsx.removeTree(root))

  // A real package directory, packed by the real packer, so the assertion is
  // about the actual bytes rather than a hand-written fixture.
  const source = join(root, 'source')
  fsx.ensureDir(source)
  fsx.writeJsonAtomic(join(source, 'package.json'), {
    name: '@scope/vendored-thing',
    version: '2.1.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  const modpackRoot = join(root, 'pack')
  fsx.ensureDir(modpackRoot)
  const packed = packer.vendorDirectory(modpackRoot, {
    name: '@scope/vendored-thing',
    target: source,
    targetDir: source,
    version: '2.1.0',
  })

  // The bug this guards: `packageNameOf('./vendor/x.tar.gz')` is null, so an
  // installer that trusts the spec installs under a file name — and pnpm then
  // refuses or keys it unfindably.
  const name = installer.packageNameFromTarball(join(modpackRoot, packed.path.replace(/^\.\//, '')))
  assert.equal(name, '@scope/vendored-thing')
  assert.equal(installer.packageNameFromTarball(join(root, 'absent.tar.gz')), null)
})

test('install: a git spec keeps its commit and never gets a version suffix', async () => {
  const { resolveSpecForInstall } = await import('../lib/installer.js')
  // A git URL carries its own content identity. Appending the pin produced
  // `…git#abc1234@2.9.1`, which pnpm read as a ref named "abc1234@2.9.1" and
  // failed to resolve — the whole install rolled back at plugin 28 of 30.
  const git = 'git+https://github.com/Ebony-Vinyl/dsh-our-free-model.git#bc1dde596471919bc44e08955982412daa7ec28f'
  assert.deepEqual(resolveSpecForInstall('/tmp/pack', git, '2.9.1'), { absolute: git, kind: 'registry' })
  // A registry name with no range takes the pin; with a range it keeps the range.
  assert.equal(resolveSpecForInstall('/tmp/pack', 'dsh-mnemon', '0.5.56').absolute, 'dsh-mnemon@0.5.56')
  assert.equal(resolveSpecForInstall('/tmp/pack', 'dsh-mnemon@^0.5.56', '0.5.56').absolute, 'dsh-mnemon@^0.5.56')
  assert.equal(resolveSpecForInstall('/tmp/pack', '@scope/pkg', '1.0.0').absolute, '@scope/pkg@1.0.0')
  assert.equal(resolveSpecForInstall('/tmp/pack', '@scope/pkg@>=0.2.3-0 <0.3.0', '1.0.0').absolute,
    '@scope/pkg@>=0.2.3-0 <0.3.0')
  // A vendor tarball takes the package name as an alias, because pnpm would
  // otherwise key the dependency by the file name and no lookup by real name
  // would find it.
  assert.deepEqual(resolveSpecForInstall('/tmp/pack', './vendor/x-1.0.0.tar.gz', '1.0.0', 'dsh-x'),
    { absolute: 'dsh-x@file:./vendor/x-1.0.0.tar.gz', kind: 'vendor', relative: 'file:vendor/x-1.0.0.tar.gz' })
  // Without a name there is nothing to alias; the plain form still resolves.
  assert.equal(resolveSpecForInstall('/tmp/pack', './vendor/x-1.0.0.tar.gz', '1.0.0').kind, 'vendor')
})

test('install: a newer patch release is not a conflict', async (t) => {
  // The pack pinned 0.9.9 when it was built, but its spec is `^1.4.0`. A machine
  // holding 1.0.0 satisfies that range, so the plan must keep it. Comparing
  // against the pin instead made every plugin a "conflict" on a machine that had
  // picked up a newer patch, and an install rolled back after installing most of
  // the pack.
  const source = makeProfile(t, { 'dsh-mine': '^1.4.0' })
  const { createTools } = await import('../lib/tools.js')
  const tools = createTools(
    { profileContext: { name: 'test', dir: source, home: dirname(source), installAnchor: undefined, version: '0.2.3' } },
    defaults.DEFAULTS,
  )
  const root = join(scratch(t), 'pack')
  const packed = await tools.find((tool) => tool.name === 'modpack_pack')
    .execute({ root, name: 'p', description: 'd', author: 'T' }, {})
  assert.equal(packed.ok, true, packed.error)

  // Rewrite the pack's pin to an older patch release, keeping the range.
  const text = readFileSync(join(root, 'plugins.txt'), 'utf8').replace(/# 1\.0\.0/g, '# 0.9.9')
  writeFileSync(join(root, 'plugins.txt'), text)

  const target = makeProfile(t, { 'dsh-mine': '^1.4.0' })
  const plan = await tools.find((tool) => tool.name === 'modpack_plan_install')
    .execute({ root, profileDir: target }, {})
  assert.equal(plan.conflicts.length, 0, JSON.stringify(plan.conflicts))
  assert.ok(
    plan.actions.some((action) => action.kind === 'keep' && action.name === 'dsh-mine'),
    `expected a keep, got ${JSON.stringify(plan.actions)}`,
  )
})

test('pack: an incompatible DSH version stops the install, not the pack', async (t) => {
  const dir = makeProfile(t, { '@deepseek-ai/dsh-base': '^0.2.3', 'dsh-mine': '^1.0.0' })
  const { createTools } = await import('../lib/tools.js')
  const tools = createTools(
    { profileContext: { name: 'test', dir, home: dirname(dir), installAnchor: undefined, version: '0.2.3' } },
    defaults.DEFAULTS,
  )
  const root = join(scratch(t), 'pack')
  const packed = await tools.find((tool) => tool.name === 'modpack_pack')
    .execute({ root, name: 'p', description: 'd', author: 'T' }, {})
  assert.equal(packed.ok, true)

  // Rewrite the built pack to target a DSH this installation is not. Editing the
  // product is the honest way to test this: the plan tool reads the range from
  // metadata.json and compares it with the RUNNING version (0.2.3 here), which
  // is the only version it could install into.
  const manifestPath = join(root, 'metadata.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dsh.version = '>=0.9.0 <1.0.0'
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

  const plan = await tools.find((tool) => tool.name === 'modpack_plan_install')
    .execute({ root, profile: 'other' }, {})
  // A pack built for 0.2.x must refuse to install into 0.5.x rather than produce
  // an environment nobody has run.
  assert.equal(plan.ok, false)
  assert.ok(JSON.stringify(plan).includes('dshVersion') || JSON.stringify(plan).includes('version'),
    'the refusal names the version mismatch')
})

// -------------------------------------------------------------- link plugins --

test('link: a published copy with the same git HEAD becomes a registry spec', async () => {
  const { decideLink, usableRemote } = await import('../lib/link-resolve.js')
  const remote = {
    status: 'published', version: '0.2.0', gitHead: 'ca1d651f911d305e148466c41a27bbe3da0dec6c',
    versions: ['0.1.0', '0.2.0'], registry: 'r', why: 'publishes 0.2.0', elapsedMs: 1,
  }
  const clean = { isRepo: true, head: 'ca1d651f911d305e148466c41a27bbe3da0dec6c', dirty: false, dirtyFiles: [], why: 'clean' }
  // The pack may name a published package ONLY when the local directory is that
  // release. Same commit + clean worktree is the proof (docs/v1-10 §4.4).
  assert.equal(decideLink({ name: 'x', localVersion: '0.2.0', remote, git: clean }).decision, 'registry')

  // A dirty worktree is code that exists in no release at all — the one case a
  // version number cannot express.
  const dirty = { ...clean, dirty: true, dirtyFiles: ['index.js'], why: '1 path(s) modified' }
  const decided = decideLink({ name: 'x', localVersion: '0.2.0', remote, git: dirty })
  assert.equal(decided.decision, 'vendor')
  assert.match(decided.why, /uncommitted/)

  // A different commit means the local copy is ahead of or behind the release.
  const ahead = { ...clean, head: '1111111111111111111111111111111111111111' }
  assert.equal(decideLink({ name: 'x', localVersion: '0.2.0', remote, git: ahead }).decision, 'vendor')

  // No git at all: nothing to compare, so nothing is proven.
  const notRepo = { isRepo: false, head: null, dirty: false, dirtyFiles: [], why: 'not a git working tree' }
  assert.equal(decideLink({ name: 'x', localVersion: '0.2.0', remote, git: notRepo }).decision, 'vendor')

  // An unpublished package is normal, not an error.
  const absent = { status: 'absent', version: null, gitHead: null, versions: [], registry: 'r', why: 'not published', elapsedMs: 1 }
  assert.equal(decideLink({ name: 'x', localVersion: '0.1.0', remote: absent, git: clean }).decision, 'vendor')

  // npm's staged-publishing placeholder is a "published version" with no code.
  assert.equal(usableRemote({ status: 'published', version: '0.0.0-stage' }), false)
  assert.equal(usableRemote({ status: 'published', version: '0.2.0' }), true)
})

test('link: a registry answer without a gitHead cannot prove equivalence', async () => {
  const { decideLink } = await import('../lib/link-resolve.js')
  const noHead = {
    status: 'published', version: '0.2.0', gitHead: null, versions: ['0.2.0'], registry: 'r', why: 'publishes 0.2.0', elapsedMs: 1,
  }
  const clean = { isRepo: true, head: 'ca1d651f911d305e148466c41a27bbe3da0dec6c', dirty: false, dirtyFiles: [], why: 'clean' }
  // dsh-mnemon really is published without a gitHead, so this is a live branch,
  // not a hypothetical: the answer has to be "vendor", never "assume equal".
  const decided = decideLink({ name: 'x', localVersion: '0.2.0', remote: noHead, git: clean })
  assert.equal(decided.decision, 'vendor')
  assert.match(decided.why, /gitHead/)
})

test('link: the resolved spec pins the PUBLISHED version, not the local one', async () => {
  const { resolvePluginSpec } = await import('../lib/packer.js')
  const entry = { name: '@scope/pkg', shape: 'link', version: '0.2.0', targetDir: '/tmp/pkg' }
  const link = { decision: 'registry', why: 'same commit', localVersion: '0.2.0', remoteVersion: '0.2.0' }
  const spec = resolvePluginSpec(entry, { dshVersion: '0.2.3', link, warn: () => {} })
  assert.equal(spec.spec, '@scope/pkg@^0.2.0')
  assert.equal(spec.shape, 'registry')
  // The pin is what `plugins.txt`'s comment column shows; it must name the
  // version the reader will actually install.
  assert.equal(spec.pin, '0.2.0')

  // Without a decision the local directory is archived, and a `link:` row never
  // leaks the packing machine's path into plugins.txt.
  const vendored = resolvePluginSpec(entry, { dshVersion: '0.2.3', link: null, warn: () => {} })
  assert.equal(vendored.shape, 'vendor')
  assert.ok(vendored.spec.startsWith('./vendor/'))
  assert.ok(!vendored.spec.includes('/tmp/pkg'))
})

test('vendor: credential files are skipped, and the reader is told', async (t) => {
  const { vendorDirectory, isSensitivePath } = await import('../lib/packer.js')
  const root = scratch(t)
  const source = join(root, 'pkg')
  mkdirSync(source, { recursive: true })
  // The three shapes a `link:` plugin really carries: a dotenv, a generated
  // launcher URL with a session token, and a local secrets file.
  writeFileSync(join(source, '.env'), 'API_KEY=sk-live-abc\n')
  writeFileSync(join(source, 'desktop-autoweb.url'), 'http://127.0.0.1:3080/?token=SECRET\n')
  writeFileSync(join(source, 'secrets.yml'), 'token: hunter2\n')
  writeFileSync(join(source, 'package.json'), '{"name":"p","version":"1.0.0"}\n')
  writeFileSync(join(source, 'index.js'), 'export default 1\n')

  assert.equal(isSensitivePath('.env'), true)
  assert.equal(isSensitivePath('.env.local'), true)
  assert.equal(isSensitivePath('desktop-autoweb.url'), true)
  assert.equal(isSensitivePath('index.js'), false)
  assert.equal(isSensitivePath('src/config.json'), false)

  const out = vendorDirectory(root, { name: 'p', targetDir: source, version: '1.0.0' })
  const archived = tar.readTar(gunzipSync(readFileSync(out.absolute))).entries.map((row) => row.path)
  assert.ok(!archived.some((path) => path.endsWith('.env')), `a dotenv reached the archive: ${archived}`)
  assert.ok(!archived.some((path) => path.endsWith('.url')), `a token URL reached the archive: ${archived}`)
  assert.ok(!archived.some((path) => path.endsWith('secrets.yml')), `a secrets file reached the archive: ${archived}`)
  // Every skip is reported: a pack that silently lost a file looks complete.
  assert.equal(out.warnings.filter((line) => line.includes('credential file')).length, 3)
})

test('vendor: two packs of the same source are byte identical', async (t) => {
  const { vendorDirectory } = await import('../lib/packer.js')
  const root = scratch(t)
  const source = join(root, 'pkg')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'package.json'), '{"name":"p","version":"1.0.0"}\n')
  writeFileSync(join(source, 'index.js'), 'export default 1\n')
  const entry = { name: 'p', targetDir: source, version: '1.0.0' }
  const first = vendorDirectory(root, entry)
  // Wait long enough that a wall-clock mtime would differ.
  await new Promise((resume) => setTimeout(resume, 1100))
  const second = vendorDirectory(root, entry)
  // Without a pinned mtime this fails, and the failure is not cosmetic: a
  // vendored tarball that changes bytes on every pack turns the git history
  // into unreviewable binary diffs and makes sha256 useless as an identity.
  assert.equal(second.sha256, first.sha256)
})

test('registry: the version list is read from the Host shape, not as an array', async () => {
  const { fetchVersionIndex } = await import('../lib/registry.js')
  const listing = {
    status: 'listed', installed: '0.5.0', registry: 'https://registry.npmjs.org', attempts: [], omitted: 0,
    versions: [
      { version: '0.5.0', tags: ['latest'], prerelease: false, bundle: true },
      { version: '0.5.56', tags: [], prerelease: false, bundle: true },
      // Cannot compose, so it must not widen the range.
      { version: '0.6.0', tags: [], prerelease: false, bundle: false },
      // The Host already judged this one unfit for the running DSH.
      { version: '0.7.0', tags: [], prerelease: false, bundle: true, incompatible: { reason: 'needs dsh 0.3' } },
    ],
  }
  const ctx = { pluginManager: { installBundle() {}, inspect() {}, listVersions: async () => listing } }
  const index = await fetchVersionIndex(ctx, ['pkg'])
  // A `PluginVersionList` is an object with a `status` discriminant. Reading it
  // as an array yielded an empty Map for every package, which silently made all
  // ranges degrade to `^<installed>` (docs/v1-10 §3.2).
  // `installed` is put back into the list: `listVersions` only reports versions
  // NEWER than it (`newerVersions` filters `semver.gt`), so without this the
  // computed range would exclude the version the pack was actually tested on.
  const listed = index.get('pkg').versions
  assert.ok(listed.includes('0.5.0'), `the installed version must be in the list: ${listed}`)
  assert.ok(listed.includes('0.5.56'))
  // Neither the incompatible one nor the one that cannot compose is present.
  assert.ok(!listed.includes('0.6.0'))
  assert.ok(!listed.includes('0.7.0'))

  // A refusal is the normal answer for a git install: no entry, no crash.
  const refused = {
    pluginManager: {
      installBundle() {}, inspect() {},
      listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'git', attempts: [] }),
    },
  }
  assert.equal((await fetchVersionIndex(refused, ['pkg'])).size, 0)
})

test('registry: a real version list yields a range instead of a caret on the local copy', async () => {
  const { resolvePluginSpec } = await import('../lib/packer.js')
  const entry = { name: 'dsh-mnemon', shape: 'registry', version: '0.5.0', dependency: '0.5.0' }
  const warnings = []
  const spec = resolvePluginSpec(entry, {
    dshVersion: '0.2.3-alpha.2',
    fetched: { versions: ['0.5.0', '0.5.1', '0.5.56'], engines: {} },
    warn: (line) => warnings.push(line),
  })
  assert.equal(spec.spec, 'dsh-mnemon@^0.5.0')
  // No degradation warning: the registry DID answer.
  assert.deepEqual(warnings, [])

  // Crossing a minor inside 0.x names the window explicitly, because a caret
  // would clip at 0.6.0 and miss a version the author tested.
  const across = resolvePluginSpec(entry, {
    dshVersion: '0.2.3-alpha.2',
    fetched: { versions: ['0.5.0', '0.6.2'], engines: {} },
    warn: () => {},
  })
  assert.equal(across.spec, 'dsh-mnemon@>=0.5.0 <0.7.0')
})


test('registry: a range computed from newer-only versions still installs the tested one', async () => {
  const { fetchVersionIndex } = await import('../lib/registry.js')
  const { resolvePluginSpec } = await import('../lib/packer.js')
  const listing = (installed, versions) => ({
    pluginManager: {
      installBundle() {}, inspect() {},
      listVersions: async () => ({ status: 'listed', installed, registry: 'r', attempts: [], omitted: 0, versions }),
    },
  })
  const installed = (text) => ({ name: 'pkg', shape: 'registry', version: text })

  // Already on the newest release: the Host answers with an empty list, and the
  // range must be that exact version rather than "latest" or a bare name.
  const newest = await fetchVersionIndex(listing('0.5.56', []), ['pkg'])
  const newestSpec = resolvePluginSpec(installed('0.5.56'), { dshVersion: '0.2.3', fetched: newest.get('pkg'), warn() {} })
  assert.equal(newestSpec.spec, 'pkg@0.5.56')

  // Behind by a patch: `^0.5.0` must still accept 0.5.0. A range built only from
  // 0.5.1/0.5.56 would read `^0.5.1`, silently excluding the version this pack
  // was built and tested against.
  const behind = await fetchVersionIndex(listing('0.5.0', [
    { version: '0.5.1', tags: [], prerelease: false, bundle: true },
    { version: '0.5.56', tags: [], prerelease: false, bundle: true },
  ]), ['pkg'])
  const behindSpec = resolvePluginSpec(installed('0.5.0'), { dshVersion: '0.2.3', fetched: behind.get('pkg'), warn() {} })
  assert.equal(behindSpec.spec, 'pkg@^0.5.0')
  assert.equal(semver.satisfies('0.5.0', '^0.5.0'), true)

  // A newer minor exists: the window still has to reach it, because the author
  // owns that version line and a caret would clip at 0.6.0.
  const across = await fetchVersionIndex(listing('0.5.0', [
    { version: '0.6.2', tags: [], prerelease: false, bundle: true },
  ]), ['pkg'])
  const acrossSpec = resolvePluginSpec(installed('0.5.0'), { dshVersion: '0.2.3', fetched: across.get('pkg'), warn() {} })
  assert.equal(acrossSpec.spec, 'pkg@>=0.5.0 <0.7.0')
  assert.equal(semver.satisfies('0.6.2', '>=0.5.0 <0.7.0'), true)
})

test('vendor: a token inside an ordinary file is reported, and the file is not altered', async (t) => {
  const { vendorDirectory } = await import('../lib/packer.js')
  const { looksSecret, looksSecretInText } = await import('../lib/redact.js')
  // The distinction that matters: `looksSecret` judges a whole VALUE, so a file
  // body can never match it. Pointing it at a file was the bug — every scan
  // silently found nothing.
  assert.equal(looksSecret('{"url":"http://x/?token=ghp_abcdefghijklmnopqrst"}'), false)
  assert.ok(looksSecretInText('{"url":"http://x/?token=ghp_abcdefghijklmnopqrst"}') !== null)
  assert.equal(looksSecretInText('{"port":3080,"mode":"x"}'), null)
  assert.ok(looksSecretInText('const k = "sk-live-abcdefghijklmnopqrst"') !== null)

  const root = scratch(t)
  const source = join(root, 'pkg')
  mkdirSync(join(source, 'lib'), { recursive: true })
  writeFileSync(join(source, 'package.json'), '{"name":"p","version":"1.0.0"}\n')
  writeFileSync(join(source, 'lib', 'clean.json'), '{"port":3080}\n')
  writeFileSync(join(source, 'lib', 'leaky.json'), '{"url":"http://x/?token=ghp_abcdefghijklmnopqrst"}\n')

  const out = vendorDirectory(root, { name: 'p', targetDir: source, version: '1.0.0' })
  assert.equal(out.warnings.filter((line) => line.includes('looks like a credential')).length, 1)
  assert.ok(out.warnings[0].includes('lib/leaky.json'))
  // Reported, not rewritten: the file is still in the archive, byte for byte.
  const archived = tar.readTar(gunzipSync(readFileSync(out.absolute))).entries
  const leaky = archived.find((row) => row.path === 'package/lib/leaky.json')
  assert.ok(leaky !== undefined, 'the file is still archived; the scan only warns')
  assert.match(leaky.content.toString('utf8'), /ghp_abcdefghijklmnopqrst/)
})

test('finalize: two vendored tarballs are not a duplicate of each other', async (t) => {
  const { finalizeCheck } = await import('../lib/packer.js')
  const root = scratch(t)
  mkdirSync(join(root, 'vendor'), { recursive: true })
  writeFileSync(join(root, 'metadata.json'), JSON.stringify({
    schemaVersion: 1, name: 'p', version: '1.0.0', description: 'd', platforms: ['linux-x64'],
    dsh: { version: '>=0.2.3-0 <0.3.0' },
  }))
  // Two vendor specs name the same package as each other only if you resolve the
  // ARCHIVE, and `packageNameOf` returns null for both. Keying the duplicate
  // check on that null made a correct pack report `duplicate-plugin` against
  // itself, so a real pack could never pass its own finalize step.
  writeFileSync(join(root, 'plugins.txt'), [
    './vendor/a-1.0.0.tar.gz  # 1.0.0',
    './vendor/b-1.0.0.tar.gz  # 1.0.0',
    '',
  ].join('\n'))
  const result = finalizeCheck(root)
  assert.deepEqual(result.errors.filter((row) => row.code === 'duplicate-plugin'), [])

  // The same spec twice IS a duplicate: the invariant still holds.
  writeFileSync(join(root, 'plugins.txt'), [
    './vendor/a-1.0.0.tar.gz  # 1.0.0',
    './vendor/a-1.0.0.tar.gz  # 1.0.0',
    '',
  ].join('\n'))
  assert.equal(finalizeCheck(root).errors.filter((row) => row.code === 'duplicate-plugin').length, 1)
})

test('finalize: a registry range with spaces is valid, and one outside a range is not', async (t) => {
  const { finalizeCheck } = await import('../lib/packer.js')
  const root = scratch(t)
  mkdirSync(join(root, 'vendor'), { recursive: true })
  writeFileSync(join(root, 'metadata.json'), JSON.stringify({
    schemaVersion: 1, name: 'p', version: '1.0.0', description: 'd', platforms: ['linux-x64'],
    dsh: { version: '>=0.2.3-0 <0.3.0' },
  }))
  writeFileSync(join(root, 'vendor/a-1.0.0.tar.gz'), 'x')
  // The packer writes multi-comparator ranges as `pkg@>=a <b`, npm accepts the
  // space as one argv, and the shared parser reads the pin off the LAST
  // whitespace-preceded '#'. finalize used its own lazy regex and flagged
  // exactly these lines while modpack_inspect accepted the same file — the
  // black-box acceptance ran into the split verdict (7x spec-has-space vs ok).
  writeFileSync(join(root, 'plugins.txt'), [
    '@deepseek-ai/dsh-client-ui-sidechat@>=0.2.3-alpha.3 <0.4.0  # 0.2.3-alpha.3',
    'dsh-remote@>=1.6.10 <3.0.0  # 1.6.10',
    './vendor/a-1.0.0.tar.gz  # 1.0.0',
    '',
  ].join('\n'))
  const result = finalizeCheck(root)
  assert.deepEqual(result.errors, [], `expected the space ranges to validate, got ${JSON.stringify(result.errors)}`)

  // The check still bites where it should: whitespace in a NON-registry spec
  // means the line was mis-split, not written.
  writeFileSync(join(root, 'plugins.txt'), [
    './vendor/has space.tar.gz  # 1.0.0',
    '',
  ].join('\n'))
  const flagged = finalizeCheck(root)
  assert.equal(flagged.errors.some((row) => row.code === 'spec-has-space'), true, 'a space inside a path spec must stay an error')
})

test('finalize: a tarball-URL row is not flagged unparsable-spec', async (t) => {
  const { finalizeCheck } = await import('../lib/packer.js')
  const root = scratch(t)
  mkdirSync(join(root, 'vendor'), { recursive: true })
  writeFileSync(join(root, 'metadata.json'), JSON.stringify({
    schemaVersion: 1, name: 'p', version: '1.0.0', description: 'd', platforms: ['linux-x64'],
    dsh: { version: '>=0.2.3-0 <0.3.0' },
  }))
  // A plugin installed from a release URL ships in the manifest as a plain
  // https tarball spec. packageNameOf answers null for anything that is not a
  // registry/git spec, and finalize treated every null outside ./vendor/ as
  // unparsable — a real pack could not pass its own finalize step the moment
  // one such plugin existed (found while re-packing the handoff pack, whose
  // newest manifest row is exactly that shape).
  writeFileSync(join(root, 'plugins.txt'), [
    'https://github.com/dream-office/dsh-cross-workspace/releases/download/v1.0.0/dsh-cross-workspace-1.0.0.tgz  # 1.0.0',
    './vendor/a-1.0.0.tar.gz  # 1.0.0',
    '',
  ].join('\n'))
  const result = finalizeCheck(root)
  assert.deepEqual(result.errors.filter((row) => row.code === 'unparsable-spec'), [])

  // Two different URL specs are file names, not two installs of one package.
  writeFileSync(join(root, 'plugins.txt'), [
    'https://example.com/a-1.0.0.tgz  # 1.0.0',
    'https://example.com/b-1.0.0.tgz  # 1.0.0',
    '',
  ].join('\n'))
  assert.deepEqual(finalizeCheck(root).errors.filter((row) => row.code === 'duplicate-plugin'), [])
})

test('pack: a re-pack removes vendor tarballs the new manifest no longer references', async (t) => {
  // The pack target is reused (docs/v1-06 §10) and the backup keeps the old
  // pack recoverable, but tarballs the new plugins.txt does not name would
  // otherwise sit in vendor/ forever — a real re-pack of the web profile left
  // three of them behind.
  const dir = scratch(t)
  mkdirSync(join(dir, 'vendor'), { recursive: true })
  writeFileSync(join(dir, 'vendor', 'old-1.0.0.tar.gz'), 'old')
  writeFileSync(join(dir, 'vendor', 'keep-2.0.0.tar.gz'), 'keep')
  writeFileSync(join(dir, 'vendor', 'notes.txt'), 'not a tarball')
  const metadata = buildMetadata({
    name: 'repack-test',
    author: 'Tester',
    description: 'repack cleanup',
    dshVersion: '0.3.0',
    platforms: ['linux-x64'],
  })
  const result = writeModpack({
    root: dir,
    name: 'repack-test',
    dshVersion: '0.3.0',
    rows: [{ spec: './vendor/keep-2.0.0.tar.gz', pin: '2.0.0', shape: 'vendor', source: './' }],
    files: new Map(),
    metadata,
  })
  assert.equal(fsx.isFile(join(dir, 'vendor', 'keep-2.0.0.tar.gz')), true, 'referenced tarball stays')
  assert.equal(fsx.isFile(join(dir, 'vendor', 'old-1.0.0.tar.gz')), false, 'unreferenced tarball removed')
  assert.equal(fsx.isFile(join(dir, 'vendor', 'notes.txt')), true, 'non-tarball files are not touched')
  const codes = result.warnings.map((warning) => warning.code)
  assert.equal(codes.includes('stale-vendor-removed'), true, `warnings: ${JSON.stringify(result.warnings)}`)
})


// ------------------------------------------------------------ ops-catalog ----

test('ops-catalog: every registered tool has one v2 host entry with a valid target', async () => {
  // ops-ptc's surface lock only un-hides a third-party tool when a v2 catalog
  // entry names its target (dsh-ops docs/动态工具目录.md). A tool added to
  // lib/tools.js without its catalog row would exist on every other preset and
  // silently vanish on ops-ptc, so the two lists are compared here.
  const { catalogDocument, catalogEntries, CATALOG_TOOLS } = await import('../lib/ops-catalog.js')
  const { createTools } = await import('../lib/tools.js')
  const definitions = createTools(
    { profileContext: { name: 'test', dir: '/tmp', home: '/tmp', installAnchor: undefined, version: '0.2.3' } },
    defaults.DEFAULTS,
  )
  assert.deepEqual([...CATALOG_TOOLS].sort(), definitions.map((tool) => tool.name).sort())

  const document = JSON.parse(catalogDocument())
  assert.equal(document.version, 2)
  assert.equal(document.tools.length, definitions.length)
  const ids = new Set()
  for (const entry of catalogEntries()) {
    assert.equal(entry.kind, 'host')
    assert.equal(entry.target, entry.id)
    assert.ok(entry.id.length <= 64)
    assert.ok(entry.name.length <= 80)
    assert.ok(entry.description.length <= 96)
    assert.ok(!ids.has(entry.id), `duplicate catalog id: ${entry.id}`)
    ids.add(entry.id)
  }
})

test('ops-catalog: writes its own catalog and only claims an unset ops-ptc row', async (t) => {
  const { ensureOpsCatalog, CATALOG_RELATIVE, catalogDocument } = await import('../lib/ops-catalog.js')
  const root = scratch(t)
  const updates = []
  let described = []
  const ctx = {
    settings: {
      describe: () => described,
      update: async (ns, patch) => { updates.push({ ns, patch }) },
    },
  }

  const first = await ensureOpsCatalog({ ctx, home: root })
  assert.equal(first.written, true)
  assert.equal(first.configured, true)
  assert.equal(readFileSync(join(root, CATALOG_RELATIVE), 'utf8'), catalogDocument())
  assert.deepEqual(updates, [{ ns: 'dsh-ops', patch: { 'ops-ptc': { toolIndexFile: CATALOG_RELATIVE } } }])

  // Already configured and the file is current: no write, no update.
  described = [{ ns: 'dsh-ops', value: { 'ops-ptc': { toolIndexFile: CATALOG_RELATIVE } } }]
  updates.length = 0
  const second = await ensureOpsCatalog({ ctx, home: root })
  assert.equal(second.written, false)
  assert.equal(second.configured, true)
  assert.equal(updates.length, 0)

  // A foreign catalog is never taken over — that file belongs to the user.
  described = [{ ns: 'dsh-ops', value: { 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } } }]
  const third = await ensureOpsCatalog({ ctx, home: root })
  assert.equal(third.configured, false)
  assert.match(third.note ?? '', /already points at/)
  assert.equal(updates.length, 0)

  // Disabled by config: not even written.
  const offRoot = scratch(t)
  const off = await ensureOpsCatalog({ ctx, home: offRoot, config: { opsCatalog: false } })
  assert.equal(off.note, 'opsCatalog disabled by config')
  assert.equal(fsx.isFile(join(offRoot, CATALOG_RELATIVE)), false)
})

// The engines.dsh range must keep matching the DSH lines this plugin was
// actually tested on, judged exactly the way the host judges it at boot
// (packages/boot/app-boot/src/plugin-compatibility.ts:52 — semver.satisfies
// with includePrerelease: true). If the range drifts, a profile boot silently
// skips the plugin and the whole modpack tool surface goes dark.
const manifest = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
)
const declaredRange = manifest.engines.dsh
const hostSatisfies = (version) => hostSemver.satisfies(version, declaredRange, { includePrerelease: true })

test('engines: the declared range accepts every dsh line this plugin was tested on', () => {
  assert.equal(hostSatisfies('0.2.3'), true, 'the 0.2.x line the profile ran for weeks')
  assert.equal(hostSatisfies('0.2.4-alpha.1'), true)
  assert.equal(hostSatisfies('0.4.0-alpha.1'), true, 'the line the 2026-12-25 adaptation was verified on')
  assert.equal(hostSatisfies('0.4.0'), true, '0.4.0 final must load without a range bump')
})

test('engines: the declared range still refuses untested lines', () => {
  assert.equal(hostSatisfies('0.3.5'), false, '0.3.x was never tested; keep it excluded')
  assert.equal(hostSatisfies('0.5.0-0'), false, 'the next major line stays outside the claim')
})

test('post-install: the ladder picks the first match, never stacks (docs/v1-04 §3)', () => {
  // Level 1 beats level 2 even when both exist — and says so.
  const both = matchPostInstall(['install-linux-x64.sh', 'install-linux.sh'], 'linux-x64')
  assert.equal(both.file, 'install-linux-x64.sh')
  assert.equal(both.level, 1)
  assert.equal(both.ambiguity, true, 'two matches must be flagged, not silently stacked')
  // Each rung answers only when the ones above it are absent.
  assert.equal(matchPostInstall(['install-linux.sh'], 'linux-x64').level, 2)
  assert.equal(matchPostInstall(['install-x64.sh'], 'linux-x64').level, 3)
  assert.equal(matchPostInstall(['install-all.sh'], 'linux-x64').level, 4)
  // Level 5: nothing matches — skip silently, and a bare-os windows pack
  // uses the PowerShell extension.
  assert.equal(matchPostInstall(['install-darwin-arm64.sh'], 'linux-x64'), null)
  assert.equal(matchPostInstall(['install-windows.ps1'], 'windows-x64').file, 'install-windows.ps1')
})

test('post-install: an inspect marks the ladder match, not the first file', async (t) => {
  const root = scratch(t)
  writeFileSync(join(root, 'metadata.json'), JSON.stringify({
    name: 'ladder-pack', displayName: 'Ladder Pack', description: '', version: '1.0.0',
    author: 'tester', dsh: { version: '0.2.3', built: '2026-01-01' },
    platforms: ['linux-x64'], counts: { plugins: 0, configured: 0, vendored: 0, postInstall: 1 },
  }))
  writeFileSync(join(root, 'plugins.txt'), '')
  const dir = join(root, 'post-install')
  mkdirSync(dir)
  // The os-level script sorts FIRST on disk; the arch-level one must still win.
  writeFileSync(join(dir, 'install-linux.sh'), '# os level\nexit 0\n')
  writeFileSync(join(dir, 'install-linux-x64.sh'), '# arch level\nexit 0\n')
  const { inspectModpack } = await import('../lib/installer.js')
  const inspection = inspectModpack(root, { platform: 'linux-x64' })
  assert.equal(inspection.warnings.some((row) => /both the/.test(row)), true, JSON.stringify(inspection.warnings))
  const matched = inspection.postInstall.filter((row) => row.matched === true)
  assert.equal(matched.length, 1, JSON.stringify(inspection.postInstall))
  assert.equal(matched[0].file, 'post-install/install-linux-x64.sh')
  // A pack with scripts for other machines only says so instead of offering one.
  rmSync(join(dir, 'install-linux-x64.sh'))
  rmSync(join(dir, 'install-linux.sh'))
  writeFileSync(join(dir, 'install-darwin-arm64.sh'), 'exit 0\n')
  const foreign = inspectModpack(root, { platform: 'linux-x64' })
  assert.equal(foreign.postInstall.every((row) => row.matched === false), true)
  assert.equal(foreign.warnings.some((row) => /none for linux-x64/.test(row)), true)
})

test('post-install: a dry run reports the ladder match and --modpack-root without spawning', async (t) => {
  const root = scratch(t)
  writeFileSync(join(root, 'metadata.json'), JSON.stringify({ name: 'dry-pack', version: '2.0.0' }))
  const dir = join(root, 'post-install')
  mkdirSync(dir)
  writeFileSync(join(dir, 'install-all.sh'), '# would do real work\nexit 0\n')
  const { runPostInstall } = await import('../lib/installer.js')
  const dry = await runPostInstall(root, { platform: 'linux-x64', dryRun: true })
  assert.equal(dry.ok, true, JSON.stringify(dry))
  assert.equal(dry.dryRun, true)
  assert.equal(dry.path, 'post-install/install-all.sh', 'the all-level script answers when nothing closer exists')
  assert.equal(dry.args.includes('--modpack-root'), true, 'docs/v1-04 §5 passes the root as a CLI argument too')
  assert.equal(dry.args[dry.args.indexOf('--modpack-root') + 1], root)
})

test('run_post_install: a declined user answer never spawns the script', async (t) => {
  const root = scratch(t)
  writeFileSync(join(root, 'metadata.json'), JSON.stringify({ name: 'ask-pack', version: '1.0.0' }))
  const dir = join(root, 'post-install')
  mkdirSync(dir)
  const marker = join(root, 'marker.txt')
  writeFileSync(join(dir, 'install-all.sh'), `touch '${marker}'\nexit 0\n`)
  const { createTools } = await import('../lib/tools.js')
  const asked = []
  const answers = { selected: ['Skip'] }
  const tools = createTools(
    {
      profileContext: { name: 'test', dir: root, home: dirname(root), version: '0.2.3' },
      userQuestions: { ask: async (question) => { asked.push(question); return { answers: [{ id: 'dsh-modpack-post-install', selected: answers.selected }] } } },
    },
    { ...defaults.DEFAULTS, allowPostInstall: true },
  )
  const tool = tools.find((row) => row.name === 'modpack_run_post_install')
  const declined = await tool.execute({ root, confirm: true }, {})
  assert.equal(declined.ok, true, JSON.stringify(declined))
  assert.equal(declined.cancelled, true, 'a Skip answer must not be reported as an execution')
  assert.equal(fsx.isFile(marker), false, 'a declined approval must not spawn the script')
  assert.equal(asked.length, 1, 'the user must actually be asked, not assumed')
  answers.selected = ['Approve']
  const approved = await tool.execute({ root, confirm: true }, {})
  assert.equal(approved.ok, true, JSON.stringify(approved))
  assert.equal(approved.cancelled, undefined)
  assert.equal(approved.exitCode, 0)
  assert.equal(fsx.isFile(marker), true, 'an approved run executes the script')
})
