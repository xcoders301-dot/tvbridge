/*
 * tvbridge service v4 — berjalan di Node TizenBrew (di dalam TV).
 *
 * v4:
 *  - klien sdb mini dengan urutan handshake benar (CNXN dulu, OPEN setelah
 *    menerima CNXN dari device) — inilah yang membuat v3 tidak menghasilkan output
 *  - log paket untuk diagnosis (/status?verbose=1)
 *
 * Endpoint (port 8096):
 *   GET /status[?verbose=1]     info service + status sdb + port CDP terakhir
 *   GET /exec?cmd=<perintah>    jalankan shell TV (sdb "shell:0 <cmd>")
 *   GET /debug?app=<appId>      minta TV membuka debug app, balikan port CDP
 *   GET /raw?service=<str>      kirim service string sdb apa adanya
 *   GET /probe                  tes koneksi + handshake sdb (shell:0 id)
 *   GET /log                    log ringkas
 */

var http = require('http');
var net = require('net');
var url = require('url');

var PORT = 8096;
var MAXLOG = 60;
var SDB_PORT = 26101;

var state = {
    startedAt: Date.now(),
    log: [],
    packets: [],
    sdbOk: false,
    sdbError: null,
    lastCmd: null,
    lastCmdOut: null,
    cdp: null,
    hits: 0
};

function note(msg) {
    var line = new Date().toISOString() + ' ' + msg;
    state.log.push(line);
    if (state.log.length > MAXLOG) state.log.shift();
    try { console.log('[tvbridge] ' + msg); } catch (e) {}
}

function pktNote(msg) {
    state.packets.push(new Date().toISOString().slice(11, 23) + ' ' + msg);
    if (state.packets.length > 60) state.packets.shift();
}

function send(res, code, obj) {
    var body = typeof obj === 'string' ? obj : JSON.stringify(obj);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

/* ------------------------------------------------- klien sdb mini (ADB) */
var C = {
    CNXN: 0x4e584e43,
    OKAY: 0x4f4b4159,
    OPEN: 0x4e45504f,
    WRTE: 0x57525445,
    CLSE: 0x434c5345,
    AUTH: 0x41555448
};

var CNAME = {};
CNAME[C.CNXN] = 'CNXN';
CNAME[C.OKAY] = 'OKAY';
CNAME[C.OPEN] = 'OPEN';
CNAME[C.WRTE] = 'WRTE';
CNAME[C.CLSE] = 'CLSE';
CNAME[C.AUTH] = 'AUTH';

function packet(cmd, arg0, arg1, data) {
    var d = data || Buffer.alloc(0);
    var h = Buffer.alloc(24);
    h.writeUInt32LE(cmd >>> 0, 0);
    h.writeUInt32LE(arg0 >>> 0, 4);
    h.writeUInt32LE(arg1 >>> 0, 8);
    h.writeUInt32LE(d.length, 12);
    var sum = 0;
    for (var i = 0; i < d.length; i++) sum = (sum + d[i]) % 4294967296;
    h.writeUInt32LE(sum >>> 0, 16);
    h.writeUInt32LE((cmd ^ 0xffffffff) >>> 0, 20);
    return Buffer.concat([h, d]);
}

function sdbRun(service, cb) {
    var socket = net.connect(SDB_PORT, '127.0.0.1');
    var chunks = [];
    var buf = Buffer.alloc(0);
    var localId = 1;
    var remoteId = 0;
    var opened = false;
    var sentOpen = false;
    var done = false;
    var idleTimer = null;
    var hardTimer = null;

    function finish(err, tag) {
        if (done) return;
        done = true;
        if (idleTimer) clearTimeout(idleTimer);
        if (hardTimer) clearTimeout(hardTimer);
        try { socket.destroy(); } catch (e) {}
        var out = Buffer.concat(chunks).toString('utf8');
        state.lastCmd = service;
        state.lastCmdOut = out.slice(0, 4000);
        if (err) {
            state.sdbOk = false;
            state.sdbError = String(err && err.message ? err.message : err);
        } else {
            state.sdbOk = true;
            state.sdbError = null;
        }
        pktNote('SELESAI tag=' + tag + ' bytes=' + out.length);
        cb(err, out, tag);
    }

    function armIdle() {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(function () { finish(null, 'idle'); }, 2000);
    }

    function doOpen() {
        if (sentOpen) return;
        sentOpen = true;
        pktNote('KIRIM OPEN "' + service + '"');
        socket.write(packet(C.OPEN, localId, 0, Buffer.from(service + '\0', 'utf8')));
    }

    hardTimer = setTimeout(function () { finish(null, 'timeout'); }, 15000);

    socket.on('connect', function () {
        note('sdb tersambung ke 127.0.0.1:' + SDB_PORT);
        pktNote('KIRIM CNXN');
        socket.write(packet(C.CNXN, 0x01000000, 262144, Buffer.from('host::\0', 'utf8')));
        armIdle();
    });

    socket.on('error', function (e) { finish(e, 'error'); });
    socket.on('close', function () { finish(null, 'close'); });

    socket.on('data', function (d) {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 24) {
            var cmd = buf.readUInt32LE(0);
            var arg0 = buf.readUInt32LE(4);
            var arg1 = buf.readUInt32LE(8);
            var len = buf.readUInt32LE(12);
            if (buf.length < 24 + len) break;
            var data = buf.slice(24, 24 + len);
            buf = buf.slice(24 + len);
            pktNote('TERIMA ' + (CNAME[cmd] || ('0x' + cmd.toString(16))) +
                    ' a0=' + arg0 + ' a1=' + arg1 + ' len=' + len);

            if (cmd === C.CNXN) {
                note('banner sdb: ' + data.toString('utf8').slice(0, 60));
                doOpen();
                armIdle();
            } else if (cmd === C.WRTE) {
                if (!remoteId) remoteId = arg0;
                chunks.push(Buffer.from(data));
                socket.write(packet(C.OKAY, localId, remoteId, Buffer.alloc(0)));
                armIdle();
            } else if (cmd === C.OKAY) {
                if (arg0 === localId && !opened) {
                    opened = true;
                    remoteId = arg1;
                }
                armIdle();
            } else if (cmd === C.CLSE) {
                socket.write(packet(C.CLSE, localId, remoteId || arg0, Buffer.alloc(0)));
                return finish(null, 'clse');
            } else if (cmd === C.AUTH) {
                return finish(new Error('sdb meminta autentikasi (AUTH)'), 'auth');
            }
        }
    });
}

