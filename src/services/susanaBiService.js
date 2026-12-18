/**
 * susanaBiService.js
 * Servicios BI agregados usando los nuevos endpoints de Taurus ERP y Monitoreo de Red (Susana 2.0):
 * 1) Adopción de Pago Automático (/api/public/clients/payment_methods/)
 * 2) Conciliación y Fricción de Pagos (/api/public/payments/payment_company/ + /validation/logs/)
 * 3) Salud General de Red (/webhook/bi-salud-red en n8n -> monitoreo.sisprotgf.com)
 */

import { fetchBankMovements, BANK_ASSOCIATED_ID_MAP } from '../Componentes/Chatbot/bankMovementService.js';
import { matchBankName } from './biQueryService.js';

const SISPROT_PUBLIC_BASE = 'https://api.sisprotgf.com/api/public';
const NETWORK_HEALTH_WEBHOOK =
    process.env.REACT_APP_NETWORK_HEALTH_URL ||
    'https://n8n.sisprottaurus.com/webhook/bi-salud-red';

const getApiKey = () => (
    process.env.REACT_APP_PAYMENTS_API_KEY ||
    process.env.REACT_APP_SISPROT_API_KEY ||
    'kP4vL8nB1xM7zQ0wR9tY2sJ5hG6fD3aC9uE1iO7mN4rT2bV8xS'
).trim();

const normalizeText = (text) => {
    if (!text) return '';
    return String(text)
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
};

const extractClientType = (cliente) => {
    if (!cliente) return 'OTROS';
    let tipo = '';
    if (cliente.client_subdivision && cliente.client_subdivision !== '') {
        const partes = String(cliente.client_subdivision).split('_');
        if (partes.length >= 2 && partes[1]) {
            tipo = partes[1].toUpperCase();
        }
    }
    if (!tipo && cliente.client_type_name) {
        tipo = String(cliente.client_type_name).trim().toUpperCase();
    }
    if (tipo.includes('PYME')) return 'PYME';
    if (tipo.includes('RESIDENCIAL')) return 'RESIDENCIAL';
    if (tipo.includes('EMPLEADO')) return 'EMPLEADO';
    return tipo || 'OTROS';
};

const isCommercialActive = (cliente) => {
    const tipo = extractClientType(cliente);
    if (tipo !== 'PYME' && tipo !== 'RESIDENCIAL') return false;
    return cliente.status === 16 || normalizeText(cliente.status_name) === 'activo';
};

const isCommercialSuspended = (cliente) => {
    const tipo = extractClientType(cliente);
    if (tipo !== 'PYME' && tipo !== 'RESIDENCIAL') return false;
    return cliente.status === 19 || normalizeText(cliente.status_name) === 'suspendido';
};

/**
 * Helper paginado seguro para endpoints /api/public/ con soporte opcional remove_pagination
 */
