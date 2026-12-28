#!/system/bin/sh
# DoctorStrong — keybox auto-fetch.
#
# Downloads a base64-encoded keybox from the project's keybox mirror
# ($BASE_URL/key), hashes the downloaded bytes locally to detect whether
# anything changed since the last apply, decodes, validates that the payload
# looks like a keybox, then atomically replaces the target file. Override the
# source endpoint with the KEYBOX_BASE_URL env var.
#
# Exit codes:
#   0  keybox updated (new content written)
#   2  no change (already up to date)
#   1  fetch / verify failed (existing keybox preserved)

BASE_URL="${KEYBOX_BASE_URL:-https://evoker.qzz.io}"
KEY_URL="$BASE_URL/key"
HUB_URL="${KEYBOX_HUB_URL:-https://keybox.hzzmonet.io.vn/api/keys}"
REPO_URL="${KEYBOX_REPO_URL:-https://keybox.kowx712.cc/api/keyboxes?per_page=100}"
BROWSER_UA="Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"

CONFIG_DIR=/data/adb/tricky_store
TARGET="$CONFIG_DIR/keybox.xml"
MODPATH="${MODPATH:-/data/adb/modules/tricky_store}"

log() { echo "keybox_fetch: $*"; }
mfr_progress() { [ -n "${KEYBOX_MFR_PROGRESS:-}" ] && printf '%s\n' "$1" > "$KEYBOX_MFR_PROGRESS" 2>/dev/null || :; }

# The custom-keybox switch lives in the store, and without it we cannot tell
# whether the user manages keybox.xml themselves - guessing wrong overwrites
# their file, so this fails closed rather than fetching blind.
if [ -f "$MODPATH/as_store.sh" ]; then
    . "$MODPATH/as_store.sh"
else
    log "as_store.sh missing - refusing to touch the keybox."
    exit 1
fi

# Custom-keybox mode: the user manages keybox.xml themselves via the WebUI —
# never fetch or overwrite it. (Defensive; action.sh/service.sh also gate on this.)
if as_on custom_keybox; then
    log "custom keybox active — skipping fetch."
    exit 2
fi

if [ -z "$BASE_URL" ]; then
    log "no KEYBOX_BASE_URL configured — skipping."
    exit 1
fi

# ---- Resolve tools ----
# No single downloader works on every device: busybox wget's built-in TLS
# stalls mid-stream on the keybox mirror CDN on some devices, while our bundled
# rustls fetcher (asfetch) fails to connect on others. So we try each available
# engine in turn (asfetch → busybox wget → curl → system wget) and keep the
# first that actually returns bytes — never trust one tool to always work.
SELF_DIR=$(cd "${0%/*}" 2>/dev/null && pwd)
[ -z "$SELF_DIR" ] && SELF_DIR=/data/adb/modules/tricky_store
case "$(uname -m)" in
    aarch64)        ABI=arm64-v8a ;;
    armv7*|armv8l)  ABI=armeabi-v7a ;;
    x86_64)         ABI=x86_64 ;;
    i?86)           ABI=x86 ;;
    *)              ABI="" ;;
