#!/bin/sh
set -eu

script_directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
# The bridge runs with private pipes. Only the publisher can print the archive path.
age_command='
case "$1" in
  encrypt) exec age -r "$2" ;;
  decrypt) exec age -d -i "$2" ;;
  *) exit 2 ;;
esac
'
exec node "$script_directory/ws-connect-vault-key-backup.ts" "$age_command" "$@"
