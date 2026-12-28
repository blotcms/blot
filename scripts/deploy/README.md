# Blot Deployment Guide

The app runs as two units, `blot-blue` and `blot-green` (OpenResty and Node in
one container each), deployed one at a time by
[`proxy/deploy/blue-green.sh`](../../proxy/deploy/README.md). Deploys start on
the host, with `blot-deploy`
([`config/host/scripts/blot-deploy.sh`](../../config/host/scripts/blot-deploy.sh),
installed as `/usr/local/bin/blot-deploy` by `npm run deploy-host`). No deploy
credential is kept in GitHub or in cloud agents: the keys that can deploy are on
the maintainer's Mac and phone.

## The maintainer

```bash
ssh blot
deploy                 # master's head
deploy <sha>           # another commit on master
deploy status          # follow the running deploy, or see how the last one ended
deploy log             # the last deploys
deploy rollback        # the release that was live before this one
```

`deploy` is a function in ec2-user's `.bashrc` for `sudo blot-deploy`. It
fetches master into the host's own clone of the repository
(`/var/lib/blot-deploy/repo.git`, public, over https, no credentials) and shows,
from that clone and never from GitHub's API:

- the live commit (the units' `BLOT_RELEASE_ID`) and the target;
- the commits between them;
- **FLAGGED** paths: anything they change under `.github/`, `config/docker/`,
  `scripts/deploy/`, `proxy/deploy/` or `config/host/`, and `package.json` or
  `package-lock.json`;
- whether CI has passed.

Then it asks `Deploy <sha>? [y/N]`. Once you say yes, the deploy runs detached
from the ssh session (`systemd-run`, unit `blot-deploy-<time>-<sha>`), so a phone
losing signal doesn't stop it, and `deploy` follows its output. It:

1. waits for CI on the commit through GitHub's public API, as the old Deploy
   workflow did: `node`, `app-e2e` and `unit-image` must pass; `integration` and
   `proxy-deploy-e2e` must pass if they ran. Up to 40 minutes for master's head,
   2 for any other commit. Polled every 75 seconds, inside the API's 60 requests
   an hour for an address without a token; with a read-only token in
   `/etc/blot/github-read-token` (root only, optional) every 20. CI's answer
   only decides when to go. `deploy --skip-checks` doesn't wait (emergencies
   only);
2. waits for `ghcr.io/blotcms/blot:<sha>`, pulls it and deploys it by digest
   (`ghcr.io/blotcms/blot:<sha>@sha256:...`), so the tag cannot move between the
   check and the deploy. The digest is logged;
3. extracts `proxy/deploy` and `scripts/deploy` at the commit from the clone,
   and writes `unit-settings.env` with that commit's `unit-settings.js`, run by
   the host's node (Node built-ins only);
4. syncs the demo folders that changed (`demo-folders.js`, run on the host as
   root, so it runs no shell and evaluates nothing from the repository there:
   folder names must be plain words, and `config.js` is evaluated in the unit
   as uid 1000; it never fails the deploy);
5. runs `blue-green.sh`;
6. sends the deployed email from a unit, saying who deployed, with which key
   and from where.

One deploy runs at a time (a lock in `/run/blot-deploy.lock`); another `deploy`
says which one is running and exits. Each deploy's output is in
`/var/log/blot-deploy/<run>.log`, and one line per deploy in
`/var/log/blot-deploy.log`: the time, the mode (maintainer, agent or cycle), the
key's fingerprint (sshd's `ExposeAuthInfo`), the address it came from, the
commit, the digest and the result. `journalctl -u blot-deploy-<run>` has the
unit's start and exit.

`rollback` deploys the newest commit in that log that deployed successfully and
isn't the live one, with the same checks except CI.

## Agents

Local agents on the Mac deploy with their own key, which can do nothing else:

```
Host blot-deploy
  HostName <the host, as for blot>
  Port <its ssh port>
  User deploy
  IdentityFile ~/.ssh/blot-deploy-agent
  IdentitiesOnly yes
```

```bash
ssh blot-deploy deploy <sha>
ssh blot-deploy status
ssh blot-deploy log
```

