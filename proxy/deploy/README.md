# Deploying the units

Production runs two units, `blot-blue` and `blot-green` (#2119): each one
container holding OpenResty and the Node app (node-a, and node-b which it forks),
built from the `unit` target of config/docker/Dockerfile (`ghcr.io/blotcms/blot`, labelled `im.blot.kind=unit`).
Deploy a new image on the host with `blot-deploy`
([`config/host/scripts/blot-deploy.sh`](../../config/host/scripts/blot-deploy.sh);
see [`scripts/deploy/README.md`](../../scripts/deploy/README.md)):

```sh
ssh blot
deploy             # master's head, waiting for its CI and image
deploy <commit>
```

It extracts this directory at the commit from the host's own clone of the
repository into `/var/lib/blot-deploy/releases/<commit>`, and runs
`blue-green.sh` from there with the image by digest,
`ghcr.io/blotcms/blot:<commit>@sha256:<digest>` (the tag gives the commit, the
digest is what Docker pulls). `/var/lib/blot-deploy/live` points at the live
release's copy. The scripts below all run **on the production host**, as root:

| Script | When |
| --- | --- |
| [`blue-green.sh`](blue-green.sh) | Every image change. Replaces the two always-running units, `blot-blue` then `blot-green`, one at a time while the other carries the traffic (see "Two units" below), and starts both on a host with none running (no overlap, so a few seconds without a proxy if something else was serving). Refuses an image without the `im.blot.kind=unit` label. |
| [`try-issuance.sh`](try-issuance.sh) | Before an image change. Issues a Let's Encrypt **staging** certificate through the image for a throwaway domain, changing nothing that serves traffic. |

The scripts read the host's settings from `/etc/blot/proxy.env`
([`proxy.env.example`](proxy.env.example)) and share [`common.sh`](common.sh).
Paths default to the ones the bare-metal OpenResty used, which the host still has (`/var/instance-ssd/logs`,
`/etc/ssl/private`, and the `cdn.` static
directory `/var/www/blot/app/blog/static`), plus the cache directory
below (`/var/instance-ssd/disk-cache`),
so a redeploy keeps the warm cache and
the app's own `cdn.` files are served from disk (with the `Cache-Control`/CORS headers of
`location /`) instead of falling through to Node. Each deploy copies the
image's own static files over that directory before any unit starts
(`sync_static` in `common.sh`), so a new host has them too. It only adds and
overwrites, never deletes, because pages a CDN cached for a year still point at
older file names. Per-blog assets are not on
the host: they live in the storage bucket, which the CDN fetches from directly
and the app serves as a fallback. Containers also get
`--ulimit nofile=65536:65536` (`PROXY_NOFILE`) - headroom above both the
~20000 fds `worker_connections 10000` can need (two fds per proxied
connection) and the config's own `worker_rlimit_nofile 20480`
(`proxy/config/initial.conf`).
`bash tests/run.sh` exercises both scripts against fake `docker`/`systemctl` (CI runs it), and the `proxy-deploy-e2e` workflow runs `blue-green.sh` against real Docker, with stand-in units ([`e2e/`](e2e/README.md)).

## Units

`blue-green.sh` deploys a unit image (the sections below describe the flow). A
unit gets:

- these arguments: `/etc/blot/secrets.env` then `proxy.env` as
  env files (a key set differently in the two is refused before anything is
  touched), `BLOT_UNIT`, the data directory with `rslave`, the tmp directory,
  `/run/blot`, `BLOT_RELEASE_ID`, `BLOT_NODE_A_OPTIONS` (node-a's heap and the crash
  report, which the supervisor passes to node-a alone),
  `BLOT_WORKER_MAX_OLD_SPACE_SIZE` (node-b), `NODE_OPTIONS` (a 256 MB heap,
  which only scripts run with `docker exec` inherit), the memory and cpu
  limits, `--stop-timeout`, `--oom-score-adj 1000` (so a `docker exec`
  script is the first thing killed under memory pressure) and
  `--cap-add SYS_RESOURCE` (so the supervisor can set the scores of tini,
  node-a and OpenResty, then drops the capability from everything it starts:
  "Kill order" in `proxy/unit/supervisor.sh`). Scripts that need more than
  256 MB run with `scripts/prod/run-script.js` instead, in a container of their
  own. The numbers are in `scripts/deploy/constants.js`
  (`UNIT`), which blot-deploy writes to `unit-settings.env` beside
  these scripts with `scripts/deploy/unit-settings.js`;
