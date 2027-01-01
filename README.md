# release-action

Label-driven weekly release automation for tanem-owned repos. It derives a
semver bump from the labels on the week's merged pull requests, versions and
tags the repo, publishes release notes to GitHub Releases, and publishes the
package to npm — with no human step.

It replaces [`tanem-scripts`](https://github.com/tanem/tanem-scripts), whose
release command it supersedes.

## What a release run does

1. Reads the repo's tags and merged pull requests, compares the last release tag with the commit being released, and derives the bump from the labels on the pull requests whose merge commits lie between the two. Timestamps are not consulted: a pull request is in the release when its merge commit is, so one merged into another branch is not counted.
2. `npm version <version>` — the version-bump commit and its `vX.Y.Z` tag, made as
   `github-actions[bot]`, pushed together with `git push --atomic --follow-tags`.
   Atomic, so if the default branch has moved since the checkout the whole
   push is refused, rather than the branch alone with the tag left behind.
3. Creates the GitHub Release, with notes GitHub generates from the same
   labels — see [`.github/release.yml`](.github/release.yml).
4. `npm publish --access public`. Provenance comes from npm's trusted
   publishing, so no `--provenance` flag and no `registry-url` are needed.

With `publish: false` — how this repo releases itself — steps 2 and 4 are
skipped: the run tags the checked-out commit and creates the GitHub Release,
and nothing is committed or published.

Those four steps can run in one job, as in [Usage](#usage), or be split so
that the job which installs dependencies and builds holds no credentials — see
[Building without credentials](#building-without-credentials).

## Usage

```yaml
name: Release
on:
  schedule:
    - cron: '0 9 * * 1'
  workflow_dispatch:
permissions:
  contents: write
  id-token: write
  pull-requests: read
concurrency:
  group: ${{ github.workflow }}
jobs:
  release:
    runs-on: ubuntu-latest
    if: github.ref_name == github.event.repository.default_branch
    steps:
      - uses: actions/checkout@<sha>
        with:
          fetch-depth: 0
      - uses: actions/setup-node@<sha>
        with:
          node-version-file: '.nvmrc'
      - run: npm ci
      - run: npm test
      - uses: tanem/release-action@<sha>
```

The `npm ci` and `npm test` steps are load-bearing: `npm publish` runs the
package's own `prepublishOnly` build, and the tests gate the release. The
action sets up its own Node internally, so the version above is the one your
build and tests run on, not the one the release runs on.

The `if:` guard is load-bearing too, and it is the one line here most likely to
look redundant. The cron only ever fires on your default branch — but
`workflow_dispatch` can target *any* branch. Without the guard, dispatching the
release against a long-lived version branch bumps, tags and publishes that
branch to npm as `latest`, shipping the very major you were staging away from
the default branch. Narrowing your CI workflow's branch filter is not a
substitute: dispatch reaches any branch regardless of what CI builds.

It reads the default branch rather than naming one, so it is right on a `master`
repo and a `main` repo without an edit. A guard that names the branch works too
— `github.ref == 'refs/heads/master'` — but it is a hazard in a template: name a
branch the repo doesn't have and every release skips, silently and forever.

The push reuses the credentials `actions/checkout` persists, so leave
`persist-credentials` at its default in a publishing workflow. `contents: write`
covers the push and the release; `id-token: write` is what npm's trusted
publishing mints provenance from; `pull-requests: read` is how the bump gets
derived. Spelling out a `permissions:` block sets every scope you leave out to
`none`, so each of the three has to be listed — a public repo may well let the
token read pull requests without being told to, but a release that depends on
that is a release that fails on a Monday morning with nobody watching.

A ruleset that requires pull requests or status checks on the default branch rejects a push made with the workflow token. To protect the default branch that way, check out with a deploy key that has write access, and add deploy keys to the ruleset's bypass list:

```yaml
      - uses: actions/checkout@<sha>
        with:
          fetch-depth: 0
          ssh-key: ${{ secrets.RELEASE_DEPLOY_KEY }}
```

The checkout then uses an SSH remote and persists the key, and the release push uses it. If the secret is empty, the checkout falls back to the workflow token. Unlike a push made with the workflow token, a push made with a deploy key triggers workflows, so each release commit starts the repo's push workflows, such as CI on the default branch.

## Building without credentials

The workflow above is one job, so everything `npm ci`, `npm test` and the build
run — every development dependency, and every dependency of those — runs beside
a token that can write to the repo, a key that can push to the default branch,
and the right to publish to npm. One compromised package in that tree has all
three.

Split in two, the job that runs them has nothing to take:

```yaml
name: Release
on:
  schedule:
    - cron: '0 9 * * 1'
  workflow_dispatch:
# Nothing is granted to a job that has not asked for it.
permissions: {}
concurrency:
  group: ${{ github.workflow }}
jobs:
  # Installs, tests and builds. No write access, no key, no publishing.
  build:
    runs-on: ubuntu-latest
    if: github.ref_name == github.event.repository.default_branch
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version-file: '.nvmrc'
      - run: npm ci
      - run: npm test
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: built
          path: dist
          if-no-files-found: error
          # A rerun of the whole workflow builds again, under the same name.
          overwrite: true

  # Commits, tags, releases and publishes. Installs nothing, builds nothing,
  # and runs none of the package's scripts.
  release:
    needs: build
    runs-on: ubuntu-latest
    permissions:
      contents: write
      id-token: write
      pull-requests: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ssh-key: ${{ secrets.RELEASE_DEPLOY_KEY }}
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: built
          path: ${{ runner.temp }}/built
      - uses: tanem/release-action@<sha>
        with:
          built: dist
          built-from: ${{ runner.temp }}/built
```

That is a complete workflow. Pin `tanem/release-action` to a release that has
these inputs and it replaces the single-job one as it stands, for a package
whose `npm test` leaves the build in `dist` and which tracks everything else
it publishes. Drop the `ssh-key` line where the workflow token is allowed to
push.

The build job does not use this action at all. It builds, and uploads the one
directory the repo does not have. The release job decides whether there is a
release to make, as any run does, and on a week with none it stops there.

**`built` and `built-from`** are what make a run the release job: the path in
the package that the build fills, and the directory its artifact was
downloaded to. The run refuses them unless

- `built` is a path inside the checkout that the checkout does not have and
  git does not track;
- `built-from` is a directory outside the checkout, holding at least one file
  and nothing but regular files and directories. A link is refused, whatever
  it points at, and so is a `.git`.

It then copies the files to that path and makes the release as in
[What a release run does](#what-a-release-run-does), with `--ignore-scripts`
on both `npm version` and `npm publish`: the package's `version`, `prepare`,
`prepack`, `prepublishOnly` and `publish` scripts do not run. Nothing is
installed, so there would be little for them to run with.

Everything else that is published — `package.json`, the source, the readme,
the `.npmrc` it is published under — is the release job's own checkout of the
repo. That is what the split rests on. npm gives meaning to a `package.json`,
an `.npmrc`, a `binding.gyp` or a readme at the root of a package; inside
`dist` they are files, packed like any other and read by nothing. A nested
`.npmignore` can leave files out of `dist` and cannot reach outside it.

Two things an artifact does not carry: files whose names start with a dot,
unless the upload sets `include-hidden-files: true`, and file modes.

**What each job is given.** The build job's token can read the repo, which on
a public repo is what anyone can do. Its checkout persists no credentials, and
it is never handed the deploy key. The release job has the three permissions
and the key, and no `setup-node`, `npm ci` or build: the action brings its own
Node.

**What a compromised build can still do.** It chooses every file in `dist`. So
it can still ship malicious code in that one version, under the package's real
name, with provenance. That cannot be checked without building the package a
second time, and this does not try. It can also fail, and so hold a release
back. And it can use a version up: the tag and the GitHub Release are made
before the publish, so built files that npm or the registry rejects leave
both behind for a version that is never published.

What it loses is everything else: it cannot push to the repo, publish any
other version or package, or change anything published outside `dist` — the
`package.json` with its scripts, dependencies and entry points, the source,
the readme. What the registry records beyond the `package.json` can still
come from the build in two places: when a `package.json` names no `types`, npm
takes them from a built `.d.ts` beside its `main`; and when its
`directories.bin` or `directories.man` points into `dist`, npm makes a command
or a man page of every file there.

It can still write to the repository's Actions cache, as any job can, so the
release job should stay free of steps that restore one; the action's own Node
setup does not.

**npm trusted publishing** needs nothing changed. A trusted publisher is
matched on the repository and the workflow's filename — and its environment,
if one was configured — not on the job, and the release job is in the same
file. It needs `id-token: write`, which is why that permission moves to it. If
the publisher names an environment, the release job must run in it:
`environment: <name>`. Provenance is still generated by npm at publish, from
the same workflow.

**When it fails partway.** The release job pushes before it publishes, so a
failure in between leaves the tag pushed and the version unpublished. Re-run
the failed job, or all of them: the release job sees its own version-bump
commit and tag on the remote, checks that tag out, and finishes from there. A
rerun recognises only its own unfinished release — the latest tag, on a commit
that sits directly on its checkout and touches only the files a version bump
rewrites. Re-running a release that already published fails at the publish,
because npm will not accept a version twice.

Only a rerun finishes it. A new run — the next cron, or a fresh dispatch —
checks out the version-bump commit itself, finds the tag on it and nothing
merged since, and reports `skipped`: green, with that version never
published. The code it held goes out with the next release instead.

**When the default branch moves** between the two jobs, the push is refused
and nothing is tagged, released or published. Both jobs check out the commit
the run was started for, so what was built still matches what would have been
released; the next run, started on the new commit, releases both.

### Inputs

| Input          | Default               | What it does                                                    |
| -------------- | --------------------- | --------------------------------------------------------------- |
| `token`        | `${{ github.token }}` | Reads pull requests, tags and commits; creates the GitHub Release. |
| `dry-run`      | `false`               | Computes and logs the release this run would make, changing nothing. With `built`, the built files are still checked, and not copied. |
| `publish`      | `true`                | Bumps, commits and publishes to npm. `false` tags and releases only. |
| `built`        |                       | The path in the package that a separate build job fills, such as `dist`: the release job of a [split release](#building-without-credentials). |
| `built-from`   |                       | The directory that build's artifact was downloaded to. Set with `built`. |

### Outputs

| Output    | Value                                                           |
| --------- | --------------------------------------------------------------- |
| `version` | The version released, e.g. `8.1.0`. Empty when the run skipped. |
| `status`  | `released` or `skipped`.                                        |

A dry run reports the release it _would_ have made, so `status` is `released`
even though nothing was.

## Label convention

Every merged pull request must carry **exactly one** release label. The
strongest bump across the week's merged PRs wins:

| Label         | Bump    |
| ------------- | ------- |
| `breaking`    | major   |
| `enhancement` | minor   |
| any other     | patch   |

The `safe to test` label authorises CI runs and is ignored entirely — a PR
labelled only `safe to test` counts as unlabelled.

A PR that is unlabelled, or that carries more than one release label, fails the
release run rather than guessing at a version. A week with no merged PRs is a
clean skip.

The convention is hardcoded. There are no inputs to change it.

## Versioning

Releases are semver tags (`vX.Y.Z`). There is no floating major tag: consumers
pin the action by commit SHA and Renovate rolls those pins forward.

This repo dogfoods itself — a weekly cron runs its own action with publishing
disabled, so a broken change surfaces here before it reaches any consumer.

## Development

Use the Node version in `.nvmrc`. It runs the TypeScript directly by stripping
types. There is no build step and no runtime dependencies.

```sh
npm ci
npm test        # node --test, hermetic: no network, no token
npm run typecheck
```

To preview any repo's next release from a laptop — read-only, and no token
ceremony beyond being signed in to the `gh` CLI:

```sh
GITHUB_REPOSITORY=tanem/react-svg INPUT_DRY_RUN=true node run.ts
```

[`AGENTS.md`](AGENTS.md) has the conventions this repo holds itself to: why
there is no build step and no dependency list, the injected-seam pattern that
keeps the tests hermetic, and what is deliberately absent. Read it before
changing anything here.
