#!/system/bin/sh
# Play Integrity engine adapter — PlayIntegrityFix (inject-s).
#
# The shared module scripts never touch a pif file directly; they go through the
# functions here. build.sh overlays exactly one adapter per build, so action.sh,
# service.sh, pif_native_fetch.sh and customize.sh are identical in both.
#
# inject-s reads pif.prop straight from the module dir — no migrate.sh, no
# custom.pif.prop. Its spoof flags are true/false.

ENGINE=inject
ENGINE_NAME="PlayIntegrityFix (inject-s)"

# Upstream files (from the PIF zip) that customize.sh installs.
ENGINE_FILES="autopif.sh security_patch.sh pif.prop"

# Prop files the STRONG flags are enforced on, module dir first.
engine_pif_targets() {
    echo "$MODPATH/pif.prop $CONFIG_DIR/pif.prop"
}

# STRONG spoof defaults, in this engine's naming (inject-s uses true/false).
#   spoofProvider=false      leave the keystore provider alone — TEESimulator
#                            supplies the hardware-attested one STRONG needs.
#   spoofVendingBuild=true   Play Store build spoof (Fork calls this
#                            spoofVendingFinger).
# Any of these can be overridden per-key from the WebUI Advanced tab, which
# writes `key=value` lines into /data/adb/tricky_store/alwaysstrong/spoof.conf. Some wallet /
# banking apps only pass with a flag flipped (e.g. spoofProps=false on a Poco F8
# Pro). engine_enforce_spoof re-applies these on every boot/hourly pass, so an
# override in spoof.conf survives — without it a flipped flag would silently
# revert an hour after boot.
engine_spoof_defaults() {
    # spoofVendingBuild spoofs the Play Store (Vending) build/fingerprint — the
    # inject-s equivalent of Fork's spoofVendingFinger. On Android 10–12L (device's
    # REAL sdk ≤ 32) it breaks Play Integrity / GMS, so it defaults OFF there; on
    # Android 13+ (sdk 33+) it stays ON. Keyed on the real android version, not the
    # spoofed one. spoof.conf can still override it per device (WebUI Advanced tab).
    _svb=true
    _sdk=$(getprop ro.build.version.sdk 2>/dev/null)
    case "$_sdk" in ''|*[!0-9]*) : ;; *) [ "$_sdk" -le 32 ] && _svb=false ;; esac
    echo "spoofBuild=true spoofProps=true spoofProvider=false spoofSignature=false spoofVendingBuild=$_svb spoofVendingSdk=false DEBUG=false"
}

# Effective value for a spoof key: the spoof.conf override if present, else the
# STRONG default passed in $2.
engine_spoof_val() {
    _ov=$(sed -n "s/^$1=//p" "$CONFIG_DIR/alwaysstrong/spoof.conf" 2>/dev/null | head -1 | tr -d ' \t\r')
    [ -z "$_ov" ] && _ov=$(sed -n "s/^$1=//p" "$CONFIG_DIR/spoof.conf" 2>/dev/null | head -1 | tr -d ' \t\r')
    [ -n "$_ov" ] && echo "$_ov" || echo "$2"
}

