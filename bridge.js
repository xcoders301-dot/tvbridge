/*
 * TV Bridge — script yang di-inject TizenBrew ke halaman https://www.youtube.com/tv
 *
 * Peran: satu-satunya yang menyentuh player YouTube.
 *  - mengambil perintah dari service lokal (http://127.0.0.1:8092/poll)
 *  - menjalankannya lewat hash routing app TV ("#/watch?v=", "#/results?search_query=")
 *  - melaporkan status player (video id, pause, posisi) ke service
 *
 * Catatan: 127.0.0.1 dianggap "potentially trustworthy" oleh Chromium, jadi
 * fetch http://127.0.0.1 dari halaman https diizinkan (bukan mixed content).
 */
(function () {
    var BASE = 'http://127.0.0.1:8092';
    var POLL_MS = 1000;

    var diag = {
        polls: 0,
        fails: 0,
        lastError: null,
        lastCmd: null,
        lastOkAt: 0
    };

    function note(kind, msg) {
        try { console.log('[tvbridge] ' + kind + ': ' + msg); } catch (e) {}
    }

    function player() {
        return document.querySelector('.html5-video-player');
    }

    function videoEl() {
        return document.querySelector('video');
    }

    function readStatus() {
        var s = {
            hash: String(location.hash || ''),
            url: String(location.href || ''),
            title: String(document.title || '').slice(0, 120),
            videoId: null,
            paused: null,
            time: null,
            duration: null,
            ready: !!(player() || videoEl())
        };

        var p = player();
        if (p) {
            try {
                if (typeof p.getVideoData === 'function') {
                    var d = p.getVideoData();
                    if (d && d.video_id) s.videoId = d.video_id;
                }
            } catch (e) { note('warn', 'getVideoData: ' + e); }
            try {
                if (typeof p.getPlayerStateObject === 'function') {
                    var st = p.getPlayerStateObject();
                    if (st) {
                        if (typeof st.isPaused === 'boolean') s.paused = st.isPaused;
                        if (typeof st.currentTime === 'number') s.time = st.currentTime;
                    }
                }
            } catch (e) { note('warn', 'getPlayerStateObject: ' + e); }
        }

        var v = videoEl();
        if (v) {
            if (s.paused === null) s.paused = v.paused;
            if (s.time === null) s.time = v.currentTime;
            s.duration = isFinite(v.duration) ? v.duration : null;
        }

        s.polls = diag.polls;
        s.fails = diag.fails;
        s.lastError = diag.lastError;
        s.lastCmd = diag.lastCmd;
        s.lastOkAt = diag.lastOkAt;
        return s;
    }

    function run(cmd) {
        diag.lastCmd = cmd.type + (cmd.id ? ':' + cmd.id : '') + (cmd.q ? ':' + cmd.q : '');
        note('cmd', diag.lastCmd);

        if (cmd.type === 'play') {
            location.hash = '#/watch?v=' + encodeURIComponent(cmd.id);
            return;
        }
        if (cmd.type === 'search') {
            location.hash = '#/results?search_query=' + encodeURIComponent(cmd.q);
            return;
        }
        if (cmd.type === 'pause') {
            var v1 = videoEl();
            if (v1) v1.pause();
            return;
        }
        if (cmd.type === 'resume') {
            var v2 = videoEl();
            if (v2) { try { v2.play(); } catch (e) { note('warn', 'play: ' + e); } }
            return;
        }
        if (cmd.type === 'seek') {
            var v3 = videoEl();
            if (v3 && typeof cmd.t === 'number') v3.currentTime = cmd.t;
            return;
        }
    }

    function request(method, path, body) {
        return fetch(BASE + path, {
            method: method,
            cache: 'no-store',
            headers: body ? { 'Content-Type': 'text/plain' } : undefined,
            body: body
        }).then(function (r) { return r.json(); });
    }

    var busy = false;

    function tick() {
        if (busy) return;
        busy = true;
        diag.polls++;

        request('GET', '/poll').then(function (res) {
            diag.fails = 0;
            diag.lastError = null;
            diag.lastOkAt = Date.now();
            var cmds = (res && res.cmds) || [];
            for (var i = 0; i < cmds.length; i++) {
                try { run(cmds[i]); } catch (e) { note('warn', 'run: ' + e); }
            }
            return request('POST', '/report', JSON.stringify(readStatus()));
        }).catch(function (e) {
            diag.fails++;
            diag.lastError = String(e && e.message ? e.message : e);
            if (diag.fails === 1 || diag.fails % 30 === 0) note('error', diag.lastError);
        }).then(function () {
            busy = false;
        });
    }

    window.__tvbridge = { diag: diag, status: readStatus, run: run, base: BASE };
    note('info', 'bridge aktif, poll tiap ' + POLL_MS + 'ms');
    tick();
    setInterval(tick, POLL_MS);
})();
