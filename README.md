---
title: home-hub-free server (the hub)
summary: Overview of the central hub — Express on :8088 + Socket.IO, a local SQLite control plane, the ESP fleet contract, and the ingestion seam to the AI layer; contracts are authoritative in CLAUDE.md.
status: LIVE
owner: server
updated: 2026-11-30
tags: [server, hub, api]
---

# home-hub-free server

The **central hub** of home-hub-free: the control plane that connects the dashboard, the
voice/assistant layer, and the physical ESP device fleet. TypeScript + Express on **port 8088**
(+ Socket.IO), on the Ubuntu 24.04 box (see the root [`../PROJECT_STATE.md`](../PROJECT_STATE.md)
§2 for the live service map and hardware).

> The authoritative dev contracts — HTTP API table, auth & identity, the ingestion-source
> semantics, the ESP device-name → category mapping — live in the root
> [`../CLAUDE.md`](../CLAUDE.md). This README is the overview; **CLAUDE.md is the letter of the
> law.** Agent-facing rules for this repo are in [`AGENTS.md`](./AGENTS.md).

## What it does

- **Owns device & sensor state.** Each connected ESP registers on boot (`/device-declare`,
  `/sensor-declare`); the hub tracks its value/config and pushes actuation over HTTP
  (`http://<device-ip>/set?value=…`).
- **Runs automations.** The `effects` table links a sensor state to a device action
  (motion → light, temp → cooler); the orchestrator fires them.
- **Serves the dashboard.** Config mutations, manual device control (`/device-update`), and
  live updates over Socket.IO (`device-update` / `sensor-update` / `*-declare`).
- **Keeps the household's things.** The agenda, timers, lists and guests live here.
- **Is the door to the harness's Gemma tab.** `/harness/*` is piped to the harness service (`harness/`, :8146, the
  house's brain) for the owner's session only (`requireOwner`, `HUB_OWNER`).
- **Feeds the AI layer.** A producer-only **ingestion seam** publishes every authoritative
  state change to MQTT for the memory/LLM services — the hub never reads their stores.
- **Fronts household login.** `users` / `sessions` with scrypt-hashed passwords and bearer
  tokens; a `HUB_SERVICE_TOKEN` for trusted internal callers (the harness, the listen service, the scheduler).

## Architecture at a glance

- **Control-plane state is a local embedded SQLite DB** (`better-sqlite3`, synchronous, WAL) at
  `db/home-hub.db`, opened + migrated by `src/db/` (schema in `src/db/schema.ts`). The DB is **local to the hub by design** — the control plane
  keeps working even when the memory/LLM services are down.
- **`Node`** (`src/classes/node.class.ts`) models every device and sensor as a set of typed
  channels: `autoTrigger` (respects the `manual` lock + operational ranges) vs `manualTrigger`
  (user override); sensor channels fire the automation hook.
- **The ingestion seam** (`src/clients/ingestion.ts`) tags every emit with a `source`
  (`device` / `dashboard` / `voice` / `llm` / `system` / `automation`) so the AI layer can tell
  the actors apart. Fire-and-forget QoS-0, gated on a live broker, never throws into a device
  action; the transport is off unless `INGESTION_ENABLED=true`. Full semantics in CLAUDE.md.

## Commands

```bash
npm install
npm run build     # tsc → dist/
npm start         # node dist/index.js
npm run prod      # build + start
npx jest          # run all tests
npx jest --testPathPattern=node.cooler    # a single test file
```

## HTTP API

The full route table is in [`../CLAUDE.md`](../CLAUDE.md) (HTTP API). In brief: `/get-devices`,
`/get-sensors`, `/get-effects` (open reads); `/device-declare`, `/sensor-declare`,
`/sensor-update`, `/device-value-set` (the unauthenticated ESP fleet); `/device-update` (manual
control, actor-gated); the `/devices-data-set` / `/sensors-data-set` / `/set-effect(s)` config
mutations (auth-gated); and `/auth/*` for login + household management.

### 3D printer (`src/routes/printer-routes.ts`)

A printer node ([`printer-node`](https://github.com/home-hub-free/printer-node), a
Raspberry Pi on the printer's USB port) declares to `/device-declare` as `printer` and
reports its state to `/device-value-set`. The dashboard never talks to the node: it goes
through the hub, which checks the login, forwards the call and logs who asked.

| Method | Route | Auth | Purpose |
|---|---|---|---|
| GET | `/printer/:id/status` `files` `history` `sd-list` `power` | open | Passed through to the node |
| POST | `/printer/:id/files?name=<name>` | login | Upload; the request body is the G-code (not JSON) |
| DELETE | `/printer/:id/files/:name` | login | Delete a library file |
| POST | `/printer/:id/print` `upload-sd` `sd-print` `power` `pause` `resume` `cancel` `clear-fault` | login | Arguments in the JSON body: `print {file}`, `upload-sd {file, name?, print?}`, `sd-print {file}`, `power {on, force?}` |

The node's status and error bodies come back unchanged (404 no such file, 409 the printer
cannot do that now, 504 the printer did not answer); a node that cannot be reached is 502.

- **`PRINTER_NODE_TOKEN`** (in `.env`) must equal the node's `NODE_TOKEN`. The hub sends
  it as `X-Node-Token`; without it a node that has a token refuses every change.
- **`PRINTER_ANNOUNCE_LANG`**: `es` (default) or `en`. A report that says a print finished
  or failed, or that a temperature fault tripped, is spoken through the hub's announce sink in the
  printer's zone and emitted to the dashboard as the `printer-event` socket message.
- `printer` is in `PRECISION_CATEGORIES`: the hub never pushes state at it. Only two of
  its fields are channels (`printing`, `online`), so the ingestion seam gets an event when
  a print starts or ends, not one per 10 s report, and those events are stamped
  `coveredByEffect`.

The routes are covered by `printer-routes.spec.ts`; a real print through them is not verified.

### Sensor-node temperature calibration

A sensor node measures how much its own board warms its temperature sensor and reports a
corrected reading. The hub holds one setting and mirrors what the board reports; the
method is in the firmware (`devices/sensor-node/README.md`, Temperature calibration).

- **`POST /sensor-placed`** `{id}` (login): the dashboard's "Placed here". Stamps
  `placedAt` (epoch s, persisted) on a `temp/humidity` sensor; 400 for any other kind. The
  `/sensor-declare` response carries `placedAt` from then on, and a new value makes the
  board restart its calibration at that spot.
- **`/sensor-update`** may carry `acc` (the reading's ± in °C) and `cal` (the calibration
  state) next to `value`. Both are kept in memory only and go out on `/get-sensors` and
  the `sensor-update` socket message, with `cal.back_s` turned into `cal.backAt` (epoch ms).
- **`/sensor-declare`** may carry `sleep` (seconds): the node is about to go silent, and
  the 30 s offline sweep keeps it for 1.5 times that long. The next declare without
  `sleep` clears it.

A full calibration cycle on a real board is not verified.

## OTA & the device fleet

The ESP firmware lives in its own repo (`devices/`, out of scope here). The hub serves
**pull-based OTA**: `./hub publish` stages each chip's `firmware.bin` + `manifest.json` into
`server/firmware/<category>/<chip>/`, and devices poll `GET /firmware/<category>?chip=<chip>`
(304 when current). OTA is keyed by category + chip. See the fleet contract in [`../CLAUDE.md`](../CLAUDE.md) (Device
Firmware).
