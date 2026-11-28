/**
 * PDF OCR via Gemini Vision
 * ===========================
 * Fallback для сканованих PDF-файлів:
 * 1. pdftoppm конвертує сторінки в зображення
 * 2. Gemini Vision витягує текст з зображень
 * 3. Повертає повний текст для подальшого парсингу клауз
 */

const { execSync, spawnSync } = require('child_process');
const fsSync = require('fs');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { GoogleGenerativeAI } = require('@google/generative-ai');

// ─── GEMINI RESPONSE CACHE ──────────────────────────────────────────
// Кеш по SHA-256 хешу вмісту файлу. TTL 24 год. Макс 200 записів.
const _geminiCache = new Map(); // key: sha256hex → { result, expiresAt }
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 години
const CACHE_MAX_SIZE = 200;

function _cacheGet(key) {
    const entry = _geminiCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) { _geminiCache.delete(key); return null; }
    return entry.result;
}

function _cacheSet(key, result) {
    // Видаляємо найстаріші записи якщо перевищено ліміт
    if (_geminiCache.size >= CACHE_MAX_SIZE) {
        const oldest = _geminiCache.keys().next().value;
        _geminiCache.delete(oldest);
    }
    _geminiCache.set(key, { result, expiresAt: Date.now() + CACHE_TTL_MS });
}

function _fileHash(filePath) {
    try {
        const data = fsSync.readFileSync(filePath);
        return crypto.createHash('sha256').update(data).digest('hex');
    } catch {
        return null;
    }
}

function _textHash(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}
// ────────────────────────────────────────────────────────────────────

/**
 * Перевіряє чи PDF є скановим (мало тексту для text-based, багато для scanned)
 * @param {string} text - Витягнутий текст pdf-parse
 * @returns {boolean}
 */
function isLikelyScanned(text) {
    if (!text) return true;
    const cleaned = text.replace(/\s+/g, ' ').trim();
    // Якщо менше 200 символів реального тексту — скоріше за все скан
    // Або якщо менше 20 унікальних символів — вірогідно покручений текст (garbled extraction)
    const uniqueChars = new Set(text.replace(/\s/g, '')).size;
    return cleaned.length < 200 || uniqueChars < 20;
}

/**
 * Fallback sem binários externos: renderiza páginas com pdf.js (incluído no pdf-parse) + canvas.
 * Cobre PDFs com texto em contornos/vetores. PDFs só com imagens em formatos que o pdf.js
 * antigo não decodifica saem em branco — páginas em branco são descartadas.
 */
async function renderWithPdfjs(pdfPath, maxPages) {
    const { createCanvas, Image } = require('canvas');
    if (typeof global.Image === 'undefined') global.Image = Image;
    // pdf.js 1.10 faz `imgData instanceof HTMLElement` ao pintar imagens inline; no Node isso lança
    // ReferenceError dentro de um callback assíncrono e o render() ficava pendurado para sempre.
    if (typeof global.HTMLElement === 'undefined') global.HTMLElement = class HTMLElement {};
    const pdfjs = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
    pdfjs.disableWorker = true;

    const canvasFactory = {
        create(w, h) { const canvas = createCanvas(w, h); return { canvas, context: canvas.getContext('2d') }; },
        reset(o, w, h) { o.canvas.width = w; o.canvas.height = h; },
        destroy() {}
    };

    const doc = await pdfjs.getDocument({ data: new Uint8Array(await fs.readFile(pdfPath)) }).promise;
    const images = [];
    for (let p = 1; p <= Math.min(doc.numPages, maxPages); p++) {
        const page = await doc.getPage(p);
        const viewport = page.getViewport(2.5);
        const { canvas, context } = canvasFactory.create(viewport.width, viewport.height);
        context.fillStyle = '#fff';
        context.fillRect(0, 0, viewport.width, viewport.height);
        try {
            await Promise.race([
                page.render({ canvasContext: context, viewport, canvasFactory }).promise,
                new Promise((_, rej) => setTimeout(() => rej(new Error('render timeout 45s')), 45000))
            ]);
        } catch (e) {
            console.warn(`   ⚠️ pdf.js could not render page ${p}: ${e.message}`);
            continue;
        }
        // Página em branco = conteúdo que o pdf.js não conseguiu desenhar
        const px = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let ink = false;
        for (let i = 0; i < px.length; i += 4 * 97) { if (px[i] < 250) { ink = true; break; } }
        if (!ink) { console.warn(`   ⚠️ page ${p} rendered blank, skipping`); continue; }
        images.push({ base64: canvas.toBuffer('image/png').toString('base64'), mimeType: 'image/png' });
    }
    console.log(`   ✅ pdf.js rendered ${images.length} page image(s)`);
    return images;
}

