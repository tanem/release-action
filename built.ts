/**
 * The built files a split release hands from its build job to its release
 * job: the one directory of a package that is made rather than committed,
 * `dist` as a rule.
 *
 * The release job holds the credentials the build job was denied, so what the
 * build job made is somebody else's input there. It is kept to the smallest
 * thing it can be. Not a tarball, which npm would have to read, and not a
 * `package.json`: only the files for one directory, copied into a checkout
 * that has everything else. The manifest, the source, the readme and the
 * `.npmrc` that get published are then the repo's own, and npm reads nothing
 * the build job wrote except as a file to put in the package.
 *
 * That holds because of where npm looks. It reads a `package.json`, an
 * `.npmrc`, a `binding.gyp` or a readme at a package's root and gives them
 * meaning; further down they are files like any other. So the rules here are
 * about keeping what was built in its directory: the directory is not one the
 * repo has or tracks, and nothing in it is a link that could point out of it.
 */

import {
  copyFileSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** What the build job made, checked, and where it goes. */
export interface Built {
  /** The path the files fill, relative to the checkout: `dist`. */
  path: string
  /** The directory holding them, as the artifact was downloaded. */
  from: string
  /** The same path in the checkout, absolute. */
  to: string
  /** Every file, relative to `from`. */
  files: string[]
}

/**
 * Names npm would print into the log in a way the runner acts on. It lists
 * every file it publishes, and the runner reads commands out of what a step
 * prints: `::` at the start of a line, which takes a line break in the name,
 * and `##[` anywhere in one.
 */
const READ_AS_A_COMMAND = /[\x00-\x1f\x7f]|##\[/

const inside = (parent: string, child: string) => {
  const path = relative(parent, child)

  return (
    path !== '' &&
    path !== '..' &&
    !path.startsWith(`..${sep}`) &&
    !isAbsolute(path)
  )
}

/**
 * Every file under a directory, and a refusal for anything that is not a file
 * or a directory. A link is the one that matters: copied as a link it would
 * publish whatever it points at on the release job's runner, and followed it
 * would copy it. Nothing a build writes into `dist` is a link, a socket or a
 * device, so none is accepted.
 *
 * A `.git` is refused too. Git treats a directory holding one as a repository
 * of its own, and the release job runs git beside it.
 */
const filesIn = (directory: string, prefix = ''): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(prefix, entry.name)

    // Not quoted back: this message goes to the same log.
    if (READ_AS_A_COMMAND.test(entry.name)) {
      throw new Error(
        `The built files include, in ${JSON.stringify(prefix || '.')}, a name holding a control character or \`##[\`, which no build output has.`,
      )
    }

    if (entry.name.toLowerCase() === '.git') {
      throw new Error(
        `The built files include ${JSON.stringify(path)}, which no build output has.`,
      )
    }

    if (entry.isDirectory()) {
      return filesIn(join(directory, entry.name), path)
    }

    if (!entry.isFile()) {
      throw new Error(
        `The built files include ${JSON.stringify(path)}, which is not a regular file. Links and special files are refused.`,
      )
    }

    return [path]
  })

/**
 * Checks what the build job made against the checkout it is about to be
 * copied into, and throws unless it can only be what it claims: files for
 * `path`, and for nowhere else.
 *
 * - `path` is inside the checkout, and the checkout has nothing there. Were
 *   it `.` or `src`, the copy would be laying the build job's files over the
 *   repo's.
 * - Git tracks nothing under it, asked through `tracked`. A path the repo
 *   tracks is one the repo vouches for, and a sparse or partial checkout
 *   could have left it out.
 * - `from` is a real directory outside the checkout — inside it, npm would
 *   publish it a second time under its own name — and holds at least one
 *   file, all of them regular.
 *
 * It changes nothing, so a dry run makes the same checks.
 */
export const checkBuilt = ({
  path,
  from,
  checkout,
  tracked,
}: {
  path: string
  from: string
  checkout: string
  tracked: (path: string) => string
}): Built => {
  const to = resolve(checkout, path)
  const source = resolve(checkout, from)

  if (!inside(checkout, to)) {
    throw new Error(
      `The \`built\` input must name a path inside the checkout, such as \`dist\`, not \`${path}\`.`,
    )
  }

  const built = relative(checkout, to)

  if (lstatSync(to, { throwIfNoEntry: false })) {
    throw new Error(
      `The checkout already has a \`${built}\`. The \`built\` input names the path the build job fills, which the repo itself must not have.`,
    )
  }

  if (tracked(built) !== '') {
    throw new Error(
      `The repo tracks files under \`${built}\`. The \`built\` input names a path that only a build fills.`,
    )
  }

  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(
      `The \`built-from\` input must name the directory the build job's artifact was downloaded to. There is no directory at \`${from}\`.`,
    )
  }

  if (source === resolve(checkout) || inside(checkout, source)) {
    throw new Error(
      'The `built-from` directory must be outside the checkout, or it would be published as well. Download the artifact to `${{ runner.temp }}`.',
    )
  }

  const files = filesIn(source)

  if (files.length === 0) {
    throw new Error(`The \`built-from\` directory \`${from}\` holds no files.`)
  }

  return { path: built, from: source, to, files }
}

/**
 * Copies the built files into the checkout, each to the place `checkBuilt`
 * approved and nowhere else. Exclusive, so that a file which has appeared
 * there since is an error and not something to write over.
 */
export const placeBuilt = ({ from, to, files }: Built) => {
  for (const file of files) {
    mkdirSync(dirname(join(to, file)), { recursive: true })
    copyFileSync(join(from, file), join(to, file), constants.COPYFILE_EXCL)
  }
}
