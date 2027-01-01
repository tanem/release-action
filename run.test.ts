import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import {
  apiCommit,
  apiPull,
  commitUrl,
  directoryOf,
  noPulls,
  notFound,
  noTags,
  page,
  PULLS_URL,
  releaseByTagUrl,
  releaseCreated,
  releasedAs,
  RELEASES_URL,
  stubFetch,
} from './fixtures.ts'
import type { FetchLike } from './github.ts'
import { run, writeOutputs, type Env } from './run.ts'
import type { Exec, Read } from './workspace.ts'

/** An untagged repo with one merged PR, so every unreleased PR is in play. */
const firstRelease = (labels: string[] = ['enhancement']) =>
  stubFetch({
    ...noTags(),
    [PULLS_URL]: page([apiPull(1, labels)]),
    ...releaseCreated(),
  })

const quietWeek = () => stubFetch({ ...noTags(), ...noPulls() })

/** A fake GitHub with a few more routes laid over the top of it. */
const stubFetchWith = (
  base: FetchLike,
  routes: Record<string, Response>,
): FetchLike => {
  const { fetch } = stubFetch(routes)

  return (url, init) => (url in routes ? fetch(url, init) : base(url, init))
}

const TAGGED_COMMIT = 'sha-of-v1.2.3'

/**
 * A repo last released as v1.2.3. `head` is the commit the run is expected to
 * release and `unreleased` the commits between the tag and it — a run that
 * compared against a different commit would fail on an unexpected request.
 */
const taggedRepo = ({
  head,
  unreleased,
  pulls,
}: {
  head: string
  unreleased: string[]
  pulls: ReturnType<typeof apiPull>[]
}) =>
  stubFetch({
    ...releasedAs({ name: 'v1.2.3', sha: TAGGED_COMMIT }, { head, unreleased }),
    [PULLS_URL]: page(pulls),
    ...releaseCreated(),
  })

/**
 * Every case sets `GH_TOKEN`, which short-circuits the token resolution before
 * it can shell out to `gh` — the suite must not care whether the machine
 * running it has gh installed or is signed in.
 */
const ENV = {
  GH_TOKEN: 'ghs_secret',
  GITHUB_REPOSITORY: 'tanem/release-action',
  INPUT_DRY_RUN: 'true',
}

/** The same repo, released for real down the fleet path. */
const RELEASING = { ...ENV, INPUT_DRY_RUN: 'false', INPUT_PUBLISH: 'true' }

/** And down the dogfood path, where the run has a commit to tag. */
const DOGFOODING = {
  ...RELEASING,
  INPUT_PUBLISH: 'false',
  GITHUB_SHA: 'sha-of-the-run',
}

/**
 * The default for a run that has no business shelling out. A dry run and a
 * quiet week both prove they changed nothing locally by never reaching this.
 */
const noCommands: Exec = (command, args) => {
  assert.fail(`nothing should have run \`${[command, ...args].join(' ')}\``)
}

/**
 * A recorder for everything a release does to the world — the commands it runs
 * and the writes it sends — in one ordered journal, so a test can assert not
 * just what happened but in what order. That order is load-bearing: a release
 * created before the tag is pushed would tag the commit before the bump.
 */
const recording = (base: FetchLike) => {
  const journal: {
    /** `npm version minor …`, or `POST https://api.github.com/…`. */
    what: string
    /** The environment a command ran with, or a request's parsed body. */
    env?: Env
    body?: unknown
  }[] = []

  const exec: Exec = (command, args, env) => {
    journal.push({ what: [command, ...args].join(' '), env })
  }

  const fetch: FetchLike = async (url, init) => {
    if (init?.method) {
      journal.push({
        what: `${init.method} ${url}`,
        body: JSON.parse(String(init.body)),
      })
    }

    return base(url, init)
  }

  return { journal, exec, fetch, order: () => journal.map(({ what }) => what) }
}

/**
 * The default for a run that has no business asking git anything: only a split
 * release reads its checkout.
 */
const noReads: Read = (command, args) => {
  assert.fail(`nothing should have read \`${[command, ...args].join(' ')}\``)
}

/** Runs the action, collecting what it logged along with its outputs. */
const runCollecting = async (
  env: Env,
  fetch: FetchLike,
  exec: Exec = noCommands,
  { read = noReads, cwd }: { read?: Read; cwd?: string } = {},
) => {
  const logs: string[] = []
  const outputs = await run({
    env,
    fetch,
    exec,
    read,
    cwd,
    log: (line) => logs.push(line),
  })

  return { outputs, log: logs.join('\n') }
}

