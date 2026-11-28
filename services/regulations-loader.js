/**
 * Regulations Loader - Завантажувач Португальських Законів
 * ===========================================================
 * 
 * Завантажує всі 26 законів з data/regulations/ для AI асистента
 * 
 * Закони:
 * 1. Decreto 513/70 - Base segurança
 * 2. DL 320/2002 - Manutenção e inspeções
 * 3. DL 295/98 - Marcação CE
 * 4. DR 13/80 - Requisitos técnicos
 * 5. Directiva 95/16/CE - Directiva EU
 * (6. Portaria 344/93 removida — conteúdo não verificado)
 * 7. Despacho 17/2022 - REVOGADO (pelo Despacho 27/DGEG/2024)
 * 8. Despacho 27/2024 - Revoga os Despachos 17/2022 e 18/2022 (não define novos prazos)
 * 9. DL 163/2006 - Certificação técnicos
 * 10. Lei 58/2013 - Segurança equipamentos
 * 11. EN 81-20:2020 - Norma europeia
 * 12. EN 81-50:2020 - Exames e testes
 * 13. Regulamento CE 765/2008 - Acreditação
 * 14. Circular IPAC 06/2025 - CRÍTICO: Metodologia inspeções modificações!
 */

const fs = require('fs');
const path = require('path');

class RegulationsLoader {
    constructor() {
        this.regulationsPath = path.join(__dirname, '../data/regulations');
        this.regulations = {};
        this.articlesIndex = {};
        this.loaded = false;
    }

    /**
     * Завантажити всі закони
     */
    loadAll() {
        if (this.loaded) {
            return this.regulations;
        }

        console.log('📚 Завантаження португальських законів...');

        const files = [
            'decreto-513-70.json',
            'decreto-lei-320-2002.json',
            'decreto-lei-295-98.json',
            'decreto-regulamentar-13-80.json',
            'directiva-95-16-ce.json',
            // portaria-344-93.json REMOVIDO (2026-11-28): conteúdo não verificado/contraditório (periodicidade anual/bienal inventada; cita DL de 2002 numa portaria de 1993)
            'despacho-17-2022.json',         // ⚠️ REVOGADO por 27/2024!
            'despacho-27-2024.json',         // 🆕 CRÍTICO: Revoga 17/2022!
            'decreto-lei-163-2006.json',     // 🆕
            'lei-58-2013.json',              // 🆕
            'en-81-20-2020.json',            // 🆕
            'en-81-50-2020.json',            // 🆕
            'regulamento-ce-765-2008.json',  // 🆕
            'circular-ipac-06-2025.json',    // 🆕 CRÍTICO: Metodologia inspeções modificações!
            'diretiva-2014-33-ue.json',      // 🆕 Substitui Diretiva 95/16/CE desde abril 2016
            'portaria-1532-2008.json',       // 🆕 RSCIE — Segurança contra incêndio em edifícios
            'decreto-lei-50-2005.json',      // 🆕 Segurança máquinas e trabalho em altura
            'en-81-70-2022.json',            // 🆕 Acessibilidade — pessoas com deficiência
            'en-81-71-2022.json',            // 🆕 Resistência ao vandalismo
            'en-81-72-2020.json',            // 🆕 Elevadores de bombeiros
            'en-81-73-2020.json',            // 🆕 Comportamento em incêndio
            'en-81-77-2020.json',            // 🆕 Condições sísmicas
            'en-81-80-2020.json',            // 🆕 Elevadores existentes — melhoria segurança
            'decreto-lei-58-2017.json',      // 🆕 Regulação EMA — Empresas de Manutenção
            'lei-65-2013.json',              // 🆕 Lei Segurança de Elevadores
            'nota-explicativa-dgeg-2024-12.json' // 🆕 CRÍTICO: Nota DGEG — Modificações Importantes
        ];

        let loadedCount = 0;
        let totalArticles = 0;

        files.forEach(filename => {
            try {
                const filePath = path.join(this.regulationsPath, filename);
                
                if (fs.existsSync(filePath)) {
                    const content = fs.readFileSync(filePath, 'utf8');
                    const regulation = JSON.parse(content);

                    // Ficheiros marcados como não verificados/errados não entram na base de conhecimento
                    if (/^NÃO USAR/i.test(String(regulation.verification || ''))) {
                        console.warn(`⚠️ [regulations] ${filename} ignorado: ${regulation.verification}`);
                        return;
                    }
                    
                    // Normalize: support both top-level and nested metadata formats
                    if (!regulation.id && regulation.metadata && regulation.metadata.id) {
                        regulation.id = regulation.metadata.id;
                    }
                    if (!regulation.title && regulation.metadata && regulation.metadata.title) {
                        regulation.title = regulation.metadata.title;
                    }
                    if (!regulation.id) {
                        regulation.id = filename.replace('.json', '');
                    }
                    if (!regulation.title) {
                        regulation.title = regulation.id;
                    }
                    
                    this.regulations[regulation.id] = regulation;
                    
                    // Індексувати артикли для швидкого пошуку
                    if (regulation.articles) {
                        regulation.articles.forEach(article => {
                            const key = `${regulation.id}:${article.number}`;
                            this.articlesIndex[key] = {
                                regulation: regulation.id,
                                regulationTitle: regulation.title,
                                ...article
                            };
                            totalArticles++;
                        });
                    }
                    
                    loadedCount++;
                    console.log(`  ✅ ${regulation.title}`);
                } else {
                    console.warn(`  ⚠️  Файл не знайдено: ${filename}`);
                }
            } catch (error) {
                console.error(`  ❌ Помилка завантаження ${filename}:`, error.message);
            }
        });

        this.loaded = true;
        console.log(`\n📊 Завантажено: ${loadedCount}/14 законів, ${totalArticles} артиклів\n`);

        return this.regulations;
    }

