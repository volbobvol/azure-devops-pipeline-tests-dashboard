import http.client
import io
import json
import re
import threading
import unittest
import tempfile
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import Mock
from urllib.error import HTTPError, URLError

import server


ORG = "https://tfs.example.com/tfs/collection"
PAT = "synthetic-token"
API = "/api/project-123/_apis/test/runs?buildUri=vstfs%3A%2F%2F%2FBuild%2FBuild%2F2&api-version=5.0"


class FakeResponse(io.BytesIO):
    def __init__(self, status, body, headers=None):
        super().__init__(body)
        self.status = status
        self.headers = headers or {}


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.DashboardServer(("127.0.0.1", 0), ORG, PAT)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.host = f"localhost:{cls.httpd.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.thread.join()
        cls.httpd.server_close()

    def setUp(self):
        self.httpd.opener = Mock()

    def request(self, path, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.httpd.server_port, timeout=5)
        try:
            connection.request("GET", path, headers={"Host": self.host, **(headers or {})})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def auth(self):
        return {
            "X-Azure-Organization": ORG,
            "X-Dashboard-Request": "1",
            "Origin": f"http://{self.host}",
            "Sec-Fetch-Site": "same-origin",
        }

    def test_client_disconnects_during_response_are_reported_without_traceback(self):
        for path in ("/", API):
            for error_type in (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                for write_index in (0, 1):
                    with self.subTest(path=path, error=error_type.__name__, write_index=write_index):
                        self.httpd.opener.open.return_value = FakeResponse(200, b'{"value":[]}')
                        headers = {"Host": self.host, **self.auth()}
                        request = f"GET {path} HTTP/1.1\r\n"
                        request += "".join(f"{name}: {value}\r\n" for name, value in headers.items()) + "\r\n"
                        handler = server.DashboardHandler.__new__(server.DashboardHandler)
                        handler.server = self.httpd
                        handler.rfile = io.BytesIO(request.encode())
                        handler.wfile = Mock()
                        handler.wfile.write.side_effect = [None] * write_index + [error_type("disconnected")]
                        stderr = io.StringIO()
                        with redirect_stderr(stderr):
                            handler.handle()
                        self.assertTrue(handler.close_connection)
                        self.assertIn(error_type.__name__, stderr.getvalue())

    def test_unrelated_response_write_errors_are_not_suppressed(self):
        handler = server.DashboardHandler.__new__(server.DashboardHandler)
        handler.server = self.httpd
        handler.rfile = io.BytesIO(f"GET / HTTP/1.1\r\nHost: {self.host}\r\n\r\n".encode())
        handler.wfile = Mock()
        handler.wfile.write.side_effect = OSError("unexpected write failure")
        with self.assertRaisesRegex(OSError, "unexpected write failure"):
            handler.handle()

    def test_serves_only_dashboard_files(self):
        status, headers, body = self.request("/")
        self.assertEqual(status, 200)
        self.assertIn(b"Pipeline test analytics", body)
        self.assertEqual(headers["Cache-Control"], "no-store")
        for asset in re.findall(rb'(?:src|href)="(/static/[^"]+)"', body):
            with self.subTest(asset=asset):
                status, headers, content = self.request(asset.decode())
                self.assertEqual(status, 200)
                self.assertTrue(content)
                self.assertTrue(headers["Content-Type"].startswith(
                    "text/css" if asset.endswith(b".css") else "text/javascript"
                ))
        for asset in ("/static/js/worker.js", "/static/js/api.js", "/static/js/aggregate.js"):
            status, headers, body = self.request(asset)
            self.assertEqual(status, 200)
            self.assertTrue(headers["Content-Type"].startswith("text/javascript"))
            self.assertTrue(body)
        self.assertEqual(self.request("/server.py")[0], 404)
        self.assertEqual(self.request("/.env")[0], 404)
        self.assertEqual(self.request("/static/js/../../server.py")[0], 404)
        self.assertEqual(self.request("/static/js/%2e%2e/%2e%2e/server.py")[0], 404)
        self.assertEqual(self.request("/", {"Host": "attacker.example"})[0], 403)

    def test_server_port_cannot_be_shared_with_another_listener(self):
        with self.assertRaises(OSError):
            server.DashboardServer(("127.0.0.1", self.httpd.server_port), ORG, PAT)

    def test_config_exposes_only_organization_to_local_dashboard(self):
        status, _, body = self.request("/api/config", self.auth())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"organization": ORG})
        self.assertNotIn(PAT.encode(), body)
        self.assertEqual(self.request("/api/config", {"Origin": "https://attacker.example", "X-Dashboard-Request": "1"})[0], 403)

    def test_proxies_configured_organization_and_preserves_pagination(self):
        self.httpd.opener.open.return_value = FakeResponse(
            200, b'{"value":[{"id":1}]}',
            {"Content-Type": "application/json", "x-ms-continuationtoken": "next", "Set-Cookie": "secret=value"},
        )
        status, headers, body = self.request(API, {**self.auth(), "Authorization": "Basic attacker"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"value": [{"id": 1}]})
        self.assertEqual(headers["x-ms-continuationtoken"], "next")
        self.assertNotIn("Set-Cookie", headers)
        request = self.httpd.opener.open.call_args.args[0]
        self.assertEqual(request.full_url, ORG + API[len("/api"):])
        self.assertEqual(request.get_header("Authorization"), "Basic OnN5bnRoZXRpYy10b2tlbg==")
        self.assertEqual(request.get_header("Accept-encoding"), "identity")
        self.assertNotIn("X-azure-organization", request.headers)

    def test_rejects_cross_origin_unapproved_hosts_and_unexpected_paths(self):
        checks = [
            (API, {"Host": "attacker.example"}),
            (API, {**self.auth(), "Origin": "https://attacker.example"}),
            (API, {**self.auth(), "Sec-Fetch-Site": "cross-site"}),
            (API, {**self.auth(), "X-Dashboard-Request": ""}),
            ("/api/project-123/_apis/secret", self.auth()),
            ("/api/%2e%2e/_apis/projects", self.auth()),
        ]
        for path, headers in checks:
            with self.subTest(path=path, headers=headers):
                self.assertIn(self.request(path, headers)[0], (403, 404))
        self.assertEqual(self.request(API, {**self.auth(), "X-Azure-Organization": "https://attacker.example"})[0], 409)
        self.httpd.opener.open.assert_not_called()

    def test_redacts_pat_from_upstream_responses(self):
        encoded = self.httpd.encoded_pat
        self.httpd.opener.open.return_value = FakeResponse(
            400, json.dumps({"message": f"rejected {PAT} and {encoded}"}).encode(),
            {"Content-Type": "application/json", "retry-after": PAT},
        )
        status, headers, body = self.request(API, self.auth())
        self.assertEqual(status, 400)
        self.assertNotIn(PAT.encode(), body)
        self.assertNotIn(encoded.encode(), body)
        self.assertNotIn(PAT, str(headers))
        self.assertIn("[redacted]", json.loads(body)["message"])

    def test_preserves_upstream_error_without_following_redirects(self):
        self.httpd.opener.open.side_effect = HTTPError(
            ORG, 400, "Bad Request", {"Content-Type": "application/json"},
            io.BytesIO(b'{"message":"invalid request"}'),
        )
        status, _, body = self.request(API, self.auth())
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["message"], "invalid request")
        self.httpd.opener.open.side_effect = HTTPError(
            ORG, 302, "Found", {"Location": "https://attacker.example/"}, io.BytesIO(b"")
        )
        status, headers, body = self.request(API, self.auth())
        self.assertEqual(status, 502)
        self.assertNotIn("Location", headers)
        self.assertIn("redirect", json.loads(body)["message"])

    def test_reports_upstream_connection_failure(self):
        self.httpd.opener.open.side_effect = URLError("unavailable")
        status, _, body = self.request(API, self.auth())
        self.assertEqual(status, 502)
        self.assertIn("Could not connect", json.loads(body)["message"])


