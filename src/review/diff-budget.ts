/**
 * Fit a unified diff into a character budget without silently cutting it: whole per-file sections are kept in order
 * (smallest first when it doesn't all fit, so more files are seen in full), and every file left out is listed with an
 * instruction to read it with the tools. Nothing disappears without the model being told.
 */
export type FittedDiff = { text: string; omitted: string[] };

function sections(diff: string): { path: string; text: string }[] {
	const out: { path: string; text: string }[] = [];
	for (const part of diff.split(/^(?=diff --git )/m)) {
		if (!part.trim()) continue;
		const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);
		out.push({ path: m?.[2] ?? m?.[1] ?? "?", text: part });
	}
	return out;
}

export function fitDiff(diff: string, budget: number): FittedDiff {
	if (diff.length <= budget) return { text: diff, omitted: [] };
	const secs = sections(diff);
	const keep = new Set<string>();
	let used = 0;
	for (const s of [...secs].sort((a, b) => a.text.length - b.text.length)) {
		if (used + s.text.length > budget * 0.95) continue;
		keep.add(s.path);
		used += s.text.length;
	}
	const omitted = secs.filter((s) => !keep.has(s.path)).map((s) => s.path);
	const text = secs
		.filter((s) => keep.has(s.path))
		.map((s) => s.text)
		.join("");
	return {
		text: `${text}\n[${omitted.length} changed file(s) are not shown here because the diff is too large. They are part of this review: read them with read_file (and git context via grep) before concluding: ${omitted.join(", ")}]`,
		omitted,
	};
}
