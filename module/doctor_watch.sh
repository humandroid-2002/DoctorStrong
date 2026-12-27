#!/system/bin/sh
# DoctorStrong — event-driven doctor watchdog.
#
# The old watchdog only woke every 60s. This one runs an inotifyd watcher over
# the files doctor.sh actually reads (keybox, active PIF, target list, patch,
# config and the cached revocation indexes): when one of them changes, the
# daemon is signalled and runs the same status/fix pass as before. A 5-minute
# fallback and a wakeup at the keybox's notAfter cover the states no file event
# can announce (clock changes, process loss, server-side revocation arriving
# later). Repair policy is unchanged: first fixable drop below STRONG repairs
# immediately, repeats are throttled to one attempt per 5 minutes, and a custom
# keybox is never replaced.
#
#   doctor_watch.sh daemon  -> run the watchdog (started by service.sh)
#   doctor_watch.sh check   -> one status/fix pass
#   doctor_watch.sh alive   -> exit 0 if the daemon is running
#   doctor_watch.sh stop    -> stop the daemon and its inotifyd
#   doctor_watch.sh EVENTS WATCHED_DIR [NAME]
#                           -> inotifyd callback; signals the daemon

case "$0" in
    */*) _DW_DIR=$(cd "${0%/*}" 2>/dev/null && pwd) ;;
    *)   _DW_DIR="$PWD" ;;
esac
[ -n "$_DW_DIR" ] || _DW_DIR=/data/adb/modules/tricky_store
MODPATH="$_DW_DIR"
CONFIG_DIR="${AS_CFG_ROOT:-/data/adb/tricky_store}"
AS_DIR="$CONFIG_DIR/alwaysstrong"
AS_TMP="$AS_DIR/tmp"
LOCK_DIR="$AS_TMP/doctor_watch.lock"
PIDFILE="$LOCK_DIR/pid"
INOT_PIDFILE="$AS_TMP/doctor_watch.inotifyd.pid"
EXPIRYFILE="$AS_TMP/doctor_watch.expiry"
case "$0" in
    /*) _DW_SELF="$0" ;;
    *)  _DW_SELF="$_DW_DIR/${0##*/}" ;;
esac

_dw_pid_matches() {
    _dw_pm_pid="$1"; _dw_pm_word="$2"
    case "$_dw_pm_pid" in ''|*[!0-9]*) return 1 ;; esac
    kill -0 "$_dw_pm_pid" 2>/dev/null || return 1
    [ -r "/proc/$_dw_pm_pid/cmdline" ] || return 1
    tr '\0' ' ' < "/proc/$_dw_pm_pid/cmdline" 2>/dev/null | grep -qF "$_dw_pm_word" || return 1
    return 0
}

# Inotify callback: keep this path tiny and before sourcing as_store.sh, because
# every event in a watched directory spawns it. Ignore names doctor.sh does not
# read (state, tmp, logs...) and wake the daemon with USR1.
case "${1:-daemon}" in
    daemon|check|alive|stop) ;;
    *)
        _dw_fn="${3:-}"
        [ -n "$_dw_fn" ] || exit 0
        _dw_hit=0
        if [ "${2:-}" = "$CONFIG_DIR" ]; then
            case "$_dw_fn" in
                keybox.xml|keybox.xml.bak|pif.prop|custom.pif.prop|security_patch.txt|target.txt) _dw_hit=1 ;;
            esac
        elif [ "${2:-}" = "$AS_DIR" ]; then
            case "$_dw_fn" in
                config|keys_index.json|attestation_status.json) _dw_hit=1 ;;
            esac
        elif [ "${2:-}" = "$MODPATH" ]; then
            case "$_dw_fn" in
                pif.prop|custom.pif.prop) _dw_hit=1 ;;
            esac
        fi
        [ "$_dw_hit" = 1 ] || exit 0
        _dw_cb_pid=$(cat "$PIDFILE" 2>/dev/null)
        _dw_pid_matches "$_dw_cb_pid" doctor_watch.sh || exit 0
        kill -USR1 "$_dw_cb_pid" 2>/dev/null || :
        exit 0
        ;;
esac

[ -f "$MODPATH/as_store.sh" ] || exit 1
. "$MODPATH/as_store.sh"
as_init 2>/dev/null

_dw_log() {
    log -t "DoctorStrong-watchdog" "$1" 2>/dev/null || :
}

_dw_expiry_from() {
    _dw_ef_exp=$(printf '%s\n' "$1" | sed -n 's/^kb_expires_epoch=//p' | head -1)
    case "$_dw_ef_exp" in
        ''|*[!0-9]*) rm -f "$EXPIRYFILE" 2>/dev/null ;;
        *) printf '%s\n' "$_dw_ef_exp" > "$EXPIRYFILE" 2>/dev/null ;;
    esac
}

