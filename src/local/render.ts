/**
 * A local review's report as text for a terminal, markdown for a file, or JSON for tools. Nothing here talks about
 * pushing or commenting: a local review's next step is to fix and run it again.
 */
import { extLabel } from "../core/files.ts";
import { redactSecrets } from "../core/redact.ts";
import { type FunnelRow, plainText } from "../review/render.ts";
import type { LocalFinding, LocalReport } from "./review.ts";

export type LocalFormat = "text" | "md" | "json";

const BANDS: Record<number, string> = { 1: "🔴", 2: "🟠", 3: "🟡", 4: "🟢", 5: "✅" };

export function renderLocal(r: LocalReport, format: LocalFormat): string {
	// the report is redacted when it's built; this is the backstop for anything that reaches the output another way
	return redactSecrets(render(r, format));
}

function render(r: LocalReport, format: LocalFormat): string {
	if (format === "json") return `${JSON.stringify(r, null, 2)}\n`;
	const md = format === "md";
	const h = (t: string) => (md ? `## ${t}` : t.toUpperCase());
	const code = (t: string) => (md ? `\`${t}\`` : t);
	const out: string[] = [];
	const short = (s: string) => s.slice(0, 7);
	out.push(
		md
			? `# Bumblebee review: ${code(r.head.ref)} (${short(r.head.sha)}) against ${code(r.base.ref)} (${short(r.base.sha)})`
			: `Bumblebee review: ${r.head.ref} (${short(r.head.sha)}) against ${r.base.ref} (${short(r.base.sha)})`,
		`${r.files} file(s)${r.fileKinds?.length ? ` (${r.fileKinds.map((k) => `${k.count} ${k.label}`).join(" · ")})` : ""} · ${r.plan.units} unit(s) · ${r.plan.lines} line(s)${r.plan.size !== "normal" ? ` · size: ${r.plan.size}` : ""}`,
		"",
	);

	const gateOk = r.gate.conclusion === "success";
	out.push(
		`${md ? "**Merge gate:**" : "Merge gate:"} ${gateOk ? "✅ passed" : r.gate.conclusion === "neutral" ? "➖ neutral" : "❌ failed"}`,
	);
	for (const why of r.gate.reasons) out.push(`  - ${why}`);
	out.push(
		`${md ? "**Merge Confidence:**" : "Merge Confidence:"} ${BANDS[r.confidence.band] ?? ""} ${r.confidence.band}/5, ${r.confidence.headline}`,
		`  ${r.confidence.reason}`,
	);
	// once: the score's reason may already say it
	if (!r.aiCoverage.full && !r.confidence.reason.startsWith("Not fully reviewed"))
		out.push(`  Not fully reviewed: ${r.aiCoverage.reasons.join("; ")}.`);
	out.push("");

	const blocking = r.gate.blocking;
	if (blocking.length) {
		out.push(h(`Blocking (${blocking.length})`));
		for (const b of blocking) out.push(`  ${code(b.path)}  ${b.title}  [${b.tool}]`);
		out.push("");
	}
	const fix = r.fix;
	out.push(h(`Fix before merge (${fix.length})`));
	if (!fix.length) out.push("  Nothing.");
	for (const f of fix) out.push(...finding(f, md));
	out.push("");

	const also = r.alsoOpen ?? [];
	if (also.length) {
		out.push(h(`Low, not scored (${also.length})`));
		for (const f of also) out.push(finding(f, md)[0] ?? "");
		out.push("");
	}

	const fs = r.funnel;
	if (fs) {
		if (fs.review.length) {
			out.push(h(`Worth a look (${fs.review.length})`));
			for (const row of fs.review) out.push(rowLine(row, md));
			out.push("");
		}
		const quiet = [
			fs.minor.length ? `${fs.minor.length} minor` : "",
			fs.unchecked.length ? `${fs.unchecked.length} unchecked` : "",
			fs.refuted.length ? `${fs.refuted.length} refuted by the verifier` : "",
			fs.merged ? `${fs.merged} merged as duplicates` : "",
		].filter(Boolean);
		if (quiet.length) out.push(`Also: ${quiet.join(" · ")} (see --format json).`, "");
	}

	if (r.humanTriggers.length) {
		out.push(h("Needs a human"));
		for (const t of r.humanTriggers) {
			if (t.kind === "codeowners" && t.owners) {
				// who, and what to look at: topics, not a file dump
				const topics = t.topics?.length ? t.topics : [`${t.paths.length} file(s)`];
				out.push(
					`  ${t.owners.join(", ")}: ${plainText(topics.slice(0, 6).join(", "))}${topics.length > 6 ? `, +${topics.length - 6} more` : ""}`,
				);
				continue;
			}
			out.push(
				`  ${t.label}${t.paths.length ? `: ${t.paths.slice(0, 8).join(", ")}${t.paths.length > 8 ? ", …" : ""}` : t.detail ? `: ${t.detail}` : ""}`,
			);
		}
		out.push("");
	}

	out.push(h("How it was reviewed"));
	for (const s of r.scans)
		out.push(
			`  ${s.scanner}${s.security ? " (security)" : ""}: ${s.completion}${s.findings ? `, ${s.findings} finding(s)` : ""}${s.completion !== "ok" && s.detail ? `: ${s.detail}` : ""}`,
		);
	out.push(
		`  AI: ${r.ai.status}${r.ai.detail ? ` (${r.ai.detail})` : ""}${r.ai.models.length ? `; ${r.ai.models.join(", ")}` : ""}${r.ai.tokens ? `; ${r.ai.tokens} tokens` : ""}${r.ai.usd >= 0.01 ? `; $${r.ai.usd.toFixed(2)} billed to API keys (all models)` : ""}`,
	);
	const t = r.measured?.timings;
	if (t?.stages.length) {
		const min = (ms: number) => Math.round(ms / 60_000);
		const spans = t.stages
			// a stage with nothing to do (no focused checks configured) is noise
			.filter((s) => s.startMs !== undefined && s.state !== "cached" && (s.jobs > 0 || s.name === "ocr"))
			.map((s) => `${s.name} ${min(s.startMs ?? 0)}–${min(s.endMs ?? t.totalMs)}m`);
		const paused = t.pauses.reduce((n, p) => n + p.ms, 0);
		out.push(
			`  Time: ${min(t.totalMs)}m of AI review${spans.length ? ` (${spans.join(" · ")})` : ""}${paused >= 60_000 ? `; ${min(paused)}m paused for rate limits` : ""}`,
		);
	}
	const vf = r.measured?.verifier;
	if (vf?.chunks) {
		const shy = vf.invalidConfirmations + vf.invalidRefutations;
		out.push(
			`  Verifier: ${vf.claims} claim(s) in ${vf.chunks} chunk(s)${vf.reruns ? `, ${vf.reruns} rerun` : ""}${vf.failedChunks ? `, ${vf.failedChunks} failed` : ""}${shy ? `; ${shy} verdict(s) quoted no code from a related file, so they count as unverified` : ""}`,
		);
	}
	if (r.design && r.design.status !== "disabled")
		out.push(`  Design review: ${r.design.status}${r.design.detail ? ` (${r.design.detail})` : ""}`);
	for (const g of r.gaps)
		out.push(
			`  ${g.stage} didn't read ${g.paths.length} file(s) (${g.paths.slice(0, 5).join(", ")}${g.paths.length > 5 ? `, +${g.paths.length - 5} more` : ""}): ${g.reason.replace(/\s+/g, " ").slice(0, 240)}`,
		);
	const sk = r.ocrSkipped;
	if (sk?.paths.length) {
		const unread = sk.paths.filter((p) => !sk.hunterRead.includes(p));
		out.push(
			`  OCR doesn't read ${sk.paths.length} of the changed code file(s) (${exts(sk.paths)}); the Opus hunter covers them: ${unread.length ? `read ${sk.hunterRead.length}, missed ${unread.slice(0, 5).join(", ")}${unread.length > 5 ? `, +${unread.length - 5} more` : ""}` : "read all of them"}`,
		);
	}
	if (r.plan.skipped.length) out.push(`  Not reviewed (generated, lock or excluded): ${r.plan.skipped.length} file(s)`);
	for (const e of r.configErrors) out.push(`  config: ${e}`);
	if (r.problems.length) {
		out.push("", h("Setup"));
		for (const p of r.problems) out.push(`  ${p.what}. Fix: ${p.fix}.`);
	}
	if (r.design?.markdown && md) out.push("", "## Design review", "", r.design.markdown);
	return `${out.join("\n")}\n`;
}

