"""Reads a server's TLS configuration by handshaking with it: which protocol versions it accepts,
the cipher it picks, and whether its certificate verifies. It sends no HTTP request.

The proxy runs this itself, against the task's origin only, because everything else in the sandbox
talks TLS to the proxy and so sees the proxy's certificate rather than the website's.
"""

import socket
import ssl
import warnings

PROTOCOLS = {
    "TLSv1.0": ssl.TLSVersion.TLSv1,
    "TLSv1.1": ssl.TLSVersion.TLSv1_1,
    "TLSv1.2": ssl.TLSVersion.TLSv1_2,
    "TLSv1.3": ssl.TLSVersion.TLSv1_3,
}

TIMEOUT_SECONDS = 10


def unverified_context(version):
    """A context that offers one protocol version alone and accepts any certificate.

    WARNING: the security level is lowered so the versions and ciphers a server shouldn't accept can
    be offered at all. Nothing is sent over these connections, which close once the handshake ends.
    """

    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    context.set_ciphers("ALL:@SECLEVEL=0")

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        context.minimum_version = version
        context.maximum_version = version

    return context


def handshake(context, address, port, server_name):
    """Handshakes once, returning what was negotiated or the error that ended it."""

    try:
        with socket.create_connection((address, port), timeout=TIMEOUT_SECONDS) as connection:
            with context.wrap_socket(connection, server_hostname=server_name) as tls:
                name, _, bits = tls.cipher()

                return {
                    "accepted": True,
                    "version": tls.version(),
                    "cipher": name,
                    "bits": bits,
                    "certificate": tls.getpeercert() or None,
                }
    except ssl.SSLCertVerificationError as error:
        return {"accepted": False, "error": error.verify_message}
    except (OSError, ValueError) as error:
        return {"accepted": False, "error": str(error) or type(error).__name__}


def accepts(version, address, port, server_name):
    """Whether the server accepts one protocol version, or None when this machine can't offer it."""

    try:
        context = unverified_context(version)
    except (ssl.SSLError, ValueError) as error:
        return {"accepted": None, "error": f"This machine can't offer it: {error}"}

    result = handshake(context, address, port, server_name)
    result.pop("certificate", None)

    return result


def names_of(certificate, field):
    return {key: value for group in certificate.get(field, ()) for key, value in group}


def certificate_facts(verified):
    """What a verifying handshake showed of the certificate: that it is trusted, or why it isn't."""

    if not verified["accepted"]:
        return {"trusted": False, "error": verified["error"]}

    certificate = verified["certificate"] or {}

    return {
        "trusted": True,
        "error": None,
        "subject": names_of(certificate, "subject").get("commonName"),
        "issuer": names_of(certificate, "issuer").get("commonName"),
        "notBefore": certificate.get("notBefore"),
        "notAfter": certificate.get("notAfter"),
        "names": [value for kind, value in certificate.get("subjectAltName", ()) if kind == "DNS"],
    }


def probe(host, port, address, cafile=None):
    """Reads the TLS configuration of one server in five handshakes.

    `address` is where to connect, which the caller has already checked, and `host` the name asked for.
    """

    verified = handshake(ssl.create_default_context(cafile=cafile), address, port, host)
    protocols = {name: accepts(version, address, port, host) for name, version in PROTOCOLS.items()}
    accepted = [result for result in protocols.values() if result["accepted"]]

    return {
        "host": host,
        "port": port,
        "protocols": protocols,
        "negotiated": accepted[-1] if accepted else None,
        "certificate": certificate_facts(verified),
    }
