#!/system/bin/sh
# DoctorStrong — doctor.sh: local health checks + one-tap repair for the WebUI.
#
#   sh doctor.sh status   -> key=value lines the WebUI renders as badges
#   sh doctor.sh fix      -> repair what is broken, print OK / ERR:<reason>
#   sh doctor.sh logs <autopif|boot|reset|module>
#                         -> tail of that log (WebUI log viewer)
#
# status checks are all local and read-only: active pif.prop patch sanity (and
# vs the rolling safe date only when the safe_patch opt-in is on), keybox
# presence/approval/expiry, zygisk injection into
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
        case "$_d_y" in ???? ) ;; *) unset _d_y _d_m; return 1 ;; esac
        case "$_d_m" in ?? ) ;; *) unset _d_y _d_m; return 1 ;; esac
        _d_m=${_d_m#0}
        if [ "$_d_y" -lt 2024 ] || [ "$_d_m" -lt 1 ] || [ "$_d_m" -gt 12 ]; then
            unset _d_y _d_m; return 1
        fi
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

# _fp_verified — true when the exact active fingerprint belongs to a PIF
# curated and verified in this build. Matching the full fingerprint (not just
# DEVICE) means newly tested builds are trusted automatically, while another
# build reusing a codename or an unvetted import is not.
_fp_verified() {
    _fv_want=$(printf '%s' "$1" | tr -d '\r"')
    [ -n "$_fv_want" ] || { unset _fv_want; return 1; }
    for _fv_file in "$MODPATH/pifs/"*.pif.prop "$MODPATH/pif_fallback_1.prop" "$MODPATH/pif_fallback_2.prop"; do
        [ -s "$_fv_file" ] || continue
        _fv_have=$(sed -n 's/^FINGERPRINT=//p' "$_fv_file" 2>/dev/null | head -1 | tr -d '\r"')
        [ "$_fv_have" = "$_fv_want" ] && { unset _fv_want _fv_file _fv_have; return 0; }
    done
    unset _fv_want _fv_file _fv_have
    return 1
}

# A real patch date: YYYY-MM-DD and not pre-2020 epoch/placeholder garbage.
_patch_valid() {
    case "$1" in ????-??-??) ;; *) return 1 ;; esac
    _pv_y=${1%%-*}; _pv_r=${1#*-}; _pv_m=${_pv_r%%-*}; _pv_d=${_pv_r#*-}
    case "$_pv_y$_pv_m$_pv_d" in *[!0-9]*|'') unset _pv_y _pv_r _pv_m _pv_d; return 1 ;; esac
    _pv_m=${_pv_m#0}; _pv_d=${_pv_d#0}
    if [ "$_pv_y" -ge 2020 ] && [ "$_pv_m" -ge 1 ] && [ "$_pv_m" -le 12 ] \
       && [ "$_pv_d" -ge 1 ] && [ "$_pv_d" -le 31 ]; then
        unset _pv_y _pv_r _pv_m _pv_d; return 0
    fi
    unset _pv_y _pv_r _pv_m _pv_d; return 1
}

# Accept a patch if it is sane and, when safe mode is on, not newer than the
# safe date. Empty safe date means the clock/cap is unknown: do not clamp.
_patch_ok_value() {
    _patch_valid "$1" || return 1
    [ -z "$2" ] && return 0
    [ "$(printf '%s\n%s\n' "$1" "$2" | LC_ALL=C sort | head -n1)" = "$1" ]
}

