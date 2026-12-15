// Adapted from pera-wallet@09cf7f73:apps/resource-server/src/weather.ts
// Changed: injectable fetch, a schema-checked upstream response, PeraError instead of a bare Error.
import { PeraError, errorMessage } from "@pera/core";
import { z } from "zod";

/** Live weather from Open-Meteo (no API key), so the paid response is visibly useful. */
export interface Weather {
  temperatureC: number;
  windKmh: number;
  weatherCode: number;
  description: string;
  /** Open-Meteo's observation time (local time in Istanbul, ISO 8601 without offset). */
  observedAt: string;
}

export const OPEN_METEO_ISTANBUL_URL =
  "https://api.open-meteo.com/v1/forecast?latitude=41.0082&longitude=28.9784&current=temperature_2m,wind_speed_10m,weather_code&timezone=Europe%2FIstanbul";
export const WEATHER_TIMEOUT_MS = 8_000;

const OpenMeteoSchema = z.object({
  current: z.object({
    temperature_2m: z.number(),
    wind_speed_10m: z.number(),
    weather_code: z.number().int(),
    time: z.string(),
  }),
});

/** WMO weather interpretation code → a few words. */
export function describeWeatherCode(code: number): string {
  if (code === 0) return "clear sky";
  if (code <= 3) return "partly cloudy";
  if (code <= 48) return "fog";
  if (code <= 57) return "drizzle";
  if (code <= 67) return "rain";
  if (code <= 77) return "snow";
  if (code <= 82) return "rain showers";
  if (code <= 86) return "snow showers";
  return "thunderstorm";
}

/** Current Istanbul weather. Throws PeraError("weather_upstream") when Open-Meteo fails or answers oddly. */
export async function fetchIstanbulWeather(fetchFn: typeof fetch = fetch): Promise<Weather> {
  let body: unknown;
  try {
    const res = await fetchFn(OPEN_METEO_ISTANBUL_URL, { signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS) });
    if (!res.ok) throw new PeraError("weather_upstream", `Open-Meteo answered HTTP ${res.status}.`, { details: { status: res.status } });
    body = await res.json();
  } catch (e) {
    if (e instanceof PeraError) throw e;
    throw new PeraError("weather_upstream", `Open-Meteo could not be reached: ${errorMessage(e)}`, { cause: e });
  }
  const parsed = OpenMeteoSchema.safeParse(body);
  if (!parsed.success) throw new PeraError("weather_upstream", "Open-Meteo answered without the current weather.");
  const c = parsed.data.current;
  return {
    temperatureC: c.temperature_2m,
    windKmh: c.wind_speed_10m,
    weatherCode: c.weather_code,
    description: describeWeatherCode(c.weather_code),
    observedAt: c.time,
  };
}
