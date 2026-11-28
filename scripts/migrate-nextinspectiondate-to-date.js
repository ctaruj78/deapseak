#!/usr/bin/env node
/**
 * Migração: converte lifts.nextInspectionDate (e inspectionHistory[].nextInspectionDate /
 * inspectionHistory[].validUntil) de string ISO para BSON Date real.
 *
 * Contexto do bug: alguns caminhos de escrita (via driver nativo, fora do Mongoose)
 * gravavam nextInspectionDate como string (`.toISOString()`), enquanto o schema
 * (backend/models/Lift.js) e outros caminhos gravam como Date real. Isto partia
 * silenciosamente a deteção de inspeções vencidas (queries $lt/$gte/$lte contra
 * um Date real não fazem match correto contra uma string, e vice-versa).
 *
 * Este script NÃO altera o schema (continua Date) — apenas normaliza os
 * documentos existentes para o tipo correto.
 *
 * Uso:
 *   node scripts/migrate-nextinspectiondate-to-date.js [--dry-run] [--lift <municipalNumber>]
 *
 * Flags:
 *   --dry-run   (OMISSÃO = comportamento por defeito) Mostra o que seria alterado sem gravar
 *   --write     Necessário explicitamente para gravar de facto no DB (em vez de --dry-run)
 *   --lift MN   Processa apenas o lift com aquele municipalNumber
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const mongoose = require('mongoose');

const WRITE_MODE = process.argv.includes('--write');
const DRY_RUN    = !WRITE_MODE; // dry-run is the default; --write is required to actually persist
const LIFT_FILTER = (() => {
    const idx = process.argv.indexOf('--lift');
    return idx !== -1 ? process.argv[idx + 1] : null;
})();

async function getDB() {
    const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/deapseak';
    await mongoose.connect(uri);
    return mongoose.connection.db;
}

function isStringDate(v) {
    return typeof v === 'string' && v.length > 0;
}

async function run() {
    const db = await getDB();
    const collection = db.collection('lifts');

    const query = LIFT_FILTER ? { municipalNumber: LIFT_FILTER } : {};
    const lifts = await collection.find(query).toArray();

    console.log(`\n📋 Lifts a inspecionar: ${lifts.length}${LIFT_FILTER ? ` (filtro: ${LIFT_FILTER})` : ''}`);
    console.log(`Modo: ${DRY_RUN ? '🔍 DRY-RUN (nada será gravado)' : '💾 WRITE (irá gravar no DB)'}\n`);

    let affectedTopLevel = 0;
    let affectedHistoryEntries = 0;
    let affectedLifts = 0;
    let invalidDateStrings = 0;
    const samples = [];

    for (const lift of lifts) {
        let liftAffected = false;
        const updateFields = {};

        // 1. Top-level nextInspectionDate
        if (isStringDate(lift.nextInspectionDate)) {
            const d = new Date(lift.nextInspectionDate);
            if (isNaN(d)) {
                invalidDateStrings++;
                console.log(`  ⚠️  ${lift.municipalNumber || lift._id} — nextInspectionDate inválido: "${lift.nextInspectionDate}"`);
            } else {
                affectedTopLevel++;
                liftAffected = true;
                updateFields.nextInspectionDate = d;
                if (samples.length < 10) {
                    samples.push({
                        liftId: String(lift._id),
                        municipalNumber: lift.municipalNumber || null,
                        field: 'nextInspectionDate (top-level)',
                        before: lift.nextInspectionDate,
                        after: d.toISOString()
                    });
                }
            }
        }

        // 2. inspectionHistory[].nextInspectionDate / .validUntil
        const history = Array.isArray(lift.inspectionHistory) ? lift.inspectionHistory : [];
        let historyChanged = false;
        const newHistory = history.map((entry, idx) => {
            if (!entry || typeof entry !== 'object') return entry;
            let changed = false;
            const out = { ...entry };

            for (const field of ['nextInspectionDate', 'validUntil']) {
                if (isStringDate(entry[field])) {
                    const d = new Date(entry[field]);
                    if (isNaN(d)) {
                        invalidDateStrings++;
                        console.log(`  ⚠️  ${lift.municipalNumber || lift._id} — inspectionHistory[${idx}].${field} inválido: "${entry[field]}"`);
                        continue;
                    }
                    out[field] = d;
                    changed = true;
                    affectedHistoryEntries++;
                    if (samples.length < 10) {
                        samples.push({
                            liftId: String(lift._id),
                            municipalNumber: lift.municipalNumber || null,
                            field: `inspectionHistory[${idx}].${field}`,
                            before: entry[field],
                            after: d.toISOString()
                        });
                    }
                }
            }

            if (changed) historyChanged = true;
            return out;
        });

        if (historyChanged) {
            liftAffected = true;
            updateFields.inspectionHistory = newHistory;
        }

        if (liftAffected) {
            affectedLifts++;
            if (!DRY_RUN) {
                await collection.updateOne({ _id: lift._id }, { $set: updateFields });
            }
        }
    }

    console.log('\n─────────────────────────────────────────');
    console.log(`Lifts afetados                  : ${affectedLifts}`);
    console.log(`  ├─ nextInspectionDate (topo)   : ${affectedTopLevel}`);
    console.log(`  └─ entradas em inspectionHistory: ${affectedHistoryEntries}`);
    console.log(`Strings de data inválidas (ignoradas): ${invalidDateStrings}`);
    console.log('─────────────────────────────────────────');
    if (samples.length) {
        console.log('\nAmostra de alterações (até 10):');
        for (const s of samples) {
            console.log(`  ${s.municipalNumber || s.liftId} — ${s.field}: "${s.before}" → ${s.after}`);
        }
    }
    if (DRY_RUN) {
        console.log('\n🔍 DRY-RUN: nada foi gravado. Corre com --write para aplicar as alterações.\n');
    } else {
        console.log('\n💾 Alterações gravadas no DB.\n');
    }

    await mongoose.disconnect();
}

run().catch(err => {
    console.error('FATAL:', err);
    process.exit(1);
});
