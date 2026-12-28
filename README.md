# git-unas

A lightweight web admin UI for Ubiquiti UNAS devices. Provides a browser interface served directly on the device to perform **git clone**, **tar archiving**, **file encryption**, **scheduled backups**, and **automated GitHub repository archival** — all from a UniFi-styled dark-theme UI.

Served on `127.0.0.1:7892` and exposed via nginx at `https://<device>/git-unas/`.

---

## Features

| Feature | Description |
|---|---|
| **Git Clone** | Clone any repository to a path on the NAS. Optional branch selection. |
| **Tar Archive** | Create compressed (gzip) or uncompressed archives; extract existing archives. |
| **Encryption** | AES-256-GCM file encryption with PBKDF2 key derivation. `.unas` format. |
| **Scheduled Backup** | Cron-driven tar + rotate: configurable 24h time, day-of-week selection, keep-N rolling retention. |
| **GitHub Archive** | Mirror GitHub repos and orgs via `git clone --mirror`. Several orgs, each with its own token if needed. Hourly / daily / weekly / monthly schedule per entry. 1–180 day retention with per-entry override. Optional AES-256-GCM encryption. Symlink-based incremental runs — only re-clones repos with new commits. |
| **GitHub Restore** | Push a snapshot back to GitHub: the original owner or a pre-configured target org (for example deftai → deft-internal). Repo name can change. Private by default. Branches and tags only — not issues, pull requests, releases, or settings. |

---

## Install

### One-line (recommended)

SSH to your UNAS device as root and run:

```sh
curl -fsSL https://raw.githubusercontent.com/deftai/git-unas/main/gh-pages/install.sh | sh
```

The installer:
1. Downloads and installs the latest `.deb`
2. Injects a proxy block into the UniFi OS nginx config
3. Enables the `git-unas` systemd service
4. Writes a `/data/git-unas/` recovery layer that auto-reinstalls after firmware wipes

The admin UI is then available at `https://<device-ip>/git-unas/`.

### Manual `.deb`

```sh
VER=1.3.18
curl -fsSL -O https://github.com/deftai/git-unas/releases/download/v${VER}/git-unas_${VER}_arm64.deb
dpkg -i git-unas_${VER}_arm64.deb
```

### Upgrade

From 1.4.3 on, click **Check for updates** in the Status card. If GitHub has a newer release, an admin can install it from there. The package is checked against the SHA-256 GitHub publishes for it, and the service restarts, so you log in again. Installer output: `journalctl -u git-unas-update`.

Or re-run `dpkg -i` with the new version. The package upgrades in-place; nginx and the service stay live with no downtime window.

### Uninstall

```sh
apt-get remove git-unas          # stops service, strips nginx block
apt-get purge  git-unas          # also removes /etc/git-unas/

# Full purge including firmware-survivability layer:
rm -rf /data/git-unas /etc/cron.d/git-unas-*
```

---

## Architecture

