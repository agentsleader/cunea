#!/bin/sh
# Buildroot post-build hook for Cunea Slim-Thingino.
# Hardens permissions, wires 2-second button pairing, disables Thingino OSD
# watermarks in raptor.conf, strips outbound notification/cloud helpers, and
# patches WebUI session.sh against cookie path traversal.
set -eu
umask 022

TARGET_DIR="${1:-}"
if [ -z "$TARGET_DIR" ] || [ ! -d "$TARGET_DIR" ]; then
    printf 'Usage: %s <target-dir>\n' "$0" >&2
    exit 2
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
FIRMWARE_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
PIN_FILE="$FIRMWARE_DIR/UPSTREAM_PIN"

UPSTREAM_REPO="https://github.com/themactep/thingino-firmware.git"
UPSTREAM_COMMIT="e76c6dc"
DEFAULT_BOARD="wyze_cam4_t41nq_os04d10_atbm6062s"

if [ -r "$PIN_FILE" ]; then
    while IFS='=' read -r k v; do
        case "$k" in
            UPSTREAM_REPO) [ -n "$v" ] && UPSTREAM_REPO="$v" ;;
            UPSTREAM_COMMIT) [ -n "$v" ] && UPSTREAM_COMMIT="$v" ;;
            DEFAULT_BOARD) [ -n "$v" ] && DEFAULT_BOARD="$v" ;;
        esac
    done <"$PIN_FILE"
fi

BOARD_NAME="${CAMERA:-${BOARD:-$DEFAULT_BOARD}}"

# 1. Enforce strict file permissions on baked-in Cunea scripts and configs.
for exec_rel in \
    var/www/x/cunea-pair.cgi \
    var/www/x/cunea-p2p.cgi \
    var/www/x/cunea-ota.cgi \
    usr/sbin/cunea-pair-button \
    usr/sbin/cunea-p2p-agent.sh \
    etc/init.d/S96cunea-p2p \
    etc/init.d/S97cunea-firstboot; do
    if [ -f "$TARGET_DIR/$exec_rel" ]; then
        chmod 755 "$TARGET_DIR/$exec_rel"
    fi
done

for cfg_rel in \
    etc/mdns.d/cunea-eye.service \
    etc/cunea-release \
    etc/cunea-ota-root.pub.json; do
    if [ -f "$TARGET_DIR/$cfg_rel" ]; then
        chmod 644 "$TARGET_DIR/$cfg_rel"
    fi
done

if [ -f "$TARGET_DIR/etc/thingino-api.key" ]; then
    chmod 600 "$TARGET_DIR/etc/thingino-api.key"
fi

# Ensure pinned Post-Quantum root public key exists in TARGET_DIR with 0644 mode.
mkdir -p "$TARGET_DIR/etc"
if [ ! -f "$TARGET_DIR/etc/cunea-ota-root.pub.json" ]; then
    if [ -f "$FIRMWARE_DIR/keys/cunea-release-root.pub.json" ]; then
        cp -f "$FIRMWARE_DIR/keys/cunea-release-root.pub.json" "$TARGET_DIR/etc/cunea-ota-root.pub.json"
    else
        printf 'ERROR: Missing pinned PQ root public key: %s/keys/cunea-release-root.pub.json\n' "$FIRMWARE_DIR" >&2
        exit 1
    fi
fi
chmod 644 "$TARGET_DIR/etc/cunea-ota-root.pub.json"

# 2. Wire 2-second physical button pairing while preserving factory reset holds.
wire_button_conf() {
    conf_path="$1"
    [ -f "$conf_path" ] || return 0
    tmp_conf=$(mktemp "$conf_path.XXXXXX")
    awk '
        /^# cunea-pair-start$/ { if (inside) exit 1; inside = 1; next }
        /^# cunea-pair-end$/ { if (!inside) exit 1; inside = 0; next }
        !inside { print }
        END { if (inside) exit 1 }
    ' "$conf_path" >"$tmp_conf"
    cat >>"$tmp_conf" <<'BLOCK'
# cunea-pair-start
KEY_ENTER TIMED_FIRE 2 play /usr/share/sounds/chime_2.opus
KEY_ENTER TIMED 2 /usr/sbin/cunea-pair-button
# cunea-pair-end
BLOCK
    chmod 644 "$tmp_conf"
    mv -f "$tmp_conf" "$conf_path"
}

