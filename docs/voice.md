# Voice input

> Scope: voice input setup and provider dependencies. Caveman, no overhead.

Dictate prompts and messages via the web UI microphone button (spawn modal, session message box, terminal controls) or a Telegram voice note. Stays disabled until the chosen provider's dependencies are installed. `openai_compatible` is the no-install path — one key in `~/.spur/.env`.

## Server dependencies

```bash
# whisper_cpp
git clone --depth 1 https://github.com/ggerganov/whisper.cpp /tmp/whisper.cpp
cd /tmp/whisper.cpp && cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j$(nproc)
sudo cp build/bin/whisper-cli /usr/local/bin/whisper-cli
sudo apt install -y ffmpeg   # or brew install ffmpeg — required for audio conversion
mkdir -p ~/.cache/whisper.cpp
curl -L -o ~/.cache/whisper.cpp/ggml-base.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin

# faster_whisper
python3 -m venv ~/.spur/venvs/faster-whisper
~/.spur/venvs/faster-whisper/bin/python -m pip install --upgrade pip faster-whisper

# azure_openai / openai_compatible credentials
cat >> ~/.spur/.env <<'EOF'
AZURE_OPENAI_ENDPOINT=https://<resource>.services.ai.azure.com
AZURE_OPENAI_API_KEY=<key>
AZURE_OPENAI_API_VERSION=2024-10-21
GROQ_API_KEY=<key>
EOF
chmod 600 ~/.spur/.env
```

The `openai_compatible` provider talks to any vendor exposing OpenAI's `POST /audio/transcriptions` shape. Set `voice.baseUrl`, `voice.apiKey` (the env-var name, not the secret), and put the key in `~/.spur/.env`:

| Vendor     | `voice.baseUrl`                  | `voice.apiKey`       | Example `voice.model`    |
| ---------- | -------------------------------- | -------------------- | ------------------------ |
| Groq       | `https://api.groq.com/openai/v1` | `GROQ_API_KEY`       | `whisper-large-v3-turbo` |
| OpenAI     | `https://api.openai.com/v1`      | `OPENAI_API_KEY`     | `whisper-1`              |
| OpenRouter | `https://openrouter.ai/api/v1`   | `OPENROUTER_API_KEY` | vendor-specific model id |

## Config

In `~/.spur/config.yaml`:

```yaml
voice:
  provider: whisper_cpp # default: whisper_cpp
  language: auto # default: auto
  model: base # default: base
  # modelPath: ~/.cache/whisper.cpp/ggml-base.bin  # optional override
```

- `voice.provider`: `whisper_cpp|faster_whisper|azure_openai|openai_compatible`, default `whisper_cpp`.
- `voice.language`: transcription language code, default `auto`. `whisper_cpp` passes it as `-l <code>`; `faster_whisper` uses it as a hint.
- `voice.model`: model name, default `base`. For `azure_openai` it is the deployment name; for `openai_compatible` the vendor model id.
- `voice.modelPath`: local model path; overrides `voice.model` when set.
- `voice.baseUrl`: required for `openai_compatible`.
- `voice.apiKey`: env-var name holding the key (`^[A-Z][A-Z0-9_]*$`), resolved from `~/.spur/.env` then `process.env`; never logged. Required for `openai_compatible`, optional for `azure_openai` (defaults to `AZURE_OPENAI_API_KEY`).
- `voice.endpoint`: optional for `azure_openai`; falls back to env `AZURE_OPENAI_ENDPOINT`.
- `voice.apiVersion`: optional for `azure_openai`; falls back to env `AZURE_OPENAI_API_VERSION`, then `2024-10-21`.

Spur auto-detects `~/.spur/venvs/faster-whisper/bin/python` and uses `int8` by default for that worker. Isolated daemons inherit `voice:` from `~/.spur/config.yaml`; a relative `voice.modelPath` resolves against the user config dir.

## Telegram voice notes

Telegram voice notes deliver original file with transcript. Disabled, failed or empty transcription delivers original with a chat notice. Transcripts never parse as commands. Attachment limits and routing: [Telegram binding](configuration.md#telegram-binding).

- Telegram file download retries a few times with backoff on network error, 5xx or 429; a long Telegram rate-limit wait stops retrying early.
- Transcription retries only while `spur-web` refuses or never accepts the connection; any HTTP status or a failure after the request went out fails at once.
- Retries spent or cut short by a rate limit, on a voice note to a bound agent: status message shows the failed stage and reason plus a `Повторить` button. A click re-downloads, transcribes and delivers to the same session; audio already delivered is not resent. Button stays clickable 30 days, across restarts and later agent replies.
- Permanent error (Telegram 4xx other than 429, transcription HTTP status): reason only, no button.
- Voice over 5 MB: `Voice message is too large (<size> MB, limit 5 MB). Send a shorter one.`, no download.
- Spawn intake keeps `Attachment task failed: <reason>`.

Transcription requires `spur-web` on resolved [`ui.port`](configuration.md#field-reference). `voice.provider: openai_realtime` returns 502 from the transcribe route.

## HTTPS

Browsers require HTTPS for microphone access (`getUserMedia`), `localhost` excepted. Tailnet hostname needs TLS or the mic button stays dead: [https-tailscale.md](https-tailscale.md).
