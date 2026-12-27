#!/usr/bin/env bash
# TEMPORARY
adb logcat -G 16M
adb logcat -c
node --test --test-reporter=spec --test-timeout=1200000 packages/devices/dist/test/gesture-refused.device.test.js | grep -vE 'ColorBuffer|texture'
exit ${PIPESTATUS[0]}
