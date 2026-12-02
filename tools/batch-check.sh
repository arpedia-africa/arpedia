#!/usr/bin/env bash
# Runs inside .github/workflows/batch-check.yml on a hosted emulator: installs the batch APK, points
# the app at the runner's local stack, warms it up, then runs one check through tools/journeys/run.mjs:
# a flow 17 journey (reader, payg, community, author, account) or a flow's own Maestro file (--existing).
# Env: CHECK (journey name or Maestro file name without .yaml), WIDTHS (e.g. 375,320).
set -u
mkdir -p .shots
LOG=.shots/batch-check.log
: > "$LOG"
log() { echo "$@" | tee -a "$LOG"; }

adb install -r "$RUNNER_TEMP/app-release.apk" | tee -a "$LOG"
# The app is built for 127.0.0.1 URLs (dev-vars --phone); map them to the runner.
for p in 55321 8787 8788; do adb reverse "tcp:$p" "tcp:$p"; done
# Pixel 6 is 1080 px wide: density 461 gives 375 dp, the prototype's width.
adb shell wm density 461
# Hosted emulators are slow: Android showed "Pixel Launcher isn't responding" over the app and Maestro
# couldn't see the screen under it (hiding error dialogs alone didn't stop it on API 34). The tests
# never use the home screen, so turn the launcher off for the run and hide the dialogs too.
adb shell settings put global hide_error_dialogs 1
adb shell pm disable-user --user 0 com.google.android.apps.nexuslauncher >/dev/null 2>&1 || true
# Book upload checks (11-author, the author journey) pick maestro-book.epub from Downloads.
node tools/make-test-epub.mjs "$RUNNER_TEMP/maestro-book.epub" | tee -a "$LOG"
adb push "$RUNNER_TEMP/maestro-book.epub" /sdcard/Download/maestro-book.epub | tee -a "$LOG"
# 11-author picks a cover from Android's photo picker ("Photo taken on…"), which lists only scanned
# camera photos: put one in the camera folder and scan it in.
adb shell mkdir -p /sdcard/DCIM/Camera
adb push tools/journeys/cover.png /sdcard/DCIM/Camera/maestro-cover.png | tee -a "$LOG"
adb shell content call --method scan_volume --uri content://media --arg external_primary >/dev/null 2>&1 || true
adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE \
  -d file:///sdcard/DCIM/Camera/maestro-cover.png >/dev/null 2>&1 || true
# Warm up: the first cold start on a hosted emulator can take over a minute.
adb shell monkey -p com.arpedia.reader -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
sleep 60
adb exec-out screencap -p > .shots/warmup.png
adb shell am force-stop com.arpedia.reader

case "$CHECK" in
  reader | payg | community | author | account) args=("$CHECK") ;;
  *) args=(--existing "$CHECK") ;;
esac
log "== $CHECK at ${WIDTHS:-375,320} dp"
node tools/journeys/run.mjs "${args[@]}" --widths "${WIDTHS:-375,320}" --serial emulator-5554 2>&1 | tee -a "$LOG"
status=${PIPESTATUS[0]}

adb logcat -d > .shots/logcat.txt 2>/dev/null
cp -r "$HOME/.maestro/tests" .shots/maestro-debug 2>/dev/null
log "== Done, status $status"
exit "$status"
