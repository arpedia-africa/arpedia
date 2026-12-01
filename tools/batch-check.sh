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
# Hosted emulators are slow: Android shows "Pixel Launcher isn't responding" over the app and
# Maestro can't see the screen under it. Hide those system dialogs for the run.
adb shell settings put global hide_error_dialogs 1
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
