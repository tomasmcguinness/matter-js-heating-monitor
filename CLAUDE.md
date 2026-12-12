# CLAUDE.md

## Project: Heating Monitor on matter.js

This is a Node.js/TypeScript port of the ESP32-S3 heating monitor (`matter-esp32-heating-monitor`). It is a Matter controller that subscribes to temperature and humidity sensors, a heat meter, an electricity meter, a heat pump and a commodity price source. It works out radiator and UFH manifold output, room heat loss and COP, records history, time at target and a heat balance, and serves the firmware's React UI, MQTT (Home Assistant discovery), emoncms and MyHeatPump uploads, an InfluxDB history export and Open-Meteo weather with the sun's position (this port only; `services/influxdb.ts`, `services/weather.ts`, `domain/sun.ts`) and an MCP server. See README.md for how to run it.

**Parity with the firmware is the goal.** REST paths, status codes, error texts, JSON shapes, units, WebSocket channels and algorithms match the firmware, so the shared React UI works against either. When changing behaviour, decide whether the firmware should change too. Deliberate differences are listed in the README under "Differences from the firmware"; add to that list rather than diverging silently.

### Commands

- `npm run build`: build the UI, then the server.
- `npm start`: run the server.
- `npm run dev` / `npm run dev:ui`: watch mode.
- `npm test`: vitest, in `server/test`, with TZ pinned to Europe/London.
- `npm run typecheck -w server`
- `npm run fake-devices`: one simulated Matter node with every device the monitor reads (sensors, humidity, heat meter, electricity meter, heat pump with a defrost flag, tariff, UFH probes).
- `npm run import-nvs -- nvs.bin [--dry-run]`: import the firmware's nodes, rooms, radiators, home picks and settings.
- `npm run import-fabric -- nvs.bin [--dry-run]`: move the ESP32's Matter fabric (CA, fabric, IPK, peers) here.
- `npm run import-sd -- <sdRoot>`: import the firmware's SD card history and subscription logs.

### Architecture

- **`monitor.ts` is the composition root.** API routes, the MCP endpoint and the import tools receive the `Monitor` object. It wires the registries, `Heating`, the history logger, totals, subscription log, MQTT, emoncms, mDNS and the Matter controller.
- **matter.js only for Matter.**
  - The controller is `ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior))`. Do not use the deprecated `CommissioningController`.
  - Commissioning uses `peers.commission({ autoSubscribe: true })`. matter.js keeps the subscriptions alive, which replaces the firmware's paced subscription manager.
  - Attribute changes arrive through `ChangeNotificationService` and are routed by behavior id in `MatterController.onUpdate`, the counterpart of the firmware's `attribute_data_cb`.
  - Peer connection state (`NodeConnectionState`) is mapped onto the subscription log's ESTABLISHED / TERMINATED / ATTEMPT_FAILED events.
  - **Custom heat-meter cluster** `0xFFF1FC01` (`matter/heatMeterCluster.ts`): Flow (l/h), FlowTemperature and ReturnTemperature (0.01 °C), Power (mW). It is registered with the controller through `Matter.withClusters(...)`, so peers decode it as the `heatMeter` behavior. Its device type is `0xFFF10001`.
  - matter.js decodes bitmaps as objects. Thermostat RelayState and WaterHeater HeatSource are converted back to numbers so the JSON matches the firmware.
  - **Fabric import** (`matter/fabricImport.ts`, `MatterController.importFirmwareFabric`) is the same as the HEMS port. The firmware's fabric is fabric ID 1 with the controller as node 112233, and the IPK is CHIP's test IPK. The import runs offline. The node-id sequence (`nextNodeId`, from 10000) lives in the node registry, because matter.js doesn't persist it.
  - matter.js reads CLI flags into its env vars, so avoid flag names like `--storage` in scripts.
- **mDNS:** `net/mdnsResponder.ts` answers for `<hostname>.local` and `_http._tcp`.
- **Units are the firmware's units:**
  - temperatures in 0.01 °C;
  - power in mW from the meters, W for radiator output, heat loss and history;
  - voltage in mV and current in mA live, 0.1 V and 0.01 A in history;
  - flow in l/h;
  - COP × 100 (derived only at 50 W electrical or more, capped at 20.00);
  - battery in half-percent;
  - time in unix seconds.
- **Local time everywhere.** `main.ts` sets `process.env.TZ` from the zone saved on the Settings page (else config) before anything else runs. Every per-day key is a local `YYYY-MM-DD`. Use the helpers in `util/time.ts` and never use UTC date maths. Tests freeze "now" with `setClock`. A zone change applies at the next start, as on the firmware.
- **Storage is an interface.** Domain code uses only `storage/types.ts`. The JSON implementation lives in `storage/json/`: `config/*.json`, `history/<home|room-N|rad-N>/<date>.ndjson`, `balance/<date>.ndjson`, `cache/{cop-totals,comfort-days}.json` and `subs/<date>.ndjson`. To add a database, implement `Storage` and add a driver to `createStorage`. Don't bypass the interface with `fs`.

