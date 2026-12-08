import { useEffect, useState } from "react";

// The matter.js server only: the firmware has no InfluxDB export, answers
// /api/influxdb/config with 404, and this section then renders nothing.

interface InfluxDbConfig {
  enabled: boolean;
  url: string;
  org: string;
  bucket: string;
  token_set: boolean;
}

interface InfluxDbResult {
  success: boolean;
  http_status: number;
  response: string;
}

interface InfluxDbStatus {
  exported_until: number | null;
  catching_up: boolean;
  queued: number;
  last_success: number | null;
  last_error: (InfluxDbResult & { time: number }) | null;
  writes_ok: number;
  writes_failed: number;
  points_written: number;
  rejected: number;
}

const STATUS_REFRESH_MS = 5000;

function formatTime(ts: number | null): string {
  return ts ? new Date(ts * 1000).toLocaleString() : "Never";
}

function describeResult(result: InfluxDbResult): string {
  const status = result.http_status ? `HTTP ${result.http_status}` : "No response";

  return result.response ? `${status}: ${result.response}` : status;
}

async function loadStatus(): Promise<InfluxDbStatus | undefined> {
  try {
    const response = await fetch("/api/influxdb/status");

    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

function InfluxDbSettings() {
  const [config, setConfig] = useState<InfluxDbConfig | undefined>(undefined);
  const [token, setToken] = useState("");
  const [status, setStatus] = useState<InfluxDbStatus | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<InfluxDbResult | undefined>(undefined);
  const [backfillFrom, setBackfillFrom] = useState("");

  const refreshStatus = () => {
    loadStatus().then((loaded) => {
      if (loaded) {
        setStatus(loaded);
      }
    });
  };

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;

    const fetchConfig = async () => {
      try {
        const response = await fetch("/api/influxdb/config");

        // Not offered by this device.
        if (!response.ok) {
          return;
        }

        setConfig(await response.json());
        refreshStatus();
        timer = setInterval(refreshStatus, STATUS_REFRESH_MS);
      } catch {
        // Nothing to show.
      }
    };

    fetchConfig();
    return () => clearInterval(timer);
  }, []);

  if (!config) {
    return null;
  }

  const update = (changes: Partial<InfluxDbConfig>) => {
    setNotice(undefined);
    setConfig((current) => (current ? { ...current, ...changes } : current));
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setNotice(undefined);

    try {
      const response = await fetch("/api/influxdb/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        // An empty token tells the server to keep the one it has.
        body: JSON.stringify({
          enabled: config.enabled,
          url: config.url,
          org: config.org,
          bucket: config.bucket,
          token,
        }),
      });

      if (response.ok) {
        setConfig(await response.json());
        setToken("");
        setNotice("Saved.");
        refreshStatus();
      } else {
        setError(await response.text());
      }
    } catch {
      setError("Could not reach the device.");
    }

    setBusy(false);
  };

  const sendTest = async () => {
    setBusy(true);
    setTestResult(undefined);

    try {
      const response = await fetch("/api/influxdb/test", { method: "POST" });
      setTestResult(await response.json());
      refreshStatus();
    } catch {
      setTestResult({ success: false, http_status: 0, response: "Could not reach the device." });
    }

    setBusy(false);
  };

  const backfill = async () => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);

    try {
      const response = await fetch("/api/influxdb/backfill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(backfillFrom ? { from: backfillFrom } : {}),
      });

      if (response.ok) {
        const result = await response.json();
        setNotice(result.from ? `Backfilling from ${result.from}.` : "There is no history to backfill.");
        refreshStatus();
      } else {
        setError(await response.text());
      }
    } catch {
      setError("Could not reach the device.");
    }

    setBusy(false);
  };

  return (
    <>
      <h2>InfluxDB</h2>
      <p>
        Writes everything the history records &mdash; the home, every room and every emitter &mdash; to
        an InfluxDB bucket as it is recorded. Works with InfluxDB 2, and with 1.8 and 3 through
        their v2 write API. Anything missed while InfluxDB was unreachable or this was off is sent
        from the history files when it can be.
      </p>

      {error && <div className="alert alert-danger">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      <form onSubmit={save} style={{ maxWidth: "520px" }}>
        <div className="form-check form-switch mb-3">
          <input
            className="form-check-input"
            type="checkbox"
            id="influxEnabled"
            checked={config.enabled}
            onChange={(e) => update({ enabled: e.target.checked })}
          />
          <label className="form-check-label" htmlFor="influxEnabled">Enabled</label>
        </div>

        <div className="mb-3">
          <label className="form-label" htmlFor="influxUrl">URL</label>
          <input
            className="form-control"
            type="url"
            id="influxUrl"
            required
            placeholder="http://localhost:8086"
            value={config.url}
            onChange={(e) => update({ url: e.target.value })}
          />
        </div>

        <div className="mb-3">
          <label className="form-label" htmlFor="influxOrg">Organisation</label>
          <input
            className="form-control"
            type="text"
            id="influxOrg"
            value={config.org}
            onChange={(e) => update({ org: e.target.value })}
          />
          <div className="form-text">Leave empty for InfluxDB 1.8 and 3.</div>
        </div>

        <div className="mb-3">
          <label className="form-label" htmlFor="influxBucket">Bucket</label>
          <input
            className="form-control"
            type="text"
            id="influxBucket"
            required
            value={config.bucket}
            onChange={(e) => update({ bucket: e.target.value })}
          />
          <div className="form-text">For InfluxDB 1.8, <code>database/retention-policy</code>.</div>
        </div>

        <div className="mb-3">
          <label className="form-label" htmlFor="influxToken">Token</label>
          <input
            className="form-control"
            type="password"
            id="influxToken"
            autoComplete="off"
            placeholder={config.token_set ? "unchanged" : ""}
            value={token}
            onChange={(e) => { setNotice(undefined); setToken(e.target.value); }}
          />
          <div className="form-text">For InfluxDB 1.8, <code>username:password</code>.</div>
        </div>

        <div className="mb-3">
          <button className="btn btn-primary" type="submit" disabled={busy}>Save</button>{" "}
          <button className="btn btn-outline-secondary" type="button" disabled={busy} onClick={sendTest}>
            Send test
          </button>
        </div>
      </form>

      {testResult && (
        <div className={`alert ${testResult.success ? "alert-success" : "alert-warning"}`}>
          {testResult.success ? "InfluxDB accepted the test write. " : "The test write was not accepted. "}
          <code>{describeResult(testResult)}</code>
        </div>
      )}

      {config.enabled && (
        <div className="mb-3" style={{ maxWidth: "520px" }}>
          <label className="form-label" htmlFor="influxBackfill">Backfill from</label>
          <div className="input-group">
            <input
              className="form-control"
              type="date"
              id="influxBackfill"
              value={backfillFrom}
              onChange={(e) => setBackfillFrom(e.target.value)}
            />
            <button className="btn btn-outline-secondary" type="button" disabled={busy} onClick={backfill}>
              Backfill
            </button>
          </div>
          <div className="form-text">
            Writes the recorded history again from that day, or from the first day recorded when
            left empty. Points already in InfluxDB are overwritten, not duplicated.
          </div>
        </div>
      )}

      {status && (
        <table className="table table-bordered" style={{ maxWidth: "520px" }}>
          <tbody>
            <tr>
              <th style={{ width: "140px" }}>Written up to</th>
              <td>
                {formatTime(status.exported_until)}
                {status.catching_up && <> <span className="badge bg-info">catching up</span></>}
              </td>
            </tr>
            <tr>
              <th>Last success</th>
              <td>{formatTime(status.last_success)}</td>
            </tr>
            <tr>
              <th>Last error</th>
              <td>
                {status.last_error
                  ? <>{formatTime(status.last_error.time)}<br /><code>{describeResult(status.last_error)}</code></>
                  : "None"}
              </td>
            </tr>
            <tr>
              <th>Writes</th>
              <td>
                {status.writes_ok} OK, {status.writes_failed} failed; {status.points_written} points
                {status.rejected > 0 && <>, {status.rejected} refused</>}
              </td>
            </tr>
            <tr>
              <th>Queued</th>
              <td>{status.queued} points</td>
            </tr>
          </tbody>
        </table>
      )}
    </>
  );
}

export default InfluxDbSettings;