- no TCP port: node-a serves on its socket alone (two units on the host network
  would both want 8080), so everything talks to the sockets;
- with `BLOT_SANDBOX=1`, the sandbox in place of the airlock containers units
  had until #2257: its browser jail takes screenshots and its fetch jobs, each in a
  jail with its own network and egress filter, carry the app's fetches of
  user-supplied URLs (see below). A deploy removes any `blot-<unit>-airlock` container a host still has;
- health: the proxy's health socket, node-a and node-b `/health` on their sockets;
- blue, deployed first, runs `scripts/deploy/verify-container` before green is
  touched; a failure rolls blue back and leaves green alone;

The way back from a bad unit image is an older unit image, `deploy rollback`
or `deploy <commit>` on the host: both units are replaced in turn.

## Setting up a host

1. **An image.** `.github/workflows/unit-image.yml` publishes
   `ghcr.io/blotcms/blot:<sha>` (arm64, with OpenResty built into it with
   `LOG_TO_STDOUT=false` because `fail2ban`, `logrotate` and the `.bashrc`
   helpers read `/var/instance-ssd/logs/access.log` and the container has no
   ban layer of its own; `blue-green.sh` refuses an image that logs to stdout).
   It builds every push to master. Pass the SHA to a script;
   anything containing `/` or `:` is used as a full image reference.
2. **`/etc/blot/proxy.env`** from the example. The units' sockets come
   from the settings the scripts write; `/run/blot` is mounted into each unit and each
   socket is checked before and after the swap. `PROXY_PRIVATE_IP` and
   `PROXY_REDIS_HOST` (both required, the scripts refuse empty values) must point at Redis (in production `unix:/run/blot/redis/redis.sock`, as below), and `PROXY_PRIVATE_IP` must be `127.0.0.1`:
   units run with host networking, so Node reaches the purge listener on loopback.
   `BLOT_REVERSE_PROXY_URLS` in `/etc/blot/secrets.env` must be `http://127.0.0.1:8077`
   to match. The units read these at start, so redeploy after editing them.
   `PROXY_REDIS_HOST` can also be `unix:<path>` (`unix:/run/blot/redis/redis.sock`)
   for a Redis on the same host, as `PROXY_UNIT_MAIN` and friends are. The
   scripts then use `redis-cli -s <path>`, `redis_reachable` needs a PONG from
   the socket (a socket file left by a dead Redis fails), and `try-issuance.sh`
   mounts the socket's directory into its container. Pair it with
   `BLOT_REDIS_SOCKET=<path>` (no `unix:`) in `/etc/blot/secrets.env` for Node.
   It can hold `BLOT_PURGE_TOKEN`, so keep it readable by root only (and
   ec2-user, with an ACL): deploys run as root.
   A host cycle (`config/host/cycle.sh`) pauses deploys: while `/etc/blot/deploy-paused`
   exists on a host, `blue-green.sh` refuses to run there. The file says why.
3. **The wildcard certificate** is renewed by the app's scheduler
   (`app/scheduler/renew-wildcard-ssl.js`), not from the host. The proxy
   serves it from Redis (within seconds of a renewal, no reload needed; see
   [`../README.md`](../README.md)) and uses the file only as a fallback.
4. Optionally run the scripts with `PROXY_CUSTOM_DOMAIN=<a real custom domain>` set:
   it adds a domain whose certificate comes from Redis to every before/after
   comparison. This is in addition to the sweep below, which always runs.
5. `redis-cli` must be on the host.

## Custom-domain certificates

Custom domains are not among the checked hosts and their certificates come from
Redis, not the wildcard file, so a container that could not read or serve them
would pass every other check. `blue-green.sh` therefore records the certificate the
running proxy presents for **every** `ssl:<domain>:latest` key in Redis (looked
up by SNI on `127.0.0.1`), and requires every one to be unchanged on the
real ports after the swap (it rolls back if one differs). A domain that
presented no certificate beforehand is not held against the replacement.

