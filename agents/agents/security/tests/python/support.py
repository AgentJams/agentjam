"""What the Python tests share: the path to the code under test, the fixtures, and a website to test against.

Every server here listens on 127.0.0.1, so no test sends anything off this machine.
"""

import copy
import http.server
import json
import pathlib
import socket
import sys
import threading

AGENT = pathlib.Path(__file__).resolve().parents[2]
SEC = AGENT / "template" / "sec"
FIXTURES = AGENT / "tests" / "fixtures"

sys.path.insert(0, str(SEC))
sys.path.insert(0, str(AGENT / "template" / "bin"))


def fixture(name):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def policy(**changes):
    """The policy the host builds for https://shop.example.com with a test account, with any changes made."""

    return {**copy.deepcopy(fixture("policy.json")), **changes}


def local_policy(port, **changes):
    """A policy whose scope is a fixture website on this machine."""

    scope = {"origin": f"http://127.0.0.1:{port}", "scheme": "http", "host": "127.0.0.1", "hostKind": "address", "port": port, "address": "127.0.0.1"}

    return policy(**{**scope, **changes})


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))

        return listener.getsockname()[1]


class Website:
    """A website on 127.0.0.1 that answers from a table of pages and remembers every request it got.

    `pages` maps a path to (status, headers, body). `headers` is a list of pairs, so one name can repeat.
    """

    def __init__(self, pages):
        self.pages = pages
        self.requests = []
        website = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def answer(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                website.requests.append({"method": self.command, "path": self.path, "headers": dict(self.headers), "body": body})
                status, headers, content = website.page(self.command, self.path, dict(self.headers))
                content = content.encode() if isinstance(content, str) else content

                self.send_response_only(status)

                for name, value in headers:
                    self.send_header(name, value)

                self.send_header("Content-Length", str(len(content)))
                self.end_headers()

                if self.command != "HEAD":
                    self.wfile.write(content)

            do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = answer

            def log_message(self, *_):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.origin = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def page(self, method, path, headers):
        found = self.pages.get(path.partition("?")[0])

        if callable(found):
            return found(method, path, headers)

        return found or (404, [("Content-Type", "text/plain")], "Not found")

    def seen(self, method=None):
        return [request for request in self.requests if method in (None, request["method"])]

    def close(self):
        self.server.shutdown()
        self.server.server_close()
