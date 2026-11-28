const fs = require('fs');
const path = require('path');
const iconv = require('iconv-lite');
const { XMLParser } = require('fast-xml-parser');
const Lift = require('../models/Lift');
const SaftImport = require('../models/SaftImport');
const SaftSettings = require('../models/SaftSettings');
const DebtorAlertLog = require('../models/DebtorAlertLog');
const emailService = require('../services/emailService');
const LiftInvoice = require('../models/LiftInvoice');

const ALERT_COOLDOWN_DAYS = 30;

// ── helpers ──────────────────────────────────────────────────────────────────

// record.filename é o nome escolhido por quem faz o upload. Guardar o ficheiro
// com esse nome deixava ficar um "payload.html" dentro de uploads/saft — um
// documento HTML servido a partir da própria origem da app a qualquer sessão
// válida. O nome em disco passa a ser sempre sanitizado e sempre .xml; o nome
// original continua guardado no registo, apenas para ser mostrado na UI.
const saftStoredFileName = (filename) => {
    const base = path.basename(String(filename || ''))
        .replace(/\.[^.]*$/, '')            // descartar a extensão do cliente
        .replace(/[^A-Za-z0-9._-]/g, '_')   // só caracteres seguros
        .replace(/^[._]+/, '')              // nada de ficheiros ocultos
        .slice(0, 100);
    return `${base || 'saft'}.xml`;
};

const toArray = (v) => {
    if (!v) return [];
    return Array.isArray(v) ? v : [v];
};

const parseDate = (s) => {
    if (!s) return null;
    const d = new Date(String(s).substring(0, 10));
    return isNaN(d) ? null : d;
};

const daysBetween = (a, b) =>
    Math.floor((b - a) / (1000 * 60 * 60 * 24));

// ── XML parser config ─────────────────────────────────────────────────────────

const xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '_',
    parseTagValue: true,
    parseAttributeValue: false,
    trimValues: true,
    isArray: (tag) => [
        'Customer', 'Invoice', 'Payment', 'Line', 'SourceDocumentID',
    ].includes(tag),
});

// ── main upload handler ───────────────────────────────────────────────────────

