/*
 * TV Bridge — service (Node) yang jalan di dalam TizenBrew.
 *
 * Tugasnya: menerima perintah dari LAN (STB/PC) lewat HTTP biasa, menaruhnya
 * di antrean, dan menyimpan status yang dilaporkan halaman YouTube TV.
 * Halaman (bridge.js) yang melakukan apa pun ke player.
 *
 * Endpoint (port 8092, semua interface):
 *   GET  /cmd?play=<videoId>        antre: putar video
 *   GET  /cmd?search=<query>        antre: cari di YouTube TV
 *   GET  /cmd?pause=1               antre: pause
 *   GET  /cmd?resume=1              antre: play
 *   GET  /cmd?seek=<detik>          antre: lompat ke detik
 *   GET  /poll                      dipakai halaman: ambil antrean
 *   POST /report                    dipakai halaman: kirim status (JSON)
 *   GET  /status                    status terakhir + kesehatan bridge
 *   GET  /diag                      log singkat + counter
 */

var http = require('http');
var url = require('url');

var PORT = 8092;
var MAXLOG = 40;

var state = {
    status: null,
    statusAt: 0,
    queue: [],
    seq: 0,
    pollCount: 0,
    lastPollAt: 0,
    reports: 0,
    startedAt: Date.now(),
    log: []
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
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function readBody(req, cb) {
    var body = '';
    req.on('data', function (chunk) {
        body += chunk;
        if (body.length > 65536) req.destroy();
    });
    req.on('end', function () { cb(body); });
    req.on('error', function () { cb(''); });
}

var server = http.createServer(function (req, res) {
    var u = url.parse(req.url, true);
    var path = u.pathname;

    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
        });
        return res.end();
    }

    if (path === '/cmd') {
        var q = u.query || {};
        var added = [];
        if (q.play) { state.queue.push({ type: 'play', id: String(q.play) }); added.push('play:' + q.play); }
        if (q.search) { state.queue.push({ type: 'search', q: String(q.search) }); added.push('search:' + q.search); }
        if (q.pause) { state.queue.push({ type: 'pause' }); added.push('pause'); }
        if (q.resume) { state.queue.push({ type: 'resume' }); added.push('resume'); }
        if (q.seek) { state.queue.push({ type: 'seek', t: Number(q.seek) }); added.push('seek:' + q.seek); }
        if (added.length === 0) return send(res, 400, { ok: false, error: 'tidak ada perintah' });
        state.seq++;
        note('cmd ' + added.join(','));
        return send(res, 200, { ok: true, queued: state.queue.length, seq: state.seq });
    }

    if (path === '/poll') {
        var cmds = state.queue.splice(0, state.queue.length);
        state.pollCount++;
        state.lastPollAt = Date.now();
        if (cmds.length) note('poll -> kirim ' + cmds.length + ' perintah');
        return send(res, 200, { cmds: cmds, seq: state.seq });
    }

    if (path === '/report' && req.method === 'POST') {
        return readBody(req, function (body) {
            try {
                state.status = JSON.parse(body || '{}');
            } catch (e) {
                state.status = { parseError: String(e), raw: String(body).slice(0, 300) };
            }
            state.statusAt = Date.now();
            state.reports++;
            send(res, 200, { ok: true });
        });
    }

    if (path === '/status') {
        return send(res, 200, {
            ok: true,
            status: state.status,
            statusAgeMs: state.statusAt ? Date.now() - state.statusAt : null,
            pollAgeMs: state.lastPollAt ? Date.now() - state.lastPollAt : null,
            pollCount: state.pollCount,
            queue: state.queue.length,
            reports: state.reports,
            uptimeMs: Date.now() - state.startedAt
        });
    }

    if (path === '/diag') {
        return send(res, 200, {
            ok: true,
            port: PORT,
            uptimeMs: Date.now() - state.startedAt,
            pollCount: state.pollCount,
            pollAgeMs: state.lastPollAt ? Date.now() - state.lastPollAt : null,
            reports: state.reports,
            queue: state.queue,
            status: state.status,
            log: state.log
        });
    }

    return send(res, 404, { ok: false, error: 'rute tidak dikenal: ' + path });
});

server.on('error', function (e) {
    note('server error: ' + (e && e.message ? e.message : e));
});

server.listen(PORT, function () {
    note('service siap di port ' + PORT);
});
