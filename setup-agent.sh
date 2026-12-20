#!/usr/bin/env bash
# setup-agent.sh — create the dedicated Unix account that LibreCode agents run under.
# The OS account is the only security boundary; LibreCode itself has no permission gates.
#
# Usage:  sudo bash setup-agent.sh [account-name]   (default: librecode)
set -euo pipefail

USER_NAME="${1:-librecode}"

if id "$USER_NAME" &>/dev/null; then
  echo "account $USER_NAME already exists"
else
  if command -v useradd &>/dev/null; then
    useradd -m -s /bin/bash "$USER_NAME"
    echo "created $USER_NAME (Linux)"
  elif command -v dscl &>/dev/null; then
    # macOS
    LAST_UID=$(dscl . -list /Users UniqueID | awk '{print $2}' | sort -n | tail -1)
    NEW_UID=$((LAST_UID + 1))
    dscl . -create "/Users/$USER_NAME" UniqueID "$NEW_UID"
    dscl . -create "/Users/$USER_NAME" PrimaryGroupID 20
    dscl . -create "/Users/$USER_NAME" NFSHomeDirectory "/Users/$USER_NAME"
    dscl . -create "/Users/$USER_NAME" UserShell /bin/bash
    dscl . -create "/Users/$USER_NAME" RealName "LibreCode Agent"
    createhomedir -u "$USER_NAME" 2>/dev/null || true
    echo "created $USER_NAME (macOS, uid $NEW_UID)"
  else
    echo "no useradd/dscl found — create the account '$USER_NAME' by hand, then re-run" >&2
    exit 1
  fi
fi

# Allow the invoking admin user to become the agent without a password prompt,
# so the harness can drop privileges on every command.
if [ "$(id -u)" -eq 0 ]; then
  CALLER="${SUDO_USER:-root}"
  INSTALL_DIR=/etc/sudoers.d
  if [ -d "$INSTALL_DIR" ]; then
    if [ "$CALLER" != root ]; then
      echo "$CALLER ALL=($USER_NAME) NOPASSWD: ALL" > "$INSTALL_DIR/librecode"
      chmod 440 "$INSTALL_DIR/librecode"
      echo "sudoers entry written: $CALLER may run as $USER_NAME without a password"
    else
      echo "running as root directly — the harness itself should then run as root, no sudoers entry needed"
    fi
  else
    echo "no $INSTALL_DIR — add: $CALLER ALL=($USER_NAME) NOPASSWD: ALL  to sudoers by hand" >&2
  fi
else
  echo "not root — re-run with: sudo bash $0 $USER_NAME"
fi

mkdir -p "/home/$USER_NAME/librecode" 2>/dev/null || true
echo "done. In Settings set execution.mode=sudo, execution.user=$USER_NAME, then restart LibreCode."
