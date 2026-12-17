// src/types/index.ts
export type EntertainmentType =
  | 'nighttime_spectacular'
  | 'parade'
  | 'spot_show'
  | 'keeper_talk' // bloco "Keeper Talks" (SeaWorld, Busch Gardens)
  | 'activity';   // bloco "Atividades" (Animation Academy, Storytime, etc.)

export interface ParkInsightItem {
  parkId: string;
  parkName: string;
  category: 'busiest_month' | 'quietest_month' | 'busiest_weekday' | 'quietest_weekday';
  tag: string;       // ex: "MÊS MAIS CHEIO", "MELHOR DIA DA SEMANA"
  headline: string;  // ex: "Setembro costuma ser o mês mais tranquilo no Magic Kingdom"
  detail: string;    // ex: "Média histórica de 21 min (26% abaixo da média anual)"
}

export interface HomeSummaryResponse {
  busiest: {
    parkId: string;
    parkName: string;
    avgWait: number;
    openAttractions: number;
  } | null;
  quietest: {
    parkId: string;
    parkName: string;
    avgWait: number;
    openAttractions: number;
  } | null;
  insights: ParkInsightItem[];
  updatedAt: string;
}

export interface Park {
  park_id: number;
  park_name: string;
}

export interface HourlyAverage {
  name: string;
  hora_cheia: number;
  wait_time: number;
}

export interface EvolutionPoint {
  label_tempo: string;
  minuto_dia: number;
  wait_time_medio: number;
  rides_abertas: number;
}

export interface DailyAverage {
  data_local: string;
  ano_registro: number;
  wait_time: number;
  year: number;
  month: number;
  day: number;
  day_of_week: string;
  week_of_year: number;
  is_forecast?: boolean; // true quando o dia vem do modelo de previsão, não do histórico real
  show_sessions?: number; // total de sessões de show nesse dia -- só existe a partir de 2026-09-24 (início da coleta)
}

export interface HeatmapDataPoint {
  name: string;
  hora: number;
  minuto_bloco: number;
  wait_time_medio: number;
  label_tempo?: string;
}

// ─── Estatísticas e heatmap de uma atração específica (modal de detalhe) ────

export interface RideStats {
  historicalAvg: number | null;
  historicalMax: number | null;
  dailyAvg: number | null;
  dailyMax: number | null;
}

export interface RideHeatmapHistoryPoint {
  data_local: string;
  hora: number;
  minuto_bloco: number;
  wait_time_medio: number;
  label_tempo: string;
}

// Perfil histórico contínuo (média por bloco de tempo, agregada entre todos os
// dias) — usado pra desenhar a linha de média histórica no mesmo eixo do dia.
export interface RideHistoricalProfilePoint {
  hora: number;
  minuto_bloco: number;
  wait_time_medio: number;
  label_tempo: string;
}

// ─── Horários de shows (BCW e WDW) ──────────────────────────────────────────

export interface ShowSession {
  atracao_id: number;
  nome: string;
  periodo_de: string;  // "HH:MM:SS"
  periodo_ate: string; // "HH:MM:SS"
  entertainment_type?: EntertainmentType
}

export interface MeetAndGreetSession {
  personagem_id: number;
  nome: string;
  area?: string;
  periodo_de?: string;  // "HH:MM:SS" (ex: BCW)
  periodo_ate?: string; // "HH:MM:SS" (ex: BCW)
  wait_time?: number;   // minutos de fila (ex: WDW / Queue-Times)
  is_open?: boolean;    // status ao vivo/dia (ex: WDW / Queue-Times)
}

// ─── Horários oficiais do parque (disney_park_hours) ────────────────────────

export interface ParkHourSlot {
  schedule_type: string;   // ex: 'Operating', 'Early Entry', 'Special Ticketed Event'
  schedule_date: string;   // 'YYYY-MM-DD'
  timezone: string;        // ex: 'America/New_York', 'America/Los_Angeles'
  resort_id?: string | null;
  start_local: string;     // 'HH:MM:SS' no timezone do parque
  end_local: string;       // 'HH:MM:SS' no timezone do parque
  start_utc: string;
  end_utc: string;
}

