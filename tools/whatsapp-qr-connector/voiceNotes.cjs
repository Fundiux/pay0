"use strict";
const { spawn } = require("node:child_process");
const path = require("node:path");

const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_SECONDS = 60;
const MAX_TRANSCRIPT_CHARS = 1000;
const AUDIO_TYPES = new Set(["audio/ogg", "application/ogg", "audio/opus", "audio/mpeg", "audio/mp4", "audio/aac", "audio/webm", "audio/wav"]);

function speaksToHugo(text) {
  const value = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
  if (/^[¿¡\s]*(?:(?:oye|hola|buen dia|buenos dias|buenas tardes|buenas noches)[,\s]+)?hugo\b(?![ ,]+(?:dijo|dice|pregunto|pregunta|mando|envio|respondio|responde|pidio|pide|va|esta|tiene)\b)/u.test(value)) return true;
  return /,\s*hugo[.!?\s]*$/u.test(value);
}

function readVoiceAudio(media) {
  const mime = String(media?.mimetype || "").split(";")[0].trim().toLowerCase();
  if (!AUDIO_TYPES.has(mime) || typeof media?.data !== "string" || !media.data ||
      media.data.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(media.data)) return null;
  const bytes = Buffer.from(media.data, "base64");
  return bytes.length && bytes.length <= MAX_AUDIO_BYTES ? bytes : null;
}

function createLocalVoiceTranscriber({ pythonPath, modelPath, start = spawn }) {
  if (!path.isAbsolute(pythonPath) || !path.isAbsolute(modelPath)) throw Error("VOICE_CONFIG_ABSOLUTE_PATH_REQUIRED");
  return audio => new Promise((resolve, reject) => {
    if (!Buffer.isBuffer(audio) || audio.length > MAX_AUDIO_BYTES) return reject(Error("VOICE_BAD_AUDIO"));
    const child = start(pythonPath, [path.join(__dirname, "transcribeVoiceNote.py"), modelPath, String(MAX_AUDIO_SECONDS)], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 45000,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" },
    });
    const chunks = [];
    let length = 0;
    child.stdout.on("data", chunk => {
      length += chunk.length;
      if (length > 8192) { child.kill(); return; }
      chunks.push(chunk);
    });
    child.on("error", () => reject(Error("VOICE_TRANSCRIBER_UNAVAILABLE")));
    child.stdin.on("error", () => reject(Error("VOICE_TRANSCRIBER_UNAVAILABLE")));
    child.on("close", code => {
      if (code !== 0 || length > 8192) return reject(Error("VOICE_TRANSCRIPTION_FAILED"));
      try {
        const text = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof text !== "string") throw Error("VOICE_BAD_TRANSCRIPT");
        resolve(text.trim().slice(0, MAX_TRANSCRIPT_CHARS));
      } catch { reject(Error("VOICE_BAD_TRANSCRIPT")); }
    });
    child.stdin.end(audio);
  });
}

module.exports = { createLocalVoiceTranscriber, MAX_AUDIO_SECONDS, readVoiceAudio, speaksToHugo };