```
Browser
  │  HTTPS
  ▼
UniFi OS nginx  (/git-unas/ → 127.0.0.1:7892)
  │
  ▼
git-unas (Node.js/TypeScript — single ARM64 binary)
  ├── Express HTTP server
  ├── GET  /                    → public/index.html (admin UI)
  ├── GET  /api/status          → version + health
  ├── POST /api/git/clone       → shells out to git(1)
  ├── POST /api/tar/create      → shells out to tar(1)
  ├── POST /api/tar/extract     → shells out to tar(1)
  ├── POST /api/encrypt/encrypt → Node.js crypto (AES-256-GCM)
  ├── POST /api/encrypt/decrypt → Node.js crypto (AES-256-GCM)
  ├── GET  /api/update                → running version vs latest GitHub release
  ├── POST /api/update                → install that release (admin)
  ├── GET  /api/update/status         → install progress
  ├── GET  /api/schedule              → current config + next run + backup list
  ├── POST /api/schedule              → update config + restart cron
  ├── POST /api/schedule/run          → immediate backup trigger
  ├── GET  /api/archive/config        → GitHub archive settings (tokens masked)
  ├── POST /api/archive/config        → save settings + restart archive scheduler
  ├── GET  /api/archive/orgs          → orgs the token can see (/user/orgs + memberships)
  ├── GET  /api/archive/repos?org=    → list repos in org or user repos
  ├── POST /api/archive/repos/query   → same, with an optional per-org token in the body
  ├── GET  /api/archive/status        → entries with next run + last status
  ├── POST /api/archive/entries       → add repo or org entry (optional per-entry token)
  ├── PATCH/DELETE /api/archive/entries/:id
  ├── POST /api/archive/run           → start all enabled entries (returns at once)
  ├── POST /api/archive/run/:id       → start one entry (returns at once)
  ├── GET  /api/archive/activity      → what is running, its progress, entries waiting
  ├── GET  /api/archive/snapshots     → runs and repos, symlinks resolved
  ├── GET/POST /api/archive/restore-targets
  ├── PATCH/DELETE /api/archive/restore-targets/:id
  ├── POST /api/archive/restore/metadata → categories stored with one snapshot
  ├── POST /api/archive/restore/preview → refs that would be pushed; no write
  └── POST /api/archive/restore       → decrypt, extract, push heads and tags, then selected metadata

Persistence
  /etc/git-unas/schedule.json         ← scheduled backup config
  /etc/git-unas/archive-config.json   ← GitHub archive settings
  /etc/git-unas/archive-cache.json    ← pushed_at cache for symlink incremental runs
  /etc/git-unas/archive-runs.json     ← run history log (last 200 runs)
  /etc/default/git-unas               ← PORT, config paths (conffile)

Firmware survivability
  /data/git-unas/install.sh     ← cached installer
  /data/git-unas/boot-restore.sh← @reboot cron — reinstalls after firmware wipe
  /data/git-unas/backup.sh      ← daily config snapshot
  /etc/cron.d/git-unas-*        ← cron entries (survive firmware wipes)
```

### Encryption file format

```
Offset  Size   Field
0       4      Magic: "UNAS"
4       32     Salt (random, PBKDF2 input)
36      12     IV (random, AES-GCM nonce)
48      16     GCM auth tag
64      N      Ciphertext

Key derivation: PBKDF2-SHA256, 100 000 iterations, 32-byte output
Cipher: AES-256-GCM (authenticated — wrong passphrase is detected)
```

---

## Configuration

### Environment overrides

Edit `/etc/default/git-unas.local` (never overwritten by upgrades):

```sh
PORT=7892
SCHEDULE_CONFIG_PATH=/etc/git-unas/schedule.json
ARCHIVE_CONFIG_PATH=/etc/git-unas/archive-config.json
ARCHIVE_CACHE_PATH=/etc/git-unas/archive-cache.json
ARCHIVE_RUNS_PATH=/etc/git-unas/archive-runs.json
```

### Scheduled backup (`/etc/git-unas/schedule.json`)

```json
{
  "enabled": true,
  "hour": 6,
  "minute": 0,
  "days": [],
  "source": "/mnt/data",
  "backupDir": "/mnt/backups",
  "keepCount": 7
}
```

`days` — array of `"mon"–"sun"`; empty array means every day.

### GitHub archive (`/etc/git-unas/archive-config.json`)

```json
{
  "githubToken": "ghp_...",
  "restoreToken": "",
  "baseDir": "/mnt/nas/github-archives",
  "defaultFrequency": "daily",
  "retentionDays": 30,
  "encrypt": false,
  "passphrase": "",
  "restoreTargets": [
    {
      "id": "uuid",
      "owner": "deft-internal",
      "ownerType": "org",
      "token": "",
      "enterprise": "deftai"
    }
  ],
  "entries": [
    {
      "id": "uuid",
      "type": "repo",
      "owner": "myorg",
      "repo": "backend",
      "frequency": null,
      "retentionDays": null,
      "enabled": true
    },
    {
      "id": "uuid",
      "type": "org",
      "owner": "deftai",
      "includeRepos": ["*"],
      "excludeRepos": ["archived-repo"],
      "frequency": "weekly",
      "retentionDays": 90,
      "enabled": true,
      "token": null,
      "enterprise": "deftai"
    }
  ]
}
```

`frequency` — `"hourly"` / `"daily"` / `"weekly"` / `"monthly"` or `null` to inherit the global default.
`retentionDays` — `1`–`180` or `null` to inherit the global default (30).
`enterprise` — optional label used only to group orgs in the UI. It is not sent to GitHub and is not part of archive paths.
`token` on an org or repo entry — optional. Use it when the global token cannot read that org or repo, for example a repo you administer in an org you are not a member of (a fine-grained token whose resource owner is that org).
`restoreTargets` — owners a snapshot may be pushed into besides its original owner. Each target can carry its own write token. `enterprise` here is the same display-only label.

