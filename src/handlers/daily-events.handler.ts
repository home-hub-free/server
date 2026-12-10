
import moment from 'moment';
import schedule from 'node-schedule';
import { log, EVENT_TYPES } from '../logger';
import { forecast, updateWeatherData } from './forecast.handler';
import { announcer, houseConfig } from '../announce/announcer';
import { nodes, isStale } from './node.handler';

export let dailyEvents: any = {
  sunrise: {},
  sunset: {}
};

// Array of funcitons that will be triggeres at sunrise/sunset
const atSunrise = [];
const atSunset = [];

// Every Minute interval
setInterval(() => {
  if (process.env.LOCAL === 'true') return;
  
  let now = new Date();
  // Drop any node we haven't heard from in 30s — or, for a battery board, in about
  // two of its declared sleeps (devices + sensors share one registry now).
  for (let index = nodes.length - 1; index >= 0; index--) {
    if (isStale(nodes[index], now)) nodes.splice(index, 1);
  }
}, 60 * 1000);

// Every 30 minutes interval. Exported so the tick is testable.
//
// The fetch MUST be absorbed here: when Open-Meteo answers 503, an uncaught rejection of
// `updateWeatherData()` on this timer becomes an unhandled rejection, which Node turns into
// a process exit — the hub would die every 30 min. Weather is a convenience, never a control-plane dependency: on failure
// we log, keep the last-good `forecast`, and let the next tick retry.
export function weatherTick(): Promise<void> {
  return updateWeatherData().then(() => {
    const houseData = houseConfig.get('houseData');
    const insideTempSensor = houseData && houseData.insideSensorTemperature;
    if (insideTempSensor) {
      const sensor = nodes.find((node) => node.id === houseData.insideSensorTemperature);
      const temperature = sensor && sensor.value && sensor.value.split(':')[0];
      const currentHour = new Date().getHours();
      const outsideHotter = parseFloat(temperature) < forecast.hourlyTemperatures[currentHour];
      const outsideCooler = parseFloat(temperature) > forecast.hourlyTemperatures[currentHour];
      if (outsideHotter && !announcer.tempDifferenceAnnouncements.outsideHotterThanInside) {
        announcer.say('outside temperature is higher than inside temperature').then((spoke) => {
          announcer.tempDifferenceAnnouncements.outsideHotterThanInside = spoke;
          if (houseData.controlsCooling) {
            announcer.toggleCoolingDevices(true);
          }
        });
      } else if (outsideCooler && !announcer.tempDifferenceAnnouncements.outsideCoolerThanInside) {
        announcer.say('ouside temperature is cooler than inside').then((spoke) => {
          announcer.tempDifferenceAnnouncements.outsideCoolerThanInside = spoke;
          if (houseData.controlsCooling) {
            announcer.toggleCoolingDevices(false);
          }
        });
      }
    }
  }).catch((err) => {
    log(EVENT_TYPES.error, [`Weather refresh failed (keeping last-good forecast): ${describeError(err)}`]);
  });
}
setInterval(() => { void weatherTick(); }, 60 * 1000 * 30);

/** One-line, text-only error description (the logger prints strings, not objects). */
function describeError(err: unknown): string {
  if (err && typeof err === 'object') {
    const error = err as { message?: unknown; code?: unknown; response?: { status?: unknown } };
    const status = error.response && error.response.status !== undefined ? ` (HTTP ${error.response.status})` : '';
    const code = error.code !== undefined ? ` [${String(error.code)}]` : '';
    return `${error.message !== undefined ? String(error.message) : String(err)}${status}${code}`;
  }
  return String(err);
}

export function initDailyEvents() {
  var rule = new schedule.RecurrenceRule();
  rule.hour = 0;
  rule.minute = 5;
  rule.second = 0;
  rule.dayOfWeek = new schedule.Range(0,6);

  refreshAstro();

  // This runs daily at 12:05am, updates weather data and retrieves calendar data (if any)
  schedule.scheduleJob(rule, () => {
    cleanup();
    refreshAstro();
  });
}

// Same discipline as `weatherTick`: the astro read can reject (network) and
// this chain runs unsupervised at boot and at 00:05 — never let it become an unhandled rejection.
function refreshAstro(): Promise<void> {
  return updateAstroEvents()
    .then(() => undefined)
    .catch((err) => {
      log(EVENT_TYPES.error, [`Daily astro refresh failed: ${describeError(err)}`]);
    });
}

export function addDailyEvent(name, time, execution) {
  if (!dailyEvents[name]) {
    dailyEvents[name] = {}
  };
  dailyEvents[name].children = [];
  dailyEvents[name].time = time;
  dailyEvents[name].job = schedule.scheduleJob(time, () => execution());
}

export function setSunriseEvent(desc, fn) {
  if (fn && desc) {
    atSunrise.push({
      fn: fn,
      description: desc
    });
  };
}

export function setSunsetEvent(desc, fn) {
  if (fn && desc) {
    atSunset.push({
      fn: fn,
      description: desc
    });
  };
}

function updateAstroEvents() {
  return updateWeatherData()
    .then((result) => {
      let sunrise = result.astro.sunrise;
      let sunset = result.astro.sunset;

      addDailyEvent('sunrise', sunrise, () => {
        atSunrise.forEach(data => data.fn());
        log(EVENT_TYPES.daily_event, ['Executing scheduled sunrise']);
      });
      atSunrise.forEach(data => dailyEvents['sunrise'].children.push(data.description));

      addDailyEvent('sunset', sunset, () => {
        atSunset.forEach(data => data.fn());
        log(EVENT_TYPES.daily_event, ['Executing scheduled sunset']);
      });
      atSunset.forEach(data => dailyEvents['sunset'].children.push(data.description));
    })
    .catch((err) => {
      log(EVENT_TYPES.error, [err]);
    })
}

export function getDailyEvents() {
  return Object.keys(dailyEvents).map((key) => {
    let event = dailyEvents[key];
    let eventData = {
      time: moment(event.time, 'HH:mm:ss').format('hh:mm A'),
      name: key,
      description: event.description,
      children: event.children
    };
    return eventData
  });
}

export function addHoursToTimestamp(timestamp: Date, hours: number): Date {
  return addMinutesToTimestamp(timestamp, hours * 60);
}

export function addMinutesToTimestamp(timestamp: Date, minutes: number): Date {
  return addSecondsToTimestamp(timestamp, minutes * 60);
}

export function addSecondsToTimestamp(timestamp: Date, seconds: number): Date {
  return new Date(timestamp.getTime() + (seconds * 1000));
}

function cleanup() {
  dailyEvents = {
    sunrise: {},
    sunset: {}
  };

  // Natural reset of manual overrides (docs/EFFECTS_DYNAMIC.md §8): a user's
  // manual control "wins" for the rest of the day, then automations resume the next day.
  // Without this the lock — which dynamic effects respect — would be permanent.
  let released = 0;
  nodes.forEach((node) => {
    if (node.releaseManual()) released++;
  });
  if (released > 0) {
    log(EVENT_TYPES.daily_event, [`Released ${released} manual lock(s) — automations resume`]);
  }
}

export function getSunsetTimeStamp() {
  return dailyEvents['sunset'].time;
}

export function isPastSunset() {
  let now = new Date().getTime();
  let sunset = dailyEvents['sunset'].time;
  if (sunset) {
    return now >= sunset;
  }
  return null;
}
