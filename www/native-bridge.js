/* ============================================================================
 * AutoDiag Pro — Native BLE bridge (Capacitor)
 * ----------------------------------------------------------------------------
 * Why this file exists
 * ---------------------
 * The web version of AutoDiag Pro talks to an ELM327 adapter with
 * Web Bluetooth (navigator.bluetooth). iPhone Safari does NOT support
 * Web Bluetooth at all, so on an iPhone the web app can never connect
 * over Bluetooth. This bridge runs only inside the Capacitor native
 * app, where CoreBluetooth (iOS) / Android BLE is exposed through the
 * @capacitor-community/bluetooth-le plugin as
 * window.Capacitor.Plugins.BluetoothLe. It speaks the real ELM327
 * AT-command protocol over a BLE UART service, so the app can read
 * stored fault codes (Mode 03), clear them (Mode 04) and poll live
 * data (Mode 01 PIDs) on an iPhone.
 *
 * Design notes
 * ------------
 * - No bundler: the bridge uses the raw plugin object
 *   (window.Capacitor.Plugins.BluetoothLe), not the BleClient wrapper
 *   class, so it works as a plain <script> in the single-file app.
 *   (BleClient only wraps these same plugin calls; short UUIDs are
 *   expanded to full 128-bit form here, as BleClient does.)
 * - It OVERRIDES the web app's connectAdapter / readCodes /
 *   clearCodes / disconnectAdapter globals only when running natively
 *   (window.Capacitor.isNativePlatform()). On the web the original
 *   Web Bluetooth / WiFi code is untouched.
 * - UART profiles are tried in order. Verified UUIDs:
 *     Vgate iCar Pro 2S : service 18F0, notify 2AF0, write 2AF1
 *       (Home Assistant community report: SERVICE_UUID
 *       000018f0-0000-1000-8000-00805f9b34fb, read 00002af0…,
 *       write 00002af1…)
 *     ELM327 BLE clones: service FFF0, notify FFF1, write FFF2
 *     ELM327 BLE clones: service FFE0, notify FFE1, write FFE2
 *     Nordic UART       : service 6E400001-…, notify …0003, write …0002
 *   If none matches, the bridge falls back to a heuristic: any
 *   characteristic that can both write and notify.
 * - The web app's WiFi path (WebSocket to ws://IP:35000) is NOT
 *   fixed here: a real WiFi ELM327 speaks raw TCP, not WebSocket,
 *   so that path remains unproven. BLE is the iPhone path.
 * - Pure helpers (parseDtcResponse, parsePid, toFullUUID, …) are
 *   exported for Node tests: `module.exports = …` when available.
 * ========================================================================== */