Run folders are `<owner>_YYYY-MM-DD_HH-MM-SS-mmm/` for an org and `<owner>__<repo>_YYYY-MM-DD_HH-MM-SS-mmm/` for a single repo. Files inside are `<owner>__<repo>.tar.gz` (or `.tar.gz.unas`) plus `<owner>__<repo>.meta.tar.gz` (or `.meta.tar.gz.unas`) when metadata backup is on. The cache key is `owner/repo`. Retention deletes only that owner's folders, so two orgs that both have a repo named `api` do not collide and do not prune each other. Metadata is fetched even when the git snapshot is an unchanged symlink, because issues can change without `pushed_at` changing. An entry can turn metadata off, and can turn individual categories off. Both default to on.

All settings are managed via the admin UI. Changes take effect immediately without a service restart. Tokens are stored on the device and are masked (`***`) in every API response.

### Token permissions

A fine-grained personal access token has one resource owner: one user or one organization. GitHub's multi-org fine-grained tokens are an enterprise preview and are not generally available, so git-unas stores a token per org entry and per restore target. A classic token with the `repo` scope can see every org the user belongs to, subject to each org's token policy.

Enterprise org listing (`GET /enterprises/{enterprise}/organizations`) is not called. It needs an enterprise admin scope. The org picker uses `GET /user/orgs` and `GET /user/memberships/orgs`. If memberships returns 403, the `/user/orgs` list is kept. An org that does not appear can be added by typing its login.

| Action | Fine-grained | Classic |
|---|---|---|
| Archive (git mirror) | Resource owner = that org. Repository: **Contents: read**, **Metadata: read**. | `repo` |
| Archive (metadata) | Same owner. Repository **read**: Contents, Metadata, Issues, Pull requests, Discussions, Administration (branch protection, settings, deploy keys), Webhooks, Actions, Environments, Dependabot alerts. Organization **read**: Projects, Members (teams). | `repo` plus **`read:project`** for Projects. Without `read:project` the Projects category is recorded as skipped with GitHub's scope message. Team membership still needs an org-scoped token. |
| List orgs | No extra org-admin scope. `/user/orgs` is enough. | authenticated user |
| Restore git data | Resource owner = the target. **Contents: write**. **Administration: write** to set the default branch or unarchive. **Workflows: read and write** when the snapshot contains `.github/workflows` (this blocked a bswarm restore). | `repo`, plus the `workflow` scope when workflows are present |
| Restore metadata | The write equivalents of the archive metadata permissions: Issues, Pull requests, Administration, Webhooks, Actions (variables), Environments, Projects. Collaborators and teams stay off unless you opt in. | `repo`, plus **`project`** to recreate Projects |
| Create the target repo | **Administration: write** on the target owner, and the user must be allowed to create repositories there. | `repo` |

`admin:org` and enterprise admin are not required and are not requested.

A category the token cannot read is skipped. The git mirror is still saved. The metadata manifest records the skip.

The restore token is separate from the archive token so a read-only archive token never needs write access. Resolution order for a push: one-off token typed at restore time, then the target's token, then the global restore token, then the org entry's token, then the archive token. Before any push, git-unas asks GitHub whether that token can create or push in the target org and stops with the reason if it cannot.

### Organization projects

An org run saves every project the org owns once, in `<org>.org-projects.json` in the run folder (`.json.unas` when encryption is on). Repository metadata in an org run leaves those projects out, so a project linked to many repositories is not saved, or restored, many times. If the token cannot read projects, the file records `status: "skipped"` with GitHub's reason and the entry is marked with an `(org projects)` error.

To restore after a loss: restore the org's repositories first, then use **Restore → Organization projects**. Preview lists each project and which referenced repositories exist in the target owner. Restore recreates each project once under the target owner, links its repositories, and adds items by repository name and issue or pull-request number. An item is only added when the issue at that number has the saved title (or the `[PR #n] title` form a closed pull request becomes), so a restore whose numbers drifted does not attach the wrong issues. Items in repositories of other owners are linked to the originals. Running the restore twice creates duplicate projects.