# _repair_patch_files — repair every patch field in the candidate pif files.
# Uses the file's own sane patch value as fallback (clamped to _safe when safe
# mode is on and known), else _safe / the rolling date. Valid native dates are
# left untouched when safe mode is off. Returns 1 only when a file needs repair
# and no usable fallback date exists.
_repair_patch_files() {
    _rpf_any=0
    for _rpf_f in "$MODPATH/custom.pif.prop" "$MODPATH/pif.prop" \
                  "$CONFIG_DIR/custom.pif.prop" "$CONFIG_DIR/pif.prop"; do
        [ -s "$_rpf_f" ] || continue
        _rpf_any=1
        _rpf_fb=""
        _rpf_vals=$(sed -n 's/^SECURITY_PATCH=//p; s/^[^=]*\.security_patch=//p' "$_rpf_f" 2>/dev/null)
        for _rpf_v in $_rpf_vals; do
            _rpf_v=$(printf '%s' "$_rpf_v" | tr -d '\r"')
            if _patch_valid "$_rpf_v"; then
                if [ -n "$_safe" ]; then
                    _rpf_v=$(printf '%s\n%s\n' "$_rpf_v" "$_safe" | LC_ALL=C sort | head -n1)
                fi
                _rpf_fb="$_rpf_v"; break
            fi
        done
        if [ -z "$_rpf_fb" ]; then
            if [ -n "$_safe" ]; then _rpf_fb="$_safe"; else _rpf_fb=$(safe_patch_date 2>/dev/null); fi
        fi
        if [ -z "$_rpf_fb" ]; then
            unset _rpf_vals _rpf_v _rpf_fb
            return 1
        fi
        _rpf_tmp="$_rpf_f.asdoc.$$"
        _rpf_seen=0; _rpf_changed=0
        : > "$_rpf_tmp" || return 1
        while IFS= read -r _rpf_line || [ -n "$_rpf_line" ]; do
            case "$_rpf_line" in
                SECURITY_PATCH=*)
                    _rpf_seen=1
                    _rpf_cur=${_rpf_line#*=}; _rpf_new="$_rpf_cur"
                    if _patch_valid "$_rpf_cur"; then
                        [ -n "$_safe" ] && _rpf_new=$(printf '%s\n%s\n' "$_rpf_cur" "$_safe" | LC_ALL=C sort | head -n1)
                    else
                        _rpf_new="$_rpf_fb"
                    fi
                    [ "$_rpf_new" = "$_rpf_cur" ] || _rpf_changed=1
                    printf 'SECURITY_PATCH=%s\n' "$_rpf_new"
                    ;;
                *'.security_patch='*)
                    _rpf_key=${_rpf_line%%=*}
                    _rpf_cur=${_rpf_line#*=}; _rpf_new="$_rpf_cur"
                    if _patch_valid "$_rpf_cur"; then
                        [ -n "$_safe" ] && _rpf_new=$(printf '%s\n%s\n' "$_rpf_cur" "$_safe" | LC_ALL=C sort | head -n1)
                    else
                        _rpf_new="$_rpf_fb"
                    fi
                    [ "$_rpf_new" = "$_rpf_cur" ] || _rpf_changed=1
                    printf '%s=%s\n' "$_rpf_key" "$_rpf_new"
                    ;;
                *) printf '%s\n' "$_rpf_line" ;;
            esac
        done < "$_rpf_f" > "$_rpf_tmp"
        if [ "$_rpf_seen" = 0 ]; then
            printf 'SECURITY_PATCH=%s\n' "$_rpf_fb" >> "$_rpf_tmp"
            _rpf_changed=1
        fi
        if [ "$_rpf_changed" = 1 ]; then
            mv -f "$_rpf_tmp" "$_rpf_f" 2>/dev/null || { rm -f "$_rpf_tmp"; return 1; }
        else
            rm -f "$_rpf_tmp"
        fi
        unset _rpf_tmp _rpf_seen _rpf_changed _rpf_vals _rpf_v _rpf_fb _rpf_line _rpf_cur _rpf_new _rpf_key
    done
    [ "$_rpf_any" = 1 ] || { unset _rpf_any _rpf_f; return 1; }
    unset _rpf_any _rpf_f
    return 0
}

