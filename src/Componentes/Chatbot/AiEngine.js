/**
 * Motor Híbrido: NLP por Gemini + Filtrado y Cálculos Locales
 */
import { getFullSalesData } from '../../services/salesService.js';
import { 
    getExecutiveKpis, 
    getHealthAndOpportunityMetrics, 
    getSalesMetrics, 
    getReactivationMetrics, 
    getHistoricalRevenueMetrics,
    getBankPaymentsMetrics,
    matchBankName,
    getSectorClientsDetail,
    formatUSD,
    formatPercent
} from '../../services/biQueryService.js';
import { fetchContractsByStatus } from '../../services/contractService.js';
import {
    PLAN_DE_BANCOS,
    CUENTAS_CONTABLES_V6,
    POLITICAS_TESORERIA,
    PROCEDIMIENTO_PAGOS,
    getCuentasRecaudadoras,
    getCuentasPagadoras,
    getCuentasDivisas,
    findCuentaByLastDigits,
    findCuentasByBanco
} from './planDeBancos.js';
import { getBankMovementsSummary, fetchBankMovements } from './bankMovementService.js';
import {
    fetchAutoPayAdoptionMetrics,
    fetchPaymentReconciliationMetrics,
    fetchBankAccountMovements,
    fetchNetworkHealthMetrics
} from '../../services/susanaBiService.js';



const normalizeText = (text) => {
    if (!text) return "";
    return String(text).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
};

const extractNumber = (text) => {
    const match = text.match(/\d+/);
    return match ? match[0] : null;
};

const formatCurrency = (value) => {
    const formatted = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value || 0);
    return `${formatted} US$`;
};



const isPymeClient = (cliente) => {
    if (!cliente) return false;
    let tipo = "";
    if (cliente.client_subdivision && cliente.client_subdivision !== "") {
        const partes = String(cliente.client_subdivision).split("_");
        if (partes.length >= 2 && partes[1]) {
            tipo = partes[1].toUpperCase();
        }
    }
    if (!tipo && cliente.client_type_name) {
        tipo = String(cliente.client_type_name).trim().toUpperCase();
    }
    return tipo === "PYME";
};

const mapCycleValue = (val, cliente) => {
    if (val === null || val === undefined) return "N/A";
    if (!isPymeClient(cliente)) {
        return "1";
    }
    const cycle = String(val).trim();
    if (cycle === "10") return "15";
    if (cycle === "25") return "30";
    return cycle;
};

// Función para enviar logs a n8n de forma centralizada
const sendToN8nLog = async (logData) => {
    const N8N_WEBHOOK_URL = "https://n8n.sisprottaurus.com/webhook/ai-training-log-sisprot-v2";
    try {
        fetch(N8N_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(logData)
        }).catch(e => console.warn("Log centralizado (n8n) no disponible aún."));
    } catch (e) {
        console.error("Error enviando a n8n:", e);
    }
};

// ─── PARSER UNIVERSAL DE FECHAS EN ESPAÑOL (Para soportar cualquier fecha o periodo) ───
export const parseSpanishDateRange = (query = '', params = {}) => {
    const q = (query || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const todayStr = now.toLocaleDateString('en-CA');
    const toDateStr = (d) => d.toLocaleDateString('en-CA');

    // 0. Si ya vienen startDate y endDate válidos
    if (params?.startDate && params?.endDate) {
        return { 
            startDate: params.startDate, 
            endDate: params.endDate,
            isRange: params.startDate !== params.endDate,
            isExplicit: params?.isExplicit !== undefined ? Boolean(params.isExplicit) : true
        };
    }

    const monthNames = [
        'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
        'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'
    ];
    const dayNames = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];

    // Detección "hace N días" (ej: "hace dos dias", "hace 2 dias", "hace 3 dias", "hace tres dias", "hace 5 dias")
    const wordsToNum = { 'un': 1, 'uno': 1, 'dos': 2, 'tres': 3, 'cuatro': 4, 'cinco': 5, 'seis': 6, 'siete': 7, 'ocho': 8, 'nueve': 9, 'diez': 10, 'quince': 15 };
    const haceDiasMatch = q.match(/hace\s+(\d+|un|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|quince)\s+d[ií]as?/);
    if (haceDiasMatch) {
        const valStr = haceDiasMatch[1];
        const daysAgo = wordsToNum[valStr] !== undefined ? wordsToNum[valStr] : parseInt(valStr, 10);
        if (!isNaN(daysAgo) && daysAgo > 0) {
            const d = new Date(now);
            d.setDate(now.getDate() - daysAgo);
            const s = toDateStr(d);
            return { startDate: s, endDate: s, isRange: false, relativeDays: daysAgo, isExplicit: true };
        }
    }

    // 1. Detección de día de la semana (ej: "el dia lunes de esta semana", "el martes", "el lunes pasado")
    for (let targetDay = 0; targetDay < 7; targetDay++) {
        const dName = dayNames[targetDay];
        if (q.includes(dName)) {
            const isLastWeek = q.includes('pasada') || q.includes('pasado') || q.includes('anterior');
            const currentDayOfWeek = now.getDay();
            const dayDiff = targetDay - currentDayOfWeek;
            const targetDate = new Date(now);
            targetDate.setDate(now.getDate() + dayDiff - (isLastWeek ? 7 : 0));
            const dStr = toDateStr(targetDate);
            return { startDate: dStr, endDate: dStr, isRange: false, isExplicit: true };
        }
    }

    // 2. Días relativos: ayer, antier, anteayer, hoy
    if (q.includes('antier') || q.includes('anteayer') || q.includes('ante antier')) {
        const d = new Date(now);
        d.setDate(now.getDate() - 2);
        const s = toDateStr(d);
        return { startDate: s, endDate: s, isRange: false, relativeDays: 2, isExplicit: true };
    }
    if (q.includes('ayer') || params?.periodo === 'ayer') {
        const d = new Date(now);
        d.setDate(now.getDate() - 1);
        const s = toDateStr(d);
        return { startDate: s, endDate: s, isRange: false, relativeDays: 1, isExplicit: true };
    }
    if (q.includes('hoy') || params?.periodo === 'hoy') {
        return { startDate: todayStr, endDate: todayStr, isRange: false, relativeDays: 0, isExplicit: true };
    }

    // 3. Semanas
    if (q.includes('semana pasada')) {
        const currentDay = now.getDay() || 7;
        const lastMonday = new Date(now);
        lastMonday.setDate(now.getDate() - currentDay - 6);
        const lastSunday = new Date(now);
        lastSunday.setDate(now.getDate() - currentDay);
        return { startDate: toDateStr(lastMonday), endDate: toDateStr(lastSunday), isRange: true, isExplicit: true };
    }
    if (q.includes('esta semana') || q.includes('en la semana') || params?.periodo === 'esta_semana') {
        const currentDay = now.getDay() || 7;
        const monday = new Date(now);
        monday.setDate(now.getDate() - (currentDay - 1));
        return { startDate: toDateStr(monday), endDate: todayStr, isRange: true, isExplicit: true };
    }

    // 4. Meses
    // 4.1 Mes pasado / Mes anterior (DEBE EVALUARSE ANTES de este mes para evitar colisión con 'del mes')
    if (q.includes('mes pasado') || q.includes('mes anterior') || q.includes('el mes previo') || params?.periodo === 'mes_anterior' || params?.periodo === 'mes_pasado') {
        const prevMonthDate = new Date(currentYear, currentMonth - 1, 1);
        const lastDayPrevMonth = new Date(currentYear, currentMonth, 0);
        return { startDate: toDateStr(prevMonthDate), endDate: toDateStr(lastDayPrevMonth), isRange: true, isMonth: true, isExplicit: true };
    }

    // 4.2 Mes actual / Este mes
    if (q.includes('todo el mes') || q.includes('en todo el mes') || q.includes('este mes') || q.includes('mes actual') || q.includes('en el mes actual') || (q.includes('del mes') && !q.includes('pasado') && !q.includes('anterior')) || (q.includes('en el mes') && !q.includes('pasado') && !q.includes('anterior')) || params?.periodo === 'este_mes' || params?.periodo === 'mes' || params?.periodo === 'todo_el_mes') {
        const firstDay = new Date(currentYear, currentMonth, 1);
        return { startDate: toDateStr(firstDay), endDate: todayStr, isRange: true, isMonth: true, isExplicit: true };
    }

    // 5. Mes específico por nombre (ej: "en septiembre", "en agosto")
    for (let mIdx = 0; mIdx < 12; mIdx++) {
        const mName = monthNames[mIdx];
        if (q.includes(mName)) {
            const yearMatch = q.match(/\b(202\d)\b/);
            const y = yearMatch ? parseInt(yearMatch[1], 10) : currentYear;
            const firstDay = new Date(y, mIdx, 1);
            const lastDay = (y === currentYear && mIdx === currentMonth)
                ? now
                : new Date(y, mIdx + 1, 0);
            return { startDate: toDateStr(firstDay), endDate: toDateStr(lastDay), isRange: true, isMonth: true, isExplicit: true };
        }
    }

    // 6. Últimos N días
    if (q.includes('ultimos 7 dias') || q.includes('ultimos siete dias') || params?.periodo === 'ultimos_7_dias') {
        const d = new Date(now);
        d.setDate(now.getDate() - 6);
        return { startDate: toDateStr(d), endDate: todayStr, isRange: true, isExplicit: true };
    }
    if (q.includes('ultimos 30 dias') || q.includes('ultimos treinta dias') || params?.periodo === 'ultimos_30_dias') {
        const d = new Date(now);
        d.setDate(now.getDate() - 29);
        return { startDate: toDateStr(d), endDate: todayStr, isRange: true, isExplicit: true };
    }

    // Si pide expresamente desglose o histórico de cobros, asumimos todo el mes
    if (q.includes('desglos') || q.includes('dia a dia') || q.includes('dia por dia')) {
        const firstDay = new Date(currentYear, currentMonth, 1);
        return { startDate: toDateStr(firstDay), endDate: todayStr, isRange: true, isMonth: true, isExplicit: true };
    }

    // Default: hoy (pero marcado como NO explícito para que las consultas generales puedan usar el mes en curso)
    return { startDate: todayStr, endDate: todayStr, isRange: false, isExplicit: false };
};

// ─── PAGOS BANCARIOS: Fetch de cobros con soporte para rangos de fechas ──────────
const bankPaymentsCache = {}; // Cache local en memoria para no repetir peticiones recientes

const fetchBankPayments = async (bankFilter = null, methodFilter = null, startDate = null, endDate = null) => {
    const PAYMENTS_URL = "https://api.sisprotgf.com/api/public/payments/payment_company/";
    const TOKEN = (process.env.REACT_APP_PAYMENTS_API_KEY || process.env.REACT_APP_SISPROT_API_KEY || "kP4vL8nB1xM7zQ0wR9tY2sJ5hG6fD3aC9uE1iO7mN4rT2bV8xS").trim();

    if (!TOKEN) {
        throw new Error("No hay API Key configurada para los cobros bancarios.");
    }

    // Si no hay fecha, usamos hoy por defecto (retrocompatibilidad)
    const nowLocal = new Date();
    const today = nowLocal.toLocaleDateString('en-CA');

    const start = startDate || today;
    const end = endDate || today;

    // Normalizar banco - Ignorar palabras genéricas que la IA o usuario confunden con nombres de bancos
    const invalidBankKeywords = ['todos', 'todo', 'all', 'bancos', 'banco', 'general', 'cualquiera', 'ninguno', 'total'];
    const isGenericBank = !bankFilter || invalidBankKeywords.includes(normalizeText(String(bankFilter)).toLowerCase().trim());

    // Mapa de siglas → nombre completo o alias
    const bankAcronymMap = {
        'BANCARIBE': 'bancaribe',
        'CARIBE': 'bancaribe',
        'BNC': 'banco nacional de credito',
        'BDV': 'banco de venezuela',
        'VENEZUELA': 'banco de venezuela',
        'BFC': 'banco fondo comun',
        'BBP': 'banco bicentenario',
        'BICENTENARIO': 'banco bicentenario',
        'BANPLUS': 'banplus',
        'BANESCO': 'banesco',
        'MERCANTIL': 'mercantil',
        'PROVINCIAL': 'provincial',
        'BBVA': 'provincial',
        'EXTERIOR': 'exterior',
        'SOFITASA': 'sofitasa',
        'CARONI': 'caroni',
        'PLAZA': 'plaza',
        '100% BANCO': '100% banco',
        'ZELLE': 'zelle',
        'CHASE': 'chase',
    };
    const resolvedBank = isGenericBank
        ? null
        : (bankAcronymMap[normalizeText(bankFilter).toUpperCase()] || normalizeText(bankFilter));

    // Revisar caché en memoria (3 minutos de vigencia)
    const cacheKey = `${start}_${end}_${resolvedBank || 'all'}_${methodFilter || 'all'}`;
    const nowTs = Date.now();
    if (bankPaymentsCache[cacheKey] && (nowTs - bankPaymentsCache[cacheKey].timestamp < 3 * 60 * 1000)) {
        return { payments: bankPaymentsCache[cacheKey].data, startDate: start, endDate: end };
    }

    let allPayments = [];

    // Intento 1: remove_pagination=true (Ultrarrápido, 1 sola petición HTTP directa)
    try {
        const directUrl = `${PAYMENTS_URL}?powerbi=true&remove_pagination=true&created_at_after=${start}&created_at_before=${end}`;
        const response = await fetch(directUrl, {
            headers: {
                'x-api-key': TOKEN,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            }
        });

        if (response.ok) {
            const raw = await response.json();
            const list = Array.isArray(raw) ? raw : (raw.results || []);
            allPayments = list.filter(p => {
                const bankOk = !resolvedBank || matchBankName(p.bank_name, resolvedBank);
                const methodOk = !methodFilter || normalizeText(p.method_name || '').includes(normalizeText(methodFilter));
                return bankOk && methodOk;
            });

            bankPaymentsCache[cacheKey] = { data: allPayments, timestamp: nowTs };
            return { payments: allPayments, startDate: start, endDate: end };
        }
    } catch (e) {
        console.warn("fetchBankPayments con remove_pagination falló, pasando a paginación:", e);
    }

    // Intento 2: Paginado estándar en caso de fallo
    let nextUrl = `${PAYMENTS_URL}?powerbi=true&page_size=500&created_at_after=${start}&created_at_before=${end}`;
    let iterations = 0;

    while (nextUrl && iterations < 15) {
        const response = await fetch(nextUrl, {
            headers: {
                'x-api-key': TOKEN,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            }
        });

        if (!response.ok) {
            console.error(`Error API Pagos (${response.status}):`, response.statusText);
            throw new Error(`Error consultando pagos bancarios: HTTP ${response.status}`);
        }

        const raw = await response.json();
        const pageData = Array.isArray(raw) ? raw[0] : raw;
        const results = pageData.results || [];

        const filtered = results.filter(p => {
            const bankOk = !resolvedBank || matchBankName(p.bank_name, resolvedBank);
            const methodOk = !methodFilter || normalizeText(p.method_name || '').includes(normalizeText(methodFilter));
            return bankOk && methodOk;
        });

        allPayments = [...allPayments, ...filtered];
        nextUrl = pageData.next || null;
        iterations++;
    }

    bankPaymentsCache[cacheKey] = { data: allPayments, timestamp: nowTs };
    return { payments: allPayments, startDate: start, endDate: end };
};

// --- DATA EN TIEMPO REAL: Los contratos se obtienen de la API oficial de Sisprot (misma fuente que Top Urbanismo y Resumen BI) ---
const fetchHistoricalClients = async () => {
    return null;
};

// Nueva función unificada para registrar en local y n8n
const registerUnansweredQuery = (query, userName, currentPage) => {
    const logEntry = {
        pregunta: query,
        fecha: new Date().toLocaleString(),
        usuario: userName || "Usuario",
        seccion: currentPage || "Chatbot"
    };

    // 1. Guardar localmente
    try {
        const unansweredLog = JSON.parse(localStorage.getItem('ai_training_log') || '[]');
        unansweredLog.push(logEntry);
        localStorage.setItem('ai_training_log', JSON.stringify(unansweredLog.slice(-50)));
    } catch (e) { console.error("Error saving local log", e); }

    // 2. Enviar a n8n
    sendToN8nLog(logEntry);
};

const getCycleLabel = (val, cliente) => {
    const mapped = mapCycleValue(val, cliente);
    if (mapped === "N/A") return "N/A";
    return `Ciclo ${mapped}`;
};

// --- HELPERS DE SIMILITUD (FUZZY MATCHING) ---
const editDistance = (s1, s2) => {
    s1 = s1.toLowerCase(); s2 = s2.toLowerCase();
    let costs = new Array();
    for (let i = 0; i <= s1.length; i++) {
        let lastValue = i;
        for (let j = 0; j <= s2.length; j++) {
            if (i == 0) costs[j] = j;
            else {
                if (j > 0) {
                    let newValue = costs[j - 1];
                    if (s1.charAt(i - 1) != s2.charAt(j - 1))
                        newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
                    costs[j - 1] = lastValue;
                    lastValue = newValue;
                }
            }
        }
        if (i > 0) costs[s2.length] = lastValue;
    }
    return costs[s2.length];
};

const calculateSimilarity = (s1, s2) => {
    let longer = s1.length > s2.length ? s1 : s2;
    let shorter = s1.length > s2.length ? s2 : s1;
    if (longer.length === 0) return 1.0;
    return (longer.length - editDistance(longer, shorter)) / parseFloat(longer.length);
};

const findBestUrbanismoMatch = (queryUrb) => {
    if (!queryUrb) return null;
    const normalizedQuery = normalizeText(queryUrb);
    const availableSectors = Object.keys(sectorAgenciaMap);

    // 0. PRIORIDAD MÁXIMA: Consultar el mapa de aliases primero
    // Convierte "Prados 1" -> "Prados I", "Comunidad Durpa" -> "Durpa", etc.
    if (urbanismoAliases[normalizedQuery]) {
        return urbanismoAliases[normalizedQuery];
    }

    // 1. Intento de match exacto
    const exactMatch = availableSectors.find(s => normalizeText(s) === normalizedQuery);
    if (exactMatch) return exactMatch;

    // 2. Intento de match por palabras clave (bolsa de palabras)
    const queryWords = normalizedQuery.split(/\s+/).filter(w => w.length > 2);
    if (queryWords.length === 0) return null;

    let candidates = [];
    let maxMatchCount = 0;

    for (const sector of availableSectors) {
        const sectorNorm = normalizeText(sector);
        const sectorWords = sectorNorm.split(/\s+/).filter(w => w.length > 2);

        // Contar cuántas palabras de la consulta están en el sector
        const matchCount = queryWords.filter(qw => sectorWords.includes(qw)).length;

        if (matchCount >= maxMatchCount && matchCount > 0) {
            // Protección de Suffix: Solo bloqueamos si ambos tienen sufijos DISTINTOS
            // Si el query no tiene sufijo, permitimos que machee sectores con sufijo (ej: "Saman Tarazonero" -> "Saman Tarazonero I")
            const getSuffix = (text) => text.match(/\b(ii|iii|i|sur|norte|este|oeste|edificios)\b/i)?.[0];
            const querySuffix = getSuffix(normalizedQuery);
            const sectorSuffix = getSuffix(sectorNorm);

            if (querySuffix && sectorSuffix && querySuffix !== sectorSuffix) continue;

            if (matchCount > maxMatchCount) {
                maxMatchCount = matchCount;
                candidates = [sector];
            } else {
                candidates.push(sector);
            }
        }
    }

    // Si no hay candidatos con al menos la mitad de las palabras
    if (maxMatchCount < (queryWords.length / 2)) return null;

    // Si hay un solo candidato, es el ganador
    if (candidates.length === 1) return candidates[0];

    // Si hay varios, desempatamos por similitud difusa (Levenshtein)
    const scoredCandidates = candidates.map(c => {
        const score = getFuzzyUrbanismoSuggestion(queryUrb).score; // Reutilizamos el calculador
        // Pero calculamos específicamente para este candidato
        const calculateSimilarity = (s1, s2) => {
            let longer = s1.length > s2.length ? s1 : s2;
            let shorter = s1.length > s2.length ? s2 : s1;
            if (longer.length === 0) return 1.0;
            const editDistance = (str1, str2) => {
                str1 = str1.toLowerCase(); str2 = str2.toLowerCase();
                let costs = [];
                for (let i = 0; i <= str1.length; i++) {
                    let lastValue = i;
                    for (let j = 0; j <= str2.length; j++) {
                        if (i == 0) costs[j] = j;
                        else if (j > 0) {
                            let newValue = costs[j - 1];
                            if (str1.charAt(i - 1) != str2.charAt(j - 1))
                                newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
                            costs[j - 1] = lastValue; lastValue = newValue;
                        }
                    }
                    if (i > 0) costs[str2.length] = lastValue;
                }
                return costs[str2.length];
            };
            return (longer.length - editDistance(longer, shorter)) / parseFloat(longer.length);
        };
        return { name: c, score: calculateSimilarity(normalizedQuery, normalizeText(c)) };
    }).sort((a, b) => b.score - a.score);

    // Si el mejor tiene una ventaja clara (ej: > 0.1 de diferencia con el segundo), lo elegimos
    if (scoredCandidates.length > 1 && (scoredCandidates[0].score - scoredCandidates[1].score) > 0.1) {
        return scoredCandidates[0].name;
    }

    // Si están muy cerca (ambigüedad), devolvemos el array para que el handler pregunte
    return scoredCandidates.map(c => c.name);
};

// Nueva función mejorada para encontrar sugerencias con niveles de confianza
const getFuzzyUrbanismoSuggestion = (queryUrb) => {
    if (!queryUrb || queryUrb.length < 3) return { match: null, score: 0 };
    const normalizedQuery = normalizeText(queryUrb);
    const availableSectors = Object.keys(sectorAgenciaMap);

    const calculateSimilarity = (s1, s2) => {
        let longer = s1.length > s2.length ? s1 : s2;
        let shorter = s1.length > s2.length ? s2 : s1;
        if (longer.length === 0) return 1.0;
        return (longer.length - editDistance(longer, shorter)) / parseFloat(longer.length);
    };

    const editDistance = (s1, s2) => {
        s1 = s1.toLowerCase(); s2 = s2.toLowerCase();
        let costs = new Array();
        for (let i = 0; i <= s1.length; i++) {
            let lastValue = i;
            for (let j = 0; j <= s2.length; j++) {
                if (i == 0) costs[j] = j;
                else {
                    if (j > 0) {
                        let newValue = costs[j - 1];
                        if (s1.charAt(i - 1) != s2.charAt(j - 1))
                            newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
                        costs[j - 1] = lastValue;
                        lastValue = newValue;
                    }
                }
            }
            if (i > 0) costs[s2.length] = lastValue;
        }
        return costs[s2.length];
    };

    let bestMatch = null;
    let highestScore = 0;

    for (const sector of availableSectors) {
        const score = calculateSimilarity(normalizedQuery, normalizeText(sector));
        if (score > highestScore) {
            highestScore = score;
            bestMatch = sector;
        }
    }

    return { match: bestMatch, score: highestScore };
};

// Mapeo de sectores a agencias (Copiado de TopUrbanismo para cuadrar exacto los ingresos)
const sectorAgenciaMap = {
    "Villas El Carmen": "NODO MACARO", "El Macaro": "NODO MACARO", "Saman de Guere": "NODO MACARO",
    "Casco de Turmero": "NODO TURMERO", "Villa Los Tamarindos": "NODO MACARO", "Mata Caballo": "NODO PAYA",
    "Pantin": "NODO PAYA", "Saman Tarazonero II": "NODO MACARO", "Rio Seco": "NODO PAYA",
    "Ezequiel Zamora": "NODO TURMERO", "La Casona II": "NODO MACARO", "Durpa": "NODO PAYA",
    "Paya Abajo": "NODO PAYA", "Saman Tarazonero I": "NODO MACARO", "Prados III": "NODO PAYA",
    "Bicentenario": "NODO PAYA", "Prados II": "NODO PAYA", "La Casona I": "NODO MACARO",
    "Palmeras II": "NODO MACARO", "Guanarito": "NODO TURMERO", "La Macarena": "NODO MACARO",
    "Brisas de Paya": "NODO PAYA", "Isaac Oliveira": "NODO MACARO", "La Magdalena": "NODO MACARO",
    "El Paraiso": "NODO MACARO", "Antigua Hacienda De Paya": "NODO PAYA", "San Sebastian": "NODO MACARO",
    "Ppal Paya": "NODO PAYA", "Lascenio Guerrero": "NODO MACARO", "Los Hornos": "NODO PAYA",
    "Callejon Lim": "NODO PAYA", "Tibisay Guevara": "NODO TURMERO", "Plaza Jardin": "NODO MACARO",
    "Antigua Hacienda De Paya II": "NODO PAYA", "Villas Del Sur": "NODO TURMERO", "San Pablo": "NODO TURMERO",
    "Vallecito": "NODO PAYA", "Jabillar": "NODO MACARO", "Prados I": "NODO PAYA",
    "La Concepcion": "NODO MACARO", "Las Rurales": "NODO PAYA", "Valle Paraiso": "NODO TURMERO",
    "Simon Bolivar": "NODO MACARO", "Canaima": "NODO PAYA", "Vista Hermosa": "NODO PAYA",
    "Valle Verde": "NODO PAYA", "Palma Real": "NODO PAYA", "Palmeras I": "NODO MACARO",
    "Prados de Cafetal": "NODO TURMERO", "Santa Eduviges": "NODO MACARO", "El Naranjal": "NODO PAYA",
    "Villa De San Jose": "NODO MACARO", "La Floresta": "NODO TURMERO", "Terrazas de Paya": "NODO PAYA",
    "Salto Angel": "NODO MACARO", "Villeguita": "NODO TURMERO", "La Esperanza": "NODO MACARO",
    "La Arboleda": "NODO PAYA", "La Concepcion III": "NODO MACARO", "La Julia": "NODO MACARO",
    "Terrazas de Turmero": "NODO TURMERO", "Haras de San Pablo": "NODO TURMERO", "Taguapire": "NODO MACARO",
    "La Casona II Edificios": "NODO MACARO", "Antonio Jose de Sucre": "NODO MACARO", "Valle del Rosario": "NODO MACARO",
    "Arturo Luis Berti": "NODO MACARO", "Callejon Cañaveral": "NODO PAYA", "Laguna Plaza": "NODO TURMERO",
    "La Casona I Edificios": "NODO MACARO", "Villa Caribe": "NODO TURMERO", "Narayola II": "NODO MACARO",
    "Luz y Vida": "NODO PAYA", "Terrazas de Juan Pablo": "NODO MACARO", "Residencias Candys": "NODO TURMERO",
    "El Nispero": "NODO TURMERO", "Ciudad Bendita": "NODO TURMERO", "Residencias Mariño": "NODO TURMERO",
    "San Carlos": "NODO TURMERO", "Los Mangos": "NODO PAYA", "Callejon Los Jabillos": "NODO PAYA",
    "Guerito": "NODO MACARO", "Laguna II": "NODO TURMERO", "Marina Caribe": "NODO TURMERO",
    "Dios Es Mi Refugio": "NODO PAYA", "Huerta Los Pajaros": "NODO PAYA", "La Montañita": "NODO TURMERO",
    "Betania": "NODO PAYA", "1ro de Mayo Norte": "NODO PAYA", "Payita": "NODO PAYA",
    "Las Palmas": "NODO PAYA", "1ro de Mayo Sur": "NODO PAYA", "El Cambur": "NODO PAYA",
    "La Orquidea": "NODO PAYA", "Sector los Mangos": "NODO PAYA", "La Aduana": "NODO TURMERO",
    "Valle Fresco": "NODO TURMERO", "El Bosque": "NODO PAYA", "Leocolbo": "NODO MACARO",
    "Callejon Rosales": "NODO PAYA", "Prados": "NODO PAYA", "Calle Peñalver": "NODO TURMERO",
    "Los Caobos": "NODO MACARO", "Callejon 17": "NODO PAYA", "Los Nisperos": "NODO TURMERO",
    "La Montaña": "NODO TURMERO", "Santa Barbara": "NODO MACARO", "Valle lindo": "NODO TURMERO",
    "Polvorin": "NODO PAYA", "Guayabita": "NODO PAYA", "La Marcelota": "NODO PAYA",
    "Manirito": "NODO PAYA", "Paraguatan": "NODO PAYA", "La Guzman": "NODO PAYA",
    "18 de Septiembre": "NODO MACARO", "Edif. El Torreon": "NODO TURMERO", "Edif. El Portal": "NODO TURMERO",
    "Urb. Vista Hermosa La Julia": "NODO MACARO", "Guerrero de Chavez": "NODO PAYA", "19 de Abril": "NODO MACARO",
    // Sectores adicionales (Caballerizas usa sector_name 'Palma Real' en BD, Prados de Canaima usa 'Canaima')
    "Prados de Canaima": "NODO PAYA"
};

// Alias de urbanismos: Nombres alternativos que el usuario puede escribir -> nombre oficial en sectorAgenciaMap
// IMPORTANTE: 'Caballerizas' es un barrio dentro de 'Palma Real' en la data maestra (sector_name = 'Palma Real')
const urbanismoAliases = {
    "prados 1": "Prados I",
    "prados i": "Prados I",
    "prados 2": "Prados II",
    "prados ii": "Prados II",
    "prados 3": "Prados III",
    "prados iii": "Prados III",
    "comunidad durpa": "Durpa",
    "durpa": "Durpa",
    "canaima": "Canaima",
    "prados de canaima": "Prados de Canaima",
    "la orquidea": "La Orquidea",
    "orquidea": "La Orquidea",
    "brisas de paya": "Brisas de Paya",
    "bicentenario": "Bicentenario",
    "palma real": "Palma Real",
    "luz y vida": "Luz y Vida",
    "prados de cafetal": "Prados de Cafetal"
};

// Sub-Sectores: Barrios que viven DENTRO de un sector en la BD.
// Se filtran por sector_name + palabra clave en la dirección (address_tax).
// Formato: { sectorPadre: "nombre en BD", keyword: "palabra en dirección" }
const subSectorMap = {
    "caballerizas": { sectorPadre: "Palma Real", keyword: "caballeriza", label: "Caballerizas (en Palma Real)" },
    "barrio caballerizas": { sectorPadre: "Palma Real", keyword: "caballeriza", label: "Caballerizas (en Palma Real)" }
};

