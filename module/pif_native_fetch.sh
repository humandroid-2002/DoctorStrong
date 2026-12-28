#!/system/bin/sh
# DoctorStrong — install a bundled tested Pixel fingerprint.
#
# The module ships locally tested Pixel props under pifs/ (kodiak, cubs,
# grizzly, bluejay, felix, tangorpro, yogi) and installs one without any network
# crawl: the files are updated with releases, so there is no runtime fetch to fail
# or go stale between builds.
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
# the complete identity and enforce its spoof flags. The bundled patch date is
# used exactly as shipped — never replaced with a date derived from the clock.
cp -f "$SRC" "$W/pif.prop" 2>/dev/null
grep -q '^FINGERPRINT=' "$W/pif.prop" 2>/dev/null || { log "bundled fingerprint has no identity."; exit 1; }

_SP=$(sed -n 's/^SECURITY_PATCH=//p' "$W/pif.prop" 2>/dev/null | head -1 | tr -d ' \t\r"')
[ -z "$_SP" ] && _SP=$(sed -n 's/^ro\.build\.version\.security_patch=//p' "$W/pif.prop" 2>/dev/null | head -1 | tr -d ' \t\r"')
[ -n "$_SP" ] || { log "bundled fingerprint has no security patch."; unset _SP; exit 1; }
grep -q '^SECURITY_PATCH=' "$W/pif.prop" 2>/dev/null || printf 'SECURITY_PATCH=%s\n' "$_SP" >> "$W/pif.prop"
unset _SP

mkdir -p "$CONFIG_DIR"
engine_install_pif "$W/pif.prop" || { log "$ENGINE could not install the fingerprint."; exit 1; }
# Hand the engine-normalized prop to the config copy too (important after a
# wipe/reinstall); never overwrite the enforced copy with the raw source.
[ -s "$MODPATH/pif.prop" ] && cp -f "$MODPATH/pif.prop" "$TARGET" 2>/dev/null

log "installed tested Pixel fingerprint ($ENGINE): $(grep '^FINGERPRINT=' "$MODPATH/pif.prop" 2>/dev/null | cut -d= -f2-)"
log "security patch: $(grep '^SECURITY_PATCH=' "$MODPATH/pif.prop" 2>/dev/null | cut -d= -f2-)"
exit 0
