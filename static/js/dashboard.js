(() => {
  const STORAGE_KEY = "pindrop_host_sessions_v1";

  const STATUS_TEXT = {
    waiting: "Waiting for permission",
    sharing: "Live GPS active",
    stopped: "Stopped by sender",
    ended: "Ended by you",
    expired: "Expired",
    permission_error: "Permission / GPS error",
  };

  let savedSessions = loadSavedSessions();
  let activeSessionId = null;
  let activeSessionData = null;
  let activeWs = null;
  let pingTimer = null;
  let pollTimer = null;
  let relativeTimeTimer = null;
  let lastCoords = null;
  let lastLookupResult = null;
  let trailCoords = [];
  let hasCenteredOnFix = false;

  // Map setup (Leaflet + free OpenStreetMap)
  const map = L.map("liveMap", { zoomControl: true }).setView([20.5937, 78.9629], 5);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);

  const liveIcon = L.divIcon({
    className: "live-pin-wrapper",
    html: '<div class="live-pin"></div>',
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });

  let marker = null;
  let accuracyCircle = null;
  let trailLine = L.polyline([], {
    color: "#2563eb",
    weight: 3.5,
    opacity: 0.78,
  }).addTo(map);

  // DOM Elements
  const tabBtns = document.querySelectorAll(".tab-btn");
  const panels = {
    tracker: document.getElementById("panel-tracker"),
    lookup: document.getElementById("panel-lookup"),
  };

  const createSessionForm = document.getElementById("createSessionForm");
  const sessionLabelInput = document.getElementById("sessionLabel");
  const sessionPhoneInput = document.getElementById("sessionPhone");
  const sessionTtlSelect = document.getElementById("sessionTtl");
  const createSessionBtn = document.getElementById("createSessionBtn");
  const sessionListEl = document.getElementById("sessionList");
  const clearHistoryBtn = document.getElementById("clearHistoryBtn");

  const shareBanner = document.getElementById("shareBanner");
  const activeStatusDot = document.getElementById("activeStatusDot");
  const activeSessionName = document.getElementById("activeSessionName");
  const activeStatusLabel = document.getElementById("activeStatusLabel");
  const presenceBadge = document.getElementById("presenceBadge");
  const activeExpiryMeta = document.getElementById("activeExpiryMeta");
  const endSessionBtn = document.getElementById("endSessionBtn");
  const shareUrlInput = document.getElementById("shareUrlInput");
  const copyLinkBtn = document.getElementById("copyLinkBtn");
  const whatsappShareBtn = document.getElementById("whatsappShareBtn");
  const toggleQrBtn = document.getElementById("toggleQrBtn");
  const openShareTestBtn = document.getElementById("openShareTestBtn");
  const qrBox = document.getElementById("qrBox");
  const qrImage = document.getElementById("qrImage");
  const localhostWarning = document.getElementById("localhostWarning");
  const senderErrorBanner = document.getElementById("senderErrorBanner");

  const autoCenterToggle = document.getElementById("autoCenterToggle");
  const fitTrailBtn = document.getElementById("fitTrailBtn");
  const openGmapsBtn = document.getElementById("openGmapsBtn");
  const mapOverlay = document.getElementById("mapOverlay");
  const overlayTitle = document.getElementById("overlayTitle");
  const overlayDesc = document.getElementById("overlayDesc");

  const statCoords = document.getElementById("statCoords");
  const copyCoordsBtn = document.getElementById("copyCoordsBtn");
  const statAccuracy = document.getElementById("statAccuracy");
  const statSpeed = document.getElementById("statSpeed");
  const statLastUpdate = document.getElementById("statLastUpdate");
  const addressValue = document.getElementById("addressValue");
  const fetchAddressBtn = document.getElementById("fetchAddressBtn");

  const lookupForm = document.getElementById("lookupForm");
  const lookupRegion = document.getElementById("lookupRegion");
  const lookupPhone = document.getElementById("lookupPhone");
  const lookupSubmitBtn = document.getElementById("lookupSubmitBtn");
  const lookupError = document.getElementById("lookupError");
  const lookupResultCard = document.getElementById("lookupResultCard");
  const requestLiveFromLookupBtn = document.getElementById("requestLiveFromLookupBtn");

  const toastEl = document.getElementById("toast");
  let toastTimeout = null;

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => toastEl.classList.add("hidden"), 2400);
  }

  function loadSavedSessions() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = JSON.parse(raw || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function persistSessions() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(savedSessions.slice(0, 20)));
    } catch {
      // Ignore storage quota issues
    }
  }

  function switchTab(tabName) {
    tabBtns.forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-selected", String(isActive));
    });
    Object.entries(panels).forEach(([key, panel]) => {
      panel.classList.toggle("active", key === tabName);
    });
    if (tabName === "tracker") {
      setTimeout(() => map.invalidateSize(), 60);
    }
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  function formatAgo(isoString) {
    if (!isoString) return "—";
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(isoString).getTime()) / 1000));
    if (diffSec < 3) return "Just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    return new Date(isoString).toLocaleTimeString();
  }

  function buildFullShareUrl(sharePath) {
    return `${window.location.origin}${sharePath}`;
  }

  function renderSessionList() {
    if (!savedSessions.length) {
      sessionListEl.innerHTML = '<p class="empty-muted">No sessions yet. Create a link above to start.</p>';
      return;
    }

    sessionListEl.innerHTML = "";
    savedSessions.forEach((s) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `session-item${s.id === activeSessionId ? " active" : ""}`;
      const status = s.status || "waiting";
      btn.innerHTML = `
        <div class="session-item-top">
          <span class="session-item-name"></span>
          <span class="status-pill status-${status}">${STATUS_TEXT[status] || status}</span>
        </div>
        <div class="session-item-meta"></div>
      `;
      btn.querySelector(".session-item-name").textContent = s.label || "Shared Contact";
      const expiryLabel = s.expiresAt ? new Date(s.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      btn.querySelector(".session-item-meta").textContent =
        `${s.phone ? s.phone + " • " : ""}Expires ${expiryLabel}`;
      btn.addEventListener("click", () => selectSession(s.id));
      sessionListEl.appendChild(btn);
    });
  }

  function updateStatusUI(status, lastError = null) {
    const safeStatus = STATUS_TEXT[status] ? status : "waiting";
    activeStatusDot.className = `dot dot-${safeStatus}`;
    activeStatusLabel.className = `status-pill status-${safeStatus}`;
    activeStatusLabel.textContent = STATUS_TEXT[safeStatus];
    endSessionBtn.disabled = safeStatus === "ended" || safeStatus === "expired";

    if (lastError) {
      senderErrorBanner.textContent = `Sender device message: ${lastError}`;
      senderErrorBanner.classList.remove("hidden");
    } else {
      senderErrorBanner.classList.add("hidden");
    }

    if (safeStatus === "permission_error" && !lastCoords) {
      overlayTitle.textContent = "Permission Denied or GPS Error";
      overlayDesc.textContent = lastError || "The sender did not allow location access.";
    } else if (safeStatus === "ended" && !lastCoords) {
      overlayTitle.textContent = "Session Ended";
      overlayDesc.textContent = "This link is closed. Create a new share link to request location again.";
    } else if (safeStatus === "expired" && !lastCoords) {
      overlayTitle.textContent = "Link Expired";
      overlayDesc.textContent = "Create a new live share link to continue.";
    } else if (!lastCoords) {
      overlayTitle.textContent = "Waiting for Live GPS Fix";
      overlayDesc.innerHTML =
        'Share link bhejo — jaise hi samne wala <strong>Allow Location</strong> click karega, unka asli GPS pin-drop yahan dikhega.';
    }

    const entry = savedSessions.find((x) => x.id === activeSessionId);
    if (entry) {
      entry.status = safeStatus;
      persistSessions();
      renderSessionList();
    }
  }

  function clearMapLayers() {
    if (marker) {
      map.removeLayer(marker);
      marker = null;
    }
    if (accuracyCircle) {
      map.removeLayer(accuracyCircle);
      accuracyCircle = null;
    }
    trailCoords = [];
    trailLine.setLatLngs([]);
    lastCoords = null;
    hasCenteredOnFix = false;
    mapOverlay.classList.remove("hidden");
    statCoords.textContent = "—";
    statAccuracy.textContent = "—";
    statSpeed.textContent = "—";
    statLastUpdate.textContent = "—";
    copyCoordsBtn.classList.add("hidden");
    fitTrailBtn.disabled = true;
    openGmapsBtn.disabled = true;
    fetchAddressBtn.disabled = true;
    addressValue.textContent = "Address will appear after a real GPS fix arrives.";
  }

  function applyLocation(loc, appendTrail = true) {
    if (!loc || typeof loc.lat !== "number" || typeof loc.lng !== "number") return;
    lastCoords = loc;
    const latLng = [loc.lat, loc.lng];

    mapOverlay.classList.add("hidden");

    if (!marker) {
      marker = L.marker(latLng, { icon: liveIcon }).addTo(map);
    } else {
      marker.setLatLng(latLng);
    }

    const popupLines = [
      `<strong>${escapeHtml(activeSessionData?.label || "Live Pin")}</strong>`,
      `${loc.lat.toFixed(6)}, ${loc.lng.toFixed(6)}`,
    ];
    if (typeof loc.accuracy === "number") {
      popupLines.push(`Accuracy: ±${Math.round(loc.accuracy)} m`);
    }
    marker.bindPopup(popupLines.join("<br/>"));

    if (typeof loc.accuracy === "number" && loc.accuracy > 0) {
      if (!accuracyCircle) {
        accuracyCircle = L.circle(latLng, {
          radius: loc.accuracy,
          color: "#2563eb",
          fillColor: "#3b82f6",
          fillOpacity: 0.14,
          weight: 1.5,
        }).addTo(map);
      } else {
        accuracyCircle.setLatLng(latLng);
        accuracyCircle.setRadius(loc.accuracy);
      }
    }

    if (appendTrail) {
      const prev = trailCoords[trailCoords.length - 1];
      if (!prev || prev[0] !== loc.lat || prev[1] !== loc.lng) {
        trailCoords.push(latLng);
        if (trailCoords.length > 500) trailCoords.shift();
        trailLine.setLatLngs(trailCoords);
      }
    }

    if (autoCenterToggle.checked || !hasCenteredOnFix) {
      const targetZoom = hasCenteredOnFix ? map.getZoom() : 16;
      map.setView(latLng, Math.max(targetZoom, 15));
      hasCenteredOnFix = true;
    }

    statCoords.textContent = `${loc.lat.toFixed(6)}, ${loc.lng.toFixed(6)}`;
    copyCoordsBtn.classList.remove("hidden");
    statAccuracy.textContent =
      typeof loc.accuracy === "number" ? `±${Math.round(loc.accuracy)} m` : "Unknown";
    statSpeed.textContent =
      typeof loc.speed === "number" ? `${(loc.speed * 3.6).toFixed(1)} km/h` : "Stationary / N/A";
    statLastUpdate.textContent = formatAgo(loc.timestamp);

    fitTrailBtn.disabled = trailCoords.length < 1;
    openGmapsBtn.disabled = false;
    fetchAddressBtn.disabled = false;
  }

  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
  }

  function closeSocket() {
    clearInterval(pingTimer);
    pingTimer = null;
    clearInterval(pollTimer);
    pollTimer = null;
    if (activeWs) {
      try {
        activeWs.close();
      } catch {
        // Ignore
      }
      activeWs = null;
    }
  }

  function startHttpFallbackPolling(sessionId, hostToken) {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (activeSessionId !== sessionId) return;
      try {
        const resp = await fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}?hostToken=${encodeURIComponent(hostToken)}`
        );
        const data = await resp.json();
        if (resp.ok && data.ok && data.session) {
          const s = data.session;
          if (s.lastLocation && (!lastCoords || s.lastLocation.timestamp !== lastCoords.timestamp)) {
            applyLocation(s.lastLocation, true);
          }
          if (s.status !== activeSessionData?.status) {
            activeSessionData.status = s.status;
            updateStatusUI(s.status, s.lastError || null);
          }
          presenceBadge.classList.toggle("hidden", !s.senderConnected);
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 4000);
  }

  function connectHostWebSocket(sessionId, hostToken) {
    closeSocket();
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/ws/host/${encodeURIComponent(sessionId)}?hostToken=${encodeURIComponent(hostToken)}`;
    const ws = new WebSocket(wsUrl);
    activeWs = ws;

    ws.addEventListener("open", () => {
      clearInterval(pollTimer);
      pollTimer = null;
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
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

      if (msg.type === "snapshot" && msg.session) {
        hydrateSession(msg.session);
      } else if (msg.type === "location" && msg.location) {
        activeSessionData.lastLocation = msg.location;
        activeSessionData.status = msg.status || "sharing";
        activeSessionData.updateCount = msg.updateCount;
        updateStatusUI("sharing");
        applyLocation(msg.location, true);
      } else if (msg.type === "status") {
        activeSessionData.status = msg.status;
        updateStatusUI(msg.status, msg.lastError || null);
      } else if (msg.type === "sender_presence") {
        presenceBadge.classList.toggle("hidden", !msg.connected);
      } else if (msg.type === "error") {
        showToast(msg.error || "Session connection error");
      }
    });

    ws.addEventListener("close", () => {
      clearInterval(pingTimer);
      if (activeSessionId === sessionId) {
        startHttpFallbackPolling(sessionId, hostToken);
      }
    });
  }

  function hydrateSession(session) {
    activeSessionData = session;
    shareBanner.classList.remove("hidden");
    activeSessionName.textContent = session.label || "Shared Contact";

    const fullUrl = buildFullShareUrl(session.shareUrl);
    shareUrlInput.value = fullUrl;
    openShareTestBtn.href = session.shareUrl;
    qrImage.src = `/api/share/${encodeURIComponent(session.shareToken)}/qr.svg`;

    const isLocalOrHttp =
      window.location.protocol !== "https:" ||
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1";
    localhostWarning.classList.toggle("hidden", !isLocalOrHttp);

    const waText = encodeURIComponent(
      `Hi, please share your live location with me using this secure link: ${fullUrl}`
    );
    const digits = (session.phone || "").replace(/[^\d]/g, "");
    whatsappShareBtn.href = digits
      ? `https://wa.me/${digits}?text=${waText}`
      : `https://wa.me/?text=${waText}`;

    const expiresText = new Date(session.expiresAt).toLocaleString();
    activeExpiryMeta.textContent = `Expires: ${expiresText}${session.phone ? " • Contact: " + session.phone : ""}`;
    presenceBadge.classList.toggle("hidden", !session.senderConnected);

    clearMapLayers();
    if (Array.isArray(session.trail) && session.trail.length) {
      trailCoords = session.trail.map((p) => [p.lat, p.lng]);
      trailLine.setLatLngs(trailCoords);
    }
    if (session.lastLocation) {
      applyLocation(session.lastLocation, false);
      fetchAddress();
    }
    updateStatusUI(session.status, session.lastError || null);
  }

  async function selectSession(sessionId) {
    const entry = savedSessions.find((s) => s.id === sessionId);
    if (!entry) return;

    activeSessionId = sessionId;
    qrBox.classList.add("hidden");
    renderSessionList();

    try {
      const resp = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}?hostToken=${encodeURIComponent(entry.hostToken)}`
      );
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        showToast("This session has expired or the server restarted.");
        entry.status = "expired";
        persistSessions();
        renderSessionList();
        return;
      }
      hydrateSession(data.session);
      connectHostWebSocket(sessionId, entry.hostToken);
    } catch {
      showToast("Network error loading session.");
    }
  }

  createSessionForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    createSessionBtn.disabled = true;
    createSessionBtn.textContent = "Creating...";

    try {
      const resp = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: sessionLabelInput.value.trim(),
          phone: sessionPhoneInput.value.trim(),
          ttlMinutes: Number(sessionTtlSelect.value),
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        showToast(data.error || "Could not create session");
        return;
      }

      const s = data.session;
      savedSessions.unshift({
        id: s.id,
        label: s.label,
        phone: s.phone,
        hostToken: s.hostToken,
        shareToken: s.shareToken,
        expiresAt: s.expiresAt,
        status: s.status,
      });
      persistSessions();

      sessionLabelInput.value = "";
      sessionPhoneInput.value = "";
      activeSessionId = s.id;
      renderSessionList();
      hydrateSession(s);
      connectHostWebSocket(s.id, s.hostToken);
      showToast("Live share link created!");
    } catch {
      showToast("Server error while creating link.");
    } finally {
      createSessionBtn.disabled = false;
      createSessionBtn.textContent = "Generate Live Share Link";
    }
  });

  endSessionBtn.addEventListener("click", async () => {
    const entry = savedSessions.find((s) => s.id === activeSessionId);
    if (!entry) return;
    try {
      await fetch(
        `/api/sessions/${encodeURIComponent(entry.id)}?hostToken=${encodeURIComponent(entry.hostToken)}`,
        { method: "DELETE" }
      );
      updateStatusUI("ended");
      showToast("Session ended.");
    } catch {
      showToast("Failed to end session.");
    }
  });

  clearHistoryBtn.addEventListener("click", () => {
    savedSessions = savedSessions.filter((s) => s.status === "waiting" || s.status === "sharing");
    persistSessions();
    if (activeSessionId && !savedSessions.some((s) => s.id === activeSessionId)) {
      closeSocket();
      activeSessionId = null;
      shareBanner.classList.add("hidden");
      clearMapLayers();
    }
    renderSessionList();
  });

  copyLinkBtn.addEventListener("click", async () => {
    if (!shareUrlInput.value) return;
    await copyText(shareUrlInput.value, "Share link copied!");
  });

  copyCoordsBtn.addEventListener("click", async () => {
    if (!lastCoords) return;
    await copyText(`${lastCoords.lat.toFixed(6)}, ${lastCoords.lng.toFixed(6)}`, "Coordinates copied!");
  });

  toggleQrBtn.addEventListener("click", () => {
    qrBox.classList.toggle("hidden");
  });

  fitTrailBtn.addEventListener("click", () => {
    if (trailCoords.length > 1) {
      map.fitBounds(L.latLngBounds(trailCoords), { padding: [36, 36] });
    } else if (lastCoords) {
      map.setView([lastCoords.lat, lastCoords.lng], 16);
    }
  });

  openGmapsBtn.addEventListener("click", () => {
    if (!lastCoords) return;
    window.open(`https://www.google.com/maps?q=${lastCoords.lat},${lastCoords.lng}`, "_blank", "noopener");
  });

  async function fetchAddress() {
    if (!lastCoords) return;
    fetchAddressBtn.disabled = true;
    addressValue.textContent = "Fetching address from OpenStreetMap...";
    try {
      const resp = await fetch(
        `/api/reverse-geocode?lat=${encodeURIComponent(lastCoords.lat)}&lng=${encodeURIComponent(lastCoords.lng)}`
      );
      const data = await resp.json();
      if (resp.ok && data.ok) {
        addressValue.textContent = data.address;
      } else {
        addressValue.textContent = data.error || "Address unavailable right now.";
      }
    } catch {
      addressValue.textContent = "Could not reach address lookup service (GPS coordinates above are still exact).";
    } finally {
      fetchAddressBtn.disabled = false;
    }
  }

  fetchAddressBtn.addEventListener("click", fetchAddress);

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
      showToast(okMsg);
    }
  }

  // Phone Number Lookup
  lookupForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const phone = lookupPhone.value.trim();
    if (!phone) return;

    lookupError.classList.add("hidden");
    lookupSubmitBtn.disabled = true;
    lookupSubmitBtn.textContent = "Checking...";

    try {
      const resp = await fetch("/api/phone-lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phone,
          region: lookupRegion.value,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        lookupResultCard.classList.add("hidden");
        lookupError.textContent = data.error || "Could not check that number.";
        lookupError.classList.remove("hidden");
        return;
      }

      lastLookupResult = data;
      renderLookupResult(data);
    } catch {
      lookupError.textContent = "Network error while checking number.";
      lookupError.classList.remove("hidden");
    } finally {
      lookupSubmitBtn.disabled = false;
      lookupSubmitBtn.textContent = "Check Info";
    }
  });

  function renderLookupResult(data) {
    document.getElementById("resInternational").textContent = data.formats.international;
    document.getElementById("resSubline").textContent = `${data.countryName} (${data.regionCode}) • ${data.numberType}`;

    const badge = document.getElementById("resValidBadge");
    if (data.isValid) {
      badge.className = "badge badge-green";
      badge.textContent = "Valid Number";
    } else if (data.isPossible) {
      badge.className = "badge badge-amber";
      badge.textContent = "Possible Length (Invalid Pattern)";
    } else {
      badge.className = "badge badge-red";
      badge.textContent = "Invalid Number";
    }

    document.getElementById("resCountry").textContent = `${data.countryName} (${data.countryCode})`;
    document.getElementById("resType").textContent = data.numberType;
    document.getElementById("resCarrier").textContent = data.carrier;
    document.getElementById("resRegion").textContent = data.locationRegion;
    document.getElementById("resTimezones").textContent = data.timezones.length
      ? data.timezones.join(", ")
      : "Unavailable";
    document.getElementById("resPossible").textContent = data.isPossible ? "Yes" : "No";
    document.getElementById("resDisclaimer").textContent = data.disclaimer;

    const formatsEl = document.getElementById("resFormats");
    formatsEl.innerHTML = "";
    const entries = [
      ["E.164", data.formats.e164],
      ["International", data.formats.international],
      ["National", data.formats.national],
      ["RFC3966 (tel:)", data.formats.rfc3966],
    ];
    entries.forEach(([label, val]) => {
      const chip = document.createElement("div");
      chip.className = "format-chip";
      chip.innerHTML = `<div><span>${label}</span><code></code></div><button type="button" class="icon-copy">Copy</button>`;
      chip.querySelector("code").textContent = val;
      chip.querySelector("button").addEventListener("click", () => copyText(val, `${label} copied!`));
      formatsEl.appendChild(chip);
    });

    lookupResultCard.classList.remove("hidden");
  }

  requestLiveFromLookupBtn.addEventListener("click", () => {
    if (lastLookupResult) {
      sessionPhoneInput.value = lastLookupResult.formats.e164;
      if (!sessionLabelInput.value) {
        sessionLabelInput.value = lastLookupResult.formats.international;
      }
    }
    switchTab("tracker");
    sessionLabelInput.focus();
    showToast("Ready — click Generate Live Share Link!");
  });

  // Periodic relative timestamp refresh
  relativeTimeTimer = setInterval(() => {
    if (lastCoords && lastCoords.timestamp) {
      statLastUpdate.textContent = formatAgo(lastCoords.timestamp);
    }
  }, 5000);

  // Initial load
  renderSessionList();
  if (savedSessions.length > 0) {
    selectSession(savedSessions[0].id);
  }
})();
