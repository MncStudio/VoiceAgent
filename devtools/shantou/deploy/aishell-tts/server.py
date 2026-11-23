"""Serve complete speech segments as 24 kHz mono little-endian PCM."""
import json
import os
import re
import threading
import time
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from math import gcd

import numpy as np
from scipy.signal import resample_poly
import sherpa_onnx

MODEL_DIR = Path(os.environ.get("AISHELL_MODEL_DIR", "/assets/vits-icefall-zh-aishell3"))
SAMPLE_RATE = 24000
SPEAKER_ID = int(os.environ.get("AISHELL_SPEAKER_ID", "1"))
SPEECH_SPEED = float(os.environ.get("AISHELL_SPEECH_SPEED", "1.1"))
ALLOWED_CLIENT = os.environ.get("TTS_ALLOWED_CLIENT", "192.168.112.23")
MAX_BODY = 8192
MAX_TEXT = 500
workers = threading.BoundedSemaphore(2)

tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(
    model=sherpa_onnx.OfflineTtsModelConfig(
        vits=sherpa_onnx.OfflineTtsVitsModelConfig(
            model=str(MODEL_DIR / "model.onnx"),
            lexicon=str(MODEL_DIR / "lexicon.txt"),
            tokens=str(MODEL_DIR / "tokens.txt"),
        ),
        num_threads=4,
    ),
    rule_fsts=",".join(str(MODEL_DIR / name) for name in ("phone.fst", "date.fst", "number.fst")),
))

def synthesize(text):
    audio = tts.generate(text, sid=SPEAKER_ID, speed=SPEECH_SPEED)
    if not len(audio.samples):
        raise ValueError("No speech generated")
    divisor = gcd(audio.sample_rate, SAMPLE_RATE)
    pcm = resample_poly(np.asarray(audio.samples, dtype=np.float32),
                        SAMPLE_RATE // divisor, audio.sample_rate // divisor)
    return np.clip(pcm * 32768, -32768, 32767).astype("<i2").tobytes()

def extract_text(content_type, body):
    if not re.fullmatch(r'multipart/form-data;\s*boundary="[!-~]+"|multipart/form-data;\s*boundary=[-\w]+', content_type):
        raise ValueError("Expected multipart form data")
    message = BytesParser(policy=default).parsebytes(
        f"Content-Type: {content_type}\r\n\r\n".encode("ascii") + body
    )
    for part in message.iter_parts():
        if part.get_param("name", header="content-disposition") == "tts_text":
            text = part.get_payload(decode=True).decode("utf-8").strip()
            if 0 < len(text) <= MAX_TEXT:
                return text
    raise ValueError("Expected a nonempty tts_text field of at most 500 characters")

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def do_GET(self):
        if self.path == "/health":
            self.send_response_only(200)
            self.end_headers()
            self.wfile.write(b"ok")
        else:
            self.send_error(404)

    def do_POST(self):
        if self.client_address[0] not in (ALLOWED_CLIENT, "127.0.0.1"):
            return self.send_error(403)
        if self.path != "/inference_sft":
            return self.send_error(404)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_BODY:
                return self.send_error(413)
            text = extract_text(self.headers.get("Content-Type", ""), self.rfile.read(size))
        except (ValueError, OSError):
            return self.send_error(400)
        started = time.monotonic()
        if not workers.acquire(timeout=3):
            return self.send_error(503)
        try:
            queued = time.monotonic()
            pcm = synthesize(text)
        except Exception as error:
            print(json.dumps({"ttsError": type(error).__name__}), flush=True)
            return self.send_error(500)
        finally:
            workers.release()
        print(json.dumps({
            "chars": len(text),
            "queueMs": round((queued - started) * 1000),
            "synthMs": round((time.monotonic() - queued) * 1000),
            "audioMs": round(len(pcm) / 48),
        }), flush=True)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(pcm)))
            self.send_header("X-Audio-Sample-Rate", str(SAMPLE_RATE))
            self.end_headers()
            self.wfile.write(pcm)
        except (BrokenPipeError, ConnectionResetError):
            pass

if __name__ == "__main__":
    synthesize("你好，欢迎参观。")
    ThreadingHTTPServer(("0.0.0.0", 50012), Handler).serve_forever()
