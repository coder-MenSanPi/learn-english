#!/usr/bin/env python3
"""本地服务：静态页面 + 对话/释义/音频 文件存储（项目 db/ 目录）。"""

import json
import mimetypes
import os
import re
import socket
import sys
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib import request as urlrequest
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent
DB_DIR = ROOT / "db"
SESSIONS_DIR = DB_DIR / "sessions"
RECORDS_DIR = DB_DIR / "records"
AUDIO_DIR = DB_DIR / "audio"
CURRENT_SESSION_FILE = DB_DIR / "current_session.json"
DEFAULT_PORT = 8081
PORT = int(os.environ.get("PORT", DEFAULT_PORT))

VOLC_TTS_SSE = "https://openspeech.bytedance.com/api/v3/tts/unidirectional/sse"
MINIMAX_TTS_URL = "https://api.minimaxi.com/v1/t2a_v2"
DEEPSEEK_CHAT_URL = "https://api.deepseek.com/chat/completions"
TTS_PROXY_PATH = "/tts"
CHAT_PROXY_PATH = "/api/chat"
CONFIG_STATUS_PATH = "/api/config/status"


def load_env_file():
    env_path = ROOT / ".env"
    if not env_path.is_file():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def get_api_config():
    load_env_file()
    volc_mode = os.environ.get("VOLC_AUTH_MODE", "app").lower()
    return {
        "deepseek_key": os.environ.get("DEEPSEEK_API_KEY", ""),
        "minimax_key": os.environ.get("MINIMAX_API_KEY", ""),
        "volc_auth_mode": volc_mode,
        "volc_key": os.environ.get("VOLC_API_KEY", ""),
        "volc_app_id": os.environ.get("VOLC_APP_ID", ""),
        "volc_access_key": os.environ.get("VOLC_ACCESS_KEY", ""),
    }


def api_config_status():
    cfg = get_api_config()
    if cfg["volc_auth_mode"] == "app":
        volc_ok = bool(cfg["volc_app_id"] and cfg["volc_access_key"])
    else:
        volc_ok = bool(cfg["volc_key"])
    return {
        "deepseek": bool(cfg["deepseek_key"]),
        "minimax": bool(cfg["minimax_key"]),
        "volcengine": volc_ok,
        "volcAuthMode": cfg["volc_auth_mode"],
    }


def build_volc_auth_headers(cfg, extra=None):
    headers = dict(extra or {})
    if cfg["volc_auth_mode"] == "app":
        headers["X-Api-App-Id"] = cfg["volc_app_id"]
        headers["X-Api-Access-Key"] = cfg["volc_access_key"]
    else:
        headers["X-Api-Key"] = cfg["volc_key"]
    return headers


def ensure_dirs():
    for d in (SESSIONS_DIR, RECORDS_DIR, AUDIO_DIR):
        d.mkdir(parents=True, exist_ok=True)


def safe_name(name: str) -> str:
    return re.sub(r"[^\w.\-]+", "_", name)[:200]


def read_json(path: Path):
    if not path.is_file():
        return None
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


