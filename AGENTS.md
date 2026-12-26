# Lint and format

- ESLint (`scripts/development/lint/eslint.config.js`, correctness rules only) and Prettier (the `prettier` key of `package.json`, JavaScript only) run in CI and must pass. Run them with `scripts/development/lint.sh`, which installs the pinned versions once outside the checkout, so it works without `node_modules`.
- `promise/prefer-await-to-callbacks` (eslint-plugin-promise) is an error in the folders listed in the override block of `eslint.config.js`, which are the ones already converted to async/await. Add a folder to that list when you convert it, and don't take one off it.
- After editing JavaScript, run `scripts/development/lint.sh fix <files>` on the files you changed, and `scripts/development/lint.sh check` before you push. Fix what ESLint reports. Don't silence a rule with `eslint-disable` unless the code is right and the rule is wrong there, and give the reason in the comment (`-- reason`).
- The pre-commit hook in `scripts/development/lint/hooks` checks staged files once enabled with `git config core.hooksPath scripts/development/lint/hooks`. `lint.sh claude-hook` is a Claude Code PostToolUse hook that formats and lints each file an edit touches.

# Async code

- Write new code with `async`/`await` and promises, not callbacks. A function of Blot's own returns a promise and throws on error; it never takes a callback, even as an option. Don't add a callback fallback, `util.callbackify`, or `require("async")` (lint bans it).
- When you change a callback API, convert every caller in the same PR (`app/`, `scripts/`, `proxy/` and specs). Nothing checks for a leftover callback, so a caller still passing one hangs silently.
- Callbacks that a library or Node requires stay: Express middleware's `next`, stream and event handlers, `child_process`, and SDK hooks.

# Commit messages and pull request titles

A squash merge makes the PR title the first line of the commit on `master`, and the Done lists on `/updates`, the About page and the homepage show that line as written, with a ticked box beside it (`app/documentation/tools/git-commits.js`). Write it for someone who uses Blot reading that list.

- Write it as a task, the way a `TODO` headline is written: start with the bare verb, the imperative, so it reads as a ticked-off task. "Fix", "Let", "Stop", "Add", "Remove"; never "Fixes", "Lets", "Stops", "Adds", "Removed" or "Fixed". The third person ("Fixes …") is the usual slip: read the first word back before you commit or open the PR. "Let more bots reach blogs", "Stop the Bots page saying requests with no user agent are blocked", "Fix code blocks losing their indentation inside details".
- Use sentence case, not title case: capitalise only the first word and proper names (Google Drive, Dropbox, Stripe, Markdown). "Fix the overdue payment form", never "Fix the Overdue Payment Form". Names of pages and buttons follow the same rule unless the interface itself capitalises them.
- Don't name Blot. Every line on the list is about Blot, so it goes without saying. "Fix card payments declined because of 3D Secure", not "Fixes card payments declined because Blot never asked for 3D Secure".
- Keep it concise: one change in a few plain words, ideally under 50 characters and never more than 70. Cut every word the reader can do without. Say what changed and leave out who it affects and where it lives, and name a cause in a word or two rather than explaining it: "Fix automatic account removal failing", not "… for Stripe customers"; "Document the build queue, restarts and progress bars", not "… in the sync README". The precise detail goes in the commit body.
- No colons and no area prefixes (`Import:`, `pane:`, `TODO:`). No issue or PR numbers: GitHub appends the PR number to the squash commit, and `/updates` strips it.
- Plain words over file names, function names and code.
- Details, reasons, issue references and anything technical go in the commit body or the PR description.
- A PR that finishes a `TODO` entry can reuse its headline as it is.
- Commits made straight to `master` (notes, `TODO`, docs) follow the same rules.
- These rules are for new commits. Don't rewrite old commit messages to match.

# Pull request descriptions

When opening a pull request in this repo:

- Do **not** include a "🤖 Generated with Claude Code" (or similar) footer.
- Do **not** include a "Test plan" section — PRs are covered by CI, so restating a manual test plan is redundant.
- Only include information that isn't already covered by CI or obvious from the diff.
- If the PR requires a manual deployment step beyond a normal deploy — a new environment variable, a one-off migration/script, a manual config change — add a **Deployment plan** section listing exactly what needs to happen and when (e.g. "before deploy: set `BLOT_TOTP_ENCRYPTION_SECRET` in the production environment").
- Any PR with a **Deployment plan** section also gets the `manual-deploy` label (`gh pr create --label manual-deploy`, or `gh pr edit <n> --add-label manual-deploy`), so it stands out as needing more than the `Deploy node` workflow: deploying the proxy, the macserver or the host, running a backfill/migration script, editing production config or environment variables, and so on. Add the label and the section together, and remove both if the extra steps go away.
- If the change closes out an item in the root `TODO` file, remove that entry as part of the diff, and if it implies telling someone the work shipped, add that as a checklist item in the PR description.

