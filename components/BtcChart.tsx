import { useEffect, useRef, useState } from 'react';
import type {
  IChartApi,
  IPriceLine,
  ISeriesApi,
  UTCTimestamp,
} from 'lightweight-charts';

type Candle = {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
};

type StoredLine = { id: string; price: number };

const LS_KEY = 'btc-hlines-v1';
const HIT_PIXELS = 8;
const LINE_COLOR = '#e0a82e';

function loadLines(): StoredLine[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as StoredLine[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLines(lines: StoredLine[]) {
  try {
    window.localStorage.setItem(LS_KEY, JSON.stringify(lines));
  } catch {
    /* ignore quota / private mode */
  }
}

export default function BtcChart() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [price, setPrice] = useState<number | null>(null);
  const [openPrice, setOpenPrice] = useState<number | null>(null);
  const [flash, setFlash] = useState<'up' | 'down' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lineCount, setLineCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let chart: IChartApi | undefined;
    let series: ISeriesApi<'Candlestick'> | undefined;
    let resizeHandler: (() => void) | undefined;
    let ws: WebSocket | null = null;
    let flashTimer: ReturnType<typeof setTimeout> | null = null;
    let lastPrice: number | null = null;

    // id -> live IPriceLine handle (rebuilt after chart ready)
    const liveLines = new Map<string, IPriceLine>();
    let stored: StoredLine[] = loadLines();

    const persist = () => {
      saveLines(stored);
      setLineCount(stored.length);
    };

    const onContextMenu = (ev: MouseEvent) => {
      if (!series || !containerRef.current) return;
      ev.preventDefault();
      const rect = containerRef.current.getBoundingClientRect();
      const y = ev.clientY - rect.top;

      // Hit-test existing lines first (pixel proximity).
      for (const line of stored) {
        const coord = series.priceToCoordinate(line.price);
        if (coord != null && Math.abs(coord - y) <= HIT_PIXELS) {
          const handle = liveLines.get(line.id);
          if (handle) series.removePriceLine(handle);
          liveLines.delete(line.id);
          stored = stored.filter((l) => l.id !== line.id);
          persist();
          return;
        }
      }

      const p = series.coordinateToPrice(y);
      if (p == null) return;
      const rounded = Math.round(p * 100) / 100;
      const id =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `l_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const handle = series.createPriceLine({
        price: rounded,
        color: LINE_COLOR,
        lineWidth: 1,
        lineStyle: 2, // dashed
        axisLabelVisible: true,
        title: `$${rounded.toLocaleString()}`,
      });
      liveLines.set(id, handle);
      stored = [...stored, { id, price: rounded }];
      persist();
    };

    const tick = (p: number) => {
      if (cancelled) return;
      if (lastPrice != null && p !== lastPrice) {
        setFlash(p > lastPrice ? 'up' : 'down');
        if (flashTimer) clearTimeout(flashTimer);
        flashTimer = setTimeout(() => setFlash(null), 180);
      }
      lastPrice = p;
      setPrice(p);
    };

    (async () => {
      const { createChart, CandlestickSeries, CrosshairMode } = await import(
        'lightweight-charts'
      );
      if (cancelled || !containerRef.current) return;

      chart = createChart(containerRef.current, {
        width: containerRef.current.clientWidth,
        height: containerRef.current.clientHeight,
        layout: { background: { color: '#0e1116' }, textColor: '#c9d1d9' },
        grid: {
          vertLines: { color: '#1f2530' },
          horzLines: { color: '#1f2530' },
        },
        timeScale: {
          timeVisible: true,
          secondsVisible: false,
          borderColor: '#2a313c',
        },
        rightPriceScale: { borderColor: '#2a313c' },
        crosshair: { mode: CrosshairMode.Normal },
      });

      series = chart.addSeries(CandlestickSeries, {
        upColor: '#26a69a',
        downColor: '#ef5350',
        borderUpColor: '#26a69a',
        borderDownColor: '#ef5350',
        wickUpColor: '#26a69a',
        wickDownColor: '#ef5350',
      });

      try {
        const res = await fetch(
          'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=168',
        );
        if (!res.ok) throw new Error('Binance ' + res.status);
        const raw = (await res.json()) as unknown[][];
        if (cancelled) return;

        const data: Candle[] = raw.map((k) => ({
          time: Math.floor(Number(k[0]) / 1000) as UTCTimestamp,
          open: +(k[1] as string),
          high: +(k[2] as string),
          low: +(k[3] as string),
          close: +(k[4] as string),
        }));
        series.setData(data);
        chart.timeScale().fitContent();

        const first = data[0];
        const last = data[data.length - 1];
        setOpenPrice(first.open);
        tick(last.close);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }

      // Rebuild persisted lines on the live series.
      for (const line of stored) {
        const handle = series.createPriceLine({
          price: line.price,
          color: LINE_COLOR,
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: `$${line.price.toLocaleString()}`,
        });
        liveLines.set(line.id, handle);
      }
      setLineCount(stored.length);

      containerRef.current.addEventListener('contextmenu', onContextMenu);

      resizeHandler = () => {
        if (!containerRef.current || !chart) return;
        chart.applyOptions({
          width: containerRef.current.clientWidth,
          height: containerRef.current.clientHeight,
        });
      };
      window.addEventListener('resize', resizeHandler);

      // Combined stream: per-trade ticks + 1h kline updates.
      ws = new WebSocket(
        'wss://stream.binance.com:9443/stream?streams=btcusdt@trade/btcusdt@kline_1h',
      );
      ws.onmessage = (ev) => {
        if (cancelled || !series) return;
        let msg: { stream?: string; data?: Record<string, unknown> };
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        const stream = msg.stream;
        const d = msg.data;
        if (!stream || !d) return;

        if (stream.endsWith('@trade')) {
          const p = parseFloat(d.p as string);
          if (Number.isFinite(p)) tick(p);
        } else if (stream.endsWith('@kline_1h')) {
          const k = d.k as
            | {
                t: number;
                o: string;
                h: string;
                l: string;
                c: string;
              }
            | undefined;
          if (!k) return;
          series.update({
            time: Math.floor(k.t / 1000) as UTCTimestamp,
            open: +k.o,
            high: +k.h,
            low: +k.l,
            close: +k.c,
          });
        }
      };
      ws.onerror = () => setError('websocket error');
    })();

    return () => {
      cancelled = true;
      if (flashTimer) clearTimeout(flashTimer);
      if (ws) ws.close();
      if (resizeHandler) window.removeEventListener('resize', resizeHandler);
      if (containerRef.current) {
        containerRef.current.removeEventListener('contextmenu', onContextMenu);
      }
      if (chart) chart.remove();
    };
  }, []);

  const chg =
    price != null && openPrice != null
      ? ((price - openPrice) / openPrice) * 100
      : null;
  const chgPositive = chg != null && chg >= 0;
  const flashClass =
    flash === 'up'
      ? 'text-[#26a69a]'
      : flash === 'down'
        ? 'text-[#ef5350]'
        : 'text-white';

  return (
    <div className="flex h-screen flex-col bg-[#0e1116] text-[#e6e6e6]">
      <header className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-[#1f2530] px-5 py-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-sm font-semibold tracking-wide text-[#8a93a3]">
            BTC / USDT
          </h1>
          <span
            className={`font-mono text-3xl font-semibold tabular-nums transition-colors duration-150 ${flashClass}`}
          >
            {price != null
              ? `$${price.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}`
              : '—'}
          </span>
          {chg != null && (
            <span
              className={`rounded px-2 py-0.5 text-xs font-medium ${
                chgPositive
                  ? 'bg-[#26a69a]/15 text-[#26a69a]'
                  : 'bg-[#ef5350]/15 text-[#ef5350]'
              }`}
            >
              {chgPositive ? '+' : ''}
              {chg.toFixed(2)}% · 7d
            </span>
          )}
        </div>
        <span className="text-xs text-[#8a93a3]">
          live · Binance · right-click chart to add/remove line · {lineCount}{' '}
          line{lineCount === 1 ? '' : 's'}
          {error && (
            <span className="ml-2 text-red-400">· error: {error}</span>
          )}
        </span>
      </header>
      <div ref={containerRef} className="flex-1" />
    </div>
  );
}
