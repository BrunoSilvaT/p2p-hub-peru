import React, { useEffect, useRef, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || "http://127.0.0.1:8000";
const BANKS = ['BCP', 'Interbank', 'BBVA', 'Yape'];
const BANK_WEB_URLS = {
  BCP: 'https://www.viabcp.com/',
  Interbank: 'https://interbank.pe/',
  BBVA: 'https://www.bbva.pe/',
  Yape: 'https://www.yape.com.pe/',
};
const EMPTY_LIQUIDITY = BANKS.map(banco => ({
  banco,
  saldo_inicial: 0,
  saldo_disponible: 0,
  itf_acumulado: 0,
}));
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

const money = value => Number(value || 0).toLocaleString('es-PE', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const price = value => Number(value || 0).toLocaleString('es-PE', {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});

const DashboardP2P = () => {
  const [radar, setRadar] = useState(null);
  const [radarError, setRadarError] = useState('');
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [audioMessage, setAudioMessage] = useState('');
  const [summary, setSummary] = useState(EMPTY_SUMMARY);
  const [liquidity, setLiquidity] = useState(EMPTY_LIQUIDITY);
  const [pageError, setPageError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const [balanceDrafts, setBalanceDrafts] = useState(
    Object.fromEntries(BANKS.map(bank => [bank, '0.00'])),
  );
  const [savingBalance, setSavingBalance] = useState(false);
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
  const [aiRecommendation, setAiRecommendation] = useState(null);
  const [aiAnalysisError, setAiAnalysisError] = useState('');
  const [aiAnalysisLoading, setAiAnalysisLoading] = useState(false);
  const audioContextRef = useRef(null);
  const soundEnabledRef = useRef(false);
  const previousSignalRef = useRef(false);
  const protectedAdsRef = useRef(protectedAds);
  const previousProtectionAlertRef = useRef({
    USDT: { COMPRA: false, VENTA: false },
    USDC: { COMPRA: false, VENTA: false },
  });
  const radarFiltersRef = useRef(readRadarFilters());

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
    const [nextSummary, nextLiquidity] = await Promise.all([
      requestJson(`${API_URL}/resumen-real`),
      requestJson(`${API_URL}/bancos/liquidez`),
    ]);
    setSummary(nextSummary);
    setLiquidity(nextLiquidity);
    setBalanceDrafts(Object.fromEntries(
      nextLiquidity.map(item => [item.banco, Number(item.saldo_inicial || 0).toFixed(2)]),
    ));
    setPageError('');
  };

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
          PROTECTED_ASSETS.forEach(asset => {
            const store = result.passive_stores?.[asset.toLowerCase()];
            PROTECTED_TYPES.forEach(tipo => {
              const fixedPrice = protectedAdsRef.current[asset][tipo];
              const marketPrice = Number(tipo === 'COMPRA' ? store?.buy_price : store?.sell_price);
              const hasMarketPrice = store?.available && Number.isFinite(marketPrice);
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
    if (!Number.isFinite(amount) || amount < 30 || amount > 50000) return undefined;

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
    setAiRecommendation(null);
    setAiAnalysisError('');
  }, [smallOrderAmount, smallOrderPayTypes, includeUnverified, capitalVuelta]);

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
    refreshDashboardData().catch(error => {
      if (active) setPageError(error.message);
    });
    return () => {
      active = false;
    };
  }, []);

  const syncBinance = async () => {
    setSyncing(true);
    setSyncMessage('');
    setPageError('');
    try {
      const result = await requestJson(`${API_URL}/binance/sincronizar`, { method: 'POST' });
      setSyncMessage(`Sincronización completada: ${result.sincronizados} órdenes.`);
      await refreshDashboardData();
    } catch (error) {
      setPageError(error.message);
    } finally {
      setSyncing(false);
    }
  };

  const saveInitialBalance = async bank => {
    const amount = Number(balanceDrafts[bank]);
    if (!Number.isFinite(amount) || amount < 0) {
      setPageError('Ingresa un saldo inicial válido y no negativo.');
      return;
    }
    setSavingBalance(true);
    setPageError('');
    try {
      const updated = await requestJson(`${API_URL}/bancos/saldo-inicial`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ banco: bank, saldo_inicial: amount }),
      });
      setLiquidity(current => current.map(item => item.banco === bank ? updated : item));
      setBalanceDrafts(current => ({
        ...current,
        [bank]: Number(updated.saldo_inicial).toFixed(2),
      }));
    } catch (error) {
      setPageError(error.message);
    } finally {
      setSavingBalance(false);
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
          capital: Number(capitalVuelta),
          commission_pct: 0.5,
          active_buy_price: smallOrderScan?.best_buy_price ?? null,
          active_sell_price: smallOrderScan?.best_sell_price ?? null,
        }),
      });
      setAiRecommendation({
        ...result,
        capital_vuelta: Number(capitalVuelta),
      });
    } catch (error) {
      setAiAnalysisError(error.message);
    } finally {
      setAiAnalysisLoading(false);
    }
  };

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

  const protectionStatus = Object.fromEntries(PROTECTED_ASSETS.map(asset => {
    const store = radar?.passive_stores?.[asset.toLowerCase()];
    const statuses = Object.fromEntries(PROTECTED_TYPES.map(tipo => {
      const marketPrice = Number(tipo === 'COMPRA' ? store?.buy_price : store?.sell_price);
      const fixedPrice = protectedAds[asset][tipo];
      const hasMarketPrice = Boolean(store?.available) && Number.isFinite(marketPrice);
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
  const buyOpenUrl = radar?.buy_perfil_url || radar?.buy_binance_url;
  const sellOpenUrl = radar?.sell_perfil_url || radar?.sell_binance_url;
  const bestAlert = passiveStores.best_alert;
  const passiveStoreCards = [
    { key: 'usdt', label: 'TIENDA PASIVA USDT' },
    { key: 'usdc', label: 'TIENDA PASIVA USDC' },
    {
      key: 'third',
      label: `TIENDA PASIVA ${passiveStores.third?.asset || 'FDUSD / DAI'}`,
    },
  ];
  const smallOrderBuyPrice = smallOrderScan?.best_buy_price ?? null;
  const smallOrderSellPrice = smallOrderScan?.best_sell_price ?? null;
  const hasSmallOrderMarket = Number(smallOrderBuyPrice) > 0 && Number(smallOrderSellPrice) > 0;
  const smallOrderGrossPerUsdt = hasSmallOrderMarket
    ? Number(smallOrderSellPrice) - Number(smallOrderBuyPrice)
    : null;
  const smallOrderNetPerUsdt = hasSmallOrderMarket
    ? smallOrderGrossPerUsdt
      - (Number(smallOrderBuyPrice) + Number(smallOrderSellPrice)) * 0.0025
    : null;
  const smallOrderGrossSpreadPct = hasSmallOrderMarket
    ? (smallOrderGrossPerUsdt / Number(smallOrderBuyPrice)) * 100
    : null;
  const smallOrderNetSpreadPct = smallOrderGrossSpreadPct === null
    ? null
    : smallOrderGrossSpreadPct - 0.5;
  const smallOrderCapital = Number(capitalVuelta);
  const smallOrderNetProfit = hasSmallOrderMarket
    && Number.isFinite(smallOrderCapital)
    && smallOrderCapital > 0
    ? (smallOrderCapital / Number(smallOrderBuyPrice)) * smallOrderNetPerUsdt
    : null;
  const convenienceStatus = !hasSmallOrderMarket
    ? {
      label: 'ESPERANDO PRECIOS',
      className: 'border-slate-700 bg-slate-900 text-slate-300',
    }
    : smallOrderNetPerUsdt >= 0.03
      ? {
        label: 'OPERACIÓN CONVENIENTE',
        className: 'border-green-700 bg-green-950/50 text-green-300',
      }
      : smallOrderNetPerUsdt >= 0.018
        ? {
          label: 'MARGEN AJUSTADO',
          className: 'border-amber-700 bg-amber-950/40 text-amber-300',
        }
        : {
          label: 'NO CONVIENE - PÉRDIDA',
          className: 'border-red-800 bg-red-950/40 text-red-300',
        };
  const smallOrderAds = smallOrderScan?.books?.[smallOrderSide] || [];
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
        {PROTECTED_ASSETS.map(asset => (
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
                        style={{ width: '90px' }}
                        className="rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-xs text-slate-200 placeholder:text-slate-600 disabled:opacity-70"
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
      <div className="mx-auto max-w-7xl">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl">P2P Hub <span className="text-yellow-400">Perú</span></h1>
            <p className="mt-1 text-xs text-slate-400">Radar de mercado y liquidez bancaria en tiempo real</p>
          </div>
          <div className="flex items-center gap-2">
            {syncMessage && <span className="hidden text-sm text-green-300 sm:inline">{syncMessage}</span>}
            <button
              onClick={syncBinance}
              disabled={syncing}
              className="rounded-lg bg-yellow-400 px-4 py-2 text-sm font-bold text-slate-950 transition hover:bg-yellow-300 disabled:opacity-60"
            >
              {syncing ? 'Sincronizando...' : 'Sincronizar Binance'}
            </button>
            <a href={`${API_URL}/reporte/exportar-csv`} className="rounded-lg bg-slate-800 px-3 py-2 text-sm font-semibold hover:bg-slate-700">
              Exportar
            </a>
          </div>
        </header>

        {pageError && <p className="mb-4 rounded-lg border border-red-900 bg-red-950/50 p-3 text-sm text-red-200" role="alert">{pageError}</p>}
        {syncMessage && <p className="mb-4 rounded-lg border border-green-900 bg-green-950/40 p-3 text-sm text-green-200 sm:hidden">{syncMessage}</p>}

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
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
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

                  <article className="flex min-h-36 min-w-0 flex-col justify-between rounded-xl border border-sky-800/70 bg-slate-950/70 p-4">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wider text-sky-300">DÓNDE Y A CUÁNTO COMPRAR</p>
                      <p className="mt-3 text-lg font-bold">{radar?.buy_bank || 'Cargando...'}</p>
                      <p className="font-mono text-3xl font-extrabold text-white">S/ {radar ? price(radar.buy_price) : '—'}</p>
                    </div>
                    <div className="mt-3 flex items-center gap-2">
                      <button disabled={!radar} onClick={() => copyPrice(radar.buy_price)} className="rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-bold hover:bg-sky-600 disabled:opacity-50">
                        Copiar
                      </button>
                      {buyOpenUrl ? (
                        <a href={buyOpenUrl} target="_blank" rel="noopener noreferrer" className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-bold hover:bg-slate-600">
                          Abrir
                        </a>
                      ) : (
                        <span className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-bold text-slate-500">Abrir</span>
                      )}
                    </div>
                  </article>

                  <article className="flex min-h-36 min-w-0 flex-col justify-between rounded-xl border border-violet-800/70 bg-slate-950/70 p-4">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wider text-violet-300">DÓNDE Y A CUÁNTO VENDER</p>
                      <p className="mt-3 text-lg font-bold">{radar?.sell_bank || 'Cargando...'}</p>
                      <p className="font-mono text-3xl font-extrabold text-white">S/ {radar ? price(radar.sell_price) : '—'}</p>
                    </div>
                    <div className="mt-3 flex items-center gap-2">
                      <button disabled={!radar} onClick={() => copyPrice(radar.sell_price)} className="rounded-lg bg-violet-700 px-3 py-1.5 text-xs font-bold hover:bg-violet-600 disabled:opacity-50">
                        Copiar
                      </button>
                      {sellOpenUrl ? (
                        <a href={sellOpenUrl} target="_blank" rel="noopener noreferrer" className="rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-bold hover:bg-slate-600">
                          Abrir
                        </a>
                      ) : (
                        <span className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-bold text-slate-500">Abrir</span>
                      )}
                    </div>
                  </article>
                  {bestAlertCard}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                  {passiveStoreCards.map(({ key, label }) => {
                    const store = passiveStores[key];
                    return (
                      <article key={key} className="flex min-h-44 min-w-0 flex-col justify-between rounded-xl border border-emerald-800/70 bg-slate-950/70 p-3">
                        <div>
                          <p className="text-xs font-bold uppercase tracking-wider text-emerald-300">{label}</p>
                          {!radar ? (
                            <p className="mt-3 text-xs text-slate-400">Cargando...</p>
                          ) : store?.available ? (
                            <>
                              {store.stale && (
                                <p className="mt-1 text-[10px] font-semibold text-amber-300">
                                  Último valor válido en caché · {store.cache_age_seconds}s
                                </p>
                              )}
                              <p className="mt-2 text-sm text-slate-400">
                                Spread neto: <strong className="text-emerald-300">{Number(store.spread_net).toFixed(3)}%</strong>
                              </p>
                              <div className="mt-3 space-y-2 text-xs leading-tight">
                                <div className="flex items-center justify-between gap-1">
                                  <span className="min-w-0 text-slate-300">
                                    Compra pasiva{store.buy_position ? ` (Pos. ${store.buy_position})` : ''}: S/ {price(store.buy_price)} · {store.buy_bank}
                                  </span>
                                  <div className="flex shrink-0 items-center gap-1">
                                    <button onClick={() => copyPrice(store.buy_price)} className="rounded bg-emerald-900 px-2 py-1 text-[10px] font-bold text-emerald-200 hover:bg-emerald-800">
                                      Copiar
                                    </button>
                                    {store.buy_perfil_url || store.buy_binance_url ? (
                                      <a href={store.buy_perfil_url || store.buy_binance_url} target="_blank" rel="noopener noreferrer" className="rounded bg-slate-700 px-2 py-1 text-[10px] font-bold text-slate-200 hover:bg-slate-600">
                                        Abrir
                                      </a>
                                    ) : (
                                      <span className="rounded bg-slate-800 px-2 py-1 text-[10px] font-bold text-slate-500">Abrir</span>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center justify-between gap-1">
                                  <span className="min-w-0 text-slate-300">
                                    Venta rápida (Pos. 2): S/ {price(store.sell_price)} · {store.sell_bank}
                                  </span>
                                  <div className="flex shrink-0 items-center gap-1">
                                    <button onClick={() => copyPrice(store.sell_price)} className="rounded bg-emerald-900 px-2 py-1 text-[10px] font-bold text-emerald-200 hover:bg-emerald-800">
                                      Copiar
                                    </button>
                                    {store.sell_perfil_url || store.sell_binance_url ? (
                                      <a href={store.sell_perfil_url || store.sell_binance_url} target="_blank" rel="noopener noreferrer" className="rounded bg-slate-700 px-2 py-1 text-[10px] font-bold text-slate-200 hover:bg-slate-600">
                                        Abrir
                                      </a>
                                    ) : (
                                      <span className="rounded bg-slate-800 px-2 py-1 text-[10px] font-bold text-slate-500">Abrir</span>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </>
                          ) : (
                            <p className="mt-3 text-xs text-slate-400">Sin suficientes anuncios elegibles para una vuelta de S/ {money(capitalVuelta)}.</p>
                          )}
                        </div>
                        <p className="mt-3 text-xs font-bold text-green-300">
                          Vuelta S/ {money(capitalVuelta)}: {store?.available ? `S/ ${money(store.net_profit_vuelta)}` : '—'}
                        </p>
                      </article>
                    );
                  })}

                  {protectedAdsCard}
                </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <span>{!radar ? 'Cargando...' : radar.lote_abierto ? `Lote abierto · costo S/ ${price(radar.costo_base_usdt)}/${radar.signal_asset} · piso S/ ${price(radar.piso_minimo_venta)}` : 'Sin lote abierto · costo base según compra sugerida'}</span>
                <span>Actualizado: {radar ? new Date(radar.actualizado_en).toLocaleTimeString('es-PE') : '—'}</span>
              </div>
            </div>
          {copyMessage && <p className="mt-3 text-right text-xs text-green-300" aria-live="polite">{copyMessage}</p>}
        </section>

        <section className="mb-5 overflow-hidden rounded-2xl border border-cyan-900/70 bg-slate-900/80 shadow-xl">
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
                    max="50000"
                    step="10"
                    value={smallOrderAmount}
                    onChange={event => setSmallOrderAmount(event.target.value)}
                    aria-label="Monto de filtro para el escáner Binance"
                    className="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                  />
                </label>
                <div className="flex flex-wrap gap-1.5" aria-label="Montos rápidos">
                  {[30, 50, 100, 300].map(amount => (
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

              {Number(smallOrderAmount) < 30 || Number(smallOrderAmount) > 50000 ? (
                <p className="rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-xs text-amber-200" role="alert">
                  El monto debe estar entre S/ 30 y S/ 50,000.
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
            </div>

            <aside className={`h-fit rounded-xl border p-4 ${convenienceStatus.className}`}>
              <p className="text-[11px] font-black uppercase tracking-widest opacity-80">Semáforo de Conveniencia</p>
              <p className="mt-2 text-lg font-black leading-tight">{convenienceStatus.label}</p>
              <div className="mt-4 space-y-2 text-xs">
                <p className="flex justify-between gap-2">
                  <span>Mejor compra</span>
                  <strong className="font-mono">{hasSmallOrderMarket ? `S/ ${price(smallOrderBuyPrice)}` : '—'}</strong>
                </p>
                <p className="flex justify-between gap-2">
                  <span>Mejor venta</span>
                  <strong className="font-mono">{hasSmallOrderMarket ? `S/ ${price(smallOrderSellPrice)}` : '—'}</strong>
                </p>
                <p className="flex justify-between gap-2">
                  <span>Spread bruto</span>
                  <strong>{smallOrderGrossSpreadPct === null ? '—' : `${smallOrderGrossSpreadPct.toFixed(3)}%`}</strong>
                </p>
                <p className="flex justify-between gap-2">
                  <span>Spread neto (−0.50%)</span>
                  <strong>{smallOrderNetSpreadPct === null ? '—' : `${smallOrderNetSpreadPct.toFixed(3)}%`}</strong>
                </p>
                <p className="flex justify-between gap-2">
                  <span>Neto estimado / USDT</span>
                  <strong>{smallOrderNetPerUsdt === null ? '—' : `S/ ${smallOrderNetPerUsdt.toFixed(3)}`}</strong>
                </p>
                <p className="flex justify-between gap-2 border-t border-current/20 pt-2">
                  <span>Ganancia neta · S/ {money(capitalVuelta)}</span>
                  <strong>{smallOrderNetProfit === null ? '—' : `S/ ${money(smallOrderNetProfit)}`}</strong>
                </p>
              </div>
              <p className="mt-3 text-[10px] opacity-70">
                Verde: ≥ S/ 0.030/USDT · Amarillo: S/ 0.018–0.029 · Rojo: &lt; S/ 0.018.
              </p>
              <button
                type="button"
                onClick={analyzeP2PWithAI}
                disabled={!smallOrderScan || smallOrderScanLoading || aiAnalysisLoading}
                className="mt-4 w-full rounded-lg bg-cyan-700 px-3 py-2 text-xs font-bold text-white hover:bg-cyan-600 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {aiAnalysisLoading ? 'Analizando con Gemini…' : 'Analizar con IA'}
              </button>
              {aiAnalysisError && (
                <p className="mt-2 rounded-lg border border-red-900 bg-red-950/60 p-2 text-xs text-red-200" role="alert">
                  {aiAnalysisError}
                </p>
              )}
              {aiRecommendation && (
                <div className="mt-3 rounded-lg border border-slate-700 bg-slate-950/80 p-3 text-slate-200" aria-live="polite">
                  <p className="text-[10px] font-black uppercase tracking-wider text-cyan-300">Recomendación de Gemini</p>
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
              )}
            </aside>
          </div>
        </section>

        <section className="mb-5">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-bold uppercase tracking-wider text-slate-300">Liquidez por canal</h2>
            <button
              onClick={() => refreshDashboardData().catch(error => setPageError(error.message))}
              className="text-xs text-slate-400 hover:text-white"
            >
              Actualizar
            </button>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '12px', minWidth: '680px' }}>
              {BANKS.map(bank => {
                const balance = liquidity.find(item => item.banco === bank) || EMPTY_LIQUIDITY.find(item => item.banco === bank);
                const low = Number(balance.saldo_disponible) < 1500;
                return (
                  <article
                    key={bank}
                    style={{ padding: '12px' }}
                    className={`min-w-0 rounded-xl border ${low ? 'border-amber-700/70 bg-amber-950/20' : 'border-slate-800 bg-slate-900'}`}
                  >
                    <h3 className="truncate text-xs font-bold sm:text-sm">
                      <a href={BANK_WEB_URLS[bank]} target="_blank" rel="noopener noreferrer" className="hover:text-sky-300 hover:underline">
                        {bank}
                      </a>
                    </h3>
                    <p className="mt-1 truncate font-mono text-lg font-bold sm:text-xl">S/ {money(balance.saldo_disponible)}</p>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <p className="whitespace-nowrap text-[10px] text-slate-400 sm:text-xs">
                        ITF S/ {money(balance.itf_acumulado)}
                      </p>
                      <div className="flex shrink-0 items-center gap-1">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={balanceDrafts[bank] ?? '0.00'}
                          onChange={event => setBalanceDrafts(current => ({
                            ...current,
                            [bank]: event.target.value,
                          }))}
                          aria-label={`Saldo inicial de ${bank}`}
                          style={{ width: '90px' }}
                          className="rounded border border-slate-700 bg-slate-950 px-1.5 py-1 text-xs"
                        />
                        <button
                          onClick={() => saveInitialBalance(bank)}
                          disabled={savingBalance}
                          className="rounded bg-green-700 px-2 py-1 text-xs font-bold hover:bg-green-600 disabled:opacity-50"
                        >
                          {savingBalance ? '...' : 'OK'}
                        </button>
                      </div>
                    </div>
                    {low && <p className="mt-1 text-[10px] leading-tight text-amber-300">Rebalancear</p>}
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        <section className="mb-5" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '12px' }}>
          {[
            ['Volumen real', summary.volumen_total_pen, 'text-white'],
            ['Ganancia neta', summary.ganancia_neta_imponible, 'text-green-300'],
            ['ITF acumulado', summary.itf_acumulado, 'text-rose-300'],
          ].map(([label, amount, color]) => (
            <article key={label} className="min-w-0 rounded-xl border border-slate-800 bg-slate-900 px-3 py-3">
              <p className="truncate text-[10px] uppercase tracking-wide text-slate-500 sm:text-xs">{label}</p>
              <p className={`mt-1 truncate font-mono text-sm font-bold sm:text-lg ${color}`}>S/ {money(amount)}</p>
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
                  </tr>
                ))}
                {summary.ultimas_ordenes.length === 0 && (
                  <tr><td colSpan="6" className="px-3 py-6 text-center text-slate-500">Sin órdenes sincronizadas.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </main>
  );
};

export default DashboardP2P;