### Restore

Restore pushes commits, branches (`refs/heads/*`), and tags (`refs/tags/*`), then the metadata categories checked for that snapshot. `refs/pull/*` is not pushed. The push uses explicit refspecs, not `git push --mirror`, because GitHub rejects pull-request refs and `--mirror` would delete refs that exist only on the target.

Metadata is a sibling archive, `<owner>__<repo>.meta.tar.gz` (or `.unas` when encryption is on), next to the git tarball. A snapshot from before 1.4.0 has no metadata file. The Restore tab says so and restores git data only. Each category is best-effort on the way in and on the way out: a 403 or 404 is logged (tokens redacted) and recorded in `manifest.json` instead of failing the repository.

After you pick a snapshot, the Restore tab lists the categories in that manifest. Collaborators and teams are unchecked. The restore order is: create the repository and push git refs, repository settings and topics, labels, milestones, wiki, releases and their assets, issues and pull requests in original number order, branch protection, inactive webhooks, deploy keys, collaborators and teams if you opted in, Projects v2 owned by a user and linked to the repository (project, linked repositories, custom fields, Status options, items pointing at the issues and pull requests just restored, field values, archived and closed state, views, status updates), environments (protection rules, deployment branch policies, variables), then Actions variables.

GitHub cannot restore these faithfully:

- **Authorship and timestamps.** Issue, pull request, and comment bodies are prefixed with `Originally by @user on <date>`. The acting user is whoever owns the restore token.
- **Closed and merged pull requests.** They become closed issues, with the original head and base and a diff stat. An open pull request is recreated only when both branches exist after the git push. Otherwise it becomes an issue too.
- **Issue and pull request numbers.** They line up when the target is empty, including closed placeholders for numbers that were deleted. If more than 500 numbers are missing, placeholders are skipped so a restore cannot create tens of thousands of issues. A target that already has issues keeps GitHub's own numbering.
- **Webhook secrets.** GitHub never returns them. Restored hooks are created inactive until you enter the secret again.
- **Actions and environment secret values.** Only the names are stored, and the restore report lists them. Actions and environment variable values are restored.
- **Environment reviewers.** Team reviewer ids only exist in the original org. If GitHub rejects the reviewers, the environment is created without them and the report names them.
- **Issue attachments.** Downloadable files are kept in the metadata archive. GitHub does not offer a way to reattach them, so the original links stay in the body.
- **Projects v2 view sort and grouping.** Views are recreated with their name, layout, filter, and visible fields. GitHub has no input for sort or group-by, so the restore report lists them per view to set by hand.
- **Projects v2 items across repositories.** A repository restore only adds items from that repository. Organization projects are restored separately, once, after the repositories (see Organization projects below). Status updates are recreated with an `Originally by` line. A snapshot taken before 1.4.2 holds only project ids and restores no projects.
- **Discussions.** Stored with categories, comments, replies, answers, and labels in `discussions.json`, and not recreated. Discussion numbers share the issue sequence, so each one becomes a closed placeholder issue that names it, and later issue numbers still match.
- **Dependabot alerts.** GitHub regenerates them. They are not imported.
- **Branch protection and rulesets.** The saved document is sent back. GitHub often rejects fields that were only in the export, and that category is then marked failed in the restore report.

The preflight check reads `x-oauth-scopes` before the push. A classic token that lacks `workflow` is stopped, with that reason, when the snapshot contains `.github/workflows`. A fine-grained token does not reveal the Workflows permission, so the same snapshot produces a warning and, if GitHub rejects the push, the same explanation.

Pick a snapshot (the latest is selected by default; symlinks are followed to the real tarball). The target dropdown lists the snapshot's owner plus every restore target and org archive entry, grouped by the optional enterprise label. The source owner is the default. The repo name can be changed, so a `deftai` repo can be restored into `deft-internal` under the same or a different name.

- Encrypted `.unas` snapshots are decrypted with the saved archive passphrase, or one entered for that restore.
- A missing target is created as a **private** repository unless you choose public or turn creation off.
- A non-empty target is refused unless **Force / overwrite** is checked. That option is destructive: it replaces branches and tags that exist in both places. It never deletes refs that exist only on the target.
- If the target exists but is archived, restore stops and the UI offers to unarchive it. Unarchive runs only after you confirm.
- Preview lists the refs that would be pushed and does not create, unarchive, or push.
- The temp directory is removed when the restore finishes. The run is recorded in History.

