// src/services/bigquery.service.ts
import { BigQuery } from '@google-cloud/bigquery';
import NodeCache from 'node-cache';
import {
  HourlyAverage, DailyAverage, HeatmapDataPoint, DailyEvolutionPoint,
  DailyRideAverage, ForecastResponse, BacktestPoint,
  RideStats, RideHeatmapHistoryPoint, RideHistoricalProfilePoint, ShowSession,
  EntertainmentType, ParkHourSlot, ParkDataSource, ParkFeatures,
  MAGIC_KINGDOM_MECHANICAL_IDS, EPCOT_MECHANICAL_IDS,
  HOLLYWOOD_STUDIOS_MECHANICAL_IDS,
  ANIMAL_KINGDOM_MECHANICAL_IDS,
  MeetAndGreetSession,
  HomeSummaryResponse,
  ParkInsightItem,
  TodayEntertainmentSummary,
  RegionParkComparison,
  TopWaitRideItem,
  RegionKey,
} from '../types';

const MECHANICAL_IDS_BY_PARK: Record<number, number[]> = {
  6: MAGIC_KINGDOM_MECHANICAL_IDS,
  5: EPCOT_MECHANICAL_IDS,
  7: HOLLYWOOD_STUDIOS_MECHANICAL_IDS,
  8: ANIMAL_KINGDOM_MECHANICAL_IDS,
};

const cache = new NodeCache();
const CACHE_TTL = {
  HOURLY: 3600,
  DAILY: 3600,
  HEATMAP: 3600,
  EVOLUTION: 120,
  DAILY_BY_RIDE: 3600,
  FORECAST: 6 * 3600,
  BACKTEST: 24 * 3600,
  RIDE_STATS: 3600,
  RIDE_HEATMAP_HISTORY: 3600,
  SHOWS: 1800,
};

const DATASET = 'theme-park-queue-data.theme_park_queues.historical-data';
const BACKTEST_TABLE = 'theme-park-queue-data.theme_park_queues.backtest_previsoes';
const SHOWS_TABLE = 'theme-park-queue-data.theme_park_queues.bcw_shows_schedule';
const MEET_GREET_TABLE = 'theme-park-queue-data.theme_park_queues.bcw_meet_and_greet_schedule';
const WDW_SHOWS_TABLE = 'theme-park-queue-data.theme_park_queues.wdw_shows_schedule';

const DISNEY_PARK_HOURS_TABLE = 'theme-park-queue-data.theme_park_queues.disney_park_hours';
const DISNEY_ENTERTAINMENT_TABLE = 'theme-park-queue-data.theme_park_queues.disney_entertainment_schedule';
const DISNEY_CHARACTER_QUEUE_TABLE = 'theme-park-queue-data.theme_park_queues.disney_character_queue';
const DIM_PARKS_TABLE = 'theme-park-queue-data.theme_park_queues.dim_parks';
const DIM_RIDES_TABLE = 'theme-park-queue-data.theme_park_queues.dim_rides';
const DIM_ENTERTAINMENT_TABLE = 'theme-park-queue-data.theme_park_queues.dim_disney_entertainment';

// ThemeParks.wiki (coletor themeparks_wiki): horários de parque e agenda de shows.
// As views já entregam o snapshot vigente (full_day = último do dia; upcoming_only = união).
const WIKI_PARK_HOURS_VIEW = 'theme-park-queue-data.theme_park_queues.v_wiki_park_hours';
const WIKI_ENTERTAINMENT_VIEW = 'theme-park-queue-data.theme_park_queues.v_wiki_entertainment_schedule';
const DIM_WIKI_ENTITIES_TABLE = 'theme-park-queue-data.theme_park_queues.dim_wiki_entities';

const WDW_PARK_IDS = new Set([5, 6, 7, 8]);
const DISNEY_QUEUE_TIMES_PARK_IDS = new Set([5, 6, 7, 8, 16, 17]);
// Parques cujos horários/shows vêm do ThemeParks.wiki (park_id = id canônico do Queue-Times).
const WIKI_PARK_IDS = new Set([4, 9, 15, 21, 24, 28, 32, 61, 64, 65, 66, 334]);

const FALLBACK_MOUSETOOLS_PARK_IDS: Record<number, number> = {
  5: 80007838, // Epcot
  6: 80007944, // Magic Kingdom Park
  7: 80007998, // Disney's Hollywood Studios
  8: 80007823, // Disney's Animal Kingdom Theme Park
  16: 330339,  // Disneyland Park
  17: 336894,  // Disney California Adventure Park
};

const AGG_PROFILE_TABLE = 'theme-park-queue-data.theme_park_queues.agg_perfil_bloco';
const AGG_DAILY_TABLE = 'theme-park-queue-data.theme_park_queues.agg_media_diaria';
const AGG_CONTROL_TABLE = 'theme-park-queue-data.theme_park_queues.agg_controle';

const PROFILE_HOURS = { from: 8, to: 22 };
const FORECAST_SERVICE_URL = process.env.FORECAST_SERVICE_URL;

function createBigQueryClient(): BigQuery {
  const credsBase64 = process.env.BQ_CREDENTIALS_BASE64;

  if (credsBase64) {
    const creds = JSON.parse(Buffer.from(credsBase64, 'base64').toString('utf-8'));
    return new BigQuery({
      credentials: creds,
      projectId: creds.project_id,
    });
  }

  return new BigQuery();
}

export const bq = createBigQueryClient();

const MAX_VALID_WAIT_TIME = 300;
const OPERATING_DAY_START_HOUR = 4;
const LIVE_LOOKBACK_DAYS = 7;

function getTodayDateInTimezone(timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().split('T')[0];
  }
}

function operatingDayWhereClause(timezone: string, date: string): string {
  return `(
    timestamp_utc >= TIMESTAMP_SUB(TIMESTAMP('${date}'), INTERVAL 1 DAY)
    AND timestamp_utc < TIMESTAMP_ADD(TIMESTAMP('${date}'), INTERVAL 2 DAY)
    AND (
      (DATE(timestamp_utc, '${timezone}') = '${date}'
        AND EXTRACT(HOUR FROM DATETIME(timestamp_utc, '${timezone}')) >= ${OPERATING_DAY_START_HOUR})
      OR
      (DATE(timestamp_utc, '${timezone}') = DATE_ADD(DATE('${date}'), INTERVAL 1 DAY)
        AND EXTRACT(HOUR FROM DATETIME(timestamp_utc, '${timezone}')) < ${OPERATING_DAY_START_HOUR})
    )
  )`;
}

function operatingDayOrderBy(minuteColumn: string): string {
  return `MOD(hora * 60 + ${minuteColumn} - ${OPERATING_DAY_START_HOUR} * 60 + 1440, 1440)`;
}

const RIDE_NAME_EXPR = `
  CASE
    WHEN ride_name IN ('Big Tower', 'BIG TOWER', 'big tower') THEN 'Big Drop'
    ELSE ride_name
  END
`;

async function resolveParkIds(parkId: number): Promise<number[]> {
  const cacheKey = `park_ids:${parkId}`;
  const cached = cache.get<number[]>(cacheKey);
  if (cached) return cached;

  const ids = new Set<number>([parkId]);
  if (FALLBACK_MOUSETOOLS_PARK_IDS[parkId] != null) {
    ids.add(FALLBACK_MOUSETOOLS_PARK_IDS[parkId]);
  }

  const query = `
    SELECT DISTINCT queue_times_park_id, mousetools_park_id, canonical_park_id
    FROM \`${DIM_PARKS_TABLE}\`
    WHERE queue_times_park_id = @parkId
       OR mousetools_park_id = @parkId
       OR canonical_park_id = @parkId
  `;

  try {
    const [rows] = await bq.query({ query, params: { parkId } });
    for (const r of rows as any[]) {
      if (r.queue_times_park_id != null) ids.add(Number(r.queue_times_park_id));
      if (r.mousetools_park_id != null) ids.add(Number(r.mousetools_park_id));
      if (r.canonical_park_id != null) ids.add(Number(r.canonical_park_id));
    }
  } catch {
    // Mantém fallback estático caso dim_parks esteja indisponível
  }

  const result = [...ids];
  cache.set(cacheKey, result, CACHE_TTL.BACKTEST);
  return result;
}

async function getTrackedRideIdsFromDim(parkId: number): Promise<number[] | null> {
  const cacheKey = `dim_rides_core:${parkId}`;
  const cached = cache.get<number[]>(cacheKey);
  if (cached) return cached;

  const query = `
    SELECT DISTINCT ride_id
    FROM \`${DIM_RIDES_TABLE}\`
    WHERE canonical_park_id = @parkId
      AND is_tracked_in_core = TRUE
      AND ride_id IS NOT NULL
  `;

  try {
    const [rows] = await bq.query({ query, params: { parkId } });
    const ids = (rows as any[])
      .map(r => Number(r.ride_id))
      .filter(n => !Number.isNaN(n));
    if (!ids.length) return null;
    cache.set(cacheKey, ids, CACHE_TTL.HOURLY);
    return ids;
  } catch {
    return null;
  }
}

