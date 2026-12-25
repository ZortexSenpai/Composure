#!/usr/bin/env bash
# End-to-end tests with real containers, volumes and NFS, SMB, SSH and S3 servers.
# Needs a Linux host with Docker, Node.js, sudo and nfs-kernel-server.
#
#   test/e2e/run.sh            all groups, in parallel
#   test/e2e/run.sh nfs ssh    only these
#
# E2E_SKIP_BUILD=1 uses the images from the last run, E2E_KEEP=1 leaves failed groups in place.
set -euo pipefail
cd "$(dirname "$0")/../.."

all=(nfs nfs-files smb ssh ssh-files ssh-root ssh-flaky ssh-flaky-files interrupted vps vps-files shares s3 s3-flaky encrypted notifications)
groups=("${@:-${all[@]}}")
root="${E2E_DIR:-/var/tmp/composure-e2e}"

cleanup() { # group
  local name="composure-e2e-$1"
  docker rm -fv "$name" "$name-servers" "$name-vps" "$name-s3" >/dev/null 2>&1 || true
  docker ps -aq --filter "label=com.docker.compose.project=$name-demo" | xargs -r docker rm -fv >/dev/null
  docker ps -aq --filter "volume=$name-demo_db" | xargs -r docker rm -fv >/dev/null # workers of a test that failed
  docker network rm "$name-demo_default" >/dev/null 2>&1 || true
  docker volume rm -f "$name-demo_db" "$name-data" >/dev/null
  sudo exportfs -u "127.0.0.1:$root/$1/nfs" 2>/dev/null || true
  sudo rm -rf "${root:?}/$1"
}

run_group() { # group number
  local name="composure-e2e-$1" dir="$root/$1" status=0
  local ports="$((18000 + $2)) $((18100 + $2)) $((18200 + $2)) $((18400 + $2))"
  read -r _ ssh smb _ <<<"$ports"
  cleanup "$1"
  mkdir -p "$dir/nfs" "$dir/stacks/demo"
  sudo exportfs -o "rw,no_root_squash,no_subtree_check,insecure,fsid=$((4700 + $2))" "127.0.0.1:$dir/nfs"
  if [[ $1 == vps* ]]; then
    # Its project folders are at the same path as they would be here.
    mkdir -p "$dir/vps"
    docker run -d --privileged --name "$name-vps" -v "$dir/vps:$dir/stacks" composure-e2e-vps >/dev/null
    until docker exec "$name-vps" docker info >/dev/null 2>&1; do sleep 0.3; done
    docker save alpine:3.23 composure-e2e-servers | docker exec -i "$name-vps" docker load -q
  fi
  docker run -d --name "$name-servers" -p "127.0.0.1:$ssh:22" -p "127.0.0.1:$smb:445" composure-e2e-servers >/dev/null
  E2E_DIR="$dir" E2E_NAME="$name" E2E_PORTS="$ports" node test/e2e/e2e.js "$1" || status=$?
  if [ $status != 0 ]; then
    docker logs --tail 50 "$name" || true
    docker inspect -f 'Composure: {{json .State}}' "$name" || true
    free -m; df -h "$root"
    sudo dmesg 2>/dev/null | grep -iE 'out of memory|oom-kill' | tail -5 || true
    [ -z "${E2E_KEEP:-}" ] || return $status
  fi
  cleanup "$1"
  return $status
}

anonymous_volumes() { docker volume ls -q | grep -cE '^[0-9a-f]{64}$' || true; }

if [ -z "${E2E_SKIP_BUILD:-}" ]; then
  docker build -q -t composure:e2e .
  docker build -q -t composure-e2e-servers -f test/e2e/servers.Dockerfile test/e2e
  docker build -q -t composure-e2e-vps -f test/e2e/vps.Dockerfile test/e2e
  docker build -q -t composure-e2e-s3 -f test/e2e/s3.Dockerfile test/e2e
fi
docker image inspect alpine:3.23 >/dev/null 2>&1 || docker pull -q alpine:3.23

volumes_before=$(anonymous_volumes)
pids=()
for i in "${!groups[@]}"; do
  (set -o pipefail; run_group "${groups[$i]}" "$i" 2>&1 | sed -u "s/^/[${groups[$i]}] /") &
  pids+=($!)
done
status=0
for pid in "${pids[@]}"; do wait "$pid" || status=1; done

if [ $status = 0 ]; then
  if [ -n "$(docker ps -aq --filter label=composure.worker)" ] || [ "$(anonymous_volumes)" != "$volumes_before" ]; then
    echo "FAIL workers or anonymous volumes were left behind"
    status=1
  fi
fi
[ $status = 0 ] && echo "All groups passed" || echo "FAILED"
exit $status
