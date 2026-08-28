// voice-widget.js
//
// Önálló, keretrendszer-független hangdiktálás-modul. Nincs build-lépés,
// nincs npm install — közvetlenül böngészőben, <script type="module">
// taggel is működik, bármilyen weboldalba bemásolható.
//
// A beszédfelismerés (Whisper) teljes egészében a látogató böngészőjében
// fut (WASM). A hang SOHA nem megy ki semmilyen szerverre — ez a GDPR-érv
// és a "wow" demo-pillanat egyszerre.
//
// Használat:
//   import { VoiceWidget } from "./voice-widget.js";
//   await VoiceWidget.startRecording();
//   // ... felhasználó beszél ...
//   try {
//     const text = await VoiceWidget.stopAndTranscribe(pct => console.log(pct + "%"));
//   } catch (err) {
//     alert(err.message); // már magyarul, felhasználónak mutatható szöveg
//   }
//
// Lásd a demo.html-t egy teljes, működő példáért.

import { pipeline } from "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2";

const MODEL_NAME = "Xenova/whisper-base";
const TARGET_SAMPLE_RATE = 16000;
const MIN_RECORDING_SECONDS = 0.6;
const SILENCE_RMS_THRESHOLD = 0.008;
const MODEL_LOAD_TIMEOUT_MS = 60000;

/**
 * Minden hiba ezen keresztül jön ki a modulból — a `message` már kész,
 * magyarul megjeleníthető szöveg, a `code` pedig programozott döntésekhez
 * (pl. ha külön akarod kezelni, hogy engedély hiányzik-e vagy csak csend
 * volt a felvétel).
 */
export class VoiceWidgetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "VoiceWidgetError";
    this.code = code;
  }
}

let mediaRecorder = null;
let chunks = [];
let recordingStartedAt = 0;
let pipelinePromise = null;
let busy = false; // véd a dupla-kattintás / átlapoló hívások ellen

function isSupported() {
  return (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined" &&
    typeof AudioContext !== "undefined" &&
    typeof WebAssembly !== "undefined" &&
    (typeof window === "undefined" || window.isSecureContext !== false)
  );
}

function mapGetUserMediaError(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new VoiceWidgetError(
      "permission-denied",
      "Nincs engedélyezve a mikrofon. Engedélyezd a böngésző címsorában, majd próbáld újra."
    );
  }
  if (name === "NotFoundError") {
    return new VoiceWidgetError(
      "no-microphone",
      "Nem található mikrofon ezen az eszközön."
    );
  }
  if (name === "NotReadableError") {
    return new VoiceWidgetError(
      "device-busy",
      "A mikrofont másik alkalmazás használja. Zárd be azt, és próbáld újra."
    );
  }
  return new VoiceWidgetError(
    "microphone-error",
    "Nem sikerült elérni a mikrofont. Írd be inkább a kérdést kézzel."
  );
}

async function startRecording() {
  if (busy) {
    throw new VoiceWidgetError("busy", "Már folyamatban van egy felvétel vagy feldolgozás.");
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    throw mapGetUserMediaError(err);
  }

  chunks = [];
  recordingStartedAt = Date.now();
  try {
    mediaRecorder = new MediaRecorder(stream);
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    throw new VoiceWidgetError(
      "recorder-unsupported",
      "Ez a böngésző nem támogatja a hangrögzítést. Írd be inkább a kérdést kézzel."
    );
  }
  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  mediaRecorder.start();
  busy = true;
}

function stopRecording() {
  return new Promise((resolve, reject) => {
    if (!mediaRecorder) {
      reject(new VoiceWidgetError("not-recording", "Nincs folyamatban felvétel."));
      return;
    }
    const recorder = mediaRecorder;
    const durationMs = Date.now() - recordingStartedAt;
    recorder.onstop = () => {
      recorder.stream.getTracks().forEach((track) => track.stop());
      mediaRecorder = null;
      if (durationMs < MIN_RECORDING_SECONDS * 1000) {
        reject(
          new VoiceWidgetError(
            "too-short",
            "Túl rövid volt a felvétel. Tartsd nyomva egy kicsit tovább, és beszélj érthetően."
          )
        );
        return;
      }
      resolve(new Blob(chunks, { type: recorder.mimeType }));
    };
    recorder.stop();
  });
}