function isDisneyPark(parkId: number): boolean {
  return DISNEY_QUEUE_TIMES_PARK_IDS.has(parkId) || parkId > 10000;
}

/** Fonte de horários/shows/meet & greet de cada parque (único lugar que decide isso). */
function getParkSource(parkId: number): ParkDataSource {
  if (parkId === 319) return 'bcw';
  if (WIKI_PARK_IDS.has(parkId)) return 'wiki';
  if (isDisneyPark(parkId)) return 'disney';
  return 'none';
}

export function getParkFeatures(parkId: number): ParkFeatures {
  const source = getParkSource(parkId);
  switch (source) {
    case 'bcw':
      return { source, meet_and_greet: 'sessions', show_sections: false, has_hours: false };
    case 'wiki':
      return { source, meet_and_greet: 'sessions', show_sections: true, has_hours: true };
    case 'disney':
      return { source, meet_and_greet: 'queue', show_sections: true, has_hours: true };
    default:
      return { source, meet_and_greet: 'none', show_sections: false, has_hours: false };
  }
}

/** Id numérico estável a partir do UUID do wiki (o front espera atracao_id/personagem_id number). */
const WIKI_NUMERIC_ID_SQL = `MOD(ABS(FARM_FINGERPRINT(entity_id)), 2147483647)`;

function buildEligibleRideSqlFilter(parkId: number, trackedRideIds?: number[] | null): string {
  if (Array.isArray(trackedRideIds) && trackedRideIds.length > 0) {
    return 'AND ride_id IN UNNEST(@trackedRideIds)';
  }

  const legacyIds = MECHANICAL_IDS_BY_PARK[parkId] ?? [];
  return legacyIds.length > 0 ? `AND ride_id IN (${legacyIds.join(',')})` : '';
}

function buildRideFilterParams(trackedRideIds?: number[] | null): Record<string, unknown> {
  return Array.isArray(trackedRideIds) && trackedRideIds.length > 0
    ? { trackedRideIds }
    : {};
}

// ─── MÉDIAS HORÁRIAS ──────────────────────────────────────────────────────────

export async function getHourlyAverages(
  parkId: number,
  timezone: string
): Promise<HourlyAverage[]> {
  const cacheKey = `hourly:${parkId}:${timezone}`;
  const cached = cache.get<HourlyAverage[]>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);
  const query = `
    SELECT
      ${RIDE_NAME_EXPR} as name,
      EXTRACT(HOUR FROM DATETIME(timestamp_utc, @timezone)) as hora_cheia,
      AVG(COALESCE(wait_time, 0)) as wait_time
    FROM \`${DATASET}\`
    WHERE park_id IN UNNEST(@parkIds)
      AND COALESCE(wait_time, 0) > 0
      AND EXTRACT(HOUR FROM DATETIME(timestamp_utc, @timezone)) BETWEEN 8 AND 22
    GROUP BY name, hora_cheia
    ORDER BY name, hora_cheia
  `;

  const [rows] = await bq.query({ query, params: { parkIds, timezone } });
  const result = rows as HourlyAverage[];
  cache.set(cacheKey, result, CACHE_TTL.HOURLY);
  return result;
}

// ─── MÉDIAS DIÁRIAS (CALENDÁRIO) ──────────────────────────────────────────────

export async function getDailyAverages(
  parkId: number,
  timezone: string
): Promise<{ data: DailyAverage[]; years: number[] }> {
  const cacheKey = `daily:${parkId}:${timezone}`;
  const cached = cache.get<{ data: DailyAverage[]; years: number[] }>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);

  const query = `
    WITH somas AS (
      SELECT data_local, n_positivos, soma_positivos
      FROM \`${AGG_DAILY_TABLE}\`
      WHERE park_id IN UNNEST(@parkIds)
      UNION ALL
      SELECT DATE(timestamp_utc, @timezone), COUNT(*), SUM(COALESCE(wait_time, 0))
      FROM \`${DATASET}\`
      WHERE park_id IN UNNEST(@parkIds)
        AND timestamp_utc >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
        AND timestamp_utc >= COALESCE(
          (SELECT MAX(processado_ate) FROM \`${AGG_CONTROL_TABLE}\`),
          TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
        )
        AND COALESCE(wait_time, 0) > 0
        AND COALESCE(wait_time, 0) <= @maxValid
      GROUP BY 1
    ),
    filas AS (
      SELECT
        data_local,
        EXTRACT(YEAR FROM data_local) as ano_registro,
        ROUND(SUM(soma_positivos) / SUM(n_positivos), 0) as wait_time
      FROM somas
      GROUP BY data_local
      HAVING SUM(n_positivos) > 0
    ),
    sessoes AS (
      SELECT data_local, COUNT(DISTINCT sessao) AS show_sessions
      FROM (
        SELECT
          data_local,
          CONCAT(CAST(atracao_id AS STRING), '|', periodo_de, '|', periodo_ate) AS sessao
        FROM \`${SHOWS_TABLE}\`
        WHERE park_id IN UNNEST(@parkIds)
          AND nome != 'Portal da Escuridão'
        UNION ALL
        SELECT
          e.schedule_date AS data_local,
          CONCAT(e.entity_id, '|', CAST(e.start_utc AS STRING)) AS sessao
        FROM \`${WIKI_ENTERTAINMENT_VIEW}\` e
        LEFT JOIN \`${DIM_WIKI_ENTITIES_TABLE}\` d
          ON d.wiki_entity_id = e.entity_id
        WHERE e.park_id IN UNNEST(@parkIds)
          AND COALESCE(d.is_visible_in_shows, TRUE) = TRUE
          AND COALESCE(d.entertainment_type, e.category)
              IN ('spot_show', 'parade', 'nighttime_spectacular')
      )
      GROUP BY data_local
    )
    SELECT f.*, s.show_sessions
    FROM filas f
    LEFT JOIN sessoes s USING (data_local)
    ORDER BY f.data_local
  `;

  const [rows] = await bq.query({
    query,
    params: { parkIds, timezone, maxValid: MAX_VALID_WAIT_TIME },
  });

  if (!rows.length) {
    return { data: [], years: [] };
  }

  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  const enriched: DailyAverage[] = rows.map((row: any) => {
    const dateStr: string = typeof row.data_local === 'object'
      ? row.data_local.value
      : String(row.data_local);

    const date = new Date(`${dateStr}T00:00:00Z`);

    const startOfYear = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const weekOfYear = Math.ceil(((date.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getUTCDay() + 1) / 7);

    return {
      data_local: dateStr,
      ano_registro: Number(row.ano_registro),
      wait_time: Number(row.wait_time),
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      day_of_week: DAY_NAMES[date.getUTCDay()],
      week_of_year: weekOfYear,
      show_sessions: row.show_sessions != null ? Number(row.show_sessions) : undefined,
    };
  });

  const years = [...new Set(enriched.map(r => r.year))].sort();
  const result = { data: enriched, years };
  cache.set(cacheKey, result, CACHE_TTL.DAILY);
  return result;
}

// ─── HEATMAP DIÁRIO ───────────────────────────────────────────────────────────

export async function getDailyHeatmapData(
  parkId: number,
  timezone: string,
  date: string,
  intervalMinutes: number
): Promise<HeatmapDataPoint[]> {
  const cacheKey = `heatmap:${parkId}:${timezone}:${date}:${intervalMinutes}`;
  const cached = cache.get<HeatmapDataPoint[]>(cacheKey);
  if (cached) return cached;

  const bloco = intervalMinutes;
  const parkIds = await resolveParkIds(parkId);
  const trackedRideIds = await getTrackedRideIdsFromDim(parkId);
  const rideFilter = buildEligibleRideSqlFilter(parkId, trackedRideIds);

  const query = `
    WITH dados_indexados AS (
      SELECT
        ${RIDE_NAME_EXPR} as name,
        COALESCE(wait_time, 0) as wait_time,
        EXTRACT(HOUR   FROM DATETIME(timestamp_utc, @timezone)) as hora,
        EXTRACT(MINUTE FROM DATETIME(timestamp_utc, @timezone)) as minuto
      FROM \`${DATASET}\`
      WHERE park_id IN UNNEST(@parkIds)
        ${rideFilter}
        AND COALESCE(wait_time, 0) > 0
        AND COALESCE(wait_time, 0) <= @maxValid
        AND ${operatingDayWhereClause(timezone, date)}
    )
    SELECT
      name,
      hora,
      DIV(minuto, @bloco) * @bloco as minuto_bloco,
      ROUND(AVG(wait_time), 0) as wait_time_medio
    FROM dados_indexados
    GROUP BY name, hora, minuto_bloco
    ORDER BY name, ${operatingDayOrderBy('minuto_bloco')}
  `;

  const [rows] = await bq.query({
    query,
    params: {
      parkIds,
      timezone,
      bloco,
      maxValid: MAX_VALID_WAIT_TIME,
      ...buildRideFilterParams(trackedRideIds),
    },
  });

  const result = (rows as HeatmapDataPoint[]).map(r => ({
    ...r,
    label_tempo:
      String(r.hora).padStart(2, '0') + ':' + String(r.minuto_bloco).padStart(2, '0'),
  }));

  const isToday = date === getTodayDateInTimezone(timezone);
  cache.set(cacheKey, result, isToday ? CACHE_TTL.EVOLUTION : CACHE_TTL.HEATMAP);
  return result;
}