# Leaf (first) PEM block of a keybox file, body only (stdout). Stop at the
# first END so the XML between certificates never leaks into the base64.
_leaf_pem() {
    awk '/BEGIN CERTIFICATE/{ if (b) exit; b=1; next }
         /END CERTIFICATE/{ if (b) exit }
         b' "$1" 2>/dev/null
}

# UTC calendar -> epoch seconds (days-from-civil; no date -d dependency,
# whose parsing varies across toybox/busybox builds).
_epoch() {
    _y=$1; _m=$2; _d=$3; _hh=$4; _mi=$5; _ss=$6
    _m=${_m#0}; _d=${_d#0}; _hh=${_hh#0}; _mi=${_mi#0}; _ss=${_ss#0}
    case "$_m" in ''|*[!0-9]*) _m=0 ;; esac
    case "$_d" in ''|*[!0-9]*) _d=0 ;; esac
    case "$_hh" in ''|*[!0-9]*) _hh=0 ;; esac
    case "$_mi" in ''|*[!0-9]*) _mi=0 ;; esac
    case "$_ss" in ''|*[!0-9]*) _ss=0 ;; esac
    case "$_y" in ''|*[!0-9]*) echo ""; unset _y _m _d _hh _mi _ss; return; esac
    if [ "$_m" -le 2 ]; then _y=$((_y - 1)); _m=$((_m + 12)); fi
    _era=$((_y / 400))
    _yoe=$((_y - _era * 400))
    _mp=$((_m - 3))
    _doy=$(((153 * _mp + 2) / 5 + _d - 1))
    _doe=$((_yoe * 365 + _yoe / 4 - _yoe / 100 + _doy))
    _days=$((_era * 146097 + _doe - 719468))
    echo $((_days * 86400 + _hh * 3600 + _mi * 60 + _ss))
    unset _y _m _d _hh _mi _ss _era _yoe _mp _doy _doe _days
}