esac
ASFETCH="$SELF_DIR/bin/$ABI/asfetch"
BB=""
for bb in /data/adb/ksu/bin/busybox /data/adb/magisk/busybox /data/adb/ap/bin/busybox \
          /data/adb/modules/busybox-ndk/system/*/busybox "$(command -v busybox 2>/dev/null)"; do
    [ -n "$bb" ] && [ -x "$bb" ] && BB="$bb" && break
done

# bounded SECS cmd... — run cmd under a hard wall-clock cap. A fetcher that
# never returns (asfetch / wget / curl stuck on a dead route, a hung DNS, a
# TLS stall) used to freeze the whole Action: status_fetch and the first-tap
# keybox fetch called it with no bound at all, so the screen sat after the last
# row with no "done" until the user gave up. Every network step now goes through
# this; the caller falls through to the next engine when the cap trips.
# toybox timeout (Android 10+) and busybox timeout both take -k; -k SIGKILLs a
# command that ignores the SIGTERM, which a `sh` waiting on a child would defer.
TO=""
if timeout -k 1 5 true >/dev/null 2>&1; then TO="timeout -k 3"
elif timeout 5 true >/dev/null 2>&1; then TO="timeout"
elif [ -n "$BB" ] && "$BB" timeout -k 1 5 true >/dev/null 2>&1; then TO="$BB timeout -k 3"
elif [ -n "$BB" ] && "$BB" timeout 5 true >/dev/null 2>&1; then TO="$BB timeout"
fi
bounded() { _bs="$1"; shift; if [ -n "$TO" ]; then $TO "$_bs" "$@"; else "$@"; fi; }

# Caps are set for "definitely dead", never for "slow": each downloader's own
# -T is an IDLE timeout (asfetch, busybox wget, wget) or is paired with a speed
# floor (curl), so a slow link that keeps delivering bytes is never cut off; the
# outer cap only backstops a process that is stuck entirely.
# run_engine NAME OUTFILE URL [UA] — one download attempt with the named engine.
# Each engine's own -T bounds one idle wait; the outer cap bounds the call.
run_engine() {
    rm -f "$2"
    _ue="$4"
    case "$1" in
        asfetch)
            [ -n "$ABI" ] && [ -f "$ASFETCH" ] && { [ -x "$ASFETCH" ] || chmod 0755 "$ASFETCH" 2>/dev/null; } || return 1
            if [ -n "$_ue" ]; then bounded 90 "$ASFETCH" -T 15 -A "$_ue" -o "$2" "$3" 2>/dev/null
            else bounded 90 "$ASFETCH" -T 15 -o "$2" "$3" 2>/dev/null; fi ;;
        bb)
            [ -n "$BB" ] || return 1
            if [ -n "$_ue" ]; then bounded 90 "$BB" wget -q -T 20 -U "$_ue" -O "$2" "$3" 2>/dev/null
            else bounded 90 "$BB" wget -q -T 20 -O "$2" "$3" 2>/dev/null; fi ;;
        curl)
            command -v curl >/dev/null 2>&1 || return 1
            if [ -n "$_ue" ]; then bounded 90 curl -fsSL -A "$_ue" --connect-timeout 15 --speed-limit 1 --speed-time 20 --max-time 85 -o "$2" "$3" 2>/dev/null
            else bounded 90 curl -fsSL --connect-timeout 15 --speed-limit 1 --speed-time 20 --max-time 85 -o "$2" "$3" 2>/dev/null; fi ;;
        wget)
            command -v wget >/dev/null 2>&1 || return 1
            if [ -n "$_ue" ]; then bounded 90 wget -q -T 20 -U "$_ue" -O "$2" "$3" 2>/dev/null
            else bounded 90 wget -q -T 20 -O "$2" "$3" 2>/dev/null; fi ;;
    esac
    [ -s "$2" ]
}

# try_fetch OUTFILE URL — try each engine until one returns a non-empty file.
# The engine that last worked is remembered (kb_engine in alwaysstrong/state)
# and tried first, so we don't burn a fetcher's full timeout on every call.
try_fetch() {
    _o="$1"; _u="$2"; _ua="${3:-}"
    _first=$(st_get kb_engine)
    if [ -n "$_first" ]; then
        _order="$_first asfetch bb curl wget"
    else
        _order="curl asfetch bb wget"
    fi
    _seen=" "
    for _e in $_order; do
        case "$_seen" in *" $_e "*) continue ;; esac
        _seen="$_seen$_e "
        if run_engine "$_e" "$_o" "$_u" "$_ua"; then
            [ "$_e" != "$_first" ] && st_set kb_engine "$_e"
            return 0
        fi
    done
    return 1
}

B64DEC=""
if echo dGVzdA== | base64 -d >/dev/null 2>&1; then
    B64DEC="base64 -d"
else
    for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
        if [ -x "$bb" ] && echo dGVzdA== | "$bb" base64 -d >/dev/null 2>&1; then
            B64DEC="$bb base64 -d"; break
        fi
    done
fi
[ -z "$B64DEC" ] && { log "no base64 decoder available."; exit 1; }

SHA256=""
if command -v sha256sum >/dev/null 2>&1; then
    SHA256="sha256sum"
else
    for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
        if [ -x "$bb" ] && echo x | "$bb" sha256sum >/dev/null 2>&1; then
            SHA256="$bb sha256sum"; break
        fi
    done
fi
[ -z "$SHA256" ] && { log "no sha256sum available."; exit 1; }

# ---- Fetch ----
mkdir -p "$CONFIG_DIR"
TMP=$(as_tmp "keybox.$$")
mkdir -p "$TMP"
trap 'rm -rf "$TMP"' EXIT INT TERM

json_str() {
    _js="$1"
    case "$_js" in *"\"$2\":"*) ;; *) return 1 ;; esac
    _js=${_js#*\"$2\":}
    case "$_js" in \"*) _js=${_js#\"} ;; *) return 1 ;; esac
    printf '%s' "${_js%%\"*}"
}

json_num() {
    _jn="$1"
    case "$_jn" in *"\"$2\":"*) ;; *) return 1 ;; esac
    _jn=${_jn#*\"$2\":}
    case "$_jn" in [0-9]*) ;; *) return 1 ;; esac
    printf '%s' "$_jn" | sed 's/[^0-9].*//'
}