// ─── ESTATÍSTICAS DE UMA ATRAÇÃO (modal de detalhe) ──────────────────────────

export async function getRideStats(
  parkId: number,
  timezone: string,
  rideName: string,
  date: string
): Promise<RideStats> {
  const cacheKey = `ride_stats:${parkId}:${rideName}:${date}`;
  const cached = cache.get<RideStats>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);

  const query = `
    WITH historico AS (
      SELECT
        ROUND(SAFE_DIVIDE(SUM(soma_positivos), SUM(n_positivos)), 0) as historical_avg,
        MAX(max_valido) as historical_max
      FROM \`${AGG_PROFILE_TABLE}\`
      WHERE park_id IN UNNEST(@parkIds) AND ride_name = @rideName
    ),
    dia AS (
      SELECT
        ROUND(AVG(IF(COALESCE(wait_time, 0) > 0, COALESCE(wait_time, 0), NULL)), 0) as daily_avg,
        MAX(COALESCE(wait_time, 0)) as daily_max
      FROM \`${DATASET}\`
      WHERE park_id IN UNNEST(@parkIds)
        AND (${RIDE_NAME_EXPR}) = @rideName
        AND timestamp_utc >= TIMESTAMP_SUB(TIMESTAMP(@date), INTERVAL 1 DAY)
        AND timestamp_utc < TIMESTAMP_ADD(TIMESTAMP(@date), INTERVAL 2 DAY)
        AND DATE(timestamp_utc, @timezone) = @date
        AND COALESCE(wait_time, 0) <= @maxValid
    )
    SELECT * FROM historico CROSS JOIN dia
  `;

  const [rows] = await bq.query({
    query,
    params: { parkIds, timezone, date, rideName, maxValid: MAX_VALID_WAIT_TIME },
  });

  const row = rows[0] ?? {};
  const result: RideStats = {
    historicalAvg: row.historical_avg != null ? Number(row.historical_avg) : null,
    historicalMax: row.historical_max != null ? Number(row.historical_max) : null,
    dailyAvg: row.daily_avg != null ? Number(row.daily_avg) : null,
    dailyMax: row.daily_max != null ? Number(row.daily_max) : null,
  };

  const isToday = date === getTodayDateInTimezone(timezone);
  cache.set(cacheKey, result, isToday ? CACHE_TTL.EVOLUTION : CACHE_TTL.RIDE_STATS);
  return result;
}

// ─── HEATMAP DE UMA ATRAÇÃO AO LONGO DE VÁRIOS DIAS ──────────────────────────

export async function getRideHeatmapHistory(
  parkId: number,
  timezone: string,
  rideName: string,
  days: number,
  intervalMinutes: number
): Promise<RideHeatmapHistoryPoint[]> {
  const cacheKey = `ride_heatmap_history:${parkId}:${rideName}:${days}:${intervalMinutes}`;
  const cached = cache.get<RideHeatmapHistoryPoint[]>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);

  const query = `
    WITH dados_indexados AS (
      SELECT
        DATE(timestamp_utc, @timezone) as data_local,
        COALESCE(wait_time, 0) as wait_time,
        EXTRACT(HOUR   FROM DATETIME(timestamp_utc, @timezone)) as hora,
        EXTRACT(MINUTE FROM DATETIME(timestamp_utc, @timezone)) as minuto
      FROM \`${DATASET}\`
      WHERE park_id IN UNNEST(@parkIds)
        AND (${RIDE_NAME_EXPR}) = @rideName
        AND timestamp_utc >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL @days + 1 DAY)
        AND DATE(timestamp_utc, @timezone) >= DATE_SUB(CURRENT_DATE(@timezone), INTERVAL @days DAY)
        AND EXTRACT(HOUR FROM DATETIME(timestamp_utc, @timezone)) BETWEEN 8 AND 22
    )
    SELECT
      data_local,
      hora,
      DIV(minuto, @bloco) * @bloco as minuto_bloco,
      ROUND(AVG(wait_time), 0) as wait_time_medio
    FROM dados_indexados
    GROUP BY data_local, hora, minuto_bloco
    ORDER BY data_local, hora, minuto_bloco
  `;

  const [rows] = await bq.query({
    query,
    params: { parkIds, timezone, rideName, days, bloco: intervalMinutes },
  });

  const result: RideHeatmapHistoryPoint[] = (rows as any[]).map(r => ({
    data_local: typeof r.data_local === 'object' ? r.data_local.value : String(r.data_local),
    hora: Number(r.hora),
    minuto_bloco: Number(r.minuto_bloco),
    wait_time_medio: Number(r.wait_time_medio),
    label_tempo: String(r.hora).padStart(2, '0') + ':' + String(r.minuto_bloco).padStart(2, '0'),
  }));

  cache.set(cacheKey, result, CACHE_TTL.RIDE_HEATMAP_HISTORY);
  return result;
}

// ─── PERFIL HISTÓRICO CONTÍNUO DE UMA ATRAÇÃO ────────────────────────────────

export async function getRideHistoricalProfile(
  parkId: number,
  rideName: string,
  intervalMinutes: number
): Promise<RideHistoricalProfilePoint[]> {
  const cacheKey = `ride_historical_profile:${parkId}:${rideName}:${intervalMinutes}`;
  const cached = cache.get<RideHistoricalProfilePoint[]>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);
  const result = await queryHistoricalProfile(
    'n_positivos', 'soma_positivos',
    'park_id IN UNNEST(@parkIds) AND ride_name = @rideName',
    { parkIds, rideName, bloco: intervalMinutes },
  );
  cache.set(cacheKey, result, CACHE_TTL.RIDE_STATS);
  return result;
}

async function queryHistoricalProfile(
  countColumn: 'n_validos' | 'n_positivos',
  sumColumn: 'soma_validos' | 'soma_positivos',
  where: string,
  params: Record<string, unknown> & { bloco: number },
): Promise<RideHistoricalProfilePoint[]> {
  const query = `
    SELECT
      hora,
      DIV(minuto_bloco, @bloco) * @bloco as bloco,
      ROUND(SUM(${sumColumn}) / SUM(${countColumn}), 0) as wait_time_medio
    FROM \`${AGG_PROFILE_TABLE}\`
    WHERE ${where}
      AND hora BETWEEN ${PROFILE_HOURS.from} AND ${PROFILE_HOURS.to}
    GROUP BY hora, bloco
    HAVING SUM(${countColumn}) > 0
    ORDER BY hora, bloco
  `;

  const [rows] = await bq.query({ query, params });
  return (rows as any[]).map(r => ({
    hora: Number(r.hora),
    minuto_bloco: Number(r.bloco),
    wait_time_medio: Number(r.wait_time_medio),
    label_tempo: String(r.hora).padStart(2, '0') + ':' + String(r.bloco).padStart(2, '0'),
  }));
}

// ─── EVOLUÇÃO DIÁRIA (GRÁFICO DE LINHA) ───────────────────────────────────────

export async function getDailyEvolution(
  parkId: number,
  timezone: string,
  date: string
): Promise<DailyEvolutionPoint[]> {
  const cacheKey = `evolution:${parkId}:${timezone}:${date}`;
  const cached = cache.get<DailyEvolutionPoint[]>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);
  const trackedRideIds = await getTrackedRideIdsFromDim(parkId);
  const rideFilter = buildEligibleRideSqlFilter(parkId, trackedRideIds);

  const query = `
    SELECT
      EXTRACT(HOUR   FROM DATETIME(timestamp_utc, @timezone)) as hora,
      EXTRACT(MINUTE FROM DATETIME(timestamp_utc, @timezone)) as minuto,
      AVG(COALESCE(wait_time, 0)) as wait_time
    FROM \`${DATASET}\`
    WHERE park_id IN UNNEST(@parkIds)
      ${rideFilter}
      AND COALESCE(wait_time, 0) > 0
      AND COALESCE(wait_time, 0) <= @maxValid
      AND ${operatingDayWhereClause(timezone, date)}
    GROUP BY hora, minuto
    ORDER BY ${operatingDayOrderBy('minuto')}
  `;

  const [rows] = await bq.query({
    query,
    params: {
      parkIds,
      timezone,
      maxValid: MAX_VALID_WAIT_TIME,
      ...buildRideFilterParams(trackedRideIds),
    },
  });

  const result: DailyEvolutionPoint[] = (rows as any[]).map(r => ({
    horario: String(r.hora).padStart(2, '0') + ':' + String(r.minuto).padStart(2, '0'),
    wait_time: Number(r.wait_time),
  }));

  const isToday = date === getTodayDateInTimezone(timezone);
  cache.set(cacheKey, result, isToday ? CACHE_TTL.EVOLUTION : CACHE_TTL.HEATMAP);
  return result;
}

