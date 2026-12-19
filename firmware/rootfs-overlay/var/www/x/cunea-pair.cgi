#!/bin/sh
set -eu
umask 077

window="${CUNEA_PAIR_WINDOW:-/run/cunea-pair-window}"
key_file="${CUNEA_API_KEY_FILE:-/etc/thingino-api.key}"
chime_file="${CUNEA_PAIR_CHIME:-/usr/share/sounds/chime_1.opus}"
claim=
pending_key=
trap 'if [ -n "$claim" ]; then rm -f "$claim"; fi; if [ -n "$pending_key" ]; then rm -f "$pending_key"; fi' EXIT
trap 'exit 1' HUP INT TERM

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
        10.*|172.1[6-9]|172.2[0-9]|172.3[01]|192.168|169.254) return 0 ;;
        *) return 1 ;;
    esac
}

private_ipv6() {
    addr="$1"
    # Strictly validate IPv6 hex + colon syntax (rejects IPv4-mapped, zone IDs, metacharacters).
    case "$addr" in
        ''|*[!0-9a-fA-F:]*|*:::*) return 1 ;;
        *:*:*) ;;
        *) return 1 ;;
    esac
    [ "${#addr}" -le 39 ] || return 1
    lower=$(printf '%s' "$addr" | tr 'A-F' 'a-f')
    # Accept link-local (FE80/10) or unique-local (FC00/7) LAN addresses only.
    case "$lower" in
        fe[89ab][0-9a-f]:*|fc[0-9a-f][0-9a-f]:*|fd[0-9a-f][0-9a-f]:*) return 0 ;;
        *) return 1 ;;
    esac
}

private_lan() {
    addr=${1:-}
    private_ipv4 "$addr" || private_ipv6 "$addr"
}

remaining_seconds() {
    expires=$(cat "$1" 2>/dev/null) || return 1
    case "$expires" in
        ''|0*|*[!0-9]*) return 1 ;;
    esac
    [ "${#expires}" -le 12 ] || return 1
    now=$(date +%s) || return 1
    remaining=$((expires - now))
    [ "$remaining" -gt 0 ] && [ "$remaining" -le 30 ]
}

valid_key() {
    [ "${#1}" -eq 64 ] || return 1
    case "$1" in *[!0-9a-fA-F]*) return 1 ;; esac
}

read_key() {
    key=$(tr -d '\r\n ' <"$key_file") && valid_key "$key" && chmod 600 "$key_file"
}

camera_error() {
    respond '500 Internal Server Error' '{"error":"Could not prepare the camera API key."}'
}

closed_window() {
    respond '403 Forbidden' '{"error":"The button pairing window is closed."}'
}

private_lan "${REMOTE_ADDR:-}" || respond '403 Forbidden' '{"error":"Pairing is available on the private LAN."}'

case "${REQUEST_METHOD:-}" in
    GET)
        [ "${QUERY_STRING:-}" = status=1 ] || respond '400 Bad Request' '{"error":"Use status=1 to check pairing."}'
        if remaining_seconds "$window"; then
            respond '200 OK' "{\"installed\":true,\"pairing\":true,\"remainingSec\":$remaining}"
        fi
        respond '200 OK' '{"installed":true,"pairing":false,"remainingSec":0}'
        ;;
    POST)
        # Require a non-simple request even on firmware that omits browser headers from CGI.
        [ "${CONTENT_TYPE:-}" = application/json ] || respond '415 Unsupported Media Type' '{"error":"Expected a JSON pairing request."}'
        [ -z "${HTTP_ORIGIN:-}${HTTP_SEC_FETCH_SITE:-}" ] || respond '403 Forbidden' '{"error":"Pair from the local Cunea viewer."}'
        claim=$(mktemp "$window.claim.XXXXXX") || camera_error
        mv -f "$window" "$claim" 2>/dev/null || closed_window
        remaining_seconds "$claim" || closed_window

        if [ ! -f "$key_file" ]; then
            pending_key=$(mktemp "$key_file.new.XXXXXX") || camera_error
            key=$(head -c 32 /dev/urandom | hexdump -e '32/1 "%02x" "\n"') || camera_error
            valid_key "$key" || camera_error
            printf '%s\n' "$key" >"$pending_key" && chmod 600 "$pending_key" || camera_error
            # Another physical press can open a new window while this claim runs.
            ln "$pending_key" "$key_file" 2>/dev/null || [ -f "$key_file" ] || camera_error
        fi
        read_key || camera_error

        if [ -r "$chime_file" ] && command -v play >/dev/null 2>&1; then
            play "$chime_file" </dev/null >/dev/null 2>&1 &
        fi
        respond '200 OK' "{\"paired\":true,\"api_key\":\"$key\"}"
        ;;
    *) respond '405 Method Not Allowed' '{"error":"Method not allowed."}' ;;
esac
