#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 1 || ! "$1" =~ ^[a-f0-9]{40}$ ]]; then
  printf '%s\n' 'Usage: bash verify-from-ecs.sh TEST_COMMIT_SHA' >&2
  exit 2
fi

sha=$1
digest=
exec 3>&1
report() {
  local status=$?
  trap - EXIT
  if ((status == 0)); then
    printf '{"version":1,"sha":"%s","status":"passed","digest":"%s"}\n' "$sha" "$digest" >&3
  else
    printf '{"version":1,"sha":"%s","status":"failed"}\n' "$sha" >&3
  fi
  exit "$status"
}
trap report EXIT

state_dir=${HUAHUO_TEST_ACK_STATE_DIR:-/var/lib/huahuo-test-ack}
mkdir -p -- "$state_dir"
log_file=$(mktemp "$state_dir/verify.$sha.XXXXXX")
exec >>"$log_file" 2>&1

control_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source_dir=${HUAHUO_TEST_SOURCE_CHECKOUT:?Set the dedicated Server Git checkout}
repository=${HUAHUO_TEST_ACR_REPOSITORY:?Set the authorized ACR VPC repository}
context=${HUAHUO_TEST_ACK_CONTEXT:?Set the test ACK kubeconfig context}

exec 9>"$state_dir/verify.lock"
flock -n 9

bootstrap=${HUAHUO_TEST_ACK_BOOTSTRAP_EMPTY_DB:-false}
verification_args=(--context "$context")
case "$bootstrap" in
  false) ;;
  true)
    if [[ -e "$state_dir/first-release.json" ]]; then
      printf '%s\n' 'The first ACK release is already recorded.'
      exit 1
    fi
    verification_args+=(--bootstrap-empty-db
      --expected-db-host "${HUAHUO_TEST_ACK_EXPECTED_DB_HOST:?Set the selected empty database host}"
      --expected-db-port "${HUAHUO_TEST_ACK_EXPECTED_DB_PORT:-5432}"
      --expected-database "${HUAHUO_TEST_ACK_EXPECTED_DATABASE:?Set the selected empty database name}")
    ;;
  *) printf '%s\n' 'The ACK bootstrap setting must be true or false.'; exit 1 ;;
esac

# The fixed caller has already verified a successful push CI for this test SHA.
# Recheck the tip on the build host and use only the committed Git archive.
verify_test_tip() {
  git -C "$source_dir" fetch --quiet --no-tags origin refs/heads/test
  if [[ "$(git -C "$source_dir" rev-parse --verify FETCH_HEAD)" != "$sha" ]]; then
    printf '%s\n' 'The requested candidate is no longer the test tip.'
    exit 1
  fi
}
verify_test_tip

cd -- "$source_dir"
image=$(bash "$control_dir/build-and-push.sh" "$sha" "$repository" "${HUAHUO_TEST_BUILD_PLATFORM:-}")
digest=${image##*@}
if [[ "$image" != "$repository@$digest" || ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'Build did not return an immutable digest for the configured repository.'
  exit 1
fi
printf 'Candidate %s -> %s\n' "$sha" "$digest"
if [[ "$bootstrap" == true ]]; then
  verify_test_tip
fi
python3 "$control_dir/verify-candidate.py" "${verification_args[@]}" --image "$image"
if [[ "$bootstrap" == true ]]; then
  release_record=$(mktemp "$state_dir/first-release.$sha.XXXXXX")
  printf '{"version":1,"sha":"%s","status":"deployed","digest":"%s"}\n' "$sha" "$digest" >"$release_record"
  mv -- "$release_record" "$state_dir/first-release.json"
  printf '%s\n' 'First ACK release recorded. Verify the application through its configured gateway.'
fi
