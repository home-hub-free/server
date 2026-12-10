/** A node's operational ranges: the hours of the day in which automations may drive it. */
import { dailyEvents } from "../handlers/daily-events.handler";

/** `HH:MM` (or `HH`) as today's moment. */
function parseTimeValue(timeValue: string): Date {
  const now = new Date();
  const [hour, minute] = timeValue.split(":");
  now.setHours(parseInt(hour));
  now.setMinutes(minute != null ? parseInt(minute) : 0);
  now.setSeconds(0);
  return now;
}

/** One end of a range as today's moment: an hour, or today's sunrise or sunset. */
function parseRange(value: string): number {
  const { sunrise, sunset } = dailyEvents;
  switch (value) {
    case "sunrise":
      return (sunrise.time && sunrise.time.getTime()) || new Date().getTime();
    case "sunset":
      return (sunset.time && sunset.time.getTime()) || new Date().getTime();
    default:
      return parseTimeValue(value).getTime();
  }
}

/** True when now falls inside one of the ranges (`from-to`), or there are none. */
export function withinOperationalRanges(operationalRanges: string[]): boolean {
  if (operationalRanges.length === 0) return true;
  const now = new Date().getTime();
  return operationalRanges.some((range) => {
    const [from, to] = range.split("-");
    return now >= parseRange(from) && now <= parseRange(to);
  });
}