_kb_state() {
    KB_FILE="$CONFIG_DIR/keybox.xml"
    KB_PRESENT=0; KB_SIZE=0; KB_AGE=""; KB_APPROVED=unknown; KB_EXPIRES=unknown; KB_EXPIRES_EPOCH=""; KB_EXPIRES_AT=""; KB_SERIAL=""; KB_REVOKED=0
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
        # Serials of every cert in the chain for the Google attestation
        # revocation list. DER has each serial right after the fixed v3
        # version wrapper (a0 03 02 01 02, then INTEGER tag+len): walk
        # every occurrence in the concatenated cert stream. Any revoked
        # link (leaf or intermediate) poisons the chain server-side.
        # status_fetch caches the official list at
        # alwaysstrong/attestation_status.json; offline otherwise.
        _allder="$_tmpd/all.der"; : > "$_allder"
        awk -v d="$_tmpd" '/BEGIN CERTIFICATE/{n++; f=1; next} /END CERTIFICATE/{f=0; next} f{print > (d "/cert" n ".b64")}' "$KB_FILE" 2>/dev/null
        for _cf in "$_tmpd"/cert*.b64; do
            [ -s "$_cf" ] || continue
            tr -d ' \t\r\n' < "$_cf" | base64 -d >> "$_allder" 2>/dev/null
        done
        unset _cf
        if [ -s "$_allder" ]; then
            _hex=$(od -An -tx1 "$_allder" 2>/dev/null | tr -d ' \n')
            KB_SERIALS=""
            while case "$_hex" in *a00302010202*) true ;; *) false ;; esac; do
                _hex=${_hex#*a00302010202}
                _lenhex=$(printf '%s' "$_hex" | cut -c1-2)
                case "$_lenhex" in ''|*[!0-9a-fA-F]*) break ;; esac
                _len=$((0x$_lenhex))
                if [ "$_len" -le 0 ] || [ "$_len" -gt 32 ]; then break; fi
                _ser=$(printf '%s' "$_hex" | cut -c3-$((2 + _len * 2)))
                while [ "${#_ser}" -gt 2 ]; do case "$_ser" in 00*) _ser=${_ser#00} ;; *) break ;; esac; done
                [ -z "$KB_SERIAL" ] && KB_SERIAL="$_ser"
                KB_SERIALS="$KB_SERIALS $_ser"
                _hex=$(printf '%s' "$_hex" | cut -c$((3 + _len * 2))-)
            done
            unset _ser _lenhex _len
            _crl="$CONFIG_DIR/alwaysstrong/attestation_status.json"
            if [ -n "$KB_SERIALS" ] && [ -s "$_crl" ]; then
                for _s in $KB_SERIALS; do
                    _sp=$(printf '%032s' "$_s" | tr ' ' '0')
                    _st=$(tr -d '\n' < "$_crl" | grep -aoE "\"($_s|$_sp)\": *\{[^}]*}" | head -1 | grep -oE '"status": *"[^"]*"' | sed 's/.*: *"//;s/"$//')
                    case "$_st" in REVOKED|SUSPENDED) KB_REVOKED=1; break ;; esac
                done
                unset _st _s _sp
            fi
            # Soft-ban heuristic: a leaf serial of <= 2 bytes (e.g. TAKR
            # re-wrapped chains with serial=1) is rejected by Google at
            # verdict time (all-UNEVALUATED token) despite clean CRL/index
            # status — verified on-device. Legit RKP leaves are 16 bytes.
            case "$KB_SERIAL" in
                ?|??|???|????) KB_REVOKED=1 ;;
            esac
            unset _crl
        fi
        unset _allder _hex KB_SERIALS
        # Mirror-index check by file hash: catches keys the mirror has
        # banned/soft-banned (status=revoked, crl_revoked, or red dots in
        # its grading) even when no chain serial is on Google's list.
        # status_fetch caches the index at alwaysstrong/keys_index.json.
        _idx="$CONFIG_DIR/alwaysstrong/keys_index.json"
        if [ -s "$_idx" ]; then
            _sha256=""
            if command -v sha256sum >/dev/null 2>&1; then
                _sha256=$(sha256sum < "$KB_FILE" 2>/dev/null | cut -d' ' -f1)
            else
                for _bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "$_bb" ]; then _sha256=$("$_bb" sha256sum < "$KB_FILE" 2>/dev/null | cut -d' ' -f1); [ -n "$_sha256" ] && break; fi
                done
                unset _bb
            fi
            if [ -n "$_sha256" ]; then
                _seg=$(tr -d '\n' < "$_idx" | sed 's/"sha256_xml"/\n"sha256_xml"/g' | grep -F "\"sha256_xml\": \"$_sha256\"")
                if [ -z "$_seg" ] && [ -n "$KB_SERIAL" ]; then
                    # Re-wrapped files (TAKR normalization) change the SHA
                    # but keep the chain: fall back to matching the leaf
                    # serial (stored unpadded in the index, e.g. "1").
                    _leafser="$KB_SERIAL"
                    while [ "${#_leafser}" -gt 1 ]; do case "$_leafser" in 0*) _leafser=${_leafser#0} ;; *) break ;; esac; done
                    _seg=$(tr -d '\n' < "$_idx" | sed 's/"sha256_xml"/\n"sha256_xml"/g' | grep -F "\"$_leafser\"" | head -1)
                    unset _leafser
                fi
                if [ -n "$_seg" ]; then
                    _st2=$(printf '%s' "$_seg" | grep -oE '"status": *"[^"]*"' | head -1 | sed 's/.*: *"//;s/"$//')
                    _dots=$(printf '%s' "$_seg" | grep -oE '"dots": *"[^"]*"' | head -1 | sed 's/.*: *"//;s/"$//')
                    case "$_st2" in revoked) KB_REVOKED=1 ;; esac
                    printf '%s' "$_seg" | grep -qE '"crl_revoked": ?true' && KB_REVOKED=1
                    case "$_dots" in *🔴*) [ "$_st2" != expired ] && KB_REVOKED=1 ;; esac
                    unset _st2 _dots
                fi
                unset _seg
            fi
            unset _sha256
        fi
        unset _idx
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
            if [ "$KB_EXPIRES" != unknown ]; then
                _mo=$(printf '%s' "$_end" | awk '{print $1}')
                case "$_mo" in
                    Jan) _mon=01 ;; Feb) _mon=02 ;; Mar) _mon=03 ;; Apr) _mon=04 ;;
                    May) _mon=05 ;; Jun) _mon=06 ;; Jul) _mon=07 ;; Aug) _mon=08 ;;
                    Sep) _mon=09 ;; Oct) _mon=10 ;; Nov) _mon=11 ;; Dec) _mon=12 ;;
                    *) _mon="" ;;
                esac
                _dy=$(printf '%s' "$_end" | awk '{print $2}')
                _tm=$(printf '%s' "$_end" | awk '{print $3}')
                _yr=$(printf '%s' "$_end" | awk '{print $4}')
                if [ -n "$_mon" ]; then
                    KB_EXPIRES_EPOCH=$(_epoch "$_yr" "$_mon" "$_dy" "$(printf '%s' "$_tm" | cut -d: -f1)" "$(printf '%s' "$_tm" | cut -d: -f2)" "$(printf '%s' "$_tm" | cut -d: -f3)")
                    KB_EXPIRES_AT="${_yr}-${_mon}-${_dy} $(printf '%s' "$_tm" | cut -d: -f1-2)"
                fi
                unset _mo _mon _dy _tm _yr
            fi
        fi
        if [ "$KB_EXPIRES" = unknown ] && [ -s "$_der" ]; then
            # No openssl: DER validity times are plain ASCII (UTCTime
            # YYMMDDHHMMSSZ or GeneralizedTime YYYYMMDDHHMMSSZ) — notBefore is
            # the first match, notAfter the second. Heuristic fallback only.
            _times=$(grep -a -oE '[0-9]{12}Z|[0-9]{14}Z' "$_der" 2>/dev/null | head -n 2 | tail -n 1)
            case ${#_times} in
                13) _yy=$(printf '%s' "$_times" | cut -c1-2); _mm=$(printf '%s' "$_times" | cut -c3-4); _dd=$(printf '%s' "$_times" | cut -c5-6); _hh=$(printf '%s' "$_times" | cut -c7-8); _mi=$(printf '%s' "$_times" | cut -c9-10); _ss=$(printf '%s' "$_times" | cut -c11-12) ;;
                15) _yy=$(printf '%s' "$_times" | cut -c1-4); _mm=$(printf '%s' "$_times" | cut -c5-6); _dd=$(printf '%s' "$_times" | cut -c7-8); _hh=$(printf '%s' "$_times" | cut -c9-10); _mi=$(printf '%s' "$_times" | cut -c11-12); _ss=$(printf '%s' "$_times" | cut -c13-14) ;;
                *) _yy="" ;;
            esac
            case "$_mm" in 0[1-9]|1[0-2])
                case ${#_yy} in
                    4) KB_EXPIRES="${_yy}-${_mm}-${_dd}"; KB_EXPIRES_EPOCH=$(_epoch "$_yy" "$_mm" "$_dd" "$_hh" "$_mi" "$_ss"); KB_EXPIRES_AT="${_yy}-${_mm}-${_dd} ${_hh}:${_mi}" ;;
                    2) KB_EXPIRES="20${_yy}-${_mm}-${_dd}"; KB_EXPIRES_EPOCH=$(_epoch "20${_yy}" "$_mm" "$_dd" "$_hh" "$_mi" "$_ss"); KB_EXPIRES_AT="20${_yy}-${_mm}-${_dd} ${_hh}:${_mi}" ;;
                esac ;;
            esac
            unset _times _yy _mm _dd _hh _mi _ss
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
    _model=""; _device=""; _patch=""; _fp=""
    if [ -n "$_pf" ]; then
        _model=$(_prop "$_pf" MODEL); _device=$(_prop "$_pf" DEVICE); _patch=$(_prop "$_pf" SECURITY_PATCH)
        _fp=$(_prop "$_pf" FINGERPRINT)
    fi
    _safe=""
    as_on safe_patch 2>/dev/null && _safe=$(safe_patch_date)
    _patch_ok=0
    _patch_ok_value "$_patch" "$_safe" && _patch_ok=1
    _kb_state
    _kbname=$(st_get keybox_name 2>/dev/null); [ -n "$_kbname" ] || _kbname="keybox.xml"
    case "$_kbname" in repo_*.xml) _kbname="keybox.xml" ;; esac
    _zyg=$(_zyg_injected)
    _tee=0; pidof TEESimulator >/dev/null 2>&1 && _tee=1
    _tgt=0; grep -q 'com\.google\.android\.gms' "$CONFIG_DIR/target.txt" 2>/dev/null && _tgt=1
    _conf=0
    for _c in playintegrityfix playintegrityfork TrickyStore tee_simulator safetynet-fix; do
        [ -d "/data/adb/modules/$_c" ] && _conf=$((_conf + 1))
    done
    unset _c
    _overall=ok
    if [ "$_patch_ok" = 0 ] || [ "$KB_PRESENT" = 0 ] || [ "$KB_APPROVED" = 0 ] || [ "$KB_REVOKED" = 1 ]; then
        _overall=fail
    elif [ "$_zyg" = 0 ] || [ "$_tee" = 0 ] || [ "$_tgt" = 0 ] || [ "$_conf" -gt 0 ]; then
        _overall=warn
    fi
    _expired=0
    if [ -n "$KB_EXPIRES_EPOCH" ]; then
        _now=$(date +%s 2>/dev/null)
        case "$_now" in ''|*[!0-9]*) ;; *) [ "$KB_EXPIRES_EPOCH" -le "$_now" ] && { _overall=fail; _expired=1; } ;; esac
        unset _now
    else
        case "$KB_EXPIRES" in ????-??-??)
            _today=$(date '+%Y-%m-%d' 2>/dev/null)
            [ "$(printf '%s\n%s\n' "$KB_EXPIRES" "$_today" | LC_ALL=C sort | head -n1)" = "$KB_EXPIRES" ] && { _overall=fail; _expired=1; }
            unset _today ;; esac
    fi
    # Integrity level the discs show: 0 = below BASIC, 1 = BASIC,
    # 2 = DEVICE, 3 = STRONG (local estimate, progressive left→right).
    # BASIC needs a sane patch and an attestation key on disk. DEVICE
    # additionally needs the exact active fingerprint to be one of the PIFs
    # curated in pifs/ (verified STRONG on-device; checking only DEVICE would
    # trust untested builds reusing a codename), target coverage and a live TEE.
    _level=0
    if [ "$_patch_ok" = 1 ] && [ "$KB_PRESENT" = 1 ] && [ "$KB_REVOKED" = 0 ]; then
        _level=1
        _allowl=0
        _fp_verified "$_fp" && _allowl=1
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
    kv kb_source "$(as_get kb_source 2>/dev/null)"
    kv kb_approved "$KB_APPROVED"; kv kb_expires "$KB_EXPIRES"; kv kb_age_days "$KB_AGE"
    kv kb_expires_at "${KB_EXPIRES_AT:-$KB_EXPIRES}"
    kv kb_revoked "$KB_REVOKED"
    kv kb_expired "$_expired"
    kv zyg_injected "$_zyg"; kv tee_running "$_tee"; kv target_gms "$_tgt"
    kv conflicts "$_conf"
    unset _pf _model _device _patch _fp _safe _patch_ok _kbname _zyg _tee _tgt _conf _overall _level _expired
}