(function () {
  'use strict';

  /* ------------------------- pure helpers (testable) --------------------- */

  /** Expand a 16-bit / 32-bit short UUID to full 128-bit Bluetooth form. */
  function toFullUUID(u) {
    u = String(u).trim();
    if (u.indexOf('-') !== -1) return u.toLowerCase();
    if (/^[0-9a-fA-F]{4}$/.test(u)) return ('0000' + u.toLowerCase() + '-0000-1000-8000-00805f9b34fb');
    if (/^[0-9a-fA-F]{8}$/.test(u)) return (u.toLowerCase() + '-0000-1000-8000-00805f9b34fb');
    return u.toLowerCase();
  }

  /** Known BLE-UART profiles, in the order they are tried. */
  var UART_PROFILES = [
    { name: 'Vgate iCar Pro 2S', service: '18F0', notify: '2AF0', write: '2AF1' },
    { name: 'ELM327 BLE (FFF0)', service: 'FFF0', notify: 'FFF1', write: 'FFF2' },
    { name: 'ELM327 BLE (FFE0)', service: 'FFE0', notify: 'FFE1', write: 'FFE2' },
    { name: 'Nordic UART', service: '6E400001-B5A3-F393-E0A9-E50E24DCCA9E',
      notify: '6E400003-B5A3-F393-E0A9-E50E24DCCA9E', write: '6E400002-B5A3-F393-E0A9-E50E24DCCA9E' }
  ];

  /**
   * Decode a Mode 03 response into DTC strings.
   * Raw example (spaces removed): "430201710420"  ->  ["P0171","P0420"]
   * "4300" -> []. Handles echo, "SEARCHING...", "NO DATA", "?" and ">".
   */
  function parseDtcResponse(raw) {
    if (!raw) return [];
    var s = String(raw).toUpperCase().replace(/SEARCHING\.\.\./g, '').replace(/[>\s]/g, '');
    if (s.indexOf('NODATA') !== -1 || s === '?' || s === '') return [];
    var i = s.indexOf('43');
    if (i < 0) return [];
    var hex = s.slice(i + 2);
    if (hex.length < 2) return [];
    var count = parseInt(hex.slice(0, 2), 16);
    var codes = [];
    var letters = ['P', 'C', 'B', 'U'];
    for (var n = 0; n < count; n++) {
      var b1 = parseInt(hex.slice(2 + n * 4, 4 + n * 4), 16);
      var b2 = parseInt(hex.slice(4 + n * 4, 6 + n * 4), 16);
      if (isNaN(b1) || isNaN(b2)) break;
      if (b1 === 0 && b2 === 0) continue;
      var type = letters[(b1 >> 6) & 0x03];
      var d1 = (b1 >> 4) & 0x03;
      var d2 = b1 & 0x0f;
      var d3 = (b2 >> 4) & 0x0f;
      var d4 = b2 & 0x0f;
      codes.push(type + d1 + d2.toString(16).toUpperCase() + d3.toString(16).toUpperCase() + d4.toString(16).toUpperCase());
    }
    return codes;
  }

  /**
   * Decode one Mode 01 PID response.
   * pid: '0C' RPM, '0D' speed km/h, '05' coolant °C, '42' voltage V.
   * bytes: array of data bytes after the "41 <pid>" header.
   * Returns a number, or null when the bytes are missing/invalid.
   */
  function parsePid(pid, bytes) {
    if (!bytes || bytes.length === 0) return null;
    var A = bytes[0], B = bytes.length > 1 ? bytes[1] : 0;
    if (pid === '0C') return ((A * 256) + B) / 4;          // RPM
    if (pid === '0D') return A;                            // km/h
    if (pid === '05') return A - 40;                        // °C
    if (pid === '42') return ((A * 256) + B) / 1000;       // V
    return null;
  }

  /** Parse a "41 0C 1A F8" style hex string into { pid, bytes }. */
  function parseMode01(raw) {
    if (!raw) return null;
    var s = String(raw).toUpperCase().replace(/[>\s]/g, '');
    var i = s.indexOf('41');
    if (i < 0 || s.length < i + 6) return null;
    var pid = s.slice(i + 2, i + 4);
    var bytes = [];
    for (var p = i + 4; p + 1 < s.length; p += 2) {
      var v = parseInt(s.slice(p, p + 2), 16);
      if (isNaN(v)) break;
      bytes.push(v);
    }
    return { pid: pid, bytes: bytes };
  }

  /** Strip an ELM327 command echo + prompt from a raw frame. */
  function cleanFrame(raw, cmd) {
    var s = String(raw || '');
    s = s.replace(/\r/g, '\n');
    var lines = s.split('\n').map(function (l) { return l.trim(); })
      .filter(function (l) { return l !== '' && l !== '>' && l !== 'SEARCHING...'; });
    if (cmd && lines.length && lines[0].toUpperCase() === cmd.toUpperCase()) lines.shift();
    return lines.join(' ');
  }

  var EXPORTS = { toFullUUID: toFullUUID, UART_PROFILES: UART_PROFILES,
    parseDtcResponse: parseDtcResponse, parsePid: parsePid,
    parseMode01: parseMode01, cleanFrame: cleanFrame };
  if (typeof module !== 'undefined' && module.exports) module.exports = EXPORTS;

  /* ------------------------- native-only section ------------------------- */
  if (typeof window === 'undefined') return;
  var Cap = window.Capacitor;
  if (!Cap || typeof Cap.isNativePlatform !== 'function' || !Cap.isNativePlatform()) {
    return; // Web build: leave the original Web Bluetooth / WiFi code alone.
  }
  var BLE = (Cap.Plugins || {}).BluetoothLe;
  if (!BLE) return;

  /* The web app's log() does el.textContent += ... on #log — and #log
   * CONTAINS the #btSupport span, so every log() call destroys that
   * span (a pre-existing bug in the web build). Patch log() to append a
   * text node instead, so the Bluetooth status line survives. */
  try {
    var _logEl = document.getElementById('log');
    if (_logEl) {
      window.log = function (m) {
        _logEl.appendChild(document.createTextNode('\n' + m));
        _logEl.scrollTop = _logEl.scrollHeight;
      };
    }
  } catch (e) { /* non-fatal */ }

  var log = window.log || function () {};
  var t = window.t || function (ar, en) { return en; };

  /* TextEncoder/TextDecoder exist in WKWebView; fall back to plain ASCII
   * (ELM327 traffic is ASCII) so the bridge also works in older shells. */
  function encodeAscii(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
    var a = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0x7f;
    return a;
  }
  function decodeAscii(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  var deviceId = null, deviceName = '';
  var uart = null;              // { name, service, notify, write }
  var rxBuffer = '';
  var pending = null;           // { cmd, resolve, reject, timer }
  var cmdQueue = Promise.resolve();
  var liveTimer = null;
  var liveData = { rpm: 0, speed: 0, coolant: 0, batt: 0 };
  var nativeConnected = false;

  function isNativeConnected() { return nativeConnected; }

  /* ---- low-level BLE plumbing ---- */

  function onRxText(text) {
    rxBuffer += text;
    var idx;
    while ((idx = rxBuffer.indexOf('>')) !== -1) {
      var frame = rxBuffer.slice(0, idx);
      rxBuffer = rxBuffer.slice(idx + 1);
      if (pending) {
        var p = pending; pending = null;
        clearTimeout(p.timer);
        p.resolve(cleanFrame(frame, p.cmd));
      }
    }
  }

  function writeRaw(text) {
    var dv = encodeAscii(text);
    var opts = { deviceId: deviceId, service: toFullUUID(uart.service),
      characteristic: toFullUUID(uart.write), value: dv };
    return BLE.write(opts).catch(function () {
      return BLE.writeWithoutResponse(opts); // some adapters reject write-with-response
    });
  }

  /** Send one ELM327 command, resolve with the cleaned response frame. */
  function sendCommand(cmd, timeoutMs) {
    timeoutMs = timeoutMs || 5000;
    cmdQueue = cmdQueue.catch(function () {}).then(function () {
      return new Promise(function (resolve, reject) {
        pending = { cmd: cmd, resolve: resolve, reject: reject,
          timer: setTimeout(function () {
            if (pending && pending.cmd === cmd) { pending = null; reject(new Error('timeout: ' + cmd)); }
          }, timeoutMs) };
        writeRaw(cmd + '\r').catch(function (e) {
          if (pending && pending.cmd === cmd) { clearTimeout(pending.timer); pending = null; reject(e); }
        });
      });
    });
    return cmdQueue;
  }

  /** Find the BLE-UART service/characteristics on the connected device. */
  function findUart(services) {
    // 1) Known profiles first.
    for (var i = 0; i < UART_PROFILES.length; i++) {
      var p = UART_PROFILES[i];
      var svc = (services || []).find(function (s) { return toFullUUID(s.uuid) === toFullUUID(p.service); });
      if (svc) {
        var hasN = (svc.characteristics || []).some(function (c) { return toFullUUID(c.uuid) === toFullUUID(p.notify); });
        var hasW = (svc.characteristics || []).some(function (c) { return toFullUUID(c.uuid) === toFullUUID(p.write); });
        if (hasN && hasW) return p;
      }
    }
    // 2) Heuristic: any characteristic pair that can write AND notify.
    for (var j = 0; j < (services || []).length; j++) {
      var s2 = services[j];
      var chars = s2.characteristics || [];
      var w = chars.find(function (c) {
        var pr = c.properties || {};
        return pr.write || pr.writeWithoutResponse;
      });
      var n = chars.find(function (c) {
        var pr = c.properties || {};
        return pr.notify || pr.indicate;
      });
      if (w && n) return { name: 'Generic BLE UART', service: s2.uuid, notify: n.uuid, write: w.uuid };
    }
    return null;
  }

  /** ELM327 init sequence. Throws on failure. */
  async function initElm() {
    await sendCommand('ATZ', 3000);            // reset
    await new Promise(function (r) { setTimeout(r, 800); });
    await sendCommand('ATE0');                 // echo off
    await sendCommand('ATL0');                 // linefeeds off
    await sendCommand('ATS0');                 // spaces off
    await sendCommand('ATH0');                 // headers off
    var proto = await sendCommand('ATSP0', 10000); // auto protocol
    var ok = await sendCommand('0100', 10000);     // supported PIDs 01-20
    if (/UNABLE|NO DATA|ERROR/i.test(ok) && /UNABLE|NO DATA|ERROR/i.test(proto)) {
      throw new Error('ECU did not answer (check ignition is ON)');
    }
  }

  /* ---- live data polling (Mode 01) ---- */

  function pollOnce() {
    if (!nativeConnected) return Promise.resolve();
    return sendCommand('010C', 4000).then(function (r) {
      var p = parseMode01(r);
      if (p && p.pid === '0C') { var v = parsePid('0C', p.bytes); if (v !== null) liveData.rpm = v; }
      return sendCommand('010D', 4000);
    }).then(function (r) {
      var p = parseMode01(r);
      if (p && p.pid === '0D') { var v = parsePid('0D', p.bytes); if (v !== null) liveData.speed = v; }
      return sendCommand('0105', 4000);
    }).then(function (r) {
      var p = parseMode01(r);
      if (p && p.pid === '05') { var v = parsePid('05', p.bytes); if (v !== null) liveData.coolant = v; }
      return sendCommand('0142', 4000);
    }).then(function (r) {
      var p = parseMode01(r);
      if (p && p.pid === '42') { var v = parsePid('42', p.bytes); if (v !== null) liveData.batt = v; }
      if (typeof window.setLive === 'function') window.setLive(liveData);
    }).catch(function () { /* one failed poll is not fatal; next tick retries */ });
  }

  /* ---- overrides of the web app's connection functions ---- */

  var origConnect = window.connectAdapter;
  var origRead = window.readCodes;
  var origClear = window.clearCodes;
  var origDisconnect = window.disconnectAdapter;

  async function connectNativeBle() {
    try {
      log(t('جارٍ تهيئة البلوتوث الأصلي…', 'Initialising native Bluetooth…'));
      await BLE.initialize();
      var svcUuids = UART_PROFILES.map(function (p) { return toFullUUID(p.service); });
      var dev = await BLE.requestDevice({ services: svcUuids });
      deviceId = dev.deviceId;
      deviceName = dev.name || deviceId;
      log(t('تم العثور على: ', 'Found: ') + deviceName);
      await BLE.connect({ deviceId: deviceId }, function () {
        nativeConnected = false;
        if (typeof window.setConn === 'function') window.setConn(false, t('غير متصل', 'Disconnected'));
        log(t('انقطع الاتصال بالمحول', 'Adapter disconnected'));
      });
      var services = await BLE.getServices({ deviceId: deviceId });
      uart = findUart(services.services || services);
      if (!uart) throw new Error('No BLE UART service found on this adapter');
      log(t('المحول: ', 'Adapter: ') + uart.name);
      var key = 'notification|' + deviceId + '|' + toFullUUID(uart.service) + '|' + toFullUUID(uart.notify);
      await BLE.addListener(key, function (ev) {
        try {
          var v = ev && ev.value;
          if (typeof v === 'string') { onRxText(v); return; }
          // Duck-type the bytes: the plugin may hand back a DataView /
          // ArrayBuffer from another realm, where instanceof checks fail.
          var bytes = null;
          if (v && typeof v.byteLength === 'number') {
            bytes = new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength);
          } else if (v && v.buffer && typeof v.buffer.byteLength === 'number') {
            bytes = new Uint8Array(v.buffer);
          }
          if (bytes) onRxText(decodeAscii(bytes));
        } catch (e) { /* ignore malformed notification */ }
      });
      await BLE.startNotifications({ deviceId: deviceId,
        service: toFullUUID(uart.service), characteristic: toFullUUID(uart.notify) });
      await initElm();
      nativeConnected = true;
      if (typeof window.setConn === 'function') window.setConn(true, t('متصل (BLE)', 'Connected (BLE)'));
      log(t('تم الاتصال بالمحوّل — جاهز لقراءة الأكواد.', 'Adapter connected — ready to read codes.'));
      if (liveTimer) clearInterval(liveTimer);
      liveTimer = setInterval(pollOnce, 2000);
      pollOnce();
    } catch (e) {
      nativeConnected = false;
      log(t('فشل الاتصال: ', 'Connection failed: ') + (e && e.message ? e.message : e));
      if (typeof window.alert === 'function') {
        window.alert(t('تعذّر الاتصال بالمحول: ', 'Could not connect to the adapter: ') + (e && e.message ? e.message : e));
      }
    }
  }

  window.connectAdapter = function () {
    if (window.getConnType && window.getConnType() === 'wifi') { return origConnect ? origConnect() : null; }
    return connectNativeBle();
  };

  window.readCodes = function () {
    if (window.demo) return origRead ? origRead() : null; // demo mode keeps its own path
    if (!nativeConnected) {
      if (typeof window.alert === 'function') window.alert(t('اتصل بالمحول أولًا أو شغّل الوضع التجريبي.', 'Connect the adapter first or start Demo Mode.'));
      return;
    }
    log(t('جارٍ قراءة أكواد الأعطال (Mode 03)…', 'Reading fault codes (Mode 03)…'));
    sendCommand('03', 10000).then(function (r) {
      var codes = parseDtcResponse(r);
      window.currentCodes = codes;
      if (typeof window.renderCodes === 'function') window.renderCodes();
      log(t('الأكواد المقروءة: ', 'Codes read: ') + (codes.length ? codes.join(', ') : t('لا توجد أكواد', 'none')));
    }).catch(function (e) {
      log(t('فشلت قراءة الأكواد: ', 'Code read failed: ') + (e && e.message ? e.message : e));
    });
  };

  window.clearCodes = function () {
    if (!nativeConnected) return origClear ? origClear() : null;
    if (!window.currentCodes || !window.currentCodes.length) {
      if (typeof window.alert === 'function') window.alert(t('لا توجد أكواد لمسحها.', 'No codes to clear.'));
      return;
    }
    if (typeof window.confirm === 'function' &&
        !window.confirm(t('تحذير: سيتم مسح أكواد الأعطال ولمبة المحرك. تأكد أنك أصلحت السبب. متابعة؟',
          'Warning: fault codes and the check-engine light will be cleared. Make sure the cause is fixed. Continue?'))) return;
    sendCommand('04', 10000).then(function () {
      window.currentCodes = [];
      if (typeof window.renderCodes === 'function') window.renderCodes();
      log(t('تم مسح الأكواد', 'Codes cleared'));
    }).catch(function (e) {
      log(t('فشل مسح الأكواد: ', 'Clear failed: ') + (e && e.message ? e.message : e));
    });
  };

  window.disconnectAdapter = function () {
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
    if (deviceId) {
      var id = deviceId; deviceId = null; nativeConnected = false;
      BLE.disconnect({ deviceId: id }).catch(function () {});
    }
    if (window.demo) return origDisconnect ? origDisconnect() : null;
    if (typeof window.setConn === 'function') window.setConn(false, t('غير متصل', 'Disconnected'));
    log(t('تم الفصل', 'Disconnected'));
  };

  /* ---- native UI hints ---- */
  try {
    var bt = document.getElementById('btSupport');
    if (bt) bt.textContent = t('مدعوم — بلوتوث أصلي (آيفون/أندرويد)', 'Supported — native Bluetooth (iPhone/Android)');
    // The static note in the web build says WiFi is the iPhone path; in
    // the native app BLE is the iPhone path. Rewrite that note in place.
    var notes = document.querySelectorAll('p.mut');
    for (var ni = 0; ni < notes.length; ni++) {
      if (notes[ni].textContent.indexOf('سفاري') !== -1 || notes[ni].textContent.indexOf('Safari') !== -1) {
        notes[ni].textContent = t('ملاحظة: في هذا التطبيق البلوتوث يعمل على الآيفون عبر BLE الأصلي — اختر بلوتوث واضغط اتصال.',
          'Note: in this app Bluetooth works on iPhone via native BLE — choose Bluetooth and press Connect.');
        notes[ni].setAttribute('data-ar', 'ملاحظة: في هذا التطبيق البلوتوث يعمل على الآيفون عبر BLE الأصلي — اختر بلوتوث واضغط اتصال.');
        notes[ni].setAttribute('data-en', 'Note: in this app Bluetooth works on iPhone via native BLE — choose Bluetooth and press Connect.');
      }
    }
    log(t('وضع التطبيق الأصلي: البلوتوث يعمل على الآيفون عبر BLE.', 'Native app mode: Bluetooth works on iPhone via BLE.'));
  } catch (e) { /* UI not ready yet; non-fatal */ }

  window.__autoDiagNative = {
    isNativeConnected: isNativeConnected,
    sendCommand: sendCommand,
    parseDtcResponse: parseDtcResponse,
    parseMode01: parseMode01,
    parsePid: parsePid,
    uartProfile: function () { return uart; }
  };
})();
