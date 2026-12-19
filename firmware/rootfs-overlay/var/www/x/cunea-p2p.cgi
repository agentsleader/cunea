#!/bin/sh
set -eu
umask 077

CONF_FILE="${CUNEA_P2P_CONF:-/etc/cunea-p2p.conf}"
PID_FILE="${CUNEA_P2P_PID_FILE:-/var/run/cunea-p2p.pid}"
STATUS_FILE="${CUNEA_P2P_STATUS_FILE:-/tmp/cunea-p2p-status.json}"

respond() {
    printf 'Status: %s\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n' "$1"
    printf 'X-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\n\r\n'
    printf '%s\n' "$2"
    exit 0
}

private_ipv4() {
    case "$1" in
        ''|*[!0-9.]*|.*|*.|*..*) return 1 ;;
    esac
    IFS=.
    # Only digits and dots passed the check above, so expansion cannot glob.
    set -- $1
    unset IFS
    [ "$#" -eq 4 ] || return 1
    for octet do
        case "$octet" in
            0|[1-9]|[1-9][0-9]|[1-9][0-9][0-9]) [ "$octet" -le 255 ] || return 1 ;;
            *) return 1 ;;
        esac
    done
    case "$1.$2" in
        10.*|127.*|172.1[6-9]|172.2[0-9]|172.3[01]|192.168|169.254) return 0 ;;
        *) return 1 ;;
    esac
}

private_ipv6() {
    addr="$1"
    case "$addr" in
        ''|*[!0-9a-fA-F:]*|*:::*) return 1 ;;
        *:*:*) ;;
        *) return 1 ;;
    esac
    [ "${#addr}" -le 39 ] || return 1
    lower=$(printf '%s' "$addr" | tr 'A-F' 'a-f')
    # Allow loopback, link-local (FE80/10), or unique-local (FC00/7).
    case "$lower" in
        ::1|fe[89ab][0-9a-f]:*|fc[0-9a-f][0-9a-f]:*|fd[0-9a-f][0-9a-f]:*) return 0 ;;
        *) return 1 ;;
    esac
}

private_lan() {
    addr=${1:-}
    private_ipv4 "$addr" || private_ipv6 "$addr"
}

trim_quotes() {
    val="$1"
    case "$val" in
        \"*\") val="${val#\"}"; val="${val%\"}" ;;
        \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    printf '%s' "$val"
}

valid_wss_url() {
    case "$1" in
        wss://?*)
            rest="${1#wss://}"
            case "$rest" in
                ''|/*|*[!a-zA-Z0-9._:/?%=+-]*) return 1 ;;
            esac
            return 0
            ;;
        *) return 1 ;;
    esac
}

private_lan "${REMOTE_ADDR:-}" || respond '403 Forbidden' '{"error":"P2P status is available on the private LAN."}'

case "${REQUEST_METHOD:-GET}" in
    GET) ;;
    *) respond '405 Method Not Allowed' '{"error":"Method not allowed."}' ;;
esac

enabled="false"
relay_configured="false"
running="false"
mode="disabled"

if [ -r "$CONF_FILE" ]; then
    while IFS= read -r raw_line || [ -n "$raw_line" ]; do
        line=$(printf '%s' "$raw_line" | tr -d '\r')
        case "$line" in
            ''|\#*) continue ;;
            *=*)
                key="${line%%=*}"
                val=$(trim_quotes "${line#*=}")
                case "$key" in
                    ENABLE_P2P)
                        if [ "$val" = "1" ]; then enabled="true"; fi
                        ;;
                    RELAY_URL)
                        if valid_wss_url "$val"; then relay_configured="true"; fi
                        ;;
                esac
                ;;
        esac
    done <"$CONF_FILE"
fi

if [ -r "$PID_FILE" ]; then
    pid=$(cat "$PID_FILE" 2>/dev/null || printf '')
    case "$pid" in
        ''|*[!0-9]*) ;;
        *)
            if kill -0 "$pid" 2>/dev/null; then
                running="true"
            fi
            ;;
    esac
fi

if [ "$enabled" = "true" ]; then
    mode="lan-only"
fi

if [ -r "$STATUS_FILE" ]; then
    raw_mode=$(sed -n 's/.*"mode":"\([a-z0-9-]*\)".*/\1/p' "$STATUS_FILE" 2>/dev/null | head -n 1 || printf '')
    case "$raw_mode" in
        disabled|lan-only|p2p-webrtc|p2p-relay) mode="$raw_mode" ;;
    esac
fi

respond '200 OK' "{\"p2pSupported\":true,\"enabled\":$enabled,\"running\":$running,\"mode\":\"$mode\",\"relayConfigured\":$relay_configured}"