async function fetchPaginatedPublic(urlWithQuery, { tryRemovePagination = true, maxPages = 15, timeoutMs = 20000 } = {}) {
    const token = getApiKey();
    const headers = {
        'x-api-key': token,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
    };

    if (tryRemovePagination) {
        const sep = urlWithQuery.includes('?') ? '&' : '?';
        const directUrl = `${urlWithQuery}${sep}remove_pagination=true`;
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const resp = await fetch(directUrl, { headers, signal: controller.signal });
            clearTimeout(tid);
            if (resp.ok) {
                const raw = await resp.json();
                const items = Array.isArray(raw) ? raw : (raw.results || []);
                return { items, totalCount: raw.count ?? items.length, truncated: false };
            }
        } catch (_) {
            clearTimeout(tid);
        }
    }

    const items = [];
    const sep = urlWithQuery.includes('?') ? '&' : '?';
    let nextUrl = urlWithQuery.includes('page_size=') ? urlWithQuery : `${urlWithQuery}${sep}page_size=500`;
    let totalCount = null;
    let pages = 0;

    while (nextUrl && pages < maxPages) {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const resp = await fetch(nextUrl, { headers, signal: controller.signal });
            clearTimeout(tid);
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status} consultando ${nextUrl}`);
            }
            const raw = await resp.json();
            const pageData = Array.isArray(raw) ? raw[0] : raw;
            if (totalCount === null && pageData?.count !== undefined) {
                totalCount = pageData.count;
            }
            const results = Array.isArray(raw) ? raw : (pageData?.results || []);
            items.push(...results);
            nextUrl = pageData?.next || null;
            pages++;
        } catch (err) {
            clearTimeout(tid);
            throw err;
        }
    }

    return {
        items,
        totalCount: totalCount ?? items.length,
        truncated: Boolean(nextUrl)
    };
}

// =========================================================================
// 1. ADOPCIÓN DE PAGO AUTOMÁTICO (/api/public/clients/payment_methods/)
// =========================================================================
let autoPayCache = { data: null, timestamp: 0 };
const AUTO_PAY_TTL_MS = 5 * 60 * 1000;

export const fetchAutoPayAdoptionMetrics = async (clientes = [], { forceRefresh = false } = {}) => {
    const now = Date.now();
    let affiliationsRaw;

    if (!forceRefresh && autoPayCache.data && (now - autoPayCache.timestamp < AUTO_PAY_TTL_MS)) {
        affiliationsRaw = autoPayCache.data;
    } else {
        const res = await fetchPaginatedPublic(`${SISPROT_PUBLIC_BASE}/clients/payment_methods/`, {
            tryRemovePagination: true,
            maxPages: 15,
            timeoutMs: 20000
        });
        affiliationsRaw = res.items;
        autoPayCache = { data: affiliationsRaw, timestamp: now };
    }

    const activeAffiliations = affiliationsRaw.filter(a => a && a.status !== false);
    const affiliatedContractIds = new Set(
        activeAffiliations.map(a => String(a.contract || '')).filter(Boolean)
    );
    const affiliatedClientIds = new Set(
        activeAffiliations.map(a => String(a.client || '')).filter(Boolean)
    );

    const byBank = {};
    const byMethod = {};
    activeAffiliations.forEach(a => {
        const bName = a.bank_data?.name || 'Sin banco especificado';
        const mName = a.method_name || `Método #${a.method || 'N/A'}`;
        byBank[bName] = (byBank[bName] || 0) + 1;
        byMethod[mName] = (byMethod[mName] || 0) + 1;
    });

    const commercialActive = (clientes || []).filter(isCommercialActive);
    const commercialSuspended = (clientes || []).filter(isCommercialSuspended);
    const commercialPool = [...commercialActive, ...commercialSuspended];

    const isClientAffiliated = (c) =>
        affiliatedContractIds.has(String(c.id)) ||
        (c.client_id && affiliatedClientIds.has(String(c.client_id)));

    const activeAffiliated = commercialActive.filter(isClientAffiliated);
    const pymeActive = commercialActive.filter(c => extractClientType(c) === 'PYME');
    const resActive = commercialActive.filter(c => extractClientType(c) === 'RESIDENCIAL');
    const pymeAffiliated = pymeActive.filter(isClientAffiliated);
    const resAffiliated = resActive.filter(isClientAffiliated);

    const poolAffiliated = commercialPool.filter(isClientAffiliated);
    const poolNonAffiliated = commercialPool.filter(c => !isClientAffiliated(c));
    const affiliatedSuspended = poolAffiliated.filter(isCommercialSuspended);
    const nonAffiliatedSuspended = poolNonAffiliated.filter(isCommercialSuspended);

    return {
        totalRegistrosAfiliacion: affiliationsRaw.length,
        afiliacionesActivas: activeAffiliations.length,
        contratosUnicosAfiliados: affiliatedContractIds.size,
        carteraActivaComercial: commercialActive.length,
        activosConAfiliacion: activeAffiliated.length,
        porcentajeAdopcionActivos: commercialActive.length > 0
            ? Number(((activeAffiliated.length / commercialActive.length) * 100).toFixed(1))
            : 0,
        pyme: {
            activos: pymeActive.length,
            afiliados: pymeAffiliated.length,
            porcentaje: pymeActive.length > 0
                ? Number(((pymeAffiliated.length / pymeActive.length) * 100).toFixed(1))
                : 0
        },
        residencial: {
            activos: resActive.length,
            afiliados: resAffiliated.length,
            porcentaje: resActive.length > 0
                ? Number(((resAffiliated.length / resActive.length) * 100).toFixed(1))
                : 0
        },
        morosidadComparativa: {
            tasaSuspensionAfiliados: poolAffiliated.length > 0
                ? Number(((affiliatedSuspended.length / poolAffiliated.length) * 100).toFixed(1))
                : 0,
            tasaSuspensionSinAfiliar: poolNonAffiliated.length > 0
                ? Number(((nonAffiliatedSuspended.length / poolNonAffiliated.length) * 100).toFixed(1))
                : 0,
            suspendidosAfiliados: affiliatedSuspended.length,
            suspendidosSinAfiliar: nonAffiliatedSuspended.length
        },
        porBanco: Object.entries(byBank).sort((a, b) => b[1] - a[1]),
        porMetodo: Object.entries(byMethod).sort((a, b) => b[1] - a[1])
    };
};

