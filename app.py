import io
import json
import math
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import phonenumbers
from phonenumbers import carrier, geocoder, timezone as pn_timezone
import segno
from flask import Flask, Response, jsonify, render_template, request
from flask_sock import Sock

app = Flask(__name__)
sock = Sock(app)

MAX_TRAIL_POINTS = 500
MIN_UPDATE_INTERVAL_SEC = 0.8
ALLOWED_TTL_MINUTES = {15, 60, 360, 1440}
DEFAULT_TTL_MINUTES = 60

# In-memory session store (cleared automatically on expiry or server restart)
sessions = {}
sessions_lock = threading.Lock()

# WebSocket subscriber sets keyed by session_id
host_sockets = {}
sender_sockets = {}
sockets_lock = threading.Lock()

# Nominatim reverse-geocode cache & soft rate limit (1 req/sec policy)
geocode_cache = {}
geocode_lock = threading.Lock()
last_geocode_time = 0.0

NUMBER_TYPE_LABELS = {
    phonenumbers.PhoneNumberType.FIXED_LINE: "Fixed Line (Landline)",
    phonenumbers.PhoneNumberType.MOBILE: "Mobile",
    phonenumbers.PhoneNumberType.FIXED_LINE_OR_MOBILE: "Fixed Line or Mobile",
    phonenumbers.PhoneNumberType.TOLL_FREE: "Toll Free",
    phonenumbers.PhoneNumberType.PREMIUM_RATE: "Premium Rate",
    phonenumbers.PhoneNumberType.SHARED_COST: "Shared Cost",
    phonenumbers.PhoneNumberType.VOIP: "VoIP",
    phonenumbers.PhoneNumberType.PERSONAL_NUMBER: "Personal Number",
    phonenumbers.PhoneNumberType.PAGER: "Pager",
    phonenumbers.PhoneNumberType.UAN: "Universal Access Number",
    phonenumbers.PhoneNumberType.VOICEMAIL: "Voicemail",
    phonenumbers.PhoneNumberType.UNKNOWN: "Unknown",
}

POPULAR_COUNTRIES = [
    {"code": "IN", "name": "India", "dial": "+91"},
    {"code": "US", "name": "United States", "dial": "+1"},
    {"code": "GB", "name": "United Kingdom", "dial": "+44"},
    {"code": "AE", "name": "UAE", "dial": "+971"},
    {"code": "SA", "name": "Saudi Arabia", "dial": "+966"},
    {"code": "SG", "name": "Singapore", "dial": "+65"},
    {"code": "AU", "name": "Australia", "dial": "+61"},
    {"code": "CA", "name": "Canada", "dial": "+1"},
    {"code": "NP", "name": "Nepal", "dial": "+977"},
    {"code": "BD", "name": "Bangladesh", "dial": "+880"},
    {"code": "PK", "name": "Pakistan", "dial": "+92"},
    {"code": "DE", "name": "Germany", "dial": "+49"},
]


def get_public_base_url():
    configured = os.environ.get("PUBLIC_URL", "").strip().rstrip("/")
    if configured:
        return configured
    forwarded_proto = request.headers.get("X-Forwarded-Proto", "").split(",")[0].strip()
    forwarded_host = request.headers.get("X-Forwarded-Host", "").split(",")[0].strip()
    if forwarded_proto and forwarded_host:
        return f"{forwarded_proto}://{forwarded_host}"
    return request.host_url.rstrip("/")


def utc_now_iso():
    return datetime.now(timezone.utc).isoformat()


def is_expired(session, now_ts=None):
    if now_ts is None:
        now_ts = time.time()
    return now_ts >= session["expires_ts"]


def find_session_by_share_token(share_token):
    with sessions_lock:
        for session in sessions.values():
            if secrets.compare_digest(session["share_token"], share_token):
                return session
    return None


def find_session_by_id_and_host(session_id, host_token):
    if not session_id or not host_token:
        return None
    with sessions_lock:
        session = sessions.get(session_id)
        if session and secrets.compare_digest(session["host_token"], host_token):
            return session
    return None


