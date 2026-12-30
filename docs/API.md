# PanelReel HTTP API Reference

Base URL: `http://localhost:3000` (same-origin `/api/*` when accessed via the hosted preview).

All responses include baseline security headers:
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: same-origin`
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`

Unknown `/api/*` routes return HTTP `404`:
```json
{ "error": "API endpoint not found: GET /api/unknown" }
```

## JSON Payload Limits
| Path | Limit |
| --- | --- |
| `/api/analyze-page` | `20mb` |
| `/api/debug-log`, `/api/library`, `/api/tts*` | `1mb` |
| All other routes | `256kb` |

---

## 1. Health & Diagnostics

### `GET /api/health`
Returns server readiness, API key presence, Kokoro ONNX model status, and log path.

**Response (`200`)**
```json
{
  "ok": true,
  "hasApiKey": true,
  "kokoroReady": false,
  "logFile": "logs/panelreel-debug.log"
}
```

### `POST /api/debug-log`
Appends up to 120 client diagnostic entries per request to `logs/panelreel-debug.log`.

**Request Body**
```json
{
  "entries": [
    {
      "ts": "2026-12-24T13:00:00.000Z",
      "level": "info",
      "scope": "export.mp4",
      "message": "Started hardware export",
      "heapMb": 142.5,
      "meta": { "pages": 12 }
    }
  ]
}
```

**Response (`200`)**: `{ "ok": true, "written": 1 }` (returns `{ "ok": false }` on write error without crashing client beacons).

### `GET /api/debug-log`
Reads the tail of `logs/panelreel-debug.log` as `text/plain; charset=utf-8`.

**Query Params**
- `limit` (optional, default `800`, clamped `50..3000`): Number of trailing lines to return.
- `download=1` (optional): Adds `Content-Disposition: attachment; filename="panelreel-debug.log"`.

### `DELETE /api/debug-log`
Truncates `logs/panelreel-debug.log`.

**Response (`200`)**: `{ "ok": true }` (or `500` `{ "ok": false }`).

---

## 2. Comic Library Manifest

Backed atomically by `library/comic-library.json` (written via `.tmp` + `renameSync`).

### `GET /api/library`
Returns the persisted catalog manifest (up to 500 comics).

**Query Params**
- `download=1` (optional): Sends formatted JSON as attachment `comic-library.json`.

**Response (`200`)**
```json
{
  "version": 1,
  "updatedAt": "2026-12-24T13:18:38.897Z",
  "comics": [
    {
      "id": "comic_abc123",
      "title": "Sample Issue",
      "sourceType": "pdf",
      "sourceNames": ["Sample_Issue.pdf"],
      "pageCount": 12,
      "panelCount": 43,
      "speakerCount": 4,
      "totalSizeBytes": 1234567,
      "readingOrder": "ltr",
      "uploadedAt": "2026-12-24T02:48:42.780Z",
      "lastOpenedAt": "2026-12-24T02:51:07.214Z",
      "hasSavedPages": true
    }
  ]
}
```

### `POST /api/library`
Replaces `library/comic-library.json` with a sanitized array of comic records (max 500 items; max 120 `sourceNames` per item; `sourceType` restricted to `pdf | archive | folder | images | sample`).

**Request Body**: `{ "comics": [ /* LibraryManifestRecord[] */ ] }`

**Response (`200`)**: `{ "ok": true, "count": 2, "file": "library/comic-library.json" }`

---

## 3. Vision Panel Analysis

### `POST /api/analyze-page`
Analyzes a comic page image with Gemini Vision (`gemini-4-hydrogen` primary, automatic failover to `gemini-3.5-flash-lite` on cooldown/overload). Deduplicates identical concurrent requests via `visionInFlight` and caches up to 60 results in `visionCache`.

**Request Body**
```json
{
  "imageBase64": "<base64 without data URL prefix>",
  "mimeType": "image/jpeg",
  "readingOrder": "ltr",
  "model": "gemini-4-hydrogen",
  "knownCharacters": [
    {
      "speakerName": "Detective Vance",
      "gender": "male",
      "ageBracket": "middle_aged",
      "visualTraits": "trench coat, dark hair"
    }
  ],
  "enableFoleySfx": false
}
```

**Response (`200`)**
```json
{
  "model": "gemini-4-hydrogen",
  "usedFallbackModel": false,
  "page_summary": "A rain-soaked alley confrontation.",
  "panels": [
    {
      "panel_order": 1,
      "bounding_box": [20, 30, 480, 970],
      "camera_focus_note": "Slow push into eyes",
      "camera_motion_hint": "spielberg_dolly_eyes",
      "focal_point": [210, 490],
      "transition_style": "auto",
      "dramatic_intensity": 0.7,
      "dialogue_sequence": [
        {
          "speaker_name": "Detective Vance",
          "speaker_gender": "male",
          "speaker_age_bracket": "middle_aged",
          "speaker_visual_traits": "trench coat",
          "speaker_gender_tone": "gravelly",
          "line_emotion": "dramatic",
          "line_delivery": "low tense murmur",
          "speaker_face_point": [200, 480],
          "text": "You shouldn't have come back."
        }
      ],
      "sfx_cues": []
    }
  ]
}
```

