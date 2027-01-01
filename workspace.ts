/**
 * The half of a release that happens in the checkout rather than over the API:
 * the version bump, the push, and the npm publish. The calling workflow has
 * already prepared the tree — dependencies installed, tests run — so each of
 * these is a single command run against it.
 *
 * Every command goes through an injected `Exec`, which is what lets the test
 * suite watch a whole release without running any of it.
 *
 * The release job of a split release runs the same three, with the package's
 * scripts off: the tree was prepared by another job, which held nothing, and
 * what it built was copied in.
 */

import { execFileSync } from 'node:child_process'

type Env = Record<string, string | undefined>

/** Runs a command to completion in a given environment, or throws if it fails. */
export type Exec = (command: string, args: string[], env: Env) => void

/**
 * Inherits the runner's streams, so each command's output lands in the
 * workflow log as it happens rather than being buffered up and lost on the
 * failure that mattered. A non-zero exit throws: a failed publish must fail the
 * release, not be swallowed into a green run.
 */
export const exec: Exec = (command, args, env) => {
  execFileSync(command, args, { stdio: 'inherit', env })
}

/**
 * Runs a command to completion and hands back what it printed, for the two
 * questions a split release asks of git: which commit is checked out, and
 * whether the repo tracks the path the build fills.
 */
export type Read = (command: string, args: string[], env: Env) => string

/**
 * Only stdout is captured: what the command has to say for itself on stderr
 * still belongs in the workflow log.
 */
export const read: Read = (command, args, env) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    env,
  }).trim()

/**
 * How the release runs commands and the environment it runs them in. They
 * always travel together, and injecting them is what lets the test suite watch
 * a whole release without running any of it.
 */
interface Shell {
  exec: Exec
  read: Read
  env: Env
}

/**
 * The commit the checkout is on. A split release asks git rather than trusting
 * `GITHUB_SHA`: the runner's variable names the commit the run was started
 * for, and says nothing of a checkout that named a `ref` of its own. The
 * release job resumes an earlier attempt only from the commit that attempt
 * was made on, so it has to know which one it really has.
 */
export const headCommit = ({ read, env }: Pick<Shell, 'read' | 'env'>) =>
  read('git', ['rev-parse', 'HEAD'], env)

/**
 * The files git tracks under a path, one to a line: nothing, for a path only
 * a build fills. The index is asked rather than the disk, which a sparse
 * checkout can leave without files the repo has.
 */
export const trackedFiles = (
  path: string,
  { read, env }: Pick<Shell, 'read' | 'env'>,
) => read('git', ['ls-files', '--', path], env)

/**
 * The identity every release commit and tag is authored by, passed as
 * environment rather than written with `git config`: `npm version` shells out
 * to git itself, so config would have to be committed into the checkout to
 * reach it, while the environment reaches every child process without leaving
 * a trace in the repo.
 */
const BOT_NAME = 'github-actions[bot]'
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

/**
 * The version bump, as one atomic commit and tag: `npm version` rewrites
 * package.json and the lockfile, commits `Release vX.Y.Z`, and tags `vX.Y.Z`
 * — annotated, which is what makes the push below carry it.
 *
 * It takes the exact version rather than the bump, because the two are not
 * interchangeable: the version was derived from the repo's highest release
 * tag, while `npm version <bump>` would increment whatever package.json
 * happens to say. Were those ever to disagree, the tag this pushes and the
 * GitHub Release created for it would name different versions.
 *
 * It refuses to run on a dirty working tree, which is the check that keeps a
 * stray build artifact out of a release commit.
 *
 * `scripts: false` is the release job of a split release, where the package's
 * `version` scripts must not run beside the credentials.
 */
export const bumpVersion = (
  version: string,
  { exec, env }: Shell,
  { scripts = true }: { scripts?: boolean } = {},
) => {
  const args = ['version', version, '-m', 'Release v%s']

  exec('npm', scripts ? args : [...args, '--ignore-scripts'], {
    ...env,
    GIT_AUTHOR_NAME: BOT_NAME,
    GIT_AUTHOR_EMAIL: BOT_EMAIL,
    GIT_COMMITTER_NAME: BOT_NAME,
    GIT_COMMITTER_EMAIL: BOT_EMAIL,
  })
}

/**
 * The bump commit and its tag, pushed together so a release can never exist as
 * a tag with no commit behind it.
 *
 * `--atomic` is what makes "together" true. Without it git updates each ref on
 * its own, so when the default branch has moved since the checkout the branch
 * is rejected and the tag goes through anyway. That leaves a release tag on a
 * commit the branch never had, and every later run measures what is unreleased
 * from it.
 *
 * Credentials come from the checkout the
 * calling workflow made: the ambient workflow token by default, or a deploy key
 * when the checkout sets `ssh-key`, which is what lets the push through a
 * default-branch ruleset that requires pull requests or status checks.
 */
export const pushRelease = ({ exec, env }: Shell) => {
  exec('git', ['push', '--atomic', '--follow-tags'], env)
}

/**
 * Moves the checkout onto a release tag that is already on the remote: the
 * bump commit of a release being resumed, which a rerun's checkout sits one
 * commit beneath.
 *
 * Setting the version again by hand would give the same `package.json` and a
 * different record. npm stores the commit a version was published from, and
 * that has to be the commit the tag names. Fetched at depth one, because the
 * rerun's checkout is as likely as not to be shallow.
 */
export const checkOutTag = (tag: string, { exec, env }: Shell) => {
  exec('git', ['fetch', '--depth=1', 'origin', `refs/tags/${tag}`], env)
  exec('git', ['checkout', '--detach', 'FETCH_HEAD'], env)
}

/**
 * The publish. `--access public` is the only flag it needs: under npm trusted
 * publishing the registry mints the provenance attestation itself, which makes
 * `--provenance` and a `registry-url` redundant.
 *
 * `scripts: false` is the release job of a split release again. A publish
 * otherwise runs the package's `prepublishOnly`, `prepare`, `prepack`,
 * `postpack`, `publish` and `postpublish` scripts, and the build they exist
 * for has already been done, by a job that holds nothing.
 */
export const publishPackage = (
  { exec, env }: Shell,
  { scripts = true }: { scripts?: boolean } = {},
) => {
  exec(
    'npm',
    ['publish', ...(scripts ? [] : ['--ignore-scripts']), '--access', 'public'],
    env,
  )
}