Never credit Claude in a commit or pull request: no `Co-Authored-By: Claude` trailer, and no commits authored as Claude. The `no-claude-coauthor` check fails PRs that do.

# Pull request review

When you open a pull request in this repo, once you have reviewed it and are happy with it:

- Mark it ready for review, then comment `@codex review` on it. Skip the Codex review for PRs that only touch docs, READMEs, `TODO`, comments or log lines: mark them ready once you've reviewed them yourself.
- Go through up to 3 Codex review cycles, stopping earlier once you are confident the PR is ready to merge. A cycle that finds only P2s ends the loop: fix or push back on them and don't ask for another.
- Push back on the thread if Codex flags a nitpicky edge case, and raise anything you want the maintainer's view on during the cycle.
- Push back hard on theoretical concurrency findings (races, lock edge cases) unless the race is realistic and loses or corrupts data. Fix() in `app/sync/fix` is itself the backstop, so an edge case a later pass repairs is fine.
- Subagents that open PRs open them as drafts and leave draft state alone. Whoever supervises them marks the PR ready once their own review is done. Nobody turns a ready PR back into a draft.
- Never merge a PR without the maintainer's explicit approval.
- Auto-merge is allowed. Once the maintainer has approved a merge, `gh pr merge <n> --squash --auto` (or the app's auto-merge switch) merges it when the `master` ruleset's required checks pass: `node ok`, `build (arm64, linux/arm64, ubuntu-24.04-arm)` and `app-e2e`. Turning it on still counts as merging, so it needs the same approval.

# The TODO file

`/updates` publishes the root `TODO` as its To do list (`loadToDo` in `app/documentation/updates.js`). A paragraph followed directly by a list becomes one collapsible item: the paragraph is its headline and the list its details.

- Write each entry as a headline on one line, then its details as a list starting on the next line, with no blank line between. Separate entries with a blank line.
- The headline says what the task achieves, in plain words for someone who uses Blot, starting with a verb: "Fix the overdue payment form", "Let people transfer a site to another account", "Check that Google Drive folder records are cleaned up". No colons, issue or PR numbers, dates, file names, code or people's names; those go in the details. Sentence case, as for commit titles: capitalise only the first word and proper names.
- The details keep everything else. The first point usually carries the date, the issue or PR it came from and the technical description.
- Never start an entry with a bare `- ` point. Markdown joins a list to the list before it even across a blank line, so the point shows up inside the entry above. Give it a headline.
- Entries are grouped, separated by `---`, in this order: checks due by a date, security and privacy, reliability and operations, bugs people who use Blot can see, speed and architecture, features and ideas, maintenance. Within a group, most important first. Add a new entry to its group, not to the top of the file.
- The file is public: no customer names, email addresses, Gmail links or other private details, and percentages rather than absolute figures (see Public numbers).
- The "Flaky specs" list at the end keeps its heading, since the next section points to it.

# Flaky specs

When a spec fails in CI for a reason unrelated to the change (it passes on a re-run, or fails on a PR that doesn't touch its code), log it in the "Flaky specs" list in the root `TODO` before moving on: the date, the spec file and its name, the error, the PR or branch and commit it failed on, a link to the failed job, and what to investigate. One entry per spec; add later failures to the same entry. Remove the entry when its fix merges.

# Squash merges

The maintainer always squash merges. A branch's own commits never reach `master`; only the one squashed commit does. So when PRs depend on each other:

- Stack them: open each later PR against the branch of the one before it (`gh pr create --base <earlier branch>`), not against `master`, so its diff shows only its own change.
- Once the earlier PR is squash merged, rebase the later branch onto `master` with `git rebase --onto origin/master <earlier branch's old tip>`, retarget the PR to `master` (`gh pr edit <n> --base master`) and force push. Merging `master` in instead keeps the earlier PR's commits beside their squashed copy, which conflicts wherever the earlier PR changed after the later one branched off.
- Never rely on a commit from an unmerged branch being in `master` under its own SHA.

# Local preview

`https://blot.localhost` serves the main checkout, not agent worktrees. To show the maintainer a worktree's running code, use the `preview` skill (`scripts/development/preview.sh up <url-or-path>`) rather than asking them to check out the branch.

Open local pages (`blot.localhost`, its blog subdomains, `cdn.blot.localhost` and the `a-` to `e-blot.localhost` preview slots) in the built-in browser pane (`mcp__Claude_Browser__*`), not Claude in Chrome, even if the app's preferred browser is Chrome. If the pane blocks a page's stylesheets, scripts or images, tell the maintainer rather than switching to Chrome.

# Redis

Prefer plain commands and `multi()`/`exec()`. Use a Lua script (`client.eval`) only for an atomic compare-then-act that Redis 6.2 can't do natively (no `SET ... IFEQ`/`DELEX` until 8.4), and keep it minimal: a few lines, one decision. Avoid `WATCH` too. The maintainer dislikes both; existing larger Lua scripts are legacy, don't copy them.

# CDN

Bunny does not sit in front of blogs. Blog pages, on subdomains and custom domains, reach the openresty proxy directly, so the proxy sees every visitor's request. Bunny serves only `cdn.blot.im` URLs: static assets, blog CSS and JS, and folder files and generated assets that blog links point there (see `config/storage-bucket/README.md`).

# Proxy cache

The openresty proxy caches the public site and every blog (`location /` in `proxy/config/blot-site.conf` and `blot-blogs.conf`, `proxy/config/diskcache.lua`). Anything Node answers there is served to every later visitor until a purge, so a response must be the same for everyone.

- It stores GET and HEAD responses with status 200, 301, 302, 400 or 404, keyed on scheme, host and URL, query string included.
- It ignores `Cache-Control`, cookies and `Vary`, and never sends a stored `Set-Cookie` again. A page that differs by visitor (session, CSRF token, GeoIP, signed-in state) shows the first visitor's version to everyone, and a cookie it sets reaches only the first visitor.
- Other methods to a cached path get 403.
- blot.im is purged when a Node process starts (every deploy) and when questions or featured sites change; a blog when it changes (`helper/flushProxies`). Purges are per host, never per URL. The local proxy caches the same way, and the docs watcher purges blot.localhost after each rebuild, so check a per-visitor change in two browsers, not one.
- `/sites`, `/clients`, `/dashboard`, the webhooks and a few others are uncached. A response says `Blot-Cache: HIT` or `MISS`.

For anything per visitor on the public site, either give it an exact uncached location in `blot-site.conf` above `location /` (`location = /path { {{> reverse-proxy.conf}} }`) and add it to the proxy checks, or keep the page the same for everyone and fetch the per-visitor part from such a location in the browser, as the footer's local prices do from `/currency` (#3113). See `proxy/README.md` (Cache).

# Front end and the dashboard

The maintainer's priorities, in order: pages that load fast and work without bugs, then everything else. Concretely:

- Render on the server. Static HTML sent straight to the browser is best; add client JS only where it makes the page clearly more responsive (the template editor, sortable tables with infinite scroll) and keep it small. Prefer native HTML (`<details>`, forms, links) over scripts.
- Ship less. Every dashboard page loads one CSS bundle and one JS bundle; feature code that only a few pages use gets its own bundle, loaded on those pages and prefetched (`<link rel="prefetch">`) from the pages that lead to them.
- Target about 10 ms server time at p50 for dashboard pages, in line with blog rendering. Measure before and after (count Redis commands per request, time the middleware and the render), and cache in-process with `lru-cache` when it helps. Key caches on values stored in Redis (`blog.cacheID`, the blog's latest status, the plugin settings): GETs and POSTs to `/sites/...` are served by different containers, so in-process invalidation does not work (see the note at the top of `app/dashboard/site/index.js`).
- No UI or markup specs for the dashboard: nothing that drives a browser or asserts on HTML, wording or layout. Handler-level specs (a route or handler driven in process or over HTTP, asserting on stored data, redirects and status codes) are welcome where they guard security, billing, data loss or importers, and that is what the existing dashboard specs are. Keep the broken-links spec (`app/dashboard/tests/index.js`).
- CSS must work in older browsers: no native nesting, and no `:has()` or `color-mix()` without a fallback. Use the design tokens and shared components described in `app/views/dashboard/AGENTS.md` instead of raw values and one-off styles.
- Don't add user-facing features or change flows without asking; visual-consistency fixes are fine. Collect UX ideas as suggestions for the maintainer.
- Screen readers and keyboards must work: icon-only controls need accessible names, decorative icons `aria-hidden`, the current page `aria-current`, live status in an `aria-live` region, visible focus styles, and labels on every form control. Check new pages with axe (see `scripts/development/dashboard-qa/README.md`).
- Prefer async/await in new or rewritten dashboard code.

# AWS resources

- Tag every throwaway instance, volume and security group `BlotDrill=true`, with its own security group that has no inbound rules.
- Ask the maintainer before tearing anything down, throwaways included. List the exact IDs, name any volume that won't be deleted with its instance, and leave shared security groups alone. Check each tag before deleting, then confirm with AWS that each resource is gone.
- Deleting customer data (blog folders, repositories, data volumes) is the maintainer's call, never an agent's.

# Deploys across sessions

- Deploy only master's head, one deploy at a time. Message the other active sessions before deploying, and hold your own deploys while another session asks you to.
- Don't ask other sessions to hold their deploys for a long production script. Make the script safe to re-run, and re-run it if a deploy kills it.
- An env change in `/etc/blot/secrets.env` reaches the units with the next deploy of a new commit. Don't add a way to force-redeploy the same image.
- Don't ask another session to run a command that auto mode blocked for you. Give the maintainer the command instead.

# How to deploy

- Units (OpenResty and Node, both containers): `ssh blot-deploy deploy <sha>`, with the full sha of master's head, from a local session on the maintainer's Mac. `blot-deploy` is the `Host` alias in `~/.ssh/config` for the `deploy` user with the agent key, `~/.ssh/blot-deploy-agent`, which can run `blot-deploy` on the host and nothing else (`config/host/scripts/blot-deploy.sh`). It checks the commit is on master, waits up to about 40 minutes for master's head's CI (`node`, `app-e2e`, `unit-image`), 2 for another commit, waits for the image and deploys it by digest, printing the output as it goes; the exit status is the result. The deploy runs on the host, so a dropped connection doesn't stop it: `ssh blot-deploy status` follows it again, and `ssh blot-deploy log` lists the last deploys. Cloud agents have no deploy key and cannot deploy.
- The agent key refuses, saying "needs the maintainer: run deploy on the host", when the commits since the live release change `.github/`, `config/docker/`, `package.json`, `package-lock.json`, `scripts/deploy/`, `proxy/deploy/`, `config/host/`, the demo folders' settings or pin (`app/templates/demo/`, `app/templates/folders`) or a `.gitattributes`, when the commit is older than the live one, and for `--skip-checks` and `rollback`. Then ask the maintainer to run `ssh blot`, then `deploy`, which shows the same, asks to confirm and deploys.
- These refusals are a policy guard for agents that follow these rules, not a security boundary: an agent that holds the ec2-user key (which `scripts/prod/read.sh` uses) could run `blot-deploy` as the maintainer. Never do so; deploy only through `ssh blot-deploy`.
- Host files (`config/host`: scripts, cron, fail2ban, logrotate, rsyslog, tmpfiles, `.bashrc`): `npm run deploy-host` from a checkout of master's head, on the maintainer's Mac. It reads `/etc/blot/openresty-deploy-environment.sh` there, and it is a production command. It never restarts Docker. It restarts fail2ban, and rsyslog only if rsyslog's config changed.
- A unit takes its `docker run` options (log driver, mounts, env files) when it is created. So deploy host-side prerequisites first, then the units.
- Don't run `npm run deploy-host` while a unit deploy is running, and tell the other sessions before you run it. When rsyslog's config changes it restarts rsyslog, and Docker refuses to start a unit while the syslog socket is missing.
- Afterwards, check with `scripts/prod/read.sh`: `ps`, `release`, `app-log --since 10m`, `errors app-log --since 30m` and `access --tail 200`.

# Production commands

- Ask the maintainer before each command on production (`ssh blot`, `ssh macserver`, `docker exec` on a unit), read-only ones included, unless they have given you autonomy for the task at hand. A grant covers only the goal it was given for.
- Batch approval requests. The maintainer often approves from a phone, so plan the production steps for a goal up front and ask once: list each command, say which are read-only, and what you will do with the result. Then run the approved list without asking again; ask again only for a step that wasn't on it.
- `scripts/prod/read.sh` is the exception: its subcommands (container status and logs, the access and error logs, host disk and memory, Redis INFO, slowlog and logs, fail2ban status) are read-only and may run without asking. Prefer it to hand-written `ssh blot` reads, and filter its output locally. Add a subcommand to it rather than asking for a one-off read you expect to repeat.
- Run scripts that touch blog folders as the app user, and as a standalone process: `docker exec -u 1000 -e BLOT_WORKER_SOCKET= blot-blue ...`. As root, git fails its ownership check. Without clearing `BLOT_WORKER_SOCKET`, the script inherits node-a's and counts as the serving-only process (`helper/servesOnly`), so anything that takes a folder lock (a sync, a client's disconnect when a site is removed) fails with `ESERVESONLY`.
- For a one-off read-only scan, write the script outside the repo, `docker cp` it into the unit, run it and delete it. Only scripts that write data (migrations, backfills with `--apply`) go in a PR.
- A script run with `docker exec` in a unit gets a 256 MB heap by default (the container's `NODE_OPTIONS`) and starts at `oom_score_adj` 1000, so it is killed first under memory pressure. Never raise the heap above 256 MB inside a unit (`node --max-old-space-size=N` included). Anything heavier goes through the runner, one at a time in its own 512 MiB container with a 384 MB heap and the data directory read-write: `node scripts/prod/run-script.js scripts/some/backfill.js --apply` (it asks for confirmation; `--wait` queues behind a run in progress). The runner has no sandbox, so a script that fetches remote URLs or takes screenshots stops with an error there: run it inside a unit with `docker exec` under the 256 MB default, or split it into smaller runs.
- Before reading keys from a broad Redis pattern, check their `TYPE`. WRONGTYPE errors from scripts count towards the Redis host alert.

# Autonomy grants

The maintainer decides how much autonomy a goal gets, and it varies with risk. When they grant some, write it into the goal's plan issue (create one if there isn't one) under a **Grant** heading, in their words plus:

- **Scope:** the paths, PRs or systems it covers.
- **May:** what you may do without asking, e.g. merge your own PRs once CI is green and Codex is done, deploy master's head, run named production scripts.
- **Must ask:** what still needs the maintainer, e.g. cutover or cleanup PRs, deletions, env changes, anything customer-facing.
- **Ends:** when the grant stops, e.g. when a named PR merges or the issue closes.

Any session or subagent working on that goal reads the Grant first and acts only within it. A grant never carries over to other work, and without one the default is to ask.

# Working in this repo

- `app/templates/folders` is a git submodule, the blotcms/demo-folders repository, and a new worktree has it empty. Check it out with `git submodule update --init --depth 1 app/templates/folders` only when a task needs the demo folders. See `app/templates/AGENTS.md`.
- Don't add or edit lines in `scripts/tests/ci/timings.json` in a pull request, even for a new spec file: it is refreshed weekly on master (`scripts/tests/ci/README`).
- Check changes on GitHub CI: push, open a draft PR and watch its checks. Don't run the local Docker test suite (`npm test`) unless the maintainer asks.
- After a merge, resolve every file `git diff --name-only --diff-filter=U` lists, and check `git grep -nE '^(<<<<<<<|>>>>>>>) '` prints nothing before committing.
- Don't write to another session's or subagent's worktree, even through a shell. Message its owner, or check its branch out in your own worktree.
- Don't add files or dot-directories at the repo root. Put tool config in a `package.json` key, or under `scripts/` or `config/`.
- To reprocess existing records, ship a resumable backfill script and a Deployment plan step. Don't add per-record version or marker fields to models.
- When you notice an out-of-scope bug or improvement, add an entry to its group in `TODO` (see The TODO file), and tell the maintainer at the end of the session.
- When working from a plan issue, keep its body up to date as you go. Overwriting it is fine.
- Ignore the benchmark bot's PR comments unless asked. Its runners are noisy; check production after deploy instead.
- The Docker image builds `sharp` from source against Alpine's libvips (`SHARP_FORCE_GLOBAL_LIBVIPS=1`), because the prebuilt libvips can't decode HEIC. When changing the sharp or vips packages, check `sharp.versions.vips` matches the system libvips and run the whole `app/build` shard: its `car.heic` spec is the only one that catches this.

# Public numbers

- Issues and PRs are public: give sizes, costs and counts as percentages there, and absolute figures only in chat. Account IDs, bucket names, ssh details and other secrets go in the gitignored `data/` directory.

# Wording

This applies to chat, issues, PRs, commit messages, docs and comments you write.

- Call the person you work with the maintainer, never the operator.
- Never say "users". Say "people who use Blot", or "customers" where the sense is paying accounts. Code identifiers (`user`, `User`) are unchanged.
- Never say "content". Prefer "published material", "writing" or "images", whichever is true. Keep the word only where it is an identifier or an established term, such as the `Content-Type` header.