A renewal changes a domain's certificate without the replacement being at
fault: Redis holds the new one at once, but each unit's auto-ssl keeps serving
the old one from its in-memory cache for up to an hour, so the two units differ
for that domain and either may answer a sweep. A changed domain therefore
passes if the certificate it presents after the swap is exactly the one Redis
holds for it now (`fullchain_pem` in `ssl:<domain>:latest`). A different
certificate, or none, still fails. The certificates for all changed domains are
read from Redis in one pipelined `redis-cli` call and fingerprinted locally, so
this adds no waiting. A renewal pass changes a few percent of the domains at
once (about 25 of 1,500 a day); if more than a quarter of the certified domains
changed (and more than 10), that is a broken replacement, and the deploy fails
without any lookup.

On a **fresh start** there is no running proxy to compare with, so instead the
new container must present a certificate for every custom domain in Redis
before it is made permanent; the first few domains without one are listed. A
Redis with no custom domains passes.

A domain whose stored certificate has expired is left out of both checks: the
proxy treats an expired certificate as missing, so the replacement not
presenting it is expected.

The script refuses to go on if `redis-cli` is missing, or (on a swap) no
certificate could be read from the running proxy. `PROXY_SKIP_CERT_SWEEP=1`
skips both the comparison and the fresh-start check.

## Two units

`blot-blue` and `blot-green` are always running, from the same image, both
`--network host` and sharing `:80`/`:443` with `reuseport`. The names are final.
`blue-green.sh`
looks at what is running and does one of:

- **steady** (both units up): for blue, then green: refuse unless the other
  unit is running and healthy (its health socket answers); skip a unit that
  already runs this image and is healthy (a re-run is a no-op); otherwise
  `docker stop --time 40` it (the unit's stop timeout: it drains OpenResty and
  then node-a), rename it `blot-<unit>-previous`, create and start
  the new one, wait for its health socket, run the site checks, give it its
  restart policy and remove `-previous`. Any failure removes the new
  container first (the two would share sockets), starts `-previous` again and
  renames it back, and the deploy stops without touching the other unit. If the
  old one will not come back healthy it is left stopped under its name, with a
  loud warning, and the other unit keeps serving.
- **partial** (one unit up): the missing one is started first, beside the
  running one, and checked; then as steady.
- **fresh** (nothing up): the cache directory is emptied, then blue and green
  are started, each checked (200 with the right certificate, every custom
  domain with its own certificate) before it is made permanent.

A new container has restart policy `no` until its checks pass. The site checks
go to the host's `:443`, which either unit may answer, so what proves the new
container is its own health socket; stopping the old unit first means the
checks are answered by the new one and the other, already healthy, unit.

`docker ps --filter name=` is a substring regex: `name=blot-blue` also matches
`blot-blue-previous` and `name=blot-` matches every container whose name starts with `blot-`. The
scripts compare whole names; use `--filter 'name=^blot-blue$'` by hand.

A deploy never stops a unit whose other is unhealthy, so with green unhealthy it
refuses to replace blue: restart the unhealthy one first (`docker restart
blot-green`; the health cron does it within a minute), then deploy.

A killed deploy can leave `blot-<unit>-previous`. If its unit is running and
healthy the next deploy removes it; if not, it refuses and prints the three
commands that put the old one back.

## Cache directory

Every image keeps its cache (`diskcache.lua`) in one host directory,
`/var/instance-ssd/disk-cache` (`PROXY_DISK_CACHE_DIR`), which `blue-green.sh`
mounts at `/var/cache/openresty`. It must exist and belong to uid 1000
(`mount-instance-store.sh` creates it at boot; otherwise
`sudo install -d -o 1000 -g 1000 <dir>`).

- A deploy touches nothing and keeps the warm cache. Both units (and a
  replacement) share the directory, so a purge reaching any one purges all, and
  a replacement that fails after the old container was stopped needs no cleanup
  before it is started again.
- On a fresh start (nothing running) the directory is emptied **before** the
  container starts, since it missed every purge since it was last in use. The
  files belong to uid 1000 and the deploy user has no sudo, so a container does
  it: it moves every top-level entry into `.trash/<timestamp>/` (instant: a
  cache has a few shard directories) and deletes that in a detached container,
  so the deploy does not wait for millions of files to go.

## The sandbox (`BLOT_SANDBOX=1`)