async function blobToMonoFloat32(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const audioCtx = new AudioContext();
  let decoded;
  try {
    decoded = await audioCtx.decodeAudioData(arrayBuffer);
  } catch {
    throw new VoiceWidgetError(
      "decode-failed",
      "Nem sikerült feldolgozni a hangfelvételt. Próbáld újra."
    );
  } finally {
    await audioCtx.close();
  }

  const mono = new Float32Array(decoded.length);
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < decoded.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
  }

  let resampled = mono;
  if (decoded.sampleRate !== TARGET_SAMPLE_RATE) {
    const targetLength = Math.ceil((decoded.length * TARGET_SAMPLE_RATE) / decoded.sampleRate);
    const offlineCtx = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
    const buffer = offlineCtx.createBuffer(1, decoded.length, decoded.sampleRate);
    buffer.copyToChannel(mono, 0);
    const source = offlineCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(offlineCtx.destination);
    source.start();
    const rendered = await offlineCtx.startRendering();
    resampled = rendered.getChannelData(0);
  }

  // Csend-ellenőrzés: ha a felvétel gyakorlatilag néma, a Whisper könnyen
  // "hallucinál" (kitalált szöveget ad vissza) — ezt itt kiszűrjük, mielőtt
  // egyáltalán meghívnánk a modellt.
  let sumSquares = 0;
  for (let i = 0; i < resampled.length; i++) sumSquares += resampled[i] * resampled[i];
  const rms = Math.sqrt(sumSquares / resampled.length);
  if (rms < SILENCE_RMS_THRESHOLD) {
    throw new VoiceWidgetError(
      "no-speech",
      "Nem hallottunk beszédet a felvételen. Próbáld közelebbről, hangosabban."
    );
  }

  return resampled;
}

function loadPipeline(onProgress) {
  if (!pipelinePromise) {
    const loadPromise = pipeline("automatic-speech-recognition", MODEL_NAME, {
      progress_callback: (data) => {
        if (onProgress && data?.status === "progress" && typeof data.progress === "number") {
          onProgress(Math.round(data.progress));
        }
      },
    });

    const timeout = new Promise((_, reject) =>
      setTimeout(
        () =>
          reject(
            new VoiceWidgetError(
              "model-load-timeout",
              "A hangfelismerő modell letöltése túl sokáig tart — ellenőrizd az internetkapcsolatot, és próbáld újra."
            )
          ),
        MODEL_LOAD_TIMEOUT_MS
      )
    );

    pipelinePromise = Promise.race([loadPromise, timeout]).catch((err) => {
      // Ha a betöltés elhasal, a KÖVETKEZŐ próbálkozás újra megkísérelheti
      // — nem ragadunk be egy örökre hibás promise-ban.
      pipelinePromise = null;
      if (err instanceof VoiceWidgetError) throw err;
      throw new VoiceWidgetError(
        "model-load-failed",
        "Nem sikerült betölteni a hangfelismerő modellt. Ellenőrizd az internetkapcsolatot, és próbáld újra, vagy írd be a kérdést kézzel."
      );
    });
  }
  return pipelinePromise;
}

async function transcribe(audioFloat32, onProgress) {
  const asr = await loadPipeline(onProgress);
  let result;
  try {
    result = await asr(audioFloat32, { language: "hungarian", task: "transcribe" });
  } catch {
    throw new VoiceWidgetError(
      "transcription-failed",
      "Nem sikerült felismerni a beszédet. Próbáld újra, vagy írd be a kérdést kézzel."
    );
  }
  const text = Array.isArray(result) ? result[0]?.text : result?.text;
  const trimmed = (text || "").trim();
  if (!trimmed) {
    throw new VoiceWidgetError(
      "empty-result",
      "Nem sikerült szöveget felismerni. Próbáld újra, érthetőbben."
    );
  }
  return trimmed;
}

/**
 * Leállítja a felvételt, és visszaadja a felismert magyar szöveget.
 * Minden hibaeset VoiceWidgetError-t dob, aminek a `message`-e már kész,
 * felhasználónak mutatható magyar szöveg — nincs szükség saját
 * hibaüzenet-fordításra a hívó oldalon.
 */
async function stopAndTranscribe(onProgress) {
  try {
    const blob = await stopRecording();
    const audio = await blobToMonoFloat32(blob);
    return await transcribe(audio, onProgress);
  } finally {
    busy = false;
  }
}

export const VoiceWidget = {
  isSupported,
  startRecording,
  stopAndTranscribe,
};
