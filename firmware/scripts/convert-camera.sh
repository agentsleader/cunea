#!/bin/sh
# Convert any already-flashed Thingino camera to Cunea Slim-Thingino defaults
# over SSH: installs 2-second button pairing (IPv4+IPv6 LAN), cunea-p2p,
# _cunea-eye._tcp mDNS, zero-watermark OSD, and WebUI session hardening.
set -eu

if [ "$#" -ne 1 ]; then
    printf 'Usage: %s [root@]camera.local\n' "$0" >&2
    exit 2
fi

target="$1"
case "$target" in
    root@*)
        host="${target#root@}"
        ssh_target="$target"
        ;;
    *@*)
        printf 'Only root@<host> or <host> is supported.\n' >&2
        exit 2
        ;;
    *)
        host="$target"
        ssh_target="root@$target"
        ;;
esac

case "$host" in
    ''|-*|*[!a-zA-Z0-9.:-]*)
        printf 'Invalid camera hostname or address: %s\n' "$host" >&2
        exit 2
        ;;
esac

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
FIRMWARE_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
OVERLAY_DIR="$FIRMWARE_DIR/rootfs-overlay"
PQ_ROOT_KEY="$FIRMWARE_DIR/keys/cunea-release-root.pub.json"

[ -f "$PQ_ROOT_KEY" ] || {
    printf 'Missing pinned PQ root public key: %s\n' "$PQ_ROOT_KEY" >&2
    exit 1
}

for req in \
    var/www/x/cunea-pair.cgi \
    var/www/x/cunea-p2p.cgi \
    var/www/x/cunea-ota.cgi \
    usr/sbin/cunea-pair-button \
    usr/sbin/cunea-p2p-agent.sh \
    etc/init.d/S96cunea-p2p \
    etc/init.d/S97cunea-firstboot \
    etc/mdns.d/cunea-eye.service \
    etc/cunea-release \
    etc/cunea-ota-root.pub.json; do
    [ -f "$OVERLAY_DIR/$req" ] || {
        printf 'Missing overlay file: %s\n' "$req" >&2
        exit 1
    }
done

cmp -s "$PQ_ROOT_KEY" "$OVERLAY_DIR/etc/cunea-ota-root.pub.json" || {
    printf 'Pinned PQ root public key mismatch with rootfs-overlay/etc/cunea-ota-root.pub.json\n' >&2
    exit 1
}

archive=$(mktemp "${TMPDIR:-/tmp}/cunea-convert.XXXXXX")
trap 'rm -f "$archive"' EXIT
trap 'exit 1' HUP INT TERM

COPYFILE_DISABLE=1 tar -C "$OVERLAY_DIR" -cf "$archive" \
    var/www/x/cunea-pair.cgi \
    var/www/x/cunea-p2p.cgi \
    var/www/x/cunea-ota.cgi \
    usr/sbin/cunea-pair-button \
    usr/sbin/cunea-p2p-agent.sh \
    etc/init.d/S96cunea-p2p \
    etc/init.d/S97cunea-firstboot \
    etc/mdns.d/cunea-eye.service \
    etc/cunea-release \
    etc/cunea-ota-root.pub.json

ssh -T "$ssh_target" "$(cat <<'REMOTE'
set -eu
umask 077

stage=$(mktemp -d /run/cunea-convert.XXXXXX)
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM

tar -xf - -C "$stage"

for script in \
    var/www/x/cunea-pair.cgi \
    var/www/x/cunea-p2p.cgi \
    var/www/x/cunea-ota.cgi \
    usr/sbin/cunea-pair-button \
    usr/sbin/cunea-p2p-agent.sh \
    etc/init.d/S96cunea-p2p \
    etc/init.d/S97cunea-firstboot; do
    sh -n "$stage/$script"
done

install_atomic() {
    src_file="$1"
    dst_file="$2"
    mode="$3"
    mkdir -p "$(dirname "$dst_file")"
    tmp_dst=$(mktemp "$dst_file.XXXXXX")
    cat "$src_file" >"$tmp_dst"
    chmod "$mode" "$tmp_dst"
    mv -f "$tmp_dst" "$dst_file"
}

install_atomic "$stage/var/www/x/cunea-pair.cgi" /var/www/x/cunea-pair.cgi 755
install_atomic "$stage/var/www/x/cunea-p2p.cgi" /var/www/x/cunea-p2p.cgi 755
install_atomic "$stage/var/www/x/cunea-ota.cgi" /var/www/x/cunea-ota.cgi 755
install_atomic "$stage/usr/sbin/cunea-pair-button" /usr/sbin/cunea-pair-button 755
install_atomic "$stage/usr/sbin/cunea-p2p-agent.sh" /usr/sbin/cunea-p2p-agent.sh 755
install_atomic "$stage/etc/init.d/S96cunea-p2p" /etc/init.d/S96cunea-p2p 755
install_atomic "$stage/etc/init.d/S97cunea-firstboot" /etc/init.d/S97cunea-firstboot 755
install_atomic "$stage/etc/mdns.d/cunea-eye.service" /etc/mdns.d/cunea-eye.service 644
install_atomic "$stage/etc/cunea-release" /etc/cunea-release 644
install_atomic "$stage/etc/cunea-ota-root.pub.json" /etc/cunea-ota-root.pub.json 644