// ─── PERFIL HISTÓRICO CONTÍNUO DO PARQUE (todas as atrações) ─────────────────

export async function getParkHistoricalProfile(
  parkId: number,
  intervalMinutes: number
): Promise<RideHistoricalProfilePoint[]> {
  const cacheKey = `park_historical_profile:${parkId}:${intervalMinutes}`;
  const cached = cache.get<RideHistoricalProfilePoint[]>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);
  const result = await queryHistoricalProfile(
    'n_validos', 'soma_validos',
    'park_id IN UNNEST(@parkIds)',
    { parkIds, bloco: intervalMinutes },
  );
  cache.set(cacheKey, result, CACHE_TTL.RIDE_STATS);
  return result;
}

// ─── DADOS AO VIVO (BIGQUERY) ──────────────────────────────────────────────────

export async function getLiveFromBigQuery(parkId: number): Promise<any[]> {
  const cacheKey = `live:bq:${parkId}`;
  const cached = cache.get<any[]>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);
  const trackedRideIds = await getTrackedRideIdsFromDim(parkId);
  const rideFilter = buildEligibleRideSqlFilter(parkId, trackedRideIds);
  const filterParams = buildRideFilterParams(trackedRideIds);

  const query = `
    WITH recentes AS (
      SELECT
        ride_id as id,
        ${RIDE_NAME_EXPR} as name,
        IFNULL(is_open, false) as is_open,
        COALESCE(wait_time, 0) as wait_time,
        timestamp_utc,
        ROW_NUMBER() OVER (
          PARTITION BY ride_id, ${RIDE_NAME_EXPR}
          ORDER BY timestamp_utc DESC
        ) as rn
      FROM \`${DATASET}\`
      WHERE park_id IN UNNEST(@parkIds)
        ${rideFilter}
        AND timestamp_utc >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 2 HOUR)
    )
    SELECT id, name, is_open, wait_time
    FROM recentes
    WHERE rn = 1
    ORDER BY name
  `;

  let [rows] = await bq.query({ query, params: { parkIds, ...filterParams } });

  if (!rows.length) {
    const fallbackQuery = `
      WITH ultimo_registro AS (
        SELECT MAX(timestamp_utc) as max_ts
        FROM \`${DATASET}\`
        WHERE park_id IN UNNEST(@parkIds)
          AND timestamp_utc >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${LIVE_LOOKBACK_DAYS} DAY)
      ),
      ultimas_por_atracao AS (
        SELECT
          ride_id as id,
          ${RIDE_NAME_EXPR} as name,
          IFNULL(is_open, false) as is_open,
          COALESCE(wait_time, 0) as wait_time,
          ROW_NUMBER() OVER (
            PARTITION BY ride_id, ${RIDE_NAME_EXPR}
            ORDER BY timestamp_utc DESC
          ) as rn
        FROM \`${DATASET}\`, ultimo_registro
        WHERE park_id IN UNNEST(@parkIds)
          ${rideFilter}
          AND timestamp_utc >= TIMESTAMP_SUB(ultimo_registro.max_ts, INTERVAL 1 HOUR)
      )
      SELECT id, name, is_open, wait_time
      FROM ultimas_por_atracao
      WHERE rn = 1
      ORDER BY name
    `;
    [rows] = await bq.query({ query: fallbackQuery, params: { parkIds, ...filterParams } });
  }

  const result = rows.map(r => ({
    id: Number(r.id),
    name: String(r.name),
    is_open: Boolean(r.is_open),
    wait_time: Number(r.wait_time ?? 0),
  }));

  cache.set(cacheKey, result, CACHE_TTL.EVOLUTION);
  return result;
}

// ─── HISTÓRICO DIÁRIO POR ATRAÇÃO (input do modelo de forecast) ──────────────

export async function getDailyAveragesByRide(
  parkId: number,
  timezone: string,
  lookbackDays = 120
): Promise<DailyRideAverage[]> {
  const cacheKey = `daily_ride:${parkId}:${timezone}:${lookbackDays}`;
  const cached = cache.get<DailyRideAverage[]>(cacheKey);
  if (cached) return cached;

  const parkIds = await resolveParkIds(parkId);

  const query = `
    SELECT
      ${RIDE_NAME_EXPR} as name,
      DATE(timestamp_utc, @timezone) as data_local,
      AVG(COALESCE(wait_time, 0)) as avg_wait_time,
      COUNT(*) as n_leituras
    FROM \`${DATASET}\`
    WHERE park_id IN UNNEST(@parkIds)
      AND COALESCE(wait_time, 0) > 0
      AND timestamp_utc >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${lookbackDays + 1} DAY)
      AND DATE(timestamp_utc, @timezone) >= DATE_SUB(CURRENT_DATE(@timezone), INTERVAL ${lookbackDays} DAY)
    GROUP BY name, data_local
    HAVING n_leituras >= 20
    ORDER BY data_local
  `;

  const [rows] = await bq.query({ query, params: { parkIds, timezone } });
  const result: DailyRideAverage[] = rows.map((r: any) => ({
    name: String(r.name),
    data_local: typeof r.data_local === 'object' ? r.data_local.value : String(r.data_local),
    avg_wait_time: Number(r.avg_wait_time),
  }));

  cache.set(cacheKey, result, CACHE_TTL.DAILY_BY_RIDE);
  return result;
}

// ─── PREVISÃO (chama o microsserviço Python) ──────────────────────────────────

export async function getForecast(
  parkId: number,
  timezone: string,
  days = 14
): Promise<ForecastResponse> {
  const cacheKey = `forecast:${parkId}:${timezone}:${days}`;
  const cached = cache.get<ForecastResponse>(cacheKey);
  if (cached) return cached;

  if (!FORECAST_SERVICE_URL) {
    throw new Error('Serviço de previsão não configurado (FORECAST_SERVICE_URL).');
  }

  const historico = await getDailyAveragesByRide(parkId, timezone);
  if (!historico.length) {
    throw new Error('Sem histórico suficiente para gerar previsão.');
  }

  const resp = await fetch(`${FORECAST_SERVICE_URL}/predict`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ historico, dias: days }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Forecast service error (${resp.status}): ${errText}`);
  }

  const result = (await resp.json()) as ForecastResponse;
  cache.set(cacheKey, result, CACHE_TTL.FORECAST);
  return result;
}

// ─── PREVISÃO AGREGADA POR DIA (para mesclar no calendário) ──────────────────

export async function getForecastCalendarDays(
  parkId: number,
  timezone: string,
  days = 7
): Promise<DailyAverage[]> {
  const cacheKey = `forecast_calendar:${parkId}:${timezone}:${days}`;
  const cached = cache.get<DailyAverage[]>(cacheKey);
  if (cached) return cached;

  const forecast = await getForecast(parkId, timezone, days);

  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  const porDia = new Map<string, number[]>();
  for (const p of forecast.previsoes) {
    const arr = porDia.get(p.data_local) ?? [];
    arr.push(p.pred_wait_time);
    porDia.set(p.data_local, arr);
  }

  const result: DailyAverage[] = [...porDia.entries()].map(([dateStr, vals]) => {
    const date = new Date(`${dateStr}T00:00:00Z`);
    const media = vals.reduce((a, b) => a + b, 0) / vals.length;
    const startOfYear = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const weekOfYear = Math.ceil(
      ((date.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getUTCDay() + 1) / 7
    );

    return {
      data_local: dateStr,
      ano_registro: date.getUTCFullYear(),
      wait_time: Math.round(media),
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      day_of_week: DAY_NAMES[date.getUTCDay()],
      week_of_year: weekOfYear,
      is_forecast: true,
    };
  });

  cache.set(cacheKey, result, CACHE_TTL.FORECAST);
  return result;
}

// ─── HORÁRIOS OFICIAIS DO PARQUE (disney_park_hours) ────────────────────────

function mapParkHourRows(rows: any[], fallbackTimezone: string): ParkHourSlot[] {
  return rows.map(r => ({
    schedule_type: String(r.schedule_type ?? 'Operating'),
    schedule_date: typeof r.schedule_date === 'object' ? r.schedule_date.value : String(r.schedule_date),
    timezone: String(r.timezone ?? fallbackTimezone),
    resort_id: r.resort_id != null ? String(r.resort_id) : null,
    start_local: String(r.start_local ?? ''),
    end_local: String(r.end_local ?? ''),
    start_utc: typeof r.start_utc === 'object' ? r.start_utc.value : String(r.start_utc),
    end_utc: typeof r.end_utc === 'object' ? r.end_utc.value : String(r.end_utc),
  }));
}

export async function getParkHours(
  parkId: number,
  date: string,
  fallbackTimezone = 'America/New_York'
): Promise<ParkHourSlot[]> {
  const cacheKey = `park_hours:${parkId}:${date}`;
  const cached = cache.get<ParkHourSlot[]>(cacheKey);
  if (cached) return cached;

  if (getParkSource(parkId) === 'wiki') {
    const wikiQuery = `
      SELECT
        CASE h.schedule_type
          WHEN 'OPERATING' THEN 'Operating'
          WHEN 'EXTRA_HOURS' THEN 'Early Entry'
          WHEN 'TICKETED_EVENT' THEN 'Special Ticketed Event'
          WHEN 'PRIVATE_EVENT' THEN 'Private Event'
          ELSE h.schedule_type
        END AS schedule_type,
        h.schedule_date,
        COALESCE(h.timezone, @fallbackTimezone) AS timezone,
        CAST(NULL AS STRING) AS resort_id,
        FORMAT_TIME('%H:%M:%S', TIME(h.start_utc, COALESCE(h.timezone, @fallbackTimezone))) AS start_local,
        FORMAT_TIME('%H:%M:%S', TIME(h.end_utc, COALESCE(h.timezone, @fallbackTimezone))) AS end_local,
        h.start_utc,
        h.end_utc
      FROM \`${WIKI_PARK_HOURS_VIEW}\` h
      WHERE h.park_id = @parkId
        AND h.schedule_date = @date
        AND h.start_utc IS NOT NULL
        AND h.end_utc IS NOT NULL
      ORDER BY h.start_utc, h.schedule_type
    `;
    const [wikiRows] = await bq.query({
      query: wikiQuery,
      params: { parkId, date, fallbackTimezone },
    });
    const wikiResult = mapParkHourRows(wikiRows as any[], fallbackTimezone);
    const wikiIsToday = date === getTodayDateInTimezone(fallbackTimezone);
    cache.set(cacheKey, wikiResult, wikiIsToday ? CACHE_TTL.SHOWS : CACHE_TTL.BACKTEST);
    return wikiResult;
  }

  const parkIds = await resolveParkIds(parkId);

  const query = `
    WITH ultima_coleta AS (
      SELECT MAX(collected_at) AS max_collected_at
      FROM \`${DISNEY_PARK_HOURS_TABLE}\`
      WHERE park_id IN UNNEST(@parkIds)
        AND schedule_date = @date
    )
    SELECT
      h.schedule_type,
      h.schedule_date,
      COALESCE(h.timezone, @fallbackTimezone) AS timezone,
      h.resort_id,
      FORMAT_TIME('%H:%M:%S', TIME(h.start_utc, COALESCE(h.timezone, @fallbackTimezone))) AS start_local,
      FORMAT_TIME('%H:%M:%S', TIME(h.end_utc, COALESCE(h.timezone, @fallbackTimezone))) AS end_local,
      h.start_utc,
      h.end_utc
    FROM \`${DISNEY_PARK_HOURS_TABLE}\` h
    INNER JOIN ultima_coleta u
      ON h.collected_at = u.max_collected_at
    WHERE h.park_id IN UNNEST(@parkIds)
      AND h.schedule_date = @date
      AND h.start_utc IS NOT NULL
      AND h.end_utc IS NOT NULL
    ORDER BY h.start_utc, h.schedule_type
  `;

  const [rows] = await bq.query({
    query,
    params: { parkIds, date, fallbackTimezone },
  });

  const result = mapParkHourRows(rows as any[], fallbackTimezone);

  const isToday = date === getTodayDateInTimezone(fallbackTimezone);
  cache.set(cacheKey, result, isToday ? CACHE_TTL.SHOWS : CACHE_TTL.BACKTEST);
  return result;
}

