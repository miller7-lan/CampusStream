const api = window.campusDesktop;

const navItems = document.querySelectorAll('.nav-item[data-tab]');
const panels = document.querySelectorAll('.tab-panel');

const sidebarHostDot = document.getElementById('sidebar-host-dot');
const sidebarHostText = document.getElementById('sidebar-host-text');
const sidebarClientDot = document.getElementById('sidebar-client-dot');
const sidebarClientText = document.getElementById('sidebar-client-text');

const btnHostToggle = document.getElementById('btn-host-toggle');
const hostIdleBox = document.getElementById('host-idle-box');
const hostActiveBox = document.getElementById('host-active-box');
const hostPinEl = document.getElementById('host-pin');
const hostEndpointsEl = document.getElementById('host-endpoints');
const hostUriEl = document.getElementById('host-uri');
const hostFirewallTip = document.getElementById('host-firewall-tip');
const hostTccBanner = document.getElementById('host-tcc-banner');
const hostQrPlaceholder = document.getElementById('host-qr-placeholder');
const hostQrImg = document.getElementById('host-qr-img');
const hostNicSel = document.getElementById('host-nic');
const hostPresetSel = document.getElementById('host-preset');
const hostAudioSel = document.getElementById('host-audio');
const hostLoopbackChk = document.getElementById('host-loopback');
const hostFpsSel = document.getElementById('host-fps');
const hostCodecSel = document.getElementById('host-codec');
const hostRcSel = document.getElementById('host-rc');
const hostGopSel = document.getElementById('host-gop');
const hostFecSel = document.getElementById('host-fec');
const hostBitrateInput = document.getElementById('host-bitrate');
const hostBitrateVal = document.getElementById('host-bitrate-val');
const hostSettingsSummary = document.getElementById('host-settings-summary');
const btnHostResetSettings = document.getElementById('btn-host-reset-settings');
const hostLogsEl = document.getElementById('host-logs');

const HOST_SETTINGS_KEY = 'campusstream.desktop.hostSettings.v1';
const systemAudio = api.platform === 'darwin' ? 'system' : 'wasapi';
if (api.platform === 'darwin' && hostAudioSel) {
  const option = hostAudioSel.querySelector('option[value="wasapi"]');
  if (option) {
    option.value = systemAudio;
    option.textContent = '系统音频（默认）';
  }
}
const DEFAULT_HOST_SETTINGS = Object.freeze({
  nic: 'auto',
  presetId: 'ultra',
  audioSource: systemAudio,
  allowLoopback: false,
  fps: 60,
  bitrateMbps: 25,
  codec: 'h264',
  rc: 'vbr',
  gopSeconds: 3,
  fecPercent: 15,
});

const HOST_PRESET_BASELINES = Object.freeze({
  smooth: { fps: 30, bitrateMbps: 4, rc: 'vbr' },
  balanced: { fps: 60, bitrateMbps: 12, rc: 'vbr' },
  ultra: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
  max: { fps: 60, bitrateMbps: 120, rc: 'cbr' },
  native: { fps: 60, bitrateMbps: 25, rc: 'vbr' },
});

function loadHostSettings() {
  try {
    const raw = window.localStorage?.getItem(HOST_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_HOST_SETTINGS };
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object') return { ...DEFAULT_HOST_SETTINGS };
    return {
      nic: String(p.nic || 'auto'),
      presetId: ['smooth', 'balanced', 'ultra', 'max', 'native'].includes(p.presetId) ? p.presetId : DEFAULT_HOST_SETTINGS.presetId,
      audioSource: [systemAudio, 'off'].includes(p.audioSource) ? p.audioSource : DEFAULT_HOST_SETTINGS.audioSource,
      allowLoopback: Boolean(p.allowLoopback),
      fps: [30, 60, 90, 120].includes(Number(p.fps)) ? Number(p.fps) : DEFAULT_HOST_SETTINGS.fps,
      bitrateMbps: Number.isFinite(Number(p.bitrateMbps))
        ? Math.max(4, Math.min(150, Math.round(Number(p.bitrateMbps))))
        : DEFAULT_HOST_SETTINGS.bitrateMbps,
      codec: ['h264', 'hevc'].includes(p.codec) ? p.codec : DEFAULT_HOST_SETTINGS.codec,
      rc: ['vbr', 'cbr'].includes(p.rc) ? p.rc : DEFAULT_HOST_SETTINGS.rc,
      gopSeconds: [1, 3, 5].includes(Number(p.gopSeconds)) ? Number(p.gopSeconds) : DEFAULT_HOST_SETTINGS.gopSeconds,
      fecPercent: [0, 15, 25].includes(Number(p.fecPercent)) ? Number(p.fecPercent) : DEFAULT_HOST_SETTINGS.fecPercent,
    };
  } catch {
    return { ...DEFAULT_HOST_SETTINGS };
  }
}

