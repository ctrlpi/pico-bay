const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { after, before, describe, test } = require('node:test');
const zlib = require('node:zlib');

const PROJECT_DIR = path.resolve(__dirname, '..');
const viewer = require('../pico-bay.js');
// The MCP key file the HTTP tests use, never the real ~/.ctrlpi/pico-bay-config.json.
const MCP_CONFIG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-mcp-')), 'pico-bay-config.json');
const DEFAULT_KEY = { 'Api-Key': 'your-mcp-key' };

function makeZipEntry(name, content, deflate = false) {
  const nameBuf = Buffer.from(name);
  const data = Buffer.from(content);
  const packed = deflate ? zlib.deflateRawSync(data) : data;
  const method = deflate ? 8 : 0;
  const crc = viewer.crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);

  const centralOffset = local.length + nameBuf.length + packed.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBuf.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, nameBuf, packed, central, nameBuf, eocd]);
}

function firmwareInfo(firmware, readOnly) {
  const label = firmware === 'circuitpython' ? 'CircuitPython' : 'MicroPython';
  return {
    dev: '/dev/test-' + firmware,
    ok: true,
    firmware,
    firmwareLabel: label,
    readOnly,
    capabilities: { read: true, write: !readOnly, run: true, console: true },
    machine: 'Test Board',
    release: '1.0.0',
    uid: firmware + '-uid',
    label: 'Test Board',
    serial: '-uid',
  };
}

function fakePort(info) {
  return {
    info,
    calls: [],
    fd: null,
    probePromise: null,
    async command(fn) { return fn(this); },
    async releaseNow() {},
    async write(data) { this.calls.push(data); },
    _close() { this.fd = null; },
    async exec(code) {
      this.calls.push(code);
      if (code.includes("print('PVF'")) {
        return { out: 'PVF 0 7 0 code.py\r\n', err: '' };
      }
      if (code.includes("print('PVD'")) {
        return { out: 'PVD7072696e74283129\r\n', err: '' };
      }
      return { out: 'ok\r\n', err: '' };
    },
    _emit() {},
  };
}

describe('serial discovery', () => {
  test('discovers macOS USB modem and USB serial callout ports, and Linux USB ports', t => {
    t.mock.method(fs, 'readdirSync', directory => {
      assert.equal(directory, '/dev');
      return [
        'cu.usbserial-110', 'cu.usbmodem123',
        'tty.usbserial-110', 'tty.usbmodem123',
        'cu.Bluetooth-Incoming-Port', 'cu.debug-console',
        'ttyUSB0', 'ttyACM0', 'ttyS0',
      ];
    });
    assert.deepEqual(viewer.listDevs('darwin'), [
      '/dev/cu.usbmodem123', '/dev/cu.usbserial-110',
    ]);
    assert.deepEqual(viewer.listDevs('linux'), ['/dev/ttyACM0', '/dev/ttyUSB0']);
  });
});

describe('ESP ROM detection', () => {
  after(() => viewer._test.clearDevices());

  test('selects native USB reset for C3/S3/C6 while preserving external UART reset', () => {
    for (const machine of ['ESP32C3 module with ESP32-C3', 'ESP32-S3', 'ESP32-C6', 'ESP32C6 module with ESP32C6']) {
      for (const dev of ['/dev/cu.usbmodem101', '/dev/ttyACM0', 'COM7']) {
        assert.equal(viewer.espResetStrategies({ machine }, dev)[0], 'usb-jtag');
        assert.ok(viewer.espResetStrategies({ machine }, dev).includes('classic'));
      }
      assert.equal(viewer.espResetStrategies({ machine }, '/dev/ttyUSB0')[0], 'tight');
    }
    assert.equal(viewer.espResetStrategies({ machine: 'ESP32' }, '/dev/cu.usbserial-0001')[0], 'tight');
    assert.equal(viewer.espResetStrategies({ machine: 'ESP32' }, 'COM7')[0], 'tight');
  });

  function makeEspImage(chipId, content = Buffer.from('pico-bay ESP firmware test')) {
    const cursor = 24 + 8 + content.length;
    const checksumOffset = Math.ceil((cursor + 1) / 16) * 16 - 1;
    const image = Buffer.alloc(checksumOffset + 33);
    image[0] = 0xe9;
    image[1] = 1;
    image[3] = 0x20;
    image.writeUInt16LE(chipId, 12);
    image.writeUInt32LE(0x3f400020, 24);
    image.writeUInt32LE(content.length, 28);
    content.copy(image, 32);
    image[checksumOffset] = viewer.espChecksum(content);
    return image;
  }

  function withPartitionTable(image, firmware, entries) {
    const tableOffset = 0x8000 - firmware.offset;
    const combined = Buffer.alloc(Math.max(image.length, tableOffset + 0x1000), 0xff);
    image.copy(combined);
    entries.forEach((entry, index) => {
      const offset = tableOffset + index * 32;
      combined.writeUInt16LE(0x50aa, offset);
      combined.writeUInt32LE(entry.offset, offset + 4);
      combined.writeUInt32LE(entry.size, offset + 8);
      combined.fill(0, offset + 12, offset + 28);
      Buffer.from(entry.label || '', 'ascii').copy(combined, offset + 12, 0, 16);
    });
    return combined;
  }

  function romPort({ modernId, magic = 0x00f01d83, denyMac = false, stub = false, syncValue = 0x20120707,
    allowFlash = false, flashedMd5 = '', securityFlags = 0, flashCryptCount = 0, flashFailures = 0,
    refuseReboot = false, silentReboot = false, storageOffset = 0, storageMd5 = '' } = {}) {
    const port = viewer.getPort('/dev/test-esp-' + Math.random());
    const requests = [];
    port._open = () => {};
    port._close = () => {};
    port._enterRaw = async () => { throw new Error('not a Python REPL'); };
    port.write = async wire => {
      const request = viewer.espSlipDecode(Buffer.from(wire, 'binary').subarray(1, -1));
      requests.push(request);
      assert.equal(request[0], 0);
      assert.equal(request.readUInt16LE(2), request.length - 8);
      const opcode = request[1];
      assert.ok((allowFlash ? [2, 3, 4, 8, 10, 11, 13, 16, 17, 18, 19, 20] : [8, 10, 20]).includes(opcode),
        allowFlash ? 'supported bootloader command' : 'only read-only bootloader commands');
      if (opcode !== 3 && opcode !== 17) assert.equal(request.readUInt32LE(4), 0);
      let value = 0;
      let payload = Buffer.alloc(0);
      let error = false;
      if (opcode === 8) {
        assert.equal(request.subarray(8).toString('hex'), '07071220' + '55'.repeat(32));
        value = stub ? 0 : syncValue;
      } else if (opcode === 20) {
        error = modernId === undefined;
        if (!error) {
          payload = Buffer.alloc(20);
          payload.writeUInt32LE(securityFlags, 0);
          payload[4] = flashCryptCount;
          payload.writeUInt32LE(modernId, 12);
        }
      } else if (opcode === 10) {
        const address = request.readUInt32LE(8);
        if (address === 0x40001000) value = magic;
        else if (address === 0x3ff5a004) { value = 0x12c0db34; error = denyMac; }
        else if (address === 0x3ff5a008) value = 0x0000246f;
        else if (address === 0x3ff5a000 || address === 0x3ff5a018) value = 0;
        else assert.fail('unexpected register read');
      } else if (opcode === 19) {
        const address = request.readUInt32LE(8);
        payload = Buffer.from(storageMd5 && address === storageOffset ? storageMd5 : flashedMd5, 'ascii');
      } else if (opcode === 3 && flashFailures > 0) {
        flashFailures--;
        error = true;
      } else if (opcode === 4 && refuseReboot) {
        error = true;
      }
      if (opcode === 4 && silentReboot) return;
      const response = Buffer.alloc(12 + payload.length);
      response[0] = 1;
      response[1] = opcode;
      response.writeUInt16LE(payload.length + 4, 2);
      response.writeUInt32LE(value, 4);
      payload.copy(response, 8);
      if (error) {
        response[response.length - 4] = 1;
        response[response.length - 3] = opcode === 4 ? 6 : 5;
      }
      const framed = viewer.espSlipEncode(response).toString('binary');
      // Exercise the real receive buffer with noise, empty delimiters, and split replies.
      port._onData('boot log\r\n\xc0' + framed.slice(0, 5));
      setImmediate(() => port._onData(framed.slice(5) + (opcode === 8 ? framed.repeat(7) : '')));
    };
    return { port, requests };
  }

  test('encodes SLIP bytes and rejects invalid escapes', () => {
    assert.equal(viewer.espSlipEncode(Buffer.from([0xc0, 0xdb, 1])).toString('hex'), 'c0dbdcdbdd01c0');
    assert.deepEqual(viewer.espSlipDecode(Buffer.from('dbdcdbdd01', 'hex')), Buffer.from([0xc0, 0xdb, 1]));
    assert.throws(() => viewer.espSlipDecode(Buffer.from([0xdb])));
    assert.throws(() => viewer.espSlipDecode(Buffer.from([0xdb, 0])));
  });

  test('falls back from Python to ROM detection, retains MAC bytes, and caches the result', async () => {
    const { port, requests } = romPort();
    const board = await viewer.probe(port.dev);
    assert.equal(board.machine, 'ESP32');
    assert.equal(board.bootMode, true);
    assert.equal(board.bootDetails.mac, '24:6f:12:c0:db:34');
    assert.deepEqual(board.capabilities, { read: false, write: false, run: false, console: false });
    const count = requests.length;
    assert.equal(await viewer.probe(port.dev), board);
    assert.equal(requests.length, count, 'polls must not keep probing a cached board');
    assert.equal(port.busy, false);
    assert.equal(port.inCommand, false);
    assert.equal(port.halted, false);
    viewer._test.setDevices([{ dev: port.dev, port }]);
    try {
      const response = await viewer.dispatchMcp({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'pico_boards_list', arguments: {} },
      });
      const record = response.result.structuredContent.boards[0];
      assert.equal(record.boot_mode, true);
      assert.deepEqual(record.installable_firmware, ['micropython']);
      assert.equal(record.install_firmware.build, 'ESP32_GENERIC');
      assert.equal(record.boot_details.mac, board.bootDetails.mac);
    } finally { viewer._test.clearDevices(); }
  });

  test('identifies S2, C3, S3, and C6 and preserves unknown chip IDs without guessing', async () => {
    for (const [options, name] of [
      [{ magic: 0x000007c6 }, 'ESP32-S2'],
      [{ modernId: 5 }, 'ESP32-C3'],
      [{ modernId: 9 }, 'ESP32-S3'],
      [{ modernId: 13 }, 'ESP32-C6'],
      [{ modernId: 999 }, 'Espressif chip (unidentified)'],
    ]) {
      const { port } = romPort(options);
      const board = await port.command(viewer.detectEspBootloader, { rawRepl: false });
      assert.equal(board.machine, name);
      if (options.modernId !== undefined) assert.equal(board.bootDetails.chipId, options.modernId);
    }
  });

  test('accepts variable ROM synchronization values from physical ESP32 boards', async () => {
    for (const syncValue of [0x55201207, 0x55552012, 0x55551207]) {
      const { port } = romPort({ syncValue });
      const board = await port.command(viewer.detectEspBootloader, { rawRepl: false });
      assert.equal(board.machine, 'ESP32');
    }
  });

  test('retains identification when optional reads fail and rejects a running stub', async () => {
    const { port } = romPort({ denyMac: true });
    const board = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    assert.equal(board.machine, 'ESP32');
    assert.equal(board.bootDetails.mac, undefined);
    const stub = romPort({ stub: true }).port;
    assert.equal(await stub.command(viewer.detectEspBootloader, { rawRepl: false }), null);
  });

  test('stops repeated Python retries and caches failed identification', async () => {
    const { port } = romPort({ stub: true });
    let attempts = 0;
    port._enterRaw = async () => { attempts++; throw new Error('RTCWDT_RTC_RESET'); };
    await assert.rejects(viewer.probe(port.dev), /watchdog resets/);
    await assert.rejects(viewer.probe(port.dev), /watchdog resets/);
    assert.equal(attempts, 2);
    assert.equal(port.probePromise, null);
    port.probeFailure.retryAt = 0;
    await assert.rejects(viewer.probe(port.dev), /watchdog resets/);
    assert.equal(attempts, 4);
  });

  test('retries identification once after two seconds without exposing the first failure', async () => {
    const { port } = romPort();
    const write = port.write;
    let attempts = 0;
    const started = Date.now();
    port._enterRaw = async () => { attempts++; throw new Error('not ready'); };
    port.write = async wire => {
      if (attempts === 1) throw new Error('board is still starting');
      return write(wire);
    };
    viewer._test.setDevices([{ dev: port.dev, port }]);
    try {
      const pending = viewer.probe(port.dev);
      await new Promise(resolve => setImmediate(resolve));
      for (let i = 0; i < 2; i++) {
        const [device] = await viewer.scanDevices({ waitForProbes: false });
        assert.equal(device.probing, true);
        assert.equal(port.probeFailure, null);
        assert.equal(attempts, 1);
      }
      const board = await pending;
      assert.equal(board.machine, 'ESP32');
      assert.equal(attempts, 2);
      assert.ok(Date.now() - started >= 1900);
      assert.equal(port.probeFailure, null);
    } finally { viewer._test.clearDevices(); }
  });

  test('explains download-mode recovery when ESP flash headers are invalid', async () => {
    const { port } = romPort({ stub: true });
    port._enterRaw = async () => { throw new Error('invalid header: 0xffffffff'); };
    await assert.rejects(viewer.probe(port.dev), /invalid flash header.*Hold BOOT.*3 seconds/);
    assert.equal(port.probePromise, null);
  });

  test('explains a blank flash from what the board printed before its port closed', async () => {
    const { port } = romPort({ stub: true });
    let attempts = 0;
    port._enterRaw = async () => {
      attempts++;
      port._onData('invalid header: 0xffffffff\r\n');
      throw new Error('port closed');
    };
    await assert.rejects(viewer.probe(port.dev), /invalid flash header.*Hold BOOT/);
    assert.equal(attempts, 2);
  });

  test('a port that closes ends the raw REPL retries at once', async () => {
    const { port } = romPort();
    let writes = 0;
    port.write = async () => { writes++; throw new Error('port closed'); };
    await assert.rejects(Object.getPrototypeOf(port)._enterRaw.call(port), { message: 'port closed' });
    assert.equal(writes, 1);
  });

  test('stops identifying a path after three failures in a row until it is unplugged', async () => {
    const strikes = viewer._test.probeStrikes;
    // A board identified after a failure starts again from none.
    const good = romPort().port;
    strikes.set(good.dev, { count: 1, error: new Error('port closed'), missingSince: 0 });
    await viewer.probe(good.dev);
    assert.equal(strikes.has(good.dev), false);

    const { port } = romPort({ stub: true });
    let attempts = 0;
    port._enterRaw = async () => { attempts++; throw new Error('port closed'); };
    viewer._test.setDevices([{ dev: port.dev, port }]);
    try {
      // Two earlier failures on this path, each on the board's previous connection.
      strikes.set(port.dev, { count: 2, error: new Error('port closed'), missingSince: 0 });
      await assert.rejects(viewer.probe(port.dev), /keeps dropping off USB.*Stopped after 3 tries: press Scan/);
      const tried = attempts;
      // The board came back as a new port: it is listed with the reason, not probed again.
      port.probeFailure = null;
      for (let i = 0; i < 2; i++) {
        const [device] = await viewer.scanDevices({ waitForProbes: false });
        assert.equal(device.probing, undefined);
        assert.match(device.error, /Stopped after 3 tries/);
      }
      assert.equal(attempts, tried);
      // Missing at one scan (a reset) keeps the count; missing for 2 s or more forgets it.
      viewer._test.setDevices([]);
      await viewer.scanDevices({ waitForProbes: false });
      assert.equal(strikes.get(port.dev).count, 3);
      strikes.get(port.dev).missingSince -= 2000;
      await viewer.scanDevices({ waitForProbes: false });
      assert.equal(strikes.has(port.dev), false);
    } finally { viewer._test.clearDevices(); }
  });

  test('returns healthy boards while another probe is pending and coalesces polls', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let commands = 0;
    const slow = {
      info: null, probePromise: null,
      async command(fn) { commands++; await gate; return fn(this); },
      async exec(code) {
        return { out: code.includes('PVI_IMPL') ? 'PVI_IMPL micropython\r\n'
          : 'PVI_DETAILS 4553503332 1.28.0 aabbccdd 1\r\n', err: '' };
      },
    };
    const healthy = firmwareInfo('micropython', false);
    viewer._test.setDevices([
      { dev: healthy.dev, port: fakePort(healthy) },
      { dev: '/dev/slow', port: slow },
    ]);
    try {
      for (let i = 0; i < 2; i++) {
        const devices = await viewer.scanDevices({ waitForProbes: false });
        assert.equal(devices.find(device => device.dev === healthy.dev).ok, true);
        assert.equal(devices.find(device => device.dev === '/dev/slow').probing, true);
      }
      assert.equal(commands, 1);
      release();
      await viewer.probe('/dev/slow');
      const devices = await viewer.scanDevices({ waitForProbes: false });
      const identified = devices.find(device => device.dev === '/dev/slow');
      assert.equal(identified.ok, true);
      assert.equal(identified.machine, 'ESP32');
    } finally { release(); viewer._test.clearDevices(); }
  });

  test('ignores malformed, echoed and wrong-opcode packets; times out and rejects mutations', async () => {
    const port = viewer.getPort('/dev/test-esp-malformed');
    port.inCommand = true;
    port.write = async () => port._onData('\xc0\xdb\x00\xc0\x00\x08\x02\x00\x00\x00\x00\x00\x00\x00\xc0\x01\x0a\x02\x00\x00\x00\x00\x00\x00\x00\xc0');
    await assert.rejects(viewer.espRomCommand(port, 8, Buffer.alloc(0), 20),
      /ESP ROM did not respond to command 0x08/);
    assert.equal(port.capture, null);
    await assert.rejects(viewer.espRomCommand(port, 5), /Unsupported/);
    port.inCommand = false;
  });

  test('validates ESP images and maps supported MicroPython builds', () => {
    const mappings = [
      ['ESP32', 0, 0x1000, 'ESP32_GENERIC'],
      ['ESP32-S2', 2, 0x1000, 'ESP32_GENERIC_S2'],
      ['ESP32-C3', 5, 0, 'ESP32_GENERIC_C3'],
      ['ESP32-S3', 9, 0, 'ESP32_GENERIC_S3'],
      ['ESP32-C6', 13, 0, 'ESP32_GENERIC_C6'],
    ];
    for (const [chip, chipId, offset, build] of mappings) {
      const firmware = viewer.espFirmwareForChip(chip);
      assert.equal(firmware.chipId, chipId);
      assert.equal(firmware.offset, offset);
      assert.equal(firmware.build, build);
      assert.equal(viewer.espImageInfo(makeEspImage(chipId), chipId).flashSize, 4 * 1024 * 1024);
    }
    assert.equal(viewer.espFirmwareForChip('ESP32-C5'), null);
    const firmware = viewer.espFirmwareForChip('ESP32-S3');
    assert.equal(viewer.resolveEspFirmwareUrl(firmware,
      '<a href="/resources/firmware/ESP32_GENERIC_S3-v1.app-bin">app</a>' +
      '<a href="/resources/firmware/ESP32_GENERIC_S3-20260824-v1.29.0.bin">bin</a>'),
    'https://micropython.org/resources/firmware/ESP32_GENERIC_S3-20260824-v1.29.0.bin');
    assert.throws(() => viewer.resolveEspFirmwareUrl(firmware,
      '<a href="https://example.com/ESP32_GENERIC_S3-v1.bin">other host</a>'), /Could not find/);
    assert.throws(() => viewer.espImageInfo(makeEspImage(5), 9), /different ESP32 chip/);
    const corrupt = makeEspImage(0);
    corrupt[40] ^= 1;
    assert.throws(() => viewer.espImageInfo(corrupt, 0), /checksum/);
    const hashed = makeEspImage(9);
    hashed[23] = 1;
    require('node:crypto').createHash('sha256').update(hashed.subarray(0, hashed.length - 32))
      .digest().copy(hashed, hashed.length - 32);
    assert.equal(viewer.espImageInfo(hashed, 9).hasSha256, true);
    hashed[hashed.length - 1] ^= 1;
    assert.throws(() => viewer.espImageInfo(hashed, 9), /SHA-256/);
  });

  test('resolves and downloads the latest stable combined ESP image', async () => {
    const firmware = viewer.espFirmwareForChip('ESP32-S2');
    const image = makeEspImage(2);
    const seen = [];
    const result = await viewer.downloadEspFirmware(firmware, async url => {
      seen.push(url);
      return url === firmware.page
        ? Buffer.from('<a href="/resources/firmware/ESP32_GENERIC_S2-v1.app-bin">app</a>' +
          '<a href="/resources/firmware/ESP32_GENERIC_S2-20260824-v1.29.0.bin">bin</a>')
        : image;
    });
    assert.equal(result, image);
    assert.deepEqual(seen, [
      firmware.page,
      'https://micropython.org/resources/firmware/ESP32_GENERIC_S2-20260824-v1.29.0.bin',
    ]);
  });

  test('reports the failing firmware block and stops before verification or reboot', async () => {
    const image = makeEspImage(0);
    const { port, requests } = romPort({ allowFlash: true, flashFailures: 2 });
    const device = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    await assert.rejects(port.command(active => viewer.flashEspImage(
      active, device, viewer.espFirmwareForChip('ESP32'), image,
    ), { rawRepl: false }), /command 0x03 \(error 0x05\).*block 1\/1, flash address 0x00001000, after 2 attempts/);
    assert.equal(requests.filter(request => request[1] === 3).length, 2);
    assert.ok(!requests.some(request => [4, 19].includes(request[1])));
  });

  test('writes, checksums, verifies, and reboots an ESP image through the ROM', async () => {
    const image = makeEspImage(0, Buffer.alloc(1200, 0x5a));
    const md5 = require('node:crypto').createHash('md5').update(image).digest('hex');
    const { port, requests } = romPort({ allowFlash: true, flashedMd5: md5, flashFailures: 1 });
    port.info = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    const device = port.info;
    const progress = [];
    const result = await port.command(active => viewer.flashEspImage(
      active, device, viewer.espFirmwareForChip('ESP32'), image,
      update => progress.push(update),
    ), { rawRepl: false });
    assert.equal(result.md5, md5);
    const opcodes = requests.map(request => request[1]);
    assert.ok(opcodes.includes(13), 'SPI_ATTACH sent');
    assert.ok(opcodes.includes(11), 'SPI_SET_PARAMS sent');
    assert.ok(opcodes.includes(2), 'FLASH_BEGIN sent');
    assert.ok(opcodes.includes(3), 'FLASH_DATA sent');
    assert.ok(opcodes.includes(19), 'SPI_FLASH_MD5 sent');
    assert.equal(opcodes.at(-1), 4, 'FLASH_END reboots only after verification');
    const begin = requests.find(request => request[1] === 2).subarray(8);
    assert.deepEqual([
      begin.readUInt32LE(0), begin.readUInt32LE(4), begin.readUInt32LE(8), begin.readUInt32LE(12),
    ], [image.length, Math.ceil(image.length / 0x400), 0x400, 0x1000]);
    for (const request of requests.filter(request => request[1] === 3)) {
      const block = request.subarray(24);
      assert.equal(request.readUInt32LE(4), viewer.espChecksum(block));
      assert.equal(request.readUInt32LE(8), block.length);
    }
    assert.equal(progress.at(-1).stage, 'rebooting');
    const writeProgress = progress.filter(update => update.stage === 'writing')
      .map(update => update.percent);
    assert.equal(writeProgress[0], 0);
    assert.equal(writeProgress.at(-1), 100);
    assert.deepEqual(writeProgress, [...writeProgress].sort((a, b) => a - b));
  });

  test('erases and verifies ESP32 storage when initialization is selected', async () => {
    const firmware = viewer.espFirmwareForChip('ESP32');
    const image = withPartitionTable(makeEspImage(0), firmware, [
      { offset: 0x9000, size: 0x6000, label: 'nvs' },
      { offset: 0x10000, size: 0x1f0000, label: 'factory' },
      { offset: 0x200000, size: 0x200000, label: 'vfs' },
    ]);
    const storage = { offset: 0x200000, size: 0x200000 };
    const imageMd5 = require('node:crypto').createHash('md5').update(image).digest('hex');
    const storageMd5 = require('node:crypto').createHash('md5')
      .update(Buffer.alloc(storage.size, 0xff)).digest('hex');
    const { port, requests } = romPort({
      allowFlash: true, flashedMd5: imageMd5,
      storageOffset: storage.offset, storageMd5,
    });
    port.info = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    const progress = [];
    const result = await port.command(active => viewer.flashEspImage(
      active, port.info, firmware, image,
      update => progress.push(update), { initializeStorage: true },
    ), { rawRepl: false });

    assert.deepEqual(result.storage, storage);
    assert.deepEqual(viewer.espStorageRange(image, firmware, 4 * 1024 * 1024), storage);
    const releaseLayout = withPartitionTable(makeEspImage(0), firmware, [
      { offset: 0x9000, size: 0x6000, label: 'nvs' },
      { offset: 0xf000, size: 0x1000, label: 'phy_init' },
      { offset: 0x10000, size: 0x1f0000, label: 'factory' },
    ]);
    assert.deepEqual(viewer.espStorageRange(releaseLayout, firmware, 4 * 1024 * 1024), storage);
    const opcodes = requests.map(request => request[1]);
    assert.ok(opcodes.indexOf(16) > opcodes.indexOf(19), 'storage is erased only after firmware verification');
    assert.ok(opcodes.lastIndexOf(19) < opcodes.indexOf(4), 'storage verification completes before reboot');
    assert.ok(opcodes.includes(17), 'compressed blank data is sent');
    assert.equal(opcodes.includes(18), false, 'do not exit the ROM before storage verification');
    const compressed = Buffer.concat(requests.filter(request => request[1] === 17).map(request => {
      const length = request.readUInt32LE(8);
      const block = request.subarray(24, 24 + length);
      assert.ok(length > 0 && length <= 0x400);
      assert.equal(request.readUInt32LE(4), viewer.espChecksum(block));
      return block;
    }));
    const blank = require('node:zlib').inflateSync(compressed);
    assert.deepEqual(compressed, require('node:zlib').deflateSync(blank, { level: 9 }), 'no padding after compressed data');
    assert.equal(blank.length, storage.size);
    assert.equal(blank.every(byte => byte === 0xff), true);
    const storageMd5Request = requests.find(request =>
      request[1] === 19 && request.readUInt32LE(8) === storage.offset);
    assert.equal(storageMd5Request.readUInt32LE(12), storage.size);
    const initializationProgress = progress.filter(update => update.stage === 'initializing').map(update => update.percent);
    assert.equal(initializationProgress[0], 0);
    assert.equal(initializationProgress.at(-1), 100);
    assert.ok(initializationProgress.some(percent => percent > 0 && percent < 100));
  });

  test('does not reboot when ESP flash verification fails', async () => {
    const image = makeEspImage(5, Buffer.alloc(1100, 0xa5));
    const { port, requests } = romPort({ modernId: 5, allowFlash: true, flashedMd5: '0'.repeat(32) });
    port.info = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    const device = port.info;
    await assert.rejects(port.command(active => viewer.flashEspImage(
      active, device, viewer.espFirmwareForChip('ESP32-C3'), image,
    ), { rawRepl: false }), /verification failed/);
    assert.equal(requests.some(request => request[1] === 4), false);
  });

  test('keeps a verified install successful when the ROM cannot reboot itself', async () => {
    const image = makeEspImage(0, Buffer.alloc(1100, 0x33));
    const md5 = require('node:crypto').createHash('md5').update(image).digest('hex');
    for (const resetOptions of [{ refuseReboot: true }, { silentReboot: true }]) {
      const { port } = romPort({ allowFlash: true, flashedMd5: md5, ...resetOptions });
      port.info = await port.command(viewer.detectEspBootloader, { rawRepl: false });
      const result = await port.command(active => viewer.flashEspImage(
        active, port.info, viewer.espFirmwareForChip('ESP32'), image,
      ), { rawRepl: false });
      assert.equal(result.md5, md5);
      assert.equal(result.rebooted, false);
    }
  });

  test('hard-resets ESP32 UART and native USB after verification and retains the startup session', async () => {
    for (const [chipId, chip, dev, resetMode] of [
      [0, 'ESP32', '/dev/ttyUSB0', 'normal'], [5, 'ESP32-C3', '/dev/ttyACM0', 'usb-normal'],
      [13, 'ESP32-C6', '/dev/cu.usbmodem1101', 'usb-normal'],
    ]) {
    const image = makeEspImage(chipId);
    const md5 = require('node:crypto').createHash('md5').update(image).digest('hex');
    const { port, requests } = romPort({ modernId: chipId || undefined, allowFlash: true, flashedMd5: md5 });
    port.dev = dev;
    port.info = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    let resets = 0, closes = 0;
    port._close = () => { closes++; };
    port.fd = 42;
    const result = await port.command(active => viewer.flashEspImage(
      active, port.info, viewer.espFirmwareForChip(chip), image, () => {}, {
        resetLines: async (_fd, mode) => {
          resets++;
          assert.equal(mode, resetMode);
          assert.equal(requests.at(-1)[1], 19, 'reset directly after MD5 verification');
          assert.ok(requests.some(request => request[1] === 19), 'firmware verified first');
        },
      },
    ), { rawRepl: false });
    assert.equal(result.rebooted, true);
    assert.equal(resets, 1);
    assert.equal(closes, 0);
    assert.equal(port.info, null);
    assert.ok(port.rebootingUntil > Date.now());
    port.fd = null;
    }
  });

  test('falls back to ROM reboot when hardware reset control is unavailable', async () => {
    const { port, requests } = romPort({ allowFlash: true });
    port.fd = 42;
    try {
      assert.equal(await port.command(active => viewer.rebootEspAfterInstall(active, { machine: 'ESP32' },
        async () => { throw new Error('no control lines'); }), { rawRepl: false }), true);
      assert.equal(requests.at(-1)[1], 4);
      assert.equal(requests.at(-1).readUInt32LE(8), 0);
    } finally { port.fd = null; }
  });

  test('refuses protected ESP chips before issuing a flash command', async () => {
    const image = makeEspImage(5);
    const { port, requests } = romPort({ modernId: 5, allowFlash: true, securityFlags: 1 });
    port.info = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    const device = port.info;
    await assert.rejects(port.command(active => viewer.flashEspImage(
      active, device, viewer.espFirmwareForChip('ESP32-C3'), image,
    ), { rawRepl: false }), /security enabled/);
    assert.equal(requests.some(request => [2, 3, 4, 11, 13, 19].includes(request[1])), false);
  });

  test('prevents two ESP installations from sharing one serial port', async () => {
    const image = makeEspImage(0, Buffer.alloc(1050, 0x11));
    const md5 = require('node:crypto').createHash('md5').update(image).digest('hex');
    const { port } = romPort({ allowFlash: true, flashedMd5: md5 });
    port.info = await port.command(viewer.detectEspBootloader, { rawRepl: false });
    viewer._test.setDevices([{ dev: port.dev, port }]);
    let releasePage;
    const page = new Promise(resolve => { releasePage = resolve; });
    const download = async url => url.endsWith('/') ? page : image;
    const first = viewer.installEspFirmware(port.dev, download);
    await assert.rejects(viewer.installEspFirmware(port.dev, download), /already running/);
    releasePage(Buffer.from('<a href="/resources/firmware/ESP32_GENERIC-20260824-v1.29.0.bin">bin</a>'));
    assert.equal((await first).ok, true);
  });
});