def serialize_session_for_host(session):
    now_ts = time.time()
    with sockets_lock:
        sender_connected = len(sender_sockets.get(session["id"], set())) > 0
    return {
        "id": session["id"],
        "label": session["label"],
        "phone": session["phone"],
        "shareToken": session["share_token"],
        "shareUrl": f"/share/{session['share_token']}",
        "status": "expired" if is_expired(session, now_ts) else session["status"],
        "createdAt": session["created_at"],
        "expiresAt": session["expires_at"],
        "expiresTs": session["expires_ts"],
        "lastLocation": session["last_location"],
        "trail": session["trail"],
        "updateCount": session["update_count"],
        "senderConnected": sender_connected,
        "lastError": session["last_error"],
    }


def serialize_session_for_sender(session):
    now_ts = time.time()
    return {
        "id": session["id"],
        "label": session["label"],
        "status": "expired" if is_expired(session, now_ts) else session["status"],
        "createdAt": session["created_at"],
        "expiresAt": session["expires_at"],
        "expiresTs": session["expires_ts"],
        "updateCount": session["update_count"],
    }


def broadcast_to_hosts(session_id, payload):
    message = json.dumps(payload)
    with sockets_lock:
        targets = list(host_sockets.get(session_id, set()))
    dead = []
    for ws in targets:
        try:
            ws.send(message)
        except Exception:
            dead.append(ws)
    if dead:
        with sockets_lock:
            bucket = host_sockets.get(session_id)
            if bucket:
                for ws in dead:
                    bucket.discard(ws)


def broadcast_to_senders(session_id, payload):
    message = json.dumps(payload)
    with sockets_lock:
        targets = list(sender_sockets.get(session_id, set()))
    dead = []
    for ws in targets:
        try:
            ws.send(message)
        except Exception:
            dead.append(ws)
    if dead:
        with sockets_lock:
            bucket = sender_sockets.get(session_id)
            if bucket:
                for ws in dead:
                    bucket.discard(ws)


def validate_location_payload(data):
    """Validate real GPS coordinates from browser Geolocation API."""
    try:
        lat = float(data.get("lat"))
        lng = float(data.get("lng"))
    except (TypeError, ValueError):
        return None, "Invalid latitude or longitude"

    if not (math.isfinite(lat) and math.isfinite(lng)):
        return None, "Coordinates must be finite numbers"
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lng <= 180.0):
        return None, "Coordinates out of valid range"

    def optional_float(key, min_val=None, max_val=None):
        val = data.get(key)
        if val is None or val == "":
            return None
        try:
            num = float(val)
        except (TypeError, ValueError):
            return None
        if not math.isfinite(num):
            return None
        if min_val is not None and num < min_val:
            return None
        if max_val is not None and num > max_val:
            return None
        return round(num, 2)

    accuracy = optional_float("accuracy", min_val=0.0)
    speed = optional_float("speed", min_val=0.0)
    heading = optional_float("heading", min_val=0.0, max_val=360.0)
    altitude = optional_float("altitude")

    loc = {
        "lat": round(lat, 7),
        "lng": round(lng, 7),
        "accuracy": accuracy,
        "speed": speed,
        "heading": heading,
        "altitude": altitude,
        "timestamp": utc_now_iso(),
        "receivedTs": time.time(),
    }
    return loc, None


def record_location_update(session, loc):
    session_id = session["id"]
    with sessions_lock:
        if is_expired(session):
            session["status"] = "expired"
            return False, "Session expired"
        if session["status"] == "ended":
            return False, "Session ended by host"

        now_ts = time.time()
        last_ts = session.get("last_update_ts", 0.0)
        if now_ts - last_ts < MIN_UPDATE_INTERVAL_SEC and session["last_location"] is not None:
            return False, "rate_limited"

        session["last_location"] = loc
        session["last_update_ts"] = now_ts
        session["status"] = "sharing"
        session["last_error"] = None
        session["update_count"] += 1

        point = {
            "lat": loc["lat"],
            "lng": loc["lng"],
            "accuracy": loc["accuracy"],
            "timestamp": loc["timestamp"],
        }
        trail = session["trail"]
        if not trail or (trail[-1]["lat"] != point["lat"] or trail[-1]["lng"] != point["lng"]):
            trail.append(point)
            if len(trail) > MAX_TRAIL_POINTS:
                del trail[0 : len(trail) - MAX_TRAIL_POINTS]

        update_count = session["update_count"]

    broadcast_to_hosts(
        session_id,
        {
            "type": "location",
            "location": loc,
            "status": "sharing",
            "updateCount": update_count,
        },
    )
    return True, None