    /**
     * Отримати закон за ID
     */
    getRegulation(id) {
        if (!this.loaded) this.loadAll();
        return this.regulations[id];
    }

    /**
     * Знайти артикль за номером
     */
    findArticle(regulationId, articleNumber) {
        if (!this.loaded) this.loadAll();
        
        const key = `${regulationId}:${articleNumber}`;
        return this.articlesIndex[key];
    }

    /**
     * Пошук артиклів за ключовими словами
     */
    searchArticles(keywords) {
        if (!this.loaded) this.loadAll();
        
        const results = [];
        const searchTerms = keywords.toLowerCase().split(' ');

        Object.values(this.articlesIndex).forEach(article => {
            const searchText = `
                ${article.number} 
                ${article.title} 
                ${article.text} 
                ${article.keywords ? article.keywords.join(' ') : ''}
            `.toLowerCase();

            const matches = searchTerms.filter(term => searchText.includes(term));
            
            if (matches.length > 0) {
                results.push({
                    ...article,
                    relevance: matches.length / searchTerms.length
                });
            }
        });

        return results.sort((a, b) => b.relevance - a.relevance);
    }

    /**
     * Отримати інформацію про терміни C1/C2/C3
     */
    getClassificationInfo() {
        return {
            C1: {
                name: 'Cláusula Tipo 1',
                risk: 'Elevado risco',
                deadline: 'Imobilização imediata',
                action: 'DESATIVAR ELEVADOR IMEDIATAMENTE',
                legalConsequence: 'Responsabilidade criminal em caso de acidente',
                reference: 'Classificação C1/C2/C3 dos relatórios das EIIE (DL 320/2002)'
            },
            C2: {
                name: 'Cláusula Tipo 2',
                risk: 'Médio risco',
                deadline: 'Indicado no relatório da entidade inspetora',
                note: 'Não existe um prazo único de 2 anos: o prazo de 2 anos para C2* pertencia ao Despacho 17/2022, revogado pelo Despacho 27/DGEG/2024 (24/09/2024), que não indica que prazo passa a aplicar-se. Em caso de dúvida confirmar com a EIIE/DGEG.',
                action: 'Corrigir no prazo indicado no relatório e pedir reinspeção',
                legalConsequence: 'Ver DL 320/2002, art.º 13.º (contra-ordenações)',
                reference: 'DL 320/2002; Despacho 27/DGEG/2024 (revoga os Despachos 17/2022 e 18/2022)'
            },
            C3: {
                name: 'Cláusula Tipo 3',
                risk: 'Baixo risco',
                deadline: 'Até próxima inspeção periódica',
                action: 'Incluir em manutenção programada',
                legalConsequence: 'Advertência possível',
                reference: 'Classificação C1/C2/C3 dos relatórios das EIIE (DL 320/2002)'
            }
        };
    }