describe('pure helpers', () => {
  test('prints CLI help and version without starting the server', () => {
    const help = spawnSync(process.execPath, ['pico-bay.js', '--help'], {
      cwd: PROJECT_DIR, encoding: 'utf8',
    });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^Usage: pico-bay \[options\]/);
    assert.equal(help.stderr, '');

    const version = spawnSync(process.execPath, ['pico-bay.js', '--version'], {
      cwd: PROJECT_DIR, encoding: 'utf8',
    });
    assert.equal(version.status, 0);
    assert.equal(version.stdout.trim(), require('../package.json').version);
    assert.equal(version.stderr, '');
  });

  test('detects firmware records despite CircuitPython status sequences', () => {
    const esc = '\x1b';
    const out = esc + ']0;status\x07' +
      'PVI_IMPL circuitpython\r\n' +
      'PVI_MACHINE Raspberry Pi Pico\r\n' +
      esc + '[2K' + 'PVI_RELEASE 10.2.1\r\n' +
      'PVI_UID 0123456789abcdef\r\n';
    assert.deepEqual(viewer.parseProbeOutput(out), {
      impl: 'circuitpython',
      machine: 'Raspberry Pi Pico',
      release: '10.2.1',
      uid: '0123456789abcdef',
    });
  });

  test('parses folders including system paths for UI filtering', () => {
    const files = viewer.parseFileList([
      'PVF 1 0 0 lib',
      'PVF 0 42 946684800 lib/code.py',
      'PVF 1 0 0 .Trashes',
      'PVF 0 9 0 .Trashes/data',
      'PVF 0 5 0 lib/.hidden.py',
      'PVF 0 7 946684800 code.py',
    ].join('\r\n'));
    assert.deepEqual(files.map(file => file.path), [
      'lib', 'lib/code.py', '.Trashes', '.Trashes/data', 'lib/.hidden.py', 'code.py',
    ]);
    assert.equal(files[0].isDir, true);
    assert.equal(files[1].dir, 'lib');
  });

  test('validates device paths', () => {
    assert.equal(viewer.cleanPath('/lib/code.py'), 'lib/code.py');
    assert.equal(viewer.cleanPath('../secret'), null);
    assert.equal(viewer.cleanPath('lib/./secret'), null);
    assert.equal(viewer.cleanPath('bad\0name'), null);
    assert.equal(viewer.cleanPath('\\'), null);
    assert.equal(viewer.cleanPath('lib\\..'), null);
  });

  test('mounted paths reject roots and Windows traversal while allowing drive-root children', () => {
    const mountedPath = viewer._test.mountedPath;
    for (const bad of ['/', '.', '..', '\\', 'lib\\..', '../outside', 'E:', 'E:/', 'C:/secret', 'lib/.. ', '...']) {
      assert.equal(mountedPath('E:\\', bad, path.win32), null, bad);
    }
    assert.equal(mountedPath('E:\\', 'lib/code.py', path.win32), 'E:\\lib\\code.py');
    assert.equal(mountedPath('/Volumes/CIRCUITPY', 'lib/code.py', path.posix), '/Volumes/CIRCUITPY/lib/code.py');
    assert.equal(mountedPath('/Volumes/CIRCUITPY', '/', path.posix), null);
  });

  test('hardware-test failure still cleans up its empty file', async t => {
    const written = [], removed = [];
    t.mock.method(viewer, 'writeFile', async (_dev, file) => { written.push(file); });
    t.mock.method(viewer, 'readFile', async (_dev, file) => {
      if (file.endsWith('_empty')) throw new Error('empty read failed');
      return Buffer.from('pico-bay hardware test\n');
    });
    t.mock.method(viewer, 'removePath', async (_dev, file) => { removed.push(file); });
    await assert.rejects(testPhysicalMicroPython({ dev: '/dev/mock' }), /empty read failed/);
    assert.equal(written.length, 2);
    for (const file of written) assert.ok(removed.includes(file), file);
  });

  test('CircuitPython console checks reject marker-containing errors and stderr', async t => {
    const device = firmwareInfo('circuitpython', true);
    t.mock.method(viewer, 'requireWritable', async () => { throw new Error('read-only'); });
    let command = async () => { throw new Error('timeout after PICO_BAY_CONSOLE_OK'); };
    t.mock.method(viewer, 'getPort', () => ({ command: (...args) => command(...args) }));
    await assert.rejects(testPhysicalCircuitPython(device), /timeout after/);
    command = async () => ({ out: 'PICO_BAY_CONSOLE_OK\n', err: 'RuntimeError: failed\n' });
    await assert.rejects(testPhysicalCircuitPython(device), /must not produce stderr/);
  });

  test('detects Raspberry Pi hosts from the Linux model string', () => {
    assert.equal(viewer.isRaspberryPi('linux', 'Raspberry Pi 5 Model B Rev 1.0'), true);
    assert.equal(viewer.isRaspberryPi('linux', 'Generic PC'), false);
    assert.equal(viewer.isRaspberryPi('darwin', 'Raspberry Pi'), false);
  });

  test('does not open a browser on Raspberry Pi hosts', () => {
    assert.equal(viewer.shouldOpenBrowser(false, true), false);
    assert.equal(viewer.shouldOpenBrowser(false, false), true);
    assert.equal(viewer.shouldOpenBrowser(true, false), false);
  });

  test('enables HTTP MCP by default only on Raspberry Pi hosts', () => {
    const defaults = { noMcp: false, cliStdio: false, cliHttp: false };
    assert.deepEqual(viewer.selectMcpTransports({ ...defaults, raspberryPiHost: true }), {
      stdio: false, http: true,
    });
    assert.deepEqual(viewer.selectMcpTransports({ ...defaults, raspberryPiHost: false }), {
      stdio: false, http: false,
    });
    assert.deepEqual(viewer.selectMcpTransports({
      ...defaults, raspberryPiHost: true, cliStdio: true,
    }), { stdio: true, http: false });
    assert.deepEqual(viewer.selectMcpTransports({
      ...defaults, raspberryPiHost: true, noMcp: true,
    }), { stdio: false, http: false });
  });


  test('--ui and --mcp pick the mode, and old flags are ignored', () => {
    const m = (argv, env = {}) => viewer.parseMode(argv, env);
    assert.deepEqual([m([]).ui, m([]).mcp, m([]).given], [null, null, false]);
    assert.deepEqual([m(['--ui', 'off']).mcp, m(['--ui', 'off']).uiOff], ['http', true]);
    assert.equal(m(['--mcp', 'stdio']).ui, null);
    assert.equal(m(['--mcp', 'http']).given, true);
    assert.equal(m(['--ui', 'on']).given, true);
    assert.equal(m([], { PICO_MCP: 'off' }).mcp, 'off');
    assert.equal(m(['--mcp', 'http'], { PICO_MCP: 'off' }).mcp, 'http');
    assert.ok(m(['--ui', 'off', '--mcp', 'off']).error);
    assert.ok(m(['--ui', 'on', '--mcp', 'stdio']).error);
    assert.ok(m(['--mcp', 'bogus']).error);
    assert.ok(m(['--ui']).error);
    for (const old of ['--mcp-only', '--mcp-http', '--mcp-stdio', '--no-mcp']) {
      assert.equal(m([old]).given, false, old);
    }
  });

  test('recognizes Raspberry Pi undervoltage warnings', () => {
    const current = viewer.parseRaspberryPiThrottle('throttled=0x50005');
    assert.equal(current.code, 'throttled=0x50005');
    assert.equal(current.current, true);
    assert.match(current.message, /powered USB hub/i);
    const historical = viewer.parseRaspberryPiThrottle('throttled=0x50000');
    assert.equal(historical.current, false);
    assert.equal(viewer.parseRaspberryPiThrottle('throttled=0x0'), null);
    assert.equal(viewer.parseRaspberryPiThrottle('invalid'), null);
  });

  test('prints reachable startup URLs with the selected port', () => {
    const interfaces = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [{ address: '192.168.1.42', family: 'IPv4', internal: false }],
      wlan0: [{ address: '10.0.0.8', family: 4, internal: false }],
    };
    assert.deepEqual(viewer.startupUrls('127.0.0.1', 8123, interfaces), [
      'http://localhost:8123',
    ]);
    assert.deepEqual(viewer.startupUrls('0.0.0.0', 9000, interfaces), [
      'http://10.0.0.8:9000',
      'http://192.168.1.42:9000',
    ]);
    assert.deepEqual(viewer.startupUrls('192.168.2.5', 7654, interfaces), [
      'http://192.168.2.5:7654',
    ]);
  });

  test('matches multiple CircuitPython volumes by USB serial, not mount order', () => {
    const mounts = [
      '/dev/disk6s1 on /Volumes/CIRCUITPY (msdos, local, read-only)',
      '/dev/disk9s1 on /Volumes/CIRCUITPY 1 (msdos, local, read-only)',
    ].join('\n');
    const registry = [
      '"kUSBSerialNumberString" = "AAAA1111"',
      '"BSD Name" = "disk9"',
      '"BSD Name" = "disk9s1"',
      '"kUSBSerialNumberString" = "BBBB2222"',
      '"BSD Name" = "disk6"',
      '"BSD Name" = "disk6s1"',
    ].join('\n');
    assert.deepEqual([...viewer.parseDarwinCircuitVolumes(mounts, registry)], [
      ['bbbb2222', '/Volumes/CIRCUITPY'],
      ['aaaa1111', '/Volumes/CIRCUITPY 1'],
    ]);
  });

  test('waits for Linux device metadata and scans even when udevadm is unavailable', async () => {
    for (const unavailable of [false, true]) {
      const calls = [];
      const result = await viewer.linuxBlockDevices(async (command, args, options) => {
        calls.push(command);
        assert.ok(options.timeout <= 3000);
        if (command === 'udevadm') {
          assert.ok(args.includes('--timeout=2'));
          if (unavailable) throw new Error('udevadm not found');
          return '';
        }
        assert.ok(args.includes('--tree'), 'inherit serial numbers from parent disks');
        assert.match(args.at(-1), /MOUNTPOINT$/);
        return '{"blockdevices":[]}';
      });
      assert.deepEqual(calls, ['udevadm', 'lsblk']);
      assert.equal(result, '{"blockdevices":[]}');
    }
  });

  test('recognizes mounted and unmounted Pico volumes with legacy Linux mountpoint fields', () => {
    const output = JSON.stringify({ blockdevices: [
      { path: '/dev/sda', serial: 'pico-id', children: [
        { path: '/dev/sda1', label: 'RPI-RP2', mountpoint: '/media/pi/RPI-RP2' },
      ] },
      { path: '/dev/sdb1', label: 'RP2350', mountpoint: null },
      { path: '/dev/sdc1', label: 'CIRCUITPY', fstype: 'vfat', mountpoint: '/media/pi/CIRCUITPY' },
      { path: '/dev/sdd1', label: 'CIRCUITPY', fstype: 'vfat', serial: 'circuit-id', mountpoint: null },
    ] });
    assert.deepEqual(viewer.parseBootselBlockDevices(output).map(board => [board.mountRoot, board.uid]),
      [['/media/pi/RPI-RP2', 'pico-id'], [null, '']]);
    assert.deepEqual(viewer.parseLinuxCircuitPartitions(output), ['/dev/sdd1']);
    assert.deepEqual([...viewer.parseLinuxUnmountedCircuitVolumes(output)], [['circuit-id', '/dev/sdd1']]);
  });

  test('finds unmounted Linux CircuitPython partitions', () => {
    const output = JSON.stringify({ blockdevices: [
      { path: '/dev/sda', serial: 'AABBCCDD' },
      { path: '/dev/sda1', pkname: '/dev/sda', label: 'CIRCUITPY', fstype: 'vfat', mountpoints: [null] },
      { path: '/dev/sdc1', label: 'CIRCUITPY', fstype: 'vfat', mountpoints: ['/media/pi/CIRCUITPY'] },
      { path: '/dev/mmcblk0p1', label: 'bootfs', fstype: 'vfat', mountpoints: ['/boot/firmware'] },
    ] });
    assert.deepEqual(viewer.parseLinuxCircuitPartitions(output), ['/dev/sda1']);
    assert.deepEqual([...viewer.parseLinuxUnmountedCircuitVolumes(output)], [['aabbccdd', '/dev/sda1']]);
    assert.deepEqual(viewer.parseLinuxCircuitPartitions('invalid'), []);
  });

  test('BOOTSEL feedback accepts any detected BOOTSEL board', async () => {
    const html = fs.readFileSync(path.join(PROJECT_DIR, 'page.html'), 'utf8');
    const start = html.indexOf('  async function waitForBootsel(');
    const end = html.indexOf('  async function doBootloader()', start);
    let scans = 0;
    const context = require('node:vm').createContext({
      devices: [],
      setTimeout: resolve => resolve(),
      loadDevices: async () => { scans++; },
    });
    require('node:vm').runInContext(html.slice(start, end), context);
    const source = { dev: '/dev/cu.usbmodem1', uid: 'e6601234' };
    for (const uid of ['OTHER', 'E6601234', '']) {
      const bootsel = { firmware: 'bootsel', dev: 'bootsel:/Volumes/RPI-RP2', uid };
      context.devices = [source, bootsel];
      scans = 0;
      assert.equal(await context.waitForBootsel(), bootsel);
      assert.equal(scans, 1, 'an existing BOOTSEL board is accepted immediately');
    }
    context.devices = [source];
    scans = 0;
    assert.equal(await context.waitForBootsel(), null);
    assert.equal(scans, 15, 'waits for BOOTSEL before reporting failure');
    scans = 0;
    context.loadDevices = async () => {
      if (++scans === 3) context.devices.push({ firmware: 'bootsel' });
    };
    assert.equal((await context.waitForBootsel()).firmware, 'bootsel');
    assert.equal(scans, 3);
  });

  test('serves page.html with dark mode toggle and Pico pinout link in more menu', () => {
    const html = fs.readFileSync(path.join(PROJECT_DIR, 'page.html'), 'utf8');
    assert.match(html, /id="themeToggleBtn"/);
    assert.match(html, /class="sun-icon"/);
    assert.match(html, /class="moon-icon"/);
    assert.match(html, /body\.dark-mode/);
    assert.match(html, /<div id="menu">[\s\S]*?https:\/\/pico-bay\.com\/pinout\/pico/);
    // The link becomes the ESP32 pinout while an ESP32 is selected.
    assert.match(html, /pinoutLink\.textContent = espBoard \? 'ESP32 Pinout ↗' : 'Pico\/ESP32 Pinout ↗';/);
    assert.match(html, /'An agent stops a script itself: after script_timeout \(20 s by default\) on a Pi; on a Pico or ESP32 use Restart agent'/);
    // The ctrlPi key goes in scripts/ on a board with the ctrlPi API installed (it runs scripts from there).
    assert.match(html, /var agentOnBoard = !isFolderDevice\(device\) && top\('app\.mpy'\) && top\('config\.json'\);\s*var keyPath = agentOnBoard \? 'scripts\/ctrlpi\.key' : 'ctrlpi\.key';/);
    // The two reset lines follow the device: an agent's restart and reboot.
    assert.match(html, /softBtn\.textContent = agentSelected \? 'Restart agent' : 'Soft reset \(restart\)';/);
    assert.match(html, /hardBtn\.textContent = agentSelected \? 'Reboot ' \+ \(device\.label \|\| 'device'\) : 'Hard reset \(reconnect\)';/);
    assert.match(html, /if \(isAgentDevice\(currentDevice\(\)\)\) return agentReset\(currentDevice\(\), hard\);/);
    // Run on a file that is not code asks first.
    assert.match(html, /!\/\\\.\(py\|sh\|js\)\$\/i\.test\(ranPath\) && !await confirmDialog\(/);
    assert.match(html, /title: 'Not a script', confirmLabel: 'Run anyway'/);
    assert.match(html, /pinoutLink\.href = 'https:\/\/pico-bay\.com\/pinout\/' \+ \(espBoard \? 'esp32' : 'pico'\);/);
  });

  test('serves page.html with enter download mode button on watchdog reset failure', () => {
    const html = fs.readFileSync(path.join(PROJECT_DIR, 'page.html'), 'utf8');
    assert.match(html, /data-enter-download/);
    assert.match(html, /Enter download mode/);
    assert.match(html, /watchdog resets/);
    assert.match(html, /enterEspDownloadFromFailure/);
    assert.match(html, /\/api\/bootloader\?mode=download/);
  });

  test('serves page.html with writing firmware progress on button and clean connection warning', () => {
    const html = fs.readFileSync(path.join(PROJECT_DIR, 'page.html'), 'utf8');
    assert.match(html, /job\.stage === 'writing' \? 'Writing firmware - ' \+ job\.percent \+ '%'/);
    assert.doesNotMatch(html, /Writing firmware \u2014 '\s*\+\s*job\.percent/);
  });

  test('identifies RP2040 and RP2350 BOOTSEL storage', () => {
    const output = JSON.stringify({ blockdevices: [
      { path: '/dev/sda', serial: 'RP2040-ID', children: [
        { path: '/dev/sda1', label: 'RPI-RP2' },
      ] },
      { path: '/dev/sdb1', label: 'RP2350', serial: 'RP2350-ID' },
      { path: '/dev/sdc1', label: 'CIRCUITPY' },
    ] });
    const devices = viewer.parseBootselBlockDevices(output);
    assert.deepEqual(devices.map(device => [device.machine, device.uid]), [
      ['RP2040', 'RP2040-ID'], ['RP2350', 'RP2350-ID'],
    ]);
    assert.ok(devices.every(device => device.bootMode && !device.capabilities.read));
    assert.deepEqual(viewer.bootselFirmwareOptions('RP2040').map(option => option.id), ['pico', 'pico-w']);
    assert.deepEqual(viewer.bootselFirmwareOptions('RP2350').map(option => option.id), ['pico2', 'pico2-w']);
  });

  test('finds multiple macOS BOOTSEL mounts with numbered volume names', () => {
    const mounts = [
      '/dev/disk4s1 on /Volumes/RPI-RP2 (msdos, local)',
      '/dev/disk5s1 on /Volumes/RPI-RP2 1 (msdos, local)',
      '/dev/disk6 on /Volumes/RP2350 2 (msdos, local)',
      '/dev/disk7s1 on /Volumes/RPI-RP2-backup (msdos, local)',
      '/dev/disk8s1 on /Volumes/CIRCUITPY (msdos, local)',
    ].join('\n');
    const boards = viewer.parseDarwinBootselVolumes(mounts);
    assert.deepEqual(boards.map(board => [board.machine, board.mountRoot]), [
      ['RP2040', '/Volumes/RPI-RP2'], ['RP2040', '/Volumes/RPI-RP2 1'], ['RP2350', '/Volumes/RP2350 2'],
    ]);
    assert.equal(new Set(boards.map(board => board.dev)).size, 3);
    assert.deepEqual(viewer.parseDarwinBootselVolumes(''), []);
  });

  function makeUf2(family = 0xe48bff56, count = 2) {
    const image = Buffer.alloc(count * 512);
    for (let i = 0; i < count; i++) {
      const block = image.subarray(i * 512, (i + 1) * 512);
      [0x0a324655, 0x9e5d5157, 0x2000, 0x10000000 + i * 256, 256, i, count, family]
        .forEach((value, index) => block.writeUInt32LE(value, index * 4));
      block.writeUInt32LE(0x0ab16f30, 508);
    }
    return image;
  }

  test('validates all UF2 blocks, chip families, counts, payloads, and RP2350 prefix', () => {
    assert.doesNotThrow(() => viewer.validateUf2Image(makeUf2(), 'RP2040'));
    for (const family of [0xe48bff59, 0xe48bff5a, 0xe48bff5b]) {
      assert.doesNotThrow(() => viewer.validateUf2Image(makeUf2(family), 'RP2350'));
    }
    const bad = [Buffer.alloc(512), makeUf2().subarray(0, 513), makeUf2().subarray(0, 512)];
    for (const [offset, value] of [[512, 0], [1020, 0], [8, 0], [28, 123], [16, 480],
      [16, 0], [12, 0x20000000], [12, 0x10000001], [532, 0], [536, 3], [524, 0x10000000]]) {
      const image = makeUf2();
      image.writeUInt32LE(value, offset);
      bad.push(image);
    }
    for (const image of bad) assert.throws(() => viewer.validateUf2Image(image, 'RP2040'), /Invalid UF2/);
    assert.throws(() => viewer.validateUf2Image(makeUf2(), 'RP2350'), /family/);
    const reordered = makeUf2();
    assert.doesNotThrow(() => viewer.validateUf2Image(Buffer.concat([
      reordered.subarray(512), reordered.subarray(0, 512),
    ]), 'RP2040'));
    const prefix = makeUf2(0xe48bff57).subarray(0, 512);
    prefix.writeUInt32LE(0xa000, 8);
    prefix.writeUInt32LE(0x10ffff00, 12);
    prefix.fill(0xef, 32, 288);
    prefix.writeUInt32LE(0x9957e304, 288);
    assert.doesNotThrow(() => viewer.validateUf2Image(Buffer.concat([prefix, makeUf2(0xe48bff59)]), 'RP2350'));
    assert.throws(() => viewer.validateUf2Image(prefix, 'RP2350'), /no firmware/);
    prefix[32] = 0;
    assert.throws(() => viewer.validateUf2Image(Buffer.concat([prefix, makeUf2(0xe48bff59)]), 'RP2350'), /prefix/);
  });

  test('reports each BOOTSEL installation stage while copying firmware', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-bootsel-progress-'));
    const image = makeUf2();
    const device = {
      dev: 'bootsel:/dev/test-progress', machine: 'RP2040', mountRoot: root,
    };
    const progress = [];
    viewer._test.setBootselDevices([device]);
    try {
      const result = await viewer.installBootselFirmware(
        device.dev, 'pico-w', async () => image,
        update => progress.push(update),
      );
      assert.equal(result.firmware, 'Raspberry Pi Pico W');
      assert.deepEqual(progress.map(update => update.stage), [
        'downloading', 'validating', 'writing', 'rebooting',
      ]);
      assert.equal(fs.readFileSync(path.join(root, 'rp2-pico-w-latest.uf2')).equals(image), true);
      const malformed = Buffer.from(image);
      malformed.writeUInt32LE(0, 1020);
      progress.length = 0;
      await assert.rejects(viewer.installBootselFirmware(device.dev, 'pico-w', async () => malformed,
        update => progress.push(update)), /Invalid UF2/);
      assert.ok(!progress.some(update => update.stage === 'writing'));
      assert.ok(fs.readFileSync(path.join(root, 'rp2-pico-w-latest.uf2')).equals(image),
        'invalid downloads leave the existing file unchanged');
    } finally {
      viewer._test.clearDevices();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('sorts connected boards by name with bootloader devices last', async () => {
    const normalA = { ...firmwareInfo('micropython', false), dev: '/dev/z', label: 'Alpha', machine: 'Alpha' };
    const normalZ = { ...firmwareInfo('circuitpython', true), dev: '/dev/a', label: 'Zulu', machine: 'Zulu' };
    const bootA = {
      ...normalA, dev: '/dev/boot-a', label: 'ESP32', machine: 'ESP32',
      bootMode: true, bootloader: 'esp-rom', firmware: 'esp-bootloader',
    };
    const bootZ = {
      ...normalA, dev: 'bootsel:/dev/z', label: 'RP2350', machine: 'RP2350',
      bootMode: true, firmware: 'bootsel',
    };
    viewer._test.setDevices([
      { dev: bootZ.dev, port: fakePort(bootZ) },
      { dev: normalZ.dev, port: fakePort(normalZ) },
      { dev: bootA.dev, port: fakePort(bootA) },
      { dev: normalA.dev, port: fakePort(normalA) },
    ]);
    try {
      assert.deepEqual((await viewer.scanDevices()).map(device => device.label), [
        'Alpha', 'Zulu', 'ESP32', 'RP2350',
      ]);
    } finally { viewer._test.clearDevices(); }
  });

  test('matches mounted CircuitPython folders from their boot UID', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-mounts-'));
    const first = path.join(base, 'CIRCUITPY');
    const second = path.join(base, 'CIRCUITPY 1');
    try {
      fs.mkdirSync(first);
      fs.mkdirSync(second);
      fs.writeFileSync(path.join(first, 'boot_out.txt'), 'Board ID:test\nUID:BBBB2222\n');
      fs.writeFileSync(path.join(second, 'boot_out.txt'), 'UID:AAAA1111\n');
      assert.deepEqual([...viewer.bootOutCircuitVolumes([first, second])], [
        ['bbbb2222', first],
        ['aaaa1111', second],
      ]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  test('lists and reads mounted CircuitPython files without following links', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-volume-'));
    try {
      fs.mkdirSync(path.join(root, 'lib'));
      fs.writeFileSync(path.join(root, 'code.py'), 'print(1)');
      fs.writeFileSync(path.join(root, 'lib', 'helper.py'), 'value = 1');
      fs.writeFileSync(path.join(root, '.hidden'), 'system');
      fs.symlinkSync(os.tmpdir(), path.join(root, 'outside'), process.platform === 'win32' ? 'junction' : null);
      assert.deepEqual(viewer.listMountedFiles(root).map(file => file.path), [
        'code.py', 'lib', 'lib/helper.py',
      ]);
      assert.ok(viewer.listMountedFiles(root, true).some(file => file.path === '.hidden'));
      assert.ok(!viewer.listMountedFiles(root, true).some(file => file.path === 'outside'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('uses a matched writable CIRCUITPY mount when the board side is read-only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-write-mount-'));
    const info = firmwareInfo('circuitpython', true);
    info.serialReadOnly = true;
    const port = fakePort(info);
    viewer._test.setDevices([{ dev: info.dev, port }]);
    viewer._test.setCircuitVolumes([[info.uid, root]]);
    try {
      const [device] = await viewer.scanDevices();
      assert.equal(device.readOnly, false);
      assert.equal(device.capabilities.write, true);
      assert.equal(device.mountWritable, true);
      await viewer.writeFile(info.dev, 'lib/original.py', Buffer.from('value = 1'));
      assert.equal(fs.readFileSync(path.join(root, 'lib', 'original.py'), 'utf8'), 'value = 1');
      await viewer.renamePath(info.dev, 'lib/original.py', 'lib/renamed.py');
      await viewer.makeDirectory(info.dev, 'data');
      assert.equal(fs.existsSync(path.join(root, 'lib', 'renamed.py')), true);
      assert.equal(fs.statSync(path.join(root, 'data')).isDirectory(), true);
      await viewer.removePath(info.dev, 'lib');
      assert.equal(fs.existsSync(path.join(root, 'lib')), false);
      assert.equal(port.calls.length, 0);
    } finally {
      viewer._test.clearDevices();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('explains how to resolve an occupied server port', () => {
    const lines = viewer.portInUseLines('127.0.0.1', 7426, { command: 'node', pid: '1234' });
    assert.equal(lines[0], 'Port is already in use: 127.0.0.1:7426');
    assert.ok(lines.includes('Used by: node (PID 1234)'));
    assert.ok(lines.some(line => line.includes('1234')));
    assert.ok(lines.includes('Or choose another port: pico-bay --port 7427'));
    assert.ok(lines.includes('From this source folder: npm start -- --port 7427'));
    const tried = viewer.portInUseLines('127.0.0.1', 7426, { command: 'node', pid: '1234' }, 3);
    assert.equal(tried[0], 'Ports 7426 to 7429 are already in use: 127.0.0.1');
    assert.ok(tried.includes('Port 7426 is used by: node (PID 1234)'));
    assert.ok(tried.includes('Or choose another port: pico-bay --port 7430'));
  });

  test('cleans up immediately when a serial device disappears before opening', async () => {
    const port = viewer.getPort('/dev/pico-bay-test-disconnected');
    await assert.rejects(port.command(async () => {}), /Board disconnected/);
    assert.equal(port.fd, null);
    assert.equal(port.info, null);
    assert.equal(port.capture, null);
    viewer._test.clearDevices();
  });

  test('keeps the event loop responsive while a USB serial close is stalled', async t => {
    let finishClose;
    t.mock.method(fs, 'close', (_fd, callback) => { finishClose = callback; });
    const port = viewer.getPort('/dev/test-stalled-close');
    port.fd = 42;
    port._close();
    assert.equal(port.fd, null);
    assert.equal(port.closing, true);
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(port._open(), /still closing/);
    await assert.rejects(port._waitForClose(20), /still closing/);
    finishClose(null);
    assert.equal(port.closing, false);
    viewer._test.clearDevices();
  });

  test('waits for an in-flight serial close before starting the next command', async t => {
    let finishClose;
    t.mock.method(fs, 'close', (_fd, callback) => { finishClose = callback; });
    const port = viewer.getPort('/dev/test-close-before-command');
    port.fd = 42;
    port._close();
    let opened = false;
    t.mock.method(port, '_open', () => {
      assert.equal(port.closing, false);
      opened = true;
    });
    const command = port.command(async () => 'backup ready', { rawRepl: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(opened, false);
    finishClose(null);
    assert.equal(await command, 'backup ready');
    assert.equal(opened, true);
    viewer._test.clearDevices();
  });

  test('recovers the command queue after a serial close timeout', async t => {
    const port = viewer.getPort('/dev/test-close-timeout');
    port.closing = true;
    const waitForClose = port._waitForClose.bind(port);
    t.mock.method(port, '_waitForClose', () => waitForClose(20));
    t.mock.method(port, '_open', () => {});
    let ran = false;
    await assert.rejects(port.command(async () => { ran = true; }, { rawRepl: false }), /still closing/);
    assert.equal(ran, false);
    assert.equal(port.busy, false);
    assert.equal(port.inCommand, false);
    port.closing = false;
    t.mock.method(port, '_enterRaw', async () => {});
    t.mock.method(port, '_resume', async () => {});
    assert.equal(await port.command(async () => 'recovered'), 'recovered');
    await port.releaseNow();
    viewer._test.clearDevices();
  });

  test('keeps a halted board open until release resumes its program', async t => {
    const port = viewer.getPort('/dev/test-console-release');
    const monitor = () => {};
    port.fd = 42;
    port.halted = true;
    port.monitors.add(monitor);
    const events = [];
    t.mock.method(port, '_resume', async () => { events.push('resume'); });
    t.mock.method(port, '_close', () => { events.push('close'); port.fd = null; });
    port.removeMonitor(monitor);
    assert.equal(port.fd, 42);
    await port.releaseNow();
    assert.deepEqual(events, ['resume', 'close']);
    viewer._test.clearDevices();
  });

  test('a watched board stays at the prompt until its last console leaves', async t => {
    const port = viewer.getPort('/dev/test-console-stay');
    const monitor = () => {};
    port.fd = 42;
    port.monitors.add(monitor);
    const events = [];
    t.mock.method(port, 'write', async data => { events.push(data === '\x02' ? 'ctrl-b' : 'write'); });
    t.mock.method(port, '_resume', async () => { events.push('resume'); });
    t.mock.method(port, '_close', () => { events.push('close'); port.fd = null; });
    // After a command with a page watching: out of the raw REPL, no restart, port kept open.
    port.halted = true;
    await port._release();
    assert.deepEqual(events, ['ctrl-b']);
    assert.equal(port.stopped, true);
    assert.equal(port.fd, 42);
    // The page leaves: the board's program starts again and the port closes.
    port.removeMonitor(monitor);
    await port.chain;
    assert.deepEqual(events, ['ctrl-b', 'resume', 'close']);
    assert.equal(port.stopped, false);
    // With nothing watching (an MCP client alone), a command restarts the program as before.
    events.length = 0;
    port.fd = 42;
    port.halted = true;
    await port._release();
    assert.deepEqual(events, ['resume', 'close']);
    // A reset restarts it even while a page is watching.
    events.length = 0;
    port.fd = 42;
    port.monitors.add(monitor);
    port.halted = true;
    await port._release(true);
    assert.deepEqual(events, ['resume']);
    viewer._test.clearDevices();
  });

  test('ignores old serial reads after reopening even when the fd is reused', async t => {
    let completeRead;
    t.mock.method(fs, 'read', (_fd, buffer, _offset, _length, _position, callback) => {
      completeRead = error => { buffer.write('stale'); callback(error, error ? 0 : 5); };
    });
    t.mock.method(fs, 'close', (_fd, callback) => callback(null));
    for (const error of [new Error('device disconnected'), null]) {
      const port = viewer.getPort('/dev/test-reopened');
      const info = { firmware: 'micropython' };
      const received = [];
      port.fd = 42;
      port.info = info;
      port._onData = chunk => received.push(chunk);
      const pump = port._pump();
      const oldRead = completeRead;
      port._close();
      port.fd = 42;
      port.connectionGeneration++;
      oldRead(error);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(port.fd, 42);
      assert.equal(port.info, info);
      assert.deepEqual(received, []);
      port._close();
      completeRead(null);
      await pump;
    }
    viewer._test.clearDevices();
  });

  test('does not leave a raw REPL timeout pending when its write fails', async () => {
    const port = viewer.getPort('/dev/test-repl-write-failure');
    port.write = async data => {
      if (data === '\x01') throw new Error('Board disconnected during write');
    };
    try {
      await assert.rejects(port._enterRaw(0), /disconnected during write/);
      assert.equal(port.capture, null);
      // An orphaned read would reject after 400 ms and fail the test process.
      await new Promise(resolve => setTimeout(resolve, 450));
    } finally { viewer._test.clearDevices(); }
  });

  test('preserves a raw REPL reply received before the write completes', async () => {
    const port = viewer.getPort('/dev/test-repl-fast-reply');
    port.inCommand = true;
    port.write = async data => {
      if (data === '\x01') port._onData('raw REPL; CTRL-B to exit\r\n>');
    };
    try {
      await port._enterRaw(0);
      assert.equal(port.capture, null);
    } finally { viewer._test.clearDevices(); }
  });

  test('round-trips stored ZIP backups', () => {
    const zip = viewer.createZipBuffer([{ path: 'code.py', content: Buffer.from('print(1)') }]);
    const entries = viewer.parseRestoreZip(zip);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].path, 'code.py');
    assert.equal(entries[0].content.toString(), 'print(1)');
  });

  test('reads standard Deflate ZIP entries', () => {
    const entries = viewer.parseRestoreZip(makeZipEntry('lib/code.py', 'hello', true));
    assert.equal(entries[0].path, 'lib/code.py');
    assert.equal(entries[0].content.toString(), 'hello');
  });

  test('rejects unsafe and corrupt ZIP entries', () => {
    assert.throws(() => viewer.parseRestoreZip(makeZipEntry('../escape.py', 'bad')), /Invalid ZIP path/);
    const corrupt = makeZipEntry('code.py', 'good');
    corrupt[corrupt.indexOf(Buffer.from('good'))] ^= 0xff;
    assert.throws(() => viewer.parseRestoreZip(corrupt), /checksum failed/);
  });

  test('probes multiple boards in parallel and keeps their metadata separate', async () => {
    let active = 0;
    let maxActive = 0;
    function probePort(firmware, machine, release, uid, writable = false) {
      return {
        info: null,
        probePromise: null,
        async command(fn) {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(resolve => setTimeout(resolve, 10));
          try { return await fn(this); }
          finally { active--; }
        },
        async exec(code) {
          if (code.includes('PVI_IMPL')) return { out: 'PVI_IMPL ' + firmware + '\r\n', err: '' };
          if (code.includes('PVI_DETAILS')) {
            return {
              out: 'PVI_DETAILS ' + Buffer.from(machine).toString('hex') + ' ' + release + ' ' + uid + ' ' + (writable ? '1' : '0') + '\r\n',
              err: '',
            };
          }
          if (code.includes('PVI_MACHINE') && code.includes('PVI_RELEASE') && code.includes('PVI_UID')) {
            return {
              out: 'PVI_MACHINE ' + machine + '\r\nPVI_RELEASE ' + release + '\r\nPVI_UID ' + uid + '\r\n',
              err: '',
            };
          }
          if (code.includes('PVI_MACHINE')) return { out: 'PVI_MACHINE ' + machine + '\r\n', err: '' };
          if (code.includes('PVI_RELEASE')) return { out: 'PVI_RELEASE ' + release + '\r\n', err: '' };
          if (code.includes('PVI_UID')) return { out: 'PVI_UID ' + uid + '\r\n', err: '' };
          if (code.includes('PVI_WRITABLE')) return { out: 'PVI_WRITABLE ' + (writable ? '1' : '0') + '\r\n', err: '' };
          return { out: '', err: '' };
        },
      };
    }

    viewer._test.setDevices([
      { dev: '/dev/board-a', port: probePort('micropython', 'Generic ESP32 module with ESP32', '1.25.0', 'aaaa1111') },
      { dev: '/dev/board-b', port: probePort('circuitpython', 'Pico 2 W', '10.2.1', 'bbbb2222', true) },
    ]);
    try {
      const boards = await viewer.scanDevices();
      assert.equal(maxActive, 2);
      assert.deepEqual(boards.map(board => [board.firmware, board.machine, board.release, board.uid]), [
        ['micropython', 'Generic ESP32 module with ESP32', '1.25.0', 'aaaa1111'],
        ['circuitpython', 'Pico 2 W', '10.2.1', 'bbbb2222'],
      ]);
      assert.deepEqual(boards.map(board => board.label), ['ESP32', 'Pico 2 W']);
      assert.equal(boards[1].readOnly, false);
      assert.equal(boards[1].capabilities.write, true);
    } finally {
      viewer._test.clearDevices();
    }
  });
});

describe('MCP protocol', () => {
  const modernMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };

  test('supports modern discovery and deterministic tool listing', async () => {
    const discover = await viewer.dispatchMcp({
      jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta },
    });
    assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
    assert.equal(discover.result.resultType, 'complete');
    assert.equal(discover.result.capabilities.tools.listChanged, false);

    const first = await viewer.dispatchMcp({
      jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: modernMeta },
    });
    const second = await viewer.dispatchMcp({
      jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: modernMeta },
    });
    assert.deepEqual(first.result.tools, second.result.tools);
    assert.deepEqual(first.result.tools.map(tool => tool.name), [
      'pico_boards_list',
      'pico_files_list',
      'pico_file_read',
      'pico_file_write',
      'pico_directory_create',
      'pico_path_rename',
      'pico_path_delete',
      'pico_python_run',
      'pico_board_interrupt',
      'pico_board_reset',
      'pico_board_bootloader',
      'pico_ctrlpi_install',
      'pico_ui',
      'pico_install',
    ]);
    assert.ok(first.result.tools.every(tool => !Object.hasOwn(tool, 'handler')));
    // Same name as pi-bay's pi_files_list.
    const filesList = first.result.tools.find(tool => tool.name === 'pico_files_list');
    assert.deepEqual(Object.keys(filesList.inputSchema.properties), ['board_id', 'show_hidden']);
  });

  test('checks and installs MicroPython on a confirmed BOOTSEL model', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-bootsel-mcp-'));
    const device = {
      dev: 'bootsel:/dev/sdz1', uid: 'BOOTSEL-ID', ok: true, bootMode: true,
      firmware: 'bootsel', firmwareLabel: 'BOOTSEL', machine: 'RP2350',
      label: 'RP2350', serial: '', readOnly: true, mountRoot: root, blockDevice: '/dev/sdz1',
      capabilities: { read: false, write: false, run: false, console: false },
    };
    const calls = [];
    viewer._test.setDevices([]);
    viewer._test.setBootselDevices([device]);
    viewer._test.setBootselInstaller(async (dev, firmware) => {
      calls.push([dev, firmware]);
      return { ok: true, bytes: 1234 };
    });
    const call = (id, args) => viewer.dispatchMcp({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'pico_install', arguments: args, _meta: modernMeta },
    });
    try {
      const boards = await viewer.dispatchMcp({
        jsonrpc: '2.0', id: 8, method: 'tools/call',
        params: { name: 'pico_boards_list', arguments: {}, _meta: modernMeta },
      });
      assert.deepEqual(boards.result.structuredContent.boards.map(board => board.board_id), ['BOOTSEL-ID']);
      const bootsel = boards.result.structuredContent.boards[0];
      assert.deepEqual(bootsel.installable_firmware, ['micropython']);
      assert.equal(bootsel.boot_mode, true);

      const check = await call(9, {
        board_id: 'BOOTSEL-ID', action: 'check', firmware: 'micropython',
      });
      assert.equal(check.result.structuredContent.status, 'ready');
      assert.deepEqual(check.result.structuredContent.models.map(model => model.wifi), [false, true]);

      const noWifi = await call(10, {
        board_id: 'BOOTSEL-ID', action: 'install', firmware: 'micropython', confirmed: true,
      });
      assert.equal(noWifi.result.isError, true);
      assert.match(noWifi.result.content[0].text, /wifi is required/);

      const unconfirmed = await call(11, {
        board_id: 'BOOTSEL-ID', action: 'install', firmware: 'micropython', wifi: true,
      });
      assert.equal(unconfirmed.result.isError, true);
      assert.match(unconfirmed.result.content[0].text, /confirmed must be true/);

      const installed = await call(12, {
        board_id: 'BOOTSEL-ID', action: 'install', firmware: 'micropython', wifi: true, confirmed: true,
      });
      assert.equal(installed.result.structuredContent.status, 'installed');
      assert.equal(installed.result.structuredContent.model, 'Raspberry Pi Pico 2 W');
      assert.deepEqual(calls, [['bootsel:/dev/sdz1', 'pico2-w']]);

      viewer._test.setBootselDevices([{ ...device, mountRoot: null }]);
      const needsMount = await call(13, {
        board_id: 'BOOTSEL-ID', action: 'check', firmware: 'micropython',
      });
      assert.equal(needsMount.result.structuredContent.status, 'needs_mount');
      assert.equal(needsMount.result.structuredContent.command, 'udisksctl mount --block-device /dev/sdz1');
    } finally {
      viewer._test.clearDevices();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('checks and installs MicroPython on a confirmed ESP DOWNLOAD board', async () => {
    const firmware = viewer.espFirmwareForChip('ESP32-S3');
    const device = {
      dev: '/dev/test-esp-install', uid: 'ESP-INSTALL-ID', ok: true, bootMode: true,
      bootloader: 'esp-rom', firmware: 'esp-bootloader', firmwareLabel: 'Download mode',
      machine: 'ESP32-S3', label: 'ESP32-S3', serial: '', readOnly: true,
      bootDetails: {
        securityChecked: true, installSupported: true,
        secureDownload: false, secureBoot: false, flashEncryption: false,
      },
      installFirmware: { id: firmware.id, name: firmware.name, build: firmware.build,
        page: firmware.page, address: firmware.offset },
      capabilities: { read: false, write: false, run: false, console: false },
    };
    viewer._test.setDevices([{ dev: device.dev, port: fakePort(device) }]);
    const calls = [];
    viewer._test.setEspInstaller(async (dev, _download, _progress, options) => {
      calls.push({ dev, options });
      return { ok: true, bytes: 4567 };
    });
    const call = (id, args) => viewer.dispatchMcp({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'pico_install', arguments: args, _meta: modernMeta },
    });
    try {
      const check = await call(14, {
        board_id: device.uid, action: 'check', firmware: 'micropython',
      });
      assert.equal(check.result.structuredContent.status, 'ready');
      assert.equal(check.result.structuredContent.build, 'ESP32_GENERIC_S3');
      const unconfirmed = await call(15, {
        board_id: device.uid, action: 'install', firmware: 'micropython',
      });
      assert.equal(unconfirmed.result.isError, true);
      assert.match(unconfirmed.result.content[0].text, /confirmed must be true/);
      const installed = await call(16, {
        board_id: device.uid, action: 'install', firmware: 'micropython', confirmed: true,
      });
      assert.equal(installed.result.structuredContent.status, 'installed');
      assert.equal(installed.result.structuredContent.model, 'MicroPython for ESP32-S3');
      assert.equal(installed.result.structuredContent.storage_initialized, true);
      assert.deepEqual(calls, [{ dev: device.dev, options: { initializeStorage: true } }]);
    } finally { viewer._test.clearDevices(); }
  });

  test('supports the legacy initialize handshake', async () => {
    const response = await viewer.dispatchMcp({
      jsonrpc: '2.0', id: 'init', method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    assert.equal(response.result.protocolVersion, '2025-11-25');
    assert.equal(response.result.serverInfo.name, 'pico-bay');
    assert.equal(response.result.resultType, undefined);
  });

  test('calls board tools and reports correctable failures as tool errors', async () => {
    const info = firmwareInfo('micropython', false);
    const port = fakePort(info);
    viewer._test.setDevices([{ dev: info.dev, port }]);
    try {
      const boards = await viewer.dispatchMcp({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'pico_boards_list', arguments: {}, _meta: modernMeta },
      });
      assert.equal(boards.result.structuredContent.boards[0].board_id, info.uid);

      const read = await viewer.dispatchMcp({
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: {
          name: 'pico_file_read',
          arguments: { board_id: info.uid, path: 'code.py' },
          _meta: modernMeta,
        },
      });
      assert.equal(read.result.structuredContent.content, 'print(1)');
      assert.equal(read.result.structuredContent.encoding, 'utf8');

      const badPath = await viewer.dispatchMcp({
        jsonrpc: '2.0', id: 6, method: 'tools/call',
        params: {
          name: 'pico_file_read',
          arguments: { board_id: info.uid, path: '../secret' },
          _meta: modernMeta,
        },
      });
      assert.equal(badPath.result.isError, true);
      assert.match(badPath.result.content[0].text, /Bad path/);
    } finally {
      viewer._test.clearDevices();
    }
  });

  test('keeps unknown tools as protocol errors', async () => {
    const response = await viewer.dispatchMcp({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'missing', arguments: {}, _meta: modernMeta },
    });
    assert.equal(response.error.code, -32602);
  });
});

// An app.mpy, upgrader.mpy and main.py that pass ctrlpiFileError(), for the mocked install route.
const FAKE_APP_MPY = Buffer.concat([Buffer.from([0x4d, 6, 0, 31]), Buffer.alloc(3000, 1)]);
const FAKE_UPGRADER_MPY = Buffer.concat([Buffer.from([0x4d, 6, 0, 31]), Buffer.alloc(1500, 1)]);
const FAKE_MAIN_PY = Buffer.from('# Load the compiled application.\n\nimport app\n');

describe('Host allowlist', () => {
  test('accepts IP addresses, localhost and this machine\'s own name', () => {
    for (const host of ['127.0.0.1:7426', '192.168.1.50:7426', '10.0.0.7', '[::1]:7426', '[fd00::5]', 'localhost:7426', 'LOCALHOST']) {
      assert.equal(viewer.hostAllowed(host, [], 'pi4'), true, host);
    }
    assert.equal(viewer.hostAllowed('pi4:7426', [], 'pi4'), true);
    assert.equal(viewer.hostAllowed('pi4.local:7426', [], 'pi4'), true);
    assert.equal(viewer.hostAllowed('macbook:7426', [], 'MacBook.local'), true, 'a macOS name already ending in .local');
    assert.equal(viewer.hostAllowed('macbook.local', [], 'MacBook.local'), true);
  });

  test('refuses other names unless they are allowed', () => {
    for (const host of ['evil.example:7426', 'pi4.evil.example', '127.0.0.1.nip.io', 'a@127.0.0.1', '', undefined]) {
      assert.equal(viewer.hostAllowed(host, [], 'pi4'), false, String(host));
    }
    assert.equal(viewer.hostAllowed('pi4.lan:7426', [], 'pi4'), false);
    assert.equal(viewer.hostAllowed('pi4.lan:7426', ['pi4.lan'], 'pi4'), true);
    assert.equal(viewer.hostAllowed('PI4.LAN.', ['pi4.lan'], 'pi4'), true);
  });
});

describe('ctrlPi API install', () => {
  test('keeps every existing setting and only replaces the key and name', () => {
    const existing = JSON.stringify({
      api_key: 'old', name: 'old-name', gpios: { 26: { type: 'output' } },
      sensors: { t: { script: 'cpu-temp.py' } }, bridges: { matter: 'http://x' },
    });
    const files = Object.fromEntries(viewer.ctrlpiInstallFiles(
      { key: 'new"key\\', name: 'lab', ssid: 'home', pass: 'p=1' }, { config: existing, hasCpuTemp: true }));
    const config = JSON.parse(files['config.json']);
    assert.equal(config.api_key, 'new"key\\');
    assert.equal(config.name, 'lab');
    assert.deepEqual(config.gpios, { 26: { type: 'output' } });
    assert.deepEqual(config.bridges, { matter: 'http://x' });
    assert.equal(files['wifi.txt'], 'SSID = home\nPASSWORD = p=1\n');
    assert.ok(!('scripts/cpu-temp.py' in files), 'an existing sensor script is not replaced');
  });

  test('a blank name falls back to the default, an unreadable config starts fresh', () => {
    const files = Object.fromEntries(viewer.ctrlpiInstallFiles(
      { key: 'k', name: '', ssid: 's', pass: '' }, { config: '{broken', hasCpuTemp: false }));
    assert.deepEqual(JSON.parse(files['config.json']), { api_key: 'k' });
    assert.ok('scripts/cpu-temp.py' in files);
  });

  test('an empty key keeps the board\'s own, else the default', () => {
    const config = files => JSON.parse(Object.fromEntries(files)['config.json']);
    const own = { config: '{"api_key": "board-key", "name": "lab"}', hasCpuTemp: true };
    for (const form of [{ key: '', name: 'lab', ssid: 's' }, { key: '   ', name: 'lab', ssid: 's' }, { name: 'lab', ssid: 's' }]) {
      assert.equal(config(viewer.ctrlpiInstallFiles(form, own)).api_key, 'board-key');
      assert.equal(config(viewer.ctrlpiInstallFiles(form, {})).api_key, 'your-secret-key');
      assert.equal(config(viewer.ctrlpiInstallFiles(form, { config: '{"api_key": ""}' })).api_key, 'your-secret-key');
    }
    assert.throws(() => viewer.ctrlpiInstallFiles({ key: '', ssid: '' }, {}), /WiFi SSID is required/);
  });

  test('Install ctrlPi API is shown greyed out on a board it cannot run on, and a disabled menu item is grey', () => {
    const page = fs.readFileSync(path.join(PROJECT_DIR, 'page.html'), 'utf8');
    assert.match(page, /var circuitPython = !!device && device\.firmware === 'circuitpython';/);
    assert.match(page, /ctrlPiBtn\.style\.display = on && !folderSelected \? 'block' : 'none';/);
    assert.match(page, /if \(!ctrlPiKind\) ctrlPiBtn\.disabled = true;/);
    // An ESP32 chip other than the classic, S3 and C3 is offered, with a note in the form.
    assert.match(page, /var ctrlPiUnofficial = ctrlPiKind === 'esp32' && /);
    assert.match(page, /<div id="ctrlpi-unofficial" hidden /);
    assert.match(page, /#menu button\.danger:disabled, #menu #ctrlpi-install-btn:disabled, #menu #key-btn:disabled \{ color: #8c959f !important; \}/);
    // Install ctrlPi API sits just above the key item, both blue; a board with the agent gets Reinstall.
    assert.ok(page.indexOf('id="ctrlpi-install-btn"') < page.indexOf('id="key-btn"'));
    assert.match(page, /<button id="key-btn" style="color: #0969da;"/);
    assert.match(page, /\(top\('app\.mpy'\) && top\('config\.json'\) \? 'Reinstall' : 'Install'\) \+ ' ctrlPi API'/);
  });

  test('the form shows the default key in grey and does not require one', () => {
    const page = fs.readFileSync(path.join(PROJECT_DIR, 'page.html'), 'utf8');
    assert.match(page, /<input id="ctrlpi-key" autocomplete="off" placeholder="your-secret-key">/);
    assert.match(page, /<input id="ctrlpi-ssid" autocomplete="off" required>/);
  });

  test('keepOmitted keeps the board\'s own key and name, and defaults a missing key', () => {
    const config = files => JSON.parse(Object.fromEntries(files)['config.json']);
    const own = { config: '{"api_key": "board-key", "name": "lab", "logs": true}', hasCpuTemp: true };
    // Left out: the board's own values stay.
    assert.deepEqual(config(viewer.ctrlpiInstallFiles({ ssid: 's' }, own, 'pico', { keepOmitted: true })),
      { api_key: 'board-key', name: 'lab', logs: true });
    // Given: they replace the board's; an empty name resets it to the agent's default.
    assert.deepEqual(config(viewer.ctrlpiInstallFiles({ key: 'k', name: '', ssid: 's' }, own, 'pico', { keepOmitted: true })),
      { api_key: 'k', logs: true });
    // No config on the board: the default key, and the agent names itself.
    assert.deepEqual(config(viewer.ctrlpiInstallFiles({ ssid: 's' }, {}, 'pico', { keepOmitted: true })),
      { api_key: 'your-secret-key' });
  });

  test('refuses a missing SSID and any line break', () => {
    for (const form of [{ key: 'k' }, { key: 'k', ssid: 's', pass: 'a\rb' }, { key: 'k\nx', ssid: 's' }]) {
      assert.throws(() => viewer.ctrlpiInstallFiles(form, {}), error => error.status === 400);
    }
  });

  test('picks the agent for the board: pico-gpio-api or esp32-gpio-api', () => {
    const kind = (machine, firmware = 'micropython') => viewer.ctrlpiBoardKind({ machine, firmware });
    assert.equal(kind('Raspberry Pi Pico W with RP2040'), 'pico');
    assert.equal(kind('Raspberry Pi Pico 2 W with RP2350'), 'pico');
    assert.equal(kind('Generic ESP32 module with ESP32'), 'esp32');
    assert.equal(kind('ESP32S3 module with ESP32S3'), 'esp32');
    assert.equal(kind('ESP32C3 module with ESP32C3'), 'esp32');
    assert.equal(kind('ESP32C6 module with ESP32C6'), 'esp32');
    // Allowed, but not officially supported.
    assert.equal(kind('ESP32-S2 module with ESP32-S2'), 'esp32');
    assert.equal(kind('ESP32C5 module with ESP32C5'), 'esp32');
    assert.equal(kind('Generic ESP32 module with ESP32', 'circuitpython'), null);
    assert.equal(kind('Raspberry Pi Pico W with rp2040', 'circuitpython'), null);
    assert.equal(kind('Raspberry Pi Pico with RP2040'), null, 'no Wi-Fi, no agent');
  });

  test('an ESP32 install gets the ESP32 sample sensor', () => {
    const form = { key: 'k', ssid: 'home', pass: 'p' };
    const esp = Object.fromEntries(viewer.ctrlpiInstallFiles(form, {}, 'esp32'));
    const pico = Object.fromEntries(viewer.ctrlpiInstallFiles(form, {}, 'pico'));
    assert.match(esp['scripts/cpu-temp.py'], /import esp32/);
    assert.match(pico['scripts/cpu-temp.py'], /ADC\(4\)/);
  });

  test('checks downloaded app.mpy, upgrader.mpy and main.py like the agent\'s own upgrade does', () => {
    assert.equal(viewer.ctrlpiFileError('app.mpy', FAKE_APP_MPY), null);
    assert.equal(viewer.ctrlpiFileError('upgrader.mpy', FAKE_UPGRADER_MPY), null);
    assert.match(viewer.ctrlpiFileError('upgrader.mpy', FAKE_UPGRADER_MPY.subarray(0, 500)), /size/);
    assert.match(viewer.ctrlpiFileError('upgrader.mpy', Buffer.concat([Buffer.from('<html>'), FAKE_UPGRADER_MPY])), /mpy/);
    assert.equal(viewer.ctrlpiFileError('main.py', FAKE_MAIN_PY), null);
    assert.match(viewer.ctrlpiFileError('app.mpy', FAKE_APP_MPY.subarray(0, 100)), /size/);
    assert.match(viewer.ctrlpiFileError('app.mpy', Buffer.concat([Buffer.from('<html>'), FAKE_APP_MPY])), /mpy/);
    assert.match(viewer.ctrlpiFileError('main.py', Buffer.from('# x\n')), /size/);
    assert.match(viewer.ctrlpiFileError('main.py', Buffer.from('# loader\nimport app\n\0 trailing junk\n')), /binary/);
    assert.match(viewer.ctrlpiFileError('main.py', Buffer.from('<html>not a script at all</html>\n')), /import/);
  });
});

describe('mocked HTTP API', () => {
  let server;
  let baseUrl;
  let microPort;
  let circuitPort;
  let finishBootselInstall;
  let finishEspInstall;
  let espInstallOptions;
  const initializedStorage = [];

  before(async () => {
    const micro = firmwareInfo('micropython', false);
    const circuit = firmwareInfo('circuitpython', true);
    microPort = fakePort(micro);
    circuitPort = fakePort(circuit);
    viewer._test.setDevices([
      { dev: micro.dev, port: microPort },
      { dev: circuit.dev, port: circuitPort },
    ]);
    server = viewer.createServer({
      logDevices: false,
      logErrors: false,
      mcpHttp: true,
      configFile: MCP_CONFIG_FILE,
      installBootsel: async (dev, firmware, _download, progress) => {
        progress({ stage: 'validating', percent: 0 });
        await new Promise(resolve => { finishBootselInstall = resolve; });
        return { ok: true, dev, firmware: 'MicroPython for Pico W', firmwareId: firmware };
      },
      installEsp: async (dev, _download, progress, options) => {
        espInstallOptions = options;
        progress({ stage: 'writing', percent: 42 });
        await new Promise(resolve => { finishEspInstall = resolve; });
        return { ok: true, dev, firmware: 'MicroPython for ESP32' };
      },
      initializeStorage: async dev => {
        initializedStorage.push(dev);
        return { ok: true, initialized: true, fsTotal: 2097152, fsFree: 2088960 };
      },
      fetchCtrlpiAgent: async () => [['app.mpy', FAKE_APP_MPY], ['upgrader.mpy', FAKE_UPGRADER_MPY], ['main.py', FAKE_MAIN_PY]],
      allowHosts: ['pico.lab'],
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = 'http://127.0.0.1:' + server.address().port;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    viewer._test.clearDevices();
  });

  async function api(path, options) {
    const response = await fetch(baseUrl + path, options);
    const body = await response.json();
    return { response, body };
  }

  test('installs the ctrlPi API only after validating the form', async () => {
    const dev = encodeURIComponent(microPort.info.dev);
    const writes = from => microPort.calls.slice(from).filter(c => /^_f = open\('/.test(c)).map(c => /open\('([^']+)'/.exec(c)[1]);
    const post = body => fetch(baseUrl + '/api/ctrlpi/install?dev=' + dev, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    // A board no agent runs on is refused before anything is read or written.
    let from = microPort.calls.length;
    let response = await post({ key: 'k', ssid: 'home', pass: 'p' });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /needs a Pico W/);
    assert.deepEqual(writes(from), []);

    const machine = microPort.info.machine;
    microPort.info.machine = 'Raspberry Pi Pico W with RP2040';
    try {
      from = microPort.calls.length;
      response = await post({ key: 'k', ssid: 'home\nPASSWORD = x', pass: 'p' });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /line break/);
      assert.deepEqual(writes(from), [], 'nothing is written when the form is invalid');

      from = microPort.calls.length;
      response = await post({ key: 'k"1', name: 'lab', ssid: 'home', pass: 'p' });
      assert.equal(response.status, 200);
      assert.deepEqual(writes(from), ['app.mpy', 'upgrader.mpy', 'main.py', 'config.json', 'wifi.txt', 'scripts/cpu-temp.py']);
      assert.ok(!microPort.calls.slice(from).some(c => c.includes("_rm('upgrade.lock')")), 'no lock, nothing removed');

      // A leftover upgrade.lock is removed before the agent is written.
      const exec = microPort.exec;
      microPort.exec = async function (code) {
        if (!code.includes("print('PVF'")) return exec.call(this, code);
        this.calls.push(code);
        return { out: 'PVF 0 7 0 code.py\r\nPVF 0 80 0 upgrade.lock\r\n', err: '' };
      };
      try {
        from = microPort.calls.length;
        response = await post({ key: 'k', ssid: 'home', pass: 'p' });
        assert.equal(response.status, 200);
        const calls = microPort.calls.slice(from);
        const removed = calls.findIndex(c => c.includes("_rm('upgrade.lock')"));
        assert.ok(removed >= 0, 'upgrade.lock removed');
        assert.ok(removed < calls.findIndex(c => c.includes("open('app.mpy'")), 'before app.mpy is written');
      } finally {
        microPort.exec = exec;
      }
    } finally {
      microPort.info.machine = machine;
    }
  });

  test('answers only requests addressed to an allowed host', async () => {
    const status = (host, path, method = 'GET') => new Promise((resolve, reject) => {
      const req = http.request(baseUrl + path, { method, headers: { Host: host } }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    const port = new URL(baseUrl).port;
    assert.equal(await status('evil.example:' + port, '/'), 403);
    assert.equal(await status('evil.example:' + port, '/api/devices'), 403);
    assert.equal(await status('evil.example:' + port, '/mcp', 'POST'), 403);
    assert.equal(await status('192.168.1.50:' + port, '/'), 200);
    assert.equal(await status('pico.lab:' + port, '/api/devices'), 200);
  });

  test('reports firmware capabilities', async () => {
    const { response, body } = await api('/api/devices');
    assert.equal(response.status, 200);
    assert.match(body.serverInstance, /^\d+-\d+$/);
    assert.ok(body.devices.every(device => device.bootloaderMode === null), 'unknown boards have no bootloader action');
    assert.deepEqual(body.devices.map(device => [device.firmware, device.readOnly]).sort(), [
      ['circuitpython', true],
      ['micropython', false],
    ]);
  });

  test('offers ESP32 storage recovery for create, upload, folder, and ZIP restore flows', async () => {
    const response = await fetch(baseUrl + '/');
    assert.equal(response.status, 200);
    const html = await response.text();
    const recoveredRoutes = [...html.matchAll(
      /withEspStorageRecovery\(function \(\) \{\s*return api\('([^']+)/g,
    )].map(match => match[1]);
    assert.ok(recoveredRoutes.some(route => route.startsWith('/api/touch?')));
    assert.ok(recoveredRoutes.some(route => route.startsWith('/api/file?')));
    assert.ok(recoveredRoutes.some(route => route.startsWith('/api/mkdir?')));
    assert.ok(recoveredRoutes.includes('/api/restore'));
  });

  test('requires confirmation before initializing ESP32 storage', async () => {
    const dev = encodeURIComponent('/dev/test-micropython');
    const denied = await api('/api/storage/initialize?dev=' + dev, { method: 'POST' });
    assert.equal(denied.response.status, 400);
    assert.match(denied.body.error, /confirmed/);
    const initialized = await api('/api/storage/initialize?confirmed=1&dev=' + dev, { method: 'POST' });
    assert.equal(initialized.response.status, 200);
    assert.equal(initialized.body.fsTotal, 2097152);
    assert.deepEqual(initializedStorage, ['/dev/test-micropython']);
  });

  test('installs an explicitly selected BOOTSEL firmware', async () => {
    const started = await api('/api/bootsel/install?dev=bootsel%3A%2Fdev%2Fsda1&firmware=pico-w', {
      method: 'POST',
    });
    assert.equal(started.response.status, 202);
    assert.equal(started.body.status, 'running');
    await new Promise(resolve => setImmediate(resolve));
    const active = await api('/api/bootsel/install/status?id=' + started.body.id);
    assert.equal(active.body.stage, 'validating');
    finishBootselInstall();
    let completed;
    for (let attempt = 0; attempt < 10; attempt++) {
      completed = await api('/api/bootsel/install/status?id=' + started.body.id);
      if (completed.body.status === 'complete') break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(completed.body.status, 'complete');
    assert.deepEqual(completed.body.result, {
      ok: true, dev: 'bootsel:/dev/sda1', firmware: 'MicroPython for Pico W', firmwareId: 'pico-w',
    });
  });

  test('requires confirmation and installs ESP32 firmware on the selected serial port', async () => {
    const dev = encodeURIComponent('/dev/test-micropython');
    const denied = await api('/api/esp/install?dev=' + dev, { method: 'POST' });
    assert.equal(denied.response.status, 400);
    assert.match(denied.body.error, /confirmed/);
    const started = await api('/api/esp/install?confirmed=1&initialize=1&dev=' + dev, { method: 'POST' });
    assert.equal(started.response.status, 202);
    assert.equal(started.body.status, 'running');
    assert.equal(started.body.initializeStorage, true);
    await new Promise(resolve => setImmediate(resolve));
    const devices = await api('/api/devices');
    const installing = devices.body.devices.find(device => device.dev === '/dev/test-micropython');
    assert.equal(installing.installJob.stage, 'writing');
    assert.equal(installing.installJob.percent, 42);
    assert.equal(installing.installJob.initializeStorage, true);
    assert.deepEqual(espInstallOptions, { initializeStorage: true });
    finishEspInstall();
    let completed;
    for (let attempt = 0; attempt < 10; attempt++) {
      completed = await api('/api/esp/install/status?id=' + started.body.id);
      if (completed.body.status === 'complete') break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(completed.response.status, 200);
    assert.equal(completed.body.status, 'complete');
    assert.deepEqual(completed.body.result, {
      ok: true, dev: '/dev/test-micropython', firmware: 'MicroPython for ESP32',
    });
  });

  test('logs background installation failures once while HTTP MCP remains quiet', async () => {
    const lines = [];
    const local = viewer.createServer({
      logDevices: false, mcpHttp: true, configFile: MCP_CONFIG_FILE, errorLogger: line => lines.push(line),
      installEsp: async (_dev, _download, progress) => {
        progress({ stage: 'writing', percent: 12 });
        throw new Error('ESP ROM rejected command 0x03 (error 0x05)');
      },
    });
    await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + local.address().port;
    try {
      const response = await fetch(url + '/api/esp/install?confirmed=1&dev=/dev/test-micropython', { method: 'POST' });
      const job = await response.json();
      assert.equal(response.status, 202);
      for (let i = 0; i < 2; i++) {
        const status = await (await fetch(url + '/api/esp/install/status?id=' + job.id)).json();
        assert.equal(status.status, 'failed');
      }
      assert.equal(lines.length, 1);
      assert.match(lines[0], /ESP32 installation \(writing\) failed: .*\/dev\/test-micropython.*command 0x03/);
      await fetch(url + '/mcp', { method: 'POST', headers: DEFAULT_KEY, body: '{' });
      assert.equal(lines.length, 1, 'MCP failures do not add terminal logs');
    } finally {
      await new Promise(resolve => local.close(resolve));
    }
  });

  test('serves the packaged README for the full-screen help view', async () => {
    const response = await fetch(baseUrl + '/api/readme');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/markdown/);
    assert.match(await response.text(), /^# Pico Bay/m);
  });

  test('serves the License linked from the README', async () => {
    const response = await fetch(baseUrl + '/LICENSE');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/plain/);
    assert.match(await response.text(), /MIT License/);
  });

  test('allows CircuitPython reads and interactive console input', async () => {
    const dev = encodeURIComponent('/dev/test-circuitpython');
    const listing = await api('/api/files?dev=' + dev);
    assert.equal(listing.response.status, 200);
    assert.equal(listing.body.files[0].path, 'code.py');
    const defaultListCode = circuitPort.calls.find(code => code.includes("print('PVF'"));
    assert.match(defaultListCode, /n\.startswith\('\.'\)/);

    const fullListing = await api('/api/files?system=1&dev=' + dev);
    assert.equal(fullListing.response.status, 200);
    const listCalls = circuitPort.calls.filter(code => code.includes("print('PVF'"));
    assert.doesNotMatch(listCalls[listCalls.length - 1], /n\.startswith\('\.'\)/);

    const file = await api('/api/file?path=code.py&dev=' + dev);
    assert.equal(file.body.text, 'print(1)');

    const consoleResult = await api('/api/run?dev=' + dev, { method: 'POST', body: 'print(2)' });
    assert.equal(consoleResult.response.status, 200);
    assert.equal(consoleResult.body.ok, true);
  });

  test('downloads backups as standard ZIP files', async () => {
    const dev = encodeURIComponent('/dev/test-circuitpython');
    const response = await fetch(baseUrl + '/api/zip?dev=' + dev);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    assert.match(response.headers.get('content-disposition'), /filename="[^"]+\.zip"/);
    assert.equal((await response.arrayBuffer()).byteLength > 0, true);
  });

  test('fails a backup when a file cannot be read instead of writing an empty entry', async t => {
    const originalExec = circuitPort.exec;
    t.mock.method(circuitPort, 'exec', async function (code) {
      if (code.includes("print('PVD'")) throw new Error('USB read failed');
      return originalExec.call(this, code);
    });
    const { response, body } = await api('/api/zip?dev=' + encodeURIComponent('/dev/test-circuitpython'));
    assert.equal(response.status, 500);
    assert.match(body.error, /USB read failed/);
  });

  test('rejects CircuitPython writes but allows file execution', async () => {
    const dev = encodeURIComponent('/dev/test-circuitpython');
    const write = await api('/api/file?path=new.py&dev=' + dev, { method: 'PUT', body: 'x' });
    assert.equal(write.response.status, 500);
    assert.match(write.body.error, /read-only/);

    const run = await api('/api/run?path=code.py&dev=' + dev, { method: 'POST' });
    assert.equal(run.response.status, 200);
    assert.equal(run.body.ok, true);
  });

  test('enters BOOTSEL on read-only CircuitPython Pico and Pico 2 boards', async () => {
    const saved = circuitPort.info;
    try {
      for (const machine of ['Raspberry Pi Pico with rp2040', 'Raspberry Pi Pico W with rp2040',
        'Raspberry Pi Pico 2 with rp2350', 'Raspberry Pi Pico 2 W with rp2350']) {
        circuitPort.info = { ...saved, machine };
        const result = await api('/api/bootloader?dev=' + encodeURIComponent(saved.dev), { method: 'POST' });
        assert.equal(result.response.status, 200);
        assert.equal(result.body.ok, true);
        assert.equal(circuitPort.calls.at(-1),
          'import microcontroller\nmicrocontroller.on_next_reset(microcontroller.RunMode.BOOTLOADER)\nmicrocontroller.reset()');
      }
    } finally {
      circuitPort.info = saved;
    }
  });

  test('rejects unsupported bootloader targets and failures before the reset command', async () => {
    const saved = microPort.info;
    const command = microPort.command;
    try {
      const url = '/api/bootloader?dev=' + encodeURIComponent(saved.dev);
      const unsupported = await api(url, { method: 'POST' });
      assert.equal(unsupported.response.status, 500);
      assert.match(unsupported.body.error, /unavailable/);
      microPort.info = { ...saved, machine: 'Raspberry Pi Pico with RP2040' };
      microPort.command = async () => { throw new Error('timed out waiting for the board'); };
      const failed = await api(url, { method: 'POST' });
      assert.equal(failed.response.status, 500);
      assert.match(failed.body.error, /timed out/);
    } finally {
      microPort.info = saved;
      microPort.command = command;
    }
  });

  test('attempts download mode on ESP board or explicitly requested mode=download even if probe failed', async () => {
    const saved = microPort.info;
    const command = microPort.command;
    try {
      microPort.info = null;
      microPort.probeFailure = {
        error: new Error('Board reports watchdog resets during flash boot and does not respond to MicroPython or the download bootloader.'),
        retryAt: Infinity,
      };
      microPort.command = async fn => fn(microPort);
      const url = '/api/bootloader?dev=' + encodeURIComponent(saved.dev) + '&mode=download';
      const result = await api(url, { method: 'POST' });
      assert.equal(result.response.status, 200);
      assert.equal(result.body.manual, true);
    } finally {
      microPort.info = saved;
      microPort.probeFailure = null;
      microPort.command = command;
    }
  });

  test('installs the ctrlPi API through the pico_ctrlpi_install MCP tool', async () => {
    const tool = viewer.MCP_TOOLS.find(t => t.name === 'pico_ctrlpi_install');
    const writes = from => microPort.calls.slice(from).filter(c => /^_f = open\('/.test(c)).map(c => /open\('([^']+)'/.exec(c)[1]);
    const saved = microPort.info;
    microPort.info = { ...firmwareInfo('micropython', false), machine: 'Raspberry Pi Pico W with RP2040' };
    viewer._test.setDevices([
      { dev: '/dev/test-micropython', port: microPort },
      { dev: '/dev/test-circuitpython', port: circuitPort },
    ]);
    viewer._test.setCtrlpiAgentFetcher(async () => [['app.mpy', FAKE_APP_MPY], ['upgrader.mpy', FAKE_UPGRADER_MPY], ['main.py', FAKE_MAIN_PY]]);
    const args = { board_id: '/dev/test-micropython', api_key: 'k', wifi_ssid: 'home', wifi_password: 'p', name: 'lab' };
    try {
      // Nothing is read or written without the user's confirmation.
      let from = microPort.calls.length;
      await assert.rejects(tool.handler({ ...args, confirmed: false }), /confirmed must be true/);
      assert.deepEqual(microPort.calls.slice(from), []);

      from = microPort.calls.length;
      const result = await tool.handler({ ...args, confirmed: true });
      assert.equal(result.structuredContent.ok, true);
      assert.equal(result.structuredContent.kind, 'pico');
      assert.deepEqual(writes(from), ['app.mpy', 'upgrader.mpy', 'main.py', 'config.json', 'wifi.txt', 'scripts/cpu-temp.py']);

      assert.equal(result.structuredContent.warning, undefined);

      // Without api_key and name on a board with no config.json: the default key, with a warning.
      const { api_key: _key, name: _name, ...bare } = args;
      const defaulted = await tool.handler({ ...bare, confirmed: true });
      assert.equal(defaulted.structuredContent.ok, true);
      assert.match(defaulted.structuredContent.warning, /default API key your-secret-key/);

      // A board no agent runs on is refused.
      microPort.info = { ...firmwareInfo('micropython', false), machine: 'Raspberry Pi Pico with RP2040' };
      await assert.rejects(tool.handler({ ...args, confirmed: true }), /needs a Pico W/);
    } finally {
      viewer._test.setCtrlpiAgentFetcher(null);
      microPort.info = saved;
      microPort.probeFailure = null;
    }
  });

  test('pico_python_run waits timeout_ms, then interrupts a program still running', async () => {
    const tool = viewer.MCP_TOOLS.find(t => t.name === 'pico_python_run');
    assert.equal(viewer.MCP_TOOLS.find(t => t.name === 'pico_board_interrupt').annotations.destructiveHint, false);
    const saved = { info: microPort.info, exec: microPort.exec, fd: microPort.fd };
    microPort.info = { ...firmwareInfo('micropython', false), machine: 'Raspberry Pi Pico with RP2040' };
    viewer._test.setDevices([
      { dev: '/dev/test-micropython', port: microPort },
      { dev: '/dev/test-circuitpython', port: circuitPort },
    ]);
    const timeouts = [];
    try {
      microPort.exec = async function (code, options = {}) {
        timeouts.push(options.timeout);
        this.calls.push(code);
        return { out: 'ok\r\n', err: '' };
      };
      await tool.handler({ board_id: '/dev/test-micropython', code: 'print(1)' });
      await tool.handler({ board_id: '/dev/test-micropython', code: 'print(1)', timeout_ms: 5000 });
      assert.deepEqual(timeouts, [30000, 5000]);
      await assert.rejects(tool.handler({ board_id: '/dev/test-micropython', code: 'print(1)', timeout_ms: '5' }), /timeout_ms must be an integer/);

      // A program that outlives the limit gets Ctrl-C.
      microPort.fd = 7;
      microPort.exec = async () => { throw new Error('timed out waiting for the board ("\\x04")'); };
      const from = microPort.calls.length;
      await assert.rejects(tool.handler({ board_id: '/dev/test-micropython', code: 'while True: pass', timeout_ms: 1000 }),
        /still running after 1000 ms and was interrupted with Ctrl-C/);
      assert.ok(microPort.calls.slice(from).some(c => c.includes('\x03')), 'Ctrl-C is sent');
    } finally {
      Object.assign(microPort, saved);
      microPort.probeFailure = null;
    }
  });

  test('keeps MicroPython write, folder, delete, and run routes available', async () => {
    microPort.info.machine = 'Raspberry Pi Pico with RP2040';
    const dev = encodeURIComponent('/dev/test-micropython');
    const write = await api('/api/file?path=new.py&dev=' + dev, { method: 'PUT', body: 'print(3)' });
    assert.equal(write.response.status, 200);

    const folder = await api('/api/mkdir?path=lib&dev=' + dev, { method: 'POST' });
    assert.equal(folder.response.status, 200);

    const remove = await api('/api/file?path=new.py&dev=' + dev, { method: 'DELETE' });
    assert.equal(remove.response.status, 200);

    const run = await api('/api/run?path=code.py&dev=' + dev, { method: 'POST' });
    assert.equal(run.response.status, 200);
    assert.ok(microPort.calls.length > 0);
    assert.ok(microPort.calls.at(-1).includes("_args = []\n"), 'no arguments: read() gets none');

    const withArgs = await api('/api/run?path=code.py&args=25%20fast&dev=' + dev, { method: 'POST' });
    assert.equal(withArgs.response.status, 200);
    const code = microPort.calls.at(-1);
    assert.ok(code.includes("_args = ['25', 'fast']") && code.includes("sys.argv[:] = ['code.py'] + _args") && code.includes("_g['read'](*_args)"), code);
    // A file that defines read() runs as the agent runs it (not as __main__, args set), so a
    // __main__ block that prints read() does not call it twice; any other file runs as __main__.
    assert.ok(code.includes("if 'def read(' in _src:\n    _g = {'args': tuple(_args)}\nelse:\n    _g = {'__name__': '__main__'}\n"), code);
    const badArgs = await api('/api/run?path=code.py&args=' + encodeURIComponent('a;b') + '&dev=' + dev, { method: 'POST' });
    assert.equal(badArgs.response.status, 400);

    const bootloader = await api('/api/bootloader?dev=' + dev, { method: 'POST' });
    assert.equal(bootloader.response.status, 200);
    assert.equal(bootloader.body.ok, true);
    assert.ok(microPort.calls.includes('import machine\nmachine.bootloader()'));
  });

  test('puts a MicroPython board into BOOTSEL through the pico_board_bootloader MCP tool', async () => {
    // The previous test's BOOTSEL reboot cleared the fake board's info, as a real reboot does.
    const saved = microPort.info;
    microPort.info = { ...firmwareInfo('micropython', false), machine: 'Raspberry Pi Pico with RP2040' };
    microPort.calls = [];
    viewer._test.setDevices([
      { dev: '/dev/test-micropython', port: microPort },
      { dev: '/dev/test-circuitpython', port: circuitPort },
    ]);
    try {
      const result = await viewer.MCP_TOOLS.find(tool => tool.name === 'pico_board_bootloader')
        .handler({ board_id: '/dev/test-micropython' });
      assert.equal(result.structuredContent.ok, true);
      assert.equal(result.structuredContent.board_id, '/dev/test-micropython');
      assert.ok(microPort.calls.includes('import machine\nmachine.bootloader()'));
    } finally {
      microPort.info = saved;
      microPort.probeFailure = null;
    }
  });

  test('serves the ctrlPi favicon', async () => {
    const response = await fetch(baseUrl + '/favicon.ico');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/x-icon');
    assert.ok((await response.arrayBuffer()).byteLength > 1000);
  });

  test('serves modern MCP over the shared HTTP server', async () => {
    const message = {
      jsonrpc: '2.0', id: 20, method: 'server/discover',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    };
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'server/discover',
        ...DEFAULT_KEY,
      },
      body: JSON.stringify(message),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.result.supportedVersions, ['2026-07-28']);
  });

  test('supports legacy MCP and rejects invalid HTTP origins and methods', async () => {
    const legacy = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...DEFAULT_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} }),
    });
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json()).result.tools.length, 14);

    const foreign = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' }),
    });
    assert.equal(foreign.status, 403);

    const get = await fetch(baseUrl + '/mcp');
    assert.equal(get.status, 405);
  });

  test('toggles HTTP MCP while the server is running', async () => {
    const disabled = await api('/api/mcp?enabled=0', { method: 'POST' });
    assert.equal(disabled.response.status, 200);
    assert.equal(disabled.body.enabled, false);

    const unavailable = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...DEFAULT_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' }),
    });
    assert.equal(unavailable.status, 404);

    const enabled = await api('/api/mcp?enabled=1', { method: 'POST' });
    assert.equal(enabled.response.status, 200);
    assert.equal(enabled.body.enabled, true);

    const available = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...DEFAULT_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'ping' }),
    });
    assert.equal(available.status, 200);
  });
});

describe('MCP key, /hello, /remote-config and --mcp-only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-remote-'));
  const configFile = path.join(dir, 'pico-bay-config.json');
  const servers = [];
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

  async function start(options) {
    const server = viewer.createServer({ logDevices: false, logErrors: false, configFile, ...options });
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + server.address().port;
  }
  const mcp = (url, key, body = ping) => fetch(url + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key === undefined ? {} : { 'Api-Key': key }) },
    body: JSON.stringify(body),
  });
  const remoteConfig = (url, key, body, headers = {}) => fetch(url + '/remote-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key === undefined ? {} : { 'Api-Key': key }), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const hello = async url => (await fetch(url + '/hello')).json();

  after(async () => {
    for (const server of servers) await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('/hello answers without a key, and only GET', async () => {
    const url = await start({ mcpHttp: true });
    assert.deepEqual(await hello(url), { service: 'pico-bay', key: false });
    assert.equal((await fetch(url + '/hello', { method: 'POST' })).status, 405);
    assert.equal(fs.existsSync(configFile), false, '/hello never claims a key');
  });

  test('/mcp needs the key, and the first different key claims it', async () => {
    const url = await start({ mcpHttp: true });
    assert.equal((await mcp(url)).status, 403);
    assert.equal((await mcp(url, 'your-mcp-key')).status, 200);
    assert.equal(fs.existsSync(configFile), false, 'the default key claims nothing');
    // /remote-config never claims a key.
    assert.equal((await remoteConfig(url, 'grab', { api_key: 'other' })).status, 403);
    assert.equal((await mcp(url, 'first-key')).status, 200);
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8')).mcp;
    assert.equal(saved.api_key, 'first-key');
    assert.match(saved.key_set, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.deepEqual(await hello(url), { service: 'pico-bay', key: true });
    assert.equal((await mcp(url, 'your-mcp-key')).status, 403);
    assert.equal((await mcp(url, 'second-key')).status, 403);
    assert.equal((await mcp(url, 'first-key')).status, 200);
  });

  test('/remote-config changes the key with the current one', async () => {
    const url = await start({ mcpHttp: true });
    assert.equal((await remoteConfig(url, 'wrong', { api_key: 'new-key' })).status, 403);
    assert.equal((await remoteConfig(url, undefined, { api_key: 'new-key' })).status, 403);
    assert.equal((await remoteConfig(url, 'first-key', { api_key: 'new-key' }, { Origin: 'https://evil.example' })).status, 403);
    for (const body of [{}, { api_key: '' }, { api_key: 'your-mcp-key' }, { api_key: 'has space' }, { api_key: 'x'.repeat(129) }, { api_key: 42 }, 'not json']) {
      assert.equal((await remoteConfig(url, 'first-key', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await fetch(url + '/remote-config', { headers: { 'Api-Key': 'first-key' } })).status, 405);
    const changed = await remoteConfig(url, 'first-key', { api_key: 'new-key' });
    assert.equal(changed.status, 200);
    assert.match((await changed.json()).key_set, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.equal((await mcp(url, 'first-key')).status, 403);
    assert.equal((await mcp(url, 'new-key')).status, 200);
  });

  test('--ui off serves only /mcp, /hello and /remote-config, and pico_ui refuses', async () => {
    const url = await start({ mcpOnly: true });
    assert.equal((await mcp(url, 'new-key')).status, 200);
    assert.equal((await fetch(url + '/hello')).status, 200);
    for (const route of ['/', '/api/devices', '/api/readme', '/favicon.ico', '/LICENSE']) {
      assert.equal((await fetch(url + route)).status, 404, route);
    }
    assert.equal((await fetch(url + '/api/mcp?enabled=0', { method: 'POST' })).status, 404);
    const ui = await (await mcp(url, 'new-key', {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pico_ui', arguments: {} },
    })).json();
    assert.equal(ui.result.isError, true);
    assert.match(ui.result.content[0].text, /--ui off/);
  });

  test('--config takes a folder or the .json file itself, and needs a value', () => {
    assert.equal(viewer.resolveConfigFile('/x/y'), path.resolve('/x/y/pico-bay-config.json'));
    assert.equal(viewer.resolveConfigFile('/x/mine.json'), path.resolve('/x/mine.json'));
    assert.equal(viewer.resolveConfigFile(null), path.join(os.homedir(), '.ctrlpi', 'pico-bay-config.json'));
    for (const args of [['--config'], ['--config', '--no-open']]) {
      const run = spawnSync(process.execPath, [path.join(PROJECT_DIR, 'pico-bay.js'), ...args], {
        env: { ...process.env, HOME: dir }, encoding: 'utf8', timeout: 10000,
      });
      assert.equal(run.status, 2, args.join(' '));
      assert.match(run.stderr, /--config needs/);
    }
  });

  test('--ui off with --mcp off, or --ui on with --mcp stdio, exits with code 2', () => {
    for (const flags of [['--ui', 'off', '--mcp', 'off'], ['--ui', 'on', '--mcp', 'stdio'], ['--mcp', 'bogus']]) {
      const run = spawnSync(process.execPath, [path.join(PROJECT_DIR, 'pico-bay.js'), ...flags], {
        env: { ...process.env, HOME: dir }, encoding: 'utf8', timeout: 10000,
      });
      assert.equal(run.status, 2, flags.join(' '));
      assert.match(run.stderr, /--ui|--mcp/);
    }
  });
});

describe('Windows serial lifecycle', () => {
  // Exercise the actual Windows branch without a compiler, COM port, or named pipe.
  function setup(t) {
    const { EventEmitter } = require('node:events');
    const children = [], servers = [];
    const fakeRequire = name => {
      if (name === './package.json') return require('../package.json');
      if (name === 'fs') return { ...fs, existsSync: file => String(file).endsWith('.exe') || fs.existsSync(file) };
      if (name === 'net') return { createServer() {
        const server = new EventEmitter();
        server.listen = () => {};
        server.close = () => {};
        servers.push(server);
        return server;
      } };
      if (name === 'child_process') return { ...require(name), spawn() {
        const child = new EventEmitter();
        Object.assign(child, { pid: 123, exitCode: null, signalCode: null });
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.stdin.write = (_data, callback) => { if (callback) callback(); return true; };
        child.stdout = new EventEmitter();
        child.stop = () => { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); };
        children.push(child);
        return child;
      } };
      return require(name);
    };
    const context = {
      require: fakeRequire, module: { exports: {} }, __dirname: PROJECT_DIR, Buffer, console,
      process: { ...process, platform: 'win32', env: { ...process.env } },
      setTimeout, clearTimeout, setInterval, clearInterval, URL,
    };
    require('node:vm').runInNewContext(fs.readFileSync(path.join(PROJECT_DIR, 'pico-bay.js'), 'utf8'), context);
    const api = context.module.exports;
    const port = api.getPort('COM7');
    t.after(() => { for (const child of children) child.stop(); port._close(); });
    const connect = () => {
      const control = new EventEmitter();
      control.destroy = () => { control.destroyed = true; };
      control.write = (_data, callback) => { if (callback) callback(); return true; };
      servers.at(-1).emit('connection', control);
      return control;
    };
    return { api, port, children, servers, connect };
  }

  test('reopens after the helper has already exited', async t => {
    const { port, children, connect } = setup(t);
    let opening = port._open(); connect(); await opening;
    children[0].stop();
    assert.equal(port.closing, false);
    assert.equal(port.winPort, null);
    await port._waitForClose(20);
    opening = port._open(); connect(); await opening;
    assert.equal(children.length, 2);
    await port.write('hello');
  });

  test('waits for helper shutdown when explicitly closing a live port', async t => {
    const { port, children, connect } = setup(t);
    const opening = port._open(); connect(); await opening;
    port._close();
    assert.equal(port.closing, true);
    children[0].stop();
    await port._waitForClose(20);
    assert.equal(port.closing, false);
  });

  test('rejects failed helper startup without leaving the port closing', async t => {
    const { port, children } = setup(t);
    const opening = port._open();
    children[0].pid = undefined;
    children[0].emit('error', new Error('spawn failed'));
    await assert.rejects(opening, /Board disconnected/);
    assert.equal(port.closing, false);
    assert.equal(port.winPortServer, null);
  });

  test('handles named-pipe server failures during startup', async t => {
    const { port, children, servers } = setup(t);
    const opening = port._open();
    servers[0].emit('error', new Error('pipe unavailable'));
    await assert.rejects(opening, /Board disconnected/);
    children[0].stop();
    assert.equal(port.closing, false);
  });

  for (const stream of ['stdin', 'stdout', 'control']) {
    test('disconnects and rejects pending reads on ' + stream + ' errors', async t => {
      const { port, children, connect } = setup(t);
      const opening = port._open(); const control = connect(); await opening;
      const read = port.readUntil('never', 1000);
      const rejected = assert.rejects(read, /Board disconnected/);
      (stream === 'control' ? control : children[0][stream]).emit('error', new Error('broken pipe'));
      await rejected;
      children[0].stop();
      await port._waitForClose(20);
      assert.equal(port.winPort, null);
    });
  }

  test('propagates write and reset-control failures to the caller', async t => {
    const { api, port, children, connect } = setup(t);
    const opening = port._open(); const control = connect(); await opening;
    children[0].stdin.write = (_data, callback) => callback(new Error('write failed'));
    await assert.rejects(port.write('hello'), /write failed/);
    control.write = (_data, callback) => callback(new Error('reset failed'));
    await assert.rejects(api._test.winResetEspLines(port, 'normal'), /reset failed/);
    await assert.rejects(api._test.winResetEspLines({}, 'normal'), /unavailable/);
  });

  test('sends Ctrl-C through the Windows helper when interrupting a board', async t => {
    const { api, port, children, connect } = setup(t);
    const opening = port._open(); connect(); await opening;
    port.info = { ...firmwareInfo('micropython', false), dev: port.dev };
    api._test.setDevices([{ dev: port.dev, port }]);
    const writes = [];
    children[0].stdin.write = (data, callback) => {
      writes.push(Buffer.from(data));
      if (callback) callback();
      return true;
    };
    const result = await api.MCP_TOOLS.find(tool => tool.name === 'pico_board_interrupt')
      .handler({ board_id: port.dev });
    assert.equal(result.structuredContent.ok, true);
    assert.ok(Buffer.concat(writes).includes(3), 'Interrupt must send Ctrl-C, not only report success');
  });
});

describe('console serial lifecycle', () => {
  async function setup(t) {
    const port = viewer.getPort('/dev/test-console');
    viewer._test.setDevices([{ dev: port.dev, port }]);
    t.mock.method(port, '_open', () => {
      assert.equal(port.closing, false);
      port.fd = 42;
    });
    t.mock.method(port, '_close', () => { port.fd = null; });
    const server = viewer.createServer({ logDevices: false, logErrors: false });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      viewer._test.clearDevices();
    });
    return { port, server, url: 'http://127.0.0.1:' + server.address().port + '/api/console?dev=' + encodeURIComponent(port.dev) };
  }

  test('waits for serial close before attaching and cleans up when the client leaves', async t => {
    const { port, url } = await setup(t);
    port.closing = true;
    let waiting;
    const entered = new Promise(resolve => { waiting = resolve; });
    const originalWait = port._waitForClose.bind(port);
    t.mock.method(port, '_waitForClose', async () => { waiting(); await originalWait(); });
    const controller = new AbortController();
    const responsePromise = fetch(url, { signal: controller.signal });
    await entered;
    assert.equal(port.monitors.size, 0);
    port.closing = false;
    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    assert.equal(port.monitors.size, 1);
    let closed;
    const closeComplete = new Promise(resolve => { closed = resolve; });
    t.mock.method(port, '_close', () => { port.fd = null; closed(); });
    controller.abort();
    await closeComplete;
    assert.equal(port.monitors.size, 0);
  });

  test('removes a pending attachment if the client disconnects while waiting', async t => {
    const { port, server, url } = await setup(t);
    let startWaiting, finishWaiting, cleanedUp;
    const waiting = new Promise(resolve => { startWaiting = resolve; });
    const released = new Promise(resolve => { finishWaiting = resolve; });
    const cleaned = new Promise(resolve => { cleanedUp = resolve; });
    const disconnected = new Promise(resolve => {
      server.on('request', (_req, res) => res.once('close', resolve));
    });
    t.mock.method(port, '_waitForClose', async () => { startWaiting(); await released; });
    const originalRemove = port.removeMonitor.bind(port);
    t.mock.method(port, 'removeMonitor', monitor => { originalRemove(monitor); cleanedUp(); });
    const controller = new AbortController();
    const request = fetch(url, { signal: controller.signal });
    const rejected = assert.rejects(request, { name: 'AbortError' });
    await waiting;
    controller.abort();
    await rejected;
    await disconnected;
    finishWaiting();
    await cleaned;
    assert.equal(port.monitors.size, 0);
    assert.equal(port.fd, null);
  });

  test('keeps the port open for another console subscriber and an active command', async t => {
    const { port } = await setup(t);
    const first = () => {}, second = () => {};
    await port.addMonitor(first);
    await port.addMonitor(second);
    port.removeMonitor(first);
    assert.equal(port.fd, 42);
    port.busy = true;
    port.removeMonitor(second);
    assert.equal(port.fd, 42);
    port.busy = false;
    await port.releaseNow();
    assert.equal(port.fd, null);
  });

  test('returns JSON errors without leaking a monitor when opening fails', async t => {
    const { port, url } = await setup(t);
    t.mock.method(port, '_open', () => { throw new Error('Board disconnected'); });
    const response = await fetch(url);
    assert.equal(response.status, 500);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.match((await response.json()).error, /Board disconnected/);
    assert.equal(port.monitors.size, 0);
  });

  test('reports a stalled serial close without opening an event stream', async t => {
    const { port, url } = await setup(t);
    port.closing = true;
    const originalWait = port._waitForClose.bind(port);
    t.mock.method(port, '_waitForClose', () => originalWait(20));
    const response = await fetch(url);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /still closing/);
    assert.equal(port.monitors.size, 0);
  });
});

describe('MCP stdio process', () => {
  test('writes only JSON-RPC messages to stdout', async () => {
    const child = spawn(process.execPath, ['pico-bay.js', '--mcp', 'stdio'], {
      cwd: PROJECT_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.end(JSON.stringify({
      jsonrpc: '2.0', id: 30, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }) + '\n');
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`MCP stdio child did not exit in 20 s\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, 20000);
      child.once('error', reject);
      child.once('close', code => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(exitCode, 0, stderr);
    const lines = stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    const response = JSON.parse(lines[0]);
    assert.equal(response.id, 30);
    assert.equal(response.result.serverInfo.name, 'pico-bay');
  });

  test('starts without a flag when an MCP client talks on stdin', async () => {
    const env = { ...process.env, PICO_NO_OPEN: '1' };
    delete env.PICO_UI;
    delete env.PICO_MCP;
    const child = spawn(process.execPath, ['pico-bay.js'], {
      cwd: PROJECT_DIR, env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.end(JSON.stringify({
      jsonrpc: '2.0', id: 31, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 32, method: 'ping' }) + '\n');
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`MCP stdio child did not exit in 20 s\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, 20000);
      child.once('error', reject);
      child.once('close', code => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(exitCode, 0, stderr);
    const replies = stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(replies.map(reply => reply.id), [31, 32]);
    assert.equal(replies[0].result.serverInfo.name, 'pico-bay');
  });
});

describe('pico_ui', () => {
  const call = (context) => viewer.dispatchMcp({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pico_ui', arguments: {} },
  }, context);
  let opened;
  before(() => {
    viewer._test.setUiServerPort(7999);
    viewer._test.setBrowserOpener(url => opened.push(url));
  });
  after(() => {
    viewer._test.setUiServerPort(null);
    viewer._test.setBrowserOpener(null);
  });

  test('opens the local browser on a desktop', async () => {
    opened = [];
    const result = await viewer.openUi({}, { raspberryPiHost: false, noOpen: false, env: {} });
    assert.deepEqual(result, { url: 'http://localhost:7999', opened: true });
    assert.deepEqual(opened, ['http://localhost:7999']);
  });

  test('returns the address instead when the client is on another computer', async () => {
    opened = [];
    const pi = { raspberryPiHost: true, noOpen: false };
    // HTTP MCP: the host the client reached.
    const overHttp = await viewer.openUi({ host: 'b4.local:7426' }, { ...pi, env: {} });
    assert.equal(overHttp.url, 'http://b4.local:7426');
    assert.equal(overHttp.opened, false);
    // stdio over ssh: the address the session came in on.
    const overSsh = await viewer.openUi({}, { ...pi, env: { SSH_CONNECTION: '192.168.1.5 50000 192.168.1.44 22' } });
    assert.equal(overSsh.url, 'http://192.168.1.44:7999');
    // Not a Pi, but reached over ssh or by a LAN address.
    const desktop = { raspberryPiHost: false, noOpen: false };
    assert.equal((await viewer.openUi({}, { ...desktop, env: { SSH_CONNECTION: 'fe80::1 5 fe80::2 22' } })).url,
      'http://[fe80::2]:7999');
    assert.equal((await viewer.openUi({ host: '192.168.1.9:7426' }, { ...desktop, env: {} })).opened, false);
    assert.equal((await viewer.openUi({ host: 'localhost:7426' }, { ...desktop, env: {} })).opened, true);
    assert.deepEqual(opened, ['http://localhost:7999']);
  });

  test('--no-open returns the address without opening', async () => {
    opened = [];
    const result = await viewer.openUi({}, { raspberryPiHost: false, noOpen: true, env: {} });
    assert.equal(result.url, 'http://localhost:7999');
    assert.equal(result.opened, false);
    assert.deepEqual(opened, []);
  });

  test('action stop leaves a server it did not start', async () => {
    const result = await viewer.stopUi();
    assert.equal(result.stopped, false);
    assert.match(result.message, /not started by this tool/);
    const bad = await viewer.dispatchMcp({
      jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'pico_ui', arguments: { action: 'close' } },
    });
    assert.equal(bad.result.isError, true);
  });

  test('rejects unknown arguments', async () => {
    const bad = await viewer.dispatchMcp({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pico_ui', arguments: { url: 'x' } },
    });
    assert.equal(bad.result.isError, true);
    const reply = await call({ host: '10.0.0.7:7426' });
    assert.equal(reply.result.structuredContent.url, 'http://10.0.0.7:7426');
  });

  test('serves the UI from a stdio MCP process', async () => {
    const env = { ...process.env };
    delete env.SSH_CONNECTION;
    const child = spawn(process.execPath, ['pico-bay.js', '--mcp', 'stdio', '--port', '0', '--no-open'], {
      cwd: PROJECT_DIR, env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      child.stdout.setEncoding('utf8');
      const reply = new Promise((resolve, reject) => {
        let stdout = '';
        child.once('error', reject);
        child.once('close', () => reject(new Error('pico-bay exited: ' + stdout)));
        child.stdout.on('data', chunk => {
          stdout += chunk;
          if (stdout.includes('\n')) resolve(JSON.parse(stdout.split('\n')[0]));
        });
      });
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'pico_ui', arguments: {} },
      }) + '\n');
      const result = (await reply).result.structuredContent;
      assert.equal(result.opened, false);
      const address = result.url.replace('localhost', '127.0.0.1');
      const page = await fetch(address);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /pico-bay/i);

      // action stop closes it, and a second stop has nothing to close.
      const next = () => new Promise(resolve => {
        let text = '';
        const onData = chunk => {
          text += chunk;
          if (!text.includes('\n')) return;
          child.stdout.off('data', onData);
          resolve(JSON.parse(text.split('\n')[0]).result.structuredContent);
        };
        child.stdout.on('data', onData);
      });
      const stop = id => child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'pico_ui', arguments: { action: 'stop' } },
      }) + '\n');
      let answer = next();
      stop(41);
      assert.deepEqual(await answer, { stopped: true });
      await assert.rejects(fetch(address));
      answer = next();
      stop(42);
      assert.equal((await answer).stopped, false);
    } finally {
      child.stdin.end();
      child.kill();
    }
  });
});

