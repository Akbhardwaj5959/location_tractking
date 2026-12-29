# PinDrop — Consent-Based Live Pin-Drop & Phone Number Info

Ek **100% free, open-source** combo web app jo bina kisi fake data ke:
1. **Consent-Based Live GPS Pin-Drop Sharing** — Unique share link ya QR code bana kar WhatsApp/SMS se bhejein. Jab samne wala link khol kar **Allow Location** click karta hai, uski asli live GPS location, accuracy circle, speed, movement trail aur OpenStreetMap address real-time map par dikhta hai.
2. **Phone Number Info Checker** — Google ki open-source `libphonenumber` (`phonenumbers`) library se country, validity, number type (mobile/landline), timezone aur original telecom operator (pre-MNP) offline check karein.

> **Important Note:** Koi bhi website sirf phone number se bina permission live GPS nahi nikal sakti. Is app mein real pin-drop **sirf user ki explicit permission** ke baad hi milta hai.

## Free Tech Stack
- **Backend:** Python + Flask + `flask-sock` (real-time WebSockets) + `phonenumbers` + `segno` (SVG QR codes)
- **Maps & Address:** Leaflet.js + OpenStreetMap + Nominatim reverse geocoding (zero API keys, zero cost)
- **Privacy:** Separate host/share tokens, auto-expiring in-memory sessions, sender-side **Stop Sharing** button

## Local Run (Windows PowerShell)

```powershell
# 1. Virtual environment activate karein (pehle se setup ho to)
.\.venv\Scripts\Activate.ps1

# 2. Server start karein
python app.py
```

Browser mein kholein:
- Dashboard: `http://localhost:5000`
- Test share link: **Generate Live Share Link** → **Test Link ↗**

## Alag-Alag Phones par Live Test Kaise Karein? (Free HTTPS)
Browser security ki wajah se mobile phones par GPS sirf **`https://`** link par kaam karta hai. Do free options:

1. **Quick Test — Cloudflare Tunnel (Free):**
   - `cloudflared tunnel --url http://localhost:5000`
   - Jo `https://....trycloudflare.com` link mile, use browser mein kholein aur wahan se share link generate karke WhatsApp par bhej dein.

2. **24/7 Free Cloud Hosting — Render.com (Recommended):**
   - Is folder ko GitHub par push karein (`render.yaml` aur `.gitignore` pehle se ready hain).
   - Render.com par **New + → Web Service** (ya **Blueprint**) select karke apna GitHub repo connect karein:
     - Build Command: `pip install -r requirements.txt`
     - Start Command: `gunicorn --worker-class gthread --workers 1 --threads 50 --timeout 120 --bind 0.0.0.0:$PORT app:app`
     - Health Check Path: `/api/health`
     - Plan: **Free**
   - Deploy hone ke baad Render ek **permanent `https://pindrop-xxxx.onrender.com`** link dega — wo kisi bhi phone (Android/iPhone) par 24/7 bina PC on rakhe chalega!
   - *Note:* Render Free tier 15 min idle rehne par sleep ho jata hai; pehli baar kholne mein ~30–50 sec lag sakte hain, aur server restart par purane in-memory share links clear ho jate hain.
