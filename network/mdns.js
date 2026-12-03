import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { classifyIpv4Address, isVirtualAdapterMetadata } from './nic_classifier.js';

export const MDNS_SERVICE_TYPE = '_campusrdp._udp.local';
export const MDNS_MULTICAST_ADDR = '224.0.0.251';
export const MDNS_PORT = 5353;

const DNS_TYPE_A = 1;
const DNS_TYPE_PTR = 12;
const DNS_TYPE_TXT = 16;
const DNS_TYPE_SRV = 33;
const DNS_CLASS_IN = 1;

function encodeDnsName(name) {
  const clean = name.endsWith('.') ? name.slice(0, -1) : name;
  const labels = clean ? clean.split('.') : [];
  const parts = [];
  for (const label of labels) {
    const b = Buffer.from(label, 'utf8');
    if (b.length === 0 || b.length > 63) {
      throw new Error(`Invalid DNS label in "${name}": "${label}"`);
    }
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function decodeDnsName(buf, startOffset, maxEndOffset = buf.length) {
  const labels = [];
  const visited = new Set();
  let offset = startOffset;
  let endOffset = null;
  let jumps = 0;

  while (true) {
    const limit = endOffset === null ? maxEndOffset : buf.length;
    if (offset < 0 || offset >= limit) {
      const err = new Error(`DNS name offset out of bounds: ${offset}`);
      err.code = 'ERR_MALFORMED_DNS_POINTER';
      throw err;
    }
    const len = buf[offset];
    if (len === 0) {
      if (endOffset === null) endOffset = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= limit) {
        const err = new Error('Truncated DNS compression pointer');
        err.code = 'ERR_MALFORMED_DNS_POINTER';
        throw err;
      }
      if (endOffset === null) endOffset = offset + 2;
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (ptr >= buf.length || visited.has(ptr) || ++jumps > 16) {
        const err = new Error(`DNS pointer loop or invalid jump target: ${ptr}`);
        err.code = 'ERR_MALFORMED_DNS_POINTER';
        throw err;
      }
      visited.add(ptr);
      offset = ptr;
      continue;
    }
    if ((len & 0xc0) !== 0) {
      const err = new Error(`Unsupported DNS label flags: 0x${len.toString(16)}`);
      err.code = 'ERR_MALFORMED_DNS_POINTER';
      throw err;
    }
    const next = offset + 1 + len;
    if (next > limit) {
      const err = new Error('Truncated DNS label');
      err.code = 'ERR_MALFORMED_DNS_POINTER';
      throw err;
    }
    labels.push(buf.subarray(offset + 1, next).toString('utf8'));
    offset = next;
  }

  return { name: labels.join('.'), nextOffset: endOffset };
}

function encodeRecord(name, type, rclass, ttl, rdata) {
  const nameBuf = encodeDnsName(name);
  const meta = Buffer.allocUnsafe(10);
  meta.writeUInt16BE(type, 0);
  meta.writeUInt16BE(rclass, 2);
  meta.writeUInt32BE(ttl, 4);
  meta.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, meta, rdata]);
}

