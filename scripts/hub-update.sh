#!/usr/bin/env bash
set -euo pipefail
umask 077

image=ghcr.io/1331244/monitor:latest
unit=monitor-hub-update
installed=/usr/local/libexec/monitor-hub-update

usage() {
    printf 'Usage: %s --install [Compose directory]\n' "$0" >&2
    exit 2
}

trusted() {
    local mode
    [[ ! -L $1 && $(stat -c '%u' -- "$1") = 0 ]] || return 1
    mode=$(stat -c '%a' -- "$1")
    (( (8#$mode & 022) == 0 ))
}

publish() {
    local temporary
    temporary=$(mktemp "$status_dir/.status.XXXXXX")
    printf '{"state":"%s"}\n' "$1" >"$temporary"
    chmod 0644 "$temporary"
    mv -fT -- "$temporary" "$status_file"
}

compose() {
    "${compose_command[@]}" "$@"
}

wait_for_hub() {
    local expected=$1 container address host port attempt
    for (( attempt=0; attempt<20; attempt++ )); do
        if container=$(compose ps -q hub) && [[ -n $container ]] &&
           [[ $(docker inspect --format '{{.State.Running}} {{.Image}}' "$container") = "true $expected" ]] &&
           address=$(compose port hub 28080) && [[ -n $address ]]; then
            address=${address%%$'\n'*}
            host=${address%:*}
            port=${address##*:}
            case "$host" in
                0.0.0.0) host=127.0.0.1 ;;
                '[::]'|'::') host='[::1]' ;;
            esac
            if curl --noproxy '*' --fail --silent --max-time 2 "http://$host:$port/api/me" |
                python3 -c 'import json,sys; assert isinstance(json.load(sys.stdin).get("authed"), bool)' 2>/dev/null; then
                return 0
            fi
        fi
        sleep 2
    done
    return 1
}

recover() {
    local failure=$?
    trap - EXIT HUP INT TERM
    if [[ $switched = yes ]]; then
        printf 'Hub update did not complete. Restoring the previous local image.\n' >&2
        docker image tag "$previous" "$image" &&
            compose up -d --no-deps --pull never hub &&
            wait_for_hub "$previous" || printf 'Restoring the previous Hub failed.\n' >&2
    fi
    publish error
    exit "$failure"
}

update() {
    local container tag target published

    switched=no

    exec 9>"$status_dir/lock"
    flock -n 9 || return 0
    [[ -e $request || -L $request ]] || return 0
    # The request directory is untrusted. Unlink the fixed entry and never
    # open it, copy it, or traverse it, even when the writer replaced it.
    publish running
    trap recover EXIT
    trap 'exit 1' HUP INT TERM
    if ! unlink -- "$request"; then
        rmdir -- "$request"
    fi
    [[ $(compose config --images hub) = "$image" ]]
    container=$(compose ps -q hub)
    [[ -n $container ]]
    previous=$(docker inspect --format '{{.Image}}' "$container")

    # A GitHub Release may be visible before its Docker image is pushed. Wait
    # for the versioned image and latest to denote the same published build.
    tag=$(curl --fail --silent --show-error --max-time 15 -A monitor-hub-updater \
        https://api.github.com/repos/1331244/monitor/releases/latest |
        python3 -c 'import json,re,sys; tag=json.load(sys.stdin)["tag_name"]; assert re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag); print(tag[1:])')
    timeout 120 docker pull "ghcr.io/1331244/monitor:$tag"
    timeout 120 docker pull "$image"
    published=$(docker image inspect --format '{{.Id}}' "ghcr.io/1331244/monitor:$tag")
    target=$(docker image inspect --format '{{.Id}}' "$image")
    [[ $target = "$published" ]]
    if [[ $target = "$previous" ]]; then
        publish current
        trap - EXIT
        return 0
    fi

    switched=yes
    timeout 60 "${compose_command[@]}" up -d --no-deps --pull never hub
    wait_for_hub "$target"
    publish success
    trap - EXIT
}

install_updater() {
    [[ $(compose config --images hub) = "$image" ]]
    compose config --format json | python3 -c '
import json, sys
volumes = {entry["target"]: entry for entry in json.load(sys.stdin)["services"]["hub"]["volumes"]}
for directory, read_only in [("requests", False), ("status", True)]:
    entry = volumes.get("/run/monitor-update/" + directory, {})
    if (entry.get("type"), entry.get("source"), entry.get("read_only", False)) != ("bind", sys.argv[1] + "/" + directory, read_only):
        sys.exit("The updater bind mounts in compose.override.yaml are required.")
' "$update_dir"
    # The parent and status directories belong to root. Docker gives the Hub
    # write access to the requests directory and a read-only status mount.
    local path
    for path in "$update_dir" "$requests_dir" "$status_dir"; do
        [[ ! -L $path ]]
    done
    install -d -m 0755 -o 0 -g 0 "$update_dir" "$status_dir" /usr/local/libexec
    install -d -m 0700 -o 65534 -g 65534 "$requests_dir"
    if [[ $(realpath -- "$0") != "$installed" ]]; then
        install -m 0755 -o 0 -g 0 "$0" "$installed"
    fi
    cat >"/etc/systemd/system/$unit.path" <<EOF
[Unit]
Description=Watch for Monitor Hub update requests

[Path]
PathExists=$request

[Install]
WantedBy=multi-user.target
EOF
    cat >"/etc/systemd/system/$unit.service" <<EOF
[Unit]
Description=Update the Monitor Hub Docker Compose service
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$installed --run $project
ExecStopPost=$installed --settle $project
TimeoutStartSec=8min
NoNewPrivileges=yes
PrivateTmp=yes
EOF
    systemctl daemon-reload
    systemctl enable --now "$unit.path"
    if [[ ! -f $status_file ]]; then
        publish idle
    fi
}

[[ $# -ge 1 && $# -le 2 && $EUID = 0 ]] || usage
project=$(realpath -e -- "${2:-/opt/docker/monitor}")
# The canonical project path is embedded directly in systemd unit settings.
[[ $project =~ ^/[a-zA-Z0-9._/-]+$ ]] || usage
directory=$project
while [[ $directory != / ]]; do
    if ! trusted "$directory"; then
        printf '%s must belong to root and be writable only by root.\n' "$directory" >&2
        exit 1
    fi
    directory=$(dirname -- "$directory")
done
trusted "$project/compose.yaml"
trusted "$project/compose.override.yaml"
compose_command=(docker compose --project-directory "$project" -f "$project/compose.yaml" -f "$project/compose.override.yaml")
if [[ -e $project/.env || -L $project/.env ]]; then
    trusted "$project/.env"
fi
update_dir=$project/hub-update
requests_dir=$update_dir/requests
status_dir=$update_dir/status
request=$requests_dir/pending
status_file=$status_dir/status.json

case "$1" in
    --install) install_updater ;;
    --run) trusted "$update_dir" && trusted "$status_dir" && update ;;
    --settle)
        trusted "$update_dir" && trusted "$status_dir" || exit 1
        # An interrupted worker must not leave the panel stuck in running.
        if grep -qxF '{"state":"running"}' "$status_file"; then
            publish error
        fi
        ;;
    *) usage ;;
esac
