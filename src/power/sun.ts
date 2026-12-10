/**
 * Sunrise and sunset for a date at a place, worked out on the hub (no network): the standard
 * sunrise equation (the one suncalc uses), good to a minute or two. Used by the battery report
 * to tell a battery board's day (the panel charges) from its night (only the cell).
 */
const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;
const J1970 = 2440588;
const J2000 = 2451545;
const J0 = 0.0009;
const OBLIQUITY = RAD * 23.4397;

const toDays = (date: Date) => date.getTime() / DAY_MS - 0.5 + J1970 - J2000;
const fromJulian = (julian: number) => new Date((julian + 0.5 - J1970) * DAY_MS);

/** The sun's rise and set on the day that contains `date`, at `lat`/`lng` (degrees, east positive).
 * Pass the local noon of the day you mean. Null at a place and date where the sun does not cross
 * the horizon (never the case in the house's latitudes). */
export function sunTimes(date: Date, lat: number, lng: number): { rise: Date; set: Date } | null {
  const lw = RAD * -lng;
  const phi = RAD * lat;
  const cycle = Math.round(toDays(date) - J0 - lw / (2 * Math.PI));
  const ds = J0 + lw / (2 * Math.PI) + cycle;
  const meanAnomaly = RAD * (357.5291 + 0.98560028 * ds);
  const equationOfCenter = RAD * (1.9148 * Math.sin(meanAnomaly) + 0.02 * Math.sin(2 * meanAnomaly) + 0.0003 * Math.sin(3 * meanAnomaly));
  const eclipticLongitude = meanAnomaly + equationOfCenter + RAD * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(OBLIQUITY) * Math.sin(eclipticLongitude));
  const transit = (approx: number) => J2000 + approx + 0.0053 * Math.sin(meanAnomaly) - 0.0069 * Math.sin(2 * eclipticLongitude);
  const cosW = (Math.sin(-0.833 * RAD) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (cosW < -1 || cosW > 1) return null;
  const hourAngle = Math.acos(cosW);
  const noon = transit(ds);
  const set = transit(J0 + (hourAngle + lw) / (2 * Math.PI) + cycle);
  return { rise: fromJulian(noon - (set - noon)), set: fromJulian(set) };
}
