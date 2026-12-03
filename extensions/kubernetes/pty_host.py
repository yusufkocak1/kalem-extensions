"""Kalem's terminal: a shell in a real pseudo-terminal, its bytes passed through stdin and stdout.

`python3 pty_host.py <cols> <rows> <shell> [args…]`. A resize arrives in stdin as
ESC ] 7777 ; cols ; rows BEL and is not passed on; everything else goes to the shell.
"""

import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import sys
import termios

RESIZE = re.compile(rb"\x1b\]7777;(\d+);(\d+)\x07")


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    cols, rows, command = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.environ["COLORTERM"] = "truecolor"
        os.environ["TERM_PROGRAM"] = "Kalem"
        try:
            os.execvp(command[0], command)
        except OSError as error:
            os.write(2, f"{command[0]}: {error.strerror}\r\n".encode())
            os._exit(127)
    set_size(fd, cols, rows)
    signal.signal(signal.SIGTERM, lambda *_: (os.kill(pid, signal.SIGHUP), sys.exit(0)))
    pending = b""
    stdin_open = True
    while True:
        sources = [fd, 0] if stdin_open else [fd]
        try:
            ready, _, _ = select.select(sources, [], [])
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b""
            if not data:
                break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                stdin_open = False
                os.kill(pid, signal.SIGHUP)
                continue
            pending += data
            while True:
                match = RESIZE.search(pending)
                if not match:
                    break
                os.write(fd, pending[: match.start()])
                set_size(fd, int(match.group(1)), int(match.group(2)))
                pending = pending[match.end():]
            # Keep a resize that is only half here; pass on the rest.
            cut = pending.rfind(b"\x1b]")
            if cut != -1 and len(pending) - cut < 24 and b"\x07" not in pending[cut:]:
                os.write(fd, pending[:cut])
                pending = pending[cut:]
            else:
                os.write(fd, pending)
                pending = b""
    _, status = os.waitpid(pid, 0)
    sys.exit(os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else 0)


if __name__ == "__main__":
    main()
