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

Stop the relay before restoring into an empty database and keep it stopped until restore succeeds.
--force permits replacing an existing signing key.
Use --purge-sessions after an incident or when restoring an older snapshot that may revive sessions.
USAGE
}

die() {
  printf '%s\n' "$*" >&2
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
while (( $# > 0 )); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --recipient-file|--identity-file|--passphrase-file|--output-dir)
      [[ $# -ge 2 && -n "$2" ]] || die "Missing file or directory argument."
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
      ;;
    --force|--purge-sessions)
      [[ "$operation" == restore ]] || die "$1 is for restore."
      if [[ "$1" == --force ]]; then force=true; else purge=true; fi
      shift
      ;;
    -*) die "Unknown option. See --help." ;;
    *)
      [[ "$operation" != backup && -z "$archive" ]] || die "Unexpected archive argument. See --help."
      archive=$(absolute_path "$1")
      shift
      ;;
  esac
done

age_key_file=$recipient_file
if [[ "$operation" != backup ]]; then
  [[ -n "$archive" && -f "$archive" ]] || die "Supply an encrypted backup archive."
  age_key_file=$identity_file
fi
if [[ -n "$passphrase_file" ]]; then
  [[ -z "$age_key_file" ]] || die "Choose either an age key file or a passphrase file."
  [[ -f "$passphrase_file" && ! -L "$passphrase_file" ]] || die "Supply a regular passphrase file."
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
work=
stage=
tar_pid=
cleanup() {
  if [[ -n "$tar_pid" ]]; then
    kill "$tar_pid" 2>/dev/null || true
    wait "$tar_pid" 2>/dev/null || true
  fi
  if [[ -n "$work" ]]; then rm -rf -- "$work"; fi
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
work=$(mktemp -d "${TMPDIR:-/tmp}/ws-connect-backup.XXXXXXXX")

backup_helper() {
  node "$script_dir/ws-connect-backup.ts" "$@"
}

age_with_passphrase() {
  WS_CONNECT_BACKUP_AGE_FLAG=$1 \
    WS_CONNECT_BACKUP_AGE_INPUT=$2 \
    WS_CONNECT_BACKUP_AGE_OUTPUT=$3 \
    WS_CONNECT_BACKUP_PASSPHRASE_FILE=$passphrase_file \
    expect -N -n 2>/dev/null <<'EXPECT'
log_user 0
set path $env(WS_CONNECT_BACKUP_PASSPHRASE_FILE)
if {[catch {
  file lstat $path info
  if {$info(type) ne "file" || ($info(mode) & 0077) != 0 || $info(size) > 514} {
    error "invalid passphrase file"
  }
  set fd [open $path r]
  fconfigure $fd -encoding utf-8 -translation lf
  set passphrase [read $fd 515]
  close $fd
  regsub {\r?\n$} $passphrase {} passphrase
  if {$passphrase eq "" || [string bytelength $passphrase] > 512 || [regexp {[\x00-\x1f\x7f]} $passphrase]} {
    error "invalid passphrase line"
  }
}]} {exit 1}

set stty_init "-echo"
set flag $env(WS_CONNECT_BACKUP_AGE_FLAG)
spawn -noecho age $flag --output $env(WS_CONNECT_BACKUP_AGE_OUTPUT) $env(WS_CONNECT_BACKUP_AGE_INPUT)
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

encrypt_with_passphrase() {
  local stream="$work/archive-stream" tar_status=0
  mkfifo "$stream"
  pack_archive "$stream" &
  tar_pid=$!
  age_with_passphrase --passphrase "$stream" "$1" ||
    die "Could not encrypt the archive. Check the owner-only passphrase file."
  wait "$tar_pid" || tar_status=$?
  tar_pid=
  (( tar_status == 0 )) || die "Could not package the backup members."
}

decrypt_and_check_members() {
  local payload="$work/archive.tar.gz"
  if [[ -n "$passphrase_file" ]]; then
    age_with_passphrase --decrypt "$archive" "$payload" ||
      die "Could not decrypt the archive. Check the backup and the owner-only passphrase file."
  else
    age --decrypt --identity "$identity_file" --output "$payload" "$archive" 2>/dev/null ||
      die "Could not decrypt the archive with the age identity file."
  fi

  local names types
  names=$(LC_ALL=C tar -tzf "$payload" 2>/dev/null | LC_ALL=C sort) || die "Invalid backup archive."
  types=$(LC_ALL=C tar -tvzf "$payload" 2>/dev/null | cut -c1 | tr -d '\n') || die "Invalid backup archive."
  [[ "$names" == $'config.env\ndatabase.pgdump\nmanifest.json\nsigning-key.pem' && "$types" == ---- ]] ||
    die "A backup archive must contain exactly four regular members."
  COPYFILE_DISABLE=1 tar -xzf "$payload" --no-same-owner --no-same-permissions --no-acls --no-xattrs \
    -C "$work" -- manifest.json database.pgdump signing-key.pem config.env 2>/dev/null ||
    die "Could not extract the verified archive members."
  chmod 600 "$work/manifest.json" "$work/database.pgdump" "$work/signing-key.pem" "$work/config.env"
  rm -- "$payload"
}

case "$operation" in
  backup)
    output_dir=$(absolute_path "$output_dir")
    stage=$(mktemp -d "$output_dir/.ws-connect-backup.XXXXXXXX")
    backup_helper backup "$work"
    encrypted="$stage/archive.age"
    if [[ -n "$passphrase_file" ]]; then
      encrypt_with_passphrase "$encrypted"
    else
      pack_archive - | age --recipients-file "$recipient_file" --output "$encrypted" 2>/dev/null ||
        die "Could not encrypt the archive with the age recipient file."
    fi
    chmod 600 "$encrypted"
    archive="$output_dir/ws-connect-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.age"
    backup_helper publish "$encrypted" "$archive"
    printf '%s\n' "$archive"
    ;;
  verify)
    decrypt_and_check_members
    backup_helper verify "$work"
    printf '%s\n' "Verified WS Connect backup."
    ;;
  restore)
    decrypt_and_check_members
    key_file=${WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE:-}
    [[ "$key_file" == /* ]] || die "Set WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE to an absolute path."
    stage=$(mktemp -d "$(dirname -- "$key_file")/.ws-connect-key.XXXXXXXX")
    backup_helper restore "$work" "$stage/signing-key.pem" "$force" "$purge"
    ;;
esac
