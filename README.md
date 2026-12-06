# VCS2 · English ⇄ Українська

Video calls with bilingual captions and typed chat. The host's Windows PC transcribes each speaker and translates each turn. Guests open [the call page](https://michaelpearcey.github.io/vcs2/) in a browser with a camera and microphone.

## Make a call

1. On the host PC, double-click **Start Call.cmd**. Keep the console open. The launcher opens the local page at **http://127.0.0.1:8765/** once both models are ready.
2. Enter your name, choose your spoken language and click **Create room**. Allow the camera and microphone. You can say a phrase here to check your own captions before anyone joins.
3. Click **📋** beside the room code and send the invite link to your guest. The guest opens it, enters their name, selects their spoken language (Ukrainian is preselected) and presses **Join · Увійти**. The original VCS site has separate rooms.
4. Both sides see the recognized words followed by their translation. Use the speech button to pause captions for your own voice, the microphone button to mute, or type in the chat. The camera and audio call can continue if a caption fails. After leaving the call, close the host console to release the models.

Use current desktop Chrome or Edge for the host. Guests need WebRTC and HTTPS. For a fresh Windows x64 setup, install Python 3.9 or later with the Windows Python launcher and an NVIDIA driver compatible with CUDA 12.4. The first launch downloads about 6 GB. Allow 9 GB of free disk space for downloading and unpacking. Later calls reuse the files. The local server binds only to loopback. No router port forwarding is required.

## How calls work

The [original VCS client](https://github.com/michaelfinchetto/vcs/tree/efd92242709d5b9f14ffcd3b1d2b073a64ace4e7) uses PeerJS signaling, WebRTC audio/video and a reliable data channel. It prefers Cloudflare TURN credentials from the existing Worker's `/turn` endpoint when a relay is needed. Its speech engine is Deepgram Nova-3 with a browser speech fallback. Translation tries DeepL through the Worker, then Google and MyMemory. The Worker also contains a backup Workers AI speech handler.

VCS2 keeps PeerJS 1.5.4, the WebRTC mesh for up to three people, the same Cloudflare TURN endpoint, STUN and the original public community relay fallback. The old app's embedded Metered account key is omitted. Both browsers can connect directly when their networks permit. The public Pages site serves the guest files. The host opens the same client from a Python server on their own PC.

- **Speech.** The host captures its microphone and each incoming WebRTC audio track separately, using the language the speaker selected. An AudioWorklet resamples to 16 kHz and groups speech around pauses with pre-roll. Whisper large-v3-turbo Q5 runs through whisper.cpp with CUDA and a Silero speech detector. Ordinary turns end after about one second of quiet. Short clauses get a little longer so a hesitation stays with the next word. Long turns use shorter pauses and split by 12 seconds. Captions appear a phrase at a time.
- **Translation.** Tencent Hy-MT2-7B Q4_K_M runs in llama.cpp with CUDA acceleration. Each translation receives up to six recent completed turns from the current room, including typed chat, with about 1,600 characters of background. The latest line is given in both languages to help resolve names and pronouns. The current utterance is marked separately from this background so a change of topic can be translated on its own terms. The host sends the recognized text immediately, then updates the same caption on both screens. The original stays visible so either speaker can correct a name or misheard word in chat.
- **State.** Audio is processed in memory. The host tab holds the recent context and resets it when room membership changes. Browser session storage remembers room details for reconnection. Inference uses only loopback HTTP. Internet access is needed for setup, signaling, loading the guest page and relay connectivity.

## Measured on the host PC

With 25 translator layers on an RTX 3070 and the remaining layers on an i9-9900K, both engines stayed loaded. These timings start when the host receives a completed phrase. A call also includes the pause used to detect the end of speech, network delay and any turns already being processed.

| Recording | Audio length | Transcription | Translation |
| --- | ---: | ---: | ---: |
| English → Ukrainian, JFK sample | 11.0 s | 0.58 s | 5.47 s |
| Ukrainian → English, FLEURS sample | 7.4 s | 0.55 s | 1.99 s |

Three short text translations took 0.72–1.08 seconds each. Two Chrome sessions on the host PC also exchanged audio, video, bilingual captions and typed chat using the published guest page and a forced TURN relay. The recordings came from [whisper.cpp](https://github.com/ggml-org/whisper.cpp/blob/b5907/samples/jfk.wav) and [Google FLEURS, Ukrainian test split](https://huggingface.co/datasets/google/fleurs/tree/main/data/uk_ua).

For the speech model choice, eight short Ukrainian FLEURS clips contained 137 reference words. Whisper large-v3-turbo made four word edits and full large-v3 made six after ignoring case and punctuation. Both recovered the words of an additional WebRTC replay of one clip. Average processing time across the nine inputs was 0.48 seconds for Turbo and 0.96 seconds for full large-v3. Both used Q5 weights, Silero VAD and a beam size of five. This small sample informed the default. Accuracy on the two callers' voices and relative to Deepgram still needs comparison in an actual conversation.

## Host settings

To place models on a different disk, create `local-settings.json` beside the launcher before the first run.

```json
{"data_dir": "H:/VCS-Local-AI", "gpu_layers": 25}
```

The default model directory on a fresh checkout is `.runtime`. The quantized translator file is 4.62 GB and the speech model is 574 MB. Runtime buffers, video and other Windows apps also use VRAM. `gpu_layers` controls how much of the translator is placed on the GPU. Lower it if graphics memory is tight. The remaining layers run on the CPU. Keep the two model processes running together throughout the call.

To run on a different port or start without opening a browser:

```powershell
py -3 host/run.py --port 8766 --no-browser
```

**Troubleshooting.** A missing guest caption can mean the host tab is closed, the speaker paused their own captions, or the selected language is wrong. If translation is unavailable, read the original and check the host console. If the call does not connect, both people should first verify the room code and that the host is in the room. The existing Cloudflare Worker must continue to return valid TURN credentials for networks that require a relay. Use headphones if speaker audio is picked up by the other microphone.

## Publish the guest page

The static files are in `docs/`. GitHub Pages can serve `main /docs`, or the root of a dedicated `gh-pages` branch. To update that branch from a committed checkout:

```powershell
git subtree push --prefix docs origin gh-pages
```

## Model and runtime sources

- [Hy-MT2 model card and supported languages](https://huggingface.co/tencent/Hy-MT2-7B) and [Tencent's quantized weights](https://huggingface.co/tencent/Hy-MT2-7B-GGUF)
- [Whisper large-v3-turbo](https://huggingface.co/openai/whisper-large-v3-turbo), [whisper.cpp model formats](https://github.com/ggml-org/whisper.cpp/blob/master/models/README.md) and [Silero VAD weights](https://huggingface.co/ggml-org/whisper-vad)
- [llama.cpp](https://github.com/ggml-org/llama.cpp), [whisper.cpp](https://github.com/ggml-org/whisper.cpp) and [PeerJS](https://github.com/peers/peerjs)

