import React, { useEffect, useMemo, useRef, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || "http://127.0.0.1:8000";
const BANKS = ['BCP', 'Interbank', 'BBVA', 'Yape'];
const BANK_WEB_URLS = {
  BCP: 'https://www.viabcp.com/',
  Interbank: 'https://interbank.pe/',
  BBVA: 'https://www.bbva.pe/',
  Yape: 'https://www.yape.com.pe/',
};
const EMPTY_SUMMARY = {
  volumen_total_pen: 0,
  ganancia_neta_imponible: 0,
  itf_acumulado: 0,
  usdt_comprados: 0,
  usdt_vendidos: 0,
  inventario_usdt_actual: 0,
  costo_promedio_inventario: 0,
  ultimas_ordenes: [],
};
const PROTECTED_AD_STORAGE_KEY = 'p2p-hub-protected-ad';
const RADAR_FILTERS_STORAGE_KEY = 'p2p-hub-radar-filters';
const ORDER_CHANNELS_STORAGE_KEY = 'p2p-hub-order-channels';
const ORDER_SOUND_STORAGE_KEY = 'p2p-hub-order-sound';
const DEFAULT_RADAR_FILTERS = { min_yape: 100, min_bancos: 1000 };
const PROTECTED_ASSETS = ['USDT', 'USDC'];
const PROTECTED_TYPES = ['COMPRA', 'VENTA'];

function readProtectedAd() {
  const emptyAds = {
    USDT: { COMPRA: null, VENTA: null },
    USDC: { COMPRA: null, VENTA: null },
  };
  try {
    const saved = window.localStorage.getItem(PROTECTED_AD_STORAGE_KEY);
    if (!saved) return emptyAds;
    const parsed = JSON.parse(saved);
    const normalizePrice = value => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? number : null;
    };
    if (parsed.tipo === 'COMPRA' || parsed.tipo === 'VENTA') {
      return {
        ...emptyAds,
        USDT: { ...emptyAds.USDT, [parsed.tipo]: normalizePrice(parsed.precio) },
      };
    }
    if (parsed.USDT || parsed.USDC) {
      return Object.fromEntries(PROTECTED_ASSETS.map(asset => [
        asset,
        Object.fromEntries(PROTECTED_TYPES.map(tipo => [
          tipo,
          normalizePrice(parsed[asset]?.[tipo]),
        ])),
      ]));
    }
    return {
      ...emptyAds,
      USDT: {
        COMPRA: normalizePrice(parsed.COMPRA),
        VENTA: normalizePrice(parsed.VENTA),
      },
    };
  } catch {
    return emptyAds;
  }
}

function readRadarFilters() {
  try {
    const saved = window.localStorage.getItem(RADAR_FILTERS_STORAGE_KEY);
    if (!saved) return DEFAULT_RADAR_FILTERS;
    const parsed = JSON.parse(saved);
    return Object.fromEntries(
      Object.entries(DEFAULT_RADAR_FILTERS).map(([key, fallback]) => {
        const value = Number(parsed[key]);
        return [key, Number.isFinite(value) && value >= 0 ? value : fallback];
      }),
    );
  } catch {
    return DEFAULT_RADAR_FILTERS;
  }
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error('El backend devolvió una respuesta no válida.');
  }
  if (!response.ok) throw new Error(result.detail || 'No se pudo completar la solicitud.');
  return result;
}

function readLocalObject(key) {
  const saved = window.localStorage.getItem(key);
  if (!saved) return {};
  const result = JSON.parse(saved);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('El formato guardado no es válido.');
  }
  return result;
}