/**
 * Конвертує PDF в масив base64 зображень за допомогою pdftoppm
 * @param {string} pdfPath - Шлях до PDF файлу
 * @param {number} maxPages - Максимальна кількість сторінок (дефолт 5)
 * @returns {Array<{base64: string, mimeType: string}>}
 */
async function pdfToImages(pdfPath, maxPages = 10) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-'));
    const outputPrefix = path.join(tmpDir, 'page');
    
    try {
        console.log(`🖼️ Converting PDF to images: ${pdfPath}`);
        console.log(`   tmpDir: ${tmpDir}`);
        
        // pdftoppm: -r 400 (high resolution for OCR accuracy), -l maxPages, -png
        const result = spawnSync('pdftoppm', [
            '-r', '400',
            '-l', String(maxPages),
            '-png',
            pdfPath,
            outputPrefix
        ], { timeout: 120000 });
        
        if (result.error || result.status !== 0) {
            // pdftoppm não instalado (ou falhou) — render em Node (pdf.js + canvas)
            const why = result.error ? result.error.message : (result.stderr?.toString() || `exit ${result.status}`);
            console.warn(`⚠️ pdftoppm unavailable (${why.trim()}), falling back to pdf.js renderer`);
            return await renderWithPdfjs(pdfPath, maxPages);
        }
        
        // Читаємо всі PNG файли
        const files = fsSync.readdirSync(tmpDir)
            .filter(f => f.endsWith('.png'))
            .sort() // page-1.png, page-2.png, ...
            .slice(0, maxPages);
        
        console.log(`   ✅ Created ${files.length} page images`);
        
        const images = [];
        for (const file of files) {
            const imgPath = path.join(tmpDir, file);
            const data = await fs.readFile(imgPath);
            images.push({
                base64: data.toString('base64'),
                mimeType: 'image/png'
            });
        }
        
        return images;
    } finally {
        // Прибираємо тимчасові файли
        try {
            const files = fsSync.readdirSync(tmpDir);
            for (const f of files) {
                fsSync.unlinkSync(path.join(tmpDir, f));
            }
            fsSync.rmdirSync(tmpDir);
        } catch (e) {
            console.warn('⚠️ Could not clean up tmp dir:', e.message);
        }
    }
}

/**
 * Витягує текст зі зображень через Gemini Vision
 * @param {Array<{base64, mimeType}>} images
 * @param {string} apiKey
 * @returns {string} - Витягнутий текст
 */