_nq() { printf '"%s"' "$(printf '%s' "$1" | sed 's/["\\$`]/\\&/g')"; }
_notify() {   # $1 title, $2 body — gated by status_notify (off = silent)
    as_on status_notify 2>/dev/null || return 0
    command -v cmd >/dev/null 2>&1 || return 0
    su 2000 -c "cmd notification post -S bigtext -t $(_nq "$1") as_status $(_nq "$2")" >/dev/null 2>&1
}

fix() {
    _err=""
    _safe=""
    _safe_on=0
    if as_on safe_patch 2>/dev/null; then _safe_on=1; _safe=$(safe_patch_date); fi
    _pf=$(_pif_file); _patch=""; [ -n "$_pf" ] && _patch=$(_prop "$_pf" SECURITY_PATCH)
    _patch_ok=0
    _patch_ok_value "$_patch" "$_safe" && _patch_ok=1
    if [ "$_patch_ok" = 0 ]; then
        if as_on custom_pif 2>/dev/null; then
            if _repair_patch_files; then
                sh "$MODPATH/sync_patch.sh" boot >/dev/null 2>&1 || _err="patch sync failed"
                echo "doctor: repaired fingerprint patch"
            else
                _err="fingerprint patch repair failed"
            fi
        else
            if sh "$MODPATH/pif_native_fetch.sh" >/dev/null 2>&1; then
                echo "doctor: fingerprint re-fetched"
            else
                _err="fingerprint repair failed"
            fi
        fi
    fi
    _kb_state
    _kb_expired=0
    if [ -n "$KB_EXPIRES_EPOCH" ]; then
        _now=$(date +%s 2>/dev/null)
        case "$_now" in ''|*[!0-9]*) ;; *) [ "$KB_EXPIRES_EPOCH" -le "$_now" ] && _kb_expired=1 ;; esac
        unset _now
    else
        case "$KB_EXPIRES" in ????-??-??)
            _td=$(date '+%Y-%m-%d' 2>/dev/null)
            [ "$(printf '%s\n%s\n' "$KB_EXPIRES" "$_td" | LC_ALL=C sort | head -n1)" = "$KB_EXPIRES" ] && _kb_expired=1
            unset _td ;;
        esac
    fi
    if [ "$KB_PRESENT" = 0 ] || [ "$KB_APPROVED" = 0 ] || [ "$_kb_expired" = 1 ] || [ "$KB_REVOKED" = 1 ]; then
        if as_on custom_keybox 2>/dev/null; then
            # A revoked/expired/missing custom key cannot attest at all:
            # preserve it as .revoked.bak, fetch a fresh one through the
            # normal source selection, then restore custom mode so the
            # user's manual-management choice is kept.
            [ -s "$KB_FILE" ] && cp -f "$KB_FILE" "$KB_FILE.revoked.bak" 2>/dev/null
            as_set custom_keybox 0 2>/dev/null
            sh "$MODPATH/keybox_fetch.sh" >/dev/null 2>&1
            as_set custom_keybox 1 2>/dev/null
            st_set keybox_name "keybox.xml" 2>/dev/null
            _kb_state
            if [ "$KB_PRESENT" = 0 ] || [ "$KB_REVOKED" = 1 ]; then
                _err="custom keybox refresh failed"
            else
                echo "doctor: bad keybox replaced with fresh fetch"
            fi
        else
            sh "$MODPATH/keybox_fetch.sh" >/dev/null 2>&1 || true
            echo "doctor: keybox refreshed"
        fi
    fi
    unset _kb_expired
    sh "$MODPATH/sync_patch.sh" boot >/dev/null 2>&1 || true
    as_killpi 2>/dev/null || true
    unset _pf _patch _safe _safe_on _patch_ok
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