exports.uploadSaft = async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, message: 'Nenhum ficheiro SAF-T enviado.' });
    }

    const filePath = req.file.path;
    const warnings = [];

    try {
        const xml = fs.readFileSync(filePath, 'utf8');
        const parsed = xmlParser.parse(xml);
        const root = parsed?.AuditFile || parsed;

        // ── header ────────────────────────────────────────────────────────────
        const header = root?.Header || {};
        const period = {
            start:      parseDate(header.StartDate),
            end:        parseDate(header.EndDate),
            fiscalYear: String(header.FiscalYear || ''),
        };
        const taxEntity   = String(header.TaxEntity   || '');
        const softwareName = String(header.SoftwareCertificateNumber || header.ProductID || '');

        // ── customers ─────────────────────────────────────────────────────────
        const rawCustomers = toArray(root?.MasterFiles?.Customer);
        const customerMap = {}; // CustomerID → customer data
        rawCustomers.forEach(c => {
            const id  = String(c.CustomerID || '').trim();
            const nif = String(c.CustomerTaxID || '').trim();
            if (!id || !nif) return;
            customerMap[id] = {
                id,
                nif,
                name:       String(c.CompanyName || c.CustomerTaxID || '').trim(),
                street:     String(c.BillingAddress?.AddressDetail || '').trim(),
                postalCode: String(c.BillingAddress?.PostalCode    || '').trim(),
                city:       String(c.BillingAddress?.City          || '').trim(),
            };
        });

        // ── invoices ──────────────────────────────────────────────────────────
        const rawInvoices = toArray(root?.SourceDocuments?.SalesInvoices?.Invoice);
        const invoiceMap = {}; // invoiceNo → { custId, gross, date, type, status }
        rawInvoices.forEach(inv => {
            const no      = String(inv.InvoiceNo || '').trim();
            const type    = String(inv.InvoiceType || '').trim();
            const status  = String(inv.InvoiceStatus?.InvoiceStatus || 'N').trim();
            const gross   = parseFloat(inv.DocumentTotals?.GrossTotal) || 0;
            const date    = parseDate(inv.InvoiceDate);
            const dueDate = date ? new Date(date.getTime() + 30 * 24 * 60 * 60 * 1000) : null;
            const custId  = String(inv.CustomerID || '').trim();
            if (!no || !custId) return;

            const rawLines = toArray(inv.Line || inv.Lines?.Line);
            const lines = rawLines.map(l => {
                const net  = parseFloat(l.CreditAmount || l.DebitAmount || 0);
                const pct  = parseFloat(l.Tax?.TaxPercentage || 0);
                return {
                    description: String(l.Description || l.ProductDescription || '').trim(),
                    quantity:    parseFloat(l.Quantity || 1),
                    unitPrice:   parseFloat(l.UnitPrice || 0),
                    netAmount:   net,
                    taxPct:      pct,
                    grossAmount: +(net * (1 + pct / 100)).toFixed(2),
                };
            }).filter(l => l.description);

            invoiceMap[no] = { no, type, status, gross, date, dueDate, custId, lines };
        });

        // ── payments — build paid amounts per invoice ─────────────────────────
        const rawPayments = toArray(root?.SourceDocuments?.Payments?.Payment);
        const paidMap = {}; // invoiceNo → total amount paid
        rawPayments.forEach(pmt => {
            // SAF-T PT v1.04 (Portaria 302/2016): Line is direct child of Payment
            // SAF-T PT v1.01 (older): Line is nested under Lines
            const lines = toArray(pmt.Line || pmt.Lines?.Line);
            lines.forEach(line => {
                // Moloni SAF-T: CreditAmount = NET (sem IVA); Tax.TaxPercentage = 23
                // Tax.TaxAmount NÃO existe no Moloni SAF-T — calcular via percentagem
                const baseAmt = parseFloat(line.DebitAmount || line.CreditAmount || 0);
                const taxPct  = parseFloat(line.Tax?.TaxPercentage || 0);
                const lineAmt = taxPct > 0 ? +(baseAmt * (1 + taxPct / 100)).toFixed(2) : baseAmt;
                toArray(line.SourceDocumentID).forEach(src => {
                    const origNo = String(src.OriginatingON || '').trim();
                    if (!origNo || lineAmt <= 0) return;
                    paidMap[origNo] = (paidMap[origNo] || 0) + lineAmt;
                });
            });
        });

        // ── 1a. Match NIFs → lifts by moloniCode (SAF-T CustomerID) ─────────────
        // Primary: each prédio has its own Moloni client code stored in lift.moloniCode.
        // Fallback: postal code + street keyword + exact house number (all three required
        //   to avoid matching multiple buildings on the same street).
        const liftsUpdated = [];
        const updatedLiftIds = new Set();

        // Extract house number from Portuguese address strings
        // "Rua Casal da Serra nº19" → "19"  |  "Av. de Brasilia nº 22" → "22"
        const extractHouseNum = (s) => {
            const m = String(s).match(/n[.º°]?\s*(\d+)/i) || String(s).match(/(\d+)\s*[A-Za-z-]?\s*$/);
            return m ? m[1] : null;
        };

        for (const cust of Object.values(customerMap)) {
            if (!cust.nif) continue;

            // Primary: moloniCode = SAF-T CustomerID (exact, per-building match)
            let foundViaMoloniCode = false;
            if (cust.id) {
                const lifts = await Lift.find(
                    { moloniCode: cust.id },
                    '_id municipalNumber address nif'
                ).lean();
                for (const lift of lifts) {
                    if (lift.nif === cust.nif || updatedLiftIds.has(String(lift._id))) continue;
                    await Lift.updateOne({ _id: lift._id }, { $set: { nif: cust.nif } });
                    updatedLiftIds.add(String(lift._id));
                    liftsUpdated.push({ liftId: lift._id, municipalNumber: lift.municipalNumber, nif: cust.nif, street: lift.address?.street, matchedBy: 'moloniCode' });
                    foundViaMoloniCode = true;
                }
            }
            if (foundViaMoloniCode) continue;

            // Fallback: postal code + street keyword + exact house number
            if (cust.postalCode && cust.street) {
                const houseNum = extractHouseNum(cust.street);
                const keyword  = cust.street.split(/\s+/).find(w => w.length > 4);
                if (!keyword || !houseNum) continue;

                const lifts = await Lift.find(
                    {
                        $and: [
                            { 'address.zipCode':  cust.postalCode },
                            { 'address.street': { $regex: keyword,                $options: 'i' } },
                            { 'address.street': { $regex: `\\b${houseNum}\\b` } },
                        ],
                    },
                    '_id municipalNumber address nif'
                ).lean();
                for (const lift of lifts) {
                    if (lift.nif === cust.nif || updatedLiftIds.has(String(lift._id))) continue;
                    await Lift.updateOne({ _id: lift._id }, { $set: { nif: cust.nif } });
                    updatedLiftIds.add(String(lift._id));
                    liftsUpdated.push({ liftId: lift._id, municipalNumber: lift.municipalNumber, nif: cust.nif, street: lift.address?.street, matchedBy: 'address' });
                }
            }
        }

        // ── 1b. Match NIFs → lifts by client name (company name in SAF-T) ───────
        // For management companies: billing address ≠ building address.
        // Match SAF-T CompanyName → DB clientName using significant-word tokens.
        const normalise = (s) => String(s || '')
            .toLowerCase()
            .normalize('NFD').replace(/[̀-ͯ]/g, '')
            .replace(/[^a-z0-9\s]/g, '')
            .replace(/\s+/g, ' ')
            .trim();

        // Generic words common in Portuguese company names — not discriminative
        const STOPWORDS = new Set([
            'adm', 'admin', 'administracao', 'administrador', 'administradores',
            'condominio', 'condominios', 'condominium',
            'lda', 'ltda', 'unip', 'sgps', 'sociedade', 'gestao',
            'rua', 'avenida', 'praceta', 'praca', 'largo', 'estrada',
            'numero', 'edificio',
        ]);

        const sigTokens = (name) => normalise(name)
            .split(' ')
            .filter(w => w.length >= 5 && !STOPWORDS.has(w));

        for (const cust of Object.values(customerMap)) {
            if (!cust.nif || !cust.name) continue;
            const tokens = sigTokens(cust.name).slice(0, 3);
            // Require at least 1 token of ≥5 chars that is not generic
            if (!tokens.length) continue;

            // Build query: clientName must contain ALL tokens
            const tokenQueries = tokens.map(t => ({ clientName: { $regex: t, $options: 'i' } }));
            const nameQuery = tokenQueries.length === 1 ? tokenQueries[0] : { $and: tokenQueries };

            const lifts = await Lift.find(
                {
                    ...nameQuery,
                    $or: [{ nif: { $exists: false } }, { nif: null }, { nif: '' }],
                },
                '_id municipalNumber address nif clientName'
            ).lean();

            for (const lift of lifts) {
                if (updatedLiftIds.has(String(lift._id))) continue;
                // Verify reverse: SAF-T tokens found in lift clientName
                const liftNorm = normalise(lift.clientName);
                const matched = tokens.filter(t => liftNorm.includes(t)).length;
                if (matched < tokens.length) continue; // all tokens must match

                await Lift.updateOne({ _id: lift._id }, { $set: { nif: cust.nif } });
                updatedLiftIds.add(String(lift._id));
                liftsUpdated.push({
                    liftId:          lift._id,
                    municipalNumber: lift.municipalNumber,
                    nif:             cust.nif,
                    street:          lift.address?.street,
                    matchedBy:       'name:' + (lift.clientName || ''),
                });
            }
        }

        // ── 2. Detect debtors ─────────────────────────────────────────────────
        const OVERDUE_DAYS = parseInt(process.env.SAFT_OVERDUE_DAYS) || 30;
        // Use SAF-T EndDate as reference — not today — so old SAF-T files don't
        // flag all invoices as overdue just because time has passed since export.
        const today = new Date(); // sempre hoje — faturas antigas não pagas são devedores reais

        // Group outstanding invoices by customer
        const debtorMap = {}; // custId → { invoices[], totalOutstanding }
        for (const inv of Object.values(invoiceMap)) {
            // Only FT and FR are chargeable; NC are credit notes (negative)
            if (!['FT', 'FR', 'ND'].includes(inv.type)) continue;
            if (inv.status === 'A') continue; // anulada
            if (!inv.date) continue;

            // FR = Fatura-Recibo — por definição fiscal PT, já paga no momento da emissão
            // (documento único fatura+recibo). O Moloni nem sempre gera um Payment
            // separado para FR, pelo que não se pode depender de paidMap para este tipo.
            const paid  = inv.type === 'FR' ? inv.gross : (paidMap[inv.no] || 0);
            const outstanding = Math.max(0, inv.gross - paid);
            if (outstanding < 0.01) continue; // paid in full

            const days = daysBetween(inv.date, today);
            if (days < OVERDUE_DAYS) continue; // not yet overdue

            if (!debtorMap[inv.custId]) {
                debtorMap[inv.custId] = { invoices: [], totalOutstanding: 0 };
            }
            debtorMap[inv.custId].invoices.push({
                invoiceNo:   inv.no,
                invoiceDate: inv.date,
                invoiceType: inv.type,
                grossTotal:  inv.gross,
                amountPaid:  paid,
                outstanding,
                daysOverdue: days,
            });
            debtorMap[inv.custId].totalOutstanding += outstanding;
        }

        // ── 3. Build debtors — prefer pendentes (accumulated) over SAF-T monthly ──
        const settings = await SaftSettings.findOne({ key: 'global' }).lean();
        const ignoredNifs = new Set((settings?.ignoredNifs || []).map(n => String(n).trim()));

        const debtors = [];
        const alertsSent = 0;

        // If a pendentes was imported within 90 days, use it — it shows ALL outstanding
        // invoices accumulated across all months, not just this SAF-T period.
        // Only makes sense for a SAF-T whose own period is itself recent — a historical
        // backfill (e.g. re-importing 2021 invoices today) must never be stamped with
        // today's global pendentes snapshot.
        const pendentes = settings?.pendentes;
        const pendDaysOld = pendentes?.importedAt
            ? daysBetween(pendentes.importedAt, new Date())
            : 999;
        const periodEnd = period.end || period.start;
        const periodIsRecent = periodEnd ? daysBetween(periodEnd, new Date()) <= 90 : true;

        if (pendentes?.debtors?.length && pendDaysOld <= 90 && periodIsRecent) {
            // Use pendentes as the authoritative debtor source for this SAF-T record
            for (const d of pendentes.debtors) {
                if (ignoredNifs.has(d.customerTaxId)) continue;
                debtors.push({
                    customerTaxId:    d.customerTaxId,
                    customerName:     d.customerName,
                    clientEmail:      d.clientEmail,
                    totalOutstanding: d.totalOutstanding,
                    alertSent:        false,
                    invoices:         d.invoices,
                });
            }
        } else {
            // Fallback: detect from this SAF-T file only
            for (const [custId, data] of Object.entries(debtorMap)) {
                const cust = customerMap[custId];
                if (!cust || ignoredNifs.has(cust.nif)) continue;

                let lift = await Lift.findOne({ nif: cust.nif }, 'clientEmail').lean();
                // Fallback: match by billing address from SAF-T when NIF not yet linked to lift
                if (!lift?.clientEmail && cust.postalCode && cust.street) {
                    const keyword  = cust.street.split(/\s+/).find(w => w.length > 4);
                    const houseNum = (cust.street.match(/n[.º°]?\s*(\d+)/i) || cust.street.match(/(\d+)\s*[A-Za-z-]?\s*$/))?.[1];
                    if (keyword && houseNum) {
                        lift = await Lift.findOne({
                            $and: [
                                { 'address.zipCode':  cust.postalCode },
                                { 'address.street': { $regex: keyword,              $options: 'i' } },
                                { 'address.street': { $regex: `\\b${houseNum}\\b` } },
                            ],
                        }, 'clientEmail').lean();
                    }
                }
                const emailMap = settings?.moloniEmailMap;
                const clientEmail = lift?.clientEmail
                    || (emailMap instanceof Map ? emailMap.get('nif:' + cust.nif) : null)
                    || null;

                if (!clientEmail) warnings.push(`Devedor NIF ${cust.nif} (${cust.name}) — sem email em BD`);

                debtors.push({
                    customerTaxId:    cust.nif,
                    customerName:     cust.name,
                    clientEmail,
                    totalOutstanding: data.totalOutstanding,
                    alertSent:        false,
                    invoices:         data.invoices,
                });
            }
        }

        // ── 4. Save import record (skip only if exact same filename + period) ───────
        // A true duplicate = same filename AND same period start (same file uploaded twice).
        // A different filename covering the same period (e.g. 08.0.xml then 08.xml) is a
        // different export and must create its own history record.
        let record;
        let alreadyImported = false;
        const existingRecord = period.start
            ? await SaftImport.findOne({
                'period.fiscalYear': period.fiscalYear,
                'period.start':      period.start,
                'filename':          req.file.originalname,
              }).lean()
            : null;

        if (existingRecord) {
            alreadyImported = true;
            record = existingRecord;
            warnings.push(`Ficheiro ${req.file.originalname} já importado em ${new Date(existingRecord.createdAt).toLocaleDateString('pt-PT')}. Faturas re-sincronizadas.`);
        } else {
            record = await SaftImport.create({
                importedBy: req.user.id,
                filename:   req.file.originalname,
                period,
                taxEntity,
                softwareName,
                stats: {
                    customersFound: Object.keys(customerMap).length,
                    liftsUpdated:   liftsUpdated.length,
                    invoicesTotal:  rawInvoices.length,
                    paymentsTotal:  rawPayments.length,
                    debtorsFound:   debtors.length,
                    alertsSent,
                },
                liftsUpdated,
                debtors,
                warnings,
            });
        }

        // ── 4b. Sync ALL invoices from this SAF-T to LiftInvoice collection ─────────
        // Um registo por fatura (chave: invoiceNo único). Liga pelo moloniCode = SAF-T CustomerID.
        const bulkOps = [];
        for (const inv of Object.values(invoiceMap)) {
            const cust = customerMap[inv.custId];
            if (!cust || !cust.nif) continue;

            // FR = Fatura-Recibo — já paga por definição fiscal (ver nota acima)
            const paid = inv.type === 'FR' ? inv.gross : Math.min(paidMap[inv.no] || 0, inv.gross);
            const outstanding = Math.max(0, inv.gross - paid);
            // daysOverdue counted from dueDate (not invoiceDate)
            const refDate = inv.dueDate || inv.date;
            const days = refDate ? Math.max(0, daysBetween(refDate, today)) : 0;

            let status = 'pending';
            if (inv.status === 'A') status = 'cancelled';
            else if (outstanding < 0.01) status = 'paid';
            else if (paid > 0.01) status = 'partial';
            else if (days > OVERDUE_DAYS) status = 'overdue';

            const setDoc = {
                moloniCode: inv.custId,    // SAF-T CustomerID = código Moloni do cliente
                liftId: null,              // não ligar a elevador específico
                nif: cust.nif, invoiceNo: inv.no, invoiceDate: inv.date, dueDate: inv.dueDate,
                invoiceType: inv.type, grossTotal: inv.gross,
                amountPaid: paid, outstanding, daysOverdue: days,
                fiscalYear: inv.date ? String(new Date(inv.date).getFullYear()) : period.fiscalYear,
                status, source: 'saft',
                ...(inv.lines && inv.lines.length ? { lines: inv.lines } : {}),
                customerName: cust.name, customerTaxId: cust.nif,
                saftImportId: record._id,
            };

            bulkOps.push({
                updateOne: {
                    filter: { invoiceNo: inv.no },
                    update: { $set: setDoc },
                    upsert: true,
                }
            });
        }

        if (bulkOps.length) {
            try {
                await LiftInvoice.bulkWrite(bulkOps, { ordered: false });
            } catch (bulkErr) {
                warnings.push('LiftInvoice sync: ' + bulkErr.message);
            }
        }

        // ── 4c. Cross-month payments ──────────────────────────────────────────
        // Receipts in this SAF-T often pay invoices issued in previous months.
        // Those invoices were already upserted with amountPaid=0 when their own
        // SAF-T was processed. Resolve them now.
        const crossMonthNos = Object.keys(paidMap).filter(no => !invoiceMap[no]);
        if (crossMonthNos.length > 0) {
            try {
                const existingDocs = await LiftInvoice.find(
                    { invoiceNo: { $in: crossMonthNos } },
                    'invoiceNo grossTotal amountPaid invoiceDate status'
                ).lean();

                const crossOps = [];
                for (const doc of existingDocs) {
                    const paid = Math.min(paidMap[doc.invoiceNo], doc.grossTotal || Infinity);
                    const newPaid = Math.max(doc.amountPaid || 0, paid);
                    if (newPaid <= (doc.amountPaid || 0)) continue;
                    const newOutstanding = Math.max(0, (doc.grossTotal || 0) - newPaid);
                    const days = doc.invoiceDate ? daysBetween(new Date(doc.invoiceDate), today) : 0;
                    let newStatus;
                    if (doc.status === 'cancelled') {
                        newStatus = 'cancelled';
                    } else if (newOutstanding < 0.01) {
                        newStatus = 'paid';
                    } else if (newPaid > 0.01) {
                        newStatus = 'partial';
                    } else if (days > OVERDUE_DAYS) {
                        newStatus = 'overdue';
                    } else {
                        newStatus = 'pending';
                    }
                    crossOps.push({
                        updateOne: {
                            filter: { invoiceNo: doc.invoiceNo },
                            update: { $set: { amountPaid: newPaid, outstanding: newOutstanding, status: newStatus } },
                        },
                    });
                }
                if (crossOps.length) {
                    await LiftInvoice.bulkWrite(crossOps, { ordered: false });
                }
            } catch (crossErr) {
                warnings.push('Cross-month payments: ' + crossErr.message);
            }
        }

        // Move uploaded file to permanent saft storage (for future reprocessing)
        const saftStorageDir = path.join(__dirname, '../../uploads/saft');
        if (!fs.existsSync(saftStorageDir)) fs.mkdirSync(saftStorageDir, { recursive: true });
        const storedPath = path.join(saftStorageDir, saftStoredFileName(record.filename));
        try { fs.renameSync(filePath, storedPath); } catch (_) { try { fs.unlinkSync(filePath); } catch (__) {} }

        res.json({
            success: true,
            importId: record._id,
            alreadyImported,
            period,
            invoicesSynced: bulkOps.length,
            paymentsFound: Object.keys(paidMap).length,
            stats: record.stats,
            liftsUpdated,
            debtors: debtors.map(d => ({
                nif:             d.customerTaxId,
                name:            d.customerName,
                email:           d.clientEmail,
                totalOutstanding: d.totalOutstanding,
                alertSent:       d.alertSent,
                invoices:        d.invoices.length,
            })),
            warnings,
        });

    } catch (err) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        console.error('SAF-T parse error:', err);
        res.status(500).json({ success: false, message: 'Erro ao processar SAF-T: ' + err.message });
    }
};

