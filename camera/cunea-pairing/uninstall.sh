#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf 'Usage: %s root@camera.local\n' "$0" >&2
    exit 2
fi
case "$1" in root@*) host=${1#root@} ;; *) host= ;; esac
case "$host" in ''|-*|*[!a-zA-Z0-9.-]*) printf 'Enter root@ followed by the camera address.\n' >&2; exit 2 ;; esac

ssh -nT "$1" "$(cat <<'REMOTE'
set -eu
config=/etc/thingino-button.conf
service=/etc/init.d/S15thingino-button

if [ -f "$config" ]; then
    new_config=$(mktemp "$config.XXXXXX")
    trap 'rm -f "$new_config"' EXIT
    trap 'exit 1' HUP INT TERM
    awk '
        /^# cunea-pair-start$/ { if (inside) exit 1; inside = 1; next }
        /^# cunea-pair-end$/ { if (!inside) exit 1; inside = 0; next }
        !inside { print }
        END { if (inside) exit 1 }
    ' "$config" >"$new_config"
    if grep -qx '# cunea-pair-start' "$config"; then
        chmod 644 "$new_config"
        mv -f "$new_config" "$config"
    fi
fi
rm -f /var/www/x/cunea-pair.cgi /usr/sbin/cunea-pair-button
if [ -x "$service" ]; then "$service" restart; fi
rm -f /run/cunea-pair-window
printf 'Button pairing removed.\n'
REMOTE
)"
