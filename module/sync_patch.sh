#!/system/bin/sh
# DoctorStrong — keep the security patch level consistent across:
#   1. /data/adb/tricky_store/security_patch.txt — the partition dates
#      TEESimulator stamps into the keystore hardware attestation.
#   2. The PIF wildcard `*.security_patch` PIF's zygisk hook reports to apps.
#   3. The real ro.build/ro.vendor security_patch properties (boot/apply).
#   4. TEESimulator's config.json (via teesim_gen_config after this script).
#
# Source of truth for Auto: the SECURITY_PATCH=YYYY-MM-DD line from the active
# pif file. Each partition follows patch_resolve.sh:
#   - toggle off       -> fingerprint date, no override
#   - toggle on, auto  -> YYYY-MM-01 for system, vendor and boot; the PIF file
#                         itself keeps its own fingerprint SECURITY_PATCH date
#   - toggle on, manual-> custom valid YYYY-MM-DD, verbatim
#
# Usage:
#   sh sync_patch.sh         # write security_patch.txt + pif wildcard
#   sh sync_patch.sh boot    # also apply the real system/vendor properties

case "$0" in
    */*) MODPATH=$(cd "${0%/*}" 2>/dev/null && pwd) ;;
    *)   MODPATH="$PWD" ;;
esac
[ -z "$MODPATH" ] && MODPATH="$PWD"
CONFIG_DIR=/data/adb/tricky_store
[ -f "$MODPATH/as_store.sh" ] && . "$MODPATH/as_store.sh"
[ -f "$MODPATH/patch_resolve.sh" ] && . "$MODPATH/patch_resolve.sh"
MODE="${1:-}"

# --- find the dotted patch (YYYY-MM-DD) from a pif file -------------------
# The engine's ACTIVE pif lives in the module dir ($MODPATH): engine_install_pif
# writes custom.pif.prop (Fork) / pif.prop (inject-s) there for every source —
# auto-fetch, beta pick and Import alike. The $CONFIG_DIR copies are secondary:
# $CONFIG_DIR/pif.prop is only the last *auto-fetch* written by pif_native_fetch,
# so after an Import / beta pick it is STALE (a different device + patch) and must
# NOT win, or the attested patch (and the RS /data/adb/pif.prop below) would come
# from the old auto-fetch instead of the imported fingerprint. Module dir first.
SP=""
SRC=""
for f in "$MODPATH/custom.pif.prop" "$MODPATH/pif.prop" \
         "$CONFIG_DIR/custom.pif.prop" "$CONFIG_DIR/pif.prop"; do
    [ -s "$f" ] || continue
    SP=$(grep -m1 '^SECURITY_PATCH=' "$f" | cut -d= -f2- | tr -d ' "'\''\r')
    command -v pr_dot >/dev/null 2>&1 && SP=$(pr_dot "$SP" 2>/dev/null)
    [ -n "$SP" ] || continue
    # Skip stale epoch garbage (e.g. 1971-02-05 from the empty-patch era):
    # a later healthy copy wins, else the getprop fallback below applies
    # instead of poisoning security_patch.txt and /data/adb/pif.prop.
    case "$SP" in 19[0-9][0-9]-*|20[0-1][0-9]-*) SP=""; continue ;; esac
    [ -n "$SP" ] && { SRC="$f"; break; }
done
# fall back to whatever the device already reports
if [ -z "$SP" ]; then
    SP=$(getprop ro.build.version.security_patch 2>/dev/null)
    command -v pr_dot >/dev/null 2>&1 && SP=$(pr_dot "$SP" 2>/dev/null)
fi
[ -n "$SP" ] || exit 1
DOT="$SP"

# Resolve each partition with the shared helper.
if command -v pr_patch_resolve >/dev/null 2>&1; then
    SYS=$(pr_patch_resolve system "$DOT")
    VEN=$(pr_patch_resolve vendor "$DOT")
    BOOT=$(pr_patch_resolve boot "$DOT")
else
    SYS="$DOT"; VEN="$DOT"; BOOT="$DOT"
fi

mkdir -p "$CONFIG_DIR"

# --- 1. TEE attestation patch levels (TrickyStore / TEESimulator-RS) --------
printf 'system=%s\nvendor=%s\nboot=%s\n' "$SYS" "$VEN" "$BOOT" > "$CONFIG_DIR/security_patch.txt"

# --- 2. PIF wildcard prop: spoof ro.*.security_patch to the system date ----
# A single `*.security_patch=<date>` line makes PIF's zygisk hook report the
# patch to every app (this is what GMS / Play Integrity reads).
for pf in "$MODPATH/custom.pif.prop" "$MODPATH/pif.prop" \
          "$CONFIG_DIR/custom.pif.prop" "$CONFIG_DIR/pif.prop"; do
    [ -f "$pf" ] || continue
    if grep -qE '^[#]?\*\.security_patch=' "$pf"; then
        sed -i "s|^[#]\?\*\.security_patch=.*|*.security_patch=$SYS|" "$pf"
    else
        printf '*.security_patch=%s\n' "$SYS" >> "$pf"
    fi
done

# --- 3. TEESimulator-RS global PIF copy ------------------------------------
# Teesimulator's PatchLevelManager watches /data/adb/pif.prop. Keep it equal to
# the active pif (with the wildcard just refreshed). On the other engines this
# would just be a stray world-readable copy, so clear any stale one.
if grep -q '^ATTEST=tee$' "$MODPATH/attest.sh" 2>/dev/null; then
    if [ -n "$SRC" ] && [ "$SRC" != "/data/adb/pif.prop" ]; then
        cp -f "$SRC" /data/adb/pif.prop 2>/dev/null && chmod 644 /data/adb/pif.prop 2>/dev/null
    else
        rm -f /data/adb/pif.prop 2>/dev/null
    fi
else
    rm -f /data/adb/pif.prop 2>/dev/null
fi

# --- 4. real system/vendor props (boot only, needs resetprop) --------------
# property_spoof.sh sets these too; doing it here keeps Action/import/doctor
# paths consistent when only sync_patch runs. Boot has no Android property.
_wp() {   # _wp PROP VALUE — set the prop to VALUE exactly
    _p="$1"; _v="$2"
    cur=$(resetprop "$_p" 2>/dev/null)
    [ -n "$cur" ] || return 0
    [ "$cur" = "$_v" ] || resetprop -n "$_p" "$_v"
}
if [ "$MODE" = "boot" ] && command -v resetprop >/dev/null 2>&1; then
    if as_on spoof_os_security_patch_level_property 2>/dev/null; then
        _wp ro.build.version.security_patch        "$SYS"
        _wp ro.system.build.version.security_patch "$SYS"
    fi
    if as_on spoof_vendor_security_patch_level_property 2>/dev/null; then
        _wp ro.vendor.build.security_patch "$VEN"
    fi
fi

echo "$SYS"
