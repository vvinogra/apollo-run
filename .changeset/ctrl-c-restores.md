---
'apollo-run': patch
---

- Ctrl-C now puts back a changed locale or app permission on Android when the driver has died, and when a location was mocked too.
- A second Ctrl-C ends the wait for a hung driver that is putting one back, and releases the rest.
- A second Ctrl-C while a device is being released waits for that release, for at most 2 seconds, instead of exiting at once.
- A driver that did not stop is warned about once when the device reset fails.