---

## Development

### Prerequisites

- Node.js 18+
- `task` (Taskfile runner)

### Setup

```sh
git clone https://github.com/deftai/git-unas
cd git-unas
npm install
```

### Common tasks

```sh
task dev             # start dev server with hot-reload (ts-node)
task check           # fmt + lint + build + test:coverage (pre-commit gate)
task fmt             # prettier
task lint            # eslint
task build           # tsc → dist/
task test            # jest
task test:coverage   # jest --coverage (≥85% threshold)
task clean           # rm -rf dist/
```

### Building the ARM64 release binary

Requires the TypeScript build to have run first:

```sh
npm run build
npm run build:binary   # → dist/git-unas-arm64 (single self-contained binary)
```

### Building the `.deb`

Requires `dpkg-deb` (install via `brew install dpkg` on macOS):

```sh
npm run build
npm run build:binary
scripts/build-deb.sh --arch arm64 --version 1.1.0
# → dist/git-unas_1.1.0_arm64.deb
```

### Cutting a release

Push a `v*` tag. The GitHub Actions workflow (`release-deb.yml`) builds the ARM64 binary, packages the `.deb`, and publishes it as a release asset automatically.

```sh
git tag v1.1.0
git push origin v1.1.0
```

---

## Tests

207 tests across 15 suites. Restore and multi-org coverage includes symlink resolution, decrypt-then-extract, the heads/tags refspecs (no `--mirror`, no `--prune`), the non-empty-target guard, cross-org restore into a configured target, and two orgs archiving a repo of the same name.

The older suite list:

| Suite | Tests | Coverage |
|---|---|---|
| `archiveService` |  | config, per-org retention, symlink incremental runs, snapshot resolution |
| `archiveRoute` |  | archive endpoints plus restore preview/execute and masked tokens |
| `restoreService` |  | decrypt-then-extract, refspecs, non-empty guard, cross-org target |
| `githubService` |  | visible orgs, create/push permission, private repo create |
| `scheduleService` | 22 | config, backup rotation, cron, next-run date |
| `scheduleRoute` | 12 | GET/POST /api/schedule, validation, immediate run |
| `encryptService` | 11 | round-trip text/binary/empty, magic bytes, wrong passphrase |
| `encryptRoute` | 12 | all fields, wrong passphrase, non-Error rejections |
| `tarRoute` | 10 | create/extract, compress flag, error propagation |
| `tarService` | 12 | -czf/-cf flags, -C split, exit codes, spawn errors |
| `gitRoute` | 7 | validation, success, branch forwarding, error handling |
| `gitService` | 7 | spawn args, --branch, exit codes, spawn errors |

```sh
npm test
```

---

## Compatibility

Tested on Ubiquiti Dream Machine / Dream Router running UniFi OS 4.x (Debian arm64). The binary is a self-contained Node.js 22 executable — no Node.js installation required on the device.

## Changelog

### v1.4.7
- **Clearer Slack messages** — a run counts every repository that is backed up, including unchanged ones, and gives the reason for a problem. It says "failed" only when a repository's code was not backed up, and "finished with problems" when something beside it is missing.
- **Missing permissions are shown** — the entry, the history and Slack list what the token may not read, such as issues or pull requests. This was only in the log. For a full metadata backup, a fine-grained token needs read access to Issues, Pull requests, Actions, Webhooks, Dependabot alerts, Secrets (names only) and Variables.
- **Failed runs are always reported** — a run that stopped early, for example because the repositories could not be listed, now appears in the history and in Slack.
- **Longer waits for GitHub's limits** — a refused GraphQL query waits for the hourly reset. Before, it gave up after about five minutes.

### v1.4.6
- **Far fewer GitHub requests** — comments are read for a whole repository at once, and reviews and commits in batches of pull requests. Before, each issue took 2 requests and each pull request 4, which for a large org is many times the 5,000 GitHub allows per hour. The saved data has the same format.
- **Request limits are waited out** — a run pauses until GitHub's hourly limit resets and the page says until when. It used to give up after a few minutes, and could then save comments and reviews as empty.
- **Incomplete metadata is reported** — if part of a repository's metadata could not be read, the rest is saved and the entry shows what is missing. Categories the token has no permission for are still skipped quietly.
- **Dependabot alerts are saved** — GitHub refused the way they were requested, so they were always skipped.
- **Very large repositories restore** — saved issues and pull requests are read one at a time instead of as one file.
- **Progress inside a repository** — the page shows which metadata is being saved.