/** ".txt ×5, .svg ×2" */
function exts(paths: readonly string[]): string {
	const n = new Map<string, number>();
	for (const p of paths) {
		const e = extLabel(p);
		n.set(e, (n.get(e) ?? 0) + 1);
	}
	return [...n].map(([e, k]) => `${e} ×${k}`).join(", ");
}

/** "AI review (Sol, verified by Opus)" → "Sol → Opus ✓": who found it, and who checked it. */
function shortSource(source: string, verified: boolean, deterministic = false): string {
	const s = source.replace(/^AI review \((.*)\)$/, "$1").replace(/, verified by (\w+)/, " → $1");
	// a scanner's or an ast-grep check's finding has nothing to verify
	if (deterministic) return s;
	return verified ? `${s} ✓` : `${s}, not verified`;
}

function finding(f: LocalFinding, md: boolean): string[] {
	const tags = [shortSource(f.source, f.verified, f.deterministic), f.blocking ? "blocking" : ""]
		.filter(Boolean)
		.join(", ");
	const where = `${f.path}:${f.line}${f.endLine > f.line ? `-${f.endLine}` : ""}`;
	const head = md
		? `- **${f.severity}** \`${where}\` ${f.title} _(${tags})_`
		: `  ${f.severity.padEnd(8)} ${where}  ${f.title}  [${tags}]`;
	const body = f.body
		.trim()
		.split("\n")
		.filter((l) => l.trim())
		.slice(0, md ? 12 : 4)
		.map((l) => (md ? `  ${l}` : `           ${l}`));
	return [head, ...body];
}

function rowLine(r: FunnelRow, md: boolean): string {
	const tags = [
		r.note ? r.source.replace(/, verified by (\w+)/, " → $1") : shortSource(r.source, !!r.verified, r.deterministic),
		r.note ?? "",
	]
		.filter(Boolean)
		.join(", ");
	return md
		? `- **${r.severity}** \`${r.path}:${r.line}\` ${r.title} _(${tags})_`
		: `  ${r.severity.padEnd(8)} ${r.path}:${r.line}  ${r.title}  [${tags}]`;
}
