"""Start the Windows host, its two inference processes and the call page."""
import argparse
import contextlib
import json
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path
from urllib.error import URLError

from assets import TRANSLATOR, VAD, WHISPER, executable, install
from bridge import HostPage, HostServer, LOCAL

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start(stack, binary, args, url, label):
    print("Starting " + label + "...", flush=True)
    process = subprocess.Popen([str(binary), *map(str, args)], cwd=binary.parent,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    # Keep a bounded diagnostic tail during startup. During calls neither voice nor captions go to disk.
    errors = []
    def drain():
        for line in iter(process.stderr.readline, b""):
            if len(errors) == 12:
                errors.pop(0)
            errors.append(line.decode(errors="replace").strip())
    threading.Thread(target=drain, daemon=True).start()

    def stop():
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
    stack.callback(stop)
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(label + " exited (" + str(process.returncode) + ").\n" + "\n".join(errors))
        try:
            with LOCAL.open(url, timeout=1) as response:
                if response.status == 200:
                    return
        except (URLError, OSError):
            time.sleep(.25)
    raise RuntimeError(label + " timed out.\n" + "\n".join(errors))


def main():
    settings_file = ROOT / "local-settings.json"
    defaults = json.loads(settings_file.read_text(encoding="utf-8-sig")) if settings_file.exists() else {}
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, default=defaults.get("data_dir", ROOT / ".runtime"))
    parser.add_argument("--gpu-layers", type=int, default=defaults.get("gpu_layers", 25))
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    directory = Path(args.data_dir).resolve()
    with contextlib.ExitStack() as stack:
        server = HostServer(("127.0.0.1", args.port), HostPage)
        stack.callback(server.server_close)
        install(directory)
        whisper_port = free_port()
        prefix = "/" + secrets.token_urlsafe(24)
        server.whisper = "http://127.0.0.1:" + str(whisper_port) + prefix
        start(stack, executable(directory, "whisper"), [
            "-m", directory / WHISPER, "--host", "127.0.0.1", "--port", whisper_port,
            "--request-path", prefix, "--vad", "-vm", directory / VAD, "-vspd", 120,
            "-t", 4, "-bs", 5], server.whisper + "/health", "Whisper")
        llama_port = free_port()
        server.llama = "http://127.0.0.1:" + str(llama_port)
        server.token = secrets.token_urlsafe(32)
        # Both builds target CUDA 12.4. The Whisper archive includes the CUDA runtime DLLs.
        os.environ["PATH"] = str(executable(directory, "whisper").parent) + os.pathsep + os.environ["PATH"]
        start(stack, executable(directory, "llama-cuda"), [
            "-m", directory / TRANSLATOR, "--host", "127.0.0.1", "--port", llama_port,
            "--api-key", server.token, "-ngl", args.gpu_layers, "-c", 3072, "-np", 1,
            "-t", 6, "-b", 128, "-ub", 64], server.llama + "/health", "Hy-MT2")
        server.inference = threading.BoundedSemaphore(1)
        address = "http://127.0.0.1:" + str(server.server_port) + "/"
        print("Ready. Open " + address + " to host. Keep this window open during the call.", flush=True)
        if not args.no_browser:
            webbrowser.open(address)
        server.serve_forever()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        print("Could not start VCS2:", exc, file=sys.stderr)
        sys.exit(1)