let hostSettings = loadHostSettings();

function saveHostSettings() {
  try {
    window.localStorage?.setItem(HOST_SETTINGS_KEY, JSON.stringify(hostSettings));
  } catch {
    // ignore
  }
}

function updateHostSettingsUi() {
  if (hostPresetSel) hostPresetSel.value = hostSettings.presetId;
  if (hostAudioSel) hostAudioSel.value = hostSettings.audioSource;
  if (hostLoopbackChk) hostLoopbackChk.checked = Boolean(hostSettings.allowLoopback);
  if (hostFpsSel) hostFpsSel.value = String(hostSettings.fps);
  if (hostCodecSel) hostCodecSel.value = hostSettings.codec;
  if (hostRcSel) hostRcSel.value = hostSettings.rc;
  if (hostGopSel) hostGopSel.value = String(hostSettings.gopSeconds);
  if (hostFecSel) hostFecSel.value = String(hostSettings.fecPercent);
  if (hostBitrateInput) hostBitrateInput.value = String(hostSettings.bitrateMbps);
  if (hostBitrateVal) hostBitrateVal.textContent = `${hostSettings.bitrateMbps} Mbps`;
  if (hostSettingsSummary) {
    const codecLabel = hostSettings.codec === 'hevc' ? 'H.265' : 'H.264';
    hostSettingsSummary.textContent = `${hostSettings.fps}fps · ${hostSettings.bitrateMbps} Mbps · ${codecLabel} ${hostSettings.rc.toUpperCase()} · GOP ${hostSettings.gopSeconds}s · FEC ${hostSettings.fecPercent}%`;
  }
}

function syncHostSettingsFromDom() {
  hostSettings = {
    nic: hostNicSel?.value || 'auto',
    presetId: hostPresetSel?.value || DEFAULT_HOST_SETTINGS.presetId,
    audioSource: hostAudioSel?.value || DEFAULT_HOST_SETTINGS.audioSource,
    allowLoopback: Boolean(hostLoopbackChk?.checked),
    fps: Number(hostFpsSel?.value || DEFAULT_HOST_SETTINGS.fps),
    bitrateMbps: Math.max(4, Math.min(150, Number(hostBitrateInput?.value || DEFAULT_HOST_SETTINGS.bitrateMbps))),
    codec: hostCodecSel?.value || DEFAULT_HOST_SETTINGS.codec,
    rc: hostRcSel?.value || DEFAULT_HOST_SETTINGS.rc,
    gopSeconds: Number(hostGopSel?.value || DEFAULT_HOST_SETTINGS.gopSeconds),
    fecPercent: Number(hostFecSel?.value ?? DEFAULT_HOST_SETTINGS.fecPercent),
  };
  saveHostSettings();
  updateHostSettingsUi();
}

const connUriEl = document.getElementById('conn-uri');
const connHostEl = document.getElementById('conn-host');
const connPortEl = document.getElementById('conn-port');
const connPinEl = document.getElementById('conn-pin');
const connNameEl = document.getElementById('conn-name');
const connTransportSel = document.getElementById('conn-transport');
const connNicSel = document.getElementById('conn-nic');
const connLoopbackChk = document.getElementById('conn-loopback');
const connErrEl = document.getElementById('conn-error');
const btnMdnsDiscover = document.getElementById('btn-mdns-discover');
const mdnsHostsListEl = document.getElementById('mdns-hosts-list');
const btnConnect = document.getElementById('btn-client-connect');
const btnDisconnectClient = document.getElementById('btn-disconnect-client');
const devicesListEl = document.getElementById('devices-list');
const devicesCountEl = document.getElementById('devices-count');

