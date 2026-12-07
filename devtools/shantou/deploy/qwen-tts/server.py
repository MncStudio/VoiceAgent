"""Isolated CUDA workers stream 24 kHz Serena audio to VoiceAgent."""
import json
import os
import subprocess
import multiprocessing as mp
import queue
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from email.parser import BytesParser
from email.policy import default

def generation_options():
    # Explicit call arguments are required: the accelerated streamer has its own
    # defaults and does not read sampling settings from generation_config.json.
    temperature = float(os.environ.get("QWEN_TTS_TEMPERATURE", "0.1"))
    if not 0.1 <= temperature <= 1.5:
        raise ValueError("QWEN_TTS_TEMPERATURE must be between 0.1 and 1.5")
    return dict(temperature=temperature, top_k=50, top_p=1.0, do_sample=True)

def stream_with_tempo(generator, pipe):
    import numpy as np
    process = subprocess.Popen(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "s16le",
         "-ar", "24000", "-ac", "1", "-probesize", "32", "-analyzeduration", "0",
         "-i", "pipe:0", "-af", "atempo=1.1", "-f", "s16le", "-ar", "24000",
         "-ac", "1", "-flush_packets", "1", "pipe:1"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    errors = []
    def forward():
        try:
            while True:
                pcm = os.read(process.stdout.fileno(), 4096)
                if not pcm:
                    return
                pipe.send(pcm)
        except (OSError, EOFError) as error:
            errors.append(error)
    reader = threading.Thread(target=forward, daemon=True)
    reader.start()
    try:
        cancelled = False
        for samples, rate, _ in generator:
            if pipe.poll():
                cancelled = True
                break
            if errors:
                raise errors[0]
            if rate != 24000:
                raise ValueError("Unexpected sample rate")
            process.stdin.write(np.clip(samples * 32768, -32768, 32767).astype("<i2").tobytes())
            process.stdin.flush()
        if cancelled:
            process.terminate()
        else:
            process.stdin.close()
        process.wait(timeout=5)
        reader.join(timeout=5)
        if reader.is_alive():
            raise TimeoutError("Tempo output stalled")
        if not cancelled and process.returncode:
            raise RuntimeError("Tempo filter failed")
        if errors:
            raise errors[0]
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        reader.join(timeout=2)
        process.stdout.close()
        if not process.stdin.closed:
            process.stdin.close()

def worker(tasks, ready):
    options = generation_options()
    import numpy as np
    import torch
    from faster_qwen3_tts import FasterQwen3TTS
    torch.set_num_threads(4)
    model = FasterQwen3TTS.from_pretrained(
        "/model", device="cuda", dtype=torch.bfloat16,
        attn_implementation="sdpa", max_seq_len=1024,
    )
    model.warmup()
    for _ in model.generate_custom_voice_streaming(
        text="你好。", speaker="Serena", language="Chinese", chunk_size=12, max_new_tokens=100,
        **options,
    ):
        pass
    ready.put(True)
    while True:
        text, pipe = tasks.get()
        generator = None
        try:
            generator = model.generate_custom_voice_streaming(
                text=text, speaker="Serena", language="Chinese",
                chunk_size=12, max_new_tokens=800,
                **options,
            )
            stream_with_tempo(generator, pipe)
            pipe.send(None)
        except (BrokenPipeError, EOFError):
            pass
        except Exception as error:
            try:
                pipe.send({"error": type(error).__name__})
            except (BrokenPipeError, EOFError):
                pass
        finally:
            if generator is not None:
                generator.close()
            pipe.close()

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def do_GET(self):
        if self.path != "/health":
            return self.send_error(404)
        if not all(p.is_alive() for p in processes):
            return self.send_error(503)
        self.send_response_only(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def do_POST(self):
        if self.client_address[0] not in ("192.168.112.23", "127.0.0.1"):
            return self.send_error(403)
        if self.path != "/inference_sft":
            return self.send_error(404)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 8192:
                return self.send_error(413)
            content_type = self.headers.get("Content-Type", "")
            if not content_type.startswith("multipart/form-data;"):
                return self.send_error(400)
            message = BytesParser(policy=default).parsebytes(
                ("Content-Type: " + content_type + "\r\n\r\n").encode() + self.rfile.read(size)
            )
            text = next(
                part.get_payload(decode=True).decode("utf-8").strip()
                for part in message.iter_parts()
                if part.get_param("name", header="content-disposition") == "tts_text"
            )
            if not 0 < len(text) <= 500:
                return self.send_error(400)
        except (ValueError, StopIteration, OSError):
            return self.send_error(400)
        if not slots.acquire(blocking=False):
            return self.send_error(503)
        receive, send = context.Pipe()
        headers = False
        try:
            tasks.put((text, send), timeout=2)
            while True:
                if not receive.poll(25):
                    raise TimeoutError("TTS worker timed out")
                packet = receive.recv()
                if isinstance(packet, dict):
                    raise RuntimeError(packet["error"])
                if packet is None:
                    break
                if not headers:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("X-Audio-Sample-Rate", "24000")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True
                    headers = True
                self.wfile.write(packet)
                self.wfile.flush()
        except (OSError, EOFError, TimeoutError, RuntimeError, queue.Full) as error:
            print(json.dumps({"ttsError": type(error).__name__}), flush=True)
            if not headers:
                self.send_error(503)
        finally:
            try:
                receive.send("cancel")
            except (OSError, EOFError):
                pass
            receive.close()
            send.close()
            slots.release()

if __name__ == "__main__":
    generation_options()  # Fail fast on bad settings before spawning workers.
    context = mp.get_context("spawn")
    tasks = context.Queue(maxsize=8)
    ready = context.Queue()
    processes = [context.Process(target=worker, args=(tasks, ready), daemon=True) for _ in range(4)]
    slots = threading.BoundedSemaphore(8)
    for process in processes:
        process.start()
    for _ in processes:
        ready.get(timeout=180)
    ThreadingHTTPServer(("0.0.0.0", 50013), Handler).serve_forever()
