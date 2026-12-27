#!/system/bin/sh
# DoctorStrong uninstall — clean every artifact we created.

MODDIR=${0%/*}
CONFIG_DIR=/data/adb/tricky_store

# Stop the event-driven doctor watchdog and its inotifyd before its state is
# removed; otherwise they would keep running until the next reboot.
if [ -f "$MODDIR/doctor_watch.sh" ]; then
    AS_CFG_ROOT="$CONFIG_DIR" sh "$MODDIR/doctor_watch.sh" stop >/dev/null 2>&1
fi

# Kill all running module processes (both attestation engines)
for proc in TEESimulator supervisor daemon TrickyStoreOSS; do
    for pid in $(pidof "$proc" 2>/dev/null); do
        kill -9 "$pid" 2>/dev/null
    done
done
pkill -9 -f TEESimulator 2>/dev/null || true
pkill -9 -f org.matrix.TEESimulator 2>/dev/null || true
pkill -9 -f io.github.beakthoven.TrickyStoreOSS 2>/dev/null || true

# Kill GMS + Vending so they reload without our hooks. Vending takes a full
# force-stop (contained, clears its children). GMS takes am kill, not force-stop:
# both route through system_server so they reach the SELinux-isolated DroidGuard
# sandbox that killall cannot (killall still runs after, for ROMs where am fails),
# but force-stopping GMS would cascade through the
# package dependency graph and tear down the manager app mid-uninstall.
am force-stop com.android.vending >/dev/null 2>&1
am kill com.google.android.gms >/dev/null 2>&1
killall -9 com.google.android.gms.unstable com.android.vending com.android.vending:background com.android.vending:quick_launch >/dev/null 2>&1

# Remove the DenyList entries we added (entries only, never the enforcement
# toggle). Only on Magisk; rm by package drops all of that package's processes.
if command -v magisk >/dev/null 2>&1; then
    for p in com.android.vending com.google.android.gms com.google.android.gsf \
             com.google.android.gm com.anu.developers3k.rootchecker \
             gr.nikolasspyr.integritycheck io.github.vvb2060.keyattestation; do
        magisk --denylist rm "$p" >/dev/null 2>&1
    done
fi

# Restore any ProjectInfinity-X Settings.Secure spoof config that rom_spoof_block
# cleared (one file per key under alwaysstrong/rom_secure_backup), so removing
# DoctorStrong frees the ROM's own PI spoofer again. Must run BEFORE the directory
# is removed below. Best-effort: needs the Settings provider (device booted).
BK_SECURE="$CONFIG_DIR/alwaysstrong/rom_secure_backup"
if [ -d "$BK_SECURE" ] && command -v settings >/dev/null 2>&1; then
    for f in "$BK_SECURE"/*; do
        [ -f "$f" ] || continue
        _k="$(basename "$f")"
        _v="$(cat "$f")"
        # "__ABSENT__" marks a key we forced OFF (spoof_pif_enabled) that the ROM
        # had left unset: restore = delete it so the ROM's own default returns.
        if [ "$_v" = "__ABSENT__" ]; then
            settings delete secure "$_k" 2>/dev/null
        else
            settings put secure "$_k" "$_v" 2>/dev/null
        fi
    done
fi

# DoctorStrong installed and owns /data/adb/tricky_store (teesimulator config,
# keybox, patch levels, fingerprint, target list, hbk, logs and our alwaysstrong
# state). Wipe the whole directory so uninstalling leaves nothing behind; the
# ROM Settings backup above was restored first.
rm -rf "$CONFIG_DIR"

# JingMatrix TEESimulator data dir (-TEESIM build): remove the generated files
# and our keybox symlink, then the directory only if nothing unrelated is left.
rm -f /data/adb/teesim/config.json /data/adb/teesim/overrides.json \
      /data/adb/teesim/harvested.json 2>/dev/null
[ -L /data/adb/teesim/keybox.xml ] && rm -f /data/adb/teesim/keybox.xml 2>/dev/null
rmdir /data/adb/teesim 2>/dev/null || true

# Global PIF prop we dropped for the TEE PatchLevelManager (sync_patch.sh)
rm -f /data/adb/pif.prop

# Temp files our scripts can leave outside the module/config directories
rm -f /data/local/tmp/attestation /data/local/tmp/DoctorStrong*.log 2>/dev/null

# A stale playintegrityfix folder from a very old shim-based DoctorStrong build
# can be cleaned up here — but this exact path is ALSO where a user's OWN
# standalone PlayIntegrityFork / Fix inject-s lives (the module id is shared, and
# the "Lite" line depends on that separate module). Never delete the user's real
# module on uninstall: on the Lite line (ENGINE=none) the folder is always theirs,
# and on any line a folder whose module.prop identifies a real Fork / Fix inject-s
# / id-squatting keystore toolkit is theirs too. Only remove a folder that is clearly not a live
# third-party module (a true leftover shim with no recognizable module.prop).
PIF_MOD=/data/adb/modules/playintegrityfix
if [ -d "$PIF_MOD" ]; then
    keep_pif=0
    [ -f "$MODDIR/engine.sh" ] && grep -q '^ENGINE=none' "$MODDIR/engine.sh" 2>/dev/null && keep_pif=1
    if [ "$keep_pif" = 0 ] && [ -f "$PIF_MOD/module.prop" ]; then
        grep -qiE 'Fork|osm0sis|PlayIntegrityFix|inject|chiteroman|KOWX712|MeowDump|ntegrity.?[Bb]ox|webuiIcon' \
            "$PIF_MOD/module.prop" 2>/dev/null && keep_pif=1
    fi
    [ "$keep_pif" = 0 ] && rm -rf "$PIF_MOD" 2>/dev/null
fi

# Restore ROM-level spoof engines that rom_spoof_block.sh disabled, so removing
# DoctorStrong frees the ROM's own PixelProps / pihooks / entryhooks again.
# Only clear a prop if it STILL holds the exact "disabled" value we wrote — that
# way we never clobber a value the ROM set for itself. Takes effect next boot.
revert_spoof() {
    if [ "$(resetprop "$1" 2>/dev/null)" = "$2" ]; then
        resetprop -p --delete "$1" 2>/dev/null
    fi
}
revert_spoof persist.sys.pihooks.disable.gms_props                 true
revert_spoof persist.sys.pihooks.disable.gms_key_attestation_block true
revert_spoof persist.sys.entryhooks_enabled                        false
revert_spoof persist.sys.spoof.gms                                 false
revert_spoof persist.sys.pixelprops                                false
revert_spoof persist.sys.pixelprops.gms                            false
revert_spoof persist.sys.pixelprops.gapps                          false
revert_spoof persist.sys.pixelprops.google                         false
revert_spoof persist.sys.pixelprops.pi                             false
revert_spoof persist.sys.pixelprops.qsb                            false
revert_spoof persist.sys.pixelprops.all                            false
revert_spoof persist.sys.pixelprops.gphotos                        false
revert_spoof persist.sys.pixelprops.vending                        false
revert_spoof persist.sys.gameprops.enabled                         false
revert_spoof persist.sys.pp.gms                                    false
revert_spoof persist.sys.pp.finsky                                 false
revert_spoof persist.sys.pihooks.first_api_level                   ""
revert_spoof persist.sys.pihooks.security_patch                    ""
for _tag in DoctorStrong DoctorStrong-boot DoctorStrong-hourly \
            DoctorStrong-unify DoctorStrong-proc DoctorStrong-keybox; do
    revert_spoof "persist.log.tag.$_tag" S
done