def cleanup_expired_sessions():
    while True:
        time.sleep(60)
        now_ts = time.time()
        removed = []
        with sessions_lock:
            for sid, session in list(sessions.items()):
                # Remove sessions 10 minutes past expiry to let UI display expired notice cleanly
                if now_ts >= session["expires_ts"] + 600:
                    removed.append(sid)
                    del sessions[sid]
        if removed:
            with sockets_lock:
                for sid in removed:
                    host_sockets.pop(sid, None)
                    sender_sockets.pop(sid, None)


cleanup_thread = threading.Thread(target=cleanup_expired_sessions, daemon=True)
cleanup_thread.start()


@app.route("/")
def index():
    return render_template("index.html", countries=POPULAR_COUNTRIES)


@app.route("/share/<share_token>")
def share_page(share_token):
    session = find_session_by_share_token(share_token)
    if not session:
        return render_template(
            "share.html",
            share_token=share_token,
            session_info=None,
            error_message="This tracking link was not found or has expired.",
        ), 404
    info = serialize_session_for_sender(session)
    return render_template(
        "share.html",
        share_token=share_token,
        session_info=info,
        error_message=None,
    )


@app.route("/api/health")
def health():
    with sessions_lock:
        active_count = len(sessions)
    return jsonify({"ok": True, "activeSessions": active_count, "time": utc_now_iso()})


@app.route("/api/phone-lookup", methods=["POST"])
def phone_lookup():
    data = request.get_json(silent=True) or {}
    raw_number = str(data.get("phone", "")).strip()
    default_region = str(data.get("region", "IN")).strip().upper() or "IN"

    if not raw_number:
        return jsonify({"ok": False, "error": "Please enter a phone number."}), 400

    try:
        parsed = phonenumbers.parse(raw_number, default_region)
    except phonenumbers.NumberParseException as exc:
        return jsonify({"ok": False, "error": f"Could not parse number: {exc}"}), 400

    is_possible = phonenumbers.is_possible_number(parsed)
    is_valid = phonenumbers.is_valid_number(parsed)
    region_code = phonenumbers.region_code_for_number(parsed) or default_region
    number_type = phonenumbers.number_type(parsed)
    type_label = NUMBER_TYPE_LABELS.get(number_type, "Unknown")

    geo_desc = geocoder.description_for_number(parsed, "en") or ""
    carrier_name = carrier.name_for_number(parsed, "en") or ""
    timezones = list(pn_timezone.time_zones_for_number(parsed) or [])

    country_name = ""
    try:
        country_name = geocoder.country_name_for_number(parsed, "en") or ""
    except Exception:
        country_name = ""

    result = {
        "ok": True,
        "input": raw_number,
        "isValid": is_valid,
        "isPossible": is_possible,
        "regionCode": region_code,
        "countryCode": f"+{parsed.country_code}",
        "countryName": country_name or geo_desc or region_code,
        "locationRegion": geo_desc or "Not available in offline registry",
        "carrier": carrier_name or "Not available (or fixed-line / unlisted)",
        "numberType": type_label,
        "timezones": timezones,
        "formats": {
            "e164": phonenumbers.format_number(parsed, phonenumbers.PhoneNumberFormat.E164),
            "international": phonenumbers.format_number(parsed, phonenumbers.PhoneNumberFormat.INTERNATIONAL),
            "national": phonenumbers.format_number(parsed, phonenumbers.PhoneNumberFormat.NATIONAL),
            "rfc3966": phonenumbers.format_number(parsed, phonenumbers.PhoneNumberFormat.RFC3966),
        },
        "disclaimer": (
            "Static registry metadata from Google libphonenumber only — this is NOT live GPS location. "
            "Due to Mobile Number Portability (MNP), current operator may differ from the original carrier. "
            "To get a real pin-drop location, send a consent-based live share link."
        ),
    }
    return jsonify(result)


