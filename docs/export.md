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

## Add a file in two reviewed PRs

The trusted scan always reads the manifest from trusted `main`, never from the
candidate. Approve a new export path before adding its content:

1. In PR 1, add only the manifest entry, for example
   `{ "from": "docs/new-guide.md", "to": "docs/new-guide.md", "pending": true }`.
   Neither source nor destination may exist in that commit. Pending entries use
   the same path safety rules as normal entries; `pending` accepts only `true`,
   and entry keys other than `from`, `to` and `pending` are rejected. The exporter
   skips the absent entry, allowing `clean-proof` and the trusted scan to pass.
   Have the maintainer review and merge this PR into `main` to approve the path.
2. Base PR 2 on that approved `main`, add the file and remove `pending` from the
   entry. Both checks can now pass because the trusted manifest includes the path.

Adding a file and its manifest entry together before approval fails the trusted
scan with `path-or-mode`, including when the candidate marks it pending or changes
its own scanner. Keeping `pending` when either the source or export destination
exists in the commit fails clean export with
`Pending boundary path already present; drop pending`. Remove the flag when
activating an approved entry.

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

## Public CI and protected audit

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

**Export boundary** follows every completed **Export checks** run, including PRs
from task branches, using `workflow_run` on the default branch. The
`trusted-boundary` job runs in `boundary-review`. It posts `public-boundary` =
`pending`, then `success` or `failure`, on `github.event.workflow_run.head_sha`
(the triggering candidate head, never a later branch tip or PR merge ref).
Manual dispatch accepts an exact candidate SHA and must run from the default branch.
The status links to the trusted run. Runs triggered by pull requests from forks
never use the protected policy: the job runs only when the triggering head
repository is this repository, so public fork contributions cannot use findings
or the status as an oracle for policy contents. Fork PR heads get no
`public-boundary` status and therefore cannot satisfy it once it is required.

Only reviewed default-branch tools (`github.workflow_sha`) run with the policy.
Candidate files are data: candidate code, dependencies, workflows and triggering
artifacts are never executed with it. Both checkouts quietly fetch only the exact
commit and its complete history, without other branch/tag refs. The protected scan
uses HEAD and its reachable history, just like the generic precheck. A finding on
an unrelated open branch cannot fail a clean candidate; a finding in the
candidate's own history fails even after removal from HEAD. Full `--all-refs`
audits remain available locally for publication and release tags.

The existing environment secret `BOUNDARY_POLICY_GZ` contains gzip-compressed JSON
encoded as canonical base64 (including padding, without line wrapping). The trusted
workflow strictly decodes base64, decompresses gzip into a private temporary file,
and uses the scanner's six-category policy validation and secrets scan. Missing or
empty input, invalid base64/gzip, an invalid policy, scanner errors and findings
fail the job and set `public-boundary` to failure. A scan that is skipped or does
not complete cannot produce success. Cleanup always removes the temporary policy;
only the redacted `complete-boundary-evidence` report is uploaded. Never read,
print, upload or commit the policy or its contents.

### Owner steps: activate protected PR checks

