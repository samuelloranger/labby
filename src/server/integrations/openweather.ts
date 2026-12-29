import { z } from 'zod';
import type { WeatherForecastDay, WeatherLocationData } from '../types';
import { num, readJson, soft, TIMEOUT_MS, text } from './http';

export type WeatherConfig = {
  apiKey?: string;
  city?: string;
  lat?: number;
  lon?: number;
  units?: 'metric' | 'imperial';
};

const temps = { temp: num, temp_min: num, temp_max: num };

const CurrentSchema = z.object({
  name: text,
  sys: z.object({ country: text, sunrise: num, sunset: num }).nullish(),
  main: z.object({ ...temps, temp: z.number(), feels_like: num, humidity: num }),
  wind: z.object({ speed: num, deg: num }).nullish(),
  weather: z.array(z.object({ description: text, icon: text })).nullish(),
});

const ForecastSchema = z.object({
  list: z.array(
    z.object({
      dt: z.number(),
      main: z.object(temps).nullish(),
      weather: z.array(z.object({ icon: text })).nullish(),
    }),
  ),
});

type OwmCurrent = z.output<typeof CurrentSchema>;
type OwmForecast = z.output<typeof ForecastSchema>;

function locationParams(config: WeatherConfig): URLSearchParams {
  const params = new URLSearchParams({ units: config.units ?? 'metric' });
  if (config.city) params.set('q', config.city);
  else if (config.lat != null && config.lon != null) {
    params.set('lat', String(config.lat));
    params.set('lon', String(config.lon));
  }
  return params;
}

const DAY_FMT = new Intl.DateTimeFormat('en', { weekday: 'short' });

export function aggregateForecastDays(list: OwmForecast['list'], limit = 4): WeatherForecastDay[] {
  const byDay = new Map<string, { temps: number[]; icons: Array<{ icon: string; dt: number }> }>();

  for (const item of list) {
    const date = new Date(item.dt * 1000);
    const key = date.toISOString().slice(0, 10);
    const temps = [
      Number(item.main?.temp),
      Number(item.main?.temp_min),
      Number(item.main?.temp_max),
    ].filter((n) => Number.isFinite(n));
    const icon = item.weather?.[0]?.icon ?? '01d';
    const bucket = byDay.get(key) ?? { temps: [], icons: [] };
    bucket.temps.push(...temps);
    bucket.icons.push({ icon, dt: item.dt });
    byDay.set(key, bucket);
  }

  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, limit)
    .map(([date, bucket]) => {
      const noonish =
        bucket.icons.reduce(
          (best, cur) =>
            Math.abs((cur.dt % 86400) - 43200) < Math.abs((best.dt % 86400) - 43200) ? cur : best,
          bucket.icons[0],
        ) ?? bucket.icons[0];
      return {
        date,
        label: DAY_FMT.format(new Date(`${date}T12:00:00`)),
        tempMin: Math.round(Math.min(...bucket.temps)),
        tempMax: Math.round(Math.max(...bucket.temps)),
        icon: noonish?.icon ?? '01d',
      };
    });
}

export function parseCurrentWeather(
  json: OwmCurrent,
  forecast: WeatherForecastDay[],
  units: 'metric' | 'imperial',
): WeatherLocationData {
  const { main } = json;
  const weather = json.weather?.[0];
  return {
    city: json.name ?? 'Unknown',
    country: json.sys?.country ?? undefined,
    temp: Math.round(Number(main.temp ?? 0)),
    feelsLike: Math.round(Number(main.feels_like ?? main.temp ?? 0)),
    tempMin: Math.round(Number(main.temp_min ?? main.temp ?? 0)),
    tempMax: Math.round(Number(main.temp_max ?? main.temp ?? 0)),
    humidity: Math.round(Number(main.humidity ?? 0)),
    windSpeed: Math.round(Number(json.wind?.speed ?? 0) * 10) / 10,
    windDeg: Math.round(Number(json.wind?.deg ?? 0)),
    description: weather?.description ?? '',
    icon: weather?.icon ?? '01d',
    sunrise: Number(json.sys?.sunrise ?? 0),
    sunset: Number(json.sys?.sunset ?? 0),
    units,
    forecast,
  };
}

export async function getOpenWeather(
  config: WeatherConfig,
): Promise<WeatherLocationData | { error: string }> {
  const key = config.apiKey?.trim() || null;
  if (!key) return { error: 'OPENWEATHER_API_KEY not configured' };
  if (!config.city && (config.lat == null || config.lon == null)) {
    return { error: 'Weather location not configured' };
  }

  const units = config.units ?? 'metric';

  return soft('OpenWeather', async () => {
    const params = locationParams(config);
    params.set('appid', key);

    const [currentRes, forecastRes] = await Promise.all([
      fetch(`https://api.openweathermap.org/data/2.5/weather?${params}`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }),
      fetch(`https://api.openweathermap.org/data/2.5/forecast?${params}&cnt=32`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }),
    ]);

    if (!currentRes.ok) {
      const body = await currentRes.text().catch(() => '');
      if (currentRes.status === 401) {
        return {
          error:
            'OpenWeather rejected the API key (401). New keys can take up to 2 hours to activate; confirm the key at home.openweathermap.org/api_keys and recreate the container after updating .env.',
        };
      }
      return {
        error: `OpenWeather error: ${currentRes.status}${body ? ` — ${body.slice(0, 80)}` : ''}`,
      };
    }
    if (!forecastRes.ok) {
      return { error: `OpenWeather forecast error: ${forecastRes.status}` };
    }

    const current = await readJson(currentRes, 'OpenWeather', CurrentSchema);
    const forecastJson = await readJson(forecastRes, 'OpenWeather', ForecastSchema);
    const forecast = aggregateForecastDays(forecastJson.list);

    return parseCurrentWeather(current, forecast, units);
  });
}
