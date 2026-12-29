import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser

TRYCF_PATTERN = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")


def find_cloudflared():
    in_path = shutil.which("cloudflared")
    if in_path:
        return in_path
    candidates = [
        r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
        r"C:\Program Files\cloudflared\cloudflared.exe",
    ]
    for path in candidates:
        if os.path.isfile(path):
            return path
    return None


def is_server_up():
    try:
        with urllib.request.urlopen("http://127.0.0.1:5000/api/health", timeout=1) as resp:
            return resp.status == 200
    except Exception:
        return False


def copy_to_clipboard(text):
    try:
        subprocess.run(["clip"], input=text.encode("utf-8"), check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def wait_until_public_url_ready(public_url, timeout_sec=90):
    host = urllib.parse.urlparse(public_url).hostname
    start_ts = time.time()
    deadline = start_ts + timeout_sec
    dns_ok = False
    last_flush = start_ts
    last_log = start_ts
    while time.time() < deadline:
        elapsed = int(time.time() - start_ts)
        if not dns_ok:
            try:
                socket.getaddrinfo(host, 443)
                dns_ok = True
                print(f"  [OK] DNS resolved in {elapsed}s! Verifying HTTPS...")
            except socket.gaierror:
                if time.time() - last_flush >= 10:
                    last_flush = time.time()
                    subprocess.run(
                        ["ipconfig", "/flushdns"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        check=False,
                    )
                if time.time() - last_log >= 8:
                    last_log = time.time()
                    print(f"  [WAIT] Waiting for Jio/ISP DNS... ({elapsed}s)")
                time.sleep(2)
                continue
        try:
            with urllib.request.urlopen(f"{public_url}/api/health", timeout=5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(2)
    return False


def announce_and_open(public_url):
    print("  [WAIT] Waiting for Cloudflare connection & DNS (usually 15-60s on JioFiber)...")
    ready = wait_until_public_url_ready(public_url, timeout_sec=90)
    copy_to_clipboard(public_url)
    print("\n" + "=" * 62)
    print("  READY! Your public HTTPS PinDrop link is:")
    print(f"  {public_url}")
    print("=" * 62)
    if ready:
        print("  [OK] Verified live over HTTPS! Opening browser now...")
        webbrowser.open(public_url)
    else:
        print("  [NOTE] Your Wi-Fi DNS is taking longer than 90s for this link.")
        print("  Try opening the copied link in Chrome with 'Use secure DNS'")
        print("  (Google 8.8.8.8) OR open it directly on mobile data.")
    print("  Link has been copied to clipboard.")
    print("  Keep this black window OPEN while using PinDrop on phone.")
    print("  Press Ctrl+C to stop.")
    print("=" * 62 + "\n")


def main():
    base_dir = os.path.dirname(os.path.abspath(__file__))
    python_exe = os.path.join(base_dir, ".venv", "Scripts", "python.exe")
    if not os.path.isfile(python_exe):
        python_exe = sys.executable

    cf_exe = find_cloudflared()
    if not cf_exe:
        print("ERROR: cloudflared.exe not found.")
        print("Install with: winget install --id Cloudflare.cloudflared -e")
        return 1

    server_proc = None
    tunnel_proc = None

    try:
        if is_server_up():
            print("[OK] PinDrop server is already running on port 5000.")
        else:
            print("[1/2] Starting PinDrop server...")
            server_proc = subprocess.Popen(
                [python_exe, os.path.join(base_dir, "app.py")],
                cwd=base_dir,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.STDOUT,
            )
            for _ in range(30):
                if is_server_up():
                    break
                time.sleep(0.3)
            if not is_server_up():
                print("ERROR: PinDrop server did not start on port 5000.")
                return 1
            print("[OK] PinDrop server is ready.")

        print("[2/2] Starting free Cloudflare HTTPS tunnel (no login needed)...")
        tunnel_proc = subprocess.Popen(
            [cf_exe, "tunnel", "--protocol", "http2", "--url", "http://127.0.0.1:5000"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )

        public_url = None
        announced = False
        for line in tunnel_proc.stdout:
            line = line.rstrip()
            if not public_url:
                match = TRYCF_PATTERN.search(line)
                if match:
                    public_url = match.group(0)
                    print(f"  [OK] Tunnel URL created: {public_url}")
            elif not announced and "Registered tunnel connection" in line:
                announced = True
                print(line)
                threading.Thread(target=announce_and_open, args=(public_url,), daemon=True).start()
            elif "ERR" in line or "Registered tunnel connection" in line:
                print(line)

        if not public_url:
            print("\nCould not detect a trycloudflare.com URL. Check your internet connection.")
            return 1
        return 0
    except KeyboardInterrupt:
        print("\nStopping PinDrop & Cloudflare tunnel...")
        return 0
    finally:
        for proc in (tunnel_proc, server_proc):
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=3)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass


if __name__ == "__main__":
    raise SystemExit(main())
