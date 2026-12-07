#!/usr/bin/env python3
"""Serve the dashboard and proxy read-only requests to one Azure DevOps organization."""

import base64
import json
import re
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


PORT = 8081
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/static/css/dashboard.css": ("static/css/dashboard.css", "text/css; charset=utf-8"),
    "/static/js/state.js": ("static/js/state.js", "text/javascript; charset=utf-8"),
    "/static/js/render.js": ("static/js/render.js", "text/javascript; charset=utf-8"),
    "/static/js/app.js": ("static/js/app.js", "text/javascript; charset=utf-8"),
    "/static/js/api.js": ("static/js/api.js", "text/javascript; charset=utf-8"),
    "/static/js/aggregate.js": ("static/js/aggregate.js", "text/javascript; charset=utf-8"),
    "/static/js/worker.js": ("static/js/worker.js", "text/javascript; charset=utf-8"),
}
API_PATH = re.compile(
    r"/api(?:/_apis/projects|/[A-Za-z0-9-]+/_apis/"
    r"(?:build/(?:definitions|builds)|test/runs(?:/[0-9]+/results)?))"
)


def load_config(path):
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeError) as error:
        raise ValueError(f"Cannot read {path.name}. Copy .env.example to .env and configure it.") from error
    values = {}
    for line_number, line in enumerate(lines, 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        key = key.strip()
        if not separator or key not in ("AZURE_DEVOPS_ORGANIZATION", "AZURE_DEVOPS_PAT") or key in values:
            raise ValueError(f"Invalid or duplicate setting on line {line_number} of {path.name}.")
        value = value.strip()
        if value[:1] in ("'", '"') and (len(value) < 2 or value[-1] != value[0]):
            raise ValueError(f"Unterminated quoted value on line {line_number} of {path.name}.")
        if len(value) >= 2 and value[0] in ("'", '"') and value[-1] == value[0]:
            value = value[1:-1]
        values[key] = value
    if not values.get("AZURE_DEVOPS_ORGANIZATION") or not values.get("AZURE_DEVOPS_PAT"):
        raise ValueError("Set AZURE_DEVOPS_ORGANIZATION and AZURE_DEVOPS_PAT in .env.")
    pat = values["AZURE_DEVOPS_PAT"]
    if any(ord(char) < 33 or ord(char) > 126 for char in pat):
        raise ValueError("AZURE_DEVOPS_PAT must contain only printable ASCII characters without spaces.")
    return normalize_organization(values["AZURE_DEVOPS_ORGANIZATION"]), pat


def normalize_organization(value):
    value = value.strip()
    if "\\" in value or any(ord(char) < 32 for char in value):
        raise ValueError("Organization URL contains invalid characters.")
    try:
        url = urlsplit(value)
        hostname, port = url.hostname, url.port
    except ValueError as error:
        raise ValueError("Enter a valid HTTPS organization or collection URL.") from error
    if (url.scheme.lower() != "https" or not hostname or url.username is not None
            or url.password is not None or url.query or url.fragment):
        raise ValueError("Use an HTTPS organization URL without credentials, query, or fragment.")
    try:
        hostname = hostname.encode("idna").decode("ascii").lower()
    except UnicodeError as error:
        raise ValueError("Organization URL contains an invalid hostname.") from error
    if port == 0:
        raise ValueError("Organization URL must use a valid HTTPS port.")
    host = f"[{hostname}]" if ":" in hostname else hostname
    if port is not None and port != 443:
        host += f":{port}"
    path = quote(url.path, safe="/%:@!$&'()*+,;=-._~").rstrip("/")
    if any(part in (".", "..") for part in unquote(path).split("/")):
        raise ValueError("Organization URL must not contain dot segments.")
    if hostname == "dev.azure.com" and (
        (port and port != 443) or not re.fullmatch(r"/[A-Za-z0-9][A-Za-z0-9._-]*", path)
    ):
        raise ValueError("Use https://dev.azure.com followed by one organization name.")
    return f"https://{host}{path}"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class DashboardServer(ThreadingHTTPServer):
    allow_reuse_address = sys.platform != "win32"

    def __init__(self, address, organization, pat):
        self.organization = organization
        self.pat = pat
        self.encoded_pat = base64.b64encode((":" + pat).encode("ascii")).decode("ascii")
        self.opener = build_opener(NoRedirect())
        super().__init__(address, DashboardHandler)

    def server_bind(self):
        if sys.platform == "win32":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


class DashboardHandler(BaseHTTPRequestHandler):
    server: DashboardServer

    def log_message(self, format, *args):
        pass

    def handle(self):
        try:
            super().handle()
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError) as error:
            self.close_connection = True
            print(f"Dashboard client disconnected ({type(error).__name__}).", file=sys.stderr)

    def send_body(self, status, body, content_type="application/json; charset=utf-8", headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def send_problem(self, status, message):
        self.send_body(status, json.dumps({"message": message}).encode("utf-8"))

    def do_GET(self):
        host = f"localhost:{self.server.server_port}"
        if self.headers.get("Host", "").lower() != host:
            self.send_problem(403, "Use the localhost address shown when the server starts.")
            return
        url = urlsplit(self.path)
        if url.path in STATIC_FILES and not url.query:
            filename, content_type = STATIC_FILES[url.path]
            try:
                body = (Path(__file__).parent / filename).read_bytes()
            except OSError:
                self.send_problem(500, f"Could not read dashboard asset: {filename}.")
                return
            self.send_body(200, body, content_type)
            return
        if (url.path != "/api/config" and not API_PATH.fullmatch(url.path)) or len(url.query) > 16000:
            self.send_problem(404, "Unknown dashboard endpoint.")
            return
        origin = self.headers.get("Origin")
        site = self.headers.get("Sec-Fetch-Site")
        if ((origin and origin != f"http://{host}") or
                (site and site not in ("same-origin", "none")) or
                self.headers.get("X-Dashboard-Request") != "1"):
            self.send_problem(403, "Requests must come from the local dashboard.")
            return
        if url.path == "/api/config":
            if url.query:
                self.send_problem(404, "Unknown dashboard endpoint.")
                return
            self.send_body(200, json.dumps({"organization": self.server.organization}).encode("utf-8"))
            return
        if self.headers.get("X-Azure-Organization") != self.server.organization:
            self.send_problem(409, "Server organization changed. Reload the dashboard.")
            return

        target = self.server.organization + url.path[len("/api"):]
        if url.query:
            target += "?" + url.query
        request = Request(target, headers={
            "Authorization": "Basic " + self.server.encoded_pat,
            "Accept": "application/json",
            "Accept-Encoding": "identity",
        })
        try:
            response = self.server.opener.open(request, timeout=30)
        except HTTPError as error:
            response = error
        except (URLError, OSError) as error:
            self.send_problem(502, f"Could not connect to Azure DevOps ({type(error).__name__}). Check network, VPN, and TLS certificates.")
            return
        with response:
            if 300 <= response.status < 400:
                self.send_problem(502, "Azure DevOps returned a redirect, which the proxy does not follow.")
                return
            try:
                body = response.read(MAX_RESPONSE_BYTES + 1)
            except (OSError, TimeoutError):
                self.send_problem(502, "Could not read the Azure DevOps response.")
                return
            if len(body) > MAX_RESPONSE_BYTES:
                self.send_problem(502, "Azure DevOps response exceeded the proxy's 32 MiB limit.")
                return
            if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                self.send_problem(502, "Azure DevOps returned an unsupported compressed response.")
                return
            body = body.replace(self.server.encoded_pat.encode("ascii"), b"[redacted]")
            body = body.replace(json.dumps(self.server.pat)[1:-1].encode("ascii"), b"[redacted]")
            body = body.replace(self.server.pat.encode("ascii"), b"[redacted]")
            headers = {}
            for name in ("x-ms-continuationtoken", "retry-after"):
                value = response.headers.get(name)
                if value:
                    headers[name] = value.replace(self.server.encoded_pat, "[redacted]").replace(self.server.pat, "[redacted]")
            self.send_body(response.status, body, response.headers.get("Content-Type", "application/json"), headers)


def main():
    try:
        organization, pat = load_config(Path(__file__).with_name(".env"))
    except ValueError as error:
        print(f"Configuration error: {error}", file=sys.stderr)
        return 1
    try:
        with DashboardServer(("127.0.0.1", PORT), organization, pat) as server:
            print(f"Dashboard: http://localhost:{PORT}/", flush=True)
            print(f"Azure DevOps: {organization}", flush=True)
            print("Press Ctrl+C to stop.", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
    except OSError as error:
        print(f"Could not start the local server: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