describe('busy port', () => {
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const close = server => new Promise(resolve => server.close(resolve));

  test('moves to a following port when another program holds it', async () => {
    const other = http.createServer();
    const busy = await listen(other);
    const server = http.createServer();
    try {
      const result = await viewer.listenOnFreePort(server, busy, '127.0.0.1', 3, async () => false);
      assert.equal(result.existing, undefined);
      assert.ok(result.port > busy && result.port <= busy + 3, 'port ' + result.port);
      assert.equal(server.address().port, result.port);
    } finally {
      await close(server);
      await close(other);
    }
  });

  test('uses the same app already on the port instead of a second copy', async () => {
    const other = http.createServer();
    const busy = await listen(other);
    const server = http.createServer();
    try {
      const result = await viewer.listenOnFreePort(server, busy, '127.0.0.1', 3, async port => port === busy);
      assert.deepEqual(result, { port: busy, existing: true });
      assert.equal(server.listening, false);
    } finally {
      await close(other);
    }
  });

  test('fails on a busy port when no fallback is allowed', async () => {
    const other = http.createServer();
    const busy = await listen(other);
    try {
      await assert.rejects(
        viewer.listenOnFreePort(http.createServer(), busy, '127.0.0.1', 0, async () => false),
        { code: 'EADDRINUSE' });
    } finally {
      await close(other);
    }
  });
});