_dw_check_once() {
    _dw_cm=$(as_get check_mode 2>/dev/null)
    case "$_dw_cm" in loss|both) ;; *) return 0 ;; esac
    [ -x "$MODPATH/doctor.sh" ] || return 0

    _dw_dst=$(sh "$MODPATH/doctor.sh" status 2>/dev/null)
    _dw_expiry_from "$_dw_dst"
    _dw_lv=$(printf '%s\n' "$_dw_dst" | sed -n 's/^level=//p' | head -1)
    case "$_dw_lv" in ''|*[!0-9]*) return 0 ;; esac

    _dw_prev=$(st_get doctor_last_level 2>/dev/null)
    if [ "$_dw_lv" = 3 ]; then
        st_set doctor_last_fix 0 2>/dev/null
        st_set doctor_last_level 3 2>/dev/null
        return 0
    fi

    _dw_pok=$(printf '%s\n' "$_dw_dst" | sed -n 's/^patch_ok=//p' | head -1)
    _dw_kbp=$(printf '%s\n' "$_dw_dst" | sed -n 's/^kb_present=//p' | head -1)
    _dw_kbr=$(printf '%s\n' "$_dw_dst" | sed -n 's/^kb_revoked=//p' | head -1)
    _dw_kbi=$(printf '%s\n' "$_dw_dst" | sed -n 's/^kb_invalid=//p' | head -1)
    _dw_kbe=$(printf '%s\n' "$_dw_dst" | sed -n 's/^kb_expires=//p' | head -1)
    _dw_today=$(date '+%Y-%m-%d' 2>/dev/null)
    _dw_fix=0
    [ "$_dw_pok" = 0 ] && _dw_fix=1
    if ! as_on custom_keybox 2>/dev/null; then
        [ "$_dw_kbp" = 0 ] && _dw_fix=1
        [ "$_dw_kbr" = 1 ] && _dw_fix=1
        [ "$_dw_kbi" = 1 ] && _dw_fix=1
        case "$_dw_kbe" in ????-??-??)
            [ "$(printf '%s\n%s\n' "$_dw_kbe" "$_dw_today" | LC_ALL=C sort | head -n1)" = "$_dw_kbe" ] && _dw_fix=1 ;;
        esac
    fi
    unset _dw_dst _dw_pok _dw_kbp _dw_kbr _dw_kbi _dw_kbe _dw_today

    st_set doctor_last_level "$_dw_lv" 2>/dev/null
    [ "$_dw_fix" = 0 ] && return 0

    _dw_now=$(date +%s 2>/dev/null)
    case "$_dw_now" in ''|*[!0-9]*) return 0 ;; esac
    _dw_last=$(st_get doctor_last_fix 2>/dev/null)
    case "$_dw_last" in ''|*[!0-9]*) _dw_last=0 ;; esac
    _dw_th="${DOCTOR_WATCH_THROTTLE:-300}"
    case "$_dw_th" in ''|*[!0-9]*) _dw_th=300 ;; esac
    if [ "$_dw_prev" != 3 ] && [ $((_dw_now - _dw_last)) -lt "$_dw_th" ]; then
        return 0
    fi

    st_set doctor_last_fix "$_dw_now" 2>/dev/null
    _dw_log "doctor: below STRONG with fixable breakage — repairing"
    sh "$MODPATH/doctor.sh" fix 2>&1 | log -t "DoctorStrong-watchdog"
    [ -x "$MODPATH/status_fetch.sh" ] && sh "$MODPATH/status_fetch.sh" >/dev/null 2>&1
    _dw_dst2=$(sh "$MODPATH/doctor.sh" status 2>/dev/null)
    _dw_expiry_from "$_dw_dst2"
    _dw_lv2=$(printf '%s\n' "$_dw_dst2" | sed -n 's/^level=//p' | head -1)
    case "$_dw_lv2" in
        3)
            st_set doctor_last_fix 0 2>/dev/null
            st_set doctor_last_level 3 2>/dev/null
            ;;
        ''|*[!0-9]*) ;;
        *) st_set doctor_last_level "$_dw_lv2" 2>/dev/null ;;
    esac
}

_dw_delay() {
    _dw_dl_base="${DOCTOR_WATCH_FALLBACK:-300}"
    case "$_dw_dl_base" in ''|*[!0-9]*|0) _dw_dl_base=300 ;; esac
    [ "$HAVE_INOT" = 1 ] || _dw_dl_base=60
    _dw_dl_exp=$(cat "$EXPIRYFILE" 2>/dev/null)
    case "$_dw_dl_exp" in
        ''|*[!0-9]*) ;;
        *)
            _dw_dl_now=$(date +%s 2>/dev/null)
            case "$_dw_dl_now" in
                ''|*[!0-9]*) ;;
                *)
                    # doctor treats expires <= now as expired, so wake just after.
                    _dw_dl_left=$((_dw_dl_exp - _dw_dl_now + 1))
                    if [ "$_dw_dl_left" -gt 0 ] && [ "$_dw_dl_left" -lt "$_dw_dl_base" ]; then
                        _dw_dl_base=$_dw_dl_left
                    fi
                    ;;
            esac
            ;;
    esac
    printf '%s\n' "$_dw_dl_base"
}