### v1.4.5
- **Large release files no longer crash the service** — metadata backup read each release asset into memory. Assets of about 2 GB used up the device's memory, git-unas was killed, and that entry and every entry after it were lost. Downloads, encryption, decryption, and restore uploads now stream. The encrypted file format is unchanged.
- **Work files moved off `/tmp`** — on UniFi OS that is a 2 GB RAM disk. Mirrors and metadata are now prepared in `.git-unas-tmp` inside the archive directory. Leftovers of an interrupted run, including those in `/tmp` from older versions, are removed at startup.
- **No unencrypted leftovers** — with encryption on, the plain archive is no longer written to the run folder first.
- **Metadata failures are shown** — a repository whose metadata could not be saved marks the entry as failed. It used to be logged only.
- **Expired sessions** — after a restart the page goes to the login form instead of showing old progress.

### v1.4.4
- **Archive progress stays visible** — a manual run used to hold one request open until the backup finished, which nginx cut off after 5 minutes. Clicking again showed "already running" and hid the progress bar. Runs now start in the background, and the page shows progress for manual and scheduled runs, also after a reload.
- **Failure reasons** — an entry with errors says why each repository failed, not only its name.
- **Entries layout** — long paths no longer push the buttons out of the card, each row shows its last run, and entries without a group get their own heading.

### v1.4.3
- **Scheduled archives no longer skipped** — entries with the same frequency fire at the same moment, and since 1.3.19 only the first one ran. The others were dropped without an error or a history record. They now wait and run one after another.
- **Update button** — the Status card checks GitHub for a newer release and an admin can install it.

### v1.4.2
- **Security: tokens no longer stored in archives** — git used to be given `https://x-access-token:TOKEN@github.com/...`, and `git clone --mirror` writes that URL into the mirror's `config`, so every repository and wiki archive contained the token in plain text (readable in any unencrypted `.tar.gz`). git now gets the token as a one-command HTTP header scoped to `https://github.com/`, so it is never written to disk. Rotate any token used before 1.4.2 and treat older unencrypted archives as containing it.
- **Large projects are not truncated** — project fields, linked repositories, views, and status updates follow every page.
- **Environments report what the token could not read** — branch policies, variables, or secret names blocked at backup time are named in the restore report.
- **Organization projects** — each org run writes `<org>.org-projects.json` (`.json.unas` when encrypted) with every project the org owns, linked to a repository or not. A project that spans many repositories is saved once instead of once per repository. The Restore tab has an Organization projects section: preview shows which referenced repositories exist in the target, and restore recreates each project once after the repositories are back, matching items by repository name and number and checking the title.
- **Projects v2, in full** — custom fields (text, number, date, single- and multi-select, iteration), Status options, views (layout, filter, visible fields), status updates, linked repositories, and every item with its issue, pull request, or draft and its field values. Restore recreates all of it, including archived and closed state. View sort and grouping have no API and are listed in the report. Single-repo entries keep repository-linked projects in the repository's metadata.
- **Projects scope errors are reported** — GitHub answers a GraphQL query the token cannot serve with HTTP 200 and an error list. Projects used to record that as zero projects saved. It is now recorded as skipped with GitHub's message, which names `read:project`.
- **Environments** — protection rules (wait timer, required reviewers, self-review), deployment branch policies, variables, and secret names are backed up and restored.
- **Discussions** — backed up with categories, all comments, replies, answers, and labels. Not recreated. Their numbers become closed placeholder issues that name the discussion.

### v1.4.1
- **Per-repo token** — the Add repo form takes an optional token, stored on the entry and used for that repo's git mirror and metadata. Use it for a repo in an org the global token cannot read.

