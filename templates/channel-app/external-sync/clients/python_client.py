#!/usr/bin/env python3
"""Server-side client for the external-sync app (Python 3.8+, stdlib only).

REST uses `Authorization: Bearer`; the WebSocket sends the same header in
its handshake. The token is read from the environment only: never put it in
the URL or on the command line.

    SEALCHAT_URL=https://chat.example.com \\
    SEALCHAT_WORLD_APP=<worldAppId> SEALCHAT_INSTANCE=<instanceId> \\
    SEALCHAT_APP_TOKEN=<token> [SEALCHAT_CHANNEL=<channelId>] \\
    python3 clients/python_client.py "new status text"

Prints one JSON summary line; exits non-zero when a step fails. The tiny
WebSocket client below handles text frames only, which is all the gateway
uses; a real integration may use any WebSocket library that can set headers.
"""

import base64
import json
import os
import socket
import ssl
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request


def env(name, required=True):
    value = os.environ.get(name, "").strip()
    if not value and required:
        raise SystemExit(f"{name} is required")
    return value


BASE = env("SEALCHAT_URL").rstrip("/")
TOKEN = env("SEALCHAT_APP_TOKEN")
CHANNEL = env("SEALCHAT_CHANNEL", required=False)
ROOT = "{}/api/v1/channel-apps/{}/instances/{}/external".format(
    BASE, urllib.parse.quote(env("SEALCHAT_WORLD_APP"), safe=""), urllib.parse.quote(env("SEALCHAT_INSTANCE"), safe="")
)
QUERY = "?channel_id=" + urllib.parse.quote(CHANNEL, safe="") if CHANNEL else ""


class StepError(Exception):
    def __init__(self, message, status=None, code=None):
        super().__init__(message)
        self.status, self.code = status, code


def rest(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(ROOT + path + QUERY, data=data, method=method)
    request.add_header("Authorization", "Bearer " + TOKEN)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, response.headers.get("ETag"), json.loads(response.read() or b"null")
    except urllib.error.HTTPError as error:
        payload = json.loads(error.read() or b"null")
        raise StepError(f"{method} {path}: HTTP {error.code}", error.code, (payload or {}).get("code"))


class Socket:
    """Minimal RFC 6455 client: masked text frames out, text/close frames in."""

    def __init__(self, url, headers):
        parts = urllib.parse.urlsplit(url)
        secure = parts.scheme == "wss"
        port = parts.port or (443 if secure else 80)
        raw = socket.create_connection((parts.hostname, port), timeout=10)
        self.sock = ssl.create_default_context().wrap_socket(raw, server_hostname=parts.hostname) if secure else raw
        key = base64.b64encode(os.urandom(16)).decode()
        target = parts.path + ("?" + parts.query if parts.query else "")
        lines = [f"GET {target} HTTP/1.1", f"Host: {parts.netloc}", "Upgrade: websocket", "Connection: Upgrade",
                 f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13"]
        lines += [f"{name}: {value}" for name, value in headers.items()]
        self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(1)
            if not chunk:
                raise StepError("handshake closed")
            head += chunk
        status = head.split(b"\r\n", 1)[0].decode()
        if " 101 " not in status:
            raise StepError("handshake failed: " + status, int(status.split()[1]))
        self.close_code = None

    def _read(self, size):
        data = b""
        while len(data) < size:
            chunk = self.sock.recv(size - len(data))
            if not chunk:
                raise StepError("connection closed")
            data += chunk
        return data

    def send_text(self, text):
        payload = text.encode()
        header = bytes([0x81])
        if len(payload) < 126:
            header += bytes([0x80 | len(payload)])
        elif len(payload) < 65536:
            header += bytes([0x80 | 126]) + struct.pack(">H", len(payload))
        else:
            header += bytes([0x80 | 127]) + struct.pack(">Q", len(payload))
        mask = os.urandom(4)
        self.sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def recv(self):
        """Next text frame as JSON, or None after a close frame."""
        while True:
            first, second = self._read(2)
            length = second & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(length)
            opcode = first & 0x0F
            if opcode == 0x8:
                self.close_code = struct.unpack(">H", payload[:2])[0] if len(payload) >= 2 else 1005
                return None
            if opcode == 0x1:
                return json.loads(payload)

    def close(self):
        self.sock.close()


def next_message(live, match):
    while True:
        frame = live.recv()
        if frame is None:
            raise StepError(f"socket closed ({live.close_code})")
        message = dict(json.loads(frame["data"]), frame="message") if frame.get("type") == "message" else frame
        if match(message):
            return message


def main(text):
    _, etag, before = rest("GET", "/status")
    ws_url = ROOT.replace("http", "ws", 1) + "/live" + QUERY
    live = Socket(ws_url, {"Authorization": "Bearer " + TOKEN})
    try:
        ready = next_message(live, lambda m: m.get("type") == "ready")
        hello = next_message(live, lambda m: m.get("type") == "hello")
        _, _, put = rest("PUT", "/status", {"text": text, "source": "python", "ifRevision": before["status"]["revision"]})
        pushed = next_message(live, lambda m: m.get("type") == "status" and m["status"]["revision"] == put["status"]["revision"])
        live.send_text(json.dumps({"type": "message", "data": json.dumps({"type": "whoami"})}))
        whoami = next_message(live, lambda m: m.get("type") == "whoami")
        live.send_text(json.dumps({"type": "message", "data": json.dumps({"type": "bye"})}))
        while live.recv() is not None:
            pass
    finally:
        live.close()
    return {
        "ok": True,
        "before": before["status"]["revision"],
        "etag": etag,
        "ready": {"instanceId": ready["instanceId"], "channelId": ready["channelId"]},
        "hello": hello["status"]["revision"],
        "put": put["status"],
        "restUser": put["executionUser"],
        "pushed": pushed["status"]["revision"],
        "whoami": {k: whoami[k] for k in ("executionUser", "kind", "messagesSend")},
        "closeCode": live.close_code,
    }


if __name__ == "__main__":
    try:
        print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else "python client")))
    except StepError as error:
        print(json.dumps({"ok": False, "error": str(error), "status": error.status, "code": error.code}))
        sys.exit(1)
