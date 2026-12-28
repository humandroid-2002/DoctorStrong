#!/system/bin/sh
# DoctorStrong — doctor.sh: local health checks + one-tap repair for the WebUI.
#
#   sh doctor.sh status   -> key=value lines the WebUI renders as badges
#   sh doctor.sh fix      -> repair what is broken, print OK / ERR:<reason>
#   sh doctor.sh logs <autopif|boot|reset|module>
#                         -> tail of that log (WebUI log viewer)
#
# status checks are all local and read-only: active pif.prop patch sanity,
# keybox presence/approval/expiry, zygisk injection into
# the DroidGuard sandbox (/proc/<pid>/maps), TEESimulator process, GMS in
# target.txt, conflicting modules. fix only re-runs what status flags.

case "$0" in
    */*) MODPATH=$(cd "${0%/*}" 2>/dev/null && pwd) ;;
    *)   MODPATH="$PWD" ;;
esac
[ -z "$MODPATH" ] && MODPATH=/data/adb/modules/tricky_store
CONFIG_DIR=/data/adb/tricky_store
[ -f "$MODPATH/as_store.sh" ] && . "$MODPATH/as_store.sh"
[ -f "$MODPATH/patch_resolve.sh" ] && . "$MODPATH/patch_resolve.sh"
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

# A real patch date: canonical YYYY-MM-DD accepted by the shared resolver.
_patch_valid() {
    case "$1" in ????-??-??) ;; *) return 1 ;; esac
    [ "$(pr_dot "$1" 2>/dev/null)" = "$1" ]
}

_patch_ok_value() {
    _patch_valid "$1"
}

# _repair_patch_files — repair every patch field in the candidate pif files.
# Uses the file's own sane patch value as the fallback; valid dates are left
# untouched. Returns 1 only when a file needs repair and no usable fallback
# date exists — never invents a date from the device clock.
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
                _rpf_fb="$_rpf_v"; break
            fi
        done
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
                    _patch_valid "$_rpf_cur" || _rpf_new="$_rpf_fb"
                    [ "$_rpf_new" = "$_rpf_cur" ] || _rpf_changed=1
                    printf 'SECURITY_PATCH=%s\n' "$_rpf_new"
                    ;;
                *'.security_patch='*)
                    _rpf_key=${_rpf_line%%=*}
                    _rpf_cur=${_rpf_line#*=}; _rpf_new="$_rpf_cur"
                    _patch_valid "$_rpf_cur" || _rpf_new="$_rpf_fb"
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

_kb_openssl() {
    _ko_abi=""
    case "$(uname -m 2>/dev/null)" in
        aarch64) _ko_abi=arm64-v8a ;;
        armv7*|armv8l) _ko_abi=armeabi-v7a ;;
        x86_64) _ko_abi=x86_64 ;;
        i?86) _ko_abi=x86 ;;
    esac
    _ko_bin=""
    _ko_ok=0
    if [ -n "$_ko_abi" ] && [ -x "$MODPATH/bin/$_ko_abi/openssl" ]; then
        _ko_bin="$MODPATH/bin/$_ko_abi/openssl"
        case "$("$_ko_bin" version 2>/dev/null)" in
            OpenSSL\ 3.*) _ko_ok=1 ;;
        esac
    fi
    if [ "$_ko_ok" = 0 ] && command -v openssl >/dev/null 2>&1; then
        _ko_bin=$(command -v openssl 2>/dev/null)
        case "$("$_ko_bin" version 2>/dev/null)" in
            OpenSSL\ 3.*) _ko_ok=1 ;;
            *) _ko_bin="" ;;
        esac
    fi
    if [ "$_ko_ok" = 1 ] && [ -n "$_ko_bin" ]; then
        printf '%s' "$_ko_bin"
        unset _ko_abi _ko_bin _ko_ok
        return 0
    fi
    unset _ko_abi _ko_bin _ko_ok
    return 1
}

_kb_validate() {
    KB_VALID=unknown; KB_INVALID=0; KB_INVALID_REASON=""
    _kvf="$1"; _kvr="$2"; _kvo="$3"
    if [ -z "$_kvo" ] || [ ! -x "$_kvo" ]; then
        unset _kvf _kvr _kvo
        return 0
    fi
    _kvd="$_kvr/kbv"
    rm -rf "$_kvd" 2>/dev/null
    if ! mkdir -p "$_kvd" 2>/dev/null; then
        unset _kvf _kvr _kvo _kvd
        return 0
    fi
    _kvm="$_kvd/meta"; : > "$_kvm" 2>/dev/null
    _kverr=""
    if ! grep -aq '<AndroidAttestation' "$_kvf" 2>/dev/null; then
        _kverr="bad xml"
    fi
    if [ -z "$_kverr" ]; then
        awk '
            BEGIN { incomment = 0 }
            {
                line = $0
                out = ""
                while (length(line) > 0) {
                    if (incomment) {
                        p = index(line, "-->")
                        if (!p) { line = ""; break }
                        line = substr(line, p + 3)
                        incomment = 0
                    } else {
                        p = index(line, "<!--")
                        if (!p) { out = out line; line = ""; break }
                        out = out substr(line, 1, p - 1)
                        line = substr(line, p + 4)
                        incomment = 1
                    }
                }
                if (out != "") print out
            }
        ' "$_kvf" 2>/dev/null | tr '<>' '\n\n' | awk -v d="$_kvd" '
            BEGIN {
                meta = d "/meta"
                parent["AndroidAttestation"] = ""
                parent["NumberOfKeyboxes"] = "AndroidAttestation"
                parent["Keybox"] = "AndroidAttestation"
                parent["Key"] = "Keybox"
                parent["PrivateKey"] = "Key"
                parent["CertificateChain"] = "Key"
                parent["NumberOfCertificates"] = "CertificateChain"
                parent["Certificate"] = "CertificateChain"
            }
            function trim(s) {
                gsub(/\r/, "", s)
                sub(/^[ \t]+/, "", s)
                sub(/[ \t]+$/, "", s)
                return s
            }
            function pop_tag(t) {
                if (depth < 1 || stack[depth] != t) structbad = 1
                else depth--
            }
            {
                line = trim($0)
                if (line == "") next
                if (line ~ /^\?/ || line ~ /^!/) next
                if (in_priv) {
                    if (line == "/PrivateKey") { pop_tag("PrivateKey"); in_priv = 0; next }
                    if (line ~ /^\/(AndroidAttestation|NumberOfKeyboxes|Keybox|NumberOfCertificates|CertificateChain|Key|Certificate)$/) {
                        structbad = 1
                        next
                    }
                    print line >> privfile
                    next
                }
                if (in_cert) {
                    if (line == "/Certificate") { pop_tag("Certificate"); in_cert = 0; next }
                    if (line ~ /^\/(AndroidAttestation|NumberOfKeyboxes|Keybox|NumberOfCertificates|CertificateChain|Key|PrivateKey)$/) {
                        structbad = 1
                        next
                    }
                    print line >> certfile
                    next
                }
                if (line ~ /^\/(AndroidAttestation|NumberOfKeyboxes|Keybox|NumberOfCertificates|CertificateChain|Key|PrivateKey|Certificate)$/ \
                   || line ~ /^(AndroidAttestation|NumberOfKeyboxes|Keybox|NumberOfCertificates|CertificateChain|Key|PrivateKey|Certificate)( |\/|$)/) {
                    isclose = 0
                    isself = 0
                    tagline = line
                    if (substr(tagline, 1, 1) == "/") {
                        isclose = 1
                        tagline = substr(tagline, 2)
                    }
                    if (tagline ~ /\/$/) {
                        isself = 1
                        sub(/\/$/, "", tagline)
                    }
                    tag = tagline
                    sub(/[ \t].*/, "", tag)
                    if (!(tag in parent)) {
                        structbad = 1
                    } else if (isclose) {
                        if (depth < 1 || stack[depth] != tag) structbad = 1
                        else depth--
                    } else {
                        if ((depth ? stack[depth] : "") != parent[tag]) structbad = 1
                        if (tag == "AndroidAttestation") rootcnt++
                        if (!isself) {
                            depth++
                            stack[depth] = tag
                        }
                    }
                }
                if (wait_nkb) {
                    nkbval = line
                    print "number_of_keyboxes=" line >> meta
                    wait_nkb = 0
                    next
                }
                if (wait_nc) {
                    declval[keyn] = line
                    print "declared=" keyn "=" line >> meta
                    wait_nc = 0
                    next
                }
                if (line == "NumberOfKeyboxes") { nkbcount++; wait_nkb = 1; next }
                if (line == "NumberOfCertificates") {
                    if (!in_chain) structbad = 1
                    declcnt[keyn]++
                    wait_nc = 1
                    next
                }
                if (line == "Keybox" || line ~ /^Keybox /) {
                    keyboxes++
                    print "keybox=" keyboxes >> meta
                    next
                }
                if (line == "Key" || line ~ /^Key /) {
                    keyn++
                    privcnt[keyn] = 0
                    certn = 0
                    print "key=" keyn " " line >> meta
                    next
                }
                if (line == "/Key") {
                    print "endkey=" keyn >> meta
                    next
                }
                if (line == "CertificateChain" || line ~ /^CertificateChain /) {
                    in_chain = 1
                    chaincnt[keyn]++
                    next
                }
                if (line == "/CertificateChain") {
                    in_chain = 0
                    print "endchain=" keyn >> meta
                    next
                }
                if (line == "PrivateKey" || line ~ /^PrivateKey /) {
                    if (keyn < 1) {
                        print "error=private key outside Key" >> meta
                        next
                    }
                    privcnt[keyn]++
                    privfile = d "/key" keyn "_" privcnt[keyn] ".pem"
                    printf "" > privfile
                    in_priv = 1
                    print "private=" keyn " " privcnt[keyn] >> meta
                    next
                }
                if (line == "Certificate" || line ~ /^Certificate /) {
                    if (keyn < 1 || !in_chain) {
                        print "error=certificate outside chain" >> meta
                        next
                    }
                    certn++
                    certfile = d "/key" keyn "_cert" certn ".pem"
                    printf "" > certfile
                    in_cert = 1
                    print "cert=" keyn " " certn >> meta
                    next
                }
            }
            END {
                if (structbad) print "error=bad structure" >> meta
                if (depth != 0) print "error=unbalanced tags" >> meta
                if (in_priv || in_cert) print "error=unterminated pem" >> meta
                if (in_chain) print "error=unterminated chain" >> meta
                print "roots=" rootcnt + 0 >> meta
                print "nkb_count=" nkbcount + 0 >> meta
                for (k = 1; k <= keyn; k++) {
                    print "chaincnt=" k "=" chaincnt[k] + 0 >> meta
                    print "declcnt=" k "=" declcnt[k] + 0 >> meta
                }
                print "keyboxes=" keyboxes + 0 >> meta
                print "keys=" keyn + 0 >> meta
                print "end=1" >> meta
                print nkbval > (d "/f_nkb")
                print nkbcount + 0 > (d "/f_nkbc")
                print rootcnt + 0 > (d "/f_roots")
                print keyboxes + 0 > (d "/f_kbs")
                print keyn + 0 > (d "/f_keys")
                for (k = 1; k <= keyn; k++) {
                    print chaincnt[k] + 0, declcnt[k] + 0 > (d "/f_count" k)
                    print declval[k] > (d "/f_decl" k)
                }
                print "1" > (d "/f_end")
            }
        ' >> "$_kvm" 2>/dev/null
    fi
    _kv_end=""; IFS= read -r _kv_end < "$_kvd/f_end" 2>/dev/null
    if [ -z "$_kverr" ] && [ "$_kv_end" != 1 ]; then
        _kverr="parse failed"
    fi
    if [ -z "$_kverr" ] && grep -q '^error=' "$_kvm" 2>/dev/null; then
        _kverr="bad structure"
    fi
    _kv_nkb=""; _kv_kbs=""; _kv_keys=""; _kv_roots=""; _kv_nkbc=""
    IFS= read -r _kv_nkb < "$_kvd/f_nkb" 2>/dev/null
    IFS= read -r _kv_kbs < "$_kvd/f_kbs" 2>/dev/null
    IFS= read -r _kv_keys < "$_kvd/f_keys" 2>/dev/null
    IFS= read -r _kv_roots < "$_kvd/f_roots" 2>/dev/null
    IFS= read -r _kv_nkbc < "$_kvd/f_nkbc" 2>/dev/null
    if [ -z "$_kverr" ]; then
        case "$_kv_nkb" in 1) ;; *) _kverr="bad structure" ;; esac
    fi
    if [ -z "$_kverr" ]; then
        case "$_kv_nkbc" in 1) ;; *) _kverr="bad structure" ;; esac
    fi
    if [ -z "$_kverr" ]; then
        case "$_kv_roots" in 1) ;; *) _kverr="bad structure" ;; esac
    fi
    if [ -z "$_kverr" ]; then
        case "$_kv_kbs" in 1) ;; *) _kverr="bad structure" ;; esac
    fi
    if [ -z "$_kverr" ]; then
        case "$_kv_keys" in ''|*[!0-9]*|0) _kverr="bad structure" ;; esac
    fi
    _kv_i=1
    while [ -z "$_kverr" ] && [ "$_kv_i" -le "$_kv_keys" ] 2>/dev/null; do
        _kv_cc=""; _kv_dc=""
        read -r _kv_cc _kv_dc < "$_kvd/f_count${_kv_i}" 2>/dev/null
        if [ "$_kv_cc" != 1 ] || [ "$_kv_dc" != 1 ]; then
            _kverr="bad structure"; break
        fi
        _kv_p="$_kvd/key${_kv_i}_1.pem"
        if [ ! -s "$_kv_p" ]; then
            _kverr="missing private key"; break
        fi
        if [ -e "$_kvd/key${_kv_i}_2.pem" ]; then
            _kverr="multiple private keys"; break
        fi
        _kv_n=0
        while [ "$_kv_n" -lt 8 ]; do
            _kv_j=$((_kv_n + 1))
            [ -s "$_kvd/key${_kv_i}_cert${_kv_j}.pem" ] || break
            _kv_n=$_kv_j
        done
        if [ "$_kv_n" -lt 1 ]; then _kverr="missing certificate"; break; fi
        if [ "$_kv_n" -gt 4 ]; then _kverr="too many certificates"; break; fi
        _kv_decl=""
        IFS= read -r _kv_decl < "$_kvd/f_decl${_kv_i}" 2>/dev/null
        case "$_kv_decl" in ''|*[!0-9]*) _kverr="bad structure"; break ;; esac
        if [ "$_kv_decl" != "$_kv_n" ]; then
            _kverr="certificate count mismatch"; break
        fi
        _kv_j=1
        while [ "$_kv_j" -le "$_kv_n" ]; do
            _kv_cert="$_kvd/key${_kv_i}_cert${_kv_j}.pem"
            _kv_meta="$_kvd/key${_kv_i}_cert${_kv_j}.meta"
            if ! "$_kvo" x509 -in "$_kv_cert" -noout -subject -issuer -nameopt RFC2253 \
                 -startdate -enddate -pubkey > "$_kv_meta" 2>/dev/null \
               || [ ! -s "$_kv_meta" ]; then
                _kverr="bad certificate"; break
            fi
            _kv_j=$((_kv_j + 1))
        done
        [ -z "$_kverr" ] || break
        _kv_mres=$(awk -v d="$_kvd" -v k="$_kv_i" -v n="$_kv_n" '
            FNR == 1 { fi++; inpub = 0 }
            /^-----BEGIN PUBLIC KEY-----$/ { inpub = 1; pub = ""; next }
            /^-----END PUBLIC KEY-----$/ {
                if (inpub) { pubkey[fi] = pub; inpub = 0 }
                next
            }
            inpub {
                line = $0; gsub(/[ \t\r\n]/, "", line); pub = pub line; next
            }
            /^subject=/ { subj[fi] = substr($0, 9); next }
            /^issuer=/ { iss[fi] = substr($0, 8); next }
            /^notBefore=/ { nb[fi] = substr($0, 11); next }
            END {
                if (fi != n) { print "bad certificate"; exit }
                for (i = 1; i <= n; i++) {
                    if (subj[i] == "" || iss[i] == "" || pubkey[i] == "" || nb[i] == "") {
                        print "bad certificate"; exit
                    }
                    if (i < n && iss[i] != subj[i + 1]) {
                        print "chain issuer mismatch"; exit
                    }
                }
                if (iss[n] != subj[n]) { print "untrusted root"; exit }
                printf "%s\n", pubkey[1] > (d "/key" k "_leafpub")
                printf "%s\n", pubkey[n] > (d "/key" k "_rootpub")
                printf "%s\n", nb[1] > (d "/key" k "_notbefore")
                print "ok"
            }
        ' "$_kvd"/key${_kv_i}_cert*.meta 2>/dev/null)
        case "$_kv_mres" in
            ok) ;;
            'chain issuer mismatch'|'untrusted root') _kverr="$_kv_mres"; break ;;
            *) _kverr="bad certificate"; break ;;
        esac
        _kv_pub=""; _kv_start=""
        IFS= read -r _kv_pub < "$_kvd/key${_kv_i}_leafpub" 2>/dev/null
        IFS= read -r _kv_start < "$_kvd/key${_kv_i}_notbefore" 2>/dev/null
        if [ -z "$_kv_pub" ] || [ -z "$_kv_start" ]; then
            _kverr="bad certificate"; break
        fi
        _kv_priv=$("$_kvo" pkey -in "$_kv_p" -passin pass: -pubout 2>/dev/null \
                   | while IFS= read -r _kv_l; do
                         case "$_kv_l" in -----*) ;; *) printf '%s' "$_kv_l" ;; esac
                     done)
        if [ -z "$_kv_priv" ]; then
            _kverr="bad private key"; break
        fi
        if [ "$_kv_priv" != "$_kv_pub" ]; then
            _kverr="private key mismatch"; break
        fi
        unset _kv_priv _kv_pub
        set -- $_kv_start
        _kv_yy=$4; _kv_dd=$2; _kv_ts=$3; _kv_mm=""; _kv_hh=""; _kv_mi=""; _kv_ss=""
        case "$1" in
            Jan) _kv_mm=01 ;; Feb) _kv_mm=02 ;; Mar) _kv_mm=03 ;; Apr) _kv_mm=04 ;;
            May) _kv_mm=05 ;; Jun) _kv_mm=06 ;; Jul) _kv_mm=07 ;; Aug) _kv_mm=08 ;;
            Sep) _kv_mm=09 ;; Oct) _kv_mm=10 ;; Nov) _kv_mm=11 ;; Dec) _kv_mm=12 ;;
        esac
        case "$_kv_ts" in
            [0-2][0-9]:[0-5][0-9]:[0-6][0-9])
                _kv_hh=${_kv_ts%%:*}; _kv_rest=${_kv_ts#*:}
                _kv_mi=${_kv_rest%%:*}; _kv_ss=${_kv_rest#*:} ;;
        esac
        case "$_kv_dd" in [0-9]) _kv_dd="0$_kv_dd" ;; esac
        case "$_kv_yy" in [0-9][0-9][0-9][0-9]) ;; *) _kv_yy="" ;; esac
        case "$_kv_mm" in 0[1-9]|1[0-2]) ;; *) _kv_yy="" ;; esac
        case "$_kv_dd" in 0[1-9]|[12][0-9]|3[01]) ;; *) _kv_yy="" ;; esac
        case "$_kv_hh" in [01][0-9]|2[0-3]) ;; *) _kv_yy="" ;; esac
        case "$_kv_mi" in [0-5][0-9]) ;; *) _kv_yy="" ;; esac
        case "$_kv_ss" in [0-5][0-9]) ;; *) _kv_yy="" ;; esac
        if [ -n "$_kv_yy" ]; then
            _kv_ep=$(_epoch "$_kv_yy" "$_kv_mm" "$_kv_dd" "$_kv_hh" "$_kv_mi" "$_kv_ss")
            _kv_now="${KB_NOW:-$(date +%s 2>/dev/null)}"
            case "$_kv_ep$_kv_now" in
                ''|*[!0-9]*) ;;
                *) [ "$_kv_ep" -gt "$_kv_now" ] && _kverr="key not yet valid" ;;
            esac
        fi
        unset _kv_ep _kv_now _kv_start _kv_yy _kv_mm _kv_dd _kv_hh _kv_mi _kv_ss _kv_ts _kv_rest
        [ -z "$_kverr" ] || break
        _kv_root="$_kvd/key${_kv_i}_cert${_kv_n}.pem"
        _kv_leaf="$_kvd/key${_kv_i}_cert1.pem"
        if [ "$_kv_n" -gt 2 ]; then
            _kv_mid="$_kvd/key${_kv_i}_mid.pem"
            : > "$_kv_mid"
            _kv_c=2
            while [ "$_kv_c" -lt "$_kv_n" ]; do
                cat "$_kvd/key${_kv_i}_cert${_kv_c}.pem" >> "$_kv_mid"
                _kv_c=$((_kv_c + 1))
            done
            if ! "$_kvo" verify -no_check_time -no-CApath -no-CAstore -partial_chain \
                 -auth_level 0 -check_ss_sig -CAfile "$_kv_root" \
                 -untrusted "$_kv_mid" "$_kv_leaf" >/dev/null 2>&1; then
                _kverr="chain signature invalid"; break
            fi
        else
            if ! "$_kvo" verify -no_check_time -no-CApath -no-CAstore -partial_chain \
                 -auth_level 0 -check_ss_sig -CAfile "$_kv_root" \
                 "$_kv_leaf" >/dev/null 2>&1; then
                _kverr="chain signature invalid"; break
            fi
        fi
        _kv_pub=""
        IFS= read -r _kv_pub < "$_kvd/key${_kv_i}_rootpub" 2>/dev/null
        _kv_fp=""
        if [ -n "$_kv_pub" ]; then
            if command -v sha256sum >/dev/null 2>&1; then
                set -- $(printf '%s' "$_kv_pub" | base64 -d 2>/dev/null \
                         | sha256sum 2>/dev/null)
                _kv_fp=$1
            else
                for _bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
                    if [ -x "$_bb" ]; then
                        set -- $(printf '%s' "$_kv_pub" | base64 -d 2>/dev/null \
                                 | "$_bb" sha256sum 2>/dev/null)
                        _kv_fp=$1
                        [ -n "$_kv_fp" ] && break
                    fi
                done
                unset _bb
            fi
        fi
        if [ -z "$_kv_fp" ]; then
            _kverr="bad root certificate"; break
        fi
        case "$_kv_fp" in
            feb2ea7551ee316ed4bb443c8293b884dbfdea40b603ee3e4f4a897e4580fbae|\
            3ee44512a1af2beb39c889490c60ea3f82e43f5d5a5532f5ab9419f676cd07ec) ;;
            *) _kverr="untrusted root"; break ;;
        esac
        _kv_i=$((_kv_i + 1))
    done
    if [ -n "$_kverr" ]; then
        KB_VALID=0; KB_INVALID=1; KB_INVALID_REASON="$_kverr"
    else
        KB_VALID=1
    fi
    rm -rf "$_kvd" 2>/dev/null
    unset _kvf _kvr _kvo _kvd _kvm _kverr _kv_nkb _kv_kbs _kv_keys _kv_roots _kv_nkbc           _kv_end _kv_i _kv_n _kv_j _kv_cc _kv_dc _kv_p _kv_leaf _kv_meta _kv_mid           _kv_cert _kv_root _kv_fp _kv_priv _kv_pub _kv_decl _kv_mres _kv_l           _kv_start _kv_yy _kv_mm _kv_dd _kv_hh _kv_mi _kv_ss _kv_ts _kv_rest _kv_ep _kv_now
    return 0
}

