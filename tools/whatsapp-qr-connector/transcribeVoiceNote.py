"""Transcribe one WhatsApp note from stdin. Requires a local faster-whisper model."""

import io
import json
import sys
from pathlib import Path

from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio


def main():
    model_path = Path(sys.argv[1])
    max_seconds = int(sys.argv[2])
    max_bytes = 2 * 1024 * 1024
    data = sys.stdin.buffer.read(max_bytes + 1)
    if not model_path.is_dir() or not data or len(data) > max_bytes:
        return 1

    audio = decode_audio(io.BytesIO(data), sampling_rate=16000)
    if not audio.size or audio.size > 16000 * max_seconds:
        return 1

    model = WhisperModel(
        str(model_path), device="cpu", compute_type="int8", local_files_only=True, cpu_threads=2
    )
    segments, _ = model.transcribe(
        audio, language="es", beam_size=3, vad_filter=True, condition_on_previous_text=False
    )
    text = " ".join(
        segment.text.strip()
        for segment in segments
        if segment.no_speech_prob <= 0.6 and segment.avg_logprob >= -1.0
    ).strip()
    print(json.dumps(text[:1000], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