function encodeTxtRdata(entries) {
  const chunks = [];
  for (const entry of entries) {
    const b = Buffer.from(String(entry), 'utf8');
    if (b.length > 255) continue;
    chunks.push(Buffer.from([b.length]), b);
  }
  if (chunks.length === 0) chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function decodeTxtRdata(rdata) {
  const out = [];
  let i = 0;
  while (i < rdata.length) {
    const len = rdata[i++];
    if (i + len > rdata.length) break;
    out.push(rdata.subarray(i, i + len).toString('utf8'));
    i += len;
  }
  return out;
}

export function encodeMdnsQuery(service = MDNS_SERVICE_TYPE) {
  const header = Buffer.alloc(12, 0);
  header.writeUInt16BE(0, 0); // ID = 0 for mDNS
  header.writeUInt16BE(0x0000, 2); // Standard query
  header.writeUInt16BE(1, 4); // QDCOUNT = 1

  const qname = encodeDnsName(service);
  const qtail = Buffer.allocUnsafe(4);
  qtail.writeUInt16BE(DNS_TYPE_PTR, 0);
  qtail.writeUInt16BE(DNS_CLASS_IN, 2);
  return Buffer.concat([header, qname, qtail]);
}

export function encodeMdnsAnnouncement({
  hostId,
  hostName,
  ip,
  httpsPort = 48443,
  udpPort = 48444,
  ifIndex = 0,
  kind = 'ethernet',
  certSha256 = '',
  ttl = 120,
}) {
  if (!hostId || !net.isIPv4(ip)) {
    throw new Error('encodeMdnsAnnouncement requires valid hostId and IPv4 ip');
  }

  const safeId = String(hostId).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48);
  const instanceName = `${safeId}.${MDNS_SERVICE_TYPE}`;
  const targetHost = `${safeId}.local`;

  const header = Buffer.alloc(12, 0);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // Authoritative response
  header.writeUInt16BE(4, 6); // ANCOUNT = 4 (PTR + SRV + TXT + A)

  const ptrRdata = encodeDnsName(instanceName);
  const ptrRec = encodeRecord(MDNS_SERVICE_TYPE, DNS_TYPE_PTR, DNS_CLASS_IN, ttl, ptrRdata);

  const srvTarget = encodeDnsName(targetHost);
  const srvHead = Buffer.allocUnsafe(6);
  srvHead.writeUInt16BE(0, 0); // Priority
  srvHead.writeUInt16BE(0, 2); // Weight
  srvHead.writeUInt16BE(Number(httpsPort), 4);
  const srvRec = encodeRecord(
    instanceName,
    DNS_TYPE_SRV,
    DNS_CLASS_IN | 0x8000,
    ttl,
    Buffer.concat([srvHead, srvTarget])
  );

  // Explicitly NEVER include `pin` in mDNS TXT records
  const txtEntries = [
    'v=1',
    `hostId=${hostId}`,
    `hostName=${hostName || hostId}`,
    `httpsPort=${httpsPort}`,
    `udpPort=${udpPort}`,
    `ifIndex=${ifIndex}`,
    `kind=${kind}`,
    `certSha256=${certSha256}`,
  ];
  const txtRec = encodeRecord(
    instanceName,
    DNS_TYPE_TXT,
    DNS_CLASS_IN | 0x8000,
    ttl,
    encodeTxtRdata(txtEntries)
  );

  const aRdata = Buffer.from(ip.split('.').map(Number));
  const aRec = encodeRecord(targetHost, DNS_TYPE_A, DNS_CLASS_IN | 0x8000, ttl, aRdata);

  return Buffer.concat([header, ptrRec, srvRec, txtRec, aRec]);
}

