/**
 * The entry point `action.yml` runs: the release flow end to end, wiring the
 * GitHub API layer into the decision core and reporting the result back to the
 * workflow as step outputs.
 *
 * Runnable outside a runner too — `GITHUB_REPOSITORY=owner/repo node run.ts`
 * with `dry-run` on previews any repo's next release from a laptop.
 */

import { appendFileSync } from 'node:fs'
import {
  createRelease,
  fetchCommit,
  fetchReleaseInputs,
  releaseExists,
  resolveToken,
  type FetchLike,
} from './github.ts'
import { checkBuilt, placeBuilt } from './built.ts'
import { decideRelease, interruptedRelease } from './main.ts'
import {
  bumpVersion,
  checkOutTag,
  exec as execCommand,
  headCommit,
  publishPackage,
  pushRelease,
  read as readCommand,
  trackedFiles,
  type Exec,
  type Read,
} from './workspace.ts'

/** What the action reports back to the workflow that called it. */
interface Outputs {
  status: 'released' | 'skipped'
  /** The version released, or empty on a skipped week — there isn't one. */
  version: string
}

export type Env = Record<string, string | undefined>

/** An action input, as the composite hands it over: an env var, or nothing. */
const input = (name: string, env: Env) =>
  env[`INPUT_${name.toUpperCase().replaceAll('-', '_')}`]?.trim()

/**
 * A boolean action input, as the composite hands it over: the string `true` or
 * `false`, or nothing at all when the run came from somewhere other than the
 * composite — a local invocation, say — in which case the action's own default
 * for that input stands in.
 *
 * Anything else is a mistake in the calling workflow — most likely a YAML
 * spelling of true (`yes`, `on`) that Actions passed through verbatim — and
 * saying so beats quietly treating it as false.
 */
const booleanInput = (name: string, env: Env, fallback: boolean) => {
  const value = input(name, env)

  if (!value) {
    return fallback
  }

  if (value !== 'true' && value !== 'false') {
    throw new Error(
      `The \`${name}\` input must be true or false, not \`${value}\`.`,
    )
  }

  return value === 'true'
}

/**
 * The release job of a split release, if this run is one: what the build job
 * made, checked against the checkout, and the commit that checkout is on.
 *
 * The checks come before anything else the run does, the API included. They
 * cost nothing, and a workflow wired wrongly should say so on a week with
 * nothing to release as well as on one with.
 */
const splitRelease = (
  env: Env,
  cwd: string,
  publish: boolean,
  shell: { read: Read; env: Env },
) => {
  const path = input('built', env)
  const from = input('built-from', env)

  if (!path && !from) {
    return undefined
  }

  if (!path || !from) {
    throw new Error(
      'The `built` and `built-from` inputs go together: the path in the package that the build job fills, and the directory its artifact was downloaded to. Set both.',
    )
  }

  if (!publish) {
    throw new Error(
      'The `built` and `built-from` inputs belong to a release that publishes. With `publish` false there is no package to put built files in.',
    )
  }

  return {
    built: checkBuilt({
      path,
      from,
      checkout: cwd,
      tracked: (path) => trackedFiles(path, shell),
    }),
    head: headCommit(shell),
  }
}

/** The repo being released, as the runner names it: `owner/repo`. */
const resolveRepo = (env: Env) => {
  const [owner, repo, ...extra] = (env.GITHUB_REPOSITORY ?? '').split('/')

  if (!owner || !repo || extra.length > 0) {
    throw new Error(
      'GITHUB_REPOSITORY must name the repo to release as `owner/repo`. The runner sets it; set it yourself to run this outside Actions.',
    )
  }

  return { owner, repo }
}

/**
 * The commit this run checked out, which is the commit it releases: the last
 * release is compared against it to find what has been merged since. Nothing
 * outside a runner, where a laptop dry run has no checkout and the comparison
 * falls back to the default branch.
 */
const checkedOutCommit = (env: Env) => env.GITHUB_SHA?.trim() || undefined

/**
 * The commit dogfood mode tags — it makes no bump commit, so the release has
 * to name the commit it belongs to.
 *
 * Insisting on it rather than letting GitHub fall back to the default branch is
 * deliberate: that fallback would silently tag whatever had landed since the
 * run started.
 */
const resolveCommitToTag = (env: Env) => {
  const sha = checkedOutCommit(env)

  if (!sha) {
    throw new Error(
      'GITHUB_SHA must name the commit to tag when `publish` is false. The runner sets it; set it yourself to run this outside Actions.',
    )
  }

  return sha
}

