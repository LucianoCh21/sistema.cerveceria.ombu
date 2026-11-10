#!/usr/bin/env node
// Prueba de carga simple (sin dependencias, Node >= 18): mide latencia por request
// (media, p50, p95, p99, máx), requests/s y tasa de error.
//
//   BASE=http://127.0.0.1:8088 TERMINAL_TOKEN=... node deploy/carga/medir_latencia.js canillas 10 20
//   BASE=... TERMINAL_TOKEN=... TARJETAS=LOAD00,LOAD01 node deploy/carga/medir_latencia.js despachos 2 15
//
// Escenarios:
//   canillas  -> GET /api/canillas (lectura pública del muro)
//   despachos -> por usuario virtual: POST /api/nfc/autenticar + POST /api/despachos (Media Pinta).
//                Se mide la latencia de POST /api/despachos. Cada usuario usa su propia tarjeta
//                (TARJETAS), porque cada despacho consume la sesión del tap (GETDEL).
// Argumentos: escenario, concurrencia (usuarios virtuales), duración en segundos.
'use strict';

const [escenario = 'canillas', concArg = '10', durArg = '20'] = process.argv.slice(2);
const BASE = process.env.BASE || 'http://127.0.0.1:8088';
const TOKEN = process.env.TERMINAL_TOKEN || '';
const CANILLAS = (process.env.CANILLAS || '1,2,3,4,5,6,7').split(',').map(Number);
const concurrencia = Number(concArg);
const duracionMs = Number(durArg) * 1000;

const lat = [];
const latTap = [];
const codigos = {};
let errores = 0;

const registrar = (ms, status, ok) => {
    lat.push(ms);
    codigos[status] = (codigos[status] || 0) + 1;
    if (!ok) errores++;
};

const pedir = async (url, opts) => {
    const t0 = performance.now();
    try {
        const r = await fetch(url, opts);
        const body = await r.text();
        return { ms: performance.now() - t0, status: r.status, body };
    } catch (e) {
        return { ms: performance.now() - t0, status: 'ERR', body: e.message };
    }
};

const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

async function usuarioCanillas(fin) {
    while (Date.now() < fin) {
        const r = await pedir(`${BASE}/api/canillas`);
        registrar(r.ms, r.status, r.status === 200);
    }
}

async function usuarioDespachos(fin, idx, tarjeta) {
    let n = 0;
    while (Date.now() < fin) {
        const canilla = CANILLAS[(idx + n) % CANILLAS.length];
        n++;
        const tap = await pedir(`${BASE}/api/nfc/autenticar`, {
            method: 'POST', headers, body: JSON.stringify({ id_tarjeta: tarjeta, id_canilla: canilla })
        });
        latTap.push(tap.ms);
        if (tap.status !== 200) { registrar(tap.ms, `tap-${tap.status}`, false); continue; }
        const r = await pedir(`${BASE}/api/despachos`, {
            method: 'POST',
            headers: { ...headers, 'Idempotency-Key': `carga-${process.pid}-${idx}-${n}-${Date.now()}` },
            body: JSON.stringify({ id_tarjeta: tarjeta, id_canilla: canilla, id_formato: 1 })
        });
        registrar(r.ms, r.status, r.status === 201);
    }
}

const pct = (arr, p) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const media = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

(async () => {
    const tarjetas = (process.env.TARJETAS || '').split(',').filter(Boolean);
    if (escenario === 'despachos' && tarjetas.length < concurrencia) {
        console.error(`Se necesitan ${concurrencia} tarjetas en TARJETAS (hay ${tarjetas.length}).`);
        process.exit(2);
    }
    const t0 = Date.now();
    const fin = t0 + duracionMs;
    const usuarios = Array.from({ length: concurrencia }, (_, i) =>
        escenario === 'despachos' ? usuarioDespachos(fin, i, tarjetas[i]) : usuarioCanillas(fin));
    await Promise.all(usuarios);
    const seg = (Date.now() - t0) / 1000;
    const f = (x) => x.toFixed(1);
    const res = {
        escenario, concurrencia, duracion_s: Number(seg.toFixed(1)), requests: lat.length,
        rps: Number((lat.length / seg).toFixed(1)),
        latencia_ms: { media: f(media(lat)), p50: f(pct(lat, 50)), p95: f(pct(lat, 95)), p99: f(pct(lat, 99)), max: f(Math.max(...lat, 0)) },
        tasa_error_pct: Number(((errores / Math.max(lat.length, 1)) * 100).toFixed(2)),
        codigos
    };
    if (latTap.length) res.tap_latencia_ms = { media: f(media(latTap)), p95: f(pct(latTap, 95)) };
    console.log(JSON.stringify(res));
})();
