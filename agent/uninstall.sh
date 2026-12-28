#!/bin/sh
# Removes the DockerUC agent. Containers are not touched. Pairing state is kept unless --purge is given.
#
#   curl -fsSL https://raw.githubusercontent.com/tfourj/DockerUC/main/agent/uninstall.sh | sh -s -- [--purge]
set -eu

SCRIPT_URL="https://raw.githubusercontent.com/tfourj/DockerUC/main/agent/uninstall.sh"
PURGE=""
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE="1" ;;
    -h|--help) echo "Usage: uninstall.sh [--purge]"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 1 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Removing the DockerUC agent needs root."
  echo "Rerun with sudo: curl -fsSL $SCRIPT_URL | sudo sh"
  echo "If sudo is not installed, log in as root first (su -) and run the command again."
  exit 1
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now dockeruc-agent >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/dockeruc-agent.service
  systemctl daemon-reload || true
fi
rm -f /usr/local/bin/dockeruc-agent

if [ -n "$PURGE" ]; then
  rm -rf /var/lib/dockeruc-agent
  echo "DockerUC agent and pairing data removed."
else
  echo "DockerUC agent removed."
  echo "Pairing data kept in /var/lib/dockeruc-agent (use --purge to delete it)."
fi