@app.route("/api/sessions", methods=["POST"])
def create_session():
    data = request.get_json(silent=True) or {}
    label = str(data.get("label", "")).strip()[:60] or "Shared Contact"
    phone = str(data.get("phone", "")).strip()[:30]
    try:
        ttl_minutes = int(data.get("ttlMinutes", DEFAULT_TTL_MINUTES))
    except (TypeError, ValueError):
        ttl_minutes = DEFAULT_TTL_MINUTES
    if ttl_minutes not in ALLOWED_TTL_MINUTES:
        ttl_minutes = DEFAULT_TTL_MINUTES

    session_id = secrets.token_hex(4)
    share_token = secrets.token_urlsafe(12)
    host_token = secrets.token_urlsafe(18)
    now_ts = time.time()
    expires_ts = now_ts + ttl_minutes * 60

    session = {
        "id": session_id,
        "label": label,
        "phone": phone,
        "share_token": share_token,
        "host_token": host_token,
        "status": "waiting",
        "created_at": datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat(),
        "expires_at": datetime.fromtimestamp(expires_ts, tz=timezone.utc).isoformat(),
        "expires_ts": expires_ts,
        "last_location": None,
        "last_update_ts": 0.0,
        "trail": [],
        "update_count": 0,
        "last_error": None,
    }

    with sessions_lock:
        sessions[session_id] = session

    base_url = get_public_base_url()
    payload = serialize_session_for_host(session)
    payload["hostToken"] = host_token
    payload["fullShareUrl"] = f"{base_url}/share/{share_token}"
    return jsonify({"ok": True, "session": payload}), 201


@app.route("/api/sessions/<session_id>", methods=["GET"])
def get_session(session_id):
    host_token = request.args.get("hostToken", "")
    session = find_session_by_id_and_host(session_id, host_token)
    if not session:
        return jsonify({"ok": False, "error": "Session not found or unauthorized"}), 404
    return jsonify({"ok": True, "session": serialize_session_for_host(session)})


@app.route("/api/sessions/<session_id>", methods=["DELETE"])
def end_session(session_id):
    host_token = request.args.get("hostToken", "")
    session = find_session_by_id_and_host(session_id, host_token)
    if not session:
        return jsonify({"ok": False, "error": "Session not found or unauthorized"}), 404

    with sessions_lock:
        session["status"] = "ended"

    broadcast_to_hosts(session_id, {"type": "status", "status": "ended"})
    broadcast_to_senders(session_id, {"type": "ended", "message": "Host ended this sharing session."})
    return jsonify({"ok": True, "status": "ended"})


@app.route("/api/share/<share_token>/qr.svg")
def share_qr_svg(share_token):
    session = find_session_by_share_token(share_token)
    if not session:
        return "Not found", 404
    base_url = get_public_base_url()
    url = f"{base_url}/share/{share_token}"
    qr = segno.make(url, error="m")
    buf = io.BytesIO()
    qr.save(buf, kind="svg", scale=6, border=2, dark="#0f172a", light="#ffffff")
    return Response(buf.getvalue(), mimetype="image/svg+xml")


@app.route("/api/share/<share_token>/location", methods=["POST"])
def post_location_http(share_token):
    """HTTP fallback if WebSocket connection is unavailable."""
    session = find_session_by_share_token(share_token)
    if not session:
        return jsonify({"ok": False, "error": "Session not found"}), 404

    data = request.get_json(silent=True) or {}
    loc, err = validate_location_payload(data)
    if err:
        return jsonify({"ok": False, "error": err}), 400

    ok, err_code = record_location_update(session, loc)
    if not ok:
        if err_code == "rate_limited":
            return jsonify({"ok": True, "throttled": True})
        return jsonify({"ok": False, "error": err_code}), 409
    return jsonify({"ok": True, "location": loc, "updateCount": session["update_count"]})


@app.route("/api/share/<share_token>/stop", methods=["POST"])
def stop_sharing_http(share_token):
    session = find_session_by_share_token(share_token)
    if not session:
        return jsonify({"ok": False, "error": "Session not found"}), 404
    with sessions_lock:
        if session["status"] not in ("expired", "ended"):
            session["status"] = "stopped"
    broadcast_to_hosts(session["id"], {"type": "status", "status": "stopped"})
    return jsonify({"ok": True, "status": "stopped"})


