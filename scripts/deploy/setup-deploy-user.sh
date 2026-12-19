#!/bin/bash
#
# Sets up the `deploy` user, through which agents on the maintainer's Mac
# deploy: its key can run `sudo -n blot-deploy --agent` and nothing else
# (config/host/scripts/blot-deploy.sh reads the request from
# SSH_ORIGINAL_COMMAND: deploy [<sha>], status or log). No shell, no
# forwarding, no docker group.
#
#   sudo bash setup-deploy-user.sh [PUBLIC_KEY]
#
# With PUBLIC_KEY (the agent key, ~/.ssh/blot-deploy-agent.pub on the Mac),
# authorized_keys becomes that one key, restricted, and every other key goes.
# Without, the keys already there are kept, each restricted the same way.
# Safe to run again: config/host/deploy.sh runs it without a key on every
# `npm run deploy-host`, host/setup.sh on a new host with the key.
set -euo pipefail

DEPLOY_USER="deploy"
DEPLOY_HOME="/home/${DEPLOY_USER}"
SSH_DIR="${DEPLOY_HOME}/.ssh"
KEYS="${SSH_DIR}/authorized_keys"
AUDIT_LOG="/var/log/deploy-ssh.log"
SUDOERS="/etc/sudoers.d/blot-deploy"
OPTIONS='restrict,command="sudo -n /usr/local/bin/blot-deploy --agent"'

log() { echo "[INFO] $1"; }
warn() { echo "[WARN] $1"; }
error() {
  echo "[ERROR] $1" >&2
  exit 1
}

[ "$EUID" -eq 0 ] || error "Please run as root or with sudo"

# Writes stdin to <path> with <mode>, owned by root, only if it changed.
# Prints "changed" when it did.
put() { # put <path> <mode>
  local tmp
  tmp=$(mktemp)
  cat > "$tmp"
  if cmp -s "$tmp" "$1"; then
    rm -f "$tmp"
    return 0
  fi
  install -m "$2" -o root -g root "$tmp" "$1"
  rm -f "$tmp"
  echo changed
}

if id "${DEPLOY_USER}" &> /dev/null; then
  log "User ${DEPLOY_USER} exists"
else
  log "Creating user ${DEPLOY_USER}"
  # A real shell, not nologin: sshd runs even the forced command through the
  # user's shell, so nologin would refuse it. authorized_keys' command= and
  # restrict mean the key never gets a shell of its own.
  useradd -m -s /bin/bash "${DEPLOY_USER}" || error "Failed to create user"
fi

# Owned by root, so the user can't change its own key or options. sshd's
# StrictModes accepts a directory and file owned by root that only root may
# write.
install -d -m 755 -o root -g root "${SSH_DIR}"

