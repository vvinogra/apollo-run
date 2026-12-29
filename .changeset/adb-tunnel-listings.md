---
"apollo-run": patch
---

With an adb server reached through a tunnel, `apollo-run devices`, `run --dry-run`, `doctor` and the
MCP server's `list_devices` no longer call its Android devices ready: they forward a port on one
device, find that nothing listens on it here and remove the forward. The error of a driver that does
not answer now starts with what to do, so progress lines and `summary.md` no longer cut it off. With
an adb server on another computer, the MCP server's `run_tests` refuses a run that would only wait
for the device a session holds, and `acquire_device` waits for a booting nearer device, as a run does.