const pageKnowledge = {
    "/TopUrbanismo": {
        name: "Líderes de Sectores (Top Urbanismos)",
        description: "Aquí medimos el rendimiento de cada zona urbana para saber nuestras fortalezas.",
        data: "Muestro el total de clientes, ingresos por sector y tarjetas detalladas por zona (Paya, Turmero, etc.).",
        guide: "💡 **Tip rápido**: Usa los filtros de arriba y genera el **Excel** para ver datos detallados de los clientes."
    },
    "*": {
        name: "Indicadores (Reportes PowerBI)",
        description: "Sección de análisis avanzado con informes externos detallados.",
        data: "Aquí encontrarás múltiples tableros de **PowerBI**: Control Diario de Contratos, Cancelaciones, Ingresos Diarios, Activos por Día y Ventas.",
        guide: "💡 **Tip rápido**: Los datos aquí se alimentan de fuentes externas y son ideales para análisis de tendencias a largo plazo."
    },
    "/Indicadores": {
        name: "Resumen Estratégico (Dashboard)",
        description: "Es el panel principal de inteligencia de negocio donde mostramos la salud operativa y económica de la empresa.",
        data: "Muestro métricas clave: **Efectividad de Cartera** (¿% de clientes pagando?), **Oportunidad en USD** (ingreso potencial), **Sector Líder** y un **Resumen de Clientes** con conteos reales de Activos, Suspendidos y Cancelados.",
        guide: "💡 **Tip rápido**: Aquí puedes ver si el negocio está creciendo. Si la Efectividad de Cartera es baja, significa que hay muchos clientes suspendidos o cancelados."
    },
    "/Ventas": {
        name: "Monitor de Operaciones",
        description: "Es el centro de monitoreo en tiempo real de la actividad operativa del sistema.",
        data: "Muestro el ranking de los 5 Planes más vendidos, detallando su costo unitario, cantidad de clientes e ingresos generados por cada plan. También incluyo un resumen financiero segmentado por categorías: Total Residenciales y Total PYMEs, junto al Ingreso Total Global.",
        guide: "💡 **Tip rápido**: Aquí puedes ver qué planes son más rentables y cuánto aporta cada segmento (Pyme/Residencial) al negocio."
    },

    "/Admin": {
        name: "Adm. Ingresos (Centro de Comando Gerencial)",
        description: "El panel de control administrativo privado para la toma de decisiones gerenciales.",
        data: "Muestro tres KPIs críticos: **Ingresos Totales (Mes)**, **Clientes Activos** (comerciales) y **Clientes Suspendidos**. También incluyo un gráfico histórico de ingresos y un estado de carga sincronizado para la data de clientes y Sheets.",
        guide: "💡 **Atención**: Esta sección es el centro de mando. Si el gráfico no carga de inmediato, es porque estoy sincronizando los datos históricos en tiempo real para darte la cifra más exacta."
    },
    "/VentasGlobales": {
        name: "Ventas Globales (Histórico 2021-2026)",
        description: "Análisis estratégico de la evolución de ventas y proyecciones anuales.",
        data: "Muestro la evolución mensual desde 2021, comparativa de crecimiento vs Enero, proyección estimada para el cierre de 2026 y una matriz de calor (heatmap) para identificar picos de éxito.",
        guide: "💡 **Tip rápido**: Selecciona un año y un mes en la 'Consulta Detallada' para ver el impacto específico y la variación porcentual."
    }
};

// --- HELPERS NLU LOCAL (limpieza de saludos, tipos de cliente y bancos) ---
const stripLeadingGreeting = (q) => {
    if (!q) return { text: '', wasGreeting: false, wasThanks: false };
    const clean = q
        .replace(/^(ok\s+)?(muchas\s+|vale\s+|perfecto\s+|listo\s+)?gracias[\s,!.:;-]*(y\s+)?/i, '')
        .replace(/^(hola|buenos dias|buenas tardes|buenas noches|saludos|que tal|hey|epa|buenas)[\s,!.:;-]*(como estas|todo bien|equipo|chronos)?[\s,!.:;-]*(y\s+)?/i, '')
        .trim();
    const wasThanks = /^(ok\s+)?(muchas\s+|vale\s+|perfecto\s+|listo\s+)?gracias\b/i.test(q);
    const wasGreeting = /^(hola|buenos dias|buenas tardes|buenas noches|saludos|que tal|hey|epa|buenas)\b/i.test(q);
    return { text: clean, wasGreeting, wasThanks };
};

const extractClientTypesFromQuery = (q) => {
    const types = [];
    if (/\bpymes?\b/i.test(q)) types.push('PYME');
    if (/\bresidencial(es)?\b/i.test(q)) types.push('RESIDENCIAL');
    if (/\bempleados?\b/i.test(q)) types.push('EMPLEADO');
    if (/\bintercambios?\b/i.test(q)) types.push('INTERCAMBIO');
    if (/\bgratis\b/i.test(q)) types.push('GRATIS');
    return types;
};

const detectBankFromQuery = (q) => {
    let bank = null;
    if (q.includes("bancaribe") || q.includes("caribe")) bank = "BANCARIBE";
    else if (/\bbnc\b/i.test(q) || q.includes("nacional de credito")) bank = "BNC";
    else if (/\bbdv\b/i.test(q) || q.includes("venezuela")) bank = "BDV";
    else if (q.includes("provincial") || q.includes("bbva")) bank = "PROVINCIAL";
    else if (q.includes("banesco")) bank = "BANESCO";
    else if (q.includes("banplus")) bank = "BANPLUS";
    else if (q.includes("mercantil")) bank = "MERCANTIL";
    else if (q.includes("zelle")) bank = "ZELLE";
    else if (/\bbfc\b/i.test(q) || q.includes("fondo comun")) bank = "BFC";
    else if (/\bbbp\b/i.test(q) || q.includes("bicentenario")) bank = "BBP";
    else if (q.includes("exterior")) bank = "EXTERIOR";
    else if (q.includes("caroni")) bank = "CARONI";
    else if (q.includes("plaza")) bank = "PLAZA";
    else if (q.includes("sofitasa")) bank = "SOFITASA";
    else if (q.includes("100%")) bank = "100% BANCO";

    let ultimos4 = null;
    const digitsMatch = q.match(/\b(3732|2731|9469|4588|6895|6820|9957|9572|5080|6937|6929|5695|5703|6339|6271|6229)\b/);
    if (digitsMatch) {
        ultimos4 = digitsMatch[1];
    } else if (bank === "BNC") {
        if (q.includes("recaudadora") && !q.includes("taquilla")) ultimos4 = "3732";
        else if (q.includes("taquilla") || q.includes("pos")) ultimos4 = "2731";
    } else if (bank === "PROVINCIAL" && q.includes("recaudadora")) {
        ultimos4 = "4588";
    } else if (bank === "BANPLUS" && q.includes("recaudadora")) {
        ultimos4 = "6895";
    } else if (bank === "BANCARIBE" && (q.includes("instalacion") || q.includes("recaudadora"))) {
        ultimos4 = "9957";
    }
    return { bank, ultimos4 };
};

// --- MOTOR NLU LOCAL DETERMINÍSTICO (Resiliencia Total Ante Fallos de Red o Clave) ---
export const parseQueryLocally = (rawQuery, history = [], currentPage = "", userName = "") => {
    const rawQ = normalizeText(rawQuery);
    const { text: strippedQ, wasGreeting, wasThanks } = stripLeadingGreeting(rawQ);

    // 0. Saludos y Agradecimientos SOLO si no hay una consulta útil detrás
    if (!strippedQ) {
        if (wasThanks) {
            return { intent: 'AGRADECIMIENTO', parameters: {}, message: "¡A tu orden siempre!" };
        }
        if (wasGreeting) {
            return { intent: 'SALUDO', parameters: {}, message: "¡Hola! ¿En qué puedo asistirte hoy?" };
        }
    }
    const q = strippedQ || rawQ;

    // 1. Detección de Reactivados (Transición 34 -> 16 desde 2026)
    if (q.includes("reactivad") || q.includes("reactivaron") || q.includes("reactivacion") || q.includes("recuperados") || (currentPage.includes("Reactivados") && (q.includes("mes") || q.includes("sector") || q.includes("cuanto") || q.includes("cuantos")))) {
        const monthMap = { enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5, julio: 6, agosto: 7, septiembre: 8, octubre: 9, noviembre: 10, diciembre: 11 };
        let detectedMonth = null;
        for (const [mName, mIdx] of Object.entries(monthMap)) {
            if (q.includes(mName)) { detectedMonth = mIdx; break; }
        }
        if (q.includes("este mes")) {
            detectedMonth = new Date().getMonth();
        }
        return {
            intent: 'REACTIVADOS',
            parameters: { month: detectedMonth },
            message: `Consultando contratos reactivados...`
        };
    }

    // 2. Detección de Comparativa de Ventas o Histórico de Ventas
    if (q.includes("venta") || q.includes("vendido") || q.includes("vendimos") || (currentPage.includes("VentasGlobales") && (q.includes("202") || q.includes("ano") || q.includes("mes") || q.includes("proyeccion") || q.includes("como estuvo") || q.includes("y 202")))) {
        const years = q.match(/\b(202[1-6])\b/g) || [];
        let year = "2026";
        let compareYear = null;

        if (years.length >= 2) {
            year = years[1];
            compareYear = years[0];
        } else if (years.length === 1) {
            year = years[0];
            if (q.includes("compara") || q.includes("vs") || q.includes("diferencia") || q.includes("respecto a")) {
                compareYear = year === "2026" ? "2025" : "2026";
            }
        } else if (q.includes("ano pasado") || q.includes("anterior")) {
            year = "2026";
            compareYear = "2025";
        }

        const isComparison = q.includes("compara") || q.includes("vs") || q.includes("diferencia") || compareYear !== null;

        const monthMap = { enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5, julio: 6, agosto: 7, septiembre: 8, octubre: 9, noviembre: 10, diciembre: 11 };
        let detectedMonth = null;
        for (const [mName, mIdx] of Object.entries(monthMap)) {
            if (q.includes(mName)) { detectedMonth = mIdx; break; }
        }

        return {
            intent: isComparison ? 'COMPARAR_VENTAS' : 'ANALISIS_VENTAS',
            parameters: { year, compareYear, month: detectedMonth },
            message: isComparison ? `Comparando ventas entre ${compareYear} y ${year}...` : `Consultando análisis de ventas para ${year}...`
        };
    }

    // 3. Detección de Ingresos Recuperables / Oportunidad
    if (q.includes("recuperar") || q.includes("recuperable") || q.includes("oportunidad") || (q.includes("pendiente") && q.includes("dinero")) || (currentPage.includes("Indicadores") && q.includes("oportunidad"))) {
        return {
            intent: 'INGRESOS_RECUPERABLES',
            parameters: {},
            message: "Calculando la oportunidad de ingresos recuperables..."
        };
    }

    // 4. Detección de Fuga de Capital / Cancelaciones
    if (q.includes("fuga") || (q.includes("perdida") && q.includes("cancel")) || (q.includes("dinero") && q.includes("cancelad")) || (currentPage.includes("Indicadores") && q.includes("fuga"))) {
        return {
            intent: 'FUGA_CAPITAL',
            parameters: {},
            message: "Calculando la fuga de capital por clientes cancelados..."
        };
    }

    // 5A. Detección de Salud General de Red e Incidencias (Monitoreo Zabbix / OLTs / PON / Carrier)
    if (
        (q.includes("red") && (q.includes("salud") || q.includes("estado") || q.includes("como esta") || q.includes("incidencia") || q.includes("falla") || q.includes("caid"))) ||
        q.includes("incidencias activas") ||
        q.includes("fallas de red") ||
        q.includes("fallas masivas") ||
        q.includes("estado de las olt") ||
        q.includes("estado olt") ||
        q.includes("salud de red") ||
        q.includes("onus en linea") ||
        q.includes("onus caidas") ||
        q.includes("clientes afectados") ||
        q.includes("monitoreo de red")
    ) {
        return {
            intent: 'SALUD_RED',
            parameters: {},
            message: "Consultando salud general de red, OLTs e incidencias activas..."
        };
    }

    // 5B. Detección de Salud de Cartera
    if (q.includes("salud") || (q.includes("porcentaje") && q.includes("activo")) || q.includes("porcentaje pagando") || (currentPage.includes("Indicadores") && q.includes("salud"))) {
        return {
            intent: 'SALUD_CARTERA',
            parameters: {},
            message: "Calculando la salud de la cartera de clientes..."
        };
    }

    // 6. Detección de ARPU / Ticket Promedio
    if (q.includes("arpu") || q.includes("ticket promedio") || q.includes("ingreso promedio") || (q.includes("promedio") && q.includes("cliente"))) {
        return {
            intent: 'ARPU_METRICA',
            parameters: {},
            message: "Calculando el Ticket Promedio (ARPU) de Sisprot BI..."
        };
    }

    // 7. Detección de Tasa de Baja / Churn
    if (q.includes("tasa de baja") || q.includes("churn") || q.includes("tasa de cancelacion") || q.includes("tasa de abandono")) {
        return {
            intent: 'CHURN_METRICA',
            parameters: {},
            message: "Calculando la Tasa de Baja (Churn Rate)..."
        };
    }

    // 8. Detección de Recaudación Histórica Total
    if (q.includes("recaudado en total") || q.includes("total recaudado") || q.includes("recaudacion historica") || q.includes("ingresos acumulados")) {
        return {
            intent: 'RECAUDACION_HISTORICA',
            parameters: {},
            message: "Consultando el total histórico recaudado..."
        };
    }

    // 9. Detección de Resumen de KPIs
    if (q.includes("resume los principales kpis") || q.includes("resumen kpi") || q.includes("resumen general") || q.includes("kpis principales") || q.includes("resumen administrativo") || (currentPage.includes("Admin") && q.includes("resume"))) {
        return {
            intent: 'RESUMEN_KPIS',
            parameters: {},
            message: "Generando resumen ejecutivo de KPIs..."
        };
    }

    // 10. Detección de Diferencias conceptuales
    if (q.includes("diferencia") && (q.includes("suspendido") || q.includes("cancelado"))) {
        return {
            intent: 'EXPLICACION_REGLA',
            parameters: { tema: "suspendido_vs_cancelado" },
            message: "Explicando la diferencia entre clientes suspendidos y cancelados..."
        };
    }

    // 10.1 Detección de Consulta Técnica por Dígitos de Cuenta Bancaria (ej: "cuenta 3732", "cuenta 9469", "cuenta 4588")
    const cuentaDigitsMatch = q.match(/(?:cuenta|cta|banco)?\s*(?:n[º°o]?\s*)?\b(3732|2731|9469|4588|6895|6820|9957|9572|5080|6937|6929|5695|5703|6339|6271|6229)\b/);
    if (cuentaDigitsMatch && !q.includes("contrato") && !q.includes("cliente")) {
        const digits = cuentaDigitsMatch[1];
        return {
            intent: 'DETALLE_CUENTA_BANCO',
            parameters: { ultimos4: digits },
            message: `Consultando información técnica de la cuenta bancaria terminada en ${digits}...`
        };
    }

    // 10.2 Detección de Procedimiento Contable y Depósitos no Identificados (SGF V6 · ERP A2)
    if (
        q.includes("procedimiento contable") ||
        q.includes("deposito no identificado") ||
        q.includes("depositos no identificados") ||
        q.includes("pago no identificado") ||
        q.includes("pagos no identificados") ||
        q.includes("por identificar") ||
        q.includes("2.1.04.01.004") ||
        q.includes("momentos contables") ||
        q.includes("momento contable") ||
        (q.includes("integracion") && q.includes("a2")) ||
        (q.includes("asiento") && (q.includes("banco") || q.includes("pago"))) ||
        q.includes("reclasificacion de pagos") ||
        q.includes("como se registran los pagos")
    ) {
        return {
            intent: 'PROCEDIMIENTO_CONTABLE_BANCOS',
            parameters: {},
            message: "Consultando el procedimiento contable oficial de pagos bancarios (SGF V6 / A2)..."
        };
    }

    // 10.3 Detección de Cuentas Pagadoras (Nómina RRHH 9469, Tributos BDV 9572)
    if (
        q.includes("cuenta pagadora") ||
        q.includes("cuentas pagadoras") ||
        q.includes("cuenta de nomina") ||
        q.includes("cuenta nomina") ||
        q.includes("cuenta para nomina") ||
        q.includes("cuenta de rrhh") ||
        q.includes("cuenta rrhh") ||
        q.includes("cuenta de impuestos") ||
        q.includes("cuenta para impuestos") ||
        q.includes("cuenta seniat") ||
        q.includes("cuenta tributos")
    ) {
        return {
            intent: 'CUENTAS_PAGADORAS',
            parameters: {},
            message: "Consultando cuentas pagadoras autorizadas (Nómina y Tributos)..."
        };
    }

    // 10.2A Detección de Adopción de Pago Automático (Susana / Taurus payment_methods)
    if (
        q.includes("pago automatico") ||
        q.includes("pagos automaticos") ||
        q.includes("debito afiliado") ||
        q.includes("metodos afiliados") ||
        q.includes("metodo afiliado") ||
        q.includes("clientes afiliados") ||
        q.includes("afiliacion de pago") ||
        q.includes("adopcion de pago") ||
        q.includes("domiciliacion")
    ) {
        return {
            intent: 'ADOPCION_PAGO_AUTOMATICO',
            parameters: {},
            message: "Consultando adopción de pago automático y afiliaciones..."
        };
    }

    // 10.2B Detección de Conciliación y Fricción de Pagos (payment_company + validation/logs)
    if (
        q.includes("conciliacion") ||
        q.includes("sin match") ||
        q.includes("unmatched") ||
        q.includes("pagos desconocidos") ||
        q.includes("pago desconocido") ||
        q.includes("pagos conocidos") ||
        q.includes("friccion") ||
        q.includes("pagos fallidos") ||
        q.includes("debito fallido") ||
        q.includes("reportes cancelados") ||
        q.includes("reportes de pago") ||
        q.includes("logs de pago") ||
        q.includes("pagos no encontrados")
    ) {
        const dateRange = parseSpanishDateRange(q);
        const { bank: detectedBank } = detectBankFromQuery(q);
        if (!dateRange.isExplicit) {
            const nowLocal = new Date();
            const firstDay = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), 1);
            dateRange.startDate = firstDay.toLocaleDateString('en-CA');
            dateRange.endDate = nowLocal.toLocaleDateString('en-CA');
        }
        return {
            intent: 'CONCILIACION_FRICCION_PAGOS',
            parameters: {
                banco: detectedBank,
                startDate: dateRange.startDate,
                endDate: dateRange.endDate
            },
            message: "Consultando conciliación bancaria (conocidos/sin match) y fricción de reportes..."
        };
    }

    // 10.4 Detección de Cuentas Recaudadoras (SOLO si NO pidió un banco específico como BNC/Provincial/etc.)
    const bankHitPrecheck = detectBankFromQuery(q);
    if (
        !bankHitPrecheck.bank && (
            q.includes("recaudadora") ||
            q.includes("recaudadoras") ||
            q.includes("cuentas recaudadoras") ||
            q.includes("cuenta recaudadora") ||
            q.includes("cuentas de recaudacion") ||
            q.includes("cuenta de recaudacion") ||
            q.includes("saldos o movimientos de las cuentas recaudadoras") ||
            q.includes("saldos o movimientos de cuentas recaudadoras") ||
            q.includes("movimientos de las cuentas recaudadoras") ||
            q.includes("movimientos de las recaudadoras") ||
            q.includes("movimientos cuentas recaudadoras") ||
            q.includes("saldo de las cuentas recaudadoras") ||
            q.includes("saldo de las recaudadoras") ||
            q.includes("saldos de cuentas recaudadoras") ||
            q.includes("saldos cuentas recaudadoras") ||
            q.includes("cuentas para cobrar") ||
            q.includes("cuentas autorizadas para cobrar") ||
            q.includes("donde cobran los clientes")
        )
    ) {
        const dateRange = parseSpanishDateRange(q);
        return {
            intent: 'CUENTAS_RECAUDADORAS',
            parameters: { 
                startDate: dateRange.startDate, 
                endDate: dateRange.endDate, 
                isExplicit: dateRange.isExplicit 
            },
            message: "Consultando cuentas recaudadoras oficiales y movimientos registrados..."
        };
    }

    // 10.5 Detección de Plan de Bancos / Matriz de Segregación (incluye consultas por divisas, desincorporación o cuentas por banco)
    const isAskingAccountCatalog =
        (q.includes("que cuentas") || q.includes("cuales cuentas") || q.includes("cuantas cuentas") || q.includes("para que sirve la cuenta") || q.includes("uso de las cuentas")) &&
        !q.includes("cuanto") && !q.includes("ingreso") && !q.includes("cobro") && !q.includes("movimiento") && !q.includes("recaud");

    if (
        q.includes("plan de banco") ||
        q.includes("plan de bancos") ||
        q.includes("segregacion de cuenta") ||
        q.includes("segregacion de cuentas") ||
        q.includes("segregacion bancaria") ||
        q.includes("cuentas de la empresa") ||
        q.includes("cuentas bancarias de la empresa") ||
        q.includes("todas las cuentas bancarias") ||
        q.includes("catalogo de bancos") ||
        q.includes("cuantas cuentas bancarias") ||
        q.includes("matriz de bancos") ||
        q.includes("cuentas en dolares") ||
        q.includes("cuentas en divisas") ||
        q.includes("cuentas usd") ||
        q.includes("desincorporar") ||
        isAskingAccountCatalog
    ) {
        const { bank: planBank } = detectBankFromQuery(q);
        return {
            intent: 'PLAN_DE_BANCOS',
            parameters: { banco: planBank || null },
            message: "Consultando el Plan de Bancos y la matriz de segregación SGF..."
        };
    }

    // 10.6 Detección de Movimientos Bancarios Generales e Ingresos/Egresos (Extractos Oficiales de Tesorería)
    if (
        q.includes("movimientos bancarios") ||
        q.includes("movimiento bancario") ||
        q.includes("movimientos de bancos") ||
        q.includes("movimientos bancario") ||
        q.includes("ingresos y egresos") ||
        q.includes("egresos bancarios") ||
        q.includes("flujo de caja") ||
        q.includes("flujo de bancos") ||
        q.includes("movimientos de todas las cuentas") ||
        q.includes("extractos bancarios") ||
        q.includes("extracto bancario") ||
        q.includes("movimientos del banco")
    ) {
        const dateRange = parseSpanishDateRange(q);
        return {
            intent: 'MOVIMIENTOS_BANCARIOS',
            parameters: { 
                startDate: dateRange.startDate, 
                endDate: dateRange.endDate, 
                isExplicit: dateRange.isExplicit 
            },
            message: "Consultando movimientos bancarios oficiales (ingresos, egresos y depósitos pendientes)..."
        };
    }

    // 11. Detección de Bancos y Cobros (Bancaribe, BNC, BDV, Banesco, Mercantil, etc.)
    const bancosKeywords = [
        "bancaribe", "caribe", "bnc", "bdv", "venezuela", "provincial", "bbva",
        "banplus", "banesco", "mercantil", "zelle", "sofitasa", "bfc", "fondo comun",
        "bicentenario", "bbp", "exterior", "caroni", "plaza", "100% banco",
        "banco", "bancos", "cobros", "cobro", "pagos", "pago", "recaudacion", "recaudo", "recaudadora",
        "pago movil", "transferencia", "banca", "ingresos bancos", "desglose bancos",
        "cuanto habia en", "cuanto hay en", "cuanto ingreso", "cuanto entro", "ingreso al", "ingreso en"
    ];
    if (bancosKeywords.some(b => q.includes(b)) && !q.includes("arpu") && !q.includes("churn")) {
        const { bank: detectedBank, ultimos4: detectedAccountLast4 } = detectBankFromQuery(q);
        const dateRange = parseSpanishDateRange(q);

        return {
            intent: 'INGRESOS_BANCOS',
            parameters: {
                banco: detectedBank,
                bank: detectedBank,
                ultimos4: detectedAccountLast4,
                startDate: dateRange.startDate,
                endDate: dateRange.endDate,
                isExplicit: dateRange.isExplicit
            },
            message: detectedBank ? `Consultando cobranza en ${detectedBank}...` : "Consultando cobranza bancaria registrada..."
        };
    }

    // 12. Detección de Sector Específico / Ranking Sectores
    if (q.includes("sector con mas") || q.includes("top sector") || q.includes("mejores sectores") || q.includes("urbanismo con mas")) {
        return {
            intent: 'RANKING_SECTORES',
            parameters: {},
            message: "Consultando ranking de sectores..."
        };
    }

    // 13. Detección de Planes
    if (q.includes("que plan") || q.includes("plan genera mas") || q.includes("plan mas vendido") || q.includes("top planes")) {
        return {
            intent: 'PLANES',
            parameters: {},
            message: "Consultando métricas de planes..."
        };
    }

    // 14. Estatus específicos de clientes + Tipo (PYME, RESIDENCIAL, EMPLEADO, etc.)
    const detectedTypes = extractClientTypesFromQuery(q);
    const tipoParam = detectedTypes.length === 1 ? detectedTypes[0] : (detectedTypes.length > 1 ? detectedTypes : undefined);

    let detectedStatus = null;
    if (/\bactivos?\b/i.test(q)) detectedStatus = 'Activo';
    else if (/\bsuspendidos?\b|\bcortados?\b/i.test(q)) detectedStatus = 'Suspendido';
    else if (/\bcancelados?\b|\bcancelaron\b/i.test(q)) detectedStatus = 'Cancelado';
    else if (/\bpausados?\b/i.test(q)) detectedStatus = 'Pausado';
    else if (q.includes("por instalar")) detectedStatus = 'Por Instalar';

    if (detectedStatus) {
        return {
            intent: 'TOTAL_CLIENTES',
            parameters: { status: detectedStatus, ...(tipoParam ? { tipo: tipoParam } : {}) },
            message: `Consultando clientes ${detectedStatus.toLowerCase()}s${tipoParam ? ` (${Array.isArray(tipoParam) ? tipoParam.join(', ') : tipoParam})` : ''}...`
        };
    }

    // 15. Consultas directas por tipo de cliente sin estado explícito (ej: "Pymes", "Clientes pymes", "Residenciales")
    if (tipoParam) {
        return {
            intent: 'TOTAL_CLIENTES',
            parameters: { tipo: tipoParam, showTypeSummary: true },
            message: `Consultando clientes ${Array.isArray(tipoParam) ? tipoParam.join(' y ') : tipoParam}...`
        };
    }

    return {
        intent: 'UNKNOWN',
        parameters: {},
        message: null
    };
};

