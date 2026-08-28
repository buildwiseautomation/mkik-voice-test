// voice-widget.js
//
// Önálló, keretrendszer-független hangdiktálás-modul. Nincs build-lépés,
// nincs npm install — közvetlenül böngészőben, <script type="module">
// taggel is működik, bármilyen weboldalba bemásolható.
//
// A böngésző natív hangfelismerését (Web Speech API) használja. FONTOS:
// ez a hangot elküldi egy külső szerverre (jellemzően a Google-éra)
// feldolgozásra — ez NEM "100%-ban helyben marad" megoldás. Korábban egy
// teljesen helyi (WASM Whisper) verziót próbáltunk, de éles teszten
// magyarra és zajos környezetben lassú (percekig tartott) és pontatlan
// volt — ezért váltottunk erre. Lásd a README.md GDPR-szakaszát.
//
// Használat:
//   import { VoiceWidget } from "./voice-widget.js";
//   await VoiceWidget.startRecording();
//   // ... felhasználó beszél ...
//   try {
//     const text = await VoiceWidget.stopAndTranscribe();
//   } catch (err) {
//     alert(err.message); // már magyarul, felhasználónak mutatható szöveg
//   }

export class VoiceWidgetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "VoiceWidgetError";
    this.code = code;
  }
}

let recognition = null;
let transcriptPromise = null;

function isSupported() {
  return typeof window !== "undefined" && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

function mapRecognitionError(errorCode) {
  switch (errorCode) {
    case "not-allowed":
    case "service-not-allowed":
      return new VoiceWidgetError(
        "permission-denied",
        "Nincs engedélyezve a mikrofon. Engedélyezd a böngésző címsorában, majd próbáld újra."
      );
    case "no-speech":
      return new VoiceWidgetError(
        "no-speech",
        "Nem hallottunk beszédet a felvételen. Próbáld közelebbről, hangosabban."
      );
    case "audio-capture":
      return new VoiceWidgetError("no-microphone", "Nem található mikrofon ezen az eszközön.");
    case "network":
      return new VoiceWidgetError(
        "network-error",
        "A felismeréshez internetkapcsolat kell. Ellenőrizd a hálózatot, és próbáld újra."
      );
    case "aborted":
      return new VoiceWidgetError("aborted", "A felvétel megszakadt. Próbáld újra.");
    default:
      return new VoiceWidgetError(
        "recognition-error",
        "Nem sikerült felismerni a beszédet. Próbáld újra, vagy írd be a kérdést kézzel."
      );
  }
}

async function startRecording() {
  if (!isSupported()) {
    throw new VoiceWidgetError(
      "unsupported",
      "Ez a böngésző nem támogatja a hangfelismerést. Írd be inkább a kérdést kézzel."
    );
  }
  if (recognition) {
    throw new VoiceWidgetError("busy", "Már folyamatban van egy felvétel.");
  }

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const rec = new SpeechRecognition();
  rec.lang = "hu-HU";
  rec.interimResults = false;
  rec.maxAlternatives = 1;

  let settled = false;
  let resolveFn, rejectFn;
  transcriptPromise = new Promise((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  rec.onresult = (event) => {
    settled = true;
    const transcript = event.results?.[0]?.[0]?.transcript || "";
    resolveFn(transcript.trim());
  };
  rec.onerror = (event) => {
    if (settled) return;
    settled = true;
    rejectFn(mapRecognitionError(event.error));
  };
  rec.onend = () => {
    if (!settled) {
      settled = true;
      rejectFn(
        new VoiceWidgetError(
          "no-speech",
          "Nem hallottunk beszédet a felvételen. Próbáld közelebbről, hangosabban."
        )
      );
    }
  };

  try {
    rec.start();
  } catch {
    recognition = null;
    transcriptPromise = null;
    throw new VoiceWidgetError("start-failed", "Nem sikerült elindítani a hangfelismerést. Próbáld újra.");
  }
  recognition = rec;
}

/** Leállítja a felvételt, és visszaadja a felismert magyar szöveget. */
async function stopAndTranscribe() {
  if (!recognition) {
    throw new VoiceWidgetError("not-recording", "Nincs folyamatban felvétel.");
  }
  const rec = recognition;
  const pending = transcriptPromise;
  try {
    rec.stop();
    const text = await pending;
    if (!text) {
      throw new VoiceWidgetError("empty-result", "Nem sikerült szöveget felismerni. Próbáld újra, érthetőbben.");
    }
    return text;
  } finally {
    recognition = null;
    transcriptPromise = null;
  }
}

export const VoiceWidget = {
  isSupported,
  startRecording,
  stopAndTranscribe,
};