### Calculations (`domain/calculations.ts`, `domain/heating.ts`)

- Radiator output is `output_dt50 / (50 / |MWT − room|)^1.3`. It is 0 W unless the heat pump is space heating and not defrosting, and absent without flow, return and a room reading.
- **UFH manifolds** (`domain/ufh.ts`) are radiator records of type 100. They are in no room's `radiatorIds`; rooms take a percentage share (`ufhShares`) instead. A manifold's flow comes from calibration points (each loop's gauge reading paired with the heat meter's flow then), interpolated between points and scaled in proportion outside them. Output is `flow × 4186 × |flow − return| / 360000` W while space heating with no hot water and no defrost, and 0 W below a 0.5 °C drop. `Heating.updateUfhOutputs` works out every manifold, each room's UFH input and the home's UFH totals. Rooms sharing a manifold are recalculated at most every 30 s from heat meter flow reports (`updateUfhRooms`).
- Room heat loss uses the signed indoor − outdoor difference. The predicted figure needs an outdoor reading. The measured figure also needs a room reading and a heat input (radiators plus UFH share) above 0, and none while a share's input is unknown.
- Heating and hot water running come from the Heat bit of ThermostatRunningState on the heat pump node's Thermostat (769) and Water Heater (1295) endpoints. **Defrost** is a flag of its own: BooleanState on the heat pump node's endpoint labelled "Defrost", or the heat meter reading negative power (`homeIsDefrosting`).
- Outdoor humidity is RelativeHumidityMeasurement from the picked endpoint only. It is recorded in history and pushed to MyHeatPump, not MQTT or emoncms.
- The `home` WebSocket message is debounced by 250 ms. `radiator` and `room` messages are deltas.
- Integer narrowing copies the C casts (`Math.trunc`), so figures agree with the firmware to the watt.

### History (`domain/history.ts`)

- A sample every `loggingIntervalSeconds` (default 5), flushed every 60 s. An interval change applies from the next local midnight.
- A day file keeps its own header. Samples are placed by timestamp against it, and gaps are padded with null rows. A file is append-only.
- `/api/history` returns bucket means (`points`: default 500, max 2000, 0 = all), with energy integrated over every slot so totals don't depend on resolution.
- The home record has the firmware's 20 version-3 fields (outdoor humidity is field 12, defrosting field 14); rooms record their target in field 2. This port appends its own after them, never in the firmware's reserved ones (which SD imports hold as 0): the home's heat pump setpoints, tank, heat demand, power and price (20-25), a room's UFH input and a manifold's flow (field 4). Rows shorter than `FIELDS` (days written before) read back padded with null, so a missing defrost flag means unknown, not "no defrost".
- `domain/derived.ts` works out ΔT, emitter output, heat input, heat loss and running cost from one tick's records. The InfluxDB export uses it for live points and file points alike, so a backfill is complete.
- Completed days' COP and defrost totals are cached; today's are worked out live. Bump `TOTALS_VERSION` when a day's summary changes.
- `domain/comfort.ts` (time at target per room per day) and `domain/balance.ts` (heat meter vs emitters, 10-minute local buckets, space heating only) port `history_comfort.c` and `heat_balance*.{h,cpp}`. `test/ufh.test.ts` ports their host tests; keep them in step.

### MCP (`api/mcp.ts`, `domain/cycles.ts`, `domain/series.ts`)

- It is hand-rolled stateless JSON-RPC, like the firmware's `mcp_server.c`, not an SDK. Tool definitions are `api/mcpTools.json`, copied from the firmware's `mcp_tools.json`, with `{{LOCAL_ZONE}}` replaced.
- Tool results are one text item of JSON written with the firmware's fixed-decimal formatting. Error wording and limits match: 31 days per call, 124 room-or-radiator days, 1000 auto and 5000 maximum points.
- `series.ts` also lists this port's extra history columns and the derived series (`domain/derived.ts`); `get_series` works those out per tick (`scanTicks`, `derivedNeeds`), reading only the rooms and radiators each one needs. The tool descriptions differ from the firmware's to match.
- `cycles.ts` is a line-for-line port of `mcp_cycles.c`, and `test/cycles.test.ts` ports `test_host/test_mcp.c`. Keep the two in step.

### Conventions

- Error responses are `text/plain` with a status code, like esp_http_server. Success bodies are JSON. The history and MCP routes use the firmware's JSON errors.
- The companion API (`/api/companion/*`) is the contract of the Matter Controller Companion iOS app. Don't reshape it.
- Keep UI changes minimal. The UI is shared with the firmware (`firmware/html_app`).
- vite is pinned to 7 with a root `overrides` entry. vitest would otherwise hoist vite 8, and `@vitejs/plugin-react` would resolve against it and fail the UI typecheck.
- Don't commit unless asked.