// =========================================================================
// 2. CONCILIACIÓN Y FRICCIÓN DE PAGOS (payment_company + validation/logs)
// =========================================================================
const reconciliationCache = {};
const RECON_TTL_MS = 3 * 60 * 1000;

export const fetchPaymentReconciliationMetrics = async ({ startDate, endDate, bank = null, forceRefresh = false } = {}) => {
    const today = new Date().toLocaleDateString('en-CA');
    const start = startDate || today;
    const end = endDate || today;
    const cacheKey = `${start}_${end}_${bank || 'all'}`;
    const now = Date.now();

    if (!forceRefresh && reconciliationCache[cacheKey] && (now - reconciliationCache[cacheKey].timestamp < RECON_TTL_MS)) {
        return reconciliationCache[cacheKey].data;
    }

    const [pcRes, logsRes] = await Promise.all([
        fetchPaginatedPublic(
            `${SISPROT_PUBLIC_BASE}/payments/payment_company/?powerbi=true&created_at_after=${start}&created_at_before=${end}`,
            { tryRemovePagination: true, maxPages: 15, timeoutMs: 20000 }
        ),
        fetchPaginatedPublic(
            `${SISPROT_PUBLIC_BASE}/payments/validation/logs/?created_at_after=${start}&created_at_before=${end}&page_size=500`,
            { tryRemovePagination: false, maxPages: 8, timeoutMs: 20000 }
        ).catch(() => ({ items: [], totalCount: 0, truncated: false }))
    ]);

    const payments = (pcRes.items || []).filter(p => {
        if (!bank) return true;
        return matchBankName(p.bank_name, bank);
    });

    let totalUsd = 0;
    let totalBs = 0;
    let knownCount = 0;
    let knownUsd = 0;
    let unknownCount = 0;
    let unknownUsd = 0;
    let matchedCount = 0;
    let matchedUsd = 0;
    let unmatchedCount = 0;
    let unmatchedUsd = 0;
    let annulledCount = 0;
    let annulledUsd = 0;
    const byBank = {};

    payments.forEach(p => {
        const usd = parseFloat(p.amount_data?.amount_usd || 0) || 0;
        const bs = parseFloat(p.amount_data?.amount_bs || p.amount || 0) || 0;
        totalUsd += usd;
        totalBs += bs;

        const isKnown = p.known === true;
        if (isKnown) {
            knownCount++;
            knownUsd += usd;
        } else {
            unknownCount++;
            unknownUsd += usd;
        }

        const matchStatus = String(p.match?.status || (p.match?.has_match ? 'matched' : 'unmatched')).toLowerCase();
        if (matchStatus === 'matched') {
            matchedCount++;
            matchedUsd += usd;
        } else if (matchStatus === 'annulled') {
            annulledCount++;
            annulledUsd += usd;
        } else {
            unmatchedCount++;
            unmatchedUsd += usd;
        }

        const bName = p.bank_name || 'Sin banco';
        if (!byBank[bName]) {
            byBank[bName] = { total: 0, usd: 0, matched: 0, unmatched: 0, unknown: 0, unmatchedUsd: 0 };
        }
        byBank[bName].total++;
        byBank[bName].usd += usd;
        if (matchStatus === 'matched') byBank[bName].matched++;
        else if (matchStatus !== 'annulled') {
            byBank[bName].unmatched++;
            byBank[bName].unmatchedUsd += usd;
        }
        if (!isKnown) byBank[bName].unknown++;
    });

    const logs = logsRes.items || [];
    const logsByEvent = {};
    logs.forEach(l => {
        const ev = String(l.event_type || 'unknown');
        logsByEvent[ev] = (logsByEvent[ev] || 0) + 1;
    });

    const frictionEvents = ['not_found', 'definitely_not_found', 'debit_failed', 'canceled', 'error', 'used'];
    const frictionCount = frictionEvents.reduce((s, k) => s + (logsByEvent[k] || 0), 0);
    const totalLogs = logsRes.totalCount || logs.length;

    const result = {
        startDate: start,
        endDate: end,
        bankFilter: bank,
        totalPagos: payments.length,
        totalUsd,
        totalBs,
        conocidos: { count: knownCount, usd: knownUsd },
        desconocidos: { count: unknownCount, usd: unknownUsd },
        conciliacion: {
            matchedCount,
            matchedUsd,
            unmatchedCount,
            unmatchedUsd,
            annulledCount,
            annulledUsd,
            tasaMatch: payments.length > 0 ? Number(((matchedCount / payments.length) * 100).toFixed(1)) : 0
        },
        porBanco: Object.entries(byBank).sort((a, b) => b[1].usd - a[1].usd),
        reportesPortal: {
            totalLogs,
            muestraAnalizada: logs.length,
            truncado: logsRes.truncated,
            porEvento: logsByEvent,
            exitosos: logsByEvent.payment || 0,
            friccionTotal: frictionCount,
            tasaFriccion: logs.length > 0 ? Number(((frictionCount / logs.length) * 100).toFixed(1)) : 0
        }
    };

    reconciliationCache[cacheKey] = { data: result, timestamp: now };
    return result;
};