The `deploy` user's only key line is
`restrict,command="sudo -n /usr/local/bin/blot-deploy --agent" <key>`, and one
sudoers rule lets it run exactly that. The key gets no shell and no forwarding,
the user isn't in the docker group, and `~deploy/.ssh` belongs to root, so the
user can't change its own key. Its login shell stays `/bin/bash`: sshd runs even
a forced command through it, and `nologin` would refuse it. blot-deploy reads the request from `SSH_ORIGINAL_COMMAND`
and accepts only `deploy`, `deploy <sha>` (7 to 40 hex characters), `status` and
`log`; nothing in it reaches a shell. It asks nothing, and refuses, with "needs
the maintainer: run deploy on the host", when the commits since the live release
touch a FLAGGED path, when the commit is older than the live one, when it cannot
tell what is live, and for `--skip-checks` and `rollback`. This is a policy
guard, not a security boundary: an agent that holds the ec2-user key can run
`blot-deploy` as the maintainer (see TODO).

### Setting up the agent key

```bash
ssh-keygen -t ed25519 -f ~/.ssh/blot-deploy-agent -C blot-deploy-agent
ssh blot "sudo bash ~/scripts/setup-deploy-user.sh '$(cat ~/.ssh/blot-deploy-agent.pub)'"
```

`npm run deploy-host` copies [`setup-deploy-user.sh`](setup-deploy-user.sh) to
`~/scripts` and runs it without a key on every run, which keeps the keys there,
restricted. Given a key it replaces them all with that one. `config/host/launch.sh`
reads `~/.ssh/blot-deploy-agent.pub` to set up the next host, so keep it.

## A host cycle

`config/host/cycle.sh` deploys to a host that isn't live yet through
`scripts/deploy/units.sh` with `BLOT_DEPLOY_HOST_CYCLE=1` and
`BLOT_DEPLOY_TARGET` (an ssh name that reaches it as ec2-user; units.sh refuses
`blot` here), which runs
`sudo blot-deploy deploy <sha> --host-cycle [--digest sha256:<hex>] [--ignore-pause] [--force] [--skip-redis-write] [--allow-acme-ca]`
there: no CI wait (the image already runs on the old host), no demo folders and
no email, in the foreground, without asking. `--digest` is the old host's image
digest (`BLOT_DEPLOY_DIGEST`), so the new host runs exactly that image even if
the tag was pushed again since. `npm run deploy-units [-- <sha>]` without
`BLOT_DEPLOY_HOST_CYCLE` is `ssh -t <target> sudo blot-deploy deploy [<sha>]`.

`scripts/deploy/util/sshCommand.js` (used by `scripts/probe/run.js`) reads the
same variable. The target may contain only letters, digits and `._@-`, and may
not start with `-`.

### Redis

Redis does not run in these containers. It runs on the same host as the units
(the `redis6` systemd service), reached over the Unix socket
`/run/blot/redis/redis.sock` (`BLOT_REDIS_SOCKET`), and is set up and operated
with the scripts in `config/redis/` (see
[config/redis/README.md](../../config/redis/README.md)). Deploys do not touch
it. Do not deploy or restart the proxy around a Redis promotion.

## Deploy-time container verification

Once a unit (blot-blue, then blot-green) reports healthy, `proxy/deploy/common.sh` runs `scripts/deploy/verify-container` inside it (`docker exec`). Any failed check fails the deploy: that unit is rolled back and the other one is never touched. `config/host/cycle.sh` starts units on a read-only replica, so it alone passes `--skip-redis-write` (through `PROXY_VERIFY_SKIP_REDIS_WRITE=1`), which leaves out the Redis write. It checks the release ID, redis read/write, the data mount is writable with disk to spare, pandoc, git, sharp (with HEIC), required env vars, the sandbox (a jailed image decode, the browser jail and the fetch jobs, each refusing the metadata address), the Node seccomp filter, the host's firewall for the units (as uid 1000, a direct connection to the metadata address must be refused at once), a render of the canary blog (`preview-of-wireframe-on-david`, straight to the container, not via the proxy) and the dashboard log-in page.

This is deliberately not part of `/health` or the Docker `HEALTHCHECK`, which also run after crash-restarts when we want to keep serving whatever we can. Rollbacks skip it for the same reason. To run it by hand:

```bash
ssh blot "docker exec blot-blue node /usr/src/app/scripts/deploy/verify-container/index.js <commit>"
```
