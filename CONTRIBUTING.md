## Release a new version

Each package in `packages/@devmoods` has its own version. Do not edit the
versions in `package.json` or run `npm publish` by hand. The example apps are
private and are not released.

The Release (`release.yml`) and Publish (`publish.yml`) workflows call the
reusable workflows in devmoods/actions, with `versioning: independent`. Its
README says how they work, and how to set up a repo.

1. Run the Release workflow on `main`. In `packages`, name the packages to
   release, like `express-extras` or `config:patch express-extras`. A
   package without `:patch`, `:minor` or `:major` gets the bump you pick in
   `bump`. From 0.x, `major` goes to 1.0.0. `changed` (or `changed:patch`)
   adds every package with commits in its folder since its last tag, like
   `changed express-extras:minor`. A package you name keeps its own bump. A
   commit that only changes tests or dev dependencies counts too, so check
   the list in the PR.
2. It opens a PR that bumps the versions and shows the release notes. A
   package that uses a bumped package through `workspace:` in
   `dependencies`, `peerDependencies` or `optionalDependencies` gets a patch
   bump too. A plain range, like the `>0.78.2` peer dependencies of
   `sync-engine` and `postgres-admin` on `express-extras`, gives no bump.
   Neither does `devDependencies`, since npm users do not get them. So a
   package that imports another `@devmoods` package must list it in
   `dependencies` or `peerDependencies`, not only in `devDependencies`. Keep
   the lowest version in a plain range right by hand: when a package starts
   to need something new from another package, raise its range, and release
   the other package in the same run or before.

   `express-extras`, `postgres` and `sentry` have `@devmoods/config` as a
   peer dependency with a plain range, like `>=0.4.0 <1`, so the app and
   the libraries share one copy. A release of `config` does not change it,
   so apps can keep their version. Raise the lowest version by hand when
   they need something new from `config`, and say so in
   `docs/upgrading.md`.

3. Merge the PR when CI passes. The Publish workflow runs when a
   `packages/@devmoods/*/package.json` changes on `main`. It publishes the
   new versions to npm, each after the packages it uses, and creates a tag
   (`@devmoods/config@1.2.3`) and a GitHub release for each.

When you release `express-extras`, push a commit to the bump PR that renames
"After <last version>" in `docs/upgrading.md` to the new version.

Merge one bump PR before you run Release for other packages. Two open bump
PRs can bump the same package.

If Publish fails, merge a fix if the code needs one, and run Publish by hand
on `main`. It does not publish a version twice.

## Add a package

Every package in `packages/@devmoods` that is not private is released. Give
a new package:

- the name `@devmoods/` and the folder name,
- `"files": ["dist"]`,
- `repository` with this repo's URL and the package folder as `directory`,
  like the other packages.

Publish checks the packed files against the `files` input in `publish.yml`.
The list is the same for all packages. If the new package packs other files,
update the list (`pnpm pack` shows what it packs).

Publish it once by hand, tag it, and set up trusted publishing on npmjs.com.
See "Publish a new package the first time" in the README of devmoods/actions.

## Change code that has a model

`specs/` has models of `postgres.transaction()`, the job backends, the
Pub/Sub sessions and the app resources. When you change that code, change the
model the same way, and run its `check.sh`. See [Verification](docs/verification.md).
