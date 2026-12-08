"""Probes a TLS server on 127.0.0.1 that presents a self-signed certificate made for the test."""

import pathlib
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import unittest

import support

import tlsprobe


class TlsServer:
    """A server on 127.0.0.1 that completes TLS handshakes from 1.2 up and then hangs up."""

    def __init__(self, folder):
        self.certificate = str(pathlib.Path(folder) / "cert.pem")
        key = str(pathlib.Path(folder) / "key.pem")

        subprocess.run(
            [
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost",
                "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", self.certificate,
            ],
            check=True,
            capture_output=True,
        )

        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.context.load_cert_chain(self.certificate, key)
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                connection, _ = self.listener.accept()
            except OSError:
                return

            try:
                self.context.wrap_socket(connection, server_side=True).close()
            except OSError:
                connection.close()

    def close(self):
        self.listener.close()


@unittest.skipUnless(shutil.which("openssl"), "openssl isn't installed")
class ProbingTls(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.server = TlsServer(cls.folder.name)

    @classmethod
    def tearDownClass(cls):
        cls.server.close()
        cls.folder.cleanup()

    def test_reports_which_protocol_versions_the_server_accepts(self):
        facts = tlsprobe.probe("localhost", self.server.port, "127.0.0.1")

        self.assertTrue(facts["protocols"]["TLSv1.2"]["accepted"])
        self.assertTrue(facts["protocols"]["TLSv1.3"]["accepted"])
        self.assertIn(facts["protocols"]["TLSv1.0"]["accepted"], (False, None))
        self.assertIn(facts["protocols"]["TLSv1.1"]["accepted"], (False, None))
        self.assertEqual(facts["negotiated"]["version"], "TLSv1.3")
        self.assertGreaterEqual(facts["negotiated"]["bits"], 128)

    def test_reports_a_certificate_no_authority_signed(self):
        certificate = tlsprobe.probe("localhost", self.server.port, "127.0.0.1")["certificate"]

        self.assertFalse(certificate["trusted"])
        self.assertIn("self-signed", certificate["error"])

    def test_reads_a_trusted_certificate(self):
        certificate = tlsprobe.probe("localhost", self.server.port, "127.0.0.1", cafile=self.server.certificate)["certificate"]

        self.assertTrue(certificate["trusted"])
        self.assertEqual((certificate["subject"], certificate["names"]), ("localhost", ["localhost"]))
        self.assertTrue(certificate["notAfter"])

    def test_reports_a_certificate_for_another_name(self):
        certificate = tlsprobe.probe("shop.example.com", self.server.port, "127.0.0.1", cafile=self.server.certificate)["certificate"]

        self.assertFalse(certificate["trusted"])
        self.assertIn("ostname mismatch", certificate["error"])

    def test_reports_a_server_that_isnt_there(self):
        facts = tlsprobe.probe("localhost", support.free_port(), "127.0.0.1")

        self.assertIsNone(facts["negotiated"])
        self.assertFalse(facts["certificate"]["trusted"])
        self.assertTrue(all(not result["accepted"] for result in facts["protocols"].values()))


if __name__ == "__main__":
    unittest.main()
