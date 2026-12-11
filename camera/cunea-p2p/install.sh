#!/bin/sh
set -eu

usage() {
    printf 'Usage: %s <camera-host> [--relay-url wss://...] [--node-id <id>] [--enable] [--dry-run] [--uninstall]\n' "$0" >&2
}

target_arg=""
relay_url=""
node_id=""
enable_p2p="0"
dry_run=0
uninstall=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        -h|--help)
            usage
            exit 0
            ;;
        --dry-run)
            dry_run=1
            ;;
        --uninstall)
            uninstall=1
            ;;
        --enable)
            enable_p2p="1"
            ;;
        --relay-url)
            shift
            [ "$#" -gt 0 ] || { printf 'Missing value for --relay-url.\n' >&2; exit 2; }
            relay_url="$1"
            ;;
        --relay-url=*)
            relay_url="${1#--relay-url=}"
            ;;
        --node-id)
            shift
            [ "$#" -gt 0 ] || { printf 'Missing value for --node-id.\n' >&2; exit 2; }
            node_id="$1"
            ;;
        --node-id=*)
            node_id="${1#--node-id=}"
            ;;
        -*)
            printf 'Unknown option: %s\n' "$1" >&2
            usage
            exit 2
            ;;
        *)
            if [ -n "$target_arg" ]; then
                printf 'Unexpected argument: %s\n' "$1" >&2
                usage
                exit 2
            fi
            target_arg="$1"
            ;;
    esac
    shift
done

if [ -z "$target_arg" ]; then
    usage
    exit 2
fi

case "$target_arg" in
    root@*) host="${target_arg#root@}" ;;
    *@*)
        printf 'Enter <camera-host> or root@<camera-host>.\n' >&2
        exit 2
        ;;
    *) host="$target_arg" ;;
esac

case "$host" in
    ''|-*|*[!a-zA-Z0-9.-]*)
        printf 'Invalid camera host: %s\n' "$target_arg" >&2
        exit 2
        ;;
esac

ssh_target="root@$host"

