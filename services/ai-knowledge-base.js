/**
 * AI ASSISTANT KNOWLEDGE BASE - ІНТЕГРАЦІЯ ЗАКОНІВ
 * ====================================================
 * 
 * Завантажує всі 12 португальських законів для AI асистента
 * Оновлено: 01.01.2026
 * 
 * КРИТИЧНІ ЗМІНИ:
 * ⚠️ Despacho 17/2022 foi REVOGADO pelo Despacho 27/DGEG/2024 (24/09/2024), que não define novos prazos para C2
 */

const regulationsLoader = require('./regulations-loader');

class AIKnowledgeBase {
    constructor() {
        this.regulations = {};
        this.articlesIndex = {};
        this.classificationInfo = {};
        this.loaded = false;
    }

    /**
     * Завантажити базу знань
     */
    async load() {
        if (this.loaded) {
            return this;
        }

        console.log('\n🤖 AI Assistant - Завантаження бази знань...\n');

        try {
            // Завантажити всі закони
            const data = regulationsLoader.exportForAI();
            
            this.regulations = data.regulations;
            this.articlesIndex = data.articlesIndex;
            this.classificationInfo = data.classificationInfo;
            this.summary = data.summary;
            this.quickReference = data.quickReference;

            this.loaded = true;

            console.log(`✅ База знань завантажена:`);
            console.log(`   📚 Законів: ${this.summary.totalRegulations}`);
            console.log(`   📜 Артиклів: ${this.summary.totalArticles}`);
            console.log(`   ⚠️  Критичних змін: ${this.summary.criticalChanges.length}\n`);

            // Показати критичні зміни
            this.summary.criticalChanges.forEach(change => {
                console.log(`   🔴 ${change.law}`);
                console.log(`      ${change.change}`);
                console.log(`      Дата: ${change.date}\n`);
            });

            return this;
        } catch (error) {
            console.error('❌ Помилка завантаження бази знань:', error.message);
            throw error;
        }
    }

    /**
     * Відповісти на питання про закони
     */
    async answerQuestion(question) {
        if (!this.loaded) {
            await this.load();
        }

        const q = question.toLowerCase();

        // Питання про терміни C2
        if (q.includes('c2') && (q.includes('prazo') || q.includes('termo') || q.includes('deadline'))) {
            return this._answerC2Deadline();
        }

        // Питання про класифікацію
        if (q.includes('c1') || q.includes('c2') || q.includes('c3')) {
            const classification = q.includes('c1') ? 'C1' : q.includes('c2') ? 'C2' : 'C3';
            return this._answerClassification(classification);
        }

        // Питання про конкретний артикль
        const articleMatch = q.match(/art(?:igo)?\.?\s*(\d+)/i);
        if (articleMatch) {
            return this._answerArticle(articleMatch[1]);
        }

        // Питання про акредитацію
        if (q.includes('acredit') || q.includes('ipac')) {
            return this._answerAccreditation();
        }

        // Питання про сертифікацію техніків
        if (q.includes('certificaç') || q.includes('técnico') || q.includes('inspector')) {
            return this._answerCertification();
        }

        // Питання про штрафи
        if (q.includes('multa') || q.includes('coima') || q.includes('sanç')) {
            return this._answerPenalties();
        }

        // Загальний пошук
        return this._answerGeneral(question);
    }

    /**
     * Відповідь про терміни C2
     */
    _answerC2Deadline() {
        const c2 = this.classificationInfo.C2;
        
        return {
            answer: `
🔴 **IMPORTANTE: Despacho 17/2022 FOI REVOGADO!**

**Despacho n.º 27/2024 (24 setembro 2024):**
❌ REVOGOU os Despachos 17/2022 e 18/2022

**Prazo de C2 (após 24/09/2024):**

✅ **O indicado no relatório da entidade inspetora.**
❌ **Não existe um prazo único de 2 anos** (era do Despacho 17/2022, revogado).
ℹ️ O Despacho 27/2024 apenas revoga; em caso de dúvida confirmar com a EIIE ou a DGEG.

**Legislação aplicável:**
- Decreto-Lei 320/2002
- Decreto 513/70 (elevadores pré-1991)

**Razão da revogação:**
- Consulta pública no Portal Participa (21/05/2024)
- Múltiplas reservas do setor
- Competências pertencem às Câmaras Municipais
- Inadequação ao enquadramento regulamentar atual

**Responsabilidade:**
- Proprietário continua responsável pela segurança
- Correção no prazo definido pelo inspetor
- Coimas: ver DL 320/2002, art. 13.º

**Referência Legal:**
- Despacho 27/2024, publicado 24/09/2024
- Decreto-Lei 320/2002, Art. 13.º
            `,
            confidence: 1.0,
            sources: ['despacho-27-2024', 'decreto-lei-320-2002']
        };
    }

