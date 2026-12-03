import { clientNowUs } from './protocol_browser.js';

/**
 * Graceful non-WebCodecs fallback viewer when !window.isSecureContext
 * or VideoDecoder / OffscreenCanvas is unavailable.
 */
export function createVideoFallbackViewer(canvas, { onRendered, onDiagnostic, onError } = {}) {
  const ctx = canvas.getContext('2d', { alpha: false });
  let framesReceived = 0;
  let decodeErrors = 0;
  let lastDrawMs = 0;
  let destroyed = false;
  if (canvas?.dataset) {
    canvas.dataset.fallback = 'true';
  }

  const reason = !globalThis.isSecureContext
    ? 'Insecure origin: WebCodecs requires HTTPS + trusted /ca.crt (or http://127.0.0.1).'
    : typeof VideoDecoder === 'undefined'
      ? 'WebCodecs VideoDecoder is unsupported in this browser.'
      : 'OffscreenCanvas is unavailable in this browser.';

  if (typeof onDiagnostic === 'function') {
    onDiagnostic(reason);
  }

  function drawOverlay(pkt) {
    if (destroyed || !ctx) return;
    const w = Math.max(320, Math.min(1920, pkt?.width || canvas.width || 1280));
    const h = Math.max(180, Math.min(1080, pkt?.height || canvas.height || 720));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(24, 24, w - 48, h - 48);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText('CampusStream Fallback Viewer (WebCodecs Unavailable)', 48, 72);

    ctx.fillStyle = '#fbbf24';
    ctx.font = '15px system-ui, sans-serif';
    ctx.fillText(reason, 48, 108);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '14px ui-monospace, monospace';
    if (pkt) {
      ctx.fillText(
        `Stream: ${pkt.width}x${pkt.height} ${pkt.codec?.toUpperCase()} (${pkt.presetId}) | seq=${pkt.seq} | frames=${framesReceived}`,
        48,
        148
      );
    } else {
      ctx.fillText('Waiting for media stream...', 48, 148);
    }
  }

  drawOverlay(null);

  return {
    isFallback: true,
    reason,
    pushPacket(pkt, tRecvUs) {
      if (destroyed) return;
      framesReceived += 1;
      const nowMs = performance.now();
      if (nowMs - lastDrawMs >= 250 || pkt.isKeyframe) {
        lastDrawMs = nowMs;
        drawOverlay(pkt);
      }
      const tRenUs = clientNowUs();
      if (typeof onRendered === 'function') {
        onRendered({
          seq: pkt.seq,
          width: pkt.width,
          height: pkt.height,
          tCapUs: String(pkt.tCapUs),
          tEncUs: String(pkt.tEncUs),
          tSendUs: String(pkt.tSendUs),
          tRecvUs: String(tRecvUs),
          tDecUs: String(tRenUs),
          tRenUs: String(tRenUs),
          codecString: `${pkt.codec}-fallback`,
          mode: 'fallback',
          framesRendered: framesReceived,
          decodeErrors: 0,
        });
      }
    },
    pushFallbackFrame({ format = 'jpeg', dataBase64, width = 0, height = 0 } = {}) {
      if (destroyed || !ctx || !dataBase64 || typeof Image === 'undefined') return;
      const mime = String(format || 'jpeg').toLowerCase().replace(/[^a-z0-9+.-]/g, '') || 'jpeg';
      const img = new Image();
      img.onerror = () => {
        if (destroyed) return;
        decodeErrors += 1;
        const errMsg = `Fallback ${mime} image decode failed`;
        if (typeof onDiagnostic === 'function') {
          onDiagnostic(errMsg);
        }
        if (typeof onError === 'function') {
          onError(new Error(errMsg));
        }
      };
      img.onload = () => {
        if (destroyed || !ctx) return;
        const w = Math.max(1, Number(width) || img.naturalWidth || canvas.width || 1280);
        const h = Math.max(1, Number(height) || img.naturalHeight || canvas.height || 720);
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        ctx.drawImage(img, 0, 0, w, h);
        framesReceived += 1;
        const tRenUs = clientNowUs();
        if (typeof onRendered === 'function') {
          onRendered({
            seq: framesReceived,
            width: w,
            height: h,
            tCapUs: '0',
            tEncUs: '0',
            tSendUs: '0',
            tRecvUs: String(tRenUs),
            tDecUs: String(tRenUs),
            tRenUs: String(tRenUs),
            codecString: `${mime}-fallback`,
            mode: 'fallback',
            framesRendered: framesReceived,
            decodeErrors,
          });
        }
      };
      img.src = `data:image/${mime};base64,${dataBase64}`;
    },
    reset() {
      drawOverlay(null);
    },
    destroy() {
      destroyed = true;
      if (canvas?.dataset) {
        delete canvas.dataset.fallback;
      }
    },
  };
}
