#!/system/bin/sh
# DoctorStrong — property spoofing.
#
# Advanced → Property spoofing toggles four independent features, stored by
# as_store.sh (all default on; a user can switch any of them off):
#
#   spoof_system_properties
#       Spoof system build/boot/debug properties (verified boot, build tags/type/
#       fingerprint, vbmeta, adb/init markers). Does not touch security patches.
#   spoof_os_security_patch_level_property
#       Spoof the system patch: ro.build.version.security_patch and the system
#       line of security_patch.txt. Auto uses YYYY-MM-01 of the fingerprint month;
#       Manual uses the configured custom YYYY-MM-DD.
#   spoof_vendor_security_patch_level_property
#       Spoof the vendor patch: ro.vendor.build.security_patch and the vendor
#       line of security_patch.txt. Auto uses YYYY-MM-01 of the fingerprint month;
#       Manual uses the configured custom YYYY-MM-DD.
#   spoof_boot_security_patch_level_property
#       Spoof the boot line of security_patch.txt only. Auto uses YYYY-MM-01 of
#       the fingerprint month; Manual uses the configured custom YYYY-MM-DD.
#
# Usage:
#   sh property_spoof.sh early   # post-fs-data
#   sh property_spoof.sh late    # service, after boot_completed
#   sh property_spoof.sh apply   # WebUI toggle / Action (same as late)
#   sh property_spoof.sh patch   # hourly: re-pin patch props from PIF/config only
#
# The property values are only changed when a toggle is on. Turning one off
# takes effect after a reboot.

