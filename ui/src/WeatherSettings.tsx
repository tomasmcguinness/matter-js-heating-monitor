import { useEffect, useState } from "react";

interface WeatherConfig {
  enabled: boolean;
  latitude: number | null;
  longitude: number | null;
}

interface WeatherStatus {
  last_fetch: number | null;
  last_error: { time: number; http_status: number; response: string } | null;
  newest_sample: number | null;
  backfill: {
    running: boolean;
    days_done: number;
    days_total: number;
    last_date: string | null;
    finished: number | null;
  };
}

interface WeatherNow {
  time: number | null;
  temperature_c?: number | null;
  humidity_pct?: number | null;
  wind_speed_ms?: number | null;
  wind_gust_ms?: number | null;
  wind_direction_deg?: number | null;
  cloud_cover_pct?: number | null;
  solar_radiation_wm2?: number | null;
  precipitation_mm?: number | null;
  pressure_hpa?: number | null;
  sun: {
    elevation_deg: number;
    azimuth_deg: number;
    sunrise: number | null;
    sunset: number | null;
    daylight_s: number;
  } | null;
}

const STATUS_REFRESH_MS = 5000;

function formatTime(ts: number | null): string {
  return ts ? new Date(ts * 1000).toLocaleString() : "Never";
}

function formatClock(ts: number | null): string {
  return ts ? new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—";
}

function show(value: number | null | undefined, unit: string): string {
  return value === null || value === undefined ? "—" : `${value} ${unit}`;
}