1. Before implementation, a maintainer verifies from environment metadata that
   `boundary-review` permits only `main` and that the existing `BOUNDARY_POLICY_GZ`
   secret is present (the prerequisite recorded in issue #75). Keep the policy
   outside Git and chat. Do not read, replace or print the existing secret.
2. Before merge, run `bun run test` and the README checks. Regression tests execute
   the workflow's decode/decompress/scan and status scripts using synthetic policy
   fixtures only, including corrupt base64/gzip, invalid policy, foreign-branch
   findings and findings in candidate history. Review workflow/tool/manifest changes
   on the trusted branch. In the PR description, explicitly mark live status,
   stored-policy validation and merge/ruleset verification as **post-merge only**:
   `workflow_run` uses the workflow on the default branch, so this PR cannot test
   its changed trusted workflow live before merge.
3. After the trusted workflow reaches `main`, a maintainer opens a throwaway test
   PR from a task branch. Let **Export checks** and **Export boundary** finish with
   the existing policy in `boundary-review`. Report only the policy validation
   outcome, then confirm `public-boundary` was posted pending → success on the
   **exact PR head SHA**. Retain the PR URL, trusted run URL and SHA. A missing or
   invalid policy blocks activation; investigate privately without exposing it.
4. Only after that verification, with repository-owner authorization, enable
   `public-boundary` in Work Relay's required CI contexts and enforce required
   checks and a force-push restriction on `main`. The required gates are every job
   of `ci.yml`: **`scan`, `unit`, `e2e`, `clean-proof`, `precheck`**, plus the
   **protected audit** in **`Export boundary` / `trusted-boundary`**, exposed as
   **`public-boundary`** on the PR head. Select `public-boundary` as the required
   PR status for that audit; the `workflow_run` job's own `trusted-boundary` check
   belongs to the trusted default-branch run. Generic `precheck` alone is
   insufficient. Secret and ruleset configuration are owner steps.
5. Verify a low-risk Work Relay PR in `merge` mode after activation. On its exact
   head, prove a missing or failed `public-boundary` prevents merging. After all
   required checks and review succeed, verify `main` advances by fast-forward to
   **exactly that checked head**. Record the PR URL, CI/trusted run URLs, checked
   head SHA and resulting `main` SHA. Only this live evidence establishes that
   automatic merging is gated correctly; local tests do not establish it.

Local protected publication/release audits still run from a reviewed checkout
against the exact candidate commit or release tag, with that tag present:

```sh
SOURCE_REF='exact-reviewed-commit-or-release-tag'
POLICY='/absolute/protected/policy-outside-the-repository.json'
SCRATCH='/absolute/scratch/directory'
git checkout --detach "$SOURCE_REF"
SOURCE_SHA=$(git rev-parse --verify 'HEAD^{commit}')
node scripts/scan-public-history.mjs --all-refs --policy "$POLICY" --baseline scripts/boundary-baseline.json --scratch "$SCRATCH" --report "$SCRATCH/protected-history.json"
bun scripts/clean-export.ts --commit "$SOURCE_SHA" --policy "$POLICY" --output "$SCRATCH"
```

Retain source SHA, exported tree and redacted ref evidence for publication;
a changed candidate or tag requires a fresh audit. A successful candidate-scoped
CI status does not replace the all-ref release audit or full clean-export proof.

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

### Before pushing the tag

Use a fresh full clone of the public repository, with local refs containing exactly
origin's heads and tags plus the one new local tag: no `refs/remotes/*`, stash or
other refs. Fetch all public heads into `refs/heads/*` and tags into `refs/tags/*`
in this disposable checkout, without creating remote-tracking refs. Set `TAG`,
`SCRATCH` and `POLICY` (the protected policy must stay outside the repository).
Do not change refs or tag contents between these checks, scans and push.

1. **Mandatory tag target check, before the scans.** The peeled tag commit,
   fresh remote main and local HEAD must be identical. Stop if this command fails:

   ```sh
   TAG_COMMIT=$(git rev-parse "refs/tags/$TAG^{commit}")
   REMOTE_MAIN=$(git ls-remote origin refs/heads/main | cut -f1)
   test "$TAG_COMMIT" = "$REMOTE_MAIN" && test "$TAG_COMMIT" = "$(git rev-parse HEAD)"
   ```

   This applies to stable and prerelease tags alike; tag format is validated by
   `scripts/release-metadata.ts`.

2. Run both scans **locally with the exact tag present** from that checkout:

   ```sh
   node scripts/scan-public-history.mjs --all-refs --generic --scratch "$SCRATCH" --report "$SCRATCH/tag-generic.json"
   node scripts/scan-public-history.mjs --all-refs --policy "$POLICY" --baseline scripts/boundary-baseline.json --scratch "$SCRATCH" --report "$SCRATCH/tag-protected.json"
   ```

3. **Mandatory ref inventory comparison, after both scans and before push.**
   Compare both reports with a fresh origin heads/tags inventory plus the new
   local tag object (unpeeled). This rejects a tag already present on origin,
   missing or extra refs, duplicate report entries and changed object IDs.
   Run this complete snippet; it prints counts only and fails closed on errors:

   ```sh
   TAG="$TAG" SCRATCH="$SCRATCH" node --input-type=module <<'NODE'
   import { execFileSync } from "node:child_process";
   import { createHash } from "node:crypto";
   import { readFileSync } from "node:fs";
   import { join } from "node:path";

   try {
     const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
     const tagRef = `refs/tags/${process.env.TAG}`;
     const rows = git("ls-remote", "--heads", "--tags", "origin")
       .split("\n").filter(Boolean).map(row => row.split(/\s+/))
       .filter(([, name]) => !name.endsWith("^{}"));
     const conflicts = rows.filter(([, name]) => name === tagRef).length;
     const heads = rows.filter(([, name]) => name.startsWith("refs/heads/")).length;
     const tags = rows.length - heads;
     rows.push([git("rev-parse", tagRef), tagRef]);
     const digest = name => createHash("sha256").update(name).digest("hex");
     const expected = new Map(rows.map(([oid, name]) => [digest(name), oid]));
     console.log(`expected ${rows.length}, heads ${heads}, tags ${tags + 1}`);
     if (conflicts || expected.size !== rows.length) {
       console.log(`remote tag conflicts ${conflicts}, inventory duplicates ${rows.length - expected.size}`);
       process.exit(1);
     }
     let failed = false;
     for (const file of ["tag-generic.json", "tag-protected.json"]) {
       const { refs } = JSON.parse(readFileSync(join(process.env.SCRATCH, file), "utf8"));
       if (!Array.isArray(refs)) throw new Error();
       const seen = new Set();
       let extra = 0, mismatch = 0;
       for (const ref of refs) {
         const key = ref?.nameDigest;
         if (!expected.has(key) || seen.has(key)) { extra++; continue; }
         seen.add(key);
         if (expected.get(key) !== ref.oid) mismatch++;
       }
       const missing = expected.size - seen.size;
       const match = !missing && !extra && !mismatch && refs.length === expected.size;
       console.log(`${file}: count ${refs.length}, ${match ? "match" : `missing ${missing}, extra ${extra}, mismatch ${mismatch}`}`);
       if (!match) failed = true;
     }
     process.exitCode = failed ? 1 : 0;
   } catch {
     console.log("inventory errors 1");
     process.exitCode = 1;
   }
   NODE
   ```

Push the tag only if the target check, both scans and the inventory comparison
all pass. The inventory verifies the exact tag ref/object in both reports; a
commit-only scan from before tag creation is insufficient. Any tag identity,
annotation, target or notes change requires new evidence. The release workflow also
fetches all tags and runs the generic all-refs scan before creating either stable or
prerelease Releases, failing closed on findings. That generic scan does not
certify the protected boundary or authorize publication.

### Protected boundary baseline

The protected job loads `scripts/boundary-baseline.json` from its reviewed default-branch
checkout, never from the candidate. It scans exactly `HEAD` at the requested candidate
SHA and every object reachable from it. It does not fetch or audit unrelated branch or
tag refs. `--expected-candidate` asserts this singleton ref set; `scannedRefs` records
`HEAD` and its exact SHA. Other scan modes retain ref digests to avoid publishing
untrusted names.

The baseline pins only object, line and category at `trustedCommit`. Its policy hash
covers the decoded JSON bytes, including whitespace. `UNSET` or a different hash
fails the protected audit and prints the actual SHA-256 for a reviewed follow-up
commit. No protected values are printed. Without an applicable ancestor baseline,
the scanner performs the full scan without exceptions.

An all-ref protected scan may use the reviewed baseline with the pinned policy.
Coverage remains every public branch, every old and new tag, all reachable objects,
commit and tag metadata, ref names, and Gitleaks over all refs. Exceptions apply only
to pinned `(object, line, category)` findings in objects reachable from `trustedCommit`,
and inherited lines proven by the per-commit walk from `trustedCommit`. That walk
checks every commit outside trusted history on every ref. Nothing inherits across
merges or roots; a branch forked from older trusted history, rather than at
`trustedCommit`, inherits nothing. Any untrusted blob finding not adjudicated by
the walk fails closed. Ref names, annotations and tagger identities of every old
and new tag, and commit metadata after `trustedCommit` receive no exceptions.

For later commits, approval follows unchanged lines at the same path through each
single-parent diff. Copies, renamed paths, changed lines, deleted and reintroduced
content, and merges receive no inherited approval. Every intermediate commit is
checked. Metadata, paths, modes and Gitleaks retain their full checks. Report counts
mean pinned object findings, inherited finding occurrences in changed paths, and
rejected new findings. Pinned counts include the original tree and history objects;
inherited counts can include the same approved line across multiple later commits.

After a successful audit the protected job creates three disposable local commits
using the real policy: a copied file, a changed approved line, and a reintroduced
history-only blob. Each must fail with a protected category, not merely an invalid
path. Only case names, results and category counts are printed. Missing probe inputs
fail closed. These commits never leave the runner.
