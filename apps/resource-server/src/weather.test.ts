import { isPeraError } from "@pera/core";
import { describe, expect, it } from "vitest";
import { OPEN_METEO_ISTANBUL_URL, describeWeatherCode, fetchIstanbulWeather } from "./weather";

const OPEN_METEO_BODY = {
  latitude: 41.0,
  longitude: 28.98,
  current: { time: "2026-12-14T21:45", interval: 900, temperature_2m: 9.4, wind_speed_10m: 14.2, weather_code: 61 },
};

/** A fetch that records its calls and answers with `answer`. */
function fakeFetch(answer: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Array<{ url: string; signal: AbortSignal | null | undefined }> } {
  const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), signal: init?.signal });
    return answer();
  }) as typeof fetch;
  return { fetch: fn, calls };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (isPeraError(e)) return e.code;
    throw e;
  }
  throw new Error("expected a PeraError");
}

describe("describeWeatherCode", () => {
  it.each([
    [0, "clear sky"],
    [1, "partly cloudy"],
    [3, "partly cloudy"],
    [45, "fog"],
    [48, "fog"],
    [51, "drizzle"],
    [57, "drizzle"],
    [61, "rain"],
    [67, "rain"],
    [71, "snow"],
    [77, "snow"],
    [80, "rain showers"],
    [82, "rain showers"],
    [85, "snow showers"],
    [86, "snow showers"],
    [95, "thunderstorm"],
    [99, "thunderstorm"],
  ])("WMO code %i is %s", (code, text) => {
    expect(describeWeatherCode(code)).toBe(text);
  });
});

describe("fetchIstanbulWeather", () => {
  it("reads the current Istanbul weather from Open-Meteo, with a timeout", async () => {
    const f = fakeFetch(() => Response.json(OPEN_METEO_BODY));
    expect(await fetchIstanbulWeather(f.fetch)).toEqual({ temperatureC: 9.4, windKmh: 14.2, weatherCode: 61, description: "rain", observedAt: "2026-12-14T21:45" });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe(OPEN_METEO_ISTANBUL_URL);
    expect(new URL(OPEN_METEO_ISTANBUL_URL).searchParams.get("current")).toBe("temperature_2m,wind_speed_10m,weather_code");
    expect(f.calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("fails with weather_upstream on an HTTP error, keeping the status", async () => {
    try {
      await fetchIstanbulWeather(fakeFetch(() => new Response("busy", { status: 503 })).fetch);
      throw new Error("expected a failure");
    } catch (e) {
      expect(isPeraError(e) && { code: e.code, details: e.details }).toEqual({ code: "weather_upstream", details: { status: 503 } });
    }
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["the network fails", () => Promise.reject(new TypeError("fetch failed"))],
    ["the body is not JSON", () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["the current block is missing", () => Response.json({ latitude: 41 })],
    ["a field has the wrong type", () => Response.json({ current: { ...OPEN_METEO_BODY.current, temperature_2m: "9.4" } })],
    ["the weather code is fractional", () => Response.json({ current: { ...OPEN_METEO_BODY.current, weather_code: 61.5 } })],
  ])("fails with weather_upstream when %s", async (_name, answer) => {
    expect(await codeOf(fetchIstanbulWeather(fakeFetch(answer).fetch))).toBe("weather_upstream");
  });
});
