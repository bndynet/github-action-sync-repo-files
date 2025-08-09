# Sync repo files

A GitHub Action that copies files or directories from one or more source repositories into the **current** (target) repository, then commits and pushes when anything changed.

Mappings live in your workflow YAML—no separate config file required.

**Action repository:** [`bndynet/github-action-sync-repo-files`](https://github.com/bndynet/github-action-sync-repo-files)  
**Runtime:** Node.js 24 (`runs.using: node24`)

## Use cases

- Aggregate documentation from multiple repos into a docs hub repository
- Mirror shared paths (for example `docs/api`) from several services into one tree
- Keep generated or upstream files in sync on a schedule or on demand

## Quick start

Add a workflow in the **target** repository (the repo that receives synced files).

A full copy-paste template is in [`examples/target-repo-workflow.yml`](examples/target-repo-workflow.yml).

```yaml
name: Sync repo files

on:
  workflow_dispatch:
  schedule:
    - cron: "15 1 * * *"

permissions:
  contents: write

jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout target repository
        uses: actions/checkout@v4
        with:
          token: ${{ secrets.SYNC_REPO_FILES_TOKEN || github.token }}
          fetch-depth: 0

      - name: Sync files from source repositories
        uses: bndynet/github-action-sync-repo-files@v1
        with:
          token: ${{ secrets.SYNC_REPO_FILES_TOKEN || github.token }}
          mappings: |
            source-owner/source-repo-a@main:docs => docs/source-repo-a clean
            source-owner/source-repo-a@main:README.md => docs/source-repo-a/README.md optional
            source-owner/source-repo-b@main:docs/api => docs/shared-api merge
```

Grant `contents: write` on the target repo. Use a token with read access to private source repos when needed (see [Token permissions](#token-permissions)).

## Mapping syntax

Provide one rule per line in the `mappings` input:

```text
owner/repo[@ref]:source-path => target-path [clean|merge] [optional] [ :: pattern => replacement ]...
```

| Part | Description |
|------|-------------|
| `owner/repo` | Source repository (`owner/name`). |
| `@ref` | Branch or tag to clone. Omitted means `main`. |
| `source-path` | File or directory path inside the source repo (relative, POSIX-style). |
| `target-path` | Destination path inside the target repo (relative). |
| `clean` | Remove the target path before copying. **Default** when no mode flag is set. |
| `merge` | Do not remove the target path first; overwrite matching files only. |
| `optional` | Skip the rule if the source path is missing (workflow does not fail). |
| ` :: pattern => replacement` | Optional link rewrite applied to copied markdown files (see [Rewriting links](#rewriting-links-in-markdown)). |

Lines starting with `#` and blank lines are ignored.

### Rewriting links in markdown

When you move a file or directory to a different path, relative links inside it can break. Append one or more rewrite rules to a mapping using the ` :: ` separator (spaces around `::` are required). Each rule is `pattern => replacement`, where `pattern` is a JavaScript regular expression applied globally and `replacement` is the substitution string.

Rewrites apply **only to markdown files** (`.md`, `.markdown`); all other files are copied byte-for-byte. The `clean`/`merge`/`optional` flags always come before the first ` :: `.

```yaml
mappings: |
  # docs/ moves under docs/icharts/, so links written as docs/... become local
  bndynet/icharts@main:README.md => docs/icharts/index.md clean :: docs/ => ./
```

Multiple rules chain with additional ` :: ` sections:

```yaml
mappings: |
  bndynet/icharts@main:docs => docs/icharts clean :: \]\(docs/ => ](./ :: \]\(images/ => ](../assets/
```

Notes:

- The pattern is a plain regular expression, so it matches anywhere in the file, including prose and code blocks. Use a more specific pattern such as `\]\(docs/` (matching the `](` of a markdown link) instead of `docs/` to avoid touching unrelated text.
- `$` in the replacement follows `String.prototype.replace` semantics (`$1`, `$&`, etc.). Escape a literal dollar sign as `$$`.

### Examples

Single repo, replace a directory:

```yaml
mappings: |
  acme/lib@main:docs => docs/lib clean
```

Copy one file:

```yaml
mappings: |
  acme/lib@v2.0.0:CHANGELOG.md => docs/lib/CHANGELOG.md
```

Multiple repos into the same directory—use `clean` on the first rule and `merge` on the rest:

```yaml
mappings: |
  acme/service-a@main:docs/api => docs/shared-api clean
  acme/service-b@main:docs/api => docs/shared-api merge
  acme/service-c@main:reference => docs/shared-api merge optional
```

Boolean flags also accept `clean=true`, `clean=false`, `optional=true`, and `optional=false`.

## Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `mappings` | Yes | — | Multiline mapping rules (see above). |
| `token` | No | — | Token for cloning sources and pushing to the target. Uses the workflow token when omitted. |
| `commit-message` | No | `chore: sync repo files` | Commit message when changes are committed. |
| `git-user-name` | No | `github-actions[bot]` | Git author name for sync commits. |
| `git-user-email` | No | `41898282+github-actions[bot]@users.noreply.github.com` | Git author email for sync commits. |
| `server-url` | No | `GITHUB_SERVER_URL` or `https://github.com` | GitHub host for clones (GitHub Enterprise supported). |
| `dry-run` | No | `false` | Stage changes and log status without committing or pushing. |

## Outputs

| Output | Description |
|--------|-------------|
| `changed` | `true` if synced files were staged and differ from HEAD; otherwise `false`. |

Example:

```yaml
- uses: bndynet/github-action-sync-repo-files@v1
  id: sync
  with:
    mappings: |
      acme/upstream@main:pkg => vendor/upstream clean

- name: Notify on changes
  if: steps.sync.outputs.changed == 'true'
  run: echo "Sync produced changes"
```

## How it works

1. Checkout the target repository (your workflow must run `actions/checkout` first).
2. Group mappings by `owner/repo@ref` and shallow-clone each source (full clone fallback if needed).
3. Copy each mapped path into the workspace; honor `clean`, `merge`, and `optional`.
4. `git add -A`, then commit and push if there are staged changes (unless `dry-run` is `true`).

Source clones are temporary and never committed. The action refuses to `clean` the repository root.

## Token permissions

For private sources or pushing to the target, use a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) stored as `SYNC_REPO_FILES_TOKEN` (or any secret name you prefer):

| Repository | Permission |
|------------|------------|
| Each source repo | **Contents: Read** |
| Target repo | **Contents: Read and write** |

Public sources can often be cloned without a dedicated token; the target repo still needs permission to commit and push.

## Publishing this action

Before others can use `uses: bndynet/github-action-sync-repo-files@v1`:

1. Create the GitHub repository **`bndynet/github-action-sync-repo-files`** (name must match the `uses` slug).
2. Push this repo, including the committed **`dist/index.js`** bundle (GitHub does not build it for you).
3. Tag a release, for example:
   ```bash
   git tag v1
   git push origin v1
   ```
4. Pin consumers to `@v1`.

## Development

Requires **Node.js 24+** (see `.nvmrc`; matches `runs.using: node24` in `action.yml`).

```bash
npm install
npm run build    # compile src/ to dist/
npm run check    # typecheck without emitting
```

GitHub Actions runs `dist/index.js` on the Node 24 runtime. After editing `src/index.ts`, rebuild and commit `dist/index.js`.

## License

[MIT](LICENSE)