// ─── HORÁRIOS DE SHOWS (BCW e Disney) ───────────────────────────────────────

function normalizeEntertainmentType(rawType: unknown): EntertainmentType {
  const val = String(rawType ?? '').trim();
  if (
    val === 'nighttime_spectacular' ||
    val === 'parade' ||
    val === 'spot_show' ||
    val === 'keeper_talk' ||
    val === 'activity'
  ) {
    return val;
  }
  return 'spot_show';
}

export async function getShowsSchedule(
  parkId: number,
  date: string
): Promise<ShowSession[]> {
  const cacheKey = `shows:${parkId}:${date}`;
  const cached = cache.get<ShowSession[]>(cacheKey);
  if (cached) return cached;

  let rows: any[] = [];
  const source = getParkSource(parkId);

  if (source === 'wiki') {
    // A dimensão manual (dim_wiki_entities) tem a palavra final; sem ela vale a category do coletor.
    const query = `
      WITH ent AS (
        SELECT
          e.entity_id,
          e.entity_name,
          e.start_utc,
          e.end_utc,
          e.timezone,
          COALESCE(d.entertainment_type, e.category) AS entertainment_type,
          COALESCE(d.is_visible_in_shows, TRUE) AS visible
        FROM \`${WIKI_ENTERTAINMENT_VIEW}\` e
        LEFT JOIN \`${DIM_WIKI_ENTITIES_TABLE}\` d
          ON d.wiki_entity_id = e.entity_id
        WHERE e.park_id = @parkId
          AND e.schedule_date = @date
          AND e.entity_name IS NOT NULL
      )
      SELECT DISTINCT
        ${WIKI_NUMERIC_ID_SQL} AS atracao_id,
        entity_name AS nome,
        FORMAT_TIME('%H:%M:%S', TIME(start_utc, timezone)) AS periodo_de,
        FORMAT_TIME('%H:%M:%S', TIME(end_utc, timezone)) AS periodo_ate,
        entertainment_type
      FROM ent
      WHERE visible
        AND entertainment_type IN ('spot_show', 'parade', 'nighttime_spectacular', 'keeper_talk', 'activity')
      ORDER BY periodo_de, nome
    `;
    [rows] = await bq.query({ query, params: { parkId, date } });
  } else if (source === 'bcw') {
    const query = `
      SELECT DISTINCT atracao_id, nome, periodo_de, periodo_ate, 'spot_show' AS entertainment_type
      FROM \`${SHOWS_TABLE}\`
      WHERE park_id = @parkId AND data_local = @date
      ORDER BY periodo_de
    `;
    [rows] = await bq.query({ query, params: { parkId, date } });
  } else if (source === 'disney') {
    const parkIds = await resolveParkIds(parkId);
    const query = `
      WITH ultima_coleta AS (
        SELECT MAX(collected_at) AS max_collected_at
        FROM \`${DISNEY_ENTERTAINMENT_TABLE}\`
        WHERE park_id IN UNNEST(@parkIds)
          AND schedule_date = @date
      ),
      park_map AS (
        SELECT DISTINCT
          COALESCE(canonical_park_id, queue_times_park_id, mousetools_park_id) AS canonical_id,
          id_ref
        FROM \`${DIM_PARKS_TABLE}\`,
        UNNEST([queue_times_park_id, mousetools_park_id, canonical_park_id]) AS id_ref
        WHERE id_ref IS NOT NULL
      )
      SELECT DISTINCT
        COALESCE(
          e.entity_id,
          MOD(ABS(FARM_FINGERPRINT(CONCAT(CAST(e.park_id AS STRING), ':', e.entity_name))), 2147483647)
        ) AS atracao_id,
        e.entity_name AS nome,
        FORMAT_TIME('%H:%M:%S', TIME(e.start_utc, COALESCE(e.timezone, 'America/New_York'))) AS periodo_de,
        FORMAT_TIME('%H:%M:%S', TIME(e.end_utc, COALESCE(e.timezone, 'America/New_York'))) AS periodo_ate,
        COALESCE(
          d.entertainment_type,
          CASE
            WHEN REGEXP_CONTAINS(LOWER(e.entity_name), r'(parade|cavalcade|procession|march)') THEN 'parade'
            WHEN REGEXP_CONTAINS(LOWER(e.entity_name), r'(fireworks|fantasmic|world of color|luminous|happily ever after|projection|nighttime)')
              OR EXTRACT(HOUR FROM TIME(e.start_utc, COALESCE(e.timezone, 'America/New_York'))) >= 20 THEN 'nighttime_spectacular'
            ELSE 'spot_show'
          END
        ) AS entertainment_type
      FROM \`${DISNEY_ENTERTAINMENT_TABLE}\` e
      INNER JOIN ultima_coleta u
        ON e.collected_at = u.max_collected_at
      LEFT JOIN park_map pm
        ON pm.id_ref = e.park_id
      LEFT JOIN \`${DIM_ENTERTAINMENT_TABLE}\` d
        ON d.canonical_park_id = COALESCE(pm.canonical_id, e.park_id)
        AND d.entity_name = e.entity_name
      WHERE e.park_id IN UNNEST(@parkIds)
        AND e.schedule_date = @date
        AND e.entity_name IS NOT NULL
        AND e.start_utc IS NOT NULL
        AND e.end_utc IS NOT NULL
        AND COALESCE(d.entertainment_type, '') != 'exclude'
        AND COALESCE(d.is_visible_in_shows, TRUE) = TRUE
        AND LOWER(COALESCE(e.category, '')) != 'character'
        AND e.entity_name NOT LIKE 'Meet %'
        AND e.entity_name NOT LIKE 'Greet %'
        AND e.entity_name NOT LIKE '%Santa Claus%'
      ORDER BY periodo_de, nome
    `;
    [rows] = await bq.query({ query, params: { parkIds, date } });

    if (!rows.length && WDW_PARK_IDS.has(parkId)) {
      const legacyQuery = `
        SELECT DISTINCT
          MOD(ABS(FARM_FINGERPRINT(CONCAT(CAST(park_id AS STRING), ':', nome))), 2147483647) as atracao_id,
          nome,
          periodo_de,
          periodo_ate,
          'spot_show' AS entertainment_type
        FROM \`${WDW_SHOWS_TABLE}\`
        WHERE park_id = @parkId AND data_local = @date
        ORDER BY periodo_de
      `;
      [rows] = await bq.query({ query: legacyQuery, params: { parkId, date } });
    }
  }

  const result: ShowSession[] = rows.map((r: any) => ({
    atracao_id: Number(r.atracao_id),
    nome: String(r.nome),
    periodo_de: String(r.periodo_de?.value ?? r.periodo_de ?? ''),
    periodo_ate: String(r.periodo_ate?.value ?? r.periodo_ate ?? ''),
    entertainment_type: normalizeEntertainmentType(r.entertainment_type),
  }));

  cache.set(cacheKey, result, CACHE_TTL.SHOWS);
  return result;
}