function parsePort(text) {
    var m = /debug[:\s]+(\d{3,5})/i.exec(text || '');
    if (m) return Number(m[1]);
    m = /\b(\d{4,5})\b/.exec(text || '');
    if (m) return Number(m[1]);
    return null;
}

/* --------------------------------------------------------------- server */
var server = http.createServer(function (req, res) {
    var u = url.parse(req.url, true);
    var q = u.query || {};
    state.hits++;

    if (u.pathname === '/status') {
        var s = {
            ok: true,
            version: 4,
            port: PORT,
            uptimeMs: Date.now() - state.startedAt,
            sdbOk: state.sdbOk,
            sdbError: state.sdbError,
            cdp: state.cdp,
            hits: state.hits,
            lastCmd: state.lastCmd,
            lastCmdOut: (state.lastCmdOut || '').slice(0, 300)
        };
        if (q.verbose) s.packets = state.packets;
        return send(res, 200, s);
    }

    if (u.pathname === '/probe') {
        return sdbRun('shell:0 id', function (err, out, tag) {
            var o = { ok: !err, tag: tag, out: out, error: err ? String(err.message || err) : null };
            if (q.verbose) o.packets = state.packets;
            send(res, 200, o);
        });
    }

    if (u.pathname === '/exec') {
        if (!q.cmd) return send(res, 400, { ok: false, error: 'perlu ?cmd=' });
        var command = String(q.cmd);
        return sdbRun('shell:0 ' + command, function (err, out, tag) {
            if (err) return send(res, 500, { ok: false, error: String(err.message || err) });
            note('exec: ' + command.slice(0, 60) + ' -> ' + out.slice(0, 60).replace(/\n/g, ' '));
            send(res, 200, { ok: true, tag: tag, out: out });
        });
    }

    if (u.pathname === '/raw') {
        if (!q.service) return send(res, 400, { ok: false, error: 'perlu ?service=' });
        return sdbRun(String(q.service), function (err, out, tag) {
            if (err) return send(res, 500, { ok: false, error: String(err.message || err) });
            send(res, 200, { ok: true, tag: tag, out: out });
        });
    }

    if (u.pathname === '/debug') {
        var app = String(q.app || '111299001912');
        var idx = q.index === undefined ? ' 0' : ' ' + String(q.index);
        return sdbRun('shell:0 debug ' + app + idx, function (err, out) {
            if (err) return send(res, 500, { ok: false, error: String(err.message || err) });
            var port = parsePort(out);
            if (port) state.cdp = { app: app, port: port, at: Date.now() };
            note('debug ' + app + ' -> port ' + port);
            send(res, 200, { ok: !!port, app: app, port: port, raw: out });
        });
    }

    if (u.pathname === '/log') {
        return send(res, 200, { ok: true, log: state.log, packets: state.packets, lastCmdOut: state.lastCmdOut });
    }

    return send(res, 404, { ok: false, error: 'rute tidak dikenal: ' + u.pathname });
});

server.on('error', function (e) { note('server error: ' + (e && e.message ? e.message : e)); });
server.listen(PORT, function () { note('service v4 siap di port ' + PORT); });
