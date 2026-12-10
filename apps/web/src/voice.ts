/**
 * Chooses where a push-to-talk capture is recorded.
 *
 * Inside the Android reader shell the WebView microphone is unusable on the
 * BOOX firmware, so the shell exposes `window.lemmaAudio` and records natively
 * (P1.3-B). Everywhere else — desktop browsers, the browser e2e suite — the
 * WebView/browser `PushToTalkRecorder` is used exactly as before. Both
 * implementations share the `VoiceRecorder` surface and the same `Recording`
 * shape, so the Ask panel's transcription upload and editable-transcription
 * flow are identical either way.
 */

import { NativeAudioRecorder, nativeAudioAvailable } from "./nativeAudio";
import { PushToTalkRecorder, type VoiceRecorder } from "./stt";

export function createVoiceRecorder(): VoiceRecorder {
  return nativeAudioAvailable()
    ? new NativeAudioRecorder()
    : new PushToTalkRecorder();
}
