#!/usr/bin/env bash
# Rolls back only what a failed deploy changed.
#
#   release-guard.sh snapshot <file>   immediately before `docker stack deploy`: what every service looks like now
#   release-guard.sh rollback <file>   after a failure: roll back each service whose definition differs from that
#
# `docker service rollback` swaps a service's definition for its previous one, whenever that was made. Run on a service
# this deploy never changed (the deploy stopped before reaching it, or Swarm already put it back) it moves the service
# away from what was running. So those are left alone.
#
# Requires DOCKER_HOST to point at the manager.
set -euo pipefail

mode="${1:?snapshot or rollback}"
file="${2:?the snapshot file}"
attempts="${GUARD_ATTEMPTS:-4}"
delay="${GUARD_RETRY_DELAY_SECS:-30}"

# The manager's answer, asking again if it doesn't come: a dropped connection must not read as "no services".
ask() {
  local n=1 out
  until out="$(docker "$@")"; do
    [ "$n" -lt "$attempts" ] || return 1
    echo "docker $1 $2 failed (attempt $n of $attempts); retrying in ${delay}s" >&2
    n=$((n + 1))
    sleep "$delay"
  done
  printf '%s' "$out"
}

fingerprint() {
  local spec
  spec="$(ask service inspect "$1" --format '{{json .Spec}}')" || return 1
  printf '%s' "$spec" | sha256sum | cut -d' ' -f1
}

case "$mode" in
  snapshot)
    services="$(ask service ls --format '{{.Name}}')" || { echo "cannot list the services, so a rollback would not know what changed: not deploying" >&2; exit 1; }
    : >"$file.part"
    for svc in $services; do
      print="$(fingerprint "$svc")" || { echo "cannot read $svc: not deploying" >&2; exit 1; }
      echo "$svc $print" >>"$file.part"
    done
    mv "$file.part" "$file"
    echo "noted $(wc -l <"$file" | tr -d ' ') services as they are before this deploy"
    ;;
  rollback)
    if [ ! -f "$file" ]; then
      echo "the stack deploy never started: nothing to roll back"
      exit 0
    fi
    services="$(ask service ls --format '{{.Name}}')" || {
      echo "ROLLBACK NOT DONE: the manager does not answer. Check the services by hand." >&2
      exit 1
    }
    failed=""
    for svc in $services; do
      before="$(awk -v s="$svc" '$1 == s { print $2 }' "$file")"
      if [ -z "$before" ]; then
        echo "$svc: new in this deploy, there is nothing earlier to return to"
      elif ! now="$(fingerprint "$svc")"; then
        failed="$failed $svc"
      elif [ "$now" = "$before" ]; then
        echo "$svc: as it was before this deploy, left alone"
      elif docker service rollback "$svc"; then
        echo "$svc: rolled back"
      else
        failed="$failed $svc"
      fi
    done
    [ -z "$failed" ] || { echo "ROLLBACK NOT DONE for:$failed. Check them by hand." >&2; exit 1; }
    ;;
  *)
    echo "usage: release-guard.sh snapshot|rollback <file>" >&2
    exit 2
    ;;
esac
