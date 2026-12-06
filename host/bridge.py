"""Same-origin API on the host PC. Room history lives in the host tab."""
import io
import json
import mimetypes
import re
import secrets
import sys
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

DOCS = Path(__file__).resolve().parents[1] / "docs"
LANGUAGES = {"en": "English", "uk": "Ukrainian"}
# Always connect directly to the local processes, including on systems with HTTP_PROXY set.
LOCAL = build_opener(ProxyHandler({}))


def post(url, data, content_type, token=None):
    headers = {"Content-Type": content_type}
    if token:
        headers["Authorization"] = "Bearer " + token
    with LOCAL.open(Request(url, data, headers), timeout=90) as response:
        return json.load(response)


def transcribe(base, pcm, lang):
    if len(pcm) < 320 or len(pcm) % 2 or len(pcm) > 13 * 32000 or lang not in LANGUAGES:
        raise ValueError("Expected up to 13 seconds of mono 16 kHz PCM16.")
    # A complete short word still needs a full Whisper input window.
    wav = io.BytesIO()
    with wave.open(wav, "wb") as f:
        f.setparams((1, 2, 16000, 0, "NONE", ""))
        f.writeframes(pcm.ljust(38400, b"\0"))
    boundary = secrets.token_hex(20)
    chunks = []
    for key, value in {"language": lang, "response_format": "verbose_json"}.items():
        chunks.append(('--' + boundary + '\r\nContent-Disposition: form-data; name="' +
                       key + '"\r\n\r\n' + value + '\r\n').encode())
    chunks += [('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="turn.wav"\r\n'
                'Content-Type: audio/wav\r\n\r\n').encode(), wav.getvalue(),
               ('\r\n--' + boundary + '--\r\n').encode()]
    result = post(base + "/inference", b"".join(chunks), "multipart/form-data; boundary=" + boundary)
    segments = result.get("segments", [])
    kept = [s for s in segments if not (s.get("no_speech_prob", 0) > .65 and s.get("avg_logprob", 0) < -1)]
    # Whisper can end a timestamp segment in the middle of a Ukrainian word.
    # Its text already contains the spaces between words.
    text = "".join(s["text"] for s in kept).strip()
    return {"text": re.sub(r"\s+([,.!?…])", r"\1", text),
            "uncertain": any(s.get("avg_logprob", 0) < -1.05 for s in kept)}


def translate(base, token, data):
    if not isinstance(data, dict):
        raise ValueError("Expected a translation request.")
    text, lang, history = data.get("text"), data.get("lang"), data.get("history", [])
    if not isinstance(text, str) or not 0 < len(text.strip()) <= 1500 or lang not in LANGUAGES:
        raise ValueError("Invalid source text or language.")
    if not isinstance(history, list):
        raise ValueError("Expected recent conversation turns.")
    target = "English" if lang == "uk" else "Ukrainian"
    source = LANGUAGES[lang]
    context = []
    for turn in history[-6:]:
        if not isinstance(turn, dict) or turn.get("lang") not in LANGUAGES:
            raise ValueError("Invalid conversation turn.")
        original = str(turn.get("text", ""))[:280]
        translated = str(turn.get("translation", ""))[:280]
        if turn["lang"] != lang:
            original, translated = translated, original
        context.append((str(turn.get("name", ""))[:24], original, translated))
    prefix = ""
    if context:
        earlier = "\n".join(name + ": " + original + " / " + translated for name, original, translated in context[:-1])
        if earlier:
            prefix = "Earlier conversation:\n" + earlier[-1000:] + "\n\n"
        _, previous, translated = context[-1]
        prefix += f"Previous line of dialogue in {source}: {previous}\nIts {target} translation: {translated}\n\n"
    speaker = str(data.get("name", ""))[:24]
    reply = f"{speaker}'s reply" if speaker else "the speaker's reply"
    prompt = (prefix + f"Translate {reply} into {target} in light of the conversation. "
              "Resolve pronouns and idioms according to their referents. Use the familiar singular for this private "
              "conversation between friends. Preserve names, numbers and uncertainty. Output only the translated reply."
              "\n\nReply: " + text)
    request = {"messages": [{"role": "user", "content": prompt}], "max_tokens": 640, "temperature": 0,
               "top_k": 20, "top_p": .6, "repeat_penalty": 1.05, "stream": False}
    result = post(base + "/v1/chat/completions", json.dumps(request).encode(), "application/json", token)
    choice = result["choices"][0]
    answer = choice["message"]["content"].strip()
    if not answer or choice.get("finish_reason") == "length":
        raise RuntimeError("Incomplete translation")
    return {"translation": answer}


class HostServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False


class HostPage(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_body(self, status, data, mime):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.end_headers()
        self.wfile.write(data)

    def json(self, status, value):
        self.send_body(status, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def valid_host(self):
        return self.headers.get("Host") == "127.0.0.1:" + str(self.server.server_port)

    def do_GET(self):
        if not self.valid_host():
            return self.json(403, {"error": "Use the local host URL."})
        path = urlsplit(self.path).path
        if path == "/api/info":
            return self.json(200, {"ready": True})
        name = path.lstrip("/") or "index.html"
        file = (DOCS / name).resolve()
        if DOCS not in file.parents or not file.is_file() or name.startswith("."):
            return self.json(404, {"error": "Unknown path"})
        self.send_body(200, file.read_bytes(), mimetypes.guess_type(name)[0] or "application/octet-stream")

    def do_POST(self):
        origin = "http://127.0.0.1:" + str(self.server.server_port)
        if not (self.valid_host() and self.headers.get("Origin") == origin and self.headers.get("X-VCS-Host") == "1"):
            return self.json(403, {"error": "Open the local host page."})
        route = urlsplit(self.path)
        if route.path not in ("/api/speech", "/api/translate"):
            return self.json(404, {"error": "Unknown route"})
        try:
            length = int(self.headers.get("Content-Length", "-1"))
            limit = 416000 if route.path == "/api/speech" else 48000
            if not 0 < length <= limit:
                return self.json(413, {"error": "Invalid request size"})
            if not self.server.inference.acquire(blocking=False):
                return self.json(429, {"error": "Another host request is running."})
            try:
                body = self.rfile.read(length)
                if route.path == "/api/speech":
                    lang = parse_qs(route.query).get("lang", [""])[0]
                    result = transcribe(self.server.whisper, body, lang)
                else:
                    result = translate(self.server.llama, self.server.token, json.loads(body))
            finally:
                self.server.inference.release()
        except (UnicodeError, ValueError, TypeError):
            return self.json(400, {"error": "Invalid input"})
        except (OSError, HTTPError, URLError, RuntimeError, KeyError, IndexError) as exc:
            print("Local request failed:", route.path, type(exc).__name__, getattr(exc, "code", ""),
                  file=sys.stderr, flush=True)
            return self.json(503, {"error": "Local model unavailable. Check the host console."})
        self.json(200, result)

