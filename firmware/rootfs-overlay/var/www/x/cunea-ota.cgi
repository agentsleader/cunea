#!/bin/sh
set -eu
umask 077

key_file="${CUNEA_API_KEY_FILE:-/etc/thingino-api.key}"
release_file="${CUNEA_RELEASE_FILE:-/etc/cunea-release}"
os_release_file="${CUNEA_OS_RELEASE_FILE:-/etc/os-release}"
pubkey_file="${CUNEA_OTA_PUBKEY_FILE:-/etc/cunea-ota-root.pub.json}"
pqc_verify_cmd="${CUNEA_OTA_PQC_VERIFY_CMD:-/usr/bin/cunea-pqc-verify}"
tmp_dir="${CUNEA_OTA_TMPDIR:-/tmp}"
min_bytes="${CUNEA_OTA_MIN_BYTES:-1048576}"
max_bytes="${CUNEA_OTA_MAX_BYTES:-16777216}"

tmp_fw=
tmp_sig=
lock_dir="$tmp_dir/cunea-ota.lock"
cleanup_tmp=0
cleanup_lock=0

cleanup() {
    if [ -n "$tmp_sig" ]; then
        rm -f "$tmp_sig"
    fi
    if [ "$cleanup_tmp" -eq 1 ] && [ -n "$tmp_fw" ]; then
        rm -f "$tmp_fw"
    fi
    if [ "$cleanup_lock" -eq 1 ]; then
        rmdir "$lock_dir" 2>/dev/null || :
    fi
}
trap cleanup EXIT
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

valid_hex64() {
    [ "${#1}" -eq 64 ] || return 1
    case "$1" in
        *[!0-9a-fA-F]*) return 1 ;;
    esac
}

valid_uint() {
    case "$1" in
        ''|0*|*[!0-9]*) return 1 ;;
    esac
    [ "${#1}" -le 12 ]
}

valid_board_token() {
    case "$1" in
        ''|*[!a-zA-Z0-9._-]*) return 1 ;;
    esac
    [ "${#1}" -le 128 ]
}

valid_key_id() {
    case "$1" in
        ''|*[!a-zA-Z0-9._-]*) return 1 ;;
    esac
    [ "${#1}" -le 128 ]
}

valid_filename() {
    case "$1" in
        ''|.|..|*[!a-zA-Z0-9._-]*) return 1 ;;
    esac
    [ "${#1}" -le 255 ]
}

valid_base64() {
    b64="$1"
    max_len="$2"
    [ -n "$b64" ] && [ "${#b64}" -le "$max_len" ] || return 1
    case "$b64" in
        =*|*[!A-Za-z0-9+/=]*|*=*[!=]*|*===*) return 1 ;;
    esac
    [ $(( ${#b64} % 4 )) -ne 1 ]
}

valid_semver() {
    sv="$1"
    [ -n "$sv" ] && [ "${#sv}" -le 64 ] || return 1
    case "$sv" in
        v*) sv="${sv#v}" ;;
    esac
    case "$sv" in
        *-*)
            sv_core="${sv%%-*}"
            sv_pre="${sv#*-}"
            case "$sv_pre" in
                ''|*[!0-9A-Za-z.-]*) return 1 ;;
            esac
            ;;
        *)
            sv_core="$sv"
            ;;
    esac
    case "$sv_core" in
        ''|*[!0-9.]*|.*|*.|*..*) return 1 ;;
    esac
    set -f
    IFS=.
    set -- $sv_core
    unset IFS
    set +f
    [ "$#" -eq 3 ] || return 1
    for sv_part do
        case "$sv_part" in
            ''|*[!0-9]*) return 1 ;;
        esac
        [ "${#sv_part}" -le 9 ] || return 1
    done
    return 0
}

strip_leading_zeros() {
    z="$1"
    while [ "${#z}" -gt 1 ]; do
        case "$z" in
            0*) z="${z#0}" ;;
            *) break ;;
        esac
    done
    printf '%s' "$z"
}