case "$0" in
    */*) MODPATH=$(cd "${0%/*}" 2>/dev/null && pwd) ;;
    *)   MODPATH="$PWD" ;;
esac
[ -f "$MODPATH/as_store.sh" ] || MODPATH=/data/adb/modules/tricky_store
CONFIG_DIR=/data/adb/tricky_store
# shellcheck source=/dev/null
[ -f "$MODPATH/as_store.sh" ] && . "$MODPATH/as_store.sh"
[ -f "$MODPATH/as_store.sh" ] || exit 0
[ -f "$MODPATH/patch_resolve.sh" ] && . "$MODPATH/patch_resolve.sh"

MODE="${1:-apply}"
case "$MODE" in
    early|late|apply|patch) ;;
    *) MODE=apply ;;
esac

# as_on reads as_get defaults, so a missing config line means off.
if ! as_on spoof_system_properties 2>/dev/null && \
   ! as_on spoof_os_security_patch_level_property 2>/dev/null && \
   ! as_on spoof_vendor_security_patch_level_property 2>/dev/null && \
   ! as_on spoof_boot_security_patch_level_property 2>/dev/null; then
    exit 0
fi
command -v resetprop >/dev/null 2>&1 || exit 0

# Rewrite a property only when it exists (empty = absent, as read by resetprop)
# and only when its value differs.
_ps_exists_set() {
    _ps_cur=$(resetprop "$1" 2>/dev/null)
    [ -n "$_ps_cur" ] || return 0
    [ "$_ps_cur" = "$2" ] && return 0
    if [ -n "$2" ]; then
        resetprop -n "$1" "$2" >/dev/null 2>&1 || :
    else
        resetprop -d "$1" >/dev/null 2>&1 || :
    fi
    return 0
}

# Force the value even if the property did not exist.
_ps_force_set() {
    _ps_cur=$(resetprop "$1" 2>/dev/null)
    [ "$_ps_cur" = "$2" ] && return 0
    resetprop -n "$1" "$2" >/dev/null 2>&1 || :
    return 0
}

# Delete only when present so repeated applies are idempotent.
_ps_delete() {
    _ps_cur=$(resetprop "$1" 2>/dev/null)
    [ -n "$_ps_cur" ] || return 0
    resetprop -d "$1" >/dev/null 2>&1 || :
    return 0
}

_ps_system_properties() {
    _ps_exists_set ro.secure 1
    _ps_exists_set ro.debuggable 0
    _ps_exists_set ro.adb.secure 1
    _ps_exists_set persist.sys.usb.config mtp
    _ps_exists_set ro.boot.verifiedbootstate green
    _ps_exists_set ro.boot.flash.locked 1
    _ps_exists_set ro.boot.veritymode enforcing
    _ps_exists_set ro.boot.avb_version 1.3
    _ps_exists_set ro.build.type user
    _ps_exists_set ro.build.tags release-keys
    _ps_exists_set ro.build.keys release-keys
    _ps_exists_set ro.allow.mock.location 0
    _ps_exists_set ro.boot.warranty_bit 0
    _ps_exists_set ro.warranty_bit 0
    _ps_exists_set ro.force.debuggable 0
    _ps_exists_set ro.secureboot.devicelock 1
    _ps_exists_set ro.secureboot.lockstate locked
    _ps_exists_set ro.is_ever_orange 0
    _ps_exists_set ro.bootmode normal
    _ps_exists_set vendor.boot.verifiedbootstate green
    _ps_exists_set ro.vendor.boot.warranty_bit 0
    _ps_exists_set ro.vendor.warranty_bit 0
    _ps_exists_set init.svc.adbd stopped
    _ps_exists_set init.svc_debug_pid.adbd ""

    # Fingerprint scrub (same replacement order).
    _ps_fp=$(resetprop ro.build.fingerprint 2>/dev/null)
    if [ -n "$_ps_fp" ]; then
        _ps_new=$(printf '%s\n' "$_ps_fp" | sed \
            -e 's/userdebug/user/g' \
            -e 's/test-keys/release-keys/g' \
            -e 's/eng//g' \
            -e 's/crdroid//g' \
            -e 's/lineage//g' \
            -e 's/evolution//g')
        _ps_exists_set ro.build.fingerprint "$_ps_new"
    fi

    # Realme
    _ps_exists_set ro.boot.realme.lockstate 1
    _ps_exists_set ro.boot.realmebootstate green

    # VBMeta chain
    _ps_slot=$(resetprop ro.boot.slot_suffix 2>/dev/null)
    _ps_blk=""
    for _ps_p in "/dev/block/by-name/vbmeta${_ps_slot}" \
                 /dev/block/by-name/vbmeta \
                 /dev/block/by-name/vbmeta_a \
                 /dev/block/by-name/vbmeta_b \
                 /dev/block/bootdevice/by-name/vbmeta; do
        [ -e "$_ps_p" ] && { _ps_blk=$_ps_p; break; }
    done
    if [ -n "$_ps_blk" ]; then
        _ps_sz=$(blockdev --getsize64 "$_ps_blk" 2>/dev/null | tr -cd '0-9')
        [ -n "$_ps_sz" ] && _ps_force_set ro.boot.vbmeta.size "$_ps_sz"
    fi
    _ps_force_set ro.boot.vbmeta.avb_version 1.3
    _ps_force_set ro.boot.vbmeta.hash_alg sha256
    _ps_force_set ro.boot.vbmeta.device_state locked
    _ps_force_set ro.boot.vbmeta.invalidate_on_error yes
    _ps_force_set vendor.boot.vbmeta.device_state locked

    # Newer Pixel props that betray an unlocked/erroring boot chain.
    _ps_delete ro.boot.verifiedbooterror
    _ps_delete ro.boot.verifyerrorpart
    _ps_delete vendor.boot.verifyerrorpart
    _ps_delete vendor.boot.verifiedbooterror
    _ps_delete crashrecovery.rescue_boot_count
    _ps_delete service.adb.root
    _ps_delete service.adb.tcp.port

    # Android 16+: sys.oem_unlock_allowed is a tell when present.
    _ps_sdk=$(resetprop ro.build.version.sdk 2>/dev/null | tr -cd '0-9')
    while :; do
        case "$_ps_sdk" in
            0[0-9]*) _ps_sdk=${_ps_sdk#0} ;;
            *) break ;;
        esac
    done
    if [ -n "$_ps_sdk" ] && [ "$_ps_sdk" -ge 36 ] 2>/dev/null; then
        _ps_delete sys.oem_unlock_allowed
    else
        _ps_exists_set sys.oem_unlock_allowed 0
    fi

    # KernelSU resetprop supports the property-area rebuild. Magisk's resetprop
    # does not advertise --force, so skip there instead of failing.
    if resetprop --help 2>/dev/null | grep -q -- '--force'; then
        resetprop -c --force >/dev/null 2>&1 || :
    fi
}

# PIF date from the active fingerprint (same precedence as sync_patch.sh).
_ps_pif_date() {
    for _ps_f in "$MODPATH/custom.pif.prop" "$MODPATH/pif.prop" \
                 "$CONFIG_DIR/custom.pif.prop" "$CONFIG_DIR/pif.prop"; do
        [ -s "$_ps_f" ] || continue
        _ps_v=$(grep -m1 '^SECURITY_PATCH=' "$_ps_f" 2>/dev/null | cut -d= -f2- | tr -d ' "\r')
        command -v pr_dot >/dev/null 2>&1 && _ps_v=$(pr_dot "$_ps_v" 2>/dev/null)
        [ -n "$_ps_v" ] || continue
        case "$_ps_v" in
            19[0-9][0-9]-*|20[0-1][0-9]-*) continue ;;
        esac
        printf '%s' "$_ps_v"; unset _ps_f _ps_v; return 0
    done
    unset _ps_f _ps_v
    return 1
}

_ps_os_patch() {
    _ps_base=$(_ps_pif_date 2>/dev/null) || _ps_base=""
    _ps_val=$(pr_patch_resolve system "$_ps_base" 2>/dev/null)
    case "$_ps_val" in
        [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) _ps_exists_set ro.build.version.security_patch "$_ps_val" ;;
    esac
    unset _ps_base _ps_val
}

_ps_vendor_patch() {
    _ps_base=$(_ps_pif_date 2>/dev/null) || _ps_base=""
    _ps_val=$(pr_patch_resolve vendor "$_ps_base" 2>/dev/null)
    case "$_ps_val" in
        [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) _ps_exists_set ro.vendor.build.security_patch "$_ps_val" ;;
    esac
    unset _ps_base _ps_val
}

if [ "$MODE" = patch ]; then
    as_on spoof_os_security_patch_level_property 2>/dev/null && _ps_os_patch
    as_on spoof_vendor_security_patch_level_property 2>/dev/null && _ps_vendor_patch
    exit 0
fi

if as_on spoof_system_properties 2>/dev/null; then
    _ps_system_properties
    # Set after vold settles so the encrypted transition still reaches vendor
    # init triggers after vold has settled.
    [ "$MODE" = early ] || _ps_exists_set ro.crypto.state encrypted
fi
as_on spoof_os_security_patch_level_property 2>/dev/null && _ps_os_patch
as_on spoof_vendor_security_patch_level_property 2>/dev/null && _ps_vendor_patch
exit 0
