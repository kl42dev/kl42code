#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat <<'USAGE'
Usage:
  ws-connect-backup.sh backup (--recipient-file FILE | --passphrase-file FILE) [--output-dir DIR]
  ws-connect-backup.sh verify ARCHIVE (--identity-file FILE | --passphrase-file FILE)
  ws-connect-backup.sh restore ARCHIVE (--identity-file FILE | --passphrase-file FILE) [--force] [--purge-sessions]

Backup and restore use WS_CONNECT_DATABASE_URL and WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE.
Backup also requires WS_CONNECT_TEAM_HOST_ISSUER. Verify works without database settings.
Use an age recipient file for unattended backups and the matching identity file for recovery.
Passphrase mode requires expect and an owner-only regular file containing one passphrase line
of up to 512 bytes.
Put all options before -- when passing an archive name that starts with a dash.

Stop the relay before restoring into an empty database and keep it stopped until restore succeeds.
--force permits replacing an existing signing key.
Use --purge-sessions after an incident or when restoring an older snapshot that may revive sessions.
Older snapshots can also re-enable disabled accounts or bring back old passwords.
USAGE
}

die() {
  printf '%s\n' "$*" >&2
  if [[ "${operation:-}" == restore ]]; then
    printf '%s\n' "The target signing key was left untouched." >&2
  fi
  exit 1
}

absolute_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$PWD" "$1" ;;
  esac
}

operation=${1:-}
case "$operation" in
  -h|--help) usage; exit 0 ;;
  backup|verify|restore) shift ;;
  *) usage >&2; exit 1 ;;
esac

archive=
output_dir=.
recipient_file=
identity_file=
passphrase_file=
force=false
purge=false
parse_options=true
while (( $# > 0 )); do
  if [[ "$parse_options" == true ]]; then
    case "$1" in
      --) parse_options=false; shift; continue ;;
      -h|--help) usage; exit 0 ;;
      --recipient-file|--identity-file|--passphrase-file|--output-dir)
        [[ $# -ge 2 && -n "$2" && "$2" != -* ]] ||
          die "Missing file or directory argument for $1."
        value=$(absolute_path "$2")
        case "$1" in
          --recipient-file)
            [[ "$operation" == backup ]] || die "--recipient-file is for backup."
            recipient_file=$value
            ;;
          --identity-file)
            [[ "$operation" != backup ]] || die "--identity-file is for verify or restore."
            identity_file=$value
            ;;
          --passphrase-file) passphrase_file=$value ;;
          --output-dir)
            [[ "$operation" == backup ]] || die "--output-dir is for backup."
            output_dir=$value
            ;;
        esac
        shift 2
        continue
        ;;
      --force|--purge-sessions)
        [[ "$operation" == restore ]] || die "$1 is for restore."
        if [[ "$1" == --force ]]; then force=true; else purge=true; fi
        shift
        continue
        ;;
      -*) die "Unknown option. See --help." ;;
    esac
  fi
  [[ "$operation" != backup && -z "$archive" ]] || die "Unexpected archive argument. See --help."
  archive=$(absolute_path "$1")
  shift
done

age_key_file=$recipient_file
if [[ "$operation" != backup ]]; then
  [[ -n "$archive" && -f "$archive" ]] || die "Supply an encrypted backup archive."
  age_key_file=$identity_file
fi
if [[ -n "$passphrase_file" ]]; then
  [[ -z "$age_key_file" ]] || die "Choose either an age key file or a passphrase file."
  command -v expect >/dev/null || die "Passphrase files require expect."
else
  [[ -n "$age_key_file" && -f "$age_key_file" ]] || die "Supply an age key file or a passphrase file."
fi

for tool in age node tar; do
  command -v "$tool" >/dev/null || die "Missing required tool: $tool."
done
if [[ "$operation" != verify ]]; then
  command -v psql >/dev/null || die "Missing required tool: psql."
fi
if [[ "$operation" == backup ]]; then
  command -v pg_dump >/dev/null || die "Missing required tool: pg_dump."
else
  command -v pg_restore >/dev/null || die "Missing required tool: pg_restore."
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
backup_helper() {
  node "$script_dir/ws-connect-backup.ts" "$@"
}

work=
stage=
tar_pid=
child_pid=
child_mode=
run_child() {
  child_mode=$1
  shift
  local child_status=0
  # A private job group also covers subprocesses, while direct age commands keep their terminal.
  if [[ "$child_mode" == grouped ]]; then set -m; fi
  "$@" <&0 &
  child_pid=$!
  if [[ "$child_mode" == grouped ]]; then set +m; fi
  wait "$child_pid" || child_status=$?
  child_pid=
  return "$child_status"
}

