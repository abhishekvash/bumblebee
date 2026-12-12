/** Clock time for people: `14:30 UTC` (server) or the local `14:30` (CLI/TUI), with the date when it isn't today. */
export function clockTime(at: number, opts: { timeZone?: "UTC" | "local"; now?: number } = {}): string {
	const local = opts.timeZone === "local";
	const tz = local ? undefined : "UTC";
	const d = new Date(at);
	const today = new Date(opts.now ?? Date.now());
	const day = (x: Date) => x.toLocaleDateString("en-CA", tz ? { timeZone: tz } : {});
	const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(tz ? { timeZone: tz } : {}) });
	return `${day(d) === day(today) ? "" : `${day(d)} `}${time}${local ? "" : " UTC"}`;
}
