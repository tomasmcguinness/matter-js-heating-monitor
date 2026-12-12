# Heating Monitor (matter.js)

A portable port of the ESP32-S3 Heating Monitor. It runs anywhere Node.js does: a PC, a Raspberry Pi or Docker.

It:

1. Acts as a **Matter controller**. It commissions temperature and humidity sensors, a heat meter, an electricity meter, a heat pump (thermostat, hot-water tank and defrost flag) and a commodity price source, and subscribes to them. Matter support comes from [matter.js](https://github.com/matter-js/matter.js).
2. Works out each **radiator's output** from its flow and return temperatures, each **UFH manifold's output** from its calibrated loop flows, each **room's heat loss** (predicted from the survey figure, measured from its radiators and its share of the manifolds) and the heat pump's **COP**, split between space heating and hot water. Emitters give no output during a **defrost**.
3. Records **history** every few seconds for the home, each room and each radiator, with daily energy and COP totals (and what defrosting used), each room's **time at target**, and a **heat balance** of the heat meter against the emitters in 10-minute buckets.
4. Publishes to **Home Assistant** over MQTT (with discovery and a retained `heating_monitor/config` topic), uploads to **emoncms**, pushes to **MyHeatPump**, records the **weather** and the sun's position from Open-Meteo, writes its history to **InfluxDB**, and serves an **MCP server** so an assistant can answer questions about cycling and COP.

The React UI is the firmware's UI, unchanged apart from its Vite config. REST paths, JSON shapes and units match the firmware, so the UI and the iOS companion app work against either.

## Quick start

Requires Node.js 22.13 or later (matter.js's `@matter/nodejs` does not support 22.0–22.12).

```bash
npm install
npm run build        # builds ui/dist and server/dist
npm start            # http://localhost:8080
```

For development, run the API with reload and the Vite UI against it:

```bash
npm run dev          # API on :8080 (tsx watch)
npm run dev:ui       # UI on :5173, proxying /api, /ws and /mcp to :8080
```

Set `HEATING_URL=http://<board-ip>` before `npm run dev:ui` to point the UI at a real ESP32 instead.

### Try it without hardware

```bash
npm run fake-devices   # prints a manual pairing code
```

This starts one simulated Matter node with an endpoint for everything the monitor reads:

| Endpoint | Device | |
|---|---|---|
| 1 | Temperature sensor (770) | Outdoor |
| 2 | Temperature sensor | Lounge |
| 3, 4 | Temperature sensors | Lounge radiator flow and return |
| 5 | Electrical sensor (1296) | Heat pump electricity: power, voltage, current |
| 6 | Heat meter (0xFFF10001) | Flow, flow and return temperature, heat power |
| 7 | Heat pump (777) | The node to pick as the heat pump |
| 8 | Thermostat (769) | Space heating |
| 9 | Water heater (1295) | Hot water |
| 10 | Electrical energy tariff (1299) | Commodity price, stepping every half hour |
| 11 | Humidity sensor (775) | Outdoor humidity |
| 12 | Boolean State, labelled "Defrost" | The heat pump's defrost flag |
| 13, 14 | Temperature sensors | UFH manifold flow and return |

The heat pump cycles through heating (with a two-minute defrost in each run), an off gap, hot water and another gap, and the readings follow. `--speed` compresses the hour-long cycle; the default 10 runs it in 6 minutes.

1. Open **Devices → Add device** and enter the pairing code.
2. On **Home**, pick the outdoor sensor and humidity, electricity meter, heat meter, heat pump and commodity price.
3. Add a radiator using endpoints 3 and 4, and a room using endpoint 2 that contains the radiator.
4. Optionally add a UFH manifold using endpoints 13 and 14, give the room a share of it, and save a calibration point on the manifold's page during a heating run.

Live COP, radiator output and heat loss then appear on the home page, and history starts filling after a minute.

## Configuration

Settings are applied in this order, each overriding the one before:

1. Defaults.
2. A JSON file: `$HEATING_CONFIG`, else `./heating.config.json`. See [`heating.config.example.json`](heating.config.example.json).
3. Environment variables.

| Variable | Default | |
|---|---|---|
| `HEATING_HTTP_PORT` | 8080 | UI, REST, `/ws`, `/mcp` |
| `HEATING_HTTP_HOST` | 0.0.0.0 | |
| `HEATING_DATA_DIR` | `./data` | All persisted data (see below) |
| `HEATING_TZ` | `Europe/London` | Zone used until one is saved on the Settings page |
| `HEATING_MDNS_HOSTNAME` | heating-monitor | Served as `<name>.local` (plus an `_http._tcp` service); empty disables |
| `HEATING_DEVICE_ID` | derived from the host name | Home Assistant device id (the firmware used its MAC) |
| `HEATING_MATTER` | 1 | `0` runs without the Matter controller |
| `HEATING_MATTER_PORT` | 5580 | Matter operational UDP port |
| `HEATING_UI_DIR` | `ui/dist` | Built UI to serve |
| `HEATING_LOG_LEVEL` | info | App log level |
| `MATTER_LOG_LEVEL` | notice | matter.js log level |

MQTT, emoncms, MyHeatPump and the time zone are set on the Settings page, as on the firmware. So are the [weather](#weather) and the [InfluxDB](#influxdb) export, which the firmware doesn't have.

The controller needs mDNS (UDP 5353) and IPv6 link-local on the LAN, as any Matter controller does. In Docker, use `--network host`. Thread devices need a Thread border router on the LAN, just as the ESP32 did.

## Storage

All data is JSON under `HEATING_DATA_DIR`. Domain code only ever sees the interfaces in [`server/src/storage/types.ts`](server/src/storage/types.ts), so a database can replace the files by implementing `Storage` and adding a driver to `createStorage()`.

```
config/nodes.json, rooms.json, radiators.json, home.json, settings-<mqtt|emoncms|myheatpump|time|influxdb|influxdb-cursor|weather>.json
history/home/<date>.ndjson       one header line, then one row per slot (the firmware's record fields, null = no reading)
history/room-<id>/<date>.ndjson
history/rad-<id>/<date>.ndjson
history/weather/<date>.ndjson    Open-Meteo weather and the sun's position, every 15 minutes (hourly on older backfilled days)
balance/<date>.ndjson            heat balance: one header line, then one 10-minute bucket per line
cache/cop-totals.json            per-day heating / hot-water / defrost energy, rebuilt from history when missing
cache/comfort-days.json          per-room time at target for completed days, rebuilt from history when missing
subs/<date>.ndjson               subscription log (Diagnostics page)
matter/                          matter.js fabric + peer storage
```

## Moving from the ESP32

Three importers carry everything over. Run them with the server stopped. Each has `--dry-run`.

1. **Dump the ESP32's NVS partition.** It holds the fabric's private keys, so keep the file safe; `*.bin` is git-ignored.

   ```bash
   esptool.py --chip esp32s3 -p <port> read_flash 0x10000 0xC000 nvs.bin
   ```

2. **Configuration:** the paired nodes (names, endpoints, device types), rooms (with their UFH shares), radiators and UFH manifolds (with their calibration points), the home's sensor picks, and the MQTT, emoncms, MyHeatPump and time settings.

   ```bash
   npm run import-nvs -- nvs.bin
   ```

3. **History:** copy the SD card's files somewhere (or mount the card), then:

   ```bash
   npm run import-sd -- /path/to/sdcard
   ```

   This imports the day files (`home-<date>`, `room-<id>/`, `rad-<id>/`), the heat balance (`balance/`) and the subscription logs (`subs/`). Home days in either record layout (version 2, or version 3 with the defrost flag) are read; version 2 days read back with the newer fields null. The COP totals and comfort caches (`cop-totals`, `comfort-days`) are rebuilt from the imported days on the next start, and the `sensor-*` files are skipped. Days already present are kept unless you pass `--overwrite`.

4. **The Matter fabric**, so the devices keep working without being re-commissioned:

   ```bash
   npm run import-fabric -- nvs.bin --dry-run   # report only
   ```

   The dry run reports the fabric, whether the CA keys and IPK verify, which devices are advertising, and whether the ESP32 is still acting as controller.

   **Power the ESP32 off, or reflash it.** Two controllers with the same identity on one fabric interfere with each other, so the import refuses to run while it can see the ESP32. Then run it for real:

   ```bash
   npm run import-fabric -- nvs.bin
   ```

   Add `--force` if this server already has a fabric of its own. That fabric is moved aside to `data/matter.bak-<time>`, and devices commissioned into it are lost to this server.

5. **Start the server.** It connects to every device and subscribes.

How the fabric import works:
- It installs the firmware's root and intermediate CA and the same fabric: fabric ID 1, controller node ID 112233, IPK and vendor ID. It issues the controller a fresh operational certificate, because esp-matter regenerates its controller key at every boot, so there is no stored key to move.
- It registers the firmware's devices as commissioned peers. Matter node IDs continue from the firmware's counter.
- It works with esp-matter's default (test) credentials issuer, whose keys live in NVS. Builds that use NVS encryption or a custom issuer can't be imported.

## InfluxDB

The **InfluxDB** section of the Settings page writes everything the history records to an InfluxDB bucket. It uses the v2 write API (`/api/v2/write`, gzip, second precision), so it works with InfluxDB 2, and with 1.8 and 3 through their compatibility endpoints. For 1.8, the bucket is `database/retention-policy`, the token is `username:password` and the organisation is left empty.

| Measurement | Tags | Fields |
|---|---|---|
| `heating_home` | | recorded: `heat_output_w`, `electrical_input_w`, `flow_temp_c`, `return_temp_c`, `flow_rate_lph`, `outdoor_temp_c`, `outdoor_humidity_pct`, `indoor_temp_c`, `cop`, `voltage_v`, `current_a`, `heating_running`, `dhw_running`, `defrosting`, `heating_setpoint_c`, `dhw_setpoint_c`, `dhw_temp_c`, `dhw_heat_demand`, `heat_pump_power_w`, `electricity_price`; derived: `system_delta_t_c`, `mean_water_temp_c`, `indoor_outdoor_delta_t_c`, `radiator_output_w`, `ufh_output_w`, `emitter_output_w`, `ufh_unassigned_w`, `predicted_heat_loss_w`, `measured_heat_loss_w`, `electricity_cost_per_h` |
| `heating_room` | `room`, `room_id` | recorded: `temperature_c`, `target_temp_c`, `ufh_input_w`; derived: `target_delta_c`, `outdoor_delta_t_c`, `radiator_input_w`, `heat_input_w`, `predicted_heat_loss_w`, `measured_heat_loss_w`, `measured_w_per_k` |
| `heating_radiator` | `radiator`, `radiator_id` | recorded: `flow_temp_c`, `return_temp_c` (UFH manifolds included), `ufh_flow_lph` for a manifold; derived: `delta_t_c` (flow − return), `mean_water_temp_c`, `room_delta_t_c` (mean water − room, radiators only), `output_w` |
| `heating_weather` | | the [weather](#weather) fields below |
| `heating_sun` | | `sunrise`, `sunset` (unix seconds), `daylight_s`: one point per local day, at its midnight |

- **Units:** plain units (°C, W, V, A, l/h, %). The flags are integers 0/1, so a mean over a window is the fraction of time on. Everything else is a float.
- **What is sent:** one point per series every history interval (`loggingIntervalSeconds`, default 5 s). A missing reading is left out of the point, never sent as 0.
- **Derived fields** are worked out from each tick, every series' record at that instant (`domain/derived.ts`), with the same calculations the live model uses. A point sent live and one read back from the history files (after a restart, an outage that overflows the queue, or a backfill) get the same fields, so a backfill fills in every day ever recorded, SD card imports included. They are worked out against the rooms and emitters as configured now, so a backfill over days before a change (a radiator's rating, a room's survey figure, which radiators are in a room) uses the new settings. A manifold's flow and a room's UFH input are recorded, so they keep the calibration of the time; days recorded before that work them out from the calibration now.
- **Heat pump and price:** the setpoints are the heat pump's space heating Thermostat and Water Heater `OccupiedHeatingSetpoint`; `dhw_temp_c` is the Water Heater's `LocalTemperature` (the tank); `dhw_heat_demand` is its `HeatDemand` bitmap as an integer (1 and 2 immersion, 4 heat pump, 8 boiler, 16 other); `heat_pump_power_w` is the heat pump's own `ActivePower`, beside the electricity meter's. `electricity_price` is the picked commodity price per tariff unit (kWh) in the currency's major unit, and `electricity_cost_per_h` is `electrical_input_w` / 1000 × that, so its integral over a window is the cost.
- **Emitter totals:** `emitter_output_w` is `radiator_output_w` + `ufh_output_w`, to compare with the heat meter's `heat_output_w`. The totals add up the emitters with a reading, so a radiator with no flow or return probe is left out. Emitter outputs are 0 W unless the heat pump is space heating without a defrost, so filter on `heating_running` (and `dhw_running = 0`) when comparing. The heat loss figures are at the current temperatures: the measured one is the heat input given back (heat in = heat out), and the predicted one is the survey's W/K times indoor − outdoor.
- **Tags:** the `room` and `radiator` tags are the current names. Renaming a room starts a new series under the new name. Group by `room_id` or `radiator_id` to follow a room or radiator across renames.

The weather has a cursor of its own (`weatherExportedUntil`) and is always read from its files, because its samples carry the weather model's times, which can be behind the history's, and a weather backfill writes days long behind the export. A weather backfill sends its days to InfluxDB by itself.

Live points are queued in memory and written every 10 seconds. A cursor saved in `config/settings-influxdb-cursor.json` records how far the export has got, and anything the queue can't supply is read back from the history files, one day at a time. That covers a restart, InfluxDB being down for a few hours, or the export being switched off for a while. Failed writes are retried with backoff from 5 s to 5 min. InfluxDB permanently rejects a batch with HTTP 400 or 422 (malformed data), so such batches are counted as `rejected` and skipped instead.

The first time the export is switched on, it starts from that moment. To send older days, pick a date under **Backfill from** and press **Backfill**, or `POST /api/influxdb/backfill` with `{"from": "2026-01-01"}`. With no date it starts at the first day recorded. A backfill only moves the cursor back, and writing a point again overwrites it, so running one twice does no harm. Backfill an SD card import (`npm run import-sd`) the same way.

| Endpoint | |
|---|---|
| `GET` / `PUT /api/influxdb/config` | `enabled`, `url`, `org`, `bucket`, `token` (write-only, so `token_set` is returned; empty keeps the saved one, `"clear_token": true` removes it) |
| `GET /api/influxdb/status` | `exported_until`, `weather_exported_until`, `catching_up`, `queued`, `last_success`, `last_error`, `writes_ok`, `writes_failed`, `points_written`, `rejected`, `overflows` |
| `POST /api/influxdb/test` | writes the home's current readings once, even while disabled |
| `POST /api/influxdb/backfill` | `{"from": "YYYY-MM-DD"}`, optional |

## Weather

The **Weather** section of the Settings page records the conditions that drive heat loss besides the outdoor temperature. Give it a latitude and longitude (or press **Use this browser's location**). The location is sent to [Open-Meteo](https://open-meteo.com/), which needs no account or key. Nothing else is sent.

Every 15 minutes it fetches yesterday and today from the forecast API and appends anything newer than the day's file, so an outage of up to a day fills itself in. Cloud cover and pressure are hourly at Open-Meteo, and 15-minute gusts exist only in North America; elsewhere those take the nearest hour's value. Outside Central Europe and North America, Open-Meteo's 15-minute values are themselves interpolated from hourly data.

| Field (`/api/weather`, InfluxDB) | Stored as | Notes |
|---|---|---|
| `temperature_c` | 0.01 °C | at 2 m |
| `humidity_pct` | 0.01 % | relative, at 2 m |
| `wind_speed_ms`, `wind_gust_ms` | 0.1 m/s | at 10 m |
| `wind_direction_deg` | ° | where the wind comes from |
| `cloud_cover_pct` | % | |
| `solar_radiation_wm2` | W/m² | global horizontal; mean over the slot before the time |
| `direct_radiation_wm2`, `diffuse_radiation_wm2` | W/m² | the two parts of it |
| `precipitation_mm` | 0.1 mm | total over the slot before the time |
| `pressure_hpa` | 0.1 hPa | mean sea level |
| `sun_elevation_deg`, `sun_azimuth_deg` | 0.01 ° | worked out locally (NOAA's equations); azimuth clockwise from north |
| `is_day` | 0/1 | the sun is above −0.833° (sunrise to sunset) |

**Backfill.** When weather is switched on, at each start, and when **Backfill** is pressed, every day that has home history and no weather (except today) is fetched. The last 90 days come from the forecast API at 15 minutes, where it has them: it lists 92 past days but fills only about the last 60. The rest, and older days, come from the [historical archive](https://open-meteo.com/en/docs/historical-weather-api) hourly, a year per request. A day with no readings at all is left for the next backfill.

| Endpoint | |
|---|---|
| `GET /api/weather` | the newest sample in the units above, the location, and the sun now (`elevation_deg`, `azimuth_deg`) and today (`sunrise`, `sunset`, `daylight_s`) |
| `GET` / `PUT /api/weather/config` | `enabled`, `latitude`, `longitude` (null clears) |
| `GET /api/weather/status` | `last_fetch`, `last_error`, `newest_sample`, `backfill` progress |
| `POST /api/weather/backfill` | runs a backfill in the background |
| `GET /api/history/weather?date=`, `/api/history/weather/dates` | the stored days, in the shape of the other history series |

With a location saved (weather need not be switched on), `GET /api/history` also returns the day's `sun`: `sunrise`, `sunset`, `daylight_s`, `day_start` and `day_end`. The history charts draw it as a daylight row under the heating, hot water and defrost strip.

## MCP

`POST /mcp` is a stateless MCP server with the firmware's five read-only tools:

- `list_series`
- `get_series`
- `summarise_cycles`: compressor runs, short-cycling, starts per hour, COP by mode
- `compare_periods`: before/after comparisons
- `list_rooms`

The tool definitions, limits and output format are the firmware's.

Inspect it with `npx @modelcontextprotocol/inspector`, using the URL `http://localhost:8080/mcp`. To use it from Claude Code, run `claude mcp add --transport http heating http://localhost:8080/mcp`.

## Layout

```
server/src/
  main.ts, config.ts, monitor.ts   entry, configuration, composition root
  matter/controller.ts             matter.js controller: commission, interview, subscriptions, ECM window
  matter/heatMeterCluster.ts       the custom heat-meter cluster 0xFFF1FC01
  matter/fabricImport.ts           reads the CA / fabric / IPK / node list out of an NVS dump
  domain/                          nodes, rooms + radiators, home, heating (attribute handling and
                                   calculations), calculations, ufh (manifold curve and output),
                                   history (logger, totals, defrost, API body), comfort, balance,
                                   subscriptionLog, timeSettings, cycles + series (MCP),
                                   sun (position, sunrise and sunset), weather (the weather record)
  services/                        mqtt (Home Assistant discovery, config topic), emoncms, myheatpump,
                                   influxdb (history export and backfill), weather (Open-Meteo)
  storage/                         interfaces + JSON implementation
  api/                             Fastify routes (same paths and shapes as the firmware), /ws, /mcp
  tools/                           import-nvs, import-sd, import-fabric, NVS partition reader
server/scripts/fakeDevices.ts      simulated Matter devices
server/test/                       vitest (cycles.test.ts ports test_host/test_mcp.c; ufh.test.ts ports
                                   test_ufh_curve.c, test_heat_balance.c, test_totals.c and test_comfort.c)
ui/                                React 19 + Vite (from firmware/html_app)
```

## Differences from the firmware

- **Matter stack.** matter.js replaces esp-matter. The controller uses the `ServerNode` + `ControllerBehavior` API. The ESP32's fabric can be moved across, so devices don't need re-commissioning (see above).
- **Subscriptions** are kept alive by matter.js (`autoSubscribe`) instead of the firmware's paced subscription manager. The subscription log's established, terminated and failed events come from the peer's connection state.
- **Commissioning.** **Devices → Add device** commissions on-network devices directly. The companion app's API is served unchanged under `/api/companion`.
- **Radiators** are matched to a temperature report by node *and* endpoint. The firmware matched by node only, so two radiators sharing a multi-endpoint node read the same value.
- **Missing records.** Reading or updating a room, radiator or node that doesn't exist is a 404. The firmware could dereference NULL.
- **History format.** There is no old format to convert: JSON days are read at any width, so `/api/home` always reports `historyNeedsConversion: 0`.
- **Extra history columns.** The home record has six columns after the firmware's twenty: `heatingSetpointC100`, `dhwSetpointC100`, `dhwTempC100`, `dhwHeatDemand`, `heatPumpPowerW` and `priceE4` (0.0001 of the currency). Rooms add `ufhInputW` and radiators `ufhFlowLph`, as a fifth column. They follow the firmware's columns rather than taking its reserved ones, which the firmware writes as 0, so SD card days read them as null. `/api/history` returns them, and the shared UI ignores them because it checks only the leading field names.
- **`heating_monitor/config`** is published on the next turn of the event loop after a change. The firmware published it from its next `update_home()`.
- **Changing the outdoor humidity pick** re-reads the new sensor's value from the subscription matter.js already holds. The firmware resubscribed both nodes.
- **emoncms** retries once after any transport failure that isn't a timeout. The firmware retried only when the failure was on a reused connection; Node's `fetch` doesn't say whether its connection was reused.
- **InfluxDB.** The export, its Settings section and `/api/influxdb/*` exist only here. The Settings section asks for `/api/influxdb/config` and stays hidden on a 404, so the shared UI shows nothing extra on the firmware. The history logger has a record hook (`HistoryLogger.onRecord`) and reports how far it has flushed (`flushedUntil`) for the export.
- **Weather.** The weather series (history kind 8, `history/weather/`), the sun calculations, the Weather section of the Settings page and `/api/weather*` and `/api/history/weather*` exist only here.
- **3D house.** The **House** page (`ui/src/house/`) and `/api/floorplan`, `/api/floorplan/map` exist only here. The page loads a home exported from heatlossdb (**Download home**: the RoomPlan scan with its edits), draws it with three.js and colours each room by its temperature against target, live or replayed from a day's history. heatlossdb's scan geometry is vendored in `ui/src/house/scan/`, unchanged. Scanned rooms are linked to monitor rooms on the page, and names that match are linked when a plan is loaded. **Radiator positions are mocked**: each goes under the room's widest external window, then along its longest outside wall, until heatlossdb records where emitters are. The plan can be a few MB, so `PUT /api/floorplan` accepts up to 32 MB. On the firmware both routes 404, and the page keeps the plan and links in the browser instead. three.js loads only when the page is opened. `?mode=history&date=YYYY-MM-DD&at=HH:MM` opens a day's playback.
- **Ids.** Room and radiator ids are not capped at 255. MCP series ids such as `room_300_temp_c` resolve.
- **MCP series.** `list_series` and `get_series` also have the extra history columns (`heating_setpoint_c`, `dhw_setpoint_c`, `dhw_temp_c`, `dhw_heat_demand`, `heat_pump_power_w`, `electricity_price`) and the derived series the InfluxDB export sends (`domain/derived.ts`): at home level `system_delta_t_c`, `mean_water_temp_c`, `indoor_outdoor_delta_t_c`, `electricity_cost_per_h` and the emitter and heat loss totals; per room `room_<id>_target_temp_c`, `_target_delta_c`, `_outdoor_delta_t_c`, `_radiator_input_w`, `_ufh_input_w`, `_heat_input_w`, `_predicted_heat_loss_w`, `_measured_heat_loss_w`, `_measured_w_per_c`; per emitter `radiator_<id>_delta_t_c`, `_mean_water_temp_c`, `_room_delta_t_c`, `_output_w`, `_ufh_flow_lph`. `list_rooms` lists each one's ids. A derived series reads what it is worked out from (a room its radiators and shared manifolds, a radiator its room, a home total everything), and those reads count against the 124 room-or-radiator days. The tool descriptions in `api/mcpTools.json` say so, in place of the firmware's advice to estimate radiator and manifold output by hand.
- **Time.** The OS keeps the clock. The NTP server setting is stored and shown but not used. The time zone saved on the Settings page applies at the next start, as on the firmware.
- **Home Assistant device id** is derived from the host name (`heating_monitor_<hash>`) instead of the Ethernet MAC. Set `HEATING_DEVICE_ID` to keep the ESP32's id, so Home Assistant sees the same device.
- **`/api/status`** reports the data directory's filesystem in place of the SD card. Its `device` section maps the ESP32 figures onto the Node process: heap is the V8 heap, "PSRAM" is host memory, and `idf` is the Node.js version.
- **Dropped firmware internals:** W5500 Ethernet and the patched CHIP platform layer, lwIP patches, SNTP, the SD driver, partitions and OTA, and PSRAM tuning.
