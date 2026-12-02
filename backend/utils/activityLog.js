// ═══════════════════════════════════════════════════════════
// ACTIVITY LOG — запис дій автентифікованих користувачів (усі статуси)
// + CLIENT ERRORS — помилки з браузера (window.onerror / fetch)
// Лише додає записи; не впливає на відповіді. TTL: activity 30д, errors 60д.
// ═══════════════════════════════════════════════════════════
const mongoose = require('mongoose');

const NOISE = /^\/api\/(auth\/heartbeat|client-errors|notifications\/(unread|count))/;
let buffer = [];
let indexesReady = false;

function db() {
    return mongoose.connection.readyState === 1 ? mongoose.connection.db : null;
}

async function ensureIndexes() {
    if (indexesReady) return;
    const d = db();
    if (!d) return;
    indexesReady = true;
    try {
        await d.collection('activity_log').createIndex({ at: 1 }, { expireAfterSeconds: 30 * 86400 });
        await d.collection('activity_log').createIndex({ userId: 1, at: -1 });
        await d.collection('client_errors').createIndex({ at: 1 }, { expireAfterSeconds: 60 * 86400 });
        await d.collection('client_errors').createIndex({ userId: 1, at: -1 });
    } catch (e) { indexesReady = false; }
}

// Видаляємо будь-які токени/паролі з текстів і URL
function scrub(s, max = 500) {
    if (s == null) return '';
    return String(s)
        .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]')
        .replace(/(token|password|pass|secret|authorization|key)=([^&\s]+)/gi, '$1=[x]')
        .slice(0, max);
}

function recordRequest(req, status, ms) {
    try {
        if (!req.user || !req.user.id) return;
        if (status === 304) return; // cache-hit від автоопитування (polling) — не несе інформації
        const url = (req.originalUrl || '').split('?')[0];
        if (!url.startsWith('/api/') || NOISE.test(url)) return;
        buffer.push({
            at: new Date(),
            userId: String(req.user.id),
            role: req.user.role || null,
            method: req.method,
            path: scrub(url, 200),
            status,
            ms,
            ip: req.headers['cf-connecting-ip'] || req.ip
        });
        if (buffer.length >= 200) flush();
    } catch (_) {}
}

async function flush() {
    if (!buffer.length) return;
    const d = db();
    if (!d) { if (buffer.length > 2000) buffer = buffer.slice(-1000); return; }
    const batch = buffer; buffer = [];
    try {
        await ensureIndexes();
        await d.collection('activity_log').insertMany(batch, { ordered: false });
    } catch (_) {}
}
setInterval(flush, 10000).unref();

async function recordClientError(doc) {
    const d = db();
    if (!d) return;
    await ensureIndexes();
    await d.collection('client_errors').insertOne({ at: new Date(), ...doc });
}

module.exports = { recordRequest, recordClientError, scrub, flush };