describe('question panel', () => {
  async function setup(t, handler) {
    const stub = http.createServer(handler);
    await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
    const server = viewer.createServer({ logDevices: false, logErrors: false, configFile: MCP_CONFIG_FILE });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const saved = process.env.PICO_ASK_URL;
    process.env.PICO_ASK_URL = 'http://127.0.0.1:' + stub.address().port + '/v1/ask';
    // Build with AI approved: this installation has its client key.
    const own = () => fs.existsSync(MCP_CONFIG_FILE) ? JSON.parse(fs.readFileSync(MCP_CONFIG_FILE, 'utf8')) : {};
    const before = own().ask;
    fs.writeFileSync(MCP_CONFIG_FILE, JSON.stringify({ ...own(), ask: { client_key: 'ck_test.0123456789abcdef0123' } }));
    t.after(async () => {
      const now = own(); delete now.ask; if (before) now.ask = before; fs.writeFileSync(MCP_CONFIG_FILE, JSON.stringify(now, null, 4));
      if (saved === undefined) delete process.env.PICO_ASK_URL; else process.env.PICO_ASK_URL = saved;
      server.closeAllConnections();
      stub.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await new Promise(resolve => stub.close(resolve));
    });
    return 'http://127.0.0.1:' + server.address().port + '/api/ask';
  }
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

  test('forwards a question with its history and returns the answer', async t => {
    let seen;
    const url = await setup(t, (req, res) => {
      let data = '';
      req.on('data', c => { data += c; });
      req.on('end', () => {
        seen = { path: req.url, agent: req.headers['user-agent'], body: JSON.parse(data) };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ answer: 'Use machine.Pin(25).\n\n[[file:main.py]]', files: [{ path: 'main.py', content: 'import machine\n' }], model: 'small-x', seconds: 1.2 }));
      });
    });
    const history = Array.from({ length: 12 }, (_, i) => ({ q: 'q' + i, a: 'a' + i }));
    const response = await post(url, JSON.stringify({ question: '  Blink the LED?  ', history }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: 'Use machine.Pin(25).\n\n[[file:main.py]]', files: [{ path: 'main.py', content: 'import machine\n' }], model: 'small-x', seconds: 1.2 }, 'written files pass through');
    assert.equal(seen.path, '/v1/ask');
    assert.match(seen.agent, /^pico-bay\//);
    assert.equal(seen.body.question, 'Blink the LED?');
    assert.equal(seen.body.source, 'pico-bay');
    assert.equal(seen.body.history.length, 10, 'only the last 10 pairs go along');
    assert.equal(seen.body.history[0].q, 'q2');
    assert.equal(seen.body.file, undefined, 'no file unless one is open');
    const file = { name: 'scripts/cpu-temp.py', content: 'import esp32\n' };
    await post(url, JSON.stringify({ question: 'Explain this code', file }));
    assert.deepEqual(seen.body.file, file);
    await post(url, JSON.stringify({ question: 'hi', file: { name: 'x.py' } }));
    assert.equal(seen.body.file, undefined, 'a file without content is dropped');
    assert.equal(seen.body.board, undefined, 'no board unless the page sends one');
    await post(url, JSON.stringify({ question: 'hi', board: 'Raspberry Pi Pico W with RP2040, MicroPython 1.24.1' + 'x'.repeat(300) }));
    assert.equal(seen.body.board.length, 200, 'the board line is cut at 200 characters');
    assert.match(seen.body.board, /^Raspberry Pi Pico W with RP2040, MicroPython 1\.24\.1x/);
    assert.equal(seen.body.board_files, undefined, 'no file list unless the page sends one');
    assert.equal(seen.body.console, undefined, 'no console output unless the page sends some');
    const list = [{ path: 'main.py', size: 12 }, { path: 'lib/a.py', size: -1 }, { size: 3 }, ...Array.from({ length: 400 }, (_, i) => ({ path: 'f' + i }))];
    await post(url, JSON.stringify({ question: 'Fix this error', board_files: list, console: 'x'.repeat(30000) + 'NameError' }));
    assert.equal(seen.body.board_files.length, 50, 'the file list is cut at 50');
    assert.deepEqual(seen.body.board_files.slice(0, 2), [{ path: 'main.py', size: 12 }, { path: 'lib/a.py' }]);
    assert.equal(seen.body.console.length, 20000, 'the console output keeps its last 20000 characters');
    assert.match(seen.body.console, /NameError$/);
    assert.equal(seen.body.actions, true, 'every question says the page runs board actions');
    assert.equal(seen.body.loop, undefined, 'no loop unless the page sends one');
    const steps = [{ answer: 'Reading it.', results: [
      { do: 'read', path: 'config.json', ok: true, content: 'x'.repeat(30000) },
      { do: 'run', path: 'main.py', ok: true, output: 'y'.repeat(30000) + 'OSError' },
      { do: 'delete', path: 'old.py', ok: false, error: 'declined', extra: 'dropped' }, 'junk'] }, 'junk'];
    await post(url, JSON.stringify({ question: 'Check it', loop: 'abc.2.1767000000.0123456789abcdef0123', steps }));
    assert.equal(seen.body.loop, 'abc.2.1767000000.0123456789abcdef0123');
    assert.equal(seen.body.steps.length, 1);
    const [read, run, del] = seen.body.steps[0].results;
    assert.equal(read.content.length, 20000, 'a read file keeps its first 20000 characters');
    assert.match(run.output, /OSError$/, 'a run keeps the end of its output');
    assert.deepEqual(del, { do: 'delete', path: 'old.py', ok: false, error: 'declined' });
    assert.equal(seen.body.steps[0].results.length, 3);
    await post(url, JSON.stringify({ question: 'hi', ctrlpi: { installed: true, pins: [{ pin: 'GP15', name: 'relay'.repeat(20), type: 'output', x: 1 }, 'junk'] } }));
    assert.deepEqual(seen.body.ctrlpi, { installed: true, pins: [{ pin: 'GP15', name: 'relay'.repeat(8), type: 'output' }] });
    await post(url, JSON.stringify({ question: 'hi', ctrlpi: { installed: 'yes' } }));
    assert.equal(seen.body.ctrlpi, undefined, 'a malformed ctrlpi is dropped');
  });

  test('a stopped question cancels the call to the assistant', async t => {
    let upstreamClosed;
    const closed = new Promise(resolve => { upstreamClosed = resolve; });
    // The assistant never answers; it only notes when the call to it is dropped.
    const url = await setup(t, (req, res) => { req.on('close', () => upstreamClosed(true)); });
    const stop = new AbortController();
    const asked = fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Blink?' }), signal: stop.signal }).catch(e => e.name);
    await new Promise(resolve => setTimeout(resolve, 200));
    stop.abort();
    assert.equal(await asked, 'AbortError');
    assert.equal(await Promise.race([closed, new Promise(resolve => setTimeout(() => resolve(false), 3000))]), true,
      'the call upstream is dropped too');
  });

  test('passes on the service error and rejects an empty question', async t => {
    const url = await setup(t, (req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Too many questions: 30 an hour. Try again later.' }));
    });
    let response = await post(url, JSON.stringify({ question: 'hi' }));
    assert.equal(response.status, 429);
    assert.match((await response.json()).error, /Too many questions/);
    response = await post(url, JSON.stringify({ question: '   ' }));
    assert.equal(response.status, 400);
    response = await post(url, 'not json');
    assert.equal(response.status, 400);
  });

  test('says when the service cannot be reached', async t => {
    const url = await setup(t, (req, res) => res.end());
    process.env.PICO_ASK_URL = 'http://127.0.0.1:1/v1/ask';
    const response = await post(url, JSON.stringify({ question: 'hi' }));
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /could not be reached/);
  });

  test('rejects a question from another website', async t => {
    const url = await setup(t, (req, res) => res.end('{}'));
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{"question":"hi"}' });
    assert.equal(response.status, 403);
  });
  test('ctrlPi cloud: the file routes go to api.ctrlpi.com with the sign-in token, and nothing runs there', async t => {
    const files = new Map();
    const seen = [];
    let refuse = null;
    const url = await setup(t, (req, res) => {
      let data = '';
      req.on('data', c => { data += c; });
      req.on('end', () => {
        const body = data ? JSON.parse(data) : {};
        seen.push({ path: req.url, auth: req.headers.authorization || '', body });
        const reply = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (refuse) return reply(refuse[0], refuse[1]);
        const op = req.url.split('/').pop();
        if (op === 'list') return reply(200, { files: [...files].map(([path, f]) => ({ path, is_dir: f.dir, size: f.dir ? 0 : Buffer.from(f.c, 'base64').length, updated: '2026-12-06T10:00:00Z' })), used: 0, limit_mb: 5 });
        if (op === 'read') return files.has(body.path) ? reply(200, { path: body.path, content: files.get(body.path).c }) : reply(404, { error: 'No such file.' });
        if (op === 'write') { files.set(body.path, { dir: false, c: body.content }); return reply(200, { path: body.path, size: Buffer.from(body.content, 'base64').length }); }
        if (op === 'mkdir') { files.set(body.path, { dir: true, c: '' }); return reply(200, { path: body.path }); }
        if (op === 'delete') { for (const k of [...files.keys()]) if (k === body.path || k.startsWith(body.path + '/')) files.delete(k); return reply(200, { path: body.path }); }
        if (op === 'rename') { const f = files.get(body.path); files.delete(body.path); files.set(body.to, f); return reply(200, { path: body.to }); }
        reply(404, { error: 'Not found.' });
      });
    });
    const base = url.replace('/api/ask', '');
    const auth = { 'X-Ask-Token': 'tok_1234567890' };
    const go = (route, opts = {}) => fetch(base + route, { ...opts, headers: { ...auth, ...(opts.headers || {}) } });

    let response = await fetch(base + '/api/files?dev=cloud');
    assert.deepEqual([response.status, (await response.json()).code], [401, 'signin_required']);
    assert.equal(seen.length, 0, 'nothing is sent without a sign-in');

    assert.equal((await go('/api/mkdir?dev=cloud&path=lib', { method: 'POST' })).status, 200);
    response = await go('/api/file?dev=cloud&path=lib/a.py', { method: 'PUT', body: 'print(1)\n' });
    assert.deepEqual(await response.json(), { ok: true, size: 9 });
    assert.equal(seen.at(-1).path, '/v1/cloud/write');
    assert.equal(seen.at(-1).auth, 'Bearer tok_1234567890');
    assert.deepEqual(seen.at(-1).body, { path: 'lib/a.py', content: Buffer.from('print(1)\n').toString('base64') });
    const list = await (await go('/api/files?dev=cloud')).json();
    assert.deepEqual(list.files.map(f => [f.path, f.name, f.dir, f.isDir, f.size]),
      [['lib', 'lib', '', true, 0], ['lib/a.py', 'a.py', 'lib', false, 9]]);
    assert.deepEqual(await (await go('/api/file?dev=cloud&path=lib/a.py')).json(), { path: 'lib/a.py', size: 9, binary: false, text: 'print(1)\n' });
    assert.equal(await (await go('/api/file?dev=cloud&path=lib/a.py&download=1')).text(), 'print(1)\n');
    assert.equal((await go('/api/touch?dev=cloud&path=lib/a.py', { method: 'POST' })).status, 409);
    assert.equal((await go('/api/rename?dev=cloud&path=lib/a.py&to=lib/b.py', { method: 'POST' })).status, 200);
    assert.ok(files.has('lib/b.py') && !files.has('lib/a.py'));
    response = await go('/api/zip?dev=cloud');
    assert.equal(response.headers.get('content-type'), 'application/zip');
    response = await go('/api/run?dev=cloud&path=lib/b.py', { method: 'POST' });
    assert.deepEqual([response.status, (await response.json()).error], [400, 'Not available for ctrlPi cloud: it keeps files, nothing runs there.']);
    assert.equal((await go('/api/file?dev=cloud&path=lib', { method: 'DELETE' })).status, 200);
    assert.equal(files.size, 0);

    // A sign-in the service no longer takes, or a blocked account: its code reaches the page.
    refuse = [401, { error: 'Sign in with Google to use ctrlPi cloud.', code: 'signin_required' }];
    assert.equal((await (await go('/api/files?dev=cloud')).json()).code, 'signin_required');
    refuse = [403, { error: 'This account is blocked.', code: 'blocked' }];
    response = await go('/api/files?dev=cloud');
    assert.deepEqual([response.status, (await response.json()).code], [403, 'blocked']);
  });

  test('sends nothing before Approve, then keeps the client key and passes the sign-in token along', async t => {
    const seen = [];
    let stubBase = '';
    const url = await setup(t, (req, res) => {
      let data = '';
      req.on('data', c => { data += c; });
      req.on('end', () => {
        seen.push({ path: req.url, key: req.headers['x-client-key'] || '', auth: req.headers.authorization || '', body: data ? JSON.parse(data) : null });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const replies = {
          '/v1/quota': { signed_in: false, limit: 3, used: 0, remaining: 3, window_hours: 3, reset_at: null,
                         ...(req.headers['x-client-key'] ? {} : { client_key: 'ck_issued.0123456789abcdef0123' }) },
          '/v1/ask': { answer: 'ok', files: [], quota: { remaining: 2 } },
          '/v1/signin/start': { code: 'abcdefghijkl', url: stubBase + '/signin?c=abcdefghijkl', expires_in: 600 },
          '/v1/signin/poll': { status: 'pending' },
          '/v1/signout': { ok: true },
        };
        res.end(JSON.stringify(replies[req.url] || { error: 'unknown' }));
      });
    });
    stubBase = new URL(process.env.PICO_ASK_URL).origin;
    const base = url.replace('/api/ask', '');
    const own = () => JSON.parse(fs.readFileSync(MCP_CONFIG_FILE, 'utf8'));
    { const now = own(); delete now.ask; fs.writeFileSync(MCP_CONFIG_FILE, JSON.stringify(now)); }

    // No key: not approved. Answered here, and nothing reaches the assistant.
    let response = await post(base + '/api/ask/quota', '{}');
    assert.deepEqual(await response.json(), { consent: false });
    response = await post(base + '/api/ask', '{"question":"hi"}');
    assert.deepEqual([response.status, (await response.json()).code], [403, 'consent_required']);
    assert.equal((await post(base + '/api/ask/signin/start', '{}')).status, 403);
    assert.equal(seen.length, 0, 'nothing is sent before Approve');

    response = await post(base + '/api/ask/quota', JSON.stringify({ approve: true }));
    let body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.client_key, undefined, 'the key stays on this server');
    assert.equal(body.remaining, 3);
    assert.equal(own().ask.client_key, 'ck_issued.0123456789abcdef0123');

    const token = 'tok_0123456789abcdef';
    await fetch(base + '/api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ask-Token': token }, body: '{"question":"hi"}' });
    const asked = seen.find(s => s.path === '/v1/ask');
    assert.equal(asked.key, 'ck_issued.0123456789abcdef0123');
    assert.equal(asked.auth, 'Bearer ' + token);
    await fetch(base + '/api/ask', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ask-Token': 'bad token!' }, body: '{"question":"hi"}' });
    assert.equal(seen.filter(s => s.path === '/v1/ask')[1].auth, '', 'a malformed token is not sent');

    response = await post(base + '/api/ask/signin/start', '{}');
    assert.deepEqual(await response.json(), { code: 'abcdefghijkl', url: stubBase + '/signin?c=abcdefghijkl', expires_in: 600 });
    response = await post(base + '/api/ask/signin/poll', JSON.stringify({ code: 'abcdefghijkl' }));
    assert.deepEqual(await response.json(), { status: 'pending' });
    assert.deepEqual(seen.find(s => s.path === '/v1/signin/poll').body, { code: 'abcdefghijkl' });
    await fetch(base + '/api/ask/signout', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ask-Token': token }, body: '{}' });
    assert.equal(seen.find(s => s.path === '/v1/signout').auth, 'Bearer ' + token);
  });

  test('forwards the ctrlPi key calls with the sign-in token', async t => {
    const seen = [];
    const url = await setup(t, (req, res) => {
      seen.push({ path: req.url, auth: req.headers.authorization || '' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ has_key: true, prefix: 'cpk_abcd', key: 'cpk_' + 'a'.repeat(43) }));
    });
    const base = url.replace('/api/ask', '');
    const call = (op, token) => fetch(base + '/api/ask/key?op=' + op, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Ask-Token': token } : {}) }, body: '{}' });
    const token = 'tok_0123456789abcdef';
    let response = await call('read', token);
    assert.equal((await response.json()).key, 'cpk_' + 'a'.repeat(43));
    assert.deepEqual(seen, [{ path: '/v1/key/read', auth: 'Bearer ' + token }]);
    response = await call('new');
    assert.deepEqual([response.status, (await response.json()).code], [401, 'signin_required']);
    assert.equal((await call('delete', token)).status, 400);
    assert.equal(seen.length, 1, 'nothing sent without a token or for another op');
  });

  test('keeps Approve when api.ctrlpi.com has no key to give, so the panel offers sign-in', async t => {
    const seen = [];
    const url = await setup(t, (req, res) => {
      seen.push(req.url);
      res.writeHead(req.url === '/v1/ask' ? 403 : 200, { 'Content-Type': 'application/json' });
      const quota = { signed_in: false, limit: 3, used: 3, remaining: 0, window_hours: 3, reset_at: null, key_limit: true };
      res.end(JSON.stringify(req.url === '/v1/ask' ? { error: 'Too many requests from this network. Sign in with Google to keep asking.',
        code: 'signin_required', quota } : quota));
    });
    const base = url.replace('/api/ask', '');
    const own = () => JSON.parse(fs.readFileSync(MCP_CONFIG_FILE, 'utf8'));
    { const now = own(); delete now.ask; fs.writeFileSync(MCP_CONFIG_FILE, JSON.stringify(now)); }
    let body = await (await post(base + '/api/ask/quota', JSON.stringify({ approve: true }))).json();
    assert.equal(body.key_limit, true);
    assert.deepEqual(own().ask, { approved: true }, 'approved, with no key');
    body = await (await post(base + '/api/ask/quota', '{}')).json();
    assert.equal(body.key_limit, true, 'the next load asks api.ctrlpi.com again instead of showing Approve');
    const response = await post(base + '/api/ask', '{"question":"hi"}');
    assert.deepEqual([response.status, (await response.json()).quota.key_limit], [403, true]);
    assert.deepEqual(seen, ['/v1/quota', '/v1/quota', '/v1/ask']);
  });

  test('refuses a sign-in page that is not on the assistant\'s host', async t => {
    const url = await setup(t, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'abcdefghijkl', url: 'https://evil.example/signin?c=abcdefghijkl' }));
    });
    const response = await post(url.replace('/api/ask', '/api/ask/signin/start'), '{}');
    assert.equal(response.status, 502);
  });
});