let discoveredMeta = null;

if (api.platform === 'darwin') {
  const hostSubtitle = document.querySelector('#panel-host .subtitle');
  if (hostSubtitle) {
    hostSubtitle.textContent = '开启后，其他校园网设备（Windows / macOS / 安卓 App）可直连操控本机（自动绕开代理/TUN 虚拟网卡）';
  }
  const connTitle = document.querySelector('#panel-connect h1');
  if (connTitle) {
    connTitle.textContent = '连接远程设备（Windows / macOS）';
  }
  const connSubtitle = document.querySelector('#panel-connect .subtitle');
  if (connSubtitle) {
    connSubtitle.textContent = '输入被控端 IP 与 6 位 PIN，或粘贴配对链接，将直接弹出独立低延迟远控桌面窗口（按 Ctrl+Cmd+F 或 F11 全屏，F9 锁鼠标）';
  }
  const netSubtitle = document.querySelector('#panel-network .subtitle');
  if (netSubtitle) {
    netSubtitle.textContent = '严格纯本地 macOS 接口检测（不访问公网 IP 或外网测速），通过 IP_BOUND_IF=25 绑定真实物理接口';
  }
}

const nicValidListEl = document.getElementById('nic-valid-list');
const nicRejectedListEl = document.getElementById('nic-rejected-list');
const toastEl = document.getElementById('toast');

let currentHostState = { running: false, starting: false };
let toastTimer = null;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2400);
}

for (const btn of navItems) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    navItems.forEach((b) => b.classList.toggle('active', b === btn));
    panels.forEach((p) => p.classList.toggle('active', p.id === `panel-${target}`));
  });
}

function renderNicOptions(selectEl, validNics, preferredVal = null) {
  const prev = preferredVal || selectEl.value || 'auto';
  selectEl.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = '自动优选物理校园网卡（推荐）';
  selectEl.appendChild(autoOpt);

  for (const nic of validNics) {
    const opt = document.createElement('option');
    opt.value = String(nic.ifIndex);
    opt.textContent = `${nic.name} (${nic.ipv4} · ${nic.linkSpeedMbps || 0} Mbps)`;
    selectEl.appendChild(opt);
  }
  if ([...selectEl.options].some((o) => o.value === prev)) {
    selectEl.value = prev;
  }
}

async function refreshNics() {
  const report = await api.listNics({ allowLoopback: false });
  const valid = report.valid || [];
  const rejected = report.rejected || [];
  renderNicOptions(hostNicSel, valid, hostSettings.nic);
  renderNicOptions(connNicSel, valid);

  nicValidListEl.innerHTML = valid.length === 0
    ? '<div class="empty-desc">暂未检测到物理校园网卡（可使用回环自测模式）。</div>'
    : valid
        .map(
          (n) => `
      <div class="nic-row">
        <div class="device-main">
          <div class="device-name">${escapeHtml(n.name)} <span class="badge badge-ok">${escapeHtml(n.kind || 'LAN')}</span></div>
          <div class="device-sub mono">IP: ${escapeHtml(n.ipv4)}/${n.prefixLen || 24} · 网关: ${escapeHtml(n.gateway || '-')} · IF#${n.ifIndex} · ${n.linkSpeedMbps || 0} Mbps</div>
        </div>
      </div>`
        )
        .join('');

  nicRejectedListEl.innerHTML = rejected.length === 0
    ? '<div class="empty-desc">无被拦截虚拟网卡。</div>'
    : rejected
        .map(
          (r) => `
      <div class="nic-row">
        <div class="device-main">
          <div class="device-name">${escapeHtml(r.name || '未知适配器')} <span class="badge badge-rej">${escapeHtml(r.reason || 'FILTERED')}</span></div>
          <div class="device-sub mono">IP: ${escapeHtml(r.ipv4 || '-')} · ${escapeHtml(r.description || '')}</div>
        </div>
      </div>`
        )
        .join('');
}