// Función para llamar a Gemini / OpenAI con Fallback Automático Resiliente
const callOpenAI = async (query, history, currentPage = "", userName = "") => {
    const apiKey = process.env.REACT_APP_GEMINI_API_KEY || process.env.REACT_APP_OPENAI_API_KEY;
    const context = pageKnowledge[currentPage] || null;

    if (!apiKey) {
        console.warn("No hay API Key configurada. Usando motor NLU local.");
        return parseQueryLocally(query, history, currentPage, userName);
    }

    try {
        const allSectionsContext = Object.entries(pageKnowledge).map(([path, info]) => {
            return `- **${info.name}** (Ruta: ${path}): ${info.description} Muestra: ${info.data}`;
        }).join('\n');

        let dynamicContextPrompt = `\nCONOCIMIENTO DE LAS SECCIONES DE LA APP:
Aquí tienes lo que hace cada parte del sistema:
${allSectionsContext}

Actualmente el usuario se encuentra en: "${context ? context.name : 'Desconocida'}".`;

        const todayDate = new Date().toLocaleDateString('en-CA');
        const systemPrompt = `NO DEBES INVENTAR DATOS NUMÉRICOS. Tu tarea es identificar la intención y parámetros técnicos para que el sistema busque la data real en Sisprot BI.

DEBES DEVOLVER UN JSON ESTRICTO:
{"intent": "NOMBRE_DEL_INTENT", "parameters": { "param_name": "param_value" }, "message": "Tu respuesta amable aquí"}

FECHA ACTUAL: ${todayDate}
${dynamicContextPrompt}

INTENCIONES DISPONIBLES:
- TOTAL_CLIENTES: Conteo de clientes por estado (status: Activo, Suspendido, Pausado, Cancelado) y/o tipo de cliente (tipo: PYME, RESIDENCIAL, EMPLEADO, INSTITUCIONAL). Regla clave: si el usuario pregunta "Pymes", "Clientes pymes" o "activos pymes", SIEMPRE usa TOTAL_CLIENTES con tipo: "PYME" (y status: "Activo" solo si menciona activos).
- REACTIVADOS: Clientes reactivados de 34 (Cancelado) a 16 (Activo) desde 2026 (parameters: month, sector).
- ANALISIS_VENTAS: Ventas anuales, unidades e ingresos (parameters: year, month).
- COMPARAR_VENTAS: Comparación de ventas entre dos años (parameters: year, compareYear).
- INGRESOS_RECUPERABLES: Dinero pendiente de recuperar por clientes suspendidos (oportunidad USD).
- FUGA_CAPITAL: Dinero mensual perdido por clientes cancelados (bajas definitivas).
- SALUD_CARTERA: Porcentaje de clientes activos al día con su servicio (morosidad/cartera).
- SALUD_RED: Estado en tiempo real de la red de fibra (OLTs, ONUs en línea vs caídas, carrier, incidencias abiertas masivas y frescura del monitoreo Zabbix). No confundir con SALUD_CARTERA.
- ADOPCION_PAGO_AUTOMATICO: Métricas de adopción de pago automático / débito afiliado por contrato (afiliados activos, % Residencial vs PYME, impacto en morosidad y bancos afiliados).
- CONCILIACION_FRICCION_PAGOS: Conciliación bancaria y fricción de reportes en portal (pagos conocidos vs desconocidos, matched vs unmatched/sin match, reportes cancelados y logs de validación). (parameters: banco, startDate, endDate).
- ARPU_METRICA: Ticket promedio o ingreso mensual por cliente activo.
- CHURN_METRICA: Tasa de baja / deserción de clientes.
- RECAUDACION_HISTORICA: Total acumulado histórico en estadísticas de Sisprot.
- RESUMEN_KPIS: Resumen ejecutivo del panel administrativo.
- EXPLICACION_REGLA: Diferencias conceptuales (ej: suspendido vs cancelado).
- CUENTAS_RECAUDADORAS: Consulta GENERAL del directorio de las 5 cuentas recaudadoras de Sisprot (usar SOLO si no pregunta por un banco específico como BNC, Provincial, Bancaribe, Banplus, BDV).
- MOVIMIENTOS_BANCARIOS: Consulta oficial de movimientos bancarios detallados (ingresos, egresos, comisiones, impuestos, flujo neto y depósitos no identificados por cuenta bancaria) (parameters: startDate, endDate).
- PLAN_DE_BANCOS: Matriz maestra del Plan de Bancos SGF V6 (24 cuentas: 4 recaudadoras, 2 híbridas, 2 pagadoras nómina/tributos, 8 cuentas custodia divisas USD, cuentas en desincorporación).
- CUENTAS_PAGADORAS: Cuentas dedicadas estrictamente a egresos, nómina (BNC 9469) y tributos fiscales (BDV 9572). Prohibido recibir fondos de clientes.
- PROCEDIMIENTO_CONTABLE_BANCOS: Procedimiento oficial SGF de depósitos bancarios no identificados, los 3 momentos contables (cuenta de pasivo transitorio 2.1.04.01.004), anticipos y facturación fiscal en ERP A2.
- DETALLE_CUENTA_BANCO: Consulta técnica de una cuenta bancaria específica por sus últimos 4 dígitos (ej: 3732, 9469, 4588, 2731, 9957, etc.) (parameters: ultimos4).
- INGRESOS_BANCOS: Cobros o ingresos reales registrados en bancos (banco, ultimos4, metodo, startDate, endDate, periodo). Si pregunta por un banco específico (ej: "cuánto ingresó ayer al BNC", "ingreso al BNC cuenta recaudadora"), SIEMPRE usa INGRESOS_BANCOS con banco: "BNC" (y ultimos4: "3732" si dice cuenta recaudadora de BNC). Si un saludo precede a la pregunta (ej: "Saludos cuánto ingresó ayer al BNC"), IGNORA el saludo y responde la pregunta. Si no menciona un banco particular, banco debe ser null.
- INGRESOS: Dinero proyectado por planes de clientes activos.
- SECTOR_METRICAS: Métricas de un sector o urbanismo específico (parameters: urbanismo).
- RANKING_SECTORES: Sectores con más clientes o facturación.
- PLANES: Detalle y ranking por planes de internet.
- BUSCAR_CONTRATO / BUSCAR_CEDULA / BUSCAR_NOMBRE: Búsqueda de cliente específico.
- DATA_MAESTRA: Universo total de la base de datos.
- GENERAR_EXCEL: Descarga de archivo Excel.
- SALUDO / AGRADECIMIENTO / UNKNOWN (SOLO si el mensaje es únicamente un saludo o agradecimiento sin ninguna pregunta de datos).`;

        const recentHistory = history.slice(-5).map(msg => ({
            role: msg.sender === 'bot' ? 'model' : 'user',
            parts: [{ text: msg.text || "(Mostrando tarjeta de datos UI)" }]
        }));

        const contents = [
            ...recentHistory,
            { role: "user", parts: [{ text: query }] }
        ];

        const geminiModels = ['gemini-2.5-flash', 'gemini-2.0-flash'];
        let response = null;
        let lastStatus = null;

        for (const modelName of geminiModels) {
            const attempt = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: systemPrompt }] },
                    contents: contents,
                    generationConfig: {
                        temperature: 0.1,
                        responseMimeType: "application/json"
                    }
                })
            });
            if (attempt.ok) {
                response = attempt;
                break;
            }
            lastStatus = attempt.status;
        }

        if (!response) {
            console.warn(`Gemini API Error (HTTP ${lastStatus}). Activando NLU local determinístico.`);
            return parseQueryLocally(query, history, currentPage, userName);
        }

        const result = await response.json();
        if (result.error || !result.candidates || result.candidates.length === 0) {
            console.warn("Respuesta inválida de Gemini. Activando NLU local.");
            return parseQueryLocally(query, history, currentPage, userName);
        }

        const content = result.candidates[0].content.parts[0].text.trim();
        const parsed = JSON.parse(content);
        if (parsed.intent === 'UNKNOWN') {
            const localCheck = parseQueryLocally(query, history, currentPage, userName);
            if (localCheck.intent !== 'UNKNOWN') return localCheck;
        }
        return parsed;
    } catch (err) {
        console.warn("Excepción al consultar Gemini. Activando NLU local determinístico:", err.message);
        return parseQueryLocally(query, history, currentPage, userName);
    }
};

// Limpieza final de seguridad para evitar filtrar nombres de APIs, rutas o sistemas internos al usuario
const sanitizeChronosText = (text) => {
    if (!text) return '';
    return String(text)
        .replace(/\s*\(fuente:\s*[^)]*\)/gi, '')
        .replace(/\s*\(`?(?:payment_company|validation\/logs|clients\/payment_methods)`?\)/gi, '')
        .replace(/`?(?:clients\/payment_methods|payment_company|validation\/logs)`?/gi, 'sistema de pagos')
        .replace(/\bTaurus ERP\b|\bTaurus\b/gi, 'el sistema administrativo')
        .replace(/\bMotor Zabbix\b|\bZabbix\b/gi, 'el monitoreo de red')
        .replace(/\bAPI\b/g, 'conexión en línea');
};

// Narrador conversacional: convierte cifras verificadas en respuestas naturales estilo ChatGPT/Claude
const narrateWithAI = async (userQuery, userName, computedFacts, fallbackText, history = [], { preserveMarkdownTable = false } = {}) => {
    const cleanFallback = sanitizeChronosText(fallbackText);
    const apiKey = process.env.REACT_APP_GEMINI_API_KEY;
    if (!apiKey || apiKey === 'TU_API_KEY_AQUI') return cleanFallback;

    try {
        const recentHistory = (history || []).slice(-4).map(msg => ({
            role: msg.sender === 'bot' ? 'model' : 'user',
            parts: [{ text: (msg.text || '(Tarjeta de datos)').slice(0, 600) }]
        }));

        const systemPrompt = `Eres Chronos, el asistente inteligente de Inteligencia de Negocios de Sisprot Global Fiber.
Hablas con ${userName || 'el usuario'} como un colega analista cercano, claro y muy capaz (estilo ChatGPT o Claude).

REGLAS CRÍTICAS DE ESTILO Y PRECISIÓN:
1. RESPUESTA HUMANA Y DIRECTA: Responde exactamente a lo que te preguntaron con naturalidad, sin introducciones robóticas ni frases repetitivas ("Aquí tienes el indicador de..."). Varía tu redacción y ve directo al punto.
2. CERO INVENCIÓN: Usa ÚNICAMENTE los números y hechos de DATOS_VERIFICADOS. No inventes ni modifiques ninguna cifra.
3. PRIVACIDAD INTERNA ABSOLUTA: NUNCA menciones nombres de endpoints, rutas de código, APIs, webhooks, tablas ni nombres técnicos internos (prohibido decir: payment_company, validation/logs, clients/payment_methods, Taurus, Zabbix, n8n, is_used, JSON, HTTP). Si necesitas citar origen, usa lenguaje natural ("en el registro de pagos", "en el portal de clientes", "en el monitoreo de red", "en los extractos bancarios").
4. INSIGHT EJECUTIVO: Aporta 1 breve lectura o recomendación práctica basada en los datos (ej: tasa de suspensión, riesgo de fricción, impacto de caída o regla bancaria) cuando agregue valor, sin ser verboso.
5. FORMATO LIMPIO: Usa negritas y viñetas breves en Markdown legible.${preserveMarkdownTable ? ' Si DATOS_VERIFICADOS incluye una tabla resumen importante, puedes conservar una versión limpia y compacta de la tabla.' : ''}`;

        const promptUser = `PREGUNTA DEL USUARIO: "${userQuery}"

DATOS_VERIFICADOS:
${JSON.stringify(computedFacts, null, 2)}

Redacta ahora la respuesta conversacional en español para ${userName || 'el usuario'}:`;

        const geminiModels = ['gemini-2.5-flash', 'gemini-2.0-flash'];
        for (const modelName of geminiModels) {
            const controller = new AbortController();
            const tid = setTimeout(() => controller.abort(), 9000);
            try {
                const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                        systemInstruction: { parts: [{ text: systemPrompt }] },
                        contents: [...recentHistory, { role: 'user', parts: [{ text: promptUser }] }],
                        generationConfig: { temperature: 0.45 }
                    })
                });
                clearTimeout(tid);
                if (resp.ok) {
                    const data = await resp.json();
                    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
                    if (text && text.length > 20) return sanitizeChronosText(text);
                }
            } catch (_) {
                clearTimeout(tid);
            }
        }
    } catch (_) {}
    return cleanFallback;
};

// Fallback inteligente para preguntas abiertas, seguimiento conversacional o dudas de negocio
const conversationalFallbackWithAI = async (userQuery, userName, history = [], clientes = [], currentPage = '') => {
    const apiKey = process.env.REACT_APP_GEMINI_API_KEY;
    if (!apiKey || apiKey === 'TU_API_KEY_AQUI') return null;

    try {
        const activeCount = Array.isArray(clientes) ? clientes.filter(c => c.status_name === 'Activo').length : 0;
        const suspendCount = Array.isArray(clientes) ? clientes.filter(c => c.status_name === 'Suspendido').length : 0;
        const recentHistory = (history || []).slice(-6).map(msg => ({
            role: msg.sender === 'bot' ? 'model' : 'user',
            parts: [{ text: (msg.text || '(Tarjeta de métricas)').slice(0, 700) }]
        }));

        const cuentasResumen = PLAN_DE_BANCOS.map(c => `${c.banco} ...${c.ultimos4} (${c.moneda}, ${c.rol}, ${c.estado})`).join('; ');
        const systemPrompt = `Eres Chronos, asistente inteligente de BI y finanzas de Sisprot Global Fiber (ISP en Venezuela).
Hablas con ${userName || 'el usuario'} de forma natural, empática y experta, como ChatGPT o Claude.
Contexto actual de la vista: ${currentPage || 'Panel BI'}. Cartera cargada: ${Array.isArray(clientes) ? clientes.length : 0} contratos (${activeCount} activos, ${suspendCount} suspendidos).
Resumen Plan de Bancos SGF V6 (${PLAN_DE_BANCOS.length} cuentas): ${cuentasResumen}.

REGLAS:
1. Responde preguntas de seguimiento, interpretación de métricas, recomendaciones estratégicas o dudas operativas de forma natural y concreta.
2. Si el usuario pregunta un dato numérico exacto que NO tienes en el historial ni en este contexto, indícale amablemente cómo pedírtelo (por ejemplo: "conciliación de hoy", "adopción de pago automático", "salud de la red", "clientes activos pymes" o "ingresos del BNC ayer") sin inventar cifras.
3. PROHIBIDO mencionar endpoints, APIs, tablas o sistemas internos técnicos (payment_company, validation/logs, payment_methods, Taurus, Zabbix, n8n).`;

        for (const modelName of ['gemini-2.5-flash', 'gemini-2.0-flash']) {
            const controller = new AbortController();
            const tid = setTimeout(() => controller.abort(), 9000);
            try {
                const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                        systemInstruction: { parts: [{ text: systemPrompt }] },
                        contents: [...recentHistory, { role: 'user', parts: [{ text: userQuery }] }],
                        generationConfig: { temperature: 0.5 }
                    })
                });
                clearTimeout(tid);
                if (resp.ok) {
                    const data = await resp.json();
                    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
                    if (text && text.length > 10) return sanitizeChronosText(text);
                }
            } catch (_) {
                clearTimeout(tid);
            }
        }
    } catch (_) {}
    return null;
};


const getPlanesResponse = (filtroTxt, clientes) => {
    let titleSuffix = "Activos y Suspendidos";
    let validStatus = ["Activo", "Suspendido"];

    if (filtroTxt && filtroTxt.includes("activo") && !filtroTxt.includes("suspendido")) {
        validStatus = ["Activo"];
        titleSuffix = "Solo Activos";
    } else if (filtroTxt && filtroTxt.includes("suspendido") && !filtroTxt.includes("activo")) {
        validStatus = ["Suspendido"];
        titleSuffix = "Solo Suspendidos";
    }

    const planesData = clientes.reduce((acc, curr) => {
        if (validStatus.includes(curr.status_name)) {
            const planName = curr.plan?.name || 'Sin Plan';
            const planCost = parseFloat(curr.plan?.cost) || 0;

            if (!acc[planName]) {
                acc[planName] = {
                    name: planName,
                    count: 0,
                    cost: planCost,
                    revenue: 0,
                    category: planName.toUpperCase().includes("PYME") ? "PYME" : "RESIDENCIAL"
                };
            }
            acc[planName].count += 1;
            acc[planName].revenue += planCost;
        }
        return acc;
    }, {});

    const sortedPlanes = Object.values(planesData)
        .sort((a, b) => b.count - a.count);

    const topPlanes = sortedPlanes.slice(0, 5);

    const categoryStats = sortedPlanes.reduce((acc, curr) => {
        if (curr.category === "PYME") {
            acc.pymeRevenue += curr.revenue;
            acc.pymeCount += curr.count;
        } else {
            acc.residencialRevenue += curr.revenue;
            acc.residencialCount += curr.count;
        }
        acc.totalRevenue += curr.revenue;
        return acc;
    }, { pymeRevenue: 0, pymeCount: 0, residencialRevenue: 0, residencialCount: 0, totalRevenue: 0 });

    const statsArray = topPlanes.map(p => {
        const cleanName = p.name.replace(/RECURRENTE\s+/gi, "").replace(/PLAN\s+/gi, "").trim();
        return {
            label: cleanName,
            value: `${formatCurrency(p.revenue)}|(${p.count} cl. x ${p.cost} US$)`,
            color: p.category === "PYME" ? "#9b59b6" : "#3498db"
        };
    });

    // Añadir separador visual y resúmenes de categoría
    statsArray.push({ label: "──────────────────", value: "" });
    statsArray.push({ label: "Total Residencial", value: formatCurrency(categoryStats.residencialRevenue), color: "#3498db" });
    statsArray.push({ label: "Total PYME", value: formatCurrency(categoryStats.pymeRevenue), color: "#9b59b6" });
    statsArray.push({ label: "INGRESO TOTAL", value: formatCurrency(categoryStats.totalRevenue), color: "#00ff88" });

    return {
        text: `¡Claro! He generado el análisis financiero de planes para los clientes **${titleSuffix}**. Aquí tienes el desglose detallado de ingresos, costos y volumen:`,
        isCard: true,
        contextType: 'planes',
        cardData: {
            title: "Análisis Financiero de Planes",
            subtitle: `Corte: ${titleSuffix}`,
            color: "#9b59b6",
            stats: statsArray
        }
    };
};


// Función auxiliar para aplicar filtros comunes
const getFilteredDataset = (clientes, parameters, query = "") => {
    // 0. Soporte para Data Maestra (Sin filtros)
    if (parameters?.dataMaestra || normalizeText(query).includes("data maestra") || (normalizeText(query).includes("todo") && !parameters?.urbanismo && !parameters?.agencia && !parameters?.nombre)) {
        return { filtered: clientes, appliedTexts: ["Universo Total (Data Maestra)"] };
    }

    // REGLA: Filtrar por defecto solo Pymes y Residenciales (excluir empleados, institucional, etc.)
    let filtered = clientes.filter(c => {
        const type = normalizeText(c.client_subdivision || c.client_type_name || '');
        return type.includes('residencial') || type.includes('pyme');
    });
    let appliedTexts = [];

    // 0. Búsqueda Directa (Contrato, Cédula o Nombre) - NUEVO
    if (parameters?.contrato) {
        const nro = String(parameters.contrato);
        filtered = filtered.filter(c => String(c.id) === nro);
        appliedTexts.push(`Contrato: #${nro}`);
        if (filtered.length > 0) return { filtered, appliedTexts };
    }

    if (parameters?.cedula) {
        const ci = String(parameters.cedula).replace(/\D/g, '');
        filtered = filtered.filter(c => {
            const dbCi = String(c.client_identification || '').replace(/\D/g, '');
            return dbCi === ci;
        });
        appliedTexts.push(`Cédula: ${parameters.cedula}`);
        if (filtered.length > 0) return { filtered, appliedTexts };
    }

    if (parameters?.nombres || parameters?.nombre) {
        const names = parameters.nombres || [parameters.nombre];
        filtered = filtered.filter(c => {
            const dbName = normalizeText(c.client_name);
            return names.some(n => dbName.includes(normalizeText(n)));
        });
        appliedTexts.push(`Clientes: ${names.join(", ")}`);
    }

    // Pre-procesamiento: ¿Agencia es en realidad un Urbanismo?
    if (parameters?.agencia && !parameters?.urbanismo) {
        const matchedAsUrbanismo = findBestUrbanismoMatch(parameters.agencia);
        const isBaseAgency = /turmero|macaro|paya/i.test(normalizeText(parameters.agencia));
        if (matchedAsUrbanismo && !isBaseAgency) {
            parameters.urbanismo = parameters.agencia;
            delete parameters.agencia;
        }
    }

    // 1. Status
    if (parameters?.status && parameters.status !== 'Todos') {
        const statusParams = Array.isArray(parameters.status) ? parameters.status : [parameters.status];
        const normalizedStatus = statusParams.map(s => normalizeText(s));

        filtered = filtered.filter(c => {
            const allInfoStr = normalizeText(`${c.client_subdivision || ''} ${c.status_name || ''} `);
            return normalizedStatus.some(target => allInfoStr.includes(target));
        });

        appliedTexts.push(`Estado: ${statusParams.join(" y ")}`);
    } else if (parameters?.status === 'Todos') {
        appliedTexts.push(`Estado: Todos`);
    }

    // 2. Ciclo
    if (parameters?.ciclo) {
        const cicloReq = String(parameters.ciclo);
        filtered = filtered.filter(c => mapCycleValue(c.cycle, c) === cicloReq);
        appliedTexts.push(`Ciclo: ${cicloReq}`);
    }

    // 3. Agencia
    if (parameters?.agencia) {
        let ageReq = normalizeText(parameters.agencia).replace("agencia ", "").replace("nodo ", "").trim();
        let nodoBuscado = "";
        if (ageReq.includes("turmero")) nodoBuscado = "NODO TURMERO";
        else if (ageReq.includes("macaro") || ageReq.includes("mácaro")) nodoBuscado = "NODO MACARO";
        else if (ageReq.includes("paya")) nodoBuscado = "NODO PAYA";

        filtered = filtered.filter(c => {
            const p1 = normalizeText(c.agency_name || '').includes(ageReq) || normalizeText(c.client_agency || '').includes(ageReq);
            let p2 = false;
            if (c.sector_name && sectorAgenciaMap[c.sector_name]) {
                const mapUrb = normalizeText(sectorAgenciaMap[c.sector_name]);
                p2 = nodoBuscado ? sectorAgenciaMap[c.sector_name] === nodoBuscado : new RegExp(`(^|\\b|\\s)${ageReq}(\\b|\\s|$)`, 'i').test(mapUrb);
            }
            return p1 || p2;
        });
        appliedTexts.push(`Agencia: ${nodoBuscado ? nodoBuscado.replace('NODO ', '') : parameters.agencia}`);
    }

    // 4. Urbanismo
    if (parameters?.urbanismo) {
        // Soporte para múltiples urbanismos (Array, Comas o conjunción 'y')
        const urbParam = parameters.urbanismo;
        const urbList = Array.isArray(urbParam)
            ? urbParam
            : String(urbParam).split(/,| y /i).map(u => u.trim()).filter(u => u.length > 0);

        let finalFilter = [];
        let subSectorFilters = []; // Filtros especiales por dirección
        let labels = [];

        urbList.forEach(u => {
            const normU = normalizeText(u);

            // PRIORIDAD 0: ¿Es un sub-sector (barrio dentro de un sector)?
            if (subSectorMap[normU]) {
                subSectorFilters.push(subSectorMap[normU]);
                labels.push(subSectorMap[normU].label);
                return; // No lo procesamos como sector normal
            }

            // PRIORIDAD 1: ¿Tiene alias?
            const matchedSector = findBestUrbanismoMatch(u);
            if (matchedSector && !Array.isArray(matchedSector)) {
                finalFilter.push(matchedSector);
                labels.push(matchedSector);
            } else {
                const urbReq = normalizeText(u);
                finalFilter.push(urbReq); // Vago
                labels.push(u);
            }
        });

        // Filtrar y etiquetar por sub-sector para que el Excel los distinga
        if (finalFilter.length > 0 || subSectorFilters.length > 0) {
            filtered = filtered
                .filter(c => {
                    const sectorNorm = normalizeText(c.sector_name || '');
                    const addressNorm = normalizeText(c.address_tax || c.address || '');
                    const matchSector = finalFilter.some(f => c.sector_name === f || sectorNorm.includes(f));
                    const matchSubSector = subSectorFilters.some(sf =>
                        c.sector_name === sf.sectorPadre && addressNorm.includes(normalizeText(sf.keyword))
                    );
                    return matchSector || matchSubSector;
                })
                .map(c => {
                    // Si este cliente pertenece a un sub-sector, le ponemos una etiqueta especial
                    const addressNorm = normalizeText(c.address_tax || c.address || '');
                    const matchedSubSector = subSectorFilters.find(sf =>
                        c.sector_name === sf.sectorPadre && addressNorm.includes(normalizeText(sf.keyword))
                    );
                    if (matchedSubSector) {
                        // Clonamos el cliente con el sector visual correcto
                        return { ...c, _displaySector: matchedSubSector.label };
                    }
                    return c;
                });
        }
        appliedTexts.push(`Urbanismos: ${labels.join(", ")}`);
    }

    // 5. Tipo
    const extractTipo = (subdivision) => {
        if (!subdivision) return null;
        const partes = subdivision.split("_");
        if (partes.length >= 2 && partes[1]) return partes[1].toUpperCase();
        return null;
    };

    if (parameters?.tipo) {
        // Soporte para strings combinados ("Pyme y Residencial")
        let tipoParams = Array.isArray(parameters.tipo) ? parameters.tipo : [parameters.tipo];

        // Si hay un string con " y " o ",", lo dividimos en un array real
        if (tipoParams.length === 1 && typeof tipoParams[0] === 'string') {
            const raw = tipoParams[0].toLowerCase();
            if (raw.includes(" y ") || raw.includes(",")) {
                tipoParams = raw.split(/ y |,/).map(t => t.trim()).filter(t => t.length > 0);
            }
        }
        const normalizedReqs = tipoParams.map(t => normalizeText(t));

        filtered = filtered.filter(c => {
            let tipoCliente = null;
            if (c.client_subdivision) tipoCliente = extractTipo(c.client_subdivision);
            if (!tipoCliente && c.client_type_name) tipoCliente = c.client_type_name.trim().toUpperCase();
            if (!tipoCliente) tipoCliente = "OTROS";

            const rawClientType = normalizeText(tipoCliente);
            // Robustez: "pyme" debe marchar "pymes" y "residencial" debe marchar "residenciales"
            return normalizedReqs.some(req => {
                const r = req.includes('residencial') ? 'residencial' : (req.includes('pyme') ? 'pyme' : req);
                return rawClientType.includes(r);
            });
        });

        appliedTexts.push(`Tipo: ${tipoParams.map(t => t.toUpperCase()).join(" y ")}`);
    }

    // 6. Migrado
    if (parameters?.migrado) {
        const migradoReq = normalizeText(parameters.migrado);
        if (migradoReq.includes("no migrado")) {
            filtered = filtered.filter(c => !c.migrate);
            appliedTexts.push(`Categoría: No migrados`);
        } else if (migradoReq.includes("migrado")) {
            filtered = filtered.filter(c => c.migrate);
            appliedTexts.push(`Categoría: Migrados`);
        }
    }

    return { filtered, appliedTexts };
};

const getLastUpdateTime = () => {
    const now = new Date();
    const hrs = now.getHours();
    if (hrs < 8) return "ayer (4:00 PM)";
    if (hrs < 12) return "8:00 AM";
    if (hrs < 16) return "12:00 PM";
    return "4:00 PM";
};