describe('serial port in use', () => {
  test('finds the other pico-bay processes in a process list', () => {
    const list = [
      '  101 /usr/local/bin/node /Users/me/.npm/_npx/abc/node_modules/.bin/pico-bay --mcp-stdio',
      '  102 node pico-bay.js --port 7426',
      '  103 node /Users/me/Mobile Documents/ctrlpi/pico-bay/pico-bay.js',
      '  104 npm exec pico-bay --mcp-stdio',
      '  105 /Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- /usr/local/bin/npx -y pico-bay --mcp-stdio',
      '  106 node /Users/me/ctrlpi/pico-bay/test/pico-bay.test.js',
      '  107 node /Users/me/ctrlpi/pi-bay/pi-bay.js',
      '  108 node pico-bay.js',
    ].join('\n');
    assert.deepEqual(viewer.picoBayPids(list, 108, 0), [101, 102, 103]);
    const dev = [
      '  201 node --watch --watch-path=pico-bay.js --watch-path=page.html pico-bay.js --no-open',
      '  202 /usr/local/bin/node pico-bay.js --no-open',
    ].join('\n');
    assert.deepEqual(viewer.picoBayPids(dev, 202, 201), [], 'its own npm run dev watcher is not another pico-bay');
    assert.deepEqual(viewer.picoBayPids(dev, 202, 1), [201]);
    assert.equal(viewer.otherPicoBayWarning([]), null);
    assert.match(viewer.otherPicoBayWarning([101, 102]), /Another pico-bay is running \(PID 101, 102\)/);
  });

  test('reads who holds a port from lsof, leaving itself out', () => {
    assert.deepEqual(viewer.parseLsofHolders('p50\ncnode\np77\ncThonny\n', 50), [{ pid: 77, command: 'Thonny' }]);
    assert.deepEqual(viewer.parseLsofHolders('', 50), []);
  });
});

