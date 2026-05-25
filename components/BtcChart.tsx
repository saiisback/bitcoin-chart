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

type Interval = '15m' | '1h' | '7d';

const LS_KEY = 'btc-hlines-v1';
const HIT_PIXELS = 8;
const LINE_COLOR = '#e0a82e';

// UI interval -> Binance kline interval.
const BINANCE_INTERVAL: Record<Interval, string> = {
  '15m': '15m',
  '1h': '1h',
  '7d': '1d',
};

const INTERVAL_LIMITS: Record<Interval, number> = {
  '15m': 7 * 24 * 4, // 7 days
  '1h': 7 * 24, //     7 days
  '7d': 180, //        ~6 months of daily candles
};

const RANGE_LABEL: Record<Interval, string> = {
  '15m': '7d',
  '1h': '7d',
  '7d': '6mo',
};

const INTERVALS: Interval[] = ['15m', '1h', '7d'];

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
  const [interval, setInterval] = useState<Interval>('1h');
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
    const container = containerRef.current;

    const liveLines = new Map<string, IPriceLine>();
    let stored: StoredLine[] = loadLines();
    const binanceInterval = BINANCE_INTERVAL[interval];
    const klineStream = `btcusdt@kline_${binanceInterval}`;

    const persist = () => {
      saveLines(stored);
      setLineCount(stored.length);
    };

    const onContextMenu = (ev: MouseEvent) => {
      if (!series || !container) return;
      ev.preventDefault();
      const rect = container.getBoundingClientRect();
      const y = ev.clientY - rect.top;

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
        lineStyle: 2,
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
      if (cancelled || !container) return;

      chart = createChart(container, {
        width: container.clientWidth,
        height: container.clientHeight,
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
        const limit = INTERVAL_LIMITS[interval];
        const res = await fetch(
          `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${binanceInterval}&limit=${limit}`,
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

      container.addEventListener('contextmenu', onContextMenu);

      resizeHandler = () => {
        if (!container || !chart) return;
        chart.applyOptions({
          width: container.clientWidth,
          height: container.clientHeight,
        });
      };
      window.addEventListener('resize', resizeHandler);

      ws = new WebSocket(
        `wss://stream.binance.com:9443/stream?streams=btcusdt@trade/${klineStream}`,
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
        } else if (stream === klineStream) {
          const k = d.k as
            | { t: number; o: string; h: string; l: string; c: string }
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
      if (container) {
        container.removeEventListener('contextmenu', onContextMenu);
      }
      if (chart) chart.remove();
    };
  }, [interval]);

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
              {chg.toFixed(2)}% · {RANGE_LABEL[interval]}
            </span>
          )}
        </div>

        <div
          role="tablist"
          aria-label="Candle interval"
          className="flex overflow-hidden rounded border border-[#2a313c]"
        >
          {INTERVALS.map((iv) => {
            const active = iv === interval;
            return (
              <button
                key={iv}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setInterval(iv)}
                className={`px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-[#1f2530] text-white'
                    : 'text-[#8a93a3] hover:text-white'
                }`}
              >
                {iv}
              </button>
            );
          })}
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
