#!/system/bin/sh
# DoctorStrong — install a bundled Pixel QPR3 Beta 5.1 fingerprint.
#
# The old Canary identities (bluejay / oriole / raven, `CANARY/ZP11.…`) have
# been banned for Play Integrity. Fetching the newest one only replaces a
# working print with a rejected one, so the module now ships the public
# `Pixel-A17-QPR3-Beta5.1-Props` set under pifs/ and installs one locally —
# no network crawl, no stale build IDs, nothing to go banned at the next
# hourly refresh.
#
# Default: pifs/kodiak.pif.prop (Pixel 11 Pro XL), the print the community
# confirmed working. AS_PIF overrides the codename for experiments.
#
# Exit codes:
#   0  bundled fingerprint installed
#   1  no usable bundled fingerprint (broken install)

CONFIG_DIR=/data/adb/tricky_store
TARGET="$CONFIG_DIR/pif.prop"

log() { echo "pif_native_fetch: $*"; }

SELF_DIR=$(cd "${0%/*}" 2>/dev/null && pwd)
[ -z "$SELF_DIR" ] && SELF_DIR=/data/adb/modules/tricky_store
MODPATH="$SELF_DIR"

if [ -f "$SELF_DIR/engine.sh" ]; then
    . "$SELF_DIR/engine.sh"
else
    log "engine.sh missing — cannot install a fingerprint."; exit 1
fi
[ -f "$SELF_DIR/as_store.sh" ] && . "$SELF_DIR/as_store.sh" && as_init
[ -f "$SELF_DIR/safe_patch.sh" ] && . "$SELF_DIR/safe_patch.sh"
# Fallback: an incompletely flashed module (safe_patch.sh missing) must never
# leave SECURITY_PATCH empty. Same rolling previous-month rule, inline.
if ! command -v safe_patch_clamp >/dev/null 2>&1; then
    safe_patch_date() {
        _fb_now=$(date '+%Y-%m-%d' 2>/dev/null)
        case "$_fb_now" in ????-??-??) ;; *) printf '2026-11-05\n'; unset _fb_now; return 0 ;; esac
        _fb_y=${_fb_now%%-*}
        _fb_r=${_fb_now#*-}
        _fb_m=${_fb_r%%-*}
        _fb_m=${_fb_m#0}
        case "$_fb_m" in ''|*[!0-9]*) _fb_m=0 ;; esac
        case "$_fb_y" in ''|*[!0-9]*) _fb_y=2026 ;; esac
        if [ "$_fb_m" -le 1 ]; then _fb_m=12; _fb_y=$((_fb_y - 1)); else _fb_m=$((_fb_m - 1)); fi
        printf '%04d-%02d-05\n' "$_fb_y" "$_fb_m"
        unset _fb_now _fb_y _fb_r _fb_m
    }
    safe_patch_ok() { return 0; }
    safe_patch_clamp() {
        _fb_in="$1"
        [ -n "$_fb_in" ] || { safe_patch_date; unset _fb_in; return 0; }
        _fb_safe=$(safe_patch_date)
        _fb_d=$(printf '%s' "$_fb_in" | tr -cd '0-9')
        if [ ${#_fb_d} -eq 8 ]; then
            _fb_dot="$(printf '%s' "$_fb_d" | cut -c1-4)-$(printf '%s' "$_fb_d" | cut -c5-6)-$(printf '%s' "$_fb_d" | cut -c7-8)"
        else
            _fb_dot="$_fb_in"
        fi
        case "$_fb_dot" in ????-??-??) ;; *)
            printf '%s\n' "$_fb_in"; unset _fb_in _fb_safe _fb_d _fb_dot; return 0 ;; esac
        printf '%s\n%s\n' "$_fb_dot" "$_fb_safe" | LC_ALL=C sort | head -n1
        unset _fb_in _fb_safe _fb_d _fb_dot
    }
    safe_patch_rewrite() {
        _fb_f="$1"
        [ -s "$_fb_f" ] || return 0
        _fb_old=$(sed -n 's/^SECURITY_PATCH=//p; s/^[^=]*\.security_patch=//p' "$_fb_f" 2>/dev/null | head -1 | tr -d ' \t\r"')
        [ -n "$_fb_old" ] || return 0
        _fb_new=$(safe_patch_clamp "$_fb_old")
        [ "$_fb_new" = "$_fb_old" ] && { unset _fb_f _fb_old _fb_new; return 0; }
        _fb_tmp="$_fb_f.as.$$"
        while IFS= read -r _fb_line || [ -n "$_fb_line" ]; do
            case "$_fb_line" in
                SECURITY_PATCH=*) printf 'SECURITY_PATCH=%s\n' "$_fb_new" ;;
                *'.security_patch='*) printf '%s=%s\n' "${_fb_line%%=*}" "$_fb_new" ;;
                *) printf '%s\n' "$_fb_line" ;;
            esac
        done < "$_fb_f" > "$_fb_tmp" && mv -f "$_fb_tmp" "$_fb_f" 2>/dev/null
        rm -f "$_fb_tmp" 2>/dev/null
        unset _fb_f _fb_old _fb_new _fb_tmp _fb_line
        return 0
    }
