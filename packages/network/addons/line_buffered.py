"""apollo-run's mitmdump addon that writes each log line as soon as it is logged.

Python holds back what it prints to a pipe until several kilobytes are full, so mitmdump's
"proxy listening at 127.0.0.1:8080" would reach the capture that waits for it only at exit.
Running this when the script loads, before the proxy starts, is enough: the log writes to the same
stream object.
"""
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(line_buffering=True)
