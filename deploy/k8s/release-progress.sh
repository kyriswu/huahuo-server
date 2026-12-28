# Sourced by the protected test release entry points. Notification errors are isolated from the release.
progress_pid=

start_release_progress() {
  local directory=$1 control=$2 revision=$3
  if HUAHUO_RELEASE_PROGRESS_FILE=$(mktemp "$directory/progress.$revision.XXXXXX"); then
    export HUAHUO_RELEASE_PROGRESS_FILE
    python3 -I "$control/release_progress.py" "$revision" "$HUAHUO_RELEASE_PROGRESS_FILE" 3>&- 8>&- 9>&- &
    progress_pid=$!
    release_progress baseline
  fi
}

release_progress() {
  # Keep phase timestamps in the private host log even when notifications are disabled.
  printf 'release_timing %s %s\n' "$(date +%s)" "$*" >&2 || true
  if [[ -n "$progress_pid" ]]; then
    printf '%s\n' "$*" >>"$HUAHUO_RELEASE_PROGRESS_FILE" || true
  fi
}

finish_release_progress() {
  if [[ -z "$progress_pid" ]]; then return; fi
  if (($1 != 0)); then release_progress failed; fi
  release_progress end
  local tick
  for ((tick=0; tick<12; tick++)); do
    kill -0 "$progress_pid" 2>/dev/null || break
    sleep 0.4
  done
  kill "$progress_pid" 2>/dev/null || true
  wait "$progress_pid" || true
  rm -f -- "$HUAHUO_RELEASE_PROGRESS_FILE" || true
}
