"use strict";

// Only the host opens audio worklets or calls the same-origin model bridge.
const Captions = (() => {
  let context;
  let moduleReady;
  let generation = 0;
  let busy = false;
  let activeRequest;
  let lastWarning = 0;
  const inputs = new Map();
  const history = [];
  const queue = [];

  function prepare() {
    if (!context) {
      context = new AudioContext();
      moduleReady = context.audioWorklet.addModule("utterances.js");
    }
    return Promise.all([context.resume(), moduleReady]);
  }

  function detach(id) {
    const input = inputs.get(id);
    if (!input) return;
    inputs.delete(id);
    input.node.port.onmessage = null;
    input.node.port.close();
    input.node.disconnect();
    input.source.disconnect();
  }

  async function attach(id, stream) {
    if (!isHost || !stream || !stream.getAudioTracks().length) return;
    const epoch = generation;
    await prepare();
    if (epoch !== generation || !shouldCapture(id) || inputs.get(id)?.stream === stream) return;
    detach(id);
    const source = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    const node = new AudioWorkletNode(context, "utterances", {numberOfOutputs: 1, outputChannelCount: [1]});
    source.connect(node);
    // The worklet writes no output samples. Connecting it keeps processing active.
    node.connect(context.destination);
    inputs.set(id, {node, source, stream});
    node.port.onmessage = ({data}) => {
      if (shouldCapture(id) && inputs.get(id)?.node === node) submit(id, "voice", data);
    };
  }

  function reset() {
    generation++;
    activeRequest?.abort();
    history.length = queue.length = 0;
    for (const id of inputs.keys()) detach(id);
    showProgress();
  }

  function warn(text) {
    addSystemMessage(text);
    broadcast({type: "notice", text});
  }

  function submit(id, kind, value) {
    if (!isHost) return;
    const person = id === peer.id ? {name: myName, lang: myLang} : peers.get(id);
    if (!person) return;
    const item = {id, kind, value, name: person.name, lang: person.lang,
      key: crypto.randomUUID(), generation};
    if (kind === "chat") publish(item, value, null);
    if (queue.length >= 10) {
      if (kind === "chat") publish(item, value, "", true);
      if (Date.now() - lastWarning > 5000) {
        warn("Captions are catching up. One translation was skipped. · Пропущено один переклад.");
        lastWarning = Date.now();
      }
      return;
    }
    queue.push(item);
    drain();
  }

  function publish(item, text, translation, failed = false) {
    const msg = {type: "result", key: item.key, speaker: item.id, name: item.name,
      lang: item.lang, kind: item.kind, text, translation, failed, uncertain: !!item.uncertain};
    showResult(msg);
    broadcast(msg);
  }

  async function request(path, body, type, signal) {
    // A disconnected speaker's model job may still be finishing in the native runtime.
    const deadline = Date.now() + 12000;
    for (;;) {
      const res = await fetch("./api/" + path, {method: "POST", body, signal,
        headers: {"Content-Type": type, "X-VCS-Host": "1"}});
      if (res.ok) return res.json();
      if (res.status !== 429 || Date.now() >= deadline) throw new Error("Local model returned HTTP " + res.status);
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  }

  function showProgress() {
    const bar = document.getElementById("interimBar");
    bar.classList.toggle("hidden", !busy);
    bar.textContent = busy ? "Processing on this PC… " + (queue.length ? "(" + queue.length + " queued)" : "") : "";
  }

  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const item = queue.shift();
        showProgress();
        const controller = new AbortController();
        activeRequest = controller;
        let text = item.kind === "chat" ? item.value : "";
        try {
          if (item.kind === "voice") {
            const result = await request("speech?lang=" + item.lang, item.value,
              "application/octet-stream", controller.signal);
            text = result.text;
            item.uncertain = result.uncertain;
            if (!text || item.generation !== generation) continue;
            publish(item, text, null);
          }
          const result = await request("translate", JSON.stringify({text, lang: item.lang, name: item.name, history}),
            "application/json", controller.signal);
          if (item.generation !== generation) continue;
          publish(item, text, result.translation);
          history.push({name: item.name, lang: item.lang, text, translation: result.translation});
          if (history.length > 6) history.shift();
        } catch (err) {
          if (item.generation !== generation) continue;
          if (text) publish(item, text, "", true);
          else warn("Local transcription unavailable. · Локальне розпізнавання недоступне.");
          console.warn("Local caption request failed", err.message);
        }
      }
    } finally {
      activeRequest = undefined;
      busy = false;
      showProgress();
    }
  }

  return {prepare, attach, detach, reset, submit};
})();

