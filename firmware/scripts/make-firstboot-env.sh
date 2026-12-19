#!/bin/sh
# Generate a validated cunea-firstboot.env file to drop onto a camera SD card
# (FAT32 root: /mnt/mmcblk0p1/cunea-firstboot.env). S97cunea-firstboot parses
# it safely without sourcing/eval and shreds it immediately after applying.
set -eu
umask 077

usage() {
    cat >&2 <<'EOF'
Usage: make-firstboot-env.sh --hostname <name> [options]

Options:
  --hostname <name>     Camera hostname (lowercase letters, digits, hyphens; 1-63 chars)
  --ssid <ssid>         Optional Wi-Fi network name (1-32 printable ASCII chars)
  --pass-stdin          Read optional Wi-Fi passphrase from stdin (1 line, 8-63 chars)
  --relay-url <url>     Optional wss:// blind relay URL (enables cunea-p2p)
  --out <path>          Output file path (default: ./cunea-firstboot.env)
  -h, --help            Show this help message
EOF
    exit 2
}

FB_HOSTNAME=""
FB_SSID=""
FB_PASS=""
FB_RELAY_URL=""
OUT_PATH="./cunea-firstboot.env"
READ_PASS_STDIN=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --hostname)
            [ "$#" -ge 2 ] || usage
            FB_HOSTNAME="$2"
            shift 2
            ;;
        --ssid)
            [ "$#" -ge 2 ] || usage
            FB_SSID="$2"
            shift 2
            ;;
        --pass-stdin)
            READ_PASS_STDIN=1
            shift
            ;;
        --relay-url)
            [ "$#" -ge 2 ] || usage
            FB_RELAY_URL="$2"
            shift 2
            ;;
        --out)
            [ "$#" -ge 2 ] || usage
            OUT_PATH="$2"
            shift 2
            ;;
        -h|--help)
            usage
            ;;
        *)
            printf 'Unknown option: %s\n' "$1" >&2
            usage
            ;;
    esac
done

[ -n "$FB_HOSTNAME" ] || {
    printf 'ERROR: --hostname is required.\n' >&2
    usage
}

len="${#FB_HOSTNAME}"
if [ "$len" -lt 1 ] || [ "$len" -gt 63 ]; then
    printf 'ERROR: hostname must be 1-63 characters.\n' >&2
    exit 2
fi
case "$FB_HOSTNAME" in
    -*|*-|*[!a-z0-9-]*)
        printf 'ERROR: hostname must contain only lowercase a-z, 0-9, and hyphens.\n' >&2
        exit 2
        ;;
esac

if [ -n "$FB_SSID" ]; then
    ssid_len="${#FB_SSID}"
    if [ "$ssid_len" -lt 1 ] || [ "$ssid_len" -gt 32 ]; then
        printf 'ERROR: --ssid must be 1-32 characters.\n' >&2
        exit 2
    fi
    case "$FB_SSID" in
        *[\"\'\`\$\\\;\&\|\<\>\(\)\{\}]*)
            printf 'ERROR: --ssid contains unsupported shell metacharacters.\n' >&2
            exit 2
            ;;
    esac
    cleaned=$(printf '%s' "$FB_SSID" | tr -cd '\040-\176')
    [ "$cleaned" = "$FB_SSID" ] || {
        printf 'ERROR: --ssid must be printable ASCII.\n' >&2
        exit 2
    }
fi

if [ "$READ_PASS_STDIN" -eq 1 ]; then
    IFS= read -r FB_PASS || FB_PASS=""
    FB_PASS=$(printf '%s' "$FB_PASS" | tr -d '\r')
    pass_len="${#FB_PASS}"
    if [ "$pass_len" -lt 8 ] || [ "$pass_len" -gt 63 ]; then
        printf 'ERROR: Wi-Fi passphrase must be 8-63 characters.\n' >&2
        exit 2
    fi
    cleaned_pass=$(printf '%s' "$FB_PASS" | tr -cd '\040-\176')
    [ "$cleaned_pass" = "$FB_PASS" ] || {
        printf 'ERROR: Wi-Fi passphrase must be printable ASCII.\n' >&2
        exit 2
    }
fi

if [ -n "$FB_RELAY_URL" ]; then
    case "$FB_RELAY_URL" in
        wss://?*)
            rest="${FB_RELAY_URL#wss://}"
            case "$rest" in
                ''|/*|*[!a-zA-Z0-9._:/?%=+-]*)
                    printf 'ERROR: --relay-url must be a valid wss:// URL.\n' >&2
                    exit 2
                    ;;
            esac
            ;;
        *)
            printf 'ERROR: --relay-url must start with wss://.\n' >&2
            exit 2
            ;;
    esac
fi

out_dir=$(dirname "$OUT_PATH")
mkdir -p "$out_dir"
tmp_out=$(mktemp "$OUT_PATH.XXXXXX")
trap 'rm -f "$tmp_out"' EXIT
trap 'exit 1' HUP INT TERM

{
    printf '# Cunea Slim-Thingino first-boot configuration\n'
    printf '# Copy to the root of your camera microSD card. Deleted automatically on boot.\n'
    printf 'CUNEA_HOSTNAME=%s\n' "$FB_HOSTNAME"
    if [ -n "$FB_SSID" ]; then
        printf 'CUNEA_WIFI_SSID=%s\n' "$FB_SSID"
    fi
    if [ -n "$FB_PASS" ]; then
        printf 'CUNEA_WIFI_PASS=%s\n' "$FB_PASS"
    fi
    if [ -n "$FB_RELAY_URL" ]; then
        printf 'CUNEA_ENABLE_P2P=1\n'
        printf 'CUNEA_RELAY_URL=%s\n' "$FB_RELAY_URL"
    fi
} >"$tmp_out"

chmod 600 "$tmp_out"
mv -f "$tmp_out" "$OUT_PATH"
printf 'Wrote %s (mode 0600). Copy to the camera SD card root before first boot.\n' "$OUT_PATH"
