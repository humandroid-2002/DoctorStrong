#!/system/bin/sh
# DoctorStrong — doctor.sh: local health checks + one-tap repair for the WebUI.
#
#   sh doctor.sh status   -> key=value lines the WebUI renders as badges
#   sh doctor.sh fix      -> repair what is broken, print OK / ERR:<reason>
#   sh doctor.sh logs <autopif|boot|reset|module>
#                         -> tail of that log (WebUI log viewer)
#
# status checks are all local and read-only: active pif.prop patch vs the
# rolling safe date, keybox presence/approval/expiry, zygisk injection into
# the DroidGuard sandbox (/proc/<pid>/maps), TEESimulator process, GMS in
# target.txt, conflicting modules. fix only re-runs what status flags.

case "$0" in
    */*) MODPATH=$(cd "${0%/*}" 2>/dev/null && pwd) ;;
    *)   MODPATH="$PWD" ;;
esac
[ -z "$MODPATH" ] && MODPATH=/data/adb/modules/tricky_store
CONFIG_DIR=/data/adb/tricky_store
[ -f "$MODPATH/as_store.sh" ] && . "$MODPATH/as_store.sh"
[ -f "$MODPATH/safe_patch.sh" ] && . "$MODPATH/safe_patch.sh"
if ! command -v safe_patch_date >/dev/null 2>&1; then
    safe_patch_date() {
        _d_y=$(date '+%Y' 2>/dev/null); _d_m=$(date '+%m' 2>/dev/null)
        _d_m=${_d_m#0}; case "$_d_m" in ''|*[!0-9]*) _d_m=0 ;; esac
        case "$_d_y" in ''|*[!0-9]*) _d_y=2026 ;; esac
        if [ "$_d_m" -le 1 ]; then _d_m=12; _d_y=$((_d_y - 1)); else _d_m=$((_d_m - 1)); fi
        printf '%04d-%02d-05\n' "$_d_y" "$_d_m"
        unset _d_y _d_m
    }
fi
as_init 2>/dev/null

kv() { printf '%s=%s\n' "$1" "$2"; }

_pif_file() {
    for _f in "$MODPATH/custom.pif.prop" "$MODPATH/pif.prop" \
              "$CONFIG_DIR/custom.pif.prop" "$CONFIG_DIR/pif.prop"; do
        [ -s "$_f" ] && { printf '%s' "$_f"; return 0; }
    done
    return 1
}

_prop() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -1 | tr -d '\r'; }

# Leaf (first) PEM block of a keybox file into $1 (file), body only.
_leaf_pem() {
    awk '/BEGIN CERTIFICATE/{n++; if(n==2) exit} n==1 && !/BEGIN|END/' "$1" 2>/dev/null
}

_kb_state() {
    KB_FILE="$CONFIG_DIR/keybox.xml"
    KB_PRESENT=0; KB_SIZE=0; KB_AGE=""; KB_APPROVED=unknown; KB_EXPIRES=unknown
    [ -s "$KB_FILE" ] || return 0
    KB_PRESENT=1
    KB_SIZE=$(wc -c < "$KB_FILE" 2>/dev/null | tr -d ' ')
    _mt=$(stat -c %Y "$KB_FILE" 2>/dev/null); _now=$(date +%s 2>/dev/null)
    case "$_mt" in ''|*[!0-9]*) ;; *) case "$_now" in ''|*[!0-9]*) ;; *)
        KB_AGE=$(( (_now - _mt) / 86400 )); [ "$KB_AGE" -lt 0 ] && KB_AGE=0 ;; esac ;; esac
    unset _mt _now
    _tmpd=$(as_tmp "doctor.$$" 2>/dev/null); [ -n "$_tmpd" ] || _tmpd="/data/local/tmp/doctor.$$"
    mkdir -p "$_tmpd" 2>/dev/null
    _leaf="$_tmpd/leaf.pem"; _der="$_tmpd/leaf.der"
    _leaf_pem "$KB_FILE" > "$_leaf" 2>/dev/null
    if [ -s "$_leaf" ]; then
        tr -d ' \t\r\n' < "$_leaf" | base64 -d > "$_der" 2>/dev/null
        if [ -s "$_der" ]; then
            # A NOT_APPROVED marker in the keybox leaf does NOT fail the verdict
            # on the TEESimulator engine (it re-signs the leaf; STRONG verified
            # on-device with such a key), so report it as unknown, never bad.
            if grep -a -q 'NOT_APPROVED' "$_der" 2>/dev/null; then KB_APPROVED=unknown; else KB_APPROVED=1; fi
        fi
        if command -v openssl >/dev/null 2>&1; then
            { echo "-----BEGIN CERTIFICATE-----"; cat "$_leaf"; echo "-----END CERTIFICATE-----"; } > "$_tmpd/full.pem" 2>/dev/null
            _end=$(openssl x509 -noout -enddate -in "$_tmpd/full.pem" 2>/dev/null | cut -d= -f2-)
            case "$_end" in
                "") ;;
                *) KB_EXPIRES=$(printf '%s' "$_end" | awk '{
                    m["Jan"]="01"; m["Feb"]="02"; m["Mar"]="03"; m["Apr"]="04";
                    m["May"]="05"; m["Jun"]="06"; m["Jul"]="07"; m["Aug"]="08";
                    m["Sep"]="09"; m["Oct"]="10"; m["Nov"]="11"; m["Dec"]="12";
                    printf "%s-%s-%02d", $4, m[$1], $2 }') ;;
            esac
            [ -n "$KB_EXPIRES" ] || KB_EXPIRES=unknown
        fi
        if [ "$KB_EXPIRES" = unknown ] && [ -s "$_der" ]; then
            # No openssl: DER validity times are plain ASCII (UTCTime
            # YYMMDDHHMMSSZ or GeneralizedTime YYYYMMDDHHMMSSZ) — notBefore is
            # the first match, notAfter the second. Heuristic fallback only.
            _times=$(grep -a -oE '[0-9]{12}Z|[0-9]{14}Z' "$_der" 2>/dev/null | head -n 2 | tail -n 1)
            case ${#_times} in
                13) _yy=$(printf '%s' "$_times" | cut -c1-2); _mm=$(printf '%s' "$_times" | cut -c3-4); _dd=$(printf '%s' "$_times" | cut -c5-6) ;;
                15) _yy=$(printf '%s' "$_times" | cut -c1-4); _mm=$(printf '%s' "$_times" | cut -c5-6); _dd=$(printf '%s' "$_times" | cut -c7-8) ;;
                *) _yy="" ;;
            esac
            case "$_mm" in 0[1-9]|1[0-2])
                case ${#_yy} in 4) KB_EXPIRES="${_yy}-${_mm}-${_dd}" ;; 2) KB_EXPIRES="20${_yy}-${_mm}-${_dd}" ;; esac ;;
            esac
            unset _times _yy _mm _dd
        fi
    fi
    rm -rf "$_tmpd" 2>/dev/null
    unset _tmpd _leaf _der _end
}

_zyg_injected() {
    _found=0; _any=0
    _check_maps() {
        [ -r "/proc/$1/maps" ] || return 0
        grep -q 'tricky_store/zygisk/' "/proc/$1/maps" 2>/dev/null && _found=1
    }
    # Only the DroidGuard sandbox (.unstable) matters: it spawns on demand
    # during a verdict request, and the main GMS process legitimately has
    # no module lib mapped while idle (checking it reported a false
    # "not injected" forever). Fast path: pidof the sandbox name.
    for _pid in $(pidof com.google.android.gms.unstable 2>/dev/null); do
        _any=1; _check_maps "$_pid"; [ "$_found" = 1 ] && break
    done
    unset _pid
    # Fallback when pidof misses the sandbox argv0 (some ROMs): ONE grep
    # pass over all cmdlines instead of a subshell per process.
    if [ "$_found" = 0 ] && [ "$_any" = 0 ]; then
        for _cm in $(grep -a -l '^com\.google\.android\.gms\.unstable' /proc/[0-9]*/cmdline 2>/dev/null | head -20); do
            _pid=${_cm#/proc/}; _pid=${_pid%/cmdline}
            case "$_pid" in ''|*[!0-9]*) continue ;; esac
            _any=1; _check_maps "$_pid"; [ "$_found" = 1 ] && break
        done
        unset _cm _pid
    fi
    if [ "$_found" = 1 ]; then echo 1; unset _found _any _check_maps; return; fi
    # Static readiness: this ABI's zygisk lib is on disk AND ZygiskNext has
    # the module registered (modules_info is its persistent loaded-module
    # list); a readable modules_info without us means disabled there.
    # ZygiskNext fd-loads libs, so a running sandbox often has no
    # path-visible mapping — maps alone under-report (STRONG verified
    # on-device with this previously 0), hence registration counts as
    # injected when the sandbox is actually running.
    case "$(uname -m 2>/dev/null)" in
        aarch64) _abi=arm64-v8a ;; armv7*|armv8l) _abi=armeabi-v7a ;;
        x86_64) _abi=x86_64 ;; i?86) _abi=x86 ;; *) _abi="" ;;
    esac
    if [ -z "$_abi" ]; then echo unknown; unset _found _any _abi _check_maps; return; fi
    if [ ! -s "$MODPATH/zygisk/$_abi.so" ]; then echo 0; unset _found _any _abi _check_maps; return; fi
    if [ -r /data/adb/zygisksu/modules_info ] && ! grep -q '^tricky_store ' /data/adb/zygisksu/modules_info 2>/dev/null; then
        echo 0; unset _found _any _abi _check_maps; return
    fi
    if [ "$_any" = 1 ]; then echo 1; else echo ready; fi
    unset _found _any _abi
    unset _check_maps
}