class ReusableHTTPServer(HTTPServer):
    allow_reuse_address = True


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)

        if path.startswith("/api/"):
            return self._api_get(path)
        if path == "/tts":
            return self.send_error(405)
        return self._serve_static(path)

    def do_PUT(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if not path.startswith("/api/"):
            return self.send_error(404)
        return self._api_put(path)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if not path.startswith("/api/"):
            return self.send_error(404)
        return self._api_delete(path)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if path == TTS_PROXY_PATH:
            return self._proxy_tts()
        if path.startswith("/api/"):
            return self._api_post(path)
        return self.send_error(404)

    def _read_body(self):
        length = int(self.headers.get("Content-Length", 0))
        return self.rfile.read(length) if length else b""

    def _json_response(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _api_get(self, path):
        ensure_dirs()

        if path == "/api/sessions":
            items = []
            for f in SESSIONS_DIR.glob("*.json"):
                data = read_json(f)
                if data:
                    items.append(data)
            items.sort(key=lambda x: x.get("updatedAt") or 0, reverse=True)
            return self._json_response(200, items)

        if path == "/api/current-session":
            data = read_json(CURRENT_SESSION_FILE)
            return self._json_response(200, data or {"id": None})

        if path == CONFIG_STATUS_PATH:
            return self._json_response(200, api_config_status())

        m = re.match(r"^/api/sessions/([^/]+)$", path)
        if m:
            sid = m.group(1)
            data = read_json(SESSIONS_DIR / f"{safe_name(sid)}.json")
            if not data:
                return self._json_response(404, {"error": "not found"})
            return self._json_response(200, data)

        m = re.match(r"^/api/records/([^/]+)$", path)
        if m:
            rid = m.group(1)
            data = read_json(RECORDS_DIR / f"{safe_name(rid)}.json")
            if not data:
                return self._json_response(404, {"error": "not found"})
            return self._json_response(200, data)

        m = re.match(r"^/api/audio/([^/]+)$", path)
        if m:
            aid = m.group(1)
            fpath = AUDIO_DIR / f"{safe_name(aid)}.mp3"
            if not fpath.is_file():
                return self.send_error(404)
            data = fpath.read_bytes()
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        return self.send_error(404)

    def _api_put(self, path):
        ensure_dirs()
        body = self._read_body()

        m = re.match(r"^/api/sessions/([^/]+)$", path)
        if m:
            sid = m.group(1)
            data = json.loads(body.decode("utf-8"))
            data["id"] = data.get("id") or sid
            write_json(SESSIONS_DIR / f"{safe_name(sid)}.json", data)
            return self._json_response(200, data)

        m = re.match(r"^/api/records/([^/]+)$", path)
        if m:
            rid = m.group(1)
            data = json.loads(body.decode("utf-8"))
            write_json(RECORDS_DIR / f"{safe_name(rid)}.json", data)
            return self._json_response(200, data)

        m = re.match(r"^/api/audio/([^/]+)$", path)
        if m:
            aid = m.group(1)
            fpath = AUDIO_DIR / f"{safe_name(aid)}.mp3"
            fpath.write_bytes(body)
            return self._json_response(200, {"id": aid, "ok": True})

        if path == "/api/current-session":
            data = json.loads(body.decode("utf-8"))
            write_json(CURRENT_SESSION_FILE, data)
            return self._json_response(200, data)

        return self.send_error(404)

    def _api_post(self, path):
        if path == CHAT_PROXY_PATH:
            return self._proxy_deepseek()
        if path == "/api/migrate":
            return self._json_response(200, {"ok": True})
        return self.send_error(404)

    def _api_delete(self, path):
        ensure_dirs()
        m = re.match(r"^/api/sessions/([^/]+)$", path)
        if m:
            sid = m.group(1)
            fpath = SESSIONS_DIR / f"{safe_name(sid)}.json"
            if fpath.is_file():
                fpath.unlink()
            return self._json_response(200, {"ok": True})
        return self.send_error(404)

    def _proxy_deepseek(self):
        cfg = get_api_config()
        if not cfg["deepseek_key"]:
            return self._json_response(503, {"error": "DeepSeek API Key 未在服务端配置（DEEPSEEK_API_KEY）"})

        raw = self._read_body()
        if not raw:
            return self.send_error(400)

        req = urlrequest.Request(
            DEEPSEEK_CHAT_URL,
            data=raw,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {cfg['deepseek_key']}",
            },
            method="POST",
        )
        try:
            with urlrequest.urlopen(req, timeout=120) as resp:
                data = resp.read()
                self.send_response(resp.status)
                self._cors()
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except Exception as e:
            self._json_response(502, {"error": str(e)})

    def _proxy_tts(self):
        raw = self._read_body()
        try:
            payload = json.loads(raw.decode("utf-8"))
            body = payload.get("body", {})
            provider = payload.get("provider", "volcengine")
            endpoint = payload.get("endpoint")
            client_headers = payload.get("headers", {})
        except json.JSONDecodeError:
            return self.send_error(400)

        cfg = get_api_config()

        if provider == "minimax":
            if not cfg["minimax_key"]:
                return self._json_response(503, {"error": "MiniMax API Key 未在服务端配置（MINIMAX_API_KEY）"})
            return self._proxy_minimax_tts(cfg["minimax_key"], body, endpoint or MINIMAX_TTS_URL)

        if cfg["volc_auth_mode"] == "app":
            if not cfg["volc_app_id"] or not cfg["volc_access_key"]:
                return self._json_response(
                    503,
                    {"error": "火山 TTS 未在服务端配置（VOLC_APP_ID / VOLC_ACCESS_KEY）"},
                )
        elif not cfg["volc_key"]:
            return self._json_response(503, {"error": "火山 TTS 未在服务端配置（VOLC_API_KEY）"})

        endpoint = endpoint or VOLC_TTS_SSE
        req_headers = build_volc_auth_headers(
            cfg,
            {
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "X-Api-Resource-Id": client_headers.get("X-Api-Resource-Id", "seed-tts-2.0"),
                "X-Api-Request-Id": client_headers.get("X-Api-Request-Id", str(uuid.uuid4())),
            },
        )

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
            self._json_response(502, {"error": str(e)})

    def _proxy_minimax_tts(self, api_key, body, endpoint):
        req_headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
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
            self._json_response(502, {"error": str(e)})

    def _serve_static(self, path):
        if path == "/":
            path = "/index.html"
        fpath = (ROOT / path.lstrip("/")).resolve()
        if not str(fpath).startswith(str(ROOT)) or not fpath.is_file():
            return self.send_error(404)
        ctype, _ = mimetypes.guess_type(str(fpath))
        ctype = ctype or "application/octet-stream"
        data = fpath.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        print(f"[server] {fmt % args}")


def get_lan_ip():
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        sock.close()
        return ip
    except OSError:
        return None


if __name__ == "__main__":
    ensure_dirs()
    if PORT < 1024:
        print(f"错误: 端口 {PORT} 属于系统保留端口 (<1024)，普通用户无法绑定。")
        print("请改用 >= 1024 的端口，例如: PORT=8081 python3 server.py")
        sys.exit(1)

    lan_ip = get_lan_ip()
    print(f"英语学习助手（本机）: http://127.0.0.1:{PORT}")
    if lan_ip:
        print(f"英语学习助手（手机局域网）: http://{lan_ip}:{PORT}")
    print(f"数据目录: {DB_DIR}")
    status = api_config_status()
    print(
        "API 配置: "
        f"DeepSeek={'✓' if status['deepseek'] else '✗'} "
        f"火山={'✓' if status['volcengine'] else '✗'} "
        f"MiniMax={'✓' if status['minimax'] else '✗'}"
    )
    if not any(status[k] for k in ("deepseek", "volcengine", "minimax")):
        print("提示: 在项目根目录创建 .env 并配置 API Key，参考 .env.example")

    try:
        ReusableHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
    except PermissionError:
        print(f"错误: 无权限绑定端口 {PORT}。")
        print("请改用 >= 1024 的端口，例如: PORT=8081 python3 server.py")
        sys.exit(1)
    except OSError as e:
        if e.errno in (98, 48):  # Address already in use
            print(f"错误: 端口 {PORT} 已被占用 ({e}).")
            print(f"可换端口启动: PORT={PORT + 1} python3 server.py")
            print(f"或查看占用进程: ss -tlnp | grep :{PORT}")
        else:
            print(f"错误: 无法启动服务 ({e}).")
        sys.exit(1)