json_array() {
    _ja="$1"
    case "$_ja" in *"\"$2\":["*) ;; *) return 1 ;; esac
    _ja=${_ja#*\"$2\":[}
    _ja=${_ja%%]*}
    printf '%s\n' "$_ja" | tr ',' '\n' | tr -d '"'
}

mfr_norm() { printf '%s' "$1" | LC_ALL=C tr 'A-Z' 'a-z' | LC_ALL=C tr -cd 'a-z0-9'; }

mfr_match() {
    _mm=$(mfr_norm "$1")
    case "$_mm" in ''|unknown|unknownmanufacturer) return 1 ;; esac
    case "$MFR_SET" in *"|$_mm|"*) return 0 ;; esac
    return 1
}

load_mfr() {
    MFR_SET="|"; MFR_DISPLAY=""
    _lm_raw="${KEYBOX_MFR_VALUES:-}"
    if [ -z "$_lm_raw" ]; then
        for _lm_p in ro.product.manufacturer ro.product.system.manufacturer ro.product.vendor.manufacturer ro.product.odm.manufacturer ro.product.brand; do
            _lm_v=$(getprop "$_lm_p" 2>/dev/null | tr -d '\r')
            [ -n "$_lm_v" ] || continue
            _lm_raw="${_lm_raw}
${_lm_v}"
        done
    fi
    while IFS= read -r _lm_v; do
        _lm_v=$(printf '%s' "$_lm_v" | tr -d '\r')
        [ -n "$_lm_v" ] || continue
        _lm_n=$(mfr_norm "$_lm_v")
        case "$_lm_n" in ''|unknown|unknownmanufacturer) continue ;; esac
        [ -n "$MFR_DISPLAY" ] || MFR_DISPLAY="$_lm_v"
        case "$MFR_SET" in *"|$_lm_n|"*) ;; *) MFR_SET="${MFR_SET}${_lm_n}|" ;; esac
    done <<EOF
$_lm_raw
EOF
    [ "$MFR_SET" != "|" ]
}

load_mfr_sources() {
    SRC_EVOKER=0; SRC_HUB=0; SRC_REPO=0
    _ls_raw=$(as_get mfr_sources 2>/dev/null | tr ',' ' ')
    for _ls_t in $_ls_raw; do
        case "$_ls_t" in
            evoker|rkp|evoker_rkp) SRC_EVOKER=1 ;;
            keybox_hub|hub) SRC_HUB=1 ;;
            repo|keybox_repo) SRC_REPO=1 ;;
        esac
    done
    if [ "$SRC_EVOKER$SRC_HUB$SRC_REPO" = 000 ]; then
        SRC_EVOKER=1; SRC_HUB=1; SRC_REPO=1
    fi
}

clear_match_state() {
    _cms="$(st_get kb_match_result)$(st_get kb_match_name)$(st_get kb_match_ts)"
    [ -n "$_cms" ] || return 0
    for _cmk in kb_match_result kb_match_manufacturer kb_match_name kb_match_source kb_match_reason kb_match_hash kb_match_expires kb_match_ts; do
        st_del "$_cmk"
    done
}

