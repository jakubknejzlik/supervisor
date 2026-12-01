# Sanitized source export and boundary checks

The exporter extends the clean-build proof. It reads an exact Git commit's blobs,
not the index or working tree. `scripts/export-boundary.json` is the reviewed,
exhaustive source-to-destination manifest: sanitized workspace files are included
byte for byte; the generic workflow templates also become
`.github/workflows/ci.yml` and `.github/workflows/boundary.yml`. Legacy runtime, collector, private records,
reports, decisions, owner instructions and private design/runbooks are excluded.
New files require a reviewed manifest change. Only regular text blobs are allowed;
symlinks, submodules, binary artifacts and unknown paths fail the boundary check.
No transformations depend on local state, timestamps, credentials or machine paths.

## Export an exact reviewed revision

Install Bun 1.4.3, Node 22+ and gitleaks **8.30.1**. Use a scratch directory outside
this checkout. Replace the quoted example values with operator-selected absolute paths
and the exact full source commit SHA. Never point a package cache at scratch;
the existing `BUN_INSTALL_CACHE_DIR`, when supplied, passes through unchanged.

```sh
SOURCE_SHA='exact-40-character-reviewed-commit'
SCRATCH='/absolute/scratch/directory'
POLICY='/absolute/protected/policy-outside-the-repository.json'
bun scripts/clean-export.ts --commit "$SOURCE_SHA" --output "$SCRATCH" --policy "$POLICY"
```

The command creates `clean-export-*/repository`, `export.bundle`, `clone`,
`boundary.json` and `verification.json`. It initializes a separate repository with
one parentless commit, exactly `refs/heads/main`, no tags/remotes and fixed reserved
commit identity/date. Each destination blob and executable mode is checked against
the exact source object. The report records every mapping/blob, source SHA, tree,
root commit, file count, ref manifest and scan counts. Repeating the same input
produces the same tree and root commit. No source Git objects or refs are copied.
The bundle clone has its remote removed before commands run in an isolated HOME,
with no inherited credentials, env files or source Git configuration. Frozen
install, empty/sample dev smoke, test, strict typecheck, build, bundle check and
local browser E2E each record their command, output and exit code.

`--skip-proof` omits the build commands only; scanning and bundle clone validation
still run. `bun run clean:proof` selects explicit `--generic` mode for credential-free
CI: it proves structure/secrets/build behavior but **cannot certify the private
identity boundary**. Export defaults to requiring the protected policy. Do not
mistake a generic precheck or an unexecuted owner command for publication approval.

## Existing private repository: paired evidence for the same SHA

Preparation stays in the existing private source repository. The reviewed clean
export is published directly to its final repository (below); there is no
intermediate staging repository. Hosted integration CI checks out
`github.event.pull_request.head.sha` (or `github.sha` on push) and passes that exact
SHA to `clean:proof`. On PRs it uses `--skip-proof` for export, generic boundary
scan and bundle clone validation; the parallel unit and E2E jobs cover execution.
The E2E job uses the official Playwright Noble image, pinned to the `@playwright/test` version, with browsers and system dependencies preinstalled.
On main pushes and releases the clean export runs the full proof. Its log records
`Source <sha>`, `Tree <tree-hash>`,
`Root <root-commit>`, `Files <count>` and `Boundary GENERIC ONLY @ <sha>`.
It is a generic precheck only. Never provide a repository secret, protected input
or private policy to CI executing candidate code; do not use `pull_request_target`
for this purpose. The export-only trusted workflow template is inert in this
repository and is not the local protected evidence.

A trusted operator runs the complete check locally from the reviewed exact
revision, with the protected policy outside the repository:

```sh
SOURCE_SHA='exact-40-character-reviewed-commit'
POLICY='/absolute/protected/policy-outside-the-repository.json'
SCRATCH='/absolute/scratch/directory'
bun scripts/clean-export.ts --commit "$SOURCE_SHA" --policy "$POLICY" --output "$SCRATCH"
```

The local log must record `Source <sha>` (source commit), `Tree <tree-hash>`,
`Root <root-commit>`, `Files <count>` and `Boundary complete @ <sha>`.
`verification.json` retains the corresponding `sourceCommit`, `tree`, `rootCommit`,
`fileCount` and `scan.complete: true`, without policy values.

Publication requires **both** a successful hosted generic CI run and a successful
trusted local protected run on the **same source SHA**, with the **same exported
tree hash**. Record the hosted run URL and the local verification artifact; compare
`Source` and `Tree` before publication. Neither evidence substitutes for the other.
A later source change requires both evidences again. Real protected scans remain
operator-run; regression tests use synthetic policies only.

## Exact private policy