/**
 * Hands the outputs to the step that called the action. Outside a runner
 * nothing sets `GITHUB_OUTPUT` and there is no step to hand them to, so the
 * logged summary is the whole report.
 *
 * Plain `name=value` lines are safe here because neither output can contain a
 * newline: one is a semver version, the other is a fixed word.
 */
export const writeOutputs = ({ status, version }: Outputs, env: Env) => {
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `status=${status}\nversion=${version}\n`)
  }
}

/**
 * The whole run: read the repo's tags, merged pull requests and the commits
 * since its last release, decide what this week releases, and either preview
 * it or carry it out.
 *
 * A split release carries it out in the second of two jobs. The first builds
 * and tests, and can run anything, because it holds no credentials. This one
 * holds them, and so runs nothing the package brought: it takes the files the
 * first built, puts them in its own checkout, and releases that with the
 * package's scripts off.
 *
 * `env`, `fetch`, `exec`, `read`, `log` and `cwd` are parameters rather than
 * ambient globals so the tests can drive the flow hermetically — no network,
 * no token, no runner, and nothing shelled out.
 */
export const run = async ({
  env,
  fetch = globalThis.fetch,
  exec = execCommand,
  read = readCommand,
  log = console.log,
  cwd = process.cwd(),
}: {
  env: Env
  fetch?: FetchLike
  exec?: Exec
  read?: Read
  log?: (message: string) => void
  cwd?: string
}): Promise<Outputs> => {
  const dryRun = booleanInput('dry-run', env, false)
  const publish = booleanInput('publish', env, true)
  const shell = { exec, read, env }
  const split = splitRelease(env, cwd, publish, shell)
  const { owner, repo } = resolveRepo(env)
  const token = resolveToken({ env })
  const api = { owner, repo, fetch, token }

  log(`Deciding ${owner}/${repo}'s next release.`)

  const inputs = await fetchReleaseInputs({
    ...api,
    head: split?.head ?? checkedOutCommit(env),
  })
  const decision = decideRelease(inputs)
  const [latest] = inputs.tags

  // Only a split release looks for an attempt to resume. Its release job can
  // be rerun on its own, with what the build job already built.
  const resumed =
    split && latest && decision.status === 'skipped'
      ? interruptedRelease({
          tag: latest,
          commit: await fetchCommit({ ...api, sha: latest.sha }),
          head: split.head,
        })
      : undefined

  const version = decision.status === 'released' ? decision.version : resumed

  if (version === undefined) {
    log('Nothing to release: no merged pull requests since the last release.')

    return { status: 'skipped', version: '' }
  }

  const why =
    decision.status === 'released'
      ? `${decision.bump} bump`
      : 'resuming an earlier attempt'
  const tag = `v${version}`
  const release = { ...api, tag }

  if (split) {
    const { built } = split
    const what = `${tag} (${why}) with the ${built.files.length} built files for \`${built.path}\``

    if (dryRun) {
      log(`Dry run: would release ${what}.`)

      return { status: 'released', version }
    }

    log(`Releasing ${what}, running none of the package's scripts.`)

    placeBuilt(built)

    // A resumed release has its bump commit and tag on the remote already,
    // which is what made it one. It is published from that commit, so that
    // what npm records as the source of the version is what the tag names.
    if (resumed === undefined) {
      bumpVersion(version, shell, { scripts: false })
      pushRelease(shell)
    } else {
      checkOutTag(tag, shell)
    }

    if (resumed === undefined || !(await releaseExists(release))) {
      await createRelease(release)
    }

    // Last, as in a release made in one job. Had the earlier attempt
    // published, there would have been nothing left for it to fail at.
    publishPackage(shell, { scripts: false })

    return { status: 'released', version }
  }

  if (dryRun) {
    log(`Dry run: would release ${version} (${why}).`)

    return { status: 'released', version }
  }

  if (publish) {
    log(`Releasing ${tag} (${why}).`)

    bumpVersion(version, shell)
    pushRelease(shell)
    // The tag has to reach the remote before the release is created: GitHub
    // would otherwise create the tag itself, on the commit before the bump.
    await createRelease(release)
    publishPackage(shell)
  } else {
    log(`Releasing ${tag} (${why}), publishing disabled: tag only.`)

    // Nothing was committed, so there is no tag yet — creating the release is
    // what makes one, on the commit this run checked out.
    await createRelease({
      ...release,
      commitish: resolveCommitToTag(env),
    })
  }

  return { status: 'released', version }
}

if (import.meta.main) {
  try {
    const outputs = await run({ env: process.env })

    writeOutputs(outputs, process.env)
  } catch (error) {
    // The message alone: a stack trace through an unattended weekly run says
    // nothing a maintainer reading a red workflow needs.
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