describe('serial writes that cannot block', () => {
  function setup(t) {
    const port = viewer.getPort('/dev/test-write');
    port.fd = 42;
    port.wfd = 43;
    port.writeTimeout = 60;
    t.after(() => { port.fd = null; port.wfd = null; viewer._test.clearDevices(); });
    return port;
  }
  const again = () => { throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }); };

  test('a short or refused write is retried until every byte is sent', async t => {
    const port = setup(t);
    const sent = [];
    let call = 0;
    t.mock.method(fs, 'writeSync', (fd, buf, off, len) => {
      assert.equal(fd, 43);
      if (++call % 2) again();
      const n = Math.min(3, len);
      sent.push(buf.subarray(off, off + n).toString());
      return n;
    });
    await port.write('abcdefgh');
    assert.equal(sent.join(''), 'abcdefgh');
  });

  test('a board that accepts no data fails the write, and the process keeps running', async t => {
    const port = setup(t);
    t.mock.method(fs, 'writeSync', again);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    try {
      await assert.rejects(port.write('abc'), /timed out waiting for the board \(it accepts no data\); sent 0 of 3 bytes/);
    } finally { clearInterval(timer); }
    assert.ok(ticks >= 2, 'timers ran during the stalled write');
  });

  test('other write errors and a closed port stop the write at once', async t => {
    const port = setup(t);
    t.mock.method(fs, 'writeSync', () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
    await assert.rejects(port.write('abc'), /EIO/);
    port.fd = null;
    await assert.rejects(port.write('abc'), /port closed/);
  });

  test('without the second descriptor the write uses the port itself', async t => {
    const port = setup(t);
    port.wfd = null;
    const used = [];
    t.mock.method(fs, 'writeSync', (fd, buf, off, len) => { used.push(fd); return len; });
    await port.write('abc');
    assert.deepEqual(used, [42]);
  });
});

describe('serial open that cannot block', () => {
  function setup(t) {
    const port = viewer.getPort('/dev/test-open');
    port.openTimeout = 40;
    t.after(() => viewer._test.clearDevices());
    return port;
  }

  test('an open that does not return fails after the time limit and is closed when it does', async t => {
    const port = setup(t);
    let finish;
    const opens = t.mock.method(fs, 'open', (dev, flags, done) => { finish = done; });
    const closed = [];
    t.mock.method(fs, 'close', (fd, done) => { closed.push(fd); done(); });
    await assert.rejects(port._openDescriptor(), /USB serial port did not open in 0 s/);
    // The next attempt waits on the same system open instead of starting another.
    await assert.rejects(port._openDescriptor(), /did not open/);
    assert.equal(opens.mock.callCount(), 1);
    finish(null, 77);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(closed, [77]);
    assert.equal(port.pendingOpen, null);
  });

  test('an open that returns in time, or late while someone still waits, is used', async t => {
    const port = setup(t);
    const closed = t.mock.method(fs, 'close', (fd, done) => done());
    // One mock, switched in place: mocking the same method twice does not restore cleanly.
    const open = t.mock.method(fs, 'open', (dev, flags, done) => setTimeout(() => done(null, 55), 60));
    await assert.rejects(port._openDescriptor(), /did not open/);
    assert.equal(await port._openDescriptor(), 55);
    assert.equal(closed.mock.callCount(), 0);
    open.mock.mockImplementation((dev, flags, done) => done(Object.assign(new Error('EBUSY'), { code: 'EBUSY' })));
    await assert.rejects(port._openDescriptor(), { code: 'EBUSY' });
  });

  test('callers that ask while the port is opening share one open', async t => {
    const port = setup(t);
    let finish;
    const opening = t.mock.method(port, '_openNow', () => new Promise(resolve => { finish = resolve; }));
    const both = Promise.all([port._open(), port._open()]);
    finish();
    await both;
    assert.equal(opening.mock.callCount(), 1);
    assert.equal(port.opening, null);
  });
});

describe('MCP stdio detection', () => {
  const { PassThrough } = require('node:stream');

  test('recognises a JSON-RPC line only', () => {
    assert.equal(viewer.isMcpLine('{"jsonrpc":"2.0","id":1,"method":"initialize"}'), true);
    assert.equal(viewer.isMcpLine('{"jsonrpc":"1.0","method":"initialize"}'), false);
    assert.equal(viewer.isMcpLine('{"hello":1}'), false);
    assert.equal(viewer.isMcpLine('hello'), false);
    assert.equal(viewer.isMcpLine('null'), false);
  });

  test('an MCP first line is detected and left in the stream', async () => {
    const input = new PassThrough();
    const line = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
    const detected = viewer.detectMcpStdio(input, 1000);
    input.write(line.slice(0, 10));
    input.write(line.slice(10) + 'next');
    assert.equal(await detected, true);
    assert.equal(input.read().toString(), line + 'next');
  });

  test('other input, a closed stdin and silence are not MCP', async () => {
    const text = new PassThrough();
    const fromText = viewer.detectMcpStdio(text, 1000);
    text.write('hello\n');
    assert.equal(await fromText, false);

    const closed = new PassThrough();
    const fromClosed = viewer.detectMcpStdio(closed, 1000);
    closed.end();
    assert.equal(await fromClosed, false);

    assert.equal(await viewer.detectMcpStdio(new PassThrough(), 20), false);
  });

  test('a terminal or /dev/null stdin is not a pipe', () => {
    const fd = fs.openSync(os.devNull, 'r');
    try { assert.equal(viewer.stdinIsPipe(fd), false); }
    finally { fs.closeSync(fd); }
    assert.equal(viewer.stdinIsPipe(-1), false);
  });
});

describe('optional physical boards', () => {
  test('runs firmware-appropriate checks when boards are connected', async t => {
    viewer._test.clearDevices();
    // PICO_TEST_SERIAL_HELPER=perl|python|none picks the helper for a run; the default tries Perl, then Python.
    const helpers = { perl: 0, python: 1, none: 2 };
    if (process.env.PICO_TEST_SERIAL_HELPER in helpers) viewer._test.setSerialHelper(helpers[process.env.PICO_TEST_SERIAL_HELPER]);
    if (process.env.CI) {
      t.skip('physical boards are not available in CI');
      return;
    }
    const devices = await viewer.scanDevices();
    if (!devices.length) {
      t.skip('no serial boards connected');
      return;
    }

    t.diagnostic('Scan found ' + devices.length + ' device(s): ' + devices.map(device => device.dev).join(', '));
    const others = viewer.otherPicoBayWarning();
    if (others) t.diagnostic('WARNING: ' + others + ' It can make these checks fail.');
    // Include bootloader boards in the report; only serial devices own ports.
    const ports = devices.filter(device => !device.bootMode || device.bootloader === 'esp-rom')
      .map(device => viewer.getPort(device.dev));
    for (const port of ports) port._cancelIdle();
    try {
      for (const device of devices) {
        const details = device.ok
          ? [device.firmwareLabel, device.label || device.machine,
            device.release && 'v' + String(device.release).replace(/^v/, ''),
            (device.uid || device.serial) && 'ID ' + (device.uid || device.serial)]
            .filter(Boolean).join(' · ')
          : 'Unidentified device';
        await t.test(details + ' on ' + device.dev, async t => {
          if (device.bootMode) {
            t.skip((device.bootloader === 'esp-rom' ? 'ROM download' : 'BOOTSEL') +
              ' mode: filesystem checks require running firmware');
            return;
          }
          if (!device.ok) {
            t.skip('device probe failed: ' + (device.error || 'unidentified board'));
            return;
          }
          if (device.firmware === 'micropython') {
            assert.ok(device.uid, 'MicroPython serial number is missing');
          } else if (device.firmware === 'circuitpython') {
            await t.test('capabilities and strict console response', () => testPhysicalCircuitPython(device));
          } else {
            assert.fail('unsupported connected firmware: ' + device.firmware);
          }
          if (!device.readOnly) {
            await t.test('text, empty file, listing, and deletion', () => testPhysicalMicroPython(device));
            await t.test('binary boundaries, overwrite, and truncation', () => testPhysicalBinaryFiles(device));
            await t.test('nested directories and file/folder renames', () => testPhysicalRenames(device));
          }
          await t.test('port is exclusive while in use and free afterwards', t => testPhysicalExclusive(device, t));
          await t.test('a write to a board that is not reading does not block', t => testPhysicalBusyWrite(device, t));
          await t.test('Python exception and command recovery', () => testPhysicalErrorRecovery(device));
          await t.test('run, interrupt, and run again', () => testPhysicalInterrupt(device));
        });
      }
    } finally {
      await Promise.all(ports.map(port => port.releaseNow().catch(() => {})));
    }
  });
});

// A second process cannot open the board while pico-bay holds it, and can once it lets go.
async function testPhysicalExclusive(device, t) {
  if (process.platform === 'win32') { t.skip('COM ports are always exclusive on Windows'); return; }
  const tryOpen = () => spawnSync(process.execPath, ['-e', `
    const fs = require('fs');
    try { fs.closeSync(fs.openSync(process.argv[1], fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK)); console.log('open'); }
    catch (error) { console.log(error.code); }`, device.dev], { encoding: 'utf8' }).stdout.trim();
  const port = viewer.getPort(device.dev);
  let exclusive = false;
  let during = '';
  await port.command(async active => {
    exclusive = active.exclusive;
    during = tryOpen();
  });
  await port.releaseNow();
  await new Promise(resolve => setTimeout(resolve, 300));
  if (!exclusive) { t.skip('no Perl or Python helper: the port is not locked'); return; }
  assert.equal(during, 'EBUSY');
  assert.equal(tryOpen(), 'open');
}

// While a board runs code it may stop taking input. The write then either gets through or
// times out, timers keep running the whole time, and the board answers afterwards.
async function testPhysicalBusyWrite(device, t) {
  if (process.platform === 'win32') { t.skip('writes go through the serial bridge on Windows'); return; }
  const port = viewer.getPort(device.dev);
  const timeout = port.writeTimeout;
  port.writeTimeout = 1000;
  let ticks = 0, outcome = 'accepted';
  const started = Date.now();
  const timer = setInterval(() => { ticks++; }, 50);
  try {
    await port.command(async active => {
      let sleeping;
      const running = new Promise(resolve => { sleeping = resolve; });
      const busy = active.exec("import time\nprint('PICO_BAY_BUSY')\ntime.sleep(3)", {
        timeout: 15000,
        onChunk: text => { if (text.includes('PICO_BAY_BUSY')) sleeping(); },
      });
      const done = busy.then(() => null, error => error);
      await within(Promise.race([running, done.then(error => { throw error || new Error('finished before the write'); })]), 8000, 'board did not start the busy code');
      // Line breaks only, so whatever reaches the board later is harmless.
      try { await active.write('\r'.repeat(16384)); }
      catch (error) {
        if (!/timed out waiting for the board \(it accepts no data\)/.test(error.message)) throw error;
        outcome = 'timed out';
      }
      const failed = await done;
      if (failed) throw failed;
    });
  } finally {
    clearInterval(timer);
    port.writeTimeout = timeout;
  }
  const elapsed = Date.now() - started;
  t.diagnostic('write ' + outcome + ', ' + ticks + ' timer ticks in ' + elapsed + ' ms');
  assert.ok(ticks >= elapsed / 50 / 2, 'timers stopped during the write: ' + ticks + ' ticks in ' + elapsed + ' ms');
  const recovered = await physicalTool(device, 'pico_python_run', { code: "print('PICO_BAY_AFTER_BUSY')" });
  assert.equal(recovered.structuredContent.ok, true);
  assert.equal(viewer.cleanReplOutput(recovered.structuredContent.out).trim(), 'PICO_BAY_AFTER_BUSY');
}

async function testPhysicalMicroPython(device) {
  const suffix = process.pid + '_' + Date.now().toString(36);
  const file = 'pico_bay_test_' + suffix + '.txt';
  const folder = 'pico_bay_test_' + suffix;
  const nested = folder + '/inside.txt';
  const empty = file + '_empty';
  const content = Buffer.from('pico-bay hardware test\n');

  try {
    await viewer.writeFile(device.dev, file, content);
    assert.deepEqual(await viewer.readFile(device.dev, file), content);

    await viewer.writeFile(device.dev, empty, Buffer.alloc(0));
    assert.deepEqual(await viewer.readFile(device.dev, empty), Buffer.alloc(0));
    await viewer.removePath(device.dev, empty);

    await viewer.makeDirectory(device.dev, folder);
    await viewer.writeFile(device.dev, nested, content);
    const paths = (await viewer.listFiles(device.dev)).map(entry => entry.path);
    assert.ok(paths.includes(file));
    assert.ok(paths.includes(folder));
    assert.ok(paths.includes(nested));

    await viewer.removePath(device.dev, file);
    await viewer.removePath(device.dev, folder);
    const remaining = (await viewer.listFiles(device.dev)).map(entry => entry.path);
    assert.equal(remaining.includes(file), false);
    assert.equal(remaining.includes(folder), false);
    assert.equal(remaining.includes(nested), false);
  } finally {
    await viewer.removePath(device.dev, empty).catch(() => {});
    await viewer.removePath(device.dev, file).catch(() => {});
    await viewer.removePath(device.dev, folder).catch(() => {});
  }
}

async function testPhysicalCircuitPython(device) {
  assert.ok(device.machine, 'CircuitPython model is missing');
  assert.ok(device.release, 'CircuitPython version is missing');
  assert.ok(device.uid, 'CircuitPython serial number is missing');
  assert.equal(device.capabilities.write, !device.readOnly);
  assert.deepEqual(device.capabilities, {
    read: true, write: !device.readOnly, run: true, console: true,
  });
  if (device.readOnly) await assert.rejects(viewer.requireWritable(device.dev), /read-only/);
  const port = viewer.getPort(device.dev);
  const result = await port.command(pt => pt.exec("print('PICO_BAY_CONSOLE_OK')"));
  assert.equal(result.err.trim(), '', 'Console command must not produce stderr');
  assert.equal(viewer.cleanReplOutput(result.out).trim(), 'PICO_BAY_CONSOLE_OK');
}

async function withPhysicalTestDirectory(device, check) {
  const root = 'pico_bay_test_' + process.pid + '_' + require('node:crypto').randomBytes(6).toString('hex');
  let created = false;
  try {
    await viewer.makeDirectory(device.dev, root);
    created = true;
    await check(root);
  } finally {
    if (created) {
      await viewer.removePath(device.dev, root);
      assert.ok(!(await viewer.listFiles(device.dev)).some(entry => entry.path === root || entry.path.startsWith(root + '/')),
        'Temporary test directory must be completely removed');
    }
  }
}

async function testPhysicalBinaryFiles(device) {
  await withPhysicalTestDirectory(device, async root => {
    const file = root + '/bytes.bin';
    // Include NUL, Ctrl-C/Ctrl-D, high bytes, and every possible byte value.
    for (const size of [255, 256, 257, 1023, 1024, 1025, 16384]) {
      const content = Buffer.from(Array.from({ length: size }, (_, i) => i & 255));
      await viewer.writeFile(device.dev, file, content);
      assert.deepEqual(await viewer.readFile(device.dev, file), content, size + '-byte binary round trip');
      const entry = (await viewer.listFiles(device.dev)).find(entry => entry.path === file);
      assert.ok(entry, 'Binary file must be listed');
      assert.equal(entry.size, size);
    }
    for (const content of [Buffer.from([0, 255, 3]), Buffer.alloc(0)]) {
      await viewer.writeFile(device.dev, file, content);
      assert.deepEqual(await viewer.readFile(device.dev, file), content, 'Overwrite must truncate previous contents');
      assert.equal((await viewer.listFiles(device.dev)).find(entry => entry.path === file).size, content.length);
    }
  });
}

async function testPhysicalRenames(device) {
  await withPhysicalTestDirectory(device, async root => {
    const folder = root + '/nested/deeper';
    const content = Buffer.from('rename preserves content\n');
    await viewer.makeDirectory(device.dev, folder);
    await viewer.writeFile(device.dev, folder + '/original.txt', content);
    await viewer.renamePath(device.dev, folder + '/original.txt', folder + '/renamed.txt');
    assert.deepEqual(await viewer.readFile(device.dev, folder + '/renamed.txt'), content);
    assert.ok(!(await viewer.listFiles(device.dev)).some(entry => entry.path === folder + '/original.txt'));
    await viewer.renamePath(device.dev, root + '/nested', root + '/moved');
    assert.deepEqual(await viewer.readFile(device.dev, root + '/moved/deeper/renamed.txt'), content);
    assert.ok(!(await viewer.listFiles(device.dev)).some(entry => entry.path === root + '/nested' || entry.path.startsWith(root + '/nested/')));
  });
}

