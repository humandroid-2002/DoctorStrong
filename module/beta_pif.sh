#!/system/bin/sh
# DoctorStrong — beta_pif.sh
# Browse the bundled Pixel QPR3 Beta 5.1 fingerprints (pifs/, shipped with the
# module) and hand a chosen one to import_pif.sh. No network: the picker lists
# what the zip ships, so it can never show a banned Canary identity again.
# The WebUI calls:
#   sh beta_pif.sh list        -> one device codename per line (e.g. "kodiak")
#   sh beta_pif.sh get <code>  -> import the bundled <code>.pif.prop; prints
#                                 import_pif.sh's "OK" or "ERR: <reason>".
#
# The chosen beta is a complete custom.pif.prop, so import_pif.sh records it as a
# custom pif (name + brand/model shown in the WebUI / Action, auto-fetch off).

case "$0" in
    */*) MODPATH=$(cd "${0%/*}" 2>/dev/null && pwd) ;;
    *)   MODPATH="$PWD" ;;
esac
[ -z "$MODPATH" ] && MODPATH="$PWD"
[ -f "$MODPATH/as_store.sh" ] && . "$MODPATH/as_store.sh"

case "${1:-}" in
    list)
        # The QPR3 Beta 5.1 props ship with the module. Listing is local: no
        # API call, and no banned Canary identities.
        for _f in "$MODPATH/pifs/"*.pif.prop; do
            [ -s "$_f" ] || continue
            basename "$_f" .pif.prop
        done | sort
        ;;
    get)
        _code=$(printf '%s' "$2" | tr -cd 'A-Za-z0-9_')
        [ -n "$_code" ] || { echo "ERR: bad name"; exit 1; }
        _src="$MODPATH/pifs/$_code.pif.prop"
        [ -s "$_src" ] || { echo "ERR: unknown fingerprint"; exit 1; }
        if ! grep -q '^FINGERPRINT=' "$_src" 2>/dev/null; then
            echo "ERR: not a fingerprint file"; exit 1
        fi
        # Fork-format props already carry spoofVendingFinger=1, the flag that
        # makes Play Store see the same Pixel identity as DroidGuard.
        sh "$MODPATH/import_pif.sh" "$_src"
        ;;
    meta)
        # "<code> <patch> <sdk>" per bundled fingerprint, for the picker rows.
        for _f in "$MODPATH/pifs/"*.pif.prop; do
            [ -s "$_f" ] || continue
            _c=$(basename "$_f" .pif.prop)
            _p=$(sed -n 's/^SECURITY_PATCH=//p' "$_f" 2>/dev/null | head -1 | tr -d '\r')
            _s=$(sed -n 's/^DEVICE_INITIAL_SDK_INT=//p' "$_f" 2>/dev/null | head -1 | tr -d '\r')
            printf '%s %s %s\n' "$_c" "${_p:-?}" "${_s:-?}"
        done | sort
        ;;
    *)
        echo "usage: beta_pif.sh list | get <codename> | meta"; exit 1
        ;;
esac