// ─── MEET & GREET (BCW com horários; Disney com fila em disney_character_queue)

export async function getMeetAndGreetSchedule(
  parkId: number,
  date: string,
  timezone = 'America/New_York'
): Promise<MeetAndGreetSession[]> {
  const cacheKey = `meet_and_greet:${parkId}:${timezone}:${date}`;
  const cached = cache.get<MeetAndGreetSession[]>(cacheKey);
  if (cached) return cached;

  const source = getParkSource(parkId);

  if (source === 'wiki') {
    const query = `
      SELECT DISTINCT
        ${WIKI_NUMERIC_ID_SQL} AS personagem_id,
        e.entity_name AS nome,
        FORMAT_TIME('%H:%M:%S', TIME(e.start_utc, e.timezone)) AS periodo_de,
        FORMAT_TIME('%H:%M:%S', TIME(e.end_utc, e.timezone)) AS periodo_ate
      FROM \`${WIKI_ENTERTAINMENT_VIEW}\` e
      LEFT JOIN \`${DIM_WIKI_ENTITIES_TABLE}\` d
        ON d.wiki_entity_id = e.entity_id
      WHERE e.park_id = @parkId
        AND e.schedule_date = @date
        AND e.entity_name IS NOT NULL
        AND COALESCE(d.is_visible_in_shows, TRUE) = TRUE
        AND COALESCE(d.entertainment_type, e.category) = 'character'
      ORDER BY periodo_de, nome
    `;
    const [rows] = await bq.query({ query, params: { parkId, date } });
    const result: MeetAndGreetSession[] = rows.map((r: any) => ({
      personagem_id: Number(r.personagem_id),
      nome: String(r.nome),
      area: 'Outros', // o wiki não informa a área do encontro
      periodo_de: String(r.periodo_de?.value ?? r.periodo_de ?? ''),
      periodo_ate: String(r.periodo_ate?.value ?? r.periodo_ate ?? ''),
    }));
    cache.set(cacheKey, result, CACHE_TTL.SHOWS);
    return result;
  }

  if (source === 'bcw') {
    const query = `
      SELECT DISTINCT personagem_id, nome, area, periodo_de, periodo_ate
      FROM \`${MEET_GREET_TABLE}\`
      WHERE park_id = @parkId AND data_local = @date
      ORDER BY periodo_de
    `;

    const [rows] = await bq.query({ query, params: { parkId, date } });
    const result: MeetAndGreetSession[] = rows.map((r: any) => ({
      personagem_id: Number(r.personagem_id),
      nome: String(r.nome),
      area: r.area ? String(r.area) : 'Outros',
      periodo_de: String(r.periodo_de.value ?? r.periodo_de),
      periodo_ate: String(r.periodo_ate.value ?? r.periodo_ate),
    }));

    cache.set(cacheKey, result, CACHE_TTL.SHOWS);
    return result;
  }

  if (source === 'disney') {
    const parkIds = await resolveParkIds(parkId);
    const isToday = date === getTodayDateInTimezone(timezone);

    const query = isToday
      ? `
        WITH ultima_coleta AS (
          SELECT MAX(collected_at) AS max_collected_at
          FROM \`${DISNEY_CHARACTER_QUEUE_TABLE}\`
          WHERE park_id IN UNNEST(@parkIds)
            AND DATE(COALESCE(last_updated_utc, collected_at), @timezone) = @date
        )
        SELECT
          c.entity_id AS personagem_id,
          c.entity_name AS nome,
          COALESCE(c.land_name, 'Outros') AS area,
          COALESCE(c.standby_minutes, 0) AS wait_time,
          (UPPER(COALESCE(c.status, '')) IN ('OPERATING', 'OPEN', 'ACTIVE')) AS is_open
        FROM \`${DISNEY_CHARACTER_QUEUE_TABLE}\` c
        INNER JOIN ultima_coleta u
          ON c.collected_at = u.max_collected_at
        WHERE c.park_id IN UNNEST(@parkIds)
          AND DATE(COALESCE(c.last_updated_utc, c.collected_at), @timezone) = @date
          AND c.entity_name IS NOT NULL
        ORDER BY nome
      `
      : `
        SELECT
          entity_id AS personagem_id,
          entity_name AS nome,
          COALESCE(ANY_VALUE(land_name), 'Outros') AS area,
          ROUND(AVG(IF(COALESCE(standby_minutes, 0) > 0 AND COALESCE(standby_minutes, 0) <= @maxValid, COALESCE(standby_minutes, 0), NULL)), 0) AS wait_time,
          COUNTIF(COALESCE(standby_minutes, 0) > 0 AND COALESCE(standby_minutes, 0) <= @maxValid) > 0 AS is_open
        FROM \`${DISNEY_CHARACTER_QUEUE_TABLE}\`
        WHERE park_id IN UNNEST(@parkIds)
          AND DATE(COALESCE(last_updated_utc, collected_at), @timezone) = @date
          AND entity_name IS NOT NULL
          AND (standby_minutes IS NULL OR standby_minutes <= @maxValid)
        GROUP BY personagem_id, nome
        ORDER BY nome
      `;

    const [rows] = await bq.query({
      query,
      params: {
        parkIds,
        date,
        timezone,
        maxValid: MAX_VALID_WAIT_TIME,
      },
    });

    const result: MeetAndGreetSession[] = rows.map((r: any) => ({
      personagem_id: Number(r.personagem_id),
      nome: String(r.nome),
      area: r.area ? String(r.area) : 'Outros',
      wait_time: r.wait_time != null ? Number(r.wait_time) : 0,
      is_open: Boolean(r.is_open),
    }));

    cache.set(cacheKey, result, isToday ? CACHE_TTL.EVOLUTION : CACHE_TTL.SHOWS);
    return result;
  }

  return [];
}

// ─── VALIDAÇÃO / BACKTEST (tabela estática, atualizada mensalmente) ──────────

export async function getBacktestData(parkId: number): Promise<BacktestPoint[]> {
  const cacheKey = `backtest:${parkId}`;
  const cached = cache.get<BacktestPoint[]>(cacheKey);
  if (cached) return cached;

  const query = `
    SELECT data_local, name, wait_time_real, wait_time_previsto, mes_referencia, abs_erro
    FROM \`${BACKTEST_TABLE}\`
    ORDER BY data_local
  `;
  const [rows] = await bq.query({ query });
  const result: BacktestPoint[] = rows.map((r: any) => ({
    data_local: typeof r.data_local === 'object' ? r.data_local.value : String(r.data_local),
    name: String(r.name),
    wait_time_real: Number(r.wait_time_real),
    wait_time_previsto: Number(r.wait_time_previsto),
    mes_referencia: String(r.mes_referencia),
    abs_erro: Number(r.abs_erro),
  }));

  cache.set(cacheKey, result, CACHE_TTL.BACKTEST);
  return result;
}

