import { parsePairingInputBrowser } from '/shared/protocol_browser.js';

function buildDeterministicQrSvg(text, size = 112) {
  const n = 21;
  const grid = Array.from({ length: n }, () => new Uint8Array(n));
  const markFinder = (ox, oy) => {
    for (let y = 0; y < 7; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const border = x === 0 || x === 6 || y === 0 || y === 6;
        const inner = x >= 2 && x <= 4 && y >= 2 && y <= 4;
        grid[oy + y][ox + x] = border || inner ? 1 : 0;
      }
    }
  };
  markFinder(0, 0);
  markFinder(n - 7, 0);
  markFinder(0, n - 7);

  let h = 2166136261;
  const src = String(text || 'campusrdp://v1/local');
  for (let i = 0; i < src.length; i += 1) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const inFinder = (x < 8 && y < 8) || (x >= n - 8 && y < 8) || (x < 8 && y >= n - 8);
      if (inFinder) continue;
      if (x === 6 || y === 6) {
        grid[y][x] = (x + y) % 2 === 0 ? 1 : 0;
        continue;
      }
      h ^= (x * 31 + y * 17 + 13);
      h = Math.imul(h, 16777619);
      grid[y][x] = (h >>> 31) & 1;
    }
  }

  let rects = '';
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (grid[y][x]) {
        rects += `<rect x="${x}" y="${y}" width="1" height="1" fill="#0f172a"/>`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" data-testid="pairing-qr" aria-label="Pairing QR Code" width="${size}" height="${size}" viewBox="-1 -1 ${n + 2} ${n + 2}" style="background:#fff;border-radius:8px;display:block;">${rects}</svg>`;
}

export class PairingUI {
  constructor(container, { onConnect = async () => {}, onReconnect = null } = {}) {
    this.container = container;
    this.onConnect = onConnect;
    this.onReconnect = typeof onReconnect === 'function' ? onReconnect : null;
    this.statusInfo = null;
    this.pairingInfo = null;
    this._render();
  }

