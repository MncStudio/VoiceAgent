"""Generate audition files without changing the running TTS service."""
import argparse
import json
from pathlib import Path
import subprocess
import time
import wave


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="/model")
    parser.add_argument("--output", required=True)
    parser.add_argument("--memory-fraction", type=float, default=0.07)
    parser.add_argument("--candidate-temperature", type=float, default=0.65)
    parser.add_argument("--candidate-only", action="store_true")
    args = parser.parse_args()
    if not 0.1 <= args.candidate_temperature <= 1.5:
        parser.error("candidate temperature must be between 0.1 and 1.5")
    import numpy as np
    import torch
    from faster_qwen3_tts import FasterQwen3TTS
    torch.set_num_threads(2)
    # Limit this temporary audition worker; do not consume production headroom.
    torch.cuda.set_per_process_memory_fraction(args.memory_fraction)
    model = FasterQwen3TTS.from_pretrained(
        args.model, device="cuda", dtype=torch.bfloat16,
        attn_implementation="sdpa", max_seq_len=512,
    )
    model.warmup()
    output = Path(args.output)
    output.mkdir(parents=True, exist_ok=True)
    texts = [
        "您好，我是小能，欢迎来到陕投集团展厅。",
        "陕西能源坚持高质量发展，持续推进绿色低碳转型和科技创新。",
        "接下来为您介绍企业文化，以及人才培养方面的主要举措。",
    ]
    report = []
    settings = [("candidate", args.candidate_temperature)]
    if not args.candidate_only:
        settings.insert(0, ("baseline", 0.9))
    combined = {label: [] for label, _ in settings}
    for index, text in enumerate(texts):
        for repeat in range(2):
            for label, temperature in settings:
                torch.manual_seed(20261125 + index * 2 + repeat)
                start = time.monotonic()
                first = None
                parts = []
                for samples, rate, _ in model.generate_custom_voice_streaming(
                    text=text, speaker="Serena", language="Chinese",
                    temperature=temperature, top_k=50, top_p=1.0, do_sample=True,
                    chunk_size=12, max_new_tokens=400,
                ):
                    if rate != 24000:
                        raise ValueError("Unexpected sample rate")
                    if first is None:
                        first = time.monotonic() - start
                    parts.append(np.clip(samples * 32768, -32768, 32767).astype("<i2").tobytes())
                synth_ms = round((time.monotonic() - start) * 1000)
                pcm = subprocess.run(
                    ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "s16le",
                     "-ar", "24000", "-ac", "1", "-i", "pipe:0", "-af", "atempo=1.1",
                     "-f", "s16le", "pipe:1"],
                    input=b"".join(parts), capture_output=True, check=True,
                ).stdout
                if not pcm:
                    raise ValueError("Empty synthesis")
                name = f"{label}-{index + 1}-{repeat + 1}.wav"
                save(output / name, pcm)
                combined[label].extend([pcm, bytes(24000)])
                item = dict(file=name, text=text, temperature=temperature,
                            first_ms=round(first * 1000), synth_ms=synth_ms,
                            duration_ms=round(len(pcm) / 48))
                report.append(item)
                print(json.dumps(item, ensure_ascii=False), flush=True)
    for label, chunks in combined.items():
        save(output / f"{label}.wav", b"".join(chunks))
    (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))


def save(path, pcm):
    with wave.open(str(path), "wb") as wav:
        wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)


if __name__ == "__main__":
    main()