async function extractTextWithGemini(images, apiKey) {
    const genAI = new GoogleGenerativeAI(apiKey);
    // temperature 0: OCR tem de ser reprodutível (o mesmo PDF dava textos diferentes e quebrava os parsers determinísticos)
    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash', generationConfig: { temperature: 0 } });
    
    console.log(`🤖 Sending ${images.length} page(s) to Gemini Vision for OCR...`);
    
    const imageParts = images.map(img => ({
        inlineData: {
            data: img.base64,
            mimeType: img.mimeType
        }
    }));
    
    const prompt = `You are an expert OCR engine specialized in Portuguese elevator inspection reports (Relatório de Inspeção de Elevadores / Relatório de Inspecção de Ascensores).

Extract ALL visible text from this document image with maximum fidelity.

CRITICAL RULES:
1. PORTUGUESE CHARACTERS: Preserve exactly — ã â á à ç é ê í ó ô ú ü Ã Â Á À Ç É Ê Í Ó Ô Ú
2. VIOLATION CODES: Extract C1, C2, C3 exactly as written (case-sensitive, never omit)
3. LEGAL REFERENCES: Keep exact format — Decreto-Lei n.º 320/2002, Art.º 4.º, Portaria n.º 123/2004, DL, Port., Artigo
4. NUMBERS & CODES: Reproduce exactly — report numbers, lift IDs, dates (DD/MM/YYYY), NIF, certificate numbers
5. TABLE STRUCTURE: Keep each row on its own line and separate columns with spaces only — NEVER use the pipe character | or markdown tables; continuation lines of a clause are plain indented text
6. SIGNATURES & STAMPS: Extract all text from stamps, seals, watermarks if readable
7. HEADERS/FOOTERS: Include page numbers, company names, document titles
8. CASE SENSITIVITY: UPPERCASE stays UPPERCASE, lowercase stays lowercase
9. ILLEGIBLE TEXT: Write [ilegível] — never guess
10. NO FORMATTING: Plain text only — no markdown (* _ # ** — [[ ]])
11. NO OMISSIONS: Never summarize, skip or paraphrase any section
12. SUB-CLAUSES: If violations appear as sub-items under C1/C2/C3, preserve the hierarchy with indentation

Output ONLY the raw extracted text. No preamble, no explanation.`;
    
    const result = await model.generateContent([prompt, ...imageParts]);
    const response = await result.response;
    const text = response.text();
    
    console.log(`   ✅ Gemini Vision extracted ${text.length} characters`);
    return text;
}

/**
 * OCR local gratuito (Tesseract, sem limites de quota). Fallback quando o Gemini falha/está sem quota.
 * Requer: tesseract-ocr + tesseract-ocr-por (apt).
 */
