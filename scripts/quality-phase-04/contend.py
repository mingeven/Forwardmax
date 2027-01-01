"""Disposable CPU contention control, no I/O or network. Bound wall time even if the parent exits."""
import signal
import time

stopped = False
def stop(*_):
    global stopped
    stopped = True

signal.signal(signal.SIGTERM, stop)
start = time.monotonic()
initial = time.process_time()
while not stopped and time.monotonic() - start < 16:
    until = time.monotonic() + 0.05
    while time.monotonic() < until - 0.015:
        pass
    time.sleep(max(0, until - time.monotonic()))
print(time.monotonic()-start, time.process_time()-initial)
