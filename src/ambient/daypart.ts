/**
 * Day-part classification — pure function of the clock, shared by GET /state (the `dayPart` field
 * the reader reads) and speak-gain.ts (the night-boost cap). Pulled out of state-routes.ts so both
 * call sites read the SAME source instead of drifting: state-routes.ts imports speak-gain.ts (for
 * the per-zone gain), so speak-gain.ts importing dayPart back out of state-routes.ts would be a
 * circular import — this tiny shared module is the fix.
 */
export type DayPart = "morning" | "afternoon" | "evening" | "night";

export function dayPart(date: Date): DayPart {
  const hour = date.getHours();
  if (hour < 6) return "night";
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  if (hour < 22) return "evening";
  return "night";
}