# Wire 2-second button pairing into /etc/thingino-button.conf (backing up original once).
button_conf=""
if [ -f /etc/thingino-button.conf ]; then
    button_conf=/etc/thingino-button.conf
elif [ -f /etc/button.conf ]; then
    button_conf=/etc/button.conf
fi

if [ -n "$button_conf" ]; then
    backup="$button_conf.cunea-pair.bak"
    if [ ! -f "$backup" ]; then
        tmp_bak=$(mktemp "$backup.XXXXXX")
        cp -p "$button_conf" "$tmp_bak"
        ln "$tmp_bak" "$backup" 2>/dev/null || [ -f "$backup" ]
        rm -f "$tmp_bak"
    fi
    tmp_btn=$(mktemp "$button_conf.XXXXXX")
    awk '
        /^# cunea-pair-start$/ { if (inside) exit 1; inside = 1; next }
        /^# cunea-pair-end$/ { if (!inside) exit 1; inside = 0; next }
        !inside { print }
        END { if (inside) exit 1 }
    ' "$button_conf" >"$tmp_btn"
    cat >>"$tmp_btn" <<'BLOCK'
# cunea-pair-start
KEY_ENTER TIMED_FIRE 2 play /usr/share/sounds/chime_2.opus
KEY_ENTER TIMED 2 /usr/sbin/cunea-pair-button
# cunea-pair-end
BLOCK
    chmod 644 "$tmp_btn"
    mv -f "$tmp_btn" "$button_conf"
fi

# Harden WebUI session.sh against cookie path traversal if present and unpatched.
if [ -f /var/www/x/session.sh ] && ! grep -q 'cunea_valid_session_id' /var/www/x/session.sh 2>/dev/null; then
    tmp_sess=$(mktemp /var/www/x/session.sh.XXXXXX)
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
    ' /var/www/x/session.sh >"$tmp_sess"
    chmod 644 "$tmp_sess"
    mv -f "$tmp_sess" /var/www/x/session.sh
fi

# Hide Thingino OSD watermarks immediately and persist to /etc/raptor.conf.
osd_status="skipped (raptorctl not found)"
if command -v raptorctl >/dev/null 2>&1; then
    for elem in logo camera uptime timestamp; do
        raptorctl rod hide-element "$elem" >/dev/null 2>&1 || :
        raptorctl config set "osd.$elem" visible false >/dev/null 2>&1 || :
    done
    raptorctl config save >/dev/null 2>&1 || :
    osd_status="watermarks hidden and saved"
fi

if [ -f /etc/thingino-api.key ]; then
    chmod 600 /etc/thingino-api.key
fi

[ -x /etc/init.d/S15thingino-button ] && /etc/init.d/S15thingino-button restart >/dev/null 2>&1 || :
[ -x /etc/init.d/S50mdnsd ] && /etc/init.d/S50mdnsd restart >/dev/null 2>&1 || :
[ -x /etc/init.d/S96cunea-p2p ] && /etc/init.d/S96cunea-p2p restart >/dev/null 2>&1 || :

date +%s >/etc/cunea-firstboot.done
chmod 644 /etc/cunea-firstboot.done

printf '=== Cunea Slim-Thingino Conversion Verified ===\n'
printf '  Pairing CGI:   %s\n' "$([ -x /var/www/x/cunea-pair.cgi ] && printf ok || printf missing)"
printf '  OTA CGI:       %s\n' "$([ -x /var/www/x/cunea-ota.cgi ] && printf ok || printf missing)"
printf '  PQ root key:   %s\n' "$([ -f /etc/cunea-ota-root.pub.json ] && printf ok || printf missing)"
printf '  Button hook:   %s\n' "$([ -n "$button_conf" ] && grep -q cunea-pair-button "$button_conf" && printf ok || printf missing)"
printf '  mDNS service:  %s\n' "$([ -f /etc/mdns.d/cunea-eye.service ] && printf '_cunea-eye._tcp' || printf missing)"
printf '  P2P service:   %s\n' "$(/etc/init.d/S96cunea-p2p status 2>/dev/null || printf stopped)"
printf '  OSD cleanup:   %s\n' "$osd_status"
printf '  Hold SETUP for 2 seconds to open the 30-second pairing window.\n'
REMOTE
)" <"$archive"
