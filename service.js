/*
 * tvbridge service v7 — berjalan di Node TizenBrew (di dalam TV).
 *
 * v10: /media — baca/atur media yang sedang diputar lewat tizen.mediacontrol
 *      (untuk verifikasi & kontrol app YouTube native).
 *
 * Endpoint (port dinamis 8097..8199):
 *   GET /status[?verbose=1]
 *   GET /apps[?all=1]             daftar app terpasang (tizen.application)
 *   GET /launch?app=&uri=&op=&mime=   launch app / konten via app control
 *   GET /media                    status media (getPlaybackInfo)
 *   GET /media?do=play|pause|stop|next|prev
 *   GET /sh?cmd=<perintah>        jalankan shell TV (/bin/sh -c), ambil output
 *   GET /devip?ip=<ip>            set developerIP TV (buxton2ctl)
 *   GET /scan?lo=8000&hi=9000     scan TCP di 127.0.0.1 TV
 *   GET /exec?cmd=<perintah>      coba lewat sdb (shell:0 <cmd>)
 *   GET /debug?app=<appId>        buka port debug app via sdb
 *   GET /raw?service=<str>        service string sdb apa adanya
 *   GET /shell?cmd=<str>          buka stream sdb lalu kirim perintah (WRTE)
 *   GET /log
 */

var http = require('http');
var net = require('net');
var url = require('url');

var childProcess = null;
try { childProcess = require('child_process'); } catch (e) {}

var T = null;
try {
    if (typeof tizen !== 'undefined' && tizen) T = tizen;
    else if (typeof global !== 'undefined' && global.tizen) T = global.tizen;
} catch (e) {}

var VERSION = 10;
var PORT_START = 8097;
var PORT_END = 8199;
var MAXLOG = 80;
var SDB_PORT = 26101;