# Space-separated key=value list with overrides applied (for engine_enforce_spoof).
engine_spoof_kv() {
    _out=""
    for _kv in $(engine_spoof_defaults); do
        _out="$_out ${_kv%=*}=$(engine_spoof_val "${_kv%=*}" "${_kv#*=}")"
    done
    echo $_out
}

# Same list, one per line — appended to a freshly fetched fingerprint.
engine_spoof_block() {
    for _kv in $(engine_spoof_kv); do echo "$_kv"; done
}

# engine_install_pif SRC — put a fingerprint where the zygisk reads it. The
# config-dir copy is what the WebUI, sync_patch and the status row read.
# Non-zero when this engine can't consume SRC, so callers fall through to the
# next fingerprint source instead of reporting a success that never landed.
engine_install_pif() {
    _src="$1"
    [ -s "$_src" ] || return 1
    mkdir -p "$CONFIG_DIR"
    # Keep the full source pif.prop (Fork/PIF format). Stripping to identity-only
    # drops ro.build/ro.product/first_api_level props that inject-s needs to spoof;
    # without them most beta/canary fingerprints fail STRONG on RKP-keyboxed devices.
    # engine_enforce_spoof normalizes the known spoof flags (true/false) in place
    # while preserving all other lines (ro.*, BRAND, ID, etc.).
    grep -q '^FINGERPRINT=' "$_src" 2>/dev/null || return 1
    cp -f "$_src" "$MODPATH/pif.prop" 2>/dev/null
    cp -f "$MODPATH/pif.prop" "$CONFIG_DIR/pif.prop" 2>/dev/null
    # leftovers from a Fork install upgraded in place
    rm -f "$MODPATH/custom.pif.prop" "$MODPATH/custom.pif.json" 2>/dev/null
    [ -s "$MODPATH/pif.prop" ] || return 1
    engine_enforce_spoof
    return 0
}

# engine_autopif — upstream's own fetcher; the fallback when our native crawl
# fails. It writes $MODPATH/pif.prop itself and does not report failure through
# its exit code, so check the file it left behind. 0 on success.
engine_autopif() {
    [ -f "$MODPATH/autopif.sh" ] || return 1
    sh "$MODPATH/autopif.sh"
    grep -q 'FINGERPRINT=google/' "$MODPATH/pif.prop" 2>/dev/null || return 1
    mkdir -p "$CONFIG_DIR"
    cp -f "$MODPATH/pif.prop" "$CONFIG_DIR/pif.prop" 2>/dev/null
    engine_enforce_spoof
    return 0
}

# Resolve the native asfetch binary for this device's ABI (empty if there is
# none — e.g. the build shipped no prebuilt for it, or the exec bit isn't set
# yet during install). Its `enforce-spoof` subcommand does the whole rewrite in
# ONE process; pure local file I/O, so it needs no watchdog/timeout.
_engine_asfetch() {
    case "$(uname -m 2>/dev/null)" in
        aarch64)        _ea_abi=arm64-v8a ;;
        armv7*|armv8l)  _ea_abi=armeabi-v7a ;;
        x86_64)         _ea_abi=x86_64 ;;
        i?86|i686)      _ea_abi=x86 ;;
        *)              return 1 ;;
    esac
    [ -x "$MODPATH/bin/$_ea_abi/asfetch" ] && echo "$MODPATH/bin/$_ea_abi/asfetch"
}

# Apply the STRONG flags to every prop file this engine may read.
engine_enforce_spoof() {
    # engine_spoof_kv is deterministic (real sdk + spoof.conf, not the target
    # file), so compute it ONCE rather than once per target file.
    _kvs=$(engine_spoof_kv)
    [ -n "$_kvs" ] || return 0
    # Fast path: one native asfetch process replaces+appends every key across all
    # target files (vs a sed + grep spawned per file). Same result as the shell
    # fallback below on the prop files this module writes; on a file with no final
    # newline it is actually safer (sed's append would glue onto the last line).
    _af=$(_engine_asfetch 2>/dev/null)
    if [ -n "$_af" ] && "$_af" enforce-spoof --kv "$_kvs" $(engine_pif_targets) 2>/dev/null; then
        return 0
    fi
    # Shell fallback (no prebuilt for this ABI, or the native call failed): ONE sed
    # pass per file (one -e per key) instead of a grep+sed per key, then append any
    # key the file lacked (one grep per file + a spawn-free check). Idempotent, so
    # re-running after a partial native pass is harmless.
    _sed=${SED_I:-sed -i}
    _script=""
    for _kv in $_kvs; do
        # spoof.conf can be hand-edited: escape sed's backreference/escapes and
        # our delimiter so a value cannot alter the sed script.
        _sv=$(printf '%s' "${_kv#*=}" | sed 's/[\\&|]/\\&/g')
        _script="$_script -e s|^${_kv%=*}=.*|${_kv%=*}=${_sv}|"
    done
    for _f in $(engine_pif_targets); do
        [ -f "$_f" ] || continue
        $_sed $_script "$_f"
        _have=$(grep -oE '^[A-Za-z][A-Za-z0-9_]*=' "$_f" 2>/dev/null | tr -d '\n')
        for _kv in $_kvs; do
            case "$_have" in *"${_kv%=*}="*) ;; *) echo "$_kv" >> "$_f" ;; esac
        done
    done
}

# Seconds before the native crawl / upstream fetcher are killed. Generous on
# purpose: both fetchers time out on their own when nothing arrives (idle
# timeouts / a no-progress watchdog), so these only backstop a stuck process —
# a slow 2G link that is still delivering bytes must not be cut off here.
ENGINE_NATIVE_TIMEOUT=240
ENGINE_AUTOPIF_TIMEOUT=180
