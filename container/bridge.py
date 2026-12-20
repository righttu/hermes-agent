#!/usr/bin/env python3
"""Minimal HTTP bridge around `hermes -z` inside the container.

Endpoints:
  GET  /health   -> {"ok": true}
  POST /run      -> {"prompt": str} -> run hermes one-shot under a single lock
  POST /backup   -> streams ~/.hermes as tar.gz
  POST /restore  -> replaces ~/.hermes from an uploaded tar.gz body

The container holds no credentials: LLM calls go to http://llm.internal,
e-commerce data to http://ecom.internal and artifact uploads to
http://files.internal, all resolved by Worker egress intercepts.
"""

import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tarfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERMES_HOME = Path(os.path.expanduser("~/.hermes"))
IMAGE_SKILLS = Path("/opt/hermes-image/skills")
RUN_TIMEOUT_S = 15 * 60
RUN_LOCK = threading.Lock()
API_ERROR_MARKERS = (
	"APIConnectionError",
	"Connection error",
	"AuthenticationError",
	"RateLimitError",
	"BadRequestError",
	"InternalServerError",
)


def sync_skills() -> None:
	"""Copy image skills over ~/.hermes/skills so image upgrades always win
	over restored state."""
	if not IMAGE_SKILLS.is_dir():
		return
	dest = HERMES_HOME / "skills"
	dest.mkdir(parents=True, exist_ok=True)
	for skill in IMAGE_SKILLS.iterdir():
		if not skill.is_dir():
			continue
		target = dest / skill.name
		if target.exists():
			shutil.rmtree(target)
		shutil.copytree(skill, target)


def run_hermes(prompt: str) -> dict:
	model = os.environ.get("HERMES_MODEL", "")
	cmd = [
		"hermes", "-z", prompt,
		"-m", model,
		"--provider", "custom",
		"--skills", "ecom-analytics",
	]
	started = time.time()
	try:
		proc = subprocess.run(
			cmd,
			stdin=subprocess.DEVNULL,  # hermes -z reads stdin to EOF; the
			# container's stdin never closes, so it would hang.
			capture_output=True,
			text=True,
			timeout=RUN_TIMEOUT_S,
		)
	except subprocess.TimeoutExpired:
		return {"ok": False, "error": f"hermes timed out after {RUN_TIMEOUT_S}s", "durationMs": int((time.time() - started) * 1000)}
	duration_ms = int((time.time() - started) * 1000)
	output = (proc.stdout or "").strip()
	stderr = (proc.stderr or "").strip()
	if proc.returncode != 0:
		return {"ok": False, "error": f"exit {proc.returncode}: {(stderr or output)[-3000:]}", "output": output, "durationMs": duration_ms}
	if any(marker in output or marker in stderr for marker in API_ERROR_MARKERS):
		return {"ok": False, "error": f"hermes API error: {(stderr or output)[-3000:]}", "output": output, "durationMs": duration_ms}
	return {"ok": True, "output": output, "durationMs": duration_ms}


def backup_tar() -> bytes:
	buf = io.BytesIO()
	with tarfile.open(fileobj=buf, mode="w:gz") as tar:
		if HERMES_HOME.exists():
			tar.add(HERMES_HOME, arcname=".hermes")
	return buf.getvalue()


def restore_tar(data: bytes) -> None:
	staging = HERMES_HOME.parent / ".hermes.restore"
	if staging.exists():
		shutil.rmtree(staging)
	staging.mkdir(parents=True, exist_ok=True)
	with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
		tar.extractall(staging, filter="data")
	extracted = staging / ".hermes"
	if extracted.exists():
		if HERMES_HOME.exists():
			shutil.rmtree(HERMES_HOME)
		shutil.move(str(extracted), str(HERMES_HOME))
	shutil.rmtree(staging, ignore_errors=True)
	sync_skills()


class Handler(BaseHTTPRequestHandler):
	server_version = "hermes-bridge/0.1"

	def log_message(self, fmt, *args):  # keep container logs structured
		print(json.dumps({"event": "http", "msg": fmt % args}))

	def _json(self, status: int, body: dict) -> None:
		payload = json.dumps(body).encode()
		self.send_response(status)
		self.send_header("Content-Type", "application/json")
		self.send_header("Content-Length", str(len(payload)))
		self.end_headers()
		self.wfile.write(payload)

	def do_GET(self):  # noqa: N802
		if self.path == "/health":
			self._json(200, {"ok": True})
		else:
			self._json(404, {"error": "not found"})

	def do_POST(self):  # noqa: N802
		length = int(self.headers.get("Content-Length") or 0)
		body = self.rfile.read(length) if length else b""
		if self.path == "/run":
			try:
				prompt = json.loads(body or b"{}").get("prompt", "")
			except json.JSONDecodeError:
				self._json(400, {"ok": False, "error": "invalid json"})
				return
			if not prompt:
				self._json(400, {"ok": False, "error": "prompt required"})
				return
			# Single lock: one hermes run per container at a time.
			with RUN_LOCK:
				self._json(200, run_hermes(prompt))
		elif self.path == "/backup":
			with RUN_LOCK:  # no run in flight while we archive state
				self.send_response(200)
				payload = backup_tar()
				self.send_header("Content-Type", "application/gzip")
				self.send_header("Content-Length", str(len(payload)))
				self.end_headers()
				self.wfile.write(payload)
		elif self.path == "/restore":
			with RUN_LOCK:
				try:
					restore_tar(body)
					self._json(200, {"ok": True})
				except Exception as error:  # noqa: BLE001 - surfaced to the DO
					self._json(500, {"ok": False, "error": str(error)})
		else:
			self._json(404, {"error": "not found"})


def main() -> None:
	# PID 1 ignores SIGTERM unless a handler is installed; exit 0 so an idle stop is not reported as a failure.
	signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
	sync_skills()
	server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
	print(json.dumps({"event": "bridge_listening", "port": 8080}), flush=True)
	server.serve_forever()


if __name__ == "__main__":
	main()