semver_lt() {
    a_core="${1#v}"
    a_core="${a_core%%-*}"
    b_core="${2#v}"
    b_core="${b_core%%-*}"
    set -f
    IFS=.
    set -- $a_core
    a1=$(strip_leading_zeros "$1")
    a2=$(strip_leading_zeros "$2")
    a3=$(strip_leading_zeros "$3")
    set -- $b_core
    b1=$(strip_leading_zeros "$1")
    b2=$(strip_leading_zeros "$2")
    b3=$(strip_leading_zeros "$3")
    unset IFS
    set +f
    if [ "$a1" -ne "$b1" ]; then
        [ "$a1" -lt "$b1" ]
        return $?
    fi
    if [ "$a2" -ne "$b2" ]; then
        [ "$a2" -lt "$b2" ]
        return $?
    fi
    [ "$a3" -lt "$b3" ]
}

has_pqc_verifier() {
    [ -n "$pqc_verify_cmd" ] && [ -x "$pqc_verify_cmd" ]
}

read_pinned_key_id() {
    [ -f "$pubkey_file" ] && [ -r "$pubkey_file" ] || { printf 'none'; return 0; }
    kid=$(awk '
        match($0, /"keyId"[ \t]*:[ \t]*"[A-Za-z0-9._-]+"/) {
            s = substr($0, RSTART, RLENGTH)
            sub(/^"keyId"[ \t]*:[ \t]*"/, "", s)
            sub(/"$/, "", s)
            print s
            exit
        }
    ' "$pubkey_file" 2>/dev/null || printf '')
    kid=$(sanitize_json_token "$kid")
    if [ -n "$kid" ] && [ "${#kid}" -le 128 ]; then
        printf '%s' "$kid"
    else
        printf 'none'
    fi
}

sanitize_json_token() {
    printf '%s' "$1" | tr -cd 'a-zA-Z0-9._+-'
}

trim_quotes() {
    val="$1"
    case "$val" in
        \"*\") val="${val#\"}"; val="${val%\"}" ;;
        \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    printf '%s' "$val"
}

read_kv_file() {
    kv_path="$1"
    kv_target="$2"
    [ -r "$kv_path" ] || return 1
    while IFS= read -r raw_line || [ -n "$raw_line" ]; do
        line=$(printf '%s' "$raw_line" | tr -d '\r')
        case "$line" in
            ''|\#*) continue ;;
            "${kv_target}="*)
                trim_quotes "${line#*=}"
                return 0
                ;;
        esac
    done <"$kv_path"
    return 1
}

verify_api_key() {
    provided=$(printf '%s' "${HTTP_X_API_KEY:-}" | tr -d '\r\n ')
    valid_hex64 "$provided" || return 1
    [ -f "$key_file" ] && [ -r "$key_file" ] || return 1
    stored=$(tr -d '\r\n ' <"$key_file" 2>/dev/null) || return 1
    valid_hex64 "$stored" || return 1
    [ "$provided" = "$stored" ]
}

resolve_release_metadata() {
    local_board=""
    local_version=""
    local_commit=""

    if [ -n "${CUNEA_OTA_BOARD:-}" ]; then
        local_board="$CUNEA_OTA_BOARD"
    elif b=$(read_kv_file "$release_file" BOARD); then
        local_board="$b"
    elif b=$(read_kv_file "$os_release_file" IMAGE_ID); then
        b="${b%-3.10}"
        b="${b%-4.4}"
        local_board="$b"
    fi

    if v=$(read_kv_file "$release_file" CUNEA_FIRMWARE_VERSION); then
        local_version="$v"
    elif v=$(read_kv_file "$os_release_file" VERSION_ID); then
        local_version="$v"
    elif v=$(read_kv_file "$os_release_file" BUILD_ID); then
        local_version="$v"
    fi

    if c=$(read_kv_file "$release_file" UPSTREAM_COMMIT); then
        local_commit="$c"
    fi

    local_board=$(sanitize_json_token "${local_board:-unknown}")
    local_version=$(sanitize_json_token "${local_version:-unknown}")
    local_commit=$(sanitize_json_token "${local_commit:-unknown}")
    [ -n "$local_board" ] || local_board="unknown"
    [ -n "$local_version" ] || local_version="unknown"
    [ -n "$local_commit" ] || local_commit="unknown"
}

has_flasher() {
    if [ -n "${CUNEA_OTA_FLASH_CMD:-}" ]; then
        [ -x "$CUNEA_OTA_FLASH_CMD" ] || command -v "$CUNEA_OTA_FLASH_CMD" >/dev/null 2>&1
        return $?
    fi
    command -v sysupgrade >/dev/null 2>&1 \
        || command -v mtd_write >/dev/null 2>&1 \
        || command -v flashcp >/dev/null 2>&1
}

compute_sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}' | tr 'A-F' 'a-f'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}' | tr 'A-F' 'a-f'
    else
        return 1
    fi
}

flash_with_flashcp() {
    fw_path="$1"
    mtd_dev=$(awk -F: '/"all"$/{print $1; exit}' /proc/mtd 2>/dev/null || printf '')
    [ -n "$mtd_dev" ] || mtd_dev="mtd0"
    if [ -x /etc/init.d/S31raptor ]; then
        /etc/init.d/S31raptor stop >/dev/null 2>&1 || :
    fi
    sync
    bb=""
    if [ -x /bin/busybox ]; then
        bb="$tmp_dir/cunea-ota-busybox.$$"
        if cp -f /bin/busybox "$bb" 2>/dev/null && chmod 755 "$bb" 2>/dev/null; then
            :
        else
            bb=""
        fi
    fi
    if [ -n "$bb" ]; then
        if "$bb" flashcp -A 2>&1 | "$bb" grep -qE 'unrecognized|invalid option'; then
            "$bb" flash_eraseall "/dev/$mtd_dev" 2>/dev/null || :
            "$bb" flashcp -v "$fw_path" "/dev/$mtd_dev"
        else
            "$bb" flashcp -v -A "$fw_path" "/dev/$mtd_dev"
        fi
        "$bb" sync
        "$bb" reboot -f
    else
        if flashcp -A 2>&1 | grep -qE 'unrecognized|invalid option'; then
            flash_eraseall "/dev/$mtd_dev" 2>/dev/null || :
            flashcp -v "$fw_path" "/dev/$mtd_dev"
        else
            flashcp -v -A "$fw_path" "/dev/$mtd_dev"
        fi
        sync
        reboot -f
    fi
}

# 1. Enforce private LAN access (IPv4 RFC1918/link-local + IPv6 FE80/10, FC00/7).
private_lan "${REMOTE_ADDR:-}" || respond '403 Forbidden' '{"error":"OTA updates are available on the private LAN only."}'

# 2. Enforce strict X-API-Key authentication matching /etc/thingino-api.key.
verify_api_key || respond '401 Unauthorized' '{"error":"Valid X-API-Key header required."}'

resolve_release_metadata

case "${REQUEST_METHOD:-}" in
    GET)
        [ "${QUERY_STRING:-}" = "info=1" ] || respond '400 Bad Request' '{"error":"Use info=1 to query OTA metadata."}'
        ota_ready="false"
        if has_flasher; then
            ota_ready="true"
        fi
        pinned_key_id=$(read_pinned_key_id)
        on_device_verifier="false"
        if has_pqc_verifier; then
            on_device_verifier="true"
        fi
        respond '200 OK' "{\"supported\":true,\"board\":\"$local_board\",\"version\":\"$local_version\",\"upstreamCommit\":\"$local_commit\",\"otaReady\":$ota_ready,\"pqSigning\":{\"algorithm\":\"hybrid-ed25519-ml-dsa-65\",\"pinnedKeyId\":\"$pinned_key_id\",\"onDeviceVerifier\":$on_device_verifier,\"antiRollback\":true}}"
        ;;
    POST)
        # Reject browser cross-origin or cross-site fetches.
        [ -z "${HTTP_ORIGIN:-}${HTTP_SEC_FETCH_SITE:-}" ] || respond '403 Forbidden' '{"error":"OTA updates must be sent from the local Cunea monitor."}'

        req_sha256=""
        req_board=""
        qs="${QUERY_STRING:-}"
        case "$qs" in
            ''|'&'*|*'&'|*'&&'*)
                respond '400 Bad Request' '{"error":"Missing or malformed sha256 and board query parameters."}'
                ;;
        esac

        set -f
        IFS='&'
        set -- $qs
        unset IFS
        set +f
        for pair do
            case "$pair" in
                sha256=*)
                    [ -z "$req_sha256" ] || respond '400 Bad Request' '{"error":"Duplicate sha256 parameter."}'
                    req_sha256="${pair#sha256=}"
                    ;;
                board=*)
                    [ -z "$req_board" ] || respond '400 Bad Request' '{"error":"Duplicate board parameter."}'
                    req_board="${pair#board=}"
                    ;;
                *)
                    respond '400 Bad Request' '{"error":"Unsupported query parameter."}'
                    ;;
            esac
        done

        valid_hex64 "$req_sha256" || respond '400 Bad Request' '{"error":"Invalid sha256 parameter; expected 64 hex characters."}'
        req_sha256=$(printf '%s' "$req_sha256" | tr 'A-F' 'a-f')

        valid_board_token "$req_board" || respond '400 Bad Request' '{"error":"Invalid or missing board parameter."}'

        if [ "$local_board" = "unknown" ] || [ "$req_board" != "$local_board" ]; then
            respond '409 Conflict' "{\"error\":\"Board mismatch; camera is $local_board, image targets $req_board.\"}"
        fi

        req_version="${HTTP_X_CUNEA_VERSION:-}"
        req_key_id="${HTTP_X_CUNEA_KEY_ID:-}"
        req_sig_ed25519="${HTTP_X_CUNEA_SIG_ED25519:-}"
        req_sig_mldsa65="${HTTP_X_CUNEA_SIG_MLDSA65:-}"
        req_filename="${HTTP_X_CUNEA_FILENAME:-}"

        if [ -n "$req_version" ]; then
            valid_semver "$req_version" || respond '400 Bad Request' '{"error":"Invalid X-Cunea-Version header; expected semantic version."}'
            if valid_semver "$local_version" && semver_lt "$req_version" "$local_version"; then
                respond '409 Conflict' "{\"error\":\"Rollback rejected: firmware $req_version is older than installed $local_version.\"}"
            fi
        fi

        if [ -n "$req_key_id" ]; then
            valid_key_id "$req_key_id" || respond '400 Bad Request' '{"error":"Invalid X-Cunea-Key-Id header."}'
        fi
        if [ -n "$req_filename" ]; then
            valid_filename "$req_filename" || respond '400 Bad Request' '{"error":"Invalid X-Cunea-Filename header."}'
        fi
        if [ -n "$req_sig_ed25519" ]; then
            valid_base64 "$req_sig_ed25519" 256 || respond '400 Bad Request' '{"error":"Invalid X-Cunea-Sig-Ed25519 header; expected base64."}'
        fi
        if [ -n "$req_sig_mldsa65" ]; then
            valid_base64 "$req_sig_mldsa65" 8192 || respond '400 Bad Request' '{"error":"Invalid X-Cunea-Sig-Mldsa65 header; expected base64."}'
        fi

        require_pqc=0
        if has_pqc_verifier || [ "${CUNEA_OTA_REQUIRE_PQC:-0}" = "1" ]; then
            require_pqc=1
        fi

        if [ "$require_pqc" -eq 1 ]; then
            if [ -z "$req_version" ] || [ -z "$req_key_id" ] || [ -z "$req_filename" ] \
                || [ -z "$req_sig_ed25519" ] || [ -z "$req_sig_mldsa65" ]; then
                respond '403 Forbidden' '{"error":"Post-quantum hybrid signature headers are required."}'
            fi
            if ! has_pqc_verifier; then
                respond '500 Internal Server Error' '{"error":"Post-quantum signature verifier is unavailable."}'
            fi
            if [ ! -f "$pubkey_file" ] || [ ! -r "$pubkey_file" ]; then
                respond '500 Internal Server Error' '{"error":"Pinned post-quantum public key file is unreadable."}'
            fi
        fi

        valid_uint "$min_bytes" && valid_uint "$max_bytes" || respond '500 Internal Server Error' '{"error":"Invalid OTA size bounds configuration."}'

        content_length="${CONTENT_LENGTH:-}"
        valid_uint "$content_length" || respond '400 Bad Request' '{"error":"Valid numeric Content-Length header required."}'

        if [ "$content_length" -gt "$max_bytes" ]; then
            respond '413 Payload Too Large' '{"error":"Firmware image exceeds maximum allowed size."}'
        fi
        if [ "$content_length" -lt "$min_bytes" ]; then
            respond '400 Bad Request' '{"error":"Firmware image is smaller than minimum allowed size."}'
        fi

        has_flasher || respond '500 Internal Server Error' '{"error":"No supported flash utility is available on this camera."}'

        mkdir "$lock_dir" 2>/dev/null || respond '409 Conflict' '{"error":"An OTA update is already in progress."}'
        cleanup_lock=1

        tmp_fw=$(mktemp "$tmp_dir/cunea-ota.XXXXXX") || respond '500 Internal Server Error' '{"error":"Failed to create OTA staging file."}'
        cleanup_tmp=1

        read_limit=$((content_length + 1))
        head -c "$read_limit" >"$tmp_fw" || respond '500 Internal Server Error' '{"error":"Failed to buffer firmware payload."}'

        actual_bytes=$(wc -c <"$tmp_fw" | tr -d '[:space:]')
        if ! valid_uint "$actual_bytes"; then
            respond '400 Bad Request' '{"error":"Empty or invalid firmware payload."}'
        fi
        if [ "$actual_bytes" -gt "$max_bytes" ]; then
            respond '413 Payload Too Large' '{"error":"Firmware payload exceeds maximum allowed size."}'
        fi
        if [ "$actual_bytes" -ne "$content_length" ]; then
            respond '400 Bad Request' '{"error":"Firmware payload size did not match Content-Length."}'
        fi

        actual_sha256=$(compute_sha256 "$tmp_fw") || respond '500 Internal Server Error' '{"error":"SHA-256 verification tool unavailable."}'
        valid_hex64 "$actual_sha256" || respond '500 Internal Server Error' '{"error":"Failed to compute SHA-256 digest."}'
        if [ "$actual_sha256" != "$req_sha256" ]; then
            respond '400 Bad Request' '{"error":"SHA-256 checksum mismatch; staged firmware deleted."}'
        fi

        pq_verified="false"
        if [ "$require_pqc" -eq 1 ]; then
            tmp_sig=$(mktemp "$tmp_dir/cunea-ota-sig.XXXXXX") || respond '500 Internal Server Error' '{"error":"Failed to create signature manifest file."}'
            printf '{"schema":"cunea-pq-sig/v1","algorithm":"hybrid-ed25519-ml-dsa-65","keyId":"%s","board":"%s","version":"%s","filename":"%s","size":%s,"sha256":"%s","signatures":{"ed25519":"%s","mlDsa65":"%s"}}\n' \
                "$req_key_id" "$local_board" "$req_version" "$req_filename" "$actual_bytes" "$actual_sha256" "$req_sig_ed25519" "$req_sig_mldsa65" >"$tmp_sig"
            verify_ok=0
            if valid_semver "$local_version"; then
                if "$pqc_verify_cmd" verify --file "$tmp_fw" --sig "$tmp_sig" --pub "$pubkey_file" --board "$local_board" --min-version "$local_version" >/dev/null 2>&1; then
                    verify_ok=1
                fi
            else
                if "$pqc_verify_cmd" verify --file "$tmp_fw" --sig "$tmp_sig" --pub "$pubkey_file" --board "$local_board" >/dev/null 2>&1; then
                    verify_ok=1
                fi
            fi
            rm -f "$tmp_sig"
            tmp_sig=""
            if [ "$verify_ok" -ne 1 ]; then
                rm -f "$tmp_fw"
                tmp_fw=""
                cleanup_tmp=0
                respond '403 Forbidden' '{"error":"Post-quantum hybrid signature verification failed; staged firmware deleted."}'
            fi
            pq_verified="true"
        fi

        ota_log="${CUNEA_OTA_LOG:-$tmp_dir/cunea-ota.log}"
        cleanup_tmp=0
        cleanup_lock=0
        (
            trap '' HUP
            trap 'rm -f "$tmp_fw"; rmdir "$lock_dir" 2>/dev/null || :' EXIT
            if [ -n "${CUNEA_OTA_FLASH_CMD:-}" ]; then
                "$CUNEA_OTA_FLASH_CMD" "$tmp_fw"
            elif command -v sysupgrade >/dev/null 2>&1; then
                sysupgrade -x "$tmp_fw"
            elif command -v mtd_write >/dev/null 2>&1; then
                mtd_write -r write "$tmp_fw" all
            elif command -v flashcp >/dev/null 2>&1; then
                flash_with_flashcp "$tmp_fw"
            fi
        ) </dev/null >"$ota_log" 2>&1 &

        respond '202 Accepted' "{\"ok\":true,\"status\":\"flashing\",\"board\":\"$local_board\",\"sha256\":\"$req_sha256\",\"bytes\":$actual_bytes,\"pqVerified\":$pq_verified}"
        ;;
    *)
        respond '405 Method Not Allowed' '{"error":"Method not allowed."}'
        ;;
esac