async function load<T>(url: string): Promise<T | undefined> {
  try {
    const response = await fetch(url);

    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

function WeatherSettings() {
  const [config, setConfig] = useState<WeatherConfig | undefined>(undefined);
  const [latitude, setLatitude] = useState("");
  const [longitude, setLongitude] = useState("");
  const [status, setStatus] = useState<WeatherStatus | undefined>(undefined);
  const [now, setNow] = useState<WeatherNow | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const refresh = () => {
    load<WeatherStatus>("/api/weather/status").then((s) => s && setStatus(s));
    load<WeatherNow>("/api/weather").then((n) => n && setNow(n));
  };

  const apply = (c: WeatherConfig) => {
    setConfig(c);
    setLatitude(c.latitude === null ? "" : String(c.latitude));
    setLongitude(c.longitude === null ? "" : String(c.longitude));
  };

  useEffect(() => {
    load<WeatherConfig>("/api/weather/config").then((c) => {
      if (c) {
        apply(c);
      } else {
        setError("Could not load the weather settings.");
      }
    });
    refresh();

    const timer = setInterval(refresh, STATUS_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  if (!config) {
    return error ? <><h2>Weather</h2><div className="alert alert-danger">{error}</div></> : null;
  }

  const coordinate = (text: string): number | null => (text.trim() === "" ? null : Number(text));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setNotice(undefined);

    try {
      const response = await fetch("/api/weather/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: config.enabled,
          latitude: coordinate(latitude),
          longitude: coordinate(longitude),
        }),
      });

      if (response.ok) {
        apply(await response.json());
        setNotice("Saved.");
        refresh();
      } else {
        setError(await response.text());
      }
    } catch {
      setError("Could not reach the device.");
    }

    setBusy(false);
  };

  const useBrowserLocation = () => {
    if (!navigator.geolocation) {
      setError("This browser cannot give its location.");
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => {
        // Three decimals is about 100 m: close enough for the weather.
        setLatitude(position.coords.latitude.toFixed(3));
        setLongitude(position.coords.longitude.toFixed(3));
        setNotice(undefined);
      },
      () => setError("The browser did not give its location."),
    );
  };

  const backfill = async () => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);

    try {
      const response = await fetch("/api/weather/backfill", { method: "POST" });

      if (response.ok) {
        setStatus(await response.json());
        setNotice("Backfilling.");
      } else {
        setError(await response.text());
      }
    } catch {
      setError("Could not reach the device.");
    }

    setBusy(false);
  };

  const b = status?.backfill;

  return (
    <>
      <h2>Weather</h2>
      <p>
        Records the weather from <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a>{" "}
        every 15 minutes &mdash; temperature, humidity, wind, cloud, solar radiation, rain and
        pressure &mdash; with the sun's position, so heat loss can be read against the conditions.
        The location is sent to Open-Meteo; no account is needed.
      </p>

      {error && <div className="alert alert-danger">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      <form onSubmit={save} style={{ maxWidth: "520px" }}>
        <div className="form-check form-switch mb-3">
          <input
            className="form-check-input"
            type="checkbox"
            id="weatherEnabled"
            checked={config.enabled}
            onChange={(e) => { setNotice(undefined); setConfig({ ...config, enabled: e.target.checked }); }}
          />
          <label className="form-check-label" htmlFor="weatherEnabled">Enabled</label>
        </div>

        <div className="row mb-3">
          <div className="col">
            <label className="form-label" htmlFor="weatherLatitude">Latitude</label>
            <input
              className="form-control"
              type="number"
              id="weatherLatitude"
              step="any"
              min={-90}
              max={90}
              value={latitude}
              onChange={(e) => { setNotice(undefined); setLatitude(e.target.value); }}
            />
          </div>
          <div className="col">
            <label className="form-label" htmlFor="weatherLongitude">Longitude</label>
            <input
              className="form-control"
              type="number"
              id="weatherLongitude"
              step="any"
              min={-180}
              max={180}
              value={longitude}
              onChange={(e) => { setNotice(undefined); setLongitude(e.target.value); }}
            />
          </div>
        </div>

        <div className="mb-3">
          <button className="btn btn-primary" type="submit" disabled={busy}>Save</button>{" "}
          <button className="btn btn-outline-secondary" type="button" disabled={busy} onClick={useBrowserLocation}>
            Use this browser's location
          </button>{" "}
          {config.enabled && (
            <button className="btn btn-outline-secondary" type="button" disabled={busy || b?.running} onClick={backfill}>
              Backfill
            </button>
          )}
        </div>
        <div className="form-text mb-3">
          Backfill fetches the weather for every day with history and none recorded: every 15
          minutes for the last 90 days, hourly before that. It also runs at each start.
        </div>
      </form>

      {status && (
        <table className="table table-bordered" style={{ maxWidth: "520px" }}>
          <tbody>
            <tr>
              <th style={{ width: "140px" }}>Newest sample</th>
              <td>{formatTime(status.newest_sample)}</td>
            </tr>
            <tr>
              <th>Last fetch</th>
              <td>{formatTime(status.last_fetch)}</td>
            </tr>
            <tr>
              <th>Last error</th>
              <td>
                {status.last_error
                  ? <>{formatTime(status.last_error.time)}<br /><code>HTTP {status.last_error.http_status}: {status.last_error.response}</code></>
                  : "None"}
              </td>
            </tr>
            {b && (b.running || b.finished) && (
              <tr>
                <th>Backfill</th>
                <td>
                  {b.running ? "Running: " : "Finished: "}
                  {b.days_done} of {b.days_total} days
                  {b.last_date && <> (at {b.last_date})</>}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}

      {now && now.time && (
        <table className="table table-bordered table-sm" style={{ maxWidth: "520px" }}>
          <tbody>
            <tr><th style={{ width: "200px" }}>Temperature</th><td>{show(now.temperature_c, "°C")}</td></tr>
            <tr><th>Humidity</th><td>{show(now.humidity_pct, "%")}</td></tr>
            <tr>
              <th>Wind</th>
              <td>
                {show(now.wind_speed_ms, "m/s")}, gusts {show(now.wind_gust_ms, "m/s")}, from {show(now.wind_direction_deg, "°")}
              </td>
            </tr>
            <tr><th>Cloud cover</th><td>{show(now.cloud_cover_pct, "%")}</td></tr>
            <tr><th>Solar radiation</th><td>{show(now.solar_radiation_wm2, "W/m²")}</td></tr>
            <tr><th>Precipitation (15 min)</th><td>{show(now.precipitation_mm, "mm")}</td></tr>
            <tr><th>Pressure</th><td>{show(now.pressure_hpa, "hPa")}</td></tr>
            {now.sun && (
              <>
                <tr><th>Sunrise / sunset</th><td>{formatClock(now.sun.sunrise)} / {formatClock(now.sun.sunset)}</td></tr>
                <tr>
                  <th>Sun now</th>
                  <td>{now.sun.elevation_deg.toFixed(1)}° up, {now.sun.azimuth_deg.toFixed(0)}° azimuth</td>
                </tr>
              </>
            )}
          </tbody>
        </table>
      )}
    </>
  );
}

export default WeatherSettings;