@app.route("/api/reverse-geocode")
def reverse_geocode():
    """Reverse geocode exact coordinates via free OpenStreetMap Nominatim."""
    global last_geocode_time
    try:
        lat = float(request.args.get("lat", ""))
        lng = float(request.args.get("lng", ""))
    except ValueError:
        return jsonify({"ok": False, "error": "Invalid lat/lng"}), 400
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        return jsonify({"ok": False, "error": "Coordinates out of range"}), 400

    # Round to ~11m grid for respectful caching
    cache_key = f"{lat:.4f},{lng:.4f}"
    with geocode_lock:
        cached = geocode_cache.get(cache_key)
        if cached:
            return jsonify({"ok": True, "address": cached, "cached": True})

        now_ts = time.time()
        wait_needed = 1.05 - (now_ts - last_geocode_time)
        if wait_needed > 0:
            time.sleep(wait_needed)
        last_geocode_time = time.time()

    params = urllib.parse.urlencode(
        {"format": "jsonv2", "lat": f"{lat:.6f}", "lon": f"{lng:.6f}", "zoom": "18", "addressdetails": "1"}
    )
    url = f"https://nominatim.openstreetmap.org/reverse?{params}"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "PinDropConsentTracker/1.0 (open-source local demo)",
            "Accept-Language": "en",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        display_name = payload.get("display_name")
        if not display_name:
            return jsonify({"ok": False, "error": "No street address found for these coordinates."}), 404
        with geocode_lock:
            if len(geocode_cache) > 500:
                geocode_cache.clear()
            geocode_cache[cache_key] = display_name
        return jsonify({"ok": True, "address": display_name, "cached": False})
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        return jsonify({"ok": False, "error": f"Address lookup unavailable right now: {exc}"}), 502


@sock.route("/ws/host/<session_id>")
def ws_host(ws, session_id):
    host_token = request.args.get("hostToken", "")
    session = find_session_by_id_and_host(session_id, host_token)
    if not session:
        ws.send(json.dumps({"type": "error", "error": "Unauthorized or session not found"}))
        return

    with sockets_lock:
        host_sockets.setdefault(session_id, set()).add(ws)

    try:
        ws.send(json.dumps({"type": "snapshot", "session": serialize_session_for_host(session)}))
        while True:
            raw = ws.receive()
            if raw is None:
                break
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if msg.get("type") == "ping":
                ws.send(json.dumps({"type": "pong"}))
    except Exception:
        pass
    finally:
        with sockets_lock:
            bucket = host_sockets.get(session_id)
            if bucket:
                bucket.discard(ws)


@sock.route("/ws/share/<share_token>")
def ws_share(ws, share_token):
    session = find_session_by_share_token(share_token)
    if not session:
        ws.send(json.dumps({"type": "error", "error": "Session not found"}))
        return

    session_id = session["id"]
    with sockets_lock:
        sender_sockets.setdefault(session_id, set()).add(ws)

    broadcast_to_hosts(session_id, {"type": "sender_presence", "connected": True})

    try:
        ws.send(json.dumps({"type": "init", "session": serialize_session_for_sender(session)}))
        while True:
            raw = ws.receive()
            if raw is None:
                break
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue

            msg_type = msg.get("type")
            if msg_type == "ping":
                ws.send(json.dumps({"type": "pong"}))
            elif msg_type == "location":
                loc, err = validate_location_payload(msg)
                if err:
                    ws.send(json.dumps({"type": "error", "error": err}))
                    continue
                ok, err_code = record_location_update(session, loc)
                if ok:
                    ws.send(json.dumps({"type": "ack", "updateCount": session["update_count"]}))
                elif err_code != "rate_limited":
                    ws.send(json.dumps({"type": "ended", "message": err_code}))
            elif msg_type == "stop":
                with sessions_lock:
                    if session["status"] not in ("expired", "ended"):
                        session["status"] = "stopped"
                broadcast_to_hosts(session_id, {"type": "status", "status": "stopped"})
            elif msg_type == "error_report":
                reason = str(msg.get("message", ""))[:180]
                with sessions_lock:
                    session["last_error"] = reason
                    if session["status"] not in ("expired", "ended"):
                        session["status"] = "permission_error"
                broadcast_to_hosts(
                    session_id,
                    {"type": "status", "status": session["status"], "lastError": reason},
                )
    except Exception:
        pass
    finally:
        with sockets_lock:
            bucket = sender_sockets.get(session_id)
            if bucket:
                bucket.discard(ws)
            still_connected = bool(bucket)
        broadcast_to_hosts(session_id, {"type": "sender_presence", "connected": still_connected})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    host = os.environ.get("HOST", "0.0.0.0")
    print(f"PinDrop running at http://localhost:{port}")
    app.run(host=host, port=port, debug=False, threaded=True)
