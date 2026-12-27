#!/system/bin/sh
# DoctorStrong — patch_resolve.sh
# Shared resolver for the security-patch dates. Each partition (system, vendor,
# boot) has its own toggle and either Auto (from the active fingerprint) or a
# Manual YYYY-MM-DD date:
#   - toggle off        -> the fingerprint's own SECURITY_PATCH (no override)
#   - toggle on, auto   -> day 01 of the fingerprint month for system, vendor
#                          and boot (the PIF itself keeps its own full date;
#                          manual can select an exact day such as 05)
#   - toggle on, manual -> the custom valid YYYY-MM-DD date, used verbatim
# The same resolver feeds security_patch.txt, the real ro.* props and the
# TEESimulator config, so the three always agree.
#
# Source it, then:
#   . "$MODPATH/patch_resolve.sh"
#   SYS=$(pr_patch_resolve system "$FINGERPRINT_PATCH")

# Normalise to dotted YYYY-MM-DD. Accepts YYYY-MM-DD / YYYYMMDD (8 digits) and
# legacy YYYYMM / YYYY-MM (6 digits -> day 05). Rejects impossible calendar
# dates and out-of-range years so a bad manual value falls back to Auto.
pr_dot() {
    _raw=$(printf '%s' "$1" | tr -cd '0-9')
    case ${#_raw} in
        8) _y=$(printf '%s' "$_raw" | cut -c1-4)
           _m=$(printf '%s' "$_raw" | cut -c5-6)
           _d=$(printf '%s' "$_raw" | cut -c7-8) ;;
        6) _y=$(printf '%s' "$_raw" | cut -c1-4)
           _m=$(printf '%s' "$_raw" | cut -c5-6)
           _d=05 ;;
        *) return 0 ;;
    esac
    case "$_m" in 01|02|03|04|05|06|07|08|09|10|11|12) ;; *) unset _raw _y _m _d; return 0 ;; esac
    case "$_y" in [0-9][0-9][0-9][0-9]) ;; *) unset _raw _y _m _d; return 0 ;; esac
    [ "$_y" -ge 2000 ] && [ "$_y" -le 2100 ] || { unset _raw _y _m _d; return 0; }
    _mi=${_m#0}; _di=${_d#0}
    _leap=0
    if [ $((_y % 4)) -eq 0 ]; then
        [ $((_y % 100)) -ne 0 ] || [ $((_y % 400)) -eq 0 ] && _leap=1
    fi
    case "$_mi" in
        4|6|9|11) _max=30 ;;
        2) _max=$((28 + _leap)) ;;
        *) _max=31 ;;
    esac
    [ "$_di" -ge 1 ] 2>/dev/null && [ "$_di" -le "$_max" ] 2>/dev/null || { unset _raw _y _m _d _mi _di _leap _max; return 0; }
    printf '%s-%s-%s' "$_y" "$_m" "$_d"
    unset _raw _y _m _d _mi _di _leap _max
}

# First day of the same month: YYYY-MM-DD -> YYYY-MM-01.
pr_day01() {
    case "$1" in
        [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) printf '%s-01' "${1%-*}" ;;
        *) printf '%s' "$1" ;;
    esac
}

# pr_patch_resolve <system|vendor|boot> <fingerprint-date>
pr_patch_resolve() {
    _pr_part=$1
    _pr_base=$2
    _pr_out=$_pr_base
    _pr_toggle=""
    case "$_pr_part" in
        system) _pr_toggle=spoof_os_security_patch_level_property ;;
        vendor) _pr_toggle=spoof_vendor_security_patch_level_property ;;
        boot)   _pr_toggle=spoof_boot_security_patch_level_property ;;
        *) printf '%s' "$_pr_out"; unset _pr_part _pr_base _pr_out _pr_toggle; return 0 ;;
    esac
    if command -v as_on >/dev/null 2>&1 && as_on "$_pr_toggle" 2>/dev/null; then
        _pr_mode=""
        command -v as_get >/dev/null 2>&1 && _pr_mode=$(as_get "${_pr_part}_patch_mode" 2>/dev/null)
        _pr_manual=""
        if [ "$_pr_mode" = manual ]; then
            command -v as_get >/dev/null 2>&1 && _pr_manual=$(as_get "${_pr_part}_patch_date" 2>/dev/null)
            _pr_manual=$(pr_dot "$_pr_manual")
        fi
        if [ -n "$_pr_manual" ]; then
            _pr_out=$_pr_manual
        else
            _pr_out=$(pr_day01 "$_pr_base")
        fi
    fi
    printf '%s' "$_pr_out"
    unset _pr_part _pr_base _pr_out _pr_toggle _pr_mode _pr_manual
}