fi

W="$CONFIG_DIR/.pif_native.$$"
mkdir -p "$W" || { log "cannot create work dir."; exit 1; }
trap 'rm -rf "$W"' EXIT
trap 'rm -rf "$W"; exit 143' TERM
trap 'rm -rf "$W"; exit 130' INT

PIF_CODE="${AS_PIF:-kodiak}"
SRC=""
for cand in \
    "$SELF_DIR/pifs/$PIF_CODE.pif.prop" \
    "$SELF_DIR/pifs/kodiak.pif.prop" \
    "$SELF_DIR/pif_fallback_1.prop" \
    "$SELF_DIR/pif_fallback_2.prop"; do
    if [ -s "$cand" ] && grep -q '^FINGERPRINT=google/' "$cand" 2>/dev/null; then
        SRC="$cand"; break
    fi
done
[ -n "$SRC" ] || { log "no bundled QPR3 fingerprint found."; exit 1; }

# Keep only the canonical identity keys. The engine adapter appends the spoof
# flags its own zygisk reads, so a source file's own spoof* lines are dropped.
grep -E '^(MANUFACTURER|MODEL|FINGERPRINT|PRODUCT|DEVICE|SECURITY_PATCH|DEVICE_INITIAL_SDK_INT)=' \
    "$SRC" > "$W/identity.prop" 2>/dev/null
grep -q '^FINGERPRINT=' "$W/identity.prop" || { log "bundled fingerprint has no identity."; exit 1; }

# Hold the patch one month behind the device clock (2026-11-05 in December
# 2026) and roll it forward by itself; never emit a current-month patch.
safe_patch_rewrite "$W/identity.prop"
_SP=$(grep -m1 '^SECURITY_PATCH=' "$W/identity.prop" 2>/dev/null | cut -d= -f2-)
[ -z "$_SP" ] && _SP=$(safe_patch_date)
_SP=$(safe_patch_clamp "$_SP")
sed -i "s|^SECURITY_PATCH=.*|SECURITY_PATCH=$_SP|" "$W/identity.prop" 2>/dev/null || {
    grep -v '^SECURITY_PATCH=' "$W/identity.prop" > "$W/identity.new" 2>/dev/null
    printf 'SECURITY_PATCH=%s\n' "$_SP" >> "$W/identity.new" 2>/dev/null
    mv -f "$W/identity.new" "$W/identity.prop" 2>/dev/null
}
unset _SP

mkdir -p "$CONFIG_DIR"
engine_install_pif "$W/identity.prop" || { log "$ENGINE could not install the fingerprint."; exit 1; }
cp -f "$W/identity.prop" "$TARGET" 2>/dev/null

log "installed QPR3 fingerprint ($ENGINE): $(grep '^FINGERPRINT=' "$W/identity.prop" | cut -d= -f2-)"
log "security patch: $(grep '^SECURITY_PATCH=' "$W/identity.prop" | cut -d= -f2-)"
exit 0