_kb_state() {
    KB_FILE="${1:-$CONFIG_DIR/keybox.xml}"
    KB_PRESENT=0; KB_SIZE=0; KB_AGE=""; KB_APPROVED=unknown; KB_EXPIRES=unknown; KB_EXPIRES_EPOCH=""; KB_EXPIRES_AT=""; KB_SERIAL=""; KB_REVOKED=0
    KB_VALID=unknown; KB_INVALID=0; KB_INVALID_REASON=""; KB_DEVICE_ID=""; KB_ALGO=""
    [ -s "$KB_FILE" ] || return 0
    KB_PRESENT=1
    KB_SIZE=$(wc -c < "$KB_FILE" 2>/dev/null | tr -d ' ')
    KB_DEVICE_ID=$(grep -aoE 'DeviceID="[^"]*"' "$KB_FILE" 2>/dev/null | head -1 | sed 's/^DeviceID="//; s/"$//' | tr -d '\r\n')
    KB_ALGO=$(grep -aoE 'algorithm="[^"]*"' "$KB_FILE" 2>/dev/null | head -1 | sed 's/^algorithm="//; s/"$//' | tr -d '\r\n')
    _mt=$(stat -c %Y "$KB_FILE" 2>/dev/null); _now=$(date +%s 2>/dev/null)
    case "$_mt" in ''|*[!0-9]*) ;; *) case "$_now" in ''|*[!0-9]*) ;; *)
        KB_AGE=$(( (_now - _mt) / 86400 )); [ "$KB_AGE" -lt 0 ] && KB_AGE=0 ;; esac ;; esac
    unset _mt _now
    _tmpd=$(as_tmp "doctor.$$" 2>/dev/null); [ -n "$_tmpd" ] || _tmpd="/data/local/tmp/doctor.$$"
    mkdir -p "$_tmpd" 2>/dev/null
    _ossl=$(_kb_openssl 2>/dev/null)
    KB_NOW=$(date +%s 2>/dev/null)
    _ser_all=""
    _allder="$_tmpd/all.der"; : > "$_allder"
    awk -v d="$_tmpd" '/BEGIN CERTIFICATE/{n++; f=1; next} /END CERTIFICATE/{f=0; next} f{print > (d "/cert" n ".b64")}' "$KB_FILE" 2>/dev/null
    _ci=1
    while [ -s "$_tmpd/cert$_ci.b64" ]; do
        _der="$_tmpd/cert$_ci.der"
        tr -d ' \t\r\n' < "$_tmpd/cert$_ci.b64" | base64 -d > "$_der" 2>/dev/null
        if [ -s "$_der" ]; then
            _yy=""; _mm=""; _dd=""; _hh=""; _mi=""; _ss=""
            _end=""
            if [ -n "$_ossl" ]; then
                _out=$("$_ossl" x509 -inform DER -noout -enddate -serial -in "$_der" 2>/dev/null)
                case "$_out" in
                    *serial=*)
                        _ser=${_out#*serial=}
                        _ser_all="$_ser_all $_ser" ;;
                esac
                case "$_out" in
                    *notAfter=*)
                        _end=${_out#*notAfter=}
                        _end=${_end%%serial=*}
                        _end=$(printf '%s' "$_end") ;;
                esac
            else
                cat "$_der" >> "$_allder"
            fi
            if [ -n "$_end" ]; then
                set -- $_end
                _yy=$4; _dd=$2; _ts=$3
                _mm=""
                case "$1" in
                    Jan) _mm=01 ;; Feb) _mm=02 ;; Mar) _mm=03 ;; Apr) _mm=04 ;;
                    May) _mm=05 ;; Jun) _mm=06 ;; Jul) _mm=07 ;; Aug) _mm=08 ;;
                    Sep) _mm=09 ;; Oct) _mm=10 ;; Nov) _mm=11 ;; Dec) _mm=12 ;;
                esac
                case "$_ts" in
                    [0-2][0-9]:[0-5][0-9]:[0-6][0-9])
                        _hh=${_ts%%:*}; _rest=${_ts#*:}; _mi=${_rest%%:*}; _ss=${_rest#*:} ;;
                esac
                case "$_dd" in [0-9]) _dd="0$_dd" ;; esac
                unset _ts _rest
            else
                # No openssl: DER validity times are plain ASCII (UTCTime
                # YYMMDDHHMMSSZ or GeneralizedTime YYYYMMDDHHMMSSZ) — notBefore
                # is the first match, notAfter the second. Heuristic fallback.
                _times=$(grep -a -oE '[0-9]{12}Z|[0-9]{14}Z' "$_der" 2>/dev/null | head -n 2 | tail -n 1)
                case ${#_times} in
                    13) _yy="20$(printf '%s' "$_times" | cut -c1-2)"; _mm=$(printf '%s' "$_times" | cut -c3-4); _dd=$(printf '%s' "$_times" | cut -c5-6); _hh=$(printf '%s' "$_times" | cut -c7-8); _mi=$(printf '%s' "$_times" | cut -c9-10); _ss=$(printf '%s' "$_times" | cut -c11-12) ;;
                    15) _yy=$(printf '%s' "$_times" | cut -c1-4); _mm=$(printf '%s' "$_times" | cut -c5-6); _dd=$(printf '%s' "$_times" | cut -c7-8); _hh=$(printf '%s' "$_times" | cut -c9-10); _mi=$(printf '%s' "$_times" | cut -c11-12); _ss=$(printf '%s' "$_times" | cut -c13-14) ;;
                esac
            fi
            case "$_yy" in [0-9][0-9][0-9][0-9]) ;; *) _yy="" ;; esac
            case "$_mm" in 0[1-9]|1[0-2]) ;; *) _yy="" ;; esac
            case "$_dd" in 0[1-9]|[12][0-9]|3[01]) ;; *) _yy="" ;; esac
            case "$_hh" in [01][0-9]|2[0-3]) ;; *) _yy="" ;; esac
            case "$_mi" in [0-5][0-9]) ;; *) _yy="" ;; esac
            case "$_ss" in [0-5][0-9]) ;; *) _yy="" ;; esac
            if [ -n "$_yy" ]; then
                _ep=$(_epoch "$_yy" "$_mm" "$_dd" "$_hh" "$_mi" "$_ss")
                if [ -n "$_ep" ]; then
                    if [ -z "$KB_EXPIRES_EPOCH" ] || [ "$_ep" -lt "$KB_EXPIRES_EPOCH" ]; then
                        KB_EXPIRES_EPOCH=$_ep
                        KB_EXPIRES="${_yy}-${_mm}-${_dd}"
                        KB_EXPIRES_AT="${_yy}-${_mm}-${_dd} ${_hh}:${_mi}"
                    fi
                fi
            fi
            unset _end _times _yy _mm _dd _hh _mi _ss _ep
        fi
        _ci=$((_ci + 1))
    done
    unset _ci
    if [ -s "$_tmpd/cert1.der" ]; then
        _der="$_tmpd/cert1.der"
        # A NOT_APPROVED marker in the keybox leaf does NOT fail the verdict
        # on the TEESimulator engine (it re-signs the leaf; STRONG verified
        # on-device with such a key), so report it as unknown, never bad.
        if grep -a -q 'NOT_APPROVED' "$_der" 2>/dev/null; then KB_APPROVED=unknown; else KB_APPROVED=1; fi
    fi
    if [ -n "$_ossl" ] && [ -n "$_ser_all" ]; then
        _ser_all=$(printf '%s' "$_ser_all" | tr 'A-F' 'a-f')
        for _s in $_ser_all; do
            while [ "${#_s}" -gt 1 ]; do case "$_s" in 0*) _s=${_s#0} ;; *) break ;; esac; done
            [ -n "$_s" ] || _s=0
            [ -z "$KB_SERIAL" ] && KB_SERIAL="$_s"
            KB_SERIALS="$KB_SERIALS $_s"
        done
        unset _ser _s _ser_all
    elif [ -s "$_allder" ]; then
        # Fallback without openssl: DER has each serial right after the
        # fixed v3 version wrapper (a0 03 02 01 02, then INTEGER tag+len).
        # Walk every occurrence in the concatenated cert stream.
        _hex=$(od -An -tx1 "$_allder" 2>/dev/null | tr -d ' \n')
        KB_SERIALS=""
        while case "$_hex" in *a00302010202*) true ;; *) false ;; esac; do
            _hex=${_hex#*a00302010202}
            _lenhex=$(printf '%s' "$_hex" | cut -c1-2)
            case "$_lenhex" in ''|*[!0-9a-fA-F]*) break ;; esac
            _len=$((0x$_lenhex))
            if [ "$_len" -le 0 ] || [ "$_len" -gt 32 ]; then break; fi
            _ser=$(printf '%s' "$_hex" | cut -c3-$((2 + _len * 2)))
            while [ "${#_ser}" -gt 1 ]; do case "$_ser" in 0*) _ser=${_ser#0} ;; *) break ;; esac; done
            [ -n "$_ser" ] || _ser=0
            [ -z "$KB_SERIAL" ] && KB_SERIAL="$_ser"
            KB_SERIALS="$KB_SERIALS $_ser"
            _hex=$(printf '%s' "$_hex" | cut -c$((3 + _len * 2))-)
        done
        unset _ser _lenhex _len
    fi
    if [ -n "$KB_SERIALS" ]; then
        # Any revoked link (leaf or intermediate) poisons the chain
        # server-side. Serials are normalized lowercase hex without
        # leading zeros, the key format in Google's attestation status list.
        _crl="$CONFIG_DIR/alwaysstrong/attestation_status.json"
        if [ -s "$_crl" ]; then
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
    unset _allder _hex _der _out _ser KB_SERIALS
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
    _kb_validate "$KB_FILE" "$_tmpd" "$_ossl"
    rm -rf "$_tmpd" 2>/dev/null
    unset _tmpd _end _ossl KB_NOW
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
    _patch_ok=0
    _patch_ok_value "$_patch" && _patch_ok=1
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
    if [ "$_patch_ok" = 0 ] || [ "$KB_PRESENT" = 0 ] || [ "$KB_APPROVED" = 0 ] || [ "$KB_REVOKED" = 1 ] || [ "$KB_INVALID" = 1 ]; then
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
    if [ "$_patch_ok" = 1 ] && [ "$KB_PRESENT" = 1 ] && [ "$KB_REVOKED" = 0 ] && [ "$KB_INVALID" = 0 ]; then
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
    kv patch_ok "$_patch_ok"
    kv kb_present "$KB_PRESENT"; kv kb_size "$KB_SIZE"; kv kb_name "$_kbname"
    kv kb_source "$(as_get kb_source 2>/dev/null)"
    kv kb_approved "$KB_APPROVED"; kv kb_expires "$KB_EXPIRES"; kv kb_age_days "$KB_AGE"
    kv kb_expires_at "${KB_EXPIRES_AT:-$KB_EXPIRES}"; kv kb_expires_epoch "$KB_EXPIRES_EPOCH"
    kv kb_revoked "$KB_REVOKED"
    kv kb_expired "$_expired"
    kv kb_valid "$KB_VALID"
    kv kb_invalid "$KB_INVALID"
    kv kb_invalid_reason "$KB_INVALID_REASON"
    kv zyg_injected "$_zyg"; kv tee_running "$_tee"; kv target_gms "$_tgt"
    kv conflicts "$_conf"
    unset _pf _model _device _patch _fp _patch_ok _kbname _zyg _tee _tgt _conf _overall _level _expired
}

