(() => {
  const cfg = window.PINDROP_SHARE;
  if (!cfg) return;

  const { token, initial } = cfg;

  const statusDot = document.getElementById("senderStatusDot");
  const statusText = document.getElementById("senderStatusText");
  const expiryEl = document.getElementById("senderExpiry");
  const alertEl = document.getElementById("senderAlert");
  const gpsGuideBox = document.getElementById("gpsGuideBox");
  const retryGpsBtn = document.getElementById("retryGpsBtn");
  const startBtn = document.getElementById("startShareBtn");
  const stopBtn = document.getElementById("stopShareBtn");
  const metricsEl = document.getElementById("senderMetrics");
  const myCoordsEl = document.getElementById("myCoords");
  const myAccuracyEl = document.getElementById("myAccuracy");
  const myUpdatesEl = document.getElementById("myUpdates");
  const mapWrap = document.getElementById("senderMapWrap");

  let watchId = null;
  let ws = null;
  let pingTimer = null;
  let isSharing = false;
  let triedLowAccuracyFallback = false;
  let updateCount = initial.updateCount || 0;
  let senderMap = null;
  let senderMarker = null;
  let senderCircle = null;

  expiryEl.textContent = new Date(initial.expiresAt).toLocaleString();

  function setStatus(kind, label) {
    statusDot.className = `dot dot-${kind}`;
    statusText.className = `status-pill status-${kind}`;
    statusText.textContent = label;
  }

  function showAlert(msg, level = "warn") {
    alertEl.className = `inline-alert alert-${level}`;
    alertEl.textContent = msg;
    alertEl.classList.remove("hidden");
  }

  function hideAlert() {
    alertEl.classList.add("hidden");
  }

  function showGpsGuide() {
    if (gpsGuideBox) gpsGuideBox.classList.remove("hidden");
  }

  function hideGpsGuide() {
    if (gpsGuideBox) gpsGuideBox.classList.add("hidden");
  }

  function initSenderMap(lat, lng, accuracy) {
    mapWrap.classList.remove("hidden");
    if (!senderMap) {
      senderMap = L.map("senderMap").setView([lat, lng], 16);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap",
      }).addTo(senderMap);
      senderMarker = L.marker([lat, lng]).addTo(senderMap);
      senderCircle = L.circle([lat, lng], {
        radius: accuracy || 20,
        color: "#2563eb",
        fillColor: "#3b82f6",
        fillOpacity: 0.16,
        weight: 1.5,
      }).addTo(senderMap);
      setTimeout(() => senderMap.invalidateSize(), 60);
    } else {
      senderMarker.setLatLng([lat, lng]);
      if (typeof accuracy === "number") {
        senderCircle.setLatLng([lat, lng]);
        senderCircle.setRadius(accuracy);
      }
      senderMap.setView([lat, lng]);
    }
  }

  function connectSocket() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${window.location.host}/ws/share/${encodeURIComponent(token)}`);

    ws.addEventListener("open", () => {
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 25000);
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "ack") {
        updateCount = msg.updateCount;
        myUpdatesEl.textContent = String(updateCount);
      } else if (msg.type === "ended") {
        stopWatching(false);
        setStatus("ended", "Session ended");
        showAlert(msg.message || "The host ended this sharing session.", "info");
        startBtn.disabled = true;
      }
    });

    ws.addEventListener("close", () => {
      clearInterval(pingTimer);
    });
  }

  async function sendLocation(pos) {
    const payload = {
      type: "location",
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracy: pos.coords.accuracy,
      speed: pos.coords.speed,
      heading: pos.coords.heading,
      altitude: pos.coords.altitude,
    };

    metricsEl.classList.remove("hidden");
    myCoordsEl.textContent = `${payload.lat.toFixed(6)}, ${payload.lng.toFixed(6)}`;
    myAccuracyEl.textContent =
      typeof payload.accuracy === "number" ? `±${Math.round(payload.accuracy)} m` : "Unknown";
    initSenderMap(payload.lat, payload.lng, payload.accuracy);

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return;
    }

    // HTTP fallback if WebSocket drops temporarily
    try {
      const resp = await fetch(`/api/share/${encodeURIComponent(token)}/location`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (data.ok && typeof data.updateCount === "number") {
        updateCount = data.updateCount;
        myUpdatesEl.textContent = String(updateCount);
      } else if (resp.status === 409) {
        stopWatching(false);
        setStatus("ended", "Session ended");
        showAlert(data.error || "Session closed.", "info");
      }
    } catch {
      showAlert("Connection interrupted — trying again automatically on next GPS fix.", "warn");
    }
  }

  function reportError(message) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "error_report", message }));
    }
  }

  function beginWatch(highAccuracy) {
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }

    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (!isSharing) return;
        hideAlert();
        hideGpsGuide();
        triedLowAccuracyFallback = false;
        setStatus("sharing", "Sharing live GPS");
        sendLocation(pos);
      },
      (err) => {
        if (!isSharing) return;

        // If high-accuracy GPS fails indoors, retry once with standard accuracy
        if (
          highAccuracy &&
          !triedLowAccuracyFallback &&
          (err.code === err.POSITION_UNAVAILABLE || err.code === err.TIMEOUT)
        ) {
          triedLowAccuracyFallback = true;
          setStatus("waiting", "Trying standard location...");
          beginWatch(false);
          return;
        }

        let message = "Unable to retrieve GPS location.";
        if (err.code === err.PERMISSION_DENIED) {
          message = "Location permission denied. Browser site settings mein Location ko Allow karein aur dobara try karein.";
          hideGpsGuide();
        } else if (err.code === err.POSITION_UNAVAILABLE) {
          message = "Phone ka Location / GPS band hai ya signal nahi mil raha. Neeche diye gaye steps se Location ON karke Dobara Try karein.";
          showGpsGuide();
        } else if (err.code === err.TIMEOUT) {
          message = "GPS lock timeout ho gaya. Phone ka Location ON check karein aur Dobara Try karein.";
          showGpsGuide();
        }
        setStatus("permission_error", err.code === err.POSITION_UNAVAILABLE ? "Turn On GPS" : "GPS Error");
        showAlert(message, "error");
        reportError(message);
        if (err.code === err.PERMISSION_DENIED) {
          stopWatching(false);
        }
      },
      {
        enableHighAccuracy: highAccuracy,
        maximumAge: highAccuracy ? 0 : 10000,
        timeout: 15000,
      }
    );
  }

  function startSharing() {
    hideAlert();
    hideGpsGuide();
    triedLowAccuracyFallback = false;

    if (!window.isSecureContext && window.location.hostname !== "localhost" && window.location.hostname !== "127.0.0.1") {
      setStatus("permission_error", "HTTPS Required");
      showAlert(
        "Browser security ki wajah se live GPS sirf https:// link (ya localhost) par chalta hai. Host se HTTPS link maangein.",
        "error"
      );
      reportError("Insecure HTTP context blocked browser geolocation.");
      return;
    }

    if (!("geolocation" in navigator)) {
      setStatus("permission_error", "Not Supported");
      showAlert("Aapka browser Geolocation support nahi karta.", "error");
      reportError("Browser does not support Geolocation API.");
      return;
    }

    connectSocket();
    isSharing = true;
    startBtn.classList.add("hidden");
    stopBtn.classList.remove("hidden");
    setStatus("waiting", "Getting GPS signal...");
    beginWatch(true);
  }

  function stopWatching(notifyServer = true) {
    isSharing = false;
    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    startBtn.classList.remove("hidden");
    stopBtn.classList.add("hidden");
    hideGpsGuide();

    if (notifyServer) {
      setStatus("stopped", "Sharing stopped");
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "stop" }));
      } else {
        fetch(`/api/share/${encodeURIComponent(token)}/stop`, { method: "POST" }).catch(() => {});
      }
    }
  }

  startBtn.addEventListener("click", startSharing);
  stopBtn.addEventListener("click", () => stopWatching(true));
  if (retryGpsBtn) {
    retryGpsBtn.addEventListener("click", startSharing);
  }

  if (initial.status === "expired" || initial.status === "ended") {
    setStatus(initial.status, initial.status === "expired" ? "Link expired" : "Session ended");
    showAlert("Ye link band ya expire ho chuka hai. Naya link maangein.", "info");
    startBtn.disabled = true;
  } else {
    connectSocket();
  }
})();
