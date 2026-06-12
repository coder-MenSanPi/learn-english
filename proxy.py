#!/usr/bin/env python3
"""本地 TTS 代理，转发火山引擎 V3 SSE 单向流式接口，解决浏览器 CORS。"""

import json
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib import request as urlrequest

DEFAULT_ENDPOINT = "https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse"
MINIMAX_TTS_URL = "https://api.minimaxi.com/v1/t2a_v2"
PORT = 8787


class ProxyHandler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_POST(self):
        if self.path != "/tts":
            self.send_error(404)
            return

        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
            headers = payload.get("headers", {})
            body = payload.get("body", {})
            provider = payload.get("provider", "volcengine")
            endpoint = payload.get("endpoint")
        except json.JSONDecodeError:
            self.send_error(400, "Invalid JSON")
            return

        if provider == "minimax":
            return self._proxy_minimax(headers, body, endpoint or MINIMAX_TTS_URL)

        endpoint = endpoint or DEFAULT_ENDPOINT
        req_headers = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "X-Api-Resource-Id": headers.get("X-Api-Resource-Id", "seed-tts-2.0"),
            "X-Api-Request-Id": headers.get("X-Api-Request-Id", str(uuid.uuid4())),
        }

        if headers.get("X-Api-Key"):
            req_headers["X-Api-Key"] = headers["X-Api-Key"]
        if headers.get("X-Api-App-Id"):
            req_headers["X-Api-App-Id"] = headers["X-Api-App-Id"]
        if headers.get("X-Api-Access-Key"):
            req_headers["X-Api-Access-Key"] = headers["X-Api-Access-Key"]

        req = urlrequest.Request(
            endpoint,
            data=json.dumps(body).encode("utf-8"),
            headers=req_headers,
            method="POST",
        )

        try:
            with urlrequest.urlopen(req, timeout=90) as resp:
                self.send_response(resp.status)
                self._cors()
                skip = {"transfer-encoding", "connection", "content-length"}
                for key, val in resp.headers.items():
                    if key.lower() not in skip:
                        self.send_header(key, val)
                self.end_headers()
                while True:
                    chunk = resp.read(8192)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except Exception as e:
            self.send_response(502)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": str(e)}).encode())

    def _proxy_minimax(self, headers, body, endpoint):
        auth = headers.get("Authorization") or headers.get("authorization", "")
        req_headers = {
            "Content-Type": "application/json",
            "Authorization": auth,
        }
        req = urlrequest.Request(
            endpoint,
            data=json.dumps(body).encode("utf-8"),
            headers=req_headers,
            method="POST",
        )
        try:
            with urlrequest.urlopen(req, timeout=90) as resp:
                data = resp.read()
                self.send_response(resp.status)
                self._cors()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except Exception as e:
            self.send_response(502)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": str(e)}).encode())

    def log_message(self, fmt, *args):
        print(f"[proxy] {fmt % args}")


if __name__ == "__main__":
    server = HTTPServer(("127.0.0.1", PORT), ProxyHandler)
    print(f"TTS proxy running at http://127.0.0.1:{PORT}/tts")
    print("在应用设置中将代理地址填为: http://127.0.0.1:8787/tts")
    server.serve_forever()