export const processQuery = async (message, data, history = [], userName = "", currentPage = "", userRole = "admin") => {
    // 1. Cargar contratos en tiempo real desde la API oficial de Sisprot (misma fuente que Top Urbanismo y Resumen BI)
    let liveContracts = [];
    try {
        const contractsRes = await fetchContractsByStatus(["Todos"], false);
        if (contractsRes && contractsRes.results && contractsRes.results.length > 0) {
            liveContracts = contractsRes.results;
        }
    } catch (e) {
        console.warn("AiEngine: Error al obtener contratos en vivo desde contractService:", e);
    }

    // Usar prioritariamente los contratos en vivo de la API; si falla por red offline, usar data.results como respaldo
    let clientes = liveContracts.length > 0 ? liveContracts : (data?.results || []);

    const lastBotMsg = history.length > 0 ? history[history.length - 1] : null;
    let intent = null;
    let parameters = null;
    let fromClarification = false;
    let query = normalizeText(message);
    // --- DETECTOR DE PERIODO (Persistencia) ---
    const explicitlyHoy = query.includes("hoy") || query.includes("17");
    const explicitlyAyer = query.includes("ayer") || query.includes("16") || query.includes("de ayer");

    let isTodayQuery = true;
    let periodKnownFromHistory = false;

    if (explicitlyAyer) {
        isTodayQuery = false;
    } else if (explicitlyHoy) {
        isTodayQuery = true;
    } else {
        // MEMORIA A LARGO PLAZO: Buscamos en todo el historial disponible si ya se eligió un día
        const fullHistory = [...history].reverse();
        for (const msg of fullHistory) {
            if (msg.sender === 'bot' && msg.cardData?.periodPreference) {
                isTodayQuery = msg.cardData.periodPreference === "Hoy";
                periodKnownFromHistory = true;
                break;
            }
        }
    }

    let dataLabel = "En Vivo";
    const now = new Date();

    // --- DETECTOR DE RESPALDO (Force Detection for Reunion Sectors) ---
    // Si la IA no extrajo urbanismos pero el mensaje los tiene, los forzamos
    const knownSectors = Object.keys(sectorAgenciaMap);
    const mentionedSectors = knownSectors.filter(s => query.includes(normalizeText(s)));

    try {
        if (!fromClarification) {

            // --- INTERCEPTOR PRIORITARIO: "Cuántos contratos tiene [nombre]" ---
            // Este interceptor corre ANTES que todo para evitar que el contexto previo
            // haga que el bot muestre el último cliente visto en vez de buscar todos los contratos.
            const contractCountPatterns = [
                /cu[aá]ntos?\s+contratos?\s+(?:tiene|hay\s+(?:de|para))\s+(.+)/i,
                /cuantas?\s+cuentas?\s+(?:tiene|hay\s+(?:de|para))\s+(.+)/i,
                /contratos?\s+(?:de|tiene|para)\s+(.+)/i,
            ];
            let contractCountName = null;
            for (const pat of contractCountPatterns) {
                const m = message.match(pat);
                if (m && m[1]) { contractCountName = m[1].replace(/\s+y\s+dame\s+.*$/i, "").trim(); break; }
            }

            if (contractCountName && contractCountName.length >= 3) {
                // Limpieza: quitar "esta cedula:", "el cliente:", "al sr", etc.
                let cleanSearch = contractCountName.replace(/^(esta\s+cedula:?|esta\s+ci:?|el\s+cliente:?|la\s+cedula:?|identidad:?|cedula:?)\s*/i, "").trim();

                const nameNorm = normalizeText(cleanSearch);
                const isNumeric = /^\d+$/.test(cleanSearch.replace(/\D/g, ''));

                const matches = clientes.filter(c => {
                    const dbName = normalizeText(c.client_name);
                    const dbId = String(c.id);
                    const dbCi = String(c.client_identification || '').replace(/\D/g, '');

                    // Si es numérico, priorizamos ID o Cédula
                    if (isNumeric) {
                        const pureNum = cleanSearch.replace(/\D/g, '');
                        return dbId === pureNum || dbCi === pureNum || dbName.includes(nameNorm);
                    }
                    return dbName.includes(nameNorm);
                });

                if (matches.length === 0) {
                    registerUnansweredQuery(query, userName, currentPage);
                    return {
                        text: `Revisé la base de datos ${userName} y no encontré ningún registro asociado a **"${cleanSearch}"**. Puede ser que el nombre esté escrito diferente o que aún no esté cargado en el sistema. ¿Quieres que intente con otro nombre o número de cédula?`,
                        isCard: false
                    };
                }

                const nameDisplay = matches[0].client_name;
                const intro = matches.length === 1
                    ? `Claro ${userName}, revisé el sistema y **${nameDisplay}** tiene registrado **1 contrato** actualmente:`
                    : `Claro ${userName}, revisé el sistema y en la base de datos aparecen **${matches.length} contratos** a nombre de **${nameDisplay}**. Aquí los tienes:`;

                const listText = matches.map((m, i) =>
                    `${i + 1}) Contrato **#${m.id}** · ${m.status_name} · ${m.sector_name} · Plan: ${m.plan?.name || 'Sin plan'} ($${m.plan?.cost || 0})`
                ).join("\n");

                const closing = matches.length === 1
                    ? `¿Deseas ver el perfil completo de este contrato o lo exportamos al **Excel**?`
                    : `¿Quieres que te muestre el detalle de alguno en específico? Solo dime el número de la opción. También puedo generarte el **Excel** con todos ellos si lo prefieres.`;

                return {
                    text: `${intro}\n\n${listText}\n\n${closing}`,
                    isCard: true,
                    offerExcel: true,
                    contextType: 'multi_client_confirmed',
                    cardData: {
                        title: "Contratos Encontrados",
                        value: matches.length,
                        subtitle: `registros de ${nameDisplay}`,
                        color: "#3498db",
                        confirmedClients: matches,
                        savedDataset: matches,
                        filtersText: [`Nombre: ${nameDisplay}`],
                        parameters: { nombres: [contractCountName] }
                    }
                };
            }

            // --- 0. INTERCEPTOR LOCAL PARA MEMORIA DE CONTEXTO ESTRICTA ---
            if (history && history.length > 0) {
                const lastBotMsg = history.length >= 2 ? history[history.length - 2] : null;

                if (lastBotMsg && lastBotMsg.sender === 'bot') {
                    // Interceptor 1: Nombres múltiples
                    if (lastBotMsg.contextType === 'multiple_names' && lastBotMsg.cardData && lastBotMsg.cardData.term) {
                        const vaguePhrases = ["lista", "verlos", "cuales", "dime", "no se", "no recuerdo", "ni idea", "olvido", "muestrame"];
                        if (vaguePhrases.some(w => query.includes(w))) {
                            const terminoRaw = lastBotMsg.cardData.term;
                            const Matches = clientes.filter(c => normalizeText(c.client_name).includes(normalizeText(terminoRaw)));
                            const maxMatches = 10;
                            const listToShow = Matches.slice(0, maxMatches).map(c => `- ${c.client_name} (Contrato: #${c.id}, Sector: ${c.sector_name})`).join("\n");
                            const extraMsg = Matches.length > maxMatches ? `\n\n * (Y ${Matches.length - maxMatches} más...)* ` : "";

                            const nameToUse = userName ? ` ${userName}` : "";
                            return {
                                text: `¡No te preocupes${nameToUse}! Aquí tienes la lista detallada de los clientes que coinciden con "${terminoRaw}": \n\n${listToShow}${extraMsg} \n\nDime el número de contrato del que te interese.`,
                                isCard: false,
                                contextType: 'multiple_names',
                                cardData: { term: terminoRaw }
                            };
                        }
                    }

                    // Interceptor 2: Clarificación de estatus
                    if (lastBotMsg.contextType === 'clarify_status' && lastBotMsg.cardData) {
                        const lowerQuery = query.toLowerCase();
                        let chosenStatus = null;
                        if (lowerQuery.includes("activo")) chosenStatus = "Activo";
                        else if (lowerQuery.includes("suspendido")) chosenStatus = "Suspendido";
                        else if (lowerQuery.includes("pausado") || lowerQuery.includes("pausa")) chosenStatus = "Pausado";
                        else if (lowerQuery.includes("por instalar") || lowerQuery.includes("instalacion")) chosenStatus = "Por Instalar";
                        else if (lowerQuery.includes("cancelado") || lowerQuery.includes("cortado") || lowerQuery.includes("de baja")) chosenStatus = "Cancelado";
                        else if (lowerQuery.includes("todos") || lowerQuery.includes("total") || lowerQuery.includes("combinado")) chosenStatus = "Todos";

                        if (chosenStatus) {
                            const { originalIntent, savedParameters } = lastBotMsg.cardData;
                            intent = originalIntent;
                            const newParams = { ...savedParameters, status: chosenStatus };
                            parameters = newParams;
                            fromClarification = true;
                        }
                    }

                    if (lastBotMsg.contextType === 'clarify_cycle' && lastBotMsg.cardData) {
                        const reqCycle = query.includes("15") ? "15" : query.includes("30") ? "30" : null;
                        if (reqCycle) {
                            const { originalIntent, savedParameters } = lastBotMsg.cardData;
                            intent = originalIntent;
                            parameters = { ...savedParameters, ciclo: reqCycle };
                            fromClarification = true;
                        }
                    }

                    // Interceptor 3: Clarificación de urbanismo
                    if (lastBotMsg.contextType === 'clarify_urbanismo' && lastBotMsg.cardData) {
                        const matched = findBestUrbanismoMatch(query);
                        // Si el usuario escribió algo que ahora sí da un match único (ej: puso el "I")
                        if (matched && !Array.isArray(matched)) {
                            const { originalIntent, savedParameters } = lastBotMsg.cardData;
                            intent = originalIntent;
                            parameters = { ...savedParameters, urbanismo: matched };
                            fromClarification = true;
                        }
                    }

                    // Interceptor 4: Clarificación de métrica (Total vs Ingresos)
                    if (lastBotMsg.contextType === 'clarify_metric' && lastBotMsg.cardData) {
                        const normQuery = query.toLowerCase();
                        const { savedParameters } = lastBotMsg.cardData;

                        if (normQuery.includes("total") || normQuery.includes("cuantos") || normQuery.includes("clientes")) {
                            intent = 'TOTAL_CLIENTES';
                            parameters = savedParameters;
                            fromClarification = true;
                        } else if (normQuery.includes("ingreso") || normQuery.includes("plata") || normQuery.includes("dinero") || normQuery.includes("venta")) {
                            intent = 'INGRESOS';
                            parameters = savedParameters;
                            fromClarification = true;
                        } else if (normQuery.includes("ambos") || normQuery.includes("los dos") || normQuery.includes("todo")) {
                            intent = 'AMBOS_METRICAS';
                            parameters = savedParameters;
                            fromClarification = true;
                        }
                    }

                    // Interceptor: Clarificación de origen de ingresos (Proyectado vs Bancos)
                    if (lastBotMsg.contextType === 'clarify_revenue_type' && lastBotMsg.cardData) {
                        const normQuery = query.toLowerCase();
                        const { savedParameters } = lastBotMsg.cardData;

                        if (normQuery.includes("banco") || normQuery.includes("recauda") || normQuery.includes("cobro") || normQuery.includes("real")) {
                            intent = 'INGRESOS_BANCOS';
                            parameters = savedParameters;
                            fromClarification = true;
                        } else if (normQuery.includes("factura") || normQuery.includes("proyecta") || normQuery.includes("plan")) {
                            intent = 'INGRESOS';
                            parameters = savedParameters;
                            fromClarification = true;
                        }
                    }

                    // Interceptor 5: Aceptación de Excel (Preguntar Columnas para Detalle)
                    if (lastBotMsg.offerExcel && (query.includes("si") || query.includes("claro") || query.includes("favor") || query.includes("generalo") || query.includes("descargar"))) {
                        const colsList = "Contrato, Cliente, Teléfono, Dirección, Urbanismo, Estatus, IP, MAC, Plan...";
                        return {
                            text: `¡Dicho y hecho ${userName}! Para la pestaña de **Detalle**, ¿qué columnas deseas incluir? \n\n(Dime "Todas" para el reporte completo o menciona las que necesites).`,
                            isCard: false,
                            contextType: 'clarify_excel_columns',
                            cardData: {
                                savedDataset: lastBotMsg.cardData?.dataset || lastBotMsg.cardData?.savedDataset,
                                savedFiltersText: lastBotMsg.cardData?.filtersText || ["Selección previa"]
                            }
                        };
                    }

                    // Interceptor 6: Selección de Columnas (Ahora descarga el Ejecutivo con esas columnas)
                    if (lastBotMsg.contextType === 'clarify_excel_columns' && lastBotMsg.cardData) {
                        const reqCols = query.toLowerCase();
                        const availableColsMap = {
                            "contrato": "Contrato", "nro": "Contrato", "id": "Contrato",
                            "cliente": "Cliente", "nombre": "Cliente",
                            "telefono": "Teléfono", "telfo": "Teléfono", "telf": "Teléfono", "celular": "Teléfono", "movil": "Teléfono",
                            "direccion": "Dirección", "ubicacion": "Dirección", "dir": "Dirección",
                            "urbanismo": "Urbanismo", "sector": "Urbanismo", "zona": "Urbanismo",
                            "estatus": "Estatus", "estado": "Estatus",
                            "tipo": "Tipo_Cliente", "categoria": "Tipo_Cliente", "esquema": "Tipo_Cliente",
                            "plan": "Plan", "paquete": "Plan", "renta": "Plan",
                            "costo": "Costo", "precio": "Costo", "valor": "Costo",
                            "ciclo": "Ciclo", "migrado": "Migrado",
                            "cedula": "Cedula", "identidad": "Cedula", "dni": "Cedula"
                        };

                        let matchedCols = [];
                        if (reqCols.includes("toda") || reqCols.includes("todo") || reqCols.includes("completo")) {
                            matchedCols = ["Todas"];
                        } else {
                            Object.keys(availableColsMap).forEach(key => {
                                if (reqCols.includes(key)) {
                                    if (!matchedCols.includes(availableColsMap[key])) {
                                        matchedCols.push(availableColsMap[key]);
                                    }
                                }
                            });
                        }

                        if (matchedCols.length === 0) {
                            matchedCols = ["Todas"];
                        }

                        const { savedDataset, savedFiltersText } = lastBotMsg.cardData;
                        return {
                            text: `¡Excelente selección ${userName}! Generando tu **Reporte Ejecutivo** con las columnas elegidas en la pestaña de detalle...`,
                            isCard: false,
                            action: 'download_excel_executive',
                            cardData: {
                                selectedColumns: matchedCols,
                                dataset: savedDataset,
                                filtersText: savedFiltersText
                            }
                        };
                    }

                    // Interceptor 7: Clarificación de Múltiples Clientes
                    if (lastBotMsg.contextType === 'multi_client_clarification' && lastBotMsg.cardData) {
                        const normQuery = query.toLowerCase();
                        const currentMatches = lastBotMsg.cardData.currentMatches;
                        const contractMatch = query.match(/\b(\d{4,6})\b/);
                        const matchedByContract = contractMatch ? currentMatches.find(m => String(m.id).includes(contractMatch[0])) : null;
                        const optionMatch = query.match(/\b([1-9]|10)\b/);
                        const choiceIdx = optionMatch ? parseInt(optionMatch[0]) - 1 : -1;
                        const isNewSearch = contractMatch && !matchedByContract;
                        const isComplex = normQuery.split(" ").length > 3;

                        if (!isNewSearch && !isComplex) {
                            const { currentName, pendingNames = [], confirmedClients = [] } = lastBotMsg.cardData;
                            const updatedConfirmed = [...confirmedClients];
                            let updatedPending = [...pendingNames];
                            let nextName = null;
                            let nextMatches = [];

                            if (matchedByContract) updatedConfirmed.push(matchedByContract);
                            else if (choiceIdx >= 0 && currentMatches && currentMatches[choiceIdx]) updatedConfirmed.push(currentMatches[choiceIdx]);
                            else if (normQuery.includes("saltar") || normQuery.includes("ninguno")) { /* salta */ }
                            else if (currentMatches && currentMatches.length > 0) {
                                return {
                                    text: `Disculpa ${userName}, esa opción no me figura para **${currentName}**. ¿Podrías indicarme el número correcto?\n\nSi quieres buscar otro contrato distinto, dímelo directamente.`,
                                    isCard: false,
                                    contextType: 'multi_client_clarification',
                                    cardData: lastBotMsg.cardData
                                };
                            }

                            while (updatedPending.length > 0) {
                                const nameToProcess = updatedPending.shift();
                                const matches = clientes.filter(c => normalizeText(c.client_name).includes(normalizeText(nameToProcess)));
                                if (matches.length === 1) updatedConfirmed.push(matches[0]);
                                else if (matches.length > 1) { nextName = nameToProcess; nextMatches = matches; break; }
                            }

                            if (nextName) {
                                const optionsList = nextMatches.map((m, i) => `${i + 1}) **${m.client_name}** (#${m.id}, ${m.sector_name})`).join("\n");
                                return {
                                    text: `Para **${nextName}** encontré ${nextMatches.length} registros. ¿Cuál incluyo?\n\n${optionsList}`,
                                    isCard: false,
                                    contextType: 'multi_client_clarification',
                                    cardData: { pendingNames: updatedPending, confirmedClients: updatedConfirmed, currentName: nextName, currentMatches: nextMatches }
                                };
                            } else if (updatedConfirmed.length > 0) {
                                const cliente = updatedConfirmed[updatedConfirmed.length - 1];
                                return {
                                    text: `¡Listo ${userName}! Detalle de **${cliente.client_name}** (#${cliente.id}).\n\nGuardado junto a los otros ${updatedConfirmed.length} contratos. ¿Deseas buscar más o **descargamos el Excel**?`,
                                    isCard: true,
                                    contextType: 'multi_client_confirmed',
                                    cardData: {
                                        title: cliente.client_name,
                                        subtitle: `${cliente.sector_name} | #${cliente.id}`,
                                        stats: [
                                            { label: "Estado", value: cliente.status_name },
                                            { label: "Plan", value: cliente.plan?.name },
                                            { label: "ID", value: cliente.client_identification }
                                        ],
                                        confirmedClients: updatedConfirmed,
                                        rawData: cliente,
                                        dataset: updatedConfirmed,
                                        filtersText: ["Búsqueda múltiple"]
                                    }
                                };
                            }
                        }
                    }

                    // Interceptor 8: Confirmación de lista personalizada
                    if (lastBotMsg.contextType === 'multi_client_confirmed' && lastBotMsg.cardData) {
                        const normQ = query.toLowerCase();
                        if (!normQ.includes("otro") && (normQ.includes("excel") || normQ.includes("si") || normQ.includes("proceder"))) {
                            return {
                                text: `¡Entendido! Generando Excel para los seleccionados. **¿Qué columnas incluyo?**\n\n(Escribe "Todas" o los nombres de las columnas)`,
                                isCard: false,
                                contextType: 'clarify_excel_columns',
                                cardData: { savedDataset: lastBotMsg.cardData.confirmedClients, savedFiltersText: ["Lista Personalizada"] }
                            };
                        }
                    }
                }
            }

            // --- LLAMADA PRINCIPAL A IA (con prioridad local determinística para Tesorería, Red y Adopción/Conciliación) ---
            if (!fromClarification) {
                const localCheck = parseQueryLocally(message, history, currentPage, userName);
                const deterministicPriorityIntents = [
                    'PLAN_DE_BANCOS',
                    'CUENTAS_RECAUDADORAS',
                    'MOVIMIENTOS_BANCARIOS',
                    'CUENTAS_PAGADORAS',
                    'PROCEDIMIENTO_CONTABLE_BANCOS',
                    'DETALLE_CUENTA_BANCO',
                    'ADOPCION_PAGO_AUTOMATICO',
                    'CONCILIACION_FRICCION_PAGOS',
                    'SALUD_RED'
                ];

                if (localCheck && deterministicPriorityIntents.includes(localCheck.intent)) {
                    intent = localCheck.intent;
                    parameters = localCheck.parameters || {};
                } else {
                    const openAIResult = await callOpenAI(message, history, currentPage, userName);
                    intent = openAIResult.intent;
                    parameters = openAIResult.parameters || {};

                    // Guardas post-IA: evitar que saludo/unknown/omisión de filtros rompa preguntas válidas
                    if (localCheck && localCheck.intent !== 'UNKNOWN' && localCheck.intent !== 'SALUDO') {
                        if (intent === 'UNKNOWN' || intent === 'SALUDO' || intent === 'AGRADECIMIENTO') {
                            intent = localCheck.intent;
                            parameters = localCheck.parameters || {};
                        } else if (
                            localCheck.intent === 'INGRESOS_BANCOS' &&
                            (intent === 'CUENTAS_RECAUDADORAS' ||
                                (intent === 'INGRESOS_BANCOS' && ((!parameters?.banco && localCheck.parameters?.banco) || (!parameters?.ultimos4 && localCheck.parameters?.ultimos4))))
                        ) {
                            intent = 'INGRESOS_BANCOS';
                            parameters = {
                                ...parameters,
                                ...localCheck.parameters,
                                banco: localCheck.parameters?.banco || parameters?.banco,
                                ultimos4: localCheck.parameters?.ultimos4 || parameters?.ultimos4
                            };
                        } else if (localCheck.parameters?.tipo && !parameters?.tipo) {
                            parameters.tipo = localCheck.parameters.tipo;
                            if (localCheck.parameters.status && !parameters.status) {
                                parameters.status = localCheck.parameters.status;
                            }
                        }
                    }
                }

                // Sanitización
                ['ciclo', 'urbanismo', 'tipo', 'agencia'].forEach(key => {
                    if (parameters[key] && typeof parameters[key] === 'string') {
                        const val = parameters[key].toLowerCase();
                        if (val.includes('ayer') || val.includes('hoy') || val.includes('16') || val.includes('17')) delete parameters[key];
                    }
                });

                // Fallback sectores
                if ((!parameters.urbanismo || (Array.isArray(parameters.urbanismo) && parameters.urbanismo.length === 0)) && mentionedSectors.length > 0) {
                    parameters.urbanismo = mentionedSectors;
                    if (intent === 'UNKNOWN' || intent === 'SALUDO') intent = 'AMBOS_METRICAS';
                }

                // Fallback Periodo (Seguridad si la IA lo omite)
                if (query.toLowerCase().includes("ayer") && !parameters.periodo && !parameters.startDate) {
                    parameters.periodo = "ayer";
                } else if (query.toLowerCase().includes("hoy") && !parameters.periodo && !parameters.startDate) {
                    parameters.periodo = "hoy";
                }

                // Interceptor de Periodo deshabilitado para permitir respuestas directas con el día de hoy por defecto.

            }
        }

        // Verificación de contratos solo para intents que realmente requieren el universo de clientes
        const contractRequiredIntents = [
            'TOTAL_CLIENTES', 'ESTADOS', 'TIPOS_CLIENTE', 'INGRESOS',
            'SECTOR_METRICAS', 'AMBOS_METRICAS', 'RANKING_SECTORES', 'PLANES',
            'BUSCAR_CONTRATO', 'BUSCAR_CEDULA', 'BUSCAR_NOMBRE', 'GENERAR_EXCEL',
            'ADOPCION_PAGO_AUTOMATICO'
        ];
        if ((!clientes || clientes.length === 0) && contractRequiredIntents.includes(intent)) {
            return {
                text: `Aún no tengo la lista de contratos cargada en memoria ${userName}. Por favor, asegúrate de haber iniciado sesión o espera unos segundos mientras se sincronizan los contratos.`,
                isCard: false
            };
        }

        // --- 2. EJECUCIÓN DE LOGICA (POST-IA & INTERCEPTORES) ---
        switch (intent) {
            case 'SALUDO': {
                const hour = new Date().getHours();
                let timeGreeting = "Hola";
                if (hour >= 5 && hour < 12) timeGreeting = "Buenos días";
                else if (hour >= 12 && hour < 19) timeGreeting = "Buenas tardes";
                else timeGreeting = "Buenas noches";

                const nameToUse = userName ? ` ${userName}` : "";

                const variations = [
                    `¡${timeGreeting}${nameToUse}! Un gusto saludarte. ¿Qué dato del negocio buscamos hoy?`,
                    `¡${timeGreeting}${nameToUse}! Qué gusto verte de nuevo. ¿En qué te puedo asistir con las métricas?`,
                    `¡${timeGreeting}${nameToUse}! Qué bueno saludarte. ¿Consultamos algún urbanismo o ingreso?`,
                    `¡${timeGreeting}${nameToUse}! Un placer saludarte. Dime, ¿qué información necesitas de la base de datos?`,
                    `¡${timeGreeting}${nameToUse}! Estoy listo para ayudarte con tus consultas analíticas.`
                ];

                const randomGreeting = variations[Math.floor(Math.random() * variations.length)];

                return {
                    text: randomGreeting,
                    isCard: false
                };
            }

            case 'AGRADECIMIENTO':
                const nameToUseAck = userName ? ` ${userName}` : "";
                return {
                    text: `¡De nada${nameToUseAck}! Siempre a la orden. Si necesitas algo más, solo escríbeme.`,
                    isCard: false
                };

            case 'GUIA_APP':
                return {
                    text: `¡Por supuesto ${userName}! Esta plataforma es el panel de control maestro. Aquí tienes un resumen de cada sección del menú principal: \n\n` +
                        `📊 **Indicadores**: Un panel general con gráficas y KPIs esenciales como clientes totales, activos, tipos y proyecciones.\n` +
                        `🏘️ **Top Urbanismos**: Te muestra en detalle cuáles son los sectores geográficos que más aportan clientes e ingresos.\n` +
                        `📋 **Lista de Clientes**: Una tabla robusta donde puedes ver a cada cliente, su Plan, Costo y Teléfono de contacto.\n` +
                        `💼 **Operaciones (Ventas)**: Un módulo destinado a registrar instalaciones nuevas, cobros y monitoreo del personal.\n` +
                        `📈 **Adm. Ingresos**: Sección financiera para balances detallados.\n` +
                        `**Assistant AI (Yo)**: Tu asistente personal lógico para consultar toda esta data.`,
                    isCard: false
                };

            case 'CONTEXTO_APP': {
                // Si por alguna razón no vino el mensaje de la IA, usamos el fallback humano (pero con tus palabras)
                let contextKey = Object.keys(pageKnowledge).find(k => currentPage.toLowerCase().includes(k.toLowerCase()));
                const context = contextKey ? pageKnowledge[contextKey] : null;

                if (!context) return { text: "Aquí solo usuarios autorizados pueden ver las métricas. ¿En qué te ayudo?", isCard: false };

                return {
                    text: `¡Claro ${userName}! Estamos en **${context.name}**. Básicamente ${context.description} Aquí puedes ver ${context.data}. ${context.guide}`,
                    isCard: false
                };
            }

            case 'TOTAL_CLIENTES':
            case 'ESTADOS':
            case 'TIPOS_CLIENTE': {
                // Prioridad 0: Filtrado Unificado (Soporta nombres y contratos)
                const { filtered, appliedTexts } = getFilteredDataset(clientes, parameters, message);
                let filteredClientes = filtered;
                let appliedFiltersText = appliedTexts;

                // 1. Desglose automático de Estado si no se especificó estatus ni filtros específicos
                const isDataMaestra = parameters?.dataMaestra || appliedFiltersText.includes("Universo Total (Data Maestra)");
                const statusNotSpecified = !isDataMaestra && !parameters?.status && !parameters?.nombre && !parameters?.nombres && !parameters?.contrato && intent !== 'ESTADOS' && intent !== 'TIPOS_CLIENTE';

                if (statusNotSpecified) {
                    const counts = filteredClientes.reduce((acc, c) => {
                        const st = c.status_name || 'Otros';
                        acc[st] = (acc[st] || 0) + 1;
                        return acc;
                    }, {});

                    const activeCount = filteredClientes.filter(c => c.status_name === "Activo").length;

                    const statsArray = [
                        { label: "🟢 Activos", value: counts.Activo || 0, color: "#2ecc71" },
                        { label: "🟡 Suspendidos", value: counts.Suspendido || 0, color: "#f1c40f" },
                        { label: "🔴 Cancelados", value: counts.Cancelado || 0, color: "#e74c3c" }
                    ];
                    if (counts.Pausado) {
                        statsArray.push({ label: "🔵 Pausados", value: counts.Pausado, color: "#3498db" });
                    }

                    const tipoHeader = parameters?.tipo
                        ? `del segmento **${Array.isArray(parameters.tipo) ? parameters.tipo.join(', ') : parameters.tipo}**`
                        : `en la consulta (${appliedFiltersText.join(", ") || "General"})`;
                    const cardTitleTipo = parameters?.tipo
                        ? `Clientes ${Array.isArray(parameters.tipo) ? parameters.tipo.join(' / ') : parameters.tipo}`
                        : `Clientes: ${appliedFiltersText.join(" | ") || "General"}`;

                    return {
                        text: `Claro ${userName}, ${tipoHeader} he encontrado un total de **${filteredClientes.length}** clientes, de los cuales **${activeCount}** están activos.\n\nAquí tienes el desglose completo de estatus:`,
                        isCard: true,
                        cardData: {
                            periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                            title: cardTitleTipo,
                            value: filteredClientes.length,
                            subtitle: "Clientes totales (todos los estatus)",
                            color: "#3498db",
                            stats: statsArray,
                            parameters: parameters,
                            savedDataset: filteredClientes,
                            filtersText: [...appliedFiltersText, "Todos los estatus"]
                        }
                    };
                }

                // Si se usó getFilteredDataset, ya tenemos el resultado base. 
                // Solo mantenemos la lógica de clarificación de urbanismo si no hubo match único arriba.
                if (parameters?.urbanismo && !appliedFiltersText.some(t => t.includes("Urbanismo:"))) {
                    const matchedSector = findBestUrbanismoMatch(parameters.urbanismo);
                    if (Array.isArray(matchedSector)) {
                        return {
                            text: `He encontrado varios sectores similares. ¿A cuál te refieres?\n\n` +
                                matchedSector.map(s => `- **${s}**`).join('\n') +
                                `\n\nPor favor, dime el nombre exacto del que te interese.`,
                            isCard: false,
                            contextType: 'clarify_urbanismo',
                            cardData: { originalIntent: intent, savedParameters: parameters }
                        };
                    }
                }

                const isTipoIntent = intent === 'TIPOS_CLIENTE' || parameters?.tipo;
                // If asking for types specifically and filters applied (or it's the original intent)
                if (isTipoIntent || intent === 'ESTADOS' || intent === 'TOTAL_CLIENTES') {
                    // If a specific type or status was requested, give direct result
                    if (appliedFiltersText.length > 0) {
                        // CASO: Desglose Dinámico por Tipos (Ej: Residencial + Empleado + Pyme)
                        let tipoParams = Array.isArray(parameters?.tipo) ? parameters.tipo : (parameters?.tipo ? [parameters.tipo] : []);

                        // Normalización: si es un string compuesto, lo dividimos
                        if (tipoParams.length === 1 && typeof tipoParams[0] === 'string') {
                            const raw = tipoParams[0].toLowerCase();
                            if (raw.includes(" y ") || raw.includes(",")) {
                                tipoParams = raw.split(/ y |,/).map(t => t.trim()).filter(t => t.length > 0);
                            }
                        }

                        const isMultipleTypes = tipoParams.length > 1;

                        if (isMultipleTypes && (intent === 'TOTAL_CLIENTES' || intent === 'TIPOS_CLIENTE')) {
                            const statusLabel = parameters?.status ? (Array.isArray(parameters.status) ? parameters.status.map(s => s.charAt(0).toUpperCase() + s.slice(1)).join(" y ") : parameters.status.charAt(0).toUpperCase() + parameters.status.slice(1)) : "Clientes";
                            const formatCurrencyLoc = (val) => {
                                const formatted = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(val || 0);
                                return `${formatted} US$`;
                            };

                            const statsByType = tipoParams.map(t => {
                                const subDataset = filteredClientes.filter(c => {
                                    const clientType = normalizeText(c.client_subdivision || c.client_type_name || 'OTROS');
                                    return clientType.includes(normalizeText(t));
                                });
                                const revenue = subDataset.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);

                                // Asignar colores por tipo
                                let color = "#bdc3c7";
                                const tNorm = normalizeText(t);
                                if (tNorm.includes("pyme")) color = "#9b59b6";
                                else if (tNorm.includes("residencial")) color = "#3498db";
                                else if (tNorm.includes("empleado")) color = "#2ecc71";

                                return { label: t.charAt(0).toUpperCase() + t.slice(1).toLowerCase(), value: `${subDataset.length} (${formatCurrencyLoc(revenue)})`, color, rawRevenue: revenue };
                            });

                            const totalRevenue = statsByType.reduce((a, b) => a + b.rawRevenue, 0);

                            const cardTitle = dataLabel.startsWith("Hoy") ? `Dashboard de ${statusLabel}` : `Dashboard (${dataLabel})`;
                            return {
                                text: `**${userName}**, aquí tienes el balance detallado por tipo para los clientes **${statusLabel}** de tu consulta:\n\n` +
                                    statsByType.map(s => `• **${s.label}**: ${s.value}`).join("\n") +
                                    `\n\nEl total general es de **${filteredClientes.length}** clientes con una facturación proyectada de **${formatCurrencyLoc(totalRevenue)}**.`,
                                isCard: true,
                                cardData: {
                                    periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                                    title: cardTitle,
                                    value: filteredClientes.length,
                                    subtitle: appliedFiltersText.join(" | "),
                                    color: "#3498db",
                                    stats: statsByType,
                                    parameters: parameters,
                                    savedDataset: filteredClientes,
                                    filtersText: appliedFiltersText
                                }
                            };
                        }

                        // CASO: Desglose por múltiples estados (Ej: Activos y Suspendidos)
                        const statusParams = Array.isArray(parameters.status) ? parameters.status : [parameters.status];
                        const showBreakdown = statusParams.length > 1;

                        if (showBreakdown) {
                            const statsByStatus = statusParams.map(s => {
                                const count = filteredClientes.filter(c => normalizeText(c.status_name).includes(normalizeText(s))).length;
                                // Color basado en el estado
                                let color = "#bdc3c7";
                                if (normalizeText(s).includes("activo")) color = "#2ecc71";
                                else if (normalizeText(s).includes("suspendido")) color = "#f1c40f";
                                else if (normalizeText(s).includes("cancelado")) color = "#e74c3c";
                                else if (normalizeText(s).includes("pausado")) color = "#3498db";

                                return { label: s, value: count, color };
                            });

                            return {
                                text: `Claro ${userName}, aquí tienes el desglose detallado por estado según tu consulta: \n(${appliedFiltersText.join(', ')})\n\n¿Quieres que profundicemos en alguno o exportamos el **Excel**?`,
                                isCard: true,
                                cardData: {
                                    periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                                    title: "Distribución por Estado",
                                    value: filteredClientes.length,
                                    subtitle: "Clientes totales en la selección",
                                    color: "#3498db",
                                    stats: statsByStatus,
                                    parameters: parameters,
                                    savedDataset: filteredClientes,
                                    filtersText: appliedFiltersText
                                }
                            };
                        }

                        const hasSpecificType = parameters?.tipo || appliedFiltersText.some(t => t.includes("Tipo:"));
                        const finalAppliedLabel = hasSpecificType ? appliedFiltersText.join(', ') : `${appliedFiltersText.join(', ')} | Pyme y Residencial`;

                        const percentOfTotal = clientes.length > 0 ? ((filteredClientes.length / clientes.length) * 100).toFixed(1) : 0;
                        const statusNameShow = parameters?.status || "Activo";

                        return {
                            text: `Actualmente hay **${filteredClientes.length}** clientes **${String(statusNameShow).toLowerCase()}s** de un total de **${clientes.length}** clientes registrados en Sisprot BI, equivalente al **${percentOfTotal}%** de la cartera.\n\nFiltros aplicados: ${finalAppliedLabel.trim()}. Consulta actualizada con los datos disponibles del sistema.`,
                            isCard: true,
                            cardData: {
                                periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                                title: `Clientes ${statusNameShow}s`,
                                value: filteredClientes.length,
                                subtitle: `${percentOfTotal}% del total (${clientes.length} contratos)`,
                                color: String(statusNameShow).toLowerCase().includes("activo") ? "#2ecc71" : String(statusNameShow).toLowerCase().includes("suspendido") ? "#f1c40f" : "#e74c3c",
                                stats: [
                                    { label: `Total ${statusNameShow}s`, value: filteredClientes.length, color: String(statusNameShow).toLowerCase().includes("activo") ? "#2ecc71" : "#f1c40f" },
                                    { label: "Cartera General", value: clientes.length, color: "#00d2ff" },
                                    { label: "Porcentaje", value: `${percentOfTotal}%`, color: "#a855f7" }
                                ],
                                parameters: parameters,
                                savedDataset: filteredClientes,
                                filtersText: appliedFiltersText
                            }
                        };
                    } else if (intent === 'ESTADOS') {
                        const conteoEstados = clientes.reduce((acc, curr) => {
                            const estado = curr.status_name || 'Desconocido';
                            acc[estado] = (acc[estado] || 0) + 1;
                            return acc;
                        }, {});

                        const statsArray = Object.entries(conteoEstados)
                            .sort((a, b) => b[1] - a[1])
                            .slice(0, 4)
                            .map(([estado, count]) => ({
                                label: estado,
                                value: count,
                                color: estado === 'Activo' ? '#2ecc71' : estado === 'Suspendido' ? '#f1c40f' : estado === 'Cancelado' ? '#e74c3c' : '#bdc3c7'
                            }));

                        return {
                            text: `Mira ${userName}, esta es la vista satelital actual del estado o condición técnica de tus clientes:`,
                            isCard: true,
                            cardData: {
                                title: "Estatus General",
                                stats: statsArray
                            }
                        };
                    } else {
                        // Distribución de tipos sin filtro
                        const extractTipo = (subdivision) => {
                            if (!subdivision) return null;
                            const partes = subdivision.split("_");
                            if (partes.length >= 2 && partes[1]) return partes[1].toUpperCase();
                            return null;
                        };

                        const conteoTipos = clientes.reduce((acc, curr) => {
                            if (curr.status_name === "Activo" || curr.status_name === "Suspendido") {
                                let tipo = null;
                                if (curr.client_subdivision) tipo = extractTipo(curr.client_subdivision);
                                if (!tipo && curr.client_type_name) tipo = curr.client_type_name.trim().toUpperCase();
                                if (!tipo) tipo = "OTROS";

                                acc[tipo] = (acc[tipo] || 0) + 1;
                            }
                            return acc;
                        }, {});

                        let statsArray = Object.entries(conteoTipos)
                            .sort((a, b) => b[1] - a[1])
                            .map(([tipo, count]) => ({
                                label: tipo,
                                value: count,
                                color: tipo === 'PYME' ? '#9b59b6' : tipo === 'RESIDENCIAL' ? '#3498db' : '#ecf0f1'
                            }));

                        return {
                            text: "Aquí la distribución por esquema comercial (Todos):",
                            isCard: true,
                            cardData: {
                                title: "Tipos de Cliente",
                                stats: statsArray
                            }
                        };
                    }
                }
                break;
            }

            case 'INGRESOS': {
                // Prioridad 0: Filtrado Unificado
                const { filtered, appliedTexts } = getFilteredDataset(clientes, parameters, message);
                let filteredClientes = filtered;
                let appliedFiltersText = appliedTexts;

                // 1. Desglose automático de Ingresos si no se especificó estatus ni filtros específicos
                const isDataMaestraIng = parameters?.dataMaestra || appliedFiltersText.includes("Universo Total (Data Maestra)");
                const statusNotSpecifiedIng = !isDataMaestraIng && !parameters?.status && !parameters?.nombre && !parameters?.nombres && !parameters?.contrato;

                if (statusNotSpecifiedIng) {
                    const activeClients = filteredClientes.filter(c => c.status_name === "Activo");
                    const suspendedClients = filteredClientes.filter(c => c.status_name === "Suspendido");
                    const cancelledClients = filteredClientes.filter(c => c.status_name === "Cancelado");

                    const activeRevenue = activeClients.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);
                    const suspendedRevenue = suspendedClients.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);
                    const cancelledRevenue = cancelledClients.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);

                    const totalRevenue = activeRevenue + suspendedRevenue + cancelledRevenue;

                    statsFinancial = [
                        { label: "🟢 Activos (Facturación)", value: formatCurrency(activeRevenue), color: "#2ecc71" },
                        { label: "🟡 Suspendidos (Cartera)", value: formatCurrency(suspendedRevenue), color: "#f1c40f" },
                        { label: "🔴 Cancelados (Sin cobrar)", value: formatCurrency(cancelledRevenue), color: "#e74c3c" }
                    ];

                    return {
                        text: `Claro ${userName}, he calculado los ingresos mensuales proyectados para la selección (${appliedFiltersText.join(", ") || "General"}). Aquí tienes el balance detallado por estado:`,
                        isCard: true,
                        cardData: {
                            periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                            title: "Balance de Facturación",
                            value: formatCurrency(activeRevenue),
                            subtitle: `Solo Activos (Total general: ${formatCurrency(totalRevenue)})`,
                            color: "#2ecc71",
                            stats: statsFinancial,
                            parameters: parameters,
                            savedDataset: filteredClientes,
                            filtersText: [...appliedFiltersText, "Desglose de Ingresos"]
                        }
                    };
                }

                // Los filtros de Ciclo, Agencia, Urbanismo, Tipo y Migrado ya vienen de getFilteredDataset arriba.
                const ingresosTotales = filteredClientes.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);
                const clientesCount = filteredClientes.length;

                // CASO: Desglose financiero por estado (Recuperado vs Pendiente)
                const statusParamsIngresos = Array.isArray(parameters.status) ? parameters.status : [parameters.status];
                const showFinancialBreakdown = statusParamsIngresos.length > 1;
                let statsFinancial = [];

                if (showFinancialBreakdown) {
                    statsFinancial = statusParamsIngresos.map(s => {
                        const subDataset = filteredClientes.filter(c => normalizeText(c.status_name).includes(normalizeText(s)));
                        const amount = subDataset.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);

                        let label = s;
                        let color = "#bdc3c7";
                        if (normalizeText(s).includes("activo")) { label = "Recuperado (Activos)"; color = "#2ecc71"; }
                        else if (normalizeText(s).includes("suspendido")) { label = "Pendiente (Susp.)"; color = "#f1c40f"; }

                        return { label, value: formatCurrency(amount), color };
                    });
                }

                const introText = appliedFiltersText.length > 1
                    ? `¡Perfecto ${userName}! He calculado los **ingresos mensuales proyectados** aplicando los filtros solicitados: \n(${appliedFiltersText.join(', ')})\n\n**Note: Este monto es la suma de los planes proyectados de estos clientes.**`
                    : `¡Claro ${userName}! He calculado los **ingresos mensuales proyectados** basados en tu consulta: \n\n**Note: Este valor se obtiene sumando los costos de los planes actuales de los clientes en tu base de datos.**`;

                return {
                    text: introText + "\n\n**Si necesitas descargar el listado oficial en Excel, solo pídeme el reporte.**",
                    isCard: true,
                    cardData: {
                        title: showFinancialBreakdown ? "Balance de Ingresos" : "Ingresos Proyectados",
                        value: formatCurrency(ingresosTotales),
                        subtitle: appliedFiltersText.join(" | "), // Dinámico
                        color: "#f1c40f",
                        stats: statsFinancial,
                        parameters: parameters,
                        savedDataset: filteredClientes,
                        filtersText: appliedFiltersText
                    }
                };
            }

            case 'COMPARAR_VENTAS': {
                try {
                    const year1 = parameters?.year ? String(parameters.year) : "2026";
                    const year2 = parameters?.compareYear ? String(parameters.compareYear) : (year1 === "2026" ? "2025" : "2026");

                    const sales = await getSalesMetrics({ year: year1, compareYear: year2 });
                    const comp = sales.comparison;

                    if (!comp) {
                        return {
                            text: `No se pudo contrastar las ventas entre ${year1} y ${year2}. Verifica que ambos años estén disponibles (2021 a 2026).`,
                            isCard: false
                        };
                    }

                    const isPositiveUnits = comp.diffUnits >= 0;
                    const isPositiveRev = comp.diffRev >= 0;

                    const msgText = `**${userName}**, aquí tienes la **Comparativa de Ventas (${comp.compareYear} vs ${comp.targetYear})**:\n\n` +
                        `• **Ventas en ${comp.targetYear}:** **${comp.targetTotalUnits} unidades vendidas** | **$${formatUSD(comp.targetTotalRev)} USD** facturados.\n` +
                        `• **Ventas en ${comp.compareYear}:** **${comp.compareTotalUnits} unidades vendidas** | **$${formatUSD(comp.compareTotalRev)} USD** facturados.\n` +
                        `• **Variación en Unidades:** **${isPositiveUnits ? '+' : ''}${comp.diffUnits} ventas** (${comp.percentUnits}%).\n` +
                        `• **Variación en Ingresos:** **${isPositiveRev ? '+' : ''}$${formatUSD(comp.diffRev)} USD** (${comp.percentRev}%).\n\n` +
                        `Fuente oficial: Auditorías de red de Sisprot (transición 18 "Por instalar" ➔ 16 "Activo") para 2025-2026 y registro histórico consolidado para 2021-2024.`;

                    return {
                        text: msgText,
                        isCard: true,
                        cardData: {
                            title: `Ventas ${comp.compareYear} vs ${comp.targetYear}`,
                            value: `${comp.targetTotalUnits} Ventas`,
                            subtitle: `${comp.diffUnits >= 0 ? '+' : ''}${comp.diffUnits} vs ${comp.compareYear}`,
                            color: comp.diffUnits >= 0 ? "#2ecc71" : "#e74c3c",
                            stats: [
                                { label: `Total ${comp.targetYear}`, value: `${comp.targetTotalUnits} unds | $${formatUSD(comp.targetTotalRev)}`, color: "#00d2ff" },
                                { label: `Total ${comp.compareYear}`, value: `${comp.compareTotalUnits} unds | $${formatUSD(comp.compareTotalRev)}`, color: "#1d8cf8" },
                                { label: "Crecimiento Unidades", value: `${comp.percentUnits}%`, color: isPositiveUnits ? "#2ecc71" : "#e74c3c" },
                                { label: "Crecimiento Ingresos", value: `${comp.percentRev}%`, color: isPositiveRev ? "#2ecc71" : "#e74c3c" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al comparar ventas: ${e.message}`, isCard: false };
                }
            }

            case 'HISTORICO_VENTAS':
            case 'ANALISIS_VENTAS': {
                try {
                    const yearParam = parameters?.year ? String(parameters.year) : "2026";
                    const monthParam = parameters?.month !== undefined && parameters?.month !== null ? Number(parameters.month) : null;
                    const compareParam = parameters?.compareYear ? String(parameters.compareYear) : null;

                    const sales = await getSalesMetrics({ year: yearParam, month: monthParam, compareYear: compareParam });

                    if (sales.comparison) {
                        const comp = sales.comparison;
                        const isPosU = comp.diffUnits >= 0;
                        const isPosR = comp.diffRev >= 0;
                        return {
                            text: `**${userName}**, aquí tienes la comparativa de ventas **${comp.compareYear} vs ${comp.targetYear}**:\n\n` +
                                `• **Ventas en ${comp.targetYear}:** **${comp.targetTotalUnits} ventas** ($${formatUSD(comp.targetTotalRev)} USD)\n` +
                                `• **Ventas en ${comp.compareYear}:** **${comp.compareTotalUnits} ventas** ($${formatUSD(comp.compareTotalRev)} USD)\n` +
                                `• **Variación en Unidades:** **${isPosU ? '+' : ''}${comp.diffUnits} ventas** (${comp.percentUnits}%)\n` +
                                `• **Variación en Ingresos:** **${isPosR ? '+' : ''}$${formatUSD(comp.diffRev)} USD** (${comp.percentRev}%)\n\n` +
                                `Datos obtenidos de la auditoría de red de Sisprot en tiempo real.`,
                            isCard: true,
                            cardData: {
                                title: `Comparativa ${comp.compareYear} vs ${comp.targetYear}`,
                                value: `${comp.targetTotalUnits} Ventas`,
                                subtitle: `${comp.diffUnits >= 0 ? '+' : ''}${comp.diffUnits} vs ${comp.compareYear}`,
                                color: comp.diffUnits >= 0 ? "#2ecc71" : "#e74c3c",
                                stats: [
                                    { label: `Total ${comp.targetYear}`, value: `${comp.targetTotalUnits} unds | $${formatUSD(comp.targetTotalRev)}`, color: "#00d2ff" },
                                    { label: `Total ${comp.compareYear}`, value: `${comp.compareTotalUnits} unds | $${formatUSD(comp.compareTotalRev)}`, color: "#1d8cf8" },
                                    { label: "Crecimiento Unidades", value: `${comp.percentUnits}%`, color: isPosU ? "#2ecc71" : "#e74c3c" },
                                    { label: "Crecimiento Ingresos", value: `${comp.percentRev}%`, color: isPosR ? "#2ecc71" : "#e74c3c" }
                                ]
                            }
                        };
                    }

                    const mesesNombres = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

                    if (sales.monthDetail) {
                        const md = sales.monthDetail;
                        return {
                            text: `**${userName}**, en **${md.monthName} de ${sales.year}** registramos **${md.units} ventas** con una facturación generada de **$${formatUSD(md.revenueUSD)} USD**.\n\n` +
                                `El acumulado del año **${sales.year}** alcanza **${sales.totalUnits} ventas** ($${formatUSD(sales.totalRevenueUSD)} USD).`,
                            isCard: true,
                            cardData: {
                                title: `Ventas ${md.monthName} ${sales.year}`,
                                value: `${md.units} Ventas`,
                                subtitle: `$${formatUSD(md.revenueUSD)} USD facturados`,
                                color: "#00d2ff",
                                stats: [
                                    { label: "Acumulado Anual", value: `${sales.totalUnits} ventas`, color: "#3498db" },
                                    { label: "Ingreso Anual", value: `$${formatUSD(sales.totalRevenueUSD)}`, color: "#2ecc71" }
                                ]
                            }
                        };
                    }

                    const validMonths = sales.unitsMonthly.filter(v => v > 0);
                    let projection2026 = 0;
                    if (validMonths.length > 0) {
                        const totalActual = validMonths.reduce((a, b) => a + b, 0);
                        projection2026 = Math.round((totalActual / validMonths.length) * 12);
                    }

                    const q1 = sales.unitsMonthly.slice(0, 3).reduce((a, b) => a + b, 0);
                    const q2 = sales.unitsMonthly.slice(3, 6).reduce((a, b) => a + b, 0);
                    const q3 = sales.unitsMonthly.slice(6, 9).reduce((a, b) => a + b, 0);
                    const q4 = sales.unitsMonthly.slice(9, 12).reduce((a, b) => a + b, 0);

                    return {
                        text: `**${userName}**, aquí tienes el informe de **Ventas Globales para ${sales.year}**:\n\n` +
                            `• **Total de Ventas:** **${sales.totalUnits} activaciones** (transición de "Por instalar" a "Activo").\n` +
                            `• **Ingresos por Ventas:** **$${formatUSD(sales.totalRevenueUSD)} USD** generados.\n` +
                            (sales.year === "2026" ? `• **Proyección Estimada 2026:** **${projection2026} ventas** al cierre del año (basado en el promedio mensual).\n` : "") +
                            `• **Distribución Trimestral:**\n` +
                            `  - T1 (Ene-Mar): **${q1}** | T2 (Abr-Jun): **${q2}**\n` +
                            `  - T3 (Jul-Sep): **${q3}** | T4 (Oct-Dic): **${q4}**\n\n` +
                            `¿Deseas comparar estas cifras con otro año o consultar un mes específico?`,
                        isCard: true,
                        cardData: {
                            title: `Ventas Globales ${sales.year}`,
                            value: `${sales.totalUnits} Ventas`,
                            subtitle: `$${formatUSD(sales.totalRevenueUSD)} USD facturados`,
                            color: "#00d2ff",
                            stats: [
                                { label: "Proyección Cierre", value: projection2026 > 0 ? `${projection2026} ventas` : `${sales.totalUnits} ventas`, color: "#00d2ff" },
                                { label: "Trimestres T1 / T2", value: `${q1} | ${q2}`, color: "#3498db" },
                                { label: "Trimestres T3 / T4", value: `${q3} | ${q4}`, color: "#a855f7" },
                                { label: "Facturación Ventas", value: `$${formatUSD(sales.totalRevenueUSD)}`, color: "#2ecc71" }
                            ]
                        }
                    };
                } catch (err) {
                    console.error("Error en ANALISIS_VENTAS:", err);
                    return { text: `Lo siento ${userName}, hubo un problema al obtener los datos de ventas: ${err.message}`, isCard: false };
                }
            }

            case 'REACTIVADOS': {
                try {
                    const monthParam = parameters?.month !== undefined ? parameters.month : (parameters?.mes !== undefined ? parameters.mes : null);
                    const sectorParam = parameters?.urbanismo || parameters?.sector || null;
                    const react = await getReactivationMetrics({ month: monthParam, sector: sectorParam });

                    const mesesNombres = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
                    const monthLabel = monthParam !== null && monthParam >= 0 && monthParam < 12 ? ` del mes de **${mesesNombres[Number(monthParam)]}**` : ` en lo que va de **2026**`;
                    const sectorLabel = sectorParam ? ` en el sector **${sectorParam}**` : "";

                    let topSectoresText = "";
                    if (react.topSectores && react.topSectores.length > 0) {
                        topSectoresText = react.topSectores.map(s => `${s.name} (${s.count})`).join(", ");
                    }

                    const msgText = `**${userName}**, he consultado el servicio de auditoría de red de Sisprot para contratos reactivados${monthLabel}${sectorLabel}:\n\n` +
                        `• **Total Reactivados:** **${react.total} clientes** rescatados (transición 34 'Cancelado' ➔ 16 'Activo').\n` +
                        `• **Facturación Recuperada:** **$${formatUSD(react.totalRevenue)} USD** mensuales incorporados nuevamente a la cartera.\n` +
                        `• **Distribución por Tipo:** **${react.totalResidencial} Residenciales** (${react.percentResidencial}%) y **${react.totalPyme} Pymes** (${react.percentPyme}%).\n` +
                        (topSectoresText ? `• **Sectores con más reactivaciones:** ${topSectoresText}.\n` : "") +
                        `• **Regla de negocio aplicada:** Rango desde 01/01/2026, excluyendo cuentas internas de pruebas y empleados según normativa oficial.`;

                    const stats = [
                        { label: "💰 Ingreso Recuperado", value: `$${formatUSD(react.totalRevenue)}`, color: "#2ecc71" },
                        { label: "🏠 Residencial", value: `${react.totalResidencial} (${react.percentResidencial}%)`, color: "#00d2ff" },
                        { label: "🏢 Pyme", value: `${react.totalPyme} (${react.percentPyme}%)`, color: "#f39c12" }
                    ];

                    if (react.trends && react.trends.total) {
                        stats.push({ label: "📈 Tendencia", value: react.trends.total, color: "#a855f7" });
                    }

                    return {
                        text: msgText,
                        isCard: true,
                        cardData: {
                            title: "Control de Reactivados 2026",
                            value: `${react.total} Clientes`,
                            subtitle: `$${formatUSD(react.totalRevenue)} USD / mes recuperados`,
                            color: "#2ecc71",
                            stats,
                            dataset: react.items,
                            filtersText: [`Reactivados 2026`, monthLabel.replace(/\*/g, '').trim()]
                        }
                    };
                } catch (reactErr) {
                    console.error("Error REACTIVADOS:", reactErr);
                    return {
                        text: `Lo siento ${userName}, ocurrió un error al consultar los contratos reactivados: ${reactErr.message}`,
                        isCard: false
                    };
                }
            }

            case 'INGRESOS_RECUPERABLES': {
                try {
                    const metrics = getHealthAndOpportunityMetrics(clientes);
                    return {
                        text: `**${userName}**, de acuerdo a los datos de Sisprot BI:\n\n` +
                            `• **Oportunidad / Ingresos Recuperables:** **$${formatUSD(metrics.recuperable)} USD mensuales**.\n` +
                            `• **Población en riesgo:** Corresponde a **${metrics.totalSuspendidos} clientes** en estado **Suspendido** (ID 19).\n\n` +
                            `💡 **Regla de negocio:** Este monto representa la facturación mensual recurrente de clientes que mantienen contratos en la red pero tienen el servicio inhabilitado por morosidad. **No representa dinero cobrado**, sino ingresos potenciales a recuperar mediante gestión de cobranza.`,
                        isCard: true,
                        cardData: {
                            title: "Oportunidad de Recuperación",
                            value: `$${formatUSD(metrics.recuperable)} USD`,
                            subtitle: `${metrics.totalSuspendidos} clientes suspendidos`,
                            color: "#f39c12",
                            stats: [
                                { label: "Clientes Suspendidos", value: metrics.totalSuspendidos, color: "#f39c12" },
                                { label: "Cartera Total", value: metrics.totalCartera, color: "#00d2ff" },
                                { label: "Tasa de Mora", value: `${((metrics.totalSuspendidos / (metrics.totalCartera || 1)) * 100).toFixed(1)}%`, color: "#e74c3c" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al calcular ingresos recuperables: ${e.message}`, isCard: false };
                }
            }

            case 'FUGA_CAPITAL': {
                try {
                    const metrics = getHealthAndOpportunityMetrics(clientes);
                    return {
                        text: `**${userName}**, el análisis de bajas definitivas arroja lo siguiente:\n\n` +
                            `• **Fuga de Capital:** **$${formatUSD(metrics.fuga)} USD mensuales**.\n` +
                            `• **Clientes Cancelados:** **${metrics.totalCancelados} clientes** en estado **Cancelado** (ID 34).\n\n` +
                            `💡 **Impacto:** Esta cartera representa contratos desincorporados de la red. Para recuperarlos es necesario procesar una **Reactivación** de servicio formal.`,
                        isCard: true,
                        cardData: {
                            title: "Fuga de Capital (Bajas)",
                            value: `$${formatUSD(metrics.fuga)} USD`,
                            subtitle: `${metrics.totalCancelados} clientes cancelados`,
                            color: "#e74c3c",
                            stats: [
                                { label: "Clientes Cancelados", value: metrics.totalCancelados, color: "#e74c3c" },
                                { label: "Porcentaje de Fuga", value: `${((metrics.totalCancelados / (metrics.totalCartera || 1)) * 100).toFixed(1)}%`, color: "#e74c3c" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al calcular fuga de capital: ${e.message}`, isCard: false };
                }
            }

            case 'SALUD_CARTERA': {
                try {
                    const metrics = getHealthAndOpportunityMetrics(clientes);
                    return {
                        text: `**${userName}**, el índice de salud de cartera es del **${formatPercent(metrics.salud)}**:\n\n` +
                            `• **Clientes Activos:** **${metrics.totalActivos} clientes** al día disfrutando del servicio.\n` +
                            `• **Cartera Total Registrada:** **${metrics.totalCartera} clientes**.\n` +
                            `• **Clientes en Suspensión:** **${metrics.totalSuspendidos}** (${formatPercent((metrics.totalSuspendidos / (metrics.totalCartera || 1)) * 100)}).\n` +
                            `• **Clientes Cancelados:** **${metrics.totalCancelados}** (${formatPercent((metrics.totalCancelados / (metrics.totalCartera || 1)) * 100)}).`,
                        isCard: true,
                        cardData: {
                            title: "Salud de Cartera",
                            value: `${formatPercent(metrics.salud)}`,
                            subtitle: `${metrics.totalActivos} de ${metrics.totalCartera} activos`,
                            color: "#00d2ff",
                            stats: [
                                { label: "Activos", value: metrics.totalActivos, color: "#2ecc71" },
                                { label: "Suspendidos", value: metrics.totalSuspendidos, color: "#f39c12" },
                                { label: "Cancelados", value: metrics.totalCancelados, color: "#e74c3c" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al calcular salud de cartera: ${e.message}`, isCard: false };
                }
            }

            case 'ARPU_METRICA': {
                try {
                    const kpis = getExecutiveKpis(clientes, userRole);
                    return {
                        text: `**${userName}**, el **ARPU actual (Ticket Promedio)** en Sisprot BI es de **$${formatUSD(kpis.ticketPromedio)} USD** por cliente activo.\n\n` +
                            `• **Metodología oficial de cálculo:**\n` +
                            `  ARPU = Facturación Mensual Proyectada ($${formatUSD(kpis.ingresosTotales)} USD) / Total Clientes Activos (${kpis.activos}).\n` +
                            `• **Población considerada:** Clientes comerciales activos (Residencial y Pyme), excluyendo empleados y pruebas.`,
                        isCard: true,
                        cardData: {
                            title: "Ticket Promedio (ARPU)",
                            value: `$${formatUSD(kpis.ticketPromedio)} USD`,
                            subtitle: "Promedio mensual por cliente activo",
                            color: "#9b59b6",
                            stats: [
                                { label: "Facturación Proyectada", value: `$${formatUSD(kpis.ingresosTotales)}`, color: "#2ecc71" },
                                { label: "Clientes Activos", value: kpis.activos, color: "#00d2ff" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al calcular ARPU: ${e.message}`, isCard: false };
                }
            }

            case 'CHURN_METRICA': {
                try {
                    const kpis = getExecutiveKpis(clientes, userRole);
                    return {
                        text: `**${userName}**, la **Tasa de Baja (Churn Rate)** oficial registrada en el Panel Administrativo es del **${formatPercent(kpis.churnRate)}**.\n\n` +
                            `• **Fórmula oficial en Sisprot BI:**\n` +
                            `  Churn Rate = ((Suspendidos + Cancelados) / Total Cartera) * 100\n` +
                            `• **Valores considerados:**\n` +
                            `  - Suspendidos: **${kpis.suspendidos}** (${kpis.percentSuspendidos}%)\n` +
                            `  - Cancelados: **${kpis.cancelados}** (${kpis.percentCancelados}%)\n` +
                            `  - Total en Mora o Baja: **${kpis.suspendidos + kpis.cancelados} clientes** de un universo de **${kpis.totalClientes}**.`,
                        isCard: true,
                        cardData: {
                            title: "Tasa de Baja (Churn Rate)",
                            value: `${formatPercent(kpis.churnRate)}`,
                            subtitle: `${kpis.suspendidos + kpis.cancelados} de ${kpis.totalClientes} clientes`,
                            color: "#e67e22",
                            stats: [
                                { label: "Suspendidos", value: kpis.suspendidos, color: "#f39c12" },
                                { label: "Cancelados", value: kpis.cancelados, color: "#e74c3c" },
                                { label: "Total Cartera", value: kpis.totalClientes, color: "#00d2ff" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al calcular Churn Rate: ${e.message}`, isCard: false };
                }
            }

            case 'RECAUDACION_HISTORICA': {
                try {
                    const hist = await getHistoricalRevenueMetrics();
                    return {
                        text: `**${userName}**, la **recaudación histórica total acumulada** en Sisprot BI asciende a **$${formatUSD(hist.totalAccumulated)} USD** (registrada desde enero de 2025 hasta la fecha).\n\n` +
                            `• **Fuente:** Endpoint de estadísticas de ingresos agrupados por tipo de servicio y migración (\`/statistics/income/\`).\n` +
                            `• **Corte analizado:** Enero 2025 a la fecha actual.`,
                        isCard: true,
                        cardData: {
                            title: "Recaudación Total Acumulada",
                            value: `$${formatUSD(hist.totalAccumulated)} USD`,
                            subtitle: "Histórico consolidado en bancos y estadísticas",
                            color: "#2ecc71",
                            stats: [
                                { label: "Total Acumulado", value: `$${formatUSD(hist.totalAccumulated)}`, color: "#2ecc71" },
                                { label: "Meses Registrados", value: hist.chartLabels?.length || 0, color: "#00d2ff" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al consultar recaudación histórica: ${e.message}`, isCard: false };
                }
            }

            case 'RESUMEN_KPIS': {
                try {
                    const kpis = getExecutiveKpis(clientes, userRole);
                    const health = getHealthAndOpportunityMetrics(clientes);

                    const isAdmin = userRole === "admin";
                    const revText = isAdmin ? `• **Facturación Mensual Proyectada:** **$${formatUSD(kpis.ingresosTotales)} USD**\n• **ARPU (Ticket Promedio):** **$${formatUSD(kpis.ticketPromedio)} USD**\n` : "";

                    return {
                        text: `**${userName}**, aquí tienes el **Resumen Ejecutivo de Sisprot BI** con datos sincronizados:\n\n` +
                            `• **Cartera Total:** **${kpis.totalClientes} contratos**\n` +
                            `• **Clientes Activos:** **${kpis.activos}** (${kpis.percentActivos}% - Salud de Cartera)\n` +
                            `• **Suspendidos:** **${kpis.suspendidos}** (Oportunidad recuperable: **$${formatUSD(health.recuperable)} USD**)\n` +
                            `• **Cancelados:** **${kpis.cancelados}** (Fuga mensual: **$${formatUSD(health.fuga)} USD**)\n` +
                            `• **Tasa de Baja (Churn Rate):** **${formatPercent(kpis.churnRate)}**\n` +
                            revText +
                            `• **Top Sector:** **${kpis.topSectores[0]?.name || 'N/A'}** (${kpis.topSectores[0]?.count || 0} clientes activos).\n\n` +
                            `Consulta actualizada con la base de datos oficial de Sisprot BI.`,
                        isCard: true,
                        cardData: {
                            title: "Resumen Estratégico BI",
                            value: `${kpis.activos} Activos`,
                            subtitle: `${kpis.percentActivos}% de ${kpis.totalClientes} clientes`,
                            color: "#00d2ff",
                            stats: [
                                { label: "Suspendidos", value: kpis.suspendidos, color: "#f39c12" },
                                { label: "Cancelados", value: kpis.cancelados, color: "#e74c3c" },
                                { label: "Salud Cartera", value: `${formatPercent(kpis.saludCartera)}`, color: "#2ecc71" },
                                { label: "ARPU", value: isAdmin ? `$${formatUSD(kpis.ticketPromedio)}` : "Restringido", color: "#9b59b6" }
                            ]
                        }
                    };
                } catch (e) {
                    return { text: `Error al generar resumen de KPIs: ${e.message}`, isCard: false };
                }
            }

            case 'EXPLICACION_REGLA': {
                const health = getHealthAndOpportunityMetrics(clientes);
                return {
                    text: `**${userName}**, en Sisprot BI existen diferencias fundamentales entre los estados de cliente:\n\n` +
                        `• **Suspendido (ID 19):** El cliente mantiene su contrato y equipos instalados en la red, pero su servicio de internet ha sido cortado temporalmente por falta de pago o trámite operativo. Su valor se clasifica como **Oportunidad / Ingreso Recuperable** ($${formatUSD(health.recuperable)} USD) porque se reactiva de inmediato al liquidar el saldo pendiente.\n\n` +
                        `• **Cancelado (ID 34):** El contrato ha sido rescindido definitivamente de la cartera. Se cuantifica como **Fuga de Capital** ($${formatUSD(health.fuga)} USD). Para volver a contar con servicio debe pasar por un proceso formal de **Reactivación de Contrato** (auditoría 34 ➔ 16).\n\n` +
                        `• **Cálculo de Churn:** Para medir la deserción total de la cartera, Sisprot BI suma ambos estados sobre el total de clientes: \`((Suspendidos + Cancelados) / Total) * 100\`.`,
                    isCard: false
                };
            }

            case 'SECTOR_METRICAS': {
                const secName = parameters?.urbanismo || parameters?.sector || null;
                if (!secName) {
                    return { text: `¿De qué sector o urbanismo te gustaría consultar las métricas? Por ejemplo: El Macaro, Turmero, Saman Tarazonero, Pantin, etc.`, isCard: false };
                }

                const secDetail = getSectorClientsDetail(clientes, secName);
                if (!secDetail) {
                    return { text: `No encontré ningún sector o urbanismo que coincida con "${secName}". ¿Podrías verificar el nombre?`, isCard: false };
                }

                return {
                    text: `**${userName}**, métricas del sector **${secDetail.sectorName}** (${secDetail.parishName}):\n\n` +
                        `• **Total Contratos:** **${secDetail.total} clientes**\n` +
                        `• **Clientes Activos:** **${secDetail.activosCount}** ($${formatUSD(secDetail.facturacionActivos)} USD/mes en facturación)\n` +
                        `• **Suspendidos:** **${secDetail.suspendidosCount}** (Oportunidad recuperable: $${formatUSD(secDetail.ingresoRecuperable)} USD)\n` +
                        `• **Cancelados:** **${secDetail.canceladosCount}**\n` +
                        `• **Tasa de Salud Local:** ${formatPercent((secDetail.activosCount / secDetail.total) * 100)}`,
                    isCard: true,
                    cardData: {
                        title: secDetail.sectorName,
                        value: `${secDetail.activosCount} Activos`,
                        subtitle: `${secDetail.total} clientes en total | ${secDetail.parishName}`,
                        color: "#00d2ff",
                        stats: [
                            { label: "Facturación Activa", value: `$${formatUSD(secDetail.facturacionActivos)}`, color: "#2ecc71" },
                            { label: "Suspendidos", value: secDetail.suspendidosCount, color: "#f39c12" },
                            { label: "Cancelados", value: secDetail.canceladosCount, color: "#e74c3c" }
                        ],
                        dataset: secDetail.clients,
                        filtersText: [`Sector: ${secDetail.sectorName}`]
                    }
                };
            }

            case 'RANKING_SECTORES': {
                const kpis = getExecutiveKpis(clientes, userRole);
                const top5 = kpis.topSectores || [];

                const listText = top5.map((s, i) => `${i + 1}) **${s.name}**: **${s.count} clientes activos** ($${formatUSD(s.revenue)} USD facturados)`).join("\n");

                return {
                    text: `**${userName}**, los sectores con mayor facturación y presencia de clientes activos en Sisprot BI son:\n\n${listText}\n\n¿Deseas ver el detalle completo de alguno de estos sectores?`,
                    isCard: true,
                    cardData: {
                        title: "Top 5 Sectores por Facturación",
                        value: top5[0]?.name || "N/A",
                        subtitle: `${top5[0]?.count || 0} clientes activos ($${formatUSD(top5[0]?.revenue || 0)} USD)`,
                        color: "#00d2ff",
                        stats: top5.slice(0, 4).map(s => ({
                            label: s.name,
                            value: `${s.count} clis | $${formatUSD(s.revenue)}`,
                            color: "#2ecc71"
                        }))
                    }
                };
            }

            case 'TOP_URBANISMO': {
                const urbanismos = clientes.reduce((acc, curr) => {
                    if (curr.status_name === "Activo" || curr.status_name === "Suspendido") {
                        if (curr.sector_name) {
                            acc[curr.sector_name] = (acc[curr.sector_name] || 0) + 1;
                        }
                    }
                    return acc;
                }, {});

                let maxUrbanismo = "";
                let maxClientes = 0;
                for (const [urb, count] of Object.entries(urbanismos)) {
                    if (count > maxClientes) {
                        maxClientes = count;
                        maxUrbanismo = urb;
                    }
                }

                return {
                    text: `Mira ${userName}, el urbanismo o sector líder dominante actualmente es ** ${maxUrbanismo}**.`,
                    isCard: true,
                    cardData: {
                        title: "Urbanismo Principal",
                        value: maxUrbanismo,
                        subtitle: `${maxClientes} clientes aportados`,
                        color: "#3498db"
                    }
                };
            }



            case 'PLANES': {
                const req = message.toLowerCase(); // OpenAI no me dirá si filtró por activos/suspendidos en planes en este prompt base, pero aplicamos helper si dice 'activo'
                return getPlanesResponse(req, clientes);
            }

            case 'BUSCAR_CEDULA':
            case 'BUSCAR_CONTRATO': {
                const nroRaw = parameters?.contrato || parameters?.cedula || extractNumber(message);
                if (nroRaw) {
                    const nro = String(nroRaw);
                    const nroOnlyDigits = nro.replace(/\D/g, '');

                    // 1. Intentar Contrato EXACTO
                    let matches = clientes.filter(c => String(c.id) === nro);
                    let foundType = "contrato";

                    // 2. Si no hay contrato, intentar Cédula (Normalizada sin letras V, E, J...)
                    if (matches.length === 0) {
                        matches = clientes.filter(c => {
                            const dbCi = String(c.client_identification || '').replace(/\D/g, '');
                            return dbCi === nroOnlyDigits;
                        });
                        foundType = "cédula";
                    }

                    if (matches.length === 1) {
                        const cliente = matches[0];
                        return {
                            text: `¡Búsqueda Exitosa ${userName}! Este es el perfil encontrado por ** ${foundType} **: `,
                            isCard: true,
                            contextType: 'viewing_client',
                            cardData: {
                                title: cliente.client_name,
                                subtitle: `${cliente.sector_name} | #${cliente.id}`,
                                stats: [
                                    { label: "Estado", value: cliente.status_name },
                                    { label: "Plan", value: `${cliente.plan?.name} (${cliente.plan?.cost} US$)` },
                                    { label: "Teléfono", value: cliente.client_mobile || "N/A" },
                                    { label: "Ciclo", value: mapCycleValue(cliente.cycle, cliente) },
                                    { label: "IP/MAC", value: `${cliente.service_detail?.ip || "N/A"} / ${cliente.service_detail?.mac || "N/A"}` },
                                    { label: "Caja NAP", value: cliente.nap_box_name || "N/A" },
                                    { label: "Dirección", value: cliente.address || "N/A" },
                                    { label: "Cédula", value: cliente.client_identification }
                                ],
                                parameters: { contrato: cliente.id, cedula: cliente.client_identification },
                                savedDataset: [cliente], // Solo este cliente
                                filtersText: [foundType === "contrato" ? `Contrato: #${cliente.id}` : `Cédula: ${nro}`],
                                rawData: cliente
                            }
                        };
                    } else if (matches.length > 1) {
                        // Caso: Una cédula con varios contratos
                        const optionsList = matches.map((m, i) => `${i + 1}) **${m.client_name}** (Contrato: **#${m.id}**, Estatus: ${m.status_name}, Sector: ${m.sector_name})`).join("\n");
                        return {
                            text: `He encontrado **${matches.length} contratos** asociados a la cédula "${nro}". ¿Cuál de ellos deseas consultar?\n\n${optionsList}\n\nResponde con el número de la opción para ver el detalle.`,
                            isCard: false,
                            contextType: 'multi_client_clarification',
                            cardData: {
                                currentName: `Cédula ${nro}`,
                                currentMatches: matches,
                                confirmedClients: [],
                                pendingNames: []
                            }
                        };
                    } else {
                        registerUnansweredQuery(query, userName, currentPage);
                        return { text: `El sistema indica que el número **${nro}** no coincide con ningún Contrato o Cédula en nuestros registros.`, isCard: false };
                    }
                }
                return { text: "Clasifiqué que buscas un perfil, pero no logré detectar el número de identificación.", isCard: false };
            }

            case 'BUSCAR_NOMBRE': {
                let nombresReq = parameters?.nombres || (parameters?.nombre ? [parameters.nombre] : []);

                // Fallback local: si la IA identificó BUSCAR_NOMBRE pero no extrajo el parámetro,
                // o si el usuario respondió directamente con un nombre en el flujo de chat.
                if (nombresReq.length === 0 && message) {
                    let cleanQuery = message
                        .replace(/^(buscar|busca|consultar|consulta|dame la informacion de|dame informacion de|informacion de|datos de|ver el cliente|ver a|ver al cliente|el cliente|cliente)\s+/gi, "")
                        .trim();
                    if (cleanQuery.length >= 3) {
                        nombresReq = [cleanQuery];
                    }
                }

                if (nombresReq.length === 0) {
                    return { text: `Dime los nombres de los clientes que buscas ${userName}.`, isCard: false };
                }

                // Si hay un historial previo con clientes confirmados, los mantenemos
                let confirmedClients = [];
                if (history && history.length > 0) {
                    const lastBotMsg = history.slice().reverse().find(m => m.sender === 'bot' && m.cardData && m.cardData.confirmedClients);
                    if (lastBotMsg) confirmedClients = [...lastBotMsg.cardData.confirmedClients];
                }

                let pendingNames = [...nombresReq];
                let resolvedInThisStep = [];
                let currentAmbiguous = null;
                let currentMatches = [];

                while (pendingNames.length > 0) {
                    const nameRaw = pendingNames.shift();
                    let nameClean = normalizeText(nameRaw)
                        .replace(/^(del\s+cliente|el\s+cliente|cliente|datos\s+de|datos\s+del|la\s+informacion\s+de)\s+/g, "")
                        .trim();

                    if (!nameClean || nameClean.length < 3) continue;

                    // Evitar procesar el mismo registro si ya está confirmado
                    const alreadyResolvedIds = resolvedInThisStep.map(c => c.id);
                    let matches = clientes.filter(c => normalizeText(c.client_name).includes(nameClean) && !alreadyResolvedIds.includes(c.id));

                    if (matches.length === 0 && nameClean.split(" ").length > 1) {
                        const words = nameClean.split(" ");
                        matches = clientes.filter(c => {
                            const dbName = normalizeText(c.client_name);
                            return words.every(w => dbName.includes(w)) && !alreadyResolvedIds.includes(c.id);
                        });
                    }

                    if (matches.length === 1) {
                        resolvedInThisStep.push(matches[0]);
                    } else if (matches.length > 1) {
                        currentAmbiguous = nameRaw;
                        currentMatches = matches;
                        break;
                    }
                }

                const allConfirmed = [...confirmedClients, ...resolvedInThisStep];

                if (currentAmbiguous) {
                    const optionsList = currentMatches.map((m, i) => `${i + 1}) **${m.client_name}** (Contrato: **#${m.id}**, Estatus: ${m.status_name}, Sector: ${m.sector_name})`).join("\n");
                    const introResolved = resolvedInThisStep.length > 0 ? `He agregado a ${resolvedInThisStep.map(c => c.client_name).join(", ")}. \n\n` : "";

                    return {
                        text: `${introResolved}He encontrado **${currentMatches.length} contratos** asociados a "${currentAmbiguous}". ¿Cuál de ellos deseas consultar?\n\n${optionsList}\n\nResponde con el número de la opción (1, 2, 3...) para ver el perfil detallado.`,
                        isCard: false,
                        contextType: 'multi_client_clarification',
                        cardData: {
                            pendingNames: pendingNames,
                            confirmedClients: allConfirmed,
                            currentName: currentAmbiguous,
                            currentMatches: currentMatches
                        }
                    };
                }
                else if (allConfirmed.length > 0) {
                    const confirmedList = allConfirmed.map(c => `- ${c.client_name} (#${c.id})`).join("\n");
                    const title = nombresReq.length > 1 ? "Clientes encontrados" : "Cliente encontrado";

                    // Si solo era un nombre y se resolvió directo, mostramos su card pero con opción a excel
                    if (nombresReq.length === 1 && allConfirmed.length === 1) {
                        const cliente = allConfirmed[0];
                        return {
                            text: `He encontrado a **${cliente.client_name}**. ¿Deseas buscar a alguien más o **generamos el Excel** con sus datos?`,
                            isCard: true,
                            contextType: 'multi_client_confirmed',
                            cardData: {
                                title: cliente.client_name,
                                subtitle: `#${cliente.id} | ${cliente.sector_name}`,
                                stats: [
                                    { label: "Estado", value: cliente.status_name },
                                    { label: "Plan", value: `${cliente.plan?.name} ($${cliente.plan?.cost})` },
                                    { label: "Teléfono", value: cliente.client_mobile || "N/A" },
                                    { label: "Ciclo", value: mapCycleValue(cliente.cycle, cliente) },
                                    { label: "IP/MAC", value: `${cliente.service_detail?.ip || "N/A"} / ${cliente.service_detail?.mac || "N/A"}` },
                                    { label: "Caja NAP", value: cliente.nap_box_name || "N/A" },
                                    { label: "Dirección", value: cliente.address || "N/A" },
                                    { label: "Cédula", value: cliente.client_identification }
                                ],
                                confirmedClients: allConfirmed,
                                rawData: cliente,
                                savedDataset: [cliente], // Solo este cliente
                                filtersText: [`Nombre: ${cliente.client_name}`]
                            }
                        };
                    }

                    return {
                        text: `He preparado la lista con los clientes encontrados:\n\n${confirmedList}\n\n¿Deseas buscar más nombres o **procedemos con el Excel**?`,
                        isCard: false,
                        contextType: 'multi_client_confirmed',
                        cardData: {
                            confirmedClients: allConfirmed
                        }
                    };
                }

                registerUnansweredQuery(query, userName, currentPage);
                return { text: `Lo siento ${userName}, no encontré ningún cliente que coincida con esos nombres.`, isCard: false };
            }

            case 'BUSQUEDA_VAGA':
                return {
                    text: `Por supuesto ${userName}, dime el nombre, apellido, o el número de contrato del cliente que necesitas consultar.`,
                    isCard: false
                };

            case 'SEGUIMIENTO_CLIENTE': {
                // OpenAI notifica que es una pregunta de seguimiento de informacion sobre un cliente recien visto.
                // Buscamos hacia atrás en el history el objeto rawData inyectado.
                let rawDataTarget = null;
                for (let i = history.length - 1; i >= 0; i--) {
                    if (history[i].cardData && history[i].cardData.rawData) {
                        rawDataTarget = history[i].cardData.rawData;
                        break;
                    }
                }

                if (!rawDataTarget) {
                    // Intento de rescate de contexto desde confirmedClients si existe
                    for (let i = history.length - 1; i >= 0; i--) {
                        if (history[i].cardData?.confirmedClients?.length > 0) {
                            rawDataTarget = history[i].cardData.confirmedClients[history[i].cardData.confirmedClients.length - 1];
                            break;
                        }
                    }
                }

                if (!rawDataTarget) {
                    return { text: "Me pides un dato adicional, pero he perdido el hilo del cliente que estábamos analizando. ¿Me recuerdas su nombre o número?", isCard: false };
                }

                const accion = parameters?.accion;
                // Caso especial: Ver el perfil o detalle completo
                if (accion === 'perfil' || accion === 'detalle' || query.includes("detalle") || query.includes("perfil") || query.includes("vuelve a mostrar")) {
                    return {
                        text: `¡Claro ${userName}! Aquí tienes de nuevo el perfil detallado de **${rawDataTarget.client_name}**:`,
                        isCard: true,
                        contextType: 'viewing_client',
                        cardData: {
                            title: rawDataTarget.client_name,
                            subtitle: `${rawDataTarget.sector_name} | #${rawDataTarget.id}`,
                            stats: [
                                { label: "Estado", value: rawDataTarget.status_name },
                                { label: "Plan", value: `${rawDataTarget.plan?.name} (${rawDataTarget.plan?.cost} US$)` },
                                { label: "Teléfono", value: rawDataTarget.client_mobile || "N/A" },
                                { label: "Ciclo", value: mapCycleValue(rawDataTarget.cycle, rawDataTarget) },
                                { label: "IP/MAC", value: `${rawDataTarget.service_detail?.ip || "N/A"} / ${rawDataTarget.service_detail?.mac || "N/A"}` },
                                { label: "Caja NAP", value: rawDataTarget.nap_box_name || "N/A" },
                                { label: "Dirección", value: rawDataTarget.address || "N/A" },
                                { label: "Cédula", value: rawDataTarget.client_identification }
                            ],
                            rawData: rawDataTarget,
                            savedDataset: [rawDataTarget],
                            filtersText: [`Contrato: #${rawDataTarget.id}`]
                        }
                    };
                }
                if (accion === 'direccion') {
                    const dir = rawDataTarget.address || rawDataTarget.direction || 'No registrada en sistema';
                    const detail = rawDataTarget.direction_detail ? ', ' + rawDataTarget.direction_detail : '';
                    return {
                        text: `La ubicación registrada en el expediente de ** ${rawDataTarget.client_name}** es: \n\n📍 ${dir}${detail} \n(Urbanismo: ${rawDataTarget.sector_name})`,
                        isCard: false,
                        contextType: 'viewing_client',
                        cardData: { rawData: rawDataTarget }
                    };
                }

                if (accion === 'deuda') {
                    return {
                        text: `No tengo información sobre la deuda específica de este cliente por motivos de seguridad. 🛑\n\nEn cambio, el ** total de ingresos ** de la empresa sí lo conozco. ¡Puedes preguntarme por eso si deseas!`,
                        isCard: false,
                        contextType: 'viewing_client',
                        cardData: { rawData: rawDataTarget }
                    };
                }

                if (accion === 'ciclo') {
                    return {
                        text: `El ciclo de facturación asignado a ** ${rawDataTarget.client_name}** es: \n\n🗓️ ** ${getCycleLabel(rawDataTarget.cycle)}** `,
                        isCard: false,
                        contextType: 'viewing_client',
                        cardData: { rawData: rawDataTarget }
                    };
                }

                if (accion === 'telefono') {
                    return {
                        text: `Si deseas comunicarte, el contacto asignado a ** ${rawDataTarget.client_name}** es: \n\n📱 ** ${rawDataTarget.client_mobile || 'No posee o es inválido'}** `,
                        isCard: false,
                        contextType: 'viewing_client',
                        cardData: { rawData: rawDataTarget }
                    };
                }

                if (accion === 'red') {
                    return {
                        text: `Parámetros de Networking de ** ${rawDataTarget.client_name}**: \n\n🌐 IP: ${rawDataTarget.ip_address || 'Asignación Dinamica/NA'} \n💻 MAC: ${rawDataTarget.mac_address || 'N/A'} `,
                        isCard: false,
                        contextType: 'viewing_client',
                        cardData: { rawData: rawDataTarget }
                    };
                }

                if (accion === 'plan') {
                    return {
                        text: `El contrato comercial de ** ${rawDataTarget.client_name}** está sujeto al siguiente paquete: \n\n📦 Plan: ** ${rawDataTarget.plan?.name || 'Vago/Ninguno'}**\n💳 Costo Mensual: ** $${rawDataTarget.plan?.cost || 0}** `,
                        isCard: false,
                        contextType: 'viewing_client',
                        cardData: { rawData: rawDataTarget }
                    };
                }

                // Por si acaso accion es rara que envia OpenAI
                return { text: "No estoy seguro de qué métrica específica pides de este cliente. Puedes preguntarme por su dirección, número de contacto, ciclo de facturación o datos de red.", isCard: false, contextType: 'viewing_client', cardData: { rawData: rawDataTarget } };
            }

            case 'AMBIGUEDAD_METRICA': {
                return {
                    text: `He detectado que te refieres a un grupo específico de clientes, pero ¿qué te gustaría saber de ellos?\n\n` +
                        `🔹 ¿El **Total de Clientes**?\n` +
                        `🔹 ¿Los **Ingresos** proyectados?\n` +
                        `🔹 ¿O prefieres ver **Ambos** datos?`,
                    isCard: false,
                    contextType: 'clarify_metric',
                    cardData: {
                        periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                        savedParameters: parameters
                    }
                };
            }

            case 'AMBIGUEDAD_INGRESOS': {
                return {
                    text: `He detectado tu consulta sobre ingresos ${userName}. ¿A qué tipo de dato te refieres específicamente?\n\n` +
                        `🔹 **Facturación Proyectada**: Suma de los planes (Activos/Suspendidos).\n` +
                        `🔹 **Recaudación Real**: Cobros efectivos en los bancos (BNC, BDV, etc.).`,
                    isCard: false,
                    contextType: 'clarify_revenue_type', // Nuevo tipo para botones
                    cardData: {
                        periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                        savedParameters: parameters
                    }
                };
            }

            case 'DATA_MAESTRA': {
                const { filtered, appliedTexts } = getFilteredDataset(clientes, { dataMaestra: true }, query);

                // Conteo por estados para el resumen visual
                const counts = filtered.reduce((acc, c) => {
                    const st = c.status_name || 'Otros';
                    acc[st] = (acc[st] || 0) + 1;
                    return acc;
                }, {});

                const formatCurrencyLoc = (val) => `$${parseFloat(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
                const calculateRevenue = (subset) => subset.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);

                const stats = [
                    { label: "Activos", value: `${counts.Activo || 0} (${formatCurrencyLoc(calculateRevenue(filtered.filter(c => c.status_name === "Activo")))})`, color: "#2ecc71" },
                    { label: "Suspendidos", value: `${counts.Suspendido || 0} (${formatCurrencyLoc(calculateRevenue(filtered.filter(c => c.status_name === "Suspendido")))})`, color: "#f1c40f" },
                    { label: "Cancelados", value: `${counts.Cancelado || 0}`, color: "#e74c3c" },
                    { label: "Universo Total", value: filtered.length, color: "#3498db" },
                    { label: "Monto Proyectado", value: formatCurrencyLoc(calculateRevenue(filtered)), color: "#9b59b6" }
                ];

                return {
                    text: `¡Entendido ${userName}! Aquí tienes el reporte de la **Data Maestra** (Universo Total). He incluido todos los estados, tipos de clientes, ciclos y tecnologías.\n\n¿Deseas descargar el **archivo Excel completo** para un análisis más profundo?`,
                    isCard: true,
                    offerExcel: true,
                    cardData: {
                        title: "Reporte: Data Maestra",
                        value: filtered.length,
                        subtitle: "Universo total de clientes",
                        color: "#9b59b6",
                        stats: stats,
                        savedDataset: filtered,
                        filtersText: ["Universo Total (Data Maestra)"],
                        parameters: { dataMaestra: true }
                    }
                };
            }

            case 'AMBOS_METRICAS': {
                const { filtered, appliedTexts } = getFilteredDataset(clientes, parameters, query);

                // Cálculos unificados (Mejora solicitada: mostrar en mismo renglón)
                const calculateRevenue = (subset) => subset.reduce((acc, curr) => acc + parseFloat(curr.plan?.cost || 0), 0);
                const formatVal = (count, rev) => `${count} (${formatCurrency(rev)})`;

                const finalStats = [];
                const tipoParamsAmb = Array.isArray(parameters?.tipo) ? parameters.tipo : (parameters?.tipo ? [parameters.tipo] : []);

                if (tipoParamsAmb.length > 1) {
                    tipoParamsAmb.forEach(t => {
                        const subset = filtered.filter(c => normalizeText(c.client_subdivision || c.client_type_name || '').includes(normalizeText(t)));
                        const revenue = calculateRevenue(subset);

                        let color = "#bdc3c7";
                        const tNorm = normalizeText(t);
                        if (tNorm.includes("pyme")) color = "#9b59b6";
                        else if (tNorm.includes("residencial")) color = "#3498db";

                        finalStats.push({
                            label: `Tipo: ${t.charAt(0).toUpperCase() + t.slice(1).toLowerCase()}`,
                            value: formatVal(subset.length, revenue),
                            color
                        });
                    });
                } else {
                    // Si no hay tipos, mostramos desglose por estado con sus montos reales
                    const statusList = Array.isArray(parameters?.status) ? parameters.status : ["Activo", "Suspendido", "Cancelado"];
                    statusList.forEach(s => {
                        const subset = filtered.filter(c => normalizeText(c.status_name).includes(normalizeText(s)));
                        if (subset.length > 0 || parameters?.status) {
                            let color = "#bdc3c7";
                            const sNorm = normalizeText(s);
                            if (sNorm.includes("activo")) color = "#2ecc71";
                            else if (sNorm.includes("suspendido")) color = "#f1c40f";
                            else if (sNorm.includes("cancelado")) color = "#e74c3c";

                            finalStats.push({ label: s, value: formatVal(subset.length, calculateRevenue(subset)), color });
                        }
                    });
                }

                const totalRev = calculateRevenue(filtered);
                finalStats.push({ label: "Total Proyectado", value: formatCurrency(totalRev), color: "#3498db" });

                return {
                    text: `He procesado el resumen estratégico para la reunión con los filtros indicados: \n(${appliedTexts.join(', ')})\n\n**Los detalles por urbanismo están listos para ser exportados al Excel.**`,
                    isCard: true,
                    cardData: {
                        periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                        title: dataLabel.startsWith("Hoy") ? "Resumen de Selección" : `Resumen: ${dataLabel}`,
                        stats: finalStats,
                        color: "#9b59b6",
                        parameters: parameters,
                        savedDataset: filtered,
                        filtersText: appliedTexts
                    }
                };
            }

            case 'GENERAR_EXCEL': {
                // Buscamos si el último mensaje tenía un dataset relevante (contexto)
                let targetDataset = null;
                let targetFilters = null;
                let targetParams = parameters;

                if (history && history.length >= 2) {
                    const lastBot = history[history.length - 2];
                    if (lastBot.sender === 'bot' && lastBot.cardData) {
                        if (lastBot.cardData.savedDataset || lastBot.cardData.dataset) {
                            targetDataset = lastBot.cardData.savedDataset || lastBot.cardData.dataset;
                            targetFilters = lastBot.cardData.filtersText;
                            targetParams = lastBot.cardData.parameters || parameters;
                        } else if (lastBot.cardData.confirmedClients && lastBot.cardData.confirmedClients.length > 0) {
                            targetDataset = lastBot.cardData.confirmedClients;
                            targetFilters = ["Lista Personalizada"];
                        } else if (lastBot.cardData.rawData) {
                            targetDataset = [lastBot.cardData.rawData];
                            targetFilters = [`Cliente: ${lastBot.cardData.rawData.client_name}`];
                        }
                    }
                }

                const { filtered, appliedTexts } = targetDataset
                    ? { filtered: targetDataset, appliedTexts: targetFilters }
                    : getFilteredDataset(clientes, targetParams, query);

                const reportType = parameters?.reportType || 'general';
                const reportName = reportType === 'operations' ? 'Operaciones (Seguimiento)' : 'General';
                const currentSource = dataLabel.startsWith("Hoy") ? "" : ` de **${dataLabel}**`;
                const filtersMsg = appliedTexts.join(', ') || (currentSource ? `Toda la data` : 'Global');

                let responseText = "";
                if (reportType === 'operations') {
                    responseText = `¡Entendido **${userName}**! He preparado el **Excel de Operaciones** con los datos${currentSource} para: **${filtersMsg}**.`;
                } else {
                    responseText = `¡Entendido **${userName}**! He preparado el **Excel General** con los datos${currentSource} de: **${filtersMsg}**. \n\n¿Deseas descargarlo ahora o prefieres que incluya alguna columna específica al principio?`;
                }

                return {
                    text: responseText,
                    isCard: true,
                    contextType: 'excel_ready',
                    cardData: {
                        periodPreference: isTodayQuery ? "Hoy" : yesterdayLabel,
                        title: `Excel ${reportName} listo`,
                        subtitle: appliedTexts.join(" | "),
                        color: "#27ae60",
                        parameters: { ...targetParams, reportType },
                        savedDataset: filtered,
                        filtersText: appliedTexts,
                        reportType: reportType
                    }
                };
            }

            // ── NUEVOS INTENTS: PLAN DE BANCOS, CUENTAS RECAUDADORAS Y PROCEDIMIENTO SGF ──
            case 'CUENTAS_RECAUDADORAS': {
                try {
                    const parsedDates = parseSpanishDateRange(message, parameters);
                    const hasExplicitDate = parsedDates.isExplicit === true;

                    let sDate = parsedDates.startDate;
                    let eDate = parsedDates.endDate;

                    if (!hasExplicitDate) {
                        const nowLocal = new Date();
                        const firstDay = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), 1);
                        sDate = firstDay.toLocaleDateString('en-CA');
                        eDate = nowLocal.toLocaleDateString('en-CA');
                    }

                    const [payRes, movRes] = await Promise.allSettled([
                        fetchBankPayments(null, null, sDate, eDate),
                        getBankMovementsSummary(sDate, eDate)
                    ]);
                    const payments = payRes.status === 'fulfilled' ? payRes.value.payments : [];
                    const movSummary = movRes.status === 'fulfilled' ? movRes.value : null;

                    const movByLast4 = {};
                    if (movSummary?.byAccount) {
                        movSummary.byAccount.forEach(a => {
                            movByLast4[String(a.last4)] = a;
                        });
                    }

                    // Agrupar cobros registrados por banco
                    const bankTotals = {};
                    payments.forEach(p => {
                        const bName = (p.bank_name || '').toUpperCase();
                        let key = 'OTRO';
                        if (bName.includes('CREDITO') || bName.includes('BNC')) key = 'BNC';
                        else if (bName.includes('PROVINCIAL') || bName.includes('BBVA')) key = 'PROVINCIAL';
                        else if (bName.includes('BANPLUS')) key = 'BANPLUS';
                        else if (bName.includes('CARIBE') || bName.includes('BANCARIBE')) key = 'BANCARIBE';
                        else if (bName.includes('VENEZUELA') || bName.includes('BDV')) key = 'BDV';
                        else if (bName.includes('BANESCO')) key = 'BANESCO';
                        else if (bName.includes('MERCANTIL')) key = 'MERCANTIL';

                        if (!bankTotals[key]) bankTotals[key] = { usd: 0, bs: 0, count: 0 };
                        bankTotals[key].usd += parseFloat(p.amount_data?.amount_usd || 0);
                        bankTotals[key].bs += parseFloat(p.amount_data?.amount_bs || 0);
                        bankTotals[key].count++;
                    });

                    const totalUsd = payments.reduce((s, p) => s + parseFloat(p.amount_data?.amount_usd || 0), 0);
                    const totalBs = payments.reduce((s, p) => s + parseFloat(p.amount_data?.amount_bs || 0), 0);
                    const totalPagos = payments.length;

                    const formatOptions = { day: 'numeric', month: 'long', year: 'numeric' };
                    const startLabel = new Date(sDate + 'T12:00:00').toLocaleDateString('es-VE', formatOptions);
                    const endLabel = new Date(eDate + 'T12:00:00').toLocaleDateString('es-VE', formatOptions);
                    const labelPeriodo = (sDate === eDate)
                        ? `el **${startLabel}**`
                        : `del **${startLabel}** al **${endLabel}**`;

                    const bncData = bankTotals['BNC'] || { usd: 0, bs: 0, count: 0 };
                    const provData = bankTotals['PROVINCIAL'] || { usd: 0, bs: 0, count: 0 };
                    const banplusData = bankTotals['BANPLUS'] || { usd: 0, bs: 0, count: 0 };
                    const caribeData = bankTotals['BANCARIBE'] || { usd: 0, bs: 0, count: 0 };

                    const fmtMovBs = (l4) => {
                        const m = movByLast4[l4];
                        if (!m) return 'Sin extracto aún';
                        return `Bs ${m.incomeBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${m.incomeCount} movs)`;
                    };

                    let fallbackRec = `Las **5 cuentas recaudadoras autorizadas** según el Plan de Bancos SGF V6 registran ${labelPeriodo} un total de **$${formatUSD(totalUsd)} USD** (**${totalPagos}** cobros confirmados):\n\n`;
                    fallbackRec += `| Banco | Cuenta | Rol | Cobros USD | Cobros Bs | Acreditado en Extracto |\n`;
                    fallbackRec += `| :--- | :---: | :--- | :---: | :---: | :---: |\n`;
                    fallbackRec += `| 🏦 **BNC** | \`...3732\` | Recaudadora Principal | **$${formatUSD(bncData.usd)}** | Bs ${bncData.bs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | ${fmtMovBs('3732')} |\n`;
                    fallbackRec += `| 💳 **BNC Taquilla** | \`...2731\` | Híbrida POS / Débito | *(Incluido en BNC)* | — | ${fmtMovBs('2731')} |\n`;
                    fallbackRec += `| 🏦 **Provincial** | \`...4588\` | Recaudadora Clientes | **$${formatUSD(provData.usd)}** | Bs ${provData.bs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | ${fmtMovBs('4588')} |\n`;
                    fallbackRec += `| 🏦 **Banplus** | \`...6895\` | Recaudadora Clientes | **$${formatUSD(banplusData.usd)}** | Bs ${banplusData.bs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | ${fmtMovBs('6895')} |\n`;
                    fallbackRec += `| 🌐 **Bancaribe** | \`...9957\` | Híbrida Instalaciones | **$${formatUSD(caribeData.usd)}** | Bs ${caribeData.bs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | ${fmtMovBs('9957')} |\n\n`;
                    fallbackRec += `Recuerda que **BNC ...9469** (Nómina) y **BDV ...9572** (Tributos) tienen estrictamente prohibido recibir cobros de clientes.`;

                    const responseText = await narrateWithAI(message, userName, {
                        periodo: `${sDate} al ${eDate}`,
                        totalUsd,
                        totalBs,
                        totalPagos,
                        bncPrincipal3732: { ...bncData, movimientosBs: movByLast4['3732']?.incomeBs || 0 },
                        bncPos2731: { movimientosBs: movByLast4['2731']?.incomeBs || 0, movimientos: movByLast4['2731']?.incomeCount || 0 },
                        provincial4588: { ...provData, movimientosBs: movByLast4['4588']?.incomeBs || 0 },
                        banplus6895: { ...banplusData, movimientosBs: movByLast4['6895']?.incomeBs || 0 },
                        bancaribe9957: { ...caribeData, movimientosBs: movByLast4['9957']?.incomeBs || 0 }
                    }, fallbackRec, history, { preserveMarkdownTable: true });

                    const stats = [
                        { label: '💰 Total Recaudado', value: `$${formatUSD(totalUsd)} USD`, color: '#2ecc71' },
                        { label: '🏦 BNC Principal (3732)', value: `$${formatUSD(bncData.usd)}`, color: '#3498db' },
                        { label: '🏛️ Provincial (4588)', value: `$${formatUSD(provData.usd)}`, color: '#16a085' },
                        { label: '⚡ Banplus (6895)', value: `$${formatUSD(banplusData.usd)}`, color: '#e67e22' }
                    ];

                    return {
                        text: responseText,
                        isCard: true,
                        cardData: {
                            title: '🏦 Cuentas Recaudadoras Oficiales (SGF V6)',
                            value: `$${formatUSD(totalUsd)} USD`,
                            subtitle: `Recaudación registrada ${labelPeriodo.replace(/\*\*/g, '')} · 5 Cuentas Autorizadas`,
                            color: '#27ae60',
                            stats
                        }
                    };
                } catch (errRecaudadoras) {
                    console.error('Error CUENTAS_RECAUDADORAS:', errRecaudadoras);
                    return {
                        text: `Disculpa ${userName}, ocurrió un error al consultar las cuentas recaudadoras: ${errRecaudadoras.message}.`,
                        isCard: false
                    };
                }
            }

            case 'MOVIMIENTOS_BANCARIOS': {
                try {
                    const parsedDates = parseSpanishDateRange(message, parameters);
                    const hasExplicitDate = parsedDates.isExplicit === true;

                    let sDate = parsedDates.startDate;
                    let eDate = parsedDates.endDate;

                    if (!hasExplicitDate) {
                        const nowLocal = new Date();
                        const firstDay = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), 1);
                        sDate = firstDay.toLocaleDateString('en-CA');
                        eDate = nowLocal.toLocaleDateString('en-CA');
                    }

                    const summary = await getBankMovementsSummary(sDate, eDate);

                    const formatOptions = { day: 'numeric', month: 'long', year: 'numeric' };
                    const startLabel = new Date(sDate + 'T12:00:00').toLocaleDateString('es-VE', formatOptions);
                    const endLabel = new Date(eDate + 'T12:00:00').toLocaleDateString('es-VE', formatOptions);
                    const labelPeriodo = (sDate === eDate)
                        ? `el **${startLabel}**`
                        : `del **${startLabel}** al **${endLabel}**`;

                    if (summary.totalMovements === 0) {
                        if (hasExplicitDate) {
                            return {
                                text: `**${userName}**, no encontré movimientos bancarios registrados ${labelPeriodo} en los extractos de Tesorería.\n\n¿De qué fecha o período te gustaría consultar la información? Puedes indicarme por ejemplo:\n- 📅 **"Movimientos de este mes"** (noviembre de 2026)\n- 📆 **"Ingresos de la semana pasada"**\n- 📌 O una fecha específica como **"15 de noviembre"**.`,
                                isCard: false
                            };
                        } else {
                            return {
                                text: `**${userName}**, no encontré movimientos bancarios registrados en los extractos de Tesorería para el período actual.\n\n¿De qué fecha o período deseas consultar los movimientos? Puedes decirme por ejemplo: **"movimientos de este mes"**, **"ingresos de la semana pasada"** o indicarme una fecha específica.`,
                                isCard: false
                            };
                        }
                    }

                    let fallbackMov = `Resumen de extractos bancarios ${labelPeriodo}:\n\n`;
                    fallbackMov += `| Banco | Cuenta | Ingresos (Bs.) | Egresos (Bs.) | Flujo Neto (Bs.) | Ops | Por identificar |\n`;
                    fallbackMov += `| :--- | :---: | :---: | :---: | :---: | :---: | :---: |\n`;

                    summary.byAccount.forEach(acc => {
                        const netAccount = acc.incomeBs - acc.expenseBs;
                        const netSign = netAccount >= 0 ? '+' : '';
                        const opsDetail = `${acc.totalTransactions} (${acc.incomeCount}↓ / ${acc.expenseCount}↑)`;
                        fallbackMov += `| **${acc.banco}** | \`...${acc.last4}\` | Bs ${acc.incomeBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | Bs ${acc.expenseBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | **${netSign}Bs ${netAccount.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** | ${opsDetail} | ${acc.unusedCount > 0 ? `⚠️ **${acc.unusedCount}**` : '0'} |\n`;
                    });

                    const netSignTotal = summary.netFlowBs >= 0 ? '+' : '';
                    fallbackMov += `\n- **Ingresos totales:** Bs ${summary.totalIncomeBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${summary.totalIncomeCount} movimientos)\n`;
                    fallbackMov += `- **Egresos totales:** Bs ${summary.totalExpenseBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${summary.totalExpenseCount} movimientos)\n`;
                    fallbackMov += `- **Flujo neto:** **${netSignTotal}Bs ${summary.netFlowBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**\n`;
                    fallbackMov += `- **Depósitos pendientes por identificar:** **${summary.totalUnusedCount}** por aplicar a la cuenta transitoria \`2.1.04.01.004\`.`;

                    const responseText = await narrateWithAI(message, userName, {
                        periodo: `${sDate} al ${eDate}`,
                        resumen: {
                            totalIngresosBs: summary.totalIncomeBs,
                            totalEgresosBs: summary.totalExpenseBs,
                            flujoNetoBs: summary.netFlowBs,
                            totalMovimientos: summary.totalMovements,
                            pendientesPorIdentificar: summary.totalUnusedCount
                        },
                        cuentas: summary.byAccount.map(a => ({
                            banco: a.banco,
                            last4: a.last4,
                            rol: a.rol,
                            ingresosBs: a.incomeBs,
                            egresosBs: a.expenseBs,
                            pendientes: a.unusedCount
                        }))
                    }, fallbackMov, history, { preserveMarkdownTable: true });

                    const stats = [
                        { label: '📥 Ingresos Totales', value: `Bs ${summary.totalIncomeBs.toLocaleString('es-VE', { maximumFractionDigits: 0 })} (${summary.totalIncomeCount} movs)`, color: '#2ecc71' },
                        { label: '📤 Egresos Totales', value: `Bs ${summary.totalExpenseBs.toLocaleString('es-VE', { maximumFractionDigits: 0 })} (${summary.totalExpenseCount} movs)`, color: '#e74c3c' },
                        { label: '⚖️ Flujo Neto', value: `Bs ${summary.netFlowBs.toLocaleString('es-VE', { maximumFractionDigits: 0 })}`, color: summary.netFlowBs >= 0 ? '#3498db' : '#e67e22' },
                        { label: '🔍 Por Identificar', value: `${summary.totalUnusedCount} pagos`, color: '#f39c12' }
                    ];

                    return {
                        text: responseText,
                        isCard: true,
                        cardData: {
                            title: '📑 Movimientos Bancarios (Extractos Oficiales)',
                            value: `Bs ${summary.totalIncomeBs.toLocaleString('es-VE', { maximumFractionDigits: 0 })}`,
                            subtitle: `${summary.totalMovements} Movimientos (${summary.totalIncomeCount} Ingresos · ${summary.totalExpenseCount} Egresos) ${labelPeriodo.replace(/\*\*/g, '')}`,
                            color: '#3498db',
                            stats
                        }
                    };
                } catch (errMov) {
                    console.error('Error MOVIMIENTOS_BANCARIOS:', errMov);
                    return {
                        text: `Disculpa ${userName}, ocurrió un error al consultar los movimientos bancarios: ${errMov.message}.`,
                        isCard: false
                    };
                }
            }

            case 'PLAN_DE_BANCOS': {
                const qPlan = normalizeText(message);
                const recaudadoras = PLAN_DE_BANCOS.filter(c => c.esRecaudadora && !c.esHibrida && c.estado === 'Activa');
                const hibridas = PLAN_DE_BANCOS.filter(c => c.esHibrida && c.estado === 'Activa');
                const pagadoras = PLAN_DE_BANCOS.filter(c => c.esPagadora && !c.esHibrida && c.estado === 'Activa');
                const divisas = getCuentasDivisas();
                const desincorporar = PLAN_DE_BANCOS.filter(c =>
                    c.titularidad === 'Personal' ||
                    normalizeText(c.estado).includes('desincorpor') ||
                    normalizeText(c.estado).includes('inactiva') ||
                    normalizeText(c.estado).includes('revision')
                );
                const totalCuentas = PLAN_DE_BANCOS.length;
                const requestedBank = parameters?.banco || null;

                let subTema = 'MATRIZ_COMPLETA';
                let fallbackText = '';
                let cardTitle = '🏛️ Matriz Plan de Bancos SGF V6';
                let cardValue = `${totalCuentas} Cuentas Registradas`;
                let cardSubtitle = 'SISPROT GLOBAL FIBER C.A · Segregación de Tesorería';

                if (requestedBank) {
                    subTema = `CUENTAS_${requestedBank.toUpperCase()}`;
                    const cuentasBanco = findCuentasByBanco(requestedBank);
                    cardTitle = `🏦 Cuentas en ${requestedBank.toUpperCase()}`;
                    cardValue = `${cuentasBanco.length} cuentas`;
                    cardSubtitle = `Matriz SGF V6 · ${requestedBank.toUpperCase()}`;
                    fallbackText = cuentasBanco.length > 0
                        ? `En el Plan de Bancos SGF V6 tenemos **${cuentasBanco.length} cuentas** en **${requestedBank.toUpperCase()}**:\n\n` +
                          cuentasBanco.map(c => `- **\`...${c.ultimos4}\`** (${c.moneda}) · **${c.rol}** — *${c.estado}*: ${c.usoOriginal || c.cuentaContableV6 || c.rol}${c.codigoContableV6 ? ` (V6 \`${c.codigoContableV6}\`)` : ''}. ${c.observaciones || ''}`).join('\n')
                        : `No encontré cuentas registradas bajo **${requestedBank.toUpperCase()}** en el Plan de Bancos SGF V6.`;
                } else if (qPlan.includes('dolar') || qPlan.includes('divisa') || qPlan.includes('usd')) {
                    subTema = 'CUENTAS_DIVISAS_USD';
                    cardTitle = '💵 Cuentas en Divisas USD';
                    cardValue = `${divisas.length} cuentas USD`;
                    fallbackText = `Contamos con **${divisas.length} cuentas en divisas (USD)** destinadas a custodia:\n\n` +
                        divisas.map(c => `- **${c.banco}** \`...${c.ultimos4}\` (${c.estado}) — \`${c.codigoContableV6 || 'V6 en asignación'}\`: ${c.usoOriginal || c.observaciones || c.rol}`).join('\n');
                } else if (qPlan.includes('desincorpor') || qPlan.includes('personal') || qPlan.includes('depurac')) {
                    subTema = 'CUENTAS_DESINCORPORACION';
                    cardTitle = '🧹 Depuración / Desincorporación C08';
                    cardValue = `${desincorporar.length} cuentas`;
                    fallbackText = `Tenemos **${desincorporar.length} cuentas** en revisión o proceso de desincorporación bajo la política C08 para evitar mezcla patrimonial:\n\n` +
                        desincorporar.map(c => `- **${c.banco} \`...${c.ultimos4}\`** (${c.titularidad} · *${c.estado}*): ${c.observaciones || c.usoOriginal || c.rol}`).join('\n');
                } else {
                    fallbackText = `El **Plan de Bancos SGF V6** organiza **${totalCuentas} cuentas** de **SISPROT GLOBAL FIBER C.A** para separar estrictamente los cobros de clientes de los pagos operativos:\n\n` +
                        `### 1. Recaudadoras e Híbridas en Bolívares (${recaudadoras.length} recaudadoras + ${hibridas.length} híbridas)\n` +
                        `| Banco | Cuenta | Código V6 | Rol | Estado |\n| :--- | :---: | :---: | :--- | :---: |\n` +
                        [...recaudadoras, ...hibridas].map(c => `| **${c.banco}** | \`...${c.ultimos4}\` | \`${c.codigoContableV6 || '—'}\` | ${c.usoOriginal || c.rol} | ${c.estado} |`).join('\n') +
                        `\n\n### 2. Pagadoras Estrictas (${pagadoras.length} cuentas — Prohibido cobrar clientes)\n` +
                        pagadoras.map(c => `- **${c.banco} \`...${c.ultimos4}\`** (\`${c.codigoContableV6 || 'S/C'}\`): ${c.usoOriginal || c.rol} — ${c.salidasPermitidas}`).join('\n') +
                        `\n\n### 3. Divisas USD (${divisas.length} cuentas) y Depuración C08 (${desincorporar.length} cuentas)\n` +
                        `- **Custodia USD:** ${divisas.map(c => `${c.banco} (\`...${c.ultimos4}\`)`).join(', ')}.\n` +
                        `- **En revisión / desincorporación:** ${desincorporar.map(c => `${c.banco} \`...${c.ultimos4}\` (${c.estado})`).join(', ')}.`;
                }

                const aiText = await narrateWithAI(message, userName, {
                    subTema,
                    totalCuentas,
                    recaudadoras: recaudadoras.map(c => ({ banco: c.banco, ultimos4: c.ultimos4, codigoV6: c.codigoContableV6, uso: c.usoOriginal || c.rol })),
                    hibridas: hibridas.map(c => ({ banco: c.banco, ultimos4: c.ultimos4, codigoV6: c.codigoContableV6, uso: c.usoOriginal || c.rol })),
                    pagadoras: pagadoras.map(c => ({ banco: c.banco, ultimos4: c.ultimos4, codigoV6: c.codigoContableV6, uso: c.usoOriginal || c.rol, prohibicion: 'No recibir cobros de clientes' })),
                    divisasUSD: divisas.map(c => ({ banco: c.banco, ultimos4: c.ultimos4, estado: c.estado, codigoV6: c.codigoContableV6, uso: c.usoOriginal || c.observaciones || c.rol })),
                    enRevisionODesincorporacion: desincorporar.map(c => ({ banco: c.banco, ultimos4: c.ultimos4, titularidad: c.titularidad, estado: c.estado }))
                }, fallbackText, history, { preserveMarkdownTable: subTema === 'MATRIZ_COMPLETA' });

                return {
                    text: aiText,
                    isCard: true,
                    cardData: {
                        title: cardTitle,
                        value: cardValue,
                        subtitle: cardSubtitle,
                        color: '#3498db',
                        stats: [
                            { label: '📥 Recaudadoras Activas', value: `${recaudadoras.length} cuentas`, color: '#2ecc71' },
                            { label: '🔄 Híbridas (POS/Inst)', value: `${hibridas.length} cuentas`, color: '#9b59b6' },
                            { label: '📤 Pagadoras (RRHH/Trib)', value: `${pagadoras.length} cuentas`, color: '#e74c3c' },
                            { label: '💵 Divisas USD', value: `${divisas.length} cuentas`, color: '#f39c12' }
                        ]
                    }
                };
            }

            case 'CUENTAS_PAGADORAS': {
                let responseText = `**${userName}**, bajo las **Políticas de Tesorería SGF V6**, las **cuentas pagadoras** están rigurosamente segregadas para proteger los fondos operativos y cumplir con las normativas laborales y tributarias:\n\n`;

                responseText += `### 1. 💼 BNC Cta. Nómina y RRHH N° 9469 (\`1.1.01.02.003\`)\n`;
                responseText += `- **N° Completo:** \`0191-0199-1021-0011-9469\`\n`;
                responseText += `- **Titular:** SISPROT GLOBAL FIBER C.A (RIF: J501260087)\n`;
                responseText += `- **Uso Exclusivo:** Nómina regular del personal, complementos salariales, bonos de transporte, uniformes, vacaciones, utilidades, liquidaciones, médico ocupacional y préstamos a trabajadores.\n`;
                responseText += `- **Entradas Autorizadas:** Únicamente traslados internos de fondos programados desde las cuentas recaudadoras/híbridas.\n`;
                responseText += `- 🚫 **RESTRICCIÓN CRÍTICA (Política C02):** Está **estrictamente prohibido** recibir cobros de clientes o transferencias comerciales en esta cuenta.\n\n`;

                responseText += `### 2. 🏛️ Banco de Venezuela (BDV) Cta. Tributos N° 9572\n`;
                responseText += `- **N° Completo:** \`0102-0491-1000-0035-9572\`\n`;
                responseText += `- **Titular:** SISPROT GLOBAL FIBER C.A (RIF: J501260087)\n`;
                responseText += `- **Uso Exclusivo:** Pago y liquidación de tributos nacionales (SENIAT - IVA, ISLR), tributos municipales (Alcaldías), telecomunicaciones (CONATEL) y aportes parafiscales (IVSS, FAOV, INCES).\n`;
                responseText += `- **Entradas Autorizadas:** Fondos transferidos para la provisión fiscal.\n`;
                responseText += `- 🚫 **RESTRICCIÓN CRÍTICA (Política C05):** No debe utilizarse para cobros comerciales ni egresos ordinarios a proveedores.\n\n`;

                responseText += `### 3. ⚙️ Cuentas Híbridas para Pagos a Proveedores\n`;
                responseText += `Los pagos a contratistas y proveedores autorizados por gerencia se liquidan a través de las cuentas híbridas con control dual:\n`;
                responseText += `- **BNC 2731** (\`1.1.01.02.002\`): Proveedores y servicios generales.\n`;
                responseText += `- **Bancaribe 9957** (\`1.1.01.02.009\`): Proveedores de fibra, despliegue de obras e infraestructura.`;

                return {
                    text: responseText,
                    isCard: true,
                    cardData: {
                        title: '📤 Cuentas Pagadoras Segregadas (SGF V6)',
                        value: '2 Cuentas Dedicadas',
                        subtitle: 'BNC 9469 (Nómina) · BDV 9572 (Tributos)',
                        color: '#e74c3c',
                        stats: [
                            { label: '💼 BNC 9469 (RRHH)', value: 'Nómina y Personal', color: '#e74c3c' },
                            { label: '🏛️ BDV 9572 (Fiscal)', value: 'SENIAT / Alcaldía', color: '#34495e' },
                            { label: '🚫 Prohibición', value: 'Cobros de Clientes', color: '#c0392b' },
                            { label: '📑 Conciliación', value: 'Diaria (Tesorería)', color: '#27ae60' }
                        ]
                    }
                };
            }

            case 'PROCEDIMIENTO_CONTABLE_BANCOS': {
                let responseText = `**${userName}**, este es el **Procedimiento Contable y Administrativo Oficial** de SGF para depósitos bancarios pendientes de identificación y su integración con el Plan de Cuentas V6 y el **ERP A2**:\n\n`;

                responseText += `### 🕒 Momento 1: Acreditación Bancaria Inicial (Sin Identificar)\n`;
                responseText += `- **Suceso:** El banco (BNC, Provincial, Banplus, etc.) acredita fondos por transferencia o pago móvil, pero en ese instante no se conoce el cliente ni el contrato asociado.\n`;
                responseText += `- **Asiento Contable en Tesorería:**\n`;
                responseText += `  - **DEBE:** \`1.1.01.02.xxx\` (Banco Recaudador correspondiente)\n`;
                responseText += `  - **HABER:** \`2.1.04.01.004\` **Depósitos bancarios recibidos pendientes de identificación o devolución**\n`;
                responseText += `- **Efecto Contable:** Aumenta el saldo del activo en bancos y se reconoce un **pasivo transitorio**. *NO genera venta, NO afecta cuentas por cobrar y NO se emite factura fiscal en A2 hasta su identificación.*\n\n`;

                responseText += `### 📱 Momento 2: Reporte del Cliente en Portal Sisprot\n`;
                responseText += `- **Suceso:** El cliente ingresa a la plataforma web/app de Sisprot, carga la referencia bancaria, fecha, monto y comprobante asociado a su contrato.\n`;
                responseText += `- **Asiento Contable:** **NINGUNO**.\n`;
                responseText += `- **Efecto Administrativo:** La transacción queda en estatus *"Reportado / En validación"*. Constituye un soporte documental y administrativo para auditoría, pero no altera saldos contables.\n\n`;

                responseText += `### ⚖️ Momento 3: Validación por Tesorería y Facturación Fiscal (A2)\n`;
                responseText += `- **Suceso:** El equipo de Tesorería coteja el reporte contra el extracto bancario diario, valida fecha, monto, titular, referencia y ausencia de duplicados.\n`;
                responseText += `- **Asiento Contable de Regularización:**\n`;
                responseText += `  - **DEBE:** \`2.1.04.01.004\` **Depósitos bancarios pendientes de identificación** *(se cancela el pasivo transitorio)*\n`;
                responseText += `  - **HABER:** \`2.1.06.01.001 / 002\` **Mensualidades cobradas por anticipado** (Residencial / PyME) o \`1.1.02.01.xxx\` (Cuentas por Cobrar Clientes).\n`;
                responseText += `- **Facturación Fiscal en ERP A2:**\n`;
                responseText += `  - Se emite la factura legal devengando el servicio:\n`;
                responseText += `    - **DEBE:** Anticipo de Clientes (\`2.1.06.01.xxx\`)\n`;
                responseText += `    - **HABER:** Débito Fiscal IVA 16% (\`2.1.03.01.xxx\`)\n`;
                responseText += `    - **HABER:** Ingreso Operacional Servicio Internet (\`4.1.01.01.xxx\`)\n\n`;

                responseText += `📌 **Regla de Oro:** Ningún ingreso no identificado puede asentarse como venta definitiva ni como aporte de socios sin la debida conciliación con el extracto bancario.`;

                return {
                    text: responseText,
                    isCard: true,
                    cardData: {
                        title: '📑 Procedimiento Contable de Pagos (SGF V6 / A2)',
                        value: '3 Momentos Contables',
                        subtitle: 'Tratamiento de Cobros No Identificados y Facturación',
                        color: '#8e44ad',
                        stats: [
                            { label: '🕒 Momento 1', value: 'Debe Banco / Haber 2.1.04.01.004', color: '#3498db' },
                            { label: '📱 Momento 2', value: 'Soporte Documental (Sin Asiento)', color: '#f39c12' },
                            { label: '⚖️ Momento 3', value: 'Reclasificación + Factura Fiscal A2', color: '#2ecc71' },
                            { label: '🏛️ Cuenta Pasivo', value: '2.1.04.01.004 Transitoria', color: '#e74c3c' }
                        ]
                    }
                };
            }

            case 'DETALLE_CUENTA_BANCO': {
                const raw4 = parameters?.ultimos4 || extractNumber(message);
                const cuenta = findCuentaByLastDigits(raw4);

                if (!cuenta) {
                    return {
                        text: `No encontré ninguna cuenta registrada con terminación **"${raw4 || 'indicada'}"** en el Plan de Bancos SGF V6.\n\nLas cuentas operativas principales son: **BNC 3732** (Recaudadora), **BNC 2731** (POS/Débito), **BNC 9469** (Nómina), **Provincial 4588**, **Banplus 6895**, **Bancaribe 9957** y **BDV 9572** (Tributos).`,
                        isCard: false
                    };
                }

                const badgeRol = cuenta.esRecaudadora ? '📥 Recaudadora' : (cuenta.esPagadora ? '📤 Pagadora' : (cuenta.esHibrida ? '🔄 Híbrida' : '💵 Custodia'));
                const qDet = normalizeText(message);
                const asksForMovements = qDet.includes('movimiento') || qDet.includes('ingreso') || qDet.includes('entro') || qDet.includes('cobro') || qDet.includes('hoy') || qDet.includes('ayer') || qDet.includes('mes');

                let movData = null;
                let movPeriod = null;
                if (asksForMovements) {
                    try {
                        const parsedD = parseSpanishDateRange(message, parameters);
                        movPeriod = parsedD;
                        movData = await fetchBankAccountMovements({
                            last4: cuenta.ultimos4,
                            startDate: parsedD.startDate,
                            endDate: parsedD.endDate
                        });
                    } catch (_) {}
                }

                let fallbackDet = `**${cuenta.bancoNombre || cuenta.banco} — Cuenta ...${cuenta.ultimos4}** (\`${cuenta.numeroCuenta}\`):\n` +
                    `- **Titular:** ${cuenta.titular} (${cuenta.rif}) · **Moneda:** ${cuenta.moneda}\n` +
                    `- **Rol:** **${badgeRol}** (${cuenta.usoOriginal || cuenta.rol}) · **Código V6:** \`${cuenta.codigoContableV6 || 'En asignación'}\`\n` +
                    `- **Entradas permitidas:** ${cuenta.entradasPermitidas}\n` +
                    `- **Salidas permitidas:** ${cuenta.salidasPermitidas}` +
                    (cuenta.observaciones ? `\n- **Nota:** ${cuenta.observaciones}` : '') +
                    (movData ? `\n\n💳 **Movimientos registrados (${movPeriod.startDate} al ${movPeriod.endDate}):** **Bs ${movData.totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** en ${movData.count} operaciones.` : '');

                const responseText = await narrateWithAI(message, userName, {
                    cuenta: {
                        banco: cuenta.bancoNombre || cuenta.banco,
                        ultimos4: cuenta.ultimos4,
                        numeroCuenta: cuenta.numeroCuenta,
                        moneda: cuenta.moneda,
                        rol: cuenta.rol,
                        uso: cuenta.usoOriginal,
                        estado: cuenta.estado,
                        codigoContableV6: cuenta.codigoContableV6,
                        entradasPermitidas: cuenta.entradasPermitidas,
                        salidasPermitidas: cuenta.salidasPermitidas,
                        observaciones: cuenta.observaciones
                    },
                    movimientosPeriodo: movData ? {
                        desde: movPeriod.startDate,
                        hasta: movPeriod.endDate,
                        cantidad: movData.count,
                        totalBs: movData.totalBs
                    } : null
                }, fallbackDet, history);

                return {
                    text: responseText,
                    isCard: true,
                    cardData: {
                        title: `🏦 Ficha de Cuenta ${cuenta.banco} (...${cuenta.ultimos4})`,
                        value: movData ? `Bs ${movData.totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })}` : badgeRol,
                        subtitle: `${cuenta.numeroCuenta} · ${cuenta.titular}`,
                        color: cuenta.esRecaudadora ? '#2ecc71' : (cuenta.esPagadora ? '#e74c3c' : '#3498db'),
                        stats: [
                            { label: '🏛️ Banco', value: cuenta.banco, color: '#3498db' },
                            { label: '🔢 Código V6', value: cuenta.codigoContableV6 || 'N/A', color: '#9b59b6' },
                            { label: '💰 Moneda', value: cuenta.moneda, color: '#f39c12' },
                            { label: '⚙️ Estado', value: cuenta.estado, color: cuenta.estado === 'Activa' ? '#2ecc71' : '#e67e22' }
                        ]
                    }
                };
            }

            case 'INGRESOS_BANCOS': {
                try {
                    const rawBank = parameters?.banco || parameters?.bank || null;
                    const invalidBankKeywords = ['todos', 'todo', 'all', 'bancos', 'banco', 'general', 'cualquiera', 'ninguno', 'total'];
                    const bankFilter = (!rawBank || invalidBankKeywords.includes(normalizeText(String(rawBank)).toLowerCase().trim())) ? null : rawBank;
                    const methodFilter = parameters?.metodo || parameters?.method || null;
                    const accountLast4 = parameters?.ultimos4 ? String(parameters.ultimos4) : null;

                    // Parser universal de fechas en español
                    const parsedDates = parseSpanishDateRange(message, parameters);
                    const startDate = parsedDates.startDate;
                    const endDate = parsedDates.endDate;

                    const paymentsPromise = fetchBankPayments(bankFilter, methodFilter, startDate, endDate);
                    const accountMovPromise = accountLast4
                        ? fetchBankAccountMovements({ last4: accountLast4, startDate, endDate })
                        : Promise.resolve(null);

                    const [paymentsSettled, accountMovSettled] = await Promise.allSettled([paymentsPromise, accountMovPromise]);
                    if (paymentsSettled.status === 'rejected') throw paymentsSettled.reason;

                    const { payments, startDate: sDate, endDate: eDate } = paymentsSettled.value;
                    const accountMovements = accountMovSettled.status === 'fulfilled' ? accountMovSettled.value : null;

                    const formatOptions = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
                    const startLabel = new Date(sDate + 'T12:00:00').toLocaleDateString('es-VE', formatOptions);
                    const endLabel = new Date(eDate + 'T12:00:00').toLocaleDateString('es-VE', formatOptions);

                    let labelFecha;
                    const isSingleDay = (sDate === eDate);
                    if (isSingleDay) {
                        labelFecha = `el **${startLabel}**`;
                    } else if (sDate.slice(0, 7) === eDate.slice(0, 7) && sDate.endsWith('-01')) {
                        const monthName = new Date(sDate + 'T12:00:00').toLocaleDateString('es-VE', { month: 'long', year: 'numeric' });
                        labelFecha = `en el mes de **${monthName}** (del 1 al ${new Date(eDate + 'T12:00:00').getDate()})`;
                    } else {
                        labelFecha = `desde el **${startLabel}** hasta el **${endLabel}**`;
                    }

                    const targetBankName = bankFilter
                        ? (accountLast4 ? `${bankFilter.toUpperCase()} (Cuenta ...${accountLast4})` : bankFilter.toUpperCase())
                        : "TODOS LOS BANCOS";

                    const hasMovementsOnly = payments.length === 0 && accountMovements && accountMovements.count > 0;
                    if (payments.length === 0 && !hasMovementsOnly) {
                        let filtroMsg = bankFilter ? ` para **${targetBankName}**` : '';
                        return {
                            text: `Revisé el sistema de cobros ${userName} y no encontré pagos registrados ${labelFecha}${filtroMsg}.\n\n¿Deseas que consulte otro banco o rango de fecha?`,
                            isCard: false
                        };
                    }

                    if (hasMovementsOnly) {
                        const movUsd = accountMovements.totalUsd || 0;
                        const movBs = accountMovements.totalBs || 0;
                        const montoMovLabel = movUsd > 0
                            ? `**$${formatUSD(movUsd)} USD** | **Bs ${movBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**`
                            : `**Bs ${movBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**`;
                        const movStats = [];
                        if (movUsd > 0) movStats.push({ label: '💰 Ingresos (USD)', value: `$${formatUSD(movUsd)}`, color: '#2ecc71' });
                        movStats.push({ label: '🇻🇪 Monto (Bs)', value: `Bs ${movBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, color: '#3498db' });
                        movStats.push({ label: '📊 Movimientos', value: `${accountMovements.count} ops.`, color: '#f39c12' });

                        return {
                            text: `**${userName}**, aquí tienes los ingresos reales registrados en movimientos bancarios para **${targetBankName}** ${labelFecha}:\n\n` +
                                `- 💰 **Total Ingresos Cuenta ...${accountLast4}:** ${montoMovLabel}\n` +
                                `- 🧾 **Operaciones acreditadas:** **${accountMovements.count} movimientos**`,
                            isCard: true,
                            cardData: {
                                title: `💳 Ingresos ${targetBankName}`,
                                value: movUsd > 0 ? `$${formatUSD(movUsd)} USD` : `Bs ${movBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                                subtitle: `${targetBankName} · ${labelFecha.replace(/\*\*/g, '')}`,
                                color: '#2ecc71',
                                stats: movStats
                            }
                        };
                    }

                    // --- Métricas globales ---
                    const totalUsd = payments.reduce((s, p) => s + parseFloat(p.amount_data?.amount_usd || 0), 0);
                    const totalBs = payments.reduce((s, p) => s + parseFloat(p.amount_data?.amount_bs || 0), 0);
                    const totalPagos = payments.length;

                    // --- Agrupar por banco ---
                    const byBank = {};
                    // --- Agrupar por fecha (día a día) ---
                    const byDate = {};

                    payments.forEach(p => {
                        const banco = p.bank_name || 'Desconocido';
                        if (!byBank[banco]) byBank[banco] = { count: 0, totalUsd: 0, totalBs: 0, methods: {} };
                        byBank[banco].count++;
                        byBank[banco].totalUsd += parseFloat(p.amount_data?.amount_usd || 0);
                        byBank[banco].totalBs += parseFloat(p.amount_data?.amount_bs || 0);
                        const m = p.method_name || 'Otro';
                        byBank[banco].methods[m] = (byBank[banco].methods[m] || 0) + 1;

                        const rawDate = p.created_at || p.payment_date || p.date || p.datetime || p.created || p.status_updated_at || p.fecha;
                        const matchDate = rawDate ? String(rawDate).match(/\d{4}-\d{2}-\d{2}/) : null;
                        const dateKey = matchDate ? matchDate[0] : (sDate || 'Fecha');
                        if (!byDate[dateKey]) byDate[dateKey] = { date: dateKey, count: 0, totalUsd: 0, totalBs: 0, byBank: {}, methods: {} };
                        byDate[dateKey].count++;
                        byDate[dateKey].totalUsd += parseFloat(p.amount_data?.amount_usd || 0);
                        byDate[dateKey].totalBs += parseFloat(p.amount_data?.amount_bs || 0);
                        if (!byDate[dateKey].byBank[banco]) byDate[dateKey].byBank[banco] = { count: 0, totalUsd: 0, totalBs: 0 };
                        byDate[dateKey].byBank[banco].count++;
                        byDate[dateKey].byBank[banco].totalUsd += parseFloat(p.amount_data?.amount_usd || 0);
                        byDate[dateKey].byBank[banco].totalBs += parseFloat(p.amount_data?.amount_bs || 0);
                        byDate[dateKey].methods[m] = (byDate[dateKey].methods[m] || 0) + 1;
                    });

                    // Formato legible de métodos
                    const methodLabel = (m) => {
                        const map = {
                            'PAGO MOVIL': 'Pago Móvil',
                            'TRANSFERENCIA': 'Transferencia',
                            'DEBITO INMEDIATO': 'Débito Inmediato',
                            'EFECTIVO': 'Efectivo',
                            'ZELLE': 'Zelle',
                            'DEPOSITO': 'Depósito'
                        };
                        return map[m] || m;
                    };

                    let responseText = "";
                    const datesSortedDesc = Object.keys(byDate).sort((a, b) => b.localeCompare(a));
                    const hasMultipleDays = datesSortedDesc.length > 1;
                    const isRangeQuery = (sDate !== eDate) || parsedDates.isRange || parsedDates.isMonth ||
                        normalizeText(message).includes('mes') ||
                        normalizeText(message).includes('desglos') ||
                        normalizeText(message).includes('semana') ||
                        normalizeText(message).includes('dias') ||
                        normalizeText(message).includes('historico');

                    // Si hay múltiples días o el usuario pidió desglose/mes/rango: TABLA DÍA POR DÍA
                    if (hasMultipleDays || isRangeQuery) {
                        responseText = `**${userName}**, aquí tienes el **desglose día por día** de cobros en **${targetBankName}** ${labelFecha}:\n\n`;
                        
                        // Encabezado de tabla Markdown compatible con Chatbot
                        responseText += `| Fecha | Banco(s) | Pagos | Monto USD | Monto Bs | Métodos Principales |\n`;
                        responseText += `| :--- | :--- | :---: | :---: | :---: | :--- |\n`;

                        const todayYMD = new Date().toLocaleDateString('en-CA');
                        const yesterdayYMD = new Date(Date.now() - 86400000).toLocaleDateString('en-CA');
                        const twoDaysAgoYMD = new Date(Date.now() - 2 * 86400000).toLocaleDateString('en-CA');

                        datesSortedDesc.forEach(dateKey => {
                            const dInfo = byDate[dateKey];
                            let friendlyDate = dateKey;
                            try {
                                const dObj = new Date(dateKey + 'T12:00:00');
                                const dayName = dObj.toLocaleDateString('es-VE', { weekday: 'short' });
                                const dayNum = dObj.getDate();
                                const monthShort = dObj.toLocaleDateString('es-VE', { month: 'short' });
                                friendlyDate = `${dayName} ${dayNum} ${monthShort}`;
                            } catch (_) {}

                            if (dateKey === todayYMD) friendlyDate = `⭐ **Hoy** (${friendlyDate})`;
                            else if (dateKey === yesterdayYMD) friendlyDate = `⏮️ **Ayer** (${friendlyDate})`;
                            else if (dateKey === twoDaysAgoYMD) friendlyDate = `📅 **Hace 2 días** (${friendlyDate})`;

                            const banksList = Object.keys(dInfo.byBank).join(', ') || targetBankName;
                            const topMethods = Object.entries(dInfo.methods)
                                .sort((a, b) => b[1] - a[1])
                                .slice(0, 2)
                                .map(([m, c]) => `${methodLabel(m)} (${c})`)
                                .join(', ');

                            responseText += `| ${friendlyDate} | ${banksList} | ${dInfo.count} | **$${formatUSD(dInfo.totalUsd)}** | Bs ${dInfo.totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | ${topMethods || '—'} |\n`;
                        });

                        // Fila de Total Acumulado
                        responseText += `| 🏆 **TOTAL ACUMULADO** | **${targetBankName}** | **${totalPagos}** | **$${formatUSD(totalUsd)}** | **Bs ${totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}** | **Consolidado** |\n\n`;

                        responseText += `📊 **Resumen Global:**\n`;
                        responseText += `- 💰 **Total Recaudado:** **$${formatUSD(totalUsd)} USD** / **Bs ${totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**\n`;
                        responseText += `- 🧾 **Total de Pagos Procesados:** **${totalPagos} transacciones**\n`;
                        responseText += `- 📈 **Promedio diario:** **$${formatUSD(totalUsd / datesSortedDesc.length)} USD/día** (${(totalPagos / datesSortedDesc.length).toFixed(1)} pagos/día)`;

                    } else {
                        // Un solo día (hoy, ayer, antier, etc.)
                        const bancosSorted = Object.entries(byBank).sort((a, b) => b[1].totalUsd - a[1].totalUsd);
                        let desglose = '';
                        bancosSorted.forEach(([banco, d]) => {
                            const metodos = Object.entries(d.methods)
                                .map(([m, c]) => `${methodLabel(m)}: ${c}`)
                                .join(' | ');
                            desglose += `\n🏦 **${banco}** — **${d.count} pago(s)**\n     $${formatUSD(d.totalUsd)} USD | Bs ${d.totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })} — ${metodos}`;
                        });

                        responseText = `**${userName}**, aquí tienes el balance de cobranza en **${targetBankName}** ${labelFecha}:\n${desglose}\n\n📉 **Balance Final:**\n- 💰 **Recaudado Total:** **$${formatUSD(totalUsd)} USD** | Bs ${totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })}\n- 🧾 **Total de Operaciones:** **${totalPagos} pagos registrados**`;
                    }

                    if (accountLast4 && accountMovements) {
                        const movUsd = accountMovements.totalUsd || 0;
                        const movBs = accountMovements.totalBs || 0;
                        const movTotalFmt = movUsd > 0
                            ? `**$${formatUSD(movUsd)} USD** | **Bs ${movBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**`
                            : `**Bs ${movBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}**`;
                        responseText += `\n\n🏦 **Movimientos acreditados en la cuenta ...${accountLast4}:**\n` +
                            `- Ingresos registrados en esa cuenta específica: ${movTotalFmt} (${accountMovements.count} movimientos).\n` +
                            `- *(El resumen superior muestra todos los cobros registrados en la entidad bancaria; este bloque detalla únicamente la cuenta ...${accountLast4}).*`;
                    }

                    const finalBankText = await narrateWithAI(message, userName, {
                        banco: targetBankName,
                        periodo: `${sDate} al ${eDate}`,
                        totalUsd,
                        totalBs,
                        totalPagos,
                        porBanco: byBank,
                        cuentaEspecifica: accountLast4 && accountMovements ? {
                            ultimos4: accountLast4,
                            movimientos: accountMovements.count,
                            montoBs: accountMovements.totalBs || 0
                        } : null
                    }, responseText, history, { preserveMarkdownTable: hasMultipleDays || isRangeQuery });

                    // --- Stats para la tarjeta visual ---
                    const stats = [
                        { label: '💰 Monto Recaudado (USD)', value: `$${formatUSD(totalUsd)}`, color: '#2ecc71' },
                        { label: '🇻🇪 Monto en Bolívares (Bs)', value: `Bs ${totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, color: '#3498db' },
                        { label: '📊 Cantidad de Pagos', value: `${totalPagos} operaciones`, color: '#f39c12' },
                        { label: '🏦 Entidad Financiera', value: targetBankName, color: '#9b59b6' }
                    ];

                    return {
                        text: finalBankText,
                        isCard: true,
                        cardData: {
                            title: `💳 Balance de Ingresos Bancarios`,
                            value: `$${formatUSD(totalUsd)} USD`,
                            subtitle: `${targetBankName} · ${labelFecha.replace(/\*\*/g, '')}`,
                            color: '#2ecc71',
                            stats
                        }
                    };
                } catch (bankErr) {
                    console.error('Error INGRESOS_BANCOS:', bankErr);
                    return {
                        text: `Lo siento ${userName}, ocurrió un error al consultar los cobros: *${bankErr.message}*.`,
                        isCard: false
                    };
                }
            }

            case 'ADOPCION_PAGO_AUTOMATICO': {
                try {
                    const data = await fetchAutoPayAdoptionMetrics(clientes);
                    const topBancos = data.porBanco.slice(0, 4)
                        .map(([banco, count]) => `- **${banco}**: ${count} afiliaciones`).join('\n');
                    const topMetodos = data.porMetodo.slice(0, 4)
                        .map(([metodo, count]) => `- **${metodo}**: ${count}`).join('\n');

                    const comp = data.morosidadComparativa;
                    const fallbackText = `Actualmente tenemos **${data.activosConAfiliacion} contratos activos** con débito afiliado de una cartera activa de **${data.carteraActivaComercial}** (**${data.porcentajeAdopcionActivos}%** de adopción), con **${data.afiliacionesActivas}** métodos afiliados activos en total.\n\n` +
                        `- **Residencial:** **${data.residencial.afiliados}** de ${data.residencial.activos} activos (**${data.residencial.porcentaje}%**)\n` +
                        `- **PYME:** **${data.pyme.afiliados}** de ${data.pyme.activos} activos (**${data.pyme.porcentaje}%**)\n` +
                        `- **Impacto en morosidad:** entre clientes afiliados la tasa de suspensión es **${comp.tasaSuspensionAfiliados}%** (${comp.suspendidosAfiliados} suspendidos), frente a **${comp.tasaSuspensionSinAfiliar}%** en clientes sin afiliación (${comp.suspendidosSinAfiliar} suspendidos).\n` +
                        (topBancos ? `\n**Principales bancos afiliados:**\n${topBancos}` : '') +
                        (topMetodos ? `\n\n**Métodos configurados:**\n${topMetodos}` : '');

                    const responseText = await narrateWithAI(message, userName, {
                        afiliacionesActivasTotales: data.afiliacionesActivas,
                        contratosUnicosAfiliados: data.contratosUnicosAfiliados,
                        activosConAfiliacion: data.activosConAfiliacion,
                        carteraActivaComercial: data.carteraActivaComercial,
                        porcentajeAdopcionActivos: data.porcentajeAdopcionActivos,
                        residencial: data.residencial,
                        pyme: data.pyme,
                        comparativaMorosidad: comp,
                        topBancos: data.porBanco.slice(0, 5),
                        topMetodos: data.porMetodo.slice(0, 5)
                    }, fallbackText, history);

                    return {
                        text: responseText,
                        isCard: true,
                        cardData: {
                            title: '💳 Adopción de Pago Automático',
                            value: `${data.porcentajeAdopcionActivos}%`,
                            subtitle: `${data.activosConAfiliacion} de ${data.carteraActivaComercial} contratos activos afiliados`,
                            color: '#10b981',
                            stats: [
                                { label: 'Contratos Afiliados', value: data.activosConAfiliacion, color: '#10b981' },
                                { label: 'Adopción PYME', value: `${data.pyme.porcentaje}%`, color: '#3b82f6' },
                                { label: 'Adopción Residencial', value: `${data.residencial.porcentaje}%`, color: '#06b6d4' },
                                { label: 'Susp. Afiliados vs Sin Afil.', value: `${comp.tasaSuspensionAfiliados}% vs ${comp.tasaSuspensionSinAfiliar}%`, color: '#f59e0b' }
                            ]
                        }
                    };
                } catch (err) {
                    console.error('Error ADOPCION_PAGO_AUTOMATICO:', err);
                    return {
                        text: `No pude consultar en este momento la adopción de pago automático, ${userName}. Si quieres intentamos de nuevo en unos segundos.`,
                        isCard: false
                    };
                }
            }

            case 'CONCILIACION_FRICCION_PAGOS': {
                try {
                    const parsedDates = parseSpanishDateRange(message, parameters);
                    let sDate = parsedDates.startDate;
                    let eDate = parsedDates.endDate;
                    if (!parsedDates.isExplicit && !parameters?.startDate) {
                        const nowLocal = new Date();
                        sDate = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), 1).toLocaleDateString('en-CA');
                        eDate = nowLocal.toLocaleDateString('en-CA');
                    }

                    const data = await fetchPaymentReconciliationMetrics({
                        startDate: sDate,
                        endDate: eDate,
                        bank: parameters?.banco || null
                    });

                    const c = data.conciliacion;
                    const r = data.reportesPortal;
                    const bancosDetalle = data.porBanco.slice(0, 5).map(([banco, d]) =>
                        `- **${banco}**: ${d.total} pagos ($${formatUSD(d.usd)}) | ✅ ${d.matched} conciliados · ⚠️ ${d.unmatched} sin conciliar ($${formatUSD(d.unmatchedUsd)}) · ❓ ${d.unknown} desconocidos`
                    ).join('\n');

                    const eventLabels = {
                        payment: '✅ Pago procesado con éxito',
                        not_found: '🔎 Pago no encontrado aún en el banco',
                        definitely_not_found: '❌ Referencia no ubicada en banco',
                        debit_failed: '💳 Débito automático fallido',
                        canceled: '🚫 Reporte cancelado por el cliente',
                        used: '♻️ Referencia ya utilizada previamente',
                        error: '⚠️ Error al validar el reporte'
                    };
                    const eventosDetalle = Object.entries(r.porEvento)
                        .sort((a, b) => b[1] - a[1])
                        .slice(0, 6)
                        .map(([ev, cnt]) => `- **${eventLabels[ev] || ev}**: ${cnt}`).join('\n');

                    const scopeLabel = data.bankFilter ? ` en **${data.bankFilter.toUpperCase()}**` : '';
                    const portalScopeNote = data.bankFilter
                        ? ` *(cifras generales del portal de clientes en ese período)*`
                        : '';

                    const fallbackText = `Entre el **${data.startDate}** y el **${data.endDate}**${scopeLabel}, se registraron **${data.totalPagos} movimientos de cobro** por **$${formatUSD(data.totalUsd)} USD** (Bs ${data.totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })}):\n\n` +
                        `- **Conciliación automática:** **${c.tasaMatch}%** (${c.matchedCount} pagos conciliados por $${formatUSD(c.matchedUsd)})\n` +
                        `- **Pendientes por conciliar:** **${c.unmatchedCount}** operaciones por **$${formatUSD(c.unmatchedUsd)} USD**\n` +
                        `- **Origen de pagos:** **${data.conocidos.count} conocidos** ($${formatUSD(data.conocidos.usd)}) y **${data.desconocidos.count} desconocidos** ($${formatUSD(data.desconocidos.usd)})\n\n` +
                        (bancosDetalle ? `**Desglose bancario:**\n${bancosDetalle}\n\n` : '') +
                        `**Experiencia en reportes del portal**${portalScopeNote}:\n` +
                        `- De **${r.muestraAnalizada}** intentos evaluados, el **${r.tasaFriccion}%** (**${r.friccionTotal}** casos) presentó alguna fricción (cancelación, débito fallido o referencia no encontrada):\n` +
                        (eventosDetalle || '');

                    const responseText = await narrateWithAI(message, userName, {
                        periodo: `${data.startDate} al ${data.endDate}`,
                        filtroBanco: data.bankFilter || 'Todos los bancos',
                        conciliacionBancaria: {
                            totalPagos: data.totalPagos,
                            totalUsd: data.totalUsd,
                            totalBs: data.totalBs,
                            tasaMatchPorcentaje: c.tasaMatch,
                            conciliados: c.matchedCount,
                            conciliadosUsd: c.matchedUsd,
                            sinMatch: c.unmatchedCount,
                            sinMatchUsd: c.unmatchedUsd,
                            pagosConocidos: data.conocidos,
                            pagosDesconocidos: data.desconocidos,
                            porBanco: data.porBanco
                        },
                        friccionPortalClientesGeneral: {
                            nota: data.bankFilter ? 'Los intentos de reporte en el portal corresponden al total de clientes en el período, sin desglose por banco.' : null,
                            intentosEvaluados: r.muestraAnalizada,
                            totalPeriodo: r.totalLogs,
                            tasaFriccionPorcentaje: r.tasaFriccion,
                            totalConFriccion: r.friccionTotal,
                            detalleEventos: {
                                exitosos: r.porEvento.payment || 0,
                                cancelados: r.porEvento.canceled || 0,
                                debitoFallido: r.porEvento.debit_failed || 0,
                                noEncontrado: (r.porEvento.not_found || 0) + (r.porEvento.definitely_not_found || 0),
                                referenciaYaUsada: r.porEvento.used || 0,
                                errores: r.porEvento.error || 0
                            }
                        }
                    }, fallbackText, history);

                    return {
                        text: responseText,
                        isCard: true,
                        cardData: {
                            title: `⚖️ Conciliación y Fricción${data.bankFilter ? ` (${data.bankFilter.toUpperCase()})` : ''}`,
                            value: `${c.tasaMatch}% Conciliado`,
                            subtitle: `${data.startDate} al ${data.endDate} · ${data.totalPagos} cobros analizados`,
                            color: c.tasaMatch >= 85 ? '#2ecc71' : '#f59e0b',
                            stats: [
                                { label: 'Cobros Sin Conciliar', value: `${c.unmatchedCount} ($${formatUSD(c.unmatchedUsd)})`, color: '#e74c3c' },
                                { label: 'Pagos Desconocidos', value: `${data.desconocidos.count} ($${formatUSD(data.desconocidos.usd)})`, color: '#f59e0b' },
                                { label: 'Fricción Portal', value: `${r.tasaFriccion}% (${r.friccionTotal})`, color: '#9b59b6' },
                                { label: 'Total Cobros USD', value: `$${formatUSD(data.totalUsd)}`, color: '#2ecc71' }
                            ]
                        }
                    };
                } catch (err) {
                    console.error('Error CONCILIACION_FRICCION_PAGOS:', err);
                    return {
                        text: `No pude obtener el análisis de conciliación y fricción en este momento, ${userName}.`,
                        isCard: false
                    };
                }
            }

            case 'SALUD_RED': {
                try {
                    const data = await fetchNetworkHealthMetrics();
                    const est = data.estado || {};
                    const sal = data.salud || {};
                    const inc = data.incidencias || {};

                    const oltsTexto = Array.isArray(est.olts) && est.olts.length > 0
                        ? est.olts.map(o => {
                            const name = o.olt || o.nombre || 'OLT';
                            const enLinea = o.en_linea ?? o.online ?? 0;
                            const total = o.onus_total ?? o.total ?? o.total_onus ?? 0;
                            const caidas = o.caidas ?? Math.max(0, total - enLinea);
                            const pct = total > 0 ? ((enLinea / total) * 100).toFixed(1) : '0.0';
                            return `- **${name}**: ${enLinea}/${total} en línea (**${pct}%**) · ${caidas} caídas`;
                        }).join('\n')
                        : '- Sin detalle por OLT reportado en este ciclo.';

                    const incLista = Array.isArray(inc.lista) && inc.lista.length > 0
                        ? inc.lista.slice(0, 5).map(it =>
                            `- **${it.codigo || it.id || 'INC'}** (${it.tipo || 'incidencia'}): ${it.titulo || it.descripcion || it.detalle || it.olt || 'En curso'}${it.zona ? ` [${it.zona}]` : ''}${it.clientes_afectados ? ` — **${it.clientes_afectados} clientes**` : ''}`
                        ).join('\n')
                        : '- Sin incidencias masivas abiertas en este momento.';

                    const desactualizadoBadge = sal.desactualizado
                        ? `⚠️ Desactualizado (última lectura hace ${sal.segundos_desde_ultimo_ciclo ?? 'N/A'}s)`
                        : `✅ Al día (actualizado hace ${sal.segundos_desde_ultimo_ciclo ?? 0}s)`;

                    const carrierLabel = Array.isArray(est.carrier)
                        ? est.carrier.map(c => `${c.nombre}: ${String(c.estado || '').toLowerCase() === 'ok' ? '🟢 OK' : `🔴 ${c.estado || 'FALLA'}`}`).join(' | ')
                        : String(est.carrier || 'Operativo').toUpperCase();
                    const carrierIcon = est.carrier_todo_caido ? '🔴 CAÍDO' : carrierLabel;
                    const carrierShort = Array.isArray(est.carrier)
                        ? (est.carrier_todo_caido ? 'CAÍDO' : est.carrier.every(c => String(c.estado || '').toLowerCase() === 'ok') ? 'OPERATIVO' : 'DEGRADADO')
                        : String(est.carrier || 'OK').toUpperCase();

                    const mantCount = Array.isArray(est.mantenimientos_activos)
                        ? est.mantenimientos_activos.length
                        : (Number(est.mantenimientos_activos) || 0);

                    const fallbackText = `En este momento la red opera al **${est.porcentaje_en_linea}% de conectividad** (**${est.total_en_linea} de ${est.total_onus} ONUs en línea**, con **${est.total_caidas} caídas**):\n\n` +
                        `- **Salida Internacional / Carrier:** ${carrierIcon}\n` +
                        `- **Estado del monitoreo:** ${desactualizadoBadge}\n` +
                        `- **Incidencias activas:** **${est.incidencias_abiertas}** eventos afectando a **${est.clientes_afectados} clientes** · Mantenimientos en curso: **${mantCount}**\n\n` +
                        `**Estado por OLT:**\n${oltsTexto}\n\n` +
                        `**Incidencias más relevantes:**\n${incLista}`;

                    const responseText = await narrateWithAI(message, userName, {
                        conectividadGlobalPct: est.porcentaje_en_linea,
                        onusEnLinea: est.total_en_linea,
                        totalOnus: est.total_onus,
                        onusCaidas: est.total_caidas,
                        carrier: est.carrier,
                        carrierTodoCaido: est.carrier_todo_caido,
                        monitoreoAlDia: !sal.desactualizado,
                        segundosDesdeUltimoCiclo: sal.segundos_desde_ultimo_ciclo,
                        incidenciasAbiertas: est.incidencias_abiertas,
                        clientesAfectados: est.clientes_afectados,
                        mantenimientosActivos: mantCount,
                        olts: est.olts,
                        principalesIncidencias: (inc.lista || []).slice(0, 6)
                    }, fallbackText, history);

                    return {
                        text: responseText,
                        isCard: true,
                        cardData: {
                            title: '📡 Salud General de Red',
                            value: `${est.porcentaje_en_linea}% En Línea`,
                            subtitle: `${est.total_en_linea} / ${est.total_onus} ONUs · Carrier: ${carrierShort}`,
                            color: est.carrier_todo_caido || est.porcentaje_en_linea < 85 ? '#e74c3c' : '#2ecc71',
                            stats: [
                                { label: 'ONUs En Línea', value: `${est.total_en_linea}/${est.total_onus}`, color: '#2ecc71' },
                                { label: 'ONUs Caídas', value: est.total_caidas, color: '#e74c3c' },
                                { label: 'Incidencias Abiertas', value: est.incidencias_abiertas, color: '#f59e0b' },
                                { label: 'Última Lectura Red', value: `${sal.segundos_desde_ultimo_ciclo ?? 'N/A'}s`, color: sal.desactualizado ? '#e74c3c' : '#3b82f6' }
                            ]
                        }
                    };
                } catch (err) {
                    console.error('Error SALUD_RED:', err);
                    return {
                        text: `No pude consultar el monitoreo en tiempo real en este momento, ${userName}.`,
                        isCard: false
                    };
                }
            }

            case 'UNKNOWN':
            default: {
                const smartReply = await conversationalFallbackWithAI(message, userName, history, clientes, currentPage);
                if (smartReply) {
                    return {
                        text: smartReply,
                        isCard: false
                    };
                }

                // Registrar consulta no respondida para mejora continua
                registerUnansweredQuery(query, userName, currentPage);

                return {
                    text: `Cuéntame un poco más de lo que necesitas revisar, ${userName}. Puedo ayudarte con métricas de clientes (por estado, sector o segmento PYME/Residencial), cobranzas y conciliación por banco, adopción de pago automático, el Plan de Bancos o el estado actual de la red.`,
                    isCard: false
                };
            }
        }

    } catch (error) {
        console.error("AiEngine Error:", error);
        return {
            text: `Lo siento, hubo un error al procesar tu solicitud: ${error.message}. 🌐\n\nSi el error persiste, verifica la API Key o la conexión.`,
            isCard: false
        };
    }
};