### v1.4.0
- **GitHub metadata backup** — each repository run also writes `<owner>__<repo>.meta.tar.gz` (encrypted when the git archive is). Issues, pull requests, releases and assets, wiki, labels, milestones, settings, branch protection, webhooks, deploy keys, collaborators, teams, Projects v2, Dependabot alerts, and Actions workflow names plus secret names and variable values. Git LFS objects are fetched into the mirror when `git-lfs` is installed. A 403 or 404 skips that category and records it in `manifest.json`. Older snapshots without metadata still restore.
- **Metadata restore** — the Restore tab shows the categories in the manifest. Issues and pull requests are recreated in original number order, with placeholders for gaps. Closed pull requests become closed issues. Webhooks are created inactive. Collaborators and teams are off unless selected. The UI shows a created/skipped/failed report.
- **Workflows permission** — a classic token must include the `workflow` scope before a snapshot that contains `.github/workflows` can be pushed. The error names the missing permission.
- **Token docs** — archive metadata reads and restore writes are listed. `admin:org` is still not required.
- What GitHub cannot restore faithfully (author, timestamp, webhook secrets, Actions secret values, closed pull requests) is documented above. Package version only. No tag and no release.

### v1.3.20
- **Restore file list on UniFi Drive** — snapshot containment checks compare `realpath` of the archive directory with `realpath` of the file. A base directory reached through a symlink or bind mount no longer marks every tarball broken.
- **Broken snapshots** — the Restore tab says when files were found but all marked unreadable, and includes the reason.
- **Failure logs** — archive and restore failures are written to stderr (tokens redacted) so they show up in `journalctl`.
- **Retention** — pruning still runs when an org archive fails before it finishes, so old run folders are not kept forever by a failing job. Pruning itself matches `owner_YYYY-MM-DD_HH-MM-SS` folders (including the July layout) and is not blocked by a symlinked base directory.

### v1.3.19
- **Restore to GitHub** — browse archive runs (symlinks resolved to the real tarball), pick a snapshot, and push `refs/heads/*` and `refs/tags/*` to the original owner or a pre-configured target org. Optional rename. Private repo by default. Decrypts `.unas` snapshots. Refuses a non-empty target unless force/overwrite is explicitly chosen; force never deletes refs. Detects an archived target and unarchives only on confirm. Dry-run lists the refs that would be pushed. Separate restore token; tokens are never returned unmasked. Git data only — issues, pull requests, releases, and settings are not restored.
- **Multiple orgs** — org picker uses `/user/orgs` plus memberships, and a login can be typed when it is not listed. Optional per-org token because a fine-grained PAT covers one resource owner. Optional enterprise label is display-only. Run folders, cache keys, and retention are per owner so two orgs can both have a repo named `api`.
- **Token docs** — archive needs Contents: read and Metadata: read (or classic `repo`). Restore needs Contents: write and Administration: write on the target. `admin:org` and enterprise admin are not required.
- Package version only. No tag and no release.

### v1.1.12
- **Symlink-based incremental archiving** — `archive-cache.json` stores `pushed_at` per repo; unchanged repos create a relative symlink to the previous real archive instead of re-cloning; 62/64 repos symlinked on a typical daily run (3s vs 4+ minutes)
- **Run history** — History tab shows date, label, archived/skipped/error counts, duration, status pill; persisted to `archive-runs.json` (last 200 runs)
- **Live progress bar** — polls `/api/archive/progress` every 1.5s; shows cloned/symlinked counts and current repo name
- **Dated run folders** — `<org>_YYYY-MM-DD_HH-MM-SS/` structure with `<owner>__<repo>.tar.gz` inside; retention prunes whole folders
- **Bug fixes** — `git` declared as package dependency; `ARCHIVE_CONFIG_PATH`/`ARCHIVE_CACHE_PATH`/`ARCHIVE_RUNS_PATH` set in `/etc/default/git-unas`; native ARM64 CI runner fixes V8 bytecode cross-compilation; `systemctl reset-failed` in postinst

### v1.1.0
- **GitHub Archive** — mirror repos and orgs via `git clone --mirror`; hourly/daily/weekly/monthly schedule per entry; 1–180 day retention with per-entry override; optional AES-256-GCM encryption; browser UI with org picker and repo checklist
- **Scheduled Backup** — cron-driven tar backup with 24h time picker, day-of-week selection, and keep-N rotation
- **ARM64 `.deb` packaging** — nginx proxy injection, systemd service, firmware-survivability boot-restore layer
- 147 tests across 10 suites

### v1.0.0
- Initial release: git clone, tar archive, AES-256-GCM file encryption, UniFi dark-theme admin UI
