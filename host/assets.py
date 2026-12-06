"""Pinned Windows runtimes and model weights for VCS2."""
import hashlib
import os
import subprocess
import zipfile
from pathlib import Path

TRANSLATOR = "Hy-MT2-7B-Q4_K_M.gguf"
WHISPER = "ggml-large-v3-turbo-q5_0.bin"
VAD = "ggml-silero-v6.2.0.bin"
ASSETS = {
    TRANSLATOR: (
        "https://huggingface.co/tencent/Hy-MT2-7B-GGUF/resolve/0924f827befbb4f3db4cea8a07dc74fa94024662/" + TRANSLATOR,
        "9f96256500f3fc1ab4d64336b58f52a949a95ad7516b0c229476eef782f9f77b"),
    WHISPER: (
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/" + WHISPER,
        "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"),
    VAD: (
        "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/" + VAD,
        "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987"),
    "llama-cuda.zip": (
        "https://github.com/ggml-org/llama.cpp/releases/download/b13035/llama-b13035-bin-win-cuda-12.4-x64.zip",
        "d6c33981d53d999709e959c1233315972f2834905d9b8052cd5e7f91df42dc19"),
    "whisper.zip": (
        "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cuda-12.4.0-x64.zip",
        "34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039"),
}


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as src:
        for block in iter(lambda: src.read(4 * 1024 * 1024), b""):
            checksum.update(block)
    return checksum.hexdigest()


def install(directory):
    directory.mkdir(exist_ok=True, parents=True)
    for name, (url, expected) in ASSETS.items():
        path = directory / name
        if path.suffix == ".zip":
            binary = path.stem.split("-")[0] + "-server.exe"
            if list((directory / path.stem).rglob(binary)):
                continue
        if not path.exists():
            partial = directory / (name + ".part")
            print("Downloading", name, flush=True)
            subprocess.run(["curl.exe", "--fail", "--location", "--retry", "3", "--continue-at", "-",
                            "--output", str(partial), url], check=True)
            if digest(partial) != expected:
                partial.unlink()
                raise ValueError("File checksum mismatch for " + name + ". Run again to retry.")
            os.replace(partial, path)
        if path.suffix == ".zip":
            if digest(path) != expected:
                raise ValueError("Archive checksum mismatch for " + str(path))
            staging = directory / (path.stem + ".installing")
            with zipfile.ZipFile(path) as archive:
                archive.extractall(staging)
            staging.rename(directory / path.stem)
            path.unlink()


def executable(directory, name):
    binary = name.split("-")[0] + "-server.exe"
    return next((directory / name).rglob(binary))