// ── list past imports ─────────────────────────────────────────────────────────

exports.listImports = async (req, res) => {
    try {
        const imports = await SaftImport.find({}, 'filename period stats createdAt importedBy')
            .populate('importedBy', 'firstName lastName')
            .sort({ 'period.start': -1, createdAt: -1 })
            .lean();
        res.json({ success: true, imports });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── get single import detail ──────────────────────────────────────────────────

exports.getImport = async (req, res) => {
    try {
        const record = await SaftImport.findById(req.params.id)
            .populate('importedBy', 'firstName lastName')
            .lean();
        if (!record) return res.status(404).json({ success: false, message: 'Import não encontrado' });
        res.json({ success: true, record });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── resend debtor alerts for an import ───────────────────────────────────────

exports.resendAlerts = async (req, res) => {
    try {
        const record = await SaftImport.findById(req.params.id);
        if (!record) return res.status(404).json({ success: false, message: 'Import não encontrado' });

        let sent = 0;
        const now = new Date();
        for (const d of record.debtors) {
            if (!d.clientEmail) continue;
            try {
                await _sendDebtorAlert(d.clientEmail, d.customerName, d.invoices, d.totalOutstanding);
                d.alertSent   = true;
                d.alertSentAt = now;
                await DebtorAlertLog.findOneAndUpdate(
                    { nif: d.customerTaxId },
                    { nif: d.customerTaxId, customerName: d.customerName, sentAt: now },
                    { upsert: true, new: true }
                );
                sent++;
            } catch (e) {
                // continue
            }
        }
        record.stats.alertsSent = sent;
        await record.save();
        res.json({ success: true, alertsSent: sent });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── helper: enrich debtors with persistent alert log (30-day window) ──────────
async function _enrichWithAlertLog(debtors) {
    const nifs = debtors.map(d => d.customerTaxId).filter(Boolean);
    if (!nifs.length) return;

    const logs = await DebtorAlertLog.find({ nif: { $in: nifs } }).lean();
    const logByNif = {};
    for (const l of logs) logByNif[l.nif] = l;

    const cutoff = new Date(Date.now() - ALERT_COOLDOWN_DAYS * 24 * 60 * 60 * 1000);
    for (const d of debtors) {
        const log = logByNif[d.customerTaxId];
        if (log && log.sentAt > cutoff) {
            d.alertSent   = true;
            d.alertSentAt = log.sentAt;
        } else {
            d.alertSent   = false;
            d.alertSentAt = log?.sentAt || null;
        }
    }
}

// ── aggregated debtors — pendentes CSV is authoritative if uploaded ───────────
exports.getAllDebtors = async (req, res) => {
    try {
        const settings    = await SaftSettings.findOne({ key: 'global' }).lean();
        const ignoredNifs = new Set((settings?.ignoredNifs || []).map(n => String(n).trim()));

        // Pendentes CSV (Moloni) is the authoritative real-time source
        if (settings?.pendentes?.debtors?.length) {
            const debtors = settings.pendentes.debtors
                .filter(d => !ignoredNifs.has(d.customerTaxId));

            // Resolve missing emails from lifts (email may have been null when CSV was imported)
            for (const d of debtors) {
                if (d.clientEmail) continue;
                const lift = await Lift.findOne({ nif: d.customerTaxId }, 'clientEmail').lean();
                if (lift?.clientEmail) d.clientEmail = lift.clientEmail;
            }

            await _enrichWithAlertLog(debtors);

            return res.json({
                success: true,
                source:  'pendentes',
                importedAt: settings.pendentes.importedAt,
                filename:   settings.pendentes.filename,
                debtors,
                total: debtors.length,
            });
        }

        // Fallback: aggregate from SAF-T imports
        const imports = await SaftImport.find(
            { 'debtors.0': { $exists: true } },
            'filename period debtors createdAt'
        ).sort({ createdAt: -1 }).lean();

        const byNif = {};
        for (const imp of imports) {
            for (const d of (imp.debtors || [])) {
                if (!byNif[d.customerTaxId]) {
                    byNif[d.customerTaxId] = { ...d, importFilename: imp.filename };
                }
            }
        }

        const debtors = Object.values(byNif).filter(d => !ignoredNifs.has(d.customerTaxId));

        // Always resolve fresh email from Lift to pick up changes since last import
        for (const d of debtors) {
            if (!d.customerTaxId) continue;
            const lift = await Lift.findOne({ nif: d.customerTaxId }, 'clientEmail').lean();
            if (lift?.clientEmail) d.clientEmail = lift.clientEmail;
        }

        await _enrichWithAlertLog(debtors);

        res.json({ success: true, source: 'saft', debtors, total: debtors.length });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── send alerts to specific debtors (by NIF list) ────────────────────────────
exports.sendAlerts = async (req, res) => {
    try {
        const { nifs } = req.body;
        const settings    = await SaftSettings.findOne({ key: 'global' });
        const ignoredNifs = new Set((settings?.ignoredNifs || []).map(n => String(n).trim()));

        let candidates = [];
        if (settings?.pendentes?.debtors?.length) {
            candidates = settings.pendentes.debtors;
        } else {
            const imports = await SaftImport.find({ 'debtors.0': { $exists: true } }, 'debtors').lean();
            const byNif = {};
            for (const imp of imports) {
                for (const d of (imp.debtors || [])) {
                    if (!byNif[d.customerTaxId]) byNif[d.customerTaxId] = d;
                }
            }
            candidates = Object.values(byNif);
        }

        const targets = candidates.filter(d =>
            !ignoredNifs.has(d.customerTaxId) &&
            (!nifs || nifs.includes(d.customerTaxId))
        );

        let sent = 0;
        const errors = [];
        const now = new Date();
        for (const d of targets) {
            try {
                // Always resolve fresh email from Lift to pick up any changes since last import
                if (d.customerTaxId) {
                    const freshLift = await Lift.findOne({ nif: d.customerTaxId }, 'clientEmail').lean();
                    if (freshLift?.clientEmail) d.clientEmail = freshLift.clientEmail;
                }
                if (!d.clientEmail) continue;
                await _sendDebtorAlert(d.clientEmail, d.customerName, d.invoices, d.totalOutstanding);
                // Persist alert in cross-import log (survives CSV refreshes)
                await DebtorAlertLog.findOneAndUpdate(
                    { nif: d.customerTaxId },
                    { nif: d.customerTaxId, customerName: d.customerName, sentAt: now },
                    { upsert: true, new: true }
                );
                // Also mark in pendentes record for current session display
                if (settings?.pendentes?.debtors) {
                    const rec = settings.pendentes.debtors.find(x => x.customerTaxId === d.customerTaxId);
                    if (rec) { rec.alertSent = true; rec.alertSentAt = now; }
                }
                sent++;
            } catch (e) {
                errors.push(`${d.customerName}: ${e.message}`);
            }
        }
        if (sent && settings?.pendentes) await settings.save();

        res.json({ success: true, sent, errors });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── import Moloni "Pendentes" CSV (outstanding invoices report) ───────────────
function _parsePendentes(raw) {
    const cell = (s) => String(s || '').replace(/^"|"$/g, '').trim();
    const lines = raw.split(/\r?\n/).map(cell);
    const ptNum = (s) => parseFloat(String(s).replace(/\./g, '').replace(',', '.')) || 0;

    const clients = [];
    let i = 0;

    // Skip to first separator
    while (i < lines.length && !lines[i].startsWith('---')) i++;

    while (i < lines.length) {
        if (!lines[i].startsWith('---')) { i++; continue; }
        i++; // skip separator
        while (i < lines.length && !lines[i]) i++; // skip blank lines

        if (i >= lines.length) break;

        // Client name — a single unstructured line (no semicolons for data)
        const name = lines[i];
        if (!name || name.startsWith('---')) { i++; continue; }
        i++;

        let nif = '', code = '', pending = 0, avgDays = 0;
        const invoices = [];
        let inTable = false;

        while (i < lines.length && !lines[i].startsWith('---')) {
            const raw2 = lines[i];
            const cols = raw2.split(';').map(cell);
            i++;

            if (cols[0] === 'Contribuinte')  { nif     = cols[1]?.replace(/\D/g, '') || ''; continue; }
            if (cols[0] === 'Código' || cols[0] === 'Código' || cols[0] === 'C�dig') {
                code = cols[1] || ''; continue;
            }
            if (cols[0] === 'Valor Pendente') { pending = ptNum(cols[1]); continue; }
            if (cols[0] === 'Média de Atraso' || cols[0].startsWith('M')) {
                if (cols[2] === 'Dias') avgDays = parseFloat(String(cols[1]).replace(',', '.')) || 0;
                continue;
            }
            // Invoice table header detection
            if (cols[0] === 'Tipo de Documento') { inTable = true; continue; }
            if (inTable && (cols[0] === 'Fatura' || cols[0] === 'Nota de Débito' || cols[0] === 'Nota de Débito' || cols[0] === 'ND')) {
                invoices.push({
                    invoiceNo:   cols[1] || '',
                    invoiceDate: cols[2] || '',
                    dueDate:     cols[3] || '',
                    total:       ptNum(cols[8]),
                    outstanding: ptNum(cols[9]),
                    daysOverdue: parseFloat(String(cols[7]).replace(',', '.')) || 0,
                });
            }
        }

        if (nif && pending > 0) {
            clients.push({ name, nif, code, pending, avgDays, invoices });
        }
    }

    return clients;
}

exports.importPendentes = async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Nenhum ficheiro enviado.' });
    const filePath = req.file.path;
    try {
        const buf = fs.readFileSync(filePath);
        fs.unlinkSync(filePath);
        const raw = (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF)
            ? buf.slice(3).toString('utf8')
            : iconv.decode(buf, 'win1252');

        const parsed = _parsePendentes(raw);
        if (!parsed.length) {
            return res.status(400).json({ success: false, message: 'Nenhum devedor encontrado. Verifique o formato do ficheiro.' });
        }

        const settings    = await SaftSettings.findOne({ key: 'global' }) || new SaftSettings({ key: 'global' });
        const ignoredNifs = new Set((settings.ignoredNifs || []).map(n => String(n).trim()));

        const debtors = [];
        const noEmail = [];

        for (const c of parsed) {
            if (ignoredNifs.has(c.nif)) continue;

            // Find client email: lift DB → Moloni email map (fallback for clients without lifts yet)
            let lift = null;
            if (c.code) lift = await Lift.findOne({ moloniCode: c.code }, 'clientEmail').lean();
            if (!lift)  lift = await Lift.findOne({ nif: c.nif },         'clientEmail').lean();

            const emailMap = settings.moloniEmailMap;
            const clientEmail = lift?.clientEmail
                || (c.code && emailMap?.get('code:' + c.code))
                || (c.nif  && emailMap?.get('nif:'  + c.nif))
                || null;
            if (!clientEmail) noEmail.push(c.name);

            debtors.push({
                customerName:     c.name,
                customerTaxId:    c.nif,
                moloniCode:       c.code,
                totalOutstanding: c.pending,
                avgDaysOverdue:   c.avgDays,
                clientEmail,
                alertSent:        false,
                invoices:         c.invoices.map(inv => ({
                    invoiceNo:   inv.invoiceNo,
                    invoiceDate: inv.invoiceDate,
                    dueDate:     inv.dueDate,
                    total:       inv.total,
                    outstanding: inv.outstanding,
                    daysOverdue: inv.daysOverdue,
                })),
            });
        }

        settings.pendentes = {
            importedAt: new Date(),
            filename:   req.file.originalname,
            total:      debtors.reduce((s, d) => s + d.totalOutstanding, 0),
            debtors,
        };
        await settings.save();

        // ── Sync Pendentes → LiftInvoice ──────────────────────────────────────
        // Pendentes lists ONLY outstanding invoices per client.
        // Invoices in LiftInvoice for the same client that are NOT in the
        // Pendentes list have been paid — update their status accordingly.
        //
        // Pendentes CSV gives bare doc numbers ("M/979") while LiftInvoice.invoiceNo
        // (synced from SAF-T XML) carries the document-type prefix ("FT M/979").
        // Compare on the trailing series/number token so both sides line up regardless
        // of prefix — a raw string match here previously caused every still-outstanding
        // invoice to look "not in Pendentes" and get wrongly flipped to paid.
        const coreInvoiceNo = (s) => {
            const m = String(s || '').trim().match(/(\S+\/\S+)$/);
            return m ? m[1] : String(s || '').trim();
        };
        const OVERDUE_DAYS_P = parseInt(process.env.SAFT_OVERDUE_DAYS) || 30;
        let invoicesSynced = 0;
        for (const debtor of debtors) {
            const clientQuery = debtor.moloniCode
                ? { moloniCode: debtor.moloniCode }
                : debtor.customerTaxId
                    ? { nif: debtor.customerTaxId }
                    : null;
            if (!clientQuery) continue;

            const outstandingNos = new Set(
                debtor.invoices.map(i => coreInvoiceNo(i.invoiceNo)).filter(Boolean)
            );
            const pendentesMap = {};
            debtor.invoices.forEach(i => { if (i.invoiceNo) pendentesMap[coreInvoiceNo(i.invoiceNo)] = i; });

            const existing = await LiftInvoice.find(
                clientQuery,
                'invoiceNo grossTotal amountPaid status'
            ).lean();

            const syncOps = [];
            for (const inv of existing) {
                if (inv.status === 'cancelled') continue;
                const no = coreInvoiceNo(inv.invoiceNo);

                if (outstandingNos.has(no)) {
                    // Invoice is still outstanding in Pendentes — refresh amounts
                    const p = pendentesMap[no];
                    if (!p) continue;
                    const newOutstanding = p.outstanding || 0;
                    const newPaid = Math.max(0, (inv.grossTotal || 0) - newOutstanding);
                    const days = p.daysOverdue || 0;
                    const newStatus = newOutstanding < 0.01 ? 'paid'
                        : days > OVERDUE_DAYS_P ? 'overdue'
                        : 'pending';
                    if (newOutstanding !== inv.outstanding || newStatus !== inv.status) {
                        syncOps.push({
                            updateOne: {
                                filter: { invoiceNo: inv.invoiceNo },
                                update: { $set: { amountPaid: newPaid, outstanding: newOutstanding, daysOverdue: days, status: newStatus } },
                            },
                        });
                    }
                } else if (inv.status !== 'paid') {
                    // Invoice NOT in Pendentes → client has paid it
                    syncOps.push({
                        updateOne: {
                            filter: { invoiceNo: inv.invoiceNo },
                            update: { $set: { amountPaid: inv.grossTotal || 0, outstanding: 0, daysOverdue: 0, status: 'paid' } },
                        },
                    });
                }
            }

            if (syncOps.length) {
                await LiftInvoice.bulkWrite(syncOps, { ordered: false });
                invoicesSynced += syncOps.length;
            }
        }

        res.json({
            success:  true,
            total:    debtors.length,
            noEmail:  noEmail.length,
            noEmailList: noEmail,
            invoicesSynced,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.deleteImport = async (req, res) => {
    try {
        const record = await SaftImport.findById(req.params.id);
        if (!record) return res.status(404).json({ success: false, message: 'Import não encontrado' });
        // remove uploaded XML file if it exists
        // Segurança: basename evita path traversal se filename contiver '../'
        try {
            const saftDir = path.join(__dirname, '../../uploads/saft');
            // Nome actual (sempre .xml sanitizado) + o nome legado dos registos
            // guardados antes desta correcção, para que esses também sejam limpos.
            const candidates = new Set([saftStoredFileName(record.filename)]);
            const legacy = path.basename(String(record.filename || ''));
            if (legacy) candidates.add(legacy);
            for (const name of candidates) {
                const xmlPath = path.join(saftDir, name);
                if (path.dirname(xmlPath) === saftDir && fs.existsSync(xmlPath)) fs.unlinkSync(xmlPath);
            }
        } catch (_) {}
        await record.deleteOne();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── email template for debtors ────────────────────────────────────────────────

async function _sendDebtorAlert(email, name, invoices, totalOutstanding) {
    const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    const fmt = (n) => Number(n).toFixed(2).replace('.', ',') + ' €';
    const fmtDate = (d) => d ? new Date(d).toLocaleDateString('pt-PT') : '—';

    const rows = invoices.map(inv => {
        // SAF-T format: grossTotal / amountPaid / outstanding
        // Pendentes format: total / outstanding
        const total  = inv.grossTotal ?? inv.total ?? 0;
        const paid   = inv.amountPaid ?? (total - (inv.outstanding ?? 0));
        const owed   = inv.outstanding ?? Math.max(0, total - paid);
        return `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;">${esc(inv.invoiceNo)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;">${fmtDate(inv.invoiceDate || inv.dueDate)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;text-align:right;">${fmt(total)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;text-align:right;">${fmt(paid)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;text-align:right;color:#c62828;font-weight:bold;">${fmt(owed)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;text-align:center;">${inv.daysOverdue > 0 ? inv.daysOverdue + 'd' : '—'}</td>
        </tr>`;
    }).join('');

    const bodyHtml = `
        <p>Caro(a) <strong>${esc(name)}</strong>,</p>
        <p>Verificamos que existem faturas em aberto associadas ao contrato de manutenção de elevadores com a <strong>FestLift</strong>.</p>
        <div style="background:#fff3cd;border-left:4px solid #f9a825;border-radius:6px;padding:14px 20px;margin:20px 0;">
            <strong>⚠️ Total em dívida: <span style="color:#c62828;">${fmt(totalOutstanding)}</span></strong>
        </div>
        <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:13px;margin:16px 0;">
          <thead>
            <tr style="background:#f5f5f5;">
              <th style="padding:8px 12px;text-align:left;border-bottom:2px solid #ddd;">Fatura</th>
              <th style="padding:8px 12px;text-align:left;border-bottom:2px solid #ddd;">Data</th>
              <th style="padding:8px 12px;text-align:right;border-bottom:2px solid #ddd;">Total</th>
              <th style="padding:8px 12px;text-align:right;border-bottom:2px solid #ddd;">Pago</th>
              <th style="padding:8px 12px;text-align:right;border-bottom:2px solid #ddd;">Em dívida</th>
              <th style="padding:8px 12px;text-align:center;border-bottom:2px solid #ddd;">Atraso</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
        <div style="background:#fff3cd;border-left:4px solid #e65100;border-radius:4px;padding:14px 18px;margin:20px 0;">
          <strong>⚠️ Nota importante:</strong> De acordo com o contrato de manutenção em vigor, o não pagamento no prazo previsto pode resultar na <strong>suspensão do serviço de manutenção</strong>. Nos termos do DL 320/2002, a responsabilidade pela manutenção e segurança do elevador recai sobre o proprietário/administrador do condomínio. Em caso de incumprimento persistente, a FestLift reserva-se o direito de iniciar procedimentos de cobrança.
        </div>
        <p>Solicitamos que regularize a situação o mais brevemente possível. Para esclarecimentos sobre pagamentos, entre em contacto connosco:</p>
        <div style="background:#e8f0fe;border-radius:6px;padding:14px 20px;margin:16px 0;">
            <strong>FestLift</strong> — <a href="mailto:info@festlift.pt" style="color:#1565c0;">info@festlift.pt</a>
            &nbsp;·&nbsp; +351 214 190 863
        </div>
        <p style="font-size:12px;color:#888;margin-top:24px;">Este é um email automático gerado pelo sistema de gestão FestLift.</p>`;

    await emailService._sendEmail(
        email,
        `⚠️ Faturas em aberto — FestLift (${fmt(totalOutstanding)})`,
        emailService._tpl('#c62828', 'Aviso de Pagamento', bodyHtml)
    );
}

// ── ignore / unignore NIF (one-time clients) ──────────────────────────────────

exports.ignoreNif = async (req, res) => {
    const nif = String(req.params.nif || '').trim();
    if (!nif) return res.status(400).json({ success: false, message: 'NIF inválido' });
    try {
        await SaftSettings.findOneAndUpdate(
            { key: 'global' },
            { $addToSet: { ignoredNifs: nif } },
            { upsert: true }
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.unignoreNif = async (req, res) => {
    const nif = String(req.params.nif || '').trim();
    try {
        await SaftSettings.updateOne({ key: 'global' }, { $pull: { ignoredNifs: nif } });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.getIgnoredNifs = async (req, res) => {
    try {
        const s = await SaftSettings.findOne({ key: 'global' }).lean();
        res.json({ success: true, ignoredNifs: s?.ignoredNifs || [] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── import Moloni clients CSV ─────────────────────────────────────────────────

// Split a single CSV line respecting quoted fields
function splitCsvLine(line, delim) {
    const result = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') { inQ = !inQ; continue; }
        if (!inQ && ch === delim) { result.push(cur); cur = ''; continue; }
        cur += ch;
    }
    result.push(cur);
    return result;
}

const normaliseHdr = (s) => String(s)
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');

const extractHouseNumCsv = (s) => {
    const str = String(s);
    // Standard nº162 / n.162 / n°162
    let m = str.match(/n[.º°]?\s*(\d+)/i);
    if (m) return m[1];
    // Garbled ordinal: when CP1252 CSV is read as UTF-8, º (0xBA) becomes U+FFFD
    // which is stripped by normalisation — resulting in "n<junk>162" or "n 162"
    m = str.match(/\bn.{0,2}\s*(\d{2,})/i);
    if (m) return m[1];
    // Last resort: trailing number (avoids "Torre 3" stealing when better match existed)
    m = str.match(/(\d+)\s*[A-Za-z-]?\s*$/);
    return m ? m[1] : null;
};

exports.importMoloniClients = async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Nenhum ficheiro CSV enviado.' });
    const filePath = req.file.path;
    try {
        const buf = fs.readFileSync(filePath);
        fs.unlinkSync(filePath);
        const raw = (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF)
            ? buf.slice(3).toString('utf8')
            : iconv.decode(buf, 'win1252');

        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l);
        if (lines.length < 2) return res.status(400).json({ success: false, message: 'CSV vazio ou sem dados.' });

        // Moloni exports have metadata rows before the real header (company name, title, date…).
        // Find header row: first line with >4 semicolons (or commas) that contains "contribuinte"
        // or "nif" (case-insensitive, no accent normalisation needed for these words).
        let headerIdx = 0;
        for (let i = 0; i < Math.min(25, lines.length); i++) {
            const lower = lines[i].toLowerCase();
            const sepCount = (lines[i].match(/;/g) || []).length;
            if (sepCount > 4 && (lower.includes('contribuinte') || lower.includes('nif'))) {
                headerIdx = i;
                break;
            }
        }

        const delim = lines[headerIdx].includes(';') ? ';' : ',';
        const headers = splitCsvLine(lines[headerIdx], delim).map(normaliseHdr);

        const col = (...candidates) => {
            for (const c of candidates) {
                const i = headers.findIndex(h => h === c || h.startsWith(c));
                if (i >= 0) return i;
            }
            return -1;
        };

        // Moloni CSV may be exported in Windows-1252 encoding; when read as UTF-8,
        // accented chars become replacement chars (U+FFFD) that get stripped:
        //   "Código"       → "cdigo"       (o with accent dropped)
        //   "Código Postal"→ "cdigopostal"
        // Include both canonical and garbled variants as fallbacks.
        const iCode  = col('codigo', 'cdigo', 'code', 'id');
        const iNif   = col('contribuinte', 'nif', 'taxid', 'nrcontribuinte');
        const iAddr  = col('morada', 'endereco', 'address', 'rua');
        const iZip   = col('codigopostal', 'cdigopostal', 'codpostal', 'postal', 'zip', 'cp');
        const iName  = col('nome', 'name', 'empresa', 'companyname');
        const iEmail = col('email', 'emailcliente', 'emaildaempresa');

        if (iNif < 0) return res.status(400).json({ success: false, message: `Coluna NIF/Contribuinte não encontrada. Colunas detectadas: ${headers.join(' | ')}` });

        // DEBUG: return first 3 parsed clients so we can see raw extracted values
        if (req.query.debug) {
            const dbg = [];
            for (let i = headerIdx + 1; i < Math.min(headerIdx + 4, lines.length); i++) {
                const cols = splitCsvLine(lines[i], delim);
                dbg.push({
                    raw: lines[i].substring(0, 120),
                    code: iCode >= 0 ? cols[iCode] : '?',
                    nif:  iNif  >= 0 ? cols[iNif]  : '?',
                    addr: iAddr >= 0 ? cols[iAddr]  : '?',
                    zip:  iZip  >= 0 ? cols[iZip]   : '?',
                    name: iName >= 0 ? cols[iName]  : '?',
                    colCount: cols.length,
                    iCode, iNif, iAddr, iZip, iName,
                });
            }
            return res.json({ debug: true, headerIdx, delim, headers, samples: dbg });
        }

        const clients = [];
        for (let i = headerIdx + 1; i < lines.length; i++) {
            const cols = splitCsvLine(lines[i], delim);
            const rawNif = (cols[iNif] || '').replace(/\D/g, '').trim();
            if (!rawNif || rawNif === '0') continue;

            const code  = iCode  >= 0 ? (cols[iCode]  || '').trim() : '';
            const addr  = iAddr  >= 0 ? (cols[iAddr]  || '').trim() : '';
            const zip   = iZip   >= 0 ? (cols[iZip]   || '').trim().replace(/\s/g, '') : '';
            const name  = iName  >= 0 ? (cols[iName]  || '').trim() : '';
            const email = iEmail >= 0 ? (cols[iEmail] || '').trim().toLowerCase() : '';

            // If no dedicated address column, extract from company name
            // "Adm. de Condominio Rua Casal da Serra nº19" → "Rua Casal da Serra nº19"
            const effectiveAddr = addr || (() => {
                const m = name.match(/(?:condomi[nô]{1,2}s?\s+|condominium\s+)(.+)/i);
                return m ? m[1].trim() : name;
            })();

            clients.push({ code, nif: rawNif, address: effectiveAddr, zip, name, email });
        }

        const updated  = [];
        const notFound = [];
        const warnings = []; // condominio clients with no matching lift
        const doneIds  = new Set();

        const isCondominio = (name) =>
            /condom[ií]n|adm\.?\s*(de\s+)?cond|sociedade civil|habita[çc]/i.test(name);

        for (const c of clients) {
            let matched = false;

            // Build the update object — always set nif + moloniCode + email from Moloni
            const buildUpd = (lift) => {
                const upd = { nif: c.nif };
                if (c.code)  upd.moloniCode  = c.code;
                // Only set clientEmail if lift doesn't already have one
                if (c.email && !lift.clientEmail) upd.clientEmail = c.email;
                return upd;
            };

            // Primary: already has moloniCode set
            if (c.code) {
                const lifts = await Lift.find({ moloniCode: c.code }, '_id municipalNumber address nif clientEmail').lean();
                for (const lift of lifts) {
                    if (doneIds.has(String(lift._id))) continue;
                    await Lift.updateOne({ _id: lift._id }, { $set: buildUpd(lift) });
                    doneIds.add(String(lift._id));
                    updated.push({ municipalNumber: lift.municipalNumber, street: lift.address?.street, nif: c.nif, matchedBy: 'moloniCode' });
                    matched = true;
                }
            }

            if (matched) continue;

            // Fallback: zip + street keyword + exact house number
            if (c.zip && c.address) {
                const houseNum = extractHouseNumCsv(c.address);
                // ≥4 chars, not a number token, not "nº" — handles "Tejo" (4 chars)
                const keyword  = c.address.split(/\s+/).find(w =>
                    w.length >= 4 && !/^\d/.test(w) && !/^n[º°.]/i.test(w)
                );
                if (houseNum) {
                    const queryConditions = [
                        { 'address.zipCode':  c.zip },
                        { 'address.street': { $regex: `\\b${houseNum}\\b` } },
                    ];
                    if (keyword) queryConditions.splice(1, 0, { 'address.street': { $regex: keyword, $options: 'i' } });
                    const lifts = await Lift.find(
                        { $and: queryConditions },
                        '_id municipalNumber address nif moloniCode clientEmail'
                    ).lean();

                    for (const lift of lifts) {
                        if (doneIds.has(String(lift._id))) continue;
                        // Don't overwrite a lift already bound to a DIFFERENT Moloni client
                        if (lift.moloniCode && lift.moloniCode !== c.code) continue;
                        await Lift.updateOne({ _id: lift._id }, { $set: buildUpd(lift) });
                        doneIds.add(String(lift._id));
                        updated.push({ municipalNumber: lift.municipalNumber, street: lift.address?.street, nif: c.nif, matchedBy: 'address' });
                        matched = true;
                    }
                }
            }

            // Email fallback removed: management company email is shared across all buildings
            // they manage — matching by email sets the company NIF on every building,
            // which is wrong (each prédio has its own NIF). SAF-T address matching is the
            // only reliable fallback for per-building NIF assignment.

            if (!matched) notFound.push({ name: c.name, nif: c.nif, address: c.address });
        }

        // Save email map so importPendentes can find emails even for clients without lifts yet
        if (clients.some(c => c.email)) {
            const settings = await SaftSettings.findOne({ key: 'global' }) || new SaftSettings({ key: 'global' });
            const map = settings.moloniEmailMap || new Map();
            for (const c of clients) {
                if (!c.email) continue;
                if (c.code) map.set('code:' + c.code, c.email);
                if (c.nif)  map.set('nif:'  + c.nif,  c.email);
            }
            settings.moloniEmailMap = map;
            await settings.save();
        }

        res.json({
            success:     true,
            updated:     updated.length,
            notFound:    notFound.length,
            details:     updated,
            notFoundList: notFound,
        });

    } catch (err) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        res.status(500).json({ success: false, message: err.message });
    }
};