match_save() {
    _msr="$1"; _msname="$2"; _msource="$3"; _msreason="$4"; _mshash="$5"; _msexp="$6"
    _msts=$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null)
    st_set_multi kb_match_result "$_msr" kb_match_manufacturer "$MFR_DISPLAY" \
        kb_match_name "$_msname" kb_match_source "$_msource" kb_match_reason "$_msreason" \
        kb_match_hash "$_mshash" kb_match_expires "$_msexp" kb_match_ts "$_msts"
}

valid_keybox_xml() {
    [ -s "$1" ] || return 1
    grep -q 'Keybox' "$1" 2>/dev/null || return 1
    grep -q '<AndroidAttestation' "$1" 2>/dev/null || return 1
    grep -q '<PrivateKey' "$1" 2>/dev/null || return 1
    grep -q '<Certificate' "$1" 2>/dev/null || return 1
    return 0
}

notify_keybox_changed() {
    _nmd=$(cd "${0%/*}" 2>/dev/null && pwd)
    [ -f "$_nmd/attest.sh" ] || _nmd=/data/adb/modules/tricky_store
    if [ -f "$_nmd/attest.sh" ]; then
        ( MODPATH="$_nmd"; . "$_nmd/attest.sh" 2>/dev/null
          command -v attest_notify >/dev/null 2>&1 && attest_notify ) >/dev/null 2>&1
    fi
}

fetch_candidate_file() {
    _fc_url="$1"; _fc_sha="$2"; _fc_uaf="$3"
    _fc_ua=""
    [ "$_fc_uaf" = 1 ] && _fc_ua="$BROWSER_UA"
    rm -f "$TMP/cand.dl" "$TMP/cand.xml"
    try_fetch "$TMP/cand.dl" "$_fc_url" "$_fc_ua" || return 1
    [ -s "$TMP/cand.dl" ] || return 1
    if head -c 512 "$TMP/cand.dl" | grep -q '<'; then
        cp -f "$TMP/cand.dl" "$TMP/cand.xml" || return 1
    else
        $B64DEC < "$TMP/cand.dl" > "$TMP/cand.xml" 2>/dev/null
    fi
    valid_keybox_xml "$TMP/cand.xml" || return 1
    if [ -n "$_fc_sha" ] && [ "$_fc_sha" != "-" ]; then
        _fc_want=$(printf '%s' "$_fc_sha" | tr 'A-Z' 'a-z')
        _fc_got=$($SHA256 < "$TMP/cand.xml" | awk '{print tolower($1)}')
        [ "$_fc_got" = "$_fc_want" ] || return 1
    fi
    return 0
}

commit_mfr_candidate() {
    _cc_src="$1"; _cc_name="$2"; _cc_exp="$3"; _cc_file="$4"
    _cc_new=$($SHA256 < "$_cc_file" | awk '{print tolower($1)}')
    _cc_disk=""
    [ -s "$TARGET" ] && _cc_disk=$($SHA256 < "$TARGET" | awk '{print tolower($1)}')
    if [ -n "$_cc_disk" ] && [ "$_cc_disk" = "$_cc_new" ]; then
        log "already up to date ($_cc_name)."
        st_set keybox_name "$_cc_name"
        match_save found "$_cc_name" "$_cc_src" "" "$_cc_new" "$_cc_exp"
        return 2
    fi
    mv -f "$_cc_file" "$TARGET" || { log "mv to $TARGET failed."; return 1; }
    chmod 600 "$TARGET"
    log "$TARGET updated ($(wc -c < "$TARGET") bytes, $_cc_name, $_cc_src)."
    st_set keybox_name "$_cc_name"
    match_save found "$_cc_name" "$_cc_src" "" "$_cc_new" "$_cc_exp"
    notify_keybox_changed
    return 0
}

mfr_parse_repo() {
    : > "$TMP/repo_pairs"
    tr -d '\r\n' < "$TMP/repo.json" | sed 's/[[:space:]]//g' | sed 's/{"id":/\n{"id":/g' > "$TMP/repo.entries"
    _mr_n=0
    while IFS= read -r _e; do
        case "$_e" in *'"id":'*) ;; *) continue ;; esac
        _id=$(json_num "$_e" id)
        [ -n "$_id" ] || continue
        case "$_e" in *'"status":"valid"'*) ;; *) continue ;; esac
        case "$_e" in *'"is_rkp":true'*) ;; *) continue ;; esac
        _exp_raw=$(json_str "$_e" nearest_expiry)
        _exp=$(printf '%s' "$_exp_raw" | cut -c1-19)
        case "$_exp" in ????-??-??T??:??:??) ;; *) continue ;; esac
        [ "$(printf '%s\n%s\n' "$_now" "$_exp" | LC_ALL=C sort | head -n1)" = "$_now" ] || continue
        printf '%s\n' "$_exp" >> "$TMP/repo_exp"
        printf '%s|%s\n' "$_exp" "$_id" >> "$TMP/repo_pairs"
        _mr_n=$((_mr_n + 1))
    done < "$TMP/repo.entries"
    log "keybox repo: $_mr_n valid RKP expiry(ies)."
}