/**
 * Consulta movimientos reales por cuenta recaudadora específica (ej: BNC 3732 vs BNC 2731)
 */
export const fetchBankAccountMovements = async ({ last4, startDate, endDate }) => {
    const accountId = BANK_ASSOCIATED_ID_MAP[String(last4)] || null;
    const movements = await fetchBankMovements({
        dateFrom: startDate,
        dateTo: endDate,
        bankAccount: accountId,
        movementType: 'income',
        removePagination: true
    });
    const filtered = accountId
        ? movements
        : movements.filter(m => String(m.last4 || '') === String(last4));
    const totalBs = filtered.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
    const totalUsd = filtered.reduce((s, m) => s + (parseFloat(m.amount_usd) || 0), 0);
    return { count: filtered.length, totalBs, totalUsd, movements: filtered };
};

// =========================================================================
// 3. SALUD GENERAL DE RED (n8n proxy -> monitoreo.sisprotgf.com)
// =========================================================================
let networkHealthCache = { data: null, timestamp: 0 };
const NETWORK_TTL_MS = 60 * 1000;

export const fetchNetworkHealthMetrics = async ({ forceRefresh = false } = {}) => {
    const now = Date.now();
    if (!forceRefresh && networkHealthCache.data && (now - networkHealthCache.timestamp < NETWORK_TTL_MS)) {
        return networkHealthCache.data;
    }

    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 35000);

    try {
        const resp = await fetch(NETWORK_HEALTH_WEBHOOK, {
            method: 'GET',
            signal: controller.signal,
            headers: { 'Accept': 'application/json' }
        });
        clearTimeout(tid);
        if (!resp.ok) {
            throw new Error(`HTTP ${resp.status} consultando salud de red`);
        }
        const json = await resp.json();
        networkHealthCache = { data: json, timestamp: now };
        return json;
    } catch (err) {
        clearTimeout(tid);
        throw err;
    }
};
