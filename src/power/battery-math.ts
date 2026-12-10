/** The small sums the battery report is made of. */
export const HOUR = 3_600_000;

export const round = (value: number, decimals = 1) => Math.round(value * 10 ** decimals) / 10 ** decimals;
export const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
export const localDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