mfr_parse_evoker() {
    _me_mode="${1:-direct}"
    _me_count=0
    tr -d '\r\n' < "$TMP/ev.json" | sed 's/[[:space:]]//g' | sed 's/"sha256_xml"/\n"sha256_xml"/g' > "$TMP/ev.entries"
    while IFS= read -r _e; do
        case "$_e" in *'"sha256_xml":'*) ;; *) continue ;; esac
        _sha=$(json_str "$_e" sha256_xml)
        _file=$(json_str "$_e" file)
        _filename=$(json_str "$_e" filename)
        _exp_raw=$(json_str "$_e" expires_at)
        _exp=$(printf '%s' "$_exp_raw" | cut -c1-19)
        _mfr=$(json_str "$_e" manufacturer)
        _kind=$(json_str "$_e" kind)
        _serials=$(json_array "$_e" serials)
        for _s in $_serials; do
            case "$_s" in ''|*[!A-Za-z0-9]*) continue ;; esac
            printf '%s\n' "$_s" >> "$TMP/ev_serials"
        done
        _ok=1
        case "$_e" in *'"status":"strong"'*) ;; *) _ok=0 ;; esac
        case "$_e" in *'"chain_ok":true'*) ;; *) _ok=0 ;; esac
        case "$_e" in *'"key_match":true'*) ;; *) _ok=0 ;; esac
        case "$_e" in *'"crl_revoked":false'*) ;; *) _ok=0 ;; esac
        [ "$_kind" = rkp ] || _ok=0
        case "$_exp" in
            ????-??-??T??:??:??)
                [ "$(printf '%s\n%s\n' "$_now" "$_exp" | LC_ALL=C sort | head -n1)" = "$_now" ] || _ok=0 ;;
            *) _ok=0 ;;
        esac
        mfr_match "$_mfr" || _ok=0
        case "$_file" in ''|/*|*..*) _ok=0 ;; esac
        [ -n "$_sha" ] && [ -n "$_filename" ] || _ok=0
        [ "$_ok" = 1 ] || continue
        if [ "$_me_mode" = mirror ]; then
            grep -Fqx -e "$_exp" "$TMP/repo_exp" || continue
            _repo_id=$(awk -F'|' -v e="$_exp" '$1==e {print $2; exit}' "$TMP/repo_pairs")
            [ -n "$_repo_id" ] || continue
            printf '%s|4|repo|Keybox Repo #%s|%s/%s|%s|0\n' "$_exp" "$_repo_id" "$BASE_URL" "$_file" "$_sha" >> "$TMP/cands_known"
            _me_count=$((_me_count + 1))
            continue
        fi
        _rank=3
        [ -s "$TMP/repo_exp" ] && grep -Fqx -e "$_exp" "$TMP/repo_exp" && _rank=4
        printf '%s|%s|evoker|%s|%s/%s|%s|0\n' "$_exp" "$_rank" "$_filename" "$BASE_URL" "$_file" "$_sha" >> "$TMP/cands_known"
    done < "$TMP/ev.entries"
    if [ "$_me_mode" = mirror ]; then
        log "keybox repo mirror: $_me_count candidate(s) via evoker."
    fi
}

mfr_parse_hub() {
    tr -d '\r\n' < "$TMP/hub.json" | sed 's/[[:space:]]//g' | sed 's/{"id":/\n{"id":/g' > "$TMP/hub.entries"
    while IFS= read -r _e; do
        case "$_e" in *'"id":'*) ;; *) continue ;; esac
        _id=$(json_num "$_e" id)
        [ -n "$_id" ] || continue
        case "$_e" in *'"status":"strong"'*) ;; *) continue ;; esac
        case "$_e" in *'"is_softbanned":false'*) ;; *) continue ;; esac
        case "$_e" in *'"is_rkp":true'*) ;; *) continue ;; esac
        case "$_e" in
            *'"banned_at":null'*) ;;
            *'"banned_at":'*) continue ;;
        esac
        _mfr=$(json_str "$_e" manufacturer)
        mfr_match "$_mfr" || continue
        _url=$(json_str "$_e" download_url)
        case "$_url" in https://*) ;; *) continue ;; esac
        _dup=0
        _serials=$(json_array "$_e" serials)
        _primary=$(json_str "$_e" primary_serial)
        for _s in $_serials $_primary; do
            case "$_s" in ''|*[!A-Za-z0-9]*) continue ;; esac
            if [ -s "$TMP/ev_serials" ] && grep -Fqx -e "$_s" "$TMP/ev_serials"; then
                _dup=1
                break
            fi
        done
        [ "$_dup" = 0 ] || continue
        _up_raw=$(json_str "$_e" uploaded_at)
        _up=$(printf '%s' "$_up_raw" | cut -c1-19)
        case "$_up" in ????-??-??T??:??:??) ;; *) _up="0000-00-00T00:00:00" ;; esac
        printf '%s|2|keybox_hub|Keybox Hub #%s|%s|-|1\n' "$_up" "$_id" "$_url" >> "$TMP/cands_unknown"
    done < "$TMP/hub.entries"
}

mfr_prefer_disk() {
    [ -n "$DISK_HASH" ] || return 1
    _pd_top=$(head -n1 "$1" | cut -d'|' -f1)
    while IFS='|' read -r _pd_exp _pd_rank _pd_src _pd_label _pd_url _pd_sha _pd_ua; do
        [ "$_pd_exp" = "$_pd_top" ] || break
        if [ "$_pd_sha" != "-" ] && [ "$_pd_sha" = "$DISK_HASH" ]; then
            log "current keybox matches $_pd_label (expires $_pd_exp)."
            st_set keybox_name "$_pd_label"
            match_save found "$_pd_label" "$_pd_src" "" "$_pd_sha" "$_pd_exp"
            return 0
        fi
    done < "$1"
    return 1
}

mfr_try_file() {
    [ -s "$1" ] || return 1
    while IFS='|' read -r _c_exp _c_rank _c_src _c_label _c_url _c_sha _c_ua; do
        [ -n "$_c_url" ] || continue
        [ -n "$_c_label" ] || _c_label="keybox.xml"
        if fetch_candidate_file "$_c_url" "$_c_sha" "$_c_ua"; then
            _c_exp_state=""
            case "$_c_src" in evoker|repo) _c_exp_state="$_c_exp" ;; esac
            commit_mfr_candidate "$_c_src" "$_c_label" "$_c_exp_state" "$TMP/cand.xml"
            _rc=$?
            [ "$_rc" = 0 ] && return 0
            [ "$_rc" = 2 ] && return 2
            log "commit failed for $_c_label ($_c_src)."
        else
            log "candidate unavailable: $_c_label ($_c_src)."
        fi
    done < "$1"
    return 1
}

mfr_main() {
    clear_match_state
    if ! load_mfr; then
        log "cannot determine device manufacturer."
        match_save error "" "" no_manufacturer "" ""
        return 1
    fi
    log "manufacturer match: $MFR_DISPLAY"
    load_mfr_sources
    _src_disp=""
    [ "$SRC_EVOKER" = 1 ] && _src_disp="evoker"
    [ "$SRC_HUB" = 1 ] && _src_disp="${_src_disp:+$_src_disp,}keybox_hub"
    [ "$SRC_REPO" = 1 ] && _src_disp="${_src_disp:+$_src_disp,}repo"
    log "selected sources: $_src_disp"
    : > "$TMP/cands_known"
    : > "$TMP/cands_unknown"
    : > "$TMP/ev_serials"
    : > "$TMP/repo_exp"
    : > "$TMP/repo_pairs"
    _now=$(date -u '+%Y-%m-%dT%H:%M:%S' 2>/dev/null)
    _dl_ok=0
    _repo_ok=0
    _mirror_ev=0
    [ "$SRC_REPO" = 1 ] && [ "$SRC_EVOKER" = 0 ] && _mirror_ev=1
    if [ "$SRC_EVOKER" = 1 ]; then
        mfr_progress evoker
        if try_fetch "$TMP/ev.json" "$BASE_URL/keys.json"; then
            _dl_ok=$((_dl_ok + 1))
        else
            log "evoker index unavailable."
        fi
    fi
    if [ "$SRC_HUB" = 1 ]; then
        mfr_progress hub
        if try_fetch "$TMP/hub.json" "$HUB_URL" "$BROWSER_UA"; then
            _dl_ok=$((_dl_ok + 1))
        else
            log "keybox hub index unavailable."
        fi
    fi
    if [ "$SRC_REPO" = 1 ]; then
        mfr_progress repo
        if try_fetch "$TMP/repo.json" "$REPO_URL" "$BROWSER_UA"; then
            _repo_ok=1
            mfr_parse_repo
        else
            log "keybox repo index unavailable."
        fi
    fi
    if [ "$_mirror_ev" = 1 ]; then
        if [ "$_repo_ok" = 1 ]; then
            mfr_progress repo
            if try_fetch "$TMP/ev.json" "$BASE_URL/keys.json"; then
                log "keybox repo mirror: evoker index fetched."
                _dl_ok=$((_dl_ok + 1))
            else
                log "keybox repo mirror unavailable."
            fi
        else
            log "keybox repo mirror skipped: repo index unavailable."
        fi
    fi
    if [ "$SRC_EVOKER" = 1 ] && [ -s "$TMP/ev.json" ]; then
        mfr_parse_evoker direct
    fi
    if [ "$_mirror_ev" = 1 ] && [ "$_repo_ok" = 1 ] && [ -s "$TMP/ev.json" ]; then
        mfr_parse_evoker mirror
    fi
    if [ "$SRC_HUB" = 1 ] && [ -s "$TMP/hub.json" ]; then
        mfr_parse_hub
    fi
    DISK_HASH=""
    [ -s "$TARGET" ] && DISK_HASH=$($SHA256 < "$TARGET" | awk '{print tolower($1)}')
    if [ -s "$TMP/cands_known" ]; then
        LC_ALL=C sort -r "$TMP/cands_known" > "$TMP/cands_known.sorted"
        if mfr_prefer_disk "$TMP/cands_known.sorted"; then
            return 2
        fi
        mfr_try_file "$TMP/cands_known.sorted"
        _rc=$?
        [ "$_rc" = 0 ] && return 0
        [ "$_rc" = 2 ] && return 2
    fi
    if [ -s "$TMP/cands_unknown" ]; then
        LC_ALL=C sort -r "$TMP/cands_unknown" > "$TMP/cands_unknown.sorted"
        mfr_try_file "$TMP/cands_unknown.sorted"
        _rc=$?
        [ "$_rc" = 0 ] && return 0
        [ "$_rc" = 2 ] && return 2
    fi
    if [ -s "$TMP/cands_known" ] || [ -s "$TMP/cands_unknown" ]; then
        log "all matching keybox downloads failed."
        match_save error "" "" download_failed "" ""
        return 1
    fi
    if [ "$_dl_ok" = 0 ]; then
        log "selected keybox sources unreachable."
        match_save error "" "" sources_unreachable "" ""
        return 1
    fi
    log "no keybox found for manufacturer $MFR_DISPLAY."
    match_save not_found "" "" no_match "" ""
    return 2
}

if as_on mfr_auto_match; then
    mfr_main
    exit $?
fi
clear_match_state
st_del keybox_name

# Source selection (WebUI Diagnostics > Keybox source):
#   repo (default)   — newest-expiry RKP key from the mirror index
#                      ($BASE_URL/keys.json); Evoker /key keys sometimes
#                      carry TEE attestation problems, RKP-chained repo
#                      keys do not. Any repo failure falls back to /key.
#   evoker           — the mirror's single /key payload (base64)
KB_SRC=$(as_get kb_source 2>/dev/null); case "$KB_SRC" in repo|evoker) ;; *) KB_SRC=repo ;; esac
_raw=""
if [ "$KB_SRC" = repo ]; then
    if try_fetch "$TMP/keys.json" "$BASE_URL/keys.json"; then
        _now=$(date -u '+%Y-%m-%dT%H:%M:%S+00:00' 2>/dev/null)
        _entry=$(tr -d '\n' < "$TMP/keys.json" | sed 's/"sha256_xml"/\n"sha256_xml"/g' | while IFS= read -r _e; do
            case "$_e" in *'"chain_ok": true'*'"key_match": true'*|*'"key_match": true'*'"chain_ok": true'*) ;; *) continue ;; esac
            case "$_e" in *'"kind": "rkp"'*) ;; *) continue ;; esac
            printf '%s' "$_e" | grep -qE '"status": ?"revoked"|"crl_revoked": ?true' && continue
            _exp=$(printf '%s' "$_e" | grep -o '"expires_at": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')
            case "$_exp" in ????-??-??T*) ;; *) continue ;; esac
            [ "$(printf '%s\n%s\n' "$_now" "$_exp" | LC_ALL=C sort | head -n1)" = "$_now" ] || continue
            _f=$(printf '%s' "$_e" | grep -o '"file": "[^"]*"' | head -1 | sed 's/.*: "//;s/"$//')
            [ -n "$_f" ] && printf '%s %s\n' "$_exp" "$_f"
        done | LC_ALL=C sort -r | head -1 | cut -d' ' -f2-)
        if [ -n "$_entry" ]; then
            log "repo source: $BASE_URL/$_entry"
            _raw="$BASE_URL/$_entry"
        else
            log "repo index: no eligible RKP key — falling back to /key."
        fi
    else
        log "repo index download failed — falling back to /key."
    fi
fi
[ -n "$_raw" ] || _raw="$KEY_URL"
try_fetch "$TMP/key" "$_raw" || { log "download failed on all engines ($_raw)"; exit 1; }

if [ ! -s "$TMP/key" ]; then
    log "downloaded file is empty."
    exit 1
fi

# ---- Decode ----
# /key payloads are base64; repo index files are raw XML. Always decode/
# copy regardless of cache state so the on-disk XML comparison below
# catches the "user manually swapped the keybox under us" case.
if head -c 512 "$TMP/key" | grep -q '<'; then
    cp -f "$TMP/key" "$TMP/keybox.xml"
else
    $B64DEC < "$TMP/key" > "$TMP/keybox.xml" 2>/dev/null
fi
if [ ! -s "$TMP/keybox.xml" ]; then
    log "decode produced empty output — bad payload."
    exit 1
fi
if ! head -c 4096 "$TMP/keybox.xml" | grep -q "Keybox"; then
    log "payload does not look like a keybox — discarding."
    exit 1
fi

NEW_XML_HASH=$($SHA256 < "$TMP/keybox.xml" | awk '{print tolower($1)}')
DISK_HASH=""
[ -s "$TARGET" ] && DISK_HASH=$($SHA256 < "$TARGET" | awk '{print tolower($1)}')

# ---- Change detection (compare actual on-disk XML, not a side-state) ---
if [ -n "$DISK_HASH" ] && [ "$DISK_HASH" = "$NEW_XML_HASH" ]; then
    log "already up to date."
    exit 2
fi

# ---- Atomic replace ----
mv -f "$TMP/keybox.xml" "$TARGET" || { log "mv to $TARGET failed."; exit 1; }
chmod 600 "$TARGET"
log "$TARGET updated ($(wc -c < "$TARGET") bytes)."

# Tell the attestation engine the keybox changed. TEESimulator-RS and
# TrickyStoreOSS watch this directory themselves; JingMatrix TEESimulator only
# watches /data/adb/teesim, where our keybox is a symlink into here, and inotify
# never sees a write to a symlink's target — its adapter rewrites config.json so
# the daemon re-reads the keybox. No-op on the other engines. Subshell so the
# adapter's variables don't leak into this script.
_md=$(cd "${0%/*}" 2>/dev/null && pwd)
[ -f "$_md/attest.sh" ] || _md=/data/adb/modules/tricky_store
if [ -f "$_md/attest.sh" ]; then
    ( MODPATH="$_md"; . "$_md/attest.sh" 2>/dev/null
      command -v attest_notify >/dev/null 2>&1 && attest_notify ) >/dev/null 2>&1
fi
exit 0