    /**
     * Отримати список всіх законів
     */
    getAllRegulations() {
        if (!this.loaded) this.loadAll();
        
        return Object.values(this.regulations).map(reg => ({
            id: reg.id,
            title: reg.title,
            date: reg.date,
            priority: reg.priority,
            articlesCount: reg.articles ? reg.articles.length : 0,
            scope: reg.scope
        }));
    }

    /**
     * Отримати закони за пріоритетом
     */
    getByPriority(priority) {
        if (!this.loaded) this.loadAll();
        
        return Object.values(this.regulations)
            .filter(reg => reg.priority === priority)
            .sort((a, b) => a.title.localeCompare(b.title));
    }

    /**
     * Перевірити чи закон містить інформацію про певне порушення
     */
    hasViolationInfo(regulationId, violationType) {
        const regulation = this.getRegulation(regulationId);
        
        if (!regulation || !regulation.violations_examples) {
            return false;
        }

        return regulation.violations_examples.some(v => 
            v.description.toLowerCase().includes(violationType.toLowerCase())
        );
    }

    /**
     * Отримати приклади порушень за класифікацією
     */
    getViolationExamples(classification) {
        if (!this.loaded) this.loadAll();
        
        const examples = [];

        Object.values(this.regulations).forEach(reg => {
            if (reg.violations_examples) {
                const filtered = reg.violations_examples.filter(v => 
                    v.classification === classification || 
                    (v.classification && v.classification.includes(classification))
                );
                
                filtered.forEach(v => {
                    examples.push({
                        regulation: reg.title,
                        regulationId: reg.id,
                        ...v
                    });
                });
            }
        });

        return examples;
    }

    /**
     * Експорт для AI асистента
     */
    exportForAI() {
        if (!this.loaded) this.loadAll();

        return {
            regulations: this.regulations,
            articlesIndex: this.articlesIndex,
            classificationInfo: this.getClassificationInfo(),
            summary: {
                totalRegulations: Object.keys(this.regulations).length,
                totalArticles: Object.keys(this.articlesIndex).length,
                criticalChanges: [
                    {
                        law: 'Despacho 27/DGEG/2024',
                        change: 'Revoga os Despachos 17/2022 e 18/2022; não define que prazos passam a aplicar-se',
                        date: '24/09/2024',
                        impact: 'O prazo de 2 anos para C2* (Despacho 17/2022) deixou de ter base nesse despacho'
                    }
                ]
            },
            quickReference: {
                c1_deadline: 'Imediato',
                c2_deadline: 'Indicado no relatório da entidade inspetora (sem prazo único de 2 anos)',
                c3_deadline: 'Até próxima inspeção',
                inspection_frequency: 'DL 320/2002 art.º 8.º: 2, 4 ou 6 anos conforme o edifício; depois de duas inspeções periódicas, de 2 em 2 anos',
                maintenance_frequency: 'Mensal (elevadores passageiros)',
                accreditation_body: 'IPAC - Instituto Português de Acreditação'
            }
        };
    }
}

// Singleton instance
let instance = null;

module.exports = {
    /**
     * Отримати інстанс завантажувача
     */
    getInstance: function() {
        if (!instance) {
            instance = new RegulationsLoader();
        }
        return instance;
    },

    /**
     * Швидкий доступ до завантаження
     */
    loadRegulations: function() {
        return this.getInstance().loadAll();
    },

    /**
     * Швидкий доступ до класифікації
     */
    getClassificationInfo: function() {
        return this.getInstance().getClassificationInfo();
    },

    /**
     * Швидкий доступ до пошуку
     */
    searchArticles: function(keywords) {
        return this.getInstance().searchArticles(keywords);
    },

    /**
     * Експорт для AI
     */
    exportForAI: function() {
        return this.getInstance().exportForAI();
    }
};