function renderHostState(state) {
  currentHostState = state || { running: false, starting: false };
  const running = Boolean(currentHostState.running);
  const starting = Boolean(currentHostState.starting);

  sidebarHostDot.classList.toggle('on', running);
  sidebarHostText.textContent = starting
    ? '本机共享启动中...'
    : running
      ? `共享中 · PIN ${currentHostState.info?.pin || ''}`
      : '本机共享未开启';

  btnHostToggle.disabled = starting;
  if (starting) {
    btnHostToggle.textContent = '正在启动共享...';
    btnHostToggle.className = 'btn btn-secondary btn-lg';
  } else if (running) {
    btnHostToggle.textContent = '停止远程共享';
    btnHostToggle.className = 'btn btn-danger btn-lg';
  } else {
    btnHostToggle.textContent = '开启远程共享';
    btnHostToggle.className = 'btn btn-primary btn-lg';
  }

  hostIdleBox.hidden = running;
  hostActiveBox.hidden = !running;

  if (running && currentHostState.info) {
    const info = currentHostState.info;
    hostPinEl.textContent = info.pin || '------';
    hostUriEl.value = info.uri || '';

    const eps = info.endpoints || [];
    hostEndpointsEl.innerHTML = eps
      .map(
        (ep) => `
      <div class="kv-item">
        <span>物理接口 (${escapeHtml(ep.kind || 'lan')} · IF#${ep.ifIndex})</span>
        <span class="mono">${escapeHtml(ep.ip)} : HTTPS ${ep.httpsPort} / UDP ${ep.udpPort}</span>
      </div>`
      )
      .join('');

    if (currentHostState.qrDataUrl) {
      hostQrImg.src = currentHostState.qrDataUrl;
      hostQrImg.hidden = false;
      hostQrPlaceholder.hidden = true;
    }

    const fw = currentHostState.status?.network?.firewall;
    if (fw && fw.publicProfileBlockingLikely) {
      hostFirewallTip.hidden = false;
      hostFirewallTip.textContent = `提示：当前校园网可能处于 Windows“公用网络”防火墙，若其他设备连不上，请放行 TCP ${info.httpsPort} 与 UDP ${info.udpPort}。`;
    } else {
      hostFirewallTip.hidden = true;
    }
  } else {
    hostQrImg.hidden = true;
    hostQrPlaceholder.hidden = false;
  }

  if (Array.isArray(currentHostState.logs)) {
    renderLogs(currentHostState.logs);
  }
  renderDarwinPermissions(currentHostState.permissions);
}