// ─── Capacidades por parque (o front decide a UI a partir disto) ────────────

export type ParkDataSource = 'bcw' | 'disney' | 'wiki' | 'none';

export interface ParkFeatures {
  /** De onde vêm horários, shows e meet & greet do parque. */
  source: ParkDataSource;
  /** 'sessions' = horários de sessão; 'queue' = fila (Disney US); 'none' = sem meet & greet. */
  meet_and_greet: 'sessions' | 'queue' | 'none';
  /** Shows agrupados em seções (noturnos, desfiles, pontuais, ...) em vez de lista única. */
  show_sections: boolean;
  /** Há horários oficiais de funcionamento em /hours. */
  has_hours: boolean;
}

export const EPCOT_MEET_GREET_IDS = [6701, 13627];

export const MAGIC_KINGDOM_MEET_GREET_IDS = [
  128, 147, 6699, 144, 145, 146, 15395, 6700,
];

export const HOLLYWOOD_STUDIOS_MEET_GREET_IDS = [
  6704, 12425, 6703, 15402,
];

export const ANIMAL_KINGDOM_MEET_GREET_IDS = [
  17661, 116,
];

export const MEET_GREET_IDS_BY_PARK: Record<number, number[]> = {
  5: EPCOT_MEET_GREET_IDS,
  6: MAGIC_KINGDOM_MEET_GREET_IDS,
  7: HOLLYWOOD_STUDIOS_MEET_GREET_IDS,
  8: ANIMAL_KINGDOM_MEET_GREET_IDS,
};

export interface LiveRide {
  id: number;
  name: string;
  is_open: boolean;
  wait_time: number;
}

export interface DailyEvolutionPoint {
  horario: string;
  wait_time: number;
}

// ─── Previsão (forecast) ────────────────────────────────────────────────────

// Histórico diário por atração — input do microsserviço de previsão
export interface DailyRideAverage {
  name: string;
  data_local: string; // YYYY-MM-DD
  avg_wait_time: number;
}

// Um ponto previsto, devolvido pelo microsserviço Python
export interface ForecastPoint {
  name: string;
  data_local: string; // YYYY-MM-DD
  pred_wait_time: number;
}

export interface ForecastResponse {
  previsoes: ForecastPoint[];
  horizonte_minimo_dias: number;
  mae_esperado_val: number;
}

// ─── Validação / Backtest ───────────────────────────────────────────────────

export interface BacktestPoint {
  data_local: string; // YYYY-MM-DD
  name: string;
  wait_time_real: number;
  wait_time_previsto: number;
  mes_referencia: string; // YYYY-MM
  abs_erro: number;
}

export interface ApiResponse<T> {
  data: T;
  cached?: boolean;
  timestamp: string;
}

export interface ApiError {
  error: string;
  message: string;
  statusCode: number;
}

// Parques coletados — espelha o PARK_CONFIG da Lambda (queue-collector/script.py).
// Lista fixa em vez de SELECT DISTINCT na tabela, que lia ~1 GB a cada chamada.
// Ao adicionar um parque na coleta, adicione aqui e no TZ_MAP também.
export const PARKS: Park[] = [
  { park_id: 8, park_name: 'Animal Kingdom' },
  { park_id: 319, park_name: 'Beto Carrero World' },
  { park_id: 24, park_name: 'Busch Gardens Tampa' },
  { park_id: 17, park_name: 'California Adventure' },
  { park_id: 16, park_name: 'Disneyland' },
  { park_id: 4, park_name: 'Disneyland Paris' },
  { park_id: 5, park_name: 'Epcot' },
  { park_id: 334, park_name: 'Epic Universe' },
  { park_id: 15, park_name: 'Hersheypark' },
  { park_id: 7, park_name: 'Hollywood Studios' },
  { park_id: 64, park_name: 'Islands Of Adventure' },
  { park_id: 61, park_name: "Knott's Berry Farm" },
  { park_id: 6, park_name: 'Magic Kingdom' },
  { park_id: 9, park_name: 'Parc Asterix' },
  { park_id: 21, park_name: 'Seaworld Orlando' },
  { park_id: 32, park_name: 'Six Flags Magic Mountain' },
  { park_id: 2, park_name: 'Thorpe Park' },
  { park_id: 66, park_name: 'Universal Studios Hollywood' },
  { park_id: 65, park_name: 'Universal Studios Orlando' },
  { park_id: 28, park_name: 'Disney Adventure World' },
];