wire_button_conf "$TARGET_DIR/etc/thingino-button.conf"
wire_button_conf "$TARGET_DIR/etc/button.conf"

# 3. Pre-configure zero-watermark OSD defaults in /etc/raptor.conf (Privacy Mode kept).
RAPTOR_CONF="$TARGET_DIR/etc/raptor.conf"
if [ -f "$RAPTOR_CONF" ]; then
    tmp_raptor=$(mktemp "$RAPTOR_CONF.XXXXXX")
    awk '
        BEGIN { section = ""; in_target = 0; wrote_visible = 0 }
        /^[[:space:]]*\[[^]]+\]/ {
            if (in_target && !wrote_visible) {
                print "visible = false"
            }
            section = $0
            sub(/^[[:space:]]*\[/, "", section)
            sub(/\].*$/, "", section)
            in_target = (section == "osd.logo" || section == "osd.camera" || section == "osd.uptime" || section == "osd.timestamp")
            wrote_visible = 0
            print
            next
        }
        in_target && /^[[:space:]#]*visible[[:space:]]*=/ {
            if (!wrote_visible) {
                print "visible = false"
                wrote_visible = 1
            }
            next
        }
        { print }
        END {
            if (in_target && !wrote_visible) {
                print "visible = false"
            }
        }
    ' "$RAPTOR_CONF" >"$tmp_raptor"
    chmod 644 "$tmp_raptor"
    mv -f "$tmp_raptor" "$RAPTOR_CONF"
fi

# 4. Strip third-party outbound notification/cloud helper binaries installed via transitive deps.
for helper in \
    send2email \
    send2ftp \
    send2gotify \
    send2gphotos \
    send2mqtt \
    send2ntfy \
    send2pushover \
    send2telegram \
    send2termbin \
    send2webhook \
    tell; do
    rm -f "$TARGET_DIR/usr/sbin/$helper" "$TARGET_DIR/usr/bin/$helper"
done

# 5. Harden WebUI session.sh against session cookie path traversal (strict 32-hex validation).
SESSION_SH="$TARGET_DIR/var/www/x/session.sh"
if [ -f "$SESSION_SH" ] && ! grep -q 'cunea_valid_session_id' "$SESSION_SH" 2>/dev/null; then
    tmp_sess=$(mktemp "$SESSION_SH.XXXXXX")
    awk '
        BEGIN { injected = 0 }
        /^SESSION_DIR=/ && !injected {
            print
            print ""
            print "cunea_valid_session_id() {"
            print "\t[ \"${#1}\" -eq 32 ] || return 1"
            print "\tcase \"$1\" in *[!0-9a-f]*) return 1 ;; esac"
            print "\treturn 0"
            print "}"
            injected = 1
            next
        }
        /^validate_session\(\)/ {
            print
            print "\tcunea_valid_session_id \"${1:-}\" || return 1"
            next
        }
        /^get_session_data\(\)/ {
            print
            print "\tcunea_valid_session_id \"${1:-}\" || return 1"
            next
        }
        /^delete_session\(\)/ {
            print
            print "\tcunea_valid_session_id \"${1:-}\" || return 1"
            next
        }
        { print }
    ' "$SESSION_SH" >"$tmp_sess"
    chmod 644 "$tmp_sess"
    mv -f "$tmp_sess" "$SESSION_SH"
fi

# 6. Stamp clean /etc/cunea-release metadata.
mkdir -p "$TARGET_DIR/etc"
cat >"$TARGET_DIR/etc/cunea-release" <<EOF
CUNEA_FIRMWARE_NAME="Cunea Slim-Thingino"
CUNEA_FIRMWARE_VERSION="0.1.0"
UPSTREAM_REPO="$UPSTREAM_REPO"
UPSTREAM_COMMIT="$UPSTREAM_COMMIT"
BOARD="$BOARD_NAME"
EOF
chmod 644 "$TARGET_DIR/etc/cunea-release"