class OrganizationTests(unittest.TestCase):
    def test_env_config_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / ".env"
            with self.assertRaisesRegex(ValueError, "Cannot read"):
                server.load_config(config)
            config.write_text(f"# comment\nAZURE_DEVOPS_ORGANIZATION={ORG}/\nAZURE_DEVOPS_PAT='{PAT}'\n", encoding="utf-8")
            self.assertEqual(server.load_config(config), (ORG, PAT))
            for content in (
                f"AZURE_DEVOPS_ORGANIZATION={ORG}\n",
                f"AZURE_DEVOPS_ORGANIZATION=http://example.com\nAZURE_DEVOPS_PAT={PAT}",
                f"AZURE_DEVOPS_ORGANIZATION={ORG}\nAZURE_DEVOPS_PAT='unterminated",
                f"AZURE_DEVOPS_ORGANIZATION={ORG}\nAZURE_DEVOPS_PAT={PAT}\nAZURE_DEVOPS_PAT=again",
            ):
                with self.subTest(content=content):
                    config.write_text(content, encoding="utf-8")
                    with self.assertRaises(ValueError):
                        server.load_config(config)

    def test_normalizes_and_validates_organization(self):
        self.assertEqual(
            server.normalize_organization(" HTTPS://TFS.EXAMPLE.COM:443/tfs/My Collection/ "),
            "https://tfs.example.com/tfs/My%20Collection",
        )
        for value in ("http://example.com", "https://user:pass@example.com", "https://example.com:0",
                      "https://example.com/?x=1",
                      "https://example.com/%2e%2e/private", "https://dev.azure.com/org/project"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                server.normalize_organization(value)


if __name__ == "__main__":
    unittest.main()