Required in production: without `BLOT_SANDBOX=1` in the proxy env file a unit
has no browser and no way to fetch a user-supplied URL, so screenshots, remote images and domain
checks fail closed, and verify-container refuses the deploy. With it a unit
gets `--cgroup-parent system-blot-<unit>.slice`, `--cgroupns=host`,
`--security-opt seccomp=sandbox-seccomp.json`, binds of
`/sys/fs/cgroup/system.slice/system-blot.slice/system-blot-<unit>.slice/sandbox` at `/sandbox-cgroup` and
`/sys/fs/cgroup/system.slice/system-blot.slice/system-blot-<unit>.slice/browser` at `/sandbox-browser-cgroup`,
`--device /dev/net/tun` for pasta, and `BLOT_SANDBOX_SOCKET`. The slice holds
the container and both jails under one memory limit, the unit's (#2795,
`UNIT.memory` in `scripts/deploy/constants.js`). The deploy refuses, before
touching anything, if the host has not made the slice and the two directories
or the slice's limit is not `UNIT.memory` (`npm run deploy-host`,
`config/host/scripts/unit-cgroups`, Amazon Linux 2023). See
`app/sandbox/README.md`.

`sandbox-seccomp.json` is moby's `profiles/seccomp/default.json` at v25.0.14
(Docker on Amazon Linux 2023 is 25) with one entry added first in `syscalls`,
allowing `clone`, `mount`, `pivot_root`, `setns`, `sethostname`, `umount2` and
`unshare` (`setns` and `unshare` are for pasta, in the browser jail); the deploy
tests check that entry and nothing else. To update it, fetch the default
profile of the Docker version on the host from
`https://raw.githubusercontent.com/moby/moby/<tag>/profiles/seccomp/default.json`
and add that entry again.

## Trying issuance against a real ACME server

The sweep above covers certificates that already exist. For *issuing*, CI can
only use Pebble, so run this once per new image, before deploying it:

```sh
sudo /var/lib/blot-deploy/live/proxy/deploy/try-issuance.sh <commit-sha> <throwaway-domain>
```

The domain must be one nobody uses (a subdomain of one you own is fine, not
under `BLOT_HOST`), with DNS pointing at this host. The script starts the image
on `127.0.0.1:18444` with `PROXY_ACME_CA` set to Let's Encrypt staging (its own
auto-ssl volume; no cache or logs), allows the domain in Redis, makes a TLS
request for it and waits for a staging-issued certificate. Let's Encrypt's
HTTP-01 request lands on whichever proxy is serving `:80`: lua-resty-auto-ssl
keeps challenge tokens in Redis, so the serving proxy can answer for the
throwaway container. It removes `domain:<domain>`, the staging certificate and
the container when it finishes, and refuses a domain Redis already knows.

The deploy scripts refuse a `PROXY_ACME_CA` other than Let's Encrypt production
in `proxy.env`, so a staging directory cannot be left behind and start issuing
certificates no browser trusts. `PROXY_ALLOW_ACME_CA=1` overrides it: on a host
that isn't live yet, the maintainer passes it to `blot-deploy deploy <sha>
--host-cycle --allow-acme-ca` (or sets it for `scripts/deploy/units.sh` in a
host cycle). An ordinary deploy has no way to set it, so on the live host
remove `PROXY_ACME_CA` from `proxy.env` instead.

*Renewal* is still untested: nothing yet exercises dehydrated 0.7.2 renewing a
certificate.

## First container, and rolling back

Production moved from the bare-metal `openresty` systemd unit to the first
container on 8 Oct 2026 (#1941), using a one-off script that rehearsed the
image on another port, stopped bare-metal, started the container and rolled
back on any failed check. That script is deleted, and the bare-metal install
has since been removed from the host.

On a host with no proxy container running (a rebuilt host, or after the
containers were removed), `blue-green.sh` starts both units. It also refuses
while a legacy `openresty` systemd unit is active or enabled, which would
conflict with the container for `:80`/`:443`.

To roll back, redeploy an older image (both units are replaced in turn):

```sh
ssh blot
deploy rollback          # the release live before this one
deploy <older-commit>
```

## Known gaps

- **`:8999` ACME hook** during the overlap, until `PROXY_ACME_HOOK_SECRET` is set in `proxy.env` (the deploy logs a warning while it is not): see `proxy/README.md`.
- The container has no `fail2ban` of its own; it relies on the host's reading
  the shared log directory (hence the log-mode guard above).
