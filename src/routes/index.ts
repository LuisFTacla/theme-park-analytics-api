// src/routes/index.ts

import { Router, Request, Response, NextFunction } from 'express';
import { TZ_MAP, PARKS, DailyAverage } from '../types';
import {
  getHourlyAverages,
  getDailyAverages,
  getDailyHeatmapData,
  getDailyEvolution,
  getLiveFromBigQuery,
  getForecast,
  getForecastCalendarDays,
  getBacktestData,
  getRideStats,
  getRideHeatmapHistory,
  getRideHistoricalProfile,
  getParkHistoricalProfile,
  getShowsSchedule,
  getMeetAndGreetSchedule,
  getParkHours,
  getParkFeatures,
  getHomeSummary,
} from '../services/bigquery.service';
import { cacheControlFor } from '../cachePolicy';

const router = Router();

// Helper para respostas de sucesso. Só elas levam Cache-Control: erros e 429
// nunca ficam guardados no CDN.
const ok = <T>(res: Response, data: T) =>
  res
    .set('Cache-Control', cacheControlFor(res.req))
    .json({ data, timestamp: new Date().toISOString() });

// Helper para extrair e validar o parkId
function parseParkId(req: Request, res: Response): number | null {
  const id = parseInt(req.params.parkId, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'parkId deve ser um número inteiro.' });
    return null;
  }
  return id;
}

// ─── GET /parks ───────────────────────────────────────────────────────────────
router.get('/parks', (_req, res) => {
  ok(res, PARKS);
});

// ─── GET /parks/:parkId/timezone ──────────────────────────────────────────────
router.get('/parks/:parkId/timezone', (req, res) => {
  const id = parseParkId(req, res);
  if (id === null) return;
  ok(res, { timezone: TZ_MAP[id] ?? 'UTC' });
});

// ─── GET /parks/:parkId/hourly ────────────────────────────────────────────────
router.get('/parks/:parkId/hourly', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;
  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const data = await getHourlyAverages(id, tz);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/calendar ──────────────────────────────────────────────
// Histórico real + (se disponível) os próximos dias previstos, mesclados no
// mesmo array — o front-end diferencia visualmente via `is_forecast`.
router.get('/parks/:parkId/calendar', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;
  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const result = await getDailyAverages(id, tz);

    // Previsão é "nice to have": se o microsserviço estiver fora do ar, o
    // calendário histórico continua funcionando normalmente (fallback silencioso).
    let forecastDays: DailyAverage[] = [];
    try {
      forecastDays = await getForecastCalendarDays(id, tz, 7);
    } catch (e) {
      console.warn('[Forecast] indisponível para o calendário:', (e as Error).message);
    }

    const mergedData = [...result.data, ...forecastDays];
    const years = [...new Set(mergedData.map(d => d.year))].sort();

    ok(res, { data: mergedData, years });
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/heatmap?date=YYYY-MM-DD&interval=60 ──────────────────
router.get('/parks/:parkId/heatmap', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const date = req.query.date as string;
  const interval = parseInt(req.query.interval as string, 10) || 60;

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro date deve estar no formato YYYY-MM-DD.' });
    return;
  }
  if (![5, 10, 15, 30, 60].includes(interval)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'interval deve ser 5, 10, 15, 30 ou 60.' });
    return;
  }

  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const data = await getDailyHeatmapData(id, tz, date, interval);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/rides/stats?name=&date=YYYY-MM-DD ────────────────────
// Média/máxima histórica geral e do dia selecionado, para uma atração específica.
router.get('/parks/:parkId/rides/stats', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const rideName = req.query.name as string;
  const date = req.query.date as string;

  if (!rideName) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro name (nome da atração) é obrigatório.' });
    return;
  }
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro date deve estar no formato YYYY-MM-DD.' });
    return;
  }

  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const data = await getRideStats(id, tz, rideName, date);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/rides/historical-profile?name=&interval=15 ───────────
// Média histórica por bloco de tempo (todos os dias agregados) — usada pra
// desenhar a linha de média histórica no mesmo eixo contínuo do gráfico do dia.
router.get('/parks/:parkId/rides/historical-profile', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const rideName = req.query.name as string;
  const interval = parseInt(req.query.interval as string, 10) || 15;

  if (!rideName) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro name (nome da atração) é obrigatório.' });
    return;
  }
  if (![5, 10, 15, 30, 60].includes(interval)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'interval deve ser 5, 10, 15, 30 ou 60.' });
    return;
  }

  try {
    const data = await getRideHistoricalProfile(id, rideName, interval);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/rides/heatmap-history?name=&days=14&interval=30 ──────
// Heatmap de uma atração específica ao longo dos últimos N dias.
router.get('/parks/:parkId/rides/heatmap-history', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const rideName = req.query.name as string;
  const days = parseInt(req.query.days as string, 10) || 14;
  const interval = parseInt(req.query.interval as string, 10) || 30;

  if (!rideName) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro name (nome da atração) é obrigatório.' });
    return;
  }
  if (days < 1 || days > 30) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'days deve estar entre 1 e 30.' });
    return;
  }
  if (![5, 10, 15, 30, 60].includes(interval)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'interval deve ser 5, 10, 15, 30 ou 60.' });
    return;
  }

  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const data = await getRideHeatmapHistory(id, tz, rideName, days, interval);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/historical-profile?interval=15 ───────────────────────
// Contraparte histórica de /evolution — média por bloco de tempo agregando
// todos os dias, pra comparar com a evolução de um dia específico.
router.get('/parks/:parkId/historical-profile', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const interval = parseInt(req.query.interval as string, 10) || 15;
  if (![5, 10, 15, 30, 60].includes(interval)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'interval deve ser 5, 10, 15, 30 ou 60.' });
    return;
  }

  try {
    const data = await getParkHistoricalProfile(id, interval);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/shows?date=YYYY-MM-DD ────────────────────────────────
// Grade de horários de shows do dia (BCW, Disney e parques do ThemeParks.wiki).
router.get('/parks/:parkId/shows', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const date = req.query.date as string;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro date deve estar no formato YYYY-MM-DD.' });
    return;
  }

  try {
    const data = await getShowsSchedule(id, date);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/meet-and-greet?date=YYYY-MM-DD ───────────────────────
// Encontros com personagens do dia (BCW e wiki com sessões; Disney US com tempo de espera).
router.get('/parks/:parkId/meet-and-greet', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const date = req.query.date as string;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro date deve estar no formato YYYY-MM-DD.' });
    return;
  }

  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const data = await getMeetAndGreetSchedule(id, date, tz);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/evolution?date=YYYY-MM-DD ─────────────────────────────
router.get('/parks/:parkId/evolution', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const date = req.query.date as string;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro date deve estar no formato YYYY-MM-DD.' });
    return;
  }

  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const data = await getDailyEvolution(id, tz, date);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/live ──────────────────────────────────────────────────
router.get('/parks/:parkId/live', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;
  try {
    const data = await getLiveFromBigQuery(id);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/forecast?days=14 ──────────────────────────────────────
// Previsão "crua", por atração/dia — usada por telas que precisam do detalhe
// por atração (ex: ForecastChart). Para o calendário mesclado, veja /calendar acima.
router.get('/parks/:parkId/forecast', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const days = parseInt(req.query.days as string, 10) || 14;
  if (days < 1 || days > 60) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'days deve estar entre 1 e 60.' });
    return;
  }

  try {
    const tz = TZ_MAP[id] ?? 'UTC';
    const data = await getForecast(id, tz, days);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /parks/:parkId/backtest ──────────────────────────────────────────────
// Validação do modelo: real vs previsto para os meses já fechados (gerado
// via gerar_backtest.py e carregado manualmente no BigQuery, 1x por mês).
router.get('/parks/:parkId/backtest', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;
  try {
    const data = await getBacktestData(id);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

router.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ─── GET /parks/:parkId/features ──────────────────────────────────────────────
// Capacidades do parque (fonte de dados, modo do meet & greet, seções de shows, horários).
// O front usa isto em vez de listas de park_id fixas no código.
router.get('/parks/:parkId/features', (req, res) => {
  const id = parseParkId(req, res);
  if (id === null) return;
  ok(res, getParkFeatures(id));
});

// ─── GET /parks/:parkId/hours?date=YYYY-MM-DD ─────────────────────────────────
// Horários oficiais do parque no dia (Operating, Early Entry, Special Ticketed Event, etc.).
router.get('/parks/:parkId/hours', async (req, res, next) => {
  const id = parseParkId(req, res);
  if (id === null) return;

  const date = req.query.date as string;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: 'INVALID_PARAM', message: 'Parâmetro date deve estar no formato YYYY-MM-DD.' });
    return;
  }

  try {
    const tz = TZ_MAP[id] ?? 'America/New_York';
    const data = await getParkHours(id, date, tz);
    ok(res, data);
  } catch (err) {
    next(err);
  }
});

// ─── GET /home/summary ────────────────────────────────────────────────────────
router.get('/home/summary', async (_req, res, next) => {
  try {
    const summary = await getHomeSummary();
    ok(res, summary);
  } catch (err) {
    next(err);
  }
});

export default router;