export function decodeMdnsPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    const err = new Error('Packet shorter than 12-byte DNS header');
    err.code = 'ERR_MALFORMED_DNS_PACKET';
    throw err;
  }

  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);

  let offset = 12;
  const questions = [];
  for (let i = 0; i < qdCount; i += 1) {
    const qname = decodeDnsName(buf, offset);
    offset = qname.nextOffset;
    if (offset + 4 > buf.length) {
      const err = new Error('Truncated DNS question');
      err.code = 'ERR_MALFORMED_DNS_POINTER';
      throw err;
    }
    const qtype = buf.readUInt16BE(offset);
    const qclass = buf.readUInt16BE(offset + 2);
    offset += 4;
    questions.push({ name: qname.name, type: qtype, class: qclass & 0x7fff });
  }

  const records = [];
  const totalRr = anCount + nsCount + arCount;
  for (let i = 0; i < totalRr; i += 1) {
    const rname = decodeDnsName(buf, offset);
    offset = rname.nextOffset;
    if (offset + 10 > buf.length) {
      const err = new Error('Truncated DNS resource record header');
      err.code = 'ERR_MALFORMED_DNS_POINTER';
      throw err;
    }
    const type = buf.readUInt16BE(offset);
    const rclass = buf.readUInt16BE(offset + 2) & 0x7fff;
    const ttl = buf.readUInt32BE(offset + 4);
    const rdlength = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdlength > buf.length) {
      const err = new Error('Truncated DNS resource record rdata');
      err.code = 'ERR_MALFORMED_DNS_POINTER';
      throw err;
    }
    const rdataEnd = offset + rdlength;
    const rdata = buf.subarray(offset, rdataEnd);
    let value = null;
    if (type === DNS_TYPE_PTR) {
      value = decodeDnsName(buf, offset, rdataEnd).name;
    } else if (type === DNS_TYPE_A && rdlength === 4) {
      value = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
    } else if (type === DNS_TYPE_TXT) {
      value = decodeTxtRdata(rdata);
    } else if (type === DNS_TYPE_SRV && rdlength >= 6) {
      const priority = rdata.readUInt16BE(0);
      const weight = rdata.readUInt16BE(2);
      const port = rdata.readUInt16BE(4);
      const target = decodeDnsName(buf, offset + 6, rdataEnd).name;
      value = { priority, weight, port, target };
    }
    offset += rdlength;
    records.push({ name: rname.name, type, class: rclass, ttl, value });
  }

  let parsedService = null;
  const ptrRec = records.find((r) => r.type === DNS_TYPE_PTR && r.name === MDNS_SERVICE_TYPE);
  if (ptrRec) {
    const instanceName = ptrRec.value;
    const srvRec = records.find((r) => r.type === DNS_TYPE_SRV && r.name === instanceName);
    const txtRec = records.find((r) => r.type === DNS_TYPE_TXT && r.name === instanceName);
    const aRec = srvRec
      ? records.find((r) => r.type === DNS_TYPE_A && r.name === srvRec.value?.target)
      : records.find((r) => r.type === DNS_TYPE_A);

    const txtMap = {};
    for (const kv of txtRec?.value || []) {
      const eq = kv.indexOf('=');
      if (eq > 0) txtMap[kv.slice(0, eq)] = kv.slice(eq + 1);
    }

    const parsePortOrNull = (raw) => {
      if (raw === undefined || raw === null || raw === '') return null;
      const s = String(raw).trim();
      if (!/^\d+$/.test(s)) return null;
      const n = Number(s);
      return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
    };
    const parseNonNegIntOrNull = (raw) => {
      if (raw === undefined || raw === null || raw === '') return null;
      const s = String(raw).trim();
      if (!/^\d+$/.test(s)) return null;
      const n = Number(s);
      return Number.isSafeInteger(n) ? n : null;
    };

    const srvPort = parsePortOrNull(srvRec?.value?.port);
    const txtHttpsPort = txtMap.httpsPort !== undefined ? parsePortOrNull(txtMap.httpsPort) : srvPort;

    parsedService = {
      service: MDNS_SERVICE_TYPE,
      instanceName,
      hostId: txtMap.hostId || null,
      hostName: txtMap.hostName || null,
      ip: aRec?.value || null,
      httpsPort: txtHttpsPort,
      udpPort: parsePortOrNull(txtMap.udpPort),
      ifIndex: parseNonNegIntOrNull(txtMap.ifIndex),
      kind: txtMap.kind || null,
      certSha256: txtMap.certSha256 || null,
    };
  }

  return {
    id,
    flags,
    isResponse: (flags & 0x8000) !== 0,
    questions,
    records,
    parsedService,
  };
}