// Mapa de fusos horários por park_id
export const TZ_MAP: Record<number, string> = {
  319: 'America/Sao_Paulo',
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
  334: 'America/New_York',
};

// IDs das atrações mecânicas do BCW (park_id 319)
export const BCW_MECHANICAL_IDS = [
  11329, 11366, 11332, 11340, 11330, 11328, 11373, 11326,
  13872, 11368, 11367, 11444, 11358, 12325, 12326, 11327,
  11335, 11336, 11338, 11344, 11459, 11334, 15407, 11331,
];

// Atrações elegíveis do Magic Kingdom (park_id 6)
export const MAGIC_KINGDOM_MECHANICAL_IDS = [
  137, 141, 133, 132, 135,
  136, 161, 129, 126, 142,
  127, 1181, 130, 13630, 1179,
  140, 1189, 248, 131,
  138, 143, 1190, 11527, 17950,
];

// Atrações elegíveis do EPCOT (park_id 5)
export const EPCOT_MECHANICAL_IDS = [
  155, 159, 10093, 158, 160, 156, 16467, 153, 152, 829, 2679, 466, 8956,
];

// Atrações elegíveis do Hollywood Studios (park_id 7)
export const HOLLYWOOD_STUDIOS_MECHANICAL_IDS = [
  120, 7333, 6361, 117, 6368, 6369, 16343, 123, 5477, 5476,
];

// Atrações elegíveis do Animal Kingdom (park_id 8)
export const ANIMAL_KINGDOM_MECHANICAL_IDS = [
  651, 113, 655, 110, 112, 14943, 4439, 4438,
];

export const MECHANICAL_IDS_BY_PARK: Record<number, number[]> = {
  319: BCW_MECHANICAL_IDS,
  6: MAGIC_KINGDOM_MECHANICAL_IDS,
  5: EPCOT_MECHANICAL_IDS,
  7: HOLLYWOOD_STUDIOS_MECHANICAL_IDS,
  8: ANIMAL_KINGDOM_MECHANICAL_IDS,
};

export type RegionKey =
  | 'florida'
  | 'california'
  | 'eua-leste'
  | 'franca'
  | 'reino-unido'
  | 'america-latina';

export interface RegionParkComparison {
  parkId: number;
  parkName: string;
  region: RegionKey;
  avgWait: number | null;       // null se fechado agora
  diffPercent: number | null;   // vs. média histórica na hora atual (ex: -41, +12)
  isOpen: boolean;
}

export interface TopWaitRideItem {
  parkId: number;
  parkName: string;
  rideName: string;
  waitTime: number;
}

export interface TodayEntertainmentSummary {
  parkId: number;
  parkName: string;
  nighttimeHighlight: string | null; // ex: "Disney Tales of Magic às 22:00"
  showSessionsCount: number;
  meetGreetCount: number;
}

export interface HomeSummaryResponse {
  busiest: {
    parkId: string;
    parkName: string;
    avgWait: number;
    openAttractions: number;
  } | null;
  quietest: {
    parkId: string;
    parkName: string;
    avgWait: number;
    openAttractions: number;
  } | null;
  insights: ParkInsightItem[];
  regionComparison: RegionParkComparison[];
  topRides: TopWaitRideItem[];
  todayEntertainment: TodayEntertainmentSummary[];
  updatedAt: string;
}
