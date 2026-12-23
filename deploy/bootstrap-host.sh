#!/usr/bin/env bash
# Prepares an Amazon Linux 2023 arm64 host for deploy.sh: sudo bash bootstrap-host.sh, run in an SSM
# session (docs/deployment.md §3). It installs Docker from the distribution repository and the Docker
# Compose plugin as a release binary checked against its SHA-256, makes json-file log rotation the
# daemon default, creates the root-only /srv/workaholyx, enables and starts Docker, installs a systemd
# unit that keeps Caddy's container away from the instance metadata address, and checks the versions.
# Running it again changes nothing that is already in place.
set -euo pipefail

readonly COMPOSE_VERSION=v5.6.1
# SHA-256 of docker-compose-linux-aarch64, from checksums.txt of the same release.
readonly COMPOSE_SHA256=42cfa75f51ad0ccf290bad37899e0038a8c10a0069e85233ecc1d53e3ff1347d
readonly COMPOSE_URL=https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-aarch64
readonly COMPOSE_PLUGIN=/usr/local/lib/docker/cli-plugins/docker-compose
readonly DAEMON_JSON=/etc/docker/daemon.json
# Same rotation as the services in compose.yml, for any container started without its own setting.
readonly DAEMON_SETTINGS='{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}'
readonly DEPLOY_DIR=/srv/workaholyx
# Caddy needs no AWS access, but with hop limit 2 every container reaches the instance role through
# the metadata address. Caddy's fixed address is the one in compose.yml (the smoke test compares
# them); compose.yml drops Caddy's NET_RAW, so it cannot send from another address. IPv4 only: the
# VPC has no IPv6 block and the compose networks are IPv4, so the IPv6 metadata address is out of
# reach.
readonly CADDY_ADDRESS=10.250.0.10
readonly METADATA_ADDRESS=169.254.169.254
readonly METADATA_RULE="DOCKER-USER -s $CADDY_ADDRESS/32 -d $METADATA_ADDRESS/32 -j DROP"
readonly METADATA_UNIT_FILE=/etc/systemd/system/workaholyx-metadata-block.service
# Container traffic to the metadata address passes FORWARD, where DOCKER-USER comes first and Docker
# never removes its rules. The ruleset is in memory only, so the unit adds the rule again at every
# Docker start (after a reboot too), and only when it is missing. It runs before Docker, because
# Docker restarts containers while it starts; so it creates DOCKER-USER and the FORWARD jump itself.
readonly METADATA_UNIT="[Unit]
Description=Drop traffic from the Caddy container to the instance metadata address
Before=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -w -N DOCKER-USER 2>/dev/null || true'
ExecStart=/bin/sh -c 'iptables -w -C FORWARD -j DOCKER-USER 2>/dev/null || iptables -w -I FORWARD -j DOCKER-USER'
ExecStart=/bin/sh -c 'iptables -w -C $METADATA_RULE 2>/dev/null || iptables -w -I $METADATA_RULE'

[Install]
WantedBy=docker.service"

die() {
  printf 'ERROR %s\n' "$*" >&2
  exit 1
}

[ "$(id -u)" = 0 ] || die "run as root: sudo bash $0"
# The published images and this Compose binary are arm64 only.
[ "$(uname -m)" = aarch64 ] || die "this host is $(uname -m), not aarch64"

printf '== Docker from the Amazon Linux repository\n'
dnf install -y -q docker

printf '== Docker Compose %s\n' "$COMPOSE_VERSION"
if [ -x "$COMPOSE_PLUGIN" ] && printf '%s  %s\n' "$COMPOSE_SHA256" "$COMPOSE_PLUGIN" | sha256sum --check --status; then
  printf 'already installed\n'
else
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp" "$COMPOSE_URL"
  printf '%s  %s\n' "$COMPOSE_SHA256" "$tmp" | sha256sum --check --status ||
    die "the download from $COMPOSE_URL does not match its SHA-256; nothing installed"
  install -D -m 0755 -o root -g root "$tmp" "$COMPOSE_PLUGIN"
  printf 'installed %s\n' "$COMPOSE_PLUGIN"
fi

printf '== %s\n' "$DAEMON_JSON"
daemon_changed=0
if [ ! -e "$DAEMON_JSON" ]; then
  install -d -m 0755 "$(dirname "$DAEMON_JSON")"
  printf '%s\n' "$DAEMON_SETTINGS" >"$DAEMON_JSON"
  daemon_changed=1
  printf 'written\n'
elif [ "$(cat "$DAEMON_JSON")" = "$DAEMON_SETTINGS" ]; then
  printf 'already in place\n'
else
  # Never overwrite settings this script did not write.
  die "$DAEMON_JSON exists with other settings; compare it with the settings in this script"
fi

printf '== %s\n' "$DEPLOY_DIR"
install -d -m 0700 -o root -g root "$DEPLOY_DIR"
printf 'root only (0700)\n'

printf '== Docker service\n'
systemctl enable --now docker
# A running daemon reads daemon.json only at start.
[ "$daemon_changed" = 0 ] || systemctl restart docker

printf '== %s\n' "$METADATA_UNIT_FILE"
if [ -e "$METADATA_UNIT_FILE" ] && [ "$(cat "$METADATA_UNIT_FILE")" = "$METADATA_UNIT" ]; then
  printf 'already in place\n'
else
  printf '%s\n' "$METADATA_UNIT" >"$METADATA_UNIT_FILE"
  systemctl daemon-reload
  printf 'written\n'
fi
systemctl enable --quiet "$(basename "$METADATA_UNIT_FILE")"
# A restart runs the unit again, so a rule removed by hand comes back.
systemctl restart "$(basename "$METADATA_UNIT_FILE")"
# shellcheck disable=SC2086 # the rule is a list of iptables arguments
iptables -w -C $METADATA_RULE || die "the DOCKER-USER rule for $CADDY_ADDRESS is missing after the unit ran"
printf 'rule in place: %s\n' "$METADATA_RULE"

printf '== Versions\n'
engine=$(docker version --format '{{.Server.Version}}')
printf 'Docker Engine %s\n' "$engine"
docker compose version
# compose.yml uses healthcheck start_interval, which needs Engine 25 or later.
[ "${engine%%.*}" -ge 25 ] || die "Docker Engine $engine is older than 25"
printf 'Host ready for deploy.sh.\n'