describe('a dry run', () => {
  test('reports the release it would have made', async () => {
    const { fetch } = firstRelease()

    const { outputs, log } = await runCollecting(ENV, fetch)

    assert.deepEqual(outputs, { status: 'released', version: '0.1.0' })
    assert.match(log, /dry run/i)
    assert.match(log, /0\.1\.0/)
    assert.match(log, /minor/)
  })

  test('leaves the checkout and the repo alone', async () => {
    const { fetch: base } = firstRelease()
    const { exec, fetch, journal } = recording(base)

    await runCollecting(ENV, fetch, exec)

    assert.deepEqual(journal, [])
  })

  test('reads the API with the token it was given', async () => {
    const { fetch, calls } = firstRelease()

    await runCollecting(ENV, fetch)

    assert.ok(calls.length > 0)

    for (const { headers } of calls) {
      assert.equal(headers['authorization'], 'Bearer ghs_secret')
    }
  })

  test('asks the API for nothing but reads', async () => {
    // A tagged repo, so the compare is among the requests being checked.
    const { fetch, calls } = taggedRepo({
      head: 'HEAD',
      unreleased: ['merge-sha-1'],
      pulls: [apiPull(1, ['enhancement'])],
    })

    const { outputs } = await runCollecting(ENV, fetch)

    assert.deepEqual(outputs, { status: 'released', version: '1.3.0' })
    assert.ok(calls.some(({ url }) => url.includes('/compare/')))

    // A request that named a method or carried a body would mean something in
    // the run had started writing — `fetch` defaults to GET with no body.
    for (const { method, body } of calls) {
      assert.equal(method, undefined)
      assert.equal(body, undefined)
    }
  })
})

describe('a pull request already released', () => {
  test('is not released again when `merged_at` trails its merge commit by a second', async () => {
    // The report: a dogfood release tagged the merge commit of the last pull
    // request it shipped, committed at 06:36:55Z, and GitHub recorded that
    // pull request as merged at 06:36:56Z. Dated, it looked unreleased on
    // every later run.
    const { fetch: base } = taggedRepo({
      head: 'sha-of-the-run',
      unreleased: [],
      pulls: [
        apiPull(8, ['enhancement'], '2026-08-08T06:36:56Z', TAGGED_COMMIT),
      ],
    })
    const { exec, fetch, journal } = recording(base)

    const { outputs } = await runCollecting(DOGFOODING, fetch, exec)

    assert.deepEqual(outputs, { status: 'skipped', version: '' })
    assert.deepEqual(journal, [])
  })
})

describe('a pull request merged since the last release', () => {
  test('is released, its label deciding the bump', async () => {
    const { fetch: base } = taggedRepo({
      head: 'sha-of-the-run',
      unreleased: ['sha-of-a-direct-push', 'merge-sha-9'],
      pulls: [
        // Already released, so its stronger label must not reach the bump.
        apiPull(8, ['breaking'], '2026-08-08T06:36:56Z', TAGGED_COMMIT),
        apiPull(9, ['enhancement']),
      ],
    })
    const { exec, fetch, journal } = recording(base)

    const { outputs } = await runCollecting(DOGFOODING, fetch, exec)

    assert.deepEqual(outputs, { status: 'released', version: '1.3.0' })
    assert.deepEqual(journal[0]?.body, {
      tag_name: 'v1.3.0',
      name: 'v1.3.0',
      generate_release_notes: true,
      target_commitish: 'sha-of-the-run',
    })
  })
})

describe('the commit a run compares the last release against', () => {
  const unreleased = (head: string) =>
    taggedRepo({
      head,
      unreleased: ['merge-sha-1'],
      pulls: [apiPull(1, ['bug'])],
    })

  test('is the one the runner checked out, when publishing too', async () => {
    const { fetch: base } = unreleased('sha-of-the-run')
    const { exec, fetch } = recording(base)

    const { outputs } = await runCollecting(
      { ...RELEASING, GITHUB_SHA: 'sha-of-the-run' },
      fetch,
      exec,
    )

    assert.deepEqual(outputs, { status: 'released', version: '1.2.4' })
  })

  test('is the default branch outside a runner, which checked nothing out', async () => {
    const { fetch } = unreleased('HEAD')

    const { outputs } = await runCollecting(ENV, fetch)

    assert.deepEqual(outputs, { status: 'released', version: '1.2.4' })
  })
})

