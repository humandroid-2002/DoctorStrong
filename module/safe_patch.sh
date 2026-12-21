#!/system/bin/sh
# DoctorStrong — optional rolling "safe" security patch.
#
# Off by default: the attested patch follows the fingerprint. When the user
# opts in, the safe date comes from the device clock — the previous calendar
# month, day 05 — and rolls forward by itself. Clamping lowers a newer
# fingerprint's patch to that date; it can disagree with the fingerprint and
# drop the verdict on strict devices, which is why it is not the default.
#
#   safe_patch_date          -> YYYY-MM-DD for the safe month
#   safe_patch_clamp DATE    -> DATE if not newer than safe, else safe date
#                               (input unchanged when safe mode is off)
#   safe_patch_ok            -> 0 only when safe mode is enabled (default off)
#   safe_patch_rewrite FILE  -> with safe mode on, rewrite SECURITY_PATCH /
#                               *.security_patch down to the safe date; no-op
#                               when safe mode is off
#
# `patch_pin` (config, empty by default) overrides the computed safe date and
# implies a deliberate user choice when saved from the WebUI.

safe_patch_date() {
    _sp_pin=""
    if command -v as_get >/dev/null 2>&1; then
        _sp_pin=$(as_get patch_pin 2>/dev/null)
    fi
    case "$_sp_pin" in
        ????-??-??) printf '%s\n' "$_sp_pin"; unset _sp_pin; return 0 ;;
        ??????????) printf '%s-%s-%s\n' "$(printf '%s' "$_sp_pin" | cut -c1-4)" \
            "$(printf '%s' "$_sp_pin" | cut -c5-6)" "$(printf '%s' "$_sp_pin" | cut -c7-8)"
            unset _sp_pin; return 0 ;;
    esac
    unset _sp_pin

    _sp_today=$(date '+%Y-%m-%d' 2>/dev/null)
    case "$_sp_today" in ????-??-??) ;; *) _sp_today="" ;; esac
    if [ -n "$_sp_today" ]; then
        _sp_y=${_sp_today%%-*}
        _sp_r=${_sp_today#*-}
        _sp_m=${_sp_r%%-*}
        _sp_m=${_sp_m#0}
        case "$_sp_m" in ''|*[!0-9]*) _sp_m=0 ;; esac
        _sp_y=${_sp_y#0}
        [ -n "$_sp_y" ] || _sp_y=0
        case "$_sp_y" in *[!0-9]*) _sp_y=0 ;; esac
        # RTC-less devices boot at 1970/1971 until the modem/NTP sets the
        # clock; clamping against that bogus date would rewrite every pif
        # to 19xx-xx-05. Report "unknown" (empty) instead — callers skip
        # clamping and the next run after time sync clamps normally.
        if [ "$_sp_y" -lt 2024 ] || [ "$_sp_m" -lt 1 ] || [ "$_sp_m" -gt 12 ]; then
            unset _sp_today _sp_y _sp_r _sp_m
            return 1
        fi
        if [ "$_sp_m" -le 1 ]; then
            _sp_m=12; _sp_y=$((_sp_y - 1))
        else
            _sp_m=$((_sp_m - 1))
        fi
    else
        unset _sp_today
        return 1
    fi
    printf '%04d-%02d-05\n' "$_sp_y" "$_sp_m"
    unset _sp_today _sp_y _sp_r _sp_m
}

safe_patch_ok() {
    if command -v as_on >/dev/null 2>&1; then
        as_on safe_patch
    else
        return 1
    fi
}

safe_patch_clamp() {
    _sp_in="$1"
    safe_patch_ok || { printf '%s\n' "$_sp_in"; unset _sp_in; return 0; }
    [ -n "$_sp_in" ] || { safe_patch_date; unset _sp_in; return 0; }
    _sp_safe=$(safe_patch_date)
    case "$_sp_safe" in ????-??-??) ;; *)
        printf '%s\n' "$_sp_in"; unset _sp_in _sp_safe; return 0 ;;
    esac
    _sp_digits=$(printf '%s' "$_sp_in" | tr -cd '0-9')
    if [ ${#_sp_digits} -eq 8 ]; then
        _sp_dot="$(printf '%s' "$_sp_digits" | cut -c1-4)-$(printf '%s' "$_sp_digits" | cut -c5-6)-$(printf '%s' "$_sp_digits" | cut -c7-8)"
    else
        _sp_dot="$_sp_in"
    fi
    case "$_sp_dot" in ????-??-??) ;; *)
        printf '%s\n' "$_sp_in"; unset _sp_in _sp_safe _sp_digits _sp_dot; return 0 ;;
    esac
    _sp_first=$(printf '%s\n%s\n' "$_sp_dot" "$_sp_safe" | LC_ALL=C sort | head -n1)
    printf '%s\n' "$_sp_first"
    unset _sp_in _sp_safe _sp_digits _sp_dot _sp_first
}

safe_patch_rewrite() {
    safe_patch_ok || return 0
    _sp_f="$1"
    [ -s "$_sp_f" ] || return 0
    _sp_old=$(sed -n 's/^SECURITY_PATCH=//p; s/^[^=]*\.security_patch=//p' "$_sp_f" 2>/dev/null | head -1 | tr -d ' \t\r"'\''')
    [ -n "$_sp_old" ] || return 0
    _sp_new=$(safe_patch_clamp "$_sp_old")
    [ "$_sp_new" = "$_sp_old" ] && { unset _sp_f _sp_old _sp_new; return 0; }
    _sp_tmp="$_sp_f.as.$$"
    while IFS= read -r _sp_line || [ -n "$_sp_line" ]; do
        case "$_sp_line" in
            SECURITY_PATCH=*) printf 'SECURITY_PATCH=%s\n' "$_sp_new" ;;
            *'.security_patch='*)
                _sp_key=${_sp_line%%=*}
                printf '%s=%s\n' "$_sp_key" "$_sp_new"
                unset _sp_key ;;
            *) printf '%s\n' "$_sp_line" ;;
        esac
    done < "$_sp_f" > "$_sp_tmp" && mv -f "$_sp_tmp" "$_sp_f" 2>/dev/null
    rm -f "$_sp_tmp" 2>/dev/null
    unset _sp_f _sp_old _sp_new _sp_tmp _sp_line
    return 0
}
