#!/usr/bin/env bash
# TEMPORARY: the device tests on a fresh emulator, with Android's input log on.
adb logcat -G 16M
for tag in InputDispatcher InputDispatcherTouchState InputDispatcherInjection; do adb shell setprop log.tag.$tag DEBUG; done
adb logcat -c
suite=(packages/devices/dist/test/environment*.device.test.js packages/devices/dist/test/sample-app.device.test.js packages/devices/dist/test/smoke.device.test.js)
node --test --test-concurrency=1 --test-reporter=spec --test-timeout=600000 "${suite[@]}" | grep -vE 'ColorBuffer|texture'
adb logcat -d > /tmp/log.txt
adb shell dumpsys window windows | grep -E '^  Window #'
if grep -q 'Swipe failed' /tmp/log.txt; then echo "=== SUITE SWIPE REFUSED"; else echo "=== SUITE SWIPE OK"; fi
from=$(grep -n 'gRPC: Processing Home' /tmp/log.txt | tail -4 | head -1 | cut -d: -f1)
echo "=== LOG"; tail -n +"$from" /tmp/log.txt | head -900 | cut -c1-300; echo "=== END LOG"
node --test --test-reporter=spec --test-timeout=600000 packages/devices/dist/test/gesture-refused.device.test.js
