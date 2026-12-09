import * as dotenv from "dotenv";
dotenv.config();

// Run the JSON -> SQLite migration before any module that reads the DB at
// import time (assistant singleton, bootstrap sensor). Must stay first.
import "./db/bootstrap";

import express, { Express } from "express";
import cors from "cors";
import {
  getDailyEvents,
  initDailyEvents,
} from "./handlers/daily-events.handler";

import { initAuthRoutes } from "./routes/auth-routes";
import { initSensorRoutes } from "./routes/sensor-routes";
import { initDeviceRoutes } from "./routes/device-routes";
import { initStateRoutes } from "./routes/state-routes";
import { initIngestion } from "./clients/ingestion";

import http from "http";
import { initWebSockets } from "./handlers/websockets.handler";
import { initHouseDataRoutes } from "./routes/house-data-routes";
import { initWeatherRoutes } from "./routes/weather-routes";
import { initPlacesRoutes } from "./routes/places-routes";
import { initGuestsRoutes } from "./routes/guests-routes";
import { initListsRoutes } from "./routes/lists-routes";
import { initEffectsRoutes, setOnEffectsChanged } from "./routes/effects-routes";
import { initZonesRoutes } from "./routes/zones-routes";
import { startPresencePower } from "./automation/presence-power";
import { wireAutomations } from "./automation/wire";
import { initTimeEffects, rearmTimeEffects } from "./automation/time-scheduler-driver";
import { initFirmwareRoutes, ensureFirmwareStore } from "./routes/firmware-routes";
import { initDeviceLogRoutes } from "./routes/device-log-routes";
import { initTimerRoutes } from "./routes/timer-routes";
import { initAgendaRoutes } from "./routes/agenda-routes";
import { initHarnessRoutes } from "./routes/harness-routes";
import { initCatalinaCliRoutes } from "./routes/catalina-cli-routes";
import { initListenRoutes } from "./routes/listen-routes";
import { initProfileRoutes } from "./routes/profile-routes";
import { initCameraRoutes } from "./routes/camera-routes";
import { initPrinterRoutes } from "./routes/printer-routes";
import { initHistoryRoutes } from "./routes/history-routes";
import { initBatteryRoutes } from "./routes/battery-routes";
import { initPatternsRoutes } from "./routes/patterns-routes";
import { initHomeRoutes } from "./routes/home-routes";
import { initHome } from "./home/driver";
import { pruneHistory } from "./db/history.repo";
import { initTimers } from "./timers/scheduler";
import { initBriefing } from "./briefing/driver";
import { Bonjour } from "bonjour-service";
import fs from "fs";

/**
 * This project requires to be setup with a designated local ip address so the network of
 * devices can communicate directly to it
 */
const app: Express = express();
// Default 8088 (matches the deployed fleet). Overridable via HUB_PORT so a SECOND, isolated instance
// can run in parallel with prod — e.g. the bench sim stack (HUB_SIM=1 HUB_PORT=8089 HUB_DB_PATH=…),
// which gives the scenario gate its own hub + DB instead of seeding mocks into the live control plane.
const PORT = Number(process.env.HUB_PORT ?? 8088);
// HUB_SIM marks a throwaway sim instance: skip the side effects that assume there's exactly ONE hub on
// the LAN (mDNS advertisement, the fixed-port camera WS) so a parallel instance can't hijack discovery
// or collide on a port. The DB is already isolated via HUB_DB_PATH.
const SIM = !!process.env.HUB_SIM;

app.use(cors());
app.options("*", cors());
// Catalina in the dashboard (the harness, for a signed-in member) is piped through as it comes, so it is mounted before the JSON body parser.
initHarnessRoutes(app);
app.use(express.json());
app.use(express.static("public"));
const server = http.createServer(app);

server.listen(PORT, () => {
  console.log("App working at: ", PORT);

  // Advertise the hub over mDNS as _homehub._tcp so devices discover it by
  // service instead of a hardcoded IP. Moving the hub then needs no reflash —
  // devices re-resolve via HomeHubDevice::resolveHub(). See devices/_shared.
  // Skipped for a sim instance so it never competes with the real hub for discovery.
  if (!SIM) {
    try {
      new Bonjour().publish({ name: "home-hub", type: "homehub", port: PORT });
      console.log("mDNS: advertising _homehub._tcp on", PORT);
    } catch (err) {
      console.error("mDNS advertise failed:", err);
    }
  }
});

initWebSockets(server);

// Producer-only ingestion seam → MQTT (no-op unless INGESTION_ENABLED=true).
initIngestion();

initAuthRoutes(app);
// Guest registry (people who are not members + their relationship to each member).
initGuestsRoutes(app);
initListsRoutes(app);
initSensorRoutes(app);
initDeviceRoutes(app);
initEffectsRoutes(app);
// Wire the Node automation hook now that the registry + effects store exist.
wireAutomations();
// Satellite eco reconcile sweep (presence-power edge path rides the hook above).
startPresencePower();
// Arm the time-trigger one-shot scheduler, and re-arm it whenever the rule set changes.
setOnEffectsChanged(() => rearmTimeEffects());
initTimeEffects();
initStateRoutes(app);
initHouseDataRoutes(app);
initListenRoutes(app);
initProfileRoutes(app);
initWeatherRoutes(app);
initPlacesRoutes(app);
initZonesRoutes(app);
// Auth + audit boundary for camera PTZ/imaging control (vision-service ONVIF seam).
initCameraRoutes(app);
// Auth + audit boundary for the 3D printer node (printer-node on a Pi).
initPrinterRoutes(app);
ensureFirmwareStore();
initFirmwareRoutes(app);
initDeviceLogRoutes(app);
// The `catalina` command for a dev machine's terminal: install, update (harness/cli/catalina).
initCatalinaCliRoutes(app);
initTimerRoutes(app);
// LOCAL_AGENDA: the household calendar (events + reminders, one table) — dashboard CRUD on /agenda,
// the {ok, events, sources} read on /events for the morning brief.
initAgendaRoutes(app);
// What every device and sensor did (node_history, written by the ingestion seam), kept a year.
initHistoryRoutes(app);
initBatteryRoutes(app);
// What the night job finds in how the house is lived in (docs/plans/PATTERNS.md).
initPatternsRoutes(app);
// Who is home: each member's phone on the Wi-Fi, confirmed by cameras and voices (docs/plans/HOME_AWAY.md).
// A sim hub has no phones to knock on.
initHomeRoutes(app);
if (!SIM) initHome();
pruneHistory();
setInterval(() => pruneHistory(), 86_400_000).unref();
// Always-on driver for user timers/reminders — fires due ones through the house speaker.
initTimers();
// Presence-anchored morning brief (docs/BRIEFING_ROUTINE.md) — default-on, self-gating on the
// calendar. Skipped for sim instances: it can speak.
if (!SIM) initBriefing();

// These are optional
initDailyEvents();

app.get("/get-daily-events", (request, response) => {
  response.send(getDailyEvents());
});
