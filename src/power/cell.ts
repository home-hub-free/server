/**
 * A one-cell Li-ion's charge from its resting voltage: the same curve as the sensor node's
 * firmware (`batteryPercent` in devices/sensor-node/src/main.cpp), so the hub's percentages
 * match the ones the board declares. Change both together.
 */
const CURVE: [number, number][] = [
  [4150, 100], [4050, 90], [3950, 80], [3870, 70], [3820, 60], [3790, 50],
  [3770, 40], [3740, 30], [3700, 20], [3620, 10], [3300, 0],
];

/** Below this the firmware keeps the radio off until the cell is back at 3.5 V (LOW_CELL_MV). */
export const CELL_FLOOR_MV = 3400;
/** At or above this the cell is full and the charger stops: a day's sun past it is not counted. */
export const CELL_FULL_MV = 4150;

export function percentOf(mv: number): number {
  if (mv >= CURVE[0][0]) return 100;
  for (let index = 1; index < CURVE.length; index++) {
    const [millivolts, percent] = CURVE[index];
    if (mv >= millivolts) {
      const [v0, p0] = CURVE[index - 1];
      return percent + ((mv - millivolts) * (p0 - percent)) / (v0 - millivolts);
    }
  }
  return 0;
}
