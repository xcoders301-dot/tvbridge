/*
 * tvbridge service v2 — berjalan di Node TizenBrew (di dalam TV).
 *
 * Kemampuan:
 *  - bicara ke sdb server lokal TV (127.0.0.1:26101) lewat modul `adbhost`
 *  - menjalankan perintah shell di TV (sdb shell)
 *  - membuka jalur debug (CDP) untuk app apa pun, termasuk YouTube asli
 *  - melayani permintaan dari LAN lewat HTTP di port 8092
 *
 * Endpoint (port 8092):
 *   GET /status                 info service + status sdb + port CDP terakhir
 *   GET /exec?cmd=<perintah>    jalankan shell (sdb shell:0)
 *   GET /debug?app=<appId>      minta TV membuka debug app, balikan port CDP
 *   GET /devip?ip=<ip>          set developerIP (buxton2ctl) — opsional
 *   GET /log                    log ringkas
 */

var http = require('http');
var url = require('url');

var PORT = 8092;
var MAXLOG = 60;

var state = {
    startedAt: Date.now(),
    log: [],
    sdbOk: false,
    sdbError: null,
    lastCmd: null,
    lastCmdOut: null,
    cdp: null,          // { app: <appId>, port: <n>, at: <ms> }
    hits: 0
};

function note(msg) {
    var line = new Date().toISOString() + ' ' + msg;
    state.log.push(line);
    if (state.log.length > MAXLOG) state.log.shift();
    try { console.log('[tvbridge] ' + msg); } catch (e) {}
}

function send(res, code, obj) {
    var body = typeof obj === 'string' ? obj : JSON.stringify(obj);
    res.writeHead(code, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

/* ------------------------------------------------------------------ sdb */
var adbhost = null;
var sdbClient = null;

function sdbConnect(cb) {
    if (sdbClient && sdbClient._stream && !sdbClient._stream.destroyed) {
        state.sdbOk = true;
        return cb(null, sdbClient);
    }
    try {
        if (!adbhost) adbhost = require('adbhost');
    } catch (e) {
        state.sdbError = 'require adbhost: ' + e;
        return cb(new Error(state.sdbError));
    }
    var client;
    try {
        client = adbhost.createConnection({ host: '127.0.0.1', port: 26101 });
    } catch (e) {
        state.sdbError = 'createConnection: ' + e;
        return cb(new Error(state.sdbError));
    }
    var settled = false;
    client._stream.on('connect', function () {
        if (settled) return;
        settled = true;
        sdbClient = client;
        state.sdbOk = true;
        state.sdbError = null;
        note('sdb tersambung');
        cb(null, client);
    });
    client._stream.on('error', function (e) {
        if (settled) return;
        settled = true;
        state.sdbOk = false;
        state.sdbError = String(e && e.message ? e.message : e);
        cb(new Error(state.sdbError));
    });
    setTimeout(function () {
        if (settled) return;
        settled = true;
        state.sdbOk = false;
        state.sdbError = 'timeout connect ke sdb lokal';
        cb(new Error(state.sdbError));
    }, 8000);
}

function sh(command, cb) {
    sdbConnect(function (err, client) {
        if (err) return cb(err);
        var out = '';
        var done = false;
        function finish(tag, extra) {
            if (done) return;
            done = true;
            if (extra) out += extra;
            state.lastCmd = command;
            state.lastCmdOut = String(out).slice(0, 4000);
            cb(null, out, tag);
        }
        var stream;
        try {
            stream = client.createStream('shell:0 ' + command);
        } catch (e) {
            return cb(e);
        }
        stream.on('data', function (d) { out += d.toString(); });
        stream.on('end', function () { finish('end'); });
        stream.on('close', function () { finish('close'); });
        stream.on('error', function (e) { if (!done) { done = true; cb(e); } });
        setTimeout(function () { finish('timeout', '\n[timeout]'); }, 20000);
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
        return send(res, 200, {
            ok: true,
            port: PORT,
            uptimeMs: Date.now() - state.startedAt,
            sdbOk: state.sdbOk,
            sdbError: state.sdbError,
            cdp: state.cdp,
            hits: state.hits,
            lastCmd: state.lastCmd
        });
    }

    if (u.pathname === '/exec') {
        if (!q.cmd) return send(res, 400, { ok: false, error: 'perlu ?cmd=' });
        return sh(String(q.cmd), function (err, out, tag) {
            if (err) return send(res, 500, { ok: false, error: String(err && err.message || err) });
            note('exec: ' + String(q.cmd).slice(0, 60) + ' -> ' + String(out).slice(0, 60).replace(/\n/g, ' '));
            send(res, 200, { ok: true, tag: tag, out: out });
        });
    }

    if (u.pathname === '/debug') {
        var app = String(q.app || '111299001912');
        var withIndex = q.index === undefined ? ' 0' : ' ' + String(q.index);
        return sh('debug ' + app + withIndex, function (err, out) {
            if (err) return send(res, 500, { ok: false, error: String(err && err.message || err) });
            var port = parsePort(out);
            if (port) state.cdp = { app: app, port: port, at: Date.now() };
            note('debug ' + app + ' -> port ' + port);
            send(res, 200, { ok: !!port, app: app, port: port, raw: out });
        });
    }

    if (u.pathname === '/devip') {
        if (!q.ip) return send(res, 400, { ok: false, error: 'perlu ?ip=' });
        return sh('buxton2ctl set-string system db/sdk/develop/ip ' + String(q.ip), function (err, out) {
            if (err) return send(res, 500, { ok: false, error: String(err && err.message || err) });
            send(res, 200, { ok: true, ip: q.ip, raw: out });
        });
    }

    if (u.pathname === '/log') {
        return send(res, 200, { ok: true, log: state.log, lastCmdOut: state.lastCmdOut });
    }

    return send(res, 404, { ok: false, error: 'rute tidak dikenal: ' + u.pathname });
});

server.on('error', function (e) { note('server error: ' + (e && e.message ? e.message : e)); });
server.listen(PORT, function () { note('service v2 siap di port ' + PORT); });