cleanup() {
  if [[ -n "$child_pid" ]]; then
    if [[ "$child_mode" == grouped ]]; then
      kill -- "-$child_pid" 2>/dev/null || true
    else
      kill -- "$child_pid" 2>/dev/null || true
    fi
    wait "$child_pid" 2>/dev/null || true
  fi
  if [[ -n "$tar_pid" ]]; then
    kill -- "-$tar_pid" 2>/dev/null || true
    wait "$tar_pid" 2>/dev/null || true
  fi
  if [[ -n "$work" ]]; then rm -rf -- "$work"; fi
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
tmp_root=${TMPDIR:-/tmp}
[[ "$tmp_root" != -* ]] || die "TMPDIR must not start with a dash."
tmp_root=$(absolute_path "$tmp_root")
if [[ -n "$passphrase_file" ]]; then
  run_child grouped backup_helper check-passphrase "$passphrase_file"
elif [[ "$operation" == backup ]]; then
  [[ -r "$recipient_file" && -s "$recipient_file" ]] ||
    die "Supply a readable, nonempty age recipient file."
  run_child direct age --recipients-file "$recipient_file" </dev/null >/dev/null 2>&1 ||
    die "Invalid age recipient file."
fi
work=$(mktemp -d "$tmp_root/ws-connect-backup.XXXXXXXX")

age_with_passphrase() {
  backup_helper read-passphrase "$passphrase_file" |
    WS_CONNECT_BACKUP_AGE_FLAG=$1 \
      WS_CONNECT_BACKUP_AGE_INPUT=$2 \
      WS_CONNECT_BACKUP_AGE_OUTPUT=$3 \
      expect -N -n /dev/fd/3 2>/dev/null 3<<'EXPECT'
log_user 0
fconfigure stdin -encoding utf-8 -translation lf
set passphrase [read stdin]
if {$passphrase eq ""} {exit 1}

set stty_init "-echo"
set flag $env(WS_CONNECT_BACKUP_AGE_FLAG)
spawn -noecho age $flag --output $env(WS_CONNECT_BACKUP_AGE_OUTPUT) -- $env(WS_CONNECT_BACKUP_AGE_INPUT)
set prompts [expr {$flag eq "--passphrase" ? 2 : 1}]
set timeout 30
for {set i 0} {$i < $prompts} {incr i} {
  expect {
    -nocase -re {passphrase[^\r\n]*:} {send -- "$passphrase\r"}
    timeout {close; wait; exit 1}
    eof {wait; exit 1}
  }
}
unset passphrase
set timeout -1
expect eof
set result [wait]
exit [expr {[llength $result] == 4 && [lindex $result 2] == 0 && [lindex $result 3] == 0 ? 0 : 1}]
EXPECT
}

pack_archive() {
  COPYFILE_DISABLE=1 exec tar -czf "$1" -C "$work" manifest.json database.pgdump signing-key.pem config.env
}

encrypt_archive() {
  local stream="$work/archive-stream" tar_status=0
  mkfifo -- "$stream"
  set -m
  pack_archive "$stream" &
  tar_pid=$!
  set +m
  if [[ -n "$passphrase_file" ]]; then
    run_child grouped age_with_passphrase --passphrase "$stream" "$1" ||
      die "Could not encrypt the archive. Check the owner-only passphrase file."
  else
    run_child direct age --recipients-file "$recipient_file" --output "$1" -- "$stream" 2>/dev/null ||
      die "Could not encrypt the archive with the age recipient file."
  fi
  wait "$tar_pid" || tar_status=$?
  tar_pid=
  (( tar_status == 0 )) || die "Could not package the backup members."
}

check_archive_members() {
  local payload=$1 names types
  names=$(LC_ALL=C tar -tzf "$payload" 2>/dev/null | LC_ALL=C sort) || die "Invalid backup archive."
  types=$(LC_ALL=C tar -tvzf "$payload" 2>/dev/null | cut -c1 | tr -d '\n') || die "Invalid backup archive."
  [[ "$names" == $'config.env\ndatabase.pgdump\nmanifest.json\nsigning-key.pem' && "$types" == ---- ]] ||
    die "A backup archive must contain exactly four regular members."
  COPYFILE_DISABLE=1 tar -xzf "$payload" --no-same-owner --no-same-permissions --no-acls --no-xattrs \
    -C "$work" -- manifest.json database.pgdump signing-key.pem config.env 2>/dev/null ||
    die "Could not extract the verified archive members."
  chmod -- 600 "$work/manifest.json" "$work/database.pgdump" "$work/signing-key.pem" "$work/config.env"
  rm -- "$payload"
}

decrypt_and_check_members() {
  local payload="$work/archive.tar.gz"
  if [[ -n "$passphrase_file" ]]; then
    run_child grouped age_with_passphrase --decrypt "$archive" "$payload" ||
      die "Could not decrypt the archive. Check the backup and the owner-only passphrase file."
  else
    run_child direct age --decrypt --identity "$identity_file" --output "$payload" -- "$archive" 2>/dev/null ||
      die "Could not decrypt the archive with the age identity file."
  fi
  run_child grouped check_archive_members "$payload"
}

case "$operation" in
  backup)
    output_dir=$(absolute_path "$output_dir")
    stage=$(mktemp -d "$output_dir/.ws-connect-backup.XXXXXXXX")
    run_child grouped backup_helper backup "$work"
    encrypted="$stage/archive.age"
    encrypt_archive "$encrypted"
    chmod -- 600 "$encrypted"
    archive="$output_dir/ws-connect-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.age"
    run_child grouped backup_helper publish "$encrypted" "$archive"
    printf '%s\n' "$archive"
    ;;
  verify)
    decrypt_and_check_members
    run_child grouped backup_helper verify "$work"
    printf '%s\n' "Verified WS Connect backup."
    ;;
  restore)
    key_file=${WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE:-}
    [[ "$key_file" == /* ]] || die "Set WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE to an absolute path."
    key_parent=$(dirname -- "$key_file")
    [[ -d "$key_parent" && -w "$key_parent" && -x "$key_parent" ]] ||
      die "The signing key directory must exist and be writable."
    stage=$(mktemp -d "$key_parent/.ws-connect-key.XXXXXXXX") ||
      die "Could not create a private signing key staging directory."
    decrypt_and_check_members
    run_child grouped backup_helper restore "$work" "$stage/signing-key.pem" "$force" "$purge"
    ;;
esac