The release custodian prepares a JSON policy from the private identity audit and
its cited source files. Keep the policy outside Git and the exported tree. It must
cover every known private name (including substring/inflection roots), internal
domain, real email, account/zone/app/policy/AUD/plugin ID, Slack ID and private URL.
Use `{ "version": 1, "literals": { "A": [...], "D": [...], "C": [...],
"S": [...], "P": [...], "E": [...] } }`, with six nonempty arrays of exact
nonsecret literals. Matching is case insensitive and includes substrings. The
policy itself is scanned for secrets. Missing, malformed or empty-category policy
fails closed; policy values never appear in reports. Coverage/completeness against
the private audit is a custodian review responsibility, not inferred from counts.
No real policy or private source links are shipped in this package.

```sh
node scripts/scan-public-history.mjs --all-refs --policy "$POLICY" --scratch "$SCRATCH" --report "$SCRATCH/boundary.json"
```

The scanner rejects dirty or untracked release content, and empty, shallow, partial, grafted, replaced or alternate-object
repositories. With `--all-refs` it enumerates all refs, commits and reachable objects (including
detached HEAD), visits every historical tree path/mode, inspects every blob once,
and checks commit/annotated-tag metadata and ref names. Removed content and
other-branch/tag-only objects remain in scope. Generic checks reject non-example
emails, Slack IDs and account-ID shapes, with only specific reserved sample-ID
and product-label exceptions. The exact private policy closes the name/domain/ID
boundary without embedding private values in source. Output contains only object
identity, line and category. Ref identities contain
the zero-based index in ref-name sort order, object SHA (`oid`) and SHA-256 of the
full ref name (`nameDigest`); findings reference that same identity. Reports never
include ref/tag names, paths, messages or content excerpts, including on rejection.
Gitleaks uses pinned defaults plus one synthetic regression
rule; no baseline, ignore file, inline suppression or environment config override
is accepted. Without `--all-refs`, only HEAD and its reachable history are scanned,
including by gitleaks; the report uses a digested HEAD identity. With `--all-refs`,
gitleaks scans all-ref full history. Both modes scan a materialization of current tracked
content. Ignored dependencies, build output and local config are not distributed
inputs. A scanner error/nonzero exit always fails.

The synthetic value in `scripts/test/fixtures/synthetic-secret.txt` is allowed only
by the conjunction of that exact fixture path and exact synthetic pattern. Tests
copy it to an approved product path and prove nonzero gitleaks exits after deletion
from HEAD, on another branch, and from a tag-only commit. Additional tests plant
synthetic denylist markers in historical content, another branch, an annotated tag,
commit metadata and a ref name. No real secret is used.

## Public CI and local protected audit

The exported checks workflow runs on pushes to `main` and on PRs, avoiding duplicate
push runs for PR branches. Tags use the release workflow, which retains the full
clean-export proof. PR clean exports use `--skip-proof`: export, generic boundary
scan and bundle clone validation only, with no browser setup in that job. Main
pushes retain the full clean-export proof. It quietly
initializes/fetches/checks out the exact candidate, suppressing both
Git output streams (including failure diagnostics) before scanning. It fetches only
the candidate commit and its full, non-shallow history, without fetching other
branch or tag refs. The generic precheck scans only HEAD and its reachable history;
other branches are checked by their own CI. Frozen root
install/test/typecheck/build/bundle checks, dev smoke, E2E and the fixture failures
run without the private policy in **Export checks**. Generic
findings fail CI; a green generic precheck does not certify the protected boundary.

The protected policy normally stays local, outside Git. **Export boundary** follows
Export checks using the trusted default-branch workflow. With `BOUNDARY_POLICY`
unset or empty, it emits a log notice and step summary: **Protected scan NOT RUN
(local audit)**. It creates neither a `public-boundary` commit status nor a protected
evidence artifact. A green workflow in this state means only that the notice was
recorded; no protected scan passed. Do not require `public-boundary` in branch
protection when using local-only audits; require the generic `precheck` instead.

Run both protected commands locally from the reviewed checkout against the **exact
candidate commit or release tag**, with that tag present for release audits:

```sh
SOURCE_REF='exact-reviewed-commit-or-release-tag'
POLICY='/absolute/protected/policy-outside-the-repository.json'
SCRATCH='/absolute/scratch/directory'
git checkout --detach "$SOURCE_REF"
SOURCE_SHA=$(git rev-parse --verify 'HEAD^{commit}')
node scripts/scan-public-history.mjs --all-refs --policy "$POLICY" --scratch "$SCRATCH" --report "$SCRATCH/protected-history.json"
bun scripts/clean-export.ts --commit "$SOURCE_SHA" --policy "$POLICY" --output "$SCRATCH"
```