if [ -n "$relay_url" ]; then
    case "$relay_url" in
        wss://?*)
            rest="${relay_url#wss://}"
            case "$rest" in
                ''|/*|*[!a-zA-Z0-9._:/?%=+-]*)
                    printf 'Invalid relay URL: %s\n' "$relay_url" >&2
                    exit 2
                    ;;
            esac
            ;;
        ws://*)
            printf 'Relay URL must use wss:// (TLS). Plaintext ws:// is rejected.\n' >&2
            exit 2
            ;;
        *)
            printf 'Relay URL must start with wss://.\n' >&2
            exit 2
            ;;
    esac
fi

if [ -n "$node_id" ]; then
    case "$node_id" in
        *[!a-zA-Z0-9._-]*)
            printf 'Invalid node ID: %s\n' "$node_id" >&2
            exit 2
            ;;
    esac
fi

src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if [ "$uninstall" -eq 1 ]; then
    if [ "$dry_run" -eq 1 ]; then
        printf '[dry-run] Uninstall Thingino P2P add-on from %s\n' "$ssh_target"
        printf '[dry-run] Remote actions:\n'
        printf '  - Stop /etc/init.d/S96cunea-p2p if installed\n'
        printf '  - Remove /etc/init.d/S96cunea-p2p\n'
        printf '  - Remove /usr/sbin/cunea-p2p-agent.sh\n'
        printf '  - Remove /var/www/x/cunea-p2p.cgi\n'
        printf '  - Remove /etc/cunea-p2p.conf /tmp/cunea-p2p-status.json /var/run/cunea-p2p.pid\n'
        printf '  - Remove /var/run/cunea-p2p\n'
        exit 0
    fi

    ssh -nT "$ssh_target" "$(cat <<'REMOTE_UNINSTALL'
set -eu
service=/etc/init.d/S96cunea-p2p
if [ -x "$service" ]; then
    "$service" stop || :
fi
rm -f "$service" /usr/sbin/cunea-p2p-agent.sh /var/www/x/cunea-p2p.cgi /etc/cunea-p2p.conf /tmp/cunea-p2p-status.json /var/run/cunea-p2p.pid
rm -rf /var/run/cunea-p2p
printf 'Thingino P2P add-on removed.\n'
REMOTE_UNINSTALL
)"
    exit 0
fi

for script_name in cunea-p2p-agent.sh S96cunea-p2p cunea-p2p.cgi; do
    if [ ! -f "$src/$script_name" ]; then
        printf 'Missing required file: %s/%s\n' "$src" "$script_name" >&2
        exit 1
    fi
    sh -n "$src/$script_name"
done

if [ -n "$relay_url" ]; then
    enable_p2p="1"
fi

if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] Install Thingino P2P add-on to %s\n' "$ssh_target"
    printf '[dry-run] Planned files:\n'
    printf '  - 0755 /usr/sbin/cunea-p2p-agent.sh\n'
    printf '  - 0755 /etc/init.d/S96cunea-p2p\n'
    printf '  - 0755 /var/www/x/cunea-p2p.cgi\n'
    printf '  - 0600 /etc/cunea-p2p.conf\n'
    printf '[dry-run] Planned configuration:\n'
    printf '  - ENABLE_P2P=%s\n' "$enable_p2p"
    printf '  - RTSP_URL=rtsp://127.0.0.1:554/ch0\n'
    printf '  - GO2RTC_BIN=/usr/sbin/go2rtc\n'
    if [ -n "$relay_url" ]; then
        printf '  - RELAY_URL=%s\n' "$relay_url"
    else
        printf '  - RELAY_URL=(none)\n'
    fi
    if [ -n "$node_id" ]; then
        printf '  - NODE_ID=%s\n' "$node_id"
    fi
    printf '[dry-run] Planned remote command: /etc/init.d/S96cunea-p2p restart\n'
    exit 0
fi

archive=$(mktemp "${TMPDIR:-/tmp}/cunea-p2p.XXXXXX")
trap 'rm -f "$archive"' EXIT
trap 'exit 1' HUP INT TERM
COPYFILE_DISABLE=1 tar -C "$src" -cf "$archive" cunea-p2p-agent.sh S96cunea-p2p cunea-p2p.cgi

ssh -T "$ssh_target" "ENABLE_P2P='$enable_p2p' RELAY_URL='$relay_url' NODE_ID='$node_id'
$(cat <<'REMOTE_INSTALL'
set -eu
umask 077

enable_p2p="${ENABLE_P2P:-0}"
relay_url="${RELAY_URL:-}"
node_id="${NODE_ID:-}"

agent=/usr/sbin/cunea-p2p-agent.sh
service=/etc/init.d/S96cunea-p2p
cgi=/var/www/x/cunea-p2p.cgi
conf=/etc/cunea-p2p.conf

[ -d /etc/init.d ] && [ -d /var/www/x ] || {
    printf 'Thingino init.d or Web UI directory not found.\n' >&2
    exit 1
}

stage=$(mktemp -d /run/cunea-p2p-install.XXXXXX)
new_agent=""
new_service=""
new_cgi=""
new_conf=""
trap 'rm -rf "$stage"; rm -f "${new_agent:-$stage/a}" "${new_service:-$stage/s}" "${new_cgi:-$stage/c}" "${new_conf:-$stage/f}"' EXIT
trap 'exit 1' HUP INT TERM

tar -xf - -C "$stage"
sh -n "$stage/cunea-p2p-agent.sh"
sh -n "$stage/S96cunea-p2p"
sh -n "$stage/cunea-p2p.cgi"

new_agent=$(mktemp "$agent.XXXXXX")
new_service=$(mktemp "$service.XXXXXX")
new_cgi=$(mktemp "$cgi.XXXXXX")
new_conf=$(mktemp "$conf.XXXXXX")

cat "$stage/cunea-p2p-agent.sh" >"$new_agent"
cat "$stage/S96cunea-p2p" >"$new_service"
cat "$stage/cunea-p2p.cgi" >"$new_cgi"

{
    printf '# Cunea camera-direct P2P configuration (mode 0600)\n'
    printf 'ENABLE_P2P=%s\n' "$enable_p2p"
    printf 'RELAY_URL=%s\n' "$relay_url"
    printf 'NODE_ID=%s\n' "$node_id"
    printf 'RTSP_URL=rtsp://127.0.0.1:554/ch0\n'
    printf 'GO2RTC_BIN=/usr/sbin/go2rtc\n'
} >"$new_conf"

chmod 755 "$new_agent" "$new_service" "$new_cgi"
chmod 600 "$new_conf"

mv -f "$new_agent" "$agent"
mv -f "$new_service" "$service"
mv -f "$new_cgi" "$cgi"
mv -f "$new_conf" "$conf"

"$service" restart
printf 'Thingino P2P add-on installed.\n'
REMOTE_INSTALL
)" <"$archive"
