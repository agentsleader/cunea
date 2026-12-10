#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf 'Usage: %s root@camera.local\n' "$0" >&2
    exit 2
fi
case "$1" in root@*) host=${1#root@} ;; *) host= ;; esac
case "$host" in ''|-*|*[!a-zA-Z0-9.-]*) printf 'Enter root@ followed by the camera address.\n' >&2; exit 2 ;; esac

src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
archive=$(mktemp "${TMPDIR:-/tmp}/cunea-pair.XXXXXX")
trap 'rm -f "$archive"' EXIT
trap 'exit 1' HUP INT TERM
COPYFILE_DISABLE=1 tar -C "$src" -cf "$archive" cunea-pair-button cunea-pair.cgi

ssh -T "$1" "$(cat <<'REMOTE'
set -eu
umask 077
config=/etc/thingino-button.conf
service=/etc/init.d/S15thingino-button
button=/usr/sbin/cunea-pair-button
cgi=/var/www/x/cunea-pair.cgi
[ -f "$config" ] && [ -x "$service" ] && [ -d /var/www/x ] || {
    printf 'Thingino button service or Web UI not found.\n' >&2
    exit 1
}

stage=$(mktemp -d /run/cunea-pair-install.XXXXXX)
new_config=
new_button=
new_cgi=
new_backup=
trap 'rm -rf "$stage"; rm -f "${new_config:-$stage/config}" "${new_button:-$stage/button}" "${new_cgi:-$stage/cgi}" "${new_backup:-$stage/backup}"' EXIT
trap 'exit 1' HUP INT TERM
tar -xf - -C "$stage"
sh -n "$stage/cunea-pair-button"
sh -n "$stage/cunea-pair.cgi"
new_config=$(mktemp "$config.XXXXXX")
awk '
    /^# cunea-pair-start$/ { if (inside) exit 1; inside = 1; next }
    /^# cunea-pair-end$/ { if (!inside) exit 1; inside = 0; next }
    !inside { print }
    END { if (inside) exit 1 }
' "$config" >"$new_config"
cat >>"$new_config" <<'BLOCK'
# cunea-pair-start
KEY_ENTER TIMED_FIRE 2 play /usr/share/sounds/chime_2.opus
KEY_ENTER TIMED 2 /usr/sbin/cunea-pair-button
# cunea-pair-end
BLOCK

backup=$config.cunea-pair.bak
if [ ! -f "$backup" ]; then
    new_backup=$(mktemp "$backup.XXXXXX")
    cp -p "$config" "$new_backup"
    ln "$new_backup" "$backup" 2>/dev/null || [ -f "$backup" ]
fi
new_button=$(mktemp "$button.XXXXXX")
new_cgi=$(mktemp "$cgi.XXXXXX")
cat "$stage/cunea-pair-button" >"$new_button"
cat "$stage/cunea-pair.cgi" >"$new_cgi"
chmod 755 "$new_button" "$new_cgi"
chmod 644 "$new_config"
mv -f "$new_button" "$button"
mv -f "$new_cgi" "$cgi"
mv -f "$new_config" "$config"
"$service" restart
printf 'Button pairing installed. Hold SETUP for 2 seconds, then release.\n'
REMOTE
)" <"$archive"