describe('a week with no merged pull requests', () => {
  test('skips cleanly, with no version to report', async () => {
    const { fetch } = quietWeek()

    const { outputs, log } = await runCollecting(ENV, fetch)

    assert.deepEqual(outputs, { status: 'skipped', version: '' })
    assert.match(log, /no merged pull requests/i)
  })
})

describe('a guardrail violation', () => {
  test('fails the run, naming the pull request', async () => {
    const { fetch } = firstRelease([])

    await assert.rejects(runCollecting(ENV, fetch), /#1.*no release label/s)
  })
})

describe('publish mode', () => {
  test('bumps, pushes, releases and publishes, in that order', async () => {
    const { fetch: base } = firstRelease()
    const { exec, fetch, order } = recording(base)

    const { outputs } = await runCollecting(RELEASING, fetch, exec)

    assert.deepEqual(outputs, { status: 'released', version: '0.1.0' })
    assert.deepEqual(order(), [
      // The exact version, not `minor`: the tag has to match the release, and
      // only the computed version is derived from the repo's own tags.
      'npm version 0.1.0 -m Release v%s',
      // Atomic, so a branch that moved cannot be rejected and leave the tag
      // pushed on its own.
      'git push --atomic --follow-tags',
      `POST ${RELEASES_URL}`,
      'npm publish --access public',
    ])
  })

  test('commits and tags as `github-actions[bot]`', async () => {
    const { fetch: base } = firstRelease()
    const { exec, fetch, journal } = recording(base)

    await runCollecting(RELEASING, fetch, exec)

    const bump = journal.find(({ what }) => what.startsWith('npm version'))

    assert.equal(bump?.env?.['GIT_AUTHOR_NAME'], 'github-actions[bot]')
    assert.equal(bump?.env?.['GIT_COMMITTER_NAME'], 'github-actions[bot]')
    assert.match(String(bump?.env?.['GIT_AUTHOR_EMAIL']), /github-actions/)
    assert.match(String(bump?.env?.['GIT_COMMITTER_EMAIL']), /github-actions/)
    // The rest of the environment reaches the command untouched — npm needs
    // its PATH, its registry config and the OIDC vars trusted publishing uses.
    assert.equal(bump?.env?.['GH_TOKEN'], 'ghs_secret')
  })

  test('releases the tag `npm version` already pushed, naming no commit', async () => {
    const { fetch: base } = firstRelease()
    const { exec, fetch, journal } = recording(base)

    await runCollecting(RELEASING, fetch, exec)

    assert.deepEqual(journal.find(({ body }) => body)?.body, {
      tag_name: 'v0.1.0',
      name: 'v0.1.0',
      generate_release_notes: true,
    })
  })
})

describe('dogfood mode', () => {
  test('tags and releases the checked-out commit, running nothing', async () => {
    const { fetch: base } = firstRelease()
    const { exec, fetch, journal, order } = recording(base)

    const { outputs, log } = await runCollecting(DOGFOODING, fetch, exec)

    assert.deepEqual(outputs, { status: 'released', version: '0.1.0' })
    assert.deepEqual(order(), [`POST ${RELEASES_URL}`])
    assert.deepEqual(journal[0]?.body, {
      tag_name: 'v0.1.0',
      name: 'v0.1.0',
      generate_release_notes: true,
      target_commitish: 'sha-of-the-run',
    })
    assert.match(log, /v0\.1\.0/)
  })

  test('refuses to guess at the commit when the runner names none', async () => {
    const { fetch } = firstRelease()

    await assert.rejects(
      runCollecting({ ...DOGFOODING, GITHUB_SHA: undefined }, fetch),
      /GITHUB_SHA/,
    )
  })
})

/** The commit the release job of a split release has checked out. */
const HEAD = 'c'.repeat(40)

/**
 * git, asked the two things a split release asks it: the commit checked out,
 * and the files the repo tracks under the built path. None, unless a test
 * says otherwise.
 */
const git =
  ({ tracked = '' }: { tracked?: string } = {}): Read =>
  (command, args) => {
    assert.equal(command, 'git')

    if (args[0] === 'rev-parse') {
      assert.deepEqual(args, ['rev-parse', 'HEAD'])

      return HEAD
    }

    assert.deepEqual(args, ['ls-files', '--', 'dist'])

    return tracked
  }

/** What the build job built: the files for `dist`, as its artifact holds them. */
const BUILT = {
  'index.js': 'export {}\n',
  'chunks/a.js': 'export const a = 1\n',
}

/**
 * The release job: a checkout of the repo with nothing built in it, and
 * outside it the directory the build job's artifact was downloaded to.
 */
const releaseJob = (
  t: TestContext,
  files: Record<string, string> = BUILT,
  read = git(),
) => {
  const cwd = directoryOf(t, {
    'package.json': '{"name":"release-action","version":"0.0.0"}',
    'README.md': '# release-action\n',
  })
  const from = directoryOf(t, files)

  return {
    cwd,
    from,
    env: { ...RELEASING, INPUT_BUILT: 'dist', INPUT_BUILT_FROM: from },
    options: { read, cwd },
  }
}

/** A repo last released as v1.2.3, with one `enhancement` merged since. */
const unreleasedMinor = () =>
  taggedRepo({
    head: HEAD,
    unreleased: ['merge-sha-1'],
    pulls: [apiPull(1, ['enhancement'])],
  })

const BUMP_COMMIT = 'sha-of-the-bump'

/**
 * The same repo after an attempt at that release pushed its bump commit and
 * its v1.3.0 tag and then failed: the tag now holds everything merged, and the
 * run is checked out, as before, on the commit beneath it.
 */
const pushedButUnpublished = (releaseByTag: Response) =>
  stubFetch({
    ...releasedAs(
      { name: 'v1.3.0', sha: BUMP_COMMIT },
      { head: HEAD, unreleased: [] },
    ),
    [PULLS_URL]: page([apiPull(1, ['enhancement'])]),
    [commitUrl(BUMP_COMMIT)]: apiCommit(
      [HEAD],
      ['package.json', 'package-lock.json'],
    ),
    [releaseByTagUrl('v1.3.0')]: releaseByTag,
    ...releaseCreated(),
  })

describe('the release job of a split release', () => {
  test('puts the built files in the checkout, then releases with the scripts off', async (t) => {
    const { env, options, cwd } = releaseJob(t)
    const { exec, fetch, order } = recording(unreleasedMinor().fetch)

    const { outputs, log } = await runCollecting(env, fetch, exec, options)

    assert.deepEqual(outputs, { status: 'released', version: '1.3.0' })
    assert.deepEqual(order(), [
      'npm version 1.3.0 -m Release v%s --ignore-scripts',
      'git push --atomic --follow-tags',
      `POST ${RELEASES_URL}`,
      // The checkout, as ever. What is new is that nothing in it was run.
      'npm publish --ignore-scripts --access public',
    ])
    assert.equal(
      readFileSync(join(cwd, 'dist/index.js'), 'utf8'),
      BUILT['index.js'],
    )
    assert.equal(
      readFileSync(join(cwd, 'dist/chunks/a.js'), 'utf8'),
      BUILT['chunks/a.js'],
    )
    assert.match(
      log,
      /Releasing v1\.3\.0 \(minor bump\) with the 2 built files for `dist`, running none/,
    )
  })

  test('has the files in place before the version is committed', async (t) => {
    const { env, options, cwd } = releaseJob(t)
    const { fetch } = unreleasedMinor()
    const seen: boolean[] = []

    await runCollecting(
      env,
      fetch,
      () => seen.push(existsSync(join(cwd, 'dist/index.js'))),
      options,
    )

    // A copy that failed after the push would leave a tag with no package.
    assert.deepEqual(seen, [true, true, true])
  })

  test('checks the built files and changes nothing on a dry run', async (t) => {
    const { env, options, cwd } = releaseJob(t)
    const { exec, fetch, journal } = recording(unreleasedMinor().fetch)

    const { outputs, log } = await runCollecting(
      { ...env, INPUT_DRY_RUN: 'true' },
      fetch,
      exec,
      options,
    )

    assert.deepEqual(outputs, { status: 'released', version: '1.3.0' })
    assert.match(
      log,
      /Dry run: would release v1\.3\.0 \(minor bump\) with the 2 built files for `dist`/,
    )
    assert.deepEqual(journal, [])
    assert.equal(existsSync(join(cwd, 'dist')), false)
  })

  test('decides against the commit git has checked out, not the one the runner names', async (t) => {
    const { env, options } = releaseJob(t)
    // The compare is routed for `HEAD` alone: one made against `GITHUB_SHA`
    // would be an unexpected request.
    const { exec, fetch } = recording(unreleasedMinor().fetch)

    const { outputs } = await runCollecting(
      { ...env, GITHUB_SHA: 'sha-the-runner-names' },
      fetch,
      exec,
      options,
    )

    assert.equal(outputs.version, '1.3.0')
  })

  /** A run that must refuse having asked the API nothing and run nothing. */
  const refusesUntouched = async (
    job: ReturnType<typeof releaseJob>,
    message: RegExp,
    env: Env = {},
  ) => {
    const { fetch, calls } = stubFetch({})

    await assert.rejects(
      runCollecting({ ...job.env, ...env }, fetch, noCommands, job.options),
      message,
    )
    assert.deepEqual(calls, [])
    assert.equal(existsSync(join(job.cwd, 'dist')), false)
  }

  test('refuses a link among the built files', async (t) => {
    const job = releaseJob(t)

    symlinkSync(join(job.cwd, 'package.json'), join(job.from, 'link.js'))

    await refusesUntouched(job, /"link\.js", which is not a regular file/)
  })

  test('refuses a link on a dry run too', async (t) => {
    const job = releaseJob(t)

    symlinkSync('/etc', join(job.from, 'etc'))

    await refusesUntouched(job, /not a regular file/, {
      INPUT_DRY_RUN: 'true',
    })
  })

  test('refuses a built path the repo tracks', async (t) => {
    await refusesUntouched(
      releaseJob(t, BUILT, git({ tracked: 'dist/index.js' })),
      /The repo tracks files under `dist`/,
    )
  })

  test('refuses a built path the checkout already has', async (t) => {
    const job = releaseJob(t)

    await refusesUntouched(job, /The checkout already has a `README\.md`/, {
      INPUT_BUILT: 'README.md',
    })
  })

  test('skips when a release tag landed after the build', async (t) => {
    const { env, options, cwd } = releaseJob(t)
    // The tag is on the commit this run has checked out, not on a bump above
    // it: somebody else's release, and nothing of this run's to resume.
    const { exec, fetch, journal } = recording(
      stubFetchWith(
        taggedRepo({ head: HEAD, unreleased: [], pulls: [] }).fetch,
        {
          [commitUrl(TAGGED_COMMIT)]: apiCommit(['an-older-commit'], ['a.ts']),
        },
      ),
    )

    const { outputs } = await runCollecting(env, fetch, exec, options)

    assert.deepEqual(outputs, { status: 'skipped', version: '' })
    assert.deepEqual(journal, [])
    assert.equal(existsSync(join(cwd, 'dist')), false)
  })

  describe('rerun after an attempt that pushed and then failed', () => {
    test('checks out the pushed tag, then creates the release and publishes', async (t) => {
      const { env, options, cwd } = releaseJob(t)
      const { exec, fetch, order } = recording(
        pushedButUnpublished(notFound()).fetch,
      )

      const { outputs, log } = await runCollecting(env, fetch, exec, options)

      assert.deepEqual(outputs, { status: 'released', version: '1.3.0' })
      assert.deepEqual(order(), [
        // Published from the commit the tag names, not from one like it.
        'git fetch --depth=1 origin refs/tags/v1.3.0',
        'git checkout --detach FETCH_HEAD',
        `POST ${RELEASES_URL}`,
        'npm publish --ignore-scripts --access public',
      ])
      assert.equal(existsSync(join(cwd, 'dist/index.js')), true)
      assert.match(log, /resuming an earlier attempt/)
    })

    test('only publishes when the earlier attempt got as far as the release', async (t) => {
      const { env, options } = releaseJob(t)
      const { exec, fetch, order } = recording(
        pushedButUnpublished(page({ id: 1, tag_name: 'v1.3.0' })).fetch,
      )

      await runCollecting(env, fetch, exec, options)

      assert.deepEqual(order(), [
        'git fetch --depth=1 origin refs/tags/v1.3.0',
        'git checkout --detach FETCH_HEAD',
        'npm publish --ignore-scripts --access public',
      ])
    })

    test('is not mistaken for one when the tagged commit is not a bump of this checkout', async (t) => {
      const { env, options } = releaseJob(t)
      const base = pushedButUnpublished(notFound())
      const { exec, fetch, journal } = recording(
        stubFetchWith(base.fetch, {
          [commitUrl(BUMP_COMMIT)]: apiCommit(
            [HEAD],
            ['package.json', 'src/index.ts'],
          ),
        }),
      )

      const { outputs } = await runCollecting(env, fetch, exec, options)

      assert.deepEqual(outputs, { status: 'skipped', version: '' })
      assert.deepEqual(journal, [])
    })
  })
})

describe('the inputs of a split release', () => {
  for (const input of ['INPUT_BUILT', 'INPUT_BUILT_FROM']) {
    test(`go together: ${input} alone is refused`, async () => {
      await assert.rejects(
        runCollecting({ ...RELEASING, [input]: 'dist' }, firstRelease().fetch),
        /Set both/,
      )
    })
  }

  test('mean nothing with publishing off', async () => {
    await assert.rejects(
      runCollecting(
        { ...DOGFOODING, INPUT_BUILT: 'dist', INPUT_BUILT_FROM: '/tmp/built' },
        firstRelease().fetch,
      ),
      /With `publish` false there is no package/,
    )
  })

  test('left empty, as the action leaves them, ask for an ordinary release', async () => {
    const { exec, fetch, order } = recording(firstRelease().fetch)

    await runCollecting(
      { ...RELEASING, INPUT_BUILT: '', INPUT_BUILT_FROM: '' },
      fetch,
      exec,
    )

    assert.deepEqual(order().at(-1), 'npm publish --access public')
  })
})

describe('a run that releases nothing', () => {
  test('touches nothing on a quiet week, publishing or not', async () => {
    const { fetch: base } = quietWeek()
    const { exec, fetch, journal } = recording(base)

    const { outputs } = await runCollecting(RELEASING, fetch, exec)

    assert.deepEqual(outputs, { status: 'skipped', version: '' })
    assert.deepEqual(journal, [])
  })

  test('touches nothing when a guardrail fails the run', async () => {
    const { fetch: base } = firstRelease([])
    const { exec, fetch, journal } = recording(base)

    await assert.rejects(
      runCollecting(RELEASING, fetch, exec),
      /no release label/,
    )

    // The guardrails run before anything is bumped, pushed or published, so a
    // mislabelled PR costs a red workflow and nothing else.
    assert.deepEqual(journal, [])
  })
})

describe('the inputs it reads', () => {
  test('default `dry-run` to false, as the action does', async () => {
    const { fetch: base } = firstRelease()
    const { exec, fetch, order } = recording(base)

    await runCollecting({ ...RELEASING, INPUT_DRY_RUN: undefined }, fetch, exec)

    assert.ok(order().includes('npm version 0.1.0 -m Release v%s'))
  })

  test('default `publish` to true, as the action does', async () => {
    const { fetch: base } = firstRelease()
    const { exec, fetch, order } = recording(base)

    await runCollecting({ ...RELEASING, INPUT_PUBLISH: undefined }, fetch, exec)

    assert.ok(order().includes('npm publish --access public'))
  })

  test('reject a boolean input that is neither true nor false', async () => {
    const { fetch } = firstRelease()

    await assert.rejects(
      runCollecting({ ...ENV, INPUT_DRY_RUN: 'yes' }, fetch),
      /dry-run.*yes/s,
    )
  })

  test('require the repo the run is releasing', async () => {
    const { fetch } = firstRelease()

    await assert.rejects(
      runCollecting({ ...ENV, GITHUB_REPOSITORY: undefined }, fetch),
      /GITHUB_REPOSITORY/,
    )
  })

  test('reject a repo that is not `owner/repo`', async () => {
    const { fetch } = firstRelease()

    await assert.rejects(
      runCollecting({ ...ENV, GITHUB_REPOSITORY: 'release-action' }, fetch),
      /GITHUB_REPOSITORY/,
    )
  })
})

describe('the step outputs', () => {
  test('are appended to the file the runner points at', (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'release-action-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))

    const env = { GITHUB_OUTPUT: join(directory, 'outputs') }

    writeOutputs({ status: 'released', version: '0.1.0' }, env)
    writeOutputs({ status: 'skipped', version: '' }, env)

    assert.equal(
      readFileSync(env.GITHUB_OUTPUT, 'utf8'),
      'status=released\nversion=0.1.0\nstatus=skipped\nversion=\n',
    )
  })

  test('go nowhere outside a runner, where there is no step to receive them', () => {
    assert.doesNotThrow(() =>
      writeOutputs({ status: 'skipped', version: '' }, {}),
    )
  })
})