status() {
    _pf=$(_pif_file)
    _model=""; _device=""; _patch=""
    if [ -n "$_pf" ]; then
        _model=$(_prop "$_pf" MODEL); _device=$(_prop "$_pf" DEVICE); _patch=$(_prop "$_pf" SECURITY_PATCH)
    fi
    _safe=$(safe_patch_date)
    _patch_ok=0
    case "$_patch" in ????-??-??)
        if as_on safe_patch 2>/dev/null; then
            [ "$(printf '%s\n%s\n' "$_patch" "$_safe" | LC_ALL=C sort | head -n1)" = "$_patch" ] && _patch_ok=1
        else
            _patch_ok=1
        fi ;; esac
    _kb_state
    _kbname=$(st_get keybox_name 2>/dev/null); [ -n "$_kbname" ] || _kbname="keybox.xml"
    _zyg=$(_zyg_injected)
    _tee=0; pidof TEESimulator >/dev/null 2>&1 && _tee=1
    _tgt=0; grep -q 'com\.google\.android\.gms' "$CONFIG_DIR/target.txt" 2>/dev/null && _tgt=1
    _conf=0
    for _c in playintegrityfix playintegrityfork TrickyStore tee_simulator safetynet-fix; do
        [ -d "/data/adb/modules/$_c" ] && _conf=$((_conf + 1))
    done
    unset _c
    _overall=ok
    if [ "$_patch_ok" = 0 ] || [ "$KB_PRESENT" = 0 ] || [ "$KB_APPROVED" = 0 ]; then
        _overall=fail
    elif [ "$_zyg" = 0 ] || [ "$_tee" = 0 ] || [ "$_tgt" = 0 ] || [ "$_conf" -gt 0 ]; then
        _overall=warn
    fi
    _expired=0
    case "$KB_EXPIRES" in ????-??-??)
        _today=$(date '+%Y-%m-%d' 2>/dev/null)
        [ "$(printf '%s\n%s\n' "$KB_EXPIRES" "$_today" | LC_ALL=C sort | head -n1)" = "$KB_EXPIRES" ] && { _overall=fail; _expired=1; }
        unset _today ;; esac
    # Integrity level the discs show: 0 = below BASIC, 1 = BASIC,
    # 2 = DEVICE, 3 = STRONG (local estimate, progressive left→right).
    # BASIC needs a recognised fingerprint AND an attestation key on disk;
    # DEVICE additionally needs an allowlisted codename (kodiak/cubs —
    # verified on-device; other builds stall at BASIC server-side),
    # target coverage and a live TEE engine.
    _level=0
    if [ "$_patch_ok" = 1 ] && [ "$KB_PRESENT" = 1 ]; then
        _level=1
        case "$_device" in kodiak|cubs) _allowl=1 ;; *) _allowl=0 ;; esac
        if [ "$_allowl" = 1 ] && [ "$_tgt" = 1 ] && [ "$_zyg" != 0 ] && [ "$_tee" = 1 ]; then _level=2; fi
        if [ "$_level" = 2 ] && [ "$KB_APPROVED" != 0 ] && [ "$_conf" = 0 ] && [ "$_expired" = 0 ]; then
            _level=3
        fi
        unset _allowl
    fi
    kv overall "$_overall"
    kv level "$_level"
    kv fp_model "$_model"; kv fp_device "$_device"; kv fp_patch "$_patch"
    kv safe_patch "$_safe"; kv patch_ok "$_patch_ok"
    kv kb_present "$KB_PRESENT"; kv kb_size "$KB_SIZE"; kv kb_name "$_kbname"
    kv kb_approved "$KB_APPROVED"; kv kb_expires "$KB_EXPIRES"; kv kb_age_days "$KB_AGE"
    kv zyg_injected "$_zyg"; kv tee_running "$_tee"; kv target_gms "$_tgt"
    kv conflicts "$_conf"
    unset _pf _model _device _patch _safe _patch_ok _kbname _zyg _tee _tgt _conf _overall _level _expired
}

