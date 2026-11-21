/**
 * Lazy runtime tunables read per call from environment variables (never imported by `cli.ts`, and never memoized so
 * tests and runtime overrides work without import-order coupling).
 */

/**
 * An integer setting from the environment. NaN, a fraction, or a value below `min` falls back to the default; 0 is
 * accepted only where it means "off" (`zeroOff`).
 */
export function envInt(name: string, def: number, min = 1, zeroOff = false): number {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return def;
	const n = Number(raw);
	if (!Number.isInteger(n)) return def;
	if (n === 0 && zeroOff) return 0;
	return n >= min ? n : def;
}
