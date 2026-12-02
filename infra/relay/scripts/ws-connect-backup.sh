#!/usr/bin/env bash
set -euo pipefail
set +a
umask 077

# Keep connection inputs as shell variables until the selected helper is launched.
while IFS= read -r name; do
  case "$name" in
    PATH|HOME|TMPDIR|TERM|XDG_CONFIG_HOME|XDG_RUNTIME_DIR) ;;
    *) export -n "$name" ;;
  esac
done < <(compgen -e)
while IFS= read -r name; do
  export -fn "$name"
done < <(compgen -A function)
export LC_ALL=C

usage() {
  cat <<'USAGE'
Usage:
  ws-connect-backup.sh backup (--recipient-file FILE | --passphrase-file FILE) [--output-dir DIR]
  ws-connect-backup.sh verify ARCHIVE (--identity-file FILE | --passphrase-file FILE)
  ws-connect-backup.sh restore ARCHIVE (--identity-file FILE | --passphrase-file FILE) [--force] [--purge-sessions]

Backup uses WS_CONNECT_BACKUP_DATABASE_URL and WS_CONNECT_TEAM_HOST_ISSUER.
Restore uses WS_CONNECT_RESTORE_DATABASE_URL. If set, WS_CONNECT_DATABASE_URL
identifies the live database that restore must avoid. Both backup and restore use
WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE. Verify works without database settings.
Use psql and pg_dump for backup, or psql and pg_restore for restore, with the same
PostgreSQL major version as the server. Verify reports the archive's PostgreSQL versions.
Use an age recipient file for unattended backups and the matching identity file for recovery.
Passphrase mode requires expect and an owner-only regular file containing one passphrase line
of up to 512 bytes.
Put all options before -- when passing an archive name that starts with a dash.

Restore into an empty quarantine database owned by a non-superuser maintenance
login that owns no other database, including through role membership. Revoke
CONNECT from PUBLIC and all other logins. Use a separate private signing key
directory and keep the quarantine offline after restore.
--force permits replacing its existing signing key. Restored authority is always
revoked. --purge-sessions is accepted for compatibility.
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
  local path=$1
  case "$path" in
    /*) ;;
    *) path="$PWD/$path" ;;
  esac
  [[ "$path" != *[[:cntrl:]]* ]] || die "Paths must not contain control characters."
  printf '%s\n' "$path"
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
        if [[ "$1" == --force ]]; then force=true; fi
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

for tool in age node tar df; do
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
helper="$script_dir/ws-connect-backup.ts"

work=
stage=
tar_pid=
child_pid=
run_child() {
  local child_status=0
  "$@" <&0 &
  child_pid=$!
  wait "$child_pid" || child_status=$?
  child_pid=
  return "$child_status"
}

backup_command() {
  case "$1" in
    backup)
      export WS_CONNECT_BACKUP_DATABASE_URL WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE
      export WS_CONNECT_TEAM_HOST_ISSUER WS_CONNECT_HOST WS_CONNECT_PORT WS_CONNECT_TRUSTED_PROXY_IP
      export WS_CONNECT_VAULT_ALLOWED_ORIGINS
      ;;
    restore)
      export WS_CONNECT_RESTORE_DATABASE_URL WS_CONNECT_DATABASE_URL
      export WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE WS_CONNECT_VAULT_KEY_FILE
      ;;
    check-signer)
      export WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE WS_CONNECT_VAULT_KEY_FILE
      ;;
    check-postgres|check-quarantine)
      if [[ "$2" == backup ]]; then
        export WS_CONNECT_BACKUP_DATABASE_URL
      else
        export WS_CONNECT_RESTORE_DATABASE_URL WS_CONNECT_DATABASE_URL
      fi
      ;;
  esac
  exec node "$helper" "$@"
}

backup_helper() {
  run_child backup_command "$@"
}

cleanup() {
  trap '' HUP INT TERM
  if [[ -n "$child_pid" ]]; then
    kill -- "$child_pid" 2>/dev/null || true
    wait "$child_pid" 2>/dev/null || true
  fi
  if [[ -n "$tar_pid" ]]; then
    kill -- "$tar_pid" 2>/dev/null || true
    wait "$tar_pid" 2>/dev/null || true
  fi
  if [[ -n "$work" ]]; then rm -rf -- "$work"; fi
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
default_tmp_root=/tmp
if [[ "$OSTYPE" == darwin* ]]; then default_tmp_root=/private/tmp; fi
tmp_root=${TMPDIR:-$default_tmp_root}
[[ "$tmp_root" != -* ]] || die "TMPDIR must not start with a dash."
tmp_root=$(absolute_path "$tmp_root")
if [[ -n "$passphrase_file" ]]; then
  backup_helper check-passphrase "$passphrase_file"
elif [[ "$operation" == backup ]]; then
  [[ -r "$recipient_file" && -s "$recipient_file" ]] ||
    die "Supply a readable, nonempty age recipient file."
  run_child age --recipients-file "$recipient_file" </dev/null >/dev/null 2>&1 ||
    die "Invalid age recipient file."
fi
if [[ "$operation" == restore ]]; then
  key_file=${WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE:-}
  [[ "$key_file" == /* ]] || die "Set WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE to an absolute path."
  key_parent=$(dirname -- "$key_file")
  [[ -d "$key_parent" && -w "$key_parent" && -x "$key_parent" ]] ||
    die "The signing key directory must exist and be writable."
fi
if [[ "$operation" != verify ]]; then
  backup_helper check-postgres "$operation"
fi
if [[ "$operation" == restore ]]; then
  backup_helper check-signer "$force"
  backup_helper check-quarantine restore
fi
work=$(backup_command make-work "$tmp_root")
[[ -n "$work" ]] || die "Could not create a private temporary work directory."
export TMPDIR="$work"

age_with_passphrase() {
  WS_CONNECT_BACKUP_AGE_FLAG=$1 \
    WS_CONNECT_BACKUP_AGE_INPUT=$2 \
    WS_CONNECT_BACKUP_AGE_OUTPUT=$3 \
    WS_CONNECT_BACKUP_PASSPHRASE_FILE=$passphrase_file \
    run_child expect -N -n /dev/fd/3 </dev/null 2>/dev/null 3<<'EXPECT'
log_user 0
file lstat $env(WS_CONNECT_BACKUP_PASSPHRASE_FILE) info
if {$info(type) ne "file" || ($info(mode) & 077) != 0 || $info(size) > 514} {exit 1}
set credential [open $env(WS_CONNECT_BACKUP_PASSPHRASE_FILE) r]
fconfigure $credential -encoding utf-8 -translation lf
set passphrase [read $credential 515]
close $credential
regsub {\r?\n$} $passphrase {} passphrase
if {$passphrase eq "" || [regexp {[[:cntrl:]]} $passphrase]} {exit 1}

set stty_init "-echo"
set flag $env(WS_CONNECT_BACKUP_AGE_FLAG)
set input $env(WS_CONNECT_BACKUP_AGE_INPUT)
set output $env(WS_CONNECT_BACKUP_AGE_OUTPUT)
unset env(WS_CONNECT_BACKUP_AGE_FLAG) env(WS_CONNECT_BACKUP_AGE_INPUT) env(WS_CONNECT_BACKUP_AGE_OUTPUT)
unset env(WS_CONNECT_BACKUP_PASSPHRASE_FILE)
spawn -noecho age $flag --output $output -- $input
set age_pid [exp_pid]
trap {
  catch {exec kill -TERM $age_pid}
  catch {close}
  catch {wait}
  exit 143
} SIGTERM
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

encrypt_archive() {
  local stream="$work/archive-stream" tar_status=0
  mkfifo -- "$stream"
  COPYFILE_DISABLE=1 tar -czf - -C "$work" manifest.json database.pgdump signing-key.pem config.env >"$stream" &
  tar_pid=$!
  if [[ -n "$passphrase_file" ]]; then
    age_with_passphrase --passphrase "$stream" "$1" ||
      die "Could not encrypt the archive. Check the owner-only passphrase file."
  else
    run_child age --recipients-file "$recipient_file" --output "$1" -- "$stream" 2>/dev/null ||
      die "Could not encrypt the archive with the age recipient file."
  fi
  wait "$tar_pid" || tar_status=$?
  tar_pid=
  (( tar_status == 0 )) || die "Could not package the backup members."
}

check_archive_members() {
  local payload=$1 listing="$work/member-list"
  run_child tar -tzf "$payload" >"$listing" 2>/dev/null || die "Invalid backup archive."
  [[ "$(LC_ALL=C sort "$listing")" == $'config.env\ndatabase.pgdump\nmanifest.json\nsigning-key.pem' ]] ||
    die "A backup archive must contain exactly four regular members."
  run_child tar -tvzf "$payload" >"$listing" 2>/dev/null || die "Invalid backup archive."
  [[ "$(cut -c1 "$listing" | tr -d '\n')" == ---- ]] ||
    die "A backup archive must contain exactly four regular members."
  COPYFILE_DISABLE=1 run_child tar -xzf "$payload" --no-same-owner --no-same-permissions --no-acls --no-xattrs \
    -C "$work" -- manifest.json database.pgdump signing-key.pem config.env 2>/dev/null ||
    die "Could not extract the verified archive members."
  chmod -- 600 "$work/manifest.json" "$work/database.pgdump" "$work/signing-key.pem" "$work/config.env"
  rm -- "$payload" "$listing"
}

decrypt_and_check_members() {
  local payload="$work/archive.tar.gz"
  if [[ -n "$passphrase_file" ]]; then
    age_with_passphrase --decrypt "$archive" "$payload" ||
      die "Could not decrypt the archive. Check the backup and the owner-only passphrase file."
  else
    run_child age --decrypt --identity "$identity_file" --output "$payload" -- "$archive" 2>/dev/null ||
      die "Could not decrypt the archive with the age identity file."
  fi
  check_archive_members "$payload"
}

case "$operation" in
  backup)
    output_dir=$(absolute_path "$output_dir")
    stage=$(mktemp -d "$output_dir/.ws-connect-backup.XXXXXXXX")
    backup_helper backup "$work"
    encrypted="$stage/archive.age"
    encrypt_archive "$encrypted"
    chmod -- 600 "$encrypted"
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
    backup_helper restore "$work" "$force"
    ;;
esac