Require both local protected results and generic CI for the same candidate before
publication. Retain the source SHA, exported tree and redacted ref evidence; a
changed candidate or tag requires a fresh audit. Never upload the policy or its contents.

If protected CI is explicitly configured, protect the `boundary-review` environment
and default branch before storing `BOUNDARY_POLICY`. Only reviewed default-branch
tools scan candidate data; candidate code and triggering artifacts are never executed
with the policy. A nonempty policy runs the protected all-ref scan, posts pending
then success/failure on the exact candidate SHA, and uploads only the redacted scan
report. Malformed/unreadable policies and real findings fail closed. Only a completed,
successful scan can set `public-boundary` to success; generic checks cannot satisfy it.
Review workflow and manifest changes on the trusted branch before using them.

## Owner commands: publish the clean export

These commands are documentation only. Repository creation, credential setup and
the push are owner steps, not performed by the exporter. Publish only a bundle
whose source SHA and tree hash have both evidences above. The destination is the
final publication repository; there is no separate staging repository. Create it
empty, with no initial README, license or ignore file. Its initial private
visibility is only a state of that same repository until the licence decision and
the post-push scans below are complete.
Use only the bundle, never the source checkout, a mirror push or source tags/history.

```sh
NEW_OWNER='owner'
NEW_REPO='repository-name'
BUNDLE='/absolute/path/to/reviewed/export.bundle'
TARGET_PATH='/absolute/new-empty-local-directory'
gh repo create "$NEW_OWNER/$NEW_REPO" --private
git clone --single-branch --branch main "$BUNDLE" "$TARGET_PATH"
cd "$TARGET_PATH"
git remote remove origin
git remote add origin "https://github.com/$NEW_OWNER/$NEW_REPO.git"
git push --set-upstream origin main
```

After the push, configure the required checks as above, fetch all remote refs and
rerun the generic and local protected scans on the pushed `main`. Only then may
the owner change visibility of this same repository to public:

```sh
gh repo edit "$NEW_OWNER/$NEW_REPO" --visibility public --accept-visibility-change-consequences
```

Do not deploy as part of publication. The exported tree carries the root `LICENSE`
from the source; no other license file is generated.

## Provenance and licence

The generic dashboard/Worker and protocol behavior were adapted from an existing
private implementation by its maintainers. The workspace layout uses an external
project as a structural reference; its source, lockfile and history are not copied.
The export retains only reviewed sanitized source and creates fresh Git history.
Dependency names/versions are recorded in the root manifest/lockfile. Dependencies
keep their own licences; review required third-party notices before distribution.

**Repository name and owner** are chosen by the owner and are not recorded in
this package; publication goes directly to that repository as described above.

**Project licence: Apache-2.0.** The root `LICENSE` file holds the unmodified
Apache License 2.0 text, every workspace `package.json` declares
`"license": "Apache-2.0"`, and `LICENSE` is part of the export boundary. No
`NOTICE` file is shipped. The licence choice alone does not confirm source
ownership or approve publication; both remain owner decisions.

**OPEN: independent-account validation.** Login, Managed OAuth, MCP writes and
observed live updates in a separate authorized account belong to the next slice;
no offline test or clean export establishes that evidence.

## Versioned publication refs

The initial clean export still contains only `refs/heads/main`. For each subsequent
release, publication may additionally push exactly one `refs/tags/v*` tag pointing
at the exact audited main commit for that release. The tag must equal the root
package version prefixed by `v`; see [releases.md](releases.md). Never copy tags from
private source history. The complete public notes must be committed in
`docs/release-notes.md` in that exact tagged tree (a nonempty regular text blob).
The release workflow publishes precisely those bytes with `--notes-file`, never
autogenerated notes. Ref names, annotated tag messages, tagger names/emails and
notes text must pass the same generic and protected checks as commit metadata
and source. The scanner already inspects lightweight tag targets, annotated tag
objects and all reachable tree blobs; no boundary rule is relaxed for releases.

Before pushing the tag, run both commands **locally with the exact tag present**
from the clean audited checkout, with the protected policy outside the repository:

```sh
node scripts/scan-public-history.mjs --all-refs --generic --scratch "$SCRATCH" --report "$SCRATCH/tag-generic.json"
node scripts/scan-public-history.mjs --all-refs --policy "$POLICY" --scratch "$SCRATCH" --report "$SCRATCH/tag-protected.json"
```

Verify the exact tag ref/object and peeled main commit against the ref manifest
in both reports. Both scans must pass before that tag is pushed; a commit-only
scan from before tag creation is insufficient. Any tag identity, annotation,
target or notes change requires new evidence. The release workflow also fetches
all tags and runs the generic all-refs scan before creating either stable or
prerelease Releases, failing closed on findings. That generic scan does not
certify the protected boundary or authorize publication.