function renderDarwinPermissions(perms) {
  if (!hostTccBanner) return;
  if (api.platform !== 'darwin' || !perms || perms.supported === false) {
    hostTccBanner.hidden = true;
    return;
  }
  const missing = [];
  if (perms.screenCapture === false) missing.push('screenCapture');
  if (perms.postEvent === false) missing.push('postEvent');
  const denied = Array.isArray(perms.deniedBinaries) ? perms.deniedBinaries : [];
  for (const item of denied) {
    if (item?.permission && !missing.includes(item.permission)) {
      missing.push(item.permission);
    }
  }
  if (missing.length === 0 && denied.length === 0) {
    hostTccBanner.hidden = true;
    return;
  }

  const lines = [];
  if (perms.messageZh) {
    lines.push(escapeHtml(perms.messageZh).replace(/\n/g, '<br />'));
  } else {
    if (missing.includes('screenCapture')) {
      lines.push('缺少「屏幕录制」权限：请打开「系统设置 → 隐私与安全性 → 屏幕录制」，勾选对应程序后重新打开应用。');
    }
    if (missing.includes('postEvent')) {
      lines.push('缺少「辅助功能」权限：请打开「系统设置 → 隐私与安全性 → 辅助功能」，勾选对应程序后重新打开应用。');
    }
    if (missing.includes('microphone')) {
      lines.push('缺少「麦克风」权限：请打开「系统设置 → 隐私与安全性 → 麦克风」，勾选对应程序后重新打开应用。');
    }
  }
  for (const item of denied) {
    if (item?.path) {
      lines.push(`<span class="mono">受限程序路径: ${escapeHtml(item.path)}</span>`);
    }
  }

  const btns = [];
  const urls = perms.settingsUrls || {};
  if (missing.includes('screenCapture') && urls.screenCapture?.length) {
    btns.push('<button type="button" class="btn btn-secondary btn-sm" data-open-tcc="screenCapture">打开屏幕录制设置</button>');
  }
  if (missing.includes('postEvent') && urls.postEvent?.length) {
    btns.push('<button type="button" class="btn btn-secondary btn-sm" data-open-tcc="postEvent">打开辅助功能设置</button>');
  }
  if (missing.includes('microphone') && urls.microphone?.length) {
    btns.push('<button type="button" class="btn btn-secondary btn-sm" data-open-tcc="microphone">打开麦克风设置</button>');
  }
  btns.push('<button type="button" class="btn btn-ghost btn-sm" id="btn-recheck-tcc">重新检测权限</button>');

  hostTccBanner.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:8px;">
      <div><strong>macOS 权限提示</strong>：${lines.join('<br />')}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">${btns.join('')}</div>
    </div>
  `;
  hostTccBanner.hidden = false;

  for (const btn of hostTccBanner.querySelectorAll('[data-open-tcc]')) {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.openTcc;
      await api.openPrivacySettings?.(urls[key]);
    });
  }
  hostTccBanner.querySelector('#btn-recheck-tcc')?.addEventListener('click', async () => {
    const updated = await api.getPermissions?.({ request: true, autoOpen: true });
    if (updated) {
      currentHostState.permissions = updated;
      renderDarwinPermissions(updated);
    }
  });
}

function renderLogs(logs) {
  if (!logs || logs.length === 0) {
    hostLogsEl.textContent = '等待启动共享...';
    return;
  }
  hostLogsEl.textContent = logs.map((l) => `[${l.ts}] [${l.level.toUpperCase()}] ${l.message}`).join('\n');
  hostLogsEl.scrollTop = hostLogsEl.scrollHeight;
}

function renderClientState(state) {
  const connected = Boolean(state?.connected);
  sidebarClientDot.classList.toggle('on', connected);
  sidebarClientText.textContent = connected
    ? `已控: ${state.meta?.hostName || state.meta?.host}`
    : '远控窗口未连接';
  btnDisconnectClient.hidden = !connected;
}

async function refreshDevices() {
  const devices = await api.listDevices();
  devicesCountEl.textContent = `${devices.length} 台设备`;
  if (devices.length === 0) {
    devicesListEl.innerHTML = '<div class="empty-desc">暂无历史连接设备，连接一次后将自动保存在这里。</div>';
    return;
  }
  devicesListEl.innerHTML = devices
    .map(
      (d) => `
    <div class="device-row">
      <div class="device-main">
        <div class="device-name">${escapeHtml(d.name || d.host)}</div>
        <div class="device-sub mono">${escapeHtml(d.host)}:${d.port} · ${escapeHtml((d.transport || 'auto').toUpperCase())} · 上次连接 ${new Date(d.lastConnectedAt || Date.now()).toLocaleString('zh-CN')}</div>
      </div>
      <div class="device-actions">
        <button type="button" class="btn btn-primary btn-sm" data-connect-id="${escapeHtml(d.id)}">一键连接</button>
        <button type="button" class="btn btn-ghost btn-sm" data-delete-id="${escapeHtml(d.id)}">删除</button>
      </div>
    </div>`
    )
    .join('');

  for (const btn of devicesListEl.querySelectorAll('[data-connect-id]')) {
    btn.addEventListener('click', () => {
      const dev = devices.find((x) => x.id === btn.dataset.connectId);
      if (!dev) return;
      connHostEl.value = dev.host;
      connPortEl.value = String(dev.port || 48443);
      connPinEl.value = dev.pin || '';
      connNameEl.value = dev.name || '';
      connTransportSel.value = dev.transport || 'auto';
      startClientConnect({ certSha256: dev.certSha256 || undefined, deviceId: dev.id });
    });
  }

  for (const btn of devicesListEl.querySelectorAll('[data-delete-id]')) {
    btn.addEventListener('click', async () => {
      await api.deleteDevice(btn.dataset.deleteId);
      await refreshDevices();
      showToast('已删除设备记录');
    });
  }
}

async function startClientConnect(extra = {}) {
  connErrEl.hidden = true;
  btnConnect.disabled = true;
  btnConnect.textContent = '正在建立低延迟连接...';
  try {
    const uri = connUriEl.value.trim();
    const host = connHostEl.value.trim();
    const port = Number(connPortEl.value || 48443);
    const pin = connPinEl.value.trim();
    const saveName = connNameEl.value.trim();
    if (!uri && (!host || !pin)) {
      throw new Error('请填写目标设备 IP 和 6 位 PIN，或粘贴配对链接');
    }
    await api.connectClient({
      uri: uri || undefined,
      host: uri ? undefined : host,
      port: uri ? undefined : port,
      udpPort: (!uri && discoveredMeta && discoveredMeta.ip === host) ? discoveredMeta.udpPort : undefined,
      pin: pin || undefined,
      saveName: saveName || undefined,
      transport: connTransportSel.value,
      nic: connNicSel.value,
      allowLoopback: connLoopbackChk.checked,
      certSha256: extra.certSha256 || ((!uri && discoveredMeta && discoveredMeta.ip === host) ? discoveredMeta.certSha256 : undefined),
      deviceId: extra.deviceId,
    });
    await refreshDevices();
    showToast('已打开独立远控窗口');
  } catch (err) {
    connErrEl.textContent = err.message || String(err);
    connErrEl.hidden = false;
  } finally {
    btnConnect.disabled = false;
    btnConnect.textContent = '立即连接';
  }
}

btnHostToggle.addEventListener('click', async () => {
  try {
    if (currentHostState.running) {
      await api.stopHost();
      showToast('已停止远程共享');
    } else {
      syncHostSettingsFromDom();
      await api.startHost({
        nic: hostSettings.nic,
        presetId: hostSettings.presetId,
        audioSource: hostSettings.audioSource,
        allowLoopback: hostSettings.allowLoopback,
        fps: hostSettings.fps,
        bitrateKbps: hostSettings.bitrateMbps * 1000,
        codec: hostSettings.codec,
        rc: hostSettings.rc,
        gopSeconds: hostSettings.gopSeconds,
        fecPercent: hostSettings.fecPercent,
      });
      showToast('本机共享已开启');
    }
  } catch (err) {
    showToast(`操作失败: ${err.message}`);
  }
});

hostPresetSel?.addEventListener('change', () => {
  const pid = hostPresetSel.value;
  const base = HOST_PRESET_BASELINES[pid];
  hostSettings.presetId = pid;
  if (base) {
    hostSettings.fps = base.fps;
    hostSettings.bitrateMbps = base.bitrateMbps;
    hostSettings.rc = base.rc;
  }
  updateHostSettingsUi();
  saveHostSettings();
});

for (const el of [hostNicSel, hostAudioSel, hostLoopbackChk, hostFpsSel, hostCodecSel, hostRcSel, hostGopSel, hostFecSel]) {
  el?.addEventListener('change', () => syncHostSettingsFromDom());
}

hostBitrateInput?.addEventListener('input', () => {
  hostSettings.bitrateMbps = Math.max(4, Math.min(150, Number(hostBitrateInput.value || 25)));
  updateHostSettingsUi();
});
hostBitrateInput?.addEventListener('change', () => syncHostSettingsFromDom());

btnHostResetSettings?.addEventListener('click', () => {
  hostSettings = { ...DEFAULT_HOST_SETTINGS, nic: hostNicSel?.value || 'auto' };
  updateHostSettingsUi();
  saveHostSettings();
  showToast('已恢复推荐串流参数');
});

document.getElementById('btn-copy-pin').addEventListener('click', async () => {
  await api.copyText(hostPinEl.textContent);
  showToast('已复制 6 位连接码');
});

document.getElementById('btn-copy-uri').addEventListener('click', async () => {
  await api.copyText(hostUriEl.value);
  showToast('已复制配对链接');
});

document.getElementById('btn-parse-uri').addEventListener('click', async () => {
  connErrEl.hidden = true;
  discoveredMeta = null;
  try {
    const bundle = await api.parsePairingUri(connUriEl.value);
    const ep = bundle.endpoints?.[0];
    if (ep) {
      connHostEl.value = ep.ip;
      connPortEl.value = String(ep.httpsPort || 48443);
      if (String(ep.ip).startsWith('127.')) connLoopbackChk.checked = true;
    }
    if (bundle.pin) connPinEl.value = bundle.pin;
    if (bundle.hostName) connNameEl.value = bundle.hostName;
    showToast(`已解析主机: ${bundle.hostName || ep?.ip}`);
  } catch (err) {
    connErrEl.textContent = `解析配对链接失败: ${err.message}`;
    connErrEl.hidden = false;
  }
});

btnMdnsDiscover?.addEventListener('click', async () => {
  if (!mdnsHostsListEl || typeof api.discoverMdns !== 'function') return;
  connErrEl.hidden = true;
  btnMdnsDiscover.disabled = true;
  btnMdnsDiscover.textContent = '正在扫描局域网...';
  try {
    const res = await api.discoverMdns({ allowLoopback: connLoopbackChk.checked });
    const hosts = Array.isArray(res?.hosts) ? res.hosts : [];
    if (hosts.length === 0) {
      mdnsHostsListEl.innerHTML = '<div class="empty-desc">暂未扫描到局域网 CampusStream 主机，请确认对方已开启共享或直接输入 IP / 配对链接。</div>';
      mdnsHostsListEl.hidden = false;
      return;
    }
    mdnsHostsListEl.innerHTML = hosts
      .map(
        (h, idx) => `
      <div class="device-row">
        <div class="device-main">
          <div class="device-name">${escapeHtml(h.hostName || h.hostId || h.ip)}</div>
          <div class="device-sub mono">${escapeHtml(h.ip)}:${h.httpsPort || 48443} (UDP ${h.udpPort || 48444})${h.kind ? ` · ${escapeHtml(h.kind)}` : ''}</div>
        </div>
        <div class="device-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-mdns-idx="${idx}">填入连接</button>
        </div>
      </div>`
      )
      .join('');
    mdnsHostsListEl.hidden = false;
    for (const btn of mdnsHostsListEl.querySelectorAll('[data-mdns-idx]')) {
      btn.addEventListener('click', () => {
        const h = hosts[Number(btn.dataset.mdnsIdx)];
        if (!h) return;
        connUriEl.value = '';
        connHostEl.value = h.ip || '';
        connPortEl.value = String(h.httpsPort || 48443);
        connNameEl.value = h.hostName || h.hostId || h.ip || '';
        discoveredMeta = {
          ip: h.ip,
          udpPort: h.udpPort || 48444,
          certSha256: h.certSha256 || undefined,
        };
        if (String(h.ip || '').startsWith('127.')) connLoopbackChk.checked = true;
        connPinEl.focus();
        showToast(`已填入主机 ${h.hostName || h.ip}，请输入 6 位 PIN`);
      });
    }
  } catch (err) {
    connErrEl.textContent = `mDNS 扫描失败: ${err.message || String(err)}`;
    connErrEl.hidden = false;
  } finally {
    btnMdnsDiscover.disabled = false;
    btnMdnsDiscover.textContent = '扫描局域网设备 (mDNS)';
  }
});

btnConnect.addEventListener('click', () => startClientConnect());
btnDisconnectClient.addEventListener('click', async () => {
  await api.disconnectClient();
  showToast('已断开远控窗口');
});

document.getElementById('btn-refresh-nics-1').addEventListener('click', refreshNics);
document.getElementById('btn-refresh-nics-2').addEventListener('click', refreshNics);

api.onHostStateChanged(renderHostState);
api.onHostLog((entry) => {
  if (!Array.isArray(currentHostState.logs)) currentHostState.logs = [];
  currentHostState.logs.push(entry);
  renderLogs(currentHostState.logs);
});
api.onClientStateChanged(renderClientState);

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

(async () => {
  updateHostSettingsUi();
  await refreshNics();
  const [hostState, clientState] = await Promise.all([api.getHostState(), api.getClientState()]);
  renderHostState(hostState);
  renderClientState(clientState);
  if (api.platform === 'darwin' && typeof api.getPermissions === 'function') {
    api.getPermissions({ request: false })
      .then((perms) => {
        if (perms) {
          currentHostState.permissions = perms;
          renderDarwinPermissions(perms);
        }
      })
      .catch(() => {});
  }
  await refreshDevices();
})();
