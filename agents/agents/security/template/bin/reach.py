"""Opens one TCP connection to an address, and says whether it could.

The lockdown and the preflight run this as different users to prove who may leave the sandbox. A
connection is closed as soon as it opens, and nothing is sent over it.
"""

import socket
import sys

CONNECT_SECONDS = 10


def main(arguments):
    action, host, port = arguments[0], arguments[1], int(arguments[2])

    if action != "connect":
        print(f"unknown action: {action}")
        return 2

    try:
        socket.create_connection((host, port), timeout=CONNECT_SECONDS).close()
    except OSError as error:
        print(f"refused: {error}")
        return 1

    print("connected")

    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
