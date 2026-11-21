/**
 * Generic prompt helpers shared by all agents (reviews and conversational replies).
 */

export function untrusted(label: string, text: string): string {
	// every `<` that starts an opening or closing untrusted tag (any case, spacing, attributes, or no `>` at all) is
	// escaped, so data can neither end the block early nor open a fake nested one
	const safe = text.replace(/<(?=\s*\/?\s*untrusted\b)/gi, "&lt;");
	return `<untrusted source="${label.replace(/["<>]/g, "_")}">\n${safe}\n</untrusted>`;
}
