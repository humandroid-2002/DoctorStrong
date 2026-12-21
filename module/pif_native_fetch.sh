#!/system/bin/sh
# DoctorStrong — install a bundled tested Pixel fingerprint.
#
# The module ships locally tested Pixel c2612 props under pifs/ (kodiak, cubs,
# grizzly, bluejay, felix, tangorpro) and installs one without any network crawl:
# the files are updated with releases, so there is no runtime fetch to fail or go
# stale between builds.
#
# Default: pifs/kodiak.pif.prop (Pixel 11 Pro XL). AS_PIF overrides the
# codename for experiments.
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
# Fallback for an incompletely flashed module (safe_patch.sh missing): safe
# mode is unavailable (off by default) and an empty patch still gets the
# previous-month date so the engine never receives an empty SECURITY_PATCH.
if ! command -v safe_patch_clamp >/dev/null 2>&1; then
    safe_patch_date() {
        _fb_now=$(date '+%Y-%m-%d' 2>/dev/null)
        case "$_fb_now" in ????-??-??) ;; *) unset _fb_now; return 1 ;; esac
        _fb_y=${_fb_now%%-*}
        _fb_r=${_fb_now#*-}
        _fb_m=${_fb_r%%-*}
        _fb_m=${_fb_m#0}
        case "$_fb_m" in ''|*[!0-9]*) _fb_m=0 ;; esac
        case "$_fb_y" in ''|*[!0-9]*) _fb_y=0 ;; esac
        if [ "$_fb_y" -lt 2024 ] || [ "$_fb_m" -lt 1 ] || [ "$_fb_m" -gt 12 ]; then
            unset _fb_now _fb_y _fb_r _fb_m; return 1
        fi
        if [ "$_fb_m" -le 1 ]; then _fb_m=12; _fb_y=$((_fb_y - 1)); else _fb_m=$((_fb_m - 1)); fi
        printf '%04d-%02d-05\n' "$_fb_y" "$_fb_m"
        unset _fb_now _fb_y _fb_r _fb_m
    }
    safe_patch_ok() { return 1; }
    safe_patch_rewrite() { return 0; }
    safe_patch_clamp() { printf '%s\n' "$1"; }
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
[ -n "$SRC" ] || { log "no bundled tested Pixel fingerprint found."; exit 1; }

# Keep the full source file (ro.*, BRAND, ID, ...) so the engine can preserve
# the complete identity and enforce its spoof flags. The optional safe-patch
# clamp is the only rewrite here, and only when the user enabled it.
cp -f "$SRC" "$W/pif.prop" 2>/dev/null
grep -q '^FINGERPRINT=' "$W/pif.prop" 2>/dev/null || { log "bundled fingerprint has no identity."; exit 1; }

if safe_patch_ok; then
    safe_patch_rewrite "$W/pif.prop"
fi
_SP=$(sed -n 's/^SECURITY_PATCH=//p' "$W/pif.prop" 2>/dev/null | head -1 | tr -d ' \t\r"')
[ -z "$_SP" ] && _SP=$(sed -n 's/^ro\.build\.version\.security_patch=//p' "$W/pif.prop" 2>/dev/null | head -1 | tr -d ' \t\r"')
# An incomplete bundled file with no patch at all falls back to the rolling
# previous-month date; a real SECURITY_PATCH is kept as shipped when safe is off.
[ -z "$_SP" ] && _SP=$(safe_patch_date 2>/dev/null)
if [ -n "$_SP" ]; then
    grep -q '^SECURITY_PATCH=' "$W/pif.prop" 2>/dev/null || printf 'SECURITY_PATCH=%s\n' "$_SP" >> "$W/pif.prop"
fi
unset _SP

mkdir -p "$CONFIG_DIR"
engine_install_pif "$W/pif.prop" || { log "$ENGINE could not install the fingerprint."; exit 1; }
# Hand the engine-normalized prop to the config copy too (important after a
# wipe/reinstall); never overwrite the enforced copy with the raw source.
[ -s "$MODPATH/pif.prop" ] && cp -f "$MODPATH/pif.prop" "$TARGET" 2>/dev/null

log "installed tested Pixel fingerprint ($ENGINE): $(grep '^FINGERPRINT=' "$MODPATH/pif.prop" 2>/dev/null | cut -d= -f2-)"
log "security patch: $(grep '^SECURITY_PATCH=' "$MODPATH/pif.prop" 2>/dev/null | cut -d= -f2-)"
exit 0