function physicalTool(device, name, args = {}) {
  return viewer.MCP_TOOLS.find(tool => tool.name === name).handler({ board_id: device.dev, ...args });
}

async function testPhysicalErrorRecovery(device) {
  const failed = await physicalTool(device, 'pico_python_run', { code: "raise ValueError('PICO_BAY_EXPECTED_ERROR')" });
  assert.equal(failed.isError, true);
  assert.match(failed.structuredContent.err, /ValueError: PICO_BAY_EXPECTED_ERROR/);
  const recovered = await physicalTool(device, 'pico_python_run', { code: "print('PICO_BAY_RECOVERED')" });
  assert.equal(recovered.structuredContent.ok, true);
  assert.equal(recovered.structuredContent.err.trim(), '');
  assert.equal(viewer.cleanReplOutput(recovered.structuredContent.out).trim(), 'PICO_BAY_RECOVERED');
}

async function within(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function testPhysicalInterrupt(device) {
  const port = viewer.getPort(device.dev);
  let ready, output = '', settled = false;
  const started = new Promise(resolve => { ready = resolve; });
  const monitor = (type, text) => {
    if (type !== 'out') return;
    output += text;
    if (output.includes('PICO_BAY_INTERRUPT_READY')) ready();
  };
  port.monitors.add(monitor);
  // A bounded loop also terminates if the application fails to deliver Ctrl-C.
  const run = physicalTool(device, 'pico_python_run', { code:
    "import time\nprint('PICO_BAY_INTERRUPT_READY')\nfor _pico_test_i in range(100):\n    time.sleep(0.1)\nprint('PICO_BAY_INTERRUPT_MISSED')",
  });
  const completion = run.then(result => { settled = true; return { result }; }, error => { settled = true; return { error }; });
  try {
    await within(Promise.race([started, completion.then(() => {
      throw new Error('Program finished before interruption could be tested');
    })]), 8000, 'Program did not announce readiness');
    const interrupted = await physicalTool(device, 'pico_board_interrupt');
    assert.equal(interrupted.structuredContent.ok, true);
    const ended = await within(completion, 3000, 'Interrupt reported success but the program kept running');
    if (ended.error) throw ended.error;
    assert.equal(ended.result.isError, true);
    assert.match(ended.result.structuredContent.err, /KeyboardInterrupt/);
    assert.doesNotMatch(ended.result.structuredContent.out, /PICO_BAY_INTERRUPT_MISSED/);
    const recovered = await physicalTool(device, 'pico_python_run', { code: "print('PICO_BAY_AFTER_INTERRUPT')" });
    assert.equal(recovered.structuredContent.ok, true);
    assert.equal(recovered.structuredContent.err.trim(), '');
    assert.equal(viewer.cleanReplOutput(recovered.structuredContent.out).trim(), 'PICO_BAY_AFTER_INTERRUPT');
  } finally {
    try {
      if (!settled) {
        // Test cleanup only: recover even when the application's interrupt route is broken.
        await port.write('\r\x03\x03').catch(() => {});
        await within(completion, 15000, 'Test program did not stop during cleanup');
      }
    } finally { port.monitors.delete(monitor); }
  }
}

describe('ctrlPi agents', () => {
  // A fake agent: scripts in memory, the scripts API with its key, write states and a run.
  async function setup(t, { write = 'enabled', sweep = async () => [], options = {} } = {}) {
    const scripts = { 'cpu-temp.sh': 'echo 47.8\n' };
    const seen = [];
    let key = 'k3y';
    const info = { platform: 'Pi 5 B Rev 1.1', os: 'Bookworm 64-bit', version: '0.9.53', serial: 'abc123' };
    // The stored config /config/read answers (with the live agent block) and /config/load replaces.
    const cfg = { notifications: { webhook: '', webhook_key: '' }, bridges: {}, settings: { log_days: 7 }, sensors: {}, gpios: {} };
    const loads = [];
    const agent = http.createServer((req, res) => {
      let data = '';
      req.on('data', c => { data += c; });
      req.on('end', () => {
        const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        seen.push(req.method + ' ' + req.url);
        if (req.url === '/hello') return send(200, { name: 'garden' });
        if (req.headers['api-key'] !== key) return send(403, { detail: 'Invalid or missing Api-Key header' });
        const body = data ? JSON.parse(data) : {};
        const name = decodeURIComponent(req.url.split('/').pop());
        if (req.url === '/upgrade') { if (info.version === 'old') return send(500, { error: 'upgrader.mpy missing: install over USB' }); info.version = '0.9.80p'; return send(200, { status: 'upgrading' }); }
        if (req.url === '/restart') return send(200, { status: body.reboot ? 'rebooting' : 'restarting' });
        if (req.url === '/config/update') { if (typeof body.api_key === 'string' && body.api_key) { key = body.api_key; write = 'enabled'; } return send(200, { ok: true }); }
        if (req.url === '/config/read') return send(200, { name: 'garden', agent: info, ...cfg });
        if (req.url === '/config/load') {
          loads.push(body);
          for (const k of Object.keys(cfg)) delete cfg[k];
          const { name: _n, ...rest } = body;
          Object.assign(cfg, rest);
          return send(200, { name: body.name || 'garden', agent: info, ...cfg });
        }
        if (req.url === '/script/list') return send(200, { scripts: Object.keys(scripts).sort().map(n => ({ name: n, size: scripts[n].length, modified: '2026-12-01 10:00:00' })), write });
        if (req.url.startsWith('/script/read/')) return name in scripts ? send(200, { name, content: scripts[name] }) : send(404, { detail: 'Script not found' });
        if (req.url.startsWith('/script/write/')) {
          if (write !== 'enabled') return send(403, { detail: 'writes are off' });
          if (body.remove) { delete scripts[name]; return send(200, { name, status: 'removed' }); }
          scripts[name] = body.content;
          return send(200, { name, size: body.content.length });
        }
        if (req.url.startsWith('/script/run/')) {
          if (name === 'slow.sh') return send(504, { detail: 'timeout' });
          if (body.args !== undefined && !Array.isArray(body.args)) return send(422, { error: [{ type: 'list_type', loc: ['body', 'args'] }] });
          return send(200, { name, exit_code: name === 'bad.sh' ? 2 : 0, output: 'ran ' + name + (body.args ? ' ' + body.args.join(' ') : '') });
        }
        send(404, {});
      });
    });
    await new Promise(resolve => agent.listen(0, '127.0.0.1', resolve));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-agents-'));
    const configFile = path.join(dir, 'pico-bay-config.json');
    // A lost agent is looked for at these addresses, never on the real LAN.
    const server = viewer.createServer({ logDevices: false, logErrors: false, configFile, agentSweep: agent => sweep(agent), ...options });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      agent.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await new Promise(resolve => agent.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (method, url, body, raw) => {
      const response = await fetch(base + url, { method, headers: raw ? {} : { 'Content-Type': 'application/json' },
        body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    return { call, base, scripts, seen, dir, configFile, info, cfg, loads, setWrite: w => { write = w; }, port: agent.address().port };
  }

  test('Check for upgrade: numbers compared, GitHub away, the right project', async () => {
    const release = tag => async url => { asked = url; return new Response(JSON.stringify({ tag_name: tag, published_at: '2026-12-19T15:47:53Z', body: 'add: x' })); };
    let asked = '';
    const state = async (kind, have, tag) => (await viewer.ctrlpiUpgradeCheck(kind, have, release(tag))).state;
    assert.equal(await state('pi', '0.9.71p', 'v0.9.71'), 'latest');
    assert.equal(asked, 'https://api.github.com/repos/ctrlpi/pi-gpio-api/releases/latest');
    assert.equal(await state('pico', '0.9.9', 'v0.9.71'), 'upgrade', 'numbers, not text');
    assert.match(asked, /\/pico-gpio-api\//);
    assert.equal(await state('esp32', '1.0.0', 'v0.9.71'), 'ahead');
    assert.match(asked, /\/esp32-gpio-api\//);
    assert.equal(await state('pi', '', 'v0.9.71'), 'unknown');
    for (const bad of [async () => { throw new Error('offline'); }, async () => new Response('{}', { status: 403 })]) {
      assert.equal((await viewer.ctrlpiUpgradeCheck('pi', '0.9.71', bad)).state, 'offline');
    }
  });

  test('an agent is checked, upgraded with its own /upgrade, and answers its new version', async t => {
    const { call, info, seen, port } = await setup(t, { options: { fetchRelease: async () => new Response(JSON.stringify({ tag_name: 'v0.9.80', published_at: '2026-12-30T00:00:00Z', body: 'add: y' })) } });
    const q = 'dev=' + encodeURIComponent((await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev);
    assert.deepEqual((await call('GET', '/api/ctrlpi/latest?' + q)).body, { kind: 'pi', installed: '0.9.53', latest: '0.9.80', published: '2026-12-30',
      notes: 'add: y', url: 'https://github.com/ctrlpi/pi-gpio-api/releases/latest', state: 'upgrade' });
    assert.ok(!seen.includes('POST /upgrade'), 'a check upgrades nothing');
    assert.deepEqual((await call('POST', '/api/ctrlpi/upgrade?' + q)).body, { ok: true });
    assert.equal(seen.filter(x => x === 'POST /upgrade').length, 1);
    assert.equal((await call('GET', '/api/ctrlpi/version?' + q)).body.version, '0.9.80p');
    assert.equal((await call('GET', '/api/ctrlpi/latest?' + q)).body.state, 'latest');
    info.platform = 'Raspberry Pi Pico W with RP2040';
    assert.equal((await call('GET', '/api/ctrlpi/latest?' + q)).body.kind, 'pico');
    info.version = 'old';
    assert.match((await call('POST', '/api/ctrlpi/upgrade?' + q)).body.error, /install over USB/);
  });

  test('an agent\'s config.json is listed first, hides bridges and the webhook key, and saves through /config/load', async t => {
    const { call, base, cfg, loads, scripts, setWrite, port } = await setup(t);
    Object.assign(cfg, { notifications: { webhook: 'http://x/hook', webhook_key: 'whk' }, bridges: { matter: 'http://m', matter_key: 'mk' } });
    scripts['config.json'] = '{}';
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = 'dev=' + encodeURIComponent(dev);
    const files = (await call('GET', '/api/files?' + q)).body.files;
    assert.deepEqual(files.map(f => f.path), ['config.json', 'cpu-temp.sh'], 'config.json first, a script of that name hidden');
    assert.equal(files[0].config, true);
    const text = (await call('GET', '/api/file?path=config.json&' + q)).body.text;
    const shown = JSON.parse(text);
    assert.equal('agent' in shown || 'bridges' in shown, false, 'no live agent block, no bridges');
    assert.equal(shown.notifications.webhook_key, '(set: kept when saved)');
    assert.doesNotMatch(text, /whk|mk/, 'no key in the shown file');
    // A save adds a sensor: the webhook key and the bridges come back from the agent, api_key and agent are dropped.
    shown.sensors = { light: { script: 'bh1750.py' } };
    const save = async body => (await fetch(base + '/api/file?path=config.json&' + q, { method: 'PUT', body })).status;
    assert.equal(await save(JSON.stringify({ ...shown, api_key: 'evil', agent: { x: 1 } })), 200);
    const sent = loads.at(-1);
    assert.deepEqual(sent.sensors, { light: { script: 'bh1750.py' } });
    assert.equal(sent.notifications.webhook_key, 'whk');
    assert.deepEqual(sent.bridges, { matter: 'http://m', matter_key: 'mk' });
    assert.equal('api_key' in sent || 'agent' in sent, false);
    assert.equal(scripts['config.json'], '{}', 'the save never writes a script');
    // Refused: bad JSON, rename, delete, run, and any save with the default key.
    assert.equal(await save('{ bad'), 400);
    assert.equal((await call('POST', '/api/rename?path=config.json&to=x.json&' + q)).status, 400);
    assert.equal((await call('DELETE', '/api/file?path=config.json&' + q)).status, 400);
    assert.equal((await call('POST', '/api/run?path=config.json&' + q)).status, 400);
    setWrite('default_key');
    await call('GET', '/api/files?' + q);
    assert.equal(await save(JSON.stringify(shown)), 403);
    assert.equal(loads.length, 1, 'nothing else reached /config/load');
  });

  test('an agent\'s file list brings its details up to date after an upgrade, and saves them', async t => {
    const { call, info, port, configFile } = await setup(t);
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    assert.equal((await call('GET', '/api/files' + q)).body.version, '0.9.53');
    Object.assign(info, { version: '0.9.71c', ram: '520KB', flash: '4MB' });
    const list = (await call('GET', '/api/files' + q)).body;
    assert.deepEqual([list.version, list.platform, list.ram, list.flash], ['0.9.71c', 'Pi 5 B Rev 1.1', '520KB', '4MB']);
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8')).agents[0];
    assert.deepEqual([saved.version, saved.ram, saved.serial], ['0.9.71c', '520KB', 'abc123']);
    assert.equal((await call('GET', '/api/devices')).body.agents[0].version, '0.9.71c');
  });

  test('a LAN scan lists the devices with SSH and no agent beside the agents', async t => {
    const ssh = require('node:net').createServer(socket => socket.destroy());
    await new Promise(resolve => ssh.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ssh.close(resolve)));
    const { call, dir, port } = await setup(t, { options: { scanHosts: () => ['127.0.0.1'], sshPort: ssh.address().port } });
    // A real agent on this machine (a Pi running the tests) must not answer the scan.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => String(url).startsWith('http://127.0.0.1:8314/') ? Promise.reject(new Error('no agent')) : realFetch(url, init);
    t.after(() => { globalThis.fetch = realFetch; });
    let scan = (await call('GET', '/api/agents?scan=1')).body;
    assert.deepEqual(scan.agents, []);
    assert.deepEqual(scan.ssh.map(d => [d.ip, d.pi]), [['127.0.0.1', false]]);
    assert.equal('ssh' in (await call('GET', '/api/agents')).body, false, 'only a scan looks for SSH');
    // The same address with an agent that answers: an agent only.
    fs.writeFileSync(path.join(dir, 'agents-config.json'), JSON.stringify({ agents: [{ name: 'garden', ip: '127.0.0.1', port, api_key: 'k3y' }] }));
    scan = (await call('GET', '/api/agents?scan=1')).body;
    assert.deepEqual([scan.agents.map(a => a.name), scan.ssh], [['garden'], []]);
  });

  test('the wait after an install is answered quietly until the agent is up', async t => {
    const { call, port } = await setup(t);
    const closed = await new Promise(resolve => {
      const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
    const add = body => call('POST', '/api/agents/add', { ip: '127.0.0.1', key: 'k3y', ...body });
    assert.deepEqual(await add({ port: closed, wait: true }), { status: 200, body: { waiting: true } });
    assert.ok((await add({ port: closed })).status >= 500, 'a plain Add still says the agent does not answer');
    assert.equal((await add({ port, wait: true })).body.label, 'garden');
    assert.equal((await add({ port, wait: true, key: 'bad' })).status, 401);
  });

  test('a device is asked for its own .local name', async t => {
    const device = require('node:dgram').createSocket('udp4');
    await new Promise(resolve => device.bind(0, '127.0.0.1', resolve));
    t.after(() => device.close());
    let asked = 0, reply;
    device.on('message', (query, from) => {
      asked++;
      const answer = reply(query);
      if (answer) device.send(answer, from.port, from.address);
    });
    const { mdnsName } = viewer._test, port = device.address().port;
    // The question back, then a PTR record: its name a pointer to the question, the data b2.local.
    const ptr = query => {
      const head = Buffer.from(query); head.writeUInt16BE(0x8400, 2); head.writeUInt16BE(1, 6);
      return Buffer.concat([head, Buffer.from('\xc0\x0c\0\x0c\0\x01\0\0\0\x0a\0\x0a\x02b2\x05local\0', 'latin1')]);
    };
    reply = query => { assert.match(query.toString('latin1'), /\x011\x010\x010\x03127\x07in-addr\x04arpa/); return ptr(query); };
    assert.equal(await mdnsName('127.0.0.1', port), 'b2.local');
    assert.equal(asked, 1);
    // A lost first answer is asked for again; garbage and silence give no name.
    asked = 0; reply = query => asked > 1 && ptr(query);
    assert.equal(await mdnsName('127.0.0.1', port), 'b2.local');
    asked = 0; reply = query => ptr(query).subarray(0, 60);
    assert.equal(await mdnsName('127.0.0.1', port), '');
    assert.equal(asked, 3);
  });

  test('Install ctrlPi opens a terminal with an ssh command, or only returns it', async t => {
    const opened = [];
    const { call, base } = await setup(t, { options: { openTerminal: c => { opened.push(c); return true; } } });
    const good = { ip: '10.0.0.5', user: 'pi', name: 'gar"den $(x)', key: "k'3;y", package: 'lite' };
    const done = await call('POST', '/api/agents/install', good);
    assert.deepEqual([done.status, done.body.opened, opened], [200, true, [done.body.command]]);
    const parts = /^ssh -t -o StrictHostKeyChecking=accept-new pi@10\.0\.0\.5 "bash <\(echo ([A-Za-z0-9+/=]+) \| base64 -d\)"$/.exec(done.body.command);
    assert.ok(parts, 'nothing typed in the page is in the command as text');
    const script = Buffer.from(parts[1], 'base64').toString();
    assert.match(script, /bash -s -- --lite/);
    assert.deepEqual(JSON.parse(Buffer.from(/echo ([A-Za-z0-9+/=]+) \| base64 -d > pi-gpio-api\/config\.json/.exec(script)[1], 'base64')), { api_key: "k'3;y", name: 'gar"den $(x)' });
    for (const bad of [{ ip: '10.0.0.5;x' }, { user: '-oProxyCommand=x' }, { user: 'pi;x' }, { user: '' }, { name: '' }, { name: 'a\nb' }, { key: 'a b' }, { package: 'x' }]) {
      assert.equal((await call('POST', '/api/agents/install', { ...good, ...bad })).status, 400, JSON.stringify(bad));
    }
    // A page opened from another computer gets the command, never a window on this one.
    const remote = await new Promise((resolve, reject) => {
      const req = require('node:http').request(base + '/api/agents/install', { method: 'POST', headers: { Host: '192.168.1.9:7426' } }, res => {
        let text = ''; res.on('data', d => { text += d; }); res.on('end', () => resolve(JSON.parse(text)));
      });
      req.on('error', reject); req.end(JSON.stringify(good));
    });
    assert.equal(remote.opened, false);
    assert.equal(remote.command, done.body.command);
    assert.equal(opened.length, 1);
  });

  test('the install script: Pi check, config.json, installer, then the service', { skip: process.platform === 'win32' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pico-bay-install-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stub = (name, body) => fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    const log = path.join(dir, 'log');
    // The service file in the test's own folder: a Pi running the tests may have the real one.
    const unit = path.join(dir, 'pi-gpio-api.service'), realUnit = 'unit=/etc/systemd/system/pi-gpio-api.service\n';
    const script = viewer._test.piInstallScript({ name: 'garden', key: 'k3y', pkg: 'full' });
    assert.ok(script.includes(realUnit));
    const run = () => {
      fs.writeFileSync(log, '');
      const r = require('node:child_process').spawnSync('bash', ['-c', script.replace(realUnit, 'unit="' + unit + '"\n')],
        { env: { PATH: dir + ':/usr/bin:/bin', HOME: dir, LOG: log }, encoding: 'utf8' });
      return { code: r.status, out: r.stdout, log: fs.readFileSync(log, 'utf8') };
    };
    const config = path.join(dir, 'pi-gpio-api', 'config.json');
    stub('sudo', 'echo "sudo $*" >> "$LOG"; [ "$1" != tee ] || cat >> "$LOG"');
    stub('curl', 'echo \'echo "install $*" >> "$LOG"\'');
    stub('grep', 'exit 1');
    let r = run();
    assert.deepEqual([r.code, r.log, fs.existsSync(config)], [1, '', false], 'not a Raspberry Pi: nothing is touched');
    stub('grep', 'exit 0');
    r = run();
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { api_key: 'k3y', name: 'garden' });
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    assert.match(r.log, /^install --full\nsudo tee .*\/pi-gpio-api\.service\n\[Unit\]\n[^]*ExecStart=.*\/pi-gpio-api\/run\.sh\n[^]*sudo systemctl daemon-reload\nsudo systemctl enable pi-gpio-api\nsudo systemctl restart pi-gpio-api\n$/);
    // A service file already there is kept.
    fs.writeFileSync(unit, '[Unit]\n');
    r = run();
    assert.deepEqual([r.code, r.log], [0, 'install --full\nsudo systemctl daemon-reload\nsudo systemctl enable pi-gpio-api\nsudo systemctl restart pi-gpio-api\n']);
    // A Pi with a config keeps it; a failed download starts nothing.
    fs.writeFileSync(config, '{"api_key":"old"}');
    stub('curl', 'exit 22');
    r = run();
    assert.deepEqual([r.code, r.log, fs.readFileSync(config, 'utf8')], [1, '', '{"api_key":"old"}']);
  });

  test('adds an agent once its key works, and keeps the key out of the page', async t => {
    const { call, dir, port, configFile } = await setup(t);
    fs.writeFileSync(path.join(dir, 'agents-config.json'), JSON.stringify({ agents: [{ name: 'old', ip: '127.0.0.1', port, api_key: 'wrong' }, { name: 'gone', ip: '127.0.0.1', port: 1 }], other: 1 }));
    const choices = await call('GET', '/api/agents');
    assert.deepEqual(choices.body.agents, [{ name: 'garden', ip: '127.0.0.1', port, key: true, added: false }],
      'only the agents that answer /hello, named by it');
    let added = await call('POST', '/api/agents/add', { ip: '127.0.0.1', port });
    assert.deepEqual([added.status, added.body.code], [401, 'key_needed'], 'the shared file\'s key is refused');
    added = await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' });
    assert.equal(added.status, 200);
    assert.equal(added.body.dev, 'agent:127.0.0.1:' + port);
    assert.equal(added.body.label, 'garden');
    assert.equal(added.body.platform, 'Pi 5 B Rev 1.1');
    const devices = await call('GET', '/api/devices');
    assert.equal(devices.body.agents.length, 1);
    assert.doesNotMatch(JSON.stringify(devices.body) + JSON.stringify((await call('GET', '/api/agents')).body), /k3y/, 'no key in any answer');
    const shared = JSON.parse(fs.readFileSync(path.join(dir, 'agents-config.json'), 'utf8'));
    assert.equal(shared.other, 1, 'the rest of the shared file is kept');
    assert.deepEqual([shared.agents.length, shared.agents[0].name, shared.agents[0].api_key, shared.agents[0].key_set], [2, 'garden', 'k3y', true]);
    assert.equal('api_key' in JSON.parse(fs.readFileSync(configFile, 'utf8')).agents[0], false, 'the key is kept only in the shared file');
    assert.equal((await call('POST', '/api/agents/remove?dev=' + encodeURIComponent(added.body.dev))).status, 200);
    assert.equal((await call('GET', '/api/devices')).body.agents.length, 0);
  });

  test('lists, reads, writes, renames, deletes and runs scripts', async t => {
    const { call, scripts, port } = await setup(t);
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    const list = await call('GET', '/api/files' + q);
    assert.deepEqual(list.body.files.filter(f => !f.config).map(f => [f.path, f.size, f.isDir]), [['cpu-temp.sh', 10, false]]);
    assert.equal(list.body.write, 'enabled');
    assert.deepEqual((await call('GET', '/api/file' + q + '&path=cpu-temp.sh')).body, { path: 'cpu-temp.sh', size: 10, binary: false, text: 'echo 47.8\n' });
    assert.equal((await call('PUT', '/api/file' + q + '&path=hum.py', undefined, 'print(40)\n')).status, 200);
    assert.equal(scripts['hum.py'], 'print(40)\n');
    assert.equal((await call('POST', '/api/rename' + q + '&path=hum.py&to=humidity.py')).status, 200);
    assert.deepEqual(Object.keys(scripts).sort(), ['cpu-temp.sh', 'humidity.py']);
    assert.equal((await call('POST', '/api/rename' + q + '&path=humidity.py&to=cpu-temp.sh')).status, 409);
    assert.equal((await call('POST', '/api/touch' + q + '&path=new.sh')).status, 200);
    assert.equal((await call('DELETE', '/api/file' + q + '&path=new.sh')).status, 200);
    assert.equal('new.sh' in scripts, false);
    for (const bad of ['lib/a.py', '.hidden', '-x.sh', 'x'.repeat(33)]) {
      assert.equal((await call('PUT', '/api/file' + q + '&path=' + encodeURIComponent(bad), undefined, 'x')).status, 400, bad);
    }
    assert.equal((await call('POST', '/api/mkdir' + q + '&path=lib')).status, 400, 'no folders');
    assert.deepEqual((await call('POST', '/api/run' + q + '&path=cpu-temp.sh&args=a1%20b2')).body, { out: 'ran cpu-temp.sh a1 b2\n', err: '', exit_code: 0 });
    assert.deepEqual((await call('POST', '/api/run' + q + '&path=bad.sh')).body, { out: 'ran bad.sh\n', err: 'Exit code 2\n', exit_code: 2 });
    assert.match((await call('POST', '/api/run' + q + '&path=slow.sh')).body.err, /ran past the agent's time limit \(script_timeout, 20 s by default\)/);
    assert.equal((await call('POST', '/api/run' + q + '&path=cpu-temp.sh&args=' + encodeURIComponent('a;rm'))).status, 400);
    assert.equal((await call('GET', '/api/file' + q + '&path=missing.py')).status, 404);
  });

  test('explains refused writes and an unknown agent', async t => {
    const { call, port } = await setup(t, { write: 'default_key' });
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    assert.equal((await call('GET', '/api/devices')).body.agents[0].readOnly, true);
    const refused = await call('PUT', '/api/file' + q + '&path=a.py', undefined, 'x');
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /API key from the default/);
    assert.equal((await call('GET', '/api/files?dev=agent%3A127.0.0.1%3A1')).status, 404);
    assert.equal((await call('POST', '/api/agents/add', { ip: 'garden.local', port })).status, 400);
  });

  test('changes the key of an agent on the default key, in the shared file', async t => {
    const { call, dir, port } = await setup(t, { write: 'default_key' });
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    assert.equal((await call('POST', '/api/agents/key' + q, { key: 'your-secret-key' })).status, 400);
    assert.equal((await call('POST', '/api/agents/key' + q, { key: 'has space' })).status, 400);
    assert.equal((await call('POST', '/api/agents/key' + q, { key: 'k3y' })).status, 400, 'the current key');
    const changed = await call('POST', '/api/agents/key' + q, { key: 'N3w-key!' });
    assert.equal(changed.status, 200);
    assert.deepEqual([changed.body.write, changed.body.readOnly, 'api_key' in changed.body], ['enabled', false, false]);
    assert.equal((await call('GET', '/api/files' + q)).status, 200, 'the new key is used from now on');
    const shared = JSON.parse(fs.readFileSync(path.join(dir, 'agents-config.json'), 'utf8'));
    assert.equal(shared.agents[0].api_key, 'N3w-key!');
    assert.equal((await call('POST', '/api/agents/key?dev=agent%3A127.0.0.1%3A1', { key: 'abc' })).status, 404);
  });

  test('reads the key from the shared file, and says wrong_key when the agent refuses it', async t => {
    const { call, dir, port, configFile } = await setup(t);
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    const sharedFile = path.join(dir, 'agents-config.json');
    // The key changes on the agent, by another tool.
    await fetch('http://127.0.0.1:' + port + '/config/update', { method: 'POST',
      headers: { 'Api-Key': 'k3y', 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: 'n3w' }) });
    assert.deepEqual(await call('GET', '/api/agents/check' + q),
      { status: 401, body: { error: 'The agent refused the key. Check its API key.', code: 'wrong_key' } });
    assert.deepEqual([(await call('GET', '/api/files' + q)).status, (await call('GET', '/api/files' + q)).body.code], [401, 'wrong_key']);
    const opened = await call('GET', '/api/file' + q + '&path=cpu-temp.sh');
    assert.deepEqual([opened.status, opened.body.code], [401, 'wrong_key'], 'opening a file says it too');
    // A key in pico-bay's own file is never used.
    const own = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    own.agents[0].api_key = 'n3w';
    fs.writeFileSync(configFile, JSON.stringify(own));
    assert.equal((await call('GET', '/api/files' + q)).status, 401);
    // The other tool saves the new key in the shared file: it works here at once.
    const shared = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
    shared.agents[0].api_key = 'n3w';
    fs.writeFileSync(sharedFile, JSON.stringify(shared));
    assert.equal((await call('GET', '/api/files' + q)).status, 200);
    // The page's wrong-key popup: adding the agent again with the new key repairs the shared file.
    shared.agents[0].api_key = 'stale';
    fs.writeFileSync(sharedFile, JSON.stringify(shared));
    assert.equal((await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'wrong' })).body.code, 'key_needed');
    assert.equal((await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'n3w' })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(sharedFile, 'utf8')).agents[0].api_key, 'n3w');
    assert.deepEqual(await call('GET', '/api/agents/check' + q), { status: 200, body: { ok: true } });
    assert.equal((await call('GET', '/api/devices')).body.agents.length, 1, 'still one agent');
  });

  test('downloads, restores and deletes all scripts as a ZIP', async t => {
    const { call, base, scripts, port } = await setup(t);
    scripts['write.lock'] = '';
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    const zip = await fetch(base + '/api/zip' + q);
    assert.equal(zip.status, 200);
    assert.match(zip.headers.get('content-disposition'), /garden_scripts_\d{4}-\d{2}-\d{2}\.zip/);
    const entries = viewer.parseRestoreZip(Buffer.from(await zip.arrayBuffer()));
    assert.deepEqual(entries.map(e => [e.path, e.content.toString()]), [['cpu-temp.sh', 'echo 47.8\n'], ['write.lock', '']]);
    const cleaned = await call('POST', '/api/clean' + q);
    assert.deepEqual(cleaned.body.files, ['cpu-temp.sh'], 'Delete all leaves write.lock alone');
    const restore = async files => (await fetch(base + '/api/restore' + q, { method: 'POST',
      body: viewer.createZipBuffer(files.map(([p, c]) => ({ path: p, content: Buffer.from(c) }))) }));
    let r = await restore([['a.py', 'x = 1\n'], ['lib/b.py', 'y']]);
    assert.equal(r.status, 400, 'a subfolder is refused before anything is written');
    assert.equal('a.py' in scripts, false);
    r = await restore([['a.py', 'x = 1\n'], ['c.sh', 'echo hi\n']]);
    assert.deepEqual((await r.json()).files, ['a.py', 'c.sh']);
    assert.equal(scripts['c.sh'], 'echo hi\n');
  });

  test('checks an agent with /hello and its key: ok while it answers, a 502 naming it once it is offline', async t => {
    const { call, seen, port, configFile, dir } = await setup(t);
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    seen.length = 0;
    assert.deepEqual(await call('GET', '/api/agents/check' + q), { status: 200, body: { ok: true } });
    assert.deepEqual(seen, ['GET /hello', 'GET /script/list']);
    assert.equal((await call('GET', '/api/agents/check?dev=agent%3A127.0.0.1%3A1')).status, 404);
    // The same agent, moved to a port where nothing listens.
    const own = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const deadPort = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    own.agents[0].port = deadPort;
    fs.writeFileSync(configFile, JSON.stringify(own));
    const sharedFile = path.join(dir, 'agents-config.json');
    const shared = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
    shared.agents[0].port = deadPort;
    fs.writeFileSync(sharedFile, JSON.stringify(shared));
    const started = Date.now();
    const offline = await call('GET', '/api/agents/check?dev=' + encodeURIComponent('agent:127.0.0.1:' + deadPort));
    assert.equal(offline.status, 502);
    assert.equal(offline.body.error, 'The agent does not answer at 127.0.0.1:' + deadPort + ' (not found on the LAN)');
    assert.ok(Date.now() - started < 3000, 'answers within the 2 s check');
  });

  test('a lost agent is tried first at the shared file\'s address, then swept twice', async t => {
    let sweeps = 0;
    let sweepAnswers = [];
    const { call, dir, port, configFile } = await setup(t, { sweep: async () => { sweeps++; return sweepAnswers.shift() || []; } });
    await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' });
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const deadPort = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    const loseHere = () => {
      const own = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      own.agents[0].port = deadPort;
      fs.writeFileSync(configFile, JSON.stringify(own));
    };
    const lost = '/api/agents/check?dev=' + encodeURIComponent('agent:127.0.0.1:' + deadPort);
    // Only pico-bay's own address is stale: the shared file's address answers, no sweep.
    loseHere();
    let r = await call('GET', lost);
    assert.deepEqual([r.status, r.body.moved && r.body.moved.port, sweeps], [200, port, 0]);
    // Stale in both: the first sweep misses it (a busy LAN), the second finds it.
    loseHere();
    const sharedFile = path.join(dir, 'agents-config.json');
    const shared = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
    shared.agents[0].port = deadPort;
    fs.writeFileSync(sharedFile, JSON.stringify(shared));
    sweepAnswers = [[], [{ ip: '127.0.0.1', port }]];
    r = await call('GET', lost);
    assert.deepEqual([r.status, r.body.moved && r.body.moved.port, sweeps], [200, port, 2]);
  });

  test('restarts and reboots an agent through its /restart, and checks it quietly', async t => {
    const sweeps = [];
    const { call, seen, port, configFile } = await setup(t, { sweep: async agent => { sweeps.push(agent.port); return []; } });
    const dev = (await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' })).body.dev;
    const q = '?dev=' + encodeURIComponent(dev);
    seen.length = 0;
    assert.deepEqual(await call('POST', '/api/reset' + q), { status: 200, body: { ok: true, status: 'restarting' } });
    assert.deepEqual(await call('POST', '/api/reset' + q + '&hard=1'), { status: 200, body: { ok: true, status: 'rebooting' } });
    assert.deepEqual(seen, ['POST /restart', 'POST /restart']);
    // The quiet check (find=0) of an agent that does not answer skips the LAN search.
    const own = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    own.agents[0].port = 1;
    fs.writeFileSync(configFile, JSON.stringify(own));
    const quiet = await call('GET', '/api/agents/check?find=0&dev=' + encodeURIComponent('agent:127.0.0.1:1'));
    assert.deepEqual([quiet.status, quiet.body.error, sweeps.length], [502, 'The agent does not answer at 127.0.0.1:1', 0]);
  });

  test('finds an agent whose address changed: one answering its name moves it, several wait for the user', async t => {
    const addresses = [];
    const { call, dir, port, configFile } = await setup(t, { sweep: async () => addresses });
    await call('POST', '/api/agents/add', { ip: '127.0.0.1', port, key: 'k3y' });
    // The agent's saved address stops answering, as after a new DHCP lease.
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const deadPort = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    // Lost here and in the shared file, so only the LAN sweep can find it.
    const sharedFile = path.join(dir, 'agents-config.json');
    const lose = changes => {
      const own = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      Object.assign(own.agents[0], { port: deadPort }, changes);
      fs.writeFileSync(configFile, JSON.stringify(own));
      const shared = JSON.parse(fs.readFileSync(sharedFile, 'utf8'));
      shared.agents[0].port = deadPort;
      fs.writeFileSync(sharedFile, JSON.stringify(shared));
    };
    const lost = '/api/agents/check?dev=' + encodeURIComponent('agent:127.0.0.1:' + deadPort);
    // Another agent with the same name: two answers, nothing moves.
    const twin = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ name: 'garden' })); });
    await new Promise(resolve => twin.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { twin.closeAllConnections(); twin.close(resolve); }));
    lose();
    addresses.push({ ip: '127.0.0.1', port }, { ip: '127.0.0.1', port: twin.address().port });
    let r = await call('GET', lost);
    assert.deepEqual([r.status, r.body.code], [502, 'agent_ambiguous']);
    assert.match(r.body.error, /\(2 agents answer as garden: open Connect a ctrlPi agent to pick one\)$/);
    // One answering the name, but another board (its serial differs): nothing moves.
    addresses.length = 0;
    addresses.push({ ip: '127.0.0.1', port });
    lose({ serial: 'other1' });
    r = await call('GET', lost);
    assert.equal(r.status, 502);
    assert.match(r.body.error, /is another device\)$/);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).agents[0].port, deadPort);
    // The same board: it moves, here and in the shared file.
    lose({ serial: 'abc123' });
    r = await call('GET', lost);
    assert.deepEqual(r, { status: 200, body: { ok: true, moved: { dev: 'agent:127.0.0.1:' + port, ip: '127.0.0.1', port } } });
    assert.deepEqual((await call('GET', '/api/devices')).body.agents.map(a => a.dev), ['agent:127.0.0.1:' + port]);
    const shared = JSON.parse(fs.readFileSync(path.join(dir, 'agents-config.json'), 'utf8'));
    assert.deepEqual(shared.agents.map(a => [a.name, a.port, a.api_key]), [['garden', port, 'k3y']]);
    assert.equal('api_key' in JSON.parse(fs.readFileSync(configFile, 'utf8')).agents[0], false, 'no key in its own file');
    assert.deepEqual(await call('GET', '/api/agents/check?dev=' + encodeURIComponent('agent:127.0.0.1:' + port)), { status: 200, body: { ok: true } });
  });
});

