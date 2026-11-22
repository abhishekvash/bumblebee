/**
 * Narrow an invariant value or throw explicitly (preferred over `!` non-null assertions or silent `?? ""` fallbacks).
 */
export function must<T>(value: T | null | undefined, message = "expected value to be defined"): T {
	if (value === null || value === undefined) throw new Error(message);
	return value;
}
