#!/bin/sh
set -eu
umask 077

CONF_FILE="${CUNEA_P2P_CONF:-/etc/cunea-p2p.conf}"
STATUS_FILE="${CUNEA_P2P_STATUS_FILE:-/tmp/cunea-p2p-status.json}"
RUN_DIR="${CUNEA_P2P_RUN_DIR:-/var/run/cunea-p2p}"
ONCE=0

if [ "${1:-}" = "--once" ]; then
    ONCE=1
fi

RELAY_URL=""
NODE_ID=""
RTSP_URL="rtsp://127.0.0.1:554/ch0"
GO2RTC_BIN="/usr/sbin/go2rtc"
ENABLE_P2P="0"
POLL_INTERVAL_SEC="15"

GO2RTC_PID=""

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

load_config() {
    RELAY_URL=""
    NODE_ID=""
    RTSP_URL="rtsp://127.0.0.1:554/ch0"
    GO2RTC_BIN="/usr/sbin/go2rtc"
    ENABLE_P2P="0"
    POLL_INTERVAL_SEC="15"

    [ -r "$CONF_FILE" ] || return 0
    while IFS= read -r raw_line || [ -n "$raw_line" ]; do
        line=$(printf '%s' "$raw_line" | tr -d '\r')
        case "$line" in
            ''|\#*) continue ;;
            *=*)
                key="${line%%=*}"
                val=$(trim_quotes "${line#*=}")
                case "$key" in
                    RELAY_URL) RELAY_URL="$val" ;;
                    NODE_ID) NODE_ID="$val" ;;
                    RTSP_URL) [ -n "$val" ] && RTSP_URL="$val" ;;
                    GO2RTC_BIN) [ -n "$val" ] && GO2RTC_BIN="$val" ;;
                    ENABLE_P2P)
                        if [ "$val" = "1" ]; then ENABLE_P2P="1"; else ENABLE_P2P="0"; fi
                        ;;
                    POLL_INTERVAL_SEC)
                        case "$val" in
                            ''|0|*[!0-9]*) ;;
                            *) [ "$val" -ge 5 ] && [ "$val" -le 300 ] && POLL_INTERVAL_SEC="$val" ;;
                        esac
                        ;;
                esac
                ;;
        esac
    done <"$CONF_FILE"
}

probe_loopback_rtsp() {
    host="127.0.0.1"
    port="554"
    case "$RTSP_URL" in
        rtsp://*)
            authority="${RTSP_URL#rtsp://}"
            authority="${authority%%/*}"
            authority="${authority##*@}"
            case "$authority" in
                *:*)
                    cand_host="${authority%:*}"
                    cand_port="${authority##*:}"
                    ;;
                *)
                    cand_host="$authority"
                    cand_port="554"
                    ;;
            esac
            case "$cand_host" in
                127.0.0.1|localhost) host="$cand_host" ;;
                *) return 1 ;;
            esac
            case "$cand_port" in
                ''|*[!0-9]*) return 1 ;;
                *) [ "$cand_port" -ge 1 ] && [ "$cand_port" -le 65535 ] && port="$cand_port" || return 1 ;;
            esac
            ;;
        *) return 1 ;;
    esac

    if command -v nc >/dev/null 2>&1; then
        nc -z -w 2 "$host" "$port" >/dev/null 2>&1 && return 0
    fi
    return 1
}

write_go2rtc_config() {
    mkdir -p "$RUN_DIR"
    chmod 700 "$RUN_DIR"
    cfg_path="$RUN_DIR/go2rtc.yaml"
    tmp_cfg=$(mktemp "$RUN_DIR/go2rtc.yaml.XXXXXX")
    {
        printf 'api:\n'
        printf '  listen: "127.0.0.1:1984"\n'
        printf 'rtsp:\n'
        printf '  listen: ""\n'
        printf 'webrtc:\n'
        printf '  listen: ":8555"\n'
        printf 'streams:\n'
        printf '  camera:\n'
        printf '    - "%s"\n' "$RTSP_URL"
    } >"$tmp_cfg"
    chmod 600 "$tmp_cfg"
    mv -f "$tmp_cfg" "$cfg_path"
}

go2rtc_is_running() {
    [ -n "$GO2RTC_PID" ] && kill -0 "$GO2RTC_PID" 2>/dev/null
}

stop_go2rtc() {
    if go2rtc_is_running; then
        kill "$GO2RTC_PID" 2>/dev/null || :
        wait "$GO2RTC_PID" 2>/dev/null || :
    fi
    GO2RTC_PID=""
}

ensure_go2rtc() {
    if [ "$ENABLE_P2P" != "1" ]; then
        stop_go2rtc
        return 0
    fi
    if [ ! -x "$GO2RTC_BIN" ]; then
        stop_go2rtc
        return 0
    fi
    if go2rtc_is_running; then
        return 0
    fi
    write_go2rtc_config
    "$GO2RTC_BIN" -config "$RUN_DIR/go2rtc.yaml" </dev/null >/dev/null 2>&1 &
    GO2RTC_PID=$!
}

write_status() {
    running_flag="$1"
    enabled_json="false"
    relay_json="false"
    rtsp_json="false"
    go2rtc_json="false"
    mode="disabled"

    if [ "$ENABLE_P2P" = "1" ]; then
        enabled_json="true"
    fi
    if valid_wss_url "$RELAY_URL"; then
        relay_json="true"
    fi
    if probe_loopback_rtsp; then
        rtsp_json="true"
    fi
    if go2rtc_is_running; then
        go2rtc_json="true"
    fi

    if [ "$ENABLE_P2P" = "1" ]; then
        if [ "$go2rtc_json" = "true" ] && [ "$relay_json" = "true" ]; then
            mode="p2p-relay"
        elif [ "$go2rtc_json" = "true" ]; then
            mode="p2p-webrtc"
        else
            mode="lan-only"
        fi
    fi

    now=$(date +%s 2>/dev/null || printf '0')
    status_dir=$(dirname -- "$STATUS_FILE")
    mkdir -p "$status_dir"
    tmp_status=$(mktemp "$STATUS_FILE.XXXXXX")
    printf '{"p2pSupported":true,"enabled":%s,"running":%s,"mode":"%s","relayConfigured":%s,"rtspReachable":%s,"go2rtcRunning":%s,"updatedAt":%s}\n' \
        "$enabled_json" "$running_flag" "$mode" "$relay_json" "$rtsp_json" "$go2rtc_json" "$now" >"$tmp_status"
    chmod 644 "$tmp_status"
    mv -f "$tmp_status" "$STATUS_FILE"
}

cleaned=0
cleanup() {
    [ "$cleaned" -eq 0 ] || return 0
    cleaned=1
    stop_go2rtc
    load_config || :
    write_status false || :
}

if [ "$ONCE" -eq 1 ]; then
    load_config
    write_status false
    exit 0
fi

trap 'cleanup; exit 0' INT TERM HUP
trap 'cleanup' EXIT

while :; do
    load_config
    ensure_go2rtc
    write_status true
    sleep "$POLL_INTERVAL_SEC"
done