**Errors**: `400` missing `imageBase64`, `422` unparseable/empty panel layout, `429` rate limit (includes `Retry-After` header), `500` missing `GEMINI_API_KEY`, `502` malformed model JSON.

---

## 4. Speech Synthesis (TTS)

All Gemini TTS routes require `GEMINI_API_KEY` and share a 320-entry LRU-style `ttsCache`. Allowable voices are strictly allowlisted in `server.ts`.

### `POST /api/tts`
Single-line Gemini 3.8 TTS synthesis (`gemini-3.8-flash-lite-tts` with failover to `gemini-3.8-flash-tts`).

**Request Body**
```json
{
  "text": "WAIT! Look behind you!",
  "voiceName": "Kore",
  "style": "Urgent young detective",
  "lineDelivery": "breathless warning",
  "lineEmotion": "urgent"
}
```

**Response (`200`)**
```json
{ "audioBase64": "<base64 WAV>", "mimeType": "audio/wav" }
```

**Allowed `voiceName`**: `Puck`, `Charon`, `Kore`, `Fenrir`, `Zephyr`.

### `POST /api/tts-batch`
Synthesizes up to `6` dialogue lines for a **single speaker** in one Gemini call and splits the resulting 24kHz WAV by DP silence-valley alignment.

**Request Body**
```json
{
  "voiceName": "Charon",
  "style": "Noir narrator",
  "items": [
    { "id": "line_1", "text": "The rain never stopped.", "lineEmotion": "narrator" }
  ]
}
```

**Response (`200`)**
```json
{
  "clips": [{ "id": "line_1", "audioBase64": "<base64 WAV>", "mimeType": "audio/wav" }],
  "batched": true
}
```
If silence boundaries are ambiguous, returns `splitFallbackNeeded: true` with only cache hits in `clips`, signaling the client to fall back to `/api/tts`.

### `POST /api/tts-screenplay`
Synthesizes up to `8` lines across **exactly 2 speakers** using Gemini `multiSpeakerVoiceConfig`, then splits into individual 24kHz WAV clips.

**Request Body**
```json
{
  "speakers": [
    { "speaker": "Vance", "voiceName": "Charon" },
    { "speaker": "Mara", "voiceName": "Kore" }
  ],
  "items": [
    { "id": "l1", "speaker": "Vance", "voiceName": "Charon", "text": "Any sign of him?" },
    { "id": "l2", "speaker": "Mara", "voiceName": "Kore", "text": "Just an open hatch." }
  ]
}
```

**Response (`200`)**: Same shape as `/api/tts-batch`, with `"screenplay": true` (or `"splitFallbackNeeded": true` on ambiguous pauses).

### `POST /api/tts-neural`
Zero-Gemini-token Microsoft Edge Multilingual HD Neural TTS over a 3-slot single-turn WebSocket pool (`<=240`-char chunking, 5-stage voice-locked retry ladder). Punctuation-only lines return a 320ms silent WAV. On total Edge exhaustion, attempts matched Gemini fallback (if key present and not in cooldown) then matched local Kokoro-82M fallback — **cross-engine fallbacks are never cached under `neural::v4::`**.

**Request Body**
```json
{
  "text": "Hold the line!",
  "voiceName": "en-US-AndrewMultilingualNeural",
  "kokoroVoice": "am_michael",
  "lineDelivery": "commanding shout",
  "lineEmotion": "urgent"
}
```

**Response (`200`)**
```json
{
  "audioBase64": "<base64 MP3 or WAV>",
  "mimeType": "audio/mpeg",
  "fallbackUsed": false
}
```
When fallback occurred, `fallbackUsed: true` and `fallbackEngine: "gemini" | "kokoro"` are included.

### `POST /api/tts-kokoro`
100% local offline Kokoro-82M ONNX `q8` CPU synthesis, serialized via `runKokoroSerialized`. First request downloads/loads the model (90s timeout). Punctuation-only lines return a 320ms silent WAV.

**Request Body**
```json
{
  "text": "Quiet. Someone is watching.",
  "voiceName": "am_michael",
  "lineDelivery": "low whisper",
  "lineEmotion": "whisper"
}
```

**Response (`200`)**: `{ "audioBase64": "<base64 WAV>", "mimeType": "audio/wav" }`

**Errors**: `400` empty text, `502` synthesis/model load failure.