kb_inspect() {
    _ki_file="$1"
    if [ -z "$_ki_file" ] || [ ! -s "$_ki_file" ]; then
        kv kb_inspect_error missing
        unset _ki_file
        return 1
    fi
    _kb_state "$_ki_file"
    _ki_expired=0
    if [ -n "$KB_EXPIRES_EPOCH" ]; then
        _ki_now=$(date +%s 2>/dev/null)
        case "$_ki_now" in ''|*[!0-9]*) ;; *) [ "$KB_EXPIRES_EPOCH" -le "$_ki_now" ] && _ki_expired=1 ;; esac
        unset _ki_now
    else
        case "$KB_EXPIRES" in ????-??-??)
            _ki_today=$(date '+%Y-%m-%d' 2>/dev/null)
            [ "$(printf '%s\n%s\n' "$KB_EXPIRES" "$_ki_today" | LC_ALL=C sort | head -n1)" = "$KB_EXPIRES" ] && _ki_expired=1
            unset _ki_today ;; esac
    fi
    kv kb_valid "$KB_VALID"
    kv kb_invalid "$KB_INVALID"
    kv kb_invalid_reason "$KB_INVALID_REASON"
    kv kb_approved "$KB_APPROVED"
    kv kb_expires "$KB_EXPIRES"
    kv kb_expires_at "$KB_EXPIRES_AT"
    kv kb_expires_epoch "$KB_EXPIRES_EPOCH"
    kv kb_expired "$_ki_expired"
    kv kb_revoked "$KB_REVOKED"
    kv kb_device_id "$KB_DEVICE_ID"
    kv kb_algo "$KB_ALGO"
    kv kb_serial "$KB_SERIAL"
    kv kb_size "$KB_SIZE"
    unset _ki_file _ki_expired
    return 0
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
    _patch_ok=0
    _patch_ok_value "$_patch" && _patch_ok=1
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
    if [ "$KB_PRESENT" = 0 ] || [ "$KB_APPROVED" = 0 ] || [ "$_kb_expired" = 1 ] || [ "$KB_REVOKED" = 1 ] || [ "$KB_INVALID" = 1 ]; then
        if as_on custom_keybox 2>/dev/null; then
            # Auto-fetch is off for a custom keybox: never overwrite the
            # user's file or turn a bad key into a silent STRONG. Surface
            # the actual reason and let the user pick another keybox.
            if [ "$KB_PRESENT" = 0 ]; then
                _err="custom keybox is missing"
            elif [ "$KB_INVALID" = 1 ]; then
                _err="custom keybox is invalid"
            elif [ "$KB_REVOKED" = 1 ]; then
                _err="custom keybox is revoked"
            elif [ "$_kb_expired" = 1 ]; then
                _err="custom keybox is expired"
            else
                _err="custom keybox is not approved"
            fi
        else
            sh "$MODPATH/keybox_fetch.sh" >/dev/null 2>&1 || true
            echo "doctor: keybox refreshed"
        fi
    fi
    unset _kb_expired
    sh "$MODPATH/sync_patch.sh" boot >/dev/null 2>&1 || true
    as_killpi 2>/dev/null || true
    unset _pf _patch _patch_ok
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
    status)  status ;;
    fix)     fix ;;
    logs)    logs "$2" ;;
    inspect) kb_inspect "$2" ;;
    *) echo "usage: doctor.sh status|fix|logs [name]|inspect <file>"; exit 1 ;;
esac
