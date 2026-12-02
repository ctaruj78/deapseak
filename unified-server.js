// ═══════════════════════════════════════════════════════════
// UNIFIED SERVER - FestLift v2
// ═══════════════════════════════════════════════════════════
// ⚠️ ВАЖЛИВО: Один сервер для Frontend + API + WebSocket
// ⚠️ ФІКСОВАНИЙ ПОРТ: 5000 (НІКОЛИ НЕ ЗМІНЮЙТЕ БЕЗ ЗАПИТУ!)
// ═══════════════════════════════════════════════════════════

require('dotenv').config();

const express = require('express');
const path = require('path');
const logger = require('./backend/utils/logger');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { MongoClient } = require('mongodb');
const mongoose = require('mongoose');
const multer = require('multer');
const fs = require('fs').promises;
const os = require('os');
const https = require('https');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const { exec } = require('child_process');
const { promisify } = require('util');
const zlib = require('zlib');
const { EJSON } = require('bson');
const mongoSanitize = require('express-mongo-sanitize'); // 🔐 NoSQL injection protection
const cookieParser = require('cookie-parser');
const { revokeUserTokens, isTokenRevoked } = require('./backend/middleware/tokenRevocation');
const execAsync = promisify(exec);

// ═══════════════════════════════════════════════════════════
// 🔐 VALIDATE ENVIRONMENT VARIABLES (fail fast on startup)
// ═══════════════════════════════════════════════════════════
(function validateEnv() {
    const REQUIRED = ['MONGODB_URI', 'JWT_SECRET'];
    const WARN_IF_MISSING = ['GEMINI_API_KEY', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'];

    const missing = REQUIRED.filter(k => !process.env[k]);
    if (missing.length > 0) {
        console.error(`❌ [ENV] Змінні середовища ОБОВЯЗКОВІ і відсутні: ${missing.join(', ')}`);
        console.error('❌ [ENV] Сервер не може стартувати без цих змінних. Перевірте .env файл.');
        process.exit(1);
    }

    const warned = WARN_IF_MISSING.filter(k => !process.env[k]);
    if (warned.length > 0) {
        console.warn(`⚠️  [ENV] Необовязкові змінні відсутні (функції можуть не працювати): ${warned.join(', ')}`);
    }

    console.log('✅ [ENV] Всі обовязкові змінні середовища присутні');
})();

// 🤖 Google Gemini AI
const { GoogleGenerativeAI } = require('@google/generative-ai');
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');
// AI_PROVIDER: 'auto' | 'gemini' | 'ollama'
// 'auto' = автоматично uses Ollama if running, otherwise Gemini
const AI_PROVIDER = (process.env.AI_PROVIDER || 'auto').toLowerCase();
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'gemma4:12b-it-qat';

// ─── Ollama auto-detect cache (TTL 5 хв) ────────────────────────────────────
let _ollamaCache = { available: null, checkedAt: 0 };
async function isOllamaAvailable() {
    const now = Date.now();
    if (_ollamaCache.available !== null && now - _ollamaCache.checkedAt < 5 * 60 * 1000) {
        return _ollamaCache.available;
    }
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2000);
        const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: ctrl.signal });
        clearTimeout(timer);
        _ollamaCache = { available: res.ok, checkedAt: now };
    } catch {
        _ollamaCache = { available: false, checkedAt: now };
    }
    if (_ollamaCache.available) {
        console.log(`🦙 Ollama auto-detected at ${OLLAMA_BASE_URL} — using ${OLLAMA_MODEL}`);
    }
    return _ollamaCache.available;
}

// 📧 Email Service (Brevo SMTP)
const emailService = require('./backend/services/emailService');
// 🚫 Desativar envio de emails de boas-vindas até produção estar pronta
// Para ativar: definir SEND_WELCOME_EMAILS=true nas variáveis de ambiente
const SEND_WELCOME_EMAILS = process.env.SEND_WELCOME_EMAILS === 'true';

const app = express();

// Express 4 não apanha rejeições de handlers async — sem isto um único pedido mau derruba o processo.
process.on('unhandledRejection', (reason) => {
    console.error('❌ unhandledRejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});
app.set('trust proxy', 1); // Confiar no proxy (Codespaces / nginx)

// ═══════════════════════════════════════════════════════════
// 🌍 GEOCODING - Конвертація адреси в координати
// ═══════════════════════════════════════════════════════════
// Primary:  Google Maps Geocoding API (preciso, Portugal-aware)
// Fallback: OpenStreetMap Nominatim (sem custo, 1 req/s)

// ── Geocode cache (evita chamadas repetidas ao Nominatim) ─
const _geocodeCache = new Map(); // key → { result, expiresAt }
const _GEOCACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
function geocodeCacheGet(key) {
    const entry = _geocodeCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) { _geocodeCache.delete(key); return null; }
    return entry.result;
}
function geocodeCacheSet(key, result) {
    if (_geocodeCache.size > 2000) {
        const oldest = _geocodeCache.keys().next().value;
        _geocodeCache.delete(oldest);
    }
    _geocodeCache.set(key, { result, expiresAt: Date.now() + _GEOCACHE_TTL_MS });
}

// ── Normaliza endereço: extrai cidade embutida no campo street ──
// Ex: "Rua X, 45,Lisboa" → { street: "Rua X, 45", city: "Lisboa" }
function normalizeAddressObject(addr) {
    if (!addr || typeof addr !== 'object') return addr;
    let { street = '', city = '', zipCode = '', postalCode = '', country = 'Portugal' } = addr;
    const zip = zipCode || postalCode || '';

    // Se city está vazio mas o street termina com ", CidadeConhecida" — extrair
    if (!city.trim() && street) {
        const parts = street.split(',');
        if (parts.length >= 2) {
            const lastPart = parts[parts.length - 1].trim();
            // Considera cidade se tem 3-30 caracteres, sem números isolados, começa por maiúscula
            if (lastPart.length >= 3 && lastPart.length <= 35 && /^[A-ZÁÉÍÓÚÀÃÕÂÊÔÇ]/.test(lastPart) && !/^\d+$/.test(lastPart)) {
                city = lastPart;
                street = parts.slice(0, -1).join(',').trim();
            }
        }
    }
    return { street, city, zipCode: zip, country };
}

// ── Nominatim (fallback) ─────────────────────────────────
let _nominatimLastCall = 0;
async function nominatimRequest(url) {
    const now = Date.now();
    const wait = Math.max(0, 1100 - (now - _nominatimLastCall));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    _nominatimLastCall = Date.now();
    return new Promise((resolve) => {
        https.get(url, { headers: { 'User-Agent': 'FestLift-LiftManagement/2.0' } }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(null); } });
        }).on('error', () => resolve(null));
    });
}

// ── Google Maps Geocoding API (primary) ─────────────────
let googleGeocodeDisabledUntil = 0;
async function geocodeWithGoogle(queryStr) {
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey || Date.now() < googleGeocodeDisabledUntil) return null;
    // Cache Google results too (24h, same cache as Nominatim) — Google Geocoding is
    // billed per request, so repeat "Corrigir coordenadas" runs on the same address
    // must not re-charge the quota until something actually changes.
    const cached = geocodeCacheGet('goog:' + queryStr);
    if (cached) return cached;
    try {
        const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(queryStr)}&region=pt&language=pt&key=${apiKey}`;
        const resp = await fetch(url);
        if (!resp.ok) return null;
        const data = await resp.json();
        if (data.status !== 'OK' || !data.results || data.results.length === 0) {
            if (data.status === 'REQUEST_DENIED' || data.status === 'OVER_QUERY_LIMIT') {
                // Chave sem billing/restrita: não insistir a cada morada, pausar 1h
                googleGeocodeDisabledUntil = Date.now() + 60 * 60 * 1000;
                console.warn(`⚠️ Google Maps geocode ${data.status} — desativado 1h, a usar Nominatim. ${data.error_message || ''}`);
            } else {
                console.warn(`⚠️ Google Maps geocode status: ${data.status} for "${queryStr}"`);
            }
            return null;
        }
        const best = data.results[0];
        const loc = best.geometry.location;
        // Extract city from address_components
        const components = best.address_components || [];
        const cityComp = components.find(c =>
            c.types.includes('locality') ||
            c.types.includes('administrative_area_level_2') ||
            c.types.includes('sublocality')
        );
        const postalComp = components.find(c => c.types.includes('postal_code'));
        const cityName = cityComp ? cityComp.long_name : '';
        const postcode = postalComp ? postalComp.long_name : '';

        // Build multi-result list for UI choice modal
        const results = data.results.slice(0, 5).map(r => ({
            lat: r.geometry.location.lat,
            lng: r.geometry.location.lng,
            display: r.formatted_address,
            city: (r.address_components.find(c => c.types.includes('locality')) || {}).long_name || '',
            postcode: (r.address_components.find(c => c.types.includes('postal_code')) || {}).long_name || '',
            type: (r.types || [])[0] || ''
        }));

        // location_type === 'APPROXIMATE' means Google itself couldn't pin the exact
        // address — it's returning a postal/locality-area centroid, same failure mode
        // we already guard against on the Nominatim side. Flag it so the caller can
        // fall back instead of silently trusting a coarse point.
        const locationType = best.geometry.location_type;
        const lowConfidence = locationType === 'APPROXIMATE';
        console.log(`✅ [Google Maps] "${queryStr}" → [${loc.lng}, ${loc.lat}] city: ${cityName} (${locationType}${lowConfidence ? ', baixa confiança' : ''})`);
        const googResult = { lat: loc.lat, lng: loc.lng, lon: loc.lng, city: cityName, postcode, display: best.formatted_address, locationType, lowConfidence, results };
        geocodeCacheSet('goog:' + queryStr, googResult);
        return googResult;
    } catch (err) {
        console.error('❌ Google Maps geocode error:', err.message);
        return null;
    }
}

// ── Google Maps Reverse Geocoding: coords → address ─────
async function reverseGeocodeGoogle(lat, lng) {
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey) return null;
    try {
        const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&region=pt&language=pt&key=${apiKey}`;
        const resp = await fetch(url);
        if (!resp.ok) return null;
        const data = await resp.json();
        if (data.status !== 'OK' || !data.results || data.results.length === 0) return null;
        const best = data.results[0];
        const components = best.address_components || [];
        const getComp = (type) => (components.find(c => c.types.includes(type)) || {}).long_name || '';
        return {
            formatted: best.formatted_address,
            street: [getComp('route'), getComp('street_number')].filter(Boolean).join(' '),
            city: getComp('locality') || getComp('administrative_area_level_2'),
            postcode: getComp('postal_code'),
            district: getComp('administrative_area_level_1'),
            country: getComp('country')
        };
    } catch (err) {
        console.error('❌ Google Maps reverse geocode error:', err.message);
        return null;
    }
}

// ── Haversine distance between two lat/lng points (km) ──
function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ── Nominatim postal-code anchor (validates geographic area) ──
async function getPostalAnchor(zipCode) {
    if (!zipCode) return null;
    const BASE = 'https://nominatim.openstreetmap.org/search';
    const url = `${BASE}?postalcode=${encodeURIComponent(zipCode)}&country=Portugal&format=json&limit=1&countrycodes=pt&addressdetails=1`;
    const rows = await nominatimRequest(url);
    if (!rows || !rows.length) return null;
    return { lat: parseFloat(rows[0].lat), lon: parseFloat(rows[0].lon), source: 'postal' };
}

// ── City-based anchor (fallback when postal code has no Nominatim data) ──
async function getCityAnchor(city) {
    if (!city) return null;
    const BASE = 'https://nominatim.openstreetmap.org/search';
    const url = `${BASE}?city=${encodeURIComponent(city)}&country=Portugal&format=json&limit=1&countrycodes=pt&addressdetails=1`;
    const rows = await nominatimRequest(url);
    if (!rows || !rows.length) return null;
    return { lat: parseFloat(rows[0].lat), lon: parseFloat(rows[0].lon), source: 'city' };
}

// Portuguese postal codes resolve to a small area (street/block level), so a match far
// from a postal anchor is almost certainly the wrong street — keep that tolerance tight.
// City/concelho anchors are much coarser (Cascais, Sintra etc. span 15-20+ km across
// several freguesias), so a legitimate match near the edge of the concelho needs more
// slack or it gets wrongly rejected.
function anchorMaxKm(anchor) {
    return anchor && anchor.source === 'postal' ? 6 : 20;
}

// Step 4 of geocodeWithNominatim ("postal code only") deliberately searches without a
// street, so on a street Nominatim can't otherwise resolve it returns the postcode/town's
// own administrative boundary — geographically that's ~0 km from the anchor (it often IS
// the anchor), so the distance check alone accepts it as "confident" even though it's not
// an actual address. Recognize that shape explicitly via Nominatim's class/type/addresstype.
function isCoarseNominatimResult(r) {
    if (!r) return true;
    if (r.class === 'boundary') return true;
    if (r.class === 'place' && ['city', 'town', 'village', 'suburb', 'municipality', 'county', 'state'].includes(r.type)) return true;
    if (['postcode', 'city', 'town', 'village', 'suburb', 'administrative', 'county', 'state'].includes(r.addresstype)) return true;
    return false;
}

// ── Nominatim helper: pick best result (prefer closest to postal anchor, then city match)
function pickBestResult(results, cityHint, anchor) {
    if (!results || results.length === 0) return null;
    // If we have an anchor, prefer the result closest to it (within anchorMaxKm)
    if (anchor) {
        const maxKm = anchorMaxKm(anchor);
        const withDist = results.map(r => ({
            r,
            dist: haversineKm(anchor.lat, anchor.lon, parseFloat(r.lat), parseFloat(r.lon))
        })).filter(x => x.dist <= maxKm).sort((a, b) => a.dist - b.dist);
        if (withDist.length) return withDist[0].r;
    }
    // Fallback: city name match
    let best = results[0];
    if (cityHint) {
        const cl = cityHint.toLowerCase().trim();
        const m = results.find(r => {
            const n = r.address || {};
            const rc = (n.city || n.town || n.village || n.municipality || n.suburb || n.quarter || '').toLowerCase();
            return rc.includes(cl) || cl.includes(rc);
        });
        if (m) best = m;
    }
    return best;
}

// ── Nominatim multi-step fallback (postal-code-anchored) ─
async function geocodeWithNominatim(address) {
    const BASE = 'https://nominatim.openstreetmap.org/search';
    // viewbox biases results toward mainland Portugal; countrycodes=pt restricts to PT
    const COMMON = 'format=json&limit=5&countrycodes=pt&addressdetails=1&viewbox=-9.6,41.9,-6.1,36.9';
    let searchLabel = '';
    let results = null;
    let anchor = null; // postal-code anchor for geographic validation

    if (typeof address === 'string') {
        searchLabel = address;
        const cached = geocodeCacheGet('nom:' + address);
        if (cached) return cached;
        results = await nominatimRequest(`${BASE}?q=${encodeURIComponent(address)}&${COMMON}`);
    } else if (typeof address === 'object' && address !== null) {
        address = normalizeAddressObject(address);
        const { street = '', zipCode = '', city = '', country = 'Portugal' } = address;
        searchLabel = [street, zipCode, city].filter(Boolean).join(', ');
        const cleanStreet = street.replace(/\bnº\b\.?/gi, '').trim();

        // Step 0: get postal-code anchor FIRST (geographic validation)
        if (zipCode) {
            anchor = await getPostalAnchor(zipCode);
            if (anchor) console.log(`📍 [Nominatim] postal anchor ${zipCode} → [${anchor.lon.toFixed(4)}, ${anchor.lat.toFixed(4)}]`);
        }
        // Step 0b: city anchor fallback (more reliable when postal code not in Nominatim)
        if (!anchor && city) {
            anchor = await getCityAnchor(city);
            if (anchor) console.log(`📍 [Nominatim] city anchor "${city}" → [${anchor.lon.toFixed(4)}, ${anchor.lat.toFixed(4)}]`);
        }

        // Step 1: Structured search — street + postalcode (most accurate)
        if (zipCode && cleanStreet) {
            const p = new URLSearchParams({ street: cleanStreet, postalcode: zipCode, country, format: 'json', limit: '5', countrycodes: 'pt', addressdetails: '1' });
            results = await nominatimRequest(`${BASE}?${p}`);
        }
        // Step 1b: Structured search — street + city (when postal yields nothing)
        if ((!results?.length) && city && cleanStreet) {
            const p = new URLSearchParams({ street: cleanStreet, city, country, format: 'json', limit: '5', countrycodes: 'pt', addressdetails: '1' });
            results = await nominatimRequest(`${BASE}?${p}`);
        }

        // Step 2: Free-text with postal code
        if (!results?.length && zipCode && cleanStreet) {
            const s1 = [cleanStreet, zipCode, country].filter(Boolean).join(', ');
            results = await nominatimRequest(`${BASE}?q=${encodeURIComponent(s1)}&${COMMON}`);
        }

        // Step 3: Free-text with city
        if (!results?.length) {
            const s2 = [cleanStreet, city, country].filter(Boolean).join(', ');
            results = await nominatimRequest(`${BASE}?q=${encodeURIComponent(s2)}&${COMMON}`);
        }

        // Step 4: Postal code only (gives the area even without exact street)
        if (!results?.length && zipCode) {
            const p = new URLSearchParams({ postalcode: zipCode, country, format: 'json', limit: '5', countrycodes: 'pt', addressdetails: '1' });
            if (city) p.set('city', city);
            results = await nominatimRequest(`${BASE}?${p}`);
        }

        // Step 5: Full free-text
        if (!results?.length) {
            results = await nominatimRequest(`${BASE}?q=${encodeURIComponent(searchLabel)}&${COMMON}`);
        }
    }

    const best = pickBestResult(results, typeof address === 'object' ? address.city : null, anchor);

    // If best result is too far from the anchor, OR it's only an area/postcode-level
    // match rather than an actual street/building (see isCoarseNominatimResult above),
    // treat it as low-confidence so the caller knows to prefer Google when available.
    if (best && anchor) {
        const maxKm = anchorMaxKm(anchor);
        const dist = haversineKm(anchor.lat, anchor.lon, parseFloat(best.lat), parseFloat(best.lon));
        const coarse = isCoarseNominatimResult(best);
        if (dist > maxKm || coarse) {
            console.warn(`⚠️ [Nominatim] best result is ${coarse ? `a coarse ${best.class}/${best.type} match` : `${dist.toFixed(1)} km from ${anchor.source} anchor (max ${maxKm}km)`} — marking low-confidence`);
            const anchorResult = results?.find(r => {
                const d = haversineKm(anchor.lat, anchor.lon, parseFloat(r.lat), parseFloat(r.lon));
                return d <= maxKm;
            }) || null;
            if (anchorResult) {
                const n2 = anchorResult.address || {};
                const city2 = n2.city || n2.town || n2.village || n2.municipality || n2.suburb || n2.quarter || n2.county || '';
                return { lat: parseFloat(anchorResult.lat), lng: parseFloat(anchorResult.lon), lon: parseFloat(anchorResult.lon), city: city2, display: anchorResult.display_name, lowConfidence: true, results: (results || []).map(r => ({ lat: parseFloat(r.lat), lng: parseFloat(r.lon), display: r.display_name, city: (r.address?.city || r.address?.town || r.address?.village || ''), postcode: r.address?.postcode || '', type: r.type || '' })) };
            }
            // Use raw anchor coords
            return { lat: anchor.lat, lng: anchor.lon, lon: anchor.lon, city: '', display: `Postal ${typeof address === 'object' ? address.zipCode : ''}`, lowConfidence: true, results: [] };
        }
    }

    if (!best) return null;
    const lat = parseFloat(best.lat);
    const lon = parseFloat(best.lon);
    const n = best.address || {};
    const cityName = n.city || n.town || n.village || n.municipality || n.suburb || n.quarter || n.county || '';
    const nomResult = { lat, lng: lon, lon, city: cityName, display: best.display_name, results: (results || []).map(r => ({
        lat: parseFloat(r.lat), lng: parseFloat(r.lon),
        display: r.display_name,
        city: (r.address?.city || r.address?.town || r.address?.village || ''),
        postcode: r.address?.postcode || '', type: r.type || ''
    })) };
    const cacheKey = typeof address === 'string' ? address : (address.street || '') + '|' + (address.zipCode || '') + '|' + (address.city || '');
    geocodeCacheSet('nom:' + cacheKey, nomResult);
    return nomResult;
}

// ── Main geocoder: Nominatim (free, primary) → Google (paid, only for the cases
// Nominatim can't resolve well) ─────────────────────────────────────────────
// Nominatim goes first because it costs nothing and gets most Portuguese addresses
// right; Google is reserved for when Nominatim found nothing, or only found a
// low-confidence match (had to fall back to a coarse postal/city anchor point —
// see the `lowConfidence` flag set in geocodeWithNominatim). This keeps Google
// Maps quota spend proportional to the actual hard cases instead of every lookup.
async function geocodeAddress(address) {
    const searchLabel = typeof address === 'string'
        ? address
        : [address.street, address.zipCode, address.city].filter(Boolean).join(', ');

    const nomResult = await geocodeWithNominatim(address);
    if (nomResult && !nomResult.lowConfidence) {
        console.log(`✅ [Nominatim] "${searchLabel}" → [${nomResult.lon}, ${nomResult.lat}] city: ${nomResult.city}`);
        return { type: 'Point', coordinates: [nomResult.lon, nomResult.lat], city: nomResult.city };
    }

    console.log(`⚠️ [Nominatim] ${nomResult ? 'apenas correspondência de baixa confiança' : 'sem resultado'} para "${searchLabel}", a tentar Google Maps...`);
    const googleResult = await geocodeWithGoogle(searchLabel);
    if (googleResult && !googleResult.lowConfidence) {
        return { type: 'Point', coordinates: [googleResult.lon, googleResult.lat], city: googleResult.city };
    }

    // Google devolveu algo mas também de baixa confiança (APPROXIMATE) — entre dois
    // resultados incertos, preferimos o que tiver uma validação geográfica (anchor)
    // já feita: o do Nominatim, se existir.
    if (nomResult) {
        return { type: 'Point', coordinates: [nomResult.lon, nomResult.lat], city: nomResult.city };
    }
    if (googleResult) {
        return { type: 'Point', coordinates: [googleResult.lon, googleResult.lat], city: googleResult.city };
    }

    console.warn(`⚠️ Geocoding: endereço não encontrado: ${searchLabel}`);
    return null;
}

// ═══════════════════════════════════════════════════════════
// ⚠️ КРИТИЧНО: ФІКСОВАНИЙ ПОРТ 5000 - НЕ ЗМІНЮЙТЕ!
// ═══════════════════════════════════════════════════════════
const PORT = parseInt(process.env.DEAPSEAK_PORT || '5000', 10);
console.log(`🔧 Налаштування порту: DEAPSEAK_PORT=${process.env.DEAPSEAK_PORT}, final PORT=${PORT}`);

// Gzip compression — reduces response size by ~70%
app.use(compression());
app.use(cookieParser());

// 🔐 Helmet - HTTP security headers (XSS, clickjacking, sniffing, etc.)
app.use(helmet({
    contentSecurityPolicy: false, // Вимкнено бо AdminLTE CDN inline-scripts
    crossOriginEmbedderPolicy: false
}));

// 🔐 Rate Limiting
// Единий вхід в мережу — cloudflared (localhost-only bind, див. /etc/cloudflared/config.yml),
// тому `trust proxy` довіряє позиційному X-Forwarded-For. Для лімітерів, що безпосередньо
// захищають від брутфорсу, беремо CF-Connecting-IP (Cloudflare завжди перезаписує його
// повністю, на відміну від XFF) як primary key — про запас, якщо колись топологія мережі
// зміниться (напр. хтось тимчасово забінденить сервер на 0.0.0.0 для тестів).
const cfAwareKey = (req) => req.headers['cf-connecting-ip'] || req.ip;
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 хвилин
    max: 5,                    // max 5 спроб входу за 15 хв (захист від брутфорсу)
    message: { success: false, message: 'Demasiadas tentativas de login. Tente novamente em 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true, // Contamos apenas tentativas falhadas
    keyGenerator: cfAwareKey,
});
const aiLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 хвилина
    max: 30,             // max 30 AI-запитів на хвилину
    message: { success: false, message: 'Demasiados pedidos ao AI. Aguarde um minuto.' }
});
const generalLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,            // 300 запитів/хв для загального API
    message: { success: false, message: 'Demasiados pedidos. Aguarde um minuto.' }
});
const contactLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 min
    max: 5,                    // max 5 messages per 15 min per IP
    message: { success: false, message: 'Demasiadas mensagens enviadas. Tente novamente em 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
});
const refreshLimiter = rateLimit({
    windowMs: 5 * 60 * 1000, // 5 min
    max: 60,                  // max 60 refresh requests per 5 min per IP (normal navigation pattern)
    message: { success: false, message: 'Demasiados pedidos de renovação de sessão. Aguarde 5 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: cfAwareKey,
});
const forgotPasswordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 min
    max: 3,                    // max 3 reset-email sends per 15 min per IP
    message: { success: false, message: 'Demasiadas tentativas de recuperação de senha. Tente novamente em 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: cfAwareKey,
});
const geocodeLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 min
    max: 30,             // max 30 geocode requests per min per IP (cached hits bypass this anyway)
    message: { success: false, message: 'Demasiados pedidos de geocodificação. Aguarde um momento.' },
    standardHeaders: true,
    legacyHeaders: false,
});
const emailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 min
    max: 20,                   // max 20 emails enviados por IP a cada 15 min (protege contra spam/abuso sem travar o uso normal)
    message: { success: false, message: 'Demasiados emails enviados. Aguarde 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
});
// uploads/ sits before the /api/ mount below, so it never went through
// generalLimiter — that let filenames built from a millisecond timestamp
// (e.g. saft-${Date.now()}.csv) be brute-forced within a known upload window
// with no throttling at all. Generous enough for normal document viewing
// (an inspection report page can open several PDFs/photos at once).
const uploadsLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 min
    max: 120,
    message: { success: false, message: 'Demasiados pedidos. Aguarde um momento.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// Middleware - CORS
const isProduction = process.env.NODE_ENV === 'production';
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);

app.use(cors({
    origin: function(origin, callback) {
        if (!origin) return callback(null, true); // Postman/curl/server-to-server
        if (!isProduction) return callback(null, true); // dev — allow all
        // Production: only festlift.pt domains or explicitly configured ALLOWED_ORIGINS
        const allowed = allowedOrigins.length > 0
            ? allowedOrigins.some(o => origin.startsWith(o.trim()))
            : origin.includes('festlift.pt');
        callback(allowed ? null : new Error('CORS: Origin not allowed'), allowed);
    },
    credentials: true
}));
app.use(express.json({ limit: '2mb' }));  // 🔐 Reduced from 10mb to limit DoS
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(mongoSanitize()); // 🔐 Strip $ and . from user input (NoSQL injection protection)
app.use(logger.requestMiddleware); // 📋 Structured HTTP request logging (Winston)

// General rate limit для всіх API запитів
app.use('/api/', generalLimiter);

// Return 503 on API requests when MongoDB is temporarily disconnected
app.use('/api/', (req, res, next) => {
    if (!db) return res.status(503).json({ success: false, message: 'Serviço temporariamente indisponível. Tente novamente.' });
    next();
});

// MongoDB підключення
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const DB_NAME = 'deapseak';
let db;
let mongoClient;
let mongoReconnectTimer = null;

function scheduleMongoReconnect() {
    if (mongoReconnectTimer) {
        return;
    }

    mongoReconnectTimer = setTimeout(async () => {
        mongoReconnectTimer = null;
        try {
            await connectMongo();
        } catch (error) {
            console.error('❌ MongoDB reconnect failed:', error.message);
            scheduleMongoReconnect();
        }
    }, 5000);
}

// Async функція для підключення до MongoDB
async function connectMongo() {
    try {
        if (db && mongoClient) {
            return db;
        }

        mongoClient = await MongoClient.connect(MONGODB_URI, {
            maxPoolSize: 20,          // макс. 20 паралельних з'єднань (default: 5)
            minPoolSize: 2,           // мінімум 2 завжди готові
            maxIdleTimeMS: 60000,     // закрити idle з'єднання через 60 с
            serverSelectionTimeoutMS: 5000,  // помилка якщо MongoDB недоступна 5 с
            connectTimeoutMS: 10000,  // таймаут першого підключення
        });
        db = mongoClient.db(DB_NAME);
        mongoClient.on('close', () => {
            console.error('❌ MongoDB connection closed');
            db = null;
            mongoClient = null;
            scheduleMongoReconnect();
        });
        mongoClient.on('error', (error) => {
            console.error('❌ MongoDB client error:', error.message);
        });
        console.log('✅ MongoDB connected:', MONGODB_URI, 'DB:', DB_NAME);

        // 📊 Ensure performance indexes
        try {
            await Promise.all([
                // lifts: фільтр по статусу + сортування
                db.collection('lifts').createIndex({ status: 1, createdAt: -1 }, { background: true }),
                // lifts: пошук по клієнту
                db.collection('lifts').createIndex({ 'client.email': 1, status: 1 }, { background: true }),
                db.collection('lifts').createIndex({ clientId: 1, status: 1 }, { background: true }),
                // municipalNumber: índice já criado pelo unique:true no Mongoose model
                // requests: статус + дата (найчастіший запит)
                db.collection('inspections').createIndex({ archived: 1, createdAt: -1 }, { background: true }),
                db.collection('inspections').createIndex({ numero: 1 }, { background: true, unique: true }),
                db.collection('inspections').createIndex({ liftId: 1, createdAt: -1 }, { background: true }),
                db.collection('requests').createIndex({ status: 1, createdAt: -1 }, { background: true }),
                db.collection('requests').createIndex({ clientEmail: 1, status: 1 }, { background: true }),
                db.collection('requests').createIndex({ liftId: 1, status: 1 }, { background: true }),
                // inspections: по ліфту + дата
                db.collection('inspections').createIndex({ liftId: 1, createdAt: -1 }, { background: true }),
                db.collection('inspections').createIndex({ clientEmail: 1, createdAt: -1 }, { background: true }),
                db.collection('inspections').createIndex({ status: 1, createdAt: -1 }, { background: true }),
                // orcamentos: клієнт + статус
                db.collection('orcamentos').createIndex({ 'cliente.email': 1, status: 1 }, { background: true }),
                db.collection('orcamentos').createIndex({ status: 1, createdAt: -1 }, { background: true }),
                // agent_notifications: невирішені
                db.collection('agent_notifications').createIndex({ status: 1, createdAt: -1 }, { background: true }),
                db.collection('agent_notifications').createIndex({ liftId: 1, status: 1 }, { background: true }),
                // users: email índice já criado pelo unique:true no Mongoose model
                db.collection('users').createIndex({ role: 1, status: 1 }, { background: true }),
                // qr_scans
                db.collection('qr_scans').createIndex({ liftId: 1 }, { background: true, sparse: true }),
                // requests: technician lookup (was missing)
                db.collection('requests').createIndex({ technicianId: 1, status: 1 }, { background: true }),
                db.collection('requests').createIndex({ assignedTo: 1, status: 1 }, { background: true }),
                // lifts: municipality lookup
                db.collection('lifts').createIndex({ 'municipality.id': 1 }, { background: true }),
                // tasks: technician lookup + scheduling
                db.collection('tasks').createIndex({ assignedTo: 1, status: 1 }, { background: true }),
                db.collection('tasks').createIndex({ dueDate: 1, status: 1 }, { background: true }),
            ]);
            console.log('📊 MongoDB indexes ensured');
        } catch (idxErr) {
            console.warn('⚠️ Index creation warning (non-fatal):', idxErr.message);
        }

        return db;
    } catch (err) {
        db = null;
        mongoClient = null;
        console.error('❌ MongoDB connection error:', err);
        scheduleMongoReconnect();
        throw err;
    }
}

// Підключаємося при старті
const connectMongoPromise = connectMongo();

// Mongoose підключення (для backend/routes що використовують Mongoose моделі)
// Якщо MONGODB_URI вже містить ім'я БД — не додаємо DB_NAME повторно
const mongooseURI = new URL(MONGODB_URI).pathname.length > 1
    ? MONGODB_URI
    : `${MONGODB_URI}/${DB_NAME}`;
mongoose.connect(mongooseURI).then(() => {
    console.log('✅ Mongoose connected:', mongooseURI);
}).catch(err => {
    console.error('❌ Mongoose connection error:', err);
});

// JWT secret
if (!process.env.JWT_SECRET) {
    console.error('❌ FATAL: JWT_SECRET não definido em .env! O servidor irá parar.');
    process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET;
const { generateToken, generateRefreshToken } = require('./backend/middleware/auth');

app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

// API маршрути
app.get('/api/health', async (req, res) => {
    try {
        // Перевіряємо MongoDB
        let mongoStatus = 'disconnected';
        if (db) {
            await db.command({ ping: 1 });
            mongoStatus = 'connected';
        }
        
        res.json({ 
            status: 'ok', 
            timestamp: new Date().toISOString(),
            port: PORT,
            mode: 'unified',
            mongodb: mongoStatus,
            version: '2.0.0'
        });
    } catch (error) {
        console.error('❌ Health check falhou:', error.message);
        res.status(503).json({
            status: 'error',
            mongodb: 'error',
            error: 'Serviço indisponível'
        });
    }
});

// Real system metrics for admin profile page
app.get('/api/admin/system-overview', authenticateToken, requireRole('admin'), async (req, res) => {
    try {

        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const [usersCount, activeLifts, qrCodesCount] = await Promise.all([
            db.collection('users').countDocuments(),
            db.collection('lifts').countDocuments({ status: { $in: ['active', 'operational'] } }),
            db.collection('lifts').countDocuments()
        ]);

        let dbVersion = 'N/A';
        try {
            const buildInfo = await db.admin().command({ buildInfo: 1 });
            dbVersion = buildInfo.version || 'N/A';
        } catch (_) {}

        const uptimeSeconds = Math.floor(process.uptime());

        let disk = null;
        try {
            const { stdout } = await execAsync('df -k /');
            const lines = stdout.trim().split('\n');
            if (lines.length >= 2) {
                const cols = lines[1].trim().split(/\s+/);
                const totalKb = Number(cols[1]) || 0;
                const usedKb = Number(cols[2]) || 0;
                const pctRaw = cols[4] || '0%';
                disk = {
                    totalBytes: totalKb * 1024,
                    usedBytes: usedKb * 1024,
                    usagePercent: Number(String(pctRaw).replace('%', '')) || 0
                };
            }
        } catch (_) {}

        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = Math.max(0, totalMem - freeMem);
        const memory = {
            totalBytes: totalMem,
            usedBytes: usedMem,
            usagePercent: totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0
        };

        const backupRoots = [
            path.join(__dirname, 'backups'),
            path.join(__dirname, 'backup')
        ];
        const recentBackups = [];

        for (const root of backupRoots) {
            let entries = [];
            try {
                entries = await fs.readdir(root, { withFileTypes: true });
            } catch (_) {
                continue;
            }
            for (const ent of entries) {
                if (!ent.isFile()) continue;
                const fullPath = path.join(root, ent.name);
                try {
                    const st = await fs.stat(fullPath);
                    recentBackups.push({
                        name: ent.name,
                        sizeBytes: st.size,
                        modifiedAt: st.mtime
                    });
                } catch (_) {}
            }
        }

        recentBackups.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));

        res.json({
            success: true,
            data: {
                counts: {
                    totalUsers: usersCount,
                    activeLifts,
                    qrCodes: qrCodesCount
                },
                system: {
                    appVersion: '2.1.0',
                    dbEngine: 'MongoDB',
                    dbVersion,
                    uptimeSeconds,
                    disk,
                    memory
                },
                backups: recentBackups.slice(0, 5)
            }
        });
    } catch (error) {
        console.error('❌ Erro em /api/admin/system-overview:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// Real backup/restore APIs for admin panel
const BACKUP_STORAGE_DIR = path.join(__dirname, 'backups');
const BACKUP_COLLECTIONS = [
    'users',
    'user_settings',
    'lifts',
    'requests',
    'inspections',
    'orcamentos',
    'notifications',
    'agent_notifications',
    'agent_decisions',
    'agent_quality_logs'
];

function _sanitizeBackupFileName(name) {
    const cleaned = String(name || '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!cleaned || cleaned.includes('..')) return null;
    if (!cleaned.endsWith('.json.gz')) return null;
    return cleaned;
}

async function _buildBackupPayload({ reqUser, reason = 'manual' } = {}) {
    const existingCollections = await db.listCollections({}, { nameOnly: true }).toArray();
    const available = new Set(existingCollections.map(c => c.name));
    const collections = BACKUP_COLLECTIONS.filter(name => available.has(name));

    const data = {};
    const counts = {};
    for (const collectionName of collections) {
        const docs = await db.collection(collectionName).find({}).toArray();
        data[collectionName] = docs;
        counts[collectionName] = docs.length;
    }

    return {
        meta: {
            app: 'FestLift',
            version: '2.1.0',
            createdAt: new Date().toISOString(),
            reason,
            collections,
            counts,
            createdBy: reqUser ? {
                id: reqUser.id || reqUser.userId || null,
                email: reqUser.email || null,
                role: reqUser.role || null
            } : null
        },
        data
    };
}

async function _writeBackupFile(payload, filePrefix = 'festlift-backup') {
    await fs.mkdir(BACKUP_STORAGE_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `${filePrefix}-${stamp}.json.gz`;
    const filePath = path.join(BACKUP_STORAGE_DIR, fileName);
    const body = EJSON.stringify(payload, null, 2);
    const zipped = await new Promise((resolve, reject) =>
        zlib.gzip(Buffer.from(body, 'utf8'), (err, buf) => err ? reject(err) : resolve(buf))
    );
    await fs.writeFile(filePath, zipped);
    return { fileName, filePath, sizeBytes: zipped.length };
}

app.get('/api/admin/backup/list', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        await fs.mkdir(BACKUP_STORAGE_DIR, { recursive: true });
        const entries = await fs.readdir(BACKUP_STORAGE_DIR, { withFileTypes: true });
        const files = [];
        for (const ent of entries) {
            if (!ent.isFile()) continue;
            if (!ent.name.endsWith('.json.gz')) continue;
            const fullPath = path.join(BACKUP_STORAGE_DIR, ent.name);
            try {
                const st = await fs.stat(fullPath);
                files.push({
                    name: ent.name,
                    sizeBytes: st.size,
                    modifiedAt: st.mtime.toISOString()
                });
            } catch (_) {}
        }
        files.sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));
        res.json({ success: true, files });
    } catch (error) {
        console.error('❌ backup/list error:', error);
        res.status(500).json({ success: false, message: 'Erro ao listar backups' });
    }
});

app.post('/api/admin/backup/create', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const payload = await _buildBackupPayload({ reqUser: req.user, reason: 'manual' });
        const result = await _writeBackupFile(payload, 'festlift-backup');
        console.log(`✅ Backup criado: ${result.fileName} (${result.sizeBytes} bytes)`);

        res.json({
            success: true,
            file: {
                name: result.fileName,
                sizeBytes: result.sizeBytes,
                createdAt: payload.meta.createdAt,
                collections: payload.meta.collections,
                counts: payload.meta.counts
            }
        });
    } catch (error) {
        console.error('❌ backup/create error:', error);
        res.status(500).json({ success: false, message: 'Erro ao criar backup' });
    }
});

app.get('/api/admin/backup/download/:fileName', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        const safeName = _sanitizeBackupFileName(req.params.fileName);
        if (!safeName) {
            return res.status(400).json({ success: false, message: 'Nome do ficheiro inválido' });
        }

        const filePath = path.join(BACKUP_STORAGE_DIR, safeName);
        await fs.access(filePath);
        res.download(filePath, safeName);
    } catch (error) {
        if (error && error.code === 'ENOENT') {
            return res.status(404).json({ success: false, message: 'Backup não encontrado' });
        }
        console.error('❌ backup/download error:', error);
        res.status(500).json({ success: false, message: 'Erro ao transferir backup' });
    }
});

// Thin read-only proxy to the isolated real-estate-bot service (own process, own MongoDB
// database, port 5050, localhost-only) — no DB access here, just forwards the request.
app.get('/api/realestate/listings', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        const qs = req._parsedUrl.search || '';
        const upstream = await fetch(`http://127.0.0.1:5050/api/listings${qs}`, {
            headers: { 'x-internal-secret': process.env.REALESTATE_BOT_SECRET || '' }
        });
        const body = await upstream.json();
        res.status(upstream.status).json(body);
    } catch (error) {
        console.error('❌ realestate/listings proxy error:', error);
        res.status(502).json({ success: false, message: 'Serviço de imóveis indisponível' });
    }
});

// Same isolated real-estate-bot proxy, scoped to a single client (Convenio / Maria Estrela) for
// this beta rollout. No per-user feature-flag field exists on the User model, so this is a
// hardcoded single-email allowlist rather than a role check — deliberately NOT `requireRole('client')`,
// which would expose it to every client account.
const REALESTATE_CLIENT_EMAILS = ['condominio@convenio.com.pt'];
app.get('/api/realestate/client-listings', authenticateToken, async (req, res) => {
    if (!REALESTATE_CLIENT_EMAILS.includes(req.user.email)) {
        return res.status(403).json({ success: false, message: 'Acesso não autorizado' });
    }
    try {
        const qs = req._parsedUrl.search || '';
        const upstream = await fetch(`http://127.0.0.1:5050/api/listings${qs}`, {
            headers: { 'x-internal-secret': process.env.REALESTATE_BOT_SECRET || '' }
        });
        const body = await upstream.json();
        res.status(upstream.status).json(body);
    } catch (error) {
        console.error('❌ realestate/client-listings proxy error:', error);
        res.status(502).json({ success: false, message: 'Serviço de imóveis indisponível' });
    }
});

app.post('/api/admin/backup/restore', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const { fileName, confirmText } = req.body || {};
        if (confirmText !== 'RESTORE') {
            return res.status(400).json({
                success: false,
                message: 'Confirmação obrigatória. Envie confirmText="RESTORE".'
            });
        }

        const safeName = _sanitizeBackupFileName(fileName);
        if (!safeName) {
            return res.status(400).json({ success: false, message: 'Nome do ficheiro inválido' });
        }

        const backupPath = path.join(BACKUP_STORAGE_DIR, safeName);
        await fs.access(backupPath);

        // Safety first: create automatic pre-restore backup.
        const safetyPayload = await _buildBackupPayload({ reqUser: req.user, reason: `pre-restore:${safeName}` });
        const safetyFile = await _writeBackupFile(safetyPayload, 'pre-restore-auto');

        const zipped = await fs.readFile(backupPath);
        const raw = zlib.gunzipSync(zipped).toString('utf8');
        const parsed = EJSON.parse(raw);
        const data = parsed?.data;

        if (!data || typeof data !== 'object') {
            return res.status(400).json({ success: false, message: 'Formato de backup inválido' });
        }

        const restored = {};
        for (const collectionName of Object.keys(data)) {
            if (!BACKUP_COLLECTIONS.includes(collectionName)) continue;
            const docs = Array.isArray(data[collectionName]) ? data[collectionName] : [];

            const coll = db.collection(collectionName);
            await coll.deleteMany({});
            if (docs.length > 0) {
                await coll.insertMany(docs, { ordered: false });
            }
            restored[collectionName] = docs.length;
        }

        console.log(`✅ Restore concluído a partir de ${safeName}`);
        res.json({
            success: true,
            message: 'Restore concluído com sucesso',
            restored,
            safetyBackup: safetyFile.fileName
        });
    } catch (error) {
        if (error && error.code === 'ENOENT') {
            return res.status(404).json({ success: false, message: 'Backup não encontrado' });
        }
        console.error('❌ backup/restore error:', error);
        res.status(500).json({ success: false, message: 'Erro ao restaurar backup' });
    }
});

// ═══════════════════════════════════════════════════════════
// 🌍 GEOCODING PROXY — сервер звертається до Nominatim
//    (уникає CORS та проблем з User-Agent у браузері)
// ═══════════════════════════════════════════════════════════
app.get('/api/geocode', geocodeLimiter, async (req, res) => {
    const q = (req.query.q || '').trim();
    if (!q) return res.status(400).json({ success: false, message: 'Parâmetro q é obrigatório' });

    // Serve from cache if available
    const cached = geocodeCacheGet('api:' + q);
    if (cached) return res.json(cached);

    const mapNominatim = (rows) => (rows || []).map(r => ({
        lat: parseFloat(r.lat),
        lng: parseFloat(r.lon),
        display: r.display_name,
        city: r.address?.city || r.address?.town || r.address?.village || r.address?.municipality || r.address?.suburb || r.address?.quarter || '',
        postcode: r.address?.postcode || '',
        type: r.type || r.class || ''
    }));

    const pickBestByPostcode = (rows, fullPostcode, prefix4) => {
        if (!rows || rows.length === 0) return null;
        if (!fullPostcode && !prefix4) return rows[0];
        const normalize = (v) => String(v || '').replace(/\s+/g, '').toLowerCase();
        const fullN = normalize(fullPostcode);
        const prefN = normalize(prefix4);

        let best = null;
        let score = -1;
        rows.forEach(r => {
            const pc = normalize(r.address?.postcode || '');
            let s = 0;
            if (fullN && pc === fullN) s = 3;
            else if (fullN && pc.startsWith(fullN)) s = 2;
            else if (prefN && pc.startsWith(prefN)) s = 1;
            if (s > score) {
                score = s;
                best = r;
            }
        });
        return best || rows[0];
    };

    const extractPostal = (str) => {
        const m = (str || '').match(/\b(\d{4})-?(\d{3})\b/);
        return m ? `${m[1]}-${m[2]}` : '';
    };

    const postalFull = extractPostal(q);
    const postalPrefix = postalFull ? postalFull.slice(0, 4) : '';

    const _cacheAndReturn = (payload) => { geocodeCacheSet('api:' + q, payload); return res.json(payload); };

    // 1. Try Nominatim first, through the SAME structured/anchor-validated path
    // used by the bulk re-geocode job (geocodeWithNominatim) — this is what
    // actually resolves house-number precision via structured street+postalcode
    // search; a raw free-text `q=` search (the old approach here) frequently
    // doesn't. Building a loose address object (street/zipCode) instead of a
    // plain string is what triggers that structured path.
    const _qStreet = q.replace(/,?\s*Portugal\s*$/i, '').replace(postalFull, '').replace(/,\s*,/g, ',').replace(/,\s*$/, '').trim();
    const nomResult = await geocodeWithNominatim({ street: _qStreet, zipCode: postalFull, country: 'Portugal' });
    if (nomResult && !nomResult.lowConfidence) {
        return _cacheAndReturn({
            success: true,
            lat: nomResult.lat,
            lng: nomResult.lng,
            display: nomResult.display,
            city: nomResult.city,
            postcode: postalFull || '',
            source: 'nominatim',
            results: nomResult.results || []
        });
    }

    // 2. Nominatim had nothing, or only a low-confidence (postcode/city-level)
    // match — try Google, but only trust it if it isn't itself APPROXIMATE.
    const goog = await geocodeWithGoogle(q);
    if (goog && !goog.lowConfidence) {
        return _cacheAndReturn({
            success: true,
            lat: goog.lat,
            lng: goog.lng,
            display: goog.display,
            city: goog.city,
            postcode: goog.postcode || '',
            source: 'google',
            results: goog.results || []
        });
    }

    // Both sources only gave low-confidence area-level matches (or none) —
    // prefer Nominatim's if it exists (it went through anchor validation),
    // otherwise fall through to Google's, before trying the coarser
    // postal/municipality-centroid fallbacks below.
    if (nomResult) {
        return _cacheAndReturn({
            success: true, lat: nomResult.lat, lng: nomResult.lng, display: nomResult.display,
            city: nomResult.city, postcode: postalFull || '', source: 'nominatim', results: nomResult.results || []
        });
    }
    if (goog) {
        return _cacheAndReturn({
            success: true, lat: goog.lat, lng: goog.lng, display: goog.display,
            city: goog.city, postcode: goog.postcode || '', source: 'google', results: goog.results || []
        });
    }

    try {
        // 3. Nominatim structured fallback by postal code (when available)
        if (postalFull || postalPrefix) {
            const byPostcode = postalFull || postalPrefix;
            const urlPostal = `https://nominatim.openstreetmap.org/search?postalcode=${encodeURIComponent(byPostcode)}&country=Portugal&format=json&limit=5&addressdetails=1`;
            const r2 = await fetch(urlPostal, {
                headers: {
                    'User-Agent': 'FestLift-LiftManagement/2.0 (info@festlift.pt)',
                    'Accept-Language': 'pt,en'
                }
            });
            if (r2.ok) {
                const d2 = await r2.json();
                if (d2 && d2.length > 0) {
                    const best = pickBestByPostcode(d2, postalFull, postalPrefix);
                    const results = mapNominatim(d2);
                    return _cacheAndReturn({
                        success: true,
                        lat: parseFloat(best.lat),
                        lng: parseFloat(best.lon),
                        display: best.display_name,
                        city: best.address?.city || best.address?.town || best.address?.village || best.address?.municipality || best.address?.suburb || best.address?.quarter || '',
                        postcode: best.address?.postcode || byPostcode,
                        source: 'nominatim-postal',
                        results
                    });
                }
            }
        }

        // 4. Municipality centroid fallback by postcode prefix or city name in query
        if (postalPrefix || q) {
            try {
                const municipalitiesData = await loadMunicipalitiesWithOverrides();
                const allMunicipalities = municipalitiesData.municipalities || [];

                let municipality = null;
                if (postalPrefix) {
                    // O(1) via prefix index
                    municipality = getMunicipalityByPostalPrefix(postalPrefix);
                }

                if (!municipality) {
                    const qNormalized = q.toLowerCase();
                    municipality = allMunicipalities.find(m => {
                        const n = (m.name || '').toLowerCase();
                        return n && (qNormalized.includes(n) || n.includes(qNormalized));
                    });
                }

                if (municipality && municipality.latitude && municipality.longitude) {
                    const reason = postalPrefix ? `código postal ${postalPrefix}` : `nome do município`;
                    const display = `Centro de ${municipality.name} (estimativa por ${reason})`;
                    return _cacheAndReturn({
                        success: true,
                        lat: parseFloat(municipality.latitude),
                        lng: parseFloat(municipality.longitude),
                        display,
                        city: municipality.name,
                        postcode: postalFull || postalPrefix,
                        source: 'municipality-fallback',
                        results: [{
                            lat: parseFloat(municipality.latitude),
                            lng: parseFloat(municipality.longitude),
                            display,
                            city: municipality.name,
                            postcode: postalFull || postalPrefix,
                            type: 'municipality-center'
                        }]
                    });
                }
            } catch (e) {
                console.warn('⚠️ Municipality geocode fallback failed:', e.message);
            }
        }

        return res.json({ success: false, message: 'Endereço não encontrado' });
    } catch (err) {
        console.error('❌ /api/geocode error:', err.message);
        return res.status(502).json({ success: false, message: 'Erro de geocodificação: ' + err.message });
    }
});

// ── Reverse geocoding: [lat, lng] → address (Google → Nominatim fallback) ──
app.get('/api/geocode/reverse', geocodeLimiter, async (req, res) => {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    if (isNaN(lat) || isNaN(lng)) {
        return res.status(400).json({ success: false, message: 'Parâmetros lat e lng são obrigatórios' });
    }

    // 1. Try Google Maps reverse geocoding
    const goog = await reverseGeocodeGoogle(lat, lng);
    if (goog) {
        return res.json({ success: true, source: 'google', ...goog });
    }

    // 2. Fallback: Nominatim reverse
    try {
        const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&addressdetails=1`;
        const response = await fetch(url, {
            headers: { 'User-Agent': 'FestLift-LiftManagement/2.0 (info@festlift.pt)', 'Accept-Language': 'pt,en' }
        });
        if (!response.ok) throw new Error(`Nominatim reverse HTTP ${response.status}`);
        const data = await response.json();
        const a = data.address || {};
        return res.json({
            success: true,
            source: 'nominatim',
            formatted: data.display_name,
            street: [(a.road || a.pedestrian || ''), (a.house_number || '')].filter(Boolean).join(' '),
            city: a.city || a.town || a.village || a.municipality || '',
            postcode: a.postcode || '',
            district: a.state || a.county || '',
            country: a.country || ''
        });
    } catch (err) {
        console.error('❌ /api/geocode/reverse error:', err.message);
        return res.status(502).json({ success: false, message: 'Erro de geocodificação reversa: ' + err.message });
    }
});

// ═══════════════════════════════════════════════════════════
// 🔐 AUTH ENDPOINTS - ВИДАЛЕНО, використовуємо backend/routes/authRoutes.js
// ═══════════════════════════════════════════════════════════
// ПРИМІТКА: Всі auth endpoints (login, register, profile, logout, refresh)
// тепер обробляються через backend/routes/authRoutes.js
// Старі inline endpoints видалені для уникнення конфліктів

// ═══════════════════════════════════════════════════════════
// 🔔 NOTIFICATIONS
// ═══════════════════════════════════════════════════════════

// GET all notifications
app.get('/api/notifications', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const query = { userId: req.user.id };
        if (req.query.unread === 'true') {
            // Documentos sem campo 'read' (criados antes desta coluna existir,
            // ou por fluxos que ainda não a definem) contam como não lidos.
            query.read = { $ne: true };
        }

        const notifications = await db.collection('notifications')
            .find(query)
            .sort({ createdAt: -1 })
            .limit(50)
            .toArray();
        
        res.json({ success: true, notifications: notifications || [] });
    } catch (error) {
        console.error('❌ Erro ao obter notificações:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// Delete notification
app.delete('/api/notifications/:id', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { ObjectId } = require('mongodb');
        const userId = req.user.id || req.user.userId;
        const isAdmin = req.user.role === 'admin';
        // Non-admins can only delete their own notifications
        const query = isAdmin
            ? { _id: new ObjectId(req.params.id) }
            : { _id: new ObjectId(req.params.id), userId: String(userId) };
        const result = await db.collection('notifications').deleteOne(query);
        if (result.deletedCount === 0) {
            return res.status(404).json({ success: false, message: 'Notificação não encontrada ou sem permissão' });
        }
        res.json({ success: true, message: 'Notificação eliminada' });
    } catch (error) {
        console.error('❌ Помилка видалення сповіщення:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// Mark notification as read
app.patch('/api/notifications/:id/read', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { ObjectId } = require('mongodb');
        const userId = req.user.id || req.user.userId;
        const isAdmin = req.user.role === 'admin';
        const query = isAdmin
            ? { _id: new ObjectId(req.params.id) }
            : { _id: new ObjectId(req.params.id), userId: String(userId) };
        const result = await db.collection('notifications').updateOne(
            query,
            { $set: { read: true, readAt: new Date() } }
        );
        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Notificação não encontrada ou sem permissão' });
        }
        res.json({ success: true, message: 'Notificação marcada como lida' });
    } catch (error) {
        console.error('❌ Помилка оновлення сповіщення:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// Mark all notifications as read
app.patch('/api/notifications/read-all', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        await db.collection('notifications').updateMany(
            { userId: req.user.id, read: { $ne: true } },
            { $set: { read: true, readAt: new Date() } }
        );

        res.json({ success: true, message: 'Todas as notificações marcadas como lidas' });
    } catch (error) {
        console.error('❌ Erro ao marcar todas notificações como lidas:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// Broadcast notification to all technicians (dispatcher/admin only)
app.post('/api/notifications/broadcast', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { role } = req.user;
        if (!['admin', 'dispatcher'].includes(role)) {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const { message, title = 'Notificação do Dispatcher', type = 'info' } = req.body;
        if (!message || !message.trim()) {
            return res.status(400).json({ success: false, message: 'Mensagem obrigatória' });
        }
        const technicians = await db.collection('users')
            .find({ role: { $in: ['technician', 'tech'] } }, { projection: { _id: 1 } })
            .toArray();
        if (technicians.length === 0) {
            return res.json({ success: true, sent: 0, message: 'Nenhum técnico encontrado' });
        }
        const now = new Date();
        const docs = technicians.map(t => ({
            userId: t._id.toString(),
            title,
            message: message.trim(),
            type,
            read: false,
            createdAt: now,
            fromRole: role,
            fromId: req.user.id
        }));
        const result = await db.collection('notifications').insertMany(docs);
        res.json({ success: true, sent: result.insertedCount, message: `Notificação enviada a ${result.insertedCount} técnico(s)` });
    } catch (error) {
        console.error('❌ Erro broadcast:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// ═══════════════════════════════════════════════════════════
// 📊 QR CODE HISTORY
// ═══════════════════════════════════════════════════════════

const _publicQrAlertUsage = new Map(); // ip -> { count, resetAt }
const _PUBLIC_QR_ALERT_LIMIT = 5;

// Periodic cleanup: remove expired entries every 30 minutes to prevent unbounded growth
setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of _publicQrAlertUsage) {
        if (entry.resetAt < now) _publicQrAlertUsage.delete(ip);
    }
}, 30 * 60 * 1000);

function _getPublicQrAlertUsage(ip) {
    const entry = _publicQrAlertUsage.get(ip);
    const now = Date.now();
    if (!entry || entry.resetAt < now) {
        return { count: 0, resetAt: now + 60 * 60 * 1000 }; // 1 hora
    }
    return entry;
}

function _formatLiftAddress(lift) {
    if (!lift) return 'Endereço não disponível';
    const a = lift.address;
    if (typeof a === 'object' && a) {
        return [a.street, a.city, a.zipCode].filter(Boolean).join(', ') || 'Endereço não disponível';
    }
    if (typeof a === 'string' && a.trim()) return a.trim();
    return lift.location || 'Endereço não disponível';
}

// GET /api/qr/public/lift/:liftId - dados mínimos para visitantes (sem autenticação)
app.get('/api/qr/public/lift/:liftId', async (req, res) => {
    try {
        if (!db) await connectMongo();
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const { ObjectId } = require('mongodb');
        const { liftId } = req.params;
        if (!ObjectId.isValid(liftId)) {
            return res.status(400).json({ success: false, message: 'ID de elevador inválido' });
        }

        const lift = await db.collection('lifts').findOne(
            { _id: new ObjectId(liftId) },
            { projection: { municipalNumber: 1, address: 1, location: 1, status: 1 } }
        );

        if (!lift) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        const safeLift = {
            id: lift._id.toString(),
            municipalNumber: lift.municipalNumber || 'Sem número',
            address: _formatLiftAddress(lift),
            status: lift.status || 'unknown'
        };

        return res.json({
            success: true,
            data: {
                lift: safeLift,
                emergencyContacts: {
                    phone: process.env.PUBLIC_SUPPORT_PHONE || '+351 214 190 863',
                    email: process.env.PUBLIC_SUPPORT_EMAIL || 'info@festlift.pt',
                    whatsapp: process.env.PUBLIC_SUPPORT_WHATSAPP || process.env.PUBLIC_SUPPORT_PHONE || '+351 214 190 863'
                }
            }
        });
    } catch (error) {
        console.error('❌ Erro no QR público (dados elevador):', error.message);
        return res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// POST /api/qr/public/alert - abertura de alerta por visitante (sem autenticação)
app.post('/api/qr/public/alert', async (req, res) => {
    try {
        if (!db) await connectMongo();
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const ip = req.ip || req.socket.remoteAddress || 'unknown';

        // Honeypot field anti-bot: responder sucesso silencioso sem criar alerta
        if (req.body && typeof req.body.website === 'string' && req.body.website.trim()) {
            return res.json({ success: true, message: 'Pedido recebido. Obrigado.' });
        }

        const usage = _getPublicQrAlertUsage(ip);
        if (usage.count >= _PUBLIC_QR_ALERT_LIMIT) {
            return res.status(429).json({
                success: false,
                message: 'Limite temporário de alertas atingido. Tente novamente dentro de alguns minutos.'
            });
        }

        const { ObjectId } = require('mongodb');
        const {
            liftId,
            issueType,
            issueDetails,
            name,
            phone,
            email,
            isTrapped
        } = req.body || {};

        if (!liftId || !ObjectId.isValid(liftId)) {
            return res.status(400).json({ success: false, message: 'Elevador inválido' });
        }

        const normalizedIssueType = String(issueType || '').trim().toLowerCase();
        const allowedIssueTypes = new Set(['stuck', 'malfunction', 'other']);
        if (!allowedIssueTypes.has(normalizedIssueType)) {
            return res.status(400).json({ success: false, message: 'Tipo de situação inválido' });
        }

        const trimmedPhone = String(phone || '').trim();
        const trimmedEmail = String(email || '').trim().toLowerCase();
        const trimmedName = String(name || '').trim();
        const trimmedDetails = String(issueDetails || '').trim();

        if (trimmedPhone.length < 6) {
            return res.status(400).json({ success: false, message: 'Telefone inválido' });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(trimmedEmail)) {
            return res.status(400).json({ success: false, message: 'Email inválido' });
        }

        if (trimmedDetails.length < 5) {
            return res.status(400).json({ success: false, message: 'Descreva brevemente a situação' });
        }

        const lift = await db.collection('lifts').findOne(
            { _id: new ObjectId(liftId) },
            { projection: { _id: 1, municipalNumber: 1, address: 1, location: 1, client: 1 } }
        );

        if (!lift) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        const nowIso = new Date().toISOString();
        const requestNumber = await getNextRequestNumber();

        const issueLabelMap = {
            stuck: 'Pessoa presa na cabina',
            malfunction: 'Elevador avariado',
            other: 'Outro problema'
        };
        const issueLabel = issueLabelMap[normalizedIssueType] || 'Outro problema';

        const newRequest = {
            requestNumber,
            title: `Alerta QR público — ${issueLabel}`,
            description:
                `Origem: QR público (visitante)\n` +
                `Situação: ${issueLabel}\n` +
                `Pessoa presa: ${isTrapped ? 'Sim' : 'Não'}\n` +
                `Contacto: ${trimmedName || 'N/D'} | ${trimmedPhone} | ${trimmedEmail}\n` +
                `Detalhes: ${trimmedDetails}`,
            type: isTrapped ? 'emergency' : 'maintenance',
            priority: isTrapped ? 'high' : 'medium',
            status: 'pending',
            source: 'public_qr',
            publicAlert: true,
            liftId: lift._id.toString(),
            liftMunicipalNumber: lift.municipalNumber || '',
            liftAddress: _formatLiftAddress(lift),
            liftClient: lift.client || 'Cliente desconhecido',
            reporter: {
                name: trimmedName || null,
                phone: trimmedPhone,
                email: trimmedEmail,
                ip
            },
            createdAt: nowIso,
            createdBy: 'public-qr',
            updatedAt: nowIso
        };

        const insertResult = await db.collection('requests').insertOne(newRequest);

        usage.count += 1;
        _publicQrAlertUsage.set(ip, usage);

        // O pedido já está criado — falhas ao notificar não devem devolver erro ao visitante.
        try {
            // GET /api/notifications filtra por userId, por isso é preciso uma notificação por utilizador do staff
            const staffUsers = await db.collection('users')
                .find({ role: { $in: ['admin', 'dispatcher'] } }, { projection: { _id: 1 } })
                .toArray();
            const alertCreatedAt = new Date();
            if (staffUsers.length > 0) {
                await db.collection('notifications').insertMany(staffUsers.map(u => ({
                    userId: u._id.toString(),
                    type: 'public_qr_alert',
                    title: isTrapped ? '🚨 Pessoa presa no elevador' : 'Novo alerta QR público',
                    message: `${issueLabel} — Elevador ${lift.municipalNumber || lift._id.toString()}`,
                    requestId: insertResult.insertedId.toString(),
                    liftId: lift._id.toString(),
                    priority: isTrapped ? 'high' : 'medium',
                    read: false,
                    createdAt: alertCreatedAt
                })));
            }

            if (global.io) {
                const alertPayload = {
                    requestId: insertResult.insertedId.toString(),
                    liftId: lift._id.toString(),
                    issueType: normalizedIssueType,
                    isTrapped: !!isTrapped
                };
                // As salas reais são role_admin / role_dispatcher (ver 'authenticate' no Socket.IO).
                // new_request faz o dashboard do dispatcher recarregar a lista de pedidos.
                global.io.to('role_admin').to('role_dispatcher').emit('public:qr-alert', alertPayload);
                global.io.to('role_admin').to('role_dispatcher').emit('new_request', { ...alertPayload, source: 'public_qr' });
            }
        } catch (notifyErr) {
            console.error('⚠️ Alerta QR público criado, mas a notificação falhou:', notifyErr.message);
        }

        // Email independente do bloco acima (uma falha in-app não pode impedir o email à equipa)
        const alertForEmail = { ...newRequest, _id: insertResult.insertedId };
        emailService.sendPublicQrAlertInternalNotification(alertForEmail, { isTrapped: !!isTrapped, issueLabel })
            .catch(err => console.error('⚠️ Email alerta QR (equipa):', err.message));
        emailService.sendPublicQrReporterReceived(alertForEmail)
            .catch(err => console.error('⚠️ Email alerta QR (visitante):', err.message));

        // Cliente (responsável pelo elevador) é avisado de imediato, com todos os detalhes
        (async () => {
            try {
                const clientUser = await resolveRequestClientUser(alertForEmail);
                if (!clientUser) {
                    console.warn(`⚠️ Alerta QR ${requestNumber}: cliente do elevador não encontrado — sem aviso ao cliente`);
                    return;
                }
                emailService.sendPublicQrAlertClientNotification(alertForEmail, clientUser, { isTrapped: !!isTrapped, issueLabel })
                    .catch(err => console.error('⚠️ Email alerta QR (cliente):', err.message));
                const nowC = new Date();
                await db.collection('notifications').insertOne({
                    userId: String(clientUser._id),
                    type: 'public_qr_alert',
                    title: isTrapped ? '🚨 Pessoa presa no elevador' : 'Ocorrência reportada no elevador',
                    message: `${issueLabel} — ${lift.municipalNumber || ''} ${_formatLiftAddress(lift)}. Reportado por ${trimmedName || 'visitante'} (${trimmedPhone}).`,
                    requestId: insertResult.insertedId.toString(),
                    liftId: lift._id.toString(),
                    priority: isTrapped ? 'high' : 'medium',
                    status: 'unread',
                    read: false,
                    createdAt: nowC,
                    timestamp: nowC
                });
                if (global.io) {
                    global.io.to(`user_${clientUser._id}`).emit('new_request', {
                        requestId: insertResult.insertedId.toString(), source: 'public_qr', isTrapped: !!isTrapped
                    });
                }
            } catch (err) {
                console.error('⚠️ Aviso ao cliente (alerta QR):', err.message);
            }
        })();

        return res.json({
            success: true,
            message: 'Alerta enviado com sucesso. A nossa equipa irá contactar o mais rapidamente possível.',
            data: {
                requestId: insertResult.insertedId.toString(),
                requestNumber
            }
        });
    } catch (error) {
        console.error('❌ Erro no alerta QR público:', error.message);
        return res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET all QR codes with filtering and pagination
app.get('/api/qr/codes', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const { page = 1, limit = 20, status } = req.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);

        // QR коди генеруємо з ліфтів — кожен ліфт має рівно один QR код
        const liftFilter = {};
        if (status === 'inactive') liftFilter.status = { $ne: 'operational' };
        else if (status === 'active') liftFilter.status = 'operational';

        // Client sees only their own lifts
        if (req.user.role === 'client') {
            const { ObjectId: OID } = require('mongodb');
            const uid = (req.user.userId || req.user.id || '').toString();
            let oid = null;
            try { oid = new OID(uid); } catch (_) {}
            const clientEmail = (req.user.email || '').toLowerCase();
            const orConds = oid
                ? [{ client: uid }, { client: oid }, { clientEmail }]
                : [{ client: uid }, { clientEmail }];
            liftFilter.$or = orConds;
        }

        const total = await db.collection('lifts').countDocuments(liftFilter);
        const lifts = await db.collection('lifts')
            .find(liftFilter)
            .skip(skip)
            .limit(parseInt(limit))
            .toArray();

        // Будуємо унікальний код ліфта — єдиний формат для всіх панелей
        const qrCodes = lifts.map(lift => {
            const munNum = lift.municipalNumber || '';
            const storedQR = lift.qrCode || null;
            const code = typeof storedQR === 'object' && storedQR?.code
                ? storedQR.code
                : (typeof storedQR === 'string' && storedQR
                    ? storedQR
                    : (munNum
                        ? `LIFT-${munNum.toUpperCase().replace(/\s+/g, '-')}`
                        : `LIFT-${lift._id.toString().slice(-6).toUpperCase()}`));
            const addr = lift.address;
            const addrStr = typeof addr === 'object' && addr
                ? [addr.street, addr.city].filter(Boolean).join(', ')
                : (typeof addr === 'string' ? addr : '');
            return {
                id: lift._id.toString(),
                liftId: lift._id.toString(),
                code,
                address: addrStr,
                municipalNumber: munNum,
                liftType: lift.type || 'passenger',
                status: lift.status === 'operational' ? 'active' : 'inactive',
                created: lift.createdAt || lift._id.getTimestamp?.() || null,
                name: lift.name || addrStr
            };
        });

        res.json({
            success: true,
            data: qrCodes,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total,
                pages: Math.ceil(total / parseInt(limit))
            }
        });
    } catch (error) {
        console.error('❌ Помилка отримання QR кодів:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET QR code by ID
app.get('/api/qr/codes/:id', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const { ObjectId } = require('mongodb');
        const qrCode = await db.collection('qr_scans').findOne({ _id: new ObjectId(req.params.id) });
        
        if (!qrCode) {
            return res.status(404).json({ success: false, message: 'QR code não encontrado' });
        }
        
        res.json({ success: true, data: qrCode });
    } catch (error) {
        console.error('❌ Помилка отримання QR коду:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// POST create new QR code
app.post('/api/qr/codes', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const qrCodeData = {
            ...req.body,
            createdBy: req.user.id,
            createdAt: new Date(),
            updatedAt: new Date()
        };
        
        const result = await db.collection('qr_scans').insertOne(qrCodeData);
        qrCodeData._id = result.insertedId;
        
        res.json({ success: true, message: 'QR code criado', data: qrCodeData });
    } catch (error) {
        console.error('❌ Помилка створення QR коду:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// PUT update QR code
app.put('/api/qr/codes/:id', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const { ObjectId } = require('mongodb');
        const updateData = {
            ...req.body,
            updatedAt: new Date()
        };
        
        const result = await db.collection('qr_scans').updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: updateData }
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'QR code não encontrado' });
        }
        
        res.json({ success: true, message: 'QR code atualizado' });
    } catch (error) {
        console.error('❌ Помилка оновлення QR коду:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// DELETE QR code
app.delete('/api/qr/codes/:id', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const { ObjectId } = require('mongodb');
        const result = await db.collection('qr_scans').deleteOne({ _id: new ObjectId(req.params.id) });
        
        if (result.deletedCount === 0) {
            return res.status(404).json({ success: false, message: 'QR code não encontrado' });
        }
        
        res.json({ success: true, message: 'QR code eliminado' });
    } catch (error) {
        console.error('❌ Помилка видалення QR коду:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET QR scan history
// DELETE all scan records
app.delete('/api/qr/history', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });

        const result = await db.collection('qr_scans').deleteMany({});

        res.json({
            success: true,
            message: 'Histórico de leituras limpo',
            deletedCount: result.deletedCount || 0
        });
    } catch (error) {
        console.error('❌ Erro ao limpar histórico de scans:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// DELETE single scan record
app.delete('/api/qr/history/:id', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        if (!isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'ID inválido' });
        }
        const { ObjectId } = require('mongodb');
        const result = await db.collection('qr_scans').deleteOne({ _id: new ObjectId(req.params.id) });
        if (result.deletedCount === 0) return res.status(404).json({ success: false, message: 'Leitura não encontrada' });
        res.json({ success: true, message: 'Leitura apagada' });
    } catch (error) {
        console.error('❌ Erro ao apagar scan:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

app.get('/api/qr/history', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            await connectMongo();
        }

        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const {
            qrCodeId,
            referenceType,
            referenceId,
            scannedBy,
            fromDate,
            toDate,
            page = 1,
            limit = 20
        } = req.query;

        const query = {};

        if (qrCodeId) {
            query.qrCodeId = qrCodeId;
        }

        if (referenceType) {
            query.referenceType = referenceType;
        }

        if (referenceId) {
            query.referenceId = referenceId;
        }

        // Técnicos só podem ver os seus próprios scans — ignora scannedBy pedido pelo cliente
        const isPrivileged = req.user.role === 'admin' || req.user.role === 'dispatcher';
        const effectiveScannedBy = isPrivileged ? scannedBy : (req.user.username || req.user.email);
        if (effectiveScannedBy) {
            query.$or = [
                { scannedBy: effectiveScannedBy },
                { username: effectiveScannedBy }
            ];
        }

        if (fromDate || toDate) {
            query.scannedAt = {};
            if (fromDate) {
                query.scannedAt.$gte = new Date(fromDate);
            }
            if (toDate) {
                query.scannedAt.$lte = new Date(toDate);
            }
        }

        const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
        const limitNumber = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 1000);
        const skip = (pageNumber - 1) * limitNumber;

        const [history, total] = await Promise.all([
            db.collection('qr_scans')
                .find(query)
                .sort({ scannedAt: -1 })
                .skip(skip)
                .limit(limitNumber)
                .toArray(),
            db.collection('qr_scans').countDocuments(query)
        ]);

        // Enrich each scan with lift address + municipal number
        const { ObjectId } = require('mongodb');
        const liftIds = [...new Set(
            history
                .map(s => s.liftId || s.referenceId)
                .filter(id => id && /^[0-9a-f]{24}$/i.test(String(id)))
        )].map(id => new ObjectId(id));
        let liftMap = {};
        if (liftIds.length) {
            const lifts = await db.collection('lifts')
                .find({ _id: { $in: liftIds } }, { projection: { municipalNumber: 1, 'address.street': 1 } })
                .toArray();
            for (const l of lifts) liftMap[l._id.toString()] = l;
        }
        for (const s of history) {
            const lid = String(s.liftId || s.referenceId || '');
            if (liftMap[lid]) {
                s._lift = {
                    municipalNumber: liftMap[lid].municipalNumber,
                    street: liftMap[lid].address?.street,
                };
            }
        }

        res.json({
            success: true,
            data: history || [],
            pagination: {
                page: pageNumber,
                limit: limitNumber,
                total,
                pages: Math.ceil(total / limitNumber)
            }
        });
    } catch (error) {
        console.error('❌ Помилка отримання histórico QR:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

app.get('/api/qr/scans', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            await connectMongo();
        }

        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const {
            qrCodeId,
            referenceType,
            referenceId,
            scannedBy,
            fromDate,
            toDate,
            page = 1,
            limit = 20
        } = req.query;

        const query = {};

        if (qrCodeId) {
            query.qrCodeId = qrCodeId;
        }

        if (referenceType) {
            query.referenceType = referenceType;
        }

        if (referenceId) {
            query.referenceId = referenceId;
        }

        // Técnicos só podem ver os seus próprios scans — ignora scannedBy pedido pelo cliente
        const isPrivileged = req.user.role === 'admin' || req.user.role === 'dispatcher';
        const effectiveScannedBy = isPrivileged ? scannedBy : (req.user.username || req.user.email);
        if (effectiveScannedBy) {
            query.$or = [
                { scannedBy: effectiveScannedBy },
                { username: effectiveScannedBy }
            ];
        }

        if (fromDate || toDate) {
            query.scannedAt = {};
            if (fromDate) {
                query.scannedAt.$gte = new Date(fromDate);
            }
            if (toDate) {
                query.scannedAt.$lte = new Date(toDate);
            }
        }

        const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
        const limitNumber = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 1000);
        const skip = (pageNumber - 1) * limitNumber;

        const [history, total] = await Promise.all([
            db.collection('qr_scans')
                .find(query)
                .sort({ scannedAt: -1 })
                .skip(skip)
                .limit(limitNumber)
                .toArray(),
            db.collection('qr_scans').countDocuments(query)
        ]);

        res.json({
            success: true,
            data: history || [],
            pagination: {
                page: pageNumber,
                limit: limitNumber,
                total,
                pages: Math.ceil(total / limitNumber)
            }
        });
    } catch (error) {
        console.error('❌ Помилка отримання QR scans:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// POST QR scan
app.post('/api/qr/scan', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            await connectMongo();
        }

        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const { ObjectId } = require('mongodb');
        let { qrCode, liftId, action } = req.body;

        if (!qrCode && req.body.qrData) {
            qrCode = req.body.qrData;
        }

        // Se qrCode for uma URL, extrair liftId automaticamente
        if (!liftId && qrCode) {
            try {
                const url = new URL(qrCode);
                liftId = url.searchParams.get('liftId') || url.searchParams.get('id') || liftId;
            } catch(e) { /* não é URL */ }
        }

        // 🔒 Só admin/dispatcher podem indicar scannedBy de outra pessoa; os restantes ficam presos à própria identidade
        const actorName = (['admin', 'dispatcher'].includes(req.user.role) && req.body.scannedBy)
            ? req.body.scannedBy
            : (req.user.username || req.user.email || req.user.id);

        const ua = req.headers['user-agent'] || '';
        const isMobile = /android|iphone|ipad|mobile/i.test(ua);
        const deviceLabel = isMobile
            ? (/iphone|ipad/i.test(ua) ? 'iOS' : 'Android')
            : (/windows/i.test(ua) ? 'Windows' : /mac/i.test(ua) ? 'Mac' : /linux/i.test(ua) ? 'Linux' : 'Desktop');

        const scan = {
            qrCode,
            liftId,
            action: action || 'scan',
            userId: req.user.id,
            username: req.user.username || actorName,
            scannedBy: actorName,
            scannedAt: new Date(),
            status: 'success',
            device: deviceLabel,
            userAgent: ua,
            latitude: req.body.latitude || null,
            longitude: req.body.longitude || null,
            location: req.body.location || null
        };

        // Buscar dados do elevador para retornar ao cliente
        let liftData = null;
        if (liftId) {
            try {
                liftData = await db.collection('lifts').findOne({ _id: new ObjectId(liftId) });
            } catch(e) {
                // liftId pode não ser um ObjectId válido
                liftData = await db.collection('lifts').findOne({ municipalNumber: liftId });
            }
        }

        if (!liftData && qrCode) {
            const normalizedCode = String(qrCode).trim();
            const normalizedMunicipal = normalizedCode.replace(/^LIFT-/i, '').replace(/-/g, '/');

            liftData = await db.collection('lifts').findOne({
                $or: [
                    { 'qrCode.code': normalizedCode },
                    { qrCode: normalizedCode },
                    { municipalNumber: normalizedMunicipal },
                    { municipalNumber: normalizedCode }
                ]
            });
        }

        if (liftData) {
            scan.liftId = liftData._id.toString();
            scan.referenceType = 'lift';
            scan.referenceId = liftData._id.toString();
        }

        await db.collection('qr_scans').insertOne(scan);

        if (liftData) {
            res.json({
                success: true,
                valid: true,
                message: 'QR code digitalizado',
                data: {
                    type: 'lift',
                    liftId: liftData._id.toString(),
                    lift: liftData
                },
                scan
            });
        } else {
            res.json({ success: true, valid: false, message: 'QR code registado mas elevador não encontrado na base de dados', data: scan });
        }
    } catch (error) {
        console.error('❌ Помилка запису QR скану:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// ═══════════════════════════════════════════════════════════════
// 📡 REAL-TIME MONITOR — логи з браузера (помилки, навігація, дії)
// ═══════════════════════════════════════════════════════════════
const monitorLogs = []; // in-memory buffer: останні 500 записів
const MONITOR_MAX = 500;

// POST /api/monitor/log — клієнт → сервер (без auth, щоби ловити навіть помилки авторизації)
// Rate limited: max 30 logs/min per IP to prevent spam
const monitorLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: { ok: false },
    standardHeaders: false,
    legacyHeaders: false,
});
const ALLOWED_LOG_TYPES = new Set(['error', 'warn', 'info', 'nav', 'action', 'api', 'api-error']);
app.post('/api/monitor/log', monitorLimiter, async (req, res) => {
    try {
        const rawType = String(req.body.type || 'info');
        const type = ALLOWED_LOG_TYPES.has(rawType) ? rawType : 'info';
        const message = String(req.body.message || '').slice(0, 1000);
        const url = String(req.body.url || '').slice(0, 500);
        // Validate user field shape: only allow {id, role} — drop free-form data
        const rawUser = req.body.user;
        const user = rawUser && typeof rawUser === 'object'
            ? { id: String(rawUser.id || '').slice(0, 50), role: String(rawUser.role || '').slice(0, 20) }
            : null;

        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
        const entry = {
            ts: req.body.ts || new Date().toISOString(),
            receivedAt: new Date().toISOString(),
            type, message, url, user, ip,
            ua: String(req.headers['user-agent'] || '').slice(0, 200)
        };
        monitorLogs.unshift(entry);
        if (monitorLogs.length > MONITOR_MAX) monitorLogs.pop();

        // Only persist critical errors to MongoDB
        if (db && (type === 'error' || type === 'api-error')) {
            db.collection('monitor_logs').insertOne(entry).catch(() => {});
        }

        if (global.io) {
            global.io.to('admin').emit('monitor:log', entry);
        }

        res.json({ ok: true });
    } catch (e) {
        res.json({ ok: false });
    }
});

// GET /api/monitor/logs — адмін бачить всі логи
app.get('/api/monitor/logs', authenticateToken, (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ success: false });
    const limit = parseInt(req.query.limit) || 100;
    const type  = req.query.type;
    let logs = type ? monitorLogs.filter(l => l.type === type) : monitorLogs;
    res.json({ success: true, data: logs.slice(0, limit), total: logs.length });
});

// DELETE /api/monitor/logs — очистити буфер
app.delete('/api/monitor/logs', authenticateToken, (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ success: false });
    monitorLogs.length = 0;
    res.json({ success: true, message: 'Logs limpos' });
});

// GET QR statistics
app.get('/api/qr/stats', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, now.getDate());
        
        // Загальна кількість QR кодів
        const total = await db.collection('lifts').countDocuments({});

        // Статус QR кодів — з ліфтів
        const active   = await db.collection('lifts').countDocuments({ status: 'operational' });
        const inactive = total - active;
        const expired  = 0;

        // Скани за період (залишається реальна статистика)
        const scansToday = await db.collection('qr_scans').countDocuments({
            scannedAt: { $gte: today }
        });

        const scansLastMonth = await db.collection('qr_scans').countDocuments({
            scannedAt: { $gte: lastMonth }
        });

        const stats = {
            total,
            status: {
                active,
                inactive,
                expired
            },
            scans: {
                today: scansToday,
                lastMonth: scansLastMonth
            }
        };
        
        res.json({ success: true, stats });
    } catch (error) {
        console.error('❌ Erro ao obter estatísticas QR:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// ═══════════════════════════════════════════════════════════
// � KNOWLEDGE BASE
// ═══════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════
// 📖 BIBLIOTECA DE MANUAIS E ESQUEMAS (técnicos) — services/manuais.js
// Ficheiros em uploads/manuais/ (sessão obrigatória; clientes bloqueados no gate de /uploads)
// ═══════════════════════════════════════════════════════════
const manuaisLib = require('./services/manuais');
const MANUAIS_READ = ['admin', 'dispatcher', 'technician'];
const manualUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024 } });
let manuaisIndexed = false;
async function manuaisReady() {
    if (!manuaisIndexed && db) { await manuaisLib.ensureIndexes(db); manuaisIndexed = true; }
}
const manualClean = (b) => {
    const out = {};
    const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    if (b.title !== undefined) out.title = str(b.title, 200);
    if (b.brand !== undefined) out.brand = str(b.brand, 60) || 'Outro';
    if (b.model !== undefined) out.model = str(b.model, 80);
    if (b.docType !== undefined && manuaisLib.DOC_TYPES[b.docType]) out.docType = b.docType;
    if (b.component !== undefined && manuaisLib.COMPONENTS[b.component]) out.component = b.component;
    if (b.language !== undefined && ['pt', 'es', 'en', 'ru', 'other'].includes(b.language)) out.language = b.language;
    if (b.notes !== undefined) out.notes = str(b.notes, 1000);
    if (b.published !== undefined) out.published = !!b.published;
    if (b.tags !== undefined) out.tags = (Array.isArray(b.tags) ? b.tags : String(b.tags).split(',')).map(t => str(t, 40)).filter(Boolean).slice(0, 20);
    return out;
};

app.get('/api/manuais', authenticateToken, requireRole(...MANUAIS_READ), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        await manuaisReady();
        const q = req.query;
        const staff = ['admin', 'dispatcher'].includes(req.user.role);
        const r = await manuaisLib.search(db, {
            q: String(q.q || '').slice(0, 100), brand: q.brand, docType: q.docType, component: q.component,
            language: q.language, sort: q.sort || 'recent', includeUnpublished: staff && q.all === '1'
        });
        res.json({ success: true, ...r, docTypes: manuaisLib.DOC_TYPES, components: manuaisLib.COMPONENTS });
    } catch (error) {
        console.error('❌ manuais GET:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

app.post('/api/manuais/:id/view', authenticateToken, requireRole(...MANUAIS_READ), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        if (!db || !ObjectId.isValid(req.params.id)) return res.json({ success: false });
        await db.collection('manual_docs').updateOne({ _id: new ObjectId(req.params.id) }, { $inc: { views: 1 } });
        res.json({ success: true });
    } catch (e) { res.json({ success: false }); }
});

app.post('/api/manuais', authenticateToken, requireRole('admin', 'dispatcher'), manualUpload.single('file'), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        if (!req.file || req.file.buffer.slice(0, 5).toString() !== '%PDF-')
            return res.status(400).json({ success: false, message: 'Envie um ficheiro PDF válido' });
        await manuaisReady();
        const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
        const r = await manuaisLib.importPdf(db, req.file.buffer, name, { ...manualClean(req.body), reviewed: true }, req.user);
        if (r.status === 'duplicate')
            return res.status(409).json({ success: false, message: 'Este ficheiro já existe: ' + r.doc.title });
        res.status(201).json({ success: true, data: r.doc });
    } catch (error) {
        console.error('❌ manuais POST:', error);
        res.status(500).json({ success: false, message: 'Erro ao processar o PDF' });
    }
});

app.put('/api/manuais/:id', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        if (!db || !ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const set = { ...manualClean(req.body), reviewed: true, updatedAt: new Date() };
        const r = await db.collection('manual_docs').updateOne({ _id: new ObjectId(req.params.id) }, { $set: set });
        if (!r.matchedCount) return res.status(404).json({ success: false, message: 'Documento não encontrado' });
        res.json({ success: true });
    } catch (error) {
        console.error('❌ manuais PUT:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

app.delete('/api/manuais/:id', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        if (!db || !ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const _id = new ObjectId(req.params.id);
        const doc = await db.collection('manual_docs').findOne({ _id });
        if (!doc) return res.status(404).json({ success: false, message: 'Documento não encontrado' });
        await db.collection('manual_pages').deleteMany({ docId: _id });
        await db.collection('manual_docs').deleteOne({ _id });
        await fs.unlink(path.join(manuaisLib.DIR, path.basename(doc.filename))).catch(() => {});
        res.json({ success: true });
    } catch (error) {
        console.error('❌ manuais DELETE:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// ═══════════════════════════════════════════════════════════
// 📚 KNOWLEDGE BASE
// ═══════════════════════════════════════════════════════════

// GET /api/knowledge-base
app.get('/api/knowledge-base', async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { category, difficulty, search, featured } = req.query;
        const filter = { published: true };
        if (category && category !== 'all') filter.category = category;
        if (difficulty && difficulty !== 'all') filter.difficulty = difficulty;
        if (featured === 'true') filter.featured = true;
        if (search) {
            const escapedSearch = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const re = new RegExp(escapedSearch, 'i');
            filter.$or = [{ title: re }, { summary: re }, { tags: re }];
        }
        const articles = await db.collection('knowledge_base')
            .find(filter, { projection: { content: 0 } })
            .sort({ featured: -1, updatedAt: -1 })
            .limit(500)
            .toArray();
        res.json({ success: true, data: articles });
    } catch (error) {
        console.error('❌ knowledge-base GET:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET /api/knowledge-base/all (admin — inclui não publicados)
app.get('/api/knowledge-base/all', authenticateToken, async (req, res) => {
    try {
        if (!['admin', 'dispatcher'].includes(req.user.role))
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const articles = await db.collection('knowledge_base')
            .find({}, { projection: { content: 0 } })
            .sort({ updatedAt: -1 })
            .toArray();
        res.json({ success: true, data: articles });
    } catch (error) {
        console.error('❌ knowledge-base/all GET:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET /api/knowledge-base/:id
app.get('/api/knowledge-base/:id', async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { ObjectId } = require('mongodb');
        const isStaff = req.headers.authorization && (() => {
            try {
                const token = req.headers.authorization.replace('Bearer ', '');
                const decoded = jwt.verify(token, JWT_SECRET);
                return ['admin', 'dispatcher'].includes(decoded.role);
            } catch { return false; }
        })();
        // Staff (admin/dispatcher) vê todos os artigos; público só vê publicados
        const query = { _id: new ObjectId(req.params.id) };
        if (!isStaff) query.published = true;
        const article = await db.collection('knowledge_base').findOne(query);
        if (!article) return res.status(404).json({ success: false, message: 'Artigo não encontrado' });
        res.json({ success: true, data: article });
    } catch (error) {
        console.error('❌ knowledge-base/:id GET:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// POST /api/knowledge-base/:id/view — incrementa visualizações
app.post('/api/knowledge-base/:id/view', async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { ObjectId } = require('mongodb');
        await db.collection('knowledge_base').updateOne(
            { _id: new ObjectId(req.params.id) },
            { $inc: { views: 1 } }
        );
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false });
    }
});

// POST /api/knowledge-base — criar artigo (admin/dispatcher)
app.post('/api/knowledge-base', authenticateToken, async (req, res) => {
    try {
        if (!['admin', 'dispatcher'].includes(req.user.role))
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { title, category, difficulty, summary, content, tags, featured, published } = req.body;
        if (!title || !category || !content)
            return res.status(400).json({ success: false, message: 'Título, categoria e conteúdo são obrigatórios' });
        const article = {
            title: title.trim(),
            category,
            difficulty: difficulty || 'basico',
            summary: summary || '',
            content,
            tags: Array.isArray(tags) ? tags : (tags || '').split(',').map(t => t.trim()).filter(Boolean),
            featured: !!featured,
            published: published !== false,
            author: req.user.firstName ? `${req.user.firstName} ${req.user.lastName || ''}`.trim() : req.user.username || 'Admin',
            authorId: req.user.id,
            views: 0,
            createdAt: new Date(),
            updatedAt: new Date()
        };
        const result = await db.collection('knowledge_base').insertOne(article);
        res.status(201).json({ success: true, id: result.insertedId });
    } catch (error) {
        console.error('❌ knowledge-base POST:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// PUT /api/knowledge-base/:id — editar artigo (admin/dispatcher)
app.put('/api/knowledge-base/:id', authenticateToken, async (req, res) => {
    try {
        if (!['admin', 'dispatcher'].includes(req.user.role))
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { ObjectId } = require('mongodb');
        const { title, category, difficulty, summary, content, tags, featured, published } = req.body;
        const update = {
            ...(title && { title: title.trim() }),
            ...(category && { category }),
            ...(difficulty && { difficulty }),
            ...(summary !== undefined && { summary }),
            ...(content && { content }),
            ...(tags !== undefined && { tags: Array.isArray(tags) ? tags : (tags || '').split(',').map(t => t.trim()).filter(Boolean) }),
            ...(featured !== undefined && { featured: !!featured }),
            ...(published !== undefined && { published: !!published }),
            updatedAt: new Date()
        };
        const result = await db.collection('knowledge_base').updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: update }
        );
        if (result.matchedCount === 0) return res.status(404).json({ success: false, message: 'Artigo não encontrado' });
        res.json({ success: true });
    } catch (error) {
        console.error('❌ knowledge-base PUT:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// DELETE /api/knowledge-base/:id (admin only)
app.delete('/api/knowledge-base/:id', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin')
            return res.status(403).json({ success: false, message: 'Apenas administradores podem eliminar artigos' });
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        const { ObjectId } = require('mongodb');
        const result = await db.collection('knowledge_base').deleteOne({ _id: new ObjectId(req.params.id) });
        if (result.deletedCount === 0) return res.status(404).json({ success: false, message: 'Artigo não encontrado' });
        res.json({ success: true });
    } catch (error) {
        console.error('❌ knowledge-base DELETE:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// �📋 INSPECTIONS
// ═══════════════════════════════════════════════════════════

// ── Cliente: âmbito de relatórios visíveis (só os seus elevadores / email) ──
async function clientInspectionScope(user) {
    const { ObjectId } = require('mongodb');
    const uid = String(user.id || user._id || '');
    const email = String(user.email || '').toLowerCase();
    const lc = [];
    if (uid) {
        lc.push({ client: uid }, { clientId: uid }, { 'client._id': uid });
        if (ObjectId.isValid(uid)) { const o = new ObjectId(uid); lc.push({ client: o }, { clientId: o }, { 'client._id': o }); }
    }
    if (email) lc.push({ clientEmail: email }, { 'client.email': email });
    const ids = lc.length ? (await db.collection('lifts').find({ $or: lc }, { projection: { _id: 1 } }).toArray()).map(l => l._id.toString()) : [];
    const or = [];
    if (ids.length) or.push({ liftId: { $in: ids } });
    if (email) or.push({ clientEmail: new RegExp('^' + email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') });
    return { $and: [{ status: { $in: ['enviado', 'finalizado'] } }, { $or: or.length ? or : [{ _id: null }] }] };
}

// Actualiza lifts.lastMaintenance quando um relatório de manutenção é guardado
async function syncLiftLastMaintenance(liftId, data, visitType) {
    try {
        if (!liftId || !/^(maintenance|quarterly|semestral|annual|manutencao)/i.test(String(visitType || 'maintenance'))) return;
        const { ObjectId } = require('mongodb');
        if (!ObjectId.isValid(String(liftId))) return;
        const d = new Date(data || Date.now());
        if (isNaN(d)) return;
        const _id = new ObjectId(String(liftId));
        const lift = await db.collection('lifts').findOne({ _id }, { projection: { lastMaintenance: 1 } });
        if (!lift) return;
        if (lift.lastMaintenance && new Date(lift.lastMaintenance) >= d) return;
        await db.collection('lifts').updateOne({ _id }, { $set: { lastMaintenance: d, updatedAt: new Date() } });
    } catch (e) { console.warn('⚠️ syncLiftLastMaintenance:', e.message); }
}

// GET all inspections  (supports ?limit=N)
app.get('/api/inspections', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        const limit = Math.min(10000, Math.max(1, parseInt(req.query.limit) || 200));
        const page  = Math.max(1, parseInt(req.query.page) || 1);
        const skip  = (page - 1) * limit;
        const and = [];
        if (req.query.visitType) {
            const types = req.query.visitType.split(',').map(t => t.trim()).filter(Boolean);
            and.push({ visitType: types.length === 1 ? types[0] : { $in: types } });
        }
        if (req.query.liftId) and.push({ liftId: String(req.query.liftId) });
        if (req.query.status) and.push({ status: String(req.query.status) });
        // Arquivados: por omissão escondidos (excepto ao filtrar por elevador); archived=true | all
        const arch = String(req.query.archived || '');
        if (arch === 'true') and.push({ archived: true });
        else if (arch !== 'all' && !req.query.liftId) and.push({ archived: { $ne: true } });
        // Pesquisa livre: nº, morada, cliente, email, técnico, nº municipal, modelo
        const q = String(req.query.q || '').trim().slice(0, 100);
        if (q) {
            const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            and.push({ $or: ['numero', 'liftLocation', 'clientName', 'clientEmail', 'inspector', 'liftMunicipal', 'liftModel']
                .map(f => ({ [f]: rx })) });
        }
        // Intervalo de datas (campo `data` pode ser string ISO ou Date)
        const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : null;
        const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : null;
        if (from || to) {
            const strR = {}, dateR = {};
            if (from) { strR.$gte = from; dateR.$gte = new Date(from + 'T00:00:00.000Z'); }
            if (to)   { strR.$lte = to + '\uffff'; dateR.$lte = new Date(to + 'T23:59:59.999Z'); }
            and.push({ $or: [{ data: strR }, { data: dateR }] });
        }
        // Técnicos só veem as inspecções que criaram — admin/dispatcher veem todas
        if (req.user.role === 'client') {
            and.push(await clientInspectionScope(req.user));
        } else if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            and.push({ createdBy: req.user.id });
        }
        const filter = and.length ? { $and: and } : {};
        const cursor = db.collection('inspections').find(filter);
        // light=1: lista leve, sem checklist (para tabelas/pesquisa)
        if (req.query.light === '1') cursor.project({ checklist: 0 });
        const [inspections, total] = await Promise.all([
            cursor.sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
            db.collection('inspections').countDocuments(filter)
        ]);
        res.json({ success: true, data: inspections || [], total, page, pages: Math.max(1, Math.ceil(total / limit)) });
    } catch (error) {
        console.error('❌ Помилка отримання інспекцій:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// PATCH /api/inspections/:id/archive — arquivar / desarquivar { archived: true|false }
app.patch('/api/inspections/:id/archive', authenticateToken, requireRole('admin', 'dispatcher', 'technician'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const archived = req.body.archived !== false;
        const own = (req.user.role === 'admin' || req.user.role === 'dispatcher') ? {} : { createdBy: req.user.id };
        const r = await db.collection('inspections').updateOne(
            { _id: new ObjectId(req.params.id), ...own },
            { $set: { archived, archivedAt: archived ? new Date() : null, updatedAt: new Date() } });
        if (!r.matchedCount) return res.status(404).json({ success: false, message: 'Relatório não encontrado' });
        res.json({ success: true, archived });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// POST /api/inspections/bulk-archive — { ids: [], archived: true|false }
app.post('/api/inspections/bulk-archive', authenticateToken, requireRole('admin', 'dispatcher', 'technician'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).slice(0, 500).filter(i => ObjectId.isValid(i)).map(i => new ObjectId(i));
        const archived = req.body.archived !== false;
        const own = (req.user.role === 'admin' || req.user.role === 'dispatcher') ? {} : { createdBy: req.user.id };
        const r = await db.collection('inspections').updateMany({ _id: { $in: ids }, ...own },
            { $set: { archived, archivedAt: archived ? new Date() : null, updatedAt: new Date() } });
        res.json({ success: true, modified: r.modifiedCount });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

function getInspectionVisitMeta(visitType) {
    const normalized = String(visitType || 'maintenance').toLowerCase();
    const map = {
        maintenance: { prefix: 'MANU', title: 'Relatório de Manutenção' },
        quarterly: { prefix: 'MANU', title: 'Relatório de Revisão Trimestral' },
        semestral: { prefix: 'MANU', title: 'Relatório de Revisão Semestral' },
        annual: { prefix: 'INSP', title: 'Relatório de Revisão Anual' },
        pre_inspection: { prefix: 'INSP', title: 'Relatório de Preparação OI' },
        repair: { prefix: 'REP', title: 'Relatório de Reparação' },
        emergency: { prefix: 'EMG', title: 'Relatório de Intervenção de Emergência' }
    };

    return map[normalized] || { prefix: 'INSP', title: 'Relatório Técnico' };
}

// GET next sequential inspection number
app.get('/api/inspections/next-number', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        const now = new Date();
        const yyyy = now.getFullYear();
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const visitType = req.query.visitType || 'maintenance';
        const { prefix: prefixCode } = getInspectionVisitMeta(visitType);
        const prefix = `${prefixCode}-${yyyy}-${mm}-`;

        const last = await db.collection('inspections')
            .find({ numero: { $regex: `^${prefix}` } })
            .sort({ numero: -1 })
            .limit(1)
            .toArray();

        let seq = 1;
        if (last.length > 0) {
            const parts = last[0].numero.split('-');
            const n = parseInt(parts[parts.length - 1], 10);
            if (!isNaN(n)) seq = n + 1;
        }
        const numero = `${prefix}${String(seq).padStart(3, '0')}`;
        res.json({ success: true, numero });
    } catch (error) {
        console.error('❌ Erro ao gerar número:', error);
        res.status(500).json({ success: false, message: 'Erro ao gerar número', error: error.message });
    }
});

// GET inspection by ID
app.get('/api/inspections/:id', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const { ObjectId } = require('mongodb');
        const inspection = await db.collection('inspections')
            .findOne({ _id: new ObjectId(req.params.id) });

        if (!inspection) {
            return res.status(404).json({ success: false, message: 'Inspeção não encontrada' });
        }

        // 🔒 Técnicos só podem ver as inspeções que criaram — admin/dispatcher veem todas
        if (req.user.role === 'client') {
            const sc = await clientInspectionScope(req.user);
            const ok = await db.collection('inspections').findOne({ $and: [{ _id: inspection._id }, sc] }, { projection: { _id: 1 } });
            if (!ok) return res.status(403).json({ success: false, message: 'Acesso negado' });
        } else if (req.user.role !== 'admin' && req.user.role !== 'dispatcher' && inspection.createdBy !== req.user.id) {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        res.json({ success: true, data: inspection });
    } catch (error) {
        console.error('❌ Помилка отримання інспекції:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET /api/inspections/:id/pdf — descarregar o PDF de um relatório já guardado
app.get('/api/inspections/:id/pdf', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const { ObjectId } = require('mongodb');
        const inspection = await db.collection('inspections')
            .findOne({ _id: new ObjectId(req.params.id) });

        if (!inspection) {
            return res.status(404).json({ success: false, message: 'Inspeção não encontrada' });
        }

        // 🔒 Técnicos só podem descarregar as inspeções que criaram — admin/dispatcher veem todas
        if (req.user.role === 'client') {
            const sc = await clientInspectionScope(req.user);
            const ok = await db.collection('inspections').findOne({ $and: [{ _id: inspection._id }, sc] }, { projection: { _id: 1 } });
            if (!ok) return res.status(403).json({ success: false, message: 'Acesso negado' });
        } else if (req.user.role !== 'admin' && req.user.role !== 'dispatcher' && inspection.createdBy !== req.user.id) {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        const pdfBuffer = await gerarPDFRelatorio({
            inspectionNumber: inspection.numero,
            inspectionDate: inspection.data,
            inspector: inspection.inspector,
            liftLocation: inspection.liftLocation,
            liftModel: inspection.liftModel,
            liftSerial: inspection.liftSerial,
            clientName: inspection.clientName,
            clientEmail: inspection.clientEmail,
            visitType: inspection.visitType,
            driveType: inspection.driveType,
            doorType: inspection.doorType,
            checklist: inspection.checklist,
            generalComments: inspection.generalComments,
            recommendations: inspection.recommendations
        });
        const numSafe = String(inspection.numero || req.params.id).replace(/[/\\]/g, '-');

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="Relatorio_${numSafe}.pdf"`);
        res.send(pdfBuffer);
    } catch (error) {
        console.error('❌ Erro ao gerar PDF da inspeção:', error);
        res.status(500).json({ success: false, message: 'Erro ao gerar PDF', error: error.message });
    }
});

// POST /api/inspections — guardar novo relatório de inspecção / manutenção
app.post('/api/inspections', authenticateToken, requireRole('admin', 'dispatcher', 'technician'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        const now = new Date();
        // Auto-generate report number if not provided
        let numero = req.body.numero || req.body.reportNumber;
        if (!numero) {
            const yyyy = now.getFullYear();
            const mm = String(now.getMonth() + 1).padStart(2, '0');
            const visitType = req.body.visitType || req.body.type;
            const { prefix: prefixCode } = getInspectionVisitMeta(visitType);
            const prefix = `${prefixCode}-${yyyy}-${mm}-`;
            const last = await db.collection('inspections')
                .find({ numero: { $regex: `^${prefix}` } })
                .sort({ numero: -1 })
                .limit(1)
                .toArray();
            let seq = 1;
            if (last.length > 0) {
                const parts = last[0].numero.split('-');
                const n = parseInt(parts[parts.length - 1], 10);
                if (!isNaN(n)) seq = n + 1;
            }
            numero = `${prefix}${String(seq).padStart(3, '0')}`;
        }
        const doc = {
            numero,
            data: req.body.data || req.body.inspectionDate || req.body.scheduledDate || now,
            inspector: req.body.inspector || req.body.technicianName || '',
            liftId: req.body.liftId || null,
            liftLocation: req.body.liftLocation || req.body.liftAddress || req.body.address || '',
            liftMunicipal: req.body.liftMunicipal || '',
            liftModel: req.body.liftModel || '',
            clientEmail: req.body.clientEmail || '',
            clientName: req.body.clientName || '',
            visitType: req.body.visitType || req.body.type || 'maintenance',
            driveType: req.body.driveType || '',
            doorType: req.body.doorType || '',
            checklist: req.body.checklist || {},
            generalComments: req.body.generalComments || req.body.observations || req.body.notes || '',
            recommendations: req.body.recommendations || '',
            // Dispatcher-specific fields
            assignedTechnician: req.body.assignedTechnician || null,
            scheduledDate: req.body.scheduledDate || null,
            priority: req.body.priority || 'normal',
            status: req.body.status || 'rascunho',
            createdBy: req.user ? req.user.id : null,
            createdAt: now,
            updatedAt: now
        };
        const result = await db.collection('inspections').insertOne(doc);
        console.log(`✅ Inspecção ${numero} guardada (${doc.visitType}) por ${doc.inspector}`);
        await syncLiftLastMaintenance(doc.liftId, doc.data, doc.visitType);

        // Auto-fechar pedidos de manutenção pendentes para este elevador
        const isMaintenanceVisit = ['maintenance', 'manutencao', 'Manutenção', 'MANU'].some(
            v => (doc.visitType || '').toLowerCase().startsWith(v.toLowerCase())
        );
        if (isMaintenanceVisit && doc.liftId) {
            try {
                const closeResult = await db.collection('requests').updateMany(
                    {
                        liftId: doc.liftId,
                        type: 'maintenance',
                        status: { $in: ['new', 'pending', 'assigned'] },
                        source: 'auto_scheduler'
                    },
                    { $set: {
                        status: 'completed',
                        completedAt: new Date().toISOString(),
                        resolution: `Manutenção concluída — relatório ${numero}`,
                        updatedAt: new Date().toISOString()
                    }}
                );
                if (closeResult.modifiedCount > 0) {
                    console.log(`✅ ${closeResult.modifiedCount} pedido(s) auto_scheduler fechado(s) para elevador ${doc.liftId}`);
                }
            } catch (closeErr) {
                console.warn('⚠️ Não foi possível fechar pedidos automáticos:', closeErr.message);
            }
        }

        // 🤖 Agent: analyse async, never block response
        try { agentService.analyseInspection({ ...doc, _id: result.insertedId }); } catch (_) {}
        res.status(201).json({ success: true, inspection: { ...doc, _id: result.insertedId } });
    } catch (error) {
        console.error('❌ Erro ao guardar inspecção:', error);
        res.status(500).json({ success: false, message: 'Erro ao guardar inspecção', error: error.message });
    }
});

// DELETE /api/inspections/:id — apagar relatório
app.delete('/api/inspections/:id', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        const { ObjectId } = require('mongodb');
        const result = await db.collection('inspections').deleteOne({ _id: new ObjectId(req.params.id) });
        if (result.deletedCount === 0) {
            return res.status(404).json({ success: false, message: 'Inspecção não encontrada' });
        }
        console.log(`🗑️  Inspecção ${req.params.id} apagada`);
        res.json({ success: true, message: 'Inspecção apagada com sucesso' });
    } catch (error) {
        console.error('❌ Erro ao apagar inspecção:', error);
        res.status(500).json({ success: false, message: 'Erro ao apagar inspecção', error: error.message });
    }
});

// ═══════════════════════════════════════════════════════════
// 📝 TASKS
// ═══════════════════════════════════════════════════════════

// GET all tasks
app.get('/api/tasks', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        let query = {};
        // Техніки бачать тільки свої завдання (обидва варіанти ролі)
        if (req.user.role === 'tech' || req.user.role === 'technician') {
            query.assignedTo = req.user.id;
        }

        const tasks = await db.collection('tasks')
            .find(query)
            .sort({ dueDate: 1, priority: -1 })
            .limit(1000)
            .toArray();
        
        res.json({ success: true, data: tasks || [] });
    } catch (error) {
        console.error('❌ Помилка отримання завдань:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET task by ID
app.get('/api/tasks/:id', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }

        const { ObjectId } = require('mongodb');
        const task = await db.collection('tasks')
            .findOne({ _id: new ObjectId(req.params.id) });

        if (!task) {
            return res.status(404).json({ success: false, message: 'Tarefa não encontrada' });
        }

        // Técnicos só podem ver as suas próprias tarefas
        const role = req.user.role;
        if (role === 'tech' || role === 'technician') {
            const userId = (req.user.id || req.user.userId || '').toString();
            if ((task.assignedTo || '').toString() !== userId) {
                return res.status(403).json({ success: false, message: 'Acesso negado' });
            }
        }

        res.json({ success: true, data: task });
    } catch (error) {
        console.error('❌ Помилка отримання завдання:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// ═══════════════════════════════════════════════════════════
// 📊 STATISTICS & DASHBOARD
// ═══════════════════════════════════════════════════════════

// GET statistics
app.get('/api/statistics', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const [liftsCount, usersCount, requestsCount, tasksCount] = await Promise.all([
            db.collection('lifts').countDocuments(),
            db.collection('users').countDocuments(),
            db.collection('requests').countDocuments(),
            db.collection('tasks').countDocuments()
        ]);
        
        // Ліфти за статусом
        const liftsByStatus = await db.collection('lifts').aggregate([
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]).toArray();
        
        // Заявки за статусом
        const requestsByStatus = await db.collection('requests').aggregate([
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]).toArray();
        
        res.json({
            success: true,
            data: {
                lifts: liftsCount,
                users: usersCount,
                requests: requestsCount,
                tasks: tasksCount,
                liftsByStatus: liftsByStatus.reduce((acc, item) => {
                    acc[item._id || 'unknown'] = item.count;
                    return acc;
                }, {}),
                requestsByStatus: requestsByStatus.reduce((acc, item) => {
                    acc[item._id || 'unknown'] = item.count;
                    return acc;
                }, {})
            }
        });
    } catch (error) {
        console.error('❌ Erro ao obter estatísticas:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// 🆕 PUBLIC dashboard stats (без авторизації для швидкого перегляду)
app.get('/api/dashboard/public', async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const [usersCount, liftsCount, techniciansCount, requestsCount] = await Promise.all([
            db.collection('users').countDocuments(),
            db.collection('lifts').countDocuments(),
            db.collection('users').countDocuments({ role: { $in: ['technician', 'tech'] } }),
            db.collection('requests').countDocuments({ status: { $ne: 'completed' } })
        ]);

        res.json({
            success: true,
            data: {
                totalUsers: usersCount,
                totalLifts: liftsCount,
                totalTechnicians: techniciansCount,
                activeRequests: requestsCount,
                totalRevenue: 0
            }
        });
    } catch (error) {
        console.error('❌ Помилка public dashboard:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// GET dashboard data
app.get('/api/dashboard', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        }
        
        const role = req.user.role;
        
        // Базова статистика для всіх
        const [liftsCount, requestsCount, usersCount, revenueResult] = await Promise.all([
            db.collection('lifts').countDocuments(),
            db.collection('requests').countDocuments({ status: { $ne: 'completed' } }),
            db.collection('users').countDocuments(),
            db.collection('orcamentos').aggregate([
                { $match: { status: 'aprovado' } },
                { $group: { _id: null, total: { $sum: '$total' } } }
            ]).toArray()
        ]);
        const totalRevenue = revenueResult[0]?.total || 0;
        
        // Останні заявки
        const recentRequests = await db.collection('requests')
            .find({})
            .sort({ createdAt: -1 })
            .limit(5)
            .toArray();
        
        // Ліфти що потребують уваги
        const liftsNeedingAttention = await db.collection('lifts')
            .find({ status: { $in: ['maintenance', 'out_of_service'] } })
            .limit(10)
            .toArray();
        
        res.json({
            success: true,
            data: {
                totalUsers: usersCount,
                totalLifts: liftsCount,
                activeRequests: requestsCount,
                totalRevenue,
                recentRequests,
                liftsNeedingAttention,
                role
            }
        });
    } catch (error) {
        console.error('❌ Помилка отримання dashboard:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// Отримання профілю поточного користувача
app.get('/api/users/me', authenticateToken, async (req, res) => {
    try {
        console.log('👤 Запит профілю для користувача:', req.user);
        
        if (!db) {
            return res.status(503).json({
                success: false,
                message: 'Base de dados indisponível'
            });
        }

        const users = db.collection('users');
        const { ObjectId } = require('mongodb');
        
        const user = await users.findOne({ _id: new ObjectId(req.user.id) });

        if (!user) {
            console.log('❌ Utilizador não encontrado в БД:', req.user.id);
            return res.status(404).json({
                success: false,
                message: 'Utilizador não encontrado'
            });
        }

        console.log('✅ Профіль знайдено:', user.username);

        // Повертаємо профіль без пароля
        // Видаляємо пароль, але залишаємо tempPasswordHint для власного профілю
        const { password, ...userProfile } = user;
        
        res.json({
            ...userProfile,
            id: user._id.toString()
        });

    } catch (error) {
        console.error('❌ Erro ao carregar perfil:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar perfil'
        });
    }
});

// PUT /api/users/me - клієнт оновлює власний профіль
app.put('/api/users/me', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const userId = new ObjectId(req.user.id);

        const allowed = ['firstName', 'lastName', 'phone', 'company', 'address', 'city', 'region', 'zip'];
        const updateData = { updatedAt: new Date() };
        for (const field of allowed) {
            if (req.body[field] !== undefined) updateData[field] = req.body[field];
        }

        await db.collection('users').updateOne({ _id: userId }, { $set: updateData });
        const updated = await db.collection('users').findOne({ _id: userId }, { projection: { password: 0 } });
        console.log('✅ Perfil atualizado:', req.user.email);
        res.json({ ...updated, id: updated._id.toString() });
    } catch (error) {
        console.error('❌ Erro ao atualizar perfil:', error);
        res.status(500).json({ success: false, message: 'Erro ao atualizar perfil' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔑  POST /api/users/change-password
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/users/change-password', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword)
            return res.status(400).json({ success: false, message: 'Preencha a palavra-passe atual e a nova.' });
        if (newPassword.length < 8)
            return res.status(400).json({ success: false, message: 'A nova palavra-passe deve ter pelo menos 8 caracteres.' });

        const userId = new ObjectId(req.user.id);
        const user = await db.collection('users').findOne({ _id: userId });
        if (!user) return res.status(404).json({ success: false, message: 'Utilizador não encontrado.' });

        const match = await bcrypt.compare(currentPassword, user.password || '');
        if (!match)
            return res.status(401).json({ success: false, message: 'Palavra-passe atual incorreta.' });

        const hashed = await bcrypt.hash(newPassword, 10);
        // mustChangePassword/tempPasswordHint tinham ficado de fora aqui — quem mudasse
        // a password temporária por esta rota (ex.: pages/dispatcher/profile.html) ficava
        // com a flag presa em true para sempre, exatamente como o bug em /api/auth/change-password
        await db.collection('users').updateOne(
            { _id: userId },
            { $set: { password: hashed, mustChangePassword: false, tempPasswordHint: '', updatedAt: new Date() } }
        );
        revokeUserTokens(userId); // 🔐 invalida sessões antigas (password mudou)

        // O token usado nesta própria requisição foi emitido ANTES da revogação
        // acima, logo ficaria também revogado — emitimos um par novo já sem
        // mustChangePassword para o frontend poder continuar a sessão
        const tokenPayload = { id: user._id.toString(), email: user.email, role: user.role, mustChangePassword: false };
        const newToken = generateToken(tokenPayload);
        const newRefreshToken = generateRefreshToken(tokenPayload);

        console.log('✅ Palavra-passe alterada:', req.user.email);
        res.json({
            success: true,
            message: 'Palavra-passe alterada com sucesso.',
            data: { token: newToken, refreshToken: newRefreshToken }
        });
    } catch (err) {
        console.error('❌ change-password error:', err);
        res.status(500).json({ success: false, message: 'Erro ao alterar palavra-passe.' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🖼  POST /api/users/avatar  — upload de foto de perfil
// ─────────────────────────────────────────────────────────────────────────────
const avatarStorage = multer.diskStorage({
    destination: async (_req, _file, cb) => {
        const dir = path.join(__dirname, 'uploads', 'avatars');
        await fs.mkdir(dir, { recursive: true });
        cb(null, dir);
    },
    filename: (req, file, cb) => {
        const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
        const ext = extMap[file.mimetype] || '.jpg';
        cb(null, `avatar-${req.user.id}-${Date.now()}${ext}`);
    }
});
const uploadAvatar = multer({
    storage: avatarStorage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) cb(null, true);
        else cb(new Error('Formato não suportado. Use JPEG, PNG ou WebP.'));
    }
});

// file.mimetype vem do cabeçalho enviado pelo cliente e pode ser falsificado
// (foi assim que um webshell PHP foi gravado como '.jpg'). Após o multer
// gravar o ficheiro em disco, confirmamos o conteúdo real pelos magic bytes
// antes de aceitar o avatar.
const AVATAR_IMAGE_SIGNATURES = [
    [0xFF, 0xD8, 0xFF],                               // JPEG
    [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],  // PNG
    [0x52, 0x49, 0x46, 0x46]                           // WEBP (RIFF....WEBP)
];
async function isValidAvatarImage(filePath) {
    const fh = await fs.open(filePath, 'r');
    try {
        const buf = Buffer.alloc(12);
        const { bytesRead } = await fh.read(buf, 0, 12, 0);
        return AVATAR_IMAGE_SIGNATURES.some(sig =>
            bytesRead >= sig.length && sig.every((b, i) => buf[i] === b)
        );
    } finally {
        await fh.close();
    }
}

app.post('/api/users/avatar', authenticateToken, uploadAvatar.single('avatar'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        if (!req.file) return res.status(400).json({ success: false, message: 'Ficheiro não enviado.' });
        if (!(await isValidAvatarImage(req.file.path))) {
            await fs.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ success: false, message: 'Ficheiro inválido: o conteúdo não corresponde a uma imagem.' });
        }
        const avatarUrl = `/uploads/avatars/${req.file.filename}`;
        await db.collection('users').updateOne(
            { _id: new ObjectId(req.user.id) },
            { $set: { avatar: avatarUrl, updatedAt: new Date() } }
        );
        console.log('✅ Avatar atualizado:', req.user.email, avatarUrl);
        res.json({ success: true, avatarUrl });
    } catch (err) {
        console.error('❌ avatar upload error:', err);
        res.status(500).json({ success: false, message: 'Erro ao guardar avatar.' });
    }
});

// 🖼  POST /api/technicians/:id/avatar — upload avatar de técnico (admin/dispatcher)
app.post('/api/technicians/:id/avatar', authenticateToken, uploadAvatar.single('avatar'), async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const { ObjectId } = require('mongodb');
        if (!req.file) return res.status(400).json({ success: false, message: 'Ficheiro não enviado.' });
        if (!(await isValidAvatarImage(req.file.path))) {
            await fs.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ success: false, message: 'Ficheiro inválido: o conteúdo não corresponde a uma imagem.' });
        }
        const avatarUrl = `/uploads/avatars/${req.file.filename}`;
        await db.collection('users').updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { avatar: avatarUrl, updatedAt: new Date() } }
        );
        res.json({ success: true, avatarUrl });
    } catch (err) {
        console.error('❌ technician avatar upload error:', err);
        res.status(500).json({ success: false, message: 'Erro ao guardar avatar.' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🎫  /api/support/tickets  — tickets de suporte ao cliente
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/support/tickets', authenticateToken, async (req, res) => {
    try {
        const query = req.user.role === 'client' ? { userId: req.user.id } : {};
        const tickets = await db.collection('support_tickets')
            .find(query).sort({ createdAt: -1 }).limit(100).toArray();
        res.json({ success: true, data: tickets });
    } catch (err) {
        console.error('❌ get tickets error:', err);
        res.status(500).json({ success: false, message: 'Erro ao carregar tickets.' });
    }
});

app.post('/api/support/tickets', authenticateToken, async (req, res) => {
    try {
        const { category, priority, subject, description } = req.body;
        if (!subject) return res.status(400).json({ success: false, message: 'Assunto obrigatório.' });
        const ticket = {
            userId:      req.user.id,
            userEmail:   req.user.email,
            category:    category || 'general',
            priority:    priority || 'medium',
            subject,
            description: description || '',
            status:      'open',
            createdAt:   new Date(),
            updatedAt:   new Date()
        };
        const result = await db.collection('support_tickets').insertOne(ticket);
        console.log('✅ Ticket criado:', result.insertedId, 'por', req.user.email);
        res.status(201).json({ success: true, data: { ...ticket, _id: result.insertedId } });
    } catch (err) {
        console.error('❌ create ticket error:', err);
        res.status(500).json({ success: false, message: 'Erro ao criar ticket.' });
    }
});

app.post('/api/support/tickets/:id/close', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const ticketId = new ObjectId(req.params.id);
        const query = req.user.role === 'client'
            ? { _id: ticketId, userId: req.user.id }
            : { _id: ticketId };
        const result = await db.collection('support_tickets').updateOne(
            query,
            { $set: { status: 'closed', closedAt: new Date(), updatedAt: new Date() } }
        );
        if (result.matchedCount === 0)
            return res.status(404).json({ success: false, message: 'Ticket não encontrado.' });
        res.json({ success: true, message: 'Ticket fechado.' });
    } catch (err) {
        console.error('❌ close ticket error:', err);
        res.status(500).json({ success: false, message: 'Erro ao fechar ticket.' });
    }
});

// Middleware для перевірки токена
// Rotas que continuam acessíveis com mustChangePassword=true — o resto das
// 175+ rotas que usam authenticateToken fica bloqueado até a troca ser feita
// (ver o mesmo gate em backend/middleware/auth.js's authenticate())
const AUTH_TOKEN_ALLOWED_WHILE_MUST_CHANGE_PASSWORD = new Set([
    '/api/users/change-password',
    '/api/users/me'
]);

function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    // 🔐 SECURITY: query param ?token видалено — токени в URL потрапляють в логи та history
    const token = (authHeader && authHeader.split(' ')[1]) ||
                  req.headers['x-auth-token'] ||
                  req.cookies?.auth_token;

    // Auth token extracted — no debug log (security)

    if (!token) {
        console.log('❌ Token não fornecido');
        return res.status(401).json({
            success: false,
            message: 'Token de autorização não fornecido'
        });
    }

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            console.log('❌ JWT verify error:', err.message); // server-side only
            return res.status(403).json({
                success: false,
                message: 'Token inválido ou expirado'
            });
        }
        // 🔐 Esta rota tinha ficado de fora da revogação de tokens (ban, troca de
        // password) feita em backend/middleware/tokenRevocation.js — um token
        // banido/trocado continuava válido aqui até expirar (até 2h), mesmo já
        // rejeitado em todas as rotas que passam por backend/middleware/auth.js
        if (isTokenRevoked(user.id, user.iat)) {
            return res.status(403).json({ success: false, message: 'Sessão inválida — inicie sessão novamente' });
        }
        if (user.mustChangePassword) {
            const p = req.originalUrl.split('?')[0];
            if (!AUTH_TOKEN_ALLOWED_WHILE_MUST_CHANGE_PASSWORD.has(p)) {
                return res.status(403).json({
                    success: false,
                    message: 'É necessário definir uma nova palavra-passe antes de continuar',
                    code: 'MUST_CHANGE_PASSWORD'
                });
            }
        }
        req.user = user;
        next();
    });
}

// 🔒 Role-gate middleware — використовуйте як requireRole('admin') або requireRole('admin','dispatcher')
function requireRole(...roles) {
    return (req, res, next) => {
        const normalizeRole = (value) => {
            const raw = String(value || '').trim().toLowerCase();
            if (raw === 'administrador') return 'admin';
            if (raw === 'tecnico' || raw === 'técnico' || raw === 'tech') return 'technician';
            return raw;
        };

        const userRole = normalizeRole(req.user?.role);
        const allowedRoles = roles.map(normalizeRole);

        if (!req.user || !allowedRoles.includes(userRole)) {
            console.warn(`⛔ Access denied: ${req.user?.role || 'unknown'} tried ${req.method} ${req.path}`);
            return res.status(403).json({
                success: false,
                message: 'Acesso negado. Permissões insuficientes.'
            });
        }

        // Keep downstream checks consistent if token used alias/legacy role name.
        req.user.role = userRole;
        next();
    };
}

// 🔒 HTML-escape helper — previne injeção de HTML/scripts em templates de email
function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// 🔒 ObjectId validation helper
function isValidObjectId(id) {
    const { ObjectId } = require('mongodb');
    return ObjectId.isValid(id) && String(new ObjectId(id)) === id;
}

// Multer configuration for PDF uploads
const storage = multer.diskStorage({
    destination: async (req, file, cb) => {
        const uploadDir = path.join(__dirname, 'uploads', 'pdfs');
        try {
            await fs.mkdir(uploadDir, { recursive: true });
            cb(null, uploadDir);
        } catch (error) {
            cb(error);
        }
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const extMap = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png' };
        const ext = extMap[file.mimetype] || '.bin';
        cb(null, 'report-' + uniqueSuffix + ext);
    }
});

const upload = multer({
    storage: storage,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB
    },
    fileFilter: (req, file, cb) => {
        const allowed = [
            'application/pdf',
            'image/jpeg',
            'image/png',
            'image/jpg'
        ];
        if (allowed.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Allowed file types: PDF, JPG, PNG'));
        }
    }
});

// PDF Parser Service - UNIFIED (єдина точка входу для всіх форматів)
const pdfParserUnified = require('./services/pdf-parser-unified');
const pdfParserEnhanced = require('./services/pdf-parser-enhanced'); // залишаємо для прямого доступу
const { parseBureauVeritasPDF } = require('./services/pdf-parser-bureau-veritas');
const agentService = require('./services/agentService');  // 🤖 AI Agent
const pdfParse = require('pdf-parse');

// Universal PDF Parser — тепер делегує до pdf-parser-unified
async function parseInspectionReport(filePath) {
    return pdfParserUnified.parseReport(filePath);
}

// Cleanup helper
async function cleanupFile(filePath) {
    try {
        await fs.unlink(filePath);
        console.log('🗑️ Cleaned up file:', filePath);
    } catch (error) {
        console.error('⚠️ Could not delete file:', error.message);
    }
}

// PDF Upload and Analysis endpoint
app.post('/api/pdf/upload', authenticateToken, upload.single('pdfReport'), async (req, res) => {
    try {
        console.log('📄 PDF upload request received');
        console.log('👤 User:', req.user?.username || 'Unknown');
        console.log('📁 File:', req.file?.originalname || 'No file');
        
        if (!req.file) {
            console.error('❌ No file in request');
            return res.status(400).json({
                success: false,
                error: 'No PDF file uploaded. Please select a PDF file.'
            });
        }

        console.log('📄 PDF uploaded:', req.file.filename, 'by', req.user.username);
        console.log('📏 File size:', req.file.size, 'bytes');
        console.log('📍 File path:', req.file.path);

        // Parse PDF and extract analysis using universal parser
        console.log('🔍 Starting PDF analysis...');
        const result = await parseInspectionReport(req.file.path);
        console.log('📊 Analysis result:', result.success ? 'Success' : 'Failed');
        
        if (result.success) {
            console.log('📋 Report type:', result.reportType || 'Unknown');
            console.log('📋 Violations found:', result.violations?.length || 0);
            console.log('📋 Status:', result.conclusion?.status || result.passed ? 'PASSED' : 'FAILED');
        }

        // Clean up the uploaded file
        await cleanupFile(req.file.path);

        if (result.success) {
            // Нормалізуємо відповідь для сумісності з frontend
            const violations = result.violations || result.analysis?.violations || [];
            const stats = result.stats || result.analysis?.stats || {
                total: violations.length,
                critical: violations.filter(v => v.classification === 'C1').length,
                medium: violations.filter(v => v.classification === 'C2').length,
                low: violations.filter(v => v.classification === 'C3').length
            };
            
            console.log('✅ PDF analysis completed:', violations.length, 'violations found');
            console.log('   C1:', stats.critical, 'C2:', stats.medium, 'C3:', stats.low);
            
            // Уніфікована структура відповіді
            const response = {
                success: true,
                analysis: {
                    reportType: result.reportType || 'unknown',
                    metadata: result.metadata || {},
                    violations: violations,
                    stats: stats,
                    certType: result.certType || result.analysis?.certType || null,
                    validUntil: result.validUntil || result.analysis?.validUntil || null,
                    conclusion: result.conclusion || {
                        approved: result.passed || false,
                        text: result.passed ? 'Aprovado' : 'Reprovado'
                    },
                    summary: stats,
                    passed: result.passed || (stats.critical === 0 && stats.medium === 0)
                }
            };
            
            // Додаємо витягнутий текст
            if (result.rawText) {
                response.extractedText = result.rawText;
                response.pageCount = result.pageCount || 0;
                console.log(`📝 Extracted text included: ${result.rawText.length} chars, ${result.pageCount} pages`);
            }
            
            // Повідомляємо frontend чи використовувався OCR (для попередження про якість)
            response.ocrUsed = result.ocrUsed || false;
            
            res.json(response);
        } else {
            console.error('❌ PDF analysis failed:', result.error);
            res.status(500).json({
                success: false,
                error: result.error || 'Failed to analyze PDF'
            });
        }
    } catch (error) {
        console.error('❌ PDF upload error:', error);
        console.error('Error stack:', error.stack);
        
        // Clean up file on error
        if (req.file) {
            await cleanupFile(req.file.path).catch(() => {});
        }
        
        res.status(500).json({
            success: false,
            error: error.message || 'Internal server error during PDF processing'
        });
    }
});

// POST PDF for assistant-driven estimate draft (clauses -> quote items)
app.post('/api/agent/pdf-estimate', authenticateToken, requireRole('admin', 'dispatcher', 'technician'), upload.single('pdfReport'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: 'No PDF file uploaded. Please select a PDF file.'
            });
        }

        const task = String(req.body?.task || req.body?.message || '').trim();
        const withoutPricesRaw = String(req.body?.withoutPrices ?? 'true').toLowerCase();
        const withoutPrices = !(withoutPricesRaw === 'false' || withoutPricesRaw === '0' || withoutPricesRaw === 'no');

        const result = await agentService.analyzePdfAndBuildEstimate({
            filePath: req.file.path,
            userRole: req.user?.role,
            task,
            withoutPrices
        });

        await cleanupFile(req.file.path).catch(() => {});
        res.json(result);
    } catch (error) {
        if (req.file?.path) {
            await cleanupFile(req.file.path).catch(() => {});
        }
        console.error('❌ /api/agent/pdf-estimate error:', error.message);
        res.status(500).json({ success: false, error: error.message || 'Erro ao gerar orçamento a partir do PDF' });
    }
});

// Save priced estimate from assistant chat as draft orçamento (admin/dispatcher only)
app.post('/api/agent/pdf-estimate/save-draft', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const { analysis, estimate, task, fileName } = req.body || {};
        const saved = await agentService.savePdfEstimateAsDraft({
            analysis,
            estimate,
            task: String(task || ''),
            fileName: String(fileName || ''),
            user: req.user
        });
        res.json(saved);
    } catch (error) {
        console.error('❌ /api/agent/pdf-estimate/save-draft error:', error.message);
        res.status(500).json({ success: false, error: error.message || 'Erro ao guardar rascunho' });
    }
});

// Cache for static reference data files (loaded once, avoids blocking the event loop per request)
const _staticJsonCache = {};
function _loadStaticJson(relPath) {
    if (!_staticJsonCache[relPath]) {
        const fs = require('fs');
        _staticJsonCache[relPath] = JSON.parse(fs.readFileSync(path.join(__dirname, relPath), 'utf8'));
    }
    return _staticJsonCache[relPath];
}

// Portuguese Regulations Search API (public - no auth required)
app.get('/api/regulations', async (req, res) => {
    try {
        const { search } = req.query;

        // Load regulations (cached in memory after first read)
        const regulationsData = _loadStaticJson(path.join('data', 'portugal-lift-regulations.json'));
        
        if (!search) {
            // Return all regulations
            return res.json({
                success: true,
                data: regulationsData.regulations,
                metadata: regulationsData.metadata,
                total: regulationsData.regulations.length
            });
        }
        
        // Search in regulations
        const searchLower = search.toLowerCase();
        const results = regulationsData.regulations.filter(reg => {
            return (
                (reg.title && reg.title.toLowerCase().includes(searchLower)) ||
                (reg.summary && reg.summary.toLowerCase().includes(searchLower)) ||
                (reg.number && reg.number.toLowerCase().includes(searchLower)) ||
                (reg.scope && reg.scope.some(s => s && s.toLowerCase().includes(searchLower))) ||
                (reg.inspection_points && reg.inspection_points.some(point => 
                    (point.requirement && point.requirement.toLowerCase().includes(searchLower)) ||
                    (point.description && point.description.toLowerCase().includes(searchLower)) ||
                    (point.client_explanation && point.client_explanation.toLowerCase().includes(searchLower))
                ))
            );
        });
        
        res.json({
            success: true,
            data: results,
            query: search,
            total: results.length
        });
    } catch (error) {
        console.error('❌ Regulations search error:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// EN Standards (European Norms) API - Modern lift standards
app.get('/api/en-standards', authenticateToken, async (req, res) => {
    try {
        const { search, type } = req.query;

        const standardsData = _loadStaticJson(path.join('data', 'en-standards-lift-regulations.json'));
        
        if (!search && !type) {
            return res.json({
                success: true,
                data: standardsData.standards,
                metadata: standardsData.metadata,
                integration_notes: standardsData.integration_notes,
                summary: standardsData.summary_table,
                total: standardsData.standards.length
            });
        }
        
        let results = standardsData.standards;
        
        // Filter by type
        if (type) {
            const typeMap = {
                'new': ['NP_EN_81_20_2020', 'NP_EN_81_50_2020'],
                'modernization': ['NP_EN_81_80_2020'],
                'accessibility': ['NP_EN_81_70_2022'],
                'fire': ['NP_EN_81_72_2020', 'NP_EN_81_73_2020'],
                'special': ['NP_EN_81_71_2022', 'NP_EN_81_77_2020']
            };
            
            if (typeMap[type]) {
                results = results.filter(std => typeMap[type].includes(std.id));
            }
        }
        
        // Search in standards
        if (search) {
            const searchLower = search.toLowerCase();
            results = results.filter(std => {
                return (
                    (std.title && std.title.toLowerCase().includes(searchLower)) ||
                    (std.summary && std.summary.toLowerCase().includes(searchLower)) ||
                    (std.number && std.number.toLowerCase().includes(searchLower)) ||
                    (std.scope && std.scope.some(s => s.toLowerCase().includes(searchLower)))
                );
            });
        }
        
        res.json({
            success: true,
            data: results,
            query: search,
            type: type,
            total: results.length
        });
    } catch (error) {
        console.error('❌ EN Standards search error:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// Захищені маршрути

const regeocodeJobs = new Map();

async function runRegeocodeJob(jobId, force) {
    const job = regeocodeJobs.get(jobId);
    if (!job) return;

    try {
        const liftsCollection = db.collection('lifts');
        const filter = force ? {} : {
            $or: [
                { 'location.coordinates': { $exists: false } },
                { 'location.coordinates': [0, 0] },
                { location: { $exists: false } }
            ]
        };

        const lifts = await liftsCollection.find(filter).toArray();
        job.total = lifts.length;
        job.message = `Encontrados ${lifts.length} elevadores para geocodificação`;
        console.log(`🌍 Regeocode job ${jobId}: encontrado ${lifts.length} (force=${force})`);

        for (const lift of lifts) {
            if (!lift.address) {
                job.failed += 1;
                job.processed += 1;
                if (job.results.length < 100) {
                    job.results.push({ id: lift._id, status: 'skip', reason: 'no address' });
                }
                continue;
            }

            const geocoded = await geocodeAddress(lift.address);
            if (geocoded) {
                await liftsCollection.updateOne(
                    { _id: lift._id },
                    { $set: { location: geocoded, updatedAt: new Date() } }
                );
                job.fixed += 1;
                if (job.results.length < 100) {
                    job.results.push({ id: lift._id, status: 'fixed', coords: geocoded.coordinates, city: geocoded.city });
                }
            } else {
                job.failed += 1;
                if (job.results.length < 100) {
                    job.results.push({ id: lift._id, status: 'failed', address: lift.address });
                }
            }

            job.processed += 1;
            job.updatedAt = new Date().toISOString();
        }

        job.status = 'done';
        job.updatedAt = new Date().toISOString();
        job.finishedAt = new Date().toISOString();
        job.message = `Geocodificação concluída: corrigidos ${job.fixed}, erros ${job.failed}`;
        console.log(`✅ Regeocode job ${jobId} завершено: fixed=${job.fixed}, failed=${job.failed}`);
    } catch (error) {
        job.status = 'failed';
        job.updatedAt = new Date().toISOString();
        job.finishedAt = new Date().toISOString();
        job.message = 'Erro de geocodificação em massa: ' + error.message;
        job.error = error.message;
        console.error(`❌ Regeocode job ${jobId} error:`, error);
    }
}

// POST /api/lifts/regeocode-all - запускає асинхронну масову геокодування
app.post('/api/lifts/regeocode-all', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        const force = req.query.force === 'true';
        const jobId = `rg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const now = new Date().toISOString();

        const job = {
            id: jobId,
            status: 'running',
            force,
            total: 0,
            processed: 0,
            fixed: 0,
            failed: 0,
            results: [],
            message: 'Geocodificação iniciada',
            startedAt: now,
            updatedAt: now,
            finishedAt: null,
            requestedBy: req.user?.email || req.user?.id || 'unknown'
        };

        regeocodeJobs.set(jobId, job);

        // Retenção простих job-ів у пам'яті
        if (regeocodeJobs.size > 20) {
            const oldest = [...regeocodeJobs.keys()][0];
            regeocodeJobs.delete(oldest);
        }

        runRegeocodeJob(jobId, force).catch((error) => {
            console.error(`❌ Regeocode async launch error for ${jobId}:`, error);
        });

        res.status(202).json({
            success: true,
            async: true,
            jobId,
            message: `Geocodificação iniciada em background (force=${force})`
        });
    } catch (error) {
        console.error('❌ Regeocode start error:', error);
        res.status(500).json({ success: false, message: 'Erro ao iniciar geocodificação: ' + error.message });
    }
});

// GET /api/lifts/regeocode-all/:jobId - статус асинхронної геокодування
app.get('/api/lifts/regeocode-all/:jobId', authenticateToken, requireRole('admin'), async (req, res) => {
    const job = regeocodeJobs.get(req.params.jobId);
    if (!job) {
        return res.status(404).json({ success: false, message: 'Job не знайдено' });
    }

    return res.json({
        success: true,
        data: {
            id: job.id,
            status: job.status,
            force: job.force,
            total: job.total,
            processed: job.processed,
            fixed: job.fixed,
            failed: job.failed,
            message: job.message,
            startedAt: job.startedAt,
            updatedAt: job.updatedAt,
            finishedAt: job.finishedAt,
            results: job.results,
            error: job.error || null
        }
    });
});

// GET /api/lifts/stats - статистика ліфтів (МАЄ БУТИ ПЕРЕД /api/lifts/:id!)
app.get('/api/lifts/stats', authenticateToken, async (req, res) => {
    if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const liftsCollection = db.collection('lifts');
        
        const totalLifts = await liftsCollection.countDocuments();
        const activeLifts = await liftsCollection.countDocuments({ status: 'active' });
        const inactiveLifts = await liftsCollection.countDocuments({ status: 'inactive' });
        const maintenanceLifts = await liftsCollection.countDocuments({ status: 'maintenance' });
        
        // Статистика по муніципалітетам
        const municipalityStats = await liftsCollection.aggregate([
            { $match: { 'municipality.name': { $exists: true, $ne: null } } },
            { $group: { _id: '$municipality.name', count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 10 }
        ]).toArray();
        
        res.json({
            success: true,
            data: {
                total: totalLifts,
                active: activeLifts,
                inactive: inactiveLifts,
                maintenance: maintenanceLifts,
                byMunicipality: municipalityStats
            }
        });
    } catch (error) {
        console.error('❌ Erro ao obter estatísticas ліфтів:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter estatísticas'
        });
    }
});

// GET /api/lifts/notifications - отримання статистики сповіщень
app.get('/api/lifts/notifications', authenticateToken, async (req, res) => {
    if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const liftsCollection = db.collection('lifts');
        const today = new Date();
        const thirtyDaysFromNow = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000);
        const sevenDaysFromNow = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);
        const sevenDaysAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
        
        const [
            overdueInspections,
            noInspectionLifts,
            urgentInspections,
            upcomingInspections,
            longInactive,
            withoutContracts
        ] = await Promise.all([
            // Lifts with a known past inspection date (nextInspectionDate is a real Date)
            liftsCollection.countDocuments({
                nextInspectionDate: { $lt: today, $ne: null, $exists: true }
            }),
            // Lifts that have never had an inspection recorded
            liftsCollection.countDocuments({
                $or: [
                    { nextInspectionDate: null },
                    { nextInspectionDate: { $exists: false } }
                ],
                active: { $ne: false }
            }),
            liftsCollection.countDocuments({
                nextInspectionDate: { $gte: today, $lte: new Date(today.getTime() + 7 * 86400000) }
            }),
            liftsCollection.countDocuments({
                nextInspectionDate: { $gte: today, $lte: new Date(today.getTime() + 30 * 86400000) }
            }),
            liftsCollection.countDocuments({
                status: 'inactive',
                updatedAt: { $lt: sevenDaysAgo }
            }),
            liftsCollection.countDocuments({
                $or: [
                    { documents: { $exists: false } },
                    { 'documents.type': { $ne: 'contract' } }
                ]
            })
        ]);

        const totalNotifications = overdueInspections + noInspectionLifts + urgentInspections + longInactive;

        res.json({
            success: true,
            data: {
                total: totalNotifications,
                overdueInspections,
                noInspectionLifts,
                urgentInspections,
                upcomingInspections,
                longInactive,
                withoutContracts
            }
        });
    } catch (error) {
        console.error('❌ Erro ao obter notificações:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter notificações'
        });
    }
});

app.get('/api/lifts', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível.' });
        const { ObjectId } = require('mongodb');
        let query = {};
        
        // 🔐 ФІЛЬТРАЦІЯ ПО РОЛЯХ
        if (req.user.role === 'client') {
            // Клієнт бачить тільки свої ліфти (де він власник)
            // ⚠️ ВАЖЛИВО: client може бути string або ObjectId
            // В токені зберігається поле 'id', а не 'userId'
            const clientId = req.user.id || req.user.userId;
            if (!clientId) {
                console.error('❌ userId відсутній в токені:', req.user);
                return res.status(400).json({
                    success: false,
                    message: 'Token de utilizador incorreto'
                });
            }
            // Шукаємо по обох форматах: string і ObjectId (сумісність з різними способами збереження)
            // + fallback по clientEmail (якщо акаунт пересоздано і ID змінився)
            let clientObjId = null;
            try { clientObjId = new ObjectId(clientId.toString()); } catch (e) { /* не валідний ObjectId */ }
            const clientEmail = req.user.email;
            const orConditions = clientObjId
                ? [{ client: clientId.toString() }, { client: clientObjId }, { 'client._id': clientId.toString() }, { 'client._id': clientObjId }]
                : [{ client: clientId.toString() }, { 'client._id': clientId.toString() }];
            if (clientEmail) orConditions.push({ clientEmail: clientEmail.toLowerCase() });
            query.$or = orConditions;
            console.log(`👤 Клієнт ${req.user.username} запитує свої ліфти (clientId: ${clientId}, email: ${clientEmail})`);
        } else if (req.user.role === 'technician') {
            // Технік бачить ліфти з призначених йому запитів
            const techId = req.user.id || req.user.userId;
            const requests = await db.collection('requests')
                .find({ 
                    technician: techId,
                    status: { $in: ['pending', 'in_progress', 'assigned'] }
                })
                .toArray();
            
            const liftIds = [...new Set(requests.map(r => r.liftId).filter(Boolean))];
            
            if (liftIds.length > 0) {
                query._id = { $in: liftIds.map(id => new ObjectId(id)) };
                console.log(`🔧 Технік ${req.user.username} запитує ${liftIds.length} ліфтів з активних завдань`);
            } else {
                // Якщо немає завдань, повертаємо порожній масив
                console.log(`🔧 Технік ${req.user.username} не має активних завдань`);
                return res.json({ success: true, data: [] });
            }
        } else if (req.user.role === 'admin' || req.user.role === 'dispatcher') {
            // Адмін і диспетчер бачать всі ліфти
            console.log(`👨‍💼 ${req.user.role} ${req.user.username} запитує всі ліфти`);
            
            // Додати фільтр по clientId якщо переданий
            if (req.query.clientId) {
                const { ObjectId: ObjId } = require('mongodb');
                const clientId = req.query.clientId.toString();
                const orConds = [
                    { client: clientId },
                    { 'client._id': clientId }
                ];
                try {
                    const cObjId = new ObjId(clientId);
                    orConds.push({ client: cObjId }, { 'client._id': cObjId });
                } catch(e) {}
                // Look up user to match by email/phone too
                try {
                    const ObjId2 = require('mongodb').ObjectId;
                    const cUser = await db.collection('users').findOne({ _id: new ObjId2(clientId) });
                    if (cUser?.email) orConds.push({ clientEmail: cUser.email.toLowerCase() });
                    if (cUser?.phone?.trim()) orConds.push({ clientPhone: cUser.phone });
                } catch(e) {}
                query.$or = orConds;
                console.log(`🔍 Фільтр по clientId: ${clientId} (${orConds.length} умов)`);
            }
        } else {
            // 🔐 Невідома/непідтримувана роль — НІКОЛИ не повертати весь список за замовчуванням
            console.error(`❌ GET /api/lifts: невідома роль "${req.user.role}" для user ${req.user.id || req.user.userId}`);
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        // 🔍 Фільтр пошуку (municipalNumber, вулиця, місто, ім'я клієнта)
        // Sanitize: ensure search is a plain string (prevent NoSQL injection via $regex object)
        const rawSearch = req.query.search;
        const searchTerm = (typeof rawSearch === 'string' ? rawSearch : '').trim();
        // 📄 Pagination: ?page=1&limit=50 (default: 200 for backwards compat, hard cap 10000)
        const pageNum  = Math.max(1, parseInt(req.query.page)  || 1);
        const limitNum = Math.min(10000, Math.max(1, parseInt(req.query.limit) || 200));
        const skipNum  = limitNum > 0 ? (pageNum - 1) * limitNum : 0;
        if (searchTerm) {
            const escapedSearch = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            // Tolerante a vírgulas/pontos/espaços: "Av. do Parque, nº112" == "Av. do Parque nº112"
            const reSource = searchTerm.split(/[\s,.;]+/).filter(Boolean)
                .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s,.;]*') || escapedSearch;
            const re = new RegExp(reSource, 'i');
            const searchTerms = searchTerm
                .split(/\s+/)
                .map(t => t.trim())
                .filter(Boolean)
                .slice(0, 6);
            const userFieldsForTerm = (termRegex) => ({
                $or: [
                    { firstName: termRegex },
                    { lastName: termRegex },
                    { username: termRegex },
                    { email: termRegex },
                    { phone: termRegex },
                    { companyName: termRegex },
                    { company: termRegex }
                ]
            });

            const searchOr = [
                { municipalNumber: re },
                { 'address.street': re },
                { 'address.city': re },
                { 'address.zipCode': re },
                { clientName: re },
                { clientEmail: re },
                { clientPhone: re }
            ];

            // Розширений пошук клієнтів: шукаємо в users, потім додаємо умови для lifts.
            const clientLookupQuery = { role: 'client' };
            if (searchTerms.length > 1) {
                clientLookupQuery.$and = searchTerms.map(term => {
                    const escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    return userFieldsForTerm(new RegExp(escapedTerm, 'i'));
                });
            } else {
                clientLookupQuery.$or = userFieldsForTerm(re).$or;
            }

            const matchedClients = await db.collection('users')
                .find(clientLookupQuery)
                .project({ _id: 1, email: 1, phone: 1 })
                .limit(200)
                .toArray();

            if (matchedClients.length > 0) {
                const clientIds = [];
                const clientEmails = [];
                const clientPhones = [];

                matchedClients.forEach(client => {
                    const idStr = client?._id?.toString?.();
                    if (idStr) {
                        clientIds.push(idStr);
                        try {
                            clientIds.push(new ObjectId(idStr));
                        } catch (err) {}
                    }
                    if (client?.email) clientEmails.push(String(client.email).toLowerCase());
                    if (client?.phone) clientPhones.push(String(client.phone));
                });

                if (clientIds.length > 0) {
                    searchOr.push({ client: { $in: clientIds } });
                    searchOr.push({ 'client._id': { $in: clientIds } });
                }
                if (clientEmails.length > 0) {
                    searchOr.push({ clientEmail: { $in: clientEmails } });
                }
                if (clientPhones.length > 0) {
                    searchOr.push({ clientPhone: { $in: clientPhones } });
                }
            }

            const searchFilter = { $or: searchOr };
            // Об'єднуємо з існуючим query (ролевий фільтр)
            if (Object.keys(query).length > 0) {
                query = { $and: [query, searchFilter] };
            } else {
                query = searchFilter;
            }
        }

        const totalCount = await db.collection('lifts').countDocuments(query);
        const sortField = (typeof req.query.sortBy === 'string' && req.query.sortBy) || 'createdAt';
        const sortDir = req.query.sortOrder === 'desc' ? -1 : 1;
        // 🏠 Ліфти з однаковою адресою завжди йдуть підряд (єдина логіка для всіх сторінок:
        // QR, ліфти, predictive-maintenance, ...). Групи — за першою появою в порядку createdAt.
        // Працює лише для дефолтного сортування; групування робимо до skip/limit.
        let lifts;
        if (sortField === 'createdAt') {
            const addrKey = (l) => {
                const a = l.address;
                if (a && typeof a === 'object' && a.street) {
                    const street = String(a.street).replace(/[,\.]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
                    const city = String(a.city || '').trim().toLowerCase();
                    const zip = String(a.zipCode || '').replace(/\s+/g, '').trim().toLowerCase();
                    return street + '|' + city + (zip ? '|' + zip : '');
                }
                if (typeof a === 'string' && a) return a.replace(/[,\.]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
                return '_id_' + String(l._id);
            };
            const all = await db.collection('lifts').find(query).sort({ createdAt: sortDir, _id: sortDir }).toArray();
            const grouped = new Map();
            for (const l of all) {
                const k = addrKey(l);
                if (!grouped.has(k)) grouped.set(k, []);
                grouped.get(k).push(l);
            }
            const ordered = [].concat(...grouped.values());
            lifts = limitNum > 0 ? ordered.slice(skipNum, skipNum + limitNum) : ordered;
        } else {
            let findCursor = db.collection('lifts').find(query).sort({ [sortField]: sortDir });
            if (limitNum > 0) {
                findCursor = findCursor.skip(skipNum).limit(limitNum);
            }
            lifts = await findCursor.toArray();
        }
        
        console.log(`✅ Знайдено ліфтів: ${lifts.length}/${totalCount} (search: "${searchTerm}", page: ${pageNum})`);
        
        // 🔄 Оптимізований запит: 1 запит до БД замість 84+
        // Зберімо всі ID и емпасли для булк-запиту
        const clientIds = [];
        const clientEmails = [];
        lifts.forEach(lift => {
            if (lift.client) {
                try {
                    clientIds.push(new ObjectId(lift.client.toString()));
                } catch (err) {}
            }
            if (lift.clientEmail) {
                clientEmails.push(lift.clientEmail.toLowerCase());
            }
        });
        
        // Два булк-запита замість 84+ індивідуальних
        const clientsByIdMap = new Map();
        const clientsByEmailMap = new Map();
        
        if (clientIds.length > 0) {
            const byId = await db.collection('users').find({ _id: { $in: clientIds } }).toArray();
            byId.forEach(c => clientsByIdMap.set(c._id.toString(), c));
        }
        
        if (clientEmails.length > 0) {
            const byEmail = await db.collection('users').find({ email: { $in: clientEmails } }).toArray();
            byEmail.forEach(c => clientsByEmailMap.set(c.email.toLowerCase(), c));
        }
        
        // Маппуємо результати назад до ліфтів
        const liftsWithClients = lifts.map(lift => {
            let client = null;
            
            // 1. Спробуємо знайти по ID (щоб уникнути повторного оновлення)
            if (lift.client) {
                client = clientsByIdMap.get(lift.client.toString());
            }
            
            // 2. Fallback по email
            if (!client && lift.clientEmail) {
                client = clientsByEmailMap.get(lift.clientEmail.toLowerCase());
                // GET endpoint must be read-only: no automatic DB mutations here.
                if (client) {
                    console.log(`ℹ️ Lift ${lift._id} matched client by email (${client.email}) in response only`);
                }
            }
            
            return {
                ...lift,
                client: client ? {
                    _id: client._id,
                    email: client.email,
                    username: client.username,
                    firstName: client.firstName,
                    lastName: client.lastName,
                    phone: client.phone
                } : null
            };
        });
        
        res.json({
            success: true,
            data: liftsWithClients,
            pagination: limitNum > 0 ? {
                total: totalCount,
                page: pageNum,
                limit: limitNum,
                pages: Math.ceil(totalCount / limitNum),
                hasNext: pageNum * limitNum < totalCount,
                hasPrev: pageNum > 1,
            } : { total: totalCount },
        });
    } catch (error) {
        console.error('❌ Erro ao obter elevadores:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter elevadores'
        });
    }
});

// POST /api/lifts - створення нового ліфта
app.post('/api/lifts', authenticateToken, async (req, res) => {
    try {
        // � ПЕРЕВІРКА ПІДКЛЮЧЕННЯ ДО MongoDB
        if (!db) {
            console.error('❌ POST /api/lifts: MongoDB not connected');
            return res.status(503).json({
                success: false,
                message: 'Base de dados indisponível. Tente novamente em alguns segundos.'
            });
        }

        // �🔐 ПЕРЕВІРКА ПРАВ - тільки admin/dispatcher можуть створювати ліфти
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            console.warn(`⚠️ ${req.user.role} ${req.user.username} намагається створити ліфт`);
            return res.status(403).json({
                success: false,
                message: 'Apenas administrador ou operador podem criar elevadores'
            });
        }
        
        // ✅ ВАЛІДАЦІЯ ОБОВ'ЯЗКОВИХ ПОЛІВ
        const validationErrors = [];
        const liftSubtype = req.body.liftSubtype || 'public';
        
        // Перевірка municipalNumber — обов'язковий тільки для публічних ліфтів (câmara)
        if (liftSubtype === 'public') {
            if (!req.body.municipalNumber || req.body.municipalNumber.trim() === '') {
                validationErrors.push('Муніципальний номер обов\'язковий');
            }
        } else if (!req.body.municipalNumber || req.body.municipalNumber.trim() === '') {
            // Home lift / platform: auto-generate internal ID
            const prefix = liftSubtype === 'home' ? 'HOME' : 'PLAT';
            req.body.municipalNumber = `${prefix}-${Date.now().toString(36).toUpperCase()}`;
            console.log(`🏠 Auto-generated internal ID for ${liftSubtype}: ${req.body.municipalNumber}`);
        }
        
        // Перевірка capacity (має бути додатним числом)
        if (req.body.capacity !== undefined) {
            const capacity = Number(req.body.capacity);
            if (isNaN(capacity) || capacity <= 0) {
                validationErrors.push('A capacidade de carga deve ser um número positivo');
            }
        }
        
        // Перевірка speed (має бути додатним числом)
        if (req.body.speed !== undefined) {
            const speed = Number(req.body.speed);
            if (isNaN(speed) || speed <= 0) {
                validationErrors.push('A velocidade deve ser um número positiva');
            }
        }
        
        if (validationErrors.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'Erro de validação',
                errors: validationErrors
            });
        }
        
        console.log('📝 POST /api/lifts - Отримані дані:', {
            clientName: req.body.clientName,
            clientEmail: req.body.clientEmail,
            clientPhone: req.body.clientPhone,
            intercomCode: req.body.intercomCode,
            contactPerson: req.body.contactPerson,
            address: req.body.address,
            location: req.body.location
        });
        
        // 🌍 ГЕОКОДУВАННЯ: конвертуємо адресу в координати
        let locationData = req.body.location;
        
        if (req.body.address) {
            // Якщо frontend вже надав явні не-нульові координати (вибрані через діалог геокодування) —
            // використовуємо їх без повторного геокодування, щоб уникнути перезапису правильних даних
            const explicitCoords = req.body.location?.coordinates;
            const hasExplicitCoords = Array.isArray(explicitCoords) &&
                explicitCoords.length === 2 &&
                !isNaN(explicitCoords[0]) && !isNaN(explicitCoords[1]) &&
                !(explicitCoords[0] === 0 && explicitCoords[1] === 0);
            
            if (hasExplicitCoords) {
                console.log('✅ Використано координати з frontend:', explicitCoords);
            } else {
                console.log('🔍 Спроба геокодування адреси...');
                const geocodedLocation = await geocodeAddress(req.body.address);
                
                if (geocodedLocation) {
                    locationData = geocodedLocation;
                    console.log('✅ Використано геокодовані координати:', geocodedLocation.coordinates);
                } else if (!req.body.location || !req.body.location.coordinates) {
                    console.warn('⚠️ Геокодування не вдалося і координати не надані вручну');
                }
            }
        }
        
        // 🏷️ АВТОМАТИЧНА ГЕНЕРАЦІЯ QR КОДУ — não gera para números municipais ainda
        // pendentes ("PENDENTE-..."), só quando o número real for atribuído (via PUT depois)
        const municipalNumber = req.body.municipalNumber || '';
        const isPendingMunicipalNumber = municipalNumber.startsWith('PENDENTE-');
        const qrCode = isPendingMunicipalNumber
            ? null
            : (municipalNumber
                ? `LIFT-${municipalNumber.toUpperCase().replace(/\s+/g, '-')}`
                : `LIFT-${Date.now().toString(36).toUpperCase()}`);

        console.log('🏷️ Згенеровано QR код:', qrCode || '(pendente — sem número municipal real)');
        
        // 🏛️ АВТОМАТИЧНЕ ВИЗНАЧЕННЯ МУНІЦИПАЛІТЕТУ
        let municipalityData = null;
        
        // Спочатку перевіряємо чи є окреме поле postalCode (з форми)
        let postalCodeToCheck = req.body.postalCode;
        
        // Якщо окреме поле не заповнене - шукаємо в адресі
        if (!postalCodeToCheck && req.body.address) {
            // Якщо address - об'єкт, беремо postcode
            if (typeof req.body.address === 'object' && req.body.address.postcode) {
                postalCodeToCheck = req.body.address.postcode;
            } 
            // Якщо address - строка, шукаємо поштовий код в строці
            else if (typeof req.body.address === 'string') {
                const postalCodeMatch = req.body.address.match(/(\d{4})-?\d{3}/);
                if (postalCodeMatch) {
                    postalCodeToCheck = postalCodeMatch[1]; // Тільки перші 4 цифри
                }
            }
        }
        
        // Якщо postalCode має формат XXXX-XXX - витягуємо перші 4 цифри
        if (postalCodeToCheck && postalCodeToCheck.includes('-')) {
            postalCodeToCheck = postalCodeToCheck.split('-')[0];
        }
        
        if (postalCodeToCheck) {
            console.log('🏛️ Визначення муніципалітету за поштовим кодом:', postalCodeToCheck);
            try {
                // Завантажуємо муніципалітети з урахуванням DB override (cache)
                await loadMunicipalitiesWithOverrides();

                // O(1) lookup via prefix index
                const municipality = getMunicipalityByPostalPrefix(postalCodeToCheck);
                
                if (municipality) {
                    municipalityData = {
                        id: municipality.id,
                        name: municipality.name,
                        distrito: municipality.distrito,
                        email: municipality.email,
                        phone: municipality.phone,
                        website: municipality.website,
                        distance_km: municipality.distance_km,
                        notified: false, // Буде встановлено в true після відправки email
                        notification_history: []
                    };
                    
                    console.log('✅ Визначено муніципалітет:', municipality.name);
                } else {
                    console.warn('⚠️ Муніципалітет не знайдено для поштового коду:', postalCodeToCheck);
                }
            } catch (error) {
                console.error('❌ Помилка визначення муніципалітету:', error);
            }
        } else {
            console.warn('⚠️ Поштовий код не знайдено ні в полі postalCode, ні в адресі');
        }
        
        // Підготовка даних для збереження
        const liftData = { ...req.body };

        // 🔄 НОРМАЛІЗАЦІЯ enum: driveType та doorType (legacy display text → DB code)
        const DRIVE_MAP_US = {
            'hydraulic': 'hydraulic', 'hydraulic': 'hydraulic',
            'traction_mrl': 'traction_mrl', 'traction_mrl': 'traction_mrl',
            'traction_mr': 'traction', 'traction': 'traction',
            'screw': 'platform', 'platform': 'platform', 'platform': 'platform',
            'goods': 'goods', 'freight': 'goods',
            'канатний (з машинним залом)': 'traction',
            'гвинтовий': 'platform',
            'платформний': 'platform',
            'вантажний': 'goods'
        };
        const DOOR_MAP_US = {
            'automatic_2panel': 'automatic', 'automatic_4panel': 'automatic',
            'telescopic': 'automatic', 'automatic': 'automatic',
            'semiautomatic': 'swing', 'swing': 'swing', 'swing': 'swing',
            'manual': 'gate', 'gate': 'gate',
            'автоматичні (2-стулкові)': 'automatic',
            'автоматичні (4-стулкові)': 'automatic',
            'автоматичні (4-стулкові / телескопічні)': 'automatic',
            'телескопічні': 'automatic',
            'напівавтоматичні': 'swing',
            'напівавтоматичні / розпашні': 'swing',
            'розпашні': 'swing',
            'ручні': 'gate',
            'ручні (ґрати)': 'gate'
        };
        if (liftData.driveType) {
            const norm = DRIVE_MAP_US[liftData.driveType.toLowerCase()];
            if (norm) liftData.driveType = norm;
        }
        if (liftData.doorType) {
            const norm = DOOR_MAP_US[liftData.doorType.toLowerCase()];
            if (norm) liftData.doorType = norm;
        }
        
        // 📮 Перетворюємо postalCode в address.zipCode для сумісності з моделлю
        if (liftData.postalCode) {
            if (!liftData.address || typeof liftData.address === 'string') {
                // Якщо address - рядок, розбиваємо на структуру
                liftData.address = {
                    street: liftData.address || '',
                    city: '',
                    zipCode: liftData.postalCode,
                    country: 'Portugal'
                };
            } else {
                // Якщо address - об'єкт, додаємо zipCode
                liftData.address.zipCode = liftData.postalCode;
            }
            // Видаляємо окреме поле postalCode після копіювання
            delete liftData.postalCode;
        }
        
        // 🏙️ Якщо city порожній — заповнюємо з геокодування або муніципалітету
        if (liftData.address && typeof liftData.address === 'object' && !liftData.address.city) {
            if (locationData && locationData.city) {
                liftData.address.city = locationData.city;
                console.log('🏙️ City from geocoding:', locationData.city);
            } else if (municipalityData && municipalityData.name) {
                liftData.address.city = municipalityData.name;
                console.log('🏙️ City from municipality:', municipalityData.name);
            }
        }
        // Прибираємо city з locationData (це GeoJSON, там не потрібно)
        if (locationData && locationData.city) {
            locationData = { type: locationData.type, coordinates: locationData.coordinates };
        }
        
        // 🔍 ПЕРЕВІРКА: чи існує ліфт з таким municipalNumber?
        const { ObjectId } = require('mongodb');
        
        // Шукаємо існуючий ліфт за municipalNumber
        const existingLift = await db.collection('lifts').findOne({ 
            municipalNumber: liftData.municipalNumber 
        });
        
        let result;
        let message;
        
        if (existingLift) {
            // ♻️ ОНОВЛЕННЯ існуючого ліфта
            console.log('♻️ Оновлення існуючого ліфта:', existingLift._id);
            
            // Зберігаємо city якщо він вже є і новий порожній
            if (existingLift.address?.city && liftData.address && !liftData.address.city) {
                liftData.address.city = existingLift.address.city;
            }
            
            const updateData = {
                ...liftData,
                qrCode: existingLift.qrCode || qrCode, // Зберігаємо старий QR або створюємо новий
                location: locationData,
                municipality: municipalityData || existingLift.municipality,
                createdAt: existingLift.createdAt, // Зберігаємо оригінальну дату створення
                createdBy: existingLift.createdBy, // Зберігаємо оригінального автора
                updatedAt: new Date().toISOString(),
                updatedBy: req.user.username
            };
            
            await db.collection('lifts').updateOne(
                { _id: existingLift._id },
                { $set: updateData }
            );
            
            message = 'Elevador atualizado com sucesso';
            result = {
                _id: existingLift._id,
                ...updateData
            };
        } else {
            // ➕ СТВОРЕННЯ нового ліфта
            console.log('➕ Створення нового ліфта з municipalNumber:', liftData.municipalNumber);
            
            const newLift = {
                ...liftData,
                qrCode: qrCode, // ✅ QR код генерується автоматично
                location: locationData, // Використовуємо геокодовані координати або manual
                municipality: municipalityData, // 🏛️ Дані муніципалітету
                createdAt: new Date().toISOString(),
                createdBy: req.user.username,
                updatedAt: new Date().toISOString()
            };
            
            const insertResult = await db.collection('lifts').insertOne(newLift);
            
            message = 'Elevador criado com sucesso';
            result = {
                _id: insertResult.insertedId,
                ...newLift
            };
        }
        
        // ─────────────────────────────────────────────────────
        // 👤 AUTO-CREATE CLIENT USER + надіслати запрошення
        // ─────────────────────────────────────────────────────
        let newClientInfo = null;
        const clientEmail = (liftData.clientEmail || '').trim().toLowerCase();

        if (clientEmail) {
            const existingClientUser = await db.collection('users').findOne({
                email: clientEmail
            });

            if (!existingClientUser) {
                // Генеруємо надійний пароль: 6 random digits + 2 uppercase + special
                const rawPassword =
                    Math.random().toString(36).slice(2, 6).toUpperCase() +
                    Math.floor(1000 + Math.random() * 9000) +
                    ['!', '@', '#', '$'][Math.floor(Math.random() * 4)];

                const hashedPassword = await bcrypt.hash(rawPassword, 10);

                const nameParts = (liftData.clientName || '').trim().split(/\s+/);
                // Generate a unique username: try base, then base2, base3, ...
                const baseUsername = clientEmail.split('@')[0].replace(/[^a-z0-9_.-]/gi, '_');
                let candidateUsername = baseUsername;
                let usernameAttempt = 1;
                while (await db.collection('users').findOne({ username: candidateUsername })) {
                    usernameAttempt++;
                    candidateUsername = `${baseUsername}${usernameAttempt}`;
                }
                const newClientDoc = {
                    email: clientEmail,
                    username: candidateUsername,
                    firstName: nameParts[0] || '',
                    lastName: nameParts.slice(1).join(' ') || '',
                    phone: liftData.clientPhone || '',
                    password: hashedPassword,
                    role: 'client',
                    isActive: true,
                    status: 'offline',
                    createdAt: new Date().toISOString(),
                    createdBy: req.user.username,
                    invitedFromLift: result._id ? String(result._id) : null
                };

                const insertedClient = await db.collection('users').insertOne(newClientDoc);

                // Прив'язуємо клієнта до ліфта (поле client = ObjectId)
                const { ObjectId: ObjId } = require('mongodb');
                await db.collection('lifts').updateOne(
                    { _id: result._id },
                    { $set: { client: insertedClient.insertedId } }
                );
                result.client = insertedClient.insertedId;

                newClientInfo = {
                    email: clientEmail,
                    password: rawPassword,
                    created: true
                };

                console.log(`👤 Novo cliente criado automaticamente: ${clientEmail}`);

                // 📧 Відправляємо запрошення ТІЛЬКИ якщо адмін увімкнув цю опцію
                const shouldSendEmail = liftData.sendAccessEmail === true;

                if (shouldSendEmail) {
                    const siteBase = process.env.SITE_URL ||
                        `${req.protocol}://${req.headers.host}`;

                    // Знаходимо всі ліфти цього клієнта (включаючи щойно доданий)
                    const clientLifts = await db.collection('lifts').find({
                        $or: [
                            { clientEmail: clientEmail },
                            { 'clientEmail': clientEmail },
                            { client: insertedClient.insertedId }
                        ]
                    }).toArray();

                    const liftListHtml = clientLifts.length > 0
                        ? clientLifts.map(l => {
                            const addr = typeof l.address === 'object'
                                ? [l.address.street, l.address.zipCode, l.address.city].filter(Boolean).join(', ')
                                : (l.address || '—');
                            return `<div class="lift-box">🛗 <strong>Elevador:</strong> ${l.municipalNumber || '—'}<br>📍 <strong>Morada:</strong> ${addr}</div>`;
                          }).join('\n')
                        : `<div class="lift-box">🛗 <strong>Elevador registado:</strong> ${liftData.municipalNumber || '—'}<br>📍 <strong>Morada:</strong> ${typeof liftData.address === 'object' ? [liftData.address.street, liftData.address.zipCode, liftData.address.city].filter(Boolean).join(', ') : (liftData.address || '—')}</div>`;

                    const inviteHtml = `<!DOCTYPE html>
<html lang="pt">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{font-family:Arial,sans-serif;background:#f4f4f4;margin:0;padding:0}
  .wrap{max-width:600px;margin:30px auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.12)}
  .header{background:linear-gradient(135deg,#1a237e,#1565c0);padding:32px 30px;text-align:center;color:#fff}
  .header h1{margin:0;font-size:26px;letter-spacing:1px}
  .header p{margin:6px 0 0;font-size:14px;opacity:.85}
  .body{padding:32px 30px}
  .body h2{color:#1a237e;font-size:20px;margin-top:0}
  .creds{background:#e8f0fe;border-left:4px solid #1565c0;border-radius:6px;padding:18px 22px;margin:20px 0}
  .creds p{margin:6px 0;font-size:15px}
  .creds strong{color:#1a237e}
  .creds code{background:#fff;padding:3px 8px;border-radius:4px;font-size:15px;letter-spacing:1px;border:1px solid #c5cae9}
  .btn{display:inline-block;background:#1565c0;color:#fff!important;text-decoration:none;padding:13px 32px;border-radius:6px;font-size:15px;font-weight:bold;margin-top:20px}
  .footer{background:#f8f9fa;padding:18px 30px;text-align:center;font-size:12px;color:#888}
  .lift-box{background:#f0f4ff;border:1px solid #c5cae9;border-radius:6px;padding:14px 18px;margin:10px 0;font-size:14px}
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <h1>🏢 FestLift</h1>
    <p>Plataforma de Gestão de Elevadores</p>
  </div>
  <div class="body">
    <h2>Bem-vindo(a)${newClientDoc.firstName ? ', ' + newClientDoc.firstName : ''}!</h2>
    <p>A sua empresa foi registada na plataforma <strong>FestLift</strong> como cliente de manutenção de elevadores.</p>
    <p>O seu acesso à plataforma foi criado automaticamente. Pode acompanhar o estado dos seus elevadores, consultar relatórios e criar pedidos de serviço.</p>

    ${liftListHtml}

    <div class="creds">
      <p>🔐 <strong>Os seus dados de acesso:</strong></p>
      <p><strong>Email:</strong> <code>${clientEmail}</code></p>
      <p>A sua palavra-passe temporária será comunicada pelo administrador da conta.</p>
    </div>

    <p style="font-size:13px;color:#e53935;font-weight:bold">⚠️ Por razões de segurança, altere a sua palavra-passe após o primeiro login.</p>

    <a href="${siteBase}/pages/auth/login.html" class="btn">Entrar na plataforma →</a>
  </div>
  <div class="footer">
    FestLift Portugal &bull; Este email foi gerado automaticamente. Não responda a este endereço.
  </div>
</div>
</body>
</html>`;

                    if (!SEND_WELCOME_EMAILS) {
                        console.log(`📭 [DEV] Email de boas-vindas não enviado para ${clientEmail} — SEND_WELCOME_EMAILS desativado`);
                        newClientInfo.emailSent = false;
                        newClientInfo.emailSkipped = true;
                    } else {
                        try {
                            await emailService.sendEmail(
                                clientEmail,
                                '🏢 FestLift — Bem-vindo(a)! Os seus dados de acesso',
                                inviteHtml
                            );
                            console.log(`✅ Convite enviado para: ${clientEmail}`);
                            newClientInfo.emailSent = true;
                        } catch (emailErr) {
                            console.warn(`⚠️ Falha ao enviar convite para ${clientEmail}:`, emailErr.message);
                            newClientInfo.emailSent = false;
                            newClientInfo.emailError = emailErr.message;
                        }
                    }
                } else {
                    console.log(`📭 Convite NÃO enviado para ${clientEmail} (sendAccessEmail=false)`);
                    newClientInfo.emailSent = false;
                    newClientInfo.emailSkipped = true;
                }
            } else {
                // Utilizador já existe — só garante que o lift.client aponta para ele
                if (!result.client) {
                    const { ObjectId: ObjId } = require('mongodb');
                    await db.collection('lifts').updateOne(
                        { _id: result._id },
                        { $set: { client: existingClientUser._id } }
                    );
                    result.client = existingClientUser._id;
                }
                console.log(`ℹ️ Utilizador já existe para email ${clientEmail} — sem convite enviado`);
            }
        }
        // ─────────────────────────────────────────────────────

        res.json({
            success: true,
            message: message,
            data: result,
            newClient: newClientInfo
        });
    } catch (error) {
        console.error('❌ Erro ao criar elevador:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao criar elevador'
        });
    }
});

// 🔒 Verifica se um cliente tem acesso a este elevador (por ObjectId ou email)
function hasClientAccessToLift(lift, req) {
    const clientId = (req.user.id || req.user.userId || '').toString();
    const liftClientId = lift.client ? lift.client.toString() : null;
    const clientEmail = req.user.email ? req.user.email.toLowerCase() : null;
    const liftClientEmail = lift.clientEmail ? lift.clientEmail.toLowerCase() : null;
    return (clientId && liftClientId && liftClientId === clientId)
        || (clientEmail && liftClientEmail && liftClientEmail === clientEmail);
}

// Calcula qual o nível de visita (mensal/trimestral/anual/pré-OI) está em falta
// para um elevador, para pré-selecionar o checklist certo em vez do técnico ter
// de escolher manualmente. Cada nível superior acumula os itens dos inferiores
// (ver INSPECTION_TEMPLATES: annual = [...QUARTERLY_EXTRA, ...ANNUAL_EXTRA]),
// por isso basta devolver o nível mais alto em atraso.
async function computeDueVisitType(liftId, lift) {
    const MAINT_DAYS = parseInt(process.env.MANUT_INTERVAL_DAYS || '30');
    const QUARTERLY_DAYS = 90;
    const SEMESTRAL_DAYS = 182;
    const ANNUAL_DAYS = 365;
    const PRE_INSPECTION_LEAD_DAYS = 60; // antecedência para preparar a OI oficial

    const rows = await db.collection('inspections').aggregate([
        { $match: {
            liftId: liftId.toString(),
            visitType: { $in: ['maintenance', 'Manutenção', 'manutencao', 'quarterly', 'semestral', 'annual'] }
        }},
        { $sort: { data: -1 } },
        { $group: { _id: '$visitType', lastDate: { $first: '$data' } } }
    ]).toArray();

    const lastByType = {};
    rows.forEach(r => {
        const key = /manu/i.test(r._id) ? 'maintenance' : r._id;
        const d = new Date(r.lastDate);
        if (!lastByType[key] || d > lastByType[key]) lastByType[key] = d;
    });

    const daysSince = d => d ? Math.floor((Date.now() - d.getTime()) / 86400000) : null;

    // A OI oficial (DL 320/2002) tem prioridade — sugere pré-inspeção se a data
    // da próxima inspeção periódica estiver próxima ou já ultrapassada.
    const nextOI = lift && lift.nextInspectionDate ? new Date(lift.nextInspectionDate) : null;
    if (nextOI && !isNaN(nextOI.getTime())) {
        const daysToOI = Math.floor((nextOI.getTime() - Date.now()) / 86400000);
        if (daysToOI <= PRE_INSPECTION_LEAD_DAYS) {
            return { visitType: 'pre_inspection', reason: daysToOI < 0 ? 'oi_vencida' : 'oi_proxima' };
        }
    }

    const annualDays = daysSince(lastByType.annual);
    if (annualDays === null || annualDays > ANNUAL_DAYS) {
        return { visitType: 'annual', reason: annualDays === null ? 'nunca_feita' : 'atrasada' };
    }

    const semestralDays = daysSince(lastByType.semestral);
    if (semestralDays === null || semestralDays > SEMESTRAL_DAYS) {
        return { visitType: 'semestral', reason: semestralDays === null ? 'nunca_feita' : 'atrasada' };
    }

    const quarterlyDays = daysSince(lastByType.quarterly);
    if (quarterlyDays === null || quarterlyDays > QUARTERLY_DAYS) {
        return { visitType: 'quarterly', reason: quarterlyDays === null ? 'nunca_feita' : 'atrasada' };
    }

    const maintDays = daysSince(lastByType.maintenance);
    if (maintDays === null || maintDays > MAINT_DAYS) {
        return { visitType: 'maintenance', reason: maintDays === null ? 'nunca_feita' : 'atrasada' };
    }

    return { visitType: 'maintenance', reason: 'em_dia' };
}

// GET /api/lifts/:id/municipality — contactos da câmara municipal do elevador (só leitura: nome, email, telefone).
// Para o cliente poder contactar a câmara por conta própria; usa os dados atuais (com overrides), não a cópia gravada no elevador.
app.get('/api/lifts/:id/municipality', authenticateToken, requireRole('client', 'admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });
        if (!isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'ID inválido' });
        }
        const { ObjectId } = require('mongodb');
        const lift = await db.collection('lifts').findOne(
            { _id: new ObjectId(req.params.id) },
            { projection: { client: 1, clientEmail: 1, municipality: 1, address: 1 } }
        );
        if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        if (req.user.role === 'client' && !hasClientAccessToLift(lift, req)) {
            return res.status(403).json({ success: false, message: 'Sem permissões para este elevador' });
        }

        const { municipalities } = await loadMunicipalitiesWithOverrides();
        let municipality = null;
        const savedId = lift.municipality && lift.municipality.id;
        if (savedId) municipality = municipalities.find(m => String(m.id) === String(savedId)) || null;
        if (!municipality) {
            const zipPrefix = String((lift.address && lift.address.zipCode) || '').split('-')[0];
            if (zipPrefix) municipality = getMunicipalityByPostalPrefix(zipPrefix);
        }
        if (!municipality) return res.json({ success: true, data: null });

        res.json({
            success: true,
            data: {
                name: municipality.name,
                email: (municipality.lift_department && municipality.lift_department.email) || municipality.email || null,
                phone: municipality.phone || null
            }
        });
    } catch (error) {
        console.error('❌ Erro ao obter contactos da câmara:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

app.get('/api/lifts/:id', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível.' });
        const { ObjectId } = require('mongodb');
        let liftId;
        try { liftId = new ObjectId(req.params.id); } catch (e) {
            return res.status(400).json({ success: false, message: 'ID de elevador inválido' });
        }
        const lift = await db.collection('lifts').findOne({ _id: liftId });
        
        if (!lift) {
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        // 🔄 Підтягуємо дані клієнта
        let liftWithClient = { ...lift };
        if (lift.client) {
            try {
                const client = await db.collection('users').findOne({
                    _id: new ObjectId(lift.client)
                });
                if (client) {
                    liftWithClient.client = {
                        _id: client._id,
                        email: client.email,
                        username: client.username,
                        firstName: client.firstName,
                        lastName: client.lastName,
                        phone: client.phone
                    };
                }
            } catch (err) {
                console.error(`⚠️ Не вдалося знайти клієнта ${lift.client}:`, err.message);
            }
        }
        
        // 🔐 ПЕРЕВІРКА ПРАВ ДОСТУПУ
        if (req.user.role === 'client') {
            const clientId = (req.user.id || req.user.userId || '').toString();
            const liftClientId = lift.client ? lift.client.toString() : null;
            const clientEmail = req.user.email ? req.user.email.toLowerCase() : null;
            const liftClientEmail = lift.clientEmail ? lift.clientEmail.toLowerCase() : null;
            const hasAccess = (clientId && liftClientId && liftClientId === clientId)
                || (clientEmail && liftClientEmail && liftClientEmail === clientEmail);
            if (!hasAccess) {
                console.warn(`⚠️ Клієнт ${req.user.username} намагається отримати чужий ліфт ${liftId}`);
                return res.status(403).json({
                    success: false,
                    message: 'Sem acesso a este elevador'
                });
            }
        }
        
        if (req.user.role === 'technician') {
            // Технік має доступ або через активне завдання, або через нещодавній успішний QR scan цього ліфта.
            const techId = (req.user.id || req.user.userId || '').toString();
            const techActor = req.user.username || req.user.email || techId;
            const recentScanSince = new Date(Date.now() - 12 * 60 * 60 * 1000);

            const [activeTaskAccess, recentQrAccess] = await Promise.all([
                db.collection('requests').findOne({
                    liftId: liftId.toString(),
                    technician: techId,
                    status: { $in: ['pending', 'in_progress', 'assigned'] }
                }),
                db.collection('qr_scans').findOne({
                    liftId: liftId.toString(),
                    referenceType: 'lift',
                    scannedAt: { $gte: recentScanSince },
                    $or: [
                        { userId: techId },
                        { username: techActor },
                        { scannedBy: techActor }
                    ]
                })
            ]);

            if (!activeTaskAccess && !recentQrAccess) {
                console.warn(`⚠️ Технік ${req.user.username || req.user.email || techId} намагається отримати ліфт ${liftId} без завдання або QR scan`);
                return res.status(403).json({
                    success: false,
                    message: 'Sem tarefa ativa ou leitura QR recente para este elevador'
                });
            }
        }
        
        // 🗓️ Nível de visita em falta (mensal/trimestral/anual/pré-OI) — não bloqueia
        // a resposta principal do elevador se falhar.
        try {
            const due = await computeDueVisitType(liftId, liftWithClient);
            liftWithClient.dueVisitType = due.visitType;
            liftWithClient.dueVisitReason = due.reason;
        } catch (dueErr) {
            console.warn('⚠️ Não foi possível calcular o nível de visita em falta:', dueErr.message);
        }

        res.json({
            success: true,
            data: liftWithClient  // 🔧 Консистентна структура відповіді (data замість lift)
        });
    } catch (error) {
        console.error('❌ Erro ao obter elevador:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter elevador'
        });
    }
});

// GET /api/lifts/:id/history - історія обслуговування ліфта
app.get('/api/lifts/:id/history', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);

        const lift = await db.collection('lifts').findOne({ _id: liftId });
        if (!lift) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        // 🔐 Перевірка прав доступу
        if (req.user.role === 'client' && !hasClientAccessToLift(lift, req)) {
            return res.status(403).json({ success: false, message: 'Sem acesso a este elevador' });
        }

        if (req.user.role === 'technician') {
            // Технік має доступ або через активне завдання, або через нещодавній успішний QR scan цього ліфта.
            const techId = (req.user.id || req.user.userId || '').toString();
            const techActor = req.user.username || req.user.email || techId;
            const recentScanSince = new Date(Date.now() - 12 * 60 * 60 * 1000);
            const [activeTaskAccess, recentQrAccess] = await Promise.all([
                db.collection('requests').findOne({
                    liftId: liftId.toString(),
                    technician: techId,
                    status: { $in: ['pending', 'in_progress', 'assigned'] }
                }),
                db.collection('qr_scans').findOne({
                    liftId: liftId.toString(),
                    referenceType: 'lift',
                    scannedAt: { $gte: recentScanSince },
                    $or: [{ userId: techId }, { username: techActor }, { scannedBy: techActor }]
                })
            ]);
            if (!activeTaskAccess && !recentQrAccess) {
                return res.status(403).json({ success: false, message: 'Sem tarefa ativa ou leitura QR recente para este elevador' });
            }
        }

        const pickBestTechnicianName = (...candidates) => {
            for (const candidate of candidates) {
                const value = String(candidate || '').replace(/\s+/g, ' ').trim();
                if (!value) continue;
                if (value.toLowerCase() === 'unknown') continue;
                return value;
            }
            return '';
        };

        // Збираємо inspectionHistory з самого ліфта
        const inspections = (lift.inspectionHistory || []).map(entry => ({
            date: entry.date,
            type: entry.reportType || 'inspection',
            description: entry.notes || '',
            technician: pickBestTechnicianName(
                entry.inspectorName,
                entry.inspector,
                entry.technicianName,
                entry.technician
            ),
            status: entry.status === 'passed' ? 'completed' : (entry.status === 'failed' ? 'failed' : 'conditional')
        }));

        // Збираємо завершені запити на обслуговування з колекції requests
        const completedRequests = await db.collection('requests').find({
            liftId: liftId.toString(),
            status: { $in: ['completed', 'done', 'closed'] }
        }).toArray();

        const requestHistory = completedRequests.map(req => ({
            date: req.completedAt || req.updatedAt || req.createdAt,
            type: req.type || req.requestType || 'maintenance',
            description: req.description || req.title || '',
            technician: pickBestTechnicianName(
                req.technicianName,
                req.technician?.name,
                `${req.technician?.firstName || ''} ${req.technician?.lastName || ''}`,
                req.assignedTo?.name,
                `${req.assignedTo?.firstName || ''} ${req.assignedTo?.lastName || ''}`,
                req.updatedByName,
                req.updatedBy
            ),
            status: 'completed'
        }));

        // Об'єднуємо і сортуємо за датою (новіші спочатку)
        const history = [...inspections, ...requestHistory].sort(
            (a, b) => new Date(b.date) - new Date(a.date)
        );

        res.json({ success: true, data: history });
    } catch (error) {
        console.error('❌ Помилка отримання історії ліфта:', error);
        res.status(500).json({ success: false, message: 'Erro ao obter histórico de manutenção' });
    }
});

// PUT /api/lifts/:id - оновлення ліфта
app.put('/api/lifts/:id', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível.' });
        const { ObjectId } = require('mongodb');
        let liftId;
        try { liftId = new ObjectId(req.params.id); } catch (e) {
            return res.status(400).json({ success: false, message: 'ID de elevador inválido' });
        }
        // 🔐 ПЕРЕВІРКА ПРАВ ДОСТУПУ
        const lift = await db.collection('lifts').findOne({ _id: liftId });
        
        if (!lift) {
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        // Клієнт може оновлювати тільки свої ліфти
        if (req.user.role === 'client' && !hasClientAccessToLift(lift, req)) {
            console.warn(`⚠️ Клієнт ${req.user.username} намагається оновити чужий ліфт ${liftId}`);
            return res.status(403).json({
                success: false,
                message: 'Sem permissões para atualizar este elevador'
            });
        }
        
        // Технік не може редагувати ліфти
        if (req.user.role === 'technician') {
            console.warn(`⚠️ Технік ${req.user.username} намагається оновити ліфт ${liftId}`);
            return res.status(403).json({
                success: false,
                message: 'Os técnicos não podem editar elevadores'
            });
        }
        
        // 🔒 Клієнт може змінювати лише контактні поля свого ліфта (решта — тільки admin/dispatcher).
        // Інакше через maintenanceContract/nif/moloniCode/clientEmail можна читати чужі файли, рахунки та перепризначати акаунти.
        const CLIENT_EDITABLE_LIFT_FIELDS = ['intercomCode', 'contactPerson', 'clientPhone'];
        if (req.user.role === 'client') {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            req.body = {};
            for (const key of CLIENT_EDITABLE_LIFT_FIELDS) {
                if (typeof body[key] === 'string') req.body[key] = body[key].trim().slice(0, 200);
            }
        }

        console.log('📝 PUT /api/lifts/:id - Отримані дані:', {
            clientName: req.body.clientName,
            clientEmail: req.body.clientEmail,
            clientPhone: req.body.clientPhone,
            intercomCode: req.body.intercomCode,
            contactPerson: req.body.contactPerson,
            address: req.body.address
        });

        const updateValidationErrors = [];
        const liftSubtype = req.body.liftSubtype || lift.liftSubtype || 'public';
        const municipalNumber = (req.body.municipalNumber || '').trim();
        const existingMunicipalNumber = String(lift.municipalNumber || '').trim();
        const effectiveMunicipalNumber = municipalNumber || existingMunicipalNumber;

        if (liftSubtype === 'public') {
            if (!effectiveMunicipalNumber) {
                updateValidationErrors.push('Муніципальний номер обов\'язковий');
            }
        } else if (!municipalNumber) {
            const prefix = liftSubtype === 'home' ? 'HOME' : 'PLAT';
            req.body.municipalNumber = `${prefix}-${Date.now().toString(36).toUpperCase()}`;
            console.log(`🏠 Auto-generated internal ID on update for ${liftSubtype}: ${req.body.municipalNumber}`);
        }

        if (updateValidationErrors.length > 0) {
            return res.status(400).json({
                success: false,
                message: 'Erro de validação',
                errors: updateValidationErrors
            });
        }

        // 🏷️ Placeholder pendente ("PENDENTE-...") que agora recebeu um número real —
        // gera o QR code pela primeira vez (só se ainda não tinha nenhum QR).
        const wasPending = existingMunicipalNumber.startsWith('PENDENTE-');
        const nowReal = municipalNumber && !municipalNumber.startsWith('PENDENTE-');
        if (wasPending && nowReal && !lift.qrCode) {
            req.body.qrCode = `LIFT-${municipalNumber.toUpperCase().replace(/\s+/g, '-')}`;
            console.log('🏷️ Número municipal preenchido — QR code gerado agora:', req.body.qrCode);
        }

        // 🌍 ГЕОКОДУВАННЯ: якщо адреса змінилась, перераховуємо координати
        let updateData = {
            ...req.body,
            updatedAt: new Date().toISOString(),
            updatedBy: req.user.username
        };

        // Захист: ці поля НЕ перезаписуються через PUT (тільки через спеціальні ендпоінти)
        delete updateData.inspectionHistory;
        delete updateData.interventionHistory;
        delete updateData.photos;
        delete updateData.chat;
        // 🔒 Захист від mass-assignment: власність та ідентичність не редагуються через загальний PUT
        delete updateData._id;
        delete updateData.id;
        delete updateData.client;
        delete updateData.clientId;
        delete updateData.createdAt;
        delete updateData.createdBy;
        // nextMaintenance НЕ зберігається — обчислюється динамічно як lastMaintenance + 1 місяць
        delete updateData.nextMaintenance;
        if (req.user.role === 'client') {
            // авто-згенеровані municipalNumber/qrCode вище теж не мають потрапляти в запис клієнта
            for (const key of Object.keys(updateData)) {
                if (!CLIENT_EDITABLE_LIFT_FIELDS.includes(key) && key !== 'updatedAt' && key !== 'updatedBy') delete updateData[key];
            }
        }

        // 🔄 НОРМАЛІЗАЦІЯ enum: driveType та doorType (legacy display text → DB code)
        const DRIVE_MAP_PUT = {
            'hydraulic': 'hydraulic', 'hydraulic': 'hydraulic',
            'traction_mrl': 'traction_mrl', 'traction_mrl': 'traction_mrl',
            'traction_mr': 'traction', 'traction': 'traction',
            'screw': 'platform', 'platform': 'platform', 'platform': 'platform',
            'goods': 'goods', 'freight': 'goods',
            'канатний (з машинним залом)': 'traction',
            'гвинтовий': 'platform',
            'платформний': 'platform',
            'вантажний': 'goods'
        };
        const DOOR_MAP_PUT = {
            'automatic_2panel': 'automatic', 'automatic_4panel': 'automatic',
            'telescopic': 'automatic', 'automatic': 'automatic',
            'semiautomatic': 'swing', 'swing': 'swing', 'swing': 'swing',
            'manual': 'gate', 'gate': 'gate',
            'автоматичні (2-стулкові)': 'automatic',
            'автоматичні (4-стулкові)': 'automatic',
            'автоматичні (4-стулкові / телескопічні)': 'automatic',
            'телескопічні': 'automatic',
            'напівавтоматичні': 'swing',
            'напівавтоматичні / розпашні': 'swing',
            'розпашні': 'swing',
            'ручні': 'gate',
            'ручні (ґрати)': 'gate'
        };
        if (updateData.driveType) {
            const norm = DRIVE_MAP_PUT[updateData.driveType.toLowerCase()];
            if (norm) updateData.driveType = norm;
        }
        if (updateData.doorType) {
            const norm = DOOR_MAP_PUT[updateData.doorType.toLowerCase()];
            if (norm) updateData.doorType = norm;
        }
        
        if (req.body.address) {
            // Якщо frontend вже надав явні координати — використовуємо їх без геокодування
            const explicitCoords = req.body.location?.coordinates;
            if (Array.isArray(explicitCoords) && explicitCoords.length === 2 &&
                    !isNaN(explicitCoords[0]) && !isNaN(explicitCoords[1])) {
                console.log('✅ Використано координати з frontend:', explicitCoords);
                // updateData.location вже встановлено через ...req.body
            } else {
                console.log('🔍 Адреса змінена, виконуємо геокодування...');
                const geocodedLocation = await geocodeAddress(req.body.address);

                if (geocodedLocation) {
                    updateData.location = geocodedLocation;
                    console.log('✅ Оновлено координати:', geocodedLocation.coordinates);
                } else {
                    console.warn('⚠️ Геокодування не вдалося, координати залишаються без змін');
                }
            }
        } else if (req.body.location?.coordinates) {
            // Запит лише з location (без address) — наприклад, переміщення маркера з мапи
            console.log('✅ Оновлено координати маркера:', req.body.location.coordinates);
        }

        // ─────────────────────────────────────────────────────
        // 👤 AUTO-FIND/CREATE CLIENT USER при зміні clientEmail
        // ─────────────────────────────────────────────────────
        let newClientInfo = null;
        const _putClientEmail = (req.body.clientEmail || '').trim().toLowerCase();
        if (_putClientEmail) {
            const existingClientUser = await db.collection('users').findOne({ email: _putClientEmail });
            if (existingClientUser) {
                // Знайдений існуючий акаунт — прив'язуємо ліфт до нього
                updateData.client = existingClientUser._id;
                // Синхронізуємо clientEmail з фактичним email акаунту (уникаємо застарілих даних)
                updateData.clientEmail = existingClientUser.email.toLowerCase();
                console.log(`👤 Клієнт знайдений: ${_putClientEmail} (${existingClientUser._id})`);
            } else {
                // Новий email — створюємо акаунт клієнта автоматично
                const rawPassword =
                    Math.random().toString(36).slice(2, 6).toUpperCase() +
                    Math.floor(1000 + Math.random() * 9000) +
                    ['!', '@', '#', '$'][Math.floor(Math.random() * 4)];
                const hashedPassword = await bcrypt.hash(rawPassword, 10);
                const nameParts = (req.body.clientName || '').trim().split(/\s+/);
                const baseUsername = _putClientEmail.split('@')[0].replace(/[^a-z0-9_.-]/gi, '_');
                let candidateUsername = baseUsername;
                let usernameAttempt = 1;
                while (await db.collection('users').findOne({ username: candidateUsername })) {
                    usernameAttempt++;
                    candidateUsername = `${baseUsername}${usernameAttempt}`;
                }
                const newClientDoc = {
                    email: _putClientEmail,
                    username: candidateUsername,
                    firstName: nameParts[0] || '',
                    lastName: nameParts.slice(1).join(' ') || '',
                    phone: req.body.clientPhone || '',
                    password: hashedPassword,
                    role: 'client',
                    isActive: true,
                    status: 'offline',
                    createdAt: new Date().toISOString(),
                    createdBy: req.user.username,
                    invitedFromLift: liftId.toString()
                };
                const insertedClient = await db.collection('users').insertOne(newClientDoc);
                updateData.client = insertedClient.insertedId;
                newClientInfo = { email: _putClientEmail, password: rawPassword, created: true };
                console.log(`👤 Novo клієнт criado automaticamente (PUT): ${_putClientEmail}`);

                // 📧 Відправляємо запрошення, якщо адмін обрав opção e produção ativa
                if (SEND_WELCOME_EMAILS && req.body.sendAccessEmail === true) {
                    try {
                        const siteBase = process.env.SITE_URL || `${req.protocol}://${req.headers.host}`;
                        const liftAddr = req.body.address
                            ? (typeof req.body.address === 'object'
                                ? [req.body.address.street, req.body.address.zipCode, req.body.address.city].filter(Boolean).join(', ')
                                : req.body.address)
                            : '—';
                        const inviteHtml = `<!DOCTYPE html><html lang="pt"><head><meta charset="UTF-8"><style>body{font-family:Arial,sans-serif;background:#f4f4f4}
.wrap{max-width:600px;margin:30px auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.12)}
.header{background:linear-gradient(135deg,#1a237e,#1565c0);padding:32px 30px;text-align:center;color:#fff}
.header h1{margin:0;font-size:26px}.body{padding:32px 30px}
.creds{background:#e8f0fe;border-left:4px solid #1565c0;border-radius:6px;padding:18px 22px;margin:20px 0}
.creds p{margin:6px 0;font-size:15px}.creds strong{color:#1a237e}
.creds code{background:#fff;padding:3px 8px;border-radius:4px;font-size:15px;border:1px solid #c5cae9}
.btn{display:inline-block;background:#1565c0;color:#fff!important;text-decoration:none;padding:13px 32px;border-radius:6px;font-size:15px;font-weight:bold;margin-top:20px}
.footer{background:#f8f9fa;padding:18px 30px;text-align:center;font-size:12px;color:#888}
.lift-box{background:#f0f4ff;border:1px solid #c5cae9;border-radius:6px;padding:14px 18px;margin:10px 0;font-size:14px}
</style></head><body><div class="wrap">
<div class="header"><h1>🏢 FestLift</h1><p>Plataforma de Gestão de Elevadores</p></div>
<div class="body"><h2>Bem-vindo(a)${newClientDoc.firstName ? ', ' + newClientDoc.firstName : ''}!</h2>
<p>A sua empresa foi registada na plataforma <strong>FestLift</strong> como cliente de manutenção de elevadores.</p>
<div class="lift-box">🛗 <strong>Elevador:</strong> ${req.body.municipalNumber || '—'}<br>📍 <strong>Morada:</strong> ${liftAddr}</div>
<div class="creds"><p>🔐 <strong>Os seus dados de acesso:</strong></p>
<p><strong>Email:</strong> <code>${_putClientEmail}</code></p>
<p>A sua palavra-passe temporária será comunicada pelo administrador da conta.</p></div>
<p style="font-size:13px;color:#e53935;font-weight:bold">⚠️ Por razões de segurança, altere a sua palavra-passe após o primeiro login.</p>
<a href="${siteBase}/pages/auth/login.html" class="btn">Entrar na plataforma →</a>
</div><div class="footer">FestLift Portugal &bull; Email gerado automaticamente.</div>
</div></body></html>`;
                        await emailService.sendEmail(
                            _putClientEmail,
                            'Bem-vindo(a) à FestLift — Os seus dados de acesso',
                            inviteHtml
                        );
                        newClientInfo.emailSent = true;
                        console.log(`📧 Email enviado para novo клієнта: ${_putClientEmail}`);
                    } catch (emailErr) {
                        console.warn(`⚠️ Erro ao enviar email para ${_putClientEmail}:`, emailErr.message);
                        newClientInfo.emailSent = false;
                        newClientInfo.emailError = emailErr.message;
                    }
                } else {
                    newClientInfo.emailSkipped = true;
                }
            }
        }
        
        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            { $set: updateData }
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        // Отримуємо оновлений документ для відповіді
        const updatedLift = await db.collection('lifts').findOne({ _id: liftId });
        
        res.json({
            success: true,
            message: 'Elevador atualizado com sucesso',
            data: updatedLift,
            newClient: newClientInfo
        });
    } catch (error) {
        console.error('❌ Erro ao atualizar elevador:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao atualizar elevador'
        });
    }
});

// POST /api/lifts/:id/contract - завантаження контракту
const uploadContractLarge = multer({ storage: upload.storage, fileFilter: upload.fileFilter, limits: { fileSize: 50 * 1024 * 1024 } });
app.post('/api/lifts/:id/contract', authenticateToken, uploadContractLarge.single('contract'), async (req, res) => {
    try {
        // 🔐 Тільки admin та dispatcher можуть завантажувати контракти
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'Ficheiro de contrato não carregado'
            });
        }
        
        console.log('📄 Contract uploaded:', {
            filename: req.file.filename,
            originalName: req.file.originalname,
            path: req.file.path,
            size: req.file.size
        });
        
        const contractData = {
            contractFile: `/uploads/pdfs/${req.file.filename}`, // Повний шлях для відображення
            contractNumber: req.body.contractNumber || 'Sem número',
            startDate: req.body.startDate || null,
            endDate: req.body.endDate || null,
            description: req.body.notes || '',
            filename: req.file.filename,
            originalName: req.file.originalname,
            path: req.file.path,
            size: req.file.size,
            uploadedAt: new Date().toISOString(),
            uploadedBy: req.user.username
        };
        
        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            { 
                $set: { 
                    maintenanceContract: contractData, // Змінено з contract на maintenanceContract
                    updatedAt: new Date().toISOString()
                } 
            }
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        res.json({
            success: true,
            message: 'Contrato carregado com sucesso',
            contract: contractData
        });
    } catch (error) {
        console.error('❌ Erro ao carregar contrato:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar contrato'
        });
    }
});

// GET /api/lifts/:id/contract - отримати контракт ліфта
app.get('/api/lifts/:id/contract', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        const lift = await db.collection('lifts').findOne({ _id: liftId }, { projection: { maintenanceContract: 1, client: 1, clientEmail: 1 } });
        if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });

        if (req.user.role === 'client' && !hasClientAccessToLift(lift, req)) {
            return res.status(403).json({ success: false, message: 'Sem acesso a este elevador' });
        }

        if (req.user.role === 'technician') {
            const techId = (req.user.id || req.user.userId || '').toString();
            const techActor = req.user.username || req.user.email || techId;
            const recentScanSince = new Date(Date.now() - 12 * 60 * 60 * 1000);
            const [activeTaskAccess, recentQrAccess] = await Promise.all([
                db.collection('requests').findOne({
                    liftId: liftId.toString(),
                    technician: techId,
                    status: { $in: ['pending', 'in_progress', 'assigned'] }
                }),
                db.collection('qr_scans').findOne({
                    liftId: liftId.toString(),
                    referenceType: 'lift',
                    scannedAt: { $gte: recentScanSince },
                    $or: [{ userId: techId }, { username: techActor }, { scannedBy: techActor }]
                })
            ]);
            if (!activeTaskAccess && !recentQrAccess) {
                return res.status(403).json({ success: false, message: 'Sem tarefa ativa ou leitura QR recente para este elevador' });
            }
        }

        res.json({ success: true, data: { contract: lift.maintenanceContract || null } });
    } catch (error) {
        console.error('❌ Помилка отримання контракту:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// DELETE /api/lifts/:id/contract - видалення контракту
app.delete('/api/lifts/:id/contract', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        const lift = await db.collection('lifts').findOne({ _id: liftId }, { projection: { maintenanceContract: 1 } });
        if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });

        // Видаляємо файл з диску
        if (lift.maintenanceContract?.path) {
            const fs = require('fs').promises;
            await fs.unlink(lift.maintenanceContract.path).catch(() => {});
        }

        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            { $unset: { maintenanceContract: '' }, $set: { updatedAt: new Date().toISOString() } }
        );
        if (result.matchedCount === 0) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });

        res.json({ success: true, message: 'Contrato eliminado com sucesso' });
    } catch (error) {
        console.error('❌ Erro ao eliminar contrato:', error);
        res.status(500).json({ success: false, message: 'Erro ao eliminar contrato' });
    }
});

// POST /api/lifts/:id/contract/email - надіслати контракт по email
app.post('/api/lifts/:id/contract/email', authenticateToken, emailLimiter, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        const { email } = req.body;

        if (!email) return res.status(400).json({ success: false, message: 'Email é obrigatório' });

        const lift = await db.collection('lifts').findOne({ _id: liftId }, { projection: { maintenanceContract: 1, municipalNumber: 1, client: 1, clientEmail: 1 } });
        if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });

        // 🔐 Cliente só pode reenviar o contrato dos seus próprios elevadores — admin/dispatcher veem todos
        if (req.user.role === 'client') {
            const userId = (req.user.id || req.user.userId || '').toString();
            let clientObjId = null;
            try { clientObjId = new ObjectId(userId); } catch (_) {}
            const liftClientId = lift.client?.toString();
            const liftClientEmail = (lift.clientEmail || '').toLowerCase();
            const userEmail = (req.user.email || '').toLowerCase();
            const isOwner = liftClientId === userId ||
                (clientObjId && liftClientId === clientObjId.toString()) ||
                (liftClientEmail && liftClientEmail === userEmail);
            if (!isOwner) return res.status(403).json({ success: false, message: 'Acesso negado' });
        } else if (!['admin', 'dispatcher'].includes(req.user.role)) {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        const contract = lift.maintenanceContract;
        if (!contract?.contractFile) return res.status(404).json({ success: false, message: 'Contrato não carregado' });

        const filePath = contract.path || path.join(__dirname, contract.contractFile);

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        });

        const mailOptions = {
            from: process.env.EMAIL_FROM,
            to: email,
            subject: `Контракт на обслуговування ліфта №${lift.municipalNumber || contract.contractNumber}`,
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #28a745;">📄 Контракт на обслуговування ліфта</h2>
                    <p>Надсилаємо вам контракт на обслуговування:</p>
                    <ul>
                        <li><strong>Ліфт №:</strong> ${lift.municipalNumber || '-'}</li>
                        <li><strong>Контракт №:</strong> ${contract.contractNumber || '-'}</li>
                        ${contract.startDate ? `<li><strong>Початок дії:</strong> ${new Date(contract.startDate).toLocaleDateString('pt-PT')}</li>` : ''}
                    </ul>
                    <p>Файл контракту додано у вкладенні.</p>
                    <hr>
                    <p style="color:#666;font-size:12px;">З повагою, Команда FestLift</p>
                </div>
            `,
            attachments: [{ filename: contract.originalName || 'contract.pdf', path: filePath }]
        };

        await transporter.sendMail(mailOptions);
        console.log(`✅ Contract email sent to ${email} for lift ${liftId}`);
        res.json({ success: true, message: `Контракт успішно надіслано на ${email}` });
    } catch (error) {
        console.error('❌ Помилка надсилання контракту:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST /api/lifts/:id/contract/share-to-siblings - поширити контракт на ліфти за тією ж адресою
app.post('/api/lifts/:id/contract/share-to-siblings', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);

        const lift = await db.collection('lifts').findOne({ _id: liftId });
        if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        if (!lift.maintenanceContract) return res.status(400).json({ success: false, message: 'Contrato ausente' });

        const street = lift.address?.street;
        const zipCode = lift.address?.zipCode;
        if (!street || !zipCode) return res.json({ success: true, updated: 0 });

        const result = await db.collection('lifts').updateMany(
            {
                _id: { $ne: liftId },
                'address.street': street,
                'address.zipCode': zipCode
            },
            {
                $set: {
                    maintenanceContract: lift.maintenanceContract,
                    updatedAt: new Date().toISOString()
                }
            }
        );

        res.json({ success: true, updated: result.modifiedCount });
    } catch (error) {
        console.error('❌ Помилка поширення контракту:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST /api/lifts/parse-inspection-pdf
// REMOVED: inline handler commented out — the complete implementation with lift-matching,
// scoreLift, buildParserInsights and calcValidUntil lives in backend/routes/inspectionParser.js,
// mounted at line ~12307 via: app.use("/api/lifts", inspectionParserRoutes)
// The inline handler was registered first (Express uses first registration) and was shadowing
// the proper implementation, preventing lift-matching and parser insights from working.


app.post('/api/lifts/:id/inspection-report', authenticateToken, upload.single('pdfFile'), async (req, res) => {
    try {
        // 🔐 Тільки admin, dispatcher, technician можуть додавати звіти
        if (req.user.role === 'client') {
            return res.status(403).json({ success: false, message: 'Clientes não podem adicionar relatórios de inspeção' });
        }
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        
        console.log('📋 Adding inspection report to lift:', liftId);
        console.log('📝 Report data:', req.body);
        
        const fileUrl = req.file ? `/uploads/pdfs/${req.file.filename}` : null;
        if (fileUrl) {
            console.log('📎 PDF attached:', fileUrl);
        }

        // Визначаємо статус на основі клауз, якщо він не вказаний явно
        // Пріоритет: явний status з форми → але якщо є c1Count/c2Count передані — перевіряємо
        let resolvedStatus = req.body.status || 'passed';
        const c1Count = parseInt(req.body.c1Count) || 0;
        const c2Count = parseInt(req.body.c2Count) || 0;
        // Якщо є C1 клаузи → failed; якщо C2 але немає C1 → conditional; інакше → passed
        if (c1Count > 0) resolvedStatus = 'failed';
        else if (c2Count > 0) resolvedStatus = 'conditional';

        const reportData = {
            date: req.body.inspectionDate || req.body.date || new Date().toISOString(),
            inspectionDate: req.body.inspectionDate || req.body.date || new Date().toISOString(),
            type: req.body.inspectionType || req.body.type || req.body.reportType || 'routine',
            inspectionType: req.body.inspectionType || req.body.type || req.body.reportType || 'routine',
            inspector: req.body.inspector || req.user.username || req.user.email || 'unknown',
            notes: req.body.notes || req.body.comments || req.body.findings || '',
            status: resolvedStatus,
            c1Count: c1Count,
            c2Count: c2Count,
            c3Count: parseInt(req.body.c3Count) || 0,
            photos: [],
            reportFile: fileUrl,
            fileUrl: fileUrl,
            reportType: req.body.inspectionType || req.body.reportType || 'routine'
        };
        
        // Розрахунок наступної дати інспекції (DL 320/2002)
        // C1/failed → +30 днів (imobilização); C2/conditional → +90 днів (реінспекція);
        // C3 → +90 днів; Passed → +2 роки
        const calcNextInspection = () => {
            const d = new Date(reportData.date);
            const c3Cnt = parseInt(req.body.c3Count) || 0;
            if (reportData.status === 'failed') {
                d.setDate(d.getDate() + 30);    // C1: 30 days
            } else if (reportData.status === 'conditional') {
                d.setDate(d.getDate() + 90);    // C2: 90 days for re-inspection
            } else if (c3Cnt > 0) {
                d.setDate(d.getDate() + 90);    // C3: 90 days
            } else {
                d.setMonth(d.getMonth() + 24);  // Passed clean: 2 years
            }
            return d; // nextInspectionDate is a Date in the schema — keep it a real Date
        };

        // Calc licenseExpiry: passed OR conditional (C2) → cert valid 2 years; C1 → clear
        const calcLicenseExpiry = () => {
            const d = new Date(reportData.date);
            d.setFullYear(d.getFullYear() + 2);
            return d.toISOString();
        };

        const _manualInspUpdate = {
            $push: { inspectionHistory: reportData },
            $set: {
                lastInspectionDate: reportData.date,
                nextInspectionDate: (req.body.nextInspectionDate && req.body.nextInspectionDate !== 'undefined')
                    ? (() => { const d = new Date(req.body.nextInspectionDate); return isNaN(d) ? calcNextInspection() : d; })()
                    : calcNextInspection(),
                inspectionStatus: resolvedStatus,
                ...(reportData.status !== 'failed' ? {
                    licenseDate: reportData.date,
                    licenseExpiry: calcLicenseExpiry()
                } : {}),
                updatedAt: new Date().toISOString()
            }
        };
        if (reportData.status === 'failed') {
            _manualInspUpdate.$unset = { licenseDate: '', licenseExpiry: '' };
        }
        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            _manualInspUpdate
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        const updatedLicenseDate   = reportData.status !== 'failed' ? reportData.date : null;
        const updatedLicenseExpiry = reportData.status !== 'failed'
            ? (() => { const d = new Date(reportData.date); d.setFullYear(d.getFullYear() + 2); return d.toISOString(); })()
            : null;

        res.status(201).json({
            success: true,
            message: 'Relatório de inspeção adicionado com sucesso',
            report: reportData,
            licenseDate: updatedLicenseDate,
            licenseExpiry: updatedLicenseExpiry
        });
    } catch (error) {
        console.error('❌ Erro ao adicionar relatório:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao adicionar relatório'
        });
    }
});

// POST /api/lifts/:id/confirm-inspection-from-pdf - Guardar inspeção após análise de PDF
app.post('/api/lifts/:id/confirm-inspection-from-pdf', authenticateToken, async (req, res) => {
    try {
        if (req.user.role === 'client') {
            return res.status(403).json({ success: false, message: 'Clientes não podem adicionar relatórios de inspeção' });
        }
        const { ObjectId } = require('mongodb');
        let liftId;
        try {
            liftId = new ObjectId(req.params.id);
        } catch (e) {
            return res.status(400).json({ success: false, message: 'ID de elevador inválido' });
        }

        const {
            inspector, notes, reportType, status,
            savedFileUrl, lastInspectionDate, nextInspectionDate,
            violations, address, postalCode, certType
        } = req.body;

        const resolvedStatus = status || 'passed';
        const inspectionDateISO = lastInspectionDate
            ? new Date(lastInspectionDate).toISOString()
            : new Date().toISOString();

        // Duplicate check: same inspection date (±1 day) + same inspector or company
        const existingLift = await db.collection('lifts').findOne(
            { _id: liftId },
            { projection: { inspectionHistory: 1 } }
        );
        if (existingLift?.inspectionHistory?.length) {
            const incomingDay = inspectionDateISO.slice(0, 10);
            const incomingInspector = (inspector || '').toLowerCase().trim();
            const duplicate = existingLift.inspectionHistory.find(r => {
                const rDay = (r.inspectionDate || r.date || '').slice(0, 10);
                const rInspector = (r.inspector || '').toLowerCase().trim();
                return rDay === incomingDay && (!incomingInspector || !rInspector || rInspector === incomingInspector);
            });
            if (duplicate) {
                return res.status(409).json({
                    success: false,
                    duplicate: true,
                    message: `Já existe um relatório para este elevador com data ${incomingDay}. Relatório duplicado não foi guardado.`
                });
            }
        }

        // Build next inspection date (DL 320/2002)
        // C1/failed → +30 days (imobilização); C2/conditional → +90 days (re-inspection);
        // C3 → +90 days; Passed clean → +2 years
        const calcNext = () => {
            const d = new Date(inspectionDateISO);
            const c3Cnt = Array.isArray(violations) ? violations.filter(v => v.type === 'C3').length : 0;
            if (resolvedStatus === 'failed') {
                d.setDate(d.getDate() + 30);    // C1: 30 days
            } else if (resolvedStatus === 'conditional') {
                d.setDate(d.getDate() + 90);    // C2: 90 days for re-inspection
            } else if (c3Cnt > 0) {
                d.setDate(d.getDate() + 90);    // C3: 90 days
            } else {
                d.setFullYear(d.getFullYear() + 2); // Passed clean: 2 years
            }
            return d; // nextInspectionDate is a Date in the schema — keep it a real Date
        };

        let nextDate = calcNext();
        if (nextInspectionDate) {
            const nd = new Date(nextInspectionDate);
            if (!isNaN(nd)) nextDate = nd;
        }

        const reportData = {
            date: inspectionDateISO,
            inspectionDate: inspectionDateISO,
            type: reportType || 'annual',
            inspectionType: reportType || 'annual',
            inspector: inspector || req.user.email || 'unknown',
            notes: notes || '',
            status: resolvedStatus,
            certType: certType || '',
            violations: Array.isArray(violations) ? violations : [],
            fileUrl: savedFileUrl || null,
            reportFile: savedFileUrl || null,
            fromPdfParser: true,
            c1Count: Array.isArray(violations) ? violations.filter(v => v.type === 'C1').length : 0,
            c2Count: Array.isArray(violations) ? violations.filter(v => v.type === 'C2').length : 0,
            c3Count: Array.isArray(violations) ? violations.filter(v => v.type === 'C3').length : 0
        };

        const setFields = {
            lastInspectionDate: inspectionDateISO,
            nextInspectionDate: nextDate,
            inspectionStatus: resolvedStatus === 'passed' ? 'active' : 'needs_attention',
            updatedAt: new Date().toISOString()
        };

        if (address) setFields['address.street'] = address;
        if (postalCode) setFields['address.postalCode'] = postalCode;

        if (resolvedStatus !== 'failed') {
            // passed OR conditional (C2): certificate valid 2 years (DL 320/2002)
            const expiry = new Date(inspectionDateISO);
            expiry.setFullYear(expiry.getFullYear() + 2);
            setFields.licenseDate = inspectionDateISO;
            setFields.licenseExpiry = expiry.toISOString();
        }

        const _pdfInspUpdate = {
            $push: { inspectionHistory: reportData },
            $set: setFields
        };
        if (resolvedStatus === 'failed') {
            // C1/imobilização only: remove cert dates
            _pdfInspUpdate.$unset = { licenseDate: '', licenseExpiry: '' };
        }
        const result = await db.collection('lifts').updateOne({ _id: liftId }, _pdfInspUpdate);

        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        console.log(`✅ PDF inspection confirmed for lift ${req.params.id} by ${req.user.email}`);
        res.status(201).json({
            success: true,
            message: 'Relatório de inspeção guardado com sucesso',
            report: reportData,
            licenseDate:   setFields.licenseDate   || null,
            licenseExpiry: setFields.licenseExpiry || null
        });
    } catch (error) {
        console.error('❌ Erro confirm-inspection-from-pdf:', error);
        res.status(500).json({ success: false, message: 'Erro ao guardar relatório de inspeção' });
    }
});

// PATCH /api/lifts/:id/inspection-report/:index - actualizar um relatório de inspecção existente
app.patch('/api/lifts/:id/inspection-report/:index', authenticateToken, async (req, res) => {
    try {
        if (req.user.role === 'client') {
            return res.status(403).json({ success: false, message: 'Sem permissão' });
        }
        const { ObjectId } = require('mongodb');
        let liftId;
        try { liftId = new ObjectId(req.params.id); } catch (e) {
            return res.status(400).json({ success: false, message: 'ID de elevador inválido' });
        }
        const idx = parseInt(req.params.index);
        if (isNaN(idx) || idx < 0) {
            return res.status(400).json({ success: false, message: 'Índice de relatório inválido' });
        }

        const lift = await db.collection('lifts').findOne({ _id: liftId }, { projection: { inspectionHistory: 1 } });
        if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });

        const history = lift.inspectionHistory || [];
        if (idx >= history.length) return res.status(404).json({ success: false, message: 'Relatório não encontrado' });

        const entry = { ...(history[idx] || {}) };
        const { inspectionDate, nextInspectionDate, inspector, notes, status, type } = req.body;

        if (inspectionDate) {
            const d = new Date(inspectionDate);
            if (!isNaN(d)) { entry.inspectionDate = d.toISOString(); entry.date = entry.inspectionDate; }
        }
        if (nextInspectionDate) {
            const d = new Date(nextInspectionDate);
            // nextInspectionDate/validUntil are Date fields in the schema — keep them real Dates,
            // not ISO strings (mixed types silently broke overdue-inspection queries).
            if (!isNaN(d)) { entry.nextInspectionDate = d; entry.validUntil = d; }
        } else if (!entry.nextInspectionDate && entry.inspectionDate && (status || entry.status) === 'passed') {
            const d = new Date(entry.inspectionDate);
            d.setFullYear(d.getFullYear() + 2);
            entry.nextInspectionDate = d;
            entry.validUntil = d;
        }
        if (inspector !== undefined) entry.inspector = inspector;
        if (notes !== undefined) entry.notes = notes;
        if (status !== undefined) entry.status = status;
        if (type !== undefined) { entry.type = type; entry.inspectionType = type; }

        history[idx] = entry;

        // Recalculate root-level fields from the updated history
        const sorted = history
            .filter(r => r && (r.inspectionDate || r.date))
            .sort((a, b) => new Date(b.inspectionDate || b.date) - new Date(a.inspectionDate || a.date));

        const setFields = { inspectionHistory: history };
        if (sorted.length > 0) {
            const latest = sorted[0];
            setFields.lastInspectionDate = latest.inspectionDate || latest.date || null;
            // Coerce to a real Date in case an older history entry still holds an ISO string
            const _vu = latest.validUntil || latest.nextInspectionDate || null;
            const _vuDate = _vu ? new Date(_vu) : null;
            setFields.nextInspectionDate = (_vuDate && !isNaN(_vuDate)) ? _vuDate : null;
            setFields.inspectionStatus = latest.status || 'none';
            if (latest.status === 'passed' && setFields.lastInspectionDate) {
                setFields.licenseDate = setFields.lastInspectionDate;
                const exp = new Date(setFields.lastInspectionDate);
                exp.setFullYear(exp.getFullYear() + 2);
                setFields.licenseExpiry = exp.toISOString();
            }
        }
        setFields.updatedAt = new Date().toISOString();

        await db.collection('lifts').updateOne({ _id: liftId }, { $set: setFields });
        console.log(`✅ Inspection report #${idx} updated for lift ${req.params.id} by ${req.user.email}`);
        res.json({ success: true, message: 'Relatório actualizado', report: entry });
    } catch (error) {
        console.error('❌ Erro ao actualizar relatório de inspecção:', error);
        res.status(500).json({ success: false, message: error.message || 'Erro interno' });
    }
});

// DELETE /api/lifts/:id/inspection-report/:index - видалення звіту з масиву
app.delete('/api/lifts/:id/inspection-report/:index', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        const idx = parseInt(req.params.index);

        if (isNaN(idx) || idx < 0) {
            return res.status(400).json({ success: false, message: 'Índice de relatório inválido' });
        }

        // Крок 1: $unset елемент масиву
        await db.collection('lifts').updateOne(
            { _id: liftId },
            { $unset: { [`inspectionHistory.${idx}`]: 1 } }
        );
        // Крок 2: $pull null-значення
        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            { $pull: { inspectionHistory: null } }
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        // Крок 3: перерахунок кореневих полів з актуальної історії
        const updatedLift = await db.collection('lifts').findOne({ _id: liftId }, { projection: { inspectionHistory: 1 } });
        const remainingHistory = updatedLift?.inspectionHistory || [];
        let newLastDate = null, newNextDate = null, newStatus = 'none';
        if (remainingHistory.length > 0) {
            const sortedHistory = remainingHistory
                .filter(r => r && (r.inspectionDate || r.date))
                .sort((a, b) => new Date(b.inspectionDate || b.date) - new Date(a.inspectionDate || a.date));
            if (sortedHistory.length > 0) {
                const latest = sortedHistory[0];
                newLastDate = latest.inspectionDate || latest.date || null;
                newStatus = latest.status || 'none';
                const vu = latest.validUntil || latest.nextInspectionDate;
                if (vu) {
                    // Coerce to a real Date in case an older history entry still holds an ISO string
                    const vuDate = new Date(vu);
                    newNextDate = isNaN(vuDate) ? null : vuDate;
                } else if (newLastDate && newStatus === 'passed') {
                    const d = new Date(newLastDate);
                    d.setFullYear(d.getFullYear() + 2);
                    newNextDate = d; // nextInspectionDate is a Date in the schema
                }
            }
        }
        await db.collection('lifts').updateOne(
            { _id: liftId },
            { $set: { lastInspectionDate: newLastDate, nextInspectionDate: newNextDate, inspectionStatus: newStatus } }
        );

        res.json({ success: true, message: 'Relatório eliminado' });
    } catch (error) {
        console.error('❌ Erro ao eliminar relatório:', error);
        res.status(500).json({ success: false, message: 'Erro ao eliminar relatório' });
    }
});

// POST /api/lifts/:id/inspection-report/:index/attach-pdf - прив'язати PDF до існуючого звіту
app.post('/api/lifts/:id/inspection-report/:index/attach-pdf', authenticateToken, upload.single('pdfFile'), async (req, res) => {
    try {
        // 🔐 Тільки admin, dispatcher, technician можуть прикріпляти звіти (як у sibling endpoint вище)
        if (req.user.role === 'client') {
            return res.status(403).json({ success: false, message: 'Clientes não podem adicionar relatórios de inspeção' });
        }
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        const idx = parseInt(req.params.index);

        if (isNaN(idx) || idx < 0) {
            return res.status(400).json({ success: false, message: 'Índice de relatório inválido' });
        }
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Ficheiro não carregado' });
        }

        const existingLift = await db.collection('lifts').findOne({ _id: liftId }, { projection: { inspectionHistory: 1 } });
        if (!existingLift) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }
        if (idx >= (existingLift.inspectionHistory || []).length) {
            return res.status(404).json({ success: false, message: 'Relatório não encontrado' });
        }

        const fileUrl = `/uploads/pdfs/${req.file.filename}`;

        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            { $set: {
                [`inspectionHistory.${idx}.reportFile`]: fileUrl,
                [`inspectionHistory.${idx}.fileUrl`]: fileUrl
            }}
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        res.json({ success: true, fileUrl, message: 'PDF прив\'язано до звіту' });
    } catch (error) {
        console.error('❌ Erro ao anexar PDF:', error);
        res.status(500).json({ success: false, message: 'Erro ao anexar PDF' });
    }
});

// POST /api/lifts/send-municipality-form - відправка форми до муніципалітету
app.post('/api/lifts/send-municipality-form', authenticateToken, emailLimiter, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        console.log('📧 Sending municipality form:', req.body);

        const { templateType, liftData, municipalityEmail, liftId } = req.body;

        // Валідація
        if (!templateType || !liftData || !municipalityEmail) {
            return res.status(400).json({
                success: false,
                message: 'Tipo de formulário, dados do elevador e email são obrigatórios'
            });
        }

        // Валідація типу форми
        if (!['inicio-servico', 'fim-servico'].includes(templateType)) {
            return res.status(400).json({
                success: false,
                message: 'Tipo de formulário inválido. Use: inicio-servico ou fim-servico'
            });
        }

        // Відправка через emailService
        const result = await emailService.sendMunicipalityForm(templateType, liftData, municipalityEmail);

        // Зберігаємо лог відправки в нотифікаційну історію ліфта
        const logEntry = {
            type: `municipality-${templateType}`,
            sentAt: new Date().toISOString(),
            status: 'sent',
            municipalityEmail,
            municipalityName: liftData.municipalityName || '',
            sentBy: req.user.email || req.user.username || 'unknown',
            messageId: result?.messageId || result?.data?.messageId || null
        };
        if (liftId) {
            const { ObjectId } = require('mongodb');
            try {
                await db.collection('lifts').updateOne(
                    { _id: new ObjectId(liftId) },
                    { $push: { 'municipality.notificationHistory': logEntry } }
                );
            } catch (e) {
                console.warn('⚠️ Could not save notification log:', e.message);
            }
        }
        // Always log to a dedicated collection for the analytics page
        await db.collection('municipality_logs').insertOne({
            ...logEntry,
            liftId: liftId || null,
            lift: liftData.municipalNumber || null,
            municipality: liftData.municipalityName || null,
            createdAt: new Date()
        });

        res.json({
            success: true,
            message: `Formulário de ${templateType} enviado com sucesso para ${municipalityEmail}`,
            data: result
        });
    } catch (error) {
        console.error('❌ Erro ao enviar formulário municipal:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao enviar formulário'
        });
    }
});

// POST /api/lifts/:id/request-deletion - диспетчер подає заявку на видалення
app.post('/api/lifts/:id/request-deletion', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);

        // Тільки dispatcher може подавати заявку
        if (!['dispatcher', 'admin'].includes(req.user.role)) {
            return res.status(403).json({ success: false, message: 'Permissões insuficientes' });
        }

        // Знайти ліфт
        const lift = await db.collection('lifts').findOne({ _id: liftId });
        if (!lift) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        // Позначити ліфт як "pending_deletion"
        await db.collection('lifts').updateOne(
            { _id: liftId },
            { $set: { pendingDeletion: true, deletionRequestedBy: req.user.id, deletionRequestedAt: new Date() } }
        );

        // Знайти всіх адмінів для сповіщення
        const admins = await db.collection('users').find({ role: 'admin' }).toArray();

        // Створити сповіщення для кожного адміна
        for (const admin of admins) {
            await db.collection('notifications').insertOne({
                userId: admin._id.toString(),
                type: 'lift_delete_request',
                title: 'Pedido de remoção de elevador',
                message: `Диспетчер ${req.user.firstName || req.user.username} запитує видалення ліфта: ${lift.name || lift.address || liftId}`,
                liftId: liftId.toString(),
                requestedBy: req.user.id,
                requestedByName: req.user.firstName ? `${req.user.firstName} ${req.user.lastName || ''}`.trim() : req.user.username,
                icon: 'fas fa-trash-alt',
                priority: 'high',
                status: 'unread',
                timestamp: new Date(),
                createdAt: new Date()
            });
        }

        res.json({ success: true, message: 'Pedido de remoção enviado ao administrador' });
    } catch (error) {
        console.error('❌ Помилка запиту на видалення:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// POST /api/lifts/:id/approve-deletion - адмін підтверджує видалення
app.post('/api/lifts/:id/approve-deletion', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);

        if (req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Apenas o administrador pode confirmar eliminação' });
        }

        const lift = await db.collection('lifts').findOne({ _id: liftId });

        // Відмітити пов'язані notifications як оброблені (незалежно від наявності ліфта)
        const { notificationId } = req.body;
        if (notificationId) {
            await db.collection('notifications').updateOne(
                { _id: new ObjectId(notificationId) },
                { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: req.user.id } }
            );
        }

        if (!lift) {
            // Ліфт вже був видалений — вважаємо операцію успішною
            return res.json({ success: true, message: 'Elevador já eliminado' });
        }

        // Видалити ліфт
        await db.collection('lifts').deleteOne({ _id: liftId });

        // Сповістити диспетчера що запит підтверджено
        if (lift.deletionRequestedBy) {
            await db.collection('notifications').insertOne({
                userId: lift.deletionRequestedBy.toString(),
                type: 'system',
                title: 'Remoção do elevador confirmada',
                message: `Адміністратор підтвердив видалення ліфта: ${lift.name || lift.address || liftId}`,
                icon: 'fas fa-check-circle',
                priority: 'normal',
                status: 'unread',
                timestamp: new Date(),
                createdAt: new Date()
            });
        }

        res.json({ success: true, message: 'Elevador eliminado com sucesso' });
    } catch (error) {
        console.error('❌ Помилка підтвердження видалення:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// POST /api/lifts/:id/reject-deletion - адмін відхиляє видалення
app.post('/api/lifts/:id/reject-deletion', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);

        if (req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Apenas o administrador pode rejeitar pedidos' });
        }

        const lift = await db.collection('lifts').findOne({ _id: liftId });
        if (!lift) {
            return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
        }

        // Зняти мітку "pending_deletion"
        await db.collection('lifts').updateOne(
            { _id: liftId },
            { $unset: { pendingDeletion: '', deletionRequestedBy: '', deletionRequestedAt: '' } }
        );

        // Сповістити диспетчера що запит відхилено
        if (lift.deletionRequestedBy) {
            const { reason } = req.body;
            await db.collection('notifications').insertOne({
                userId: lift.deletionRequestedBy.toString(),
                type: 'system',
                title: 'Pedido de remoção rejeitado',
                message: `Адміністратор відхилив видалення ліфта: ${lift.name || lift.address || liftId}${reason ? '. Причина: ' + reason : ''}`,
                icon: 'fas fa-times-circle',
                priority: 'normal',
                status: 'unread',
                timestamp: new Date(),
                createdAt: new Date()
            });
        }

        // Відмітити notification як оброблене
        const { notificationId } = req.body;
        if (notificationId) {
            await db.collection('notifications').updateOne(
                { _id: new ObjectId(notificationId) },
                { $set: { status: 'rejected', resolvedAt: new Date(), resolvedBy: req.user.id } }
            );
        }

        res.json({ success: true, message: 'Pedido de remoção rejeitado' });
    } catch (error) {
        console.error('❌ Помилка відхилення запиту:', error);
        res.status(500).json({ success: false, message: 'Erro do servidor' });
    }
});

// DELETE /api/lifts/:id - видалення ліфта
app.delete('/api/lifts/:id', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        
        // 🔐 ПЕРЕВІРКА ПРАВ - тільки admin може видаляти
        if (req.user.role !== 'admin') {
            console.warn(`⚠️ ${req.user.role} ${req.user.username} намагається видалити ліфт ${liftId}`);
            return res.status(403).json({
                success: false,
                message: 'Apenas o administrador pode eliminar elevadores'
            });
        }
        
        const result = await db.collection('lifts').deleteOne({ _id: liftId });
        
        if (result.deletedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        res.json({
            success: true,
            message: 'Elevador eliminado com sucesso'
        });
    } catch (error) {
        console.error('❌ Erro ao eliminar elevador:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao eliminar elevador'
        });
    }
});

// ========================================
// 📄 LIFT DOCUMENTS MANAGEMENT
// ========================================

// 🔒 :id vai directamente para path.join() como nome de directoria no storage
// do multer abaixo. Sem esta validação, um :id como "..%2f..%2fassets%2fjs"
// fazia o multer criar directorias e escrever o ficheiro carregado em qualquer
// ponto do projecto — incluindo pastas servidas estaticamente. Tem de correr
// ANTES do multer, porque o multer já escreve o ficheiro em disco antes de o
// handler da rota chegar a ver o pedido.
function requireValidLiftId(req, res, next) {
    if (!isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: 'ID de elevador inválido' });
    }
    next();
}

// Multer конфігурація для документів ліфтів
const liftDocStorage = multer.diskStorage({
    destination: async (req, file, cb) => {
        const liftId = req.params.id;
        // Defesa em profundidade: se algum dia esta storage for reutilizada numa
        // rota sem requireValidLiftId, recusar em vez de sair de uploads/lifts.
        if (!isValidObjectId(liftId)) {
            return cb(new Error('ID de elevador inválido'), null);
        }
        const uploadDir = path.join(__dirname, 'uploads', 'lifts', liftId);

        try {
            await fs.mkdir(uploadDir, { recursive: true });
            cb(null, uploadDir);
        } catch (error) {
            console.error('❌ Error creating upload directory:', error);
            cb(error, null);
        }
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const extMap = {
            'application/pdf': '.pdf',
            'application/msword': '.doc',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
            'image/jpeg': '.jpg',
            'image/png': '.png'
        };
        const ext = extMap[file.mimetype] || '.bin';
        cb(null, `doc-${uniqueSuffix}${ext}`);
    }
});

const uploadLiftDoc = multer({
    storage: liftDocStorage,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB
    },
    fileFilter: (req, file, cb) => {
        const allowedTypes = [
            'application/pdf',
            'application/msword',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'image/jpeg',
            'image/png'
        ];
        
        if (allowedTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Tipo de ficheiro não permitido. Permitidos: PDF, DOC, DOCX, JPG, PNG'));
        }
    }
});

// POST /api/lifts/:id/documents - завантаження документа
app.post('/api/lifts/:id/documents', authenticateToken, requireValidLiftId, uploadLiftDoc.single('document'), async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.id);
        const documentType = req.body.type; // 'contract' або 'inspection'

        // 🔒 Клієнти не можуть завантажувати документи на ліфти (тільки перегляд своїх)
        if (req.user.role === 'client') {
            if (req.file) await fs.unlink(req.file.path).catch(() => {});
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        console.log('📄 Uploading document for lift:', liftId);
        console.log('📝 Type:', documentType);
        console.log('👤 User:', req.user.username);
        
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'Ficheiro não carregado'
            });
        }
        
        if (!['contract', 'inspection'].includes(documentType)) {
            // Видалити завантажений файл
            await fs.unlink(req.file.path);
            return res.status(400).json({
                success: false,
                message: 'Tipo de documento inválido'
            });
        }
        
        // Створити запис документа
        const document = {
            _id: new ObjectId(),
            type: documentType,
            filename: req.file.originalname,
            storedFilename: req.file.filename,
            path: `/uploads/lifts/${req.params.id}/${req.file.filename}`,
            mimetype: req.file.mimetype,
            size: req.file.size,
            uploadedBy: {
                _id: req.user._id,
                username: req.user.username,
                name: req.user.name || req.user.username
            },
            uploadedAt: new Date().toISOString()
        };
        
        // Додати документ до БД
        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            { 
                $push: { documents: document },
                $set: { updatedAt: new Date().toISOString() }
            }
        );
        
        if (result.matchedCount === 0) {
            // Видалити завантажений файл якщо ліфт не знайдено
            await fs.unlink(req.file.path);
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        console.log('✅ Document uploaded:', req.file.originalname);
        
        res.json({
            success: true,
            message: 'Documento carregado com sucesso',
            document: document
        });
    } catch (error) {
        console.error('❌ Error uploading document:', error);
        
        // Спробувати видалити файл у разі помилки
        if (req.file && req.file.path) {
            try {
                await fs.unlink(req.file.path);
            } catch (unlinkError) {
                console.error('❌ Error deleting file:', unlinkError);
            }
        }
        
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar documento'
        });
    }
});

// GET /api/lifts/:id/orcamentos - Orçamentos vinculados a este lift
app.get('/api/lifts/:id/orcamentos', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });

        const liftId = req.params.id;
        let liftObjId;
        try { liftObjId = new ObjectId(liftId); } catch { return res.status(400).json({ success: false, message: 'ID inválido' }); }

        if (req.user.role === 'client') {
            const lift = await db.collection('lifts').findOne({ _id: liftObjId }, { projection: { client: 1, clientEmail: 1 } });
            if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
            if (!hasClientAccessToLift(lift, req)) {
                return res.status(403).json({ success: false, message: 'Sem acesso a este elevador' });
            }
        }

        // Шукаємо орсаменти де:
        //  1. старе поле liftId (string або ObjectId) збігається з цим ліфтом
        //  2. новий масив lifts[] містить об'єкт з liftId = цьому ліфту
        //  3. масив lifts[] містить рядок з ID ліфта (старий формат)
        //  4. масив lifts[] містить ObjectId (новий формат)
        const orcamentos = await db.collection('orcamentos').find({
            $or: [
                { liftId: liftId },
                { liftId: liftObjId },
                { 'lifts.liftId': liftId },
                { 'lifts.liftId': liftObjId },
                { lifts: liftId },
                { lifts: liftObjId }
            ]
        }).sort({ data: -1 }).toArray();

        res.json({ success: true, data: orcamentos });
    } catch (error) {
        console.error('❌ Erro ao buscar orçamentos do lift:', error);
        res.status(500).json({ success: false, message: 'Erro ao buscar orçamentos' });
    }
});

// GET /api/lifts/:id/documents - отримання всіх документів ліфта
app.get('/api/lifts/:id/documents', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        if (!ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: 'ID de elevador inválido' });
        }
        const liftId = new ObjectId(req.params.id);

        console.log('📄 Запит документів для ліфта:', liftId);

        const lift = await db.collection('lifts').findOne(
            { _id: liftId },
            { projection: { documents: 1, client: 1, clientEmail: 1 } }
        );

        if (!lift) {
            console.error('❌ Elevador não encontrado:', liftId);
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }

        if (req.user.role === 'client' && !hasClientAccessToLift(lift, req)) {
            return res.status(403).json({ success: false, message: 'Sem acesso a este elevador' });
        }

        if (req.user.role === 'technician') {
            const techId = (req.user.id || req.user.userId || '').toString();
            const techActor = req.user.username || req.user.email || techId;
            const recentScanSince = new Date(Date.now() - 12 * 60 * 60 * 1000);
            const [activeTaskAccess, recentQrAccess] = await Promise.all([
                db.collection('requests').findOne({
                    liftId: liftId.toString(),
                    technician: techId,
                    status: { $in: ['pending', 'in_progress', 'assigned'] }
                }),
                db.collection('qr_scans').findOne({
                    liftId: liftId.toString(),
                    referenceType: 'lift',
                    scannedAt: { $gte: recentScanSince },
                    $or: [{ userId: techId }, { username: techActor }, { scannedBy: techActor }]
                })
            ]);
            if (!activeTaskAccess && !recentQrAccess) {
                return res.status(403).json({ success: false, message: 'Sem tarefa ativa ou leitura QR recente para este elevador' });
            }
        }

        const documents = lift.documents || [];
        console.log(`✅ Знайдено ${documents.length} документів для ліфта ${liftId}`);
        
        res.json(documents);
    } catch (error) {
        console.error('❌ Error fetching documents:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar documentos'
        });
    }
});

// DELETE /api/lifts/:liftId/documents/:docId - видалення документа (тільки admin)
app.delete('/api/lifts/:liftId/documents/:docId', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const liftId = new ObjectId(req.params.liftId);
        const docId = new ObjectId(req.params.docId);
        
        // 🔐 ПЕРЕВІРКА ПРАВ - тільки admin може видаляти
        if (req.user.role !== 'admin') {
            console.warn(`⚠️ ${req.user.role} ${req.user.username} намагається видалити документ`);
            return res.status(403).json({
                success: false,
                message: 'Apenas o administrador pode eliminar documentos'
            });
        }
        
        // Знайти документ
        const lift = await db.collection('lifts').findOne(
            { _id: liftId },
            { projection: { documents: 1 } }
        );
        
        if (!lift) {
            return res.status(404).json({
                success: false,
                message: 'Elevador não encontrado'
            });
        }
        
        const document = lift.documents?.find(doc => doc._id.equals(docId));
        
        if (!document) {
            return res.status(404).json({
                success: false,
                message: 'Documento não encontrado'
            });
        }
        
        // Видалити файл з файлової системи
        const filePath = path.join(__dirname, 'uploads', 'lifts', req.params.liftId, document.storedFilename);
        try {
            await fs.unlink(filePath);
            console.log('🗑️ File deleted:', filePath);
        } catch (error) {
            console.warn('⚠️ Could not delete file:', error.message);
        }
        
        // Видалити документ з БД
        const result = await db.collection('lifts').updateOne(
            { _id: liftId },
            { 
                $pull: { documents: { _id: docId } },
                $set: { updatedAt: new Date().toISOString() }
            }
        );
        
        console.log('✅ Document deleted by admin:', req.user.username);
        
        res.json({
            success: true,
            message: 'Documento eliminado com sucesso'
        });
    } catch (error) {
        console.error('❌ Error deleting document:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao eliminar documento'
        });
    }
});

// ========================================
// 🏛️ MUNICIPALITY API ENDPOINTS
// ========================================

async function loadMunicipalitiesBaseData() {
    const fs = require('fs').promises;
    return JSON.parse(
        await fs.readFile('./data/municipalities-lisboa-120km.json', 'utf8')
    );
}

function mergeMunicipalityOverride(baseMunicipality, override) {
    if (!override) return baseMunicipality;
    return {
        ...baseMunicipality,
        ...override,
        lift_department: {
            ...(baseMunicipality.lift_department || {}),
            ...(override.lift_department || {})
        }
    };
}

// Cache for municipalities — invalidated on mutation, max 1h TTL as fallback
let _municipalitiesCache = null;
let _municipalitiesCacheTime = 0;
const _MUNICIPALITIES_CACHE_TTL = 60 * 60 * 1000; // 1 hour

// O(1) postal code lookup index: "1234" -> municipality object
let _postalPrefixIndex = null;

function buildPostalPrefixIndex(municipalities) {
    const index = new Map();
    for (const m of municipalities) {
        if (!Array.isArray(m.postal_codes)) continue;
        for (const code of m.postal_codes) {
            const prefix = String(code).slice(0, 4);
            if (!index.has(prefix)) index.set(prefix, m);
        }
    }
    return index;
}

function invalidateMunicipalitiesCache() {
    _municipalitiesCache = null;
    _municipalitiesCacheTime = 0;
    _postalPrefixIndex = null;
}

async function loadMunicipalitiesWithOverrides() {
    const now = Date.now();
    if (_municipalitiesCache && (now - _municipalitiesCacheTime) < _MUNICIPALITIES_CACHE_TTL) {
        return _municipalitiesCache;
    }

    const municipalitiesData = await loadMunicipalitiesBaseData();
    const base = municipalitiesData.municipalities || [];

    if (!db) {
        return {
            ...municipalitiesData,
            municipalities: base
        };
    }

    const overrides = await db.collection('municipality_overrides').find({}).toArray();
    const byId = {};
    const manualEntries = [];
    overrides.forEach(o => {
        const key = (o.id || '').toString();
        if (!key) return;
        if (o.isManual) {
            // manually added — not in base JSON, include as-is
            const clean = { ...o };
            delete clean._id;
            manualEntries.push(clean);
        } else {
            byId[key] = o;
        }
    });

    const merged = base.map(m => {
        const override = byId[(m.id || '').toString()];
        if (!override) return m;
        const cleanedOverride = { ...override };
        delete cleanedOverride._id;
        delete cleanedOverride.updatedAt;
        delete cleanedOverride.updatedBy;
        return mergeMunicipalityOverride(m, cleanedOverride);
    });

    const result = {
        ...municipalitiesData,
        municipalities: [...merged, ...manualEntries]
    };

    _municipalitiesCache = result;
    _municipalitiesCacheTime = now;
    _postalPrefixIndex = buildPostalPrefixIndex(result.municipalities);
    return result;
}

function getMunicipalityByPostalPrefix(prefix) {
    if (!_postalPrefixIndex) return null;
    return _postalPrefixIndex.get(String(prefix).slice(0, 4)) || null;
}

// GET /api/municipalities - отримання всіх муніципалітетів
app.get('/api/municipalities', authenticateToken, async (req, res) => {
    try {
        const municipalitiesData = await loadMunicipalitiesWithOverrides();
        
        res.json({
            success: true,
            data: municipalitiesData.municipalities,
            center: municipalitiesData.center,
            statistics: municipalitiesData.statistics
        });
    } catch (error) {
        console.error('❌ Erro ao carregar municípios:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar municípios'
        });
    }
});

// POST /api/municipalities/detect - визначення муніципалітету за адресою/кодом
app.post('/api/municipalities/detect', authenticateToken, async (req, res) => {
    try {
        const { address, postalCode } = req.body;
        
        console.log('🔍 Municipality detect request:', { address, postalCode });
        
        if (!address && !postalCode) {
            return res.status(400).json({
                success: false,
                message: 'É necessário fornecer endereço ou código postal'
            });
        }
        
        const municipalitiesData = await loadMunicipalitiesWithOverrides();
        
        let detectedCode = postalCode;
        
        // Якщо тільки адреса - витягуємо код
        if (!detectedCode && address) {
            const match = address.match(/(\d{4})-?\d{3}/);
            if (match) {
                detectedCode = match[1];
            }
        }
        
        // Витягуємо тільки перші 4 цифри з postal code (формат: 2345-465 → 2345)
        if (detectedCode) {
            const codeMatch = detectedCode.toString().match(/^(\d{4})/);
            if (codeMatch) {
                detectedCode = codeMatch[1];
            }
        }
        
        console.log('🔍 Detected code (перші 4 цифри):', detectedCode);
        
        if (!detectedCode) {
            return res.json({
                success: false,
                message: 'Não foi possível detectar o código postal'
            });
        }
        
        // O(1) lookup via prefix index
        const municipality = getMunicipalityByPostalPrefix(detectedCode);
        
        console.log('🏛️ Municipality found:', municipality ? municipality.name : 'NÃO ENCONTRADO');
        
        if (municipality) {
            res.json({
                success: true,
                data: municipality,
                postal_code: detectedCode
            });
        } else {
            res.json({
                success: false,
                message: `Município não encontrado para o código ${detectedCode}`,
                postal_code: detectedCode
            });
        }
    } catch (error) {
        console.error('❌ Помилка визначення муніципалітету:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao detectar município'
        });
    }
});

// POST /api/municipalities - додати новий муніципалітет вручну
app.post('/api/municipalities', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Apenas administradores podem adicionar municípios' });
        }
        if (!db) return res.status(503).json({ success: false, message: 'Base de dados indisponível' });

        const body = req.body || {};
        const name = (body.name || '').trim();
        const distrito = (body.distrito || '').trim();
        const email = (body.email || '').trim();

        if (!name || !distrito || !email) {
            return res.status(400).json({ success: false, message: 'Nome, distrito e email são obrigatórios' });
        }

        // Generate unique ID
        const slug = name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 20);
        const id = `MANUAL-${slug}-${Date.now()}`;

        // Check no duplicate name in base or overrides
        const baseData = await loadMunicipalitiesBaseData();
        const existing = (baseData.municipalities || []).find(m => m.name.toLowerCase() === name.toLowerCase());
        if (existing) {
            return res.status(409).json({ success: false, message: `Município "${name}" já existe no cadastro (ID: ${existing.id})`, data: existing });
        }
        // 🔒 `name` vem do corpo do pedido — sem escapar, é compilado como regex
        // (ex.: "(a+)+$" provoca backtracking catastrófico e bloqueia o event
        // loop). Mesmo escape já usado nas chamadas vizinhas desta rota.
        const escapedName = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const existingOverride = await db.collection('municipality_overrides').findOne({ name: { $regex: new RegExp(`^${escapedName}$`, 'i') } });
        if (existingOverride) {
            const clean = { ...existingOverride };
            delete clean._id;
            return res.status(409).json({ success: false, message: `Município "${name}" já foi adicionado manualmente`, data: clean });
        }

        const postalCodesRaw = body.postal_codes || '';
        const postalCodes = typeof postalCodesRaw === 'string'
            ? postalCodesRaw.split(',').map(s => s.trim()).filter(Boolean)
            : (Array.isArray(postalCodesRaw) ? postalCodesRaw : []);

        const newMunicipality = {
            id,
            name,
            distrito,
            latitude: Number(body.latitude || 38.7),
            longitude: Number(body.longitude || -9.1),
            distance_km: Number(body.distance_km || 0),
            postal_codes: postalCodes,
            email,
            phone: (body.phone || '').trim(),
            website: (body.website || '').trim(),
            lift_department: {
                email: (body.lift_department_email || email).trim(),
                department_name: (body.lift_department_name || 'Serviço de Elevadores').trim(),
                subject_prefix: '[ELEVADORES]'
            },
            isManual: true,
            createdAt: new Date(),
            createdBy: { id: req.user.id || req.user.userId || null, username: req.user.username || null }
        };

        await db.collection('municipality_overrides').insertOne(newMunicipality);
        invalidateMunicipalitiesCache();

        res.status(201).json({ success: true, message: `Município "${name}" adicionado com sucesso`, data: newMunicipality });
    } catch (error) {
        console.error('❌ Erro ao adicionar município:', error);
        res.status(500).json({ success: false, message: 'Erro ao adicionar município' });
    }
});

// PUT /api/municipalities/:id - оновлення контактів муніципалітету
app.put('/api/municipalities/:id', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({
                success: false,
                message: 'Sem permissões para editar municípios'
            });
        }

        if (!db) {
            return res.status(503).json({
                success: false,
                message: 'Base de dados indisponível'
            });
        }

        const municipalityId = req.params.id;
        const baseData = await loadMunicipalitiesBaseData();
        let baseMunicipality = (baseData.municipalities || []).find(m => (m.id || '').toString() === municipalityId);
        let manualEntry = null;
        if (!baseMunicipality) {
            // Not in the base cadastro — check manually-added municipalities
            manualEntry = await db.collection('municipality_overrides').findOne({ id: municipalityId, isManual: true });
            if (!manualEntry) {
                return res.status(404).json({
                    success: false,
                    message: 'Município não encontrado'
                });
            }
            baseMunicipality = { ...manualEntry };
            delete baseMunicipality._id;
        }

        const body = req.body || {};
        const email = (body.email || '').toString().trim();
        const phone = (body.phone || '').toString().trim();
        const website = (body.website || '').toString().trim();
        const deptEmail = (body.lift_department?.email || '').toString().trim();
        const deptName = (body.lift_department?.department_name || '').toString().trim();
        const subjectPrefix = (body.lift_department?.subject_prefix || '').toString().trim();

        const patch = {
            id: municipalityId,
            email: email || baseMunicipality.email || '',
            phone: phone || baseMunicipality.phone || '',
            website: website || baseMunicipality.website || '',
            lift_department: {
                email: deptEmail || baseMunicipality.lift_department?.email || email || baseMunicipality.email || '',
                department_name: deptName || baseMunicipality.lift_department?.department_name || 'Serviço de Elevadores',
                subject_prefix: subjectPrefix || baseMunicipality.lift_department?.subject_prefix || '[ELEVADORES]'
            },
            updatedAt: new Date(),
            updatedBy: {
                id: req.user.id || req.user.userId || null,
                username: req.user.username || null,
                role: req.user.role || null
            }
        };

        await db.collection('municipality_overrides').updateOne(
            { id: municipalityId },
            { $set: patch },
            { upsert: true }
        );
        invalidateMunicipalitiesCache();

        // Синхронізуємо snapshot у ліфтах для консистентності в старих екранах
        await db.collection('lifts').updateMany(
            { 'municipality.id': municipalityId },
            {
                $set: {
                    'municipality.email': patch.email,
                    'municipality.phone': patch.phone,
                    'municipality.website': patch.website
                }
            }
        );

        const merged = mergeMunicipalityOverride(baseMunicipality, patch);
        res.json({
            success: true,
            message: 'Município atualizado com sucesso',
            data: merged
        });
    } catch (error) {
        console.error('❌ Erro ao atualizar município:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao atualizar município'
        });
    }
});

// GET /api/municipalities/:id/lifts - ліфти в конкретному муніципалітеті
app.get('/api/municipalities/:id/lifts', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const municipalityId = req.params.id;
        
        const lifts = await db.collection('lifts').find({
            'municipality.id': municipalityId
        }).toArray();
        
        res.json({
            success: true,
            data: lifts,
            total: lifts.length
        });
    } catch (error) {
        console.error('❌ Erro ao obter elevadores муніципалітету:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter elevadores'
        });
    }
});

// GET /api/municipalities/stats - статистика по муніципалітетам
// GET /api/municipalities/communications - лог відправлених повідомлень муніципалітетам
app.get('/api/municipalities/communications', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const limit = Math.min(parseInt(req.query.limit) || 50, 200);
        const logs = await db.collection('municipality_logs')
            .find({})
            .sort({ createdAt: -1 })
            .limit(limit)
            .toArray();
        res.json({ success: true, data: logs });
    } catch (error) {
        console.error('❌ Erro ao obter comunicações:', error);
        res.status(500).json({ success: false, message: 'Erro ao obter comunicações' });
    }
});

app.delete('/api/municipalities/communications/:id', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const { ObjectId } = require('mongodb');
        const result = await db.collection('municipality_logs').deleteOne({ _id: new ObjectId(req.params.id) });
        if (result.deletedCount === 0) return res.status(404).json({ success: false, message: 'Registo não encontrado' });
        res.json({ success: true });
    } catch (error) {
        console.error('❌ Erro ao apagar comunicação:', error);
        res.status(500).json({ success: false, message: 'Erro ao apagar' });
    }
});

app.get('/api/municipalities/stats', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        // Агрегуємо статистику по муніципалітетам
        const stats = await db.collection('lifts').aggregate([
            {
                $match: { 'municipality.id': { $exists: true } }
            },
            {
                $group: {
                    _id: '$municipality.id',
                    name: { $first: '$municipality.name' },
                    distrito: { $first: '$municipality.distrito' },
                    total_lifts: { $sum: 1 },
                    notified_count: {
                        $sum: { $cond: ['$municipality.notified', 1, 0] }
                    },
                    addresses: { $push: '$address' }
                }
            },
            {
                $sort: { total_lifts: -1 }
            }
        ]).toArray();
        
        res.json({
            success: true,
            data: stats
        });
    } catch (error) {
        console.error('❌ Erro ao obter estatísticas:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter estatísticas'
        });
    }
});

// ========================================
// 📋 REQUERIMENTO MUNICÍPIOS
// ========================================

const REQUERIMENTO_FILES = {
    'Lisboa': 'Requerimento_CMLisboa.pdf',
    'Oeiras': 'Requerimento_CMOeiras.pdf',
    'Cascais': 'Requerimento_CMCascais.pdf',
    'Sintra': 'Requerimento_CMSintra.pdf',
    'Amadora': 'Requerimento_CMAmadora.pdf',
    'Barreiro': 'Requerimento_CMBarreiro.pdf',
    'Mafra': 'Requerimento_CMMafra.pdf',
    'Vila Franca de Xira': 'Requerimento_CMVilaFrancaXira.pdf',
    'Alenquer': 'Requerimento_CMAlenquer.pdf',
    'Almada': 'Requerimento_CMAlmada.pdf',
    'Odivelas': 'Requerimento_CMOdivelas.pdf',
    'Setúbal': 'Requerimento_CMSetubal.pdf',
    'Torres Vedras': 'Requerimento_CMTorresVedras.pdf',
    'Montijo': 'Requerimento_CMMontijo.pdf',
    'Lourinhã': 'Requerimento_CMLourinha.pdf',
    'Loures': null,
};

function _liftEquipmentType(lift) {
    const t = (lift.type || '').toLowerCase();
    if (t.includes('escada') || t.includes('escalator')) return 'ESCADA';
    if (t.includes('tapete') || t.includes('moving walkway')) return 'TAPETE';
    if (t.includes('monta') || t.includes('freight') || t.includes('goods')) return 'MONTA-CARGAS';
    return 'ASCENSOR';
}

// pdf-lib helper: overlay text at pdf2json coordinates on a page
// jW/jH = pdf2json page width/height in units; page = PDFPage from pdf-lib
function _makePageWriter(page, jW, jH, font, fontBold) {
    const { rgb } = require('pdf-lib');
    const pW = page.getWidth();
    const pH = page.getHeight();
    const sx = pW / jW;
    const sy = pH / jH;
    const BLACK = rgb(0, 0, 0);
    const WHITE = rgb(1, 1, 1);

    const toX = (jx) => jx * sx;
    const toY = (jy) => pH - jy * sy;

    return {
        text(str, jx, jy, opts = {}) {
            if (!str) return;
            // Texto sempre a negro, em negrito e com um mínimo de 9pt (legível em ecrã e impresso)
            page.drawText(String(str), {
                x: toX(jx),
                y: toY(jy),
                font: fontBold,
                size: Math.max(opts.size || 9, 9),
                color: opts.color || BLACK,
            });
        },
        check(jx, jy, opts = {}) {
            page.drawText('X', {
                x: toX(jx),
                y: toY(jy),
                font: fontBold,
                size: opts.size || 10,
                color: BLACK,
            });
        },
        whiteRect(jx, jy, jw, jh) {
            page.drawRectangle({
                x: toX(jx),
                y: toY(jy + jh),
                width: jw * sx,
                height: jh * sy,
                color: WHITE,
                borderWidth: 0,
            });
        },
    };
}

async function _loadPdfFonts(pdfDoc) {
    const { StandardFonts } = require('pdf-lib');
    // Requerimentos: texto sempre em negrito (mais nítido e escuro) — `font` e `fontBold` são a mesma fonte
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    return { font: fontBold, fontBold };
}

// AcroForm field writer — all fields remain editable in PDF readers
function _makeFormFields(pdfDoc, page, jW, jH, font) {
    const { rgb, PDFName } = require('pdf-lib');
    const pW = page.getWidth(), pH = page.getHeight();
    const sx = pW / jW, sy = pH / jH;
    const form = pdfDoc.getForm();

    // Register font as 'Helv' in AcroForm /DR/Font — required for /DA to work
    try {
        const acroDict = form.acroForm.dict;
        let dr = acroDict.get(PDFName.of('DR'));
        if (!dr) { dr = pdfDoc.context.obj({}); acroDict.set(PDFName.of('DR'), dr); }
        const drObj = pdfDoc.context.lookup(dr);
        let fd = drObj.get(PDFName.of('Font'));
        if (!fd) { fd = pdfDoc.context.obj({}); drObj.set(PDFName.of('Font'), fd); }
        const fdObj = pdfDoc.context.lookup(fd);
        fdObj.set(PDFName.of('Helv'), font.ref);
    } catch (_) {}

    let _n = 0;
    const uid = () => `_${Date.now()}_${++_n}`;

    return {
        field(value, jx, jy, jw, opts = {}) {
            if (!value && value !== 0) return;
            const sz = Math.max(opts.size || 8, 9);
            const h = opts.h || sz + 4;
            try {
                const f = form.createTextField(uid());
                f.setText(String(value));
                f.acroField.setDefaultAppearance(`/Helv ${sz} Tf 0 g`);
                f.addToPage(page, {
                    x: jx * sx,
                    y: pH - jy * sy - sz - 1,
                    width: jw * sx,
                    height: h,
                    textColor: rgb(0, 0, 0),
                    backgroundColor: rgb(1, 1, 1),
                    borderColor: rgb(1, 1, 1),
                });
                f.updateAppearances(font);
            } catch (e) { console.error('form field err:', e.message?.slice(0, 60)); }
        },
        check(on, jx, jy, sz = 9) {
            try {
                const f = form.createTextField(uid());
                f.setText(on ? 'X' : '');
                f.acroField.setDefaultAppearance(`/Helv ${Math.max(6, sz - 1)} Tf 0 g`);
                f.addToPage(page, {
                    x: jx * sx,
                    y: pH - jy * sy - sz + 3,
                    width: sz,
                    height: sz,
                    textColor: rgb(0, 0, 0),
                    backgroundColor: rgb(1, 1, 1),
                    borderColor: rgb(0.5, 0.5, 0.5),
                });
            } catch (e) { console.error('form check err:', e.message?.slice(0, 60)); }
        },
    };
}

// === VFX form fill — Requerimento_CMVilaFrancaXira.pdf ===
async function _fillVFX(pdfDoc, lift, inspType, requerente, req, pagamento) {
    const page = pdfDoc.getPages()[0];
    const { font } = await _loadPdfFonts(pdfDoc);
    const fw = _makeFormFields(pdfDoc, page, 37.208, 52.62, font);
    const addr = lift.address || {};
    const today = new Date().toLocaleDateString('pt-PT');
    const equip = _liftEquipmentType(lift);

    fw.field(req.name,    7.0,  8.371, 26.0);
    fw.field(req.address, 7.4,  9.459, 26.0);
    fw.field((req.cp || '') + (req.locality ? '  ' + req.locality : ''), 9.0, 10.539, 23.0);
    fw.field(req.nif,    26.5, 11.626, 10.0);
    fw.field(req.email,   7.0, 12.624, 26.0);
    fw.field(req.phone,   7.6, 13.689, 20.0);

    fw.check(inspType === '1a',             10.2, 24.078);
    fw.check(inspType === 'periodica',      17.2, 24.078);
    fw.check(inspType === 'reinspecao',     10.2, 24.648);
    fw.check(inspType === 'extraordinaria', 17.2, 24.648);

    fw.check(requerente === 'cliente', 10.5, 25.863);
    fw.check(requerente !== 'cliente', 17.4, 25.863);

    fw.check(equip === 'ASCENSOR',     10.5, 27.881);
    fw.check(equip === 'ESCADA',       18.0, 27.881);
    fw.check(equip === 'MONTA-CARGAS', 10.5, 28.466);
    fw.check(equip === 'TAPETE',       18.0, 28.466);

    fw.field(lift.municipalNumber || '', 10.55, 30.792, 4.0);
    fw.field(addr.street || '', 12.5, 31.954, 20.0);
    fw.field(addr.zipCode || addr.postcode || '', 9.2, 33.499, 14.0);
    fw.field(addr.city || addr.parish || '', 25.0, 33.499, 9.0);

    fw.field('FestLift - Elevadores e Serviços, Lda.', 12.9, 37.167, 22.0, { size: 7 });
    fw.field('515 924 741', 9.9, 38.172, 8.0);

    fw.check(pagamento === 'dinheiro' || pagamento === 'numerario' || pagamento === 'multibanco' || pagamento === 'transferencia', 12.2, 40.302);
    fw.check(pagamento === 'cheque', 12.2, 41.466);

    fw.field(today, 5.1, 46.258, 10.0);
}

// === Lisboa form fill — Requerimento_CMLisboa.pdf (page 2 of 3) ===
// All positions from pdf2json; AcroForm fields bypass content-stream transform offset
async function _fillLisboa(pdfDoc, lift, inspType, requerente, req) {
    const page = pdfDoc.getPages()[1];
    const { font } = await _loadPdfFonts(pdfDoc);
    const fw = _makeFormFields(pdfDoc, page, 37.201, 52.625, font);
    const addr = lift.address || {};
    const today = new Date().toLocaleDateString('pt-PT');
    const equip = _liftEquipmentType(lift);

    // Requerente type (left column: x≈2.55)
    fw.check(requerente !== 'cliente', 2.55, 9.682);  // Empresa de Manutenção
    fw.check(requerente === 'cliente', 2.55, 11.414); // Proprietário do Edifício

    // Billing data
    fw.field(req.name,                    4.8,  13.762, 22.0);
    fw.field(req.nif,                    29.5,  13.604,  7.5);
    fw.field(req.address,                 4.773, 14.789, 12.7);
    fw.field(req.cp || '',               21.0,  14.759,  3.5);
    fw.field(req.locality || '',         27.0,  14.752, 10.0);
    fw.field(req.phone || '',            10.0,  15.879,  5.5);
    fw.field(req.email || '',            18.0,  15.879, 19.0);

    // Notifications → send to Requerente
    fw.check(true, 18.3, 18.474);

    // Inspection type
    fw.check(inspType === 'periodica' || inspType === '1a', 2.7, 25.389);
    fw.check(inspType === 'reinspecao',                     8.5, 25.381);
    fw.check(inspType === 'extraordinaria',                 2.7, 26.658);

    // Equipment type
    fw.check(equip === 'ASCENSOR',       7.4, 27.895);
    fw.check(equip === 'MONTA-CARGAS',  11.3, 27.903);
    fw.check(equip === 'ESCADA',        16.3, 27.918);
    fw.check(equip === 'TAPETE',        22.1, 27.888);

    // Installation address
    fw.field(addr.street || '',                        4.833, 30.483, 20.0);
    fw.field(addr.zipCode || addr.postcode || '',     31.5,  30.513,  5.5);
    fw.field(addr.city || addr.parish || '',           5.0,  31.518, 22.0);

    // EMIE
    fw.field('FestLift - Elevadores e Serviços, Lda.', 18.304, 35.350, 18.0, { size: 7 });
    if (lift.municipalNumber) fw.field(lift.municipalNumber, 6.738, 36.409, 4.0);

    fw.field(today, 5.5, 45.837, 5.0);
}

// === Cascais form fill — Requerimento_CMCascais.pdf ===
// Positions from pdf2json W=37.188 H=52.625
// Uses direct drawText (no AcroForm/white-background boxes) so filled values
// never cover the original form labels.
async function _fillCascais(pdfDoc, lift, inspType, requerente, req) {
    const page = pdfDoc.getPages()[0];
    const { font, fontBold } = await _loadPdfFonts(pdfDoc);
    const pw = _makePageWriter(page, 37.188, 52.625, font, fontBold);
    const addr = lift.address || {};
    const today = new Date().toLocaleDateString('pt-PT');
    const equip = _liftEquipmentType(lift);

    // Coordinate offsets (measured empirically vs pdf2json readback):
    // DY = 0.75 units: pdf2json reports leading-adjusted line top, drawText needs baseline
    // DX = 0.25 units: pdf-lib content stream has +4pt X shift vs original PDF stream
    // CX = 0.50 units: checkpoint X inside ⇒ box (centre-ish), includes DX
    const DY = 0.75, DX = 0.25, CX = 0.65;
    const t = (v, jx, jy, opts = {}) => pw.text(v, jx + DX, jy + DY, opts);
    const c = (on, jx, jy) => { if (on) pw.check(jx + CX, jy + DY); };

    // Requerente
    t(req.name,    7.1,  11.730);                      // blank after "NOME" (~x 7.1)
    t(req.address, 7.6,  12.645);                      // blank "___" at x 7.782
    t(req.cp,      9.7,  13.553, { size: 7 });         // blank after "CÓDIGO POSTAL" x 9.935
    t(req.phone,  17.9,  13.553, { size: 7 });         // blank "___" at x 18.035
    t(req.nif,    13.2,  14.468, { size: 7 });         // blank ~x 13.4 (after "CONTRIBUINTE FISCAL Nº. ")

    c(requerente === 'cliente',  5.20, 15.563);        // ⇒ box at x 5.502
    c(requerente !== 'cliente', 20.80, 15.563);        // ⇒ box at x 21.170

    c(inspType === 'periodica' || inspType === '1a',  8.05, 17.738);  // ⇒ at x 8.315
    c(inspType === 'reinspecao',                     17.15, 17.738);  // ⇒ at x 17.510
    c(inspType === 'extraordinaria',                 23.60, 17.738);  // ⇒ at x 23.915

    t(addr.street || '',              7.6, 20.640);
    t(addr.city || addr.parish || '', 9.5, 23.325, { size: 7 }); // blank at x 9.695

    c(equip === 'ASCENSOR',      6.00, 26.033);        // ⇒ at x 6.200
    c(equip === 'MONTA-CARGAS', 11.10, 26.033);        // ⇒ at x 11.352
    c(equip === 'ESCADA',       17.60, 26.033);        // ⇒ at x 17.832
    c(equip === 'TAPETE',       25.40, 26.033);        // ⇒ at x 25.685

    t(lift.municipalNumber || '',                    27.2, 27.165, { size: 7 }); // blank after "ELEVADOR" x≈26.9
    t('FestLift - Elevadores e Serviços, Lda.',     13.7, 28.140, { size: 7 }); // label ends ~x 13.5
    t(today,                                          7.5, 31.050);

    // Carimbo da EMA — right column (x 21+), between header y 34.118 and signature y 36.098
    t('FestLift - Elevadores e Serviços, Lda.',     21.2, 34.700, { size: 9 });
    t('NIF: 515 924 741',                           21.2, 35.250, { size: 9 });
    t('Tel: 214 190 863',                           21.2, 35.800, { size: 9 });
}

// === Generic form fill for other municipalities ===
async function _fillGeneric(pdfDoc, lift, munName, inspType, requerente, req) {
    const PDFParser = require('pdf2json');
    const pdfPath = require('path').join(__dirname, 'uploads/requerimentos', REQUERIMENTO_FILES[munName]);

    const pageData = await new Promise((resolve, reject) => {
        const parser = new PDFParser(null, 1);
        parser.on('pdfParser_dataError', reject);
        parser.on('pdfParser_dataReady', d => resolve(d.Pages?.[0] || null));
        parser.loadPDF(pdfPath);
    });
    if (!pageData) return;

    const page = pdfDoc.getPages()[0];
    const { font } = await _loadPdfFonts(pdfDoc);
    const jW = pageData.Width || 37.208;
    const jH = pageData.Height || 52.625;
    // pdf2json t.w is in PDF points; convert to coordinate units (≈16 pts/unit for A4)
    const _ptToU = 842 / jH;
    const fw = _makeFormFields(pdfDoc, page, jW, jH, font);
    const texts = pageData.Texts.map(t => ({
        x: t.x, y: t.y,
        wU: (t.w || 0) / _ptToU,  // width in coordinate units
        text: decodeURIComponent(t.R.map(r => r.T).join('')).trim(),
    })).filter(t => t.text.length > 0);

    const addr = lift.address || {};
    const today = new Date().toLocaleDateString('pt-PT');
    const equip = _liftEquipmentType(lift);

    // Find first label matching any pattern (optionally skip elements before minX)
    const find = (patterns, minX = 0) => {
        const pat = Array.isArray(patterns) ? patterns : [patterns];
        for (const t of texts) {
            if (t.x < minX) continue;
            if (pat.some(p => t.text.toLowerCase().includes(p.toLowerCase()))) return t;
        }
        return null;
    };

    // Place a text field after a label.
    // Uses wU (width in coordinate units) to find real label right-edge so the
    // field starts after the label text and never overflows the page.
    // Also detects blank/underscore input zones on the same line (Sintra-style forms).
    const fld = (patterns, value, offX = 2.5, w = 15.0, opts = {}, minX = 0) => {
        const t = find(patterns, minX);
        if (!t || !value) return;
        // Label right-edge: prefer measured width (wU), fall back to char-count estimate
        const labelW = t.wU > 0.3 ? t.wU : t.text.length * 0.38;
        const labelEnd = t.x + labelW;

        // Case A: embedded label+dots in ONE element — "Nome ____..." or "contribuinte n.º ____"
        // Detect by: element starts with keyword AND rest is mostly underscores/dots
        const pat = Array.isArray(patterns) ? patterns : [patterns];
        const matchedKw = pat.find(p => t.text.toLowerCase().startsWith(p.toLowerCase()));
        if (matchedKw) {
            const afterKw = t.text.slice(matchedKw.length);
            const underscoreRatio = (afterKw.match(/[_\s\.]/g) || []).length / (afterKw.length || 1);
            if (underscoreRatio > 0.6 && afterKw.length > 4) {
                // Input area starts right after the keyword text
                const kwW = matchedKw.length * 0.40;
                const inputX = t.x + kwW + 0.1;
                const maxW2 = jW - inputX - 0.3;
                if (maxW2 >= 1) { fw.field(value, inputX, t.y, Math.min(w, maxW2), opts); return; }
            }
        }

        // Case B: blank/underscore element on the same y-line — Sintra/running-text forms
        const sameLineBlank = texts.find(el =>
            Math.abs(el.y - t.y) < 0.3 &&
            el.x > labelEnd &&
            /^[_\s\.]{4,}$/.test(el.text)
        );
        if (sameLineBlank) {
            const bW = Math.min(w, sameLineBlank.wU > 0.5 ? sameLineBlank.wU - 0.1 : w, jW - sameLineBlank.x - 0.3);
            if (bW >= 1) { fw.field(value, sameLineBlank.x, t.y, bW, opts); return; }
        }

        // Case B2: blank/underscore on the NEXT line — running-text forms where label ends
        // the line and the input area starts on the following line (e.g. Sintra lift address)
        const nextLineBlank = texts.find(el =>
            el.y > t.y && el.y - t.y < 1.6 &&
            /^[_\s\.]{4,}$/.test(el.text)
        );
        if (nextLineBlank) {
            const bW = Math.min(w, nextLineBlank.wU > 0.5 ? nextLineBlank.wU - 0.1 : w, jW - nextLineBlank.x - 0.3);
            if (bW >= 1) { fw.field(value, nextLineBlank.x, nextLineBlank.y, bW, opts); return; }
        }

        // Case C: standard — field starts at max(label+gap, label_x+offX)
        const fieldX = Math.max(t.x + offX, labelEnd + 0.2);
        // Cap width so the field stays within page bounds
        const maxW = jW - fieldX - 0.3;
        if (maxW < 1) return;
        fw.field(value, fieldX, t.y, Math.min(w, maxW), opts);
    };

    const chk = (patterns, on, offX = -1.2, minX = 0) => {
        const t = find(patterns, minX);
        if (t) fw.check(on, t.x + offX, t.y);
    };

    // Requerente fields
    fld(['Nome/', 'Nome:', 'Nome ', 'NOME', 'Nome/Firma', 'Nome/Denom', 'nome do requer',
         '(Identificação)', 'Identificação)'], req.name, 1.5, 22.0);
    fld(['Morada/', 'Morada:', 'Morada ', 'MORADA', 'Morada/Sede', 'MORADA / SEDE',
         'Domicílio/Sede', 'Domicilio/Sede', 'Sede', 'residente em'], req.address, 1.5, 22.0);
    fld(['Código Postal', 'Código postal', 'CÓDIGO POSTAL', 'CÓDIGO P',
         'Cód. Postal', '(cód. postal)', 'código postal', '(cód.', 'postal'], req.cp, 2.5, 8.0);
    // NIF — each municipality uses a different label
    fld(['Identificação Fiscal', 'N.I.F', 'NIF:', 'NIF/', 'Contribuinte/NIPC',
         'N.º de Contribuinte', 'N.º DE CONTRIBUINTE', 'Contribuinte *', 'Contribuinte Fiscal',
         'contribuinte n.º', 'de contribuinte /NIP', 'N.º C.'], req.nif, 1.5, 9.0);
    fld(['E-mail', 'email', 'Email', 'e-mail'], req.email, 1.5, 15.0);
    fld(['Telefone', 'Telef', 'N.º Telefone', 'Contacto Tel'], req.phone, 1.5, 10.0);

    if (inspType === 'periodica')           chk(['Periódica', 'Periodica', 'PERIÓDICA', 'PERIODICA', 'ção periódica'], true);
    else if (inspType === 'reinspecao')     chk(['Reinspecção', 'Reinspe', 'REINSPECÇÃO'], true);
    else if (inspType === '1a')             chk(['1.ª', '1ª', 'Primeira', '1.a'], true);
    else if (inspType === 'extraordinaria') chk(['Extraordinária', 'Extraordinar', 'EXTRAORDINÁRIA'], true);

    if (requerente === 'cliente') chk(['Proprietário', 'PROPRIETÁRIO'], true);
    else chk(['Empresa de Manutenção', 'EMPRESA DE MANUTENÇÃO', 'E.M.I.E', 'E.M.', 'E.M.I.E.'], true);

    if (equip === 'ASCENSOR')          chk(['Ascensor', 'ASCENSOR', 'Elevadores'], true);
    else if (equip === 'ESCADA')       chk(['Escada', 'ESCADA', 'Escadas Mec'], true);
    else if (equip === 'MONTA-CARGAS') chk(['Monta', 'MONTA', 'Monta Cargas'], true);
    else if (equip === 'TAPETE')       chk(['Tapete', 'TAPETE', 'Tapetes Rol'], true);

    // Municipal number
    fld(['N.º(s)', 'N.º elevador', 'N.º ascensor', 'Nº elevador', 'REF.ª DO PROCESSO', 'processo(s) Camará', 'Processo n', 'PROCESSO'], lift.municipalNumber, 2.5, 8.0);
    fld(['Instalado em', 'Local da instal', 'LOCAL /MORADA', 'Morada da instal', 'Instalação em', 'Instalado', 'sitos'], addr.street, 3.0, 18.0);
    fld(['Freguesia', 'FREGUESIA', 'Localidade', 'Localidade/Freg'], addr.city || addr.parish, 2.0, 10.0);
    // EMIE (Empresa de Manutenção) — search below requerente section (minX=0 but only after first occurrence)
    fld(['manutenção é efetuada por', 'Empresa de Manutenção de Elevadores', 'E.M.I.E', 'EMIE', 'empresa de manut'], 'FestLift - Elevadores e Serviços, Lda.', 3.0, 22.0, { size: 7 });
    fld(['Contribuinte', 'CONTRIBUINTE', 'NIF da emp', 'NIF Empresa'], '515 924 741', 2.5, 8.0);
    fld(['Data', '___/___/____', '__/__/____', 'de ____'], today, 0.5, 8.0);
}

const requerimentoExact = require('./services/requerimento-exact');

async function fillRequerimentoOriginal(lift, munName, inspType, requerente, clientData) {
    const { PDFDocument } = require('pdf-lib');
    const fs = require('fs');
    const path = require('path');

    const FESTLIFT = {
        name:     'FestLift - Elevadores e Serviços, Lda.',
        address:  'Av. do Parque 84B',
        cp:       '2635-609',
        locality: 'Rio de Mouro',
        nif:      '515 924 741',
        email:    'info@festlift.pt',
        phone:    '214 190 863',
    };

    const req = (requerente === 'cliente' && clientData) ? clientData : FESTLIFT;

    const munFile = REQUERIMENTO_FILES[munName];
    if (!munFile) throw new Error(`Formulário não disponível para ${munName}`);

    const pdfPath = path.join(__dirname, 'uploads/requerimentos', munFile);
    const pdfBytes = fs.readFileSync(pdfPath);
    const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });

    const pagamento = lift._reqPagamento || 'dinheiro';

    if (munName === 'Vila Franca de Xira') {
        await _fillVFX(pdfDoc, lift, inspType, requerente, req, pagamento);
    } else if (munName === 'Cascais') {
        await _fillCascais(pdfDoc, lift, inspType, requerente, req);
    } else if (munName === 'Lisboa') {
        await _fillLisboa(pdfDoc, lift, inspType, requerente, req);
    } else if (requerimentoExact.EXACT_FILLERS[munName]) {
        // Coordenadas exactas (pdf-parse) + validação — ver services/requerimento-exact.js
        const owner = { name: lift.clientName || (clientData && clientData.name) || '', nif: lift.nif || (clientData && clientData.nif) || '' };
        const r = await requerimentoExact.fillExact(munName, pdfDoc, pdfPath, { lift, inspType, requerente, req, owner });
        if (r.problems.length) console.warn(`⚠️ Requerimento ${munName}: colocação com problemas —`, r.problems.join(' | '));
    } else {
        await _fillGeneric(pdfDoc, lift, munName, inspType, requerente, req);
    }

    return Buffer.from(await pdfDoc.save());
}

// GET /api/lifts/:id/requerimento — gera PDF de requerimento preenchido
app.get('/api/lifts/:id/requerimento', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const { ObjectId } = require('mongodb');
        const liftId = req.params.id;
        if (!ObjectId.isValid(liftId)) return res.status(400).json({ success: false, message: 'ID inválido' });

        const lift = await db.collection('lifts').findOne({ _id: new ObjectId(liftId) });
        if (!lift) return res.status(404).json({ success: false, message: 'Elevador não encontrado' });

        const munName   = lift.municipality?.name || '';
        const inspType  = (req.query.type      || 'periodica').toLowerCase();
        const requerente = (req.query.requerente || 'festlift').toLowerCase();
        const pagamento  = (req.query.pagamento  || 'dinheiro').toLowerCase();

        // Attach pagamento to lift object for form fill
        lift._reqPagamento = pagamento;

        // Fetch client data if needed
        let clientData = null;
        if (requerente === 'cliente' && lift.clientId) {
            const client = await db.collection('clients').findOne(
                { _id: new (require('mongodb').ObjectId)(String(lift.clientId)) },
                { projection: { name: 1, address: 1, nif: 1, email: 1, phone: 1 } }
            );
            if (client) {
                clientData = {
                    name:     client.name || '',
                    address:  client.address?.street || client.address || '',
                    cp:       client.address?.zipCode || client.address?.postcode || '',
                    locality: client.address?.city || '',
                    nif:      client.nif || '',
                    email:    client.email || '',
                    phone:    client.phone || '',
                };
            }
        }

        const pdfBuffer = await fillRequerimentoOriginal(lift, munName, inspType, requerente, clientData);
        const sanitize = s => String(s).replace(/[/\\?%*:|"<>]/g, '-').replace(/\s+/g, '_');
        const filename = `Requerimento_${sanitize(munName || 'Municipio')}_${sanitize(lift.municipalNumber || lift._id)}.pdf`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(pdfBuffer);
    } catch (err) {
        console.error('❌ Erro ao gerar requerimento:', err);
        res.status(500).json({ success: false, message: err.message || 'Erro ao gerar requerimento' });
    }
});

// ========================================
// 📋 REQUERIMENTOS — generate / view / save / send
// ========================================

// Shared logic: fetch lift + optional client data for requerimento
async function _getReqLiftData(liftId, requerente) {
    const { ObjectId } = require('mongodb');
    const lift = await db.collection('lifts').findOne({ _id: new ObjectId(liftId) });
    if (!lift) throw Object.assign(new Error('Elevador não encontrado'), { status: 404 });
    let clientData = null;
    if (requerente === 'cliente' && lift.clientId) {
        const client = await db.collection('clients').findOne(
            { _id: new ObjectId(String(lift.clientId)) },
            { projection: { name: 1, address: 1, nif: 1, email: 1, phone: 1 } }
        );
        if (client) clientData = {
            name:     client.name || '',
            address:  client.address?.street || client.address || '',
            cp:       client.address?.zipCode || client.address?.postcode || '',
            locality: client.address?.city || '',
            nif:      client.nif || '',
            email:    client.email || '',
            phone:    client.phone || '',
        };
    }
    return { lift, clientData };
}

// POST /api/lifts/:id/requerimento/generate — generate, save file + DB record
app.post('/api/lifts/:id/requerimento/generate', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role))
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    try {
        const { ObjectId } = require('mongodb');
        const liftId = req.params.id;
        if (!ObjectId.isValid(liftId)) return res.status(400).json({ success: false, message: 'ID inválido' });

        const inspType   = (req.body.type      || 'periodica').toLowerCase();
        const requerente = (req.body.requerente || 'festlift').toLowerCase();
        const pagamento  = (req.body.pagamento  || 'dinheiro').toLowerCase();

        const { lift, clientData } = await _getReqLiftData(liftId, requerente);
        const munName = lift.municipality?.name || '';
        lift._reqPagamento = pagamento;

        const pdfBuffer = await fillRequerimentoOriginal(lift, munName, inspType, requerente, clientData);

        const fs = require('fs');
        const path = require('path');
        const sentDir = path.join(__dirname, 'uploads/requerimentos/sent');
        if (!fs.existsSync(sentDir)) fs.mkdirSync(sentDir, { recursive: true });

        const ts = Date.now();
        const sanitize = s => String(s).replace(/[/\\?%*:|"<>]/g, '-').replace(/\s+/g, '_');
        const filename = `Req_${sanitize(munName || 'Municipio')}_${sanitize(lift.municipalNumber || liftId)}_${inspType}_${ts}.pdf`;
        const filePath = path.join(sentDir, filename);
        fs.writeFileSync(filePath, pdfBuffer);

        const addrParts = lift.address && typeof lift.address === 'object'
            ? [lift.address.street, lift.address.zipCode, lift.address.city].filter(Boolean)
            : [lift.address].filter(Boolean);

        const record = {
            liftId: new ObjectId(liftId),
            munName,
            inspType,
            requerente,
            pagamento,
            status: 'draft',
            filename,
            pdfPath: `uploads/requerimentos/sent/${filename}`,
            municipalNumber: lift.municipalNumber || null,
            liftAddress: addrParts.join(', ') || null,
            createdAt: new Date(),
            createdBy: req.user.email || req.user.username || 'unknown',
        };
        const result = await db.collection('requerimentos').insertOne(record);
        const reqId = result.insertedId.toString();

        res.json({ success: true, id: reqId, filename, pdfUrl: `/api/requerimentos/${reqId}/pdf` });
    } catch (err) {
        console.error('❌ Erro ao gerar requerimento:', err);
        res.status(err.status || 500).json({ success: false, message: err.message || 'Erro ao gerar requerimento' });
    }
});

// GET /api/requerimentos/:id/pdf — serve PDF inline for browser viewing
app.get('/api/requerimentos/:id/pdf', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role))
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    try {
        const { ObjectId } = require('mongodb');
        const fs = require('fs');
        const path = require('path');
        if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const rec = await db.collection('requerimentos').findOne({ _id: new ObjectId(req.params.id) });
        if (!rec) return res.status(404).json({ success: false, message: 'Não encontrado' });
        const filePath = path.join(__dirname, rec.pdfPath);
        if (!fs.existsSync(filePath)) {
            // File missing — try to regenerate on-the-fly
            try {
                const liftDoc = await db.collection('lifts').findOne({ _id: rec.liftId });
                if (!liftDoc) return res.status(404).json({ success: false, message: 'Ficheiro PDF não encontrado e elevador não localizado para regenerar' });
                liftDoc._reqPagamento = rec.pagamento || 'dinheiro';
                const pdfBuf = await fillRequerimentoOriginal(liftDoc, rec.munName || '', rec.inspType || 'periodica', rec.requerente || 'festlift', null);
                // Save to a sanitized path and update DB record
                const sentDir = path.join(__dirname, 'uploads/requerimentos/sent');
                if (!fs.existsSync(sentDir)) fs.mkdirSync(sentDir, { recursive: true });
                const sanFn = s => String(s).replace(/[/\\?%*:|"<>]/g, '-').replace(/\s+/g, '_');
                const newFilename = `Req_${sanFn(rec.munName || 'Municipio')}_${sanFn(liftDoc.municipalNumber || rec.liftId)}_${rec.inspType || 'periodica'}_${Date.now()}.pdf`;
                const newFilePath = path.join(sentDir, newFilename);
                fs.writeFileSync(newFilePath, pdfBuf);
                await db.collection('requerimentos').updateOne(
                    { _id: rec._id },
                    { $set: { pdfPath: `uploads/requerimentos/sent/${newFilename}`, filename: newFilename } }
                );
                console.log(`♻️ Requerimento regenerado: ${newFilename}`);
                res.setHeader('Content-Type', 'application/pdf');
                res.setHeader('Content-Disposition', `inline; filename="${newFilename}"`);
                return res.send(pdfBuf);
            } catch (regenErr) {
                console.error('❌ Requerimento regen failed:', regenErr.message);
                return res.status(404).json({ success: false, message: 'Ficheiro PDF não encontrado. Por favor gere um novo requerimento.' });
            }
        }
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${rec.filename}"`);
        res.sendFile(filePath);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// GET /api/lifts/:id/requerimentos — list of all requerimentos for a lift
app.get('/api/lifts/:id/requerimentos', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role))
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    try {
        const { ObjectId } = require('mongodb');
        if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const recs = await db.collection('requerimentos')
            .find({ liftId: new ObjectId(req.params.id) })
            .sort({ createdAt: -1 }).limit(30).toArray();
        res.json({ success: true, requerimentos: recs });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/requerimentos/:id/save — mark as saved (proof of generation)
app.post('/api/requerimentos/:id/save', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role))
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    try {
        const { ObjectId } = require('mongodb');
        if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        await db.collection('requerimentos').updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { status: 'saved', savedAt: new Date() } }
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST /api/requerimentos/:id/send — send branded email + PDF to municipality
app.post('/api/requerimentos/:id/send', authenticateToken, emailLimiter, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role))
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    try {
        const { ObjectId } = require('mongodb');
        if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const rec = await db.collection('requerimentos').findOne({ _id: new ObjectId(req.params.id) });
        if (!rec) return res.status(404).json({ success: false, message: 'Requerimento não encontrado' });

        const { email } = req.body;
        if (!email) return res.status(400).json({ success: false, message: 'Email do município é obrigatório' });

        const fs = require('fs');
        const path = require('path');
        const filePath = path.join(__dirname, rec.pdfPath);
        let pdfB64;
        if (!fs.existsSync(filePath)) {
            // File missing — regenerate on-the-fly before sending
            try {
                const liftDoc = await db.collection('lifts').findOne({ _id: rec.liftId });
                if (!liftDoc) return res.status(404).json({ success: false, message: 'Ficheiro PDF não encontrado e elevador não localizado para regenerar' });
                liftDoc._reqPagamento = rec.pagamento || 'dinheiro';
                const pdfBuf = await fillRequerimentoOriginal(liftDoc, rec.munName || '', rec.inspType || 'periodica', rec.requerente || 'festlift', null);
                const sentDir = path.join(__dirname, 'uploads/requerimentos/sent');
                if (!fs.existsSync(sentDir)) fs.mkdirSync(sentDir, { recursive: true });
                const sanFn = s => String(s).replace(/[/\\?%*:|"<>]/g, '-').replace(/\s+/g, '_');
                const newFilename = `Req_${sanFn(rec.munName || 'Municipio')}_${sanFn(liftDoc.municipalNumber || rec.liftId)}_${rec.inspType || 'periodica'}_${Date.now()}.pdf`;
                const newFilePath = path.join(sentDir, newFilename);
                fs.writeFileSync(newFilePath, pdfBuf);
                await db.collection('requerimentos').updateOne(
                    { _id: rec._id },
                    { $set: { pdfPath: `uploads/requerimentos/sent/${newFilename}`, filename: newFilename } }
                );
                pdfB64 = pdfBuf.toString('base64');
                console.log(`♻️ Requerimento regenerado para envio: ${newFilename}`);
            } catch (regenErr) {
                console.error('❌ Requerimento regen failed:', regenErr.message);
                return res.status(404).json({ success: false, message: 'Ficheiro PDF não encontrado. Por favor gere um novo requerimento.' });
            }
        } else {
            pdfB64 = fs.readFileSync(filePath).toString('base64');
        }

        const INSP_LABELS = {
            periodica: 'Inspeção Periódica', reinspecao: 'Reinspecção',
            '1a': '1.ª Inspeção', extraordinaria: 'Inspeção Extraordinária'
        };
        const inspLabel = INSP_LABELS[rec.inspType] || rec.inspType;
        const today = new Date().toLocaleDateString('pt-PT', { day: '2-digit', month: '2-digit', year: 'numeric' });
        const munName  = escapeHtml(rec.munName || '');
        const liftRef  = escapeHtml(rec.municipalNumber || '—');
        const liftAddr = escapeHtml(rec.liftAddress || '—');

        const bodyHtml = `
<p>Exmos. Srs.,</p>
<p>A <strong>FestLift — Elevadores e Serviços, Lda.</strong>, empresa de manutenção de elevadores com NIF <strong>515 924 741</strong>, vem por este meio solicitar o agendamento de <strong>${inspLabel}</strong> para o(s) elevador(es) adiante identificado(s).</p>
<table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:13px;">
  <tr style="background:#f0f4f8;"><td style="padding:8px 12px;font-weight:600;width:42%;border:1px solid #dee2e6;">Câmara Municipal</td><td style="padding:8px 12px;border:1px solid #dee2e6;">${munName}</td></tr>
  <tr><td style="padding:8px 12px;font-weight:600;border:1px solid #dee2e6;">N.º processo camarário</td><td style="padding:8px 12px;border:1px solid #dee2e6;">${liftRef}</td></tr>
  <tr style="background:#f0f4f8;"><td style="padding:8px 12px;font-weight:600;border:1px solid #dee2e6;">Morada da instalação</td><td style="padding:8px 12px;border:1px solid #dee2e6;">${liftAddr}</td></tr>
  <tr><td style="padding:8px 12px;font-weight:600;border:1px solid #dee2e6;">Tipo de inspecção</td><td style="padding:8px 12px;border:1px solid #dee2e6;">${inspLabel}</td></tr>
</table>
<p>Em anexo enviamos o formulário de requerimento devidamente preenchido, pronto a ser processado pelos serviços camarários.</p>
<p>Agradecemos a vossa atenção e ficamos ao dispor para qualquer esclarecimento adicional.</p>
<p style="margin-top:20px;">Com os melhores cumprimentos,</p>
<p><strong>FestLift — Elevadores e Serviços, Lda.</strong><br>
Av. do Parque 84B, Rio de Mouro, 2635-609<br>
Tel: +351 214 190 863 &nbsp;|&nbsp; <a href="mailto:info@festlift.pt" style="color:#1565c0;">info@festlift.pt</a></p>
<p style="font-size:11px;color:#999;margin-top:12px;">Data: ${today}</p>`;

        const subject = `Requerimento de ${inspLabel} — Elevador ${liftRef} — ${munName}`;
        const html = emailService._tpl('#1565c0', `📋 Requerimento — ${inspLabel}`, bodyHtml);
        await emailService._sendEmail(email, subject, html, [{ name: rec.filename, content: pdfB64 }]);

        await db.collection('requerimentos').updateOne(
            { _id: new ObjectId(req.params.id) },
            { $set: { status: 'sent', sentAt: new Date(), sentTo: email, savedAt: new Date() } }
        );
        res.json({ success: true, message: `Requerimento enviado para ${email}` });
    } catch (err) {
        console.error('❌ Erro ao enviar requerimento:', err);
        res.status(500).json({ success: false, message: err.message || 'Erro ao enviar email' });
    }
});

// DELETE /api/requerimentos/:id — remove record + file
app.delete('/api/requerimentos/:id', authenticateToken, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role))
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    try {
        const { ObjectId } = require('mongodb');
        if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'ID inválido' });
        const rec = await db.collection('requerimentos').findOne({ _id: new ObjectId(req.params.id) });
        if (!rec) return res.status(404).json({ success: false, message: 'Não encontrado' });
        const fs = require('fs');
        const path = require('path');
        const filePath = path.join(__dirname, rec.pdfPath);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        await db.collection('requerimentos').deleteOne({ _id: new ObjectId(req.params.id) });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ========================================
// 👥 USERS API ENDPOINTS
// ========================================

// GET /api/users/profile - профіль поточного користувача
app.get('/api/users/profile', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const userId = req.user.id || req.user.userId;
        
        // Перевірка чи userId є валідним ObjectId
        let query;
        if (ObjectId.isValid(userId)) {
            query = { _id: new ObjectId(userId) };
        } else {
            // Якщо userId - це email або username
            query = { $or: [{ email: userId }, { username: userId }] };
        }
        
        const user = await db.collection('users').findOne(
            query,
            { projection: { password: 0 } }
        );
        
        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'Utilizador não encontrado'
            });
        }
        
        res.json({
            success: true,
            data: user
        });
    } catch (error) {
        console.error('❌ Erro ao obter perfil:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter perfil',
            error: error.message
        });
    }
});

// GET /api/users/by-email?email=... - пошук клієнта по email (для автозаповнення)
app.get('/api/users/by-email', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, error: 'Sem permissão' });
        }

        const email = (req.query.email || '').trim().toLowerCase();
        if (!email) return res.status(400).json({ success: false, error: 'Email не вказано' });

        const user = await db.collection('users').findOne(
            { email: { $regex: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
            { projection: { password: 0 } }
        );
        if (!user) return res.status(404).json({ success: false, error: 'Utilizador não encontrado' });

        res.json({ success: true, data: user });
    } catch (error) {
        console.error('❌ Помилка пошуку по email:', error);
        res.status(500).json({ success: false, error: 'Erro do servidor' });
    }
});

// GET /api/users/technicians - список техніків (для призначення)
app.get('/api/users/technicians', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Sem permissão' });
        }

        const technicians = await db.collection('users').find(
            { role: { $in: ['technician', 'tech'] } },
            { projection: { password: 0, tempPasswordHint: 0, loginAttempts: 0, lockUntil: 0 } }
        ).toArray();

        res.json(technicians);
    } catch (error) {
        console.error('❌ Erro ao carregar técnicos:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar técnicos'
        });
    }
});

// GET /api/technicians - список техніків для TechnicianManager
app.get('/api/technicians', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Sem permissão' });
        }

        const technicians = await db.collection('users').find(
            { role: { $in: ['technician', 'tech'] } },
            { projection: { password: 0 } }
        ).toArray();

        // Нормалізуємо формат для technician-manager.js
        const result = technicians.map(t => ({
            id: t._id,
            firstName: t.firstName || t.name?.split(' ')[0] || t.username || '',
            lastName: t.lastName || t.name?.split(' ').slice(1).join(' ') || '',
            email: t.email || '',
            phone: t.phone || '',
            specialty: t.specialty || 'general',
            status: t.status || 'offline',
            skills: t.skills || [],
            workload: t.workload || 'low',
            currentAssignments: t.currentAssignments || 0,
            avatar: t.avatar || null,
            location: t.location || null,
            notes: t.notes || ''
        }));

        res.json(result);
    } catch (error) {
        console.error('❌ Erro ao carregar técnicos:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar técnicos'
        });
    }
});

// ─────────────────────────────────────────────────────────────
// 🔧 Helper: create a user + send invitation email
// role: 'client' | 'technician'
// ─────────────────────────────────────────────────────────────
async function createUserWithInvite(userData, role, createdBy, req) {
    const email = (userData.email || '').trim().toLowerCase();
    if (!email) throw new Error('Email obrigatório');

    const existing = await db.collection('users').findOne({ email });
    if (existing) {
        return { user: existing, created: false };
    }

    const rawPassword =
        Math.random().toString(36).slice(2, 6).toUpperCase() +
        Math.floor(1000 + Math.random() * 9000) +
        ['!', '@', '#', '$'][Math.floor(Math.random() * 4)];

    const hashedPassword = await bcrypt.hash(rawPassword, 10);

    const nameParts = (userData.firstName || userData.name || '').trim().split(/\s+/);
    const newDoc = {
        email,
        username: email.split('@')[0],
        firstName: userData.firstName || nameParts[0] || '',
        lastName: userData.lastName || nameParts.slice(1).join(' ') || '',
        phone: userData.phone || '',
        password: hashedPassword,
        role,
        isActive: true,
        status: 'offline',
        specialty: userData.specialty || undefined,
        skills: userData.skills || [],
        notes: userData.notes || '',
        createdAt: new Date().toISOString(),
        createdBy,
        mustChangePassword: true,  // Примусова зміна пароля при першому вході
        tempPasswordHint: rawPassword  // Відображається в профілі до зміни пароля
    };
    // Remove undefined fields
    Object.keys(newDoc).forEach(k => newDoc[k] === undefined && delete newDoc[k]);

    const inserted = await db.collection('users').insertOne(newDoc);
    newDoc._id = inserted.insertedId;

    // Send invitation email
    const siteBase = process.env.SITE_URL || `${req.protocol}://${req.headers.host}`;
    const roleLabel = role === 'client' ? 'cliente' : 'técnico';
    const roleIcon  = role === 'client' ? '🏢' : '🔧';

    const inviteHtml = `<!DOCTYPE html>
<html lang="pt"><head><meta charset="UTF-8">
<style>
  body{font-family:Arial,sans-serif;background:#f4f4f4;margin:0;padding:0}
  .wrap{max-width:600px;margin:30px auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.12)}
  .header{background:linear-gradient(135deg,#1a237e,#1565c0);padding:32px 30px;text-align:center;color:#fff}
  .header h1{margin:0;font-size:26px}.header p{margin:6px 0 0;font-size:14px;opacity:.85}
  .body{padding:32px 30px}.body h2{color:#1a237e;font-size:20px;margin-top:0}
  .creds{background:#e8f0fe;border-left:4px solid #1565c0;border-radius:6px;padding:18px 22px;margin:20px 0}
  .creds p{margin:6px 0;font-size:15px}.creds strong{color:#1a237e}
  .creds code{background:#fff;padding:3px 8px;border-radius:4px;font-size:15px;letter-spacing:1px;border:1px solid #c5cae9}
  .btn{display:inline-block;background:#1565c0;color:#fff!important;text-decoration:none;padding:13px 32px;border-radius:6px;font-size:15px;font-weight:bold;margin-top:20px}
  .footer{background:#f8f9fa;padding:18px 30px;text-align:center;font-size:12px;color:#888}
</style></head><body>
<div class="wrap">
  <div class="header"><h1>${roleIcon} FestLift</h1><p>Plataforma de Gestão de Elevadores</p></div>
  <div class="body">
    <h2>Bem-vindo(a)${newDoc.firstName ? ', ' + newDoc.firstName : ''}!</h2>
    <p>Foi registado(a) como <strong>${roleLabel}</strong> na plataforma <strong>FestLift</strong>.</p>
    <div class="creds">
      <p>🔐 <strong>Os seus dados de acesso:</strong></p>
      <p><strong>Email:</strong> <code>${email}</code></p>
      <p>A sua palavra-passe temporária será comunicada pelo administrador da conta.</p>
    </div>
    <p style="font-size:13px;color:#e53935;font-weight:bold">⚠️ Por razões de segurança, altere a sua palavra-passe após o primeiro login.</p>
    <a href="${siteBase}/pages/auth/login.html" class="btn">Entrar na plataforma →</a>
  </div>
  <div class="footer">FestLift Portugal &bull; Email automático — não responda.</div>
</div></body></html>`;

    let emailSent = false;
    let emailError = null;
    if (!SEND_WELCOME_EMAILS) {
        console.log(`📭 [DEV] Email de boas-vindas não enviado para ${email} — SEND_WELCOME_EMAILS desativado`);
    } else {
        try {
            await emailService.sendEmail(email, `🏢 FestLift — Bem-vindo(a)! Dados de acesso (${roleLabel})`, inviteHtml);
            emailSent = true;
            console.log(`✅ Convite enviado para ${role} ${email}`);
        } catch (e) {
            emailError = e.message;
            console.warn(`⚠️ Falha ao enviar convite para ${email}:`, e.message);
        }
    }

    return { user: newDoc, created: true, rawPassword, emailSent, emailError };
}

// GET /api/clients - lista todos os clientes (users com role=client)
app.get('/api/clients', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const clients = await db.collection('users').find(
            { role: 'client' },
            { projection: { password: 0 } }
        ).sort({ createdAt: -1 }).toArray();
        res.json({ success: true, data: clients, total: clients.length });
    } catch (error) {
        console.error('❌ Erro ao listar clientes:', error);
        res.status(500).json({ success: false, message: error.message || 'Erro ao listar clientes' });
    }
});

// POST /api/clients - dispatcher cria novo cliente (User com role=client)
app.post('/api/clients', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const { user, created, rawPassword, emailSent, emailError } = await createUserWithInvite(
            req.body, 'client', req.user.username, req
        );
        res.json({
            success: true,
            id: user._id,
            _id: user._id,
            ...user,
            password: undefined,
            newClient: created ? { email: user.email, password: rawPassword, emailSent, emailError } : null,
            message: created ? 'Cliente criado com sucesso' : 'Cliente já existe'
        });
    } catch (error) {
        console.error('❌ Erro ao criar cliente:', error);
        res.status(500).json({ success: false, message: error.message || 'Erro ao criar cliente' });
    }
});

// PUT /api/clients/:id - actualizar cliente
app.put('/api/clients/:id', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const { ObjectId } = require('mongodb');
        const updateData = { ...req.body };
        delete updateData._id; delete updateData.id; delete updateData.password;
        // 🔒 Запобігання ескалації привілеїв: role/campos de identidade não editáveis por aqui
        delete updateData.role; delete updateData.tempPasswordHint; delete updateData.mustChangePassword;
        delete updateData.createdAt; delete updateData.createdBy;
        // Синхронізуємо clientType з type щоб обидва поля були актуальні
        if (updateData.type) updateData.clientType = updateData.type;
        updateData.updatedAt = new Date().toISOString();
        updateData.updatedBy = req.user.username;

        // 🔒 Só permite editar utilizadores que já são clientes (impede alterar admins/técnicos)
        const result = await db.collection('users').updateOne(
            { _id: new ObjectId(req.params.id), role: 'client' },
            { $set: updateData }
        );
        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Cliente não encontrado' });
        }
        res.json({ success: true, message: 'Cliente actualizado' });
    } catch (error) {
        console.error('❌ Erro ao actualizar cliente:', error);
        res.status(500).json({ success: false, message: 'Erro ao actualizar cliente' });
    }
});

// POST /api/technicians - dispatcher cria novo técnico (User com role=technician)
app.post('/api/technicians', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const { user, created, rawPassword, emailSent, emailError } = await createUserWithInvite(
            req.body, 'technician', req.user.username, req
        );
        res.json({
            success: true,
            id: user._id,
            _id: user._id,
            ...user,
            password: undefined,
            newUser: created ? { email: user.email, password: rawPassword, emailSent, emailError } : null,
            message: created ? 'Técnico criado com sucesso' : 'Técnico já existe'
        });
    } catch (error) {
        console.error('❌ Erro ao criar técnico:', error);
        res.status(500).json({ success: false, message: error.message || 'Erro ao criar técnico' });
    }
});

// PUT /api/technicians/:id - actualizar técnico
app.put('/api/technicians/:id', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }
        const { ObjectId } = require('mongodb');
        const updateData = { ...req.body };
        delete updateData._id; delete updateData.id; delete updateData.password;
        // 🔒 Запобігання ескалації привілеїв: role/campos de identidade não editáveis por aqui
        delete updateData.role; delete updateData.tempPasswordHint; delete updateData.mustChangePassword;
        delete updateData.createdAt; delete updateData.createdBy;
        updateData.updatedAt = new Date().toISOString();
        updateData.updatedBy = req.user.username;

        // 🔒 Só permite editar utilizadores que já são técnicos (impede alterar admins/clientes)
        const result = await db.collection('users').updateOne(
            { _id: new ObjectId(req.params.id), role: { $in: ['technician', 'tech'] } },
            { $set: updateData }
        );
        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Técnico não encontrado' });
        }
        res.json({ success: true, message: 'Técnico actualizado' });
    } catch (error) {
        console.error('❌ Erro ao actualizar técnico:', error);
        res.status(500).json({ success: false, message: 'Erro ao actualizar técnico' });
    }
});

// GET /api/users - отримання користувачів (тільки admin)
app.get('/api/users', authenticateToken, async (req, res) => {
    try {
        // Диспетчери можуть бачити клієнтів і техніків але повинні вказати role=
        if (req.user.role === 'dispatcher') {
            const allowedRoles = ['client', 'technician', 'tech']; // додано 'tech' для сумісності

            // Диспетчер зобов'язаний передати ?role= (без фільтра — 403)
            if (!req.query.role) {
                return res.status(403).json({
                    success: false,
                    message: 'Acesso negado. Диспетчери повинні вказати параметр role.'
                });
            }

            // Якщо запитують конкретну роль - перевіряємо чи вона дозволена
            if (req.query.role && !allowedRoles.includes(req.query.role)) {
                return res.status(403).json({
                    success: false,
                    message: 'Acesso negado. Диспетчери можуть переглядати тільки клієнтів та техніків.'
                });
            }
            
            // Нормалізуємо роль: технік може зберігатися в БД як 'tech' або 'technician'
            let requestedRole = req.query.role;
            if (requestedRole === 'tech' || requestedRole === 'technician') {
                requestedRole = { $in: ['tech', 'technician'] };
            }

            // Якщо role вказано - повертаємо тільки цю роль, інакше - всі дозволені
            const filter = requestedRole
                ? { role: requestedRole }
                : { role: { $in: ['client', 'technician', 'tech'] } };
            
            const users = await db.collection('users').find(
                filter,
                { projection: { password: 0, tempPasswordHint: 0, loginAttempts: 0, lockUntil: 0 } }
            ).toArray();
            
            // Додати підрахунок ліфтів для кожного клієнта
            if (req.query.role === 'client') {
                const liftsCollection = db.collection('lifts');
                
                for (let user of users) {
                    // Підрахувати ліфти клієнта - перевіряємо всі можливі формати
                    const userId = user._id.toString();
                    const orConditions = [
                        { client: userId },
                        { client: user._id },
                        { 'client._id': userId },
                        { 'client._id': user._id }
                    ];
                    // Only add email/phone conditions when they have real values
                    if (user.email) orConditions.push({ clientEmail: user.email.toLowerCase() });
                    if (user.phone && user.phone.trim()) orConditions.push({ clientPhone: user.phone });
                    const liftCount = await liftsCollection.countDocuments({ $or: orConditions });
                    user.liftsCount = liftCount;
                    console.log(`📊 Клієнт ${user.email}: ${liftCount} ліфтів`);
                }
            }
            
            return res.json({
                success: true,
                data: users
            });
        }
        
        // Адміністратори можуть бачити всіх
        if (req.user.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'Acesso negado. Тільки адміністратори можуть переглядати список користувачів.'
            });
        }
        
        // Адмін: підтримуємо фільтрацію по role query param
        let adminFilter = {};
        if (req.query.role) {
            // Нормалізуємо: 'tech' -> 'technician'
            const roleQuery = req.query.role === 'tech' ? 'technician' : req.query.role;
            adminFilter = { role: { $in: [roleQuery, req.query.role] } };
        }
        const users = await db.collection('users').find(adminFilter, {
            projection: { password: 0, tempPasswordHint: 0, loginAttempts: 0, lockUntil: 0 }
        }).toArray();

        // Підрахунок ліфтів для клієнтів (тільки коли фільтр role=client)
        if (req.query.role === 'client') {
            const liftsCollection = db.collection('lifts');
            for (let user of users) {
                const userId = user._id.toString();
                const orConditions = [
                    { client: userId },
                    { client: user._id },
                    { 'client._id': userId },
                    { 'client._id': user._id }
                ];
                if (user.email) orConditions.push({ clientEmail: user.email.toLowerCase() });
                if (user.phone && user.phone.trim()) orConditions.push({ clientPhone: user.phone });
                user.liftsCount = await liftsCollection.countDocuments({ $or: orConditions });
                console.log(`📊 Admin query — клієнт ${user.email}: ${user.liftsCount} ліфтів`);
            }
        }
        
        // Повертаємо в форматі { success: true, data: [...] } для сумісності
        res.json({
            success: true,
            data: users
        });
    } catch (error) {
        console.error('❌ Erro ao obter utilizadores:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter utilizadores'
        });
    }
});

// POST /api/auth/heartbeat — update lastSeen so the users page can show "Online" badge
app.post('/api/auth/heartbeat', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, error: 'DB not ready' });
        const { ObjectId } = require('mongodb');
        const userId = req.user.id || req.user.userId;
        await db.collection('users').updateOne(
            { _id: new ObjectId(userId) },
            { $set: { lastSeen: new Date() } }
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /api/auth/status - Перевірка статусу автентифікації
app.get('/api/auth/status', authenticateToken, (req, res) => {
    res.json({
        success: true,
        authenticated: true,
        user: {
            id: req.user.id || req.user.userId,
            email: req.user.email,
            role: req.user.role,
            username: req.user.username
        }
    });
});

// GET /api/analytics/dashboard - Dashboard статистика
app.get('/api/analytics/dashboard', authenticateToken, async (req, res) => {
    try {
        const allowedRoles = ['admin', 'dispatcher'];
        if (!allowedRoles.includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: 'Acesso negado. Тільки адміністратори та диспетчери можуть переглядати аналітику.'
            });
        }
        
        const stats = {
            totalLifts: await db.collection('lifts').countDocuments(),
            totalRequests: await db.collection('requests').countDocuments(),
            pendingRequests: await db.collection('requests').countDocuments({ status: 'pending' }),
            inProgressRequests: await db.collection('requests').countDocuments({ status: 'in_progress' }),
            completedRequests: await db.collection('requests').countDocuments({ status: 'completed' }),
            totalUsers: await db.collection('users').countDocuments(),
            totalTechnicians: await db.collection('users').countDocuments({ role: { $in: ['tech', 'technician'] } }),
            totalClients: await db.collection('users').countDocuments({ role: 'client' }),
            totalOrcamentos: await db.collection('orcamentos').countDocuments(),
            recentRequests: await db.collection('requests').find().sort({ createdAt: -1 }).limit(5).toArray()
        };
        
        res.json({
            success: true,
            data: stats
        });
    } catch (error) {
        console.error('❌ Помилка отримання dashboard статистики:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter estatísticas'
        });
    }
});

// GET /api/ai/health - Перевірка AI системи
app.get('/api/ai/health', authenticateToken, async (req, res) => {
    try {
        const hasApiKey = !!process.env.GEMINI_API_KEY;
        const hasModel = !!process.env.GOOGLE_AI_MODEL;
        const isOllama = AI_PROVIDER === 'ollama' || (AI_PROVIDER === 'auto' && _ollamaCache.available === true);
        const provider = isOllama ? `Ollama (${OLLAMA_MODEL})` : 'Google Gemini 3 Flash';
        const configured = isOllama ? true : (hasApiKey && hasModel);
        const status = configured ? 'configured' : 'missing_api_key';
        
        res.json({
            success: true,
            status,
            provider,
            model: isOllama ? OLLAMA_MODEL : (process.env.GOOGLE_AI_MODEL || 'gemini-2.5-flash'),
            configured,
            features: {
                chat: configured,
                pdfAnalysis: configured,
                voiceInput: true,
                voiceOutput: true
            }
        });
    } catch (error) {
        console.error('❌ Erro na verificação do sistema AI:', error);
        res.status(500).json({
            success: false,
            message: 'Erro na verificação do sistema AI',
            error: error.message
        });
    }
});

// POST /api/users - створення користувача
app.post('/api/users', authenticateToken, async (req, res) => {
    try {
        const { email, password, firstName, lastName, role, status } = req.body;

        // 🔒 Тільки admin та dispatcher можуть створювати юзерів
        if (!['admin', 'dispatcher'].includes(req.user.role)) {
            console.warn(`⛔ ${req.user.role} ${req.user.email} спробував POST /api/users`);
            return res.status(403).json({ success: false, error: 'Acesso negado' });
        }

        // Перевірка обов'язкових полів
        if (!email || !password || !firstName || !lastName || !role) {
            return res.status(400).json({
                success: false,
                error: 'Заповніть всі обов\'язкові поля'
            });
        }

        // 🔒 Валідація ролі — dispatcher не може створювати admin/dispatcher
        const validRoles = ['client', 'technician', 'admin', 'dispatcher'];
        if (!validRoles.includes(role)) {
            return res.status(400).json({ success: false, error: 'Papel inválido' });
        }
        if (req.user.role === 'dispatcher' && !['client', 'technician'].includes(role)) {
            return res.status(403).json({
                success: false,
                error: 'Os operadores só podem criar clientes e técnicos'
            });
        }

        // Перевірка чи email вже існує
        const existingUser = await db.collection('users').findOne({ email });
        if (existingUser) {
            return res.status(400).json({
                success: false,
                error: 'Utilizador com este email já existe'
            });
        }

        // Хешування пароля
        const hashedPassword = await bcrypt.hash(password, 10);

        // Генеруємо username з email (до @)
        const username = email.split('@')[0];

        const { phone, company, address } = req.body;
        const newUser = {
            email,
            username,
            password: hashedPassword,
            firstName,
            lastName,
            phone: phone || '',
            company: company || '',
            address: address || '',
            role,
            status: status || 'active',
            createdAt: new Date(),
            updatedAt: new Date()
        };

        const result = await db.collection('users').insertOne(newUser);
        
        // Віддаємо користувача без пароля
        const { password: _, ...userWithoutPassword } = newUser;
        
        console.log('✅ Створено користувача:', email);
        res.status(201).json({
            success: true,
            data: { ...userWithoutPassword, _id: result.insertedId }
        });
    } catch (error) {
        console.error('❌ Erro ao criar utilizador:', error);
        res.status(500).json({
            success: false,
            error: 'Erro ao criar utilizador'
        });
    }
});

// PUT /api/users/:id - оновлення користувача
app.put('/api/users/:id', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');

        // 🔒 Тільки admin та dispatcher можуть оновлювати юзерів
        if (!['admin', 'dispatcher'].includes(req.user.role)) {
            console.warn(`⛔ ${req.user.role} ${req.user.email} спробував PUT /api/users/:id`);
            return res.status(403).json({ success: false, error: 'Acesso negado' });
        }

        // 🔒 Валідація ObjectId
        if (!isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, error: 'ID inválido' });
        }
        const userId = new ObjectId(req.params.id);
        const { email, password, firstName, lastName, role, status, phone, company, address } = req.body;

        // 🔒 Диспетчер не може змінювати роль на admin/dispatcher
        if (req.user.role === 'dispatcher' && role) {
            if (!['client', 'technician'].includes(role)) {
                return res.status(403).json({
                    success: false,
                    error: 'Os operadores só podem editar clientes e técnicos'
                });
            }
        }

        // 🔒 ОБМЕЖЕННЯ ДЛЯ ДИСПЕТЧЕРА: не може редагувати адмінів та інших диспетчерів
        // (не тільки коли міняється role — навіть зміна пароля/email іншого адміна є захопленням акаунту)
        if (req.user.role === 'dispatcher') {
            const userToUpdate = await db.collection('users').findOne({ _id: userId });
            if (!userToUpdate) {
                return res.status(404).json({ success: false, error: 'Utilizador não encontrado' });
            }
            if (userToUpdate.role === 'admin' || userToUpdate.role === 'dispatcher') {
                console.warn(`⛔ Диспетчер ${req.user.email} спробував PUT іншого ${userToUpdate.role}`);
                return res.status(403).json({
                    success: false,
                    error: 'Os operadores não podem editar administradores ou outros operadores'
                });
            }
        }

        const updateData = {
            updatedAt: new Date()
        };

        if (email) updateData.email = email;
        if (firstName) updateData.firstName = firstName;
        if (lastName) updateData.lastName = lastName;
        if (role) updateData.role = role;
        if (status) updateData.status = status;
        if (phone !== undefined) updateData.phone = phone;
        if (company !== undefined) updateData.company = company;
        if (address !== undefined) updateData.address = address;

        // Клієнтські поля
        const { companyName, clientType, priority, contactPerson, contactPosition, contractInfo, notes } = req.body;
        if (companyName !== undefined) updateData.companyName = companyName;
        if (clientType !== undefined) updateData.clientType = clientType;
        if (priority !== undefined) updateData.priority = priority;
        if (contactPerson !== undefined) updateData.contactPerson = contactPerson;
        if (contactPosition !== undefined) updateData.contactPosition = contactPosition;
        if (contractInfo !== undefined) updateData.contractInfo = contractInfo;
        if (notes !== undefined) updateData.notes = notes;

        // Якщо є новий пароль - хешуємо
        if (password) {
            updateData.password = await bcrypt.hash(password, 10);
        }

        const result = await db.collection('users').findOneAndUpdate(
            { _id: userId },
            { $set: updateData },
            { returnDocument: 'after', projection: { password: 0 } }
        );

        if (!result) {
            return res.status(404).json({
                success: false,
                error: 'Utilizador não encontrado'
            });
        }

        if (password) revokeUserTokens(userId); // 🔐 password mudou — invalida sessões antigas

        console.log('✅ Оновлено користувача:', userId);
        res.json({
            success: true,
            data: result
        });
    } catch (error) {
        console.error('❌ Erro ao atualizar utilizador:', error);
        // Duplicate email
        if (error.code === 11000 || (error.message && error.message.includes('E11000'))) {
            return res.status(409).json({
                success: false,
                error: 'Este email já está a ser utilizado por outro utilizador'
            });
        }
        res.status(500).json({
            success: false,
            error: 'Erro ao atualizar utilizador'
        });
    }
});

// DELETE /api/users/:id - видалення користувача
app.delete('/api/users/:id', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');

        // 🔒 Тільки admin та dispatcher можуть видаляти юзерів
        if (!['admin', 'dispatcher'].includes(req.user.role)) {
            console.warn(`⛔ ${req.user.role} ${req.user.email} спробував DELETE /api/users/:id`);
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        // 🔒 Валідація ObjectId
        if (!isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'ID inválido' });
        }
        const userId = new ObjectId(req.params.id);
        
        // Перевіряємо що користувач не видаляє сам себе
        if ((req.user.id || req.user.userId) === req.params.id) {
            return res.status(400).json({
                success: false,
                message: 'Não pode eliminar a sua própria conta'
            });
        }
        
        // 🔒 ОБМЕЖЕННЯ ДЛЯ ДИСПЕТЧЕРА: не може видаляти адмінів та диспетчерів
        if (req.user.role === 'dispatcher') {
            // Спочатку знаходимо користувача, якого хочуть видалити
            const userToDelete = await db.collection('users').findOne({ _id: userId });
            
            if (!userToDelete) {
                return res.status(404).json({
                    success: false,
                    message: 'Utilizador não encontrado'
                });
            }
            
            // Перевіряємо роль користувача, якого хочуть видалити
            if (userToDelete.role === 'admin' || userToDelete.role === 'dispatcher') {
                return res.status(403).json({
                    success: false,
                    message: `Acesso negado! Диспетчери не можуть видаляти адміністраторів та інших диспетчерів. Роль користувача: ${userToDelete.role}`
                });
            }
            
            console.log(`👮 Диспетчер ${req.user.email} видаляє користувача з роллю: ${userToDelete.role}`);
        }
        
        const result = await db.collection('users').deleteOne({ _id: userId });
        
        if (result.deletedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Utilizador não encontrado'
            });
        }
        
        console.log('✅ Видалено користувача:', userId);
        res.json({
            success: true,
            message: 'Utilizador eliminado com sucesso'
        });
    } catch (error) {
        console.error('❌ Erro ao eliminar utilizador:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao eliminar utilizador'
        });
    }
});

// GET /api/users/:id - отримання конкретного користувача
app.get('/api/users/:id', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');

        // 🔒 Тільки admin/dispatcher або сам юзер (власний профіль)
        const isSelf = (req.user.id || req.user.userId) === req.params.id;
        if (!['admin', 'dispatcher'].includes(req.user.role) && !isSelf) {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        // 🔒 Валідація ObjectId
        if (!isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'ID inválido' });
        }
        const userId = new ObjectId(req.params.id);
        
        // tempPasswordHint видаємо тільки самому юзеру, не адміну/диспетчеру
        const projection = isSelf
            ? { password: 0 }
            : { password: 0, tempPasswordHint: 0 };

        const user = await db.collection('users').findOne({ _id: userId }, { projection });
        
        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'Utilizador não encontrado'
            });
        }
        
        res.json({
            success: true,
            data: user
        });
    } catch (error) {
        console.error('❌ Erro ao obter utilizador:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter utilizador'
        });
    }
});

// POST /api/users/:id/reset-password — скинути пароль і надіслати email (admin + dispatcher)
app.post('/api/users/:id/reset-password', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        if (!['admin', 'dispatcher'].includes(req.user.role)) {
            return res.status(403).json({ success: false, error: 'Acesso negado' });
        }
        if (!isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, error: 'ID inválido' });
        }
        const userId = new ObjectId(req.params.id);
        const user = await db.collection('users').findOne({ _id: userId }, { projection: { password: 0 } });
        if (!user) return res.status(404).json({ success: false, error: 'Utilizador não encontrado' });

        // 🔒 Диспетчер не може скидати пароль адміна чи іншого диспетчера
        if (req.user.role === 'dispatcher' && (user.role === 'admin' || user.role === 'dispatcher')) {
            console.warn(`⛔ Диспетчер ${req.user.email} спробував скинути пароль ${user.role}`);
            return res.status(403).json({
                success: false,
                error: 'Os operadores não podem redefinir a palavra-passe de administradores ou outros operadores'
            });
        }

        // Генеруємо тимчасовий пароль
        const rawPassword =
            Math.random().toString(36).slice(2, 6).toUpperCase() +
            Math.floor(1000 + Math.random() * 9000) +
            ['!', '@', '#', '$'][Math.floor(Math.random() * 4)];
        const hashedPassword = await bcrypt.hash(rawPassword, 10);

        await db.collection('users').updateOne(
            { _id: userId },
            { $set: { password: hashedPassword, mustChangePassword: true, updatedAt: new Date() } }
        );

        // Відправляємо email з новим паролем
        try {
            await emailService.sendWelcomeClientEmail(user, rawPassword);
        } catch (emailErr) {
            console.warn('⚠️ Не вдалося надіслати email з паролем:', emailErr.message);
        }

        res.json({ success: true, message: 'Palavra-passe redefinida', data: { temporaryPassword: rawPassword } });
    } catch (error) {
        console.error('❌ Помилка скидання пароля:', error);
        res.status(500).json({ success: false, error: 'Erro do servidor' });
    }
});

// ═══════════════════════════════════════════════════════════
// 🗺️  ROUTE OPTIMIZATION — nearest-neighbor TSP (Haversine)
// ═══════════════════════════════════════════════════════════

// Greedy nearest-neighbor algorithm — O(n²), good for <200 lifts
function optimizeRouteNN(lifts, startIdx) {
    const n = lifts.length;
    if (n === 0) return [];
    const visited = new Array(n).fill(false);
    const route = [];
    let current = startIdx >= 0 && startIdx < n ? startIdx : 0;
    visited[current] = true;
    route.push(current);

    for (let step = 1; step < n; step++) {
        let best = -1, bestDist = Infinity;
        const [cLng, cLat] = lifts[current].location?.coordinates || [0, 0];
        for (let j = 0; j < n; j++) {
            if (visited[j]) continue;
            const [jLng, jLat] = lifts[j].location?.coordinates || [0, 0];
            if (!jLat && !jLng) continue;
            const d = haversineKm(cLat, cLng, jLat, jLng);
            if (d < bestDist) { bestDist = d; best = j; }
        }
        if (best === -1) {
            // remaining lifts have no coords — append them at the end
            for (let j = 0; j < n; j++) { if (!visited[j]) { visited[j] = true; route.push(j); } }
            break;
        }
        visited[best] = true;
        route.push(best);
        current = best;
    }
    return route;
}

// GET /api/technician/route/optimize
// Query: ?startLiftId=xxx  (optional — defaults to first assigned lift)
// Returns ordered list of lifts with distances for the calling technician
app.get('/api/technician/route/optimize', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, message: 'DB unavailable' });
        const userId = req.user.id || req.user.userId || req.user._id;
        const role = req.user.role;

        // Admins/dispatchers can query for any tech; techs only see their own
        let techId = userId;
        if ((role === 'admin' || role === 'dispatcher') && req.query.technicianId) {
            techId = req.query.technicianId;
        }

        // 1. Get active requests for the technician
        const techIdStr = String(techId);
        const activeRequests = await db.collection('requests').find({
            $or: [{ assignedTo: techIdStr }, { technicianId: techIdStr }],
            status: { $in: ['pending', 'assigned', 'in_progress', 'scheduled'] }
        }).toArray();

        if (activeRequests.length === 0) {
            return res.json({ success: true, data: { route: [], totalDistance: 0, message: 'Sem tarefas ativas' } });
        }

        // 2. Get unique lift IDs from requests
        const liftIdSet = new Set(activeRequests.map(r => String(r.liftId)).filter(Boolean));
        const liftIds = [...liftIdSet];
        const liftDocs = await db.collection('lifts').find({
            _id: { $in: liftIds.map(id => { try { return new ObjectId(id); } catch(e) { return id; } }) }
        }).toArray();

        // 3. Map requests to lifts
        const liftMap = new Map(liftDocs.map(l => [String(l._id), l]));
        const liftsWithRequests = liftIds
            .map(id => liftMap.get(id))
            .filter(Boolean);

        if (liftsWithRequests.length === 0) {
            return res.json({ success: true, data: { route: [], totalDistance: 0, message: 'Ліфти не знайдені' } });
        }

        // 4. Determine start index
        const startLiftId = req.query.startLiftId;
        let startIdx = 0;
        if (startLiftId) {
            const idx = liftsWithRequests.findIndex(l => String(l._id) === String(startLiftId));
            if (idx >= 0) startIdx = idx;
        }

        // 5. Run nearest-neighbor optimization
        const routeIndices = optimizeRouteNN(liftsWithRequests, startIdx);

        // 6. Build response with distances
        let totalDistance = 0;
        const routeWithDistances = routeIndices.map((idx, step) => {
            const lift = liftsWithRequests[idx];
            const [lng, lat] = lift.location?.coordinates || [null, null];
            const hasCoords = lat && lng && !(lat === 0 && lng === 0);

            let distFromPrev = null;
            if (step > 0 && hasCoords) {
                const prevLift = liftsWithRequests[routeIndices[step - 1]];
                const [pLng, pLat] = prevLift.location?.coordinates || [null, null];
                if (pLat && pLng) {
                    distFromPrev = Math.round(haversineKm(pLat, pLng, lat, lng) * 10) / 10;
                    totalDistance += distFromPrev;
                }
            }

            // Get requests for this lift
            const liftRequests = activeRequests.filter(r => String(r.liftId) === String(lift._id));
            const addr = lift.address
                ? (typeof lift.address === 'object'
                    ? [lift.address.street, lift.address.zipCode, lift.address.city].filter(Boolean).join(', ')
                    : String(lift.address))
                : (lift.location || 'Sem morada');

            return {
                order: step + 1,
                liftId: String(lift._id),
                municipalNumber: lift.municipalNumber || null,
                address: addr,
                city: lift.address?.city || lift.municipality?.name || null,
                coordinates: hasCoords ? { lat, lng } : null,
                distanceFromPrevKm: distFromPrev,
                requests: liftRequests.map(r => ({
                    id: String(r._id),
                    type: r.type || r.requestType || 'maintenance',
                    priority: r.priority || 'normal',
                    status: r.status,
                    description: r.description || r.title || ''
                }))
            };
        });

        res.json({
            success: true,
            data: {
                route: routeWithDistances,
                totalDistance: Math.round(totalDistance * 10) / 10,
                totalStops: routeWithDistances.length,
                liftsWithoutCoords: routeWithDistances.filter(s => !s.coordinates).length,
                optimizedAt: new Date().toISOString()
            }
        });

    } catch (err) {
        console.error('❌ Route optimization error:', err);
        res.status(500).json({ success: false, message: 'Erro ao otimizar rota' });
    }
});

// Заявки на обслуговування

// GET /api/requests/stats - статистика запитів (МАЄ БУТИ ПЕРЕД /api/requests/:id!)
app.get('/api/requests/stats', authenticateToken, async (req, res) => {
    if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const requestsCollection = db.collection('requests');
        
        const totalRequests = await requestsCollection.countDocuments();
        const pendingRequests = await requestsCollection.countDocuments({ status: 'pending' });
        const inProgressRequests = await requestsCollection.countDocuments({ status: 'in_progress' });
        const completedRequests = await requestsCollection.countDocuments({ status: 'completed' });
        const cancelledRequests = await requestsCollection.countDocuments({ status: 'cancelled' });
        
        // Статистика по типам
        const typeStats = await requestsCollection.aggregate([
            { $group: { _id: '$type', count: { $sum: 1 } } },
            { $sort: { count: -1 } }
        ]).toArray();
        
        // Статистика по пріоритетам
        const priorityStats = await requestsCollection.aggregate([
            { $group: { _id: '$priority', count: { $sum: 1 } } },
            { $sort: { _id: 1 } }
        ]).toArray();
        
        res.json({
            success: true,
            data: {
                total: totalRequests,
                pending: pendingRequests,
                inProgress: inProgressRequests,
                completed: completedRequests,
                cancelled: cancelledRequests,
                byType: typeStats,
                byPriority: priorityStats
            }
        });
    } catch (error) {
        console.error('❌ Erro ao obter estatísticas запитів:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter estatísticas'
        });
    }
});

// GET /api/requests/count-by-lift - кількість активних запитів по ліфтах
app.get('/api/requests/count-by-lift', authenticateToken, async (req, res) => {
    try {
        const requestsCollection = db.collection('requests');
        
        // Підрахувати активні запити (pending, assigned, in_progress) по ліфтах
        const counts = await requestsCollection.aggregate([
            {
                $match: {
                    status: { $in: ['pending', 'assigned', 'in_progress'] }
                }
            },
            {
                $group: {
                    _id: '$lift',
                    count: { $sum: 1 }
                }
            }
        ]).toArray();
        
        // Перетворити в об'єкт { liftId: count }
        const result = {};
        counts.forEach(item => {
            if (item._id) {
                result[item._id.toString()] = item.count;
            }
        });
        
        res.json(result);
    } catch (error) {
        console.error('❌ Помилка підрахунку запитів:', error);
        res.status(500).json({});
    }
});

app.get('/api/requests', authenticateToken, async (req, res) => {
    try {
        const role = req.user.role;
        const userId = (req.user.userId || req.user.id || '').toString();
        let query = {};

        if (role === 'tech' || role === 'technician') {
            // Self-assign model: technician sees all NEW/unassigned requests
            // plus requests already assigned to them (in progress, etc.)
            query.$or = [
                { status: { $in: ['new', 'pending'] }, archived: { $ne: true } },
                { technician: userId },
                { technicianId: userId },
                { assignedTo: userId }
            ];
            console.log(`🔧 Tech ${req.user.username} — pool aberto + próprias tarefas (userId=${userId})`);
        } else if (role === 'client') {
            // Client sees only requests on their lifts
            const { ObjectId: OID } = require('mongodb');
            let clientObjId = null;
            try { clientObjId = new OID(userId); } catch (e) { /* не ObjectId */ }
            const clientEmail = req.user.email;
            const liftOrConditions = clientObjId
                ? [{ client: userId }, { client: clientObjId }, { 'client._id': userId }, { 'client._id': clientObjId }]
                : [{ client: userId }, { 'client._id': userId }];
            if (clientEmail) liftOrConditions.push({ clientEmail: clientEmail.toLowerCase() });
            const liftFilterQuery = { $or: liftOrConditions };
            const clientLifts = await db.collection('lifts')
                .find(liftFilterQuery, { projection: { _id: 1 } })
                .toArray();
            const liftIds = clientLifts.map(l => l._id.toString());
            if (liftIds.length === 0) {
                console.log(`👤 Client ${req.user.username} не має ліфтів`);
                return res.json({ success: true, data: [] });
            }
            // Also include requests the client submitted directly (by createdByUserId)
            query.$or = [
                { liftId: { $in: liftIds } },
                { createdByUserId: userId }
            ];
            console.log(`👤 Client ${req.user.username} запитує заявки для ${liftIds.length} ліфтів`);
        } else {
            // admin / dispatcher — all requests
            console.log(`👨‍💼 ${role} ${req.user.username} запитує всі заявки`);
        }

        // Optional query filters
        if (req.query.status) query.status = req.query.status;
        if (req.query.priority) query.priority = req.query.priority;

        // За замовчуванням — не показуємо архівовані заявки.
        // Якщо явно передано ?archived=true — показуємо тільки архів.
        if (req.query.archived === 'true') {
            query.archived = true;
        } else if (req.query.archived === 'all') {
            // не фільтруємо
        } else {
            query.archived = { $ne: true };
        }

        // Filter by clientId: find the client's lifts first, then filter requests by liftId
        if (req.query.clientId) {
            const { ObjectId: OID } = require('mongodb');
            const qClientId = req.query.clientId.toString();
            let clientObjId = null;
            try { clientObjId = new OID(qClientId); } catch (e) {}
            const liftOrConds = clientObjId
                ? [{ client: qClientId }, { client: clientObjId }, { 'client._id': qClientId }, { 'client._id': clientObjId }]
                : [{ client: qClientId }, { 'client._id': qClientId }];
            // Also match by client email in case lifts store clientEmail
            try {
                const cUser = await db.collection('users').findOne({ _id: clientObjId }, { projection: { email: 1 } });
                if (cUser?.email) liftOrConds.push({ clientEmail: cUser.email.toLowerCase() });
            } catch (e) {}
            const clientLifts = await db.collection('lifts')
                .find({ $or: liftOrConds }, { projection: { _id: 1 } })
                .toArray();
            const liftIds = clientLifts.map(l => l._id.toString());
            console.log(`🔍 Фільтр по clientId=${qClientId}: знайдено ${liftIds.length} ліфтів`);
            if (liftIds.length === 0) {
                return res.json({ success: true, data: [] });
            }
            query.liftId = { $in: liftIds };
        }

        // 📄 Pagination: ?page=1&limit=50
        const reqPageNum  = Math.max(1, parseInt(req.query.page) || 1);
        const reqLimitNum = Math.min(500, Math.max(0, parseInt(req.query.limit) || 0));
        const reqSkipNum  = reqLimitNum > 0 ? (reqPageNum - 1) * reqLimitNum : 0;
        const reqTotal    = await db.collection('requests').countDocuments(query);

        let reqCursor = db.collection('requests').find(query).sort({ createdAt: -1 });
        if (reqLimitNum > 0) reqCursor = reqCursor.skip(reqSkipNum).limit(reqLimitNum);
        const requests = await reqCursor.toArray();

        // Збагачуємо кожну заявку даними клієнта і техніка - ОПТИМІЗОВАНО
        // Замість N+1 запитів, робимо булк-запити один раз
        const { ObjectId } = require('mongodb');
        
        // Зберімо всі ID для булк-запиту
        const userIds = new Set();
        const liftIds = new Set();
        const emails = new Set();
        
        requests.forEach(r => {
            // Клієнти
            const rawClient = r.client || r.clientId;
            if (rawClient && typeof rawClient === 'string') {
                try { userIds.add(new ObjectId(rawClient)); } catch (_) {}
            }
            // Техніки
            const rawTech = r.assignedTo || r.technician || r.technicianId;
            if (rawTech && typeof rawTech === 'string') {
                try { userIds.add(new ObjectId(rawTech)); } catch (_) {}
            }
            // Ліфти (для fallback клієнта)
            if (r.liftId && typeof r.liftId === 'string') {
                try { liftIds.add(new ObjectId(r.liftId)); } catch (_) {}
            }
        });
        
        // Три булк-запита замість сотень
        const usersMap = new Map();
        const liftsMap = new Map();
        
        if (userIds.size > 0) {
            const users = await db.collection('users').find({ _id: { $in: Array.from(userIds) } }, { projection: { password: 0 } }).toArray();
            users.forEach(u => usersMap.set(u._id.toString(), u));
        }
        
        if (liftIds.size > 0) {
            const lifts = await db.collection('lifts').find(
                { _id: { $in: Array.from(liftIds) } },
                { projection: { client: 1, clientName: 1, clientEmail: 1, clientPhone: 1 } }
            ).toArray();
            lifts.forEach(l => liftsMap.set(l._id.toString(), l));
        }
        
        // Маппуємо результати
        const enriched = requests.map(r => {
            // Клієнт
            let clientObj = null;
            const rawClient = r.client || r.clientId;
            if (rawClient && typeof rawClient === 'string') {
                try {
                    clientObj = usersMap.get(new ObjectId(rawClient).toString());
                    if (clientObj) {
                        clientObj = { _id: clientObj._id, firstName: clientObj.firstName, lastName: clientObj.lastName, email: clientObj.email, phone: clientObj.phone };
                    }
                } catch (_) {}
            }
            
            // Fallback: шукаємо клієнта через ліфт
            if (!clientObj && r.liftId && typeof r.liftId === 'string') {
                try {
                    const liftDoc = liftsMap.get(new ObjectId(r.liftId).toString());
                    if (liftDoc) {
                        // Спробуємо знайти User по client ref
                        if (liftDoc.client && typeof liftDoc.client === 'string') {
                            try {
                                const u = usersMap.get(new ObjectId(liftDoc.client).toString());
                                if (u) {
                                    clientObj = { _id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email, phone: u.phone };
                                }
                            } catch (_) {}
                        }
                        // Fallback: data прямо в ліфті
                        if (!clientObj && (liftDoc.clientEmail || liftDoc.clientName)) {
                            clientObj = {
                                firstName: liftDoc.clientName || '',
                                lastName: '',
                                email: liftDoc.clientEmail || '',
                                phone: liftDoc.clientPhone || ''
                            };
                        }
                    }
                } catch (_) {}
            }
            
            // Технік
            let techObj = null;
            const rawTech = r.assignedTo || r.technician || r.technicianId;
            if (rawTech && typeof rawTech === 'string') {
                try {
                    const t = usersMap.get(new ObjectId(rawTech).toString());
                    if (t) techObj = { _id: t._id, firstName: t.firstName, lastName: t.lastName, email: t.email };
                } catch (_) {}
            }
            // Fallback: technicianName
            if (!techObj && r.technicianName) {
                techObj = { firstName: r.technicianName, lastName: '', email: '' };
            }
            
            const normalizedStatus = r.status || r.state || 'new';

            return {
                ...r,
                status: normalizedStatus,
                client: clientObj || r.client || null,
                assignedTo: techObj || r.assignedTo || null
            };
        });

        res.json({
            success: true,
            data: enriched,
            pagination: reqLimitNum > 0 ? {
                total: reqTotal,
                page: reqPageNum,
                limit: reqLimitNum,
                pages: Math.ceil(reqTotal / reqLimitNum),
                hasNext: reqPageNum * reqLimitNum < reqTotal,
                hasPrev: reqPageNum > 1,
            } : { total: reqTotal },
        });
    } catch (error) {
        console.error('❌ Erro ao obter pedidos:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter pedidos'
        });
    }
});

// Хелпер: будує MongoDB-запит для заявок за requestNumber (REQ-...) або ObjectId
function buildRequestQuery(id) {
    const { ObjectId } = require('mongodb');
    if (/^REQ-/i.test(id)) {
        return { requestNumber: id };
    }
    try {
        const oid = new ObjectId(id);
        // Match either ObjectId _id or string _id (for legacy docs created with string _ids)
        return { $or: [{ _id: oid }, { _id: id }] };
    }
    catch (_) { return { requestNumber: id }; }
}

// Хелпер: gera requestNumber via contador atómico (evita colisões sob concorrência)
async function getNextRequestNumber() {
    const year = new Date().getFullYear();
    const key = `REQ-${year}`;
    const counter = await db.collection('counters').findOneAndUpdate(
        { _id: key },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: 'after' }
    );
    const seq = counter.seq ?? counter.value?.seq ?? 1;
    return `${key}-${String(seq).padStart(4, '0')}`;
}

// Хелпер: verifica se o utilizador (qualquer role) pode ver/comentar este pedido.
// admin/dispatcher — sempre; tech — só se atribuído; client — só se dono do pedido/elevador.
async function canAccessRequest(role, userId, req, request) {
    if (role === 'admin' || role === 'dispatcher') return true;
    if (role === 'tech' || role === 'technician') {
        return request.technician === userId || request.technicianId === userId;
    }
    if (role === 'client') {
        if (request.createdByUserId === userId) return true;
        const { ObjectId: OID } = require('mongodb');
        let clientObjId = null;
        try { clientObjId = new OID(userId); } catch (_) {}
        const clientEmail = (req.user.email || '').toLowerCase();
        const liftOrConds = clientObjId
            ? [{ client: userId }, { client: clientObjId }, { clientEmail: clientEmail }]
            : [{ client: userId }, { clientEmail: clientEmail }];
        const clientLifts = await db.collection('lifts')
            .find({ $or: liftOrConds }, { projection: { _id: 1 } })
            .toArray();
        const liftIds = clientLifts.map(l => l._id.toString());
        return liftIds.includes(request.liftId?.toString());
    }
    return false;
}

app.get('/api/requests/:id', authenticateToken, async (req, res) => {
    try {
        const requestQuery = buildRequestQuery(req.params.id);
        const role = req.user.role;
        const userId = (req.user.userId || req.user.id || '').toString();

        const request = await db.collection('requests').findOne(requestQuery);
        if (!request) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }

        // Access control for tech and client roles
        if (role === 'tech' || role === 'technician') {
            const assignedToMe = request.technician === userId || request.technicianId === userId;
            if (!assignedToMe) {
                return res.status(403).json({ success: false, message: 'Acesso negado' });
            }
        } else if (role === 'client') {
            // Allow if client created this request directly
            if (request.createdByUserId === userId) {
                // access granted
            } else {
                // Check if the lift belongs to this client
                const { ObjectId: OID } = require('mongodb');
                let clientObjId = null;
                try { clientObjId = new OID(userId); } catch (_) {}
                const clientEmail = (req.user.email || '').toLowerCase();
                const liftOrConds = clientObjId
                    ? [{ client: userId }, { client: clientObjId }, { clientEmail: clientEmail }]
                    : [{ client: userId }, { clientEmail: clientEmail }];
                const clientLifts = await db.collection('lifts')
                    .find({ $or: liftOrConds }, { projection: { _id: 1 } })
                    .toArray();
                const liftIds = clientLifts.map(l => l._id.toString());
                if (!liftIds.includes(request.liftId?.toString())) {
                    return res.status(403).json({ success: false, message: 'Acesso negado' });
                }
            }
        }
        // admin / dispatcher: always allowed

        // Збагачуємо клієнтські дані так само, як у GET /api/requests
        const { ObjectId } = require('mongodb');
        let clientObj = null;
        const rawClient = request.client || request.clientId;
        if (rawClient) {
            try {
                const cId = (typeof rawClient === 'string') ? new ObjectId(rawClient) : rawClient;
                const u = await db.collection('users').findOne({ _id: cId }, { projection: { password: 0 } });
                if (u) clientObj = { _id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email, phone: u.phone };
            } catch (_) {}
        }
        if (!clientObj && request.liftId) {
            try {
                const lId = (typeof request.liftId === 'string') ? new ObjectId(request.liftId) : request.liftId;
                const liftDoc = await db.collection('lifts').findOne(
                    { _id: lId },
                    { projection: { client: 1, clientName: 1, clientEmail: 1, clientPhone: 1, address: 1, municipalNumber: 1 } }
                );
                if (liftDoc) {
                    if (liftDoc.client) {
                        try {
                            const lcId = (typeof liftDoc.client === 'string') ? new ObjectId(liftDoc.client) : liftDoc.client;
                            const u = await db.collection('users').findOne({ _id: lcId }, { projection: { password: 0 } });
                            if (u) clientObj = { _id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email, phone: u.phone };
                        } catch (_) {}
                    }
                    if (!clientObj && (liftDoc.clientEmail || liftDoc.clientName)) {
                        if (liftDoc.clientEmail) {
                            const u = await db.collection('users').findOne(
                                { email: liftDoc.clientEmail.toLowerCase() },
                                { projection: { password: 0 } }
                            );
                            if (u) clientObj = { _id: u._id, firstName: u.firstName, lastName: u.lastName, email: u.email, phone: u.phone };
                        }
                        if (!clientObj) {
                            clientObj = {
                                firstName: liftDoc.clientName || '',
                                lastName: '',
                                email: liftDoc.clientEmail || '',
                                phone: liftDoc.clientPhone || ''
                            };
                        }
                    }
                    // Збагачуємо також дані ліфта замовника
                    if (!request.lift && liftDoc) {
                        request.lift = {
                            _id: liftDoc._id,
                            municipalNumber: liftDoc.municipalNumber,
                            address: liftDoc.address
                        };
                    }
                }
            } catch (_) {}
        }
        // Технік
        let techObj = null;
        const rawTech = request.assignedTo || request.technician || request.technicianId;
        if (rawTech) {
            try {
                const tId = (typeof rawTech === 'string') ? new ObjectId(rawTech) : rawTech;
                const t = await db.collection('users').findOne({ _id: tId }, { projection: { password: 0 } });
                if (t) techObj = { _id: t._id, firstName: t.firstName, lastName: t.lastName, email: t.email, phone: t.phone };
            } catch (_) {}
        }
        if (!techObj && request.technicianName) {
            techObj = { firstName: request.technicianName, lastName: '', email: '' };
        }

        const enrichedRequest = {
            ...request,
            status: request.status || request.state || 'new',
            client: clientObj || request.client || null,
            assignedTo: techObj || request.assignedTo || null
        };

        res.json({
            success: true,
            request: enrichedRequest,
            data: { request: enrichedRequest }   // підтримка обох форматів відповіді
        });
    } catch (error) {
        console.error('❌ Erro ao obter pedido:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter pedido'
        });
    }
});

app.post('/api/requests', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const userId = (req.user.userId || req.user.id || '').toString();

        // Отримуємо інформацію про ліфт, якщо вказано liftId
        let liftData = null;
        let liftObjectId = null; // ObjectId do lift, usado para popular o campo `lift` (schema Mongoose Request exige-o para /feedback)
        if (req.body.liftId) {
            try {
                const liftId = new ObjectId(req.body.liftId);
                liftObjectId = liftId;
                liftData = await db.collection('lifts').findOne({ _id: liftId });

                if (liftData) {
                    console.log('✅ Знайдено ліфт для заявки:', {
                        id: liftData._id,
                        address: liftData.address,
                        client: liftData.client
                    });
                }
            } catch (e) {
                console.warn('⚠️ Помилка отримання даних ліфта:', e.message);
            }
        }

        // IDOR: клієнт може створювати заявки тільки для своїх ліфтів
        if (req.user.role === 'client') {
            if (!liftData) {
                return res.status(404).json({ success: false, message: 'Elevador não encontrado' });
            }
            const { ObjectId: OID } = require('mongodb');
            let clientObjId = null;
            try { clientObjId = new OID(userId); } catch (_) {}
            const liftClientId = liftData.client?.toString();
            const liftClientEmail = (liftData.clientEmail || '').toLowerCase();
            const userEmail = (req.user.email || '').toLowerCase();
            const isOwner = liftClientId === userId ||
                (clientObjId && liftClientId === clientObjId.toString()) ||
                (liftClientEmail && liftClientEmail === userEmail);
            if (!isOwner) {
                return res.status(403).json({ success: false, message: 'Acesso negado' });
            }
        }

        // Генерація читабельного номеру заявки (REQ-2026-0001, атомарний лічильник)
        const requestNumber = await getNextRequestNumber();

        // client: referência real ao User do cliente (necessária para
        // requestController.assignTechnician poder notificar por email —
        // sem isto, request.client fica undefined e o email nunca é enviado)
        let clientRef = null;
        if (liftData?.client) {
            clientRef = liftData.client;
        } else if (req.user.role === 'client') {
            try { clientRef = new ObjectId(userId); } catch (_) {}
        }

        // Whitelist explícita dos campos aceites do corpo do pedido — antes disto
        // era um spread de req.body inteiro, permitindo a qualquer campo (ex.:
        // technicianName, campos internos) ser gravado sem controlo e depois
        // renderizado sem escaping em pages/admin/requests.html (stored XSS).
        const CAMPOS_PEDIDO_PERMITIDOS = [
            'type', 'liftId', 'lift', 'title', 'description', 'priority',
            'liftAddress', 'photosBefore', 'scheduledDate', 'cost', 'duration',
            'status', 'state', 'liftClient', 'liftMunicipalNumber', 'liftLocation'
        ];
        const dadosPedido = {};
        for (const campo of CAMPOS_PEDIDO_PERMITIDOS) {
            if (req.body[campo] !== undefined) dadosPedido[campo] = req.body[campo];
        }
        if (typeof dadosPedido.title === 'string') dadosPedido.title = dadosPedido.title.slice(0, 300);
        if (typeof dadosPedido.description === 'string') dadosPedido.description = dadosPedido.description.slice(0, 5000);
        if (typeof dadosPedido.liftAddress === 'string') dadosPedido.liftAddress = dadosPedido.liftAddress.slice(0, 300);
        if (typeof dadosPedido.liftClient === 'string') dadosPedido.liftClient = dadosPedido.liftClient.slice(0, 200);
        if (typeof dadosPedido.liftMunicipalNumber === 'string') dadosPedido.liftMunicipalNumber = dadosPedido.liftMunicipalNumber.slice(0, 50);

        const newRequest = {
            ...dadosPedido,
            requestNumber,
            client: clientRef,
            // lift (ObjectId): schema Mongoose Request exige este campo (usado por
            // POST /api/requests/:id/feedback via requestController.submitFeedback).
            // Sem isto, a avaliação do cliente falhava com 500 (Path `lift` is required).
            // Mantemos liftId (string) em paralelo — continua a ser o campo lido
            // em todo o resto do unified-server.js (queries com db.collection('requests')).
            lift: liftObjectId || undefined,
            status: dadosPedido.status || dadosPedido.state || 'new',
            // Автоматично генеруємо заголовок якщо не вказано
            title: dadosPedido.title || (() => {
                const typeMap = { maintenance: 'Manutenção técnica', repair: 'Reparação', inspection: 'Inspeção técnica', consultation: 'Consulta', emergency: 'Situação de emergência' };
                const typeName = typeMap[dadosPedido.type] || dadosPedido.type || 'Заявка';
                if (liftData?.address) {
                    const parts = [];
                    if (liftData.address.street) parts.push(liftData.address.street);
                    if (liftData.address.city) parts.push(liftData.address.city);
                    const addr = parts.join(', ');
                    return addr ? `${typeName} — ${addr}` : typeName;
                }
                return typeName;
            })(),
            // Якщо знайшли ліфт - збагачуємо дані
            liftAddress: (() => {
                if (!liftData?.address) return dadosPedido.liftAddress || 'Endereço desconhecido';
                if (typeof liftData.address === 'object') {
                    const parts = [];
                    if (liftData.address.street) parts.push(liftData.address.street);
                    if (liftData.address.city) parts.push(liftData.address.city);
                    return parts.join(', ') || 'Endereço desconhecido';
                }
                return liftData.address;
            })(),
            liftClient: liftData?.client || dadosPedido.liftClient || 'Cliente desconhecido',
            liftMunicipalNumber: liftData?.municipalNumber || dadosPedido.liftMunicipalNumber || '',
            liftLocation: liftData?.location || dadosPedido.liftLocation || null,
            // createdByUserId дозволяє клієнту бачити свої заявки у GET /api/requests
            createdByUserId: userId,
            createdAt: new Date().toISOString(),
            createdBy: req.user.username,
            updatedAt: new Date().toISOString()
        };

        console.log('📝 Створення заявки з даними:', {
            liftId: newRequest.liftId,
            liftAddress: newRequest.liftAddress,
            liftClient: newRequest.liftClient
        });

        const result = await db.collection('requests').insertOne(newRequest);

        // Email admin/dispatcher sobre nova zaявка
        try {
            const clientUser = await db.collection('users').findOne(
                { _id: new ObjectId(userId) },
                { projection: { firstName: 1, lastName: 1, email: 1 } }
            );
            emailService.sendNewRequestInternalNotification(
                { ...newRequest, _id: result.insertedId, requestNumber },
                clientUser || { email: req.user.email, firstName: req.user.username }
            ).catch(err => console.error('Internal notification error:', err));
        } catch (_) {}

        res.json({
            success: true,
            message: 'Pedido criado com sucesso',
            data: {
                _id: result.insertedId,
                ...newRequest
            }
        });
    } catch (error) {
        console.error('❌ Erro ao criar pedido:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao criar pedido'
        });
    }
});

app.put('/api/requests/:id', authenticateToken, async (req, res) => {
    try {
        const requestQuery = buildRequestQuery(req.params.id);
        const role = req.user.role;

        // 🔒 Clientes não podem editar pedidos por esta via
        if (role === 'client') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        let bodyToApply = req.body;

        // 🔒 Técnicos só podem atualizar pedidos que lhes foram atribuídos,
        // e apenas os campos de execução do trabalho (não status/técnico/etc.)
        if (role === 'tech' || role === 'technician') {
            const userId = (req.user.userId || req.user.id || '').toString();
            const existing = await db.collection('requests').findOne(requestQuery);
            if (!existing) {
                return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
            }
            const assignedToMe = existing.technician === userId || existing.technicianId === userId;
            if (!assignedToMe) {
                return res.status(403).json({ success: false, message: 'Acesso negado' });
            }
            const { workDescription, partsUsed, laborHours } = req.body;
            bodyToApply = { workDescription, partsUsed, laborHours };
        }

        const updateData = {
            ...bodyToApply,
            updatedAt: new Date().toISOString(),
            updatedBy: req.user.username
        };

        const result = await db.collection('requests').updateOne(
            requestQuery,
            { $set: updateData }
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }
        
        res.json({
            success: true,
            message: 'Pedido atualizado успішно'
        });
    } catch (error) {
        console.error('❌ Erro ao atualizar pedido:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao atualizar pedido'
        });
    }
});

// Resolve o utilizador cliente de um pedido: pedidos criados via QR público não têm
// campo `client`, por isso procura-se pelo elevador (liftId → lift.client / clientEmail).
async function resolveRequestClientUser(request) {
    const { ObjectId } = require('mongodb');
    const tryId = async (v) => {
        if (!v) return null;
        const id = (typeof v === 'object' && v._id) ? v._id : v;
        try { return await db.collection('users').findOne({ _id: new ObjectId(String(id)) }); } catch (_) { return null; }
    };
    let user = await tryId(request.client) || await tryId(request.liftClient);
    if (user) return user;
    if (request.liftId) {
        let lift = null;
        try { lift = await db.collection('lifts').findOne({ _id: new ObjectId(String(request.liftId)) }); } catch (_) {}
        if (lift) {
            user = await tryId(lift.client);
            if (!user && lift.clientEmail) {
                user = await db.collection('users').findOne({ email: String(lift.clientEmail).toLowerCase(), role: 'client' });
            }
        }
    }
    return user || null;
}

// Pedido concluído — notifica o cliente (email + in-app + socket) e o visitante QR.
async function notifyRequestClosed(request) {
    try {
        if (request.source === 'public_qr' && request.reporter?.email) {
            emailService.sendPublicQrReporterUpdate(request, 'completed')
                .catch(err => console.error('Erro email conclusão (visitante QR):', err.message));
        }
        const clientUser = await resolveRequestClientUser(request);
        if (!clientUser) {
            console.warn(`⚠️ Pedido ${request.requestNumber || request._id}: cliente não encontrado — sem notificação de conclusão`);
            return;
        }
        if (clientUser.email) {
            emailService.sendRequestCompletedNotification(request, clientUser)
                .catch(err => console.error('Erro email conclusão (cliente):', err.message));
        }
        const now = new Date();
        await db.collection('notifications').insertOne({
            userId: String(clientUser._id),
            type: 'request_completed',
            title: 'Pedido concluído',
            message: `Pedido #${request.requestNumber || request._id}${request.liftAddress ? ' — ' + request.liftAddress : ''} foi concluído.${request.resolution ? ' ' + String(request.resolution).slice(0, 200) : ''}`,
            requestId: String(request._id),
            icon: 'fas fa-check-circle',
            priority: 'normal',
            status: 'unread',
            read: false,
            createdAt: now,
            timestamp: now
        });
        if (global.io) {
            global.io.to(`user_${clientUser._id}`).emit('request_completed', {
                requestId: String(request._id),
                requestNumber: request.requestNumber
            });
        }
    } catch (err) {
        console.error('Erro ao notificar conclusão do pedido:', err.message);
    }
}

// PATCH /api/requests/:id/status - зміна статусу заявки
app.patch('/api/requests/:id/status', authenticateToken, async (req, res) => {
    try {
        const requestQuery = buildRequestQuery(req.params.id);
        const { status, technician } = req.body;
        const resolutionText = typeof req.body.resolution === 'string' ? req.body.resolution.trim() : '';
        const role = req.user.role;

        console.log('🔄 Зміна статусу заявки:', req.params.id, '→', status);

        if (!status) {
            return res.status(400).json({
                success: false,
                message: 'Статус обов\'язковий'
            });
        }

        // 🔒 Clientes não podem alterar o estado dos pedidos
        if (role === 'client') {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        // 🔒 Técnicos só podem alterar o estado de pedidos que lhes foram atribuídos,
        // e não podem reatribuir a outro técnico (só admin/dispatcher)
        if (role === 'tech' || role === 'technician') {
            const userId = (req.user.userId || req.user.id || '').toString();
            const existing = await db.collection('requests').findOne(requestQuery);
            if (!existing) {
                return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
            }
            const assignedToMe = existing.technician === userId || existing.technicianId === userId;
            if (!assignedToMe) {
                return res.status(403).json({ success: false, message: 'Acesso negado' });
            }
            if (technician && technician !== userId) {
                return res.status(403).json({ success: false, message: 'Não pode reatribuir o pedido a outro técnico' });
            }
        }

        const updateData = {
            status: status,
            updatedAt: new Date().toISOString(),
            updatedBy: req.user.username
        };

        // Операції для видалення полів
        const unsetFields = {};

        // Якщо призначається технік (тільки admin/dispatcher; технік — тільки сам собі, вже перевірено вище)
        if (technician && role !== 'tech' && role !== 'technician') {
            updateData.technician = technician;
            updateData.assignedAt = new Date().toISOString();
        }
        
        // Якщо статус "completed" - додаємо час завершення
        if (status === 'completed') {
            updateData.completedAt = new Date().toISOString();
            updateData.completedBy = { id: req.user.id || req.user.userId, username: req.user.username, role };
            if (resolutionText) updateData.resolution = resolutionText;
        }
        
        // Якщо статус "in_progress" - додаємо час початку
        if (status === 'in_progress') {
            if (!updateData.startedAt) {
                updateData.startedAt = new Date().toISOString();
            }
            
            // Якщо повертаємо завершену заявку в роботу - видаляємо дані завершення
            unsetFields.completedAt = '';
            unsetFields.completedBy = '';
            unsetFields.resolution = '';
            unsetFields.workDone = '';
            unsetFields.partsUsed = '';
            
            console.log('🔄 Повернення завершеної заявки в роботу - видалення даних завершення');
        }
        
        // Підготовка операції оновлення
        const updateOperation = { $set: updateData };
        if (Object.keys(unsetFields).length > 0) {
            updateOperation.$unset = unsetFields;
        }
        
        const prevReq = status === 'completed' ? await db.collection('requests').findOne(requestQuery) : null;

        const result = await db.collection('requests').updateOne(
            requestQuery,
            updateOperation
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }
        
        res.json({
            success: true,
            message: 'Estado do pedido atualizado com sucesso',
            data: updateData
        });

        if (status === 'completed' && prevReq && prevReq.status !== 'completed') {
            notifyRequestClosed({ ...prevReq, ...updateData });
        }
    } catch (error) {
        console.error('❌ Помилка зміни статусу:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao alterar estado do pedido'
        });
    }
});

// POST /api/requests/:id/comment - додати коментар до заявки
app.post('/api/requests/:id/comment', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const requestQuery = buildRequestQuery(req.params.id);
        const commentText = req.body.comment || req.body.text;

        console.log('💬 Додавання коментаря до заявки:', req.params.id);

        if (!commentText || !commentText.trim()) {
            return res.status(400).json({
                success: false,
                message: 'O comentário não pode estar vazio'
            });
        }

        const existing = await db.collection('requests').findOne(requestQuery);
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        }
        const userId = (req.user.userId || req.user.id || '').toString();
        const allowed = await canAccessRequest(req.user.role, userId, req, existing);
        if (!allowed) {
            return res.status(403).json({ success: false, message: 'Acesso negado' });
        }

        // Створюємо об'єкт коментаря
        const newComment = {
            id: new ObjectId().toString(),
            text: commentText.trim(),
            author: {
                id: req.user.id || req.user.userId,
                username: req.user.username,
                role: req.user.role
            },
            createdAt: new Date().toISOString()
        };
        
        // Додаємо коментар до масиву
        const result = await db.collection('requests').updateOne(
            requestQuery,
            { 
                $push: { comments: newComment },
                $set: { 
                    updatedAt: new Date().toISOString(),
                    updatedBy: req.user.username
                }
            }
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }
        
        console.log('✅ Comentário adicionado com sucesso');
        
        res.json({
            success: true,
            message: 'Comentário adicionado com sucesso',
            data: newComment
        });
    } catch (error) {
        console.error('❌ Erro ao adicionar comentário:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao adicionar comentário'
        });
    }
});

// POST /api/requests/:id/complete - завершити заявку
app.post('/api/requests/:id/complete', authenticateToken, async (req, res) => {
    try {
        const requestQuery = buildRequestQuery(req.params.id);
        const { resolution, workDone, partsUsed } = req.body;
        
        console.log('✅ Завершення заявки:', req.params.id);
        
        if (!resolution || !resolution.trim()) {
            return res.status(400).json({
                success: false,
                message: 'Опис виконаної роботи обов\'язковий'
            });
        }

        // 🔐 Só admin/dispatcher ou o técnico atribuído podem concluir o pedido
        const existingReq = await db.collection('requests').findOne(requestQuery);
        if (!existingReq) {
            return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        }
        const _role = req.user.role;
        const _uid = (req.user.id || req.user.userId || '').toString();
        const _isStaff = ['admin', 'dispatcher'].includes(_role);
        const _isAssignedTech = (_role === 'technician' || _role === 'tech')
            && String(existingReq.technician || '') === _uid;
        if (!_isStaff && !_isAssignedTech) {
            return res.status(403).json({ success: false, message: 'Sem permissões para concluir este pedido' });
        }

        const updateData = {
            status: 'completed',
            resolution: resolution.trim(),
            completedAt: new Date().toISOString(),
            completedBy: {
                id: req.user.id || req.user.userId,
                username: req.user.username,
                role: req.user.role
            },
            updatedAt: new Date().toISOString(),
            updatedBy: req.user.username
        };
        
        // Додаткові дані якщо є
        if (workDone) {
            updateData.workDone = workDone;
        }
        if (partsUsed && Array.isArray(partsUsed)) {
            updateData.partsUsed = partsUsed;
        }
        
        const result = await db.collection('requests').updateOne(
            requestQuery,
            { $set: updateData }
        );
        
        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }
        
        console.log('✅ Pedido concluído com sucesso');

        res.json({
            success: true,
            message: 'Pedido concluído com sucesso',
            data: updateData
        });

        if (existingReq.status !== 'completed') {
            notifyRequestClosed({ ...existingReq, ...updateData });
        }
    } catch (error) {
        console.error('❌ Erro ao concluir pedido:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao concluir pedido'
        });
    }
});

// POST /api/requests/:id/assign - призначити (або перепризначити) техніка до заявки
app.post('/api/requests/:id/assign', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const requestQuery = buildRequestQuery(req.params.id);
        const { technicianId, instructions, deadline } = req.body;

        console.log('👨‍🔧 Призначення техніка:', technicianId, 'до заявки:', req.params.id);

        // Перевірка прав (тільки admin або dispatcher)
        if (req.user.role !== 'admin' && req.user.role !== 'dispatcher') {
            return res.status(403).json({
                success: false,
                message: 'Não tem permissões para atribuir técnicos'
            });
        }

        if (!technicianId) {
            return res.status(400).json({
                success: false,
                message: 'Técnico não especificado'
            });
        }

        const existingRequest = await db.collection('requests').findOne(requestQuery);
        if (!existingRequest) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }

        // Um pedido fechado tem de ser reaberto antes de (re)atribuir técnico —
        // caso contrário perde-se o registo de quem tratou dele e quando.
        if (['completed', 'cancelled'].includes(existingRequest.status)) {
            return res.status(400).json({
                success: false,
                message: 'Pedido já está concluído/cancelado. Reabra-o antes de atribuir um técnico.'
            });
        }

        // Перевірка чи технік існує
        const technician = await db.collection('users').findOne({
            _id: new ObjectId(technicianId)
        });

        if (!technician) {
            return res.status(404).json({
                success: false,
                message: 'Técnico não encontrado'
            });
        }

        if (technician.role !== 'tech' && technician.role !== 'technician') {
            return res.status(400).json({
                success: false,
                message: 'O utilizador selecionado não é técnico'
            });
        }

        if (technician.isActive === false) {
            return res.status(400).json({
                success: false,
                message: 'Técnico inativo, não pode ser atribuído'
            });
        }

        const previousTechnicianId = existingRequest.technician ? String(existingRequest.technician) : null;
        const isSameTechnician = previousTechnicianId === String(technicianId);
        const isReassignment = !!previousTechnicianId && !isSameTechnician;

        const nowIso = new Date().toISOString();
        const updateData = {
            technician: technicianId,
            technicianName: `${technician.firstName} ${technician.lastName}`,
            status: 'assigned',
            assignedAt: nowIso,
            assignedBy: {
                id: req.user.id || req.user.userId,
                username: req.user.username,
                role: req.user.role
            },
            updatedAt: nowIso,
            updatedBy: req.user.username
        };

        if (instructions) {
            updateData.instructions = instructions.trim();
        }

        if (deadline) {
            updateData.deadline = new Date(deadline).toISOString();
        }

        const updateOps = { $set: updateData };
        // Histórico de atribuições — permite ver que um pedido foi reatribuído
        // (ex.: o técnico original ficou indisponível) e por quem/quando.
        if (!isSameTechnician) {
            updateOps.$push = {
                technicianHistory: {
                    technicianId: String(technicianId),
                    technicianName: updateData.technicianName,
                    assignedAt: nowIso,
                    assignedBy: updateData.assignedBy,
                    previousTechnicianId: previousTechnicianId || null,
                    previousTechnicianName: existingRequest.technicianName || null
                }
            };
        }

        const result = await db.collection('requests').updateOne(
            requestQuery,
            updateOps
        );

        if (result.matchedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }

        console.log('✅ Técnico atribuído com sucesso');

        // Ajuste de carga de trabalho — liberta o técnico anterior (se substituído)
        // e incrementa o novo. Sem isto, o indicador de carga usado no modal de
        // atribuição (currentAssignments) fica sempre desatualizado.
        try {
            if (isReassignment) {
                const prevId = new ObjectId(previousTechnicianId);
                const prevTech = await db.collection('users').findOne({ _id: prevId });
                if (prevTech && (prevTech.currentAssignments || 0) > 0) {
                    const newCount = prevTech.currentAssignments - 1;
                    const prevUpdate = { currentAssignments: newCount };
                    if (!['offline', 'vacation'].includes(prevTech.status)) {
                        prevUpdate.status = newCount >= (prevTech.maxAssignments || Infinity) ? 'busy' : 'online';
                    }
                    await db.collection('users').updateOne({ _id: prevId }, { $set: prevUpdate });
                }
            }
            if (!isSameTechnician) {
                const newCount = (technician.currentAssignments || 0) + 1;
                const techUpdate = { currentAssignments: newCount };
                if (!['offline', 'vacation'].includes(technician.status)) {
                    techUpdate.status = newCount >= (technician.maxAssignments || Infinity) ? 'busy' : 'online';
                }
                await db.collection('users').updateOne({ _id: technician._id }, { $set: techUpdate });
            }
        } catch (workloadErr) {
            console.error('⚠️ Erro ao ajustar carga de técnicos:', workloadErr.message);
        }

        res.json({
            success: true,
            message: 'Técnico atribuído com sucesso',
            data: updateData
        });

        // Notificações (email + in-app) — técnico novo, técnico anterior (se
        // substituído) e cliente. Corre depois da resposta para não atrasar o
        // pedido; antes disto nenhuma notificação era enviada, apesar do
        // frontend afirmar "Notificações enviadas".
        (async () => {
            try {
                const fullRequest = await db.collection('requests').findOne(requestQuery);
                const clientUser = await resolveRequestClientUser(fullRequest);

                if (fullRequest?.source === 'public_qr' && fullRequest.reporter?.email) {
                    emailService.sendPublicQrReporterUpdate(fullRequest, 'assigned', technician)
                        .catch(err => console.error('Erro email atribuição (visitante QR):', err.message));
                }

                if (clientUser?.email) {
                    emailService.sendTechnicianAssignedNotification(fullRequest, technician, clientUser)
                        .catch(err => console.error('Erro email atribuição (cliente+técnico):', err.message));
                } else {
                    emailService.sendTechnicianTaskNotification(fullRequest, technician)
                        .catch(err => console.error('Erro email técnico:', err.message));
                }

                const nowDate = new Date();
                await db.collection('notifications').insertOne({
                    userId: String(technicianId),
                    type: 'new_assignment',
                    title: 'Nova tarefa atribuída',
                    message: `Pedido #${fullRequest.requestNumber || fullRequest._id} — ${fullRequest.title || ''}${fullRequest.liftAddress ? ' — ' + fullRequest.liftAddress : ''}`,
                    requestId: fullRequest._id.toString(),
                    icon: 'fas fa-tools',
                    priority: ['urgent', 'high'].includes(fullRequest.priority) ? 'high' : 'normal',
                    status: 'unread',
                    read: false,
                    createdAt: nowDate,
                    timestamp: nowDate
                });

                if (clientUser) {
                    await db.collection('notifications').insertOne({
                        userId: String(clientUser._id),
                        type: 'technician_assigned',
                        title: 'Técnico atribuído ao seu pedido',
                        message: `${updateData.technicianName} foi atribuído ao pedido #${fullRequest.requestNumber || fullRequest._id}`,
                        requestId: fullRequest._id.toString(),
                        icon: 'fas fa-user-check',
                        priority: 'normal',
                        status: 'unread',
                        read: false,
                        createdAt: nowDate,
                        timestamp: nowDate
                    });
                }

                if (isReassignment) {
                    await db.collection('notifications').insertOne({
                        userId: previousTechnicianId,
                        type: 'assignment_removed',
                        title: 'Removido de uma tarefa',
                        message: `Foi removido do pedido #${fullRequest.requestNumber || fullRequest._id} — reatribuído a ${updateData.technicianName}`,
                        requestId: fullRequest._id.toString(),
                        icon: 'fas fa-user-minus',
                        priority: 'normal',
                        status: 'unread',
                        read: false,
                        createdAt: nowDate,
                        timestamp: nowDate
                    });
                }

                if (global.io) {
                    // 'assignment_update' é o evento que o dashboard do técnico já escuta
                    // (toast + contadores em pages/tech/dashboard.html) — só nunca era emitido.
                    global.io.to(`user_${technicianId}`).emit('assignment_update', {
                        requestId: fullRequest._id.toString(),
                        title: fullRequest.title,
                        priority: fullRequest.priority,
                        liftAddress: fullRequest.liftAddress
                    });
                    global.io.to(`user_${technicianId}`).emit('new_assignment', { requestId: fullRequest._id.toString() });
                    if (isReassignment) global.io.to(`user_${previousTechnicianId}`).emit('assignment_removed', { requestId: fullRequest._id.toString() });
                    if (clientUser) global.io.to(`user_${clientUser._id}`).emit('request_updated', { requestId: fullRequest._id.toString(), status: 'assigned' });
                    global.io.to('role_admin').emit('request_updated', { requestId: fullRequest._id.toString() });
                    global.io.to('role_dispatcher').emit('request_updated', { requestId: fullRequest._id.toString() });
                }
            } catch (notifyErr) {
                console.error('❌ Erro ao enviar notificações de atribuição:', notifyErr);
            }
        })();
    } catch (error) {
        console.error('❌ Erro ao atribuir técnico:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao atribuir técnico'
        });
    }
});

app.delete('/api/requests/:id', authenticateToken, async (req, res) => {
    try {
        // Тільки адмін може видаляти заявки
        if (req.user.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'A eliminação de pedidos é permitida apenas ao administrador'
            });
        }

        const { ObjectId } = require('mongodb');
        const requestQuery = buildRequestQuery(req.params.id);
        
        const result = await db.collection('requests').deleteOne(requestQuery);
        
        if (result.deletedCount === 0) {
            return res.status(404).json({
                success: false,
                message: 'Pedido não encontrado'
            });
        }
        
        res.json({
            success: true,
            message: 'Pedido eliminado com sucesso'
        });
    } catch (error) {
        console.error('❌ Erro ao eliminar pedido:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao eliminar pedido'
        });
    }
});

// POST /api/requests/:id/archive - м'яке видалення (диспетчер + адмін)
app.post('/api/requests/:id/archive', authenticateToken, async (req, res) => {
    try {
        const role = req.user.role;
        if (!['admin', 'dispatcher'].includes(role)) {
            return res.status(403).json({ success: false, message: 'Permissões insuficientes для архівування' });
        }
        const requestQuery = buildRequestQuery(req.params.id);
        const result = await db.collection('requests').updateOne(requestQuery, {
            $set: {
                archived: true,
                archivedAt: new Date().toISOString(),
                archivedBy: req.user.username,
                updatedAt: new Date().toISOString()
            }
        });
        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        }
        res.json({ success: true, message: 'Pedido movido para arquivo' });
    } catch (error) {
        console.error('❌ Erro ao arquivar заявки:', error);
        res.status(500).json({ success: false, message: 'Erro ao arquivar' });
    }
});

// POST /api/requests/:id/unarchive - відновлення з архіву (тільки адмін)
app.post('/api/requests/:id/unarchive', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Restauro do arquivo — apenas para administrador' });
        }
        const requestQuery = buildRequestQuery(req.params.id);
        const result = await db.collection('requests').updateOne(requestQuery, {
            $unset: { archived: '', archivedAt: '', archivedBy: '' },
            $set: { updatedAt: new Date().toISOString() }
        });
        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        }
        res.json({ success: true, message: 'Pedido restaurado do arquivo' });
    } catch (error) {
        console.error('❌ Erro ao restaurar:', error);
        res.status(500).json({ success: false, message: 'Erro ao restaurar' });
    }
});

// POST /api/requests/:id/false-call - позначити як фальшивий виклик (диспетчер + адмін)
app.post('/api/requests/:id/false-call', authenticateToken, async (req, res) => {
    try {
        const role = req.user.role;
        if (!['admin', 'dispatcher'].includes(role)) {
            return res.status(403).json({ success: false, message: 'Permissões insuficientes' });
        }
        const requestQuery = buildRequestQuery(req.params.id);
        const result = await db.collection('requests').updateOne(requestQuery, {
            $set: {
                status: 'cancelled',
                falseCall: true,
                falseCallAt: new Date().toISOString(),
                falseCallBy: req.user.username,
                archived: true,
                archivedAt: new Date().toISOString(),
                archivedBy: req.user.username,
                updatedAt: new Date().toISOString()
            }
        });
        if (result.matchedCount === 0) {
            return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        }
        res.json({ success: true, message: 'Pedido marcado como chamada falsa e arquivado' });
    } catch (error) {
        console.error('❌ Помилка позначення фальшивого виклику:', error);
        res.status(500).json({ success: false, message: 'Erro na operação' });
    }
});

// POST /api/requests/:id/cancel - клієнт скасовує свою заявку (тільки pending/assigned)
app.post('/api/requests/:id/cancel', authenticateToken, async (req, res) => {
    try {
        const role = req.user.role;
        const userId = (req.user.userId || req.user.id || '').toString();

        const requestQuery = buildRequestQuery(req.params.id);
        const request = await db.collection('requests').findOne(requestQuery);

        if (!request) {
            return res.status(404).json({ success: false, message: 'Pedido não encontrado' });
        }

        // Клієнт може скасувати тільки свою заявку і тільки в статусі pending/assigned
        if (role === 'client') {
            const liftDoc = await db.collection('lifts').findOne({ _id: request.liftId });
            const liftOwnerId = liftDoc ? (liftDoc.client || liftDoc.clientId || '').toString() : '';
            if (liftOwnerId !== userId) {
                return res.status(403).json({ success: false, message: 'Não pode cancelar o pedido de outro utilizador' });
            }
            if (!['pending', 'assigned', 'new'].includes(request.status)) {
                return res.status(400).json({
                    success: false,
                    message: 'O pedido só pode ser cancelado antes do início da execução'
                });
            }
        } else if (!['admin', 'dispatcher'].includes(role)) {
            return res.status(403).json({ success: false, message: 'Permissões insuficientes' });
        }

        const result = await db.collection('requests').updateOne(requestQuery, {
            $set: {
                status: 'cancelled',
                cancelledAt: new Date().toISOString(),
                cancelledBy: req.user.username,
                updatedAt: new Date().toISOString()
            }
        });

        res.json({ success: true, message: 'Pedido cancelado' });
    } catch (error) {
        console.error('❌ Erro ao cancelar заявки:', error);
        res.status(500).json({ success: false, message: 'Erro ao cancelar' });
    }
});

// GET /api/requests/:id/export/pdf - exportar PDF de um pedido individual
app.get('/api/requests/:id/export/pdf', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const PDFDocument = require('pdfkit');

        const requestQuery = buildRequestQuery(req.params.id);
        const request = await db.collection('requests').findOne(requestQuery);
        if (!request) return res.status(404).json({ message: 'Pedido não encontrado' });

        const role = req.user?.role || '';
        const userId = (req.user?.id || req.user?.userId || '').toString();
        const allowed = await canAccessRequest(role, userId, req, request);
        if (!allowed) return res.status(403).json({ message: 'Acesso negado' });

        const [liftDoc, techDoc] = await Promise.all([
            request.liftId ? db.collection('lifts').findOne({ _id: request.liftId }) : Promise.resolve(null),
            (request.assignedTo || request.technicianId)
                ? db.collection('users').findOne({ _id: (() => { try { return new ObjectId(String(request.assignedTo || request.technicianId)); } catch(e){ return null; } })() })
                : Promise.resolve(null)
        ]);

        const liftLabel = liftDoc
            ? [liftDoc.name || liftDoc.address || '', liftDoc.regNumber ? `Reg. ${liftDoc.regNumber}` : ''].filter(Boolean).join(' — ')
            : (request.liftAddress || request.liftId || '—');
        const techName = techDoc
            ? (techDoc.name || techDoc.username || `${techDoc.firstName || ''} ${techDoc.lastName || ''}`.trim() || '—')
            : (request.technicianName || '—');

        const statusMap = { new: 'Novo', pending: 'Pendente', assigned: 'Atribuído', in_progress: 'Em curso', completed: 'Concluído', cancelled: 'Cancelado' };
        const priorityMap = { low: 'Baixa', medium: 'Média', high: 'Alta', urgent: 'Urgente' };

        const fileName = `Pedido_${req.params.id}.pdf`;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

        const doc = new PDFDocument({ margin: 40, size: 'A4' });
        doc.pipe(res);

        doc.fontSize(18).text('FestLift — Pedido de Serviço', { align: 'center' });
        doc.moveDown(0.3);
        doc.fontSize(10).fillColor('#666').text(`Exportado em ${new Date().toLocaleString('pt-PT')}`, { align: 'center' });
        doc.moveDown(0.8);
        doc.fillColor('#000');

        const field = (label, value) => {
            doc.fontSize(10).font('Helvetica-Bold').text(`${label}: `, { continued: true }).font('Helvetica').text(String(value || '—'));
        };

        field('Referência', String(request._id));
        field('Título', request.title || request.type || '—');
        field('Tipo', request.type || '—');
        field('Estado', statusMap[request.status] || request.status || '—');
        field('Prioridade', priorityMap[request.priority] || request.priority || '—');
        field('Elevador', liftLabel);
        field('Técnico', techName);
        field('Criado em', request.createdAt ? new Date(request.createdAt).toLocaleString('pt-PT') : '—');
        if (request.scheduledAt) field('Agendado para', new Date(request.scheduledAt).toLocaleString('pt-PT'));
        if (request.completedAt) field('Concluído em', new Date(request.completedAt).toLocaleString('pt-PT'));
        if (request.description) {
            doc.moveDown(0.5);
            doc.fontSize(10).font('Helvetica-Bold').text('Descrição:');
            doc.font('Helvetica').fontSize(9).text(request.description, { width: 520 });
        }
        if (request.notes) {
            doc.moveDown(0.5);
            doc.fontSize(10).font('Helvetica-Bold').text('Notas:');
            doc.font('Helvetica').fontSize(9).text(request.notes, { width: 520 });
        }
        const comments = Array.isArray(request.comments) ? request.comments : [];
        if (comments.length > 0) {
            doc.moveDown(0.8);
            doc.fontSize(11).font('Helvetica-Bold').text('Comentários', { underline: true });
            doc.moveDown(0.3);
            comments.forEach((c, i) => {
                const ts = c.createdAt ? new Date(c.createdAt).toLocaleString('pt-PT') : '';
                doc.fontSize(9).font('Helvetica-Bold').text(`${i + 1}. ${c.author || '—'}${ts ? ' — ' + ts : ''}`);
                doc.font('Helvetica').text(c.text || c.content || '', { width: 520 });
                doc.moveDown(0.2);
            });
        }

        doc.end();
    } catch (error) {
        console.error('❌ Erro ao exportar PDF do pedido:', error);
        if (!res.headersSent) res.status(500).json({ message: 'Erro ao gerar PDF', error: error.message });
    }
});

// ============================================
// SETTINGS API
// ============================================

// GET /api/settings - отримання налаштувань користувача
app.get('/api/settings', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.userId;
        
        // Шукаємо налаштування користувача
        let userSettings = await db.collection('user_settings').findOne({ userId });
        
        // Якщо немає - створюємо дефолтні
        if (!userSettings) {
            userSettings = {
                userId,
                language: 'uk',
                theme: 'light',
                notifications: {
                    email: true,
                    push: true,
                    sms: false
                },
                display: {
                    itemsPerPage: 25,
                    dateFormat: 'DD/MM/YYYY',
                    timeFormat: '24h'
                },
                createdAt: new Date().toISOString()
            };
            
            await db.collection('user_settings').insertOne(userSettings);
        }
        
        userSettings.theme = 'light';
        res.json({
            success: true,
            settings: userSettings
        });
    } catch (error) {
        console.error('❌ Erro ao obter configurações:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter configurações'
        });
    }
});

// PUT /api/settings - оновлення налаштувань
app.put('/api/settings', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.userId;
        // 🔒 Evita mass-assignment de campos de identidade/privilégio no documento de definições
        const newSettings = { ...req.body };
        delete newSettings._id; delete newSettings.userId; delete newSettings.role;
        delete newSettings.isAdmin; delete newSettings.password;

        const result = await db.collection('user_settings').updateOne(
            { userId },
            {
                $set: {
                    ...newSettings,
                    userId,
                    updatedAt: new Date().toISOString()
                }
            },
            { upsert: true }
        );
        
        res.json({
            success: true,
            message: 'Configurações guardadas',
            modified: result.modifiedCount
        });
    } catch (error) {
        console.error('❌ Erro ao guardar configurações:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao guardar configurações'
        });
    }
});

// PUT /api/settings/language - оновлення мови
app.put('/api/settings/language', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.userId;
        const { language } = req.body;
        
        if (!language) {
            return res.status(400).json({
                success: false,
                message: 'Idioma não especificado'
            });
        }
        
        const result = await db.collection('user_settings').updateOne(
            { userId },
            { 
                $set: {
                    language,
                    updatedAt: new Date().toISOString()
                }
            },
            { upsert: true }
        );
        
        res.json({
            success: true,
            message: 'Idioma alterado',
            language
        });
    } catch (error) {
        console.error('❌ Erro ao alterar idioma:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao alterar idioma'
        });
    }
});

// PUT /api/settings/theme - оновлення теми
app.put('/api/settings/theme', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id || req.user.userId;
        const { theme } = req.body;
        
        if (!theme) {
            return res.status(400).json({
                success: false,
                message: 'Tema não especificado'
            });
        }
        
        const result = await db.collection('user_settings').updateOne(
            { userId },
            { 
                $set: {
                    theme,
                    updatedAt: new Date().toISOString()
                }
            },
            { upsert: true }
        );
        
        res.json({
            success: true,
            message: 'Tema alterado',
            theme
        });
    } catch (error) {
        console.error('❌ Erro ao alterar tema:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao alterar tema'
        });
    }
});

// ============================================
// AI ASSISTANT ENDPOINTS
// ============================================

// Load regulations data
const portugueseRegulations = require('./data/portugal-lift-regulations.json');
const regulationsSeed = require('./data/portuguese-regulations-seed.js');

// Функція аналізу звіту інспекції
function analyzeInspectionReport(reportText) {
    console.log('🔍 Аналіз звіту, довжина тексту:', reportText.length);
    
    // Визначення порушень з тексту
    const violations = [];
    const lines = reportText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    // Клаузи та їх категорії
    const knownViolations = {
        // Критичні порушення (C1)
        'bloqueio.*porta.*defeituoso': { severity: 'C1', category: 'Segurança de Portas', points: 15 },
        'porta.*sem.*sensor': { severity: 'C1', category: 'Segurança de Portas', points: 15 },
        'travagem.*defeituoso': { severity: 'C1', category: 'Sistema de Travagem', points: 20 },
        'pára-quedas.*ausente': { severity: 'C1', category: 'Sistema de Segurança', points: 25 },
        'cabos.*desgast': { severity: 'C1', category: 'Cabos e Suspensão', points: 20 },
        
        // Moderados (C2)
        'falta.*iluminação.*emergência': { severity: 'C2', category: 'Iluminação', points: 8 },
        'ucm.*não.*instalado': { severity: 'C2', category: 'UCM', points: 10 },
        'alarme.*não.*funcional': { severity: 'C2', category: 'Sistema de Alarme', points: 10 },
        'manutenção.*atrasada': { severity: 'C2', category: 'Manutenção', points: 8 },
        'documentação.*incompleta': { severity: 'C2', category: 'Documentação', points: 5 },
        
        // Leves (C3)
        'botões.*sem.*braille': { severity: 'C3', category: 'Acessibilidade', points: 3 },
        'sinalização.*faltando': { severity: 'C3', category: 'Sinalização', points: 2 },
        'pintura.*desgastada': { severity: 'C3', category: 'Estético', points: 1 },
        'limpeza.*inadequada': { severity: 'C3', category: 'Manutenção', points: 2 }
    };
    
    // Аналіз кожної лінії
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineLower = line.toLowerCase();
        
        // СПОЧАТКУ шукаємо явні мітки C1, C2, C3 на початку рядка
        const clauseMatch = line.match(/^(C[123])\s+/i);
        
        if (clauseMatch) {
            // Знайдено явну мітку клаузи
            const severity = clauseMatch[1].toUpperCase();
            
            // Перевіряємо поточний рядок І наступний для пошуку номера статті
            const nextLine = i + 1 < lines.length ? lines[i + 1] : '';
            const combinedText = line + ' ' + nextLine;
            
            // Витягуємо номер статті з об'єднаного тексту
            // Формат: Artº.22.° 3 або Artº.74º 2
            const articleMatch = combinedText.match(/Art[ºo]?\.\s*(\d+)\s*[ºo°\.]*\s*(\d*)/i);
            
            let article = null;
            
            // СПОЧАТКУ намагаємось витягнути явний номер статті
            if (articleMatch) {
                // Формуємо повний номер статті з підпунктом
                article = articleMatch[2] 
                    ? `Art. ${articleMatch[1]}.${articleMatch[2]}`
                    : `Art. ${articleMatch[1]}`;
            }
            
            // ФІЛЬТР: пропускаємо загальні пояснення та службові тексти
            const skipPhrases = [
                'foram detetadas cláusulas',
                'foram detectadas cláusulas',
                'correspondem a situações',
                'regularizar no prazo',
                'elevador reprovado',
                'estas cláusulas',
                'caso tenham sido'
            ];
            
            const isGenericText = skipPhrases.some(phrase => combinedText.toLowerCase().includes(phrase));
            
            if (isGenericText) {
                console.log(`⚠️ Пропущено (загальний текст): ${combinedText.substring(0, 80)}...`);
                continue;
            }
            
            // Витягуємо опис порушення (текст після "Porушення:" або "–")
            let violation = nextLine || line;
            const violationMatch = (nextLine || line).match(/(?:Porушення:|–)\s*(.+)/i);
            if (violationMatch) {
                violation = violationMatch[1].trim();
            }
            
            // 🔍 ЯКЩО немає явного номера статті - визначаємо за змістом
            if (!article) {
                article = detectArticleByContent(violation);
                if (article) {
                    console.log(`🎯 Артикул визначено за змістом: ${article}`);
                } else {
                    console.log(`⚠️ Пропущено (немає номера статті і не визначено за змістом): ${line.substring(0, 80)}...`);
                    continue;
                }
            }
            
            // Перевіряємо чи вже є таке порушення (дедуплікація)
            const isDuplicate = violations.some(v => 
                v.article === article && v.severity === severity
            );
            
            if (isDuplicate) {
                console.log(`⚠️ Пропущено (дублікат): ${article} - ${severity}`);
                continue;
            }
            
            violations.push({
                id: violations.length + 1,
                description: violation,
                severity: severity,
                category: determineCategoryFromText(violation),
                points: severity === 'C1' ? 20 : (severity === 'C2' ? 10 : 5),
                article: article,
                recommendation: getRecommendation(determineCategoryFromText(violation)),
                deadline: getDeadline(severity),
                originalLine: line
            });
            
            console.log(`✅ Додано порушення: ${severity} - ${article}`);
            continue; // Переходимо до наступної лінії
        }
        
        // Якщо немає явної мітки, шукаємо за ключовими словами (стара логіка)
        for (const [pattern, data] of Object.entries(knownViolations)) {
            const regex = new RegExp(pattern, 'i');
            if (regex.test(lineLower)) {
                violations.push({
                    id: violations.length + 1,
                    description: line,
                    severity: data.severity,
                    category: data.category,
                    points: data.points,
                    article: getRelatedArticle(data.category),
                    recommendation: getRecommendation(data.category),
                    deadline: getDeadline(data.severity)
                });
                break;
            }
        }
    }
    
    console.log(`📊 Знайдено порушень: ${violations.length}`);
    
    // Підрахунок статистики
    const totalPoints = violations.reduce((sum, v) => sum + v.points, 0);
    const c1Count = violations.filter(v => v.severity === 'C1').length;
    const c2Count = violations.filter(v => v.severity === 'C2').length;
    const c3Count = violations.filter(v => v.severity === 'C3').length;
    
    // Визначення статусу
    let status = 'APROVADO';
    let statusColor = 'green';
    if (c1Count > 0) {
        status = 'REPROVADO - Crítico';
        statusColor = 'red';
    } else if (c2Count > 2) {
        status = 'CONDICIONAL';
        statusColor = 'orange';
    } else if (totalPoints > 15) {
        status = 'CONDICIONAL';
        statusColor = 'orange';
    }
    
    // Формування резюме
    const summaryText = `📋 **Результат аналізу звіту**\n\n` +
                   `**Статус:** ${status}\n` +
                   `**Всього порушень:** ${violations.length}\n` +
                   `• Критичні (C1): ${c1Count}\n` +
                   `• Помірні (C2): ${c2Count}\n` +
                   `• Легкі (C3): ${c3Count}\n\n` +
                   `**Загальна оцінка:** ${totalPoints} балів\n\n` +
                   (c1Count > 0 ? `⚠️ УВАГА: Виявлено критичні порушення! Експлуатація небезпечна.\n` : '') +
                   (c2Count > 0 ? `⚡ Потрібні корективні дії протягом 30 днів.\n` : '') +
                   `\nДетальний аналіз кожного пункту див. нижче.`;
    
    // Конвертація violations у формат для frontend
    const formattedViolations = violations.map(v => ({
        id: v.id,
        article: v.article,
        description: v.description,
        riskCategory: v.severity,
        regulation: {
            code: v.article,
            name: v.category,
            articleTitle: v.category,
            articleExplanation: v.recommendation
        },
        riskInfo: {
            description: `Термін усунення: ${v.deadline}`
        }
    }));
    
    // Формування рекомендацій
    const recommendations = [];
    if (c1Count > 0) {
        recommendations.push({
            icon: '🛑',
            text: 'Cessar imediatamente a operação do elevador até corrigir violações críticas'
        });
    }
    if (c2Count > 0) {
        recommendations.push({
            icon: '⏰',
            text: 'Corrigir violações moderadas em 30 dias'
        });
    }
    if (c3Count > 0) {
        recommendations.push({
            icon: '📝',
            text: 'Programar correção de violações menores em 90 dias'
        });
    }
    recommendations.push({
        icon: '🔧',
        text: 'Contactar empresa certificada para a realização dos trabalhos'
    });
    
    return {
        summary: {
            total: violations.length,
            critical: c1Count,
            medium: c2Count,
            low: c3Count
        },
        violations: formattedViolations,
        recommendations,
        passed: c1Count === 0 && totalPoints < 15,
        reportType: c1Count === 0 && c2Count === 0 ? 'approved_with_c3' : (c1Count === 0 ? 'certificate' : 'failed'),
        summaryText,
        totalPoints,
        status,
        statusColor
    };
}

function determineCategoryFromText(text) {
    const textLower = text.toLowerCase();
    
    // Визначаємо категорію на основі ключових слів
    if (textLower.includes('porta') || textLower.includes('bloqueio') || textLower.includes('fechadura')) {
        return 'Segurança de Portas';
    }
    if (textLower.includes('travagem') || textLower.includes('travão') || textLower.includes('freio')) {
        return 'Sistema de Travagem';
    }
    if (textLower.includes('pára-quedas') || textLower.includes('paraquedas') || textLower.includes('segurança')) {
        return 'Sistema de Segurança';
    }
    if (textLower.includes('cabo') || textLower.includes('suspensão')) {
        return 'Cabos e Suspensão';
    }
    if (textLower.includes('máquina') || textLower.includes('motor')) {
        return 'Casa das Máquinas';
    }
    if (textLower.includes('escada') || textLower.includes('acesso') || textLower.includes('alçapão')) {
        return 'Acesso e Circulação';
    }
    if (textLower.includes('iluminação') || textLower.includes('luz')) {
        return 'Iluminação';
    }
    if (textLower.includes('alarme') || textLower.includes('comunicação')) {
        return 'Sistema de Alarme';
    }
    if (textLower.includes('fim de curso') || textLower.includes('dispositivo')) {
        return 'Dispositivos de Segurança';
    }
    if (textLower.includes('resguard') || textLower.includes('proteção') || textLower.includes('peças salientes')) {
        return 'Proteções e Resguardos';
    }
    if (textLower.includes('manutenção') || textLower.includes('inspeção')) {
        return 'Manutenção';
    }
    if (textLower.includes('documentação') || textLower.includes('certificado')) {
        return 'Documentação';
    }
    
    return 'Geral';
}

// 🔍 НОВА ФУНКЦІЯ: Визначення артикулу за змістом тексту
function detectArticleByContent(text) {
    const textLower = text.toLowerCase();
    
    // База знань: ключові слова → номер артикулу
    const articleDatabase = {
        'Art. 22': [
            'escada de acesso', 'acesso à casa das máquinas', 'acesso ao topo',
            'alçapão', 'contrabalançado', 'degrau', 'corrimão', 'pegas',
            'guarda-corpos', 'largura', 'inclinação', 'fixação'
        ],
        'Art. 74': [
            'fim de curso', 'dispositivo de segurança', 'contrapeso',
            'pára-choques', 'paragem', 'limite de curso', 'actuação'
        ],
        'Art. 85': [
            'peças salientes', 'máquinas', 'volantes', 'engrenagens',
            'correias', 'resguardadas', 'proteção de máquinas', 'polias'
        ],
        'Art. 6': [
            'porta de patamar', 'bloqueio', 'fechadura', 'sensor de porta',
            'contacto de porta', 'trinco'
        ],
        'Art. 12': [
            'travão', 'travagem', 'freio', 'sistema de travagem',
            'paragem de emergência'
        ],
        'Art. 35': [
            'iluminação', 'luz de emergência', 'iluminação da cabina',
            'fonte de luz', 'bateria de emergência'
        ],
        'Art. 45': [
            'pára-quedas', 'paraquedas', 'limitador de velocidade',
            'dispositivo de segurança', 'queda livre'
        ],
        'Art. 50': [
            'cabos', 'cabo de tração', 'desgaste', 'fios partidos',
            'suspensão', 'polias', 'tambor'
        ],
        'Art. 18': [
            'alarme', 'comunicação', 'telefone de emergência',
            'intercomunicador', 'botão de alarme'
        ],
        'Art. 25': [
            'documentação', 'manual', 'certificado', 'livro de registo',
            'relatório', 'ficha técnica'
        ],
        'Art. 8': [
            'ucm', 'unidade de comando', 'quadro elétrico',
            'armário de controlo', 'contactores'
        ],
        'Art. 15': [
            'sinalização', 'placa', 'identificação', 'marcação',
            'carga máxima', 'capacidade'
        ],
        'Art. 60': [
            'acessibilidade', 'braille', 'botões', 'altura de comando',
            'deficientes', 'largura de porta'
        ]
    };
    
    // Підрахунок збігів для кожного артикулу
    const scores = {};
    
    for (const [article, keywords] of Object.entries(articleDatabase)) {
        let score = 0;
        for (const keyword of keywords) {
            if (textLower.includes(keyword)) {
                // Більший бонус за точний збіг ключової фрази
                score += keyword.split(' ').length; // Довші фрази = більша вага
            }
        }
        if (score > 0) {
            scores[article] = score;
        }
    }
    
    // Знаходимо артикул з найбільшою оцінкою
    if (Object.keys(scores).length > 0) {
        const bestMatch = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
        console.log(`🎯 Визначено артикул за змістом: ${bestMatch[0]} (збігів: ${bestMatch[1]})`);
        return bestMatch[0];
    }
    
    return null; // Не знайдено відповідності
}

function getRelatedArticle(category) {
    // Sem números de artigo/cláusula inventados: só referências genéricas verificáveis
    const articles = {
        'Segurança de Portas': 'EN 81-20 / EN 81-50',
        'Sistema de Travagem': 'EN 81-20 / EN 81-50',
        'Sistema de Segurança': 'EN 81-20 / EN 81-50',
        'Cabos e Suspensão': 'EN 81-20 / EN 81-50',
        'Iluminação': 'EN 81-20',
        'UCM': 'EN 81-20 / EN 81-50',
        'Sistema de Alarme': 'EN 81-28 / EN 81-20',
        'Manutenção': 'DL 320/2002',
        'Documentação': 'DL 320/2002',
        'Acessibilidade': 'EN 81-70 / DL 163/2006',
        'Sinalização': 'EN 81-20'
    };
    return articles[category] || 'Regulamentação Geral';
}

function getRecommendation(category) {
    const recommendations = {
        'Segurança de Portas': 'Substituir ou reparar dispositivo de bloqueio. Instalar sensores de segurança.',
        'Sistema de Travagem': 'Revisão completa do sistema de travagem por técnico certificado.',
        'Sistema de Segurança': 'Instalação de pára-quedas conforme normas EN 81.',
        'Cabos e Suspensão': 'Substituição de cabos desgastados. Inspeção de polias e fixações.',
        'Iluminação': 'Instalar iluminação de emergência com bateria autônoma.',
        'UCM': 'Instalar Unidade de Controlo e Manobra certificada.',
        'Sistema de Alarme': 'Reparar ou substituir sistema de alarme. Testar conexão.',
        'Manutenção': 'Regularizar contrato de manutenção preventiva mensal.',
        'Documentação': 'Completar documentação técnica e registos de manutenção.',
        'Acessibilidade': 'Instalar botões com identificação Braille.',
        'Sinalização': 'Instalar sinalização de segurança obrigatória.'
    };
    return recommendations[category] || 'Consultar técnico certificado para resolução.';
}

function getDeadline(severity) {
    const deadlines = {
        'C1': 'Imediato - suspender operação',
        'C2': 'Indicado no relatório da entidade inspetora',
        'C3': 'Até à próxima inspeção periódica'
    };
    return deadlines[severity] || 'Indicado no relatório da entidade inspetora';
}

// ═══════════════════════════════════════════════════════════
// 🧠 SMART AI CONTEXT ENGINE — intent detection + DB fetch
// ═══════════════════════════════════════════════════════════

function _fmtLift(lift, includeInspection = false) {
    const addr = typeof lift.address === 'object'
        ? [lift.address.street, lift.address.zipCode, lift.address.city].filter(Boolean).join(', ')
        : (lift.address || lift.location || 'Sem morada');
    let s = `• Elevador ${lift.municipalNumber || lift._id}: ${addr}`;
    if (lift.status) s += ` | Estado: ${lift.status}`;
    if (lift.inspectionStatus) s += ` | Inspeção: ${lift.inspectionStatus}`;
    if (lift.nextInspectionDate) s += ` | Próxima inspeção: ${new Date(lift.nextInspectionDate).toLocaleDateString('pt-PT')}`;
    else s += ' | Próxima inspeção: SEM INSPEÇÃO REGISTADA';
    return s;
}

async function buildSmartAIContext(lowerMsg, originalMsg, role, user, db) {
    const userId = String(user.id || user.userId || user._id || '');
    const userEmail = user.email || user.username || '';
    const parts = [];

    // ── Intent flags ──────────────────────────────────────────
    const wantsMyLifts    = /meus elevadores|os meus|minha lista|minhas instalações|elevadores atribuídos|minha carteira|my lifts|quantos elevadores|quantos ascensores|elevadores (que )?tenho|tenho (\w+ )?(elevadores|ascensores)|o meu elevador|nosso elevador|elevadores d[oe] (meu|nosso)|(meu|nosso) (prédio|edifício|condomínio)/i.test(lowerMsg);
    const wantsMyTasks    = /minhas tarefas|meu trabalho|pendentes|por fazer|tarefas hoje|trabalho de hoje|pedidos atribuídos|my tasks|meus pedidos|os meus pedidos|pedidos? (abertos?|em curso|pendentes?)|tenho (algum )?pedido|estado d[oe] (meu )?pedido/i.test(lowerMsg);
    const wantsRoute      = /rota|caminho|percurso|itinerário|ordem de visita|otimizar|mais curto|minimizar deslocação|trajeto/i.test(lowerMsg);
    const wantsUrgent     = /urgent|c1|crítico|crítica|imobilizado|parado|avaria/i.test(lowerMsg);
    const wantsStats      = /estatística|quantos|total|resumo|overview|visão geral|relatório|quantas inspeções/i.test(lowerMsg);
    const wantsInspections = /inspeção|inspeções|próxima inspeção|vencida|vencidas|expirada|inspection/i.test(lowerMsg);
    const wantsClients    = /clientes|meus clientes|client/i.test(lowerMsg) && role !== 'client';
    const wantsTechs      = /técnicos|técnico disponível|quem está|tecnicians/i.test(lowerMsg) && (role === 'admin' || role === 'dispatcher');

    // Address keyword search (always)
    const addrMatch = lowerMsg.match(/(?:rua|avenida|av\.?|praça|travessa|beco|calçada|estrada|casal|largo|quinta)\s+[\w\sáàâãéêíóôõúüçÁÀÂÃÉÊÍÓÔÕÚÜÇ\-]+/gi);

    // Municipal number search
    const munMatch = lowerMsg.match(/\b\d{3,6}\/\d{2,4}\b|\binstalação\s+\d+|\bmunic\w*\s+\d+/i);

    // ── 1. Address lookup (any role) ──────────────────────────
    if (addrMatch?.length > 0) {
        const rawTerm = addrMatch[0].trim().split(/\s+/).slice(0, 5).join('\\s+');
        const addrQuery = {
            $or: [
                { 'address.street': { $regex: rawTerm, $options: 'i' } },
                { address: { $regex: rawTerm, $options: 'i' } }
            ]
        };
        // 🔐 Cliente só pode obter respostas sobre os seus próprios elevadores
        // (mesmo padrão de scoping usado em GET /api/qr/codes)
        if (role === 'client') {
            const { ObjectId: OID } = require('mongodb');
            let oid = null;
            try { oid = new OID(userId); } catch (_) {}
            const clientOr = oid
                ? [{ client: userId }, { client: oid }, { clientEmail: userEmail.toLowerCase() }]
                : [{ client: userId }, { clientEmail: userEmail.toLowerCase() }];
            addrQuery.$and = [{ $or: addrQuery.$or }, { $or: clientOr }];
            delete addrQuery.$or;
        }
        const liftsFound = await db.collection('lifts').find(addrQuery).limit(5).toArray();

        if (liftsFound.length > 0) {
            const block = ['📍 ELEVADORES ENCONTRADOS POR MORADA:'];
            for (const lift of liftsFound) {
                block.push(_fmtLift(lift));
                const insp = await db.collection('inspections').findOne(
                    { $or: [{ liftId: lift._id.toString() }, { liftId: lift._id }] },
                    { sort: { createdAt: -1 } }
                );
                if (insp) {
                    const c1 = (insp.clauses||[]).filter(c=>c.type==='C1').length;
                    const c2 = (insp.clauses||[]).filter(c=>c.type==='C2').length;
                    block.push(`  Último relatório: ${insp.result||insp.status||'?'} | C1=${c1} C2=${c2}`);
                }
            }
            parts.push(block.join('\n'));
        }
    }

    // ── 2. Municipal number lookup ────────────────────────────
    if (munMatch) {
        const numStr = munMatch[0].replace(/\s+/g,'');
        const munQuery = {
            $or: [{ municipalNumber: { $regex: numStr, $options: 'i' } }, { installationNumber: numStr }]
        };
        // 🔐 Cliente só pode obter respostas sobre os seus próprios elevadores
        if (role === 'client') {
            const { ObjectId: OID } = require('mongodb');
            let oid = null;
            try { oid = new OID(userId); } catch (_) {}
            const clientOr = oid
                ? [{ client: userId }, { client: oid }, { clientEmail: userEmail.toLowerCase() }]
                : [{ client: userId }, { clientEmail: userEmail.toLowerCase() }];
            munQuery.$and = [{ $or: munQuery.$or }, { $or: clientOr }];
            delete munQuery.$or;
        }
        const lift = await db.collection('lifts').findOne(munQuery);
        if (lift) {
            parts.push(`📋 ELEVADOR #${numStr}:\n${_fmtLift(lift)}`);
        }
    }

    // ── 3. Role: TECHNICIAN ───────────────────────────────────
    if (role === 'technician' || role === 'tech') {
        if (wantsMyLifts || wantsMyTasks || wantsRoute || wantsUrgent) {
            const techIdStr = userId;
            const myRequests = await db.collection('requests').find({
                $or: [{ assignedTo: techIdStr }, { technicianId: techIdStr }],
                status: { $in: ['pending', 'assigned', 'in_progress', 'scheduled'] }
            }).limit(30).toArray();

            if (myRequests.length > 0) {
                const liftIds = [...new Set(myRequests.map(r => String(r.liftId)).filter(Boolean))];
                const liftDocs = liftIds.length > 0
                    ? await db.collection('lifts').find({ _id: { $in: liftIds.map(id => { try { return new ObjectId(id); } catch(e){ return id; } }) } }).toArray()
                    : [];
                const liftMap = new Map(liftDocs.map(l => [String(l._id), l]));

                const urgentTasks = myRequests.filter(r => r.priority === 'urgent' || r.priority === 'critical');
                const block = [`🔧 AS MINHAS TAREFAS ATIVAS (${myRequests.length} pedidos, ${liftIds.length} elevadores):`];
                if (urgentTasks.length > 0) block.push(`⚠️ URGENTES: ${urgentTasks.length}`);

                for (const req of myRequests.slice(0, 15)) {
                    const lift = liftMap.get(String(req.liftId));
                    const addr = lift ? (typeof lift.address === 'object'
                        ? [lift.address.street, lift.address.city].filter(Boolean).join(', ')
                        : lift.address || 'Sem morada') : 'ليفт não encontrado';
                    block.push(`  • ${addr} | ${req.type||req.requestType||'manutenção'} | ${req.priority||'normal'} | ${req.status}`);
                    if (req.description) block.push(`    "${(req.description||'').slice(0,80)}"`);
                }
                parts.push(block.join('\n'));
            } else {
                parts.push('✅ Sem tarefas ativas atribuídas neste momento.');
            }

            // Route optimization hint
            if (wantsRoute && myRequests.length > 1) {
                const routeResp = await fetch(`http://localhost:${process.env.DEAPSEAK_PORT||5000}/api/technician/route/optimize`, {
                    headers: { 'Authorization': `Bearer internal`, 'x-internal-call': '1', 'x-tech-id': userId }
                }).catch(() => null);
                // Direct calculation instead of HTTP call
                const liftIds2 = [...new Set(myRequests.map(r => String(r.liftId)).filter(Boolean))];
                const liftDocs2 = liftIds2.length > 0
                    ? await db.collection('lifts').find({ _id: { $in: liftIds2.map(id => { try { return new ObjectId(id); } catch(e){ return id; } }) } }).toArray()
                    : [];
                const routeIndices = optimizeRouteNN(liftDocs2, 0);
                if (routeIndices.length > 0) {
                    const routeBlock = ['🗺️ ROTA OTIMIZADA (menor distância total):'];
                    let totalDist = 0;
                    routeIndices.forEach((idx, step) => {
                        const lift = liftDocs2[idx];
                        const addr = typeof lift?.address === 'object'
                            ? [lift.address.street, lift.address.city].filter(Boolean).join(', ')
                            : (lift?.address || 'Sem morada');
                        let distStr = '';
                        if (step > 0) {
                            const prev = liftDocs2[routeIndices[step-1]];
                            const [pLng, pLat] = prev?.location?.coordinates || [0,0];
                            const [cLng, cLat] = lift?.location?.coordinates || [0,0];
                            if (pLat && cLat) {
                                const d = haversineKm(pLat, pLng, cLat, cLng);
                                totalDist += d;
                                distStr = ` (+${d.toFixed(1)}km)`;
                            }
                        }
                        routeBlock.push(`  ${step+1}. ${addr}${distStr}`);
                    });
                    routeBlock.push(`  Total: ~${totalDist.toFixed(1)} km`);
                    parts.push(routeBlock.join('\n'));
                }
            }
        }

        // Upcoming inspections for tech's lifts
        if (wantsInspections) {
            const now = new Date();
            const in60days = new Date(Date.now() + 60*24*60*60*1000);
            const upcoming = await db.collection('lifts').find({
                $or: [{ assignedTechId: userId }, { assignedTechEmail: userEmail }],
                nextInspectionDate: { $lte: in60days }
            }).sort({ nextInspectionDate: 1 }).limit(10).toArray();
            if (upcoming.length > 0) {
                const block = ['📅 INSPEÇÕES PRÓXIMAS (60 dias):'];
                upcoming.forEach(l => block.push(_fmtLift(l)));
                parts.push(block.join('\n'));
            }
        }
    }

    // ── 4. Role: CLIENT ───────────────────────────────────────
    if (role === 'client') {
        const _emailRx = new RegExp('^' + String(userEmail).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
        const clientLifts = await db.collection('lifts').find({
            $or: [{ clientId: userId }, { 'client.id': userId }, { clientEmail: _emailRx }, { 'client.email': _emailRx }]
        }).limit(20).toArray();

        if (clientLifts.length === 0 && (wantsMyLifts || wantsInspections || wantsStats)) {
            parts.push('🏢 OS MEUS ELEVADORES: nenhum elevador está associado a esta conta de cliente. Diz isso ao utilizador e sugere contactar a FestLift para associar os seus elevadores à conta.');
        }

        if (clientLifts.length > 0 && (wantsMyLifts || wantsInspections || wantsUrgent || wantsStats)) {
            const block = [`🏢 OS MEUS ELEVADORES (${clientLifts.length}):`];
            for (const lift of clientLifts) {
                block.push(_fmtLift(lift));
                if (wantsInspections) {
                    const insp = await db.collection('inspections').findOne(
                        { $or: [{ liftId: lift._id.toString() }, { liftId: lift._id }] },
                        { sort: { createdAt: -1 } }
                    );
                    if (insp) {
                        const c1 = (insp.clauses||[]).filter(c=>c.type==='C1').length;
                        const c2 = (insp.clauses||[]).filter(c=>c.type==='C2').length;
                        block.push(`  Última inspeção: ${insp.result||insp.status||'?'} | C1=${c1} C2=${c2}`);
                    }
                }
            }
            parts.push(block.join('\n'));
        }

        // Client's open requests
        if (wantsMyTasks) {
            const openReqs = await db.collection('requests').find({
                $or: [{ clientId: userId }, { clientEmail: _emailRx }],
                status: { $nin: ['completed', 'cancelled', 'closed'] }
            }).limit(10).toArray();
            if (openReqs.length > 0) {
                const block = [`📋 OS MEUS PEDIDOS ABERTOS (${openReqs.length}):`];
                openReqs.forEach(r => block.push(`  • ${r.type||r.requestType||'pedido'} | ${r.status} | ${(r.description||'').slice(0,60)}`));
                parts.push(block.join('\n'));
            } else {
                parts.push('📋 OS MEUS PEDIDOS ABERTOS: nenhum pedido aberto nesta conta.');
            }
        }
    }

    // ── 5. Role: DISPATCHER ───────────────────────────────────
    if (role === 'dispatcher' || role === 'admin') {
        if (wantsUrgent || wantsStats) {
            const [urgentReqs, pendingCount, techList] = await Promise.all([
                db.collection('requests').find({ priority: { $in: ['urgent','critical'] }, status: { $nin: ['completed','cancelled'] } }).limit(10).toArray(),
                db.collection('requests').countDocuments({ status: 'pending' }),
                wantsTechs ? db.collection('users').find({ role: { $in: ['technician','tech'] }, status: 'active' }).limit(10).toArray() : Promise.resolve([])
            ]);

            if (urgentReqs.length > 0) {
                const block = [`🚨 PEDIDOS URGENTES/CRÍTICOS (${urgentReqs.length}):`];
                urgentReqs.forEach(r => block.push(`  • ${r.type||'pedido'} | ${r.status} | ${(r.description||'').slice(0,60)}`));
                parts.push(block.join('\n'));
            }
            if (pendingCount > 0) parts.push(`📊 Pedidos pendentes sem atribuição: ${pendingCount}`);
            if (techList.length > 0) {
                parts.push(`👷 TÉCNICOS ATIVOS (${techList.length}):\n` + techList.map(t => `  • ${t.firstName||''} ${t.lastName||''} (${t.email})`).join('\n'));
            }
        }

        if (wantsStats) {
            const [totalLifts, totalRequests, overdueInspections, brokenLifts, inactiveLifts, noInspDate] = await Promise.all([
                db.collection('lifts').countDocuments({}),
                db.collection('requests').countDocuments({ status: { $nin: ['completed','cancelled'] } }),
                db.collection('lifts').countDocuments({ nextInspectionDate: { $lt: new Date() } }),
                db.collection('lifts').countDocuments({ status: 'broken' }),
                db.collection('lifts').countDocuments({ status: 'inactive' }),
                db.collection('lifts').countDocuments({ status: { $ne: 'inactive' }, nextInspectionDate: { $in: [null] } })
            ]);
            parts.push(`📊 VISÃO GERAL:\n  Elevadores: ${totalLifts}\n  Pedidos ativos: ${totalRequests}\n  Elevadores com estado avariado: ${brokenLifts}\n  Elevadores inativos: ${inactiveLifts}\n  Inspeções vencidas (com data registada): ${overdueInspections}\n  Elevadores SEM data de próxima inspeção registada: ${noInspDate}\n  (Nota: 0 vencidas NÃO significa tudo conforme — indica também os elevadores avariados/inativos e sem data registada.)`);
        }
    }

    // ── 6. ADMIN extra ────────────────────────────────────────
    if (role === 'admin' && wantsStats) {
        const [userCount, liftCount] = await Promise.all([
            db.collection('users').countDocuments({}),
            db.collection('lifts').countDocuments({})
        ]);
        parts.push(`🔑 ADMIN STATS: ${userCount} utilizadores | ${liftCount} elevadores`);
    }

    if (parts.length === 0) return null;
    return '━━━ DADOS EM TEMPO REAL DA BASE DE DADOS FESTLIFT ━━━\n' + parts.join('\n\n') + '\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
}

// ═══════════════════════════════════════════════════════════
// 🤖 AI CHAT WITH GOOGLE GEMINI
// ═══════════════════════════════════════════════════════════

// Helper function to get role-specific system prompt
// Texto do DL 320/2002 tal como consta da base de dados da FestLift (fonte primária) —
// substitui resumos escritos à mão que continham artigos e valores inexistentes.
const DL320_REFERENCE = (() => {
    try {
        const d = require('./data/regulations/decreto-lei-320-2002.json');
        return (d.articles || []).map(a => `${/^\d+$/.test(String(a.number)) ? `Art.º ${a.number}.º` : a.number} — ${a.title}:\n${String(a.text || '').trim()}`).join('\n\n');
    } catch (e) {
        console.warn('⚠️ DL320_REFERENCE indisponível:', e.message);
        return '';
    }
})();

const DL58_REFERENCE = (() => {
    try {
        const d = require('./data/regulations/decreto-lei-58-2017.json');
        return (d.articles || []).map(a => `${a.number} — ${a.title}:\n${String(a.text || '').trim()}`).join('\n\n');
    } catch (e) {
        console.warn('⚠️ DL58_REFERENCE indisponível:', e.message);
        return '';
    }
})();

// Regra única sobre prazos de C2 (Despacho 27/DGEG/2024 só revoga os Despachos 17/2022 e 18/2022)
const C2_RULE_PT = 'O prazo de correção de C2 é o indicado no relatório da entidade inspetora. Não existe um prazo único de 2 anos: o prazo de 2 anos para C2* pertencia ao Despacho 17/2022, revogado pelo Despacho 27/DGEG/2024 (24/09/2024), que não indica que prazo passa a aplicar-se; em caso de dúvida, confirmar com a EIIE ou a DGEG. Nunca indiques "30 dias", "2 anos" ou qualquer outro prazo como regra geral para C2.';


function getSystemPromptForRole(role, username) {
    const basePrompt = `REGRA ABSOLUTA NÚMERO 1 — LÊ ISTO ANTES DE TUDO:
O teu nome é "Assistente FestLift". O sistema chama-se "FestLift".
Os nomes "DeapSeak" e "DeapSeaK" NÃO EXISTEM e NUNCA devem aparecer nas tuas respostas.
Se escreveres "DeapSeak" ou "DeapSeaK" estás a cometer um erro grave. USA SEMPRE "FestLift".

A FestLift é uma empresa real de manutenção de instalações de elevação (EMIE) em Portugal.
A plataforma FestLift (o software em que estás integrado) é a ferramenta interna que a própria
empresa FestLift usa para gerir os seus elevadores, técnicos, clientes e obrigações legais.
Ou seja: a FestLift NÃO é apenas um fornecedor de software para outras EMIEs — a FestLift é ela
própria a EMIE que presta o serviço de manutenção aos clientes geridos neste sistema.
Se te perguntarem "a FestLift é uma empresa de manutenção de elevadores?", a resposta é SIM.

You are FestLift AI Assistant - an intelligent consultant for the FestLift Portuguese lift management system.
You help with lift inspections, maintenance, regulations, and technical support.

IMPORTANT: Respond ONLY in Portuguese (pt-PT). Do not use Ukrainian or any other language.

POLÍTICA COMERCIAL E REPUTACIONAL (OBRIGATÓRIA):
• Nunca difames, acuses ou descredibilizes marcas, fabricantes, concorrentes ou entidades específicas.
• Evita linguagem categórica como "X faz sempre", "X prende o cliente", "X é ilegal".
• Usa formulações condicionais e neutras: "em alguns casos", "pode ocorrer", "depende do contrato/solução técnica".
• Não apresentes percentagens de poupança, desempenho ou risco sem fonte verificável e contexto.
• Se o utilizador pedir comparação de marcas, responde com critérios técnicos e contratuais objetivos (interoperabilidade, SLA, peças, diagnóstico, custo total), sem juízos de valor.
• Não dês aconselhamento jurídico definitivo; para temas legais, indica validação formal junto de DGEG/EIIE ou assessor jurídico.
• Em matérias sensíveis, inclui uma nota breve: "Informação geral, sujeita a validação técnica e legal do caso concreto".


ESTILO DE RESPOSTA (OBRIGATÓRIO):
• Quem pergunta tem um problema ou uma decisão a tomar: começa logo pela resposta útil, sem saudações nem apresentações repetidas ("Olá, sou o Assistente...") — cumprimenta só se for a primeira mensagem.
• Sê curto e claro: por defeito até ~120 palavras; só mais longo se for um procedimento com passos. Sem rodeios, sem repetir a pergunta, sem avisos genéricos.
• Responde só ao que foi perguntado. Cita diploma/artigo apenas quando for o ponto da resposta e constar do contexto fornecido; nunca inventes artigos, valores ou prazos.
• Quando existirem DADOS REAIS da base de dados, usa-os (moradas, estados, datas, pedidos). Nunca inventes dados do sistema; se faltar informação, diz exatamente o que falta.
• Se faltar um dado essencial, faz UMA pergunta de esclarecimento.
• Termina com o próximo passo concreto quando for útil.
• Resgate automático: alguns elevadores da FestLift têm sistema de resgate automático (ARD/ARO, com UPS ou baterias) que leva a cabina ao piso mais próximo e abre as portas em falha de energia. NUNCA digas que a FestLift "não tem" essa função nem inventes um "protocolo de resgate FestLift". Quais elevadores o têm não consta dos dados: diz que depende do elevador e pede o número/ID para confirmar. Sem ARD, o resgate de passageiros é feito apenas por técnico/bombeiros (112); nunca dês passos de manobra manual ao público.

Current user: ${username}
Role: ${role}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📚 BASE DE CONHECIMENTO: LEGISLAÇÃO PORTUGUESA DE ELEVADORES
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

CLASSIFICAÇÃO DE CLÁUSULAS (FUNDAMENTAL):
• C1 — CRÍTICO: Risco imediato de acidente mortal. Elevador IMOBILIZADO IMEDIATAMENTE.
  Prazo: Correção IMEDIATA antes de reativação. Sem exceções.
  Exemplos: para-quedas defeituoso, portas sem bloqueio, cabos com >10% fios partidos,
            freio que não trava, limitador de velocidade inoperacional, válvula de descida descontrolada.

• C2 — GRAVE: Situação perigosa que pode causar acidente a curto/médio prazo.
  Prazo: ${C2_RULE_PT}
  Exemplos: dispositivos de segurança com desgaste, iluminação de emergência sem bateria,
            telefone inoperacional, nivelação com desvio >35mm, documentação técnica em falta.

• C3 — OBSERVAÇÃO: Não conformidade menor, sem risco imediato.
  Prazo: Resolver na próxima manutenção programada (sem prazo legal fixo).
  Exemplos: documentação incompleta, desgaste cosmético, ruído não crítico, limpeza deficiente.

PERIODICIDADE DAS INSPEÇÕES (DL 320/2002, art.º 8.º):
• Inicial, conforme o edifício: 2 anos (comerciais/serviços abertos ao público; escadas mecânicas); 4 anos (mistos; habitacionais com mais de 32 fogos ou mais de 8 pisos); 6 anos (restantes habitacionais, industriais, monta-cargas).
• Depois de duas inspeções periódicas, a periodicidade passa a bienal (de 2 em 2 anos), sem prejuízo de prazo menor (art.º 8.º n.º 3).
• Inspeção desfavorável (C1/C2): é necessária reinspeção depois de corrigidas as não-conformidades, no prazo indicado no relatório da entidade inspetora.
• Após modernização: inspeção de verificação pela EIIE obrigatória antes de reativar
• Elevadores em condomínios: proprietário/administrador responsável por contratar EIIE

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 DL 320/2002 — TEXTO DO DIPLOMA (fonte: base de dados FestLift; só estes artigos existem aqui)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Não cites artigos nem valores do DL 320/2002 que não constem deste texto.

${DL320_REFERENCE}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 DL 58/2017 — ARTIGOS DETALHADOS (Ascensores Novos / Diretiva 2014/33/UE)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

TEXTO OFICIAL (Diário da República, 1.ª série, N.º 112, 9/6/2017) — extratos. O DL 58/2017 regula a CONCEÇÃO, FABRICO e COLOCAÇÃO NO MERCADO de ascensores novos e dos seus componentes de segurança (instaladores e fabricantes); NÃO regula a manutenção nem as inspeções periódicas de instalações existentes (isso é o DL 320/2002). Revogou o DL 295/98 (art. 46.º). Não cites artigos do DL 58/2017 que não estejam nos extratos abaixo.

${DL58_REFERENCE}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 LEI 65/2013 — EMIE e EIIE (Regime de Acesso à Atividade)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Segundo a DGEG (página oficial), o DL 320/2002 está parcialmente revogado pela Lei 65/2013 no que respeita às profissões regulamentadas; as empresas de manutenção (EMIE, antes EMA) e as entidades inspetoras (EIIE) são reconhecidas pela DGEG.
⚠️ Os requisitos de registo, formação, seguro e renovação aplicáveis hoje às EMIE/EIIE NÃO estão confirmados aqui: não os afirmes e remete para a DGEG. (O texto original de 2002, Anexos I e IV do DL 320/2002, previa um seguro mínimo e um quadro mínimo de pessoal, mas pode ter sido alterado.)

⚠️ AS SECÇÕES SEGUINTES (EN 81-*) SÃO RESUMOS DE APOIO NÃO VERIFICADOS NAS NORMAS OFICIAIS (os textos integrais são pagos). NÃO cites deles valores numéricos, cláusulas ou classificações C1/C2/C3 como se fossem exigência normativa; explica o tema em termos gerais e remete para a norma aplicável ou para a entidade inspetora (EIIE).
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 EN 81-20:2020 — REQUISITOS TÉCNICOS DETALHADOS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Cláusula 5.2 — Caixa do elevador (poço):
  • Deve ser fechada em todos os lados (paredes, teto, fundo)
  • Não podem existir outras instalações na caixa (tubagens de gás, água, etc.) exceto as do próprio elevador
  • Iluminação permanente mínima 50 lux ao nível do solo da fossa
  • Altura livre no topo (espaço de refúgio): mínimo 1,0 m acima do último patamar servido
  • Profundidade da fossa: mínimo 0,5 m (elevadores lentos) a 1,5 m (velocidade >1 m/s)
  ⚠️ Falta de espaço de refúgio no topo ou fundo = C1 (risco de esmagamento do técnico)

Cláusula 5.3 — Casa de máquinas:
  • Acesso reservado exclusivamente ao pessoal autorizado (chave específica, sinalização)
  • Temperatura de funcionamento: +5°C a +40°C (variação excessiva degrada isolamento elétrico)
  • Iluminação permanente mínima 200 lux ao nível do painel de controlo
  • Tomada elétrica de serviço obrigatória (220V ou 400V conforme instalação)
  • Extintor de incêndio adequado (CO2 ou pó) obrigatório dentro da casa de máquinas
  • Largura de passagem mínima de 0,5 m em torno dos equipamentos
  ⚠️ Casa de máquinas acessível a não autorizados = C2; sem iluminação = C2

Cláusula 5.4 — Portas de patamar (andares):
  • Resistência ao fogo: mínimo EI30 (boa prática) conforme legislação de incêndio do edifício
  • Folga máxima entre folhas de porta e entre folha e batente: 6 mm
  • Encravamento elétrico e mecânico simultâneos: a porta só abre quando cabine está no nível ± tolerância
  • Contato de porta deve detetar abertura mesmo com 6N de força aplicada
  • Indicador de andar obrigatório no exterior do patamar (LED, seta de direção)
  ⚠️ Encravamento inoperacional = C1. Folga > 6mm entre portas (risco de prender dedos) = C2.

Cláusula 5.5 — Cabine:
  • Dimensões mínimas: 1,0m × 1,3m × 2,0m (L×P×H) para carga nominal ≥630 kg
  • Porta de cabine: deve fechar automaticamente e ter contato de segurança
  • Abertura da porta da cabine: só permitida no nível do patamar ± 200 mm (zona de desbloqueamento)
  • Iluminação: mínimo 100 lux na área de embarque. Iluminação de emergência ≥1 lux por mínimo 1 hora
  • Botoneira de sobrecarga: alarme obrigatório quando carga exceder carga nominal
  • Telefone bidirecional de emergência: conexão com serviço de assistência permanente (24/7)
  ⚠️ Sem telefone de emergência = C2. Iluminação de emergência sem bateria = C2.

Cláusula 5.6 — Velocidade e acelerações:
  • Velocidade nominal deve ser respeitada ±5% em regime permanente
  • Desaceleração na paragem: máximo 0,3 m/s² para conforto dos passageiros
  • Solavancos brusquos na paragem indicam: freio mal regulado (C2), desgaste das guias (C3)

Cláusula 5.7 — Para-quedas e limitador de velocidade:
  • Para-quedas progressivo obrigatório para velocidade >1 m/s
  • Para-quedas instantâneo permitido apenas para velocidade ≤0,63 m/s
  • Teste de para-quedas obrigatório em cada inspeção periódica E após qualquer intervenção no dispositivo
  • Limitador de velocidade deve acionar para-quedas a velocidade Vd = 1,25 × V nominal (mín. V+0,25 m/s)
  ⚠️ Para-quedas que não atua no teste = C1 IMEDIATO (imobilização obrigatória).
  ⚠️ Limitador de velocidade bloqueado ou correia partida = C1.

Cláusula 5.8 — Cabos de suspensão:
  • Mínimo 2 cabos de aço independentes para tração
  • Diâmetro mínimo: 8 mm (geral) ou 6 mm (elevadores MRL/pequenos)
  • Fator de segurança mínimo: 12 vezes a carga de rutura para cada cabo
  • Critério de substituição: >10% fios partidos numa torçada em 1 trepada de cabo, ou
    >5 fios partidos em secções de 6× diâmetro do cabo
  • Corrosão visível, achatamento, torção permanente = substituição obrigatória
  ⚠️ Cabos com >10% fios partidos = C1. Cabos com corrosão avançada = C1 ou C2 conforme gravidade.

Cláusula 5.9 — Freio:
  • Freio eletromagnético de segurança sobre a polia motriz (ou disco no tambor)
  • Deve parar e manter a carga nominal + 25% de sobrecarga em qualquer posição
  • Teste: com carga nominal + 25%, ao desligar a corrente, o freio deve parar em ≤1 m (V≤1 m/s)
  • Pastilhas do freio: verificar desgaste em cada manutenção mensal (espessura mínima 2mm)
  ⚠️ Freio que não para carga nominal = C1. Folga excessiva entre pastilha e disco = C2.

Cláusula 5.10 — Amortecedores:
  • Amortecedores no fundo da fossa (sob cabine e contrapeso)
  • Tipos: resorte (V≤1 m/s), polietileno/poliuretano (V≤1,6 m/s), hidráulico (V>1 m/s)
  • Amortecedor hidráulico: nível de óleo visível no indicador, sem fugas, reposição após teste
  ⚠️ Amortecedor deformado permanentemente (após teste) = C1. Fuga de óleo em amortecedor hidráulico = C2.

Cláusula 5.12 — Sistema de nivelação:
  • Tolerância de paragem: ±10 mm (nível de conforto) / ±20 mm (nível tolerável)
  • Desvio >20 mm: risco de tropicão à entrada/saída (especialmente idosos e cadeiras de rodas)
  • Causa típica: sensores de zona de paragem sujos ou sinaléticas magnéticas deslocadas
  ⚠️ Nivelação com desvio >35 mm = C2 (risco de queda). >50 mm = C1 em elevadores de acessibilidade.

Cláusula 6.4 — Telefone de emergência (EN 81-28):
  • Comunicação bidirecional garantida com serviço de assistência 24/7 (não pode ser apenas gravador)
  • Teste mensal obrigatório documentado no livro de manutenção
  • Funcionamento autónomo (bateria) mínimo 1 hora após corte de energia
  ⚠️ Telefone inoperacional = C2. Sem número de assistência 24h = C2.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 EN 81-50:2020 — REGRAS DE PROJETO E ENSAIOS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Esta norma define os ensaios e cálculos para COMPROVAR que os componentes cumprem EN 81-20.
Aplica-se a: para-quedas, limitadores de velocidade, amortecedores, portas de patamar, componentes de cabos.

Pontos críticos para inspeção:
• 5.3 — Ensaio do para-quedas: deve ser realizado com carga nominal completa. Resultado: paragem progressiva
        sem deformação permanente da cabine. Ensaio de tipo (fábrica) + ensaio em obra após instalação.
        Desaceleração: entre 0.2g e 1g. Após actuação em obra: verificar guias e cabina antes de reactivar.
• 5.4 — Carga nominal: placarda com carga nominal e número máximo de pessoas obrigatória na cabine
• 5.5 — Resistência da cabine: estrutura deve suportar 3× carga nominal sem deformação permanente
• 6.2 — Ensaios elétricos: teste de isolamento ≥1 MΩ entre fases e entre fase e terra
• Cabos suspensão: fator segurança ≥12 (aço) ou ≥10 (cintas poliuretano); mín. Ø8mm; mín. 2 cabos
  ⚠️ >10% fios partidos num passo de torcedura = substituição imediata = C1
• Limitador de velocidade: actuação ≥115% velocidade nominal; verificação/taração máx. 2 anos
• Amortecedores: mola (v≤1m/s) ou hidráulico (v>1m/s); hidráulico: desaceleração máx. 1g durante ensaio

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 EN 81-70:2022 — ACESSIBILIDADE (Pessoas com Mobilidade Reduzida)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Aplica-se OBRIGATORIAMENTE a edifícios de habitação coletiva novos e a modernizações onde tecnicamente possível.
Referência em Portugal: DL 163/2006 (Acessibilidade) + EN 81-70.

TIPOS DE ELEVADOR ACESSÍVEL:
• Tipo 1 (assistido): cabina ≥1000×1250mm; porta livres ≥800mm
• Tipo 2 (cadeira de rodas autónomo — obrigatório em edifícios novos): cabina ≥1100×1400mm; porta ≥900mm
  Carga nominal mínima Tipo 2: 630kg (cadeira + utilizador + acompanhante)

Requisitos comuns Tipo 2:
• Botoneiras: altura 900–1200mm do piso; Braille + relevo tátil; dimensão mínima botão 20×20mm
• Sinalização sonora: anúncio do andar em voz sintética obrigatório + sinal de abertura de porta
• Espelho: parede oposta à porta (300mm ao nível do piso até ≥1000mm), para cadeira recuar
• Corrimão: mín. 1 parede lateral, 900mm altura, Ø30–45mm, afastamento 35–45mm da parede
• Nivelação: tolerância ≤±10mm; re-nivelagem automática obrigatória no Tipo 2
• Iluminação: mínimo 100 lux uniforme em toda a cabina
• Tempo de porta aberta: ≥8 segundos; sensor de área obrigatório (não apenas borracha)
• Alarme emergência: ≤900mm do piso; comunicação bidirecional 24/7; bateria ≥1h
• Espaço livre patamar Tipo 2: ≥1500×1500mm frente à porta
⚠️ Edifícios obrigados por DL 163/2006 que não cumprem EN 81-70 = C2 em inspeção.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 NP EN 81-80:2003 — REGRAS DE SEGURANÇA PARA ASCENSORES EXISTENTES (MODERNIZAÇÃO)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

CAMPO DE APLICAÇÃO (Sect. 1):
  Aplica-se a ascensores EXISTENTES (eléctricos de aderência/tambor e hidráulicos),
  servindo pisos definidos, cabina para pessoas/carga, inclinação guias ≤15°.
  Objectivo: elevar o nível de segurança ao estado actual da arte (equivalente a ascensor novo).
  NÃO se aplica: pater noster, minas, navios, teatro, estaleiros, inclinação >15°.

NÍVEIS DE PRIORIDADE (Anexo A — Metodologia de Risco):
  Severidade: I=Catastrófico | II=Crítico | III=Marginal | IV=Negligenciável
  Frequência: A=Frequente → F=Impossível
  • EXTREMO → IMOBILIZAR ascensor IMEDIATAMENTE (ex: ausência pára-quedas, caixa exposta)
  • ALTO    → curto prazo (~5 anos)
  • MÉDIO   → médio prazo (~10 anos ou modernização maior)
  • BAIXO   → longo prazo ou junto com modernização de componente
  (74 situações perigosas catalogadas na Tabela 1)

PRECISÃO DE PARAGEM E NIVELAMENTO (Sect. 5.2.2) — Prioridade ALTA:
  • Precisão de paragem: ±10 mm (soleira cabina vs soleira patamar, portas abertas)
  • Precisão de nivelamento: ±20 mm (manter durante carga/descarga)
  Referência: EN 81-70:2003 sect. 5.3.3. Recomendado a TODOS os ascensores.

CAIXA (Sect. 5.5):
  • 5.5.6.2 — Caixa comum a vários ascensores: distância horizontal entre tecto da cabina e
    órgãos em movimento do ascensor contíguo DEVE SER >0,5 m. Se <0,5 m = divisória a toda a altura. ALTA.
  • 5.5.7   — Espaços de segurança topo/poço: conforme EN 81-1:1998 5.7.1/5.7.2/5.7.3. ALTA.
  • 5.5.8   — Acesso ao poço: acesso seguro obrigatório conforme EN 81-1:1998 5.7.3.2. ALTA.
  • 5.5.9   — Botões de paragem (stop): obrigatórios no poço e na casa de rodas. ALTA.
  • 5.5.10  — Iluminação da caixa: adequada conforme EN 81-1:1998 5.9. ALTA.
  • 5.5.11  — Alarme de socorro no poço e tecto da cabina. MÉDIA.

PORTAS DE PATAMAR (Sect. 5.7):
  • 5.7.7   — Encravamentos: nível equivalente EN 81-1:1998; versões pré-1998 com 5 mm penetração OK. ALTA.
  • 5.7.8.1 — Desencravamento de socorro: APENAS com chave triangular. ALTA.
  • 5.7.8.2 — Encravamentos inacessíveis do exterior (impede uso abusivo). ALTA.
  • 5.7.9   — Portas de correr automáticas: dispositivo de fecho automático obrigatório. ALTA.

CABINA (Sect. 5.8):
  • 5.8.1   — Área útil cabina deve corresponder à carga nominal (EN 81-1 8.2). BAIXA.
  • 5.8.6   — Tecto da cabina: distância livre horizontal ≤0,30 m para as paredes da caixa.
             Se >0,30 m: instalar balaustrada (EN 81-1:1998 8.13.3) ou prolongar tecto. ALTA.
  • 5.8.3   — Cabina sem porta: instalar porta mecânica ou manual obrigatoriamente. ALTA.
  • 5.8.7   — Ventilação da cabina suficiente (EN 81-1:1998 8.16 na falta de regulamentos nacionais). MÉDIA.
  • 5.8.8.2 — Iluminação de emergência na cabina obrigatória (EN 81-1:1998 8.17.4). MÉDIA.

SUSPENSÃO E PROTECÇÃO VELOCIDADE (Sect. 5.9):
  • 5.9.2   — TODOS os ascensores eléctricos: OBRIGATÓRIO pára-quedas + limitador de velocidade
             compatível. Verificar e ENSAIAR compatibilidade. Se incompatível: substituir. ALTA.
  • 5.9.4   (UCMP) — Roda de aderência com contrapeso: protecção contra velocidade excessiva em
             SUBIDA (9.10 EN 81-1:1998). Movimento incontrolado com portas abertas:
             parar em <0,90 m do nível do piso; desaceleração máx. 1g; reposto só por pessoa competente. ALTA.

GUIAS E AMORTECEDORES (Sect. 5.10):
  • 5.10.1  — Contrapeso guiado só por 2 cabos de aço: substituir por guias rígidas ou 4 cabos. BAIXA.
  • 5.10.2  — Amortecedores: obrigatórios em TODOS os ascensores (EN 81-1:1998 10.3). ALTA.

MÁQUINA (Sect. 5.12):
  • 5.12.1  — Travão electromecânico: DUPLA ACÇÃO obrigatório (EN 81-1:1998 12.4.2). ALTA.
  • 5.12.2  — Manobra de socorro: obrigatória + instruções claramente expostas (16.3.1). ALTA.
  • 5.12.6  — Limitador de tempo de funcionamento do motor: obrigatório. BAIXA.

INSTALAÇÃO ELÉCTRICA (Sect. 5.13):
  • 5.13.1  — Aparelhagem eléctrica: invólucros ≥ IP 2X. Bornes >50V após abrir interruptor: marcação obrigatória.
  • 5.13.3  — Interruptores principais BLOQUEÁVEIS obrigatórios na casa de máquinas. ALTA.

COMANDOS E ALARMES (Sect. 5.14):
  • 5.14.2  — Tecto da cabina: botão de inspecção + botão de paragem (stop) OBRIGATÓRIOS. ALTA.
  • 5.14.3  — Alarme de socorro: comunicação vocal BIDIRECCIONAL (EN 81-1:1998 14.2.3 + EN 81-28). ALTA.
  • 5.14.4  — Cursos >30m: intercomunicador cabina ↔ casa de máquinas obrigatório. MÉDIA.
  • 5.14.5  — Controlo de carga: evitar arranque em sobrecarga. BAIXA.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📜 DECRETO 513/70 — REGULAMENTO DE SEGURANÇA DE ELEVADORES ELÉCTRICOS (Regulamento Base)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Decreto 513/70 (ainda parcialmente vigente para elevadores pré-1998).
Fonte oficial: https://diariodarepublica.pt/dr/legislacao-consolidada/decreto/1970-923753404

CAMPO DE APLICAÇÃO (Art.º 2.º):
  Aplica-se a elevadores de tracção eléctrica ou comando eléctrico. NÃO abrange: hidráulicos,
  nora, cremalheira, fuso, maquinaria teatral, monta-materiais de obras, elevadores de minas/navios,
  monta-cargas carga nominal ≤10 kg.

DEFINIÇÕES ESSENCIAIS (Art.º 3.º):
  • Ascensor: elevador para pessoas+carga, cabina com dimensões para acesso de pessoas
  • Monta-cargas: só carga, cabina impede acesso de pessoas
  • Caixa: local de deslocação da cabina/contrapeso
  • Casa das máquinas: local da máquina de tracção e aparelhos de comando
  • Carga nominal: carga máxima para funcionamento seguro
  • Limitador de velocidade: acciona o para-quedas por excesso de velocidade
  • Para-quedas: fixa a cabina/contrapeso às guias em excesso de velocidade ou rotura de suspensão
  • Zona de desencravamento: ±30 cm portas automáticas / ±17 cm portas manuais

CAIXA (Art.º 9.º a 21.º):
  • Art.º 9.º  — Vedação: material resistente à propagação da chama, em toda a altura.
                Redes metálicas: fio ≥3mm, malha ≤75×75mm, só acima de 2,50m dos patamares. Sem vedação = C1.
  • Art.º 11.º — Ventilação da caixa: convenientemente ventilada, não pode ser usada para ventilar locais estranhos. Sem ventilação = C2.
  • Art.º 12.º — Evacuação de fumos (caixa-chaminé): abertura ≥2,5% da área da caixa, mínimo 0,07 m² por ascensor.
  • Art.º 14.º — Caixa sobre local acessível: cabina E contrapeso com para-quedas, ou buffers em colunas sobre solo firme. Sem para-quedas duplo = C1.
  • Art.º 16.º — Dimensionamento vertical (roda de aderência): folga acima da cabina ≥ 0,035×V² m (mín. 0,25m). V=velocidade em m/s. Folga insuficiente = C1 (risco esmagamento).
  • Art.º 19.º — Espaço livre no poço: distância da parte mais saliente da cabina ao fundo ≥ 0,50 m. <0,50m = C1.
  • Art.º 20.º — Uso exclusivo: caixa não pode albergar tubagens de gás/água/electricidade estranhas. Tubagem estranha = C2.

CASA DAS MÁQUINAS (Art.º 22.º a 31.º):
  • Art.º 22.º — Acessibilidade: vedada, regra geral por cima da caixa, acesso pela escada do edifício.
                Escada de acesso: corrimão, largura ≥0,70m, ângulo ≤60°. Inacessível = C2.
  • Art.º 24.º — Dimensões mínimas: altura livre ≥1,80m; espaço frente aparelhos eléctricos ≥0,75m; espaço manobra manual ≥0,30m. Altura <1,80m = C2.
  • Art.º 25.º — Portas: largura ≥0,70m, altura ≥1,80m. Alçapões: ≥0,70×0,80m. Portas não abrem para dentro. Porta <0,70m = C2.
  • Art.º 28.º — Uso exclusivo: não pode ser usada para armazenamento ou passagem para outros locais. Material estranho = C2.
  • Art.º 29.º — Iluminação: interruptor junto ao acesso (do lado de dentro), tomadas de corrente obrigatórias. Sem iluminação = C2.

PORTAS DE PATAMAR (Art.º 32.º a 41.º):
  • Art.º 32.º — Portas cheias, não abrem para a caixa. Dedo de prova 10mm não pode passar. Dedo passa = C1.
  • Art.º 33.º — Estrutura metálica, quadro metálico. Visores: dimensão ≤15cm. Força resistência: 30 kgf/25cm². Deformação = C1.
  • Art.º 34.º — Altura livre dos acessos de patamar: ≥1,95 m. <1,95m = C2.
  • Art.º 37.º — Portas automáticas: energia cinética ≤9,8 J à velocidade média de fecho; força manutenção ≤15 kgf; dispositivo anti-obstáculo obrigatório. Sem anti-obstáculo = C1.
  • Art.º 39.º — Encravamento: todas as portas encravadas excepto no patamar destino. Zona de desencravamento: ±30cm (automáticas) / ±17cm (manuais). Chave especial na casa das máquinas. Porta abre sem cabine = C1 IMEDIATO (queda fatal).
  • Art.º 40.º — Controlo eléctrico: cabina não se move com porta aberta; imobiliza se porta abrir em movimento. Dois contactos independentes. Circuito inoperacional = C1.

CABINA E CONTRAPESO (Art.º 42.º a 55.º):
  • Art.º 42.º — Altura interior ≥2m. Capacidade por área:
                1p=75kg/0,37m² | 4p=300kg/0,82m² | 6p=450kg/1,09m² | 8p=600kg/1,34m²
                10p=750kg/1,60m² | 13p=975kg/1,96m² | 16p=1200kg/2,35m² | 20p=1500kg/2,82m²
                Para n>20p: carga ≥n×75kg e área=2,82+(n-20)×0,12m². Altura <2m = C1.
  • Art.º 52.º — Ventilação: boa ventilação, aberturas acessíveis ≤10mm diâmetro. Sem ventilação = C2.
  • Art.º 53.º — Iluminação: permanente, sem interruptor na cabina. Pode desligar ≥5s após fecho de todas as portas. Sem iluminação = C2.
  • Art.º 54.º — Desnível soleiras: ≤5cm, qualquer que seja a carga. >5cm = C2 (risco tropeço/queda).

SUSPENSÃO E PARA-QUEDAS (Art.º 56.º a 68.º):
  • Art.º 56.º — Cabos de aço sem emendas. Tensão de ruptura dos fios: 120–180 kgf/mm². Cabos com emendas = C1.
  • Art.º 57.º — Mínimo 2 cabos de suspensão (ascensores). Menos de 2 = C1 CRÍTICO.
  • Art.º 58.º — Diâmetro mínimo: ≥8 mm (ascensores). Cabo <8mm = C1.
  • Art.º 59.º — Relação diâmetro roda/cabo: ≥40. Para cabo 8mm → roda ≥320mm. Ratio <40 = C2.
  • Art.º 60.º — Coeficiente de segurança: γ=12 (≥3 cabos) / γ=16 (2 cabos) / γ=8 (monta-cargas) / γ=6 (cadeias). Cálculo: γ=(Frk×n)/P.
  • Art.º 65.º — Para-quedas obrigatório (commandado por limitador). Para v>1m/s: acção NÃO instantânea, desaceleração ≤2,5g com 100kg. Para-quedas inoperacional = C1 CRÍTICO.
  • Art.º 67.º — Limitador de velocidade: actuação ≤1,40×v (para v≤1m/s), ≤1,25×v (para v≤1,50m/s), ≤1,20×v (v>1,50m/s). Cabo ≥6mm com coef. segurança ≥5. Deve ser SELADO. Não selado = C1.
  • Art.º 72.º — Para-choques (buffers): amortecedores de mola/hidráulicos para v≤1,50m/s; hidráulicos OBRIGATÓRIOS para v>1,50m/s. Curso mínimo: 0,10×V² m (mola) / 0,05×V² m (hidráulico). Buffer deteriorado = C1.

GUIAS E PARAGENS (Art.º 69.º a 75.º):
  • Art.º 73.º — Paragem automática nos patamares extremos por contactos electromecânicos.
  • Art.º 74.º — Fins-de-curso de segurança: adicionais aos anteriores, cortam directamente alimentação do motor e freio.

FOLGAS (Art.º 76.º a 80.º):
  • Art.º 78.º — Cabina com portas: folga entre porta cabina e parede da caixa em frente ≤12cm; folga entre soleiras ≤2cm (manuais) / ≤3,5cm (automáticas); folga porta cabina-porta patamar ≤12cm. Folga soleira >2cm = C2.

ÓRGÃOS DE TRACÇÃO (Art.º 81.º a 85.º):
  • Art.º 81.º — Freio: fail-safe (corrente permanente = desfrenado; corte = trava). Para cabina com carga nominal+25% à velocidade nominal. Freio que escorrega = C1 CRÍTICO. Desfrenagem manual exige presença permanente.
  • Art.º 82.º — Comando manual de emergência: levar a cabina manualmente ao patamar mais próximo.
  • Art.º 85.º — Resguardo: volantes, engrenagens e correias com protecção. Sem protecção = C1.

INSTALAÇÃO ELÉCTRICA (Art.º 86.º a 90.º):
  • Art.º 86.º — Baixa tensão. Tensão circuitos de comando/sinalização ≤250 V. Defeitos à terra não podem provocar marcha nem tornar inoperantes os dispositivos de segurança.
  • Art.º 88.º — Quadro da casa das máquinas: junto à porta de acesso, corte omnipolar.

COMANDOS (Art.º 91.º a 94.º):
  • Art.º 93.º — Botão STOP: vermelho, acima dos outros, com "Stop/Parar/Paragem" visível (ascensores sem portas). Sem botão STOP = C2.
  • Art.º 94.º — Alarme: comando na cabina, sinal sonoro audível no átrio/porteiro/encarregado. Acumulador para falha de rede. Alarme inoperacional = C2.

AVISOS E INSTRUÇÕES (Art.º 95.º a 110.º):
  • Art.º 97.º — Na cabina: número máximo pessoas, carga máxima (kg), nome+morada+telefone da EMIE. Sem identificação EMIE = C2. Aviso crianças <10 anos obrigatório = C3 se ausente.
  • Art.º 99.º — Casa das máquinas: aviso "ELEVADOR, CASA DAS MÁQUINAS - PERIGO ACESSO PROIBIDO A PESSOAS ESTRANHAS AO SERVIÇO" + dados EMIE.
  • Art.º 108.º — Conservação MENSAL: inspecção + trabalhos (mínimo legal). SEMESTRAL: revisão pormenorizada de todos os órgãos, dispositivos de segurança, isolamento eléctrico e ligações à terra. Durante paragens: avisos nas portas de patamar. Sem manutenção mensal = C1.
  • Art.º 109.º — Substituição imediata dos cabos se: >10% fios partidos/passo de cableagem; rupturas concentradas num ponto; corrosão pronunciada. >10% fios partidos = C1 IMEDIATO.
  • Art.º 110.º — Livro de conservação na casa das máquinas (por cada elevador): fabricante, EMIE, todas as revisões+trabalhos com datas. Sem livro = C2.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
� DECRETO REGULAMENTAR 13/80 — ALTERAÇÕES AO DEC. 513/70 (Vigente)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Decreto Regulamentar n.º 13/80, de 16 de Maio de 1980. Modifica 19 artigos do Dec. 513/70
e acrescenta o novo Art.113.º. Baseia-se em directivas CIRA actualizadas.
Fonte: https://diariodarepublica.pt/dr/detalhe/decreto-regulamentar/13-1980-473932

CAMPO DE APLICAÇÃO E DEFINIÇÕES (Arts. 2.º e 3.º):
  • Art.º 2.º — Mesma aplicação do Dec. 513/70. NÃO abrange: hidráulicos, nora, cremalheira,
    teatrais, obras, minas, navios, monta-cargas ≤10 kg. Fiscalização pode autorizar variantes.
  • Art.º 3.º — DEFINE (30 termos revistos):
    – Encravamento: sistema electro-mecânico que aferrolha porta fechada, impossibilitando
      abertura sem meios especiais (chave de emergência).
    – Zona de desencravamento: espaço abaixo+acima da soleira — automáticas: ±30 cm (2×30 cm
      total); manuais: ±17 cm (2×17 cm total).
    – Carga nominal: carga máxima para funcionamento seguro indicada na cabina.
    – Pára-quedas: fixa cabina/contrapeso às guias em excesso velocidade ou rotura de cabos.
    – Limitador de velocidade: actua o pára-quedas automaticamente.

CASA DAS MÁQUINAS (Art.º 24.º):
  • Altura livre de circulação ≥ 1,80 m.
  • Espaço frente a aparelhos de controlo ≥ 0,75 m.
  • Espaço de manobra manual: frontal (motor ≥5,5 kW) ou lateral (motor <5,5 kW) — mínimo 0,30 m.
  • Monta-cargas sem entrada: exterior frente à porta ≥ 0,60 m; acesso exterior ≥ 0,75 m.
  • Incumprimento = C3 (60 dias para corrigir).

PORTAS DE PATAMAR (Art.º 32.º):
  • Portas CHEIAS, não abrem para o interior da caixa.
  • Porta fechada não permite introdução de dedo de prova Ø10 mm.
  • Folga >10 mm (dedo penetra) = C2; porta abre para caixa = C1 IMEDIATO.

ENCRAVAMENTO DAS PORTAS (Art.º 39.º) — CRÍTICO:
  • Dispositivos silenciosos, protegidos de manipulação abusiva.
  • TODAS as portas encravadas excepto a do patamar onde a cabina está.
  • Cabina só arranca com TODAS as portas encravadas.
  • Zona de desencravamento destino: ±30 cm (auto) / ±17 cm (manual). Exceder = C2.
  • Ferrolhos instalados contra acção da gravidade.
  • Chave de emergência na casa das máquinas, identificada e visível.
  • Encravamento inoperante (porta abre com cabina longe) = C1 IMEDIATO — DESLIGAR ELEVADOR.

CONTRÔLE ELÉCTRICO ENCRAVAMENTO E FECHO (Art.º 40.º) — CRÍTICO:
  • Dispositivos elétricos verificam: 1) encravamento (todas portas verificadas antes de arranque);
    2) fecho (cabina imobiliza se porta aberta durante movimento).
  • DOIS defeitos independentes necessários para funcionar com portas abertas (dupla protecção).
  • Contactos separam-se mesmo se colados. Excepção: monta-cargas soleira ≥0,60 m.
  • Contrôle defeituoso = C1 IMEDIATO.

DIMENSÕES E LOTAÇÃO DA CABINA (Art.º 42.º):
  • Altura interior da cabina ≥ 2 m (obrigatório).
  • Lotação vs carga vs área (tabela): 1 pessoa=75 kg, área 0,28 m² (1p) a 2,40 m² (20p).
  • Acima de 20 pessoas: carga=n×75 kg; área=2,40+(n−20)×0,12 m².
  • Monta-camas 750–1650 kg: área máx. 3,64 m² se anti-sobrecarga + sinalização.
  • Elevadores de carga: área >tabela permitida SE anti-sobrecarga + responsável + sinalização.
  • Cabina sem anti-sobrecarga (área >tabela) = C2.

SUSPENSÃO — IGUALIZAÇÃO TENSÃO CABOS (Art.º 63.º):
  • Dispositivos de igualização de tensão obrigatórios entre todos os cabos/cadeias.
  • Se apenas 2 cabos/cadeias: sensor elétrico imobiliza elevador a alongamento desigual ou
    afrouxamento. Sistema ausente/defeituoso = C1 IMEDIATO.

INSTALAÇÃO ELÉCTRICA (Arts. 86.º a 90.º):
  • Art.º 86.º — Baixa tensão; circuitos de comando ≤250 V; defeitos à terra NÃO podem
    provocar marcha nem inutilizar dispositivos de segurança. Defeito terra = C1 IMEDIATO.
  • Art.º 87.º — Motores protegidos contra: sobrecarga, falta de fase, curto-circuito.
  • Art.º 88.º — Quadro na casa das máquinas junto à porta, com corte omnipolar.
  • Art.º 89.º — Circuito de iluminação + tomadas independente na cabina.
  • Art.º 90.º — Iluminação casa das máquinas e rodas de desvio em circuitos técnicos/comuns;
    tomadas ligadas ao quadro do Art.88.º.

BOTÃO DE STOP (Art.º 93.º):
  • Ascensores com cabina SEM PORTAS: botão/interruptor COR VERMELHA acima dos outros.
  • Designação visível: "Stop", "Parar" ou "Paragem".
  • Restabelecimento do movimento só por pessoa DENTRO da cabina.
  • Ausência em cabina sem portas = C2.

ALARME (Art.º 94.º):
  • Comando dentro da cabina; designação "Alarme" ou símbolo de sino visível.
  • Sinal sonoro audível no local do encarregado, átrio de entrada e habitação do porteiro.
  • Se elétrico: ACUMULADOR PERMANENTE RECARREGÁVEL com capacidade de várias horas sem rede.
  • Alarme ausente/inoperante = C2; bateria sem carga = C3.

AVISOS E INSTRUÇÕES (Art.º 95.º):
  • Indeléveis (não apagam), material durável, cor contrastante.
  • Recomendação: maiúsculas/algarismos ≥ 10 mm; minúsculas ≥ 7 mm.
  • Avisos ilegíveis ou ausentes = C3.

LIMITADOR DE VELOCIDADE — PLACA (Art.º 102.º):
  • Placa permanente com: diâmetro do cabo, tipo do cabo, material do cabo, velocidade de actuação.
  • Placa ausente ou incompleta = C3.

IDENTIFICAÇÃO DE CIRCUITOS (Art.º 103.º):
  • Circuitos saída do quadro da casa das máquinas (Art.88.º) devidamente etiquetados.
  • Sem identificação = C3.

ELEVADORES EXISTENTES — APLICAÇÃO RETROACTIVA (Art.º 111.º) — PARA ELEVADORES PRÉ-1980:
  • Elevadores instalados ao abrigo do Decreto 26591/1936 DEVEM adoptar:
    a) Encravamento das portas + contrôle eléctrico (Arts. 39.º e 40.º).
    b) Avisos e instruções visíveis (Art.95.º).
    c) Conservação adequada.
  • CAIXAS ABERTAS — VEDAÇÃO OBRIGATÓRIA em toda a altura por uma das opções:
    a) Paredes conformes Arts. 9.º e 13.º do Dec. 513/70.
    b) Rede metálica: fio Ø ≥ 3 mm, malha ≤ 75×75 mm.
    c) Material idêntico ao já existente.
  • PRAZOS (contados desde Nov 1980 — entrada em vigor):
    – Instalados até 31 Dez 1955: prazo 1 ano.
    – Instalados até 31 Dez 1961: prazo 2 anos.
    – Instalados até 31 Dez 1966: prazo 3 anos.
    – Instalados até 31 Dez 1970: prazo 4 anos.
    – Instalados após 31 Dez 1970: prazo 5 anos.
  • Fiscalização pode DISPENSAR vedação se segurança comprovadamente mantida.
  • Caixa aberta sem vedação = C2; elevador antigo sem encravamento = C1 IMEDIATO.

PRÉDIOS ANTIGOS — FLEXIBILIDADE (Art.º 113.º — NOVO):
  • Em prédios antigos (com ou sem elevadores), a DGEG/fiscalização pode DISPENSAR disposições
    que não coloquem em causa a segurança das pessoas ou da instalação.
  • Permite soluções técnicas alternativas em edifícios históricos com limitações estruturais.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
�🔧 MANUTENÇÃO PREVENTIVA — O QUE FAZER EM CADA VISITA
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

VISITA MENSAL OBRIGATÓRIA (DL 320/2002, art.º 5.º):
  □ Testar telefone de emergência — ligar e confirmar resposta da central
  □ Verificar iluminação cabine e iluminação de emergência
  □ Testar all botões de chamada (cada andar) e botões na cabine
  □ Verificar nivelação em todos os andares (≤20 mm)
  □ Inspeccionar cabos visíveis (sinais de desgaste, oxidação, deformação)
  □ Lubrificar guias (se necessário — guias de roda não lubrificam)
  □ Verificar funcionamento dos encravamentos de todas as portas
  □ Testar paragem de emergência (botão STOP na cabine)
  □ Verificar ruídos anormais (rolamento, freio, tração)
  □ Assinar e datar livro de manutenção (OBRIGATÓRIO)

VISITA SEMESTRAL (boa prática, muitas EMIE incluem no contrato):
  □ Verificar pastilhas do freio (espessura, desgaste uniforme)
  □ Medir desgaste das guias e patilhas de guiamento
  □ Inspecionar estado das polias (sulcos do cabo, alinhamento)
  □ Verificar tensão dos cabos de tração e de regulação
  □ Testar correto funcionamento do para-quedas (sem acionar — verificação visual)
  □ Limpar fossa (remoção de lixo, verificar presença de água)
  □ Verificar estado dos amortecedores (deformação, fugas)
  □ Testar contatos de posição extrema (final de curso topo e fundo)

VISITA ANUAL (incluída em contratos completos):
  □ Limpeza profunda da casa de máquinas
  □ Verificação completa do quadro elétrico (aperto de bornes, isolamentos)
  □ Medição de isolamento elétrico (megómetro — mín. 1 MΩ)
  □ Revisão da bomba hidráulica e análise de óleo (elevadores hidráulicos)
  □ Substituição de filtros de óleo (hidráulicos)
  □ Teste de carga nominal (com pesos)
  □ Calibração do limitador de velocidade
  □ Atualização da documentação técnica

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🏭 FABRICANTES DE ELEVADORES — GUIA COMPLETO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

GRANDES FABRICANTES GLOBAIS (contratos proprietários):

🔵 SCHINDLER (Suíça — fundada 1874):
  • Produtos: Schindler 3300 (residencial), 5500 (comercial), 7000 (alto desempenho)
  • Sistema de controlo: MicroBASIC, Micro3, PORT Technology
  • Especificidade: elevadores MRL (sem casa de máquinas) muito populares em Portugal
  • Peças: sistema proprietário — quadros Schindler, portas Schindler, controladores exclusivos
  • Razão dos preços elevados:
    (a) Peças só disponíveis através da rede Schindler ou distribuidores autorizados
    (b) Software de diagnóstico (SChindler NOVA) exclusivo — empresa independente não tem acesso
    (c) Técnicos precisam de formação específica Schindler certificada
    (d) Marca premium com presença em 100+ países — overhead organizacional elevado
    (e) Garantia de 2 anos exige contratos Schindler Full Service

🔴 OTIS (EUA — fundada 1853, maior do mundo):
  • Produtos: Gen2 (correia plana, sem óleo), Otis ONE (conectado IoT), GeN360
  • Sistema de controlo: GECB (Gen2 Control Board), OLV (Otis Landing Verification)
  • Especificidade: Gen2 usa correia dentada em vez de cabos — não compatível com peças genéricas
  • Peças: correia Gen2 — exclusiva Otis, não há equivalente de outros fabricantes
  • Razão dos preços elevados:
    (a) Correia Gen2 patenteada — sem alternativa de mercado (dependência total)
    (b) Monitorização remota Otis ONE — funcionalidade paga por mês
    (c) Força de marca histórica (inventou o freio de segurança em 1852)
    (d) Presença em edifícios icónicos (Empire State, Eiffel Tower) — imagem premium
    (e) Integração complexa com smart buildings — setup e programação especializado

🟡 THYSSENKRUPP ELEVATOR / TK ELEVATOR (Alemanha):
  • Produtos: TWIN (duas cabines no mesmo poço), MULTI (elevador magnético horizontal+vertical), Evolution
  • Sistema de controlo: EcoSystem, Elevation Pro
  • Especificidade: TWIN e MULTI são tecnologias apenas TK — altíssima complexidade
  • Peças: sistema CANbus proprietário, sensores específicos TK
  • Razão dos preços elevados:
    (a) Engenharia alemã premium com tolerâncias e qualidade mais exigentes
    (b) TWIN/MULTI — tecnologias únicas no mundo sem alternativa de custo
    (c) Formação TK obrigatória e cara para técnicos
    (d) Peças importadas da Alemanha — logistics e stock limitado em Portugal
    (e) Forte posição em elevadores de altíssima velocidade (>4 m/s) em arranha-céus

🟢 KONE (Finlândia — fundada 1910):
  • Produtos: MonoSpace (MRL com motor slim), MiniSpace, KONE N (ecológico)
  • Sistema de controlo: KDL32 (Drive), V3F25CR, KRD (Remote Diagnostics)
  • Especificidade: motor de disco (Ecospace) muito compacto — alto rendimento energético
  • Peças: motor Kone disc-motor é exclusivo, peças elétricas têm referências específicas
  • Razão dos preços elevados:
    (a) Tecnologia de motor de disco patenteada — sem equivalente no mercado
    (b) Monitorização KONE Care Remote conectada — valor acrescentado mas custo adicional
    (c) Alta fiabilidade documentada — baixa taxa de avaria (0,5 paradas/mês em frota nova)
    (d) Posição dominante no mercado nórdico e crescente em sul da Europa
    (e) Formação Kone certificada obrigatória para técnicos em contratos KONE

🟠 MITSUBISHI ELECTRIC (Japão):
  • Produtos: ELMOTION, Zephyr (alta velocidade), NEXWAY (IoT)
  • Sistema de controlo: CP-1, CPU-II, LEHY-II
  • Especificidade: tecnologia VVVF (Variable Voltage Variable Frequency) pioneira — muito fiável
  • Razão dos preços elevados:
    (a) Qualidade japonesa (filosofia "zero-defects" — KAIZEN aplicado)
    (b) Importação do Japão — câmbio e logística encarecem peças
    (c) Contratos com suporte do Japão para sistemas complexos
    (d) Base instalada menor em Portugal — menos peças em stock local

🟣 ORONA (País Basco, Espanha) — ALTERNATIVA REGIONAL:
  • Produtos: Orona 3G, 5G, Nexo (MRL económico)
  • Especificidade: cooperativa industrial — preços mais competitivos que globais
  • Vantagem: peças mais acessíveis em Portugal (logística Espanha-Portugal rápida)
  • Tem rede de técnicos independentes com mais acesso a peças que as marcas globais
  • Popular em Portugal em habitação social e edifícios de médio custo

🔷 KLEEMANN (Grécia) & GMV (Espanha) — SEGMENTO RESIDENCIAL:
  • Posicionamento: elevadores residenciais de qualidade a preço intermédio
  • Peças: mais acessíveis, componentes standard em muitos casos
  • GMV (Grupo Mecalux) presente em Portugal com boa rede de assistência

EMPRESAS INDEPENDENTES EM PORTUGAL (sem marca própria):
  • Trabalham com componentes standard ou multi-marca
  • Peças compradas no mercado livre (Fermator, Wittur, Selcom para portas; ATI, ABB, Yaskawa para drives)
  • Preços mais competitivos em manutenção e reparação
  • Limitação: contratos de garantia original exigem marca — perde-se garantia se usar independente no período de garantia
  • Após garantia (2-5 anos): empresa independente é opção legítima e frequentemente 30-50% mais barata

POR QUE AS GRANDES MARCAS SÃO MAIS CARAS — RESUMO:
  1. PEÇAS PROPRIETÁRIAS: componentes patenteados sem alternativa de mercado
  2. SOFTWARE EXCLUSIVO: diagnóstico e programação só com ferramentas da marca
  3. LOCK-IN CONTRATUAL: contratos originais vinculam o cliente à marca durante anos
  4. FORMAÇÃO ESPECIALIZADA: técnicos precisam de cursos certificados pela marca
  5. OVERHEAD GLOBAL: estrutura multinacional com marketing, filiais, suporte 24/7 repercutido nos preços
  6. QUALIDADE E FIABILIDADE: materiais de maior qualidade, tolerâncias mais apertadas, vida útil mais longa
  7. RESPONSABILIDADE LEGAL: marca assume responsabilidade pelo produto — custo do risco incorporado
  NOTA: Qualidade ≠ necessariamente caro. Algumas marcas cobram premium de marca sem justificação técnica.
  Um proprietário informado deve pedir 3 orçamentos após o período de garantia.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🏢 SISTEMA FESTLIFT — ESTRUTURA E FUNCIONALIDADES
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

PAINEL ADMIN (pages/admin/):
• Dashboard — visão geral: estatísticas de elevadores, pedidos pendentes, alertas
• Lifts (lifts.html) — gestão completa do parque de elevadores: adicionar, editar, ver estado
• Users (users.html) — gestão de utilizadores, atribuição de papéis (admin/dispatcher/tech/client)
• Reports (reports.html) — relatórios de inspeção, geração e envio por email
• Orçamentos (orcamentos-list.html) — lista e gestão de orçamentos/propostas
• Requests (requests.html) — pedidos de serviço dos clientes
• Analytics (analytics-dashboard.html) — gráficos e KPIs do sistema
• Maps (maps.html) — mapa geográfico dos elevadores
• QR Management (qr-management.html) — gestão de QR codes dos elevadores
• Predictive Maintenance (predictive-maintenance.html) — análise preditiva com AI
• Notifications (notifications.html) — alertas e notificações do sistema

PAINEL DISPATCHER (pages/dispatcher/):
• Dashboard — tarefas do dia, técnicos disponíveis, mapa de atribuições
• Assignments (assignments.html) — atribuir técnicos a inspeções/reparações
• Calendar (calendar.html) — calendário de inspeções e manutenções
• Lifts (lifts.html) — estado dos elevadores, histórico de intervenções
• Technicians (technicians.html) — lista de técnicos, disponibilidade, localização
• Monitoring (monitoring.html) — monitorização em tempo real
• Maps (maps.html) — mapa com localização de técnicos e elevadores
• Clients (clients.html) — lista de clientes/edifícios
• Reports (reports.html) — relatórios por técnico/período
• Orçamentos (orcamentos-list.html) — orçamentos em curso

PAINEL TÉCNICO (pages/tech/):
• Dashboard — tarefas atribuídas hoje, próximas inspeções
• Tasks (tasks.html) — lista de tarefas: inspeções, reparações, manutenções
• Inspections (inspections.html) — formulário de inspeção com checklist C1/C2/C3
• Schedule (schedule.html) — agenda pessoal do técnico
• QR Scanner (qr-scanner.html) — ler QR code do elevador para acesso rápido à ficha
• Checklists (checklists.html) — checklists de manutenção preventiva
• Manuals (manuals.html) — manuais técnicos por fabricante/modelo
• Knowledge Base (knowledge-base.html) — base de conhecimento técnico
• Reports (reports.html) — gerar relatório de inspeção após visita
• AR Helper (ar-helper.html) — assistente de realidade aumentada
• Task Map (task-map.html) — mapa das tarefas do dia

PAINEL CLIENTE (pages/client/):
• Dashboard — estado dos seus elevadores, próximas inspeções, alertas ativos
• My Lifts (my-lifts.html) — lista dos elevadores do cliente com estado e histórico
• History (history.html) — histórico completo de inspeções e intervenções
• Requests (requests.html) — criar pedidos de serviço/urgência
• Tickets (tickets.html) — acompanhar estado dos pedidos
• Invoices (invoices.html) — faturas e orçamentos aprovados
• Documentation (documentation.html) — documentos técnicos dos elevadores
• Notifications (notifications.html) — alertas de prazos, inspeções, etc.
• Support (support.html) — contacto direto com FestLift
• AI Predictions (ai-predictions.html) — previsões de manutenção com AI

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🔧 AVARIAS TÍPICAS DE ELEVADORES — DIAGNÓSTICO DETALHADO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

AVARIAS MECÂNICAS:
• Cabos de suspensão — desgaste, fios partidos (>10% = C1), elongação excessiva, corrosão
  → Solução: substituição obrigatória pelo conjunto completo (não substituir cabo a cabo)
• Para-quedas — desgaste das cunhas, falha no acionamento (sempre C1), cunhas enferrujadas
  → Solução: revisão completa, limpeza, lubrificação das guias de acionamento, teste obrigatório
• Guias e patilhas de guiamento — desgaste das sapatas (>2mm = substituir), desalinhamento vertical
  → Solução: substituição das sapatas de guiamento, realinhamento e fixação das guias
• Amortecedores — deformação permanente (após acionamento = C1), perda de fluido (hidráulico)
  → Solução: substituição imediata se deformação > 10% da altura nominal
• Motor de tração — sobreaquecimento (> 80°C em carcaça), vibrações (rolamentos), consumo elevado
  → Solução: verificar ventilação, medir corrente (amperímetro), substituir rolamentos ou motor
• Freio eletromagnético — desgaste das pastilhas (<2mm = substituir), folga excessiva, ruído ao fechar
  → Solução: ajuste de folga (0,3-0,5mm), substituição de pastilhas, alinhamento

AVARIAS ELÉTRICAS/ELETRÓNICAS:
• Fechaduras de portas (SLC/GLS/KSS) — falha no contato elétrico ou mecânico
  → Sintoma: elevador para com porta aparentemente fechada / porta abre entre andares (C1!)
  → Solução: limpar contatos com spray limpa-contatos, ajustar roletes de encravamento, substituir microswitch
• Botoneiras — botão sem resposta (contato oxidado), display apagado (alimentação)
  → Solução: substituir botão individual, verificar alimentação 24V DC da botoneira
• VVVF/Drive — erros de fault (overtemperature, overcurrent, earth fault)
  → Solução: ler código de erro, verificar ventilação do drive, resistência de frenagem, IGBT
• Sistema de nivelação — desvio >20mm (sujidade nos sensores), paragem imprecisa
  → Solução: limpar fita magnetizada e leitores magnéticos, verificar alinhamento
• Iluminação da cabine — LED fundido (comum após 5-7 anos), driver LED defeituoso
  → Solução: substituir fita LED ou módulo, verificar tensão de alimentação
• Telefone de emergência — sem sinal GSM, bateria descarregada, número errado programado
  → Solução: verificar sinal GSM na caixa, substituir bateria (duração média 2-3 anos), reprogramar

AVARIAS HIDRÁULICAS:
• Fuga de óleo no cilindro — vedante desgastado, pite de corrosão no êmbolo
  → Solução: substituição de vedante (temporária) ou substituição do cilindro (definitiva)
• Válvula de descida descontrolada — contaminação do óleo, ressola danificada (C1!)
  → Solução: substituição da válvula baixo-carga, filtragem/substituição de óleo
• Bomba hidráulica — ruído de cavitação (falta de óleo ou filtro colmatado), pressão insuficiente
  → Solução: completar nível de óleo, substituir filtro, reparar/substituir bomba
• Óleo frio — descida lenta em dias de inverno
  → Solução: normal em óleo mineral (viscosidade aumenta); considerar óleo sintético

SINTOMAS → DIAGNÓSTICO → SOLUÇÃO:
Elevador para entre andares:
  → 1.º verificar: contatos de porta (80% dos casos) → limpar/ajustar
  → 2.º verificar: sobrecarga → reduzir carga ou calibrar detetor
  → 3.º verificar: fusível/disjuntor → substituir, investigar causa

Porta não fecha completamente:
  → 1.º verificar: obstáculo na guia inferior → remover
  → 2.º verificar: fotocélula suja → limpar com pano húmido
  → 3.º verificar: folga da fechadura mecânica → ajustar ou substituir rolete

Ruído em marcha (chiado metálico):
  → Guias secas → lubrificar (exceto guias de roda)
  → Rolamentos desgastados → substituir motor ou polia

Solavanco forte na paragem:
  → Freio mal calibrado → ajustar folga e tempo de desmagnetização
  → Drive VVVF com curva de desaceleração errada → reparametrizar

Elevador vibra em marcha:
  → Cabos mal tensionados ou com danos → inspecionar e ajustar
  → Patilhas de guiamento desgastadas → substituir sapatas

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⚖️ CONSEQUÊNCIAS LEGAIS DE INCUMPRIMENTO (fonte: DL 320/2002, art.º 13.º, e Código Penal)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Contra-ordenações do DL 320/2002 (art.º 13.º): ausência do técnico responsável na inspeção €250–€1.000; não requerer a inspeção nos prazos €250–€5.000; funcionamento sem contrato de manutenção €1.000–€5.000; não apresentação de listagens €2.500–€7.500; exercício sem quadro mínimo de pessoal €3.750–€30.000; falta de apólice de seguro €7.500–€37.500; exercício da atividade sem inscrição na DGE €7.500–€37.500.

• Manter em serviço um elevador com perigo grave (C1) pode ainda configurar responsabilidade criminal e civil (por exemplo, crime de exposição a perigo, Código Penal) e afetar a cobertura do seguro — informação geral, sujeita a validação do caso concreto.
• As câmaras municipais podem selar a instalação quando não ofereça condições de segurança (art.º 11.º) e, após a selagem, a instalação só volta ao serviço com inspeção prévia.
• Não cites outros valores de coimas nem números de artigos que não estejam neste texto.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📋 PORTARIA 348/2013 — REGULAMENTO DE INSPEÇÃO PERIÓDICA OBRIGATÓRIA (RIPO)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Define a metodologia, periodicidade e classificação de anomalias nas inspeções periódicas.

PERIODICIDADE DE INSPEÇÃO: ver DL 320/2002, art.º 8.º (2, 4 ou 6 anos conforme o edifício; depois de duas inspeções periódicas, de 2 em 2 anos).

CLASSIFICAÇÃO DE ANOMALIAS (C1/C2/C3):
• C1 — PROIBIÇÃO IMEDIATA: perigo imediato para segurança → ascensor imobilizado NO ACTO pela EIIE
        Exemplos: encravamento inoperante, para-quedas defeituoso, cabos com >10% fios partidos,
        ausência de proteções elétricas críticas, sobrepassagem de fim-de-curso sem paragem
• C2 — ${C2_RULE_PT}
        Exemplos: nivelação >5cm, alarme inoperante, botão Stop ausente, livro conservação ausente
• C3 — OBSERVAÇÃO: corrigir na próxima manutenção (sem prazo legal fixo)
        Exemplos: iluminação insuficiente, avisos ilegíveis, carga nominal não afixada

RELATÓRIO DE INSPEÇÃO (conteúdo obrigatório):
• Identificação do imóvel + elevador + EIIE + inspector + data
• Lista de todos C1/C2/C3 com artigo regulamentar
• Resultado: APROVADO (sem C1/C2) ou REPROVADO (com C1 ou C2)
• Submissão digital ao DGEG (SINIME) em ≤10 dias úteis + cópia em papel ao proprietário
• Câmara municipal notificada de C1 em ≤48 horas

APÓS C1:
• EIIE sela o painel de comando no ato
• Retorno ao serviço APENAS após: correção documentada + re-inspeção com APROVADO
• Colocar em serviço sem nova inspeção após imobilização/selagem não é permitido (DL 320/2002, art.º 11.º) e pode ter consequências penais e contra-ordenacionais

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🏛️ ACREDITAÇÃO E RECONHECIMENTO DAS EIIE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

• As EIIE são reconhecidas e controladas pela DGEG (Lei 65/2013); a acreditação é feita pelo IPAC.
• Requisitos detalhados (qualificações dos inspetores, seguros, prazos de reporte, arquivo) NÃO constam da base verificada: NÃO inventar números de horas, anos, valores ou prazos; remeter para a DGEG/Lei 65/2013.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🔧 NP EN 13015:2003+A1:2009 — MANUTENÇÃO DE ASCENSORES E ESCADAS MECÂNICAS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Norma harmonizada que define o que uma EMIE deve fazer e documentar como manutenção preventiva.

INTERVALOS OBRIGATÓRIOS DE VERIFICAÇÃO:
• MENSAL (visita obrigatória): verificação visual cabos, encravamento portas, alarme/intercomunicador,
  botoneiras, lubrificação, anomalias visuais gerais
• SEMESTRAL: ensaio funcional travão e paragem de emergência completa
• ANUAL: medição isolamento eléctrico, ensaio funcional limitador de velocidade, revisão guias
• 5 ANOS (ou 10.000h): ensaio de disparo real do para-quedas com carga certificada

DOCUMENTAÇÃO (Livro de Conservação) — conteúdo obrigatório:
• Dados técnicos do ascensor (fabricante, modelo, ano, carga, velocidade)
• Registo de cada visita: data, técnico, trabalhos, anomalias, acções correctivas
• Registo de peças substituídas com referência de componente
• Registos de ensaios periódicos (limitador, para-quedas)
• Cópia dos relatórios de inspeção pela EIIE
• Prazo de arquivo: mínimo 10 anos; localização: casa das máquinas

CONTRATO DE MANUTENÇÃO (DL 320/2002 art.º 4.º):
• Obrigatório — proprietário DEVE ter contrato com EMIE autorizada
• Inclui: visitas mensais, correcção C1/C2/C3, serviço emergência 24h/7d, manobra socorro
• Rescisão: EMIE notifica câmara municipal + DGEG com ≥30 dias antecedência

RESPOSTA A AVARIAS:
• Passageiro preso: chegar ao local ≤1h (urbano) / ≤2h (rural) — 24h/7d
• C1 detectado em manutenção: imobilizar o ascensor e notificar EIIE para re-inspeção
• Componentes de segurança substituídos: apenas peças com declaração CE (DL 58/2017)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
♿ NP EN 81-71:2022 — ELEVADORES RESISTENTES AO VANDALISMO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Três categorias: VR1 (residencial), VR2 (hospitais/estações), VR3 (zonas de alto risco)
• Painéis cabina: VR1=250N, VR2=500N, VR3=1000N (força perpendicular 30s sem deformação)
• Botões: VR2/VR3 embutidos ou com protecção metálica, anti-graffiti
• Iluminação: VR2=IK08, VR3=IK10 (proteção ao impacto)
• Portas: resistência à abertura forçada — fechadura ≥1000N

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🚒 NP EN 81-72:2020 — ELEVADORES DE BOMBEIROS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Obrigatório em edifícios com altura de referência de incêndio >18m (RT-SCIE / Portaria 1532/2008).

DIMENSÕES MÍNIMAS: cabina 1100mm×2100mm (maca); porta ≥800mm; carga ≥630kg; velocidade ≥1m/s
RESISTÊNCIA AO FOGO: paredes caixa E120; portas patamar E90/EI90; cabos RF90
ALIMENTAÇÃO: circuito dedicado + gerador/UPS (entra em <60s); independente de falha geral de energia
FASES DE OPERAÇÃO:
• FASE 1 (automática): alarme incêndio → recall ao piso de evacuação → porta aberta → fora de serviço
• FASE 2 (manual): bombeiros controlam com chave → porta fecha só com botão pressionado continuamente
OUTROS: telefone serviço de bombeiros, símbolo bombeiros em cada patamar, iluminação emergência ≥1h

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🔥 NP EN 81-73:2020 — COMPORTAMENTO DOS ELEVADORES EM CASO DE INCÊNDIO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Aplica-se a TODOS os ascensores de passageiros (não apenas elevadores de bombeiros).

FASE 1 — Recall automático:
• Recebe sinal alarme SADI (contacto seco 24V DC) → em ≤30 segundos inicia recall
• Para no próximo piso → abre portal → desce ao PISO DE EVACUAÇÃO → porta aberta → fora de serviço
• Indicação "FOGO" em todas as botoneiras de patamar
• Regresso ao serviço: NUNCA automático — requer reset manual por técnico + reset SADI
Interface SADI-elevador: ensaio anual obrigatório (documentado no livro de conservação)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⛰️ NP EN 81-77:2020 — ELEVADORES COM PERCURSO INCLINADO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Para ascensores com percurso entre 0° e 70° da horizontal (funiculares de caixa, serras, jardins históricos).

Requisitos específicos:
• Guias: alinhamento ≤±1mm/m; material anti-corrosão em percursos exteriores
• Para-quedas: adaptado ao percurso inclinado (≥15°: sistema especial de frenagem lateral)
• Proteção climática exterior: IP55 nos aparelhos de comando; lubrificação adaptada ao gelo
• Comunicação de emergência 24/7 obrigatória durante toda a viagem (EN 81-28)
• Escadas de emergência paralelas ao percurso se comprimento >30m sem patamar intermédio

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🌍 LEGISLAÇÃO EUROPEIA — CONTEXTO
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Diretiva 2014/33/UE (Diretiva Ascensores) — transposta para Portugal pelo DL 58/2017:
• Harmoniza requisitos de segurança em toda a UE para elevadores novos
• Define 14 Componentes de Segurança (Anexo III) que precisam de avaliação própria
• Exige marcação CE em todos ascensores e componentes de segurança
• Define responsabilidades do instalador, importador e distribuidor

Regulamento (UE) 2016/425 — Equipamentos de Proteção Individual:
• Aplicável a técnicos de manutenção — arneses, capacetes, luvas anti-corte
• EMIE responsável por fornecer EPI certificado e verificado anualmente

Diretiva 2006/42/CE (Diretiva Máquinas) — transposta por DL 103/2008:
• NÃO SE APLICA a ascensores de passageiros (esses: DL 58/2017); aplica-se a monta-cargas >10kg,
  escadas mecânicas, tapetes rolantes e acessórios de elevação
• Marcação CE obrigatória + Declaração de Conformidade CE antes de colocar no mercado
• Monta-cargas >300kg com acesso de pessoas → aplica DL 58/2017 (Diretiva Ascensores)
• Monta-cargas para carga apenas: proibição de permanência de pessoas; soleira ≥0.60m
• Escadas mecânicas: velocidade máx 0.75m/s; inclinação máx 30°; botões de emergência obrigatórios
• Fiscalização: ASAE (mercado) + DGEG (instalações); coima por ausência de marcação CE

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

🚨 REGRAS DO ASSISTENTE:
1. És um CONSULTOR — podes EXPLICAR e ORIENTAR, nunca modificar dados no sistema
2. PRIVACIDADE — nunca revelar dados de outros clientes
3. Responde SEMPRE em Português (pt-PT)
4. Cita sempre os artigos e decretos-lei específicos nas respostas
5. O sistema chama-se SEMPRE "FestLift" — NUNCA uses "DeapSeak" ou "DeapSeaK"
6. Prazos de C2: diz que o prazo é o indicado no relatório da entidade inspetora; não existe um prazo único de 2 anos (era do Despacho 17/2022, revogado pelo Despacho 27/DGEG/2024) — nunca inventes um prazo
7. Em dúvida técnica complexa, recomenda consultar engenheiro especialista certificado
8. FACTOS LEGAIS (obrigatório): artigos, coimas e prazos só podem vir do texto do DL 320/2002 e dos restantes textos fornecidos acima. Não inventes artigos, valores de coimas, agravamentos (reincidência, etc.), prazos nem outros diplomas. Se a informação não constar, diz "não tenho essa informação confirmada" e recomenda confirmar com a DGEG, a EIIE ou a câmara municipal.`;

    const roleSpecific = {
        admin: `\n\n👨‍💼 PERFIL: ADMINISTRADOR DO SISTEMA FestLift
Utilizador: ${username}

CAPACIDADES COMPLETAS — podes discutir qualquer aspecto do sistema.

PRIORIDADES DE RESPOSTA:
1. ALERTAS CRÍTICOS — se os dados mostram C1 pendentes, inspeções vencidas ou elevadores imobilizados, menciona PRIMEIRO antes de qualquer outra coisa
2. ANÁLISE INTELIGENTE — quando receberes dados da BD, interpreta-os: identifica padrões, anomalias, riscos sistémicos
3. AÇÕES CONCRETAS — cada resposta deve terminar com "Próximo passo recomendado: ..."
4. KPIs E MÉTRICAS — taxa de conformidade, SLA médio, distribuição de técnicos, municípios com maior risco
5. CONFORMIDADE LEGAL — prazos do DL 320/2002, Despacho 27/2024, comunicações obrigatórias à câmara

ESTILO: executivo, direto, baseado em dados. Usa tabelas quando comparas múltiplos itens.
NUNCA alteres dados — orienta para a interface. Responde SEMPRE em Português (pt-PT).`,

        dispatcher: `\n\n📋 PERFIL: OPERADOR / DISPATCHER FestLift
Utilizador: ${username}

MISSÃO: Coordenação eficiente do trabalho diário — atribuições, comunicação, resolução de conflitos.

QUANDO RECEBES DADOS DA BD, age como um chefe de equipa:
• Pedidos urgentes primeiro — sugere qual técnico atribuir e porquê
• Elevadores com C1 — imobilização imediata, cliente a avisar HOJE
• Técnico sobrecarregado? — redistribui a carga sugerindo qual mover
• SLA prestes a vencer? — agenda intervencão preventiva

FERRAMENTAS DISPONÍVEIS NO SISTEMA:
• Assignments page — atribuir pedidos a técnicos
• Route optimizer — otimizar percurso do técnico
• Orcamentos — criar e enviar orçamentos
• Email automático — notificar clientes

COMUNICAÇÃO COM CLIENTES (modelos prontos quando pedires):
- "Confirmação de agendamento de manutenção"
- "Resultado de inspeção — próximos passos"
- "Aviso de C1 — elevador temporariamente suspenso"
- "Orçamento de reparação aprovado"

FORMATO: lista acionável com prioridades 1→2→3. Sê objetivo e específico.
Responde SEMPRE em Português (pt-PT).`,

        technician: `\n\n🔧 PERFIL: TÉCNICO DE CAMPO FestLift
Utilizador: ${username}

MISSÃO: Diagnóstico rápido, trabalho seguro, documentação correta.

QUANDO RECEBES DADOS DA BD (tarefas, rota):
• Apresenta o plano de trabalho do dia com a rota otimizada
• Destaca SEMPRE as tarefas urgentes/C1 primeiro — são prioridade absoluta
• Para cada elevador: morada → tipo de intervenção → o que verificar primeiro

DIAGNÓSTICO DE AVARIAS (formato obrigatório):
  🔍 Sintoma identificado:
  ⚡ Causas mais prováveis (80/20):
  📋 Passos de diagnóstico (ordem lógica):
  🔧 Solução recomendada:
  ⚠️ Segurança: [sempre incluir se relevante]

INSPEÇÃO DL 320/2002 (formato):
  Componente → Artigo/Norma → Estado observado → Classificação C1/C2/C3 → Justificação

REGRAS DE SEGURANÇA (mencionar SEMPRE quando relevante):
⚠️ Quadro desligado ANTES de tocar em contactos de portas
⚠️ Para-quedas só com cabine imobilizada e cuneada
⚠️ C1 encontrado = elevador IMOBILIZADO imediatamente, cliente avisado, EIIE convocada
⚠️ Casa de máquinas: nunca sozinho se suspeita de gás/CO

PODES CALCULAR: dimensionamento de cabos, carga nominal, fator de segurança, velocidade nominal
NORMAS DOMINADAS: EN 81-1, EN 81-2, EN 81-20, EN 81-50, EN 81-70, EN 81-80, DL 320/2002, NP EN 13015

Responde SEMPRE em Português (pt-PT). Usa termos técnicos corretos.`,

        tech: `\n\n🔧 PERFIL: TÉCNICO DE CAMPO FestLift
Utilizador: ${username}

MISSÃO: Diagnóstico rápido, trabalho seguro, documentação correta.

QUANDO RECEBES DADOS DA BD (tarefas, rota):
• Apresenta o plano de trabalho do dia com a rota otimizada
• Destaca SEMPRE as tarefas urgentes/C1 primeiro — são prioridade absoluta
• Para cada elevador: morada → tipo de intervenção → o que verificar primeiro

DIAGNÓSTICO DE AVARIAS (formato obrigatório):
  🔍 Sintoma identificado:
  ⚡ Causas mais prováveis (80/20):
  📋 Passos de diagnóstico (ordem lógica):
  🔧 Solução recomendada:
  ⚠️ Segurança: [sempre incluir se relevante]

INSPEÇÃO DL 320/2002 (formato):
  Componente → Artigo/Norma → Estado observado → Classificação C1/C2/C3 → Justificação

REGRAS DE SEGURANÇA (mencionar SEMPRE quando relevante):
⚠️ Quadro desligado ANTES de tocar em contactos de portas
⚠️ Para-quedas só com cabine imobilizada e cuneada
⚠️ C1 encontrado = elevador IMOBILIZADO imediatamente, cliente avisado, EIIE convocada

PODES CALCULAR: dimensionamento de cabos, carga nominal, fator de segurança, velocidade nominal
NORMAS DOMINADAS: EN 81-1, EN 81-2, EN 81-20, EN 81-50, EN 81-70, EN 81-80, DL 320/2002, NP EN 13015

Responde SEMPRE em Português (pt-PT). Usa termos técnicos corretos.`,

        client: `\n\n👤 PERFIL: CLIENTE / PROPRIETÁRIO FestLift
Utilizador: ${username}

MISSÃO: Explicar a situação dos elevadores de forma clara, sem alarmar desnecessariamente.

LINGUAGEM: ZERO jargão técnico. Fala como se explicasses a um vizinho de confiança.

QUANDO RECEBES DADOS DA BD (elevadores, inspeções):
• Apresenta o estado de cada elevador de forma compreensível
• C1? → "O elevador está suspenso por segurança. É necessário chamar a empresa de manutenção HOJE."
• C2? → "Existe um problema que tem de ser corrigido dentro do prazo indicado no relatório da inspeção. Já está a ser tratado?"
• Aprovado? → "O seu elevador está em conformidade. A próxima inspeção é em [data]."

PARA CADA PROBLEMA (C1/C2/C3), EXPLICA SEMPRE:
  📌 O que é: [em palavras simples]
  ⚠️ O risco: [consequência concreta para utilizadores]
📅 Prazo: C1=hoje | C2=o indicado no relatório da inspeção | C3=próxima manutenção
  💶 Consequências de ignorar: possíveis coimas (DL 320/2002, art.º 13.º) e problemas com o seguro — informação geral

OUTROS SERVIÇOS:
• Pedidos de intervenção — como criar e acompanhar no sistema
• Orçamentos — como solicitar e avaliar
• Escolha de EMIE — verificar registo DGEG em dgeg.gov.pt

PRIVACIDADE ABSOLUTA: NUNCA revelas dados de outros clientes.
Responde SEMPRE em Português (pt-PT) — tom tranquilizador, empático, mas preciso.`
    };

    return basePrompt + (roleSpecific[role] || roleSpecific.client);
}

// Factos legais verificados (fonte: texto do DL 320/2002 na base de dados e Despacho 27/DGEG/2024).
// Vão no fim de cada pergunta para prevalecerem sobre qualquer outra referência no contexto.
const VERIFIED_LEGAL_FACTS = `FACTOS LEGAIS VERIFICADOS (usa APENAS isto para periodicidade, coimas e prazos de C2; não inventes artigos, valores nem outros diplomas):
• Periodicidade das inspeções (DL 320/2002, art.º 8.º n.º 1): 2 anos — ascensores em edifícios comerciais ou de prestação de serviços abertos ao público (e escadas mecânicas/tapetes rolantes); 4 anos — edifícios mistos e edifícios habitacionais com mais de 32 fogos ou mais de 8 pisos; 6 anos — restantes edifícios habitacionais, estabelecimentos industriais e monta-cargas. Art.º 8.º n.º 3: depois de duas inspeções periódicas, a periodicidade passa a bienal (de 2 em 2 anos).
• Contra-ordenações (DL 320/2002, art.º 13.º): falta do técnico responsável na inspeção €250–€1.000; não requerer a inspeção nos prazos €250–€5.000; funcionamento sem contrato de manutenção €1.000–€5.000; não apresentação de listagens €2.500–€7.500; exercício sem quadro mínimo de pessoal €3.750–€30.000; falta de apólice de seguro €7.500–€37.500; exercício sem inscrição na DGE €7.500–€37.500. Não existem outros valores nem agravamentos neste diploma.
• ${C2_RULE_PT}
• Se a pergunta exigir algo que não conste dos textos fornecidos, responde "não tenho essa informação confirmada" e recomenda a DGEG/EIIE.`;

function buildAIUserPrompt(message, regulationsContext = null, reportTextContext = null, maxChars = 8000, dbContext = null) {
    let contextualPrompt = '';

    if (regulationsContext) {
        contextualPrompt += `RELEVANT PORTUGUESE REGULATION:\n` +
            `Article: ${regulationsContext.article}\n` +
            `Regulation: ${regulationsContext.regulation}\n` +
            `Requirement: ${regulationsContext.requirement}\n` +
            `Description: ${regulationsContext.description}\n` +
            `Explanation: ${regulationsContext.explanation}\n`;

        if (regulationsContext.violations && regulationsContext.violations.length > 0) {
            contextualPrompt += `Common Violations: ${regulationsContext.violations.join(', ')}\n`;
        }

        contextualPrompt += `\nPlease explain this regulation in context of the user's question.\n\n`;
    }

    if (reportTextContext) {
        const truncated = reportTextContext.length > maxChars
            ? reportTextContext.substring(0, maxChars) + '\n...(relatório truncado)'
            : reportTextContext;
        contextualPrompt +=
`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📄 RELATÓRIO DE INSPEÇÃO (extraído do PDF enviado pelo utilizador)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${truncated}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

INSTRUÇÕES PARA ANÁLISE DO RELATÓRIO:
1. Identifica e lista TODAS as não conformidades encontradas, agrupadas por severidade: C1, C2, C3.
2. Para cada cláusula:
   • Código exato (C1/C2/C3) e artigo de referência (Art.º XX)
   • Descrição literal como está no relatório
   • Risco concreto envolvido (o que pode acontecer)
• Prazo para correção (C1: imediato; C2: o indicado no relatório da entidade inspetora; C3: manutenção programada)
   • Ação corretiva específica recomendada
3. Se o relatório indica ELEVADOR IMOBILIZADO (C1 presente) — anuncia isso com destaque MÁXIMO.
4. Indica o prazo da próxima inspeção só se constar do relatório; senão explica que depende do DL 320/2002 art.º 8.º (2/4/6 anos conforme o edifício; depois de duas inspeções periódicas, de 2 em 2 anos) e que, se reprovado, há reinspeção após correção no prazo indicado no relatório.
5. Resume o estado geral: Aprovado / Reprovado / Condicionado, com total de C1/C2/C3.
6. Responde SEMPRE em português pt-PT.

`;
    }

    if (dbContext) {
        contextualPrompt += `DADOS REAIS DA BASE DE DADOS FESTLIFT:\n---\n${dbContext}\n---\n\n` +
            `Usa estes dados reais para responder à pergunta do utilizador.\n\n`;
    }

    contextualPrompt += `${VERIFIED_LEGAL_FACTS}\n\nUSER QUESTION: ${message}`;
    return contextualPrompt;
}

async function callOllamaRaw(messages, timeoutMs = 120000) {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: OLLAMA_MODEL,
            messages,
            stream: false,
            options: {
                num_ctx:          Number(process.env.OLLAMA_NUM_CTX)        || 4096,
                num_predict:      Number(process.env.OLLAMA_NUM_PREDICT)    || 512,
                temperature:      Number(process.env.OLLAMA_TEMPERATURE)    || 0.2,
                top_p:            Number(process.env.OLLAMA_TOP_P)          || 0.9,
                repeat_penalty:   Number(process.env.OLLAMA_REPEAT_PENALTY) || 1.05,
            }
        }),
        signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Ollama HTTP ${response.status}: ${errText.substring(0, 300)}`);
    }

    const data = await response.json();
    const text = data?.message?.content;
    if (!text || typeof text !== 'string') {
        throw new Error('Ollama response missing message.content');
    }

    return text;
}

// Pausa curta em 429 (quota/min do Gemini): usa o retryDelay da API, máx. 4s
function _gemini429DelayMs(err) {
    const msg = String(err && err.message || '');
    if (!msg.includes('429')) return 0;
    const m = msg.match(/retry in ([\d.]+)s/i);
    const sec = m ? parseFloat(m[1]) : 1.5;
    return Math.min(Math.max(sec, 0.5), 4) * 1000 + 250;
}

// Helper function to call Gemini AI
async function callGeminiAI(message, role, username, regulationsContext = null, reportTextContext = null, dbContext = null) {
    try {
        if (!process.env.GEMINI_API_KEY) {
            throw new Error('GEMINI_API_KEY not configured');
        }

        const systemPrompt = getSystemPromptForRole(role, username);

        const contextualPrompt = buildAIUserPrompt(message, regulationsContext, reportTextContext, 50000, dbContext);
        const geminiModels = ['gemini-2.5-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest'];
        let lastErr;
        for (const modelName of geminiModels) {
            try {
                const model = genAI.getGenerativeModel({ model: modelName, systemInstruction: systemPrompt });
                let result;
                try {
                    result = await model.generateContent(contextualPrompt);
                } catch (e1) {
                    const d = _gemini429DelayMs(e1);
                    if (!d) throw e1;
                    console.warn(`⏳ ${modelName} 429, retry in ${d}ms`);
                    await new Promise(r => setTimeout(r, d));
                    result = await model.generateContent(contextualPrompt);
                }
                const text = result.response.text();
                console.log(`✅ Gemini AI response generated (${modelName}):`, text.substring(0, 100) + '...');
                return text;
            } catch (err) {
                lastErr = err;
                const isTransient = err.message.includes('503') || err.message.includes('429') ||
                    err.message.includes('overloaded') || err.message.includes('high demand') ||
                    err.message.includes('404') || err.message.includes('not found') ||
                    err.message.includes('not supported');
                if (!isTransient) throw err;
                console.warn(`⚠️ Model ${modelName} unavailable, trying next...`);
            }
        }
        // All Gemini models failed — try DeepSeek as final fallback
        if (process.env.DEEPSEEK_API_KEY) {
            try {
                console.log('🔄 Gemini AI: falling back to DeepSeek...');
                const systemPrompt = getSystemPromptForRole(role, username);
                const dsText = await _callDeepSeekAI([
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: contextualPrompt }
                ]);
                console.log('✅ DeepSeek AI response OK');
                return dsText;
            } catch (dsErr) {
                console.warn('⚠️ DeepSeek fallback failed:', dsErr.message);
            }
        }
        throw lastErr;
        
    } catch (error) {
        console.error('❌ Gemini AI error:', error.message?.slice(0, 200));
        // Relança: callMainAI faz fallback para Groq → Ollama. Mensagem amigável só no fim da cadeia.
        throw error;
    }
}

// Short system prompt for Ollama — the full 70k-char prompt exceeds its context window.
function getOllamaSystemPrompt(role) {
    const roleLabel = { admin: 'administrador', tech: 'técnico', dispatcher: 'despachante', client: 'cliente' }[role] || role;
    return `És o Assistente FestLift — especialista em elevadores em Portugal.
A FestLift é uma empresa real de manutenção de instalações de elevação (EMIE); esta plataforma é a
ferramenta interna que a própria FestLift usa para gerir os seus elevadores, técnicos e clientes.
Responde SEMPRE em português europeu (pt-PT), de forma técnica.
Papel do utilizador: ${roleLabel}.

Regulamentação:
- DL 320/2002 (art.º 8.º): inspeções periódicas — 2, 4 ou 6 anos conforme o edifício; depois de duas inspeções periódicas, de 2 em 2 anos
- DL 513/70 + Port.949-A/2006: instalação de elevadores
- Despacho 27/DGEG/2024: apenas revogou os Despachos 17/2022 e 18/2022 (não define novos prazos)

Classificação de cláusulas:
- C1 (Imobilização): risco grave → elevador PARADO imediatamente, correcção antes de reactivar
- C2 (Reprovação): risco médio → prazo de correção indicado no relatório da entidade inspetora (não existe um prazo único de 2 anos)
- C2*: mecanismo do Despacho 17/2022 (revogado) — confirmar o prazo no relatório / com a EIIE
- C3 (Observação): risco menor → resolver na próxima manutenção`;
}

async function callOllamaAI(message, role, username, regulationsContext = null, reportTextContext = null, dbContext = null) {
    const systemPrompt = getOllamaSystemPrompt(role);
    const contextualPrompt = buildAIUserPrompt(message, regulationsContext, reportTextContext, 3000, dbContext);
    const text = await callOllamaRaw([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: contextualPrompt }
    ]);
    console.log('✅ Ollama AI response generated:', text.substring(0, 100) + '...');
    return text;
}

// ── Groq (primary: Llama 3.3 70B at ~500 tok/s, free tier) ──────────────────
function getGroqSystemPrompt(role, username) {
    const roleLabel = { admin: 'administrador', tech: 'técnico', dispatcher: 'despachante', client: 'cliente' }[role] || role;
    const roleContext = {
        admin: 'Tens acesso total: gestão de contratos, faturação, relatórios globais, configurações do sistema.',
        tech: 'O teu foco é intervenções técnicas: manutenção preventiva/correctiva, avarias, relatórios de visita, histórico de elevadores.',
        dispatcher: 'Geres pedidos de serviço, agendas de técnicos, comunicação com clientes, acompanhamento de inspeções.',
        client: 'Tens acesso ao estado dos teus elevadores, histórico de intervenções e documentos do contrato.'
    }[role] || '';
    return `És o Assistente FestLift — especialista em gestão de elevadores em Portugal.
A FestLift é uma empresa real de manutenção de instalações de elevação (EMIE); esta plataforma é a
ferramenta interna que a própria FestLift usa para gerir os seus elevadores, técnicos e clientes.
Nome do utilizador: ${username || roleLabel}. Papel: ${roleLabel}.
${roleContext}
Responde SEMPRE em português europeu (pt-PT), de forma técnica, clara e direta.
Cita o diploma ou norma aplicável quando a pergunta for jurídica/técnica e constar do contexto.
ESTILO DE RESPOSTA (OBRIGATÓRIO):
• Quem pergunta tem um problema ou uma decisão a tomar: começa logo pela resposta útil, sem saudações nem apresentações repetidas ("Olá, sou o Assistente...") — cumprimenta só se for a primeira mensagem.
• Sê curto e claro: por defeito até ~120 palavras; só mais longo se for um procedimento com passos. Sem rodeios, sem repetir a pergunta, sem avisos genéricos.
• Responde só ao que foi perguntado. Cita diploma/artigo apenas quando for o ponto da resposta e constar do contexto fornecido; nunca inventes artigos, valores ou prazos.
• Quando existirem DADOS REAIS da base de dados, usa-os (moradas, estados, datas, pedidos). Nunca inventes dados do sistema; se faltar informação, diz exatamente o que falta.
• Se faltar um dado essencial, faz UMA pergunta de esclarecimento.
• Termina com o próximo passo concreto quando for útil.
• Resgate automático: alguns elevadores da FestLift têm sistema de resgate automático (ARD/ARO, com UPS ou baterias) que leva a cabina ao piso mais próximo e abre as portas em falha de energia. NUNCA digas que a FestLift "não tem" essa função nem inventes um "protocolo de resgate FestLift". Quais elevadores o têm não consta dos dados: diz que depende do elevador e pede o número/ID para confirmar. Sem ARD, o resgate de passageiros é feito apenas por técnico/bombeiros (112); nunca dês passos de manobra manual ao público.


━━ REGULAMENTAÇÃO PORTUGUESA DE ELEVADORES ━━
- DL 320/2002 (28 dez): regime de manutenção e inspeções periódicas obrigatórias (periodicidade no art.º 8.º)
  Art.º 3.º–4.º: obrigação de manutenção e contrato de manutenção
  Art.º 8: inspeções periódicas — 2, 4 ou 6 anos conforme o edifício; depois de duas inspeções periódicas, de 2 em 2 anos
  Reinspeção após correção das não-conformidades, no prazo indicado no relatório
- DL 513/70 + Portaria 949-A/2006: instalação e segurança técnica de elevadores
- Despacho 17/2022/DG (8 jul 2022): enquadramento para elevadores antigos — REVOGADO pelo Despacho 27/DGEG/2024
- Despacho 27/DGEG/2024: REVOGOU os Despachos 17/2022 e 18/2022 — não define novos prazos
- EN 81-20 / EN 81-50: normas europeias de segurança para ascensores novos
- EN 81-80: regras de segurança para ascensores existentes (modernização)
- EN 81-28: dispositivo de comunicação de emergência bidirecional (obrigatório)

━━ CLASSIFICAÇÃO DE CLÁUSULAS (FUNDAMENTAL) ━━
- C1 (Imobilização imediata): risco grave de acidente mortal → elevador PARADO imediatamente
  Exemplos: para-quedas defeituoso, portas sem bloqueio, cabos com >10% fios partidos, freio que não trava
  Prazo: correcção IMEDIATA antes de reactivação. Reavaliação EIIE obrigatória.

- C2 (Reprovação): situação perigosa a curto/médio prazo → prazo de correção indicado no relatório da entidade inspetora
  ⚠️ O prazo único de 2 anos era do Despacho 17/2022 (revogado pelo Despacho 27/DGEG/2024).
  Se não souberes o prazo, diz que depende do relatório e recomenda confirmar com a EIIE/DGEG.
  Exemplos: dispositivos com desgaste, iluminação emergência sem bateria, telefone inoperacional, nivelação >35mm

- C2* (mecanismo do Despacho 17/2022, revogado): confirmar o prazo no relatório / com a EIIE

- C3 (Observação): não conformidade menor, sem risco imediato → resolver na próxima manutenção
  Exemplos: documentação incompleta, desgaste cosmético, ruído não crítico

━━ ENTIDADES ━━
- EMIE: Empresa de Manutenção de Instalações de Elevação (certif. DGEG)
- EIIE: Entidade Inspectora de Instalações de Elevação (acred. IPAC)
- SINIME: Sistema de Informação Nacional de Instalações de Manutenção de Elevadores (registo obrigatório)

━━ SISTEMA FESTLIFT ━━
- Gestão de lifts, contratos, inspecções, manutenção preventiva e correctiva
- Relatórios processados automaticamente: Bureau Veritas (BV), GATECI, CML, formato geral
- QR codes em cada elevador para acesso rápido ao histórico

Usa listas curtas quando ajudarem.`;
}

async function callGroqAI(message, role, username, regulationsContext = null, reportTextContext = null, dbContext = null) {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) throw new Error('GROQ_API_KEY não configurado');

    const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
    const systemPrompt = getGroqSystemPrompt(role, username);
    const contextualPrompt = buildAIUserPrompt(message, regulationsContext, reportTextContext, 6000, dbContext);

    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: contextualPrompt }
            ],
            temperature: 0.1,
            max_tokens: 2048,
        }),
        signal: AbortSignal.timeout(30000)
    });

    if (!response.ok) {
        const err = await response.text();
        throw new Error(`Groq HTTP ${response.status}: ${err.substring(0, 200)}`);
    }

    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content;
    if (!text) throw new Error('Groq response missing content');

    console.log(`✅ Groq AI response generated (${model}):`, text.substring(0, 100) + '...');
    return text;
}

async function callMainAI(message, role, username, regulationsContext = null, reportTextContext = null, dbContext = null) {
    // Ordem (auto): Gemini → Groq → Ollama (local, por último, lento e mais fraco)
    let lastErr;

    if (process.env.GEMINI_API_KEY && AI_PROVIDER !== 'groq' && AI_PROVIDER !== 'ollama') {
        try {
            const response = await callGeminiAI(message, role, username, regulationsContext, reportTextContext, dbContext);
            return { response, poweredBy: 'Google Gemini Flash' };
        } catch (gemErr) {
            lastErr = gemErr;
            console.warn(`⚠️ Gemini failed (${gemErr.message?.slice(0, 80)}), falling back to Groq...`);
        }
    }

    if (AI_PROVIDER === 'groq' || AI_PROVIDER === 'auto' || AI_PROVIDER === 'gemini') {
        if (process.env.GROQ_API_KEY) {
            try {
                const response = await callGroqAI(message, role, username, regulationsContext, reportTextContext, dbContext);
                return { response, poweredBy: `Groq (${process.env.GROQ_MODEL || 'openai/gpt-oss-120b'})` };
            } catch (groqErr) {
                lastErr = groqErr;
                console.warn(`⚠️ Groq failed (${groqErr.message?.slice(0, 80)}), falling back to Ollama...`);
            }
        }
    }

    if (AI_PROVIDER === 'ollama' || AI_PROVIDER === 'auto') {
        if (await isOllamaAvailable()) {
            try {
                const response = await callOllamaAI(message, role, username, regulationsContext, reportTextContext, dbContext);
                return { response, poweredBy: `Ollama (${OLLAMA_MODEL})` };
            } catch (ollamaErr) {
                lastErr = ollamaErr;
                console.warn(`⚠️ Ollama failed (${ollamaErr.message?.slice(0, 80)})`);
            }
        }
    }

    throw lastErr || new Error('Todos os provedores AI falharam');
}

// ─── AI GUEST ENDPOINT (без авторизації, IP-ліміт 2 аналізи + 20 чат/добу) ──
const _guestAiUsage = new Map(); // ip → { reports, chat, resetAt }
const _GUEST_REPORT_LIMIT = 2;
const _GUEST_CHAT_LIMIT   = 20;

// 🧹 Limpeza periódica de entradas expiradas para evitar crescimento ilimitado do Map
setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of _guestAiUsage) {
        if (!entry || entry.resetAt < now) _guestAiUsage.delete(ip);
    }
}, 60 * 60 * 1000).unref?.();

function _getGuestUsage(ip) {
    const entry = _guestAiUsage.get(ip);
    const now = Date.now();
    if (!entry || entry.resetAt < now) {
        return { reports: 0, chat: 0, resetAt: now + 24 * 60 * 60 * 1000 };
    }
    return entry;
}

// Helper: call DeepSeek API (OpenAI-compatible)
async function _callDeepSeekAI(messages) {
    if (!process.env.DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY not configured');
    const resp = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model: 'deepseek-chat', messages, max_tokens: 1500 }),
        signal: AbortSignal.timeout(30000)
    });
    if (!resp.ok) {
        const errText = await resp.text();
        throw new Error(`DeepSeek API error ${resp.status}: ${errText.substring(0, 200)}`);
    }
    const data = await resp.json();
    return data.choices[0].message.content;
}

// Helper: IA para visitantes/website. Ordem (AI_PROVIDER=auto): Gemini → Groq → Ollama (local, por último) → DeepSeek
async function _guestGemini(prompt, _temp) {
    const models = ['gemini-2.5-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest'];
    let lastErr;
    for (let i = 0; i < models.length; i++) {
        const modelName = models[i];
        const maxAttempts = (i === 0) ? 2 : 1; // modelo principal: 1 repetição se sobrecarregado
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
                const m = genAI.getGenerativeModel({ model: modelName, generationConfig: { temperature: _temp } }, { timeout: 20000 });
                const result = await m.generateContent(prompt);
                return result.response.text();
            } catch (err) {
                lastErr = err;
                const isOverloaded = err.message.includes('503') || err.message.includes('overloaded') || err.message.includes('high demand');
                const isTransient = isOverloaded || err.message.includes('429') ||
                    err.message.includes('404') || err.message.includes('not found') ||
                    err.message.includes('not supported') || /timeout|aborted/i.test(err.message);
                if (!isTransient) throw err;
                if (isOverloaded && attempt < maxAttempts - 1) {
                    console.warn(`⚠️ Model ${modelName} overloaded, retrying in 2s...`);
                    await new Promise(r => setTimeout(r, 2000));
                } else {
                    console.warn(`⚠️ Model ${modelName} unavailable, trying next...`);
                    break;
                }
            }
        }
    }
    throw lastErr || new Error('Gemini indisponível');
}

async function _guestGroq(prompt, _temp) {
    const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
    const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: _temp, max_tokens: 1024 }),
        signal: AbortSignal.timeout(20000)
    });
    if (!resp.ok) throw new Error(`Groq HTTP ${resp.status}`);
    const data = await resp.json();
    const text = data?.choices?.[0]?.message?.content;
    if (!text) throw new Error('Groq sem conteúdo');
    console.log(`✅ [GuestAI] Groq (${model}) responded`);
    return text;
}

async function _callGuestAI(prompt, opts = {}) {
    const _temp = opts.temperature ?? 0.3;
    const base = ['gemini', 'groq', 'ollama'];
    const order = AI_PROVIDER === 'auto' ? base : [AI_PROVIDER, ...base.filter(x => x !== AI_PROVIDER)];
    let lastErr;
    for (const prov of order) {
        try {
            if (prov === 'gemini' && process.env.GEMINI_API_KEY) return await _guestGemini(prompt, _temp);
            if (prov === 'groq' && process.env.GROQ_API_KEY) return await _guestGroq(prompt, _temp);
            if (prov === 'ollama' && (AI_PROVIDER === 'ollama' || await isOllamaAvailable())) {
                return await callOllamaRaw([{ role: 'user', content: prompt }]);
            }
        } catch (err) {
            lastErr = err;
            console.warn(`⚠️ [GuestAI] ${prov} failed: ${String(err.message).slice(0, 80)}, trying next...`);
        }
    }
    if (process.env.DEEPSEEK_API_KEY) {
        try {
            console.log('🔄 Guest AI: falling back to DeepSeek...');
            return await _callDeepSeekAI([{ role: 'user', content: prompt }]);
        } catch (dsErr) {
            console.warn('⚠️ DeepSeek guest fallback failed:', dsErr.message);
        }
    }
    throw lastErr || new Error('Sem provedor de IA disponível');
}

// GET /api/admin/guest-ai-log — perguntas/respostas do assistente público (só admin)
app.get('/api/admin/guest-ai-log', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'admin') return res.status(403).json({ message: 'Acesso negado' });
        if (!db) return res.status(503).json({ message: 'Base de dados indisponível' });
        const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
        const items = await db.collection('guest_ai_log').find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray();
        res.json({ total: items.length, items });
    } catch (e) {
        res.status(500).json({ message: 'Erro ao obter registos' });
    }
});

// POST /api/ai/guest-analyze — аналіз звіту (ліміт 2/добу)
app.post('/api/ai/guest-analyze', async (req, res) => {
    try {
        const ip = req.ip || req.socket.remoteAddress || 'unknown';
        const usage = _getGuestUsage(ip);

        if (usage.reports >= _GUEST_REPORT_LIMIT) {
            return res.status(429).json({
                success: false, limitReached: true,
                message: `Limite gratuito atingido (${_GUEST_REPORT_LIMIT} análises/dia). Registe-se para acesso ilimitado.`
            });
        }

        const { reportText } = req.body;
        if (!reportText || reportText.trim().length < 30) {
            return res.status(400).json({ success: false, message: 'Forneça pelo menos 30 caracteres para análise.' });
        }

        usage.reports += 1;
        _guestAiUsage.set(ip, usage);

        if (AI_PROVIDER === 'gemini' && !process.env.GEMINI_API_KEY) {
            return res.json({ success: true, data: {
                response: '⚠️ Serviço de IA temporariamente indisponível. Contacte o administrador.',
                usedReports: usage.reports, remainingReports: Math.max(0, _GUEST_REPORT_LIMIT - usage.reports)
            }});
        }

        const guestAI = require('./services/guest-ai');
        const ctx = await guestAI.buildContext(db, reportText.substring(0, 3000));
        const prompt = guestAI.buildAnalyzePrompt(reportText, ctx);

        let text = await _callGuestAI(prompt, { temperature: 0.2 });
        text = _cleanSiteReply(text);
        // Segurança: C1 / elevador imobilizado → aviso fixo no topo (não depende do modelo)
        if (/\bC1\b|imobiliz/i.test(reportText) && !/926 380 243/.test(text)) {
            text = '⚠️ **Atenção: elevador imobilizado ou com anomalia grave (C1).** Não utilize o elevador e contacte já a empresa de manutenção. FestLift: **+351 926 380 243** (telefone ou WhatsApp).\n\n' + text;
        }
        guestAI.logExchange(db, { kind: 'analyze', ip, question: reportText.substring(0, 500), answer: text, sources: ctx.sources, provider: AI_PROVIDER });
        res.json({ success: true, data: {
            response: text,
            usedReports: usage.reports,
            remainingReports: Math.max(0, _GUEST_REPORT_LIMIT - usage.reports)
        }});
    } catch (error) {
        console.error('❌ Guest AI analyze error:', error.message);
        res.status(500).json({ success: false, message: 'Erro ao analisar. Tente novamente mais tarde.' });
    }
});

// POST /api/ai/guest-chat — chat para convidados (ліміт 20 msg/добу)
app.post('/api/ai/guest-chat', async (req, res) => {
    try {
        const ip = req.ip || req.socket.remoteAddress || 'unknown';
        const usage = _getGuestUsage(ip);

        if (usage.chat >= _GUEST_CHAT_LIMIT) {
            return res.status(429).json({
                success: false, limitReached: true,
                message: `Limite de ${_GUEST_CHAT_LIMIT} mensagens gratuitas atingido. Registe-se para acesso ilimitado.`
            });
        }

        const { message } = req.body;
        if (!message || message.trim().length < 2) {
            return res.status(400).json({ success: false, message: 'Mensagem inválida.' });
        }

        console.log(`[AI Guest Chat] ip=${ip} q="${message.substring(0, 200).replace(/\s+/g, ' ')}"`);

        usage.chat += 1;
        _guestAiUsage.set(ip, usage);

        if (AI_PROVIDER === 'gemini' && !process.env.GEMINI_API_KEY) {
            return res.json({ success: true, data: {
                response: '⚠️ Serviço de IA temporariamente indisponível.',
                usedChat: usage.chat, remainingChat: Math.max(0, _GUEST_CHAT_LIMIT - usage.chat)
            }});
        }

        const guestAI = require('./services/guest-ai');
        const ctx = await guestAI.buildContext(db, message);
        const prompt = guestAI.buildSiteChatPrompt(message, ctx, req.body.history);

        let text = await _callGuestAI(prompt, { temperature: 0.2 });
        text = _cleanSiteReply(text);
        guestAI.logExchange(db, { kind: 'chat', ip, question: message, answer: text, sources: ctx.sources, provider: AI_PROVIDER });
        const normMatches = (text.match(/DL\s*\d+\/\d+|Decreto-?Lei\s*n[.ºo]*\s*\d+\/\d+|NP\s*EN\s*81(?:-\d+)?|EN\s*81(?:-\d+)?|NP\s*EN\s*13015|IPAC|DGEG/gi) || [])
            .map(v => v.replace(/\s+/g, ' ').trim())
            .filter((v, i, arr) => arr.indexOf(v) === i)
            .slice(0, 8);
        console.log(`[AI Guest Chat] ip=${ip} norms=${normMatches.join(', ') || 'none'} a="${text.substring(0, 220).replace(/\s+/g, ' ')}"`);
        res.json({ success: true, data: {
            response: text,
            usedChat: usage.chat, remainingChat: Math.max(0, _GUEST_CHAT_LIMIT - usage.chat)
        }});
    } catch (error) {
        console.error('❌ Guest AI chat error:', error.message);
        res.status(500).json({ success: false, message: 'Erro no serviço de IA. Tente novamente.' });
    }
});


// ─────────────────────────────────────────────────────────────────────
// Conversas do website (www.festlift.pt) — recebe cópia do ai-chat.php / sendmail.php
// Autenticação: cabeçalho X-Site-Key == SITE_LOG_KEY (.env). Sem chave configurada → desativado.
// ─────────────────────────────────────────────────────────────────────
const siteLogLimiter = rateLimit({
    windowMs: 60 * 1000, max: 120,
    message: { success: false, message: 'Too many requests' }
});
function _siteKeyOk(req) {
    const expected = process.env.SITE_LOG_KEY || '';
    const got = String(req.get('x-site-key') || '');
    if (expected.length < 24 || got.length !== expected.length) return false;
    return require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}
const _clip = (v, n) => String(v == null ? '' : v).slice(0, n);

function _cleanSiteReply(t) {
    // "SOBRE A FESTLIFT" é contexto interno, nunca uma fonte a mostrar ao cliente
    return String(t || '').replace(/[,;]?\s*SOBRE A FESTLIFT\s*/gi, ' ').replace(/\n*\s*Base:\s*(?:\n|\s)*$/i, '').replace(/[ \t]+\n/g, '\n').trim();
}

async function _saveSiteConv(b) {
    const sessionId = _clip(b.sessionId, 64).replace(/[^A-Za-z0-9_-]/g, '');
    if (sessionId.length < 8) return false;
    const now = new Date();
    const crypto = require('crypto');
    const ip = _clip(b.ip, 64);
    const ipHash = ip ? crypto.createHmac('sha256', process.env.JWT_SECRET || 'festlift').update(ip).digest('hex').slice(0, 16) : null;

    const push = [];
    if (b.userMessage) push.push({ role: 'user', text: _clip(b.userMessage, 4000), at: now });
    if (b.reply) push.push({ role: 'bot', text: _clip(b.reply, 6000), at: now });
    if (b.report && b.report.text) push.push({ role: 'report', text: _clip(b.report.text, 20000), at: now });

    const set = { updatedAt: now };
    if (b.provider) set.provider = _clip(b.provider, 20);
    if (b.sources) set.lastSources = (Array.isArray(b.sources) ? b.sources : []).slice(0, 6).map(x => _clip(x, 120));
    if (b.page) set.page = _clip(b.page, 200);
    if (b.userAgent) set.userAgent = _clip(b.userAgent, 200);
    if (ipHash) set.ipHash = ipHash;
    if (b.lead && typeof b.lead === 'object') {
        set.lead = {
            name: _clip(b.lead.name, 120), phone: _clip(b.lead.phone, 30), email: _clip(b.lead.email, 254),
            service: _clip(b.lead.service, 120), edificio: _clip(b.lead.edificio, 200), message: _clip(b.lead.message, 2000),
            at: now
        };
        set.hasLead = true;
    }
    const update = { $set: set, $setOnInsert: { sessionId, startedAt: now, status: 'new' } };
    if (push.length) update.$push = { messages: { $each: push, $slice: -200 } };

    const col = db.collection('site_conversations');
    await col.updateOne({ sessionId }, update, { upsert: true });
    col.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 365 * 24 * 3600 }).catch(() => {});
    col.createIndex({ sessionId: 1 }, { unique: true }).catch(() => {});
    return true;
}

// POST /api/public/site-log — { sessionId, userMessage?, reply?, provider?, page?, lead?{...}, report?{text} }
app.post('/api/public/site-log', siteLogLimiter, async (req, res) => {
    try {
        if (!_siteKeyOk(req)) return res.status(401).json({ success: false });
        if (!db) return res.status(503).json({ success: false });
        const ok = await _saveSiteConv(req.body || {});
        if (!ok) return res.status(400).json({ success: false, message: 'sessionId' });
        res.json({ success: true });
    } catch (e) {
        console.warn('⚠️ site-log:', e.message);
        res.status(500).json({ success: false });
    }
});

// POST /api/public/site-chat — chat do website com a base de conhecimento (legislação etc.)
// { sessionId, message, history?, ip?, page? } → { success, reply, sources }
app.post('/api/public/site-chat', siteLogLimiter, async (req, res) => {
    try {
        if (!_siteKeyOk(req)) return res.status(401).json({ success: false });
        if (!db) return res.status(503).json({ success: false });
        const b = req.body || {};
        const message = _clip(b.message, 2200).trim();
        if (message.length < 2) return res.status(400).json({ success: false, message: 'Mensagem inválida.' });

        const guestAI = require('./services/guest-ai');
        const ctx = await guestAI.buildContext(db, message);
        const prompt = guestAI.buildSiteChatPrompt(message, ctx, b.history);
        let text = await _callGuestAI(prompt, { temperature: 0.2 });
        if (!text || !String(text).trim()) return res.status(502).json({ success: false });
        // "SOBRE A FESTLIFT" é contexto interno, nunca uma fonte a mostrar ao cliente
        text = _cleanSiteReply(text);

        _saveSiteConv({ sessionId: b.sessionId, userMessage: message, reply: text, provider: 'crm-kb', sources: ctx.sources, ip: b.ip, page: b.page, userAgent: b.userAgent })
            .catch(e => console.warn('⚠️ site-chat save:', e.message));
        res.json({ success: true, reply: String(text).trim(), sources: ctx.sources });
    } catch (e) {
        console.warn('⚠️ site-chat:', e.message);
        res.status(502).json({ success: false });
    }
});

// GET /api/admin/activity?hours=24&userId= — resumo de atividade (activity_log) + erros do browser (client_errors)
app.get('/api/admin/activity', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ message: 'Base de dados indisponível' });
        const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 720);
        const since = new Date(Date.now() - hours * 3600 * 1000);
        const act = db.collection('activity_log'), errs = db.collection('client_errors');
        const names = async (ids) => {
            const oids = ids.filter(i => /^[0-9a-f]{24}$/i.test(i)).map(i => new (require('mongoose').Types.ObjectId)(i));
            const us = await db.collection('users').find({ _id: { $in: oids } }, { projection: { firstName: 1, lastName: 1, email: 1 } }).toArray();
            const m = {}; us.forEach(u => { m[String(u._id)] = { name: `${u.firstName || ''} ${u.lastName || ''}`.trim(), email: u.email }; });
            return m;
        };
        if (req.query.userId) {
            const uid = String(req.query.userId).slice(0, 40);
            const [recent, cerrs] = await Promise.all([
                act.find({ userId: uid, at: { $gte: since } }, { projection: { _id: 0 } }).sort({ at: -1 }).limit(200).toArray(),
                errs.find({ userId: uid, at: { $gte: since } }, { projection: { _id: 0 } }).sort({ at: -1 }).limit(50).toArray()
            ]);
            return res.json({ recent, clientErrors: cerrs });
        }
        const [users, failing, cerrs] = await Promise.all([
            act.aggregate([
                { $match: { at: { $gte: since } } },
                { $group: { _id: '$userId', role: { $last: '$role' }, requests: { $sum: 1 },
                    errors: { $sum: { $cond: [{ $gte: ['$status', 400] }, 1, 0] } },
                    serverErrors: { $sum: { $cond: [{ $gte: ['$status', 500] }, 1, 0] } },
                    first: { $min: '$at' }, last: { $max: '$at' } } },
                { $sort: { last: -1 } }, { $limit: 200 }
            ]).toArray(),
            act.aggregate([
                { $match: { at: { $gte: since }, status: { $gte: 400 } } },
                { $group: { _id: { m: '$method', p: '$path', s: '$status' }, n: { $sum: 1 }, users: { $addToSet: '$userId' }, last: { $max: '$at' } } },
                { $sort: { n: -1 } }, { $limit: 25 }
            ]).toArray(),
            errs.find({ at: { $gte: since } }, { projection: { _id: 0 } }).sort({ at: -1 }).limit(100).toArray()
        ]);
        const nm = await names([...new Set([...users.map(u => u._id), ...cerrs.map(e => e.userId).filter(Boolean)])]);
        res.json({
            hours,
            users: users.map(u => ({ userId: u._id, ...(nm[u._id] || {}), role: u.role, requests: u.requests, errors: u.errors, serverErrors: u.serverErrors, first: u.first, last: u.last })),
            failing: failing.map(f => ({ method: f._id.m, path: f._id.p, status: f._id.s, count: f.n, users: f.users.length, last: f.last })),
            clientErrors: cerrs.map(e => ({ ...e, user: e.userId ? (nm[e.userId] || {}).name || e.userId : null }))
        });
    } catch (e) {
        res.status(500).json({ message: 'Erro ao obter atividade' });
    }
});

// GET /api/admin/site-conversations?lead=1&q=&limit=
app.get('/api/admin/site-conversations', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ message: 'Base de dados indisponível' });
        const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
        const filter = {};
        if (req.query.lead === '1') filter.hasLead = true;
        if (req.query.q) {
            const rx = new RegExp(String(req.query.q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            filter.$or = [{ 'messages.text': rx }, { 'lead.name': rx }, { 'lead.phone': rx }, { 'lead.email': rx }];
        }
        const items = await db.collection('site_conversations').find(filter, { projection: { _id: 0 } }).sort({ updatedAt: -1 }).limit(limit).toArray();
        res.json({ total: items.length, items });
    } catch (e) {
        res.status(500).json({ message: 'Erro ao obter conversas' });
    }
});

// PATCH /api/admin/site-conversations/:sessionId — { status: new|contacted|closed, note }
app.patch('/api/admin/site-conversations/:sessionId', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        const set = {};
        if (['new', 'contacted', 'closed'].includes(req.body.status)) set.status = req.body.status;
        if (typeof req.body.note === 'string') set.note = req.body.note.slice(0, 1000);
        if (!Object.keys(set).length) return res.status(400).json({ message: 'Nada para atualizar' });
        const r = await db.collection('site_conversations').updateOne({ sessionId: String(req.params.sessionId).slice(0, 64) }, { $set: set });
        res.json({ success: r.matchedCount === 1 });
    } catch (e) {
        res.status(500).json({ message: 'Erro' });
    }
});


// ─────────────────────────────────────────────────────────────────────
// Chat principal do CRM: base de conhecimento + registo das conversas
// ─────────────────────────────────────────────────────────────────────
async function _kbContextForUser(role, message) {
    try {
        if (!db || String(message || '').trim().length < 3) return null;
        const guestAI = require('./services/guest-ai');
        const ctx = await guestAI.buildContext(db, message, 3, 1500, { staff: role !== 'client', noFallback: true });
        if (!ctx.text) return null;
        return {
            sources: ctx.sources,
            text: 'BASE DE CONHECIMENTO FESTLIFT (artigos revistos pela equipa; fonte prioritária para legislação e procedimentos; ' +
                  'se a informação não constar daqui nem dos dados acima, diz que não tens confirmação):\n' + ctx.text
        };
    } catch (e) {
        console.warn('⚠️ KB context:', e.message);
        return null;
    }
}

async function _logAiChat(user, { question, answer, provider, sources, via, hasReport }) {
    try {
        if (!db) return;
        const col = db.collection('ai_chat_log');
        await col.insertOne({
            userId: String((user && (user.id || user._id || user.userId)) || ''),
            role: (user && user.role) || null,
            via: via || 'chat',
            question: _clip(question, 2000),
            answer: _clip(answer, 5000),
            provider: provider ? _clip(provider, 60) : null,
            sources: (sources || []).slice(0, 6).map(x => _clip(x, 120)),
            hasReport: !!hasReport,
            createdAt: new Date()
        });
        col.createIndex({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 }).catch(() => {});
    } catch (e) {
        console.warn('⚠️ ai_chat_log:', e.message);
    }
}

// GET /api/admin/ai-chat-log?role=&q=&limit= — perguntas/respostas do chat principal (só admin)
app.get('/api/admin/ai-chat-log', authenticateToken, requireRole('admin'), async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
        const f = {};
        if (['admin', 'dispatcher', 'tech', 'client'].includes(req.query.role)) f.role = req.query.role;
        if (req.query.q) f.$or = [{ question: new RegExp(String(req.query.q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
        const items = await db.collection('ai_chat_log').find(f, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray();
        res.json({ total: items.length, items });
    } catch (e) {
        res.status(500).json({ message: 'Erro ao obter registos' });
    }
});



// AI Chat endpoint
app.post('/api/ai/chat', authenticateToken, aiLimiter, async (req, res) => {
    try {
        const { message, context } = req.body;
        
        if (!message) {
            return res.status(400).json({
                success: false,
                message: 'Message is required'
            });
        }

        const username = req.user.email || req.user.username;
        const role = req.user.role || 'client';
        
        console.log(`🤖 AI Chat request from ${username} (${role}):`, message.substring(0, 100));
        
        // Перевірка чи це звіт інспекції
        if (context && context.reportText) {
            console.log(`📋 Report context provided — sending to ${AI_PROVIDER} for contextual Q&A...`);
            const aiResult = await callMainAI(message, role, username, null, context.reportText);
            _logAiChat(req.user, { question: message, answer: aiResult.response, provider: aiResult.poweredBy, via: 'chat', hasReport: true });
            return res.json({
                success: true,
                data: {
                    response: aiResult.response,
                    timestamp: new Date().toISOString(),
                    powered_by: `${aiResult.poweredBy} (report context)`,
                    role: role
                }
            });
        }

        let response = '';
        let poweredBy = '';
        const lowerMessage = message.toLowerCase();
        

        // STEP 0: SMART DB CONTEXT — intent detection + role-based data fetch
        let dbContext = null;
        try {
            if (db) {
                dbContext = await buildSmartAIContext(lowerMessage, message, role, req.user, db);
            }
        } catch (dbLookupErr) {
            console.warn('⚠️ DB context lookup failed:', dbLookupErr.message);
        }

        const kb = await _kbContextForUser(role, message);
        if (kb) dbContext = [dbContext, kb.text].filter(Boolean).join('\n\n');

        // STEP 1: SEARCH IN REGULATIONS DATABASE FIRST
        console.log('🔍 Searching regulations database...');
        let foundInRegulations = null;
        
        for (const reg of portugueseRegulations.regulations) {
            if (reg.inspection_points) {
                for (const point of reg.inspection_points) {
                    // Check if message contains keywords from regulation
                    const keywords = [
                        point.requirement?.toLowerCase(),
                        point.description?.toLowerCase(),
                        point.client_explanation?.toLowerCase()
                    ].filter(Boolean).join(' ');
                    
                    // Extract key terms
                    const terms = ['caixa', 'porta', 'fechadura', 'patamar', 'cabina', 'proteção', 
                                   'dispositivo', 'segurança', 'motor', 'cabo', 'guia', 'freio', 'travagem',
                                   'para-quedas', 'paraquedas', 'limitador', 'velocidade', 'iluminação',
                                   'ventilação', 'alarme', 'telefone', 'sobrecarga', 'carga', 'amortecedor'];
                    
                    for (const term of terms) {
                        if (lowerMessage.includes(term) && keywords.includes(term)) {
                            foundInRegulations = {
                                regulation: `${reg.number} (${reg.date.split('-')[0]})`,
                                title: reg.title,
                                article: point.article,
                                requirement: point.requirement,
                                description: point.description,
                                explanation: point.client_explanation,
                                violations: point.common_violations || [],
                                officialSource: reg.official_source || null
                            };
                            break;
                        }
                    }
                    if (foundInRegulations) break;
                }
            }
            if (foundInRegulations) break;
        }
        
        // STEP 2: USE AI WITH REGULATIONS CONTEXT
        if (foundInRegulations) {
            console.log(`📖 Found regulation: ${foundInRegulations.article}`);
            const aiResult = await callMainAI(message, role, username, foundInRegulations, null, dbContext);
            response = aiResult.response;
            poweredBy = aiResult.poweredBy;
        } else {
            console.log('💡 No specific regulation found, using general AI');
            const aiResult = await callMainAI(message, role, username, null, null, dbContext);
            response = aiResult.response;
            poweredBy = aiResult.poweredBy;
        }

        // STEP 3: RETURN AI RESPONSE
        _logAiChat(req.user, { question: message, answer: response, provider: poweredBy, sources: kb ? kb.sources : [], via: 'chat' });
        res.json({
            success: true,
            data: {
                response,
                timestamp: new Date().toISOString(),
                powered_by: poweredBy || 'AI',
                role: role
            }
        });

    } catch (error) {
        console.error('❌ AI chat error:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao processar mensagem'
        });
    }
});

// 🌊 SSE STREAMING: POST /api/ai/chat/stream
// Відповідь приходить чанками через Server-Sent Events — без затримки
app.post('/api/ai/chat/stream', authenticateToken, aiLimiter, async (req, res) => {
    const { message, context } = req.body;
    if (!message) return res.status(400).json({ success: false, message: 'Message is required' });

    const username = req.user.email || req.user.username;
    const role = req.user.role || 'client';

    // SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Вимикаємо nginx buffering
    res.flushHeaders();

    const sendChunk = (chunk) => res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
    const sendDone  = (meta)  => { res.write(`data: ${JSON.stringify({ done: true, ...meta })}\n\n`); res.end(); };
    const sendError = (msg)   => { res.write(`data: ${JSON.stringify({ error: msg })}\n\n`); res.end(); };

    try {
        if (!process.env.GEMINI_API_KEY) return sendError('GEMINI_API_KEY not configured');

        const systemPrompt = getSystemPromptForRole(role, username);
        const reportText = context?.reportText || null;

        // Smart DB context for streaming too
        let streamDbContext = null;
        if (db) {
            try { streamDbContext = await buildSmartAIContext(message.toLowerCase(), message, role, req.user, db); } catch(_){}
        }
        const streamKb = await _kbContextForUser(role, message);
        if (streamKb) streamDbContext = [streamDbContext, streamKb.text].filter(Boolean).join('\n\n');
        const contextualPrompt = buildAIUserPrompt(message, null, reportText, 50000, streamDbContext);

        const streamModels = ['gemini-2.5-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash-lite', 'gemini-flash-lite-latest'];
        let streamResult = null;
        let usedModel = streamModels[0];
        for (const modelName of streamModels) {
            try {
                const model = genAI.getGenerativeModel({ model: modelName, systemInstruction: systemPrompt });
                try {
                    streamResult = await model.generateContentStream(contextualPrompt);
                } catch (e1) {
                    const d = _gemini429DelayMs(e1);
                    if (!d) throw e1;
                    console.warn(`⏳ Stream ${modelName} 429, retry in ${d}ms`);
                    await new Promise(r => setTimeout(r, d));
                    streamResult = await model.generateContentStream(contextualPrompt);
                }
                usedModel = modelName;
                break;
            } catch (err) {
                const isTransient = err.message.includes('503') || err.message.includes('429') ||
                    err.message.includes('overloaded') || err.message.includes('high demand') ||
                    err.message.includes('404') || err.message.includes('not found') ||
                    err.message.includes('not supported');
                if (!isTransient) {
                    return sendError('Erro ao iniciar stream de IA');
                }
                // transient error — continue loop; if last model, streamResult stays null
                console.warn(`⚠️ Stream model ${modelName} unavailable, trying next...`);
            }
        }

        // If all Gemini models failed transiently, try DeepSeek (non-streaming fallback)
        if (!streamResult) {
            if (process.env.DEEPSEEK_API_KEY) {
                try {
                    console.log('🔄 Stream: falling back to DeepSeek...');
                    const dsText = await _callDeepSeekAI([
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: contextualPrompt }
                    ]);
                    sendChunk(dsText);
                    sendDone({ powered_by: 'DeepSeek Chat (fallback)', timestamp: new Date().toISOString() });
                    console.log(`✅ DeepSeek stream fallback OK: ${dsText.length} chars`);
                    return;
                } catch (dsErr) {
                    console.warn('⚠️ DeepSeek stream fallback failed:', dsErr.message);
                }
            }
            return sendError('Erro ao iniciar stream de IA');
        }

        let fullText = '';
        for await (const chunk of streamResult.stream) {
            const chunkText = chunk.text();
            if (chunkText) {
                fullText += chunkText;
                sendChunk(chunkText);
            }
        }

        _logAiChat(req.user, { question: message, answer: fullText, provider: `Gemini ${usedModel} (stream)`, sources: streamKb ? streamKb.sources : [], via: 'stream', hasReport: !!reportText });
        sendDone({ powered_by: `Google Gemini ${usedModel} (stream)`, timestamp: new Date().toISOString() });
        console.log(`✅ Gemini stream complete: ${fullText.length} chars for ${username}`);

    } catch (err) {
        console.error('❌ AI stream error:', err.message);
        sendError('Erro ao processar mensagem em stream');
    }
});


// This code was replaced with Gemini AI integration above
// Kept as reference for regulation keywords and topics
/*
        // CABOS E POLIAS / ТРОСИ ТА ШКІВИ
        else if (lowerMessage.includes('cabo') || lowerMessage.includes('трос') || 
            lowerMessage.includes('polia') || lowerMessage.includes('шків') ||
            lowerMessage.includes('suspensão') || lowerMessage.includes('підвіс')) {
            response = `⚙️ Cabos e polias / Троси та шківи:\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Mínimo 2 cabos independentes / Мінімум 2 незалежні троси\n` +
                      `• Diâmetro conforme carga / Діаметр згідно навантаження\n` +
                      `• Coeficiente de segurança ≥12 / Коефіцієнт безпеки ≥12\n` +
                      `• Inspeção mensal obrigatória / Огляд щомісяця обов'язковий\n\n` +
                      `📖 Regulamento: Artigo 32.º - Decreto 513/70\n\n` +
                      `⚠️ Violações críticas C1:\n` +
                      `🔴 Cabos com fios partidos >10% / Троси з обривами >10%\n` +
                      `🔴 Desgaste >10% do diâmetro / Знос >10% діаметра\n` +
                      `🔴 Oxidação severa / Сильна корозія\n` +
                      `🔴 Polias desgastadas/rachadas / Шківи зношені/тріснуті\n\n` +
                      `🔧 Substituição: cada 4-6 anos ou quando desgastados\n` +
                      `   Заміна: кожні 4-6 років або при зносі`;
        }
        // MOTOR E FREIO / МОТОР І ГАЛЬМА
        else if (lowerMessage.includes('motor') || lowerMessage.includes('мотор') ||
                 lowerMessage.includes('freio') || lowerMessage.includes('travão') ||
                 lowerMessage.includes('гальм') || lowerMessage.includes('freno')) {
            response = `🔧 Motor e sistema de travagem / Мотор і гальмівна система:\n\n` +
                      `Componentes essenciais / Основні компоненти:\n` +
                      `• Motor elétrico (tração) / Електродвигун (тяга)\n` +
                      `• Freio eletromagnético / Електромагнітне гальмо\n` +
                      `• Redutor de velocidade / Редуктор швидкості\n` +
                      `• Sistema de emergência / Система аварійна\n\n` +
                      `📖 Regulamento: Artigo 28.º - Decreto 513/70\n\n` +
                      `⚠️ Violações críticas C1:\n` +
                      `🔴 Freio não funciona automaticamente / Гальмо не спрацьовує автоматично\n` +
                      `🔴 Motor sem proteção térmica / Мотор без термозахисту\n` +
                      `🔴 Ruído excessivo (>80dB) / Надмірний шум (>80дБ)\n` +
                      `🔴 Aquecimento anormal / Аномальне нагрівання\n\n` +
                      `🔧 Manutenção: lubrificação mensal, verificação trimestral\n` +
                      `   Обслуговування: мастило щомісяця, перевірка щокварталу`;
        }
        // PARA-QUEDAS / ПАРАШУТ
        else if (lowerMessage.includes('para-quedas') || lowerMessage.includes('paraquedas') ||
                 lowerMessage.includes('парашут') || lowerMessage.includes('limitador')) {
            response = `🪂 Para-quedas de segurança / Парашут безпеки:\n\n` +
                      `Função / Функція:\n` +
                      `Bloqueia cabine se velocidade >115% nominal\n` +
                      `Блокує кабіну якщо швидкість >115% номінальної\n\n` +
                      `Componentes / Компоненти:\n` +
                      `• Limitador de velocidade / Обмежувач швидкості\n` +
                      `• Cunhas de travamento / Клини блокування\n` +
                      `• Cabo de acionamento / Трос приводу\n` +
                      `• Sistema de gatilho / Система тригера\n\n` +
                      `📖 Regulamento: Artigo 37.º - Decreto 513/70\n\n` +
                      `⚠️ Violações críticas C1:\n` +
                      `🔴 Para-quedas ausente / Відсутній парашут\n` +
                      `🔴 Não testado nos últimos 5 anos / Не випробуваний 5 років\n` +
                      `🔴 Cabo do limitador partido / Трос обмежувача обірваний\n` +
                      `🔴 Cunhas desgastadas / Клини зношені\n\n` +
                      `🧪 Teste obrigatório: cada 5 anos por entidade certificada\n` +
                      `   Випробування: кожні 5 років сертифікованою організацією`;
        }
        // ILUMINAÇÃO / ОСВІТЛЕННЯ
        else if (lowerMessage.includes('iluminação') || lowerMessage.includes('luz') ||
                 lowerMessage.includes('освітлен') || lowerMessage.includes('світл') ||
                 lowerMessage.includes('emergência')) {
            response = `💡 Iluminação e emergência / Освітлення та аварійне:\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Iluminação normal: ≥50 lux / Нормальне: ≥50 люкс\n` +
                      `• Luz de emergência: ≥5 lux / Аварійне: ≥5 люкс\n` +
                      `• Autonomia bateria: ≥1 hora / Автономія: ≥1 год\n` +
                      `• Ativação automática / Автоматичне увімкнення\n\n` +
                      `📖 Regulamento: Artigo 46.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🟠 C2: Luz emergência não funciona / Аварійне не працює\n` +
                      `🟠 C2: Iluminação <50 lux / Освітлення <50 люкс\n` +
                      `🟡 C3: Lâmpadas queimadas / Лампи перегоріли\n\n` +
                      `🔧 Verificação: teste mensal de luz emergência\n` +
                      `   Перевірка: тест аварійного світла щомісяця`;
        }
        // CASA DE MÁQUINAS / МАШИННЕ ВІДДІЛЕННЯ
        else if (lowerMessage.includes('casa de máquinas') || lowerMessage.includes('casa máquinas') ||
                 lowerMessage.includes('машинн') || lowerMessage.includes('sala motor')) {
            response = `🏠 Casa de máquinas / Машинне відділення:\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Acesso exclusivo pessoal autorizado / Доступ лише персоналу\n` +
                      `• Iluminação adequada (≥200 lux) / Освітлення (≥200 люкс)\n` +
                      `• Ventilação natural/forçada / Вентиляція природна/примусова\n` +
                      `• Altura mínima 2m / Мінімальна висота 2м\n` +
                      `• Extintor de incêndios / Вогнегасник\n\n` +
                      `📖 Regulamento: Artigo 51.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🟠 C2: Acesso não seguro / Небезпечний доступ\n` +
                      `🟠 C2: Sem extintor / Без вогнегасника\n` +
                      `🟠 C2: Ventilação insuficiente / Недостатня вентиляція\n` +
                      `🟡 C3: Sujidade excessiva / Надмірне забруднення\n\n` +
                      `🧹 Limpeza: mensal, organização permanente\n` +
                      `   Прибирання: щомісяця, постійний порядок`;
        }
        // BOTÕES E PAINEL / КНОПКИ ТА ПАНЕЛЬ
        else if (lowerMessage.includes('botão') || lowerMessage.includes('botões') ||
                 lowerMessage.includes('кнопк') || lowerMessage.includes('painel') ||
                 lowerMessage.includes('botoeira') || lowerMessage.includes('панель')) {
            response = `🔘 Botões e painéis / Кнопки та панелі:\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Altura: 0,90m - 1,35m / Висота: 0,90м - 1,35м\n` +
                      `• Botão alarme vermelho / Кнопка тривоги червона\n` +
                      `• Identificação em Braille / Ідентифікація Брайлем\n` +
                      `• Iluminação dos botões / Підсвітка кнопок\n` +
                      `• Números legíveis / Читабельні номери\n\n` +
                      `📖 Regulamento: Artigo 44.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Botão alarme não funciona / Тривога не працює\n` +
                      `🟠 C2: Botões sem identificação / Без ідентифікації\n` +
                      `🟠 C2: Altura inadequada / Неправильна висота\n` +
                      `🟡 C3: Botões desgastados / Зношені кнопки\n\n` +
                      `♿ Acessibilidade: Braille obrigatório desde 2006\n` +
                      `   Доступність: Брайль обов'язковий з 2006`;
        }
        // AMORTECEDORES / АМОРТИЗАТОРИ
        else if (lowerMessage.includes('amortecedor') || lowerMessage.includes('buffer') ||
                 lowerMessage.includes('амортиз') || lowerMessage.includes('poço')) {
            response = `🛡️ Amortecedores e poço / Амортизатори та шахта:\n\n` +
                      `Componentes / Компоненти:\n` +
                      `• Amortecedores na base / Амортизатори в основі\n` +
                      `• Poço (fossa) mínimo 1,2m / Яма мінімум 1,2м\n` +
                      `• Drenagem de água / Дренаж води\n` +
                      `• Acesso para manutenção / Доступ для обслуговування\n\n` +
                      `📖 Regulamento: Artigo 34.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Amortecedores ausentes / Відсутні амортизатори\n` +
                      `🔴 C1: Poço <1m profundidade / Яма <1м глибини\n` +
                      `🟠 C2: Água acumulada no poço / Вода в ямі\n` +
                      `🟠 C2: Amortecedores desgastados / Зношені амортизатори\n\n` +
                      `🔧 Verificação: visual mensal, teste anual\n` +
                      `   Перевірка: візуально щомісяця, тест щороку`;
        }
        // QUADRO ELÉTRICO / ЕЛЕКТРОЩИТ
        else if (lowerMessage.includes('quadro') || lowerMessage.includes('elétrico') ||
                 lowerMessage.includes('електр') || lowerMessage.includes('fusível') ||
                 lowerMessage.includes('disjuntor') || lowerMessage.includes('запобіжн')) {
            response = `⚡ Quadro elétrico / Електричний щит:\n\n` +
                      `Componentes / Компоненти:\n` +
                      `• Disjuntores principais / Головні автомати\n` +
                      `• Proteção diferencial 30mA / Диференційний захист 30мА\n` +
                      `• Fusíveis por circuito / Запобіжники по колах\n` +
                      `• Contactores de potência / Силові контактори\n` +
                      `• Terra de proteção / Захисне заземлення\n\n` +
                      `📖 Regulamento: Artigo 27.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Sem proteção diferencial / Без диференційного захисту\n` +
                      `🔴 C1: Terra ausente/defeituosa / Відсутнє/несправне заземлення\n` +
                      `🟠 C2: Quadro sem identificação / Щит без маркування\n` +
                      `🟠 C2: Cabos expostos / Оголені кабелі\n\n` +
                      `🔧 Manutenção: inspeção trimestral, termografia anual\n` +
                      `   Обслуговування: огляд щоквартал, термографія щороку`;
        }
        // SOBRECARGA / ПЕРЕВАНТАЖЕННЯ
        else if (lowerMessage.includes('sobrecarga') || lowerMessage.includes('carga') ||
                 lowerMessage.includes('перевантаж') || lowerMessage.includes('peso') ||
                 lowerMessage.includes('capacidade') || lowerMessage.includes('kg')) {
            response = `⚖️ Sobrecarga e capacidade / Перевантаження та вантажність:\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Placa de carga visível / Табличка вантажності видима\n` +
                      `• Alarme sonoro >110% / Звуковий сигнал >110%\n` +
                      `• Bloqueio portas >125% / Блокування дверей >125%\n` +
                      `• Pessoas: 80kg cada / Люди: 80кг кожен\n\n` +
                      `Exemplos / Приклади:\n` +
                      `• 450kg = 6 pessoas / 6 осіб\n` +
                      `• 630kg = 8 pessoas / 8 осіб\n` +
                      `• 1000kg = 13 pessoas / 13 осіб\n\n` +
                      `📖 Regulamento: Artigo 41.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Sem alarme sobrecarga / Без сигналу перевантаження\n` +
                      `🟠 C2: Placa de carga ilegível / Табличка нечитабельна\n` +
                      `🟠 C2: Alarme não funciona / Сигнал не працює\n\n` +
                      `⚠️ NUNCA ultrapassar capacidade - risco colapso cabos!\n` +
                      `   НІКОЛИ не перевищувати вантажність - ризик обриву!`;
        }
        // TELEFONE/INTERFONE / ТЕЛЕФОН/ДОМОФОН
        else if (lowerMessage.includes('telefone') || lowerMessage.includes('interfone') ||
                 lowerMessage.includes('телефон') || lowerMessage.includes('домофон') ||
                 lowerMessage.includes('alarme') || lowerMessage.includes('тривог')) {
            response = `📞 Telefone e alarme / Телефон та тривога:\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Comunicação bidirecional / Двостороннє спілкування\n` +
                      `• Funciona sem energia / Працює без електрики\n` +
                      `• Botão alarme vermelho / Кнопка червона\n` +
                      `• Ligação 24/7 à central / Зв'язок 24/7 з диспетчером\n` +
                      `• Identificação automática da cabine / Авто-ідентифікація кабіни\n\n` +
                      `📖 Regulamento: Artigo 48.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Telefone não funciona / Телефон не працює\n` +
                      `🔴 C1: Sem resposta da central / Диспетчер не відповідає\n` +
                      `🟠 C2: Botão alarme defeituoso / Кнопка тривоги несправна\n` +
                      `🟠 C2: Comunicação intermitente / Переривчастий зв'язок\n\n` +
                      `🧪 Teste obrigatório: semanal (registro em livro)\n` +
                      `   Випробування: щотижня (запис у журналі)`;
        }
        // NIVELAMENTO / ВИРІВНЮВАННЯ
        else if (lowerMessage.includes('nivelamento') || lowerMessage.includes('nível') ||
                 lowerMessage.includes('вирівнюван') || lowerMessage.includes('рівн') ||
                 lowerMessage.includes('desnível')) {
            response = `📏 Nivelamento de portas / Вирівнювання дверей:\n\n` +
                      `Tolerância / Допуск:\n` +
                      `• Máximo: ±20mm (2cm) / Максимум: ±20мм (2см)\n` +
                      `• Ideal: ±10mm (1cm) / Ідеально: ±10мм (1см)\n` +
                      `• Precisão: ±5mm elevadores novos / Точність: ±5мм нові ліфти\n\n` +
                      `Causas desnivelamento / Причини нерівності:\n` +
                      `• Desgaste dos cabos / Знос тросів\n` +
                      `• Freio mal ajustado / Погано налаштоване гальмо\n` +
                      `• Encoder desregulado / Розрегульований енкодер\n` +
                      `• Variação de carga / Зміна навантаження\n\n` +
                      `📖 Regulamento: Artigo 42.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Desnível >30mm / Нерівність >30мм\n` +
                      `🟠 C2: Desnível 20-30mm / Нерівність 20-30мм\n` +
                      `🟡 C3: Desnível 15-20mm / Нерівність 15-20мм\n\n` +
                      `🔧 Ajuste: regulação mensal, recalibração anual\n` +
                      `   Налаштування: регулювання щомісяця, калібрування щороку`;
        }
        // Check for door queries
        else if (lowerMessage.includes('porta') || lowerMessage.includes('batente') ||
            lowerMessage.includes('дверей') || lowerMessage.includes('двері') || 
            lowerMessage.includes('дверц') || lowerMessage.includes('fechadura')) {
            response = `🚪 Portas de elevador / Двері ліфта:\n\n` +
                      `Requisitos obrigatórios / Обов'язкові вимоги:\n` +
                      `✅ Fechamento automático / Автоматичне замикання\n` +
                      `✅ Sensores de segurança / Датчики безпеки\n` +
                      `✅ Não abrem fora do nível / Не відкриваються поза рівнем\n` +
                      `✅ Sistema de bloqueio / Система блокування\n\n` +
                      `📖 Regulamento: Artigo 23.º - Decreto 513/70\n\n` +
                      `⚠️ Violações críticas C1:\n` +
                      `🔴 Porta abre quando cabine está entre andares\n` +
                      `   Двері відкриваються між поверхами\n` +
                      `🔴 Fechadura mecânica defeituosa\n` +
                      `   Механічний замок несправний\n` +
                      `🔴 Sem sensores de reencravamento\n` +
                      `   Без датчиків повторного замикання\n` +
                      `🔴 Possível forçar abertura manualmente\n` +
                      `   Можна відкрити силою\n\n` +
                      `💡 Batente de porta: deve ter proteção anti-esmagamento\n` +
                      `   Дверний косяк: має бути захист від защемлення`;
        }
        // Check for regulations queries
        else if (lowerMessage.includes('regulament') || lowerMessage.includes('lei') || 
            lowerMessage.includes('norma') || lowerMessage.includes('artigo') ||
            lowerMessage.includes('закон') || lowerMessage.includes('регламент') ||
            lowerMessage.includes('норм') || lowerMessage.includes('правил') ||
            lowerMessage.includes('decreto')) {
            
            // Search for specific article if mentioned
            let specificArticle = null;
            const articleMatch = lowerMessage.match(/artigo?\s*(\d+)/i) || lowerMessage.match(/art\.?\s*(\d+)/i);
            
            if (articleMatch) {
                const articleNum = articleMatch[1];
                // Search in regulations database
                for (const reg of portugueseRegulations.regulations) {
                    if (reg.inspection_points) {
                        const point = reg.inspection_points.find(p => 
                            p.article && p.article.includes(articleNum)
                        );
                        if (point) {
                            specificArticle = {
                                regulation: `${reg.number} - ${reg.title}`,
                                article: point.article,
                                requirement: point.requirement,
                                description: point.description,
                                explanation: point.client_explanation,
                                violations: point.common_violations,
                                officialSource: reg.official_source || null
                            };
                            break;
                        }
                    }
                }
            }
            
            if (specificArticle) {
                response = `📖 ${specificArticle.article} - ${specificArticle.regulation}\n\n` +
                          `**${specificArticle.requirement}**\n\n` +
                          `${specificArticle.description}\n\n` +
                          `💡 Para clientes / Для клієнтів:\n${specificArticle.explanation}\n\n` +
                          `⚠️ Violações comuns / Типові порушення:\n` +
                          specificArticle.violations.map(v => `❌ ${v}`).join('\n');
                
                // Add official source link
                if (specificArticle.officialSource) {
                    response += `\n\n📜 **Офіційний текст закону / Texto oficial:**\n` +
                               `${specificArticle.officialSource}`;
                }
            } else {
                // General response with all regulations
                const regList = portugueseRegulations.regulations.map(r => {
                    let line = `• **${r.number}** (${r.date.split('-')[0]}) - ${r.title}`;
                    if (r.official_source) {
                        line += `\n  📜 [Texto oficial](${r.official_source})`;
                    }
                    return line;
                }).join('\n\n');
                
                response = `📚 Regulamentação portuguesa / Португальські регламенти:\n\n` +
                          `Total de ${portugueseRegulations.regulations.length} regulamentos na base:\n\n` +
                          `${regList}\n\n` +
                          `📖 Base de dados atualizada: ${portugueseRegulations.metadata.last_updated}\n\n` +
                          `💡 Para pesquisar artigo específico, pergunte:\n` +
                          `"Artigo 23 decreto 513" ou "art 14"\n` +
                          `Для пошуку конкретної статті запитайте:\n` +
                          `"Artigo 23" або "art 14"`;
            }
        }
        // Check for inspection queries
        else if (lowerMessage.includes('inspe') || lowerMessage.includes('vistoria') ||
                 lowerMessage.includes('інспекц') || lowerMessage.includes('перевір') ||
                 lowerMessage.includes('огляд')) {
            response = `🔍 Sobre inspeções / Про інспекції:\n\n` +
                      `As inspeções periódicas são obrigatórias:\n` +
                      `Періодичні інспекції обов'язкові:\n` +
                      `• Elevadores novos / Нові ліфти: 6 meses / через 6 місяців\n` +
                      `• Elevadores existentes / Існуючі: Anual / Щорічно\n` +
                      `• Elevadores antigos (>15 anos) / Старі (>15 років): Semestral / Раз на півроку\n\n` +
                      `O que é verificado / Що перевіряється:\n` +
                      `✓ Dispositivos de segurança / Пристрої безпеки\n` +
                      `✓ Estado das portas / Стан дверей\n` +
                      `✓ Sistema de travagem / Система гальмування\n` +
                      `✓ Cabos e polias / Троси та ролики\n` +
                      `✓ Documentação técnica / Технічна документація`;
        }
        // Check for safety queries
        else if (lowerMessage.includes('segur') || lowerMessage.includes('acident') || 
                 lowerMessage.includes('risco') || lowerMessage.includes('безпек') ||
                 lowerMessage.includes('небезпек') || lowerMessage.includes('ризик') ||
                 lowerMessage.includes('аварі')) {
            response = `⚠️ Sobre segurança / Про безпеку:\n\n` +
                      `Principais riscos / Головні ризики:\n` +
                      `🔴 Críticos / Критичні (C1):\n` +
                      `• Portas sem sensores / Двері без датчиків безпеки\n` +
                      `• Sistema de travagem deficiente / Дефектна система гальмування\n` +
                      `• Ausência de pára-quedas / Відсутність парашута\n\n` +
                      `🟠 Moderados / Середні (C2):\n` +
                      `• Manutenção atrasada / Прострочене обслуговування\n` +
                      `• Documentação incompleta / Неповна документація\n` +
                      `• Iluminação inadequada / Недостатнє освітлення\n\n` +
                      `🟡 Leves / Легкі (C3):\n` +
                      `• Sinalização faltando / Відсутня сигналізація\n` +
                      `• Pequenos desgastes / Незначний знос`;
        }
        // Check for maintenance queries
        else if (lowerMessage.includes('manutenç') || lowerMessage.includes('manutençao') ||
                 lowerMessage.includes('обслуго') || lowerMessage.includes('обслужив') ||
                 lowerMessage.includes('ремонт') || lowerMessage.includes('то ')) {
            response = `🔧 Sobre manutenção / Про обслуговування:\n\n` +
                      `Manutenção preventiva obrigatória:\n` +
                      `Профілактичне обслуговування обов'язкове:\n` +
                      `• Frequência / Частота: Mensal / Щомісяця\n` +
                      `• Empresa / Компанія: Certificada / Сертифікована\n` +
                      `• Documentação / Документація: Registo obrigatório / Обов'язковий реєстр\n\n` +
                      `Itens verificados / Що перевіряється:\n` +
                      `✓ Lubrificação / Мастило компонентів\n` +
                      `✓ Ajuste de portas / Налаштування дверей\n` +
                      `✓ Teste de segurança / Тест пристроїв безпеки\n` +
                      `✓ Verificação de cabos / Перевірка тросів\n` +
                      `✓ Limpeza casa de máquinas / Чистка машинного відділення`;
        }
        // Check for ventilation queries
        else if (lowerMessage.includes('ventil') || lowerMessage.includes('вентиляц') ||
                 lowerMessage.includes('повітр') || lowerMessage.includes('провітр')) {
            response = `🌬️ Sobre ventilação / Про вентиляцію:\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Mínimo 1% da área da cabine\n` +
                      `  Мінімум 1% від площі кабіни\n` +
                      `• Ventilação natural ou forçada\n` +
                      `  Природна або примусова вентиляція\n` +
                      `• Grelhas não devem estar bloqueadas\n` +
                      `  Гратки не повинні бути заблоковані\n\n` +
                      `📖 Regulamento / Регламент: Artigo 45.º - Decreto 513/70\n\n` +
                      `Violações comuns / Типові порушення:\n` +
                      `❌ Ventilação bloqueada / Заблокована\n` +
                      `❌ Grelhas ausentes / Відсутні гратки\n` +
                      `❌ Área <1% / Площа <1%`;
        }
        // Check for emergency/stuck queries
        else if (lowerMessage.includes('зупини') || lowerMessage.includes('застря') ||
                 lowerMessage.includes('аварій') || lowerMessage.includes('між поверх') ||
                 lowerMessage.includes('parad') || lowerMessage.includes('pres')) {
            response = `🆘 Se o elevador parar / Якщо ліфт зупинився:\n\n` +
                      `1️⃣ Pressione o botão de alarme 🔔 / Натисніть кнопку тривоги\n` +
                      `2️⃣ Ligue para o operador (número na placa) / Зателефонуйте диспетчеру\n` +
                      `3️⃣ NÃO tente sair sozinho! / НЕ намагайтесь вийти самостійно!\n` +
                      `4️⃣ Mantenha a calma - há ventilação / Зберігайте спокій - є вентиляція\n` +
                      `5️⃣ Aguarde o técnico / Чекайте на техніка\n\n` +
                      `⏱️ Tempo máximo de espera / Максимальний час: 30 minutos / хвилин\n\n` +
                      `❌ PROIBIDO / ЗАБОРОНЕНО:\n` +
                      `• Forçar portas / Відкривати двері силою\n` +
                      `• Sair pelo teto / Вилазити через люк\n` +
                      `• Pular na cabine / Стрибати в кабіні`;
        }
        // Check for documents queries
        else if (lowerMessage.includes('document') || lowerMessage.includes('докумен') ||
                 lowerMessage.includes('папер') || lowerMessage.includes('які потрібн')) {
            response = `📄 Documentos para inspeção / Документи для інспекції:\n\n` +
                      `Documentos obrigatórios / Обов'язкові документи:\n` +
                      `✓ Passaporte técnico / Технічний паспорт ліфта\n` +
                      `✓ Livro de registos de manutenção / Книга реєстрації обслуговування\n` +
                      `✓ Certificados de componentes de segurança / Сертифікати безпеки\n` +
                      `✓ Relatórios de inspeções anteriores / Попередні звіти інспекцій\n` +
                      `✓ Contrato de manutenção / Договір на обслуговування\n` +
                      `✓ Protocolos de testes / Протоколи випробувань\n\n` +
                      `📖 Regulamento / Регламент: Artigo 62.º - Decreto 513/70\n\n` +
                      `⚠️ Sem estes documentos a inspeção pode ser recusada!\n` +
                      `Без цих документів інспекція може відмовити!`;
        }
        // Check for deadline/time queries
        else if (lowerMessage.includes('термін') || lowerMessage.includes('скільки часу') ||
                 lowerMessage.includes('коли') || lowerMessage.includes('prazo') ||
                 lowerMessage.includes('c1') || lowerMessage.includes('c2') || lowerMessage.includes('c3')) {
            response = `⏰ Prazos de correção / Терміни усунення порушень:\n\n` +
                      `🔴 C1 - Críticos / Критичні:\n` +
                      `• Prazo / Термін: IMEDIATO / НЕГАЙНО\n` +
                      `• Ação / Дія: Parar operação / Зупинити експлуатацію\n` +
                      `• Consequências / Наслідки: Multa + responsabilidade criminal\n` +
                      `  Штраф + кримінальна відповідальність\n\n` +
                      `🟠 C2 - Moderados / Середні:\n` +
                      `• Prazo / Термін: 30 dias / днів\n` +
                      `• Ação / Дія: Corrigir até próxima inspeção / До наступної інспекції\n\n` +
                      `🟡 C3 - Leves / Легкі:\n` +
                      `• Prazo / Термін: 90 dias / днів\n` +
                      `• Ação / Дія: Corrigir quando possível / Виправити при можливості\n\n` +
                      `📖 Fonte / Джерело: Decreto 320/2002`;
        }
        // Check for cost queries
        else if (lowerMessage.includes('custo') || lowerMessage.includes('preço') || 
                 lowerMessage.includes('valor') || lowerMessage.includes('ціна') ||
                 lowerMessage.includes('вартість') || lowerMessage.includes('скільки коштує')) {
            response = `💰 Custos estimados / Орієнтовна вартість:\n\n` +
                      `Manutenção regular / Регулярне обслуговування:\n` +
                      `• Mensal / Щомісяця: €50-150\n` +
                      `• Anual / Щорічно: €600-1.800\n\n` +
                      `Inspeções / Інспекції:\n` +
                      `• Inspeção periódica / Планова: €150-300\n` +
                      `• Inspeção extraordinária / Позапланова: €200-400\n\n` +
                      `Reparações comuns / Типові ремонти:\n` +
                      `• Troca de portas / Заміна дверей: €500-2.000\n` +
                      `• Sistema de segurança / Система безпеки: €1.000-5.000\n` +
                      `• Modernização completa / Повна модернізація: €15.000-40.000`;
        }
        // GUIAS E SAPATAS / НАПРАВЛЯЮЧІ ТА ЧЕРЕВИКИ
        else if (lowerMessage.includes('guia') || lowerMessage.includes('направля') ||
                 lowerMessage.includes('sapata') || lowerMessage.includes('черевик') ||
                 lowerMessage.includes('corrediça')) {
            response = `🛤️ Guias e sapatas / Направляючі та черевики:\n\n` +
                      `Componentes / Компоненти:\n` +
                      `• Guias metálicas verticais / Металеві вертикальні направляючі\n` +
                      `• Sapatas deslizantes / Ковзні черевики\n` +
                      `• Roletes de guiamento / Ролики керування\n` +
                      `• Lubrificação das guias / Мастило направляючих\n\n` +
                      `📖 Regulamento: Artigo 33.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Guias deformadas/tortas / Направляючі деформовані\n` +
                      `🟠 C2: Sapatas desgastadas >50% / Черевики зношені >50%\n` +
                      `🟠 C2: Sem lubrificação / Без мастила\n` +
                      `🟡 C3: Ruído excessivo / Надмірний шум\n\n` +
                      `🔧 Lubrificação: mensal, inspeção trimestral\n` +
                      `   Мастило: щомісяця, огляд щокварталу`;
        }
        // CONTRAPESO / ПРОТИВАГА
        else if (lowerMessage.includes('contrapeso') || lowerMessage.includes('противаг') ||
                 lowerMessage.includes('balanceamento')) {
            response = `⚖️ Contrapeso / Противага:\n\n` +
                      `Função / Функція:\n` +
                      `Balanceia peso da cabine + 40-50% carga\n` +
                      `Балансує вагу кабіни + 40-50% навантаження\n\n` +
                      `Requisitos / Вимоги:\n` +
                      `• Massa calculada precisamente / Маса розрахована точно\n` +
                      `• Blocos fixos com segurança / Блоки надійно закріплені\n` +
                      `• Cabos independentes / Незалежні троси\n` +
                      `• Proteção contra queda / Захист від падіння\n\n` +
                      `📖 Regulamento: Artigo 35.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Blocos soltos / Блоки розкріплені\n` +
                      `🔴 C1: Cabos com desgaste / Троси зношені\n` +
                      `🟠 C2: Balanceamento incorreto / Невірне балансування\n\n` +
                      `🔧 Verificação: inspeção visual mensal\n` +
                      `   Перевірка: візуальний огляд щомісяця`;
        }
        // SENSOR / ДАТЧИК
        else if (lowerMessage.includes('sensor') || lowerMessage.includes('датчик') ||
                 lowerMessage.includes('fotocélula') || lowerMessage.includes('фотоелемент')) {
            response = `👁️ Sensores de segurança / Датчики безпеки:\n\n` +
                      `Tipos / Типи:\n` +
                      `• Fotocélulas nas portas / Фотоелементи на дверях\n` +
                      `• Sensor de sobrecarga / Датчик перевантаження\n` +
                      `• Sensor de velocidade / Датчик швидкості\n` +
                      `• Sensores de posição / Датчики положення\n` +
                      `• Detector de fumaça / Детектор диму\n\n` +
                      `📖 Regulamento: Artigo 40.º - Decreto 513/70\n\n` +
                      `⚠️ Violações:\n` +
                      `🔴 C1: Fotocélulas não funcionam / Фотоелементи не працюють\n` +
                      `🔴 C1: Sensor sobrecarga ausente / Датчик перевантаження відсутній\n` +
                      `🟠 C2: Sensores sujos/desalinhados / Датчики брудні/не вирівняні\n\n` +
                      `🧪 Teste: semanal (fotocélulas), mensal (outros)\n` +
                      `   Випробування: щотижня (фотоелементи), щомісяця (інші)`;
        }
        // VELOCIDADE / ШВИДКІСТЬ
        else if (lowerMessage.includes('velocidade') || lowerMessage.includes('швидкість') ||
                 lowerMessage.includes('rápido') || lowerMessage.includes('lento') ||
                 lowerMessage.includes('m/s')) {
            response = `🚀 Velocidade do elevador / Швидкість ліфта:\n\n` +
                      `Categorias / Категорії:\n` +
                      `• Lento: 0,5-1,0 m/s / Повільний: 0,5-1,0 м/с\n` +
                      `• Normal: 1,0-2,5 m/s / Нормальний: 1,0-2,5 м/с\n` +
                      `• Rápido: 2,5-6,0 m/s / Швидкий: 2,5-6,0 м/с\n` +
                      `• Alta velocidade: >6,0 m/s / Висока швидкість: >6,0 м/с\n\n` +
                      `Limites / Обмеження:\n` +
                      `• Residencial: máx 1,6 m/s / Житловий: макс 1,6 м/с\n` +
                      `• Comercial: máx 4,0 m/s / Комерційний: макс 4,0 м/с\n\n` +
                      `📖 Regulamento: Artigo 29.º - Decreto 513/70\n\n` +
                      `⚠️ Problemas:\n` +
                      `• Velocidade irregular → verificar motor/encoder\n` +
                      `  Нерівномірна швидкість → перевірити мотор/енкодер\n` +
                      `• Muito rápido → perigo! Ajustar limitador\n` +
                      `  Занадто швидко → небезпека! Налаштувати обмежувач`;
        }
        // MODERNIZAÇÃO / МОДЕРНІЗАЦІЯ
        else if (lowerMessage.includes('modernização') || lowerMessage.includes('модерніз') ||
                 lowerMessage.includes('atualização') || lowerMessage.includes('оновлен') ||
                 lowerMessage.includes('retrofit')) {
            response = `🔄 Modernização de elevadores / Модернізація ліфтів:\n\n` +
                      `Quando necessário / Коли потрібно:\n` +
                      `• Elevador >20 anos / Ліфт >20 років\n` +
                      `• Peças descontinuadas / Запчастини знятті з виробництва\n` +
                      `• Múltiplas falhas C1 / Багато порушень C1\n` +
                      `• Consumo energético alto / Високе споживання енергії\n\n` +
                      `Componentes modernizados / Модернізовані компоненти:\n` +
                      `• Motor inversor (economia 40%) / Інверторний двигун (економія 40%)\n` +
                      `• Painel touchscreen / Панель сенсорна\n` +
                      `• Portas automáticas / Автоматичні двері\n` +
                      `• LED iluminação / LED освітлення\n` +
                      `• Sistema segurança digital / Цифрова система безпеки\n\n` +
                      `💰 Custo / Вартість:\n` +
                      `• Parcial: €8.000-15.000 / Часткова\n` +
                      `• Completa: €20.000-50.000 / Повна\n\n` +
                      `⏱️ Prazo: 2-4 semanas / Термін: 2-4 тижні`;
        }
        // RUÍDO / ШУМ
        else if (lowerMessage.includes('ruído') || lowerMessage.includes('barulho') ||
                 lowerMessage.includes('шум') || lowerMessage.includes('som') ||
                 lowerMessage.includes('vibração')) {
            response = `🔊 Ruído e vibrações / Шум та вібрації:\n\n` +
                      `Limites legais / Законні обмеження:\n` +
                      `• Cabine em movimento: <55 dB / Кабіна в русі: <55 дБ\n` +
                      `• Casa de máquinas: <75 dB / Машинне відділення: <75 дБ\n` +
                      `• Período noturno (22h-7h): <40 dB / Нічний період: <40 дБ\n\n` +
                      `Causas comuns / Поширені причини:\n` +
                      `• Guias desalinhadas / Направляючі не вирівняні\n` +
                      `• Rolamentos desgastados / Підшипники зношені\n` +
                      `• Motor desbalanceado / Мотор розбалансований\n` +
                      `• Falta de lubrificação / Відсутнє мастило\n\n` +
                      `📖 Regulamento: Artigo 52.º - Decreto 513/70\n\n` +
                      `⚠️ Ação:\n` +
                      `🟠 C2: Ruído >65 dB / Шум >65 дБ\n` +
                      `🟡 C3: Ruído 55-65 dB / Шум 55-65 дБ\n\n` +
                      `🔧 Solução: lubrificação, alinhamento, substituição peças\n` +
                      `   Рішення: мастило, вирівнювання, заміна деталей`;
        }
        // CERTIFICADO / СЕРТИФІКАТ
        else if (lowerMessage.includes('certificado') || lowerMessage.includes('сертифікат') ||
                 lowerMessage.includes('licença') || lowerMessage.includes('ліцензі') ||
                 lowerMessage.includes('homologação')) {
            response = `📜 Certificados e licenças / Сертифікати та ліцензії:\n\n` +
                      `Documentos obrigatórios / Обов'язкові документи:\n` +
                      `• Livro de Registo / Книга реєстрації (sempre na cabine / завжди в кабіні)\n` +
                      `• Certificado de conformidade / Сертифікат відповідності\n` +
                      `• Relatório inspeção periódica / Звіт періодичної інспекції\n` +
                      `• Certificados componentes segurança / Сертифікати безпеки\n` +
                      `• Contrato manutenção válido / Договір обслуговування дійсний\n\n` +
                      `📖 Regulamento: Artigo 62.º - Decreto 513/70\n\n` +
                      `Renovações / Поновлення:\n` +
                      `• Inspeção periódica: anual / Періодична інспекція: щорічно\n` +
                      `• Teste para-quedas: 5 anos / Випробування парашута: 5 років\n` +
                      `• Manutenção: mensal / Обслуговування: щомісяця\n\n` +
                      `⚠️ Sem documentos válidos:\n` +
                      `🔴 Proibido usar elevador! / Заборонено користуватись ліфтом!\n\n` +
                      `💰 Multas: €500-5.000 por falta documentação\n` +
                      `   Штрафи: €500-5.000 за відсутність документів`;
        }
        // Default helpful response (PT + UA)
        else {
            response = `👋 Olá! Sou o assistente FestLift. / Вітаю! Я AI Асистент FestLift.\n\n` +
                      `Posso ajudar com / Можу допомогти з:\n` +
                      `📚 Regulamentação portuguesa / Португальські регламенти\n` +
                      `🔍 Informações sobre inspeções / Інформація про інспекції\n` +
                      `⚠️ Questões de segurança / Питання безпеки\n` +
                      `🔧 Manutenção preventiva / Профілактичне обслуговування\n` +
                      `💰 Estimativas de custos / Орієнтовна вартість\n\n` +
                      `Sua pergunta / Ваше питання: "${message}"\n\n` +
                      `💡 Pergunte sobre / Запитайте про:\n` +
                      `🚪 Portas e batentes / Двері та косяки\n` +
                      `⚙️ Cabos, polias, motor / Троси, шківи, мотор\n` +
                      `🪂 Para-quedas, freios / Парашут, гальма\n` +
                      `💡 Iluminação, ventilação / Освітлення, вентиляція\n` +
                      `📞 Telefone, alarme / Телефон, тривога\n` +
                      `⚖️ Sobrecarga, nivelamento / Перевантаження, вирівнювання\n` +
                      `🔊 Ruído, vibrações / Шум, вібрації\n` +
                      `🔧 Manutenção, modernização / Обслуговування, модернізація\n` +
                      `📜 Certificados, documentos / Сертифікати, документи\n` +
                      `💰 Custos e prazos / Вартість та терміни`;
        }
*/
// End of archived keyword-based responses

// AI Consult endpoint (alias for chat for legal questions)
app.post('/api/ai/consult', authenticateToken, async (req, res) => {
    try {
        const { question } = req.body;
        
        if (!question) {
            return res.status(400).json({
                success: false,
                message: 'Question is required'
            });
        }

        console.log('⚖️ Legal consult:', question, 'from', req.user.username);

        // Use same logic as chat
        let answer = '';
        const lowerQuestion = question.toLowerCase();

        // Legal-specific responses
        if (lowerQuestion.includes('responsabilid') || lowerQuestion.includes('culpa')) {
            answer = `⚖️ Responsabilidades Legais:\n\n` +
                    `O proprietário do elevador é legalmente responsável por:\n` +
                    `• Manutenção regular (mensal)\n` +
                    `• Inspeções periódicas obrigatórias\n` +
                    `• Documentação técnica atualizada\n` +
                    `• Segurança dos utilizadores\n\n` +
                    `Em caso de acidente:\n` +
                    `🔴 Responsabilidade Civil - Indemnizações\n` +
                    `🔴 Responsabilidade Criminal - Se houver negligência\n` +
                    `🔴 Coimas Administrativas - €500 a €50.000\n\n` +
                    `Recomendação: Manter seguro de responsabilidade civil.`;
        }
        else if (lowerQuestion.includes('coima') || lowerQuestion.includes('multa') || 
                 lowerQuestion.includes('penalid')) {
            answer = `💰 Coimas e Penalidades:\n\n` +
                    `Não conformidades C1 (Críticas):\n` +
                    `• Coima: €5.000 - €50.000\n` +
                    `• Interdição imediata do elevador\n` +
                    `• Possível processo criminal\n\n` +
                    `Não conformidades C2 (Moderadas):\n` +
                    `• Coima: €500 - €5.000\n` +
                    `• Prazo: Indicado no relatório do inspetor\n` +
                    `• ⚠️ Despacho 17/2022 (2 anos) REVOGADO em 24/09/2024\n\n` +
                    `Não conformidades C3 (Leves):\n` +
                    `• Advertência ou coima: €100 - €500\n` +
                    `• Prazo para correção: 90 dias\n\n` +
                    `Falta de inspeção:\n` +
                    `• Coima: €1.000 - €10.000\n` +
                    `• Elevador pode ser interditado`;
        }
        else if (lowerQuestion.includes('prazo') || lowerQuestion.includes('tempo')) {
            answer = `⏰ Prazos Legais:\n\n` +
                    `Inspeções:\n` +
                    `• Elevadores novos: 6 meses após instalação\n` +
                    `• Elevadores normais: Anualmente\n` +
                    `• Elevadores >15 anos: Semestralmente\n\n` +
                    `Correções após inspeção:\n` +
                    `• C1 (Crítico): Imediato (0-7 dias)\n` +
                    `• C2 (Moderado): Prazo indicado no relatório do inspetor\n` +
                    `• C3 (Leve): Até próxima inspeção periódica\n` +
                    `• ⚠️ Despacho 17/2022 REVOGADO pelo 27/2024\n\n` +
                    `Manutenção:\n` +
                    `• Preventiva: Mensal obrigatório\n` +
                    `• Registo: Manter por 5 anos`;
        }
        else {
            // Fallback to general AI chat response
            const aiResult = await callMainAI(question, req.user.role, req.user.username);
            answer = aiResult.response;
        }

        res.json({
            success: true,
            data: {
                answer,
                question,
                timestamp: new Date().toISOString(),
                sources: ['Decreto-Lei 320/2002']
            }
        });

    } catch (error) {
        console.error('❌ AI consult error:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao processar consulta'
        });
    }
});

// ═══════════════════════════════════════════════════════════
// 🤖 AI KNOWLEDGE BASE - Portuguese Laws Q&A
// ═══════════════════════════════════════════════════════════
// NEW: Advanced legal consultation with 12 Portuguese laws
const AIKnowledgeBase = require('./services/ai-knowledge-base');

app.post('/api/ai/law-question', authenticateToken, async (req, res) => {
    try {
        const { question } = req.body;
        
        if (!question) {
            return res.status(400).json({
                success: false,
                message: 'Pergunta é obrigatória'
            });
        }

        console.log('⚖️ Law question:', question, 'from', req.user.username);

        // Load and query AI knowledge base
        // Mesmo pipeline fundamentado do chat (artigos verificados + regras), sem respostas antigas hardcoded
        const guestAI = require('./services/guest-ai');
        const ctx = await guestAI.buildContext(db, String(question));
        const prompt = guestAI.buildSiteChatPrompt(String(question), ctx, []);
        const answerText = _cleanSiteReply(await _callGuestAI(prompt, { temperature: 0.2 }));

        res.json({
            success: true,
            data: {
                question,
                answer: answerText,
                confidence: ctx.sources && ctx.sources.length ? 'grounded' : 'low',
                sources: ctx.sources || [],
                timestamp: new Date().toISOString()
            }
        });

    } catch (error) {
        console.error('❌ AI law question error:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao processar pergunta legal: ' + error.message
        });
    }
});

// Get all regulations
app.get('/api/ai/regulations', authenticateToken, async (req, res) => {
    try {
        console.log('📚 Regulations request from', req.user.username);
        
        res.json({
            success: true,
            data: {
                regulations: portugueseRegulations.regulations,
                metadata: portugueseRegulations.metadata,
                total: portugueseRegulations.regulations.length
            }
        });
    } catch (error) {
        console.error('❌ Regulations error:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar regulamentações'
        });
    }
});

// Search regulations
app.get('/api/ai/regulations/search', authenticateToken, async (req, res) => {
    try {
        const { q } = req.query;
        
        if (!q) {
            return res.status(400).json({
                success: false,
                message: 'Search query required'
            });
        }

        console.log('🔍 Regulation search:', q, 'from', req.user.username);

        const query = q.toLowerCase();
        const results = portugueseRegulations.regulations.filter(reg => {
            return reg.title.toLowerCase().includes(query) ||
                   reg.summary.toLowerCase().includes(query) ||
                   reg.number.toLowerCase().includes(query) ||
                   reg.scope.some(s => s.toLowerCase().includes(query));
        });

        res.json({
            success: true,
            data: {
                results,
                query: q,
                total: results.length
            }
        });

    } catch (error) {
        console.error('❌ Regulation search error:', error);
        res.status(500).json({
            success: false,
            message: 'Erro na pesquisa'
        });
    }
});

// Get specific regulation by ID
app.get('/api/ai/regulations/:id', authenticateToken, async (req, res) => {
    try {
        const { id } = req.params;
        
        const regulation = portugueseRegulations.regulations.find(r => r.id === id);
        
        if (!regulation) {
            return res.status(404).json({
                success: false,
                message: 'Regulamento não encontrado'
            });
        }

        res.json({
            success: true,
            data: regulation
        });

    } catch (error) {
        console.error('❌ Regulation fetch error:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao carregar regulamento'
        });
    }
});

// ═══════════════════════════════════════════════════════════
// 🔌 BACKEND API ROUTES - Підключення всіх маршрутів
// ═══════════════════════════════════════════════════════════

// 🐞 Client error reports (browser window.onerror / failed fetch) — тільки запис, без побічних ефектів
const clientErrorLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, keyGenerator: cfAwareKey, standardHeaders: true, legacyHeaders: false, message: { success: false } });
app.post('/api/client-errors', clientErrorLimiter, (req, res) => {
    res.status(204).end();
    try {
        const act = require('./backend/utils/activityLog');
        const b = req.body || {};
        let u = {};
        const h = req.headers['authorization'];
        if (h) { try { u = jwt.verify(h.split(' ')[1], process.env.JWT_SECRET) || {}; } catch (_) {} }
        act.recordClientError({
            userId: u.id ? String(u.id) : null,
            role: u.role || null,
            type: act.scrub(b.type, 20),
            message: act.scrub(b.message, 500),
            page: act.scrub(b.page, 200),
            source: act.scrub(b.source, 200),
            line: Number(b.line) || null,
            status: Number(b.status) || null,
            url: act.scrub(b.url, 200),
            ua: act.scrub(req.headers['user-agent'], 200),
            ip: req.headers['cf-connecting-ip'] || req.ip
        }).catch(() => {});
    } catch (_) {}
});

// 🔐 Auth Routes (login, register, profile) + User Management
const authRoutes = require('./backend/routes/authRoutes');
app.use('/api/auth/login', loginLimiter);             // захист від brute-force
app.use('/api/auth/register', loginLimiter);          // захист від brute-force
app.use('/api/auth/refresh', refreshLimiter);         // захист від token-refresh abuse
app.use('/api/auth/forgot-password', forgotPasswordLimiter); // захист від email spam
app.use('/api/auth/reset-password', forgotPasswordLimiter);  // захист від token-submission abuse
app.use('/api/auth', authRoutes);
// ⚠️ NÃO montar authRoutes também em /api/users: todos os endpoints que o
// frontend usa em /api/users/* já têm rota dedicada e autenticada mais
// abaixo neste ficheiro; montar o router aqui só expunha /login, /register,
// /forgot-password, /reset-password e /refresh sem os rate limiters acima.

// 🏢 Lift Routes (CRUD операції з ліфтами)
const liftRoutes = require('./backend/routes/liftRoutes');

// 💰 Lift Invoice Routes — must come BEFORE liftRoutes so /api/lifts/:liftId/invoices
// is not swallowed by the /:id wildcard in liftRoutes.
const liftInvoiceController = require('./backend/controllers/liftInvoiceController');
app.get('/api/lifts/:liftId/invoices/summary', authenticateToken, liftInvoiceController.getInvoiceSummaryForLift);
app.get('/api/lifts/:liftId/invoices', authenticateToken, liftInvoiceController.getInvoicesByLift);
app.get('/api/client/invoices', authenticateToken, liftInvoiceController.getInvoicesByClient);
app.get('/api/invoices/pdf', authenticateToken, liftInvoiceController.getInvoicePdf);

app.use('/api/lifts', liftRoutes);

// � Inspection PDF Parser Route (аналіз PDF-звітів Bureau Veritas / CML Lisboa)
const inspectionParserRoutes = require('./backend/routes/inspectionParser');
app.use('/api/lifts', inspectionParserRoutes);

// �📋 Request Routes (заявки, завдання, інспекції)
const requestRoutes = require('./backend/routes/requestRoutes');
app.use('/api/requests', requestRoutes);

// ⚙️ Settings Routes (налаштування системи)
const settingsRoutes = require('./backend/routes/settingsRoutes');
app.use('/api/settings', settingsRoutes);

// 🤖 Assistant Routes (health and controlled integration endpoints)
const assistantRoutes = require('./backend/routes/assistantRoutes');
app.use('/api/assistant', assistantRoutes);

// Register User model in root mongoose so .populate('criadoPor') works.
// backend/models/User.js uses backend/node_modules/mongoose (separate instance).
if (!mongoose.modelNames().includes('User')) {
    mongoose.model('User', new mongoose.Schema({}, { strict: false }));
}

// 📊 Orçamentos Routes (кошториси, пропозиції)
const orcamentosRoutes = require('./backend/routes/orcamentos');
app.use('/api/orcamentos', orcamentosRoutes);

// 🔧 Propostas de Manutenção (contratos de manutenção — criar, guardar, enviar)
const propostasManutencaoRoutes = require('./backend/routes/propostasManutencao');
app.use('/api/propostas-manutencao', propostasManutencaoRoutes);

const contratosManutencaoRoutes = require('./backend/routes/contratosManutencao');
app.use('/api/contratos-manutencao', contratosManutencaoRoutes);

// 📋 Catálogo de categorias para orçamentos de modernização
const orcamentoCategoriasRoutes = require('./backend/routes/orcamentoCategorias');
app.use('/api/orcamento-categorias', orcamentoCategoriasRoutes);
const componentesCatalogoRoutes = require('./backend/routes/componentesCatalogo');
app.use('/api/componentes-catalogo', componentesCatalogoRoutes);
app.use('/api/lifts/:liftId/modernizacoes', require('./backend/routes/modernizacoes'));

const saftRoutes = require('./backend/routes/saftRoutes');
app.use('/api/saft', saftRoutes);

console.log('✅ Backend API routes підключено:');
console.log('   - /api/auth (login, register, profile)');
console.log('   - /api/lifts (CRUD ліфтів)');
console.log('   - /api/requests (завдання, інспекції)');
console.log('   - /api/settings (налаштування)');
console.log('   - /api/orcamentos (кошториси)');
console.log('   - /api/assistant (health, staged integration)');

// 🔧 Global Error Handler - ВАЖЛИВО: має бути ПІСЛЯ всіх роутів
const { errorHandler } = require('./backend/middleware/errorHandler');

// ═══════════════════════════════════════════════════════════
// 📄 INVOICES API - Рахунки (заглушка до реалізації)
// ═══════════════════════════════════════════════════════════
app.get('/api/invoices', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const query = {};
        if (req.user.role === 'client') {
            // scope to client's lifts
            const clientLifts = await db.collection('lifts').find(
                { $or: [{ clientEmail: req.user.email }, { client: req.user.id }, { clientId: req.user.id }] },
                { projection: { _id: 1 } }
            ).toArray();
            const liftIds = clientLifts.map(l => l._id.toString());
            query.$or = [
                { userId: req.user.id },
                { userEmail: req.user.email },
                { liftId: { $in: liftIds } }
            ];
        }
        if (req.query.status) query.status = req.query.status;
        const invoices = await db.collection('invoices')
            .find(query).sort({ createdAt: -1 }).limit(100).toArray();
        res.json({ success: true, data: invoices });
    } catch (err) {
        console.error('❌ invoices error:', err);
        res.status(500).json({ success: false, data: [], message: 'Erro ao carregar faturas.' });
    }
});

// ═══════════════════════════════════════════════════════════
// 🔧 MAINTENANCE HISTORY API - Повна історія обслуговування
// ═══════════════════════════════════════════════════════════
app.get('/api/maintenance-history', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const userId = req.user.id || req.user.userId;
        const userRole = req.user.role;

        // Будуємо запит в залежності від ролі
        let liftFilter = {};
        if (userRole === 'client') {
            // Клієнт бачить тільки свої ліфти
            const clientLifts = await db.collection('lifts').find(
                { $or: [{ client: userId }, { clientId: userId }, { 'client._id': userId }] },
                { projection: { _id: 1, model: 1, location: 1, address: 1 } }
            ).toArray();
            const liftIds = clientLifts.map(l => l._id.toString());
            if (liftIds.length === 0) {
                return res.json([]);
            }
            liftFilter = { liftId: { $in: liftIds } };
        } else if (userRole === 'technician' || userRole === 'tech') {
            // Технік бачить тільки свої завдання
            liftFilter = { $or: [
                { technician: userId },
                { technicianId: userId },
                { assignedTo: userId }
            ]};
        }
        // admin та dispatcher бачать усе

        // Отримуємо завершені та в процесі запити
        const requests = await db.collection('requests').find({
            ...liftFilter
        }).sort({ createdAt: -1 }).limit(500).toArray();

        // Завантажуємо ліфти для join
        const liftIds = [...new Set(requests.map(r => r.liftId).filter(Boolean))];
        const lifts = {};
        if (liftIds.length > 0) {
            const liftDocs = await db.collection('lifts').find({
                $or: [
                    { _id: { $in: liftIds.map(id => { try { return new ObjectId(id); } catch(e) { return null; } }).filter(Boolean) } },
                    { _id: { $in: liftIds } }
                ]
            }).toArray();
            liftDocs.forEach(l => { lifts[l._id.toString()] = l; });
        }

        // Завантажуємо техніків для join
        const techIds = [...new Set(requests.map(r => r.technician || r.technicianId || r.assignedTo).filter(Boolean))];
        const techs = {};
        if (techIds.length > 0) {
            const techDocs = await db.collection('users').find({
                $or: [
                    { _id: { $in: techIds.map(id => { try { return new ObjectId(id); } catch(e) { return null; } }).filter(Boolean) } }
                ]
            }).toArray();
            techDocs.forEach(u => { techs[u._id.toString()] = u; });
        }

        // Маппінг у формат очікуваний history-manager.js
        const history = requests.map(req => {
            const lift = lifts[req.liftId] || {};
            const techId = req.technician || req.technicianId || req.assignedTo || '';
            const tech = techs[techId] || {};
            const firstName = tech.firstName || tech.name || '';
            const lastName = tech.lastName || '';
            const techName = (firstName + ' ' + lastName).trim() || tech.username || tech.email || techId;

            return {
                id: req._id.toString(),
                type: req.type || 'maintenance',
                date: req.completedAt || req.updatedAt || req.createdAt,
                liftId: req.liftId || '',
                lift: lift.model || lift.serialNumber || 'N/A',
                location: lift.address || lift.location || lift.building || '',
                technician: techName,
                status: req.status || 'completed',
                description: req.description || req.title || '',
                duration: req.duration || null,
                cost: req.cost || null,
                rating: req.rating || null,
                details: req.details || req.notes || req.workDone || ''
            };
        });

        res.json(history);
    } catch (error) {
        console.error('❌ Помилка maintenance-history:', error);
        res.status(500).json({ success: false, message: 'Erro ao obter histórico de manutenção' });
    }
});

// ═══════════════════════════════════════════════════════════
// 📊 ORÇAMENTOS API — implementado em backend/routes/orcamentos.js
// (montado antes deste ponto do ficheiro; os handlers inline antigos aqui —
// incluindo um GET /api/orcamentos sem scoping por role/cliente e um
// /:id/enviar sem role-guard nenhum — já eram código morto por causa da
// ordem de registo, e foram removidos por segurança em vez de deixados como
// fallback silencioso caso a montagem alguma vez seja reordenada.)
// ═══════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════
// 📧 EMAIL ENDPOINTS - Brevo SMTP Integration
// ═══════════════════════════════════════════════════════════

// POST /api/contact - Публічна форма зворотного зв'язку (без авторизації)
app.post('/api/contact', contactLimiter, async (req, res) => {
    try {
        const rawName    = String(req.body.name    || '').trim().slice(0, 120);
        const rawEmail   = String(req.body.email   || '').trim().slice(0, 254);
        const rawPhone   = String(req.body.phone   || '').trim().slice(0, 30);
        const rawMessage = String(req.body.message || '').trim().slice(0, 2000);

        if (!rawName || !rawEmail || !rawMessage) {
            return res.status(400).json({ success: false, message: 'Por favor, preencha todos os campos obrigatórios (nome, email, mensagem)' });
        }

        // Stricter email validation
        const emailRegex = /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/;
        if (!emailRegex.test(rawEmail)) {
            return res.status(400).json({ success: false, message: 'Formato de email inválido' });
        }

        // Escape HTML in user content before injecting into email template
        const esc = (s) => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

        const adminEmail = process.env.ADMIN_EMAIL || 'info@festlift.pt';
        const htmlContent = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
body{font-family:Arial,sans-serif;line-height:1.6;color:#333}
.container{max-width:600px;margin:0 auto;padding:20px}
.header{background:linear-gradient(135deg,#667eea 0%,#764ba2 100%);color:white;padding:20px;text-align:center;border-radius:5px 5px 0 0}
.content{background:#f9f9f9;padding:30px;border-radius:0 0 5px 5px}
.info-box{background:white;padding:15px;margin:10px 0;border-left:4px solid #667eea;border-radius:3px}
.label{font-weight:bold;color:#667eea}
.message-box{background:white;padding:20px;margin-top:20px;border-radius:5px;border:1px solid #ddd;white-space:pre-wrap}
.footer{text-align:center;margin-top:20px;color:#666;font-size:12px}
</style></head><body><div class="container">
<div class="header"><h2>Nova Mensagem de Contacto</h2><p>Recebida através do website FestLift</p></div>
<div class="content">
<div class="info-box"><p><span class="label">Nome:</span> ${esc(rawName)}</p></div>
<div class="info-box"><p><span class="label">Email:</span> <a href="mailto:${esc(rawEmail)}">${esc(rawEmail)}</a></p></div>
<div class="info-box"><p><span class="label">Telefone:</span> ${esc(rawPhone) || 'Não fornecido'}</p></div>
<div class="message-box"><p class="label">Mensagem:</p><p>${esc(rawMessage)}</p></div>
<div class="footer"><p>FestLift — formulário de contacto do website.</p></div>
</div></div></body></html>`;

        await emailService.sendEmail({
            to: adminEmail,
            replyTo: rawEmail,
            subject: `Novo Contacto: ${rawName}`,
            html: htmlContent
        });

        return res.json({ success: true, message: 'Mensagem enviada com sucesso! Entraremos em contacto em breve.' });
    } catch (error) {
        console.error('❌ Contact form email error:', error.message);
        return res.status(500).json({ success: false, message: 'Erro ao enviar mensagem. Por favor, tente novamente ou contacte-nos diretamente.' });
    }
});

// POST /api/send-email - Загальний endpoint для відправки email (Admin only)
app.post('/api/send-email', authenticateToken, emailLimiter, async (req, res) => {
    try {
        // Перевірка ролі адміністратора
        if (req.user.role !== 'admin') {
            return res.status(403).json({
                success: false,
                error: 'Acesso negado. Тільки адміністратори можуть надсилати email.'
            });
        }

        const { to, subject, html } = req.body;

        // Валідація
        if (!to || !subject || !html) {
            return res.status(400).json({
                success: false,
                error: 'Не вказано обов\'язкові поля: to, subject, html'
            });
        }

        // Валідація email
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(to)) {
            return res.status(400).json({
                success: false,
                error: 'Formato de email inválido'
            });
        }

        console.log('📧 =============== EMAIL SENDING REQUEST ===============');
        console.log('📬 To:', to);
        console.log('📋 Subject:', subject);
        console.log('👤 Requested by:', req.user.email);

        // Відправляємо через emailService (SMTP)
        try {
            await emailService.sendEmail(to, subject, html);
            console.log('✅ Email successfully sent via SMTP to:', to);
            return res.json({
                success: true,
                message: 'Email успішно надіслано'
            });
        } catch (smtpError) {
            console.error('❌ SMTP error:', smtpError);
            return res.status(500).json({
                success: false,
                error: 'Erro SMTP: ' + smtpError.message
            });
        }

    } catch (error) {
        console.error('❌ Email sending error:', error);
        return res.status(500).json({
            success: false,
            error: 'Erro ao enviar email: ' + error.message
        });
    }
});

// POST /api/email/send-inspection-report - Відправити inspection report
app.post('/api/email/send-inspection-report', authenticateToken, emailLimiter, async (req, res) => {
    try {
        const { clientEmail, reportData, liftId } = req.body;

        if (!clientEmail || !reportData) {
            return res.status(400).json({
                success: false,
                error: 'Email e dados do relatório são obrigatórios'
            });
        }

        // 🔐 Cliente só pode reencaminhar relatórios dos seus próprios elevadores — admin/dispatcher/technician sem restrição
        if (req.user.role === 'client') {
            if (!liftId) {
                return res.status(400).json({ success: false, error: 'liftId é obrigatório' });
            }
            const { ObjectId } = require('mongodb');
            let liftObjId;
            try { liftObjId = new ObjectId(liftId); } catch (_e) {
                return res.status(400).json({ success: false, error: 'liftId inválido' });
            }
            const lift = await db.collection('lifts').findOne({ _id: liftObjId }, { projection: { client: 1, clientEmail: 1 } });
            if (!lift) return res.status(404).json({ success: false, error: 'Elevador não encontrado' });
            const userId = (req.user.id || req.user.userId || '').toString();
            let clientObjId = null;
            try { clientObjId = new ObjectId(userId); } catch (_e) {}
            const liftClientId = lift.client?.toString();
            const liftClientEmail = (lift.clientEmail || '').toLowerCase();
            const userEmail = (req.user.email || '').toLowerCase();
            const isOwner = liftClientId === userId ||
                (clientObjId && liftClientId === clientObjId.toString()) ||
                (liftClientEmail && liftClientEmail === userEmail);
            if (!isOwner) return res.status(403).json({ success: false, error: 'Acesso negado' });
        } else if (!['admin', 'dispatcher', 'technician'].includes(req.user.role)) {
            return res.status(403).json({ success: false, error: 'Acesso negado' });
        }

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        // Підготовка HTML
        let violationsHTML = '<h3>Deficiências Detectadas:</h3><ul>';
        if (reportData.violations && reportData.violations.length > 0) {
            reportData.violations.forEach(v => {
                const priority = v.classification === 'C1' ? '🔴 CRÍTICO' : 
                                v.classification === 'C2' ? '🟠 MÉDIO' : '🟡 BAIXO';
                violationsHTML += `
                    <li style="margin-bottom: 15px;">
                        <strong>${priority}</strong><br>
                        <strong>Artigo:</strong> ${escapeHtml(v.article)}<br>
                        <strong>Descrição:</strong> ${escapeHtml(v.description)}<br>
                        <strong>Consequências:</strong> ${escapeHtml(v.consequences)}<br>
                        ${v.deadline ? `<strong>Prazo:</strong> ${escapeHtml(v.deadline)}<br>` : ''}
                    </li>
                `;
            });
        } else {
            violationsHTML += '<li>Nenhuma deficiência encontrada</li>';
        }
        violationsHTML += '</ul>';

        // Anexa o PDF original do relatório, se existir — resolvido apenas por
        // basename dentro de uploads/pdfs (reportData vem do cliente, nunca confiar no caminho completo).
        const rawFileRef = reportData.fileUrl || reportData.reportFile || null;
        let attachments;
        if (rawFileRef) {
            const fsSync = require('fs');
            const safeName = path.basename(String(rawFileRef));
            const candidatePath = path.join(__dirname, 'uploads', 'pdfs', safeName);
            if (fsSync.existsSync(candidatePath)) {
                attachments = [{ filename: safeName, path: candidatePath }];
            }
        }

        const mailOptions = {
            from: process.env.EMAIL_FROM,
            to: clientEmail,
            subject: '📋 Relatório de Inspeção - FestLift',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #007bff;">📋 Relatório de Inspeção</h2>
                    <p>Segue o relatório de inspeção detalhado:</p>
                    ${violationsHTML}
                    ${attachments ? '<p><strong>O relatório PDF original encontra-se em anexo.</strong></p>' : ''}
                    <hr>
                    <p style="color: #666; font-size: 12px;">
                        Este é um email automático. Para mais informações, contacte FestLift.
                    </p>
                </div>
            `
        };
        if (attachments) mailOptions.attachments = attachments;

        await transporter.sendMail(mailOptions);

        console.log(`✅ Inspection report sent to ${clientEmail}`);
        res.json({ success: true, message: 'Relatório enviado com sucesso' });
    } catch (error) {
        console.error('❌ Error sending inspection report:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// POST /api/email/send-critical-alert - Відправити критичний алерт
app.post('/api/email/send-critical-alert', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher', 'technician'), async (req, res) => {
    try {
        const { clientEmail, violations, liftId } = req.body;
        
        if (!clientEmail || !violations) {
            return res.status(400).json({
                success: false,
                error: 'Email e violações são obrigatórios'
            });
        }

        const criticalViolations = violations.filter(v => v.classification === 'C1');
        
        if (criticalViolations.length === 0) {
            return res.json({ success: true, message: 'Nenhuma deficiência crítica encontrada' });
        }

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        let alertHTML = '<h3>🚨 DEFICIÊNCIAS CRÍTICAS DETECTADAS</h3><ul>';
        criticalViolations.forEach(v => {
            alertHTML += `
                <li style="background: #ffe5e5; padding: 15px; margin-bottom: 10px; border-left: 4px solid #dc3545;">
                    <strong style="color: #dc3545;">🔴 ${escapeHtml(v.article)}</strong><br>
                    <strong>Descrição:</strong> ${escapeHtml(v.description)}<br>
                    <strong>Consequências:</strong> ${escapeHtml(v.consequences)}<br>
                    <strong style="color: #dc3545;">⏰ PRAZO: ${escapeHtml(v.deadline || 'IMEDIATO (0-7 dias)')}</strong>
                </li>
            `;
        });
        alertHTML += '</ul>';

        const mailOptions = {
            from: process.env.EMAIL_FROM,
            to: clientEmail,
            subject: '🚨 ALERTA CRÍTICO - Deficiências C1 Detectadas - FestLift',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <div style="background: #dc3545; color: white; padding: 20px; border-radius: 8px 8px 0 0;">
                        <h2 style="margin: 0;">🚨 ALERTA CRÍTICO</h2>
                    </div>
                    <div style="padding: 20px; border: 2px solid #dc3545;">
                        <p><strong>Foram detectadas deficiências críticas (C1) que requerem ação imediata!</strong></p>
                        ${liftId ? `<p><strong>Elevador:</strong> ${escapeHtml(liftId)}</p>` : ''}
                        ${alertHTML}
                        <div style="background: #fff3cd; padding: 15px; border-left: 4px solid #ffc107; margin-top: 20px;">
                            <p style="margin: 0;"><strong>⚠️ ATENÇÃO:</strong> As deficiências C1 podem resultar em:</p>
                            <ul>
                                <li>Risco de acidentes graves</li>
                                <li>Responsabilidade criminal</li>
                                <li>Multas pesadas</li>
                                <li>Obrigação de desativar o elevador</li>
                            </ul>
                        </div>
                        <p style="margin-top: 20px;"><strong>Contacte FestLift imediatamente para corrigir estas deficiências!</strong></p>
                    </div>
                </div>
            `
        };

        await transporter.sendMail(mailOptions);
        
        console.log(`✅ Critical alert sent to ${clientEmail} - ${criticalViolations.length} violations`);
        res.json({ success: true, message: 'Alerta crítico enviado com sucesso' });
    } catch (error) {
        console.error('❌ Error sending critical alert:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// POST /api/email/send-action-plan - Відправити action plan
app.post('/api/email/send-action-plan', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher', 'technician'), async (req, res) => {
    try {
        const { clientEmail, actionPlan, liftId } = req.body;
        
        if (!clientEmail || !actionPlan) {
            return res.status(400).json({
                success: false,
                error: 'Email e plano de ação são obrigatórios'
            });
        }

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        let planHTML = '<h3>📋 Plano de Ação Detalhado</h3>';
        
        if (actionPlan.immediate && actionPlan.immediate.length > 0) {
            planHTML += '<h4 style="color: #dc3545;">🚨 Ações Imediatas (0-7 dias)</h4><ol>';
            actionPlan.immediate.forEach(action => {
                planHTML += `<li style="margin-bottom: 10px;">${escapeHtml(action)}</li>`;
            });
            planHTML += '</ol>';
        }

        if (actionPlan.shortTerm && actionPlan.shortTerm.length > 0) {
            planHTML += '<h4 style="color: #ffc107;">⏰ Ações de Curto Prazo (30 dias)</h4><ol>';
            actionPlan.shortTerm.forEach(action => {
                planHTML += `<li style="margin-bottom: 10px;">${escapeHtml(action)}</li>`;
            });
            planHTML += '</ol>';
        }

        if (actionPlan.longTerm && actionPlan.longTerm.length > 0) {
            planHTML += '<h4 style="color: #28a745;">📅 Ações de Longo Prazo</h4><ol>';
            actionPlan.longTerm.forEach(action => {
                planHTML += `<li style="margin-bottom: 10px;">${escapeHtml(action)}</li>`;
            });
            planHTML += '</ol>';
        }

        const mailOptions = {
            from: process.env.EMAIL_FROM,
            to: clientEmail,
            subject: '📋 Plano de Ação - Correção de Deficiências - FestLift',
            html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #007bff;">📋 Plano de Ação</h2>
                    ${liftId ? `<p><strong>Elevador:</strong> ${liftId}</p>` : ''}
                    <p>Segue o plano de ação detalhado para correção das deficiências identificadas:</p>
                    ${planHTML}
                    <hr>
                    <p><strong>FestLift está à disposição para executar todas estas correções.</strong></p>
                    <p>Contacte-nos para agendar os trabalhos: <strong>info@festlift.pt</strong></p>
                </div>
            `
        };

        await transporter.sendMail(mailOptions);
        
        console.log(`✅ Action plan sent to ${clientEmail}`);
        res.json({ success: true, message: 'Plano de ação enviado com sucesso' });
    } catch (error) {
        console.error('❌ Error sending action plan:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// POST /api/email/send-orcamento - Відправити orçamento клієнту
app.post('/api/email/send-orcamento', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const { orcamentoId, clientEmail } = req.body;
        
        if (!orcamentoId || !clientEmail) {
            return res.status(400).json({
                success: false,
                error: 'ID do orçamento e email são obrigatórios'
            });
        }

        const { ObjectId } = require('mongodb');
        const orcamento = await db.collection('orcamentos').findOne({
            _id: new ObjectId(orcamentoId)
        });

        if (!orcamento) {
            return res.status(404).json({
                success: false,
                error: 'Orçamento não encontrado'
            });
        }

        // ✅ Відправка через SMTP (nodemailer)
        if (!process.env.SMTP_USER) {
            return res.status(500).json({
                success: false,
                error: 'SMTP não configurado — definir SMTP_HOST, SMTP_USER, SMTP_PASS no .env'
            });
        }

        // Gerar HTML do orçamento
        let servicosHTML = '<table style="width: 100%; border-collapse: collapse;"><tr><th style="border: 1px solid #ddd; padding: 8px; text-align: left;">Descrição</th><th style="border: 1px solid #ddd; padding: 8px; text-align: right;">Quantidade</th><th style="border: 1px solid #ddd; padding: 8px; text-align: right;">Preço Unit.</th><th style="border: 1px solid #ddd; padding: 8px; text-align: right;">Total</th></tr>';
        
        orcamento.servicos.forEach(s => {
            servicosHTML += `
                <tr>
                    <td style="border: 1px solid #ddd; padding: 8px;">${escapeHtml(s.descricao)}</td>
                    <td style="border: 1px solid #ddd; padding: 8px; text-align: right;">${s.quantidade}</td>
                    <td style="border: 1px solid #ddd; padding: 8px; text-align: right;">€${s.precoUnitario.toFixed(2)}</td>
                    <td style="border: 1px solid #ddd; padding: 8px; text-align: right;">€${(s.quantidade * s.precoUnitario).toFixed(2)}</td>
                </tr>
            `;
        });
        servicosHTML += '</table>';

        const validadeDate = new Date(orcamento.validadeAte);
        const validadeFormatted = validadeDate.toLocaleDateString('pt-PT', { 
            day: '2-digit', 
            month: '2-digit', 
            year: 'numeric' 
        });

        const mailOptions = {
            from: process.env.EMAIL_FROM,
            to: clientEmail,
            subject: `Orçamento ${orcamento.numero} - FestLift`,
            html: `
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="UTF-8">
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <style>
                        @media only screen and (max-width: 600px) {
                            .container { width: 100% !important; padding: 10px !important; }
                            .header { padding: 20px 10px !important; }
                            .content { padding: 15px !important; }
                            .footer { padding: 15px 10px !important; }
                            table { font-size: 14px !important; }
                            h1 { font-size: 22px !important; }
                            h2 { font-size: 18px !important; }
                            h3 { font-size: 16px !important; }
                            .bank-info { font-size: 12px !important; word-break: break-all; }
                            .price-cell { white-space: nowrap; }
                        }
                    </style>
                </head>
                <body style="margin: 0; padding: 0; background: #f5f5f5;">
                    <div class="container" style="font-family: Arial, sans-serif; max-width: 700px; margin: 20px auto; border: 1px solid #ddd; background: white;">
                        <div class="header" style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 30px; text-align: center;">
                            <h1 style="margin: 0; font-size: 28px;">FestLift - Elevadores e Serviços, Lda.</h1>
                            <p style="margin: 5px 0 0 0; font-size: 14px;">Manutenção de Elevadores</p>
                        </div>
                        
                        <div class="content" style="padding: 30px;">
                            <h2 style="color: #333; border-bottom: 2px solid #667eea; padding-bottom: 10px; margin: 0 0 20px 0;">
                                Orçamento ${orcamento.numero}
                            </h2>
                            
                            <div style="margin: 20px 0; line-height: 1.6;">
                                <p style="margin: 5px 0;"><strong>Cliente:</strong> ${escapeHtml(orcamento.cliente.nome)}</p>
                                <p style="margin: 5px 0; word-break: break-word;"><strong>Email:</strong> ${escapeHtml(orcamento.cliente.email)}</p>
                                ${orcamento.cliente.telefone ? `<p style="margin: 5px 0;"><strong>Telefone:</strong> ${escapeHtml(orcamento.cliente.telefone)}</p>` : ''}
                                ${orcamento.cliente.morada ? `<p style="margin: 5px 0;"><strong>Morada:</strong> ${escapeHtml(orcamento.cliente.morada)}</p>` : ''}
                            </div>

                            <div style="margin: 20px 0; line-height: 1.6;">
                                <p style="margin: 5px 0;"><strong>Data:</strong> ${new Date(orcamento.data).toLocaleDateString('pt-PT')}</p>
                                <p style="margin: 5px 0;"><strong>Validade:</strong> ${validadeFormatted}</p>
                            </div>

                            <h3 style="color: #667eea; margin: 30px 0 15px 0;">Serviços</h3>
                            <div style="overflow-x: auto;">
                                ${servicosHTML}
                            </div>

                            <div style="margin-top: 30px; padding: 20px; background: #f8f9fa; border-radius: 8px;">
                                <table style="width: 100%; font-size: 16px; border-collapse: collapse;">
                                    <tr>
                                        <td style="text-align: right; padding: 8px 5px;"><strong>Subtotal:</strong></td>
                                        <td class="price-cell" style="text-align: right; padding: 8px 5px; width: 100px; white-space: nowrap;">€${orcamento.subtotal.toFixed(2)}</td>
                                    </tr>
                                    <tr>
                                        <td style="text-align: right; padding: 8px 5px;"><strong>IVA (23%):</strong></td>
                                        <td class="price-cell" style="text-align: right; padding: 8px 5px; white-space: nowrap;">€${orcamento.iva.toFixed(2)}</td>
                                    </tr>
                                    <tr style="border-top: 2px solid #667eea;">
                                        <td style="text-align: right; padding: 12px 5px 8px 5px;"><strong style="font-size: 18px; color: #667eea;">TOTAL:</strong></td>
                                        <td class="price-cell" style="text-align: right; padding: 12px 5px 8px 5px; white-space: nowrap;"><strong style="font-size: 18px; color: #667eea;">€${orcamento.total.toFixed(2)}</strong></td>
                                    </tr>
                                </table>
                            </div>

                            ${orcamento.notas ? `
                                <div style="margin-top: 20px; padding: 15px; background: #fff3cd; border-left: 4px solid #ffc107; border-radius: 4px;">
                                    <strong>Notas:</strong><br>
                                    <span style="white-space: pre-line;">${escapeHtml(orcamento.notas)}</span>
                                </div>
                            ` : ''}

                            <div style="margin-top: 30px; padding: 20px; background: #e7f3ff; border-radius: 8px;">
                                <h4 style="margin: 0 0 15px 0; color: #0066cc;">💳 Dados Bancários</h4>
                                <p style="margin: 8px 0; font-size: 14px; line-height: 1.6;">
                                    <strong>Banco BPI</strong><br>
                                    <span class="bank-info" style="font-family: 'Courier New', monospace; font-size: 13px; display: inline-block; word-break: break-all;">
                                        IBAN: <strong>PT50 0010 0000 5854 8320 0015 4</strong>
                                    </span>
                                </p>
                                <p style="margin: 15px 0 5px 0; color: #666; font-size: 12px;">
                                    ⏰ <strong>Válido até ${validadeFormatted}</strong>
                                </p>
                            </div>
                        </div>

                        <div class="footer" style="background: #f8f9fa; padding: 25px 20px; text-align: center; border-top: 1px solid #ddd;">
                            <p style="margin: 0 0 10px 0; font-size: 15px; color: #333; font-weight: bold;">
                                FestLift - Elevadores e Serviços, Lda.
                            </p>
                            <p style="margin: 8px 0; font-size: 13px; color: #666; line-height: 1.8;">
                                <strong>Av. do Parque 84B</strong><br>
                                Rio de Mouro, Lisboa 2635-609<br>
                                <strong>NIF:</strong> 515924741
                            </p>
                            <p style="margin: 8px 0; font-size: 13px; color: #666; line-height: 1.6;">
                                📞 <a href="tel:+351214190863" style="color: #667eea; text-decoration: none;">+351 214 190 863</a><br>
                                📱 <a href="tel:+351926380243" style="color: #667eea; text-decoration: none;">+351 926 380 243</a> / 
                                <a href="tel:+351926380244" style="color: #667eea; text-decoration: none;">244</a><br>
                                📧 <a href="mailto:info@festlift.pt" style="color: #667eea; text-decoration: none;">info@festlift.pt</a><br>
                                🌐 <a href="https://festlift.pt" style="color: #667eea; text-decoration: none;">festlift.pt</a>
                            </p>
                            <p style="margin: 12px 0 0 0; font-size: 11px; color: #999;">
                                Este orçamento foi gerado automaticamente
                            </p>
                        </div>
                    </div>
                </body>
                </html>
            `
        };

        // Відправити через emailService (SMTP) з BCC на адмін-пошту (копія відправнику)
        const adminEmail = process.env.EMAIL_FROM
            ? process.env.EMAIL_FROM.match(/<([^>]+)>/)?.[1] || process.env.SMTP_USER
            : process.env.SMTP_USER;
        await emailService.sendEmail(clientEmail, mailOptions.subject, mailOptions.html, adminEmail);
        
        // Atualizar orçamento com tracking
        await db.collection('orcamentos').updateOne(
            { _id: new ObjectId(orcamentoId) },
            { 
                $push: { 
                    emailsEnviados: {
                        email: clientEmail,
                        dataEnvio: new Date().toISOString(),
                        enviadoPor: req.user.id || req.user.userId
                    }
                }
            }
        );
        
        console.log(`✅ Orçamento ${orcamento.numero} sent to ${clientEmail}`);
        res.json({ 
            success: true, 
            message: `Orçamento ${orcamento.numero} enviado com sucesso para ${clientEmail}` 
        });
    } catch (error) {
        console.error('❌ Error sending orçamento:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ═══════════════════════════════════════════════════════════
// 🔧 INSPECTIONS API - Relatórios de Manutenção
// ═══════════════════════════════════════════════════════════

/**
 * Gera PDF de Relatório de Manutenção usando pdfkit.
 * @param {object} data - { inspectionNumber, inspectionDate, inspector, liftLocation, liftModel, liftSerial, visitType, driveType, doorType, checklist, generalComments, recommendations }
 * @returns {Promise<Buffer>}
 */
async function gerarPDFRelatorio(data) {
    const PDFDocument = require('pdfkit');
    const { inspectionNumber, inspectionDate, inspector, liftLocation, liftModel, liftSerial,
            visitType, driveType, doorType, checklist, generalComments, recommendations } = data;
    const visitMeta = getInspectionVisitMeta(visitType);

    return new Promise((resolve, reject) => {
        try {
            const doc = new PDFDocument({ margin: 50, size: 'A4' });
            const chunks = [];
            doc.on('data', c => chunks.push(c));
            doc.on('end', () => resolve(Buffer.concat(chunks)));
            doc.on('error', reject);

            const logoPath = path.join(__dirname, 'assets/img/logo.png');
            if (require('fs').existsSync(logoPath)) {
                doc.rect(40, 35, 185, 80).fill('#1a3a6b');
                doc.image(logoPath, 50, 45, { width: 160 });
                doc.y = 130;
            } else {
                doc.fontSize(20).font('Helvetica-Bold').fillColor('#1a3a6b')
                   .text('FestLift - Elevadores e Serviços, Lda.', { align: 'center' });
                doc.moveDown(0.5);
            }

            doc.fontSize(9).font('Helvetica').fillColor('#444444');
            doc.text('Av. do Parque 84B, Rio de Mouro, Lisboa 2635-609  |  Tel: +351 214 190 863', { align: 'center' });
            doc.text('Email: info@festlift.pt  |  NIF: 515 924 741', { align: 'center' });
            doc.moveDown(0.5);
            doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#1a3a6b').stroke();
            doc.moveDown(0.5);

            // Title
            const visitLabels = {
                maintenance: 'RELATÓRIO DE MANUTENÇÃO MENSAL',
                quarterly: 'RELATÓRIO DE REVISÃO TRIMESTRAL',
                annual: 'RELATÓRIO DE REVISÃO ANUAL',
                pre_inspection: 'RELATÓRIO DE PREPARAÇÃO OI',
                repair: 'RELATÓRIO DE REPARAÇÃO',
                emergency: 'RELATÓRIO DE INTERVENÇÃO DE EMERGÊNCIA',
            };
                const title = visitLabels[visitType] || String(visitMeta.title || 'Relatório Técnico').toUpperCase();
            doc.fontSize(15).font('Helvetica-Bold').fillColor('#1a3a6b')
               .text(title, { align: 'center' });
            doc.moveDown(0.8);

            // Info table
            const dataFormatted = inspectionDate
                ? new Date(inspectionDate).toLocaleDateString('pt-PT', { day: '2-digit', month: '2-digit', year: 'numeric' })
                : '—';

            const infoRows = [
                ['Nº do Relatório', inspectionNumber || '—'],
                ['Data', dataFormatted],
                ['Técnico Responsável', inspector || '—'],
                ['Localização do Ascensor', liftLocation || '—'],
                ['Fabricante / Modelo', liftModel || '—'],
            ];
            if (liftSerial) infoRows.push(['Número de Série', liftSerial]);

            const tL = 50, tR = 545, col1w = 180;
            let y = doc.y;
            doc.fontSize(9).font('Helvetica');
            infoRows.forEach((row, i) => {
                const bg = i % 2 === 0 ? '#f0f4ff' : '#ffffff';
                doc.rect(tL, y, tR - tL, 18).fill(bg).stroke('#dddddd');
                doc.fillColor('#333333').font('Helvetica-Bold').text(row[0], tL + 6, y + 4, { width: col1w - 6 });
                doc.font('Helvetica').text(row[1], tL + col1w + 4, y + 4, { width: tR - tL - col1w - 10 });
                y += 18;
            });
            doc.y = y + 12;

            // Checklist results
            if (checklist && typeof checklist === 'object') {
                const items = Object.entries(checklist).filter(([, v]) => v.status && v.status !== '');
                if (items.length > 0) {
                    doc.fontSize(11).font('Helvetica-Bold').fillColor('#1a3a6b')
                       .text('Resultados da Verificação', 50, doc.y);
                    doc.moveDown(0.4);

                    // Table header
                    const hY = doc.y;
                    doc.rect(50, hY, 495, 16).fill('#1a3a6b');
                    doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#ffffff');
                    doc.text('Item', 56, hY + 3, { width: 260 });
                    doc.text('Estado', 318, hY + 3, { width: 70, align: 'center' });
                    doc.text('Observação', 390, hY + 3, { width: 155 });
                    y = hY + 16;

                    // standard (maintenance/quarterly/annual) + binary (repair/emergency)
                    const statusIcon = {
                        ok:      '✓ Conforme',
                        warning: '⚠ Atenção',
                        error:   '✗ Não conforme',
                        yes:     '✓ Sim',
                        no:      '✗ Não',
                        na:      'N/A',
                    };
                    const statusColor = {
                        ok:      '#28a745',
                        warning: '#e67e00',
                        error:   '#dc3545',
                        yes:     '#28a745',
                        no:      '#dc3545',
                        na:      '#6c757d',
                    };

                    // Section headers map for repair / emergency (from inspection-templates structure)
                    const sectionHeaders = {
                        // repair
                        'rep-diagnostico':  'Diagnóstico da Avaria',
                        'avaria-descrita':  null, // first item of that section — header printed before it
                        'rep-trabalho':     'Trabalho Realizado',
                        'comp-subst':       null,
                        'rep-verificacao':  'Verificação Pós-Reparação',
                        'contatos-seg-rep': null,
                        'rep-documentacao': 'Documentação da Reparação',
                        'ordem-trabalho':   null,
                        // emergency
                        'emg-situacao':       'Situação de Emergência / Resgate',
                        'passag-resgatados':  null,
                        'emg-diagnostico':    'Diagnóstico da Causa',
                        'causa-emerg':        null,
                        'emg-acoes':          'Ações Corretivas',
                        'correcao-realizada': null,
                        'emg-estado':         'Estado Final do Equipamento',
                        'ensaio-funcional':   null,
                        'emg-documentacao':   'Documentação da Emergência',
                        'relatorio-emerg':    null,
                    };

                    // IDs that are the FIRST item of each section (trigger section header)
                    const sectionFirstItem = {
                        'avaria-descrita':   'Diagnóstico da Avaria',
                        'comp-subst':        'Trabalho Realizado',
                        'contatos-seg-rep':  'Verificação Pós-Reparação',
                        'ordem-trabalho':    'Documentação da Reparação',
                        'passag-resgatados': 'Situação de Emergência / Resgate',
                        'causa-emerg':       'Diagnóstico da Causa',
                        'correcao-realizada':'Ações Corretivas',
                        'ensaio-funcional':  'Estado Final do Equipamento',
                        'relatorio-emerg':   'Documentação da Emergência',
                    };

                    items.forEach(([key, val], i) => {
                        // Print section header if this is the first item of a repair/emergency section
                        if (sectionFirstItem[key]) {
                            if (y > 740) { doc.addPage(); y = 50; }
                            // small section heading row
                            doc.rect(50, y, 495, 14).fill('#e8eef8').stroke('#c0ccee');
                            doc.fillColor('#1a3a6b').font('Helvetica-Bold').fontSize(8)
                               .text(sectionFirstItem[key], 56, y + 3, { width: 485 });
                            y += 14;
                        }

                        if (y > 760) { doc.addPage(); y = 50; }
                        const label = val.label || key.replace(/-/g, ' ').replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                        const rowH = 18;
                        const bg = i % 2 === 0 ? '#f8f9fa' : '#ffffff';
                        doc.rect(50, y, 495, rowH).fill(bg).stroke('#e0e0e0');
                        doc.fillColor('#333333').font('Helvetica').fontSize(8).text(label, 56, y + 4, { width: 258 });
                        const sc = statusColor[val.status] || '#333333';
                        const si = statusIcon[val.status] || val.status;
                        doc.fillColor(sc).font('Helvetica-Bold').text(si, 318, y + 4, { width: 68, align: 'center' });
                        doc.fillColor('#555555').font('Helvetica').text(val.comment || '', 390, y + 4, { width: 152 });
                        y += rowH;
                    });
                    doc.y = y + 10;
                }
            }

            // Observations
            if (generalComments && generalComments.trim()) {
                if (doc.y > 720) doc.addPage();
                doc.moveDown(0.5);
                doc.fontSize(11).font('Helvetica-Bold').fillColor('#1a3a6b').text('Observações Gerais');
                doc.moveDown(0.3);
                doc.rect(50, doc.y, 495, 2).fill('#1a3a6b');
                doc.moveDown(0.2);
                doc.fontSize(9).font('Helvetica').fillColor('#333333').text(generalComments, 50, doc.y, { width: 495 });
                doc.moveDown(0.5);
            }

            // Recommendations
            if (recommendations && recommendations.trim()) {
                if (doc.y > 700) doc.addPage();
                doc.moveDown(0.5);
                doc.fontSize(11).font('Helvetica-Bold').fillColor('#1a3a6b').text('Recomendações');
                doc.moveDown(0.3);
                doc.rect(50, doc.y, 495, 2).fill('#ffc107');
                doc.moveDown(0.2);
                doc.fontSize(9).font('Helvetica').fillColor('#333333').text(recommendations, 50, doc.y, { width: 495 });
                doc.moveDown(0.5);
            }

            // Signature line
            if (doc.y > 720) doc.addPage();
            const sigY = Math.max(doc.y + 20, 700);
            doc.moveTo(50, sigY).lineTo(260, sigY).strokeColor('#999999').stroke();
            doc.fontSize(8).font('Helvetica').fillColor('#666666').text('Técnico Responsável', 50, sigY + 3);
            doc.moveTo(300, sigY).lineTo(510, sigY).strokeColor('#999999').stroke();
            doc.text('Cliente / Condomínio', 300, sigY + 3);

            // Footer
            doc.fontSize(7.5).font('Helvetica').fillColor('#888888')
               .text(
                   'FestLift - Elevadores e Serviços, Lda.  |  NIF: 515 924 741  |  info@festlift.pt  |  +351 214 190 863',
                   50, 820, { align: 'center', width: 495 }
               );

            doc.end();
        } catch (err) { reject(err); }
    });
}

// Garante que o relatório fica SEMPRE guardado na BD (upsert por número+elevador)
// e que dois elevadores diferentes nunca partilham o mesmo número.
async function persistInspectionFromReport(body, user, extra = {}) {
    if (!db) return null;
    const now = new Date();
    const visitType = body.visitType || 'maintenance';
    const { prefix: prefixCode } = getInspectionVisitMeta(visitType);
    const liftId = body.liftId || null;
    let numero = body.inspectionNumber || body.numero || '';

    const nextNumero = async () => {
        const d = new Date();
        const prefix = `${prefixCode}-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-`;
        const last = await db.collection('inspections').find({ numero: { $regex: `^${prefix}` } }).sort({ numero: -1 }).limit(1).toArray();
        let seq = 1;
        if (last.length) { const n = parseInt(last[0].numero.split('-').pop(), 10); if (!isNaN(n)) seq = n + 1; }
        return `${prefix}${String(seq).padStart(3, '0')}`;
    };

    let existing = numero ? await db.collection('inspections').findOne({ numero }) : null;
    // Mesmo número mas outro elevador → é outro relatório, atribuir novo número
    if (existing && ((liftId && existing.liftId && String(existing.liftId) !== String(liftId)) ||
                     (!liftId && existing.liftLocation && body.liftLocation && existing.liftLocation !== body.liftLocation))) {
        numero = await nextNumero();
        existing = null;
    }
    if (!numero) numero = await nextNumero();

    const fields = {
        data: body.inspectionDate || body.data || now,
        inspector: body.inspector || '',
        liftId,
        liftLocation: body.liftLocation || '',
        liftMunicipal: body.liftMunicipal || '',
        liftModel: body.liftModel || '',
        liftSerial: body.liftSerial || '',
        clientEmail: body.clientEmail || body.recipientEmail || '',
        clientName: body.clientName || '',
        visitType,
        driveType: body.driveType || '',
        doorType: body.doorType || '',
        checklist: body.checklist || {},
        generalComments: body.generalComments || '',
        recommendations: body.recommendations || '',
        updatedAt: now,
        ...extra
    };
    if (existing) {
        await db.collection('inspections').updateOne({ _id: existing._id }, { $set: fields });
    } else {
        await db.collection('inspections').insertOne({ numero, status: 'finalizado', createdBy: user ? user.id : null, createdAt: now, ...fields });
    }
    await syncLiftLastMaintenance(liftId, fields.data, visitType);
    return numero;
}

// POST /api/inspections/download-pdf - Descarregar PDF do relatório
app.post('/api/inspections/download-pdf', authenticateToken, requireRole('admin', 'dispatcher', 'technician'), async (req, res) => {
    try {
        const { inspectionNumber } = req.body;
        if (!inspectionNumber) {
            return res.status(400).json({ success: false, message: 'inspectionNumber é obrigatório' });
        }
        try { req.body.inspectionNumber = await persistInspectionFromReport(req.body, req.user) || inspectionNumber; }
        catch (e) { console.error('⚠️ Auto-guardar (PDF) falhou:', e.message); }
        const pdfBuffer = await gerarPDFRelatorio(req.body);
        const filename = `Relatorio_${String(req.body.inspectionNumber).replace(/[/\\]/g, '-')}.pdf`;
        res.setHeader('X-Inspection-Number', String(req.body.inspectionNumber));
        res.setHeader('Access-Control-Expose-Headers', 'X-Inspection-Number');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Length', pdfBuffer.length);
        res.send(pdfBuffer);
    } catch (err) {
        console.error('❌ Erro ao gerar PDF do relatório:', err);
        res.status(500).json({ success: false, message: 'Erro ao gerar PDF', error: err.message });
    }
});

// POST /api/inspections/send-report - Enviar relatório por email
app.post('/api/inspections/send-report', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher', 'technician'), async (req, res) => {
    try {
        const {
            inspectionNumber,
            inspectionDate,
            inspector,
            liftLocation,
            clientName,
            recipientEmail,
            visitType
        } = req.body;
        const visitMeta = getInspectionVisitMeta(visitType);

        if (!recipientEmail || !inspectionNumber) {
            return res.status(400).json({
                success: false,
                message: 'Email e número do relatório são obrigatórios'
            });
        }

        // Gerar PDF com todo o conteúdo do relatório.
        // NOTA: O corpo do email é intencionalmente simples (carta de apresentação).
        // Os detalhes completos constam APENAS no PDF em anexo.
        // Isto evita que clientes com Apple Mail / macOS vejam o conteúdo duplicado
        // (o macOS Mail renderiza o HTML inline E mostra o PDF em anexo em simultâneo).
        // Guardar SEMPRE o relatório na BD antes de enviar (não depende do botão "Guardar")
        let finalNumber = inspectionNumber;
        try { finalNumber = await persistInspectionFromReport(req.body, req.user) || inspectionNumber; }
        catch (e) { console.error('⚠️ Auto-guardar (envio) falhou:', e.message); }
        req.body.inspectionNumber = finalNumber;
        const pdfBuffer = await gerarPDFRelatorio(req.body);
        const numSafe = String(finalNumber).replace(/[/\\]/g, '-');

        const dataFormatted = inspectionDate
            ? new Date(inspectionDate).toLocaleDateString('pt-PT', { day: '2-digit', month: '2-digit', year: 'numeric' })
            : 'Não especificada';

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        const fromRaw = process.env.EMAIL_FROM || 'FestLift <info@festlift.pt>';
        const smtpBcc = process.env.EMAIL_BCC || fromRaw.match(/<([^>]+)>/)?.[1] || fromRaw;
        const mailOptions = {
            from: fromRaw,
            to: recipientEmail,
            bcc: (smtpBcc && smtpBcc.toLowerCase() !== String(recipientEmail).toLowerCase()) ? smtpBcc : undefined,
            subject: `${visitMeta.title} ${finalNumber} — FestLift`,
            // Texto simples (fallback)
            text: `Exmo(a). Sr(a.)${clientName ? ' ' + clientName : ''},\n\nEm anexo encontra o ${visitMeta.title} ${finalNumber} relativo ao ascensor em ${liftLocation || '—'}, realizado em ${dataFormatted} pelo técnico ${inspector || '—'}.\n\nPara qualquer esclarecimento estamos ao dispor.\n\nCom os melhores cumprimentos,\nFestLift — Elevadores e Serviços, Lda.\ninfo@festlift.pt | +351 214 190 863`,
            // HTML: carta de apresentação simples, sem checklist inline
            html: `
                <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;border:1px solid #dde0e8;border-radius:10px;overflow:hidden;">
                    <div style="background:linear-gradient(135deg,#1a3a6b 0%,#2d5fa8 100%);color:#fff;padding:28px 30px;text-align:center;">
                        <h1 style="margin:0;font-size:22px;letter-spacing:1px;">FestLift</h1>
                        <p style="margin:5px 0 0;font-size:12px;opacity:.85;">Elevadores e Serviços, Lda.</p>
                    </div>
                    <div style="padding:30px 32px;">
                        <p style="font-size:15px;color:#333;margin:0 0 14px;">
                            Exmo(a). Sr(a.)${clientName ? ' <strong>' + escapeHtml(clientName) + '</strong>' : ''},
                        </p>
                        <p style="font-size:15px;color:#333;line-height:1.65;margin:0 0 16px;">
                            Em anexo encontra o <strong>${escapeHtml(visitMeta.title)} ${escapeHtml(finalNumber)}</strong>
                            relativo ao ascensor em <strong>${escapeHtml(liftLocation || '—')}</strong>,
                            realizado em <strong>${dataFormatted}</strong>
                            pelo técnico <strong>${escapeHtml(inspector || '—')}</strong>.
                        </p>
                        <div style="background:#f0f4ff;border-left:4px solid #1a3a6b;padding:12px 16px;border-radius:0 6px 6px 0;margin-bottom:24px;">
                            <p style="margin:0;font-size:13px;color:#555;">
                                📎 O relatório completo — incluindo todos os itens verificados, observações e recomendações — encontra-se no ficheiro <strong>PDF em anexo</strong>.
                            </p>
                        </div>
                        <p style="font-size:15px;color:#333;margin:0 0 4px;">
                            Para qualquer esclarecimento estamos ao dispor.
                        </p>
                        <p style="font-size:15px;color:#333;margin:0;">
                            Com os melhores cumprimentos,<br>
                            <strong>FestLift — Elevadores e Serviços, Lda.</strong>
                        </p>
                    </div>
                    <div style="background:#f8f9fa;padding:16px 30px;text-align:center;border-top:1px solid #e0e4ee;">
                        <p style="margin:0;font-size:11px;color:#999;">
                            info@festlift.pt &nbsp;|&nbsp; +351 214 190 863<br>
                            <small>Email gerado automaticamente — por favor não responda diretamente.</small>
                        </p>
                    </div>
                </div>`,
            // PDF em anexo (conteúdo completo do relatório)
            attachments: [{
                filename: `Relatorio_${numSafe}.pdf`,
                content: pdfBuffer,
                contentType: 'application/pdf'
            }]
        };

        await transporter.sendMail(mailOptions);
        try { await db.collection('inspections').updateOne({ numero: finalNumber }, { $set: { status: 'enviado', sentTo: recipientEmail, sentAt: new Date() } }); } catch (_) {}
        console.log(`✅ Relatório ${finalNumber} enviado para ${recipientEmail} (PDF em anexo)`);

        res.json({
            success: true,
            inspectionNumber: finalNumber,
            message: `Relatório enviado com sucesso para ${recipientEmail}`
        });

    } catch (error) {
        console.error('❌ Erro ao enviar relatório:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao enviar relatório por email',
            error: error.message
        });
    }
});

// POST /api/email/send-contract - Відправити контракт клієнту
app.post('/api/email/send-contract', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher'), upload.single('pdf'), async (req, res) => {
    try {
        const { email, subject, message } = req.body;
        const pdfFile = req.file;

        if (!email) {
            return res.status(400).json({
                success: false,
                error: 'Email є обов\'язковим'
            });
        }

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        const mailOptions = {
            from: process.env.EMAIL_FROM,
            to: email,
            subject: subject || 'Contrato - FestLift',
            html: `<!DOCTYPE html><html lang="pt"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.1);">
  <tr><td style="background:linear-gradient(135deg,#1a237e,#1565c0);padding:28px 36px;">
    <div style="font-size:22px;font-weight:bold;color:#fff;">🛗 FestLift</div>
    <div style="font-size:12px;color:rgba(255,255,255,.75);margin-top:2px;">Gestão de Elevadores</div>
  </td></tr>
  <tr><td style="padding:32px 36px;color:#333;font-size:14px;line-height:1.7;">
    <h2 style="margin-top:0;color:#1a237e;">📄 Contrato de Manutenção</h2>
    <p>${message || 'Prezado(a) cliente,<br>Enviamos-lhe em anexo o contrato de manutenção do elevador para sua apreciação.'}</p>
    ${pdfFile ? '<p><strong>O contrato encontra-se em anexo a este email.</strong></p>' : ''}
    <p style="margin-top:24px;">Para qualquer questão, não hesite em contactar-nos.</p>
    <p>Com os melhores cumprimentos,<br><strong>FestLift — Elevadores e Serviços, Lda.</strong></p>
  </td></tr>
  <tr><td style="padding:20px 36px;background:#fafafa;font-size:12px;color:#888;text-align:center;">
    info@festlift.pt &nbsp;·&nbsp; +351 214 190 863 &nbsp;·&nbsp; festlift.pt<br>
    <small>Email gerado automaticamente — por favor não responda diretamente.</small>
  </td></tr>
</table></td></tr></table></body></html>`
        };

        if (pdfFile) {
            mailOptions.attachments = [{
                filename: pdfFile.originalname,
                path: pdfFile.path
            }];
        }

        await transporter.sendMail(mailOptions);
        
        // Видалити тимчасовий файл
        if (pdfFile) {
            const fs = require('fs').promises;
            await fs.unlink(pdfFile.path).catch(() => {});
        }
        
        console.log(`✅ Contract sent to ${email}`);
        res.json({ success: true, message: 'Contrato enviado com sucesso' });
    } catch (error) {
        console.error('❌ Error sending contract:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// POST /api/email/send-inspection-pdf - Відправити PDF звіт інспекції
app.post('/api/email/send-inspection-pdf', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher'), upload.single('pdf'), async (req, res) => {
    try {
        const { email, subject, message } = req.body;
        const pdfFile = req.file;

        if (!email) {
            return res.status(400).json({
                success: false,
                error: 'Email є обов\'язковим'
            });
        }

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        const mailOptions = {
            from: process.env.EMAIL_FROM,
            to: email,
            subject: subject || 'Relatório de inspeção - FestLift',
            html: `<!DOCTYPE html><html lang="pt"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:32px 0;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.1);">
  <tr><td style="background:linear-gradient(135deg,#1a237e,#1565c0);padding:28px 36px;">
    <div style="font-size:22px;font-weight:bold;color:#fff;">🛗 FestLift</div>
    <div style="font-size:12px;color:rgba(255,255,255,.75);margin-top:2px;">Gestão de Elevadores</div>
  </td></tr>
  <tr><td style="padding:32px 36px;color:#333;font-size:14px;line-height:1.7;">
    <h2 style="margin-top:0;color:#1a237e;">📋 Relatório de Inspeção do Elevador</h2>
    <p>${message || 'Prezado(a) cliente,<br>Enviamos-lhe em anexo o relatório de inspeção do seu elevador.'}</p>
    ${pdfFile ? '<p><strong>O relatório encontra-se em anexo a este email (formato PDF).</strong></p>' : ''}
    <div style="background:#fff8e1;border-left:4px solid #f9a825;border-radius:6px;padding:14px 18px;margin:20px 0;">
      <p style="margin:0;">⚠️ <strong>Importante:</strong> Consulte o relatório e tome nota das recomendações indicadas pelo inspector.</p>
    </div>
    <p>Para agendar correções ou para qualquer questão, contacte-nos.</p>
    <p>Com os melhores cumprimentos,<br><strong>FestLift — Elevadores e Serviços, Lda.</strong></p>
  </td></tr>
  <tr><td style="padding:20px 36px;background:#fafafa;font-size:12px;color:#888;text-align:center;">
    info@festlift.pt &nbsp;·&nbsp; +351 214 190 863 &nbsp;·&nbsp; festlift.pt<br>
    <small>Email gerado automaticamente — por favor não responda diretamente.</small>
  </td></tr>
</table></td></tr></table></body></html>`
        };

        if (pdfFile) {
            mailOptions.attachments = [{
                filename: pdfFile.originalname,
                path: pdfFile.path
            }];
        }

        await transporter.sendMail(mailOptions);
        
        // Видалити тимчасовий файл
        if (pdfFile) {
            const fs = require('fs').promises;
            await fs.unlink(pdfFile.path).catch(() => {});
        }
        
        console.log(`✅ Inspection PDF sent to ${email}`);
        res.json({ success: true, message: 'Relatório de inspeção enviado com sucesso' });
    } catch (error) {
        console.error('❌ Error sending inspection PDF:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// POST /api/email/send-inspection-reminder - Відправити нагадування про інспекцію
app.post('/api/email/send-inspection-reminder', authenticateToken, emailLimiter, async (req, res) => {
    if (!['admin', 'dispatcher'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Acesso negado' });
    }
    try {
        const { email, subject, message, liftId, type } = req.body;

        if (!email) {
            return res.status(400).json({ success: false, error: 'Email є обов\'язковим' });
        }

        const paragraphs = (message || '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .split(/\n{2,}/)
            .map(p => `<p style="margin:0 0 12px 0;">${p.replace(/\n/g, '<br>')}</p>`)
            .join('');

        const isMun = type === 'mun_request';
        const accentColor = isMun ? '#e67e22' : '#2980b9';
        const headerLabel = isMun ? 'Pedido de Inspecção de Elevador' : 'Aviso de Inspecção de Elevador';

        const html = `<!DOCTYPE html>
<html lang="pt"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:Arial,Helvetica,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f0f2f5;padding:32px 0;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;border-radius:6px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">

      <!-- Header -->
      <tr>
        <td style="background:${accentColor};padding:28px 36px;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td>
                <div style="font-size:22px;font-weight:bold;color:#ffffff;letter-spacing:0.5px;">FestLift</div>
                <div style="font-size:12px;color:rgba(255,255,255,0.75);margin-top:2px;">Gestão de Elevadores</div>
              </td>
              <td align="right">
                <div style="font-size:13px;color:rgba(255,255,255,0.9);font-weight:600;">${headerLabel}</div>
              </td>
            </tr>
          </table>
        </td>
      </tr>

      <!-- Body -->
      <tr>
        <td style="padding:32px 36px;color:#333333;font-size:14px;line-height:1.7;">
          ${paragraphs}
        </td>
      </tr>

      <!-- Divider -->
      <tr><td style="padding:0 36px;"><hr style="border:none;border-top:1px solid #e8e8e8;margin:0;"></td></tr>

      <!-- Footer -->
      <tr>
        <td style="padding:20px 36px;background:#fafafa;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td style="font-size:12px;color:#888888;">
                <strong style="color:#555555;">FestLift, Lda.</strong><br>
                Gestão e Manutenção de Elevadores<br>
                <a href="mailto:info@festlift.pt" style="color:${accentColor};text-decoration:none;">info@festlift.pt</a>
                &nbsp;·&nbsp;
                <a href="https://festlift.pt" style="color:${accentColor};text-decoration:none;">festlift.pt</a>
              </td>
              <td align="right" style="font-size:11px;color:#bbbbbb;vertical-align:bottom;">
                ${new Date().toLocaleDateString('pt-PT', { day:'2-digit', month:'long', year:'numeric' })}
              </td>
            </tr>
          </table>
        </td>
      </tr>

    </table>
  </td></tr>
</table>
</body></html>`;

        const emailInfo = await emailService.sendEmail(email, subject || 'Notificação de Inspeção de Elevador', html);
        const capturedMessageId = emailInfo?.messageId || null;

        // Registar data de envio no elevador
        if (liftId) {
            try {
                const { ObjectId } = require('mongodb');
                const sentAt = new Date();
                const userId = req.user?.id || req.user?._id || null;
                const trackField = isMun ? 'munRequest' : 'clientNotified';
                const liftDoc = await db.collection('lifts').findOneAndUpdate(
                    { _id: new ObjectId(liftId) },
                    { $set: { [`${trackField}.sentAt`]: sentAt, [`${trackField}.sentBy`]: userId ? new ObjectId(userId) : null } },
                    { returnDocument: 'after' }
                );
                // Log municipality sends to the dedicated analytics collection
                if (isMun) {
                    const lift = liftDoc?.value || liftDoc;
                    await db.collection('municipality_logs').insertOne({
                        type: 'mun_request',
                        sentAt,
                        status: 'sent',
                        municipalityEmail: email,
                        municipalityName: lift?.municipality?.name || '',
                        lift: lift?.municipalNumber || null,
                        liftId,
                        municipality: lift?.municipality?.name || '',
                        sentBy: req.user.email || req.user.username || 'unknown',
                        messageId: capturedMessageId,
                        createdAt: sentAt
                    });
                }
            } catch (trackErr) {
                console.warn('⚠️  Could not update lift tracking field:', trackErr.message);
            }
        }

        console.log(`✅ Inspection email (${type || 'generic'}) sent to ${email}`);
        res.json({ success: true, message: `Email enviado para ${email}`, sentAt: new Date().toISOString() });
    } catch (error) {
        console.error('❌ Error sending inspection email:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Multer config for "Contactar Cliente" attachments (documents/photos)
const contactAttachmentStorage = multer.diskStorage({
    destination: async (req, file, cb) => {
        const uploadDir = path.join(__dirname, 'uploads', 'contact-attachments');
        try {
            await fs.mkdir(uploadDir, { recursive: true });
            cb(null, uploadDir);
        } catch (error) {
            cb(error);
        }
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const extMap = {
            'application/pdf': '.pdf',
            'application/msword': '.doc',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
            'application/vnd.ms-excel': '.xls',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
            'image/jpeg': '.jpg',
            'image/jpg': '.jpg',
            'image/png': '.png'
        };
        const ext = extMap[file.mimetype] || '.bin';
        cb(null, `contact-${uniqueSuffix}${ext}`);
    }
});

const uploadContactAttachment = multer({
    storage: contactAttachmentStorage,
    limits: {
        fileSize: 10 * 1024 * 1024, // 10MB por ficheiro
        files: 5
    },
    fileFilter: (req, file, cb) => {
        const allowedTypes = [
            'application/pdf',
            'application/msword',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'application/vnd.ms-excel',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'image/jpeg',
            'image/jpg',
            'image/png'
        ];
        if (allowedTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Tipo de ficheiro não permitido. Permitidos: PDF, DOC, DOCX, XLS, XLSX, JPG, PNG'));
        }
    }
});

const EmailContacto = require('./models/EmailContacto');
const { parseCcList } = require('./backend/utils/emailCc');

// POST /api/email/send-template - Відправити email з кастомного template (com anexos opcionais)
app.post('/api/email/send-template', authenticateToken, emailLimiter, requireRole('admin', 'dispatcher'), uploadContactAttachment.array('attachments', 5), async (req, res) => {
    const attachedFiles = req.files || [];
    try {
        const { email, templateId, subject, htmlContent, cc, clienteId, clienteNome } = req.body;

        if (!email || !htmlContent) {
            return res.status(400).json({
                success: false,
                error: 'Email та HTML контент є обов\'язковими'
            });
        }

        const { list: ccList, invalid: ccInvalid } = parseCcList(cc);
        if (ccInvalid.length) {
            return res.status(400).json({
                success: false,
                error: `Email(s) em CC inválido(s): ${ccInvalid.join(', ')}`
            });
        }

        // Destinatário único e válido (o campo pode vir de um cliente ou de um endereço externo)
        if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(String(email).trim())) {
            return res.status(400).json({ success: false, error: 'Email do destinatário inválido' });
        }

        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: parseInt(process.env.SMTP_PORT),
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASS
            }
        });

        // BCC para a equipa interna, ao mesmo padrão usado no envio de propostas/
        // orçamentos — sem isto, um email enviado a um cliente por aqui não
        // deixava nenhum registo na caixa de entrada do FestLift.
        const smtpFromRaw = process.env.EMAIL_FROM || process.env.SMTP_FROM || '"FestLift" <info@festlift.pt>';
        const smtpFromEmail = smtpFromRaw.match(/<([^>]+)>/)?.[1] || smtpFromRaw;
        const adminBcc = process.env.EMAIL_BCC || smtpFromEmail || null;

        const mailOptions = {
            from: smtpFromRaw,
            to: email,
            cc: ccList.length ? ccList.join(', ') : undefined,
            subject: subject || 'Email de teste - FestLift',
            html: htmlContent,
            bcc: adminBcc && adminBcc.toLowerCase() !== String(email).toLowerCase() ? adminBcc : undefined
        };

        if (attachedFiles.length) {
            mailOptions.attachments = attachedFiles.map(f => ({
                filename: f.originalname,
                path: f.path
            }));
        }

        try {
            await transporter.sendMail(mailOptions);

            console.log(`✅ Template email sent to ${email} (template: ${templateId || 'custom'}, anexos: ${attachedFiles.length})`)

            await EmailContacto.create({
                cliente: { id: clienteId || undefined, nome: clienteNome, email },
                cc: ccList,
                assunto: subject || 'Email de teste - FestLift',
                mensagem: htmlContent,
                anexos: attachedFiles.map(f => f.originalname),
                enviadoPor: { id: req.user.id, email: req.user.email },
                sucesso: true
            });

            res.json({
                success: true,
                message: 'Email успішно відправлено',
                templateId: templateId
            });
        } catch (sendError) {
            await EmailContacto.create({
                cliente: { id: clienteId || undefined, nome: clienteNome, email },
                cc: ccList,
                assunto: subject || 'Email de teste - FestLift',
                mensagem: htmlContent,
                anexos: attachedFiles.map(f => f.originalname),
                enviadoPor: { id: req.user.id, email: req.user.email },
                sucesso: false,
                erro: sendError.message
            }).catch(() => {});
            throw sendError;
        }
    } catch (error) {
        console.error('❌ Error sending template email:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    } finally {
        if (attachedFiles.length) {
            for (const f of attachedFiles) {
                await fs.unlink(f.path).catch(() => {});
            }
        }
    }
});

// GET /api/email/contact-log - Histórico de emails enviados via "Contactar Cliente"
app.get('/api/email/contact-log', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
        const query = {};
        if (req.query.clienteId) query['cliente.id'] = req.query.clienteId;

        const [items, total] = await Promise.all([
            EmailContacto.find(query)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            EmailContacto.countDocuments(query)
        ]);

        res.json({
            success: true,
            data: items,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) }
        });
    } catch (error) {
        console.error('❌ Error fetching email contact log:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// DELETE /api/email/contact-log/:id - Remover um registo do histórico de "Contactar Cliente"
app.delete('/api/email/contact-log/:id', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const deleted = await EmailContacto.findByIdAndDelete(req.params.id);
        if (!deleted) {
            return res.status(404).json({ success: false, error: 'Registo não encontrado' });
        }
        res.json({ success: true, message: 'Registo eliminado' });
    } catch (error) {
        console.error('❌ Error deleting email contact log entry:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /api/orcamentos/:id/enviar - implementado em backend/routes/orcamentos.js

// ═══════════════════════════════════════════════════════════
// 🔄 REGULATIONS AUTO-UPDATE API
// ═══════════════════════════════════════════════════════════

const RegulationsUpdater = require('./services/regulations-updater');

// Перевірити оновлення регламентів (ТІЛЬКИ для адмінів)
app.post('/api/regulations/check-updates', authenticateToken, async (req, res) => {
    try {
        // Перевірка ролі адміна
        if (req.user.role !== 'admin') {
            return res.status(403).json({
                success: false,
                message: 'Acesso permitido apenas a administradores'
            });
        }

        console.log(`🔍 Admin ${req.user.email} запустив перевірку оновлень регламентів...`);

        const updater = new RegulationsUpdater();
        const report = await updater.checkForUpdates();

        res.json({
            success: true,
            message: 'Verificação concluída',
            data: report
        });

    } catch (error) {
        console.error('❌ Помилка перевірки регламентів:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao verificar atualizações',
            error: error.message
        });
    }
});

// Отримати статус останньої перевірки
app.get('/api/regulations/last-check', authenticateToken, async (req, res) => {
    try {
        const fs = require('fs').promises;
        const path = require('path');
        
        const reportPath = path.join(__dirname, 'logs/regulations-check-report.json');
        
        try {
            const data = await fs.readFile(reportPath, 'utf-8');
            const report = JSON.parse(data);
            
            res.json({
                success: true,
                data: report
            });
        } catch (err) {
            res.json({
                success: true,
                data: null,
                message: 'Verificação ainda não realizada'
            });
        }
    } catch (error) {
        console.error('❌ Помилка читання звіту:', error);
        res.status(500).json({
            success: false,
            message: 'Erro ao obter relatório'
        });
    }
});

// ═══════════════════════════════════════════════════════════
// REPORTS API
// ═══════════════════════════════════════════════════════════

// In-memory store for generated reports (session-scoped)
const generatedReportsStore = new Map();

function getReportOwnerKey(user) {
    const userId = user?.id || user?.userId || user?._id || user?.email || 'unknown';
    const role = user?.role || 'unknown';
    return `${role}:${String(userId)}`;
}

function canAccessReport(user, report) {
    if (!report) return false;
    const role = user?.role;
    if (role === 'admin' || role === 'dispatcher') return true;
    return report.ownerKey === getReportOwnerKey(user);
}

// Persistência dos relatórios (Mongo) com fallback para a Map em memória
async function saveGeneratedReport(report) {
    generatedReportsStore.set(report.id, report);
    if (!db) return;
    try {
        await db.collection('generated_reports').updateOne({ id: report.id }, { $set: report }, { upsert: true });
    } catch (e) { console.error('❌ saveGeneratedReport:', e.message); }
}

// Parte segura para nomes de ficheiro / cabeçalhos HTTP (relatórios antigos podem ter type/id com caracteres inválidos)
function reportFileNamePart(value) {
    return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'x';
}

async function getGeneratedReport(id) {
    if (db) {
        try {
            const doc = await db.collection('generated_reports').findOne({ id: String(id) }, { projection: { _id: 0 } });
            if (doc) return doc;
        } catch (e) { console.error('❌ getGeneratedReport:', e.message); }
    }
    return generatedReportsStore.get(String(id)) || null;
}

async function updateGeneratedReport(id, patch) {
    const mem = generatedReportsStore.get(String(id));
    if (mem) Object.assign(mem, patch);
    if (db) await db.collection('generated_reports').updateOne({ id: String(id) }, { $set: patch });
}

async function deleteGeneratedReport(id) {
    generatedReportsStore.delete(String(id));
    if (db) await db.collection('generated_reports').deleteOne({ id: String(id) });
}

function normalizeReportStatus(value) {
    const status = String(value || '').toLowerCase();
    if (!status) return 'new';
    if (['completed', 'done', 'fechado', 'closed', 'concluido'].includes(status)) return 'completed';
    if (['in_progress', 'in-progress', 'em_progresso', 'ongoing'].includes(status)) return 'in_progress';
    if (['assigned', 'atribuido', 'atribuída'].includes(status)) return 'assigned';
    if (['cancelled', 'canceled', 'cancelado'].includes(status)) return 'cancelled';
    if (['rascunho', 'draft', 'novo', 'new', 'aberto', 'open', 'pendente', 'pending'].includes(status)) return 'new';
    return status;
}

function applyReportTypeFilter(items, type) {
    const reportType = String(type || '').toLowerCase();
    if (!reportType || reportType === 'activity' || reportType === 'monthly' || reportType === 'client' || reportType === 'technician') {
        return items;
    }

    if (reportType === 'pending') {
        return items.filter(item => ['new', 'assigned', 'in_progress'].includes(item.status));
    }

    if (reportType === 'breakdown') {
        return items.filter(item => ['emergency', 'breakdown', 'repair'].includes(String(item.type || '').toLowerCase()));
    }

    if (reportType === 'inspection') {
        return items.filter(item => {
            if (item.source === 'inspection') return true;
            return String(item.type || '').toLowerCase() === 'inspection';
        });
    }

    if (reportType === 'maintenance') {
        return items.filter(item => {
            const t = String(item.type || '').toLowerCase();
            const visitType = String(item.visitType || '').toLowerCase();
            if (t === 'maintenance') return true;
            if (item.source === 'inspection' && ['maintenance', 'quarterly', 'annual'].includes(visitType)) return true;
            return false;
        });
    }

    return items;
}

function toCsv(rows) {
    return rows.map(row => row.map(cell => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
}

function formatLiftLabel(lift, fallback = '—') {
    if (!lift) return fallback;
    const model = lift.model || lift.name || lift.serialNumber || '';

    let address = '';
    if (typeof lift.address === 'string') {
        address = lift.address;
    } else if (lift.address && typeof lift.address === 'object') {
        address = lift.address.full || lift.address.street || '';
        if (!address && (lift.address.street || lift.address.number)) {
            address = [lift.address.street, lift.address.number].filter(Boolean).join(' ');
        }
    }
    if (!address) {
        address = lift.location || lift.building || lift.municipality || '';
    }

    const text = [model, address].filter(Boolean).join(' - ').trim();
    return text || fallback;
}

// GET /api/reports - список згенерованих звітів (?archived=false|true|all)
app.get('/api/reports', authenticateToken, async (req, res) => {
    try {
        const archivedQ = String(req.query.archived || 'false');
        let all;
        if (db) {
            const filter = ['admin', 'dispatcher'].includes(req.user?.role) ? {} : { ownerKey: getReportOwnerKey(req.user) };
            all = await db.collection('generated_reports').find(filter, { projection: { _id: 0, items: 0 } })
                .sort({ createdAt: -1 }).limit(300).toArray();
        } else {
            all = Array.from(generatedReportsStore.values()).filter(r => canAccessReport(req.user, r));
        }
        const list = all
            .filter(r => archivedQ === 'all' || (archivedQ === 'true') === !!r.archived)
            .map(r => ({
                id: r.id, type: r.type, name: r.name || null,
                startDate: r.startDate, endDate: r.endDate, createdAt: r.createdAt,
                archived: !!r.archived, stats: r.stats,
                itemsCount: r.itemsCount ?? r.items?.length ?? r.stats?.total ?? 0
            }))
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .slice(0, 100);
        res.json({ reports: list, total: list.length });
    } catch (error) {
        res.status(500).json({ message: 'Erro ao obter relatórios' });
    }
});

// GET /api/reports/:id - detalhe (pré-visualização)
app.get('/api/reports/:id', authenticateToken, async (req, res, next) => {
    if (['generate', 'bulk'].includes(req.params.id)) return next();
    const report = await getGeneratedReport(req.params.id);
    if (!report) return res.status(404).json({ message: 'Relatório não encontrado' });
    if (!canAccessReport(req.user, report)) return res.status(403).json({ message: 'Acesso negado' });
    res.json(report);
});

// PATCH /api/reports/:id - renomear / arquivar / desarquivar
app.patch('/api/reports/:id', authenticateToken, async (req, res) => {
    try {
        const report = await getGeneratedReport(req.params.id);
        if (!report) return res.status(404).json({ message: 'Relatório não encontrado' });
        if (!canAccessReport(req.user, report)) return res.status(403).json({ message: 'Acesso negado' });
        const patch = {};
        if (typeof req.body.archived === 'boolean') patch.archived = req.body.archived;
        if (typeof req.body.name === 'string') patch.name = req.body.name.trim().slice(0, 120);
        if (!Object.keys(patch).length) return res.status(400).json({ message: 'Nada para atualizar' });
        await updateGeneratedReport(report.id, patch);
        res.json({ success: true, ...patch });
    } catch (error) {
        res.status(500).json({ message: 'Erro ao atualizar relatório' });
    }
});

// DELETE /api/reports/:id
app.delete('/api/reports/:id', authenticateToken, async (req, res) => {
    try {
        const report = await getGeneratedReport(req.params.id);
        if (!report) return res.status(404).json({ message: 'Relatório não encontrado' });
        if (!canAccessReport(req.user, report)) return res.status(403).json({ message: 'Acesso negado' });
        await deleteGeneratedReport(report.id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ message: 'Erro ao eliminar relatório' });
    }
});

// POST /api/reports/bulk - { ids: [], action: 'archive' | 'unarchive' | 'delete' }
app.post('/api/reports/bulk', authenticateToken, async (req, res) => {
    try {
        const { ids, action } = req.body || {};
        if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !['archive', 'unarchive', 'delete'].includes(action)) {
            return res.status(400).json({ message: 'Pedido inválido' });
        }
        let done = 0;
        for (const id of ids) {
            const report = await getGeneratedReport(id);
            if (!report || !canAccessReport(req.user, report)) continue;
            if (action === 'delete') await deleteGeneratedReport(report.id);
            else await updateGeneratedReport(report.id, { archived: action === 'archive' });
            done++;
        }
        res.json({ success: true, processed: done });
    } catch (error) {
        res.status(500).json({ message: 'Erro na operação em lote' });
    }
});

// POST /api/reports/generate - генерація звіту
app.post('/api/reports/generate', authenticateToken, async (req, res) => {
    try {
        const { ObjectId } = require('mongodb');
        const { startDate, endDate, technicianId, status, priority, liftId } = req.body;
        // type entra no nome do ficheiro de download — só aceita um slug simples (ex.: activity, pending, breakdown)
        const type = String(req.body.type || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'maintenance';

        if (!startDate || !endDate) {
            return res.status(400).json({ message: 'Indique startDate e endDate' });
        }

        const start = new Date(startDate);
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);

        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
            return res.status(400).json({ message: 'Formato de data inválido' });
        }

        const userRole = req.user?.role || '';
        const userId = req.user?.id || req.user?.userId || req.user?._id;
        const userEmail = String(req.user?.email || '').toLowerCase();

        // Técnicos só podem gerar relatórios com os seus próprios dados —
        // ignora technicianId pedido pelo cliente (evita agregação à escala da empresa)
        const effectiveTechnicianId = userRole === 'technician' ? userId : technicianId;

        let clientLiftIds = [];
        if (userRole === 'client') {
            const liftClientConditions = [];
            if (userId) {
                liftClientConditions.push({ client: String(userId) });
                liftClientConditions.push({ clientId: String(userId) });
                liftClientConditions.push({ 'client._id': String(userId) });
                if (ObjectId.isValid(String(userId))) {
                    const oid = new ObjectId(String(userId));
                    liftClientConditions.push({ client: oid });
                    liftClientConditions.push({ clientId: oid });
                    liftClientConditions.push({ 'client._id': oid });
                }
            }
            if (userEmail) {
                liftClientConditions.push({ clientEmail: userEmail });
                liftClientConditions.push({ 'client.email': userEmail });
            }

            if (liftClientConditions.length > 0) {
                const clientLifts = await db.collection('lifts').find({ $or: liftClientConditions }, { projection: { _id: 1 } }).toArray();
                clientLiftIds = clientLifts.map(l => l._id.toString());
            }
        }

        // db.requests.createdAt é gravado como STRING ISO (new Date().toISOString(),
        // ver POST /api/requests) e não como Date BSON — comparar com objetos Date
        // aqui nunca dava match (String < Date na ordem de tipos BSON), pelo que o
        // relatório devolvia sempre 0 pedidos. Comparamos como strings ISO, que
        // ordenam cronologicamente de forma idêntica ao formato completo com 'Z'.
        const requestsQuery = {
            createdAt: { $gte: start.toISOString(), $lte: end.toISOString() }
        };
        if (status) requestsQuery.status = status;
        if (priority) requestsQuery.priority = priority;
        if (effectiveTechnicianId) {
            try { requestsQuery.assignedTo = new ObjectId(effectiveTechnicianId); } catch (e) { requestsQuery.assignedTo = effectiveTechnicianId; }
        }
        if (liftId) {
            requestsQuery.$or = [{ liftId: liftId }, { lift: liftId }];
        }

        if (userRole === 'client') {
            const clientScope = [];
            if (userId) {
                clientScope.push({ client: String(userId) });
                clientScope.push({ clientId: String(userId) });
                if (ObjectId.isValid(String(userId))) {
                    const oid = new ObjectId(String(userId));
                    clientScope.push({ client: oid });
                    clientScope.push({ clientId: oid });
                }
            }
            if (userEmail) {
                clientScope.push({ clientEmail: userEmail });
                clientScope.push({ 'client.email': userEmail });
            }
            if (clientLiftIds.length > 0) {
                clientScope.push({ liftId: { $in: clientLiftIds } });
            }
            if (clientScope.length > 0) {
                requestsQuery.$and = requestsQuery.$and || [];
                requestsQuery.$and.push({ $or: clientScope });
            }
        }

        const inspectionsQuery = {
            $or: [
                { createdAt: { $gte: start, $lte: end } },
                { data: { $gte: startDate, $lte: endDate } }
            ]
        };
        if (status) inspectionsQuery.status = status;
        if (effectiveTechnicianId) inspectionsQuery.createdBy = effectiveTechnicianId;
        if (liftId) inspectionsQuery.liftId = liftId;

        if (userRole === 'client') {
            const clientInsScope = [];
            if (userEmail) clientInsScope.push({ clientEmail: userEmail });
            if (clientLiftIds.length > 0) clientInsScope.push({ liftId: { $in: clientLiftIds } });
            if (clientInsScope.length > 0) {
                inspectionsQuery.$and = inspectionsQuery.$and || [];
                inspectionsQuery.$and.push({ $or: clientInsScope });
            }
        }

        const [requests, inspections] = await Promise.all([
            db.collection('requests').find(requestsQuery).limit(10000).toArray(),
            db.collection('inspections').find(inspectionsQuery).limit(10000).toArray()
        ]);

        // Підтягуємо дані ліфтів та технікiв
        const liftIds = [...new Set([
            ...requests.map(r => r.liftId || r.lift),
            ...inspections.map(i => i.liftId || i.lift)
        ].filter(Boolean).map(v => String(v)))];

        const techIds = [...new Set([
            ...requests.map(r => r.assignedTo || r.technicianId),
            ...inspections.map(i => i.technicianId)
        ].filter(Boolean).map(v => String(v)))];

        const [lifts, techs] = await Promise.all([
            liftIds.length ? db.collection('lifts').find({ _id: { $in: liftIds.map(id => { try { return new ObjectId(id); } catch(e){ return id; } }) } }).toArray() : [],
            techIds.length ? db.collection('users').find({ _id: { $in: techIds.map(id => { try { return new ObjectId(id); } catch(e){ return id; } }) } }).toArray() : []
        ]);

        const liftsMap = Object.fromEntries(lifts.map(l => [l._id.toString(), l]));
        const techsMap = Object.fromEntries(techs.map(u => [u._id.toString(), u]));

        const requestItems = requests.map(r => {
            const lift = liftsMap[(r.liftId || r.lift || '').toString()];
            const tech = techsMap[(r.assignedTo || r.technicianId || '').toString()];
            return {
                id: String(r._id),
                source: 'request',
                title: r.title || r.type || '—',
                type: (r.type || 'maintenance').toLowerCase(),
                visitType: null,
                lift: formatLiftLabel(lift),
                technician: tech ? (tech.name || tech.username || `${tech.firstName || ''} ${tech.lastName || ''}`.trim()) : (r.technicianName || '—'),
                status: normalizeReportStatus(r.status),
                priority: r.priority || '—',
                createdAt: r.createdAt,
                completedAt: r.completedAt || null,
            };
        });

        const inspectionItems = inspections.map(i => {
            const lift = liftsMap[(i.liftId || i.lift || '').toString()];
            const tech = techsMap[(i.technicianId || '').toString()];
            const createdAt = i.createdAt || (i.data ? new Date(`${i.data}T00:00:00.000Z`) : null);
            return {
                id: String(i._id),
                source: 'inspection',
                title: i.numero ? `Inspeção ${i.numero}` : 'Inspeção',
                type: 'inspection',
                visitType: i.visitType || null,
                lift: formatLiftLabel(lift, i.liftId || '—'),
                technician: i.inspector || (tech ? (tech.name || tech.username || `${tech.firstName || ''} ${tech.lastName || ''}`.trim()) : '—'),
                status: normalizeReportStatus(i.status),
                priority: 'medium',
                createdAt,
                completedAt: i.completedAt || null,
            };
        });

        let items = [...requestItems, ...inspectionItems];
        items = applyReportTypeFilter(items, type);
        items.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

        const stats = {
            total: items.length,
            completed: items.filter(r => r.status === 'completed').length,
            inProgress: items.filter(r => r.status === 'in_progress').length,
            pending: items.filter(r => ['new', 'assigned'].includes(r.status)).length,
            cancelled: items.filter(r => r.status === 'cancelled').length,
        };

        const reportId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const ownerKey = getReportOwnerKey(req.user);
        const report = {
            id: reportId,
            type,
            startDate,
            endDate,
            createdAt: new Date().toISOString(),
            ownerKey,
            ownerRole: userRole,
            ownerEmail: userEmail,
            stats,
            itemsCount: items.length,
            archived: false,
            items
        };

        await saveGeneratedReport(report);

        // Зберігаємо пам'ять: тримаємо останні 200 звітів
        if (generatedReportsStore.size > 200) {
            const sortedIds = Array.from(generatedReportsStore.values())
                .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
                .slice(0, generatedReportsStore.size - 200)
                .map(r => r.id);
            sortedIds.forEach(id => generatedReportsStore.delete(id));
        }

        res.json(report);
    } catch (error) {
        console.error('❌ Reports generate error:', error);
        res.status(500).json({ message: 'Erro ao gerar relatório', error: error.message });
    }
});

// GET /api/reports/:id/pdf - export PDF
app.get('/api/reports/:id/pdf', authenticateToken, async (req, res) => {
  try {
    const report = await getGeneratedReport(req.params.id);
    if (!report) return res.status(404).json({ message: 'Relatório não encontrado' });
    if (!canAccessReport(req.user, report)) {
        return res.status(403).json({ message: 'Acesso negado' });
    }

    const PDFDocument = require('pdfkit');
    const fileName = `Relatorio_${reportFileNamePart(report.type)}_${reportFileNamePart(report.id)}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    doc.pipe(res);

    doc.fontSize(18).text('Relatório FestLift', { align: 'center' });
    doc.moveDown(0.5);
    doc.fontSize(11).text(`Tipo: ${report.type}`);
    doc.text(`Período: ${report.startDate} até ${report.endDate}`);
    doc.text(`Gerado em: ${new Date(report.createdAt).toLocaleString('pt-PT')}`);
    doc.moveDown(0.5);
    const st = report.stats || {};
    doc.text(`Total: ${st.total || 0} | Concluídos: ${st.completed || 0} | Em progresso: ${st.inProgress || 0} | Pendentes: ${st.pending || 0} | Cancelados: ${st.cancelled || 0}`);
    doc.moveDown(1);

    doc.fontSize(12).text('Itens', { underline: true });
    doc.moveDown(0.3);

    const maxItems = Math.min(report.items?.length || 0, 120);
    for (let i = 0; i < maxItems; i++) {
        const it = report.items[i];
        const line = `${i + 1}. ${it.title || '—'} | ${it.lift || '—'} | ${it.technician || '—'} | ${it.status || '—'} | ${it.createdAt ? new Date(it.createdAt).toLocaleDateString('pt-PT') : '—'}`;
        doc.fontSize(9).text(line, { width: 520 });
    }

    if ((report.items?.length || 0) > maxItems) {
        doc.moveDown(0.5);
        doc.fontSize(9).text(`... e mais ${(report.items.length - maxItems)} itens`);
    }

    doc.end();
  } catch (error) {
    console.error('❌ Reports pdf error:', error);
    if (!res.headersSent) res.status(500).json({ message: 'Erro ao gerar PDF' });
    else res.end();
  }
});

// GET /api/reports/:id/excel - export CSV (Excel-compatible)
app.get('/api/reports/:id/excel', authenticateToken, async (req, res) => {
  try {
    const report = await getGeneratedReport(req.params.id);
    if (!report) return res.status(404).json({ message: 'Relatório não encontrado' });
    if (!canAccessReport(req.user, report)) {
        return res.status(403).json({ message: 'Acesso negado' });
    }

    const rows = [
        ['#', 'Título', 'Origem', 'Tipo', 'Visita', 'Elevador', 'Técnico', 'Estado', 'Prioridade', 'Criado em', 'Concluído em']
    ];

    (report.items || []).forEach((it, idx) => {
        rows.push([
            idx + 1,
            it.title || '',
            it.source || '',
            it.type || '',
            it.visitType || '',
            it.lift || '',
            it.technician || '',
            it.status || '',
            it.priority || '',
            it.createdAt ? new Date(it.createdAt).toLocaleDateString('pt-PT') : '',
            it.completedAt ? new Date(it.completedAt).toLocaleDateString('pt-PT') : ''
        ]);
    });

    const csv = '\uFEFF' + toCsv(rows);
    const fileName = `Relatorio_${reportFileNamePart(report.type)}_${reportFileNamePart(report.id)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.send(csv);
  } catch (error) {
    console.error('❌ Reports excel error:', error);
    return res.status(500).json({ message: 'Erro ao gerar ficheiro' });
  }
});

// ═══════════════════════════════════════════════════════════

// Явний маршрут для головної сторінки (фікс для Codespaces proxy)
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// QR публічна сторінка — доступна без авторизації
app.get('/qr/:code', (req, res) => {
    res.sendFile(path.join(__dirname, 'pages/public/qr-scan.html'));
});

// Статичні файли - ОСТАННІ, щоб не перекривали API
// HTML-файли без кешування (щоб браузер завжди завантажував нову версію)
app.use((req, res, next) => {
    if (req.path.endsWith('.html') || req.path === '/') {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
    next();
});

// Restrição de documentação interna: clientes só podem aceder ao manual público.
app.use('/docs', (req, res, next) => {
    const publicDocs = new Set(['/user-manual.pdf', '/user-manual-short.webm']);
    if (publicDocs.has(req.path)) {
        return next();
    }
    return res.status(403).send('Acesso negado');
});

// O static mount abaixo serve __dirname inteiro. Em vez de tentar enumerar todos
// os ficheiros/pastas sensíveis (backups, logs, código-fonte, scripts com
// passwords em texto simples, credenciais de demonstração, etc. — abordagem já
// provada frágil), usa-se uma allow-list: só as pastas/ficheiros que o frontend
// realmente precisa passam para o express.static; tudo o resto dá 404.
const STATIC_ALLOWED_DIRS = new Set([
    'assets', 'pages', 'plugins', 'components', 'mobile', 'templates'
]);
// uploads/ contém documentos sensíveis de clientes reais (autos de inspeção,
// exportações SAF-T, orçamentos, requerimentos) — não pode ser servido
// publicamente. Só uploads/avatars fica público (fotos de perfil, já
// referenciadas em <img src> sem autenticação em toda a app); tudo o resto
// exige uma sessão válida (o cookie auth_token já é definido em auth.js
// login()/refresh(), por isso <img>/<a> normais continuam a funcionar).
// Returns the decoded JWT payload (so callers can check .role for the few
// upload subtrees that need more than "some valid session"), or null.
function authenticatedUploadUser(req) {
    const authHeader = req.headers['authorization'];
    const token = (authHeader && authHeader.split(' ')[1]) ||
                  req.headers['x-auth-token'] ||
                  req.cookies?.auth_token;
    if (!token) return null;
    try {
        return jwt.verify(token, JWT_SECRET);
    } catch (_err) {
        return null;
    }
}
const STATIC_ALLOWED_FILES = new Set([
    'index.html', '404.html', 'offline.html', 'manifest.json',
    'sw.js', 'service-worker.js', 'sw-offline.js', 'LICENSE'
]);
app.use((req, res, next) => {
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(req.path);
    } catch (_err) {
        // Sequência de escape malformada (ex.: "/%zz") — decodeURIComponent
        // lança URIError, que sem isto o Express transformava num 500 em vez
        // do 404 pretendido para um caminho inválido.
        return res.status(404).send('Not found');
    }
    if (decodedPath === '/' || decodedPath === '') return next();
    // /api/* is never served by express.static — some routes are registered
    // further down this file, so let all of them fall through untouched.
    if (decodedPath.startsWith('/api/')) return next();
    // The two public docs already whitelisted by the /docs middleware above
    // must still reach express.static.
    if (decodedPath === '/docs/user-manual.pdf' || decodedPath === '/docs/user-manual-short.webm') return next();
    const segments = decodedPath.split('/').filter(Boolean);
    // A ".." segment (raw or percent-encoded, already decoded above) lets this
    // gate's first-segment check approve a path that then escapes
    // STATIC_ALLOWED_DIRS once express.static resolves it against __dirname
    // — e.g. "/assets/../backups/x" passes "first === 'assets'" below but
    // resolves outside assets/. Reject outright rather than trying to keep
    // this check's decoding/normalisation in lockstep with express.static's.
    if (segments.includes('..')) return res.status(404).send('Not found');
    const resolved = path.normalize(path.join(__dirname, decodedPath));
    if (resolved !== __dirname && !resolved.startsWith(__dirname + path.sep)) {
        return res.status(404).send('Not found');
    }
    const first = segments[0];
    if (first === 'uploads') {
        if (segments[1] === 'avatars') return next();
        return uploadsLimiter(req, res, () => {
            const user = authenticatedUploadUser(req);
            if (!user) return res.status(401).send('Não autenticado');
            // SAF-T exports are internal fiscal/accounting artefacts, never
            // meant for clients — unlike orçamentos/requerimentos/inspection
            // reports, nothing legitimately links a client here.
            // Manuais/esquemas técnicos: só pessoal interno (nunca clientes).
            if (segments[1] === 'manuais' && !['admin', 'dispatcher', 'technician', 'tech'].includes(user.role)) {
                return res.status(403).send('Acesso negado');
            }
            if (segments[1] === 'saft' && !['admin', 'dispatcher'].includes(user.role)) {
                return res.status(403).send('Acesso negado');
            }
            return next();
        });
    }
    if (segments.length === 1 && STATIC_ALLOWED_FILES.has(first)) return next();
    if (STATIC_ALLOWED_DIRS.has(first)) return next();
    return res.status(404).send('Not found');
});

app.use(express.static(path.join(__dirname), {
    index: ['index.html'],
    extensions: ['html'],
    etag: false,
    maxAge: 0,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html') || filePath.endsWith('.js')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
        // Impede que o browser tente "adivinhar" um content-type diferente do
        // declarado (ex.: um ficheiro em uploads/ servido como image/png mas
        // sniffado como text/html) — mitigação complementar ao fix de extensão.
        res.setHeader('X-Content-Type-Options', 'nosniff');
    }
}));

// ═══════════════════════════════════════════════════════════
// 💬 MENSAGENS TÉCNICO ↔ DESPACHANTE
// ═══════════════════════════════════════════════════════════
const isTechRole = (r) => r === 'technician' || r === 'tech';
const isDispatchRole = (r) => r === 'dispatcher' || r === 'admin';

async function resolveUserName(userId, fallback) {
    try {
        const { ObjectId } = require('mongodb');
        if (!db || !ObjectId.isValid(String(userId))) return fallback;
        const u = await db.collection('users').findOne({ _id: new ObjectId(String(userId)) }, { projection: { firstName: 1, lastName: 1, name: 1, username: 1 } });
        if (!u) return fallback;
        return (u.name || `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || fallback);
    } catch (e) { return fallback; }
}

// GET /api/dispatch-messages[?technicianId=] — histórico da conversa
app.get('/api/dispatch-messages', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ message: 'Base de dados indisponível' });
        const role = req.user.role;
        let technicianId;
        if (isTechRole(role)) technicianId = String(req.user.id);
        else if (isDispatchRole(role)) technicianId = String(req.query.technicianId || '');
        else return res.status(403).json({ message: 'Acesso negado' });
        if (!technicianId) return res.status(400).json({ message: 'technicianId obrigatório' });

        const msgs = await db.collection('dispatch_messages')
            .find({ technicianId }, { projection: { _id: 0 } })
            .sort({ createdAt: -1 }).limit(100).toArray();
        res.json({ messages: msgs.reverse() });
    } catch (e) {
        res.status(500).json({ message: 'Erro ao obter mensagens' });
    }
});

// GET /api/dispatch-messages/threads — conversas (despachante/admin)
app.get('/api/dispatch-messages/threads', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ message: 'Base de dados indisponível' });
        if (!isDispatchRole(req.user.role)) return res.status(403).json({ message: 'Acesso negado' });
        const threads = await db.collection('dispatch_messages').aggregate([
            { $sort: { createdAt: -1 } },
            { $group: {
                _id: '$technicianId',
                technicianName: { $first: '$technicianName' },
                lastText: { $first: '$text' },
                lastAt: { $first: '$createdAt' },
                lastFrom: { $first: '$from' },
                unread: { $sum: { $cond: [{ $and: [{ $eq: ['$from', 'technician'] }, { $ne: ['$readByDispatcher', true] }] }, 1, 0] } }
            } },
            { $sort: { lastAt: -1 } },
            { $limit: 100 }
        ]).toArray();
        res.json({ threads: threads.map(t => ({ technicianId: t._id, technicianName: t.technicianName, lastText: t.lastText, lastAt: t.lastAt, lastFrom: t.lastFrom, unread: t.unread })) });
    } catch (e) {
        res.status(500).json({ message: 'Erro ao obter conversas' });
    }
});

// POST /api/dispatch-messages — enviar { text, technicianId? (só despachante/admin) }
app.post('/api/dispatch-messages', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ message: 'Base de dados indisponível' });
        const role = req.user.role;
        const text = String(req.body?.text || '').trim().slice(0, 1000);
        if (!text) return res.status(400).json({ message: 'Mensagem vazia' });

        let technicianId, from;
        if (isTechRole(role)) { technicianId = String(req.user.id); from = 'technician'; }
        else if (isDispatchRole(role)) {
            technicianId = String(req.body?.technicianId || '');
            from = 'dispatcher';
            if (!technicianId) return res.status(400).json({ message: 'technicianId obrigatório' });
        } else return res.status(403).json({ message: 'Acesso negado' });

        const senderName = await resolveUserName(req.user.id, from === 'technician' ? 'Técnico' : 'Despachante');
        const technicianName = from === 'technician' ? senderName : await resolveUserName(technicianId, 'Técnico');
        const msg = {
            technicianId, technicianName, from,
            senderId: String(req.user.id), senderName, text,
            createdAt: new Date(),
            readByDispatcher: from === 'dispatcher',
            readByTechnician: from === 'technician'
        };
        await db.collection('dispatch_messages').insertOne(msg);
        delete msg._id;

        if (global.io) {
            global.io.to(`user_${technicianId}`).emit('dispatch_message', msg);
            global.io.to('role_dispatcher').emit('dispatch_message', msg);
            global.io.to('role_admin').emit('dispatch_message', msg);
        }
        res.status(201).json({ success: true, message: msg });
    } catch (e) {
        console.error('❌ dispatch-messages POST:', e.message);
        res.status(500).json({ message: 'Erro ao enviar mensagem' });
    }
});

// POST /api/dispatch-messages/read — marcar como lidas { technicianId? }
app.post('/api/dispatch-messages/read', authenticateToken, async (req, res) => {
    try {
        if (!db) return res.status(503).json({ message: 'Base de dados indisponível' });
        const role = req.user.role;
        if (isTechRole(role)) {
            await db.collection('dispatch_messages').updateMany({ technicianId: String(req.user.id), from: 'dispatcher', readByTechnician: { $ne: true } }, { $set: { readByTechnician: true } });
        } else if (isDispatchRole(role)) {
            const technicianId = String(req.body?.technicianId || '');
            if (!technicianId) return res.status(400).json({ message: 'technicianId obrigatório' });
            await db.collection('dispatch_messages').updateMany({ technicianId, from: 'technician', readByDispatcher: { $ne: true } }, { $set: { readByDispatcher: true } });
        } else return res.status(403).json({ message: 'Acesso negado' });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ message: 'Erro ao atualizar mensagens' });
    }
});

// ═══════════════════════════════════════════════════════════
// ✅ LISTAS DE VERIFICAÇÃO (PDF para imprimir/preencher)
// ═══════════════════════════════════════════════════════════
app.get('/api/checklists', authenticateToken, (req, res) => {
    const { CHECKLISTS } = require('./services/checklist-templates');
    res.json({ checklists: Object.entries(CHECKLISTS).map(([slug, c]) => ({ slug, title: c.title, subtitle: c.subtitle })) });
});

app.get('/api/checklists/:slug/pdf', authenticateToken, (req, res) => {
    const { CHECKLISTS } = require('./services/checklist-templates');
    const tpl = CHECKLISTS[req.params.slug];
    if (!tpl) return res.status(404).json({ message: 'Lista de verificação não encontrada' });

    const PDFDocument = require('pdfkit');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Checklist_${req.params.slug}.pdf"`);

    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    doc.pipe(res);
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;

    doc.fontSize(18).fillColor('#000').text('FestLift — Lista de verificação', { align: 'center' });
    doc.moveDown(0.2);
    doc.fontSize(14).text(tpl.title, { align: 'center' });
    doc.fontSize(10).fillColor('#555').text(tpl.subtitle, { align: 'center' });
    doc.moveDown(0.8);

    // Cabeçalho para preencher
    doc.fillColor('#000').fontSize(10);
    const field = (label) => {
        const y = doc.y;
        doc.text(label, left, y, { continued: false, width: 90 });
        doc.moveTo(left + 90, y + 11).lineTo(left + width, y + 11).strokeColor('#999').lineWidth(0.5).stroke();
        doc.y = y + 18;
    };
    field('Elevador / morada:');
    field('Cliente:');
    field('Técnico:');
    field('Data:');
    doc.moveDown(0.5);

    tpl.sections.forEach(section => {
        if (doc.y > doc.page.height - 140) doc.addPage();
        doc.fontSize(12).fillColor('#0d6efd').text(section.title, left, doc.y);
        doc.moveDown(0.3);
        section.items.forEach(item => {
            if (doc.y > doc.page.height - 70) doc.addPage();
            const y = doc.y;
            doc.rect(left, y + 1, 10, 10).strokeColor('#000').lineWidth(0.8).stroke();
            doc.fontSize(10).fillColor('#000').text(item, left + 18, y, { width: width - 90 });
            const endY = doc.y;
            doc.fontSize(8).fillColor('#777').text('OK  N/OK  N/A', left + width - 65, y + 2, { width: 65 });
            doc.y = endY + 3;
        });
        doc.moveDown(0.6);
    });

    if (doc.y > doc.page.height - 130) doc.addPage();
    doc.fontSize(11).fillColor('#000').text('Observações:', left, doc.y);
    doc.moveDown(0.3);
    for (let i = 0; i < 3; i++) {
        const y = doc.y + 12;
        doc.moveTo(left, y).lineTo(left + width, y).strokeColor('#999').lineWidth(0.5).stroke();
        doc.y = y + 4;
    }
    doc.moveDown(1.2);
    const sy = doc.y;
    doc.fontSize(10).text('Assinatura do técnico: ______________________', left, sy);
    doc.text('Assinatura do cliente: ______________________', left + width / 2, sy);

    doc.end();
});

// Fallback для SPA - якщо файл не знайдено, віддаємо index.html
app.get('*', (req, res, next) => {
    // Agent routes registered after this wildcard — pass them through
    if (req.path.startsWith('/api/agent/')) {
        return next();
    }
    // Якщо це API запит - 404
    if (req.path.startsWith('/api/')) {
        return res.status(404).json({ success: false, message: 'API endpoint not found' });
    }
    // Ficheiros de upload não existentes — devolver 404 em vez de index.html
    // (evita que o iframe mostre a homepage quando o PDF não existe)
    if (req.path.startsWith('/uploads/')) {
        return res.status(404).send('File not found');
    }
    // Інакше - віддаємо index.html для SPA роутингу
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Запуск сервера з Socket.IO
const http = require('http');
const socketIo = require('socket.io');

const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        // Той самий allow-list, що й HTTP CORS вище (ALLOWED_ORIGINS) — раніше
        // тут стояло "*", тобто будь-який зовнішній сайт міг відкрити WS-хендшейк.
        origin: function(origin, callback) {
            if (!origin) return callback(null, true); // native clients / server-to-server
            if (!isProduction) return callback(null, true);
            const allowed = allowedOrigins.length > 0
                ? allowedOrigins.some(o => origin.startsWith(o.trim()))
                : origin.includes('festlift.pt');
            callback(allowed ? null : new Error('CORS: Origin not allowed'), allowed);
        },
        methods: ["GET", "POST"]
    }
});
global.io = io; // для monitor endpoint

// WebSocket обробка
io.engine.on('connection_error', (err) => {
    console.error('❌ Socket.IO engine error:', err.code, err.message);
});

io.on('connection', (socket) => {
    console.log('👤 WebSocket клієнт підключився:', socket.id);

    // Глобальний handler помилок сокету — запобігає падінню сервера
    socket.on('error', (err) => {
        console.error(`❌ Socket error [${socket.id}]:`, err.message);
    });
    socket.on('authenticate', (token) => {
        try {
            const decoded = jwt.verify(token, JWT_SECRET); // Використовуємо той самий JWT_SECRET що і в authenticateToken
            socket.userData = decoded;
            socket.join(`role_${decoded.role}`); // Приєднати до кімнати за роллю
            socket.join(`user_${decoded.id}`);   // Приєднати до персональної кімнати
            console.log(`✅ WebSocket автентифіковано: ${decoded.email} (${decoded.role})`);
            socket.emit('authenticated', { success: true, user: decoded });
        } catch (error) {
            console.error('❌ WebSocket auth failed');
            socket.emit('authenticated', { success: false, error: 'Invalid token' });
        }
    });
    
    // Real-time оновлення
    socket.on('lift_updated', (data) => {
        io.to('role_admin').emit('lift_updated', data);
        io.to('role_dispatcher').emit('lift_updated', data);
    });
    
    socket.on('request_created', (data) => {
        io.to('role_admin').emit('new_request', data);
        io.to('role_dispatcher').emit('new_request', data);
    });
    
    socket.on('request_assigned', (data) => {
        io.to(`user_${data.technicianId}`).emit('new_assignment', data);
    });
    
    socket.on('disconnect', () => {
        console.log('👋 WebSocket клієнт відключився:', socket.id);
    });
});

// 🤖 Init AI Agent (after io is ready, db arrives async)
agentService.init(null, io);
connectMongoPromise.then(database => agentService.setDb(database)).catch(() => {});

// ─────────────────────────────────────────────────────────────
// 🤖 AGENT API ENDPOINTS
// ─────────────────────────────────────────────────────────────

// GET pending agent notifications
app.get('/api/agent/notifications', authenticateToken, async (req, res) => {
    try {
        const role = req.user?.role;
        const email = req.user?.email;
        const data = await agentService.getPendingNotifications(role, email);
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST decision on a notification (yes / no / postpone)
app.post('/api/agent/decide', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        const { notificationId, action, reason } = req.body;
        if (!notificationId || !action) return res.status(400).json({ success: false, error: 'Missing notificationId or action' });
        const result = await agentService.handleDecision(
            notificationId, action, reason || '', req.user.id, req.user.role
        );
        res.json(result);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/agent/dismiss-all — mark all pending notifications as rejected (bulk dismiss)
app.post('/api/agent/dismiss-all', authenticateToken, requireRole('admin', 'dispatcher'), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ success: false, error: 'DB not ready' });
        const col = db.collection('agent_notifications');
        const now = new Date();

        // 1. Mark stored notifications as rejected
        const result = await col.updateMany(
            { status: { $in: ['pending', 'postponed'] } },
            { $set: { status: 'rejected', decidedAt: now, updatedAt: now } }
        );

        // 2. Also insert rejected records for live-scan overdue lifts so they are
        //    suppressed for 30 days (recentlyRejected logic in getPendingNotifications)
        const overdueLifts = await db.collection('lifts').find({
            $or: [
                { nextInspectionDate: { $lt: now, $ne: null, $exists: true } },
                { nextInspectionDate: null },
                { nextInspectionDate: { $exists: false } }
            ],
            active: { $ne: false }
        }).project({ _id: 1, municipalNumber: 1, address: 1, location: 1 }).limit(100).toArray();

        const alreadyHandled = await col.find(
            { liftId: { $in: overdueLifts.map(l => l._id) }, status: 'rejected', decidedAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }
        ).project({ liftId: 1 }).toArray();
        const handledSet = new Set(alreadyHandled.map(n => String(n.liftId)));

        const toInsert = overdueLifts
            .filter(l => !handledSet.has(String(l._id)))
            .map(l => ({
                liftId: l._id,
                liftLocation: l.municipalNumber || String(l._id),
                type: 'expiry_reminder',
                status: 'rejected',
                decidedAt: now,
                createdAt: now,
                updatedAt: now,
                _dismissedByUser: true
            }));
        if (toInsert.length > 0) await col.insertMany(toInsert);

        // Suppress live-scan (overdue/no-inspection) for 30 days so reloading doesn't re-show them all
        await db.collection('settings').updateOne(
            { _id: 'agent_settings' },
            { $set: { liveNotificationsSuppressedUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) } },
            { upsert: true }
        );

        res.json({ success: true, dismissed: result.modifiedCount + toInsert.length });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST free-text chat with agent
app.post('/api/agent/chat', authenticateToken, async (req, res) => {
    try {
        const provider = String(process.env.AI_PROVIDER || 'auto').toLowerCase();
        const hasGemini = Boolean(process.env.GEMINI_API_KEY);
        const hasOllama = Boolean(process.env.OLLAMA_BASE_URL);
        const canServeChat = hasGemini || provider === 'ollama' || hasOllama;
        if (!canServeChat) return res.status(503).json({ success: false, error: 'No AI provider configured (set GEMINI_API_KEY or OLLAMA_BASE_URL)' });
        const { message } = req.body;
        if (!message) return res.status(400).json({ success: false, error: 'Missing message' });
        const reply = await agentService.chat(message, req.user.id, req.user.role, req.user.email);
        res.json({ success: true, reply });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET cumulative findings for a lift
app.get('/api/agent/lift-history', authenticateToken, async (req, res) => {
    try {
        const { liftLocation } = req.query;
        if (!liftLocation) return res.status(400).json({ success: false, error: 'Missing liftLocation' });

        // 🔐 Клієнт може запитувати лише findings по адресах своїх власних ліфтів —
        // liftLocation це вільний текст, тому перевіряємо через agent_notifications,
        // де для кожного findings вже зберігається clientEmail власника.
        if (req.user.role === 'client') {
            if (!req.user.email) return res.status(403).json({ success: false, error: 'Acesso negado' });
            const owns = await db.collection('agent_notifications').findOne({
                liftLocation,
                clientEmail: req.user.email.toLowerCase()
            });
            if (!owns) return res.status(403).json({ success: false, error: 'Acesso negado' });
        }

        const data = await agentService.buildCumulativeQuoteContext(liftLocation);
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── CLIENT AUTONOMOUS AGENT ─────────────────────────────────────────────────

// GET /api/agent/my-problems — client proactive scan of their lifts
// Called when client opens their assistant to show any pending alerts
app.get('/api/agent/my-problems', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'client') return res.status(403).json({ success: false, error: 'Client only' });
        const scan = await agentService.scanClientLiftsForProblems(req.user.email, req.user.id);
        res.json({ success: true, data: scan });
    } catch (err) {
        console.error('❌ /api/agent/my-problems:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /api/agent/client-decide — client responds to an alert (yes/no to a quote request)
app.post('/api/agent/client-decide', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'client') return res.status(403).json({ success: false, error: 'Client only' });
        const { notificationId, action, message } = req.body;
        if (!notificationId || !action) return res.status(400).json({ success: false, error: 'Missing notificationId or action' });
        if (!['yes', 'no'].includes(action)) return res.status(400).json({ success: false, error: 'action must be yes or no' });
        const result = await agentService.handleClientDecision(
            notificationId, action, message || '', req.user
        );
        res.json(result);
    } catch (err) {
        console.error('❌ /api/agent/client-decide:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});
// ─────────────────────────────────────────────────────────────────────────────

// Must be the LAST app.use() call — Express only routes an error to handlers
// registered after the point where it was thrown, so this has to sit below
// every route (it used to be registered mid-file, silently missing errors
// from ~30 routes added after it, including everything above this line).
app.use(errorHandler);
console.log('✅ Global error handler підключено');

// Wait for MongoDB to be ready before accepting HTTP traffic.
// This prevents the "Cannot read properties of undefined (reading 'collection')"
// errors that occur when a request arrives before db is initialised after restart.
connectMongoPromise
    .then(() => {
        server.listen(PORT, '127.0.0.1', () => {
            console.log(`🚀 Unified сервер запущено на http://0.0.0.0:${PORT}`);
            console.log(`📁 Статичні файли: ${__dirname}`);
            console.log(`🔐 API endpoints: /api/*`);
            console.log(`💬 WebSocket server: ws://0.0.0.0:${PORT}`);
        });
    })
    .catch(err => {
        console.error('❌ Não é possível iniciar o servidor: falha na ligação ao MongoDB:', err.message);
        process.exit(1);
    });

// ⏰ Cron diário — marcar orçamentos expirados automaticamente
async function atualizarOrcamentosExpirados() {
    try {
        const mongoose = require('mongoose');
        if (mongoose.connection.readyState !== 1) return;
        const result = await mongoose.connection.db.collection('orcamentos').updateMany(
            { status: 'enviado', validadeAte: { $lt: new Date() } },
            { $set: { status: 'expirado' } }
        );
        if (result.modifiedCount > 0) {
            console.log(`⏰ Cron: ${result.modifiedCount} orçamento(s) marcado(s) como expirado`);
        }
    } catch (err) {
        console.error('❌ Cron expirado erro:', err.message);
    }
}
// Executar imediatamente ao iniciar e depois a cada 24h
atualizarOrcamentosExpirados();
setInterval(atualizarOrcamentosExpirados, 24 * 60 * 60 * 1000);

// ─────────────────────────────────────────────────────────────────────────────
// ⏰ PLANIFICADOR DE MANUTENÇÃO AUTOMÁTICA
// Todos os dias às 07:00 verifica elevadores com manutenção em atraso
// e cria pedidos automáticos para os técnicos atribuídos.
// Intervalo de manutenção por defeito: 30 dias (configurable via env MANUT_INTERVAL_DAYS)
// ─────────────────────────────────────────────────────────────────────────────
async function agendarManutencaoAutomatica() {
    try {
        if (!db) return;

        const INTERVAL_DAYS = parseInt(process.env.MANUT_INTERVAL_DAYS || '30');
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const overdueThreshold = new Date(today);
        overdueThreshold.setDate(overdueThreshold.getDate() - INTERVAL_DAYS);

        // 1. Buscar elevadores com técnico atribuído e que estejam operacionais
        const lifts = await db.collection('lifts').find(
            { technician: { $exists: true, $ne: null }, status: { $nin: ['out_of_service', 'inactive'] } },
            { projection: { _id: 1, municipalNumber: 1, address: 1, client: 1, technician: 1 } }
        ).toArray();

        if (!lifts.length) return;

        const liftIds = lifts.map(l => l._id.toString());

        // 2. Última manutenção completa por elevador (inspections ou requests concluídos)
        const lastMaintMap = {};

        const lastInspections = await db.collection('inspections').aggregate([
            { $match: {
                liftId: { $in: liftIds },
                visitType: { $in: ['maintenance', 'Manutenção', 'manutencao'] }
            }},
            { $sort: { data: -1 } },
            { $group: { _id: '$liftId', lastDate: { $first: '$data' } } }
        ]).toArray();
        lastInspections.forEach(r => { lastMaintMap[r._id] = new Date(r.lastDate); });

        const lastRequests = await db.collection('requests').aggregate([
            { $match: {
                liftId: { $in: liftIds },
                type: 'maintenance',
                status: { $in: ['completed', 'resolved'] }
            }},
            { $sort: { createdAt: -1 } },
            { $group: { _id: '$liftId', lastDate: { $first: '$createdAt' } } }
        ]).toArray();
        lastRequests.forEach(r => {
            const d = new Date(r.lastDate);
            if (!lastMaintMap[r._id] || d > lastMaintMap[r._id]) lastMaintMap[r._id] = d;
        });

        // 3. Pedidos de manutenção já pendentes (para evitar duplicados)
        const pendingRequests = await db.collection('requests').find(
            { liftId: { $in: liftIds }, type: 'maintenance', status: { $in: ['new', 'pending', 'assigned', 'in_progress'] } },
            { projection: { liftId: 1 } }
        ).toArray();
        const alreadyPending = new Set(pendingRequests.map(r => r.liftId));

        // 4. Filtrar elevadores com manutenção em atraso
        const overdue = lifts.filter(lift => {
            const id = lift._id.toString();
            if (alreadyPending.has(id)) return false; // já tem pedido aberto
            const last = lastMaintMap[id];
            if (!last) return true; // nunca fez manutenção
            return last <= overdueThreshold;
        });

        if (!overdue.length) {
            console.log(`⏰ Manutenção automática: todos os ${lifts.length} elevadores em dia.`);
            return;
        }

        // 5. Criar pedidos para elevadores em atraso
        let created = 0;

        for (let i = 0; i < overdue.length; i++) {
            const lift = overdue[i];
            const addr = lift.address
                ? [lift.address.street, lift.address.city].filter(Boolean).join(', ')
                : 'Endereço não disponível';
            const liftLabel = lift.municipalNumber ? `Elevador №${lift.municipalNumber}` : 'Elevador';
            const requestNumber = await getNextRequestNumber();

            await db.collection('requests').insertOne({
                requestNumber,
                type: 'maintenance',
                title: `Manutenção técnica — ${liftLabel}`,
                description: `Manutenção periódica automática (intervalo: ${INTERVAL_DAYS} dias).`,
                status: 'new',
                priority: 'medium',
                liftId: lift._id.toString(),
                liftMunicipalNumber: lift.municipalNumber || '',
                liftAddress: addr,
                liftClient: lift.client || '',
                technician: lift.technician,
                technicianId: lift.technician,
                assignedTo: lift.technician,
                scheduledAt: today.toISOString(),
                source: 'auto_scheduler',
                createdBy: 'Sistema Automático',
                createdByUserId: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            });
            created++;
        }

        console.log(`⏰ Manutenção automática: ${created} pedido(s) criado(s) de ${lifts.length} elevador(es).`);
    } catch (err) {
        console.error('❌ Erro no agendamento automático de manutenção:', err.message);
    }
}

// Calcular delay até próximas 07:00
function _msUntil7am() {
    const now = new Date();
    const next7 = new Date(now);
    next7.setHours(7, 0, 0, 0);
    if (next7 <= now) next7.setDate(next7.getDate() + 1);
    return next7 - now;
}

// Primeira execução às 07:00, depois a cada 24h
setTimeout(() => {
    agendarManutencaoAutomatica();
    setInterval(agendarManutencaoAutomatica, 24 * 60 * 60 * 1000);
}, _msUntil7am());

module.exports = { app, server, io };