export async function getHomeSummary(): Promise<HomeSummaryResponse> {
  const cacheKey = 'home_summary';
  const cached = cache.get<HomeSummaryResponse>(cacheKey);
  if (cached) return cached;

  const parkNameMap = new Map<number, string>([
    [8, 'Animal Kingdom'],
    [319, 'Beto Carrero World'],
    [24, 'Busch Gardens Tampa'],
    [17, 'California Adventure'],
    [16, 'Disneyland'],
    [4, 'Disneyland Paris'],
    [5, 'Epcot'],
    [334, 'Epic Universe'],
    [15, 'Hersheypark'],
    [7, 'Hollywood Studios'],
    [64, 'Islands Of Adventure'],
    [61, "Knott's Berry Farm"],
    [6, 'Magic Kingdom'],
    [9, 'Parc Asterix'],
    [21, 'Seaworld Orlando'],
    [32, 'Six Flags Magic Mountain'],
    [2, 'Thorpe Park'],
    [66, 'Universal Studios Hollywood'],
    [65, 'Universal Studios Orlando'],
    [28, 'Disney Adventure World'],
  ]);

  const PARK_REGION_MAP = new Map<number, RegionKey>([
    [6, 'florida'], [5, 'florida'], [7, 'florida'], [8, 'florida'],
    [65, 'florida'], [64, 'florida'], [334, 'florida'], [21, 'florida'], [24, 'florida'],
    [16, 'california'], [17, 'california'], [66, 'california'], [32, 'california'], [61, 'california'],
    [15, 'eua-leste'],
    [4, 'franca'], [28, 'franca'], [9, 'franca'],
    [2, 'reino-unido'],
    [319, 'america-latina'],
  ]);

  const PARK_TZ_MAP: Record<number, string> = {
    2: 'Europe/London',
    4: 'Europe/Paris',
    5: 'America/New_York',
    6: 'America/New_York',
    7: 'America/New_York',
    8: 'America/New_York',
    9: 'Europe/Paris',
    15: 'America/New_York',
    16: 'America/Los_Angeles',
    17: 'America/Los_Angeles',
    21: 'America/New_York',
    24: 'America/New_York',
    28: 'Europe/Paris',
    32: 'America/Los_Angeles',
    61: 'America/Los_Angeles',
    64: 'America/New_York',
    65: 'America/New_York',
    66: 'America/Los_Angeles',
    319: 'America/Sao_Paulo',
    334: 'America/New_York',
  };

  // Mapeia IDs alternativos (MouseTools -> Canônico) em memória também
  const toCanonicalId = (rawId: number): number => {
    for (const [canonical, mtId] of Object.entries(FALLBACK_MOUSETOOLS_PARK_IDS)) {
      if (Number(mtId) === rawId) return Number(canonical);
    }
    return rawId;
  };

  // 1. Dados ao vivo (últimos 35 min) — parques abertos + Top 10 maiores filas
  let liveRows: any[] = [];
  let topRides: TopWaitRideItem[] = [];

  try {
    const [liveRes] = await bq.query({
      query: `
        WITH latest_readings AS (
          SELECT
            park_id,
            ${RIDE_NAME_EXPR} AS ride_name,
            COALESCE(wait_time, 0) AS wait_time,
            IFNULL(is_open, FALSE) AS is_open,
            ROW_NUMBER() OVER (
              PARTITION BY park_id, ride_id, ${RIDE_NAME_EXPR}
              ORDER BY timestamp_utc DESC
            ) AS rn
          FROM \`${DATASET}\`
          WHERE timestamp_utc >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 35 MINUTE)
            AND COALESCE(wait_time, 0) <= @maxValid
            AND (
              park_id != 319
              OR EXTRACT(HOUR FROM DATETIME(CURRENT_TIMESTAMP(), 'America/Sao_Paulo')) BETWEEN 10 AND 18
            )
        ),
        active_rides AS (
          SELECT park_id, ride_name, wait_time
          FROM latest_readings
          WHERE rn = 1 AND is_open = TRUE AND wait_time > 0
        )
        SELECT
          park_id,
          ROUND(AVG(wait_time)) AS avg_wait,
          COUNT(*) AS open_attractions
        FROM active_rides
        GROUP BY park_id
        HAVING COUNT(*) >= 3
        ORDER BY avg_wait DESC
      `,
      params: { maxValid: MAX_VALID_WAIT_TIME },
    });
    liveRows = liveRes as any[];

    const [topRes] = await bq.query({
      query: `
        WITH latest_readings AS (
          SELECT
            park_id,
            ${RIDE_NAME_EXPR} AS ride_name,
            COALESCE(wait_time, 0) AS wait_time,
            IFNULL(is_open, FALSE) AS is_open,
            ROW_NUMBER() OVER (
              PARTITION BY park_id, ride_id, ${RIDE_NAME_EXPR}
              ORDER BY timestamp_utc DESC
            ) AS rn
          FROM \`${DATASET}\`
          WHERE timestamp_utc >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 35 MINUTE)
            AND COALESCE(wait_time, 0) <= @maxValid
            AND (
              park_id != 319
              OR EXTRACT(HOUR FROM DATETIME(CURRENT_TIMESTAMP(), 'America/Sao_Paulo')) BETWEEN 10 AND 18
            )
        )
        SELECT park_id, ride_name, wait_time
        FROM latest_readings
        WHERE rn = 1 AND is_open = TRUE AND wait_time > 0
        ORDER BY wait_time DESC
        LIMIT 10
      `,
      params: { maxValid: MAX_VALID_WAIT_TIME },
    });

    topRides = (topRes as any[]).map((r) => {
      const pid = toCanonicalId(Number(r.park_id));
      return {
        parkId: pid,
        parkName: parkNameMap.get(pid) ?? `Parque #${pid}`,
        rideName: String(r.ride_name),
        waitTime: Number(r.wait_time),
      };
    });
  } catch (err) {
    console.error('[homeSummary] erro ao buscar filas ao vivo:', err);
  }

  // 2. Histórico mensal e por dia da semana (insights aleatórios por parque)
  const insights: ParkInsightItem[] = [];
  try {
    const [historyRows] = await bq.query({
      query: `
        WITH base AS (
          SELECT
            CASE park_id
              WHEN 80007838 THEN 5
              WHEN 80007944 THEN 6
              WHEN 80007998 THEN 7
              WHEN 80007823 THEN 8
              WHEN 330339 THEN 16
              WHEN 336894 THEN 17
              ELSE park_id
            END AS park_id,
            data_local,
            soma_positivos,
            n_positivos
          FROM \`${AGG_DAILY_TABLE}\`
          WHERE n_positivos > 0
        ),
        by_month AS (
          SELECT
            park_id,
            'month' AS kind,
            EXTRACT(MONTH FROM data_local) AS bucket,
            SAFE_DIVIDE(SUM(soma_positivos), SUM(n_positivos)) AS avg_wait,
            COUNT(DISTINCT data_local) AS days_count
          FROM base
          GROUP BY park_id, bucket
          HAVING days_count >= 5
        ),
        by_weekday AS (
          SELECT
            park_id,
            'weekday' AS kind,
            EXTRACT(DAYOFWEEK FROM data_local) AS bucket,
            SAFE_DIVIDE(SUM(soma_positivos), SUM(n_positivos)) AS avg_wait,
            COUNT(DISTINCT data_local) AS days_count
          FROM base
          GROUP BY park_id, bucket
          HAVING days_count >= 4
        )
        SELECT * FROM by_month
        UNION ALL
        SELECT * FROM by_weekday
      `,
    });

    const monthNames = [
      'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
      'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro',
    ];
    const weekdayNames = [
      'Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira',
      'Quinta-feira', 'Sexta-feira', 'Sábado',
    ];

    const byPark = new Map<
      number,
      { months: { bucket: number; avg: number }[]; weekdays: { bucket: number; avg: number }[] }
    >();

    for (const r of historyRows as any[]) {
      const pid = toCanonicalId(Number(r.park_id));
      if (!parkNameMap.has(pid)) continue;
      const entry = byPark.get(pid) ?? { months: [], weekdays: [] };
      const item = { bucket: Number(r.bucket), avg: Number(r.avg_wait) };
      if (r.kind === 'month') entry.months.push(item);
      else entry.weekdays.push(item);
      byPark.set(pid, entry);
    }

    for (const [pid, stats] of byPark.entries()) {
      const parkName = parkNameMap.get(pid)!;
      const parkId = String(pid);

      if (stats.months.length >= 3) {
        const sortedMonths = [...stats.months].sort((a, b) => a.avg - b.avg);
        const quietest = sortedMonths[0];
        const busiest = sortedMonths[sortedMonths.length - 1];
        const overallAvg = stats.months.reduce((acc, m) => acc + m.avg, 0) / stats.months.length;

        const busiestDiff = Math.round(((busiest.avg - overallAvg) / overallAvg) * 100);
        const quietestDiff = Math.round(((overallAvg - quietest.avg) / overallAvg) * 100);

        if (busiestDiff >= 5) {
          insights.push({
            parkId,
            parkName,
            category: 'busiest_month',
            tag: 'Alta temporada',
            headline: `${monthNames[busiest.bucket - 1]} costuma ser o mês mais cheio no ${parkName}`,
            detail: `Média histórica de ${Math.round(busiest.avg)} min (+${busiestDiff}% acima da média anual)`,
          });
        }
        if (quietestDiff >= 5) {
          insights.push({
            parkId,
            parkName,
            category: 'quietest_month',
            tag: 'Melhor época',
            headline: `${monthNames[quietest.bucket - 1]} costuma ser o mês mais tranquilo no ${parkName}`,
            detail: `Média histórica de ${Math.round(quietest.avg)} min (${quietestDiff}% abaixo da média anual)`,
          });
        }
      }

      if (stats.weekdays.length >= 5) {
        const sortedDays = [...stats.weekdays].sort((a, b) => a.avg - b.avg);
        const quietDay = sortedDays[0];
        const busyDay = sortedDays[sortedDays.length - 1];
        const weekAvg = stats.weekdays.reduce((acc, d) => acc + d.avg, 0) / stats.weekdays.length;

        const busyDayDiff = Math.round(((busyDay.avg - weekAvg) / weekAvg) * 100);
        const quietDayDiff = Math.round(((weekAvg - quietDay.avg) / weekAvg) * 100);

        if (busyDayDiff >= 5) {
          insights.push({
            parkId,
            parkName,
            category: 'busiest_weekday',
            tag: 'Dia mais disputado',
            headline: `${weekdayNames[busyDay.bucket - 1]} costuma ser o dia mais cheio no ${parkName}`,
            detail: `Média histórica de ${Math.round(busyDay.avg)} min (+${busyDayDiff}% vs. média da semana)`,
          });
        }
        if (quietDayDiff >= 5) {
          insights.push({
            parkId,
            parkName,
            category: 'quietest_weekday',
            tag: 'Melhor dia da semana',
            headline: `${weekdayNames[quietDay.bucket - 1]} costuma ser o dia mais vazio no ${parkName}`,
            detail: `Média histórica de ${Math.round(quietDay.avg)} min (${quietDayDiff}% abaixo da média da semana)`,
          });
        }
      }
    }
  } catch (err) {
    console.error('[homeSummary] erro ao calcular insights históricos:', err);
  }

  // 3. Comparativo por Região (média ao vivo vs. baseline histórica da hora local)
  const regionComparison: RegionParkComparison[] = [];
  try {
    const [hourlyBaselineRows] = await bq.query({
      query: `
        SELECT
          CASE park_id
            WHEN 80007838 THEN 5
            WHEN 80007944 THEN 6
            WHEN 80007998 THEN 7
            WHEN 80007823 THEN 8
            WHEN 330339 THEN 16
            WHEN 336894 THEN 17
            ELSE park_id
          END AS park_id,
          hora,
          SAFE_DIVIDE(SUM(soma_validos), SUM(n_validos)) AS avg_wait
        FROM \`${AGG_PROFILE_TABLE}\`
        WHERE n_validos > 0
        GROUP BY park_id, hora
      `,
    });

    const baselineByParkHour = new Map<string, number>();
    for (const r of hourlyBaselineRows as any[]) {
      baselineByParkHour.set(`${Number(r.park_id)}:${Number(r.hora)}`, Number(r.avg_wait));
    }

    const liveByPark = new Map<number, number>();
    for (const r of liveRows) {
      liveByPark.set(toCanonicalId(Number(r.park_id)), Number(r.avg_wait));
    }

    for (const [pid, region] of PARK_REGION_MAP.entries()) {
      const parkName = parkNameMap.get(pid);
      if (!parkName) continue;

      const tz = PARK_TZ_MAP[pid] ?? 'America/New_York';
      const localHour =
        Number(
          new Intl.DateTimeFormat('en-GB', {
            timeZone: tz,
            hour: '2-digit',
            hour12: false,
          }).format(new Date())
        ) % 24;

      const currentAvg = liveByPark.get(pid) ?? null;
      const normalAvg = baselineByParkHour.get(`${pid}:${localHour}`) ?? null;

      let diffPercent: number | null = null;
      if (currentAvg != null && normalAvg != null && normalAvg > 0) {
        diffPercent = Math.round(((currentAvg - normalAvg) / normalAvg) * 100);
      }

      regionComparison.push({
        parkId: pid,
        parkName,
        region,
        avgWait: currentAvg,
        diffPercent,
        isOpen: currentAvg != null,
      });
    }

    regionComparison.sort((a, b) => {
      if (a.isOpen && !b.isOpen) return -1;
      if (!a.isOpen && b.isOpen) return 1;
      if (a.avgWait != null && b.avgWait != null) return b.avgWait - a.avgWait;
      return a.parkName.localeCompare(b.parkName);
    });
  } catch (err) {
    console.error('[homeSummary] erro ao calcular comparativo regional:', err);
  }

  // 4. Resumo de Entretenimento de Hoje (shows + meet & greet)
  let todayEntertainment: TodayEntertainmentSummary[] = [];
  try {
    const todayUsa = getTodayDateInTimezone('America/New_York');
    const todayBr = getTodayDateInTimezone('America/Sao_Paulo');
    const todayEu = getTodayDateInTimezone('Europe/Paris');

    const [entRows] = await bq.query({
      query: `
        WITH all_events AS (
          SELECT
            park_id,
            nome AS title,
            SUBSTR(CAST(periodo_de AS STRING), 1, 5) AS start_hhmm,
            'spot_show' AS kind
          FROM \`${SHOWS_TABLE}\`
          WHERE data_local = @todayBr AND nome != 'Portal da Escuridão'

          UNION ALL

          SELECT
            park_id,
            nome AS title,
            SUBSTR(CAST(periodo_de AS STRING), 1, 5) AS start_hhmm,
            'character' AS kind
          FROM \`${MEET_GREET_TABLE}\`
          WHERE data_local = @todayBr

          UNION ALL

          SELECT
            e.park_id,
            e.entity_name AS title,
            FORMAT_TIME('%H:%M', TIME(e.start_utc, e.timezone)) AS start_hhmm,
            COALESCE(d.entertainment_type, e.category) AS kind
          FROM \`${WIKI_ENTERTAINMENT_VIEW}\` e
          LEFT JOIN \`${DIM_WIKI_ENTITIES_TABLE}\` d ON d.wiki_entity_id = e.entity_id
          WHERE e.schedule_date IN (@todayUsa, @todayEu)
            AND COALESCE(d.is_visible_in_shows, TRUE) = TRUE
            AND e.entity_name IS NOT NULL

          UNION ALL

          SELECT
            CASE e.park_id
              WHEN 80007838 THEN 5
              WHEN 80007944 THEN 6
              WHEN 80007998 THEN 7
              WHEN 80007823 THEN 8
              WHEN 330339 THEN 16
              WHEN 336894 THEN 17
              ELSE e.park_id
            END AS park_id,
            e.entity_name AS title,
            FORMAT_TIME('%H:%M', TIME(e.start_utc, COALESCE(e.timezone, 'America/New_York'))) AS start_hhmm,
            CASE
              WHEN REGEXP_CONTAINS(LOWER(e.entity_name), r'(fireworks|fantasmic|world of color|luminous|happily ever after|projection|nighttime)')
                OR EXTRACT(HOUR FROM TIME(e.start_utc, COALESCE(e.timezone, 'America/New_York'))) >= 20
                THEN 'nighttime_spectacular'
              ELSE 'spot_show'
            END AS kind
          FROM \`${DISNEY_ENTERTAINMENT_TABLE}\` e
          WHERE e.schedule_date = @todayUsa
            AND e.entity_name IS NOT NULL
            AND e.start_utc IS NOT NULL
            AND LOWER(COALESCE(e.category, '')) != 'character'
        )
        SELECT
          park_id,
          COUNTIF(kind IN ('spot_show', 'parade', 'nighttime_spectacular', 'keeper_talk', 'activity')) AS show_sessions,
          COUNTIF(kind = 'character') AS meet_greet_sessions,
          ARRAY_AGG(
            IF(kind = 'nighttime_spectacular', CONCAT(title, ' às ', start_hhmm), NULL)
            IGNORE NULLS
            ORDER BY start_hhmm DESC
            LIMIT 1
          )[SAFE_OFFSET(0)] AS nighttime_highlight
        FROM all_events
        GROUP BY park_id
        HAVING show_sessions > 0 OR meet_greet_sessions > 0
      `,
      params: { todayUsa, todayBr, todayEu },
    });

    todayEntertainment = (entRows as any[])
      .map((r) => {
        const pid = toCanonicalId(Number(r.park_id));
        const parkName = parkNameMap.get(pid);
        if (!parkName) return null;
        return {
          parkId: pid,
          parkName,
          nighttimeHighlight: r.nighttime_highlight ? String(r.nighttime_highlight) : null,
          showSessionsCount: Number(r.show_sessions ?? 0),
          meetGreetCount: Number(r.meet_greet_sessions ?? 0),
        };
      })
      .filter((item): item is TodayEntertainmentSummary => Boolean(item));
  } catch (err) {
    console.error('[homeSummary] erro ao buscar entretenimento de hoje:', err);
  }

  const busiestRow = liveRows[0] ?? null;
  const quietestRow = liveRows.length > 0 ? liveRows[liveRows.length - 1] : null;

  const formatParkHighlight = (row: any) => {
    const id = toCanonicalId(Number(row.park_id));
    return {
      parkId: String(id),
      parkName: parkNameMap.get(id) ?? `Parque #${id}`,
      avgWait: Number(row.avg_wait),
      openAttractions: Number(row.open_attractions),
    };
  };

  const result: HomeSummaryResponse = {
    busiest: busiestRow ? formatParkHighlight(busiestRow) : null,
    quietest: quietestRow ? formatParkHighlight(quietestRow) : null,
    insights,
    regionComparison,
    topRides,
    todayEntertainment,
    updatedAt: new Date().toISOString(),
  };

  cache.set(cacheKey, result, 600);
  return result;
}