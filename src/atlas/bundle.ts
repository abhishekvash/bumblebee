/**
 * Local filesystem bundle reader/writer (`features/*.md` + `glossary.yml`) for laptop bootstrap & CLI pull/push.
 */
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { errorCode, errorMessage } from "../core/errors.ts";
import {
	type AtlasBundle,
	FeaturePageSchema,
	type GlossaryEntry,
	parseFeatureMarkdownWithMeta,
	parseGlossaryYaml,
	serializeFeatureMarkdown,
	serializeGlossaryYaml,
	validateBundle,
} from "./schema.ts";

export type LocalBundleReadResult = {
	readonly bundle: AtlasBundle;
	readonly explicitRevisions: Record<string, number>;
	readonly errors: string[];
	readonly warnings: string[];
};

export async function readLocalBundle(dir: string): Promise<LocalBundleReadResult> {
	const errors: string[] = [];
	const featuresDir = join(dir, "features");
	const features: AtlasBundle["features"][number][] = [];
	const explicitRevisions: Record<string, number> = {};
	if (existsSync(featuresDir)) {
		const files = (await fs.readdir(featuresDir)).filter((f) => f.endsWith(".md")).sort();
		for (const file of files) {
			const full = join(featuresDir, file);
			try {
				const raw = await fs.readFile(full, "utf8");
				const { page, hasExplicitRevision } = parseFeatureMarkdownWithMeta(raw);
				const expectedName = `${page.slug}.md`;
				if (file !== expectedName) {
					errors.push(`${full}: filename "${file}" does not match frontmatter slug "${page.slug}"`);
					continue;
				}
				const rechecked = FeaturePageSchema.safeParse(page);
				if (!rechecked.success) {
					errors.push(`${full}: ${rechecked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
					continue;
				}
				features.push(page);
				explicitRevisions[page.slug] = hasExplicitRevision ? page.revision : 0;
			} catch (e: unknown) {
				errors.push(`${full}: ${errorMessage(e)}`);
			}
		}
	} else {
		errors.push(`${featuresDir}: missing features/ directory`);
	}

	let glossary: GlossaryEntry[] = [];
	const glossaryPath = join(dir, "glossary.yml");
	try {
		const rawGlossary = await fs.readFile(glossaryPath, "utf8");
		glossary = parseGlossaryYaml(rawGlossary);
	} catch (e: unknown) {
		if (errorCode(e) !== "ENOENT") errors.push(`${glossaryPath}: ${errorMessage(e)}`);
	}

	const bundle: AtlasBundle = { version: 1, features, glossary };
	const checked = validateBundle(bundle);
	return {
		bundle,
		explicitRevisions,
		errors: [...errors, ...checked.errors],
		warnings: checked.warnings,
	};
}

export async function writeLocalBundle(dir: string, bundle: AtlasBundle): Promise<void> {
	const featuresDir = join(dir, "features");
	await fs.mkdir(featuresDir, { recursive: true });
	const expectedFiles = new Set(bundle.features.map((f) => `${f.slug}.md`));
	for (const existing of await fs.readdir(featuresDir).catch((): string[] => [])) {
		if (existing.endsWith(".md") && !expectedFiles.has(existing)) {
			await fs.rm(join(featuresDir, existing), { force: true });
		}
	}
	for (const f of [...bundle.features].sort((a, b) => a.slug.localeCompare(b.slug))) {
		await fs.writeFile(join(featuresDir, `${f.slug}.md`), serializeFeatureMarkdown(f), "utf8");
	}
	await fs.writeFile(join(dir, "glossary.yml"), serializeGlossaryYaml(bundle.glossary), "utf8");
}