    /**
     * Відповідь про класифікацію
     */
    _answerClassification(classification) {
        const info = this.classificationInfo[classification];
        
        if (!info) {
            return {
                answer: 'Classificação não encontrada.',
                confidence: 0
            };
        }

        return {
            answer: `
**${info.name}** (${classification})

**Nível de Risco:** ${info.risk}

**Prazo:** ${info.deadline}
${info.oldDeadline ? `- Prazo antigo: ${info.oldDeadline}` : ''}
${info.additionalRequirement ? `- Requisito: ${info.additionalRequirement}` : ''}
${info.exception ? `- Exceção: ${info.exception}` : ''}

**Ação Necessária:** ${info.action}

**Consequência Legal:** ${info.legalConsequence}

**Referência:** ${info.reference}
            `.trim(),
            confidence: 1.0,
            classification: info
        };
    }

    /**
     * Відповідь про артикль
     */
    _answerArticle(articleNum) {
        // Пошук у всіх законах
        const results = Object.values(this.articlesIndex).filter(article => 
            article.number.includes(articleNum)
        );

        if (results.length === 0) {
            return {
                answer: `Artigo ${articleNum} não encontrado na base de conhecimento.`,
                confidence: 0
            };
        }

        const article = results[0];
        
        return {
            answer: `
**${article.number}: ${article.title}**

${article.text}

**Regulamentação:** ${article.regulationTitle}

${article.keywords ? `**Palavras-chave:** ${article.keywords.join(', ')}` : ''}
            `.trim(),
            confidence: 0.9,
            article: article
        };
    }

    /**
     * Відповідь про акредитацію
     */
    _answerAccreditation() {
        const reg = this.regulations['regulamento-ce-765-2008'];
        
        return {
            answer: `
**Acreditação de entidades inspetoras**

- A acreditação em Portugal é feita pelo IPAC (Instituto Português de Acreditação): https://www.ipac.pt
- As inspeções periódicas a ascensores são realizadas por entidades inspetoras (EIIE) reconhecidas para o efeito.
- Para confirmar se uma entidade está acreditada, consultar a lista do IPAC ou a DGEG.

Os requisitos detalhados e eventuais coimas por falta de acreditação não constam desta base de conhecimento verificada.
            `.trim(),
            confidence: 1.0,
            sources: ['regulamento-ce-765-2008']
        };
    }

    /**
     * Відповідь про сертифікацію
     */
    _answerCertification() {
        
        return {
            answer: `
**Certificação / qualificação de técnicos de elevadores**

Esta base de conhecimento não contém texto legal verificado sobre requisitos de certificação de técnicos (habilitações, horas de formação, validade ou sanções). Para confirmar, consultar a DGEG ou o DL 320/2002 (que prevê, por exemplo, a presença do técnico responsável pela manutenção na inspeção).
            `.trim(),
            confidence: 1.0,
            sources: ['decreto-lei-320-2002']
        };
    }

    /**
     * Відповідь про штрафи
     */
    _answerPenalties() {
        
        return {
            answer: `
**Coimas — DL 320/2002, art. 13.º (contra-ordenações)**

- €250 a €1.000: falta da presença do técnico responsável pela manutenção na inspeção
- €250 a €5.000: não requerer a inspeção nos prazos previstos
- €1.000 a €5.000: funcionamento sem contrato de manutenção
- €2.500 a €7.500: não apresentação de listagens
- €3.750 a €30.000: exercício da atividade sem quadro mínimo de pessoal
- €7.500 a €37.500: falta de apólice de seguro
- €7.500 a €37.500: exercício da atividade sem inscrição na DGEG

Outras coimas (marcação CE, acidentes, etc.) não constam desta base de conhecimento; para esses casos confirmar na legislação aplicável ou com a DGEG.
            `.trim(),
            confidence: 1.0,
            sources: ['decreto-lei-320-2002']
        };
    }

    /**
     * Пошук загальний
     */
    _answerGeneral(question) {
        const results = regulationsLoader.searchArticles(question);
        
        if (results.length === 0) {
            return {
                answer: 'Não encontrei informação específica sobre isso. Pode reformular a pergunta?',
                confidence: 0
            };
        }

        const best = results[0];
        
        return {
            answer: `
**${best.number}: ${best.title}**

${best.text}

**Regulamentação:** ${best.regulationTitle}

*Relevância: ${(best.relevance * 100).toFixed(0)}%*

**Ver também:**
${results.slice(1, 3).map(r => `- ${r.number}: ${r.title}`).join('\n')}
            `.trim(),
            confidence: best.relevance,
            results: results.slice(0, 5)
        };
    }

    /**
     * Отримати швидку довідку
     */
    getQuickReference() {
        return this.quickReference;
    }

    /**
     * Отримати summary
     */
    getSummary() {
        return this.summary;
    }
}

// Export singleton
let instance = null;

module.exports = {
    getInstance: function() {
        if (!instance) {
            instance = new AIKnowledgeBase();
        }
        return instance;
    },
    
    load: async function() {
        const kb = this.getInstance();
        await kb.load();
        return kb;
    },
    
    answerQuestion: async function(question) {
        const kb = this.getInstance();
        if (!kb.loaded) {
            await kb.load();
        }
        return kb.answerQuestion(question);
    }
};