_dw_start_inotify() {
    INOT_PID=""
    command -v inotifyd >/dev/null 2>&1 || return 1
    [ -x "$_DW_SELF" ] || return 1
    [ -d "$CONFIG_DIR" ] && [ -d "$AS_DIR" ] && [ -d "$MODPATH" ] || return 1
    inotifyd "$_DW_SELF" "${CONFIG_DIR}:mywde" "${AS_DIR}:mywde" "${MODPATH}:mywde" >/dev/null 2>&1 &
    INOT_PID=$!
    printf '%s\n' "$INOT_PID" > "$INOT_PIDFILE" 2>/dev/null
    return 0
}

_dw_cleanup() {
    [ "${_DW_CLEANED:-0}" = 1 ] && return 0
    _DW_CLEANED=1
    [ -n "$WAIT_PID" ] && kill "$WAIT_PID" 2>/dev/null
    [ -n "$INOT_PID" ] && kill "$INOT_PID" 2>/dev/null
    _dw_cp=$(cat "$PIDFILE" 2>/dev/null)
    [ "$_dw_cp" = "$$" ] && rm -rf "$LOCK_DIR" 2>/dev/null
    rm -f "$INOT_PIDFILE" "$EXPIRYFILE" 2>/dev/null
    return 0
}

_dw_wake() {
    WAKE=1
    [ -n "$WAIT_PID" ] && kill "$WAIT_PID" 2>/dev/null
}

_dw_daemon() {
    if _dw_pid_matches "$(cat "$PIDFILE" 2>/dev/null)" doctor_watch.sh; then
        _dw_log "doctor watchdog already running"
        return 0
    fi
    rm -rf "$LOCK_DIR" 2>/dev/null
    mkdir -p "$AS_TMP" 2>/dev/null
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
        _dw_log "doctor watchdog lock busy, not starting"
        return 1
    fi
    printf '%s\n' "$$" > "$PIDFILE" 2>/dev/null || { rm -rf "$LOCK_DIR" 2>/dev/null; return 1; }

    # An orphaned inotifyd from a SIGKILLed daemon would keep firing callbacks
    # at the lock/pid; stop it before starting the replacement.
    _dw_old_inot=$(cat "$INOT_PIDFILE" 2>/dev/null)
    _dw_pid_matches "$_dw_old_inot" inotifyd && kill "$_dw_old_inot" 2>/dev/null
    rm -f "$INOT_PIDFILE" "$EXPIRYFILE" 2>/dev/null

    _DW_CLEANED=0
    WAIT_PID=""
    INOT_PID=""
    WAKE=1
    HAVE_INOT=0
    trap '_dw_wake' USR1
    trap '_dw_cleanup' EXIT
    trap '_dw_cleanup; exit 0' INT TERM HUP

    if _dw_start_inotify; then
        HAVE_INOT=1
        _dw_log "doctor watchdog started (event-driven inotifyd + ${DOCTOR_WATCH_FALLBACK:-300}s fallback)"
    else
        _dw_log "doctor watchdog started (inotifyd unavailable, polling only)"
    fi

    while :; do
        if [ "${WAKE:-0}" = 0 ]; then
            if [ "$HAVE_INOT" = 1 ] && [ -n "$INOT_PID" ] && ! kill -0 "$INOT_PID" 2>/dev/null; then
                _dw_log "inotifyd exited, restarting"
                if ! _dw_start_inotify; then
                    HAVE_INOT=0
                fi
            fi
            _dw_sleep=$(_dw_delay)
            sleep "$_dw_sleep" &
            WAIT_PID=$!
            # A signal arriving between the WAKE check above and WAIT_PID being
            # set has nobody to kill the sleep yet; abort it here instead of
            # sitting out the full fallback/expiry with an event pending.
            [ "${WAKE:-0}" = 1 ] && kill "$WAIT_PID" 2>/dev/null
            wait "$WAIT_PID" 2>/dev/null
            WAIT_PID=""
        fi
        WAKE=0
        _dw_check_once
    done
}

_dw_stop() {
    _dw_sp=$(cat "$PIDFILE" 2>/dev/null)
    if _dw_pid_matches "$_dw_sp" doctor_watch.sh; then
        kill -TERM "$_dw_sp" 2>/dev/null
        _dw_w=0
        while [ "$_dw_w" -lt 3 ] && _dw_pid_matches "$_dw_sp" doctor_watch.sh; do
            sleep 1
            _dw_w=$((_dw_w + 1))
        done
        _dw_pid_matches "$_dw_sp" doctor_watch.sh && kill -KILL "$_dw_sp" 2>/dev/null
    fi
    _dw_si=$(cat "$INOT_PIDFILE" 2>/dev/null)
    _dw_pid_matches "$_dw_si" inotifyd && kill "$_dw_si" 2>/dev/null
    rm -rf "$LOCK_DIR" 2>/dev/null
    rm -f "$INOT_PIDFILE" "$EXPIRYFILE" 2>/dev/null
    return 0
}

case "$1" in
    daemon) _dw_daemon ;;
    check)  _dw_check_once ;;
    alive)
        _dw_pid_matches "$(cat "$PIDFILE" 2>/dev/null)" doctor_watch.sh
        ;;
    stop)   _dw_stop ;;
    *)      echo "usage: doctor_watch.sh daemon|check|alive|stop" >&2; exit 1 ;;
esac