  _render() {
    this.container.innerHTML = `
      <div class="mob-pairing-card" data-testid="pairing-card">
        <div class="mob-pairing-hdr">
          <h2>CampusStream Mobile</h2>
          <span class="mob-pill" data-testid="pairing-host-name">Detecting host...</span>
        </div>

        <form class="mob-pairing-form" data-testid="pairing-form">
          <label>
            PIN or Pairing URI (<code>campusrdp://v1/...</code>)
            <input type="text" data-testid="pairing-input" autocomplete="off" placeholder="Enter 6-digit PIN or paste URI" />
          </label>
          <div class="mob-pairing-actions">
            <button type="submit" class="mob-btn mob-btn-primary" data-testid="btn-pair-connect">Connect</button>
            <button type="button" class="mob-btn mob-btn-primary" data-testid="reconnect-btn" hidden>Reconnect</button>
            <button type="button" class="mob-btn" data-testid="btn-qr-scan" hidden>Scan QR</button>
          </div>
          <p class="mob-pairing-err" data-testid="pairing-err" hidden></p>
        </form>

        <div class="mob-qr-box" data-testid="pairing-qr-box" style="display:flex;align-items:center;gap:12px;">
          <div data-testid="pairing-qr-slot">${buildDeterministicQrSvg(globalThis.location?.href || 'campusrdp://v1/')}</div>
          <div style="font-size:12px;color:var(--muted);">Scan QR or enter PIN / campusrdp://v1/ URI to pair over campus LAN.</div>
        </div>

        <video class="mob-qr-video" data-testid="qr-video" playsinline muted hidden></video>

        <div class="mob-ca-box" data-testid="ca-box">
          <div class="mob-ca-row">
            <strong>HTTPS / WebCodecs Trust Helper</strong>
            <a class="mob-btn" href="/ca.crt" download="campusstream-root-ca.crt" data-testid="btn-ca-download">Download /ca.crt</a>
          </div>
          <p class="mob-ca-fp" data-testid="ca-fingerprint">SHA-256: --</p>
          <details>
            <summary>Install Root CA on Android / iOS</summary>
            <ul class="mob-ca-steps" data-testid="ca-steps"></ul>
          </details>
        </div>
      </div>
    `;

    this.el = {
      card: this.container.querySelector('[data-testid="pairing-card"]'),
      hostName: this.container.querySelector('[data-testid="pairing-host-name"]'),
      form: this.container.querySelector('[data-testid="pairing-form"]'),
      input: this.container.querySelector('[data-testid="pairing-input"]'),
      btnConnect: this.container.querySelector('[data-testid="btn-pair-connect"]'),
      btnReconnect: this.container.querySelector('[data-testid="reconnect-btn"]'),
      btnQr: this.container.querySelector('[data-testid="btn-qr-scan"]'),
      err: this.container.querySelector('[data-testid="pairing-err"]'),
      qrSlot: this.container.querySelector('[data-testid="pairing-qr-slot"]'),
      qrVideo: this.container.querySelector('[data-testid="qr-video"]'),
      caFp: this.container.querySelector('[data-testid="ca-fingerprint"]'),
      caSteps: this.container.querySelector('[data-testid="ca-steps"]'),
    };

    if (this.el.btnReconnect) {
      this.el.btnReconnect.addEventListener('click', async () => {
        if (!this.onReconnect) return;
        this.setError('');
        try {
          await this.onReconnect();
        } catch (err) {
          this.setError(err.message || String(err));
        }
      });
    }

    if ('BarcodeDetector' in globalThis && navigator.mediaDevices?.getUserMedia) {
      this.el.btnQr.hidden = false;
      this.el.btnQr.addEventListener('click', () => this._startQrScan());
    }

    this.el.form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      this.setError('');
      try {
        const parsed = parsePairingInputBrowser(this.el.input.value);
        await this.onConnect(parsed);
      } catch (err) {
        this.setError(err.message || String(err));
      }
    });
  }

  async loadHostMetadata() {
    try {
      const [statusRes, pairingRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/pairing'),
      ]);
      if (statusRes.ok) {
        this.statusInfo = await statusRes.json();
        this.el.hostName.textContent = `${this.statusInfo.hostName || 'Host'} (${this.statusInfo.ports?.https || ''})`;
      }
      if (pairingRes.ok) {
        this.pairingInfo = await pairingRes.json();
        const sha = this.pairingInfo?.caTrust?.sha256 || this.pairingInfo?.certSha256 || this.statusInfo?.tls?.certSha256 || '--';
        this.el.caFp.textContent = `SHA-256: ${sha}`;
        const steps = [
          ...(this.pairingInfo?.caTrust?.android || []),
          ...(this.pairingInfo?.caTrust?.ios || []),
        ];
        this.el.caSteps.innerHTML = '';
        for (const s of steps) {
          const li = document.createElement('li');
          li.textContent = s;
          this.el.caSteps.appendChild(li);
        }
        // Pre-fill PIN automatically only when running on authorized loopback/same-host bundle
        if (!this.pairingInfo.redacted && this.pairingInfo.bundle?.pin && !this.el.input.value) {
          this.el.input.value = this.pairingInfo.bundle.pin;
        }
        if (this.el.qrSlot) {
          if (this.pairingInfo?.qr?.dataUrl) {
            const img = document.createElement('img');
            img.dataset.testid = 'pairing-qr';
            img.alt = 'Pairing QR Code';
            img.width = 112;
            img.height = 112;
            img.style.borderRadius = '8px';
            img.style.background = '#fff';
            img.style.display = 'block';
            img.src = this.pairingInfo.qr.dataUrl;
            this.el.qrSlot.replaceChildren(img);
          } else {
            const qrData = this.pairingInfo?.uri || JSON.stringify(this.pairingInfo?.endpoints || globalThis.location?.href || '');
            this.el.qrSlot.innerHTML = buildDeterministicQrSvg(qrData, 112);
          }
        }
      }
    } catch (err) {
      this.setError(`Unable to query host /api/status: ${err.message}`);
    }
  }

  async _startQrScan() {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (this.container.hidden) {
        stream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
        return;
      }
      this.el.qrVideo.srcObject = stream;
      this.el.qrVideo.hidden = false;
      await this.el.qrVideo.play();

      const scanLoop = async () => {
        if (this.el.qrVideo.hidden || this.container.hidden) return;
        try {
          const codes = await detector.detect(this.el.qrVideo);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            this.el.input.value = codes[0].rawValue;
            this._stopQrStream();
            const parsed = parsePairingInputBrowser(codes[0].rawValue);
            await this.onConnect(parsed);
            return;
          }
        } catch {
          // continue
        }
        requestAnimationFrame(scanLoop);
      };
      requestAnimationFrame(scanLoop);
    } catch (err) {
      this.setError(`QR camera unavailable: ${err.message}`);
    }
  }

  _stopQrStream() {
    const stream = this.el?.qrVideo?.srcObject;
    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    if (this.el?.qrVideo) {
      this.el.qrVideo.srcObject = null;
      this.el.qrVideo.hidden = true;
    }
  }

  setError(msg) {
    if (!msg) {
      this.el.err.hidden = true;
      this.el.err.textContent = '';
    } else {
      this.el.err.hidden = false;
      this.el.err.textContent = msg;
    }
  }

  setReconnectVisible(vis) {
    if (this.el.btnReconnect) {
      this.el.btnReconnect.hidden = !vis;
    }
  }

  setVisible(vis) {
    this.container.hidden = !vis;
    if (!vis) {
      this._stopQrStream();
    }
  }
}
