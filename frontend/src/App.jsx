import React, { useEffect, useRef, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || "http://127.0.0.1:8000";
const BANKS = ['BCP', 'Interbank', 'BBVA', 'Yape'];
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

function readProtectedAd() {
  try {
    const saved = window.localStorage.getItem(PROTECTED_AD_STORAGE_KEY);
    if (!saved) return { COMPRA: null, VENTA: null };
    const parsed = JSON.parse(saved);
    const normalizePrice = value => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? number : null;
    };
    if (parsed.tipo === 'COMPRA' || parsed.tipo === 'VENTA') {
      return { COMPRA: null, VENTA: null, [parsed.tipo]: normalizePrice(parsed.precio) };
    }
    return {
      COMPRA: normalizePrice(parsed.COMPRA),
      VENTA: normalizePrice(parsed.VENTA),
    };
  } catch {
    return { COMPRA: null, VENTA: null };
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
  const [protectedAdDrafts, setProtectedAdDrafts] = useState({ COMPRA: '', VENTA: '' });
  const [radarFilters, setRadarFilters] = useState(() => {
    const saved = readRadarFilters();
    return { min_yape: String(saved.min_yape), min_bancos: String(saved.min_bancos) };
  });
  const audioContextRef = useRef(null);
  const soundEnabledRef = useRef(false);
  const previousSignalRef = useRef(null);
  const protectedAdsRef = useRef(protectedAds);
  const previousProtectionAlertRef = useRef({ COMPRA: false, VENTA: false });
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

    if (signal.senal === 'OPERAR MAKER') {
      try {
        new Notification('Radar P2P: OPERAR MAKER', {
          body: `Compra ${signal.compra_banco} a S/ ${price(signal.compra_precio)} · venta ${signal.venta_banco} a S/ ${price(signal.venta_precio)} · neto S/ ${money(signal.ganancia_2500)} por S/ 2,500`,
        });
      } catch {
        setAudioMessage('No se pudo mostrar la notificación de escritorio.');
      }
      return;
    }

    const isBuy = signal.senal === 'COMPRAR AHORA';
    const bank = isBuy ? signal.compra_banco : signal.venta_banco;
    const suggestedPrice = isBuy ? signal.compra_precio : signal.venta_precio;
    const profit = signal.ganancia_2500;
    try {
      new Notification(`Radar P2P: ${signal.senal}`, {
        body: `${bank} · S/ ${price(suggestedPrice)} · Ganancia neta estimada S/ ${money(profit)} por S/ 2,500`,
      });
    } catch {
      setAudioMessage('No se pudo mostrar la notificación de escritorio.');
    }
  };

  const notifyProtectedAd = (ad, marketPrice, message) => {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      new Notification('Radar P2P: ¡AJUSTAR ANUNCIO!', {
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

    const refreshRadar = async () => {
      controller?.abort();
      controller = new AbortController();
      try {
        const query = new URLSearchParams({
          min_yape: String(radarFiltersRef.current.min_yape),
          min_bancos: String(radarFiltersRef.current.min_bancos),
        });
        const result = await requestJson(`${API_URL}/radar/senal-automatica?${query}`, {
          signal: controller.signal,
        });
        if (active) {
          ['COMPRA', 'VENTA'].forEach(tipo => {
            const fixedPrice = protectedAdsRef.current[tipo];
            const marketPrice = Number(tipo === 'COMPRA' ? result.compra_precio : result.venta_precio);
            const hasMarketPrice = Number.isFinite(marketPrice);
            const isDanger = fixedPrice !== null && hasMarketPrice
              && (tipo === 'COMPRA'
                ? marketPrice < fixedPrice - 0.005
                : marketPrice > fixedPrice + 0.005);
            if (isDanger && !previousProtectionAlertRef.current[tipo]) {
              const message = tipo === 'COMPRA' ? 'Mercado bajó' : 'Mercado subió';
              if (soundEnabledRef.current) tocarTimbreAlerta();
              notifyProtectedAd({ tipo, precio: fixedPrice }, marketPrice, message);
            }
            previousProtectionAlertRef.current[tipo] = Boolean(isDanger);
          });

          const previousSignal = previousSignalRef.current;
          const previousWasWaiting = previousSignal === 'ESPERAR' || previousSignal === 'ESPERAR (SPREAD BAJO)';
          const nextIsAction = result.senal === 'OPERAR MAKER'
            || result.senal === 'COMPRAR AHORA'
            || result.senal === 'VENDER LOTE';
          if (previousWasWaiting && nextIsAction && soundEnabledRef.current) {
            tocarTimbreAlerta();
            notifySignal(result);
          }
          previousSignalRef.current = result.senal;
          setRadar(result);
          setRadarError('');
        }
      } catch (error) {
        if (active && error.name !== 'AbortError') setRadarError(error.message);
      }
    };

    refreshRadar();
    const timer = window.setInterval(refreshRadar, 15000);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let active = true;
    requestJson(`${API_URL}/anuncios-protegidos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(protectedAds),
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

  const toggleProtectedAd = tipo => {
    const currentPrice = protectedAdsRef.current[tipo];
    let nextAds;
    if (currentPrice !== null) {
      nextAds = { ...protectedAdsRef.current, [tipo]: null };
    } else {
      const parsedPrice = Number(protectedAdDrafts[tipo]);
      if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
        setPageError(`Ingresa un precio publicado válido para proteger el anuncio de ${tipo.toLowerCase()}.`);
        return;
      }
      nextAds = { ...protectedAdsRef.current, [tipo]: parsedPrice };
    }
    try {
      window.localStorage.setItem(PROTECTED_AD_STORAGE_KEY, JSON.stringify(nextAds));
      protectedAdsRef.current = nextAds;
      setProtectedAds(nextAds);
      previousProtectionAlertRef.current[tipo] = false;
      setPageError('');
    } catch {
      setPageError('No se pudo guardar el anuncio protegido en el almacenamiento local.');
    }
  };

  const protectionStatus = Object.fromEntries(['COMPRA', 'VENTA'].map(tipo => {
    const marketPrice = radar
      ? Number(tipo === 'COMPRA' ? radar.compra_precio : radar.venta_precio)
      : NaN;
    const fixedPrice = protectedAds[tipo];
    const hasMarketPrice = Number.isFinite(marketPrice);
    const isDanger = fixedPrice !== null && hasMarketPrice
      && (tipo === 'COMPRA'
        ? marketPrice < fixedPrice - 0.005
        : marketPrice > fixedPrice + 0.005);
    return [tipo, { hasMarketPrice, isDanger }];
  }));

  const isPositiveSignal = radar?.senal === 'OPERAR MAKER'
    || radar?.senal === 'COMPRAR AHORA'
    || radar?.senal === 'VENDER LOTE';
  const isWaiting = !radar || !isPositiveSignal;
  const signalLabel = radar?.senal === 'OPERAR MAKER'
    ? 'OPERAR MAKER'
    : radar?.senal === 'COMPRAR AHORA'
      ? 'COMPRAR'
    : radar?.senal === 'VENDER LOTE'
      ? 'VENDER'
      : 'ESPERAR';
  const signalClass = isWaiting
    ? 'border-amber-500 bg-amber-500/10 text-amber-300'
    : 'border-green-500 bg-green-500/10 text-green-300';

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
                <p className="text-xs text-slate-400">Filtros por canal configurables · señal cada 15 s · costos 0.33%</p>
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

          {radar && (
            <div style={{ overflowX: 'auto' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1.25fr 1.25fr', gap: '12px' }}>
              <article
                style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '6px' }}
                className={`min-h-36 min-w-0 rounded-xl border p-3 text-center ${signalClass}`}
                aria-live="polite"
              >
                <span className={`h-5 w-5 rounded-full ${isWaiting ? 'bg-amber-400 shadow-[0_0_20px_5px_rgba(251,191,36,0.45)]' : 'bg-green-400 shadow-[0_0_20px_5px_rgba(74,222,128,0.45)]'}`} />
                <p className="text-xs font-bold uppercase tracking-widest opacity-80">SEÑAL AUTOMÁTICA</p>
                <p className="text-2xl font-black sm:text-3xl">
                  {radar.senal === 'ESPERAR (SPREAD BAJO)' ? 'ESPERAR' : signalLabel}
                </p>
                <p className="text-xs opacity-80">{radar.senal}</p>
                <p className="text-xs opacity-75">Spread neto: {Number(radar.spread_neto_pct).toFixed(3)}%</p>
              </article>

              <article className="flex min-h-36 min-w-0 flex-col justify-between rounded-xl border border-sky-800/70 bg-slate-950/70 p-4">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-sky-300">Dónde y a cuánto COMPRAR</p>
                  <p className="mt-3 text-lg font-bold">{radar.compra_banco}</p>
                  <p className="font-mono text-3xl font-extrabold text-white">S/ {price(radar.compra_precio)}</p>
                </div>
                <button onClick={() => copyPrice(radar.compra_precio)} className="mt-3 self-start rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-bold hover:bg-sky-600">
                  Copiar
                </button>
              </article>

              <article className="flex min-h-36 min-w-0 flex-col justify-between rounded-xl border border-violet-800/70 bg-slate-950/70 p-4">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-violet-300">Dónde y a cuánto VENDER</p>
                  <p className="mt-3 text-lg font-bold">{radar.venta_banco}</p>
                  <p className="font-mono text-3xl font-extrabold text-white">S/ {price(radar.venta_precio)}</p>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', marginTop: '6px' }} className="text-xs">
                    <span className="text-slate-400">
                      Neto S/ 2,500<br />
                      <strong className="text-green-300">S/ {money(radar.ganancia_2500)}</strong>
                    </span>
                    <span className="text-slate-400">
                      Neto S/ 5,000<br />
                      <strong className="text-green-300">S/ {money(radar.ganancia_5000)}</strong>
                    </span>
                  </div>
                </div>
                <button onClick={() => copyPrice(radar.venta_precio)} className="mt-3 self-start rounded-lg bg-violet-700 px-3 py-1.5 text-xs font-bold hover:bg-violet-600">
                  Copiar
                </button>
              </article>
              <article className="flex min-h-36 min-w-0 flex-col justify-between rounded-xl border border-emerald-800/70 bg-slate-950/70 p-3">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">Oportunidad / Tienda Pasiva</p>
                  <p className="mt-2 text-2xl font-black text-white">{radar.activo_optimo}</p>
                  <p className="text-xs text-slate-400">Spread neto: <strong className="text-emerald-300">{Number(radar.mejor_par_spread_pct).toFixed(3)}%</strong></p>
                  <div className="mt-3 space-y-2 text-[11px] leading-tight">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-slate-300">Compra Pasiva (Pos. 6): S/ {price(radar.tienda_pasiva_compra)}</span>
                      <button onClick={() => copyPrice(radar.tienda_pasiva_compra)} className="shrink-0 rounded bg-emerald-900 px-2 py-1 text-[10px] font-bold text-emerald-200 hover:bg-emerald-800">
                        Copiar
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-slate-300">Venta Rápida Yape: S/ {price(radar.tienda_pasiva_venta_yape)}</span>
                      <button onClick={() => copyPrice(radar.tienda_pasiva_venta_yape)} className="shrink-0 rounded bg-emerald-900 px-2 py-1 text-[10px] font-bold text-emerald-200 hover:bg-emerald-800">
                        Copiar
                      </button>
                    </div>
                  </div>
                </div>
                <p className="mt-3 text-xs font-bold text-green-300">
                  Vuelta S/ 2,500: +S/ {money(radar.ganancia_pasiva_2500)}
                </p>
              </article>
              <article className="min-w-0 rounded-xl border border-amber-800/70 bg-slate-950/70 p-3">
                <p className="mb-3 text-[10px] font-bold uppercase tracking-wider text-amber-300">Anuncio Activo Protegido</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {['COMPRA', 'VENTA'].map(tipo => {
                    const fixedPrice = protectedAds[tipo];
                    const status = protectionStatus[tipo];
                    return (
                      <div key={tipo}>
                        <div className="flex items-center justify-between gap-1.5">
                          <label htmlFor={`protected-ad-${tipo}`} className="text-[10px] font-bold text-slate-300">{tipo}:</label>
                          <input
                            id={`protected-ad-${tipo}`}
                            type="number"
                            min="0.001"
                            step="0.001"
                            placeholder={tipo === 'COMPRA' ? '3.484' : '3.519'}
                            value={fixedPrice ?? protectedAdDrafts[tipo]}
                            onChange={event => setProtectedAdDrafts(current => ({
                              ...current,
                              [tipo]: event.target.value,
                            }))}
                            disabled={fixedPrice !== null}
                            aria-label={`Precio publicado de ${tipo.toLowerCase()}`}
                            style={{ width: '72px' }}
                            className="rounded border border-slate-700 bg-slate-900 px-1 py-1 text-[10px] text-slate-200 placeholder:text-slate-600 disabled:opacity-70"
                          />
                          <button
                            type="button"
                            onClick={() => toggleProtectedAd(tipo)}
                            className={`shrink-0 rounded px-2 py-1 text-[10px] font-bold ${fixedPrice !== null ? 'bg-red-950 text-red-300 hover:bg-red-900' : 'bg-slate-700 text-slate-200 hover:bg-slate-600'}`}
                          >
                            {fixedPrice !== null ? 'Quitar' : 'Fijar'}
                          </button>
                        </div>
                        {fixedPrice !== null && status.isDanger && (
                          <p className="mt-1 text-[10px] font-bold text-red-300" role="alert">
                            ¡AJUSTAR ANUNCIO! Mercado {tipo === 'COMPRA' ? 'bajó' : 'subió'}
                          </p>
                        )}
                        {fixedPrice !== null && status.hasMarketPrice && !status.isDanger && (
                          <p className="mt-1 text-[10px] font-semibold text-green-300" aria-live="polite">
                            Anuncio protegido (OK)
                          </p>
                        )}
                        {fixedPrice !== null && !status.hasMarketPrice && (
                          <p className="mt-1 text-[10px] text-slate-400" aria-live="polite">
                            Esperando precio...
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </article>
              <div style={{ gridColumn: '1 / -1' }} className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <span>{radar.lote_abierto ? `Lote abierto · costo S/ ${price(radar.costo_base_usdt)}/USDT · piso S/ ${price(radar.piso_minimo_venta)}` : 'Sin lote abierto · costo base según compra sugerida'}</span>
                <span>Actualizado: {new Date(radar.actualizado_en).toLocaleTimeString('es-PE')}</span>
              </div>
            </div>
            </div>
          )}
          {copyMessage && <p className="mt-3 text-right text-xs text-green-300" aria-live="polite">{copyMessage}</p>}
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
                    <h3 className="truncate text-xs font-bold sm:text-sm">{bank}</h3>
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
