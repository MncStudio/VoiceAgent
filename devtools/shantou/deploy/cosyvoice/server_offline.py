import hashlib
import logging
import time
import os
import shutil
import sys
import tempfile
import threading
from contextlib import closing
from typing import Callable, Generator

import anyio
import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.append(os.path.join(ROOT_DIR, "../../.."))
sys.path.append(os.path.join(ROOT_DIR, "../../../third_party/Matcha-TTS"))

from cosyvoice.cli.cosyvoice import AutoModel  # noqa: E402

MODEL_DIR = os.getenv("COSYVOICE_MODEL_DIR", "/models/Fun-CosyVoice3-0.5B")
PORT = int(os.getenv("COSYVOICE_PORT", "50002"))
ZERO_SHOT_STREAM_DEFAULT = True
PROMPT_ID = "shantou-original-reference"
logger = logging.getLogger("uvicorn.error")
reference_key = None

app = FastAPI(title="CosyVoice3 TTS", version="2026.11.11")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

cosyvoice = None
inference_lock = threading.Lock()


def pcm_stream(model_output: Generator[dict, None, None]):
    waiting_since = time.perf_counter()
    with inference_lock, closing(model_output):
        lock_time = time.perf_counter()
        logger.info("tts queue_ms=%.1f", (lock_time - waiting_since) * 1000)
        previous = lock_time
        for index, item in enumerate(model_output):
            current = time.perf_counter()
            logger.info("tts block=%d elapsed_ms=%.1f", index, (current - previous) * 1000)
            previous = current
            audio = item["tts_speech"].detach().cpu().numpy()
            if audio.size:
                yield (np.clip(audio, -1.0, 1.0) * 32767).astype(np.int16).tobytes()


class PCMResponse(StreamingResponse):
    def __init__(self, output, cleanup=None, **kwargs):
        self.pcm = pcm_stream(output)
        self.cleanup = cleanup
        super().__init__(self.pcm, **kwargs)

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            # A stopped answer must release the inference lock and its uploaded WAV.
            with anyio.CancelScope(shield=True):
                try:
                    await anyio.to_thread.run_sync(self.pcm.close)
                finally:
                    if self.cleanup is not None:
                        await anyio.to_thread.run_sync(self.cleanup)


@app.on_event("startup")
def load_model():
    global cosyvoice, reference_key
    if not os.path.isdir(MODEL_DIR):
        raise RuntimeError(f"CosyVoice 模型目录不存在: {MODEL_DIR}")
    from vllm import ModelRegistry
    from cosyvoice.vllm.cosyvoice2 import CosyVoice2ForCausalLM
    ModelRegistry.register_model("CosyVoice2ForCausalLM", CosyVoice2ForCausalLM)
    cosyvoice = AutoModel(model_dir=MODEL_DIR, load_vllm=True)
    frontend = cosyvoice.frontend
    reference_wav = os.getenv("COSYVOICE_REFERENCE_WAV")
    reference_text = os.getenv("COSYVOICE_REFERENCE_TEXT_FILE")
    if reference_wav and reference_text:
        with open(reference_wav, "rb") as source:
            digest = hashlib.sha256(source.read()).digest()
        with open(reference_text, encoding="utf-8") as source:
            normalized = frontend.text_normalize(source.read().strip(), split=False)
        if not cosyvoice.add_zero_shot_spk(normalized, reference_wav, PROMPT_ID):
            raise RuntimeError("Failed to register configured reference voice")
        reference_key = (digest, normalized)

    original_frontend = frontend.frontend_zero_shot

    def measured_frontend(*args, **kwargs):
        start = time.perf_counter()
        result = original_frontend(*args, **kwargs)
        logger.info("tts frontend_ms=%.1f preset=%s", (time.perf_counter()-start)*1000, bool(args[4]))
        return result

    frontend.frontend_zero_shot = measured_frontend


@app.get("/healthz")
def healthz():
    if cosyvoice is None:
        return JSONResponse(status_code=503, content={"status": "loading"})
    return {
        "status": "ok",
        "service": "cosyvoice3",
        "model_dir": MODEL_DIR,
        "sample_rate": getattr(cosyvoice, "sample_rate", None),
        "cuda_visible_devices": os.getenv("CUDA_VISIBLE_DEVICES"),
        "zero_shot_stream_default": ZERO_SHOT_STREAM_DEFAULT,
        "reference_preset_ready": reference_key is not None,
    }


def response(output, cleanup=None):
    if cosyvoice is None:
        raise HTTPException(status_code=503, detail="模型尚未加载")
    sample_rate = str(getattr(cosyvoice, "sample_rate", 24000))
    return PCMResponse(
        output,
        cleanup=cleanup,
        media_type="audio/L16",
        headers={"X-Audio-Sample-Rate": sample_rate, "X-Audio-Channels": "1"},
    )


def uploaded_audio_response(
    prompt_wav: UploadFile,
    output_factory: Callable[[str], Generator[dict, None, None]],
):
    """Keep the uploaded WAV available until CosyVoice finishes reading it."""
    fd, prompt_path = tempfile.mkstemp(prefix="cosyvoice-prompt-", suffix=".wav")
    try:
        with os.fdopen(fd, "wb") as temp_file:
            prompt_wav.file.seek(0)
            shutil.copyfileobj(prompt_wav.file, temp_file)

        return response(output_factory(prompt_path), cleanup=lambda: os.unlink(prompt_path))
    except Exception:
        os.unlink(prompt_path)
        raise


@app.post("/inference_sft")
def inference_sft(tts_text: str = Form(), spk_id: str = Form()):
    return response(cosyvoice.inference_sft(tts_text, spk_id))


@app.post("/inference_zero_shot")
def inference_zero_shot(
    tts_text: str = Form(),
    prompt_text: str = Form(),
    prompt_wav: UploadFile = File(),
    stream: bool = Form(ZERO_SHOT_STREAM_DEFAULT),
):
    if reference_key is not None:
        digest = hashlib.sha256()
        while block := prompt_wav.file.read(65536):
            digest.update(block)
        prompt_wav.file.seek(0)
        if digest.digest() == reference_key[0]:
            normalized = cosyvoice.frontend.text_normalize(prompt_text.strip(), split=False)
            if normalized == reference_key[1]:
                return response(cosyvoice.inference_zero_shot(
                    tts_text, prompt_text, "", zero_shot_spk_id=PROMPT_ID, stream=stream,
                ))
    return uploaded_audio_response(
        prompt_wav,
        lambda path: cosyvoice.inference_zero_shot(tts_text, prompt_text, path, stream=stream),
    )


@app.post("/inference_cross_lingual")
def inference_cross_lingual(tts_text: str = Form(), prompt_wav: UploadFile = File()):
    return uploaded_audio_response(
        prompt_wav,
        lambda path: cosyvoice.inference_cross_lingual(tts_text, path),
    )


@app.post("/inference_instruct")
def inference_instruct(
    tts_text: str = Form(), spk_id: str = Form(), instruct_text: str = Form()
):
    return response(cosyvoice.inference_instruct(tts_text, spk_id, instruct_text))


@app.post("/inference_instruct2")
def inference_instruct2(
    tts_text: str = Form(), instruct_text: str = Form(), prompt_wav: UploadFile = File()
):
    return uploaded_audio_response(
        prompt_wav,
        lambda path: cosyvoice.inference_instruct2(tts_text, instruct_text, path),
    )


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=PORT)