describe('page: agents, run arguments and console per board', () => {
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(PROJECT_DIR, 'page.html'), 'utf8');
  // The page's source from one marker up to (not including) the next.
  const slice = (from, to) => {
    const start = html.indexOf(from);
    const end = html.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, 'markers found: ' + from + ' / ' + to);
    return html.slice(start, end);
  };
  const isAgentDevice = d => !!d && d.folder === 'agent';
  const askBoardKeySource = slice('  function askBoardKey(', '\n  }\n') + '\n  }\n';

  test('an agent is checked before it opens, and a failed check keeps the open device', () => {
    const body = slice('  async function selectDev(', '\n  }\n');
    const check = body.indexOf('await checkAgent(dev)');
    assert.ok(check > 0, 'selectDev checks an agent');
    assert.ok(check < body.indexOf('switchConsole(curDev, dev)') && check < body.indexOf('curDev = dev'),
      'before anything switches');
    assert.match(body, /if \(problem && agentWrongKey\[dev\]\) \{ renderPills\(\); if \(!await fixAgentKey\(nextDevice\)\) return false; \}/,
      'a wrong key asks for the new one, and opens the agent once it works');
    assert.match(body, /else if \(problem\) \{ renderPills\(\); toast\(nextDevice\.label \+ ': ' \+ problem, true\); return false; \}/);
    assert.match(slice('  async function loadDevices(', '\n  }\n'), /if \(!agentsChecked\) \{ agentsChecked = true; checkAllAgents\(\); \}/,
      'every agent is checked once the page has loaded');
    assert.match(html, /\(agentOffline\[d\.dev\] \? ' bad' : ''\)/, 'an offline agent\'s pill is red');
    assert.match(html, /\(agentWrongKey\[d\.dev\] \? ' wrongkey' : ''\)/, 'a refused key\'s pill is pink');
    assert.match(html, /\.pill\.folder\.wrongkey \{ color: #bf3989;/);
  });

  test('a refused key turns the pill pink, and its popup saves the new key once the agent takes it', async () => {
    const calls = [];
    let answers = [];
    let promptValue = 'n3w';
    const toasts = [];
    const context = {
      serverFetch: async (url, opts) => {
        calls.push([url, opts && opts.body]);
        const [status, body] = answers.shift();
        return { ok: status === 200, status, json: async () => body };
      },
      promptDialog: async () => promptValue,
      toast: (message, bad) => toasts.push([message, !!bad]),
      renderPills: () => {},
    };
    vm.createContext(context);
    vm.runInContext(slice('  var agentOffline = {};', '\n  // Every added agent') + '\nthis.state = { agentOffline, agentWrongKey };', context);
    const device = { dev: 'agent:10.0.0.5:8314', label: 'garden', agent: { ip: '10.0.0.5', port: 8314 } };
    answers = [[401, { error: 'The agent refused the key. Check its API key.', code: 'wrong_key' }]];
    assert.equal(await context.checkAgent(device.dev), 'The agent refused the key. Check its API key.');
    assert.deepEqual([context.state.agentWrongKey[device.dev], context.state.agentOffline[device.dev]], [true, undefined], 'pink, not red');
    answers = [[401, { error: 'The agent refused this key.', code: 'key_needed' }]];
    assert.equal(await context.fixAgentKey(device), false);
    assert.deepEqual(toasts.pop(), ['The agent refused this key.', true]);
    assert.equal(context.state.agentWrongKey[device.dev], true, 'still pink');
    answers = [[200, { dev: device.dev }]];
    assert.equal(await context.fixAgentKey(device), true);
    assert.deepEqual(JSON.parse(calls.pop()[1]), { ip: '10.0.0.5', port: 8314, key: 'n3w' });
    assert.equal(context.state.agentWrongKey[device.dev], undefined, 'no longer pink');
    promptValue = null;
    assert.equal(await context.fixAgentKey(device), false, 'Cancel');
    answers = [[502, { error: 'The agent does not answer at 10.0.0.5:8314' }]];
    await context.checkAgent(device.dev);
    assert.deepEqual([context.state.agentWrongKey[device.dev], !!context.state.agentOffline[device.dev]], [undefined, true], 'red when it does not answer');
    // Found at a new address: the pill moves there and is no longer red.
    Object.assign(context, { serverAgents: [{ dev: device.dev, label: 'garden', ip: '10.0.0.5', port: 8314 }], devices: [device], conLogs: {},
      curDev: device.dev, agentDevice: a => ({ dev: a.dev, label: a.label, agent: a }) });
    answers = [[200, { ok: true, moved: { dev: 'agent:10.0.0.9:8314', ip: '10.0.0.9', port: 8314 } }]];
    assert.equal(await context.checkAgent(device.dev), '');
    assert.deepEqual([context.devices[0].dev, context.curDev, context.state.agentOffline[device.dev]], ['agent:10.0.0.9:8314', 'agent:10.0.0.9:8314', undefined]);
    assert.deepEqual(toasts.pop(), ['garden moved to 10.0.0.9', false]);
    assert.match(slice('  async function api(', '\n  }\n'),
      /if \(data\.code === 'wrong_key' && isAgentDevice\(devices\.find\(function \(d\) \{ return d\.dev === requestDev; \}\)\)\) \{\s*agentWrongKey\[requestDev\] = true;\s*renderPills\(\);/,
      'any agent call it refuses (file list, a file, a run) turns the pill pink');
  });

  test('a run, an assistant run and a reset open the console before the board starts', () => {
    for (const fn of ['async function runFile(', 'async function runAskFile(', 'async function doReset(', 'async function agentReset(']) {
      const body = slice(fn, '\n  }\n');
      const opened = body.indexOf('openConsole(true)');
      assert.ok(opened > 0, fn + ' opens the console');
      assert.ok(opened < body.indexOf("api('/api/"), fn + ' opens it before the call');
    }
  });

  test('an assistant run still going after the wait is left running, with its output so far', async () => {
    const source = slice('  var ASK_RUN_WAIT_MS = ', '\n  }\n') + '\n  }\n';
    assert.match(source, /var ASK_RUN_WAIT_MS = 15000;/);
    const run = (device, answer) => {
      const calls = [];
      const context = vm.createContext({
        isAgentDevice, currentDevice: () => device, agentRunOk: async () => true, openConsole: () => {},
        hideFixButton: () => {}, conWrite: () => {}, conOut: { textContent: '' }, askRunning: false,
        setTimeout, clearTimeout, Promise,
        api: (url) => { calls.push(url); return answer(context); },
      });
      vm.runInContext(source.replace('= 15000;', '= 30;'), context);
      return { context, calls, result: context.runAskFile('main.py') };
    };
    // A server: output arrives, the run never ends.
    const server = run({ dev: '/dev/a' }, (c) => { c.askRunOut += 'Server IP: 10.0.0.5'; return new Promise(() => {}); });
    const out = await server.result;
    assert.match(out, /^Server IP: 10\.0\.0\.5\n\[still running after 0\.03 s, left running: /);
    assert.match(out, /Do not read or run on the board again for this question\.\]\n$/);
    assert.equal(server.context.askRunning, false, 'the assistant\'s Stop no longer interrupts it');
    assert.equal(server.context.askRunOut, null);
    // A run that ends in time answers as before; an agent is always waited for.
    assert.equal(await run({ dev: '/dev/a' }, () => Promise.resolve({ out: 'done\n', err: '' })).result, 'done\n');
    const agent = run({ folder: 'agent', dev: 'agent:1' }, () => new Promise(r => setTimeout(r, 80, { out: 'slow\n', err: '' })));
    assert.equal(await agent.result, 'slow\n');
  });

  test('the question log opens at its newest answer when shown or resized, unless scrolled up', () => {
    const source = slice('  var askAtEnd = true;', '.observe(askLog);') + '.observe(askLog);';
    let scroll, resize;
    const askLog = { scrollTop: 0, scrollHeight: 900, clientHeight: 0,
      addEventListener: (ev, fn) => { if (ev === 'scroll') scroll = fn; } };
    const context = vm.createContext({ askLog, window: { ResizeObserver: true },
      ResizeObserver: function (fn) { resize = fn; this.observe = () => {}; } });
    vm.runInContext(source, context);
    resize();
    assert.equal(askLog.scrollTop, 0, 'hidden: nothing to scroll');
    askLog.clientHeight = 300;
    resize();
    assert.equal(askLog.scrollTop, 900, 'shown: at the end');
    askLog.scrollTop = 100;
    scroll();
    askLog.clientHeight = 400;
    resize();
    assert.equal(askLog.scrollTop, 100, 'scrolled up: left where the user is');
    askLog.scrollTop = 500;
    scroll();
    resize();
    assert.equal(askLog.scrollTop, 900, 'back at the end: kept there');
  });

  test('the question history key: an agent by serial (else dev), a board by uid (else dev)', () => {
    const context = vm.createContext({ isAgentDevice });
    vm.runInContext(askBoardKeySource, context);
    assert.equal(context.askBoardKey(null), null);
    assert.equal(context.askBoardKey({ folder: 'agent', dev: 'agent:1.2.3.4:8314', agent: { serial: 'abc' } }), 'agent:abc');
    assert.equal(context.askBoardKey({ folder: 'agent', dev: 'agent:1.2.3.4:8314', agent: {} }), 'agent:agent:1.2.3.4:8314');
    assert.equal(context.askBoardKey({ dev: '/dev/cu.usbmodem1', uid: 'e660' }), 'board:e660');
    assert.equal(context.askBoardKey({ dev: '/dev/cu.usbmodem1' }), 'dev:/dev/cu.usbmodem1');
  });

  test('Run arguments stick per device and file, clear, and keep the 100 most recent', () => {
    const store = {};
    const context = vm.createContext({
      isAgentDevice, curDev: '/dev/a', device: { dev: '/dev/a', uid: 'u1' },
      localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } },
      document: { getElementById: () => ({}) },
      showRunArgs: () => {},
    });
    context.currentDevice = () => context.device;
    vm.runInContext(askBoardKeySource + slice('  var RUN_ARGS_RE', '  function showRunArgs('), context);
    assert.ok(context.RUN_ARGS_RE.test('25 fast') && !context.RUN_ARGS_RE.test('a;b') && !context.RUN_ARGS_RE.test(' 25'));
    context.setRunArgs('code.py', '25 fast');
    assert.equal(context.runArgsFor('code.py'), '25 fast');
    assert.equal(context.runArgsFor('other.py'), '', 'another file has none');
    assert.deepEqual(JSON.parse(store['pico-bay-run-args']), { 'board:u1|code.py': '25 fast' });
    context.device = { dev: '/dev/b', uid: 'u2' };
    assert.equal(context.runArgsFor('code.py'), '', 'another board has none');
    context.device = { dev: '/dev/a', uid: 'u1' };
    context.setRunArgs('code.py', '');
    assert.equal(context.runArgsFor('code.py'), '', 'cleared');
    for (let i = 0; i < 105; i++) context.setRunArgs('f' + i + '.py', 'x' + i);
    const kept = Object.keys(JSON.parse(store['pico-bay-run-args']));
    assert.equal(kept.length, 100);
    assert.ok(!kept.includes('board:u1|f0.py') && kept.includes('board:u1|f104.py'), 'the oldest go first');
  });

  test('the console keeps each board\'s output apart, and writes to a board that is not shown', () => {
    const node = text => ({ text });
    const conOut = { nodes: [], scrollTop: 0, scrollHeight: 0,
      get childNodes() { return this.nodes; },
      set textContent(v) { this.nodes = v ? [node(v)] : []; },
      appendChild(n) { this.nodes.push(n); } };
    let fixShown = null;
    const context = vm.createContext({
      conOut, fixState: null, consoleControlBuffer: '', curDev: '/dev/a',
      conWrite: (type, text) => conOut.appendChild(node(text)),
      showFixButton: (p, o) => { fixShown = p; }, hideFixButton: () => { fixShown = null; },
      document: { createElement: () => ({}) },
    });
    vm.runInContext(slice('  var conLogs = {};', '  function conWriteTo(') +
      slice('  function conWriteTo(', '\n  }\n') + '\n  }\n', context);
    context.conWriteTo('/dev/a', 'out', 'from a');
    context.conWriteTo('/dev/b', 'out', 'from b');
    assert.deepEqual(conOut.nodes.map(n => n.text), ['from a'], 'b\'s output waits for b');
    context.fixState = { path: 'main.py', output: 'boom' };
    context.switchConsole('/dev/a', '/dev/b'); context.curDev = '/dev/b';
    assert.deepEqual(conOut.nodes.map(n => n.textContent || n.text), ['from b']);
    assert.equal(fixShown, null, 'Fix this belongs to a');
    context.switchConsole('/dev/b', '/dev/a'); context.curDev = '/dev/a';
    assert.deepEqual(conOut.nodes.map(n => n.text), ['from a']);
    assert.equal(fixShown, 'main.py', 'a\'s Fix this comes back');
  });

  test('tokens show as in / out', () => {
    const run = data => {
      const context = vm.createContext({ data, item: {} });
      vm.runInContext(slice('        var tIn = Number(data.tokens_in)', '        item.files ='), context);
      return context.item.meta;
    };
    assert.equal(run({ model: 'm', tokens_in: 1184, tokens_out: 100, seconds: 2.1 }), 'm · 1,184 / 100 tokens · 2.1 s');
    assert.equal(run({ model: 'm' }), 'm', 'no tokens, no token part');
  });

  test('an agent: platform in the title, its menu items, greyed buttons and Change key', () => {
    assert.match(html, /firmwareLabel: 'ctrlPi agent' \+ \(a\.platform \? ' on ' \+ shortPlatform\(a\.platform\) : ''\)/);
    assert.match(html, /firmware \+= ' · ctrlPi ' \+ a\.version;/);
    assert.match(html, /shortPlatform\(d\.agent\.platform\) : ''\) \+ ': scripts folder'/);
    const shortPlatform = new Function(/function shortPlatform[\s\S]*?\n  }\n/.exec(html)[0] + 'return shortPlatform;')();
    assert.equal(shortPlatform('Generic ESP32 module with ESP32'), 'ESP32');
    assert.equal(shortPlatform('ESP32C3 module with ESP32-C3'), 'ESP32-C3');
    assert.equal(shortPlatform('Raspberry Pi Pico 2 W with RP2350'), 'Pico 2 W');
    assert.equal(shortPlatform('Raspberry Pi 5 Model B Rev 1.0'), 'Pi 5 Model B');
    // Restore from ZIP and Delete all files work on an agent's flat folder; New folder does not.
    assert.match(html, /class="[^"]*\bagent-ok\b[^"]*" onclick="pickRestore\(\)"/);
    assert.match(html, /class="[^"]*\bagent-ok\b[^"]*" onclick="doClean\(\)"/);
    assert.match(html, /class="[^"]*\bno-agent\b[^"]*" onclick="newFolder\(\)"/);
    assert.match(html, /if \(folderSelected && !\(\(agentSelected \|\| isCloudDevice\(device\)\) && el\.classList\.contains\('agent-ok'\)\)\) el\.disabled = true;/);
    // On a read-only agent Edit, Rename and Delete show greyed with the reason; Move never shows.
    assert.match(html, /\.btn\.locked \{ opacity: 0\.45; cursor: not-allowed; \}/);
    assert.match(html, /\['edit-btn', 'rename-btn', 'del-btn'\]\.forEach[\s\S]{0,120}classList\.toggle\('locked', lockedAgent\)/);
    assert.match(html, /getElementById\('movewrap'\)\.style\.display = writable && !agentRun/);
    // Change key: under the default-key hint, red, no frame.
    assert.match(html, /'Read-only: the agent still uses the default API key' \+\s*'<button type="button" class="key-change" onclick="changeAgentKey\(\)">/);
    assert.match(html, /#upload-hint \.key-change \{[^}]*border: 0;/);
    assert.match(html, /async function changeAgentKey\(\)[\s\S]{0,900}'\/api\/agents\/key\?dev='/);
  });

  test('ctrlPi cloud: the menu line after Connect a ctrlPi agent, a grey pill when signed out, the token on its calls', () => {
    assert.match(html, /id="add-agent-btn"[^\n]*\n\s*<button id="cloud-btn" onclick="closeMenu\(\); toggleCloud\(\)">Connect ctrlPi cloud<\/button>/);
    assert.match(html, /on \? 'Disconnect ctrlPi cloud' : 'Connect ctrlPi cloud'/);
    assert.match(html, /getElementById\(on \? 'hide-system-files' : 'add-agent-btn'\)\.after\(btn\)/);
    assert.match(html, /capabilities: \{ console: false, run: false \}, serial: '', firmwareLabel: 'ctrlPi cloud'/);
    assert.match(html, /'ctrlPi cloud: signed out\. Click to sign in\.'/);
    assert.match(html, /You must sign in to connect ctrlPi cloud\./);
    assert.match(html, /toast\('This account is blocked\.', true\)/);
    assert.match(html, /if \(requestDev === 'cloud' && askAuth\)[^\n]*'X-Ask-Token': askAuth\.token/);
    assert.match(html, /if \(isCloudDevice\(nextDevice\) && cloudGrey\(\)\) \{ await cloudSignin\(\); return false; \}/);
  });

  test('a folder with no README shows the tips as numbered steps, with the API key note on an agent on the default key', () => {
    assert.match(html, /return '<div class="hstep ' \+ t\[0\] \+ '"><span class="hn">' \+ \(i \+ 1\) \+ '<\/span>/);
    assert.match(html, /var key = agent && d\.write === 'default_key' \? '<div class="hkey">/);
    assert.ok(html.includes('To edit over the API, the agent needs its own API key: the default your-secret-key allows read-only.'));
    assert.ok(!html.includes('class="dtip'));
  });

  test('the welcome screen has three action cards: Rescan, Connect ctrlPi agent, ctrlPi cloud (Open, Connect, or Sign in), then the guide link', () => {
    const order = ['class="wcard blue" id="welcome-rescan-btn"', 'class="wcard green" id="welcome-agent" onclick="openAgentDialog()"', 'class="wcard purple" id="welcome-cloud"', 'class="welcome-guide" href="#" onclick="showReadme(); return false;"'].map(x => html.indexOf(x));
    assert.ok(order[0] > 0);
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b));
    assert.match(html, /id="refresh-btn"[^]{0,900}id="agent-add-btn" onclick="openAgentDialog\(\)"/, 'and the + right of Scan');
    assert.match(html, /var label = open \? 'Open ctrlPi cloud' : askAuth \? 'Connect ctrlPi cloud' : 'Sign in to ctrlPi cloud';/);
    assert.match(html, /el\.hidden = !!askAuth && cloudProblem === 'blocked';/);
    assert.match(html, /if \(cloudOn && !cloudGrey\(\)\) \{ await selectDev\('cloud'\); return; \}\n\s*if \(!askAuth\) \{ await cloudSignin\(\); return; \}\n\s*cloudSignedIn\(\);/);
  });

  test('the question panel hides only while the selected device has no files', () => {
    assert.match(html, /#main\.bootsel-mode ~ #ask \{ display: none; \}/);
    assert.doesNotMatch(html, /#main\.welcome-mode ~ #ask/);
  });

  test('no local folder code is left', () => {
    const server = fs.readFileSync(path.join(PROJECT_DIR, 'pico-bay.js'), 'utf8');
    for (const name of ['localFolders', 'serverFolders', 'isLocalFolder', 'folder-dialog', 'add-folder-btn', '/api/folders', 'showDirectoryPicker', 'indexedDB']) {
      assert.ok(!html.includes(name), 'page.html: ' + name);
      assert.ok(!server.includes(name), 'pico-bay.js: ' + name);
    }
    for (const name of ['listFolders', 'folderTarget', 'listFolderFiles']) assert.equal(viewer[name], undefined, name);
  });
});