function extractTextWithTesseract(images) {
    const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tess-'));
    try {
        const pages = [];
        images.forEach((img, i) => {
            const f = path.join(tmpDir, `p${i + 1}.png`);
            fsSync.writeFileSync(f, Buffer.from(img.base64, 'base64'));
            // --psm 6: bloco uniforme de texto (mantém linhas de tabela); por+eng
            const r = spawnSync('tesseract', [f, 'stdout', '-l', 'por+eng', '--psm', '6'], { timeout: 120000, maxBuffer: 20 * 1024 * 1024 });
            if (r.error) throw new Error(`tesseract: ${r.error.message}`);
            if (r.status !== 0) throw new Error(`tesseract exit ${r.status}: ${r.stderr?.toString().slice(0, 200)}`);
            pages.push(r.stdout.toString());
        });
        const text = pages.join('\n');
        console.log(`   ✅ Tesseract extracted ${text.length} characters`);
        return text;
    } finally {
        try { fsSync.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
}

/**
 * ГОЛОВНА ФУНКЦІЯ: OCR сканованого PDF
 * Використовується як fallback коли pdf-parse повертає мало тексту
 * 
 * @param {string} pdfPath - Шлях до PDF файлу
 * @param {string} apiKey - Gemini API key
 * @param {number} maxPages - Максимум сторінок для аналізу
 * @returns {{success: boolean, text: string, method: string}}
 */
async function ocrPDF(pdfPath, apiKey, maxPages = 10) {
    try {
        // Перевіряємо кеш по хешу файлу
        const fileHash = _fileHash(pdfPath);
        const cacheKey = fileHash ? `ocr:${fileHash}` : null;
        if (cacheKey) {
            const cached = _cacheGet(cacheKey);
            if (cached) {
                console.log(`⚡ OCR cache HIT: ${pdfPath}`);
                return { ...cached, fromCache: true };
            }
        }
        // Конвертуємо в зображення
        const images = await pdfToImages(pdfPath, maxPages);
        
        if (!images || images.length === 0) {
            return {
                success: false,
                text: '',
                method: 'ocr_failed',
                error: 'Could not convert PDF to images'
            };
        }
        
        // Gemini Vision primeiro (melhor qualidade); se falhar (quota 429, sem chave) → Tesseract local
        let text, method;
        try {
            if (!apiKey) throw new Error('GEMINI_API_KEY not configured');
            text = await extractTextWithGemini(images, apiKey);
            method = 'gemini_vision_ocr';
        } catch (gErr) {
            console.warn(`⚠️ Gemini OCR failed (${String(gErr.message).split('\n')[0].slice(0, 120)}) — fallback Tesseract`);
            text = extractTextWithTesseract(images);
            method = 'tesseract_ocr';
        }

        const ocrResult = {
            success: true,
            text: text,
            method,
            pagesProcessed: images.length
        };

        // Зберігаємо в кеш
        if (cacheKey) _cacheSet(cacheKey, ocrResult);

        return ocrResult;
        
    } catch (error) {
        console.error('❌ OCR error:', error.message);
        return {
            success: false,
            text: '',
            method: 'ocr_error',
            error: error.message
        };
    }
}

/**
 * GEMINI STRUCTURED PARSER
 * Використовує Gemini для витягування структурованих даних з тексту документа.
 * Працює як для OCR-текстів, так і для текстових PDF.
 * Значно точніше за regex для складних форматів.
 *
 * @param {string} text - Повний текст документа (OCR або txt PDF)
 * @param {string} apiKey - Gemini API key
 * @returns {Object|null} - Структурований об'єкт або null при помилці
 */
async function extractStructuredWithGemini(text, apiKey) {
    if (!apiKey || !text || text.length < 100) return null;

    // Кеш по хешу тексту (перші 60000 символів — те що йде в промпт)
    const textHash = _textHash(text.substring(0, 60000));
    const cacheKey = `structured:${textHash}`;
    const cached = _cacheGet(cacheKey);
    if (cached) {
        console.log('⚡ Gemini structured cache HIT');
        return cached;
    }

    try {
        const genAI = new GoogleGenerativeAI(apiKey);
        const model = genAI.getGenerativeModel({
            model: 'gemini-2.5-flash',
            generationConfig: {
                temperature: 0.1,        // Майже детерміністично
                topP: 0.95,
                maxOutputTokens: 8192,
            }
        });

        const prompt = `You are an expert parser for Portuguese elevator inspection reports (Relatório de Inspeção / Inspecção de Elevador / Ascensor).

Analyze the following document text and extract ALL information into a JSON object.

RULES:
1. Extract EVERY violation/clause (C1, C2, C3) — never skip any
2. For each violation extract: classification (C1/C2/C3), article reference, full description text
3. Preserve Portuguese accents and special characters exactly
4. If a field is not found, use null (not empty string)
5. Return ONLY valid JSON — no markdown, no explanation, no code blocks
6. For violations with sub-items, list each sub-item as a separate violation entry

JSON STRUCTURE (return exactly this format):
{
  "metadata": {
    "reportNumber": "string or null",
    "date": "DD/MM/YYYY or null",
    "liftId": "string or null",
    "location": "full address string or null",
    "inspector": "full name or null",
    "company": "inspection company name or null",
    "approved": true/false/null,
    "reportType": "Relatório de Inspecção / Relatório de Inspeção / Certificado or null"
  },
  "violations": [
    {
      "classification": "C1" or "C2" or "C3",
      "article": "Art.º X.º / Artigo X / DL 320/2002 Art. X or null",
      "description": "full violation description text in Portuguese",
      "subClause": "sub-clause identifier or null"
    }
  ],
  "conclusion": "full conclusion text or null",
  "passed": true/false/null
}

DOCUMENT TEXT:
---
${text.substring(0, 60000)}
---

Return ONLY the JSON object:`;

        console.log('🤖 Gemini structured extraction starting...');
        const result = await model.generateContent(prompt);
        const response = await result.response;
        let raw = response.text().trim();

        // Видаляємо markdown-обгортку якщо Gemini все-таки її додав
        raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();

        const parsed = JSON.parse(raw);
        console.log(`✅ Gemini structured extraction: ${parsed.violations?.length || 0} violations found`);
        _cacheSet(cacheKey, parsed);
        return parsed;

    } catch (err) {
        console.warn('⚠️ Gemini structured extraction failed:', err.message);
        return null;
    }
}

module.exports = {
    isLikelyScanned,
    ocrPDF,
    pdfToImages,
    extractTextWithGemini,
    extractTextWithTesseract,
    extractStructuredWithGemini
};