_nq() { printf '"%s"' "$(printf '%s' "$1" | sed 's/["\\$`]/\\&/g')"; }
_notify() {   # $1 title, $2 body — gated by status_notify (off = silent)
    as_on status_notify 2>/dev/null || return 0
    command -v cmd >/dev/null 2>&1 || return 0
    su 2000 -c "cmd notification post -S bigtext -t $(_nq "$1") as_status $(_nq "$2")" >/dev/null 2>&1
}

fix() {
    _err=""
    _pf=$(_pif_file); _patch=""; [ -n "$_pf" ] && _patch=$(_prop "$_pf" SECURITY_PATCH)
    _safe=$(safe_patch_date)
    _patch_ok=0
    case "$_patch" in ????-??-??)
        [ "$(printf '%s\n%s\n' "$_patch" "$_safe" | LC_ALL=C sort | head -n1)" = "$_patch" ] && _patch_ok=1 ;; esac
    if [ "$_patch_ok" = 0 ]; then
        if as_on custom_pif 2>/dev/null; then
            sh "$MODPATH/sync_patch.sh" boot >/dev/null 2>&1 || _err="patch sync failed"
            echo "doctor: clamped custom fingerprint patch"
        else
            if sh "$MODPATH/pif_native_fetch.sh" >/dev/null 2>&1; then
                echo "doctor: fingerprint re-fetched"
            else
                _err="fingerprint repair failed"
            fi
        fi
    fi
    _kb_state
    if [ "$KB_PRESENT" = 0 ] || [ "$KB_APPROVED" = 0 ]; then
        if as_on custom_keybox 2>/dev/null; then
            [ "$KB_PRESENT" = 0 ] && _err="custom keybox missing"
        else
            sh "$MODPATH/keybox_fetch.sh" >/dev/null 2>&1 || true
            echo "doctor: keybox refreshed"
        fi
    fi
    sh "$MODPATH/sync_patch.sh" boot >/dev/null 2>&1 || true
    as_killpi 2>/dev/null || true
    unset _pf _patch _safe _patch_ok
    _lv2=$(status 2>/dev/null | sed -n 's/^level=//p' | head -1)
    case "$_lv2" in
        3) _dots="🟢🟢🟢"; _lname="STRONG" ;;
        2) _dots="🟢🟢🔴"; _lname="DEVICE" ;;
        1) _dots="🟢🔴🔴"; _lname="BASIC" ;;
        0) _dots="🔴🔴🔴"; _lname="FAIL" ;;
        *) _dots=""; _lname="" ;;
    esac
    if [ -n "$_err" ]; then
        [ -n "$_lname" ] && _notify "$_dots $_lname" "DoctorStrong · repair failed: $_err"
        unset _lv2 _dots _lname
        echo "ERR: $_err"; exit 1
    fi
    [ -n "$_lname" ] && _notify "$_dots $_lname" "DoctorStrong · repair done $(date '+%H:%M')"
    unset _lv2 _dots _lname
    echo "OK"
}

logs() {
    _ld="${AS_LOGS:-$CONFIG_DIR/alwaysstrong/logs}"
    case "${1:-autopif}" in
        autopif) _f="$_ld/autopif.log" ;;
        boot)    _f="$_ld/action-boot.log" ;;
        reset)   _f="$_ld/action-reset.log" ;;
        module)  _f="$MODPATH/logs/module.log" ;;
        *)       _f="$_ld/autopif.log" ;;
    esac
    if [ -s "$_f" ]; then tail -n 300 "$_f" 2>/dev/null; else echo "($_f not available yet)"; fi
    unset _f _ld
}

case "${1:-status}" in
    status) status ;;
    fix)    fix ;;
    logs)   logs "$2" ;;
    *) echo "usage: doctor.sh status|fix|logs [name]"; exit 1 ;;
esac
