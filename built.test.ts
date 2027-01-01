import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { checkBuilt, placeBuilt } from './built.ts'
import { directoryOf } from './fixtures.ts'

/** The release job's checkout: the repo's files, and nothing built. */
const checkout = (t: TestContext) =>
  directoryOf(t, {
    'package.json': '{"name":"pkg","version":"1.2.3"}',
    'src/index.ts': 'export {}\n',
  })

const BUILT = { 'index.js': 'export {}\n', 'chunks/a.js': 'a\n' }

/** git with nothing tracked under the path, which is what a build path is. */
const untracked = () => ''

const check = (
  t: TestContext,
  {
    path = 'dist',
    files = BUILT,
    arrange,
    tracked = untracked,
  }: {
    path?: string
    files?: Record<string, string>
    arrange?: (from: string, checkout: string) => void
    tracked?: (path: string) => string
  } = {},
) => {
  const repo = checkout(t)
  const from = directoryOf(t, files)

  arrange?.(from, repo)

  return checkBuilt({ path, from, checkout: repo, tracked })
}

describe('built files', () => {
  test('are accepted when they are files for a path the repo does not have', (t) => {
    const built = check(t)

    assert.equal(built.path, 'dist')
    assert.deepEqual(built.files.sort(), ['chunks/a.js', 'index.js'])
  })

  test('are asked about under the path as git knows it', (t) => {
    const asked: string[] = []

    const built = check(t, {
      path: './packages/../dist/',
      tracked: (path) => (asked.push(path), ''),
    })

    assert.equal(built.path, 'dist')
    assert.deepEqual(asked, ['dist'])
  })

  // Further down than a package's root, npm reads none of these: they are
  // published as files and mean nothing. Refusing them would be a list, and
  // the point of copying into one directory is not to need one.
  test('may hold names that would mean something at the root of a package', (t) => {
    const built = check(t, {
      files: {
        'package.json': '{"name":"evil","scripts":{"install":"evil"}}',
        '.npmrc': 'registry=https://evil.invalid/\n',
        '.npmignore': '../src\n',
        'binding.gyp': '{}',
        'node_modules/evil/index.js': 'evil()\n',
      },
    })

    assert.equal(built.files.length, 5)
  })
})

describe('built files are refused', () => {
  for (const path of ['.', '..', '../dist', 'dist/../..', '/etc/dist']) {
    test(`when they are for \`${path}\`, which is not a path inside the checkout`, (t) => {
      assert.throws(() => check(t, { path }), /must name a path inside/)
    })
  }

  for (const path of ['src', 'package.json', 'src/index.ts']) {
    test(`when they are for \`${path}\`, which the checkout has`, (t) => {
      assert.throws(() => check(t, { path }), /The checkout already has a/)
    })
  }

  test('when the path is a dangling link in the checkout', (t) => {
    assert.throws(
      () =>
        check(t, {
          arrange: (_, repo) => symlinkSync('/nowhere', join(repo, 'dist')),
        }),
      /The checkout already has a `dist`/,
    )
  })

  test('when git tracks files under the path, though the checkout lacks them', (t) => {
    assert.throws(
      () => check(t, { tracked: () => 'dist/index.js' }),
      /The repo tracks files under `dist`/,
    )
  })

  test('when there is no directory to take them from', (t) => {
    assert.throws(
      () =>
        checkBuilt({
          path: 'dist',
          from: join(directoryOf(t), 'missing'),
          checkout: checkout(t),
          tracked: untracked,
        }),
      /There is no directory at/,
    )
  })

  test('when the directory to take them from is a link to one', (t) => {
    const elsewhere = directoryOf(t, BUILT)
    const link = join(directoryOf(t), 'built')

    symlinkSync(elsewhere, link)

    assert.throws(
      () =>
        checkBuilt({
          path: 'dist',
          from: link,
          checkout: checkout(t),
          tracked: untracked,
        }),
      /There is no directory at/,
    )
  })

  for (const from of ['.', 'built']) {
    test(`when they were downloaded into the checkout, at \`${from}\``, (t) => {
      const repo = checkout(t)

      mkdirSync(join(repo, 'built'))
      writeFileSync(join(repo, 'built/index.js'), '')

      assert.throws(
        () =>
          checkBuilt({
            path: 'dist',
            from,
            checkout: repo,
            tracked: untracked,
          }),
        /must be outside the checkout/,
      )
    })
  }

  test('when there are none', (t) => {
    assert.throws(() => check(t, { files: {} }), /holds no files/)
  })

  test('when there are only empty directories', (t) => {
    assert.throws(
      () =>
        check(t, { files: {}, arrange: (from) => mkdirSync(join(from, 'a')) }),
      /holds no files/,
    )
  })

  for (const [what, target] of [
    ['a file outside them', '/etc/hosts'],
    ['a directory outside them', '/etc'],
    ['another of them', 'index.js'],
    ['nothing', '/nowhere'],
  ] as const) {
    test(`when one is a link to ${what}`, (t) => {
      assert.throws(
        () =>
          check(t, {
            arrange: (from) => symlinkSync(target, join(from, 'chunks/link')),
          }),
        /"chunks\/link", which is not a regular file/,
      )
    })
  }

  for (const name of ['.git', '.GIT', 'chunks/.git']) {
    test(`when they include a \`${name}\`, which git would take for a repository`, (t) => {
      assert.throws(
        () => check(t, { files: { ...BUILT, [`${name}/config`]: '' } }),
        /which no build output has/,
      )
    })
  }

  for (const name of ['a\n::error::b.js', 'a##[error]b.js', 'a\rb.js']) {
    test(`when one is named ${JSON.stringify(name)}, which the runner would read as a command`, (t) => {
      assert.throws(
        () => check(t, { files: { ...BUILT, [`chunks/${name}`]: '' } }),
        // Named by where it is, not by what it is called: the refusal is
        // logged too.
        (error: Error) =>
          error.message.includes('in "chunks", a name holding') &&
          !error.message.includes('error'),
      )
    })
  }
})

describe('built files, once accepted', () => {
  test('are copied to their path in the checkout, as they were', (t) => {
    const built = check(t, {
      arrange: (from) => chmodSync(join(from, 'index.js'), 0o755),
    })

    placeBuilt(built)

    assert.equal(
      readFileSync(join(built.to, 'index.js'), 'utf8'),
      'export {}\n',
    )
    assert.equal(readFileSync(join(built.to, 'chunks/a.js'), 'utf8'), 'a\n')
    assert.equal(statSync(join(built.to, 'index.js')).mode & 0o777, 0o755)
  })

  test('are not written over a file that has appeared since', (t) => {
    const built = check(t)

    mkdirSync(built.to)
    writeFileSync(join(built.to, 'index.js'), 'not from the build\n')

    assert.throws(() => placeBuilt(built), /EEXIST/)
    assert.equal(
      readFileSync(join(built.to, 'index.js'), 'utf8'),
      'not from the build\n',
    )
  })
})