function parseOrderHistoryCsv(csv) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];
    if (quoted) {
      if (character === '"' && csv[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field === '') {
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\n' || character === '\r') {
      row.push(field);
      if (row.some(value => value !== '')) rows.push(row);
      row = [];
      field = '';
      if (character === '\r' && csv[index + 1] === '\n') index += 1;
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error('El historial CSV contiene una celda sin cerrar.');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  const headers = ['ID', 'Fecha', 'Tipo', 'Monto Fiat', 'Monto Crypto', 'Precio', 'ITF', 'Metodos Pago', 'Estado'];
  if (!rows.length || rows[0].length !== headers.length
    || headers.some((header, index) => rows[0][index] !== header)
    || rows.slice(1).some(values => values.length !== headers.length)) {
    throw new Error('El historial CSV tiene un formato inesperado.');
  }
  return rows.slice(1).map(values => ({
    id: values[0],
    fecha: values[1],
    tipo: values[2],
    monto_fiat: values[3],
    monto_crypto: values[4],
    itf: values[6],
    metodo_pago: values[7],
    estado: values[8],
  }));
}

async function requestOrderHistory() {
  const response = await fetch(`${API_URL}/reporte/exportar-csv`);
  if (!response.ok) throw new Error('No se pudo consultar el historial completo de órdenes.');
  return parseOrderHistoryCsv(await response.text());
}

function automaticOrderBank(method) {
  const normalized = String(method || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (['bcp', 'bancodecredito', 'creditbankofperu'].some(alias => normalized.includes(alias))) return 'BCP';
  if (normalized.includes('interbank')) return 'Interbank';
  if (normalized.includes('bbva')) return 'BBVA';
  if (normalized.includes('yape')) return 'Yape';
  return null;
}

function getNewPendingOrderIds(orders, notifiedIds) {
  const activeStatuses = new Set([
    'PENDING', 'TRADING', 'BUYER_PAYED', 'BUYER_PAID', 'IN_APPEAL',
    'WAIT_PAY', 'PENDING_PAYMENT',
  ]);
  const newIds = [];
  orders.forEach(order => {
    const type = String(order.tipo || '').trim().toUpperCase();
    const status = String(order.estado || '').trim().toUpperCase();
    const id = String(order.id || '').trim();
    if (!id || !['BUY', 'SELL'].includes(type) || !activeStatuses.has(status)
      || notifiedIds.has(id)) return;
    notifiedIds.add(id);
    newIds.push(id);
  });
  return newIds;
}

function calculateOrderAccounting(orders, channels) {
  const flows = Object.fromEntries(BANKS.map(bank => [bank, {
    entries: 0,
    exits: 0,
    itf: 0,
    usdtNet: 0,
  }]));
  const completed = orders.filter(order => (
    ['4', 'COMPLETED', 'SUCCESS', 'FINISHED'].includes(String(order.estado).toUpperCase())
    && ['BUY', 'SELL'].includes(String(order.tipo).toUpperCase())
  )).map(order => {
    const amount = Number(order.monto_fiat);
    const quantity = Number(order.monto_crypto);
    const itf = Number(order.itf);
    const timestamp = Date.parse(order.fecha);
    if (!order.id || order.monto_fiat === '' || order.monto_crypto === '' || order.itf === ''
      || !Number.isFinite(amount) || amount < 0 || !Number.isFinite(quantity) || quantity <= 0
      || !Number.isFinite(itf) || itf < 0 || !Number.isFinite(timestamp)) {
      throw new Error('Una orden cerrada tiene datos insuficientes para calcular el flujo y la ganancia.');
    }
    return { ...order, amount, quantity, itf, timestamp, type: order.tipo.toUpperCase() };
  });
  let unassignedOrders = 0;
  completed.forEach(order => {
    const bank = BANKS.includes(channels[order.id]) ? channels[order.id] : automaticOrderBank(order.metodo_pago);
    if (!bank) {
      unassignedOrders += 1;
      return;
    }
    flows[bank][order.type === 'SELL' ? 'entries' : 'exits'] += order.amount;
    flows[bank].itf += order.itf;
    flows[bank].usdtNet += order.type === 'BUY' ? order.quantity : -order.quantity;
  });
  completed.sort((a, b) => a.timestamp - b.timestamp || String(a.id).localeCompare(String(b.id)));
  let quantityHeld = 0;
  let costHeld = 0;
  let realizedProfit = 0;
  let missingPurchaseCost = false;
  completed.forEach(order => {
    if (order.type === 'BUY') {
      quantityHeld += order.quantity;
      costHeld += order.amount;
    } else if (order.quantity > quantityHeld + 1e-8 || quantityHeld <= 0) {
      missingPurchaseCost = true;
    } else {
      const cost = (costHeld / quantityHeld) * order.quantity;
      realizedProfit += order.amount * (1 - SMALL_ORDER_MAKER_FEE_RATE)
        - cost * (1 + SMALL_ORDER_MAKER_FEE_RATE);
      quantityHeld -= order.quantity;
      costHeld -= cost;
      if (quantityHeld < 1e-8) {
        quantityHeld = 0;
        costHeld = 0;
      }
    }
  });
  return { flows, realizedProfit: missingPurchaseCost ? null : realizedProfit, unassignedOrders };
}

const money = value => Number(value || 0).toLocaleString('es-PE', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const price = value => Number(value || 0).toLocaleString('es-PE', {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});

const formatHistoryTime = timestamp => new Date(timestamp).toLocaleTimeString('es-PE', {
  timeZone: 'America/Lima',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const PriceHistoryChart = ({ points, targetSellPrice }) => {
  const [hoveredIndex, setHoveredIndex] = useState(null);
  const [tooltipLeft, setTooltipLeft] = useState(0);

  if (!points?.length) {
    return (
      <div className="flex min-h-64 items-center justify-center rounded-lg border border-slate-800 bg-slate-950/60 p-4 text-center text-sm text-slate-400">
        Aún no hay puntos de precio para graficar en este rango.
      </div>
    );
  }

  const width = 760;
  const height = 300;
  const padding = { top: 20, right: 24, bottom: 42, left: 60 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const prices = points.flatMap(point => [point.best_buy, point.best_sell]);
  if (targetSellPrice !== null) prices.push(targetSellPrice);
  const lowestPrice = Math.min(...prices);
  const highestPrice = Math.max(...prices);
  const rawRange = highestPrice - lowestPrice || 0.01;
  const minPrice = lowestPrice - rawRange * 0.12;
  const maxPrice = highestPrice + rawRange * 0.12;
  const firstTime = points[0].timestamp;
  const lastTime = points[points.length - 1].timestamp;
  const xFor = index => padding.left + (firstTime === lastTime
    ? plotWidth / 2
    : ((points[index].timestamp - firstTime) / (lastTime - firstTime)) * plotWidth);
  const yFor = value => padding.top
    + ((maxPrice - value) / (maxPrice - minPrice)) * plotHeight;
  const makePath = key => points.map((point, index) => (
    `${index === 0 ? 'M' : 'L'} ${xFor(index).toFixed(1)} ${yFor(point[key]).toFixed(1)}`
  )).join(' ');
  const makeArea = key => `${makePath(key)} L ${xFor(points.length - 1)} ${padding.top + plotHeight}`
    + ` L ${xFor(0)} ${padding.top + plotHeight} Z`;
  const priceTicks = Array.from({ length: 5 }, (_, index) => (
    maxPrice - (index / 4) * (maxPrice - minPrice)
  ));
  const timeIndexes = [...new Set([
    0,
    Math.floor((points.length - 1) / 2),
    points.length - 1,
  ])];
  const hoveredPoint = hoveredIndex === null ? null : points[hoveredIndex];
  const hoveredRound = hoveredPoint && calculateMakerRound(hoveredPoint.best_buy, hoveredPoint.best_sell);
  const updateHover = event => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const mouseX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
    const svgX = (mouseX / bounds.width) * width;
    const nearest = points.reduce((bestIndex, point, index) => (
      Math.abs(xFor(index) - svgX) < Math.abs(xFor(bestIndex) - svgX) ? index : bestIndex
    ), 0);
    const tooltipWidth = Math.min(224, bounds.width - 16);
    const preferredLeft = mouseX > bounds.width / 2
      ? mouseX - tooltipWidth - 12
      : mouseX + 12;
    setTooltipLeft(Math.max(8, Math.min(preferredLeft, bounds.width - tooltipWidth - 8)));
    setHoveredIndex(nearest);
  };

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 sm:p-4">
      <div className="mb-2 flex flex-wrap gap-4 text-xs font-semibold">
        <span className="flex items-center gap-2 text-green-300">
          <span className="h-0.5 w-4 bg-green-400" /> Compra (SELL)
        </span>
        <span className="flex items-center gap-2 text-cyan-300">
          <span className="h-0.5 w-4 bg-cyan-400" /> Venta (BUY)
        </span>
        {targetSellPrice !== null && (
          <span className="flex items-center gap-2 text-amber-300">
            <span className="h-0.5 w-4 bg-amber-400" /> Venta objetivo S/ {price(targetSellPrice)}
          </span>
        )}
      </div>
      <div className="relative">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-auto w-full touch-pan-y"
          role="img"
          aria-label="Historial de precios de compra y venta USDT/PEN"
          onPointerMove={updateHover}
          onPointerLeave={() => setHoveredIndex(null)}
          onClick={updateHover}
        >
        <defs>
          <linearGradient id="history-buy-area" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="#4ade80" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#4ade80" stopOpacity="0.01" />
          </linearGradient>
          <linearGradient id="history-sell-area" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {priceTicks.map((tick, index) => {
          const y = padding.top + (index / 4) * plotHeight;
          return (
            <g key={index}>
              <line x1={padding.left} y1={y} x2={width - padding.right} y2={y} stroke="#334155" strokeDasharray="4 5" />
              <text x={padding.left - 8} y={y + 4} textAnchor="end" fill="#94a3b8" fontSize="11">
                {price(tick)}
              </text>
            </g>
          );
        })}
        <path d={makeArea('best_buy')} fill="url(#history-buy-area)" />
        <path d={makeArea('best_sell')} fill="url(#history-sell-area)" />
        {targetSellPrice !== null && (
          <line x1={padding.left} y1={yFor(targetSellPrice)} x2={width - padding.right} y2={yFor(targetSellPrice)} stroke="#fbbf24" strokeDasharray="6 5" />
        )}
        <path d={makePath('best_buy')} fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        <path d={makePath('best_sell')} fill="none" stroke="#22d3ee" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        {hoveredPoint && (
          <g pointerEvents="none">
            <line x1={xFor(hoveredIndex)} y1={padding.top} x2={xFor(hoveredIndex)} y2={padding.top + plotHeight} stroke="#cbd5e1" strokeDasharray="4 4" />
            <circle cx={xFor(hoveredIndex)} cy={yFor(hoveredPoint.best_buy)} r="5" fill="#4ade80" stroke="#0f172a" strokeWidth="2" />
            <circle cx={xFor(hoveredIndex)} cy={yFor(hoveredPoint.best_sell)} r="5" fill="#22d3ee" stroke="#0f172a" strokeWidth="2" />
          </g>
        )}
        {points.length > 1 && timeIndexes.map(index => (
          <text
            key={index}
            x={xFor(index)}
            y={height - 12}
            textAnchor={index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}
            fill="#94a3b8"
            fontSize="11"
          >
            {formatHistoryTime(points[index].ts)}
          </text>
        ))}
        {points.length === 1 && (
          <text x={xFor(0)} y={height - 12} textAnchor="middle" fill="#94a3b8" fontSize="11">
            {formatHistoryTime(points[0].ts)}
          </text>
        )}
        </svg>
        {hoveredPoint && hoveredRound && (
          <div
            className="pointer-events-none absolute top-2 z-10 w-56 max-w-[calc(100%-1rem)] rounded-lg border border-slate-600 bg-slate-900/95 p-3 text-xs text-slate-200 shadow-xl"
            style={{ left: tooltipLeft }}
            role="tooltip"
          >
            <p className="mb-2 font-bold text-white">{formatHistoryTime(hoveredPoint.ts)} · hora Perú</p>
            <p className="text-green-300">Compra (SELL): S/ {price(hoveredPoint.best_buy)}</p>
            <p className="mt-1 text-cyan-300">Venta (BUY): S/ {price(hoveredPoint.best_sell)}</p>
            <p className="mt-2">Spread bruto: {((hoveredPoint.best_sell / hoveredPoint.best_buy - 1) * 100).toFixed(3)}%</p>
            <p>Spread neto (-0.50% Maker): {hoveredRound.netSpreadPct.toFixed(3)}%</p>
            <p className="mt-1 font-bold text-white">Vuelta S/ 300: {hoveredRound.netProfit >= 0 ? '+' : '-'}S/ {money(Math.abs(hoveredRound.netProfit))}</p>
          </div>
        )}
      </div>
    </div>
  );
};

const SMALL_ORDER_MAKER_FEE_RATE = 0.0025;
const SMALL_ORDER_ROUND_CAPITAL = 300;

const minimumInventorySellPrice = (cost, quantity, profit) => {
  const rawPrice = (cost * (1 + SMALL_ORDER_MAKER_FEE_RATE) + profit / quantity)
    / (1 - SMALL_ORDER_MAKER_FEE_RATE);
  return Math.ceil(rawPrice * 1000 - 1e-9) / 1000;
};

const calculateMakerRound = (buyPriceValue, sellPriceValue, capital = SMALL_ORDER_ROUND_CAPITAL) => {
  const buyPrice = Number(buyPriceValue);
  const sellPrice = Number(sellPriceValue);
  if (!Number.isFinite(buyPrice) || buyPrice <= 0
    || !Number.isFinite(sellPrice) || sellPrice <= 0) return null;
  const netPerUsdt = sellPrice - buyPrice
    - (buyPrice + sellPrice) * SMALL_ORDER_MAKER_FEE_RATE;
  return {
    buyPrice,
    sellPrice,
    netPerUsdt,
    netProfit: (capital / buyPrice) * netPerUsdt,
    netSpreadPct: (netPerUsdt / buyPrice) * 100,
  };
};

const historyHourFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Lima',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

const PriceHistoryDetails = ({ rawPoints, targetSellPrice }) => {
  const { points, hours, changes, bestHour, invalidCount, invalidFormat } = useMemo(() => {
    const invalidFormat = rawPoints != null && !Array.isArray(rawPoints);
    const sourcePoints = Array.isArray(rawPoints) ? rawPoints : [];
    const validPoints = sourcePoints.map(point => {
      if (!point || typeof point !== 'object') return null;
      const timestamp = Date.parse(point.ts);
      const buy = point.best_buy == null ? NaN : Number(point.best_buy);
      const sell = point.best_sell == null ? NaN : Number(point.best_sell);
      const round = calculateMakerRound(buy, sell);
      return round && Number.isFinite(timestamp)
        ? { ...point, timestamp, best_buy: buy, best_sell: sell, round }
        : null;
    }).filter(Boolean).sort((a, b) => a.timestamp - b.timestamp);
    const groups = new Map();
    const priceChanges = [];
    validPoints.forEach((point, index) => {
      const parts = Object.fromEntries(historyHourFormatter.formatToParts(new Date(point.timestamp))
        .map(part => [part.type, part.value]));
      const key = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}`;
      if (!groups.has(key)) groups.set(key, {
        key,
        label: `${parts.day}/${parts.month} ${parts.hour}:00 - ${parts.hour}:59`,
        minBuy: point.best_buy,
        maxSell: point.best_sell,
        sumBuy: 0,
        sumSell: 0,
        count: 0,
        bestSpread: point.round.netSpreadPct,
      });
      const group = groups.get(key);
      group.minBuy = Math.min(group.minBuy, point.best_buy);
      group.maxSell = Math.max(group.maxSell, point.best_sell);
      group.sumBuy += point.best_buy;
      group.sumSell += point.best_sell;
      group.count += 1;
      group.bestSpread = Math.max(group.bestSpread, point.round.netSpreadPct);
      if (index > 0) {
        const previous = validPoints[index - 1];
        const buyDiff = point.best_buy - previous.best_buy;
        const sellDiff = point.best_sell - previous.best_sell;
        if (buyDiff !== 0 || sellDiff !== 0) {
          priceChanges.push({ ...point, buyDiff, sellDiff, index });
        }
      }
    });
    const hourly = [...groups.values()];
    const best = hourly.reduce((current, hour) => (
      !current || hour.bestSpread > current.bestSpread ? hour : current
    ), null);
    const avgBuy = validPoints.reduce((sum, point) => sum + point.best_buy, 0) / validPoints.length;
    const avgSell = validPoints.reduce((sum, point) => sum + point.best_sell, 0) / validPoints.length;
    hourly.forEach(hour => {
      hour.avgBuy = hour.sumBuy / hour.count;
      hour.avgSell = hour.sumSell / hour.count;
      const buyAdvantage = (avgBuy - hour.avgBuy) / avgBuy;
      const sellAdvantage = (hour.avgSell - avgSell) / avgSell;
      hour.advice = buyAdvantage > 0 && buyAdvantage >= sellAdvantage
        ? 'Comprar'
        : sellAdvantage > 0 ? 'Vender' : 'Esperar';
    });
    return {
      points: validPoints,
      hours: hourly,
      changes: priceChanges.reverse(),
      bestHour: best,
      invalidCount: sourcePoints.length - validPoints.length,
      invalidFormat,
    };
  }, [rawPoints]);
  const adviceClasses = {
    Comprar: 'bg-green-950 text-green-300',
    Vender: 'bg-cyan-950 text-cyan-300',
    Esperar: 'bg-slate-800 text-slate-300',
  };
  const difference = value => value === 0 ? (
    <span className="text-slate-500">—</span>
  ) : (
    <span className={value > 0 ? 'text-green-400' : 'text-red-400'}>
      {value > 0 ? '▲ +' : '▼ -'}{Math.abs(value).toFixed(3)}
    </span>
  );

  return (
    <>
      {(invalidFormat || invalidCount > 0) && (
        <p className="rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-xs text-amber-200" role="alert">
          {invalidFormat
            ? 'El historial recibido tiene un formato no válido.'
            : `Se omitieron ${invalidCount} puntos con fecha o precio no válido.`}
        </p>
      )}
      <PriceHistoryChart points={points} targetSellPrice={targetSellPrice} />
      <section className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
        <h3 className="text-sm font-bold text-slate-100">Análisis por hora</h3>
        <p className="mt-1 text-xs text-slate-400">
          Hora Perú. Mejor hora = mayor spread neto observado en un mismo punto. La recomendación compara promedios de cada hora con el promedio del rango; es orientativa.
        </p>
        {hours.length === 0 ? (
          <p className="mt-3 text-xs text-slate-500">Sin datos suficientes para analizar este rango.</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full whitespace-nowrap text-left text-xs">
              <thead className="text-slate-400">
                <tr>
                  <th className="p-2">Hora</th>
                  <th className="p-2">Mín. Compra</th>
                  <th className="p-2">Máx. Venta</th>
                  <th className="p-2">Prom. Compra / Venta</th>
                  <th className="p-2">Mejor Spread Neto</th>
                  <th className="p-2">Recomendación</th>
                </tr>
              </thead>
              <tbody>
                {hours.map(hour => (
                  <tr key={hour.key} className={`border-t border-slate-800 ${hour.key === bestHour?.key ? 'bg-violet-950/40' : ''}`}>
                    <td className="p-2 font-semibold text-slate-200">
                      {hour.label}{hour.key === bestHour?.key && <span className="ml-2 text-violet-300">Mejor hora</span>}
                    </td>
                    <td className="p-2 text-green-300">S/ {price(hour.minBuy)}</td>
                    <td className="p-2 text-cyan-300">S/ {price(hour.maxSell)}</td>
                    <td className="p-2 text-slate-300">S/ {price(hour.avgBuy)} / {price(hour.avgSell)}</td>
                    <td className="p-2 text-slate-200">{hour.bestSpread.toFixed(3)}%</td>
                    <td className="p-2">
                      <span className={`rounded-full px-2 py-1 font-semibold ${adviceClasses[hour.advice]}`}>{hour.advice}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
        <h3 className="text-sm font-bold text-slate-100">Historial de cambios</h3>
        <p className="mt-1 text-xs text-slate-400">Variaciones respecto al punto anterior · hora Perú · más recientes primero.</p>
        {changes.length === 0 ? (
          <p className="mt-3 text-xs text-slate-500">No hay cambios de precio en este rango.</p>
        ) : (
          <div className="mt-3 max-h-64 overflow-auto">
            <table className="w-full whitespace-nowrap text-left text-xs">
              <thead className="sticky top-0 bg-slate-950 text-slate-400">
                <tr>
                  <th className="p-2">Hora</th>
                  <th className="p-2">Compra (SELL)</th>
                  <th className="p-2">Venta (BUY)</th>
                  <th className="p-2">Spread neto (-0.50%)</th>
                </tr>
              </thead>
              <tbody>
                {changes.map(point => (
                  <tr key={`${point.timestamp}-${point.index}`} className="border-t border-slate-800">
                    <td className="p-2 text-slate-300">{new Date(point.timestamp).toLocaleDateString('es-PE', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit' })} {formatHistoryTime(point.ts)}</td>
                    <td className="p-2 text-slate-200">S/ {price(point.best_buy)} <span className="ml-1">{difference(point.buyDiff)}</span></td>
                    <td className="p-2 text-slate-200">S/ {price(point.best_sell)} <span className="ml-1">{difference(point.sellDiff)}</span></td>
                    <td className="p-2 text-slate-200">{point.round.netSpreadPct.toFixed(3)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
};

const evaluateSmallOrderTop10 = (scan, minimumProfit) => {
  const buyAds = scan?.books?.SELL?.slice(0, 10) || [];
  const sellAds = scan?.books?.BUY?.slice(0, 10) || [];
  const pairs = [];

  buyAds.forEach((buyAd, buyIndex) => {
    sellAds.forEach((sellAd, sellIndex) => {
      const calculation = calculateMakerRound(buyAd.price, sellAd.price);
      if (!calculation) return;
      pairs.push({
        buyPosition: buyIndex + 1,
        sellPosition: sellIndex + 1,
        ...calculation,
      });
    });
  });

  const byRotationPriority = (first, second) => (
    first.buyPosition + first.sellPosition - second.buyPosition - second.sellPosition
    || Math.max(first.buyPosition, first.sellPosition)
      - Math.max(second.buyPosition, second.sellPosition)
    || second.netProfit - first.netProfit
  );
  const targetPairs = pairs
    .filter(pair => pair.netProfit >= minimumProfit)
    .sort(byRotationPriority);
  const bestProfitPair = [...pairs].sort((first, second) => (
    second.netProfit - first.netProfit || byRotationPriority(first, second)
  ))[0] || null;

  return {
    bestPair: targetPairs[0] || bestProfitPair,
    hasTargetPair: targetPairs.length > 0,
    hasProfitablePair: pairs.some(pair => pair.netProfit > 0),
  };
};

const DashboardP2P = () => {
  const [radar, setRadar] = useState(null);
  const [radarError, setRadarError] = useState('');
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [audioMessage, setAudioMessage] = useState('');
  const [summary, setSummary] = useState(EMPTY_SUMMARY);
  const [summaryLoaded, setSummaryLoaded] = useState(false);
  const [allOrders, setAllOrders] = useState(null);
  const [orderHistoryError, setOrderHistoryError] = useState('');
  const [orderChannels, setOrderChannels] = useState({});
  const [localSettingsReady, setLocalSettingsReady] = useState(false);
  const [localSettingsError, setLocalSettingsError] = useState('');
  const [pageError, setPageError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const syncInFlightRef = useRef(false);
  const [minimumProfitTarget, setMinimumProfitTarget] = useState('0.30');
  const [targetSellPrice, setTargetSellPrice] = useState('3.520');
  const [copyMessage, setCopyMessage] = useState('');
  const [protectedAds, setProtectedAds] = useState(readProtectedAd);
  const [protectedAdDrafts, setProtectedAdDrafts] = useState({
    USDT: { COMPRA: '', VENTA: '' },
    USDC: { COMPRA: '', VENTA: '' },
  });
  const [radarFilters, setRadarFilters] = useState(() => {
    const saved = readRadarFilters();
    return { min_yape: String(saved.min_yape), min_bancos: String(saved.min_bancos) };
  });
  const [capitalVuelta, setCapitalVuelta] = useState('300');
  const [smallOrderAmount, setSmallOrderAmount] = useState('50');
  const [smallOrderPayTypes, setSmallOrderPayTypes] = useState([
    'Yape',
    'Interbank',
    'CreditBankofPeru',
  ]);
  const [includeUnverified, setIncludeUnverified] = useState(true);
  const [smallOrderSide, setSmallOrderSide] = useState('SELL');
  const [smallOrderScan, setSmallOrderScan] = useState(null);
  const [smallOrderScanError, setSmallOrderScanError] = useState('');
  const [smallOrderScanLoading, setSmallOrderScanLoading] = useState(false);
  const [scannerTab, setScannerTab] = useState('live');
  const [historyRange, setHistoryRange] = useState('today');
  const [priceHistory, setPriceHistory] = useState(null);
  const [priceHistoryLoading, setPriceHistoryLoading] = useState(false);
  const [priceHistoryError, setPriceHistoryError] = useState('');
  const [aiRecommendation, setAiRecommendation] = useState(null);
  const [aiAnalysisError, setAiAnalysisError] = useState('');
  const [aiAnalysisLoading, setAiAnalysisLoading] = useState(false);
  const [advisorMessages, setAdvisorMessages] = useState([]);
  const [advisorFeedback, setAdvisorFeedback] = useState('');
  const [orderSoundEnabled, setOrderSoundEnabled] = useState(true);
  const [orderSoundMessage, setOrderSoundMessage] = useState('');
  const advisorLastAdviceRef = useRef({});
  const advisorOrdersRef = useRef(null);
  const advisorScrollRef = useRef(null);
  const notifiedPendingOrderIdsRef = useRef(new Set());
  const orderAlertsInitializedRef = useRef(false);
  const audioContextRef = useRef(null);
  const soundEnabledRef = useRef(false);
  const previousSignalRef = useRef(false);
  const protectedAdsRef = useRef(protectedAds);
  const previousProtectionAlertRef = useRef({
    USDT: { COMPRA: false, VENTA: false },
    USDC: { COMPRA: false, VENTA: false },
  });
  const radarFiltersRef = useRef(readRadarFilters());
  const smallOrderScanRef = useRef(smallOrderScan);
  smallOrderScanRef.current = smallOrderScan;
  const lastAiCallAtRef = useRef(0);
  const lastAutoAiKeyRef = useRef(null);
  const pendingAutoAiKeyRef = useRef(null);
  const aiAnalysisInFlightRef = useRef(false);
  const analyzeP2PWithAIRef = useRef(null);
  const autoAnalysisKeyRef = useRef('');

  const playOrderAlertSound = async (unlock = false) => {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      setOrderSoundMessage('Este navegador no admite audio para órdenes.');
      return;
    }

    try {
      let context = audioContextRef.current;
      if (!unlock && (!context || context.state !== 'running')) {
        setOrderSoundMessage('Pulsa «Probar sonido» para habilitar las alertas de órdenes.');
        return;
      }
      if (!context) {
        context = new AudioContextClass();
        audioContextRef.current = context;
      }
      if (unlock && context.state === 'suspended') await context.resume();
      if (context.state !== 'running') {
        setOrderSoundMessage('No se pudo habilitar el audio; prueba de nuevo.');
        return;
      }

      const start = context.currentTime;
      [523.25, 659.25].forEach((frequency, index) => {
        const toneStart = start + index * 0.18;
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(frequency, toneStart);
        gain.gain.setValueAtTime(0.0001, toneStart);
        gain.gain.exponentialRampToValueAtTime(0.05, toneStart + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, toneStart + 0.3);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.onended = () => {
          oscillator.disconnect();
          gain.disconnect();
        };
        oscillator.start(toneStart);
        oscillator.stop(toneStart + 0.31);
      });
      setOrderSoundMessage('');
    } catch {
      setOrderSoundMessage('No se pudo reproducir la alerta de órdenes.');
    }
  };

  const tocarTimbreAlerta = async () => {
    const AudioContextClass = window.AudioContext;
    if (!AudioContextClass) {
      setAudioMessage('Este navegador no admite Web Audio.');
      return;
    }

    try {
      const context = audioContextRef.current || new AudioContextClass();
      audioContextRef.current = context;
      if (context.state === 'suspended') await context.resume();

      const start = context.currentTime;
      [880, 1175].forEach((frequency, index) => {
        const toneStart = start + index * 0.2;
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(frequency, toneStart);
        gain.gain.setValueAtTime(0.0001, toneStart);
        gain.gain.exponentialRampToValueAtTime(0.16, toneStart + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, toneStart + 0.19);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(toneStart);
        oscillator.stop(toneStart + 0.2);
      });
    } catch {
      setAudioMessage('No se pudo reproducir el timbre.');
    }
  };

  const notifySignal = signal => {
    if (!soundEnabledRef.current || !('Notification' in window) || Notification.permission !== 'granted') return;

    if (signal.signal === 'COMPRAR') {
      try {
        new Notification(`Radar P2P: COMPRAR ${signal.signal_asset}`, {
          body: `${signal.signal_mode} · Spread neto ${Number(signal.spread_neto_pct).toFixed(3)}% · Compra ${signal.buy_bank} a S/ ${price(signal.buy_price)} · venta ${signal.sell_bank} a S/ ${price(signal.sell_price)}`,
        });
      } catch {
        setAudioMessage('No se pudo mostrar la notificación de escritorio.');
      }
      return;
    }

    if (signal.senal === 'OPERAR MAKER') {
      try {
        new Notification('Radar P2P: OPERAR MAKER', {
          body: `Compra ${signal.compra_banco} a S/ ${price(signal.compra_precio)} · venta ${signal.venta_banco} a S/ ${price(signal.venta_precio)} · neto S/ ${money(signal.ganancia_vuelta)} por S/ ${money(signal.capital_vuelta)}`,
        });
      } catch {
        setAudioMessage('No se pudo mostrar la notificación de escritorio.');
      }
      return;
    }

    const isBuy = signal.senal === 'COMPRAR AHORA';
    const bank = isBuy ? signal.compra_banco : signal.venta_banco;
    const suggestedPrice = isBuy ? signal.compra_precio : signal.venta_precio;
    const profit = signal.ganancia_vuelta;
    try {
      new Notification(`Radar P2P: ${signal.senal}`, {
        body: `${bank} · S/ ${price(suggestedPrice)} · Ganancia neta estimada S/ ${money(profit)} por S/ ${money(signal.capital_vuelta)}`,
      });
    } catch {
      setAudioMessage('No se pudo mostrar la notificación de escritorio.');
    }
  };

  const notifyProtectedAd = (ad, marketPrice, message) => {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      new Notification(`Radar P2P ${ad.asset}: ¡AJUSTAR ANUNCIO!`, {
        body: `${message} · Tu precio: S/ ${price(ad.precio)} · Mercado: S/ ${price(marketPrice)}`,
      });
    } catch {
      setAudioMessage('No se pudo mostrar la notificación de escritorio.');
    }
  };

  const setSoundPreference = async enabled => {
    if (!enabled) {
      soundEnabledRef.current = false;
      setSoundEnabled(false);
      setAudioMessage('Sonido desactivado.');
      return;
    }

    soundEnabledRef.current = true;
    setSoundEnabled(true);
    setAudioMessage('');
    let permissionRequest;
    if ('Notification' in window && Notification.permission === 'default') {
      try {
        permissionRequest = Notification.requestPermission();
      } catch {
        setAudioMessage('Sonido activado; no se pudo solicitar permiso de notificaciones.');
      }
    }
    await tocarTimbreAlerta();
    if (permissionRequest) {
      try {
        const permission = await permissionRequest;
        setAudioMessage(
          permission === 'granted'
            ? 'Sonido y notificaciones activados.'
            : 'Sonido activado; permiso de notificaciones no concedido.',
        );
      } catch {
        setAudioMessage('Sonido activado; no se pudo solicitar permiso de notificaciones.');
      }
    } else if (!('Notification' in window)) {
      setAudioMessage('Sonido activado; este navegador no admite notificaciones.');
    } else {
      setAudioMessage(Notification.permission === 'granted'
        ? 'Sonido y notificaciones activados.'
        : 'Sonido activado; permiso de notificaciones no concedido.');
    }
  };

  const refreshDashboardData = async () => {
    const nextSummary = await requestJson(`${API_URL}/resumen-real`);
    setSummary(nextSummary);
    setSummaryLoaded(true);
    setPageError('');
    try {
      const history = await requestOrderHistory();
      setAllOrders(history);
      setOrderHistoryError('');
    } catch (error) {
      setAllOrders(null);
      setOrderHistoryError(error.message);
    }
  };

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(ORDER_SOUND_STORAGE_KEY);
      if (saved === 'on' || saved === 'off') {
        setOrderSoundEnabled(saved === 'on');
      } else if (saved !== null) {
        setOrderSoundMessage('La preferencia de sonido guardada no es válida; se usará ON.');
      }
    } catch {
      setOrderSoundMessage('No se pudo leer la preferencia de sonido; se usará ON.');
    }
  }, []);

  const setOrderSoundPreference = enabled => {
    try {
      window.localStorage.setItem(ORDER_SOUND_STORAGE_KEY, enabled ? 'on' : 'off');
      setOrderSoundEnabled(enabled);
      setOrderSoundMessage(enabled && audioContextRef.current?.state !== 'running'
        ? 'Pulsa «Probar sonido» para habilitar las alertas de órdenes.'
        : '');
    } catch {
      setOrderSoundMessage('No se pudo guardar la preferencia de sonido de órdenes.');
    }
  };

  useEffect(() => {
    if (!allOrders) return;
    const newIds = getNewPendingOrderIds(allOrders, notifiedPendingOrderIdsRef.current);
    if (orderAlertsInitializedRef.current && newIds.length > 0 && orderSoundEnabled) {
      playOrderAlertSound();
    }
    orderAlertsInitializedRef.current = true;
  }, [allOrders, orderSoundEnabled]);

  useEffect(() => {
    try {
      setOrderChannels(readLocalObject(ORDER_CHANNELS_STORAGE_KEY));
      setLocalSettingsReady(true);
    } catch (error) {
      setLocalSettingsError(`No se pudieron leer las preferencias locales: ${error.message}`);
    }
  }, []);

  const updateRadarFilter = (key, value) => {
    const fallback = DEFAULT_RADAR_FILTERS[key];
    const parsedValue = value === '' ? fallback : Number(value);
    setRadarFilters(current => ({ ...current, [key]: value }));
    if (!Number.isFinite(parsedValue) || parsedValue < 0) return;

    const nextFilters = { ...radarFiltersRef.current, [key]: parsedValue };
    radarFiltersRef.current = nextFilters;
    try {
      window.localStorage.setItem(RADAR_FILTERS_STORAGE_KEY, JSON.stringify(nextFilters));
      setRadarError('');
    } catch {
      setRadarError('No se pudieron guardar los filtros del radar en el almacenamiento local.');
    }
  };

  useEffect(() => {
    let active = true;
    let controller;
    const capital = Number(capitalVuelta);
    if (!Number.isFinite(capital) || capital <= 0) return undefined;

    const refreshRadar = async () => {
      controller?.abort();
      controller = new AbortController();
      try {
        const query = new URLSearchParams({
          min_yape: String(radarFiltersRef.current.min_yape),
          min_bancos: String(radarFiltersRef.current.min_bancos),
          capital_vuelta: String(capital),
        });
        const result = await requestJson(`${API_URL}/radar/senal-automatica?${query}`, {
          signal: controller.signal,
        });
        if (active) {
          const smallScan = smallOrderScanRef.current;
          PROTECTED_ASSETS.forEach(asset => {
            const store = result.passive_stores?.[asset.toLowerCase()];
            PROTECTED_TYPES.forEach(tipo => {
              const fixedPrice = protectedAdsRef.current[asset][tipo];
              const marketPrice = Number(asset === 'USDT'
                ? (tipo === 'COMPRA' ? smallScan?.best_buy_price : smallScan?.best_sell_price)
                : (tipo === 'COMPRA' ? store?.buy_price : store?.sell_price));
              const hasMarketPrice = asset === 'USDT'
                ? Boolean(smallScan && !smallScan.stale && Number.isFinite(marketPrice) && marketPrice > 0)
                : Boolean(store?.available) && Number.isFinite(marketPrice);
              const isDanger = fixedPrice !== null && hasMarketPrice
                && (tipo === 'COMPRA'
                  ? marketPrice < fixedPrice - 0.005
                  : marketPrice > fixedPrice + 0.005);
              if (isDanger && !previousProtectionAlertRef.current[asset][tipo]) {
                const message = tipo === 'COMPRA' ? 'Mercado bajó' : 'Mercado subió';
                if (soundEnabledRef.current) tocarTimbreAlerta();
                notifyProtectedAd({ asset, tipo, precio: fixedPrice }, marketPrice, message);
              }
              previousProtectionAlertRef.current[asset][tipo] = Boolean(isDanger);
            });
          });

          const hasProfitablePassiveStore = Boolean(result.passive_stores?.best_alert?.exceeds_threshold);
          if (hasProfitablePassiveStore && !previousSignalRef.current && soundEnabledRef.current) {
            tocarTimbreAlerta();
            notifySignal(result);
          }
          previousSignalRef.current = hasProfitablePassiveStore;
          setRadar(result);
          setRadarError('');
        }
      } catch (error) {
        if (active && error.name !== 'AbortError') setRadarError(error.message);
      }
    };

    refreshRadar();
    const timer = window.setInterval(refreshRadar, 30000);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(timer);
    };
  }, [capitalVuelta]);

  useEffect(() => {
    const amount = Number(smallOrderAmount);
    if (!Number.isFinite(amount) || amount < 30 || amount > 50) return undefined;

    let active = true;
    let controller;
    let timer;
    const refreshSmallOrderScan = async () => {
      controller = new AbortController();
      setSmallOrderScanLoading(true);
      try {
        const result = await requestJson(`${API_URL}/api/binance/escaneo-pequeno`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount,
            pay_types: smallOrderPayTypes,
            include_unverified: includeUnverified,
          }),
          signal: controller.signal,
        });
        if (active) {
          setSmallOrderScan(result);
          setSmallOrderScanError('');
        }
      } catch (error) {
        if (active && error.name !== 'AbortError') setSmallOrderScanError(error.message);
      } finally {
        if (active) {
          setSmallOrderScanLoading(false);
          timer = window.setTimeout(refreshSmallOrderScan, 15000);
        }
      }
    };

    const initialRequest = window.setTimeout(refreshSmallOrderScan, 250);
    return () => {
      active = false;
      controller?.abort();
      window.clearTimeout(initialRequest);
      window.clearTimeout(timer);
    };
  }, [smallOrderAmount, smallOrderPayTypes, includeUnverified]);

  useEffect(() => {
    const amount = Number(smallOrderAmount);
    if (!Number.isFinite(amount) || amount <= 0) return undefined;

    let active = true;
    let controller;
    const loadPriceHistory = async () => {
      controller?.abort();
      controller = new AbortController();
      setPriceHistoryLoading(true);
      const query = new URLSearchParams({ amount_pen: String(amount) });
      if (historyRange === 'today') query.set('hoy', 'true');
      else query.set('horas', historyRange === '12h' ? '12' : '24');

      try {
        const result = await requestJson(`${API_URL}/api/p2p/historial-precios?${query}`, {
          signal: controller.signal,
        });
        if (active) {
          setPriceHistory(result);
          setPriceHistoryError('');
        }
      } catch (error) {
        if (active && error.name !== 'AbortError') setPriceHistoryError(error.message);
      } finally {
        if (active) setPriceHistoryLoading(false);
      }
    };

    loadPriceHistory();
    const timer = window.setInterval(loadPriceHistory, 60000);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(timer);
    };
  }, [historyRange, smallOrderAmount]);

  useEffect(() => {
    let active = true;
    requestJson(`${API_URL}/anuncios-protegidos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(protectedAds.USDT),
    }).catch(error => {
      if (active) setPageError(error.message);
    });
    return () => {
      active = false;
    };
  }, [protectedAds]);

  useEffect(() => {
    let active = true;
    const synchronizeBinance = async () => {
      let syncPromise = syncInFlightRef.current;
      if (!syncPromise) {
        setSyncing(true);
        setPageError('');
        syncPromise = (async () => {
          try {
            await requestJson(`${API_URL}/binance/sincronizar`, { method: 'POST' });
            await refreshDashboardData();
            return { success: true };
          } catch (error) {
            return { success: false, error };
          } finally {
            syncInFlightRef.current = null;
          }
        })();
        syncInFlightRef.current = syncPromise;
      }

      const result = await syncPromise;
      if (!active) return;
      setSyncing(false);
      if (!result.success) {
        setPageError(result.error.message);
        return;
      }

      const time = new Date().toLocaleTimeString('es-PE', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
      setSyncMessage(`Auto-sync: ${time}`);
    };

    synchronizeBinance();
    const timer = window.setInterval(synchronizeBinance, 60000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const setOrderChannel = (orderId, bank) => {
    const next = { ...orderChannels };
    if (bank === 'Auto') delete next[orderId];
    else next[orderId] = bank;
    try {
      window.localStorage.setItem(ORDER_CHANNELS_STORAGE_KEY, JSON.stringify(next));
      setOrderChannels(next);
      setPageError('');
    } catch (error) {
      setPageError(`No se pudo guardar la reasignación local: ${error.message}`);
    }
  };

  const copyPrice = async value => {
    try {
      await navigator.clipboard.writeText(String(value));
      setCopyMessage('Precio copiado');
    } catch {
      setCopyMessage('No se pudo copiar el precio');
    }
    window.setTimeout(() => setCopyMessage(''), 2000);
  };

  const analyzeP2PWithAI = async () => {
    if (aiAnalysisInFlightRef.current) return;
    aiAnalysisInFlightRef.current = true;
    lastAiCallAtRef.current = Date.now();
    const requestAnalysisKey = autoAnalysisKeyRef.current;
    setAiAnalysisLoading(true);
    setAiAnalysisError('');
    try {
      const result = await requestJson(`${API_URL}/api/ia/analizar-p2p`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: Number(smallOrderAmount),
          pay_types: smallOrderPayTypes,
          include_unverified: includeUnverified,
          capital: SMALL_ORDER_ROUND_CAPITAL,
          commission_pct: 0.5,
          active_buy_price: smallOrderScan?.best_buy_price ?? null,
          active_sell_price: smallOrderScan?.best_sell_price ?? null,
        }),
      });
      setAiRecommendation({
        ...result,
        capital_vuelta: SMALL_ORDER_ROUND_CAPITAL,
        analysis_key: requestAnalysisKey,
      });
    } catch (error) {
      setAiAnalysisError(error.message);
    } finally {
      aiAnalysisInFlightRef.current = false;
      setAiAnalysisLoading(false);
    }
  };
  analyzeP2PWithAIRef.current = analyzeP2PWithAI;

  const toggleProtectedAd = (asset, tipo) => {
    const currentPrice = protectedAdsRef.current[asset][tipo];
    let nextAds;
    if (currentPrice !== null) {
      nextAds = {
        ...protectedAdsRef.current,
        [asset]: { ...protectedAdsRef.current[asset], [tipo]: null },
      };
    } else {
      const parsedPrice = Number(protectedAdDrafts[asset][tipo]);
      if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
        setPageError(`Ingresa un precio válido para proteger el anuncio ${tipo.toLowerCase()} de ${asset}.`);
        return;
      }
      nextAds = {
        ...protectedAdsRef.current,
        [asset]: { ...protectedAdsRef.current[asset], [tipo]: parsedPrice },
      };
    }
    try {
      window.localStorage.setItem(PROTECTED_AD_STORAGE_KEY, JSON.stringify(nextAds));
      protectedAdsRef.current = nextAds;
      setProtectedAds(nextAds);
      previousProtectionAlertRef.current[asset][tipo] = false;
      setPageError('');
    } catch {
      setPageError('No se pudo guardar el anuncio protegido en el almacenamiento local.');
    }
  };

  const currentSmallOrderPayTypesKey = [...smallOrderPayTypes].sort().join('|');
  const scannedSmallOrderPayTypesKey = [...(smallOrderScan?.pay_types || [])].sort().join('|');
  const parsedSmallOrderAmount = Number(smallOrderAmount);
  const isSmallOrderAmountValid = Number.isFinite(parsedSmallOrderAmount)
    && parsedSmallOrderAmount >= 30
    && parsedSmallOrderAmount <= 50;
  const smallOrderScanMatchesFilters = Boolean(smallOrderScan)
    && isSmallOrderAmountValid
    && Number(smallOrderScan.amount) === Number(smallOrderAmount)
    && Boolean(smallOrderScan.include_unverified) === includeUnverified
    && scannedSmallOrderPayTypesKey === currentSmallOrderPayTypesKey;
  const smallOrderScanReadyForAI = smallOrderScanMatchesFilters && !smallOrderScan.stale;
  const protectionStatus = Object.fromEntries(PROTECTED_ASSETS.map(asset => {
    const store = radar?.passive_stores?.[asset.toLowerCase()];
    const statuses = Object.fromEntries(PROTECTED_TYPES.map(tipo => {
      const marketPrice = Number(asset === 'USDT'
        ? (tipo === 'COMPRA' ? smallOrderScan?.best_buy_price : smallOrderScan?.best_sell_price)
        : (tipo === 'COMPRA' ? store?.buy_price : store?.sell_price));
      const fixedPrice = protectedAds[asset][tipo];
      const hasMarketPrice = asset === 'USDT'
        ? smallOrderScanReadyForAI && Number.isFinite(marketPrice) && marketPrice > 0
        : Boolean(store?.available) && Number.isFinite(marketPrice);
      const isDanger = fixedPrice !== null && hasMarketPrice
        && (tipo === 'COMPRA'
          ? marketPrice < fixedPrice - 0.005
          : marketPrice > fixedPrice + 0.005);
      return [tipo, { hasMarketPrice, isDanger }];
    }));
    return [asset, statuses];
  }));

  const isPositiveSignal = radar?.signal === 'COMPRAR';
  const isWaiting = !radar || !isPositiveSignal;
  const signalClass = isWaiting
    ? 'border-amber-500 bg-amber-500/10 text-amber-300'
    : 'border-green-500 bg-green-500/10 text-green-300';
  const passiveStores = radar?.passive_stores || {};
  const bestAlert = passiveStores.best_alert;
  const parsedMinimumProfitTarget = Number(minimumProfitTarget);
  const effectiveMinimumProfitTarget = minimumProfitTarget.trim() !== ''
    && Number.isFinite(parsedMinimumProfitTarget)
    && parsedMinimumProfitTarget >= 0
    ? parsedMinimumProfitTarget
    : 0.30;
  const smallOrderTop10 = evaluateSmallOrderTop10(
    smallOrderScan,
    effectiveMinimumProfitTarget,
  );
  const smallOrderBestPair = smallOrderScanReadyForAI ? smallOrderTop10.bestPair : null;
  const hasProfitableSmallOrderPair = Boolean(
    smallOrderBestPair && smallOrderTop10.hasProfitablePair,
  );
  const hasTargetSmallOrderPair = Boolean(
    smallOrderBestPair && smallOrderTop10.hasTargetPair,
  );
  const usdtSuggestedBuyPrice = smallOrderScanReadyForAI
    ? hasProfitableSmallOrderPair
      ? smallOrderBestPair.buyPrice
      : smallOrderScan.best_buy_price
    : null;
  const usdtSuggestedSellPrice = smallOrderScanReadyForAI
    ? hasProfitableSmallOrderPair
      ? smallOrderBestPair.sellPrice
      : smallOrderScan.best_sell_price
    : null;
  const usdtRound = calculateMakerRound(usdtSuggestedBuyPrice, usdtSuggestedSellPrice);
  const usdcStore = passiveStores.usdc;
  const usdcRound = usdcStore?.available
    ? calculateMakerRound(usdcStore.buy_price, usdcStore.sell_price)
    : null;
  const smallOrderGrossPerUsdt = smallOrderBestPair
    ? smallOrderBestPair.sellPrice - smallOrderBestPair.buyPrice
    : null;
  const smallOrderNetPerUsdt = smallOrderBestPair?.netPerUsdt ?? null;
  const smallOrderGrossSpreadPct = smallOrderBestPair
    ? (smallOrderGrossPerUsdt / smallOrderBestPair.buyPrice) * 100
    : null;
  const smallOrderNetSpreadPct = smallOrderBestPair
    ? (smallOrderBestPair.netPerUsdt / smallOrderBestPair.buyPrice) * 100
    : null;
  const smallOrderNetProfit = smallOrderBestPair?.netProfit ?? null;
  const smallOrderProfitShortfall = smallOrderNetProfit === null
    ? null
    : Math.max(0, effectiveMinimumProfitTarget - smallOrderNetProfit);
  const smallOrderNetProfitDescription = smallOrderNetProfit === null
    ? null
    : `${smallOrderNetProfit > 0 ? '+' : ''}S/ ${money(smallOrderNetProfit)}`;
  const parsedTargetSellPrice = Number(targetSellPrice);
  const effectiveTargetSellPrice = targetSellPrice.trim() !== ''
    && Number.isFinite(parsedTargetSellPrice)
    && parsedTargetSellPrice > 0
    ? parsedTargetSellPrice
    : null;
  const protectedBuyPrice = Number(protectedAds.USDT.COMPRA);
  const hasProtectedBuyPrice = protectedAds.USDT.COMPRA !== null
    && Number.isFinite(protectedBuyPrice)
    && protectedBuyPrice > 0;
  const targetSaleBuyPrice = hasProtectedBuyPrice
    ? protectedBuyPrice
    : smallOrderScanReadyForAI
      ? smallOrderScan.best_buy_price
      : null;
  const targetSaleRound = calculateMakerRound(targetSaleBuyPrice, effectiveTargetSellPrice);
  const targetSaleBuySource = hasProtectedBuyPrice
    ? 'Anuncio protegido USDT'
    : 'Mejor puesto disponible de Compra';
  const smallOrderNetProfitDisplay = smallOrderNetProfit === null
    ? '—'
    : `${smallOrderNetProfit > 0 ? '+' : ''}S/ ${smallOrderNetProfit.toLocaleString('es-PE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    })}`;
  const selectedTop10PairKey = smallOrderBestPair
    ? `B${smallOrderBestPair.buyPosition}@${smallOrderBestPair.buyPrice}`
      + `/S${smallOrderBestPair.sellPosition}@${smallOrderBestPair.sellPrice}`
    : 'sin-combinacion';
  const autoAiAnalysisKey = [
    smallOrderAmount,
    currentSmallOrderPayTypesKey,
    includeUnverified ? 'todos' : 'verificados',
    selectedTop10PairKey,
  ].join('|');
  autoAnalysisKeyRef.current = autoAiAnalysisKey;
  const convenienceStatus = !smallOrderScanMatchesFilters || smallOrderScan.stale
    ? {
      label: 'ESPERANDO DATOS ACTUALES',
      className: 'border-slate-700 bg-slate-900 text-slate-300',
    }
    : hasTargetSmallOrderPair
      ? {
        label: `CONVIENE: Compra #${smallOrderBestPair.buyPosition} / Venta #${smallOrderBestPair.sellPosition}`,
        className: 'border-green-700 bg-green-950/50 text-green-300',
      }
      : smallOrderBestPair
        ? {
          label: `Top 1-10 máx: Compra #${smallOrderBestPair.buyPosition} / Venta #${smallOrderBestPair.sellPosition} (${smallOrderNetProfitDescription})`,
          className: 'border-amber-700 bg-amber-950/40 text-amber-300',
        }
        : {
          label: 'NO CONVIENE - ESPERAR',
          className: 'border-red-800 bg-red-950/40 text-red-300',
        };
  const smallOrderAds = smallOrderScanMatchesFilters
    ? smallOrderScan?.books?.[smallOrderSide] || []
    : [];
  const historyAdvice = priceHistory?.aviso_horario || {
    tipo: 'ESPERAR',
    titulo: priceHistoryLoading ? 'Calculando aviso con el historial…' : 'Esperando historial suficiente',
    detalle: 'Se actualizará automáticamente con nuevos precios del escáner USDT/PEN.',
  };
  const historyAdviceClass = {
    COMPRAR: 'border-green-700 bg-green-950/50 text-green-200',
    VENDER: 'border-cyan-700 bg-cyan-950/50 text-cyan-200',
    ESPERAR: 'border-amber-800 bg-amber-950/40 text-amber-200',
  }[historyAdvice.tipo] || 'border-amber-800 bg-amber-950/40 text-amber-200';
  const historySummary = priceHistory?.resumen;
  let orderAccounting = null;
  let orderAccountingError = '';
  if (allOrders && localSettingsReady) {
    try {
      orderAccounting = calculateOrderAccounting(allOrders, orderChannels);
    } catch (error) {
      orderAccountingError = error.message;
    }
  }
  const inventory = Number(summary.inventario_usdt_actual);
  const inventoryCost = Number(summary.costo_promedio_inventario);
  const hasInventoryCost = Number.isFinite(inventory) && inventory > 0
    && Number.isFinite(inventoryCost) && inventoryCost > 0;
  const inventoryAdvice = !summaryLoaded
    ? null
    : hasInventoryCost
      ? `Tu inventario actual es ${inventory.toFixed(2)} USDT a S/ ${price(inventoryCost)} promedio. Punto de equilibrio estimado con Maker 0.25% por lado: S/ ${price(minimumInventorySellPrice(inventoryCost, inventory, 0))}.`
      : 'No hay inventario USDT positivo con costo promedio disponible para calcular el punto de equilibrio.';
  const profitAdvice = summaryLoaded && hasInventoryCost
    ? `Para la meta de S/ ${money(effectiveMinimumProfitTarget)} en este inventario, vende desde S/ ${price(minimumInventorySellPrice(inventoryCost, inventory, effectiveMinimumProfitTarget))}; para S/ 0.50 desde S/ ${price(minimumInventorySellPrice(inventoryCost, inventory, 0.5))} y para S/ 1.00 desde S/ ${price(minimumInventorySellPrice(inventoryCost, inventory, 1))}. Estimado con Maker 0.25% por lado.`
    : null;
  const activeAdDescriptions = smallOrderScanReadyForAI
    ? PROTECTED_TYPES.flatMap(type => {
      const book = smallOrderScan.books?.[type === 'COMPRA' ? 'SELL' : 'BUY']?.slice(0, 10) || [];
      const mine = book.find(ad => ad.is_mine);
      const activePrice = protectedAds.USDT[type] ?? (mine ? Number(mine.price) : null);
      if (activePrice === null || !Number.isFinite(activePrice) || activePrice <= 0) return [];
      if (!book.length) return [`${type}: sin libro disponible`];
      const position = 1 + book.filter(ad => {
        const adPrice = Number(ad.price);
        return !ad.is_mine && Number.isFinite(adPrice)
          && (type === 'COMPRA' ? adPrice > activePrice : adPrice < activePrice);
      }).length;
      const positionLabel = position <= 10 ? `puesto estimado #${position}` : 'fuera del Top 10';
      if (!hasTargetSmallOrderPair) {
        return [`${type} S/ ${price(activePrice)}: ${positionLabel}; espera, ningún par del Top 10 alcanza la meta`];
      }
      const suggestedPrice = type === 'COMPRA' ? smallOrderBestPair.buyPrice : smallOrderBestPair.sellPrice;
      const direction = Math.abs(activePrice - suggestedPrice) < 0.0000001
        ? 'mantener'
        : activePrice < suggestedPrice ? 'subir' : 'bajar';
      return [`${type} S/ ${price(activePrice)}: ${positionLabel}; ${direction} hacia S/ ${price(suggestedPrice)}`];
    })
    : [];
  const competitionAdvice = !smallOrderScanReadyForAI
    ? null
    : !smallOrderBestPair
      ? 'No hay dos libros válidos en el Top 10 para comparar precios.'
      : `${hasTargetSmallOrderPair
        ? `Par que alcanza la meta: compra #${smallOrderBestPair.buyPosition} a S/ ${price(smallOrderBestPair.buyPrice)} y venta #${smallOrderBestPair.sellPosition} a S/ ${price(smallOrderBestPair.sellPrice)}, neto estimado ${smallOrderNetProfitDescription} por S/ 300.`
        : `Ningún par del Top 10 alcanza la meta; máximo estimado ${smallOrderNetProfitDescription} por S/ 300 (compra #${smallOrderBestPair.buyPosition}, venta #${smallOrderBestPair.sellPosition}).`}
      ${activeAdDescriptions.length ? `${activeAdDescriptions.join('. ')}.` : 'No se encontró tu anuncio en el Top 10; activa uno protegido para estimar su posición.'}${effectiveTargetSellPrice === null ? '' : ` Venta objetivo de referencia: S/ ${price(effectiveTargetSellPrice)}; su posición no está garantizada.`}`;

  const appendAdvisorAdvice = () => {
    const changed = [
      ['inventory', inventoryAdvice],
      ['profit', profitAdvice],
      ['competition', competitionAdvice],
    ].filter(([key, text]) => {
      if (!text) {
        delete advisorLastAdviceRef.current[key];
        return false;
      }
      if (advisorLastAdviceRef.current[key] === text) return false;
      advisorLastAdviceRef.current[key] = text;
      return true;
    }).map(([, text]) => text);
    if (changed.length) {
      const timestamp = new Date().toISOString();
      setAdvisorMessages(current => [
        ...current,
        ...changed.map(text => ({ text, timestamp })),
      ].slice(-20));
    }
    return changed.length > 0;
  };

  useEffect(() => {
    if (appendAdvisorAdvice()) setAdvisorFeedback('');
  }, [inventoryAdvice, profitAdvice, competitionAdvice]);

  useEffect(() => {
    if (!summaryLoaded) return;
    const previous = advisorOrdersRef.current;
    const knownOrders = previous || new Map();
    const messages = [];
    for (const order of [...summary.ultimas_ordenes].reverse()) {
      const id = String(order.id);
      const status = String(order.estado || '').toUpperCase();
      const oldStatus = knownOrders.get(id);
      if (status === 'BUYER_PAYED' && oldStatus !== status) {
        messages.push(`Orden ${id} en estado BUYER_PAYED: confirma en tu app bancaria antes de liberar si eres vendedor.`);
      } else if (previous && oldStatus === undefined) {
        messages.push(`Nueva orden sincronizada ${id}: ${order.tipo || 'tipo no disponible'} · estado ${order.estado || 'no disponible'}.`);
      }
      knownOrders.set(id, status);
    }
    advisorOrdersRef.current = knownOrders;
    if (messages.length) {
      const timestamp = new Date().toISOString();
      setAdvisorMessages(current => [
        ...current,
        ...messages.map(text => ({ text, timestamp })),
      ].slice(-20));
    }
  }, [summary, summaryLoaded]);

  useEffect(() => {
    const container = advisorScrollRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [advisorMessages]);

  useEffect(() => {
    if (!smallOrderScanReadyForAI || lastAutoAiKeyRef.current === autoAiAnalysisKey
      || pendingAutoAiKeyRef.current === autoAiAnalysisKey) return undefined;

    pendingAutoAiKeyRef.current = autoAiAnalysisKey;
    let timer;
    let cancelled = false;
    const analyzeWhenAllowed = () => {
      if (cancelled) return;
      const cooldownRemaining = 60000 - (Date.now() - lastAiCallAtRef.current);
      if (cooldownRemaining > 0) {
        timer = window.setTimeout(analyzeWhenAllowed, cooldownRemaining);
        return;
      }
      if (aiAnalysisInFlightRef.current) {
        timer = window.setTimeout(analyzeWhenAllowed, 1000);
        return;
      }
      pendingAutoAiKeyRef.current = null;
      lastAutoAiKeyRef.current = autoAiAnalysisKey;
      lastAiCallAtRef.current = Date.now();
      analyzeP2PWithAIRef.current?.();
    };

    timer = window.setTimeout(analyzeWhenAllowed, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (pendingAutoAiKeyRef.current === autoAiAnalysisKey) {
        pendingAutoAiKeyRef.current = null;
      }
    };
  }, [autoAiAnalysisKey, smallOrderScanReadyForAI]);

  const bestAlertCard = (
    <article className={`flex min-h-36 min-w-0 flex-col justify-center rounded-xl border p-4 ${bestAlert?.exceeds_threshold ? 'border-green-700/70 bg-green-950/30' : 'border-amber-800/70 bg-slate-950/70'}`} aria-live="polite">
      <p className="text-xs font-bold uppercase tracking-wider text-amber-300">Alerta de los 3</p>
      {bestAlert ? (
        <>
          <p className="mt-3 text-2xl font-black text-white">{bestAlert.asset}</p>
          <p className="mt-1 text-sm text-slate-300">
            Mejor margen: <strong className={bestAlert.exceeds_threshold ? 'text-green-300' : 'text-amber-300'}>
              {Number(bestAlert.spread_net).toFixed(3)}%
            </strong>
          </p>
          <p className="mt-2 text-xs text-slate-400">
            {bestAlert.exceeds_threshold ? '¡Oportunidad sobre +0.15% neto!' : 'Alerta sonora al superar +0.15% neto.'}
          </p>
        </>
      ) : (
        <p className="mt-3 text-xs text-slate-400">Esperando precios suficientes en las tiendas.</p>
      )}
    </article>
  );
  const protectedAdsCard = (
    <article className="min-w-0 rounded-xl border border-amber-800/70 bg-slate-950/70 p-3">
      <p className="mb-3 text-xs font-bold uppercase tracking-wider text-amber-300">ANUNCIO ACTIVO PROTEGIDO</p>
      <div className="grid grid-cols-1 gap-3">
        {['USDT'].map(asset => (
          <div key={asset} className="rounded-lg border border-slate-800 bg-slate-900/70 p-2">
            <p className="mb-2 text-xs font-extrabold tracking-wide text-amber-200">{asset}</p>
            <div className="flex flex-col gap-2">
              {PROTECTED_TYPES.map(tipo => {
                const fixedPrice = protectedAds[asset][tipo];
                const status = protectionStatus[asset][tipo];
                return (
                  <div key={tipo}>
                    <div className="flex items-center justify-between gap-1.5">
                      <label htmlFor={`protected-ad-${asset}-${tipo}`} className="text-xs font-bold text-slate-300">{tipo}:</label>
                      <input
                        id={`protected-ad-${asset}-${tipo}`}
                        type="number"
                        min="0.001"
                        step="0.001"
                        placeholder={tipo === 'COMPRA' ? '3.484' : '3.519'}
                        value={fixedPrice ?? protectedAdDrafts[asset][tipo]}
                        onChange={event => setProtectedAdDrafts(current => ({
                          ...current,
                          [asset]: { ...current[asset], [tipo]: event.target.value },
                        }))}
                        disabled={fixedPrice !== null}
                        aria-label={`Precio protegido de ${tipo.toLowerCase()} ${asset}`}
                        className="min-w-0 w-20 flex-1 rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-xs text-slate-200 placeholder:text-slate-600 disabled:opacity-70"
                      />
                      <button
                        type="button"
                        onClick={() => toggleProtectedAd(asset, tipo)}
                        className={`shrink-0 rounded px-2 py-1 text-xs font-bold ${fixedPrice !== null ? 'bg-red-950 text-red-300 hover:bg-red-900' : 'bg-slate-700 text-slate-200 hover:bg-slate-600'}`}
                      >
                        {fixedPrice !== null ? 'Quitar' : 'Fijar'}
                      </button>
                    </div>
                    {fixedPrice !== null && status.isDanger && (
                      <p className="mt-1 text-xs font-bold text-red-300" role="alert">
                        ¡AJUSTAR ANUNCIO! Mercado {tipo === 'COMPRA' ? 'bajó' : 'subió'}
                      </p>
                    )}
                    {fixedPrice !== null && status.hasMarketPrice && !status.isDanger && (
                      <p className="mt-1 text-xs font-semibold text-green-300" aria-live="polite">
                        Anuncio protegido (OK)
                      </p>
                    )}
                    {fixedPrice !== null && !status.hasMarketPrice && (
                      <p className="mt-1 text-xs text-slate-400" aria-live="polite">
                        Esperando libro {asset}...
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </article>
  );

  return (
    <main className="min-h-screen bg-slate-950 px-4 py-5 text-slate-100 sm:px-6">
      <div className="mx-auto grid max-w-[1680px] min-w-0 gap-5 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start">
      <div className="mx-auto w-full min-w-0 max-w-7xl">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl">P2P Hub <span className="text-yellow-400">Perú</span></h1>
            <p className="mt-1 text-xs text-slate-400">Radar de mercado y liquidez bancaria en tiempo real</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-400" role="status" aria-live="polite">
              {syncing ? 'Sincronizando...' : syncMessage || 'Auto-sync activo'}
            </span>
            <a href={`${API_URL}/reporte/exportar-csv`} className="rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold hover:bg-slate-700">
              Exportar
            </a>
          </div>
        </header>

        {pageError && <p className="mb-4 rounded-lg border border-red-900 bg-red-950/50 p-3 text-sm text-red-200" role="alert">{pageError}</p>}

        <section className={`mb-5 rounded-2xl border p-4 shadow-xl ${isWaiting ? 'border-amber-700/70 bg-gradient-to-br from-amber-950/50 to-slate-900' : 'border-green-700/70 bg-gradient-to-br from-green-950/50 to-slate-900'}`}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold sm:text-xl">Radar Automático de Cuándo Comprar y Vender</h2>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                <p className="text-xs text-slate-400">Filtros por canal · refresco cada 15 s · comisión Maker total 0.50%</p>
                <label className="flex items-center gap-1 text-[11px] text-slate-300">
                  Vuelta: S/
                  <input
                    type="number"
                    min="30"
                    step="10"
                    value={capitalVuelta}
                    onChange={event => setCapitalVuelta(event.target.value)}
                    aria-label="Capital de vuelta simulada"
                    style={{ width: '72px' }}
                    className="rounded border border-slate-700 bg-slate-950 px-1 py-1 text-xs text-white"
                  />
                </label>
                <label className="flex items-center gap-1 text-[11px] text-slate-300">
                  Mín. Yape: S/
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={radarFilters.min_yape}
                    onChange={event => updateRadarFilter('min_yape', event.target.value)}
                    aria-label="Monto mínimo de anuncios Yape"
                    style={{ width: '60px' }}
                    className="rounded border border-slate-700 bg-slate-950 px-1 py-1 text-xs text-white"
                  />
                </label>
                <label className="flex items-center gap-1 text-[11px] text-slate-300">
                  Mín. Bancos: S/
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={radarFilters.min_bancos}
                    onChange={event => updateRadarFilter('min_bancos', event.target.value)}
                    aria-label="Monto mínimo de anuncios bancarios"
                    style={{ width: '70px' }}
                    className="rounded border border-slate-700 bg-slate-950 px-1 py-1 text-xs text-white"
                  />
                </label>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setSoundPreference(!soundEnabled)}
                aria-pressed={soundEnabled}
                className={`rounded-lg border px-3 py-1.5 text-xs font-bold ${soundEnabled ? 'border-green-700 bg-green-950/50 text-green-300' : 'border-slate-700 bg-slate-900 text-slate-300'}`}
              >
                Sonido: {soundEnabled ? 'ON' : 'OFF'}
              </button>
              <button
                type="button"
                onClick={tocarTimbreAlerta}
                className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-300 hover:bg-slate-800"
              >
                Probar timbre
              </button>
            </div>
          </div>
          {audioMessage && <p className="mb-3 text-xs text-slate-400" aria-live="polite">{audioMessage}</p>}

          {radarError && <p className="mb-4 rounded-lg bg-red-950/60 p-3 text-sm text-red-200" role="alert">{radarError}</p>}

          <div className="space-y-4">
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-5">
                  <article
                    className={`flex min-h-36 min-w-0 flex-col items-center justify-center gap-2 rounded-xl border p-3 text-center ${signalClass}`}
                    aria-live="polite"
                  >
                    <span className={`h-5 w-5 rounded-full ${isWaiting ? 'bg-amber-400 shadow-[0_0_20px_5px_rgba(251,191,36,0.45)]' : 'bg-green-400 shadow-[0_0_20px_5px_rgba(74,222,128,0.45)]'}`} />
                    <p className="text-xs font-bold uppercase tracking-widest opacity-80">SEÑAL AUTOMÁTICA GLOBAL</p>
                    <p className="text-2xl font-black sm:text-3xl">
                      {!radar ? 'Cargando...' : isPositiveSignal ? `COMPRAR ${radar.signal_asset}` : 'ESPERAR'}
                    </p>
                    <p className="text-xs opacity-80">Vigila USDT · USDC · 3ra moneda</p>
                    <p className="text-xs opacity-75">
                      Modo {radar?.signal_mode || '—'} · Spread neto: {radar ? `${Number(radar.spread_neto_pct).toFixed(3)}%` : '—'}
                    </p>
                  </article>

                  <article className="flex min-h-36 min-w-0 flex-col justify-between rounded-xl border border-cyan-800/70 bg-slate-950/70 p-3">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wider text-cyan-300">USDT · PRINCIPAL</p>
                      <p className="mt-1 text-[10px] text-slate-500">
                        {hasProfitableSmallOrderPair
                          ? `Top 10 rentable · Compra #${smallOrderBestPair.buyPosition} / Venta #${smallOrderBestPair.sellPosition}`
                          : 'Mejores precios actuales del libro · monto S/ 30–50'}
                      </p>
                      {usdtRound ? (
                        <div className="mt-3 space-y-1.5 text-xs">
                          <p className="flex justify-between gap-2">
                            <span>Compra sugerida</span>
                            <strong className="font-mono">S/ {price(usdtRound.buyPrice)}</strong>
                          </p>
                          <p className="flex justify-between gap-2">
                            <span>Venta sugerida</span>
                            <strong className="font-mono">S/ {price(usdtRound.sellPrice)}</strong>
                          </p>
                          <p className="flex justify-between gap-2">
                            <span>Spread neto (−0.50%)</span>
                            <strong>{usdtRound.netSpreadPct.toFixed(3)}%</strong>
                          </p>
                          <p className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
                            <span>Neto · vuelta S/ 300</span>
                            <strong className={usdtRound.netProfit > 0 ? 'text-green-300' : 'text-red-300'}>
                              {usdtRound.netProfit > 0 ? '+' : ''}S/ {money(usdtRound.netProfit)}
                            </strong>
                          </p>
                        </div>
                      ) : (
                        <p className="mt-3 text-xs text-slate-400">
                          {smallOrderScanReadyForAI ? 'Sin liquidez válida en PEN.' : 'Esperando escáner USDT/PEN vigente.'}
                        </p>
                      )}
                    </div>
                  </article>

                  <article className="flex min-h-36 min-w-0 flex-col justify-between rounded-xl border border-violet-800/70 bg-slate-950/70 p-3">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wider text-violet-300">USDC</p>
                      {usdcRound ? (
                        <div className="mt-3 space-y-1.5 text-xs">
                          <p className="flex justify-between gap-2">
                            <span>Compra · {usdcStore.buy_bank || 'Banco —'}</span>
                            <strong className="font-mono">S/ {price(usdcRound.buyPrice)}</strong>
                          </p>
                          <p className="flex justify-between gap-2">
                            <span>Venta · {usdcStore.sell_bank || 'Banco —'}</span>
                            <strong className="font-mono">S/ {price(usdcRound.sellPrice)}</strong>
                          </p>
                          <p className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
                            <span>Neto · vuelta S/ 300</span>
                            <strong className={usdcRound.netProfit > 0 ? 'text-green-300' : 'text-red-300'}>
                              {usdcRound.netProfit > 0 ? '+' : ''}S/ {money(usdcRound.netProfit)}
                            </strong>
                          </p>
                        </div>
                      ) : (
                        <p className="mt-3 text-xs text-slate-400">Sin liquidez válida en PEN.</p>
                      )}
                    </div>
                  </article>

                  {protectedAdsCard}
                  {bestAlertCard}
                </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <span>{!radar ? 'Cargando...' : radar.lote_abierto ? `Lote abierto · costo S/ ${price(radar.costo_base_usdt)}/${radar.signal_asset} · piso S/ ${price(radar.piso_minimo_venta)}` : 'Sin lote abierto · costo base según compra sugerida'}</span>
                <span>Actualizado: {radar ? new Date(radar.actualizado_en).toLocaleTimeString('es-PE') : '—'}</span>
              </div>
            </div>
          {copyMessage && <p className="mt-3 text-right text-xs text-green-300" aria-live="polite">{copyMessage}</p>}
        </section>

        <section className="mb-5 overflow-hidden rounded-2xl border border-cyan-900/70 bg-slate-900/80 shadow-xl">
          <div className="flex flex-wrap gap-2 border-b border-slate-800 px-4 pt-3" role="tablist" aria-label="Vistas del escáner USDT/PEN">
            {[
              ['live', 'Escáner en Vivo'],
              ['history', 'Historial y Horarios'],
            ].map(([tab, label]) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={scannerTab === tab}
                onClick={() => setScannerTab(tab)}
                className={`rounded-t-lg border-b-2 px-3 py-2 text-xs font-bold transition ${
                  scannerTab === tab
                    ? 'border-cyan-400 bg-slate-800/70 text-cyan-200'
                    : 'border-transparent text-slate-400 hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <aside className={`mx-4 mt-4 rounded-xl border p-3 sm:p-4 ${historyAdviceClass}`} aria-live="polite">
            <p className="text-[10px] font-black uppercase tracking-widest opacity-75">
              Aviso de horario · {historyAdvice.tipo}
            </p>
            <h3 className="mt-1 text-sm font-extrabold sm:text-base">{historyAdvice.titulo}</h3>
            <p className="mt-1 text-xs opacity-85">{historyAdvice.detalle}</p>
            {priceHistoryError && (
              <p className="mt-2 text-xs text-red-200" role="alert">No se pudo actualizar el historial: {priceHistoryError}</p>
            )}
          </aside>
          {scannerTab === 'live' ? (
            <>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 px-4 py-4">
            <div>
              <h2 className="text-base font-bold text-cyan-200 sm:text-lg">
                Escáner en Vivo Binance P2P • USDT/PEN (Montos pequeños)
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                Libro actualizado cada 15 s · monto aplicado a la búsqueda de Binance · comisión Maker total 0.50%
              </p>
            </div>
            <p className="text-xs text-slate-400" aria-live="polite">
              {smallOrderScanLoading
                ? 'Actualizando…'
                : smallOrderScan?.updated_at
                  ? `Actualizado ${new Date(smallOrderScan.updated_at).toLocaleTimeString('es-PE')}${smallOrderScan.stale ? ' · datos anteriores' : smallOrderScan.cached ? ' · caché' : ''}`
                  : 'Esperando escaneo'}
            </p>
          </div>

          <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,1fr)_300px]">
            <div className="min-w-0 space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <label className="flex flex-col gap-1 text-xs font-semibold text-slate-300">
                  Monto a escanear (PEN)
                  <input
                    type="number"
                    min="30"
                    step="10"
                    max="50"
                    value={smallOrderAmount}
                    onChange={event => setSmallOrderAmount(event.target.value)}
                    aria-label="Monto de filtro para el escáner Binance"
                    className="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  />
                </label>
                <div className="flex flex-wrap gap-1.5" aria-label="Montos rápidos">
                  {[30, 50].map(amount => (
                    <button
                      key={amount}
                      type="button"
                      onClick={() => setSmallOrderAmount(String(amount))}
                      className={`rounded-lg border px-2.5 py-2 text-xs font-bold ${Number(smallOrderAmount) === amount ? 'border-cyan-600 bg-cyan-950 text-cyan-200' : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'}`}
                    >
                      S/ {amount}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-1 text-xs font-semibold text-slate-300">Métodos:</span>
                {[
                  ['Yape', 'Yape'],
                  ['Interbank', 'Interbank'],
                  ['CreditBankofPeru', 'BCP'],
                ].map(([payment, label]) => {
                  const selected = smallOrderPayTypes.includes(payment);
                  return (
                    <button
                      key={payment}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setSmallOrderPayTypes(current => (
                        selected
                          ? current.filter(item => item !== payment)
                          : [...current, payment]
                      ))}
                      className={`rounded-full border px-3 py-1.5 text-xs font-bold ${selected ? 'border-cyan-700 bg-cyan-950/70 text-cyan-200' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                    >
                      {label}: {selected ? 'ON' : 'OFF'}
                    </button>
                  );
                })}
                <button
                  type="button"
                  aria-pressed={includeUnverified}
                  onClick={() => setIncludeUnverified(value => !value)}
                  className={`rounded-full border px-3 py-1.5 text-xs font-bold ${includeUnverified ? 'border-green-700 bg-green-950/50 text-green-300' : 'border-slate-700 bg-slate-950 text-slate-400'}`}
                >
                  Incluir No Verificados: {includeUnverified ? 'ON' : 'OFF'}
                </button>
              </div>

              <div className="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
                {[
                  ['SELL', 'Competencia Compra (SELL)'],
                  ['BUY', 'Competencia Venta (BUY)'],
                  ['FLOW', 'Flujo por Canal (Soles)'],
                  ['ORDERS', 'Últimas Órdenes'],
                ].map(([side, label]) => (
                  <button
                    key={side}
                    type="button"
                    aria-pressed={smallOrderSide === side}
                    onClick={() => setSmallOrderSide(side)}
                    className={`rounded-lg px-3 py-2 text-xs font-bold ${smallOrderSide === side ? 'bg-yellow-400 text-slate-950' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {['SELL', 'BUY'].includes(smallOrderSide) && (
                <>
              {!isSmallOrderAmountValid ? (
                <p className="rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-xs text-amber-200" role="alert">
                  El monto debe estar entre S/ 30 y S/ 50.
                </p>
              ) : null}
              {smallOrderScanError && (
                <p className="rounded-lg border border-red-900 bg-red-950/50 p-3 text-xs text-red-200" role="alert">
                  {smallOrderScanError}
                </p>
              )}
              {smallOrderPayTypes.length === 0 && (
                <p className="text-xs text-amber-300">Sin métodos seleccionados: Binance buscará todos los métodos de pago.</p>
              )}

              <div className="overflow-x-auto rounded-lg border border-slate-800">
                <table className="min-w-[850px] w-full text-left text-xs">
                  <thead className="bg-slate-800/80 text-slate-300">
                    <tr>
                      <th className="px-3 py-2.5">Posición (#)</th>
                      <th className="px-3 py-2.5">Anunciante</th>
                      <th className="px-3 py-2.5">Precio (PEN)</th>
                      <th className="px-3 py-2.5">Disponible / Límites (PEN)</th>
                      <th className="px-3 py-2.5">Métodos de Pago</th>
                      <th className="px-3 py-2.5">Tiempo</th>
                      <th className="px-3 py-2.5">Estado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {smallOrderAds.map((ad, index) => (
                      <tr
                        key={ad.advNo || `${ad.advertiser_name}-${index}`}
                        className={`border-t border-slate-800 ${ad.is_mine ? 'bg-green-950/70 text-green-100' : 'text-slate-300'}`}
                      >
                        <td className="px-3 py-2.5 font-mono">{index + 1}</td>
                        <td className="px-3 py-2.5 font-semibold">
                          {ad.advertiser_name || 'Anunciante'}
                          {ad.is_mine && (
                            <span className="ml-2 inline-flex rounded-full border border-green-600 bg-green-900/70 px-2 py-0.5 text-[10px] font-black text-green-200">
                              TÚ • Pos. #{index + 1} • ACTIVO
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono font-bold">{price(ad.price)}</td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          S/ {money(ad.available_pen)} · S/ {money(ad.min_amount)}–{money(ad.max_amount)}
                        </td>
                        <td className="px-3 py-2.5">{ad.payment_methods?.join(', ') || '—'}</td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          {ad.time_limit_min ? `${ad.time_limit_min} min` : '—'}
                        </td>
                        <td className="px-3 py-2.5 font-bold text-green-300">{ad.status || 'ACTIVO'}</td>
                      </tr>
                    ))}
                    {smallOrderAds.length === 0 && (
                      <tr>
                        <td colSpan="7" className="px-3 py-8 text-center text-slate-500">
                          {smallOrderScanLoading ? 'Consultando el libro de Binance…' : 'Sin anuncios elegibles para este monto y filtro.'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
                </>
              )}
              {smallOrderSide === 'FLOW' && (
                <>
                  <section>
                    <div className="mb-2 flex items-center justify-between">
                      <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300">Flujo por canal (Soles)</h2>
                      <button
                        onClick={() => refreshDashboardData().catch(error => setPageError(error.message))}
                        className="text-xs text-slate-400 hover:text-white"
                      >
                        Actualizar
                      </button>
                    </div>
                    <p className="mb-2 text-xs text-slate-400">
                      Movimientos automáticos de órdenes completadas. Reasigna el canal real en la tabla si pagaste por otro banco; los cambios se guardan en este navegador.
                    </p>
                    <p className="mb-2 text-[10px] text-slate-500">
                      Las ventas cobradas son acumuladas, no el saldo bancario. El neto USDT por canal no descuenta posibles comisiones en USDT y puede diferir del inventario real en Binance, especialmente si compras y vendes por canales distintos.
                    </p>
                    {(orderHistoryError || localSettingsError || orderAccountingError) && (
                      <p className="mb-2 text-xs text-red-300" role="alert">
                        {orderHistoryError || localSettingsError || orderAccountingError}
                      </p>
                    )}
                    {orderAccounting?.unassignedOrders > 0 && (
                      <p className="mb-2 text-xs text-amber-300" role="status">
                        {orderAccounting.unassignedOrders} órdenes cerradas sin canal reconocido no están incluidas en los flujos.
                      </p>
                    )}
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-4">
                      {BANKS.map(bank => {
                        const flow = orderAccounting?.flows[bank];
                        const netUsdt = flow && Math.abs(flow.usdtNet) < 1e-8 ? 0 : flow?.usdtNet;
                        const estimatedPen = netUsdt > 0 && hasInventoryCost ? netUsdt * inventoryCost : null;
                        return (
                          <article key={bank} className="min-w-0 rounded-xl border border-slate-800 bg-slate-900 p-3">
                            <h3 className="truncate text-xs font-bold sm:text-sm">
                              <a href={BANK_WEB_URLS[bank]} target="_blank" rel="noopener noreferrer" className="hover:text-sky-300 hover:underline">
                                {bank}
                              </a>
                            </h3>
                            <div className="mt-2 grid grid-cols-2 gap-1.5">
                              <div className="min-w-0 rounded-lg bg-green-950/30 p-2">
                                <p className="text-[10px] font-bold text-green-300">En {bank}</p>
                                <p className="mt-1 break-words font-mono text-xs font-bold text-slate-100">
                                  {flow ? `S/ ${money(flow.entries)}` : '—'}
                                </p>
                                <p className="mt-1 text-[9px] text-slate-400">Ventas cobradas acumuladas</p>
                              </div>
                              <div className="min-w-0 rounded-lg bg-cyan-950/30 p-2">
                                <p className="text-[10px] font-bold text-cyan-300">En Binance</p>
                                <p className="mt-1 break-words font-mono text-xs font-bold text-slate-100">
                                  {netUsdt == null ? '—' : `${netUsdt.toLocaleString('es-PE', {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 8,
                                  })} USDT`}
                                </p>
                                <p className="mt-1 text-[9px] text-slate-400">
                                  {netUsdt < 0 ? 'Neto vendido por canal' : 'Neto por canal'}
                                </p>
                                {estimatedPen !== null && (
                                  <p className="text-[9px] text-slate-400">~S/ {money(estimatedPen)} · costo promedio</p>
                                )}
                                {netUsdt > 0 && estimatedPen === null && (
                                  <p className="text-[9px] text-slate-400">Costo promedio no disponible</p>
                                )}
                              </div>
                            </div>
                            <p className="mt-1 text-[10px] text-slate-400">Entradas: {flow ? `S/ ${money(flow.entries)}` : '—'}</p>
                            <p className="mt-1 text-[10px] text-slate-400">Salidas: {flow ? `S/ ${money(flow.exits)}` : '—'}</p>
                            <p className="mt-1 text-[10px] text-slate-500">ITF registrado: {flow ? `S/ ${money(flow.itf)}` : '—'}</p>
                          </article>
                        );
                      })}
                    </div>
                  </section>
                  <section className="grid grid-cols-2 gap-3 2xl:grid-cols-4">
                    {[
                      ['Volumen real', summary.volumen_total_pen, 'text-white'],
                      ['Ganancia neta', orderAccounting?.realizedProfit, orderAccounting?.realizedProfit < 0 ? 'text-rose-300' : 'text-green-300'],
                      ['ITF acumulado', summary.itf_acumulado, 'text-rose-300'],
                    ].map(([label, amount, color]) => (
                      <article key={label} className="min-w-0 rounded-xl border border-slate-800 bg-slate-900 px-3 py-3">
                        <p className="truncate text-[10px] uppercase tracking-wide text-slate-500 sm:text-xs">{label}</p>
                        <p className={`mt-1 truncate font-mono text-sm font-bold sm:text-lg ${color}`}>{amount == null ? '—' : `S/ ${money(amount)}`}</p>
                        {label === 'Ganancia neta' && (
                          <>
                            <p className="mt-1 text-[10px] text-slate-400">Solo órdenes cerradas (no incluye inventario)</p>
                            <p className="text-[10px] text-slate-500">
                              {orderAccounting && orderAccounting.realizedProfit === null
                                ? 'No disponible: faltan compras para calcular el costo.'
                                : 'Costo promedio al vender; Maker estimada 0.25% por lado.'}
                            </p>
                          </>
                        )}
                      </article>
                    ))}
                    <article className="min-w-0 rounded-xl border border-slate-800 bg-slate-900 px-3 py-3">
                      <p className="truncate text-[10px] uppercase tracking-wide text-slate-500 sm:text-xs">Inventario USDT</p>
                      <p className="mt-1 truncate font-mono text-sm font-bold text-cyan-300 sm:text-lg">
                        {Number(summary.inventario_usdt_actual || 0).toFixed(2)} USDT
                      </p>
                      <p className="truncate text-[10px] text-slate-400 sm:text-xs">
                        Costo promedio: S/ {price(summary.costo_promedio_inventario)} / USDT
                      </p>
                      <p className="mt-1 text-[10px] text-slate-500 sm:text-xs">
                        Comprados: {Number(summary.usdt_comprados || 0).toFixed(2)} USDT
                      </p>
                      <p className="text-[10px] text-slate-500 sm:text-xs">
                        Vendidos: {Number(summary.usdt_vendidos || 0).toFixed(2)} USDT
                      </p>
                    </article>
                  </section>
                </>
              )}
              {smallOrderSide === 'ORDERS' && (
                <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900">
                  <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                    <h2 className="text-sm font-bold">Últimas órdenes sincronizadas</h2>
                    <span className="text-xs text-slate-500">{summary.ultimas_ordenes.length} órdenes</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-800/70 text-slate-400">
                        <tr>
                          <th className="px-3 py-2">Orden</th>
                          <th className="px-3 py-2">Fecha</th>
                          <th className="px-3 py-2">Tipo</th>
                          <th className="px-3 py-2">Monto (PEN)</th>
                          <th className="px-3 py-2">USDT</th>
                          <th className="px-3 py-2">Estado</th>
                          <th className="px-3 py-2">Canal real</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.ultimas_ordenes.map(order => (
                          <tr key={order.id} className="border-t border-slate-800">
                            <td className="max-w-32 truncate px-3 py-2 font-mono">{order.id}</td>
                            <td className="whitespace-nowrap px-3 py-2">{order.fecha ? new Date(order.fecha).toLocaleString('es-PE') : '—'}</td>
                            <td className="px-3 py-2">{order.tipo}</td>
                            <td className="whitespace-nowrap px-3 py-2">S/ {money(order.monto_fiat)}</td>
                            <td className="px-3 py-2">{Number(order.monto_crypto || 0).toLocaleString('es-PE')}</td>
                            <td className="px-3 py-2">{order.estado}</td>
                            <td className="px-3 py-2">
                              <select
                                aria-label={`Canal real de la orden ${order.id}`}
                                value={BANKS.includes(orderChannels[order.id]) ? orderChannels[order.id] : 'Auto'}
                                onChange={event => setOrderChannel(order.id, event.target.value)}
                                disabled={!localSettingsReady}
                                className="rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-xs text-slate-200 disabled:opacity-50"
                              >
                                <option value="Auto">Auto{automaticOrderBank(order.metodo_pago) ? ` (${automaticOrderBank(order.metodo_pago)})` : ''}</option>
                                {BANKS.map(bank => <option key={bank} value={bank}>{bank}</option>)}
                              </select>
                            </td>
                          </tr>
                        ))}
                        {summary.ultimas_ordenes.length === 0 && (
                          <tr><td colSpan="7" className="px-3 py-6 text-center text-slate-500">Sin órdenes sincronizadas.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
            </div>

            <aside className={`h-fit rounded-xl border p-4 ${convenienceStatus.className}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] font-black uppercase tracking-widest opacity-80">Semáforo de Conveniencia</p>
                <label htmlFor="minimum-profit-target" className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-300">
                  Meta mínima (S/)
                  <input
                    id="minimum-profit-target"
                    type="number"
                    min="0"
                    step="0.01"
                    value={minimumProfitTarget}
                    onChange={event => setMinimumProfitTarget(event.target.value)}
                    className="w-20 rounded border border-slate-600 bg-slate-950 px-1.5 py-1 text-right text-xs text-white outline-none focus:border-cyan-400"
                  />
                </label>
                <label htmlFor="target-sell-price" className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-300">
                  Venta objetivo (S/)
                  <input
                    id="target-sell-price"
                    type="number"
                    min="0"
                    step="0.001"
                    value={targetSellPrice}
                    onChange={event => setTargetSellPrice(event.target.value)}
                    className="w-20 rounded border border-slate-600 bg-slate-950 px-1.5 py-1 text-right text-xs text-white outline-none focus:border-cyan-400"
                  />
                </label>
              </div>
              <p className="mt-2 break-words text-lg font-black leading-tight" aria-live="polite">{convenienceStatus.label}</p>
              {smallOrderScanReadyForAI && !hasTargetSmallOrderPair && (
                <p className="mt-1 text-xs font-semibold">
                  {smallOrderBestPair && smallOrderProfitShortfall !== null
                    ? `Falta S/ ${money(smallOrderProfitShortfall)} para la meta de S/ ${money(effectiveMinimumProfitTarget)}`
                    : 'Sin combinaciones válidas en el Top 10.'}
                </p>
              )}
              {smallOrderBestPair && (
                <div className="mt-3 rounded-lg border border-current/20 bg-slate-950/40 p-3 text-xs">
                  <p className="flex justify-between gap-2">
                    <span>Compra #{smallOrderBestPair.buyPosition}</span>
                    <strong className="font-mono">S/ {price(smallOrderBestPair.buyPrice)}</strong>
                  </p>
                  <p className="mt-1 flex justify-between gap-2">
                    <span>Venta #{smallOrderBestPair.sellPosition}</span>
                    <strong className="font-mono">S/ {price(smallOrderBestPair.sellPrice)}</strong>
                  </p>
                </div>
              )}
              <div className="mt-3 rounded-lg border border-slate-700 bg-slate-950/60 p-3 text-xs">
                <p className="font-bold text-slate-200">Estimado vendiendo al precio objetivo</p>
                {targetSaleRound ? (
                  <>
                    <p className="mt-1 text-[10px] text-slate-400">
                      Compra S/ {price(targetSaleRound.buyPrice)} · {targetSaleBuySource}
                    </p>
                    <p className="mt-1 flex justify-between gap-2">
                      <span>Venta S/ {price(targetSaleRound.sellPrice)} · vuelta S/ 300</span>
                      <strong className={targetSaleRound.netProfit > 0 ? 'text-green-300' : 'text-red-300'}>
                        {targetSaleRound.netProfit > 0 ? '+' : ''}S/ {money(targetSaleRound.netProfit)}
                      </strong>
                    </p>
                  </>
                ) : (
                  <p className="mt-1 text-[10px] text-slate-400">
                    Ingresa una venta objetivo y espera un precio de compra disponible.
                  </p>
                )}
              </div>
              <div className="mt-4 space-y-2 text-xs">
                <p className="flex justify-between gap-2">
                  <span>Spread bruto</span>
                  <strong>{smallOrderGrossSpreadPct === null ? '—' : `${smallOrderGrossSpreadPct.toFixed(3)}%`}</strong>
                </p>
                <p className="flex justify-between gap-2">
                  <span>Spread neto (−0.50%)</span>
                  <strong>{smallOrderNetSpreadPct === null ? '—' : `${smallOrderNetSpreadPct.toFixed(3)}%`}</strong>
                </p>
                <p className="flex justify-between gap-2">
                  <span>Neto / USDT</span>
                  <strong>{smallOrderNetPerUsdt === null ? '—' : `S/ ${smallOrderNetPerUsdt.toFixed(4)}`}</strong>
                </p>
                <p className="flex justify-between gap-2 border-t border-current/20 pt-2">
                  <span>Neto estimado · vuelta S/ 300</span>
                  <strong>{smallOrderNetProfitDisplay}</strong>
                </p>
              </div>
              <p className="mt-3 text-[10px] opacity-70">
                Comisión Maker total 0.50% · se evalúan hasta 100 combinaciones del Top 10.
              </p>
              <section className="mt-4 rounded-lg border border-cyan-900/70 bg-slate-950/80 p-3 text-slate-200" aria-live="polite">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[10px] font-black uppercase tracking-wider text-cyan-300">Corroboración IA · Gemini</p>
                  <button
                    type="button"
                    onClick={analyzeP2PWithAI}
                    disabled={!smallOrderScanMatchesFilters || Boolean(smallOrderScan?.stale) || aiAnalysisLoading}
                    className="shrink-0 rounded-md border border-slate-700 px-2 py-1 text-[10px] font-bold text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {aiAnalysisLoading ? 'Analizando…' : 'Recalcular IA'}
                  </button>
                </div>
                <p className="mt-1 text-[10px] text-slate-500">Automática al cargar o cambiar el mejor par · cooldown 60 s</p>
                {aiAnalysisLoading && (
                  <p className="mt-2 text-xs text-cyan-200">Gemini está corroborando el Top 10…</p>
                )}
                {aiAnalysisError && (
                  <p className="mt-2 rounded-lg border border-red-900 bg-red-950/60 p-2 text-xs text-red-200" role="alert">
                    {aiAnalysisError}
                  </p>
                )}
                {aiRecommendation ? (
                  <div className="mt-2 border-t border-slate-800 pt-2">
                    {aiRecommendation.analysis_key !== autoAiAnalysisKey && (
                      <p className="mb-1 text-[10px] font-semibold text-amber-300">
                        Último análisis; esperando cooldown para corroborar el par actual.
                      </p>
                    )}
                    <p className="mt-1 text-sm font-extrabold text-white">{aiRecommendation.accion.replace(/_/g, ' ')}</p>
                    <div className="mt-2 space-y-1 text-xs">
                      <p className="flex justify-between gap-2">
                        <span>Compra · primera hoja</span>
                        <strong className="font-mono">S/ {price(aiRecommendation.precio_compra_sugerido)}</strong>
                      </p>
                      <p className="flex justify-between gap-2">
                        <span>Venta · primera hoja</span>
                        <strong className="font-mono">S/ {price(aiRecommendation.precio_venta_sugerido)}</strong>
                      </p>
                      <p className="flex justify-between gap-2">
                        <span>Posición estimada</span>
                        <strong>Compra #{aiRecommendation.posicion_estimada_compra} · Venta #{aiRecommendation.posicion_estimada_venta}</strong>
                      </p>
                      <p className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
                        <span>Neto · vuelta S/ {money(aiRecommendation.capital_vuelta)}</span>
                        <strong>S/ {money(aiRecommendation.ganancia_neta_vuelta)}</strong>
                      </p>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-300">{aiRecommendation.razon}</p>
                  </div>
                ) : !aiAnalysisLoading && !aiAnalysisError ? (
                  <p className="mt-2 text-xs text-slate-400">
                    {smallOrderScanReadyForAI
                      ? 'Esperando la corroboración automática del mejor par.'
                      : 'Esperando el escaneo vigente para el monto y filtros seleccionados.'}
                  </p>
                ) : null}
              </section>
            </aside>
          </div>
            </>
          ) : (
            <div className="space-y-4 p-4">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-cyan-200 sm:text-lg">Historial y Horarios · USDT/PEN</h2>
                  <p className="mt-1 text-xs text-slate-400">
                    Curva de precios para el monto de S/ {smallOrderAmount}; se guarda como máximo un punto por minuto.
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Rango del historial">
                  {[
                    ['today', 'Hoy (desde 6am)'],
                    ['12h', 'Últimas 12h'],
                    ['24h', 'Últimas 24h'],
                  ].map(([range, label]) => (
                    <button
                      key={range}
                      type="button"
                      aria-pressed={historyRange === range}
                      onClick={() => setHistoryRange(range)}
                      className={`rounded-lg border px-2.5 py-2 text-xs font-bold ${
                        historyRange === range
                          ? 'border-cyan-600 bg-cyan-950 text-cyan-200'
                          : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {priceHistoryLoading && (
                <p className="text-xs text-slate-400" aria-live="polite">Actualizando historial…</p>
              )}
              {priceHistoryError && (
                <p className="rounded-lg border border-red-900 bg-red-950/50 p-3 text-xs text-red-200" role="alert">
                  {priceHistoryError}
                </p>
              )}

              <div className="grid gap-3 sm:grid-cols-3">
                {[
                  {
                    title: 'Mejor hora para COMPRAR (mínimo)',
                    value: historySummary?.min_buy
                      ? `S/ ${price(historySummary.min_buy.price)}`
                      : '—',
                    time: historySummary?.min_buy?.ts
                      ? formatHistoryTime(historySummary.min_buy.ts)
                      : 'Sin datos',
                    color: 'text-green-300',
                  },
                  {
                    title: 'Mejor hora para VENDER (máximo)',
                    value: historySummary?.max_sell
                      ? `S/ ${price(historySummary.max_sell.price)}`
                      : '—',
                    time: historySummary?.max_sell?.ts
                      ? formatHistoryTime(historySummary.max_sell.ts)
                      : 'Sin datos',
                    color: 'text-cyan-300',
                  },
                  {
                    title: 'Mejor spread del día',
                    value: historySummary?.best_spread
                      ? `${historySummary.best_spread.spread_net_pct > 0 ? '+' : ''}${historySummary.best_spread.spread_net_pct.toFixed(3)}%`
                      : '—',
                    time: historySummary?.best_spread?.ts
                      ? formatHistoryTime(historySummary.best_spread.ts)
                      : 'Sin datos',
                    color: 'text-violet-300',
                  },
                ].map(card => (
                  <article key={card.title} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{card.title}</p>
                    <p className={`mt-2 text-lg font-black ${card.color}`}>{card.value}</p>
                    <p className="mt-1 text-xs text-slate-500">{card.time}</p>
                  </article>
                ))}
              </div>

              <PriceHistoryDetails rawPoints={priceHistory?.puntos} targetSellPrice={effectiveTargetSellPrice} />
              <p className="text-[10px] text-slate-500">
                Promedio compra: {historySummary?.avg_buy == null ? '—' : `S/ ${price(historySummary.avg_buy)}`}
                {' · '}
                promedio venta: {historySummary?.avg_sell == null ? '—' : `S/ ${price(historySummary.avg_sell)}`}
                {' · '}
                {priceHistory?.puntos?.length || 0} puntos
              </p>
            </div>
          )}
        </section>

      </div>
      <aside className="flex h-[420px] min-w-0 flex-col overflow-hidden rounded-xl border border-cyan-900/70 bg-slate-900 shadow-xl lg:sticky lg:top-4 lg:h-[calc(100vh-2rem)] lg:max-h-[850px]">
        <div className="border-b border-slate-800 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-cyan-200">Consejera P2P en vivo</h2>
            <div className="flex gap-1">
              <button
                type="button"
                onClick={() => setAdvisorFeedback(appendAdvisorAdvice()
                  ? 'Consejo actualizado.'
                  : 'Consejos al día; no hay cambios nuevos.')}
                className="rounded-md border border-cyan-800 px-2 py-1 text-[10px] font-bold text-cyan-200 hover:bg-cyan-950"
              >
                Recalcular consejo
              </button>
              <button
                type="button"
                onClick={() => {
                  setAdvisorMessages([]);
                  advisorLastAdviceRef.current = {};
                  setAdvisorFeedback('Historial limpiado.');
                }}
                className="rounded-md border border-slate-700 px-2 py-1 text-[10px] font-bold text-slate-300 hover:bg-slate-800"
              >
                Limpiar
              </button>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-1">
            <button
              type="button"
              onClick={() => setOrderSoundPreference(!orderSoundEnabled)}
              aria-pressed={orderSoundEnabled}
              aria-label={`Sonido de órdenes: ${orderSoundEnabled ? 'activado' : 'desactivado'}`}
              className={`rounded-md border px-2 py-1 text-[10px] font-bold ${orderSoundEnabled ? 'border-green-800 text-green-300 hover:bg-green-950' : 'border-slate-700 text-slate-400 hover:bg-slate-800'}`}
            >
              Sonido: {orderSoundEnabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              onClick={() => playOrderAlertSound(true)}
              className="rounded-md border border-slate-700 px-2 py-1 text-[10px] font-bold text-slate-300 hover:bg-slate-800"
            >
              Probar sonido
            </button>
          </div>
          <p className="mt-1 text-[10px] text-slate-400">
            Cálculos locales con tus datos; no utiliza IA ni garantiza operaciones.
          </p>
          <p className="mt-1 text-[10px] text-slate-500">
            Alertas de órdenes independientes del timbre del radar. Usa «Probar sonido» para habilitar el audio.
          </p>
          {orderSoundMessage && <p className="mt-1 text-[10px] text-amber-300" role="status">{orderSoundMessage}</p>}
          {advisorFeedback && <p className="mt-1 text-[10px] text-slate-400" role="status">{advisorFeedback}</p>}
        </div>
        <div
          ref={advisorScrollRef}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3"
          role="log"
          aria-label="Consejos de P2P"
          aria-live="polite"
        >
          {advisorMessages.length === 0 && (
            <p className="text-xs text-slate-400">Esperando datos o recálculo del consejo.</p>
          )}
          {advisorMessages.map((message, index) => (
            <div key={`${message.timestamp}-${index}`} className="rounded-xl rounded-tl-sm border border-slate-700 bg-slate-800/80 p-3">
              <p className="whitespace-pre-line break-words text-xs leading-relaxed text-slate-200">{message.text}</p>
              <time dateTime={message.timestamp} className="mt-2 block text-right text-[10px] text-slate-500">
                {new Date(message.timestamp).toLocaleTimeString('es-PE', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </time>
            </div>
          ))}
        </div>
      </aside>
      </div>
    </main>
  );
};

export default DashboardP2P;
