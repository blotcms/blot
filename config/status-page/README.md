# Status page

`status.blot.im` is one static page served by Bunny from its own storage zone, so it keeps working when Blot's servers don't. Nothing on Blot's servers is involved.

- `index.html` fetches each check and its downtimes from the [updown.io API](https://updown.io/api) in the visitor's browser, every minute, with the account's read-only key. That key can list checks and downtimes but not change them. Anyone can read it in the page source, so every check on the updown account is visible to the public: don't add a check you want kept private.
- `incidents/` holds the incident reports, one Markdown file each. The build turns them into `incidents.json`, which the page reads from beside it.
- `build.js` writes both files into a directory. The `status-page` workflow runs it on every push to master that touches this folder and uploads the result to Bunny, so a report is live a minute or two after it's committed.

## Writing an incident report

Add a file to `incidents/` named after the day and the problem, such as `2026-12-10-dashboard-errors.md`, and commit it straight to master (the GitHub web editor works from a phone):

```markdown
---
title: The dashboard is returning errors
started: 2026-12-10T09:30Z
services: Dashboard
---
**09:40** Some dashboard pages are returning errors. We're looking into it.
```

- `title` is the headline, in plain words for someone who uses Blot.
- `started` and `ended` are times in UTC (`2026-12-10T09:30Z`). Leave `ended` out while the problem lasts: the report then shows at the top of the page, and the summary says there's an ongoing incident even when every check is up.
- `services` lists the services affected, from `Sites`, `Dashboard` and `CDN`, separated by commas. Leave it empty for a problem none of the checks see, such as slow syncing.
- Below the fields, the write-up, in Markdown. Add updates at the top, newest first, each starting with the time in bold.

When it's fixed, add `ended` and a last update saying what happened. The report then moves to the list of recent incidents, and the downtimes updown recorded for those services in that time are folded into it, so the same outage isn't listed twice. A link to `https://status.blot.im/#<file name without .md>` opens the report.

## Previewing

```sh
NODE_PATH=../../node_modules UPDOWN_READONLY_KEY=ro-... node build.js /tmp/status
python3 -m http.server -d /tmp/status 8000
```

Then open `http://localhost:8000`. Without the key the page shows the reports but says it couldn't reach the monitor.

## Setting up

- updown.io: the read-only key is under Settings, "Read-only API key". Save it as the `UPDOWN_READONLY_KEY` Actions variable.
- Bunny: a storage zone, saved as the `BUNNY_STATUS_STORAGE_ZONE` variable, its region's storage hostname as `BUNNY_STATUS_STORAGE_HOST` (leave it unset for Falkenstein, `storage.bunnycdn.com`) and its password as the `BUNNY_STATUS_STORAGE_PASSWORD` secret. A pull zone on that storage zone with the hostname `status.blot.im`, a free certificate, and a cache time of one minute, so a new report shows within a minute of the upload.
- DNS: `status.blot.im` as a CNAME to the pull zone.

While the page is on trial at `statuss.blot.im`, the `STATUS_PAGE_NOINDEX` variable is set to `true`, which adds a noindex tag to keep the copy out of search engines. Delete the variable when the page moves to `status.blot.im`.