# One restricted line per key. A key is its type and base64, with any comment:
# whatever options an old line had are dropped.
restricted() {
  awk -v opts="$OPTIONS" '
    /^[[:space:]]*(#|$)/ { next }
    {
      for (i = 1; i <= NF; i++) if ($i ~ /^(ssh-|ecdsa-|sk-)/) break
      if (i > NF) next
      line = opts
      for (j = i; j <= NF; j++) line = line " " $j
      print line
    }'
}

if [ -n "${1:-}" ]; then
  [[ $1 != *$'\n'* && ($1 == ssh-* || $1 == ecdsa-* || $1 == sk-*) ]] ||
    error "the public key must be one line starting ssh-, ecdsa- or sk-"
  NEW_KEYS=$(printf '%s\n' "$1" | restricted)
  log "authorized_keys: the given key only, restricted to blot-deploy --agent"
elif [ -f "${KEYS}" ]; then
  NEW_KEYS=$(restricted < "${KEYS}")
  log "authorized_keys: the keys already there, restricted to blot-deploy --agent"
else
  NEW_KEYS=""
  warn "No public key: add the agent key later by running this again with it"
fi
{
  echo "# Agents' deploy key: blot-deploy --agent and nothing else (scripts/deploy/setup-deploy-user.sh)"
  [ -z "$NEW_KEYS" ] || printf '%s\n' "$NEW_KEYS"
} | put "${KEYS}" 644 > /dev/null
chown root:root "${KEYS}"
chmod 644 "${KEYS}"

# Whatever the user ran itself when GitHub deployed through it
if crontab -l -u "${DEPLOY_USER}" > /dev/null 2>&1; then
  log "Removing ${DEPLOY_USER}'s crontab"
  crontab -r -u "${DEPLOY_USER}"
fi

# The proxy deploy lock, which deploys took as this user and now take as root
if [ -e /tmp/blot-proxy-deploy.lock ] && [ "$(stat -c %U /tmp/blot-proxy-deploy.lock)" = "${DEPLOY_USER}" ]; then
  # Opened read-only, not created: fs.protected_regular stops root opening
  # another user's file in /tmp with O_CREAT, which flock <file> uses
  if flock -n 9 9< /tmp/blot-proxy-deploy.lock; then
    log "Recreating /tmp/blot-proxy-deploy.lock as root"
    rm -f /tmp/blot-proxy-deploy.lock
    install -m 644 -o root -g root /dev/null /tmp/blot-proxy-deploy.lock
  else
    warn "/tmp/blot-proxy-deploy.lock belongs to ${DEPLOY_USER} and a deploy holds it: run this again afterwards"
  fi
fi

# blot-deploy runs as root through sudo, so the user needs no docker group,
# which is root in all but name
if grep -qw docker <<< "$(id -nG "${DEPLOY_USER}")"; then
  log "Removing ${DEPLOY_USER} from the docker group"
  gpasswd -d "${DEPLOY_USER}" docker > /dev/null
fi

# Nor the env files, which the deploy scripts used to read as this user
for f in /etc/blot/proxy.env /etc/blot/secrets.env; do
  if [ -f "$f" ] && command -v getfacl > /dev/null && grep -q "^user:${DEPLOY_USER}:" <<< "$(getfacl -p "$f" 2> /dev/null)"; then
    log "Removing ${DEPLOY_USER}'s access to $f"
    setfacl -x "u:${DEPLOY_USER}" "$f"
  fi
done

# The one command, with the one argument. SSH_ORIGINAL_COMMAND carries the
# request, SSH_CLIENT and SSH_USER_AUTH who made it, for the deploy log.
tmp=$(mktemp)
cat > "$tmp" << EOF
# Installed by scripts/deploy/setup-deploy-user.sh
Defaults!/usr/local/bin/blot-deploy env_keep += "SSH_ORIGINAL_COMMAND SSH_CLIENT SSH_USER_AUTH"
${DEPLOY_USER} ALL=(root) NOPASSWD: /usr/local/bin/blot-deploy --agent
EOF
if command -v visudo > /dev/null && ! visudo -cqf "$tmp"; then
  rm -f "$tmp"
  error "visudo rejected the sudoers rule; nothing was installed"
fi
install -d -m 750 /etc/sudoers.d
put "${SUDOERS}" 440 < "$tmp" > /dev/null
rm -f "$tmp"
log "sudoers: ${DEPLOY_USER} may run /usr/local/bin/blot-deploy --agent"

touch "${AUDIT_LOG}"
chmod 640 "${AUDIT_LOG}"
chown root:adm "${AUDIT_LOG}" 2> /dev/null || chown root:root "${AUDIT_LOG}"

if command -v rsyslogd &> /dev/null; then
  changed=$(put /etc/rsyslog.d/30-deploy-user.conf 644 << EOF
# Log SSH access by deploy user. Not "& stop": sshd lines must still reach
# /var/log/secure, or fail2ban's sshd jail never sees failed logins for deploy.
:msg, contains, "deploy" ${AUDIT_LOG}
EOF
  )
  if [ -n "$changed" ]; then
    systemctl restart rsyslog 2> /dev/null || warn "Could not restart rsyslog"
  fi
fi

put /etc/logrotate.d/deploy-user 644 > /dev/null << EOF
${AUDIT_LOG} {
    daily
    rotate 30
    compress
    delaycompress
    missingok
    notifempty
    create 640 root adm
}
EOF

# Appended to sshd_config, after everything else, where a Match block cannot
# swallow settings meant for everyone. authorized_keys' restrict covers the
# same; this is the second lock.
if [ -f /etc/ssh/sshd_config ] && ! grep -q "Match User ${DEPLOY_USER}" /etc/ssh/sshd_config; then
  cat >> /etc/ssh/sshd_config << EOF

# Settings for the deploy user (scripts/deploy/setup-deploy-user.sh)
Match User ${DEPLOY_USER}
    X11Forwarding no
    AllowAgentForwarding no
    AllowTcpForwarding no
    PermitTunnel no
EOF
  log "sshd_config: added the Match block for ${DEPLOY_USER}; reload sshd (sudo sshd -t && sudo systemctl reload sshd)"
fi

# Left from when deploys ran as this user: listed, for the maintainer to remove
leftovers=$(find "${DEPLOY_HOME}" -mindepth 1 -maxdepth 1 ! -name .ssh ! -name .bashrc ! -name .bash_profile ! -name .bash_logout -printf '%f ' 2> /dev/null || true)
[ -z "$leftovers" ] || warn "Left in ${DEPLOY_HOME}, no longer used: ${leftovers}"

log "Deploy user ready. From the Mac: ssh blot-deploy status"