export function createMdnsService({
  nics = [],
  allowLoopback = false,
  allowCgnat = false,
  allowWan = false,
  port = MDNS_PORT,
  multicastAddress = MDNS_MULTICAST_ADDR,
  multicastLoopback = false,
} = {}) {
  const emitter = new EventEmitter();
  const activeSockets = [];
  const diagnostics = [];

  const acceptedNics = [];
  for (const nic of nics) {
    const ip = nic?.ipv4 ?? nic?.ip;
    const cls = classifyIpv4Address(ip, { allowLoopback, allowCgnat, allowWan });
    if (!cls.allowed) {
      diagnostics.push({ nic: ip || null, status: 'skipped', reason: cls.reason });
      continue;
    }
    const isLoopback = cls.category === 'loopback';
    if (!(allowLoopback && isLoopback) && isVirtualAdapterMetadata(nic)) {
      diagnostics.push({ nic: ip || nic?.name || null, status: 'skipped', reason: 'VIRTUAL_ADAPTER' });
      continue;
    }
    acceptedNics.push({ ...nic, ipv4: ip });
  }

  let started = false;

  async function start() {
    if (started) return { activeCount: activeSockets.length, diagnostics: [...diagnostics] };
    started = true;

    for (const nic of acceptedNics) {
      await new Promise((resolve) => {
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        let settled = false;
        const done = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        sock.once('error', (err) => {
          diagnostics.push({
            nic: nic.ipv4,
            ifIndex: nic.ifIndex,
            status: 'degraded',
            error: err.message,
            code: err.code,
          });
          try {
            sock.close();
          } catch {
            // ignore
          }
          done();
        });

        sock.bind(port, nic.ipv4, () => {
          try {
            sock.setMulticastInterface(nic.ipv4);
            sock.addMembership(multicastAddress, nic.ipv4);
            sock.setMulticastTTL(255);
            sock.setMulticastLoopback(Boolean(multicastLoopback));
            if (typeof sock.unref === 'function') sock.unref();

            sock.on('message', (msg, rinfo) => {
              try {
                const decoded = decodeMdnsPacket(msg);
                if (decoded.isResponse && decoded.parsedService) {
                  const ipCls = classifyIpv4Address(decoded.parsedService.ip, {
                    allowLoopback,
                    allowCgnat,
                    allowWan,
                  });
                  if (!ipCls.allowed) return;
                  emitter.emit('discovered', {
                    ...decoded.parsedService,
                    receivedOnNic: nic.ipv4,
                    rinfo,
                  });
                } else if (!decoded.isResponse) {
                  emitter.emit('query', { questions: decoded.questions, nic: nic.ipv4, rinfo });
                }
              } catch {
                // Ignore malformed packets on LAN
              }
            });

            activeSockets.push({ nic, sock });
            diagnostics.push({
              nic: nic.ipv4,
              ifIndex: nic.ifIndex,
              status: 'active',
              boundPort: sock.address().port,
            });
          } catch (err) {
            diagnostics.push({
              nic: nic.ipv4,
              ifIndex: nic.ifIndex,
              status: 'degraded',
              error: err.message,
              code: err.code,
            });
            try {
              sock.close();
            } catch {
              // ignore
            }
          }
          done();
        });
      });
    }

    return { activeCount: activeSockets.length, diagnostics: [...diagnostics] };
  }

  function announce(hostMeta) {
    let sentCount = 0;
    for (const { nic, sock } of activeSockets) {
      try {
        const pkt = encodeMdnsAnnouncement({
          ...hostMeta,
          ip: hostMeta.ip || nic.ipv4,
          ifIndex: hostMeta.ifIndex ?? nic.ifIndex,
          kind: hostMeta.kind ?? nic.kind ?? (nic.isWireless ? 'wifi' : 'ethernet'),
        });
        sock.send(pkt, port, multicastAddress);
        sentCount += 1;
      } catch (err) {
        diagnostics.push({
          nic: nic.ipv4,
          status: 'degraded',
          error: `announce send failed: ${err.message}`,
        });
      }
    }
    return sentCount;
  }

  function query(service = MDNS_SERVICE_TYPE) {
    const pkt = encodeMdnsQuery(service);
    let sentCount = 0;
    for (const { nic, sock } of activeSockets) {
      try {
        sock.send(pkt, port, multicastAddress);
        sentCount += 1;
      } catch (err) {
        diagnostics.push({
          nic: nic.ipv4,
          status: 'degraded',
          error: `query send failed: ${err.message}`,
        });
      }
    }
    return sentCount;
  }

  async function stop() {
    const toClose = activeSockets.splice(0, activeSockets.length);
    await Promise.all(
      toClose.map(
        ({ sock }) =>
          new Promise((resolve) => {
            try {
              sock.close(() => resolve());
            } catch {
              resolve();
            }
          })
      )
    );
    started = false;
  }

  return Object.assign(emitter, {
    start,
    announce,
    query,
    stop,
    getDiagnostics: () => [...diagnostics],
    getActiveNics: () => activeSockets.map((s) => s.nic),
  });
}
