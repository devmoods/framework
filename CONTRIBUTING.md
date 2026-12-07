## Release a new version

Each package in `packages/@devmoods` has its own version. Do not edit the
versions in `package.json` or run `npm publish` by hand. The example apps are
private and are not released.

1. Run the Release workflow (`release.yml`) on `main`. In `packages`, name
   the packages to release, like `express-extras` or
   `config:patch express-extras`. A package without `:patch`, `:minor` or
   `:major` gets the bump you pick in `bump`. From 0.x, `major` goes to
   1.0.0. `changed` (or `changed:patch`) adds every package with commits in
   its folder since its last tag, like `changed express-extras:minor`. A
   package you name keeps its own bump. A commit that only changes tests or
   dev dependencies counts too, so check the list in the PR.
2. It opens a PR that bumps the versions and shows the release notes. A
   package that uses a bumped package through `workspace:` in
   `dependencies`, `peerDependencies` or `optionalDependencies` gets a patch
   bump too, since npm gets the exact version of the other package. A plain
   range, like the `>0.78.2` peer dependencies of `sync-engine` and
   `postgres-admin` on `express-extras`, gives no bump. Neither does
   `devDependencies`, since npm users do not get them. So a package that
   imports another `@devmoods` package must list it in `dependencies` or
   `peerDependencies`, not only in `devDependencies`. Keep the lowest
   version in a plain range right by hand: when a package starts to need
   something new from another package, raise its range, and release the
   other package in the same run or before. The PR
   also lists packages that changed since their last release, but are not in
   this one.
3. Merge the PR when CI passes. The Publish workflow (`publish.yml`) runs
   when a `packages/@devmoods/*/package.json` changes on `main`. A version
   is new when it has no tag yet. The `build` job builds and packs the new
   versions. The `publish` job publishes them to npm, in the order of
   `PACKAGES` in `publish.yml`. The `release` job creates a tag
   (`@devmoods/config@1.2.3`) and a GitHub release for each. The notes list
   the commits that changed the package folder since its last tag, without
   the bump commit.

Merge one bump PR before you run Release for other packages. Two open bump
PRs can bump the same package. Running Release again with the same packages
updates the open bump PR.

If Publish fails, merge a fix if the code needs one, and run Publish by hand
on `main`. It does not publish a package twice, so a run after a half done
run only publishes the packages that are missing. It tags each package on the
commit it was published from (the `gitHead` the build job writes into each
package). After a half done run, the packages that were on npm already may
come from an earlier commit; the log shows which.

When you add a package to `packages/@devmoods`, add it to `PACKAGES` in
`publish.yml`, after the packages it uses, and set up trusted publishing
(with the `npm` environment) and publishing access for it on npmjs.com, like
below. Its name must be `@devmoods/` and the folder name, and its
`repository` must have this repo's URL and the package folder as
`directory` (npm checks it for provenance). The `build` job fails when
`PACKAGES` or a package is not right. Publish a new package once by hand first,
since npm can only set up trusted publishing for a package that exists.

The release logic is in `scripts/release.mjs`, with tests in
`scripts/release.test.mjs` (`node --test scripts/`, also part of
`pnpm run test`).

### Setup

- Publish has no npm token. Only the `publish` job can log in to npm, with
  npm trusted publishing, set up on npmjs.com for each package, for this
  repo, the file name `publish.yml` and the environment `npm`. Do not rename
  either.
- Only `main` can deploy to the `npm` environment, so a workflow changed on
  another branch can not publish. Keep the `build` job without `id-token`,
  and do not install or build in the `publish` job: code from dependencies
  must never run where it can log in to npm. The `publish` job does not
  trust the `build` job: it reads the names and versions from the commit,
  and checks each packed file (name, version, `gitHead`, no `publishConfig`
  other than `access: public`, no `workspace:` versions) before npm reads
  it. This stops a bad dependency from changing where, or under which name,
  the packages are published. It does not check what is in them: code from
  dependencies runs in the `build` job, so it can still change `dist/`.
- The `release` job runs only `scripts/release.mjs` and git, no
  dependencies, and has no `id-token`.
- All actions in the workflows are pinned to a full commit SHA, with the
  version in a comment. Update the SHA and the comment together.
- Release pushes with the deploy key in the secret `RELEASE_DEPLOY_KEY`, so CI
  runs on the bump PR. The key needs write access. It is a repo secret, like
  in devmoods/ui and devmoods/forms, so a workflow on any branch can read it.
  That is fine while `main` has no branch rules (the free plan has none for
  private repos), since anyone who can push a branch can push to `main` too.
  If `main` gets rules, move the secret to an environment that only `main`
  can deploy to.
- Release needs the repo setting "Allow GitHub Actions to create and approve
  pull requests".

Settings outside the repo:

1. GitHub → Settings → Environments → `npm`: deployment branches only
   `main`. Add required reviewers too, if the plan allows it.
2. GitHub → Settings → Deploy keys: a key with write access. Then
   Secrets and variables → Actions: the private key in the repo secret
   `RELEASE_DEPLOY_KEY`.
3. npmjs.com → each package → Settings → Trusted publisher: repo
   `devmoods/express-extras`, workflow `publish.yml`, environment `npm`.
4. npmjs.com → each package → Settings → Publishing access: "Require
   two-factor authentication and disallow tokens".

Set 1 before 3. If npm asks for the environment before it exists, publish
fails.