var state = {
    startedAt: Date.now(),
    port: null,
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
    if (state.packets.length > 80) state.packets.shift();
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
    OKAY: 0x59414b4f,
    OPEN: 0x4e45504f,
    WRTE: 0x45545257,
    CLSE: 0x45534c43,
    AUTH: 0x48545541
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

var LOCAL_ID = 12345;

function sdbRun(service, cb, opts) {
    opts = opts || {};
    var socket = net.connect(SDB_PORT, '127.0.0.1');
    var chunks = [];
    var buf = Buffer.alloc(0);
    var localId = LOCAL_ID;
    var remoteId = -1;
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
        idleTimer = setTimeout(function () { finish(null, 'idle'); }, 2500);
    }

    function doOpen() {
        if (sentOpen) return;
        sentOpen = true;
        pktNote('KIRIM OPEN "' + service + '"');
        socket.write(packet(C.OPEN, localId, 0, Buffer.from(service + '\0', 'utf8')));
    }

    hardTimer = setTimeout(function () { finish(null, 'timeout'); }, 15000);

    socket.on('connect', function () {
        pktNote('KIRIM CNXN');
        socket.write(packet(C.CNXN, 0x01000000, 4096, Buffer.from('host::\0', 'utf8')));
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
                if (remoteId < 0) remoteId = arg0;
                chunks.push(Buffer.from(data));
                socket.write(packet(C.OKAY, localId, remoteId, Buffer.alloc(0)));
                armIdle();
            } else if (cmd === C.OKAY) {
                if (arg1 === localId && remoteId < 0) {
                    remoteId = arg0;
                    if (opts.writeAfter && remoteId >= 0) {
                        pktNote('KIRIM WRTE "' + String(opts.writeAfter).slice(0, 40).replace(/\n/g, '\\n') + '"');
                        socket.write(packet(C.WRTE, localId, remoteId,
                            Buffer.from(String(opts.writeAfter), 'utf8')));
                    }
                }
                armIdle();
            } else if (cmd === C.CLSE) {
                socket.write(packet(C.CLSE, localId, remoteId, Buffer.alloc(0)));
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
function handler(req, res) {
    var u = url.parse(req.url, true);
    var q = u.query || {};
    state.hits++;

    if (u.pathname === '/status') {
        var s = {
            ok: true,
            version: VERSION,
            port: state.port,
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

    if (u.pathname === '/sh') {
        if (!q.cmd) return send(res, 400, { ok: false, error: 'perlu ?cmd=' });
        if (!childProcess || !childProcess.execSync) {
            return send(res, 500, { ok: false, error: 'child_process.execSync tidak tersedia' });
        }
        var cmd = String(q.cmd);
        var to = q.timeout ? Number(q.timeout) : 20000;
        note('sh: ' + cmd.slice(0, 80));
        var out = '', errOut = '', code = 0, errMsg = null;
        try {
            out = String(childProcess.execSync(cmd, {
                timeout: to,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe']
            }) || '');
        } catch (e) {
            code = (e && e.status !== undefined && e.status !== null) ? e.status : -1;
            errOut = String((e && (e.stderr || (e.output && e.output[2]))) || '');
            errMsg = String(e && e.message ? e.message : e);
        }
        return send(res, 200, {
            ok: !errMsg, code: code, stdout: out, stderr: errOut, error: errMsg
        });
    }

    if (u.pathname === '/devip') {
        if (!q.ip) return send(res, 400, { ok: false, error: 'perlu ?ip=' });
        if (!childProcess || !childProcess.execSync) {
            return send(res, 500, { ok: false, error: 'child_process.execSync tidak tersedia' });
        }
        var ip = String(q.ip);
        var o2 = '', e2 = '', m2 = null;
        try {
            o2 = String(childProcess.execSync('buxton2ctl set-string system db/sdk/develop/ip ' + ip,
                { timeout: 15000, encoding: 'utf8' }) || '');
        } catch (e) { m2 = String(e && e.message ? e.message : e); e2 = String((e && e.stderr) || ''); }
        return send(res, 200, { ok: !m2, ip: ip, stdout: o2, stderr: e2, error: m2 });
    }

    if (u.pathname === '/apps') {
        if (!T || !T.application || !T.application.getAppsInfo) {
            return send(res, 500, { ok: false, error: 'tizen.application.getAppsInfo tidak tersedia' });
        }
        return T.application.getAppsInfo(function (list) {
            var arr = (list || []).map(function (a) {
                return { id: a.id, name: a.name, type: a.appType, categories: a.categories };
            });
            var filtered = arr.filter(function (a) {
                return /youtube|brew|tube/i.test(String(a.id) + ' ' + String(a.name));
            });
            send(res, 200, { ok: true, total: arr.length, apps: (q.all ? arr : filtered) });
        }, function (e) {
            send(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
        });
    }

    if (u.pathname === '/launch') {
        var appId = String(q.app || '111299001912');
        var uri = q.uri ? String(q.uri) : null;
        var op = String(q.op || 'http://tizen.org/appcontrol/operation/view');
        var mime = q.mime ? String(q.mime) : null;
        if (!T || !T.application) {
            return send(res, 500, { ok: false, error: 'tizen.application tidak tersedia' });
        }
        var seen = { app: appId, uri: uri, op: op };
        function okLaunch(via, extra) {
            var o = { ok: true, via: via, app: appId, uri: uri, op: op };
            if (extra) for (var k in extra) o[k] = extra[k];
            note('launch ok via ' + via + ' ' + appId + ' ' + String(uri || ''));
            send(res, 200, o);
        }
        function failLaunch(via, e) {
            note('launch GAGAL via ' + via + ': ' + String(e && e.message ? e.message : e));
            send(res, 200, { ok: false, via: via, app: appId, uri: uri, op: op,
                error: String(e && e.message ? e.message : e) });
        }
        try {
            if (uri && T.application.launchAppControl) {
                var ac = new T.ApplicationControl(op, uri, mime, null, []);
                return T.application.launchAppControl(ac, appId, function () {
                    okLaunch('appcontrol');
                }, function (e) {
                    try {
                        T.application.launch(appId, function () {
                            okLaunch('launch-fallback', { appcontrolError: String(e && e.message ? e.message : e) });
                        }, function (e2) { failLaunch('launch', e2); });
                    } catch (e3) { failLaunch('appcontrol', e); }
                });
            }
            return T.application.launch(appId, function () {
                okLaunch('launch');
            }, function (e) { failLaunch('launch', e); });
        } catch (e) {
            return failLaunch('exception', e);
        }
    }

    if (u.pathname === '/media') {
        if (!T || !T.mediacontrol) {
            return send(res, 500, { ok: false, error: 'tizen.mediacontrol tidak tersedia' });
        }
        var act = q.do ? String(q.do) : '';
        function mediaInfo(via) {
            try {
                T.mediacontrol.getPlaybackInfo(function (info) {
                    var o = { ok: true, via: via };
                    if (info) {
                        o.state = info.state;
                        o.position = info.position;
                        o.duration = info.duration;
                        o.seekable = info.seekable;
                        o.metadata = info.metadata || null;
                        o.extra = info.extra || null;
                    }
                    send(res, 200, o);
                }, function (e) {
                    send(res, 200, { ok: false, via: via, error: String(e && e.message ? e.message : e) });
                });
            } catch (e) {
                send(res, 500, { ok: false, via: via, error: String(e && e.message ? e.message : e) });
            }
        }
        try {
            if (!act) return mediaInfo('info');
            var map = {
                play: 'play', pause: 'pause', stop: 'stop',
                next: 'next', prev: 'prev', previous: 'prev'
            };
            if (map[act] && typeof T.mediacontrol[map[act]] === 'function') {
                return T.mediacontrol[map[act]](function () {
                    setTimeout(function () { mediaInfo('after-' + act); }, 600);
                }, function (e) {
                    send(res, 200, { ok: false, action: act, error: String(e && e.message ? e.message : e) });
                });
            }
            if (act === 'seek' && typeof T.mediacontrol.seekTo === 'function') {
                var ms = Number(q.ms || 0);
                return T.mediacontrol.seekTo(function () {
                    setTimeout(function () { mediaInfo('after-seek'); }, 400);
                }, function (e) {
                    send(res, 200, { ok: false, action: act, error: String(e && e.message ? e.message : e) });
                }, ms);
            }
            return send(res, 400, { ok: false, error: 'aksi tidak dikenal: ' + act });
        } catch (e) {
            return send(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
        }
    }

    if (u.pathname === '/scan') {
        var lo = Number(q.lo || 8000);
        var hi = Number(q.hi || 8200);
        var hits = [];
        var pending = 0;
        var closed = false;
        var done = false;
        function finishScan() {
            if (done) return;
            done = true;
            send(res, 200, { ok: true, lo: lo, hi: hi, open: hits.sort(function (a, b) { return a - b; }) });
        }
        for (var p = lo; p <= hi; p++) {
            (function (port) {
                pending++;
                var s = net.connect(port, '127.0.0.1');
                var settled = false;
                s.setTimeout(700);
                s.on('connect', function () { if (!settled) { settled = true; hits.push(port); } s.destroy(); if (--pending === 0) finishScan(); });
                s.on('timeout', function () { if (!settled) settled = true; s.destroy(); if (--pending === 0) finishScan(); });
                s.on('error', function () { if (!settled) settled = true; s.destroy(); if (--pending === 0) finishScan(); });
            })(p);
        }
        setTimeout(finishScan, 4000);
        return;
    }

    if (u.pathname === '/probe') {
        return sdbRun('shell:0 id', function (err, out, tag) {
            var o = { ok: !err && out.length > 0, tag: tag, out: out, error: err ? String(err.message || err) : null };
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

    if (u.pathname === '/shell') {
        if (!q.cmd) return send(res, 400, { ok: false, error: 'perlu ?cmd=' });
        var svc = q.service ? String(q.service) : 'shell:0';
        return sdbRun(svc, function (err, out, tag) {
            var o = { ok: !err && out.length > 0, tag: tag, service: svc, out: out, error: err ? String(err.message || err) : null };
            if (q.verbose) o.packets = state.packets;
            send(res, 200, o);
        }, { writeAfter: String(q.cmd) + (q.nonl ? '' : '\n') });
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
}

var server = http.createServer(handler);
var tryPort = PORT_START;

server.on('error', function (e) {
    if (e && e.code === 'EADDRINUSE' && tryPort < PORT_END) {
        tryPort++;
        server.listen(tryPort);
        return;
    }
    note('server error: ' + (e && e.message ? e.message : e));
});
server.listen(tryPort, function () {
    state.port = server.address().port;
    note('service v' + VERSION + ' siap di port ' + state.port);
});
