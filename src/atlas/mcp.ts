/**
 * Dedicated proxy-agnostic Streamable HTTP MCP server + bundle sync/audit API for Bumblebee Atlas.
 * Mounted ONLY on `BB_MCP_HOST:BB_MCP_PORT` (never on the public webhook port).
 *
 * Supports dual MCP handshakes (`initialize` for 2025-03-26/06-18/11-25 and `server/discover` for 2026-07-28),
 * enforces `Content-Type: application/json` and `Origin` checks against browser CSRF/DNS-rebinding, and
 * validates inputs with Zod v4 (`z.toJSONSchema` with `io: "input"`).
 */
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { ATLAS_DEFAULTS } from "../config/constants.ts";
import {
	AppError,
	errorMessage,
	ForbiddenError,
	isExpectedError,
	isRecord,
	NotFoundError,
	serializeError,
	ValidationError,
} from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { log } from "../log.ts";
import { captureError } from "../sentry.ts";
import type { AtlasQueryService } from "./query.ts";
import {
	type AtlasBundle,
	AtlasBundleSchema,
	AtlasPathSchema,
	FeatureKindSchema,
	GlossaryRefSchema,
	PinnedNoteSchema,
	RepoNameSchema,
	SlugSchema,
	toAtlasBundle,
	toGlossaryRef,
	validateBundle,
} from "./schema.ts";
import { type AtlasStore, RevertConflictError, RevisionConflictError } from "./store.ts";

export type AtlasHttpDeps = {
	readonly store: AtlasStore;
	readonly query: AtlasQueryService;
	readonly allowedOrigins: readonly string[];
	readonly allowedHosts?: readonly string[];
	readonly userHeader?: string;
	readonly isPaused?: () => boolean;
	readonly isRepoOptedOut?: (repo: string) => Promise<boolean>;
	readonly checkRepoSha?: (
		repo: string,
		sha: string,
	) => Promise<{ known: boolean; reachable: boolean; behindCursor: boolean }>;
	readonly triggerRefresh?: (repo: string) => Promise<{ queued: boolean; cooldownUntil?: number }>;
};

const SUPPORTED_VERSIONS = new Set(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]);
const DEFAULT_NEGOTIATED_VERSION = "2025-11-25";
const DEFAULT_UNSPECIFIED_PROTOCOL = "2025-03-26";

function extractHostname(rawHost: string): string {
	const h = rawHost.trim().toLowerCase();
	if (h.startsWith("[")) {
		const end = h.indexOf("]");
		return end >= 0 ? h.slice(0, end + 1) : h;
	}
	const colon = h.indexOf(":");
	return colon >= 0 ? h.slice(0, colon) : h;
}

function buildAllowedHosts(deps: AtlasHttpDeps): Set<string> {
	const hosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "bumblebee"]);
	for (const origin of deps.allowedOrigins) {
		try {
			const hn = new URL(origin).hostname.toLowerCase();
			if (hn) {
				hosts.add(hn);
				if (hn.startsWith("[") && hn.endsWith("]")) hosts.add(hn.slice(1, -1));
			}
		} catch {
			/* skip malformed origin entries */
		}
	}
	for (const raw of deps.allowedHosts ?? []) {
		const hn = extractHostname(raw);
		if (!hn) continue;
		hosts.add(hn);
		if (hn === "::1") hosts.add("[::1]");
		if (hn === "[::1]") hosts.add("::1");
	}
	return hosts;
}

const JsonRpcIdSchema = z.union([z.string(), z.number(), z.null()]);
const JsonRpcRequestSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: JsonRpcIdSchema.optional(),
	method: z.string().min(1),
	params: z.unknown().optional(),
});

function rpcResult(id: string | number | null, result: unknown) {
	return { jsonrpc: "2.0" as const, id, result };
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown) {
	return {
		jsonrpc: "2.0" as const,
		id,
		error: { code, message, ...(data !== undefined ? { data } : {}) },
	};
}

function toMcpInputSchema(schema: z.ZodTypeAny): Record<string, unknown> {
	const raw = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
	if (!isRecord(raw)) return { type: "object" };
	const { $schema: _s, ...rest } = raw;
	return rest;
}

const textResult = (text: string, isError = false) => ({
	content: [{ type: "text" as const, text }],
	...(isError ? { isError: true } : {}),
});

type McpToolDef<S extends z.ZodTypeAny = z.ZodTypeAny> = {
	readonly name: string;
	readonly description: string;
	readonly schema: S;
	readonly run: (
		args: z.infer<S>,
		actor: string,
	) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;
};

function defineMcpTool<S extends z.ZodTypeAny>(def: McpToolDef<S>): McpToolDef {
	return def;
}

const REFERENCE_HEADER =
	"Atlas reference data (verify against live code in the repository before relying on exact line details).";

function buildTools(deps: AtlasHttpDeps): McpToolDef[] {
	const checkNotOptedOut = async (repos: readonly string[]) => {
		if (!deps.isRepoOptedOut) return;
		for (const r of repos) {
			if (await deps.isRepoOptedOut(r)) {
				throw new ForbiddenError(`Repository "${r}" has opted out of Atlas in .bumblebee/config.yml.`);
			}
		}
	};

	const reconcileSha = async (
		repo: string,
		verifiedSha: string | undefined,
	): Promise<{ stale: boolean; note?: string }> => {
		if (!verifiedSha || !deps.checkRepoSha) return { stale: false };
		const st = await deps.checkRepoSha(repo, verifiedSha).catch(() => ({
			known: false,
			reachable: true,
			behindCursor: false,
		}));
		if (!st.known) return { stale: false };
		if (!st.reachable) {
			return {
				stale: true,
				note: `${repo}: verifiedSha ${verifiedSha.slice(0, 7)} is not on default branch; slice marked stale`,
			};
		}
		if (st.behindCursor) {
			await deps.triggerRefresh?.(repo).catch(() => undefined);
			return {
				stale: true,
				note: `${repo}: verifiedSha ${verifiedSha.slice(0, 7)} is behind default cursor; queued catch-up refresh`,
			};
		}
		return { stale: false };
	};

	return [
		defineMcpTool({
			name: "atlas_list",
			description: "List product features and domain subsystems tracked in Bumblebee Atlas.",
			schema: z.object({
				repo: RepoNameSchema.optional(),
				kind: FeatureKindSchema.optional(),
				tag: z.string().min(1).max(64).optional(),
				staleOnly: z.boolean().optional(),
			}),
			run: async (args) => {
				const items = await deps.query.list({
					...(args.repo ? { repo: args.repo } : {}),
					...(args.kind ? { kind: args.kind } : {}),
					...(args.tag ? { tag: args.tag } : {}),
					...(args.staleOnly ? { staleOnly: args.staleOnly } : {}),
				});
				return textResult(
					`${REFERENCE_HEADER}\n\n${JSON.stringify({ count: items.length, features: items }, null, 2)}`,
				);
			},
		}),

		defineMcpTool({
			name: "atlas_get",
			description:
				"Read a full Atlas feature/subsystem page by slug, including flows, invariants, pinned notes, code slices, and dependents.",
			schema: z.object({ slug: SlugSchema }),
			run: async (args) => {
				const detail = await deps.query.get(args.slug);
				if (!detail) return textResult(`Feature "${args.slug}" not found.`, true);
				return textResult(`${REFERENCE_HEADER}\n\n${JSON.stringify(detail, null, 2)}`);
			},
		}),

		defineMcpTool({
			name: "atlas_search",
			description: "Search Atlas feature pages and the domain glossary across all enrolled repositories.",
			schema: z.object({
				query: z.string().trim().min(1).max(300),
				repo: RepoNameSchema.optional(),
				kind: FeatureKindSchema.optional(),
				limit: z.number().int().min(1).max(30).default(10),
			}),
			run: async (args) => {
				const res = await deps.query.search(args.query, {
					...(args.repo ? { repo: args.repo } : {}),
					...(args.kind ? { kind: args.kind } : {}),
					limit: args.limit,
				});
				return textResult(`${REFERENCE_HEADER}\n\n${JSON.stringify(res, null, 2)}`);
			},
		}),

		defineMcpTool({
			name: "atlas_for_paths",
			description:
				"Look up which features, business invariants, cross-repo slices, glossary terms, and blast radius apply to a list of repo file paths.",
			schema: z.object({
				repo: RepoNameSchema,
				paths: z.array(AtlasPathSchema).min(1).max(100),
			}),
			run: async (args) => {
				const res = await deps.query.forPaths(args.repo, args.paths);
				return textResult(
					`${res.markdown}\n\n\`\`\`json\n${JSON.stringify({ matches: res.matches.map((m) => ({ slug: m.page.slug, revision: m.page.revision, matchedPaths: m.matchedPaths, otherRepos: Object.keys(m.otherRepos), usedBy: m.usedBy })), blastRadius: res.blastRadius }, null, 2)}\n\`\`\``,
				);
			},
		}),

		defineMcpTool({
			name: "atlas_blast_radius",
			description:
				"Compute static import dependents (1-4 hops) for paths in a repository, grouped by Atlas feature plus cross-repo links.",
			schema: z.object({
				repo: RepoNameSchema,
				paths: z.array(AtlasPathSchema).min(1).max(100),
				depth: z.number().int().min(1).max(4).default(2),
			}),
			run: async (args) => {
				const res = await deps.query.blastRadius(args.repo, args.paths, args.depth);
				return textResult(`${REFERENCE_HEADER}\n\n${JSON.stringify(res, null, 2)}`);
			},
		}),

		defineMcpTool({
			name: "atlas_glossary",
			description: "Query domain terms, aliases, meanings, and code references in the Atlas glossary.",
			schema: z.object({
				query: z.string().trim().min(1).max(200).optional(),
				repo: RepoNameSchema.optional(),
				feature: SlugSchema.optional(),
				limit: z.number().int().min(1).max(50).default(25),
			}),
			run: async (args) => {
				const terms = await deps.query.glossary({
					...(args.query ? { query: args.query } : {}),
					...(args.repo ? { repo: args.repo } : {}),
					...(args.feature ? { feature: args.feature } : {}),
					limit: args.limit,
				});
				return textResult(`${REFERENCE_HEADER}\n\n${JSON.stringify({ count: terms.length, terms }, null, 2)}`);
			},
		}),

		defineMcpTool({
			name: "atlas_pin_note",
			description:
				"Pin an immutable human/team invariant note onto an Atlas feature page so automated merge updates never overwrite it.",
			schema: z.object({
				slug: SlugSchema,
				note: z.string().trim().min(1).max(1000),
				author: z.string().trim().min(1).max(120).optional(),
			}),
			run: async (args, actor) => {
				const res = await deps.store.pinNote(args.slug, { text: args.note, author: actor });
				return textResult(JSON.stringify({ slug: res.page.slug, revision: res.page.revision, pin: res.pin }, null, 2));
			},
		}),

		defineMcpTool({
			name: "atlas_unpin_note",
			description: "Remove a pinned note from an Atlas feature page by pin ID.",
			schema: z.object({
				slug: SlugSchema,
				pinId: z.string().trim().min(1).max(64),
				author: z.string().trim().min(1).max(120).optional(),
			}),
			run: async (args, actor) => {
				const res = await deps.store.unpinNote(args.slug, args.pinId, actor);
				return textResult(
					JSON.stringify({ slug: res.page.slug, revision: res.page.revision, removed: res.removed }, null, 2),
				);
			},
		}),

		defineMcpTool({
			name: "atlas_correct",
			description:
				"Correct a feature page (summary/body/repo notes, locking edited top-level fields against automated overwrite) or pin a glossary term.",
			schema: z.object({
				target: z.enum(["feature", "glossary"]),
				slug: SlugSchema.optional(),
				summary: z.string().trim().min(1).max(400).optional(),
				body: z.string().max(12_000).optional(),
				repo: RepoNameSchema.optional(),
				repoNotes: z.string().max(6000).optional(),
				pinNote: z.string().trim().min(1).max(1000).optional(),
				expectedRevision: z.number().int().min(0).optional(),
				force: z.boolean().optional(),
				glossaryEntry: z
					.object({
						term: z.string().trim().min(1).max(120),
						aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
						meaning: z.string().trim().min(1).max(1000),
						features: z.array(SlugSchema).max(20).optional(),
						refs: z.array(GlossaryRefSchema).max(20).optional(),
					})
					.optional(),
				author: z.string().trim().min(1).max(120).optional(),
			}),
			run: async (args, actor) => {
				if (args.target === "glossary") {
					if (!args.glossaryEntry) return textResult("glossaryEntry is required when target is glossary.", true);
					const entries = await deps.store.upsertGlossary(
						[
							{
								term: args.glossaryEntry.term,
								aliases: args.glossaryEntry.aliases ?? [],
								meaning: args.glossaryEntry.meaning,
								features: args.glossaryEntry.features ?? [],
								refs: (args.glossaryEntry.refs ?? []).map(toGlossaryRef),
								pinned: true,
							},
						],
						{ source: "mcp", actor },
					);
					return textResult(JSON.stringify({ ok: true, target: "glossary", totalTerms: entries.length }, null, 2));
				}
				if (!args.slug) return textResult("slug is required when target is feature.", true);
				if (args.repo) await checkNotOptedOut([args.repo]);
				const page = await deps.store.applyCorrection(
					{
						slug: args.slug,
						...(args.summary !== undefined ? { summary: args.summary } : {}),
						...(args.body !== undefined ? { body: args.body } : {}),
						...(args.repo !== undefined ? { repo: args.repo } : {}),
						...(args.repoNotes !== undefined ? { repoNotes: args.repoNotes } : {}),
						...(args.pinNote !== undefined ? { pinNote: args.pinNote } : {}),
						...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
						...(args.force !== undefined ? { force: args.force } : {}),
					},
					actor,
				);
				return textResult(
					JSON.stringify(
						{ ok: true, slug: page.slug, revision: page.revision, lockedFields: page.lockedFields },
						null,
						2,
					),
				);
			},
		}),

		defineMcpTool({
			name: "atlas_refresh",
			description:
				"Queue an Atlas default-branch refresh for a repository or all participating repos of a feature slug.",
			schema: z.object({
				repo: RepoNameSchema.optional(),
				slug: SlugSchema.optional(),
			}),
			run: async (args) => {
				if (deps.isPaused?.()) {
					return textResult(
						"Bumblebee is currently paused (BB_PAUSED=1); manual Atlas refreshes will not run until resumed.",
						true,
					);
				}
				if (!args.repo && !args.slug) return textResult("Provide either repo or slug.", true);
				if (!deps.triggerRefresh) return textResult("Refresh scheduling is unavailable in this mode.", true);
				let targets: string[] = [];
				if (args.repo) targets = [args.repo];
				else if (args.slug) {
					const f = await deps.store.getFeature(args.slug);
					if (!f) return textResult(`Feature "${args.slug}" not found.`, true);
					targets = Object.keys(f.repos);
				}
				if (targets.length === 0) return textResult("No target repositories found for refresh.", true);
				await checkNotOptedOut(targets);
				const outcomes: Record<string, unknown> = {};
				for (const r of targets) outcomes[r] = await deps.triggerRefresh(r);
				return textResult(JSON.stringify({ ok: true, outcomes }, null, 2));
			},
		}),

		defineMcpTool({
			name: "atlas_upsert_feature",
			description:
				"Create or update an Atlas feature/subsystem page (typically from laptop synthesis). Preserves existing server pins unless replacePins=true.",
			schema: z.object({
				slug: SlugSchema,
				title: z.string().trim().min(1).max(120),
				summary: z.string().trim().min(1).max(400),
				kind: FeatureKindSchema.default("product"),
				tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
				dependsOn: z.array(SlugSchema).max(30).optional(),
				repos: z.record(
					RepoNameSchema,
					z.object({
						paths: z.array(AtlasPathSchema).max(100),
						symbols: z.array(z.string().trim().min(1).max(200)).max(60).optional(),
						notes: z.string().max(6000).optional(),
						verifiedSha: z.string().trim().min(1).max(80).optional(),
					}),
				),
				body: z.string().max(12_000),
				pinned: z.array(PinnedNoteSchema).max(50).optional(),
				expectedRevision: z.number().int().min(0).optional(),
				force: z.boolean().optional(),
				replacePins: z.boolean().optional(),
				replaceRepos: z.boolean().optional(),
				removeRepos: z.array(RepoNameSchema).max(50).optional(),
				author: z.string().trim().min(1).max(120).optional(),
			}),
			run: async (args, actor) => {
				const repoNames = Object.keys(args.repos);
				await checkNotOptedOut(repoNames);
				const notes: string[] = [];
				const reposOut: Record<
					string,
					{ paths: string[]; symbols?: string[]; notes?: string; verifiedSha?: string; stale?: boolean }
				> = {};
				for (const [repo, s] of Object.entries(args.repos)) {
					const check = await reconcileSha(repo, s.verifiedSha);
					if (check.note) notes.push(check.note);
					reposOut[repo] = {
						paths: s.paths,
						...(s.symbols ? { symbols: s.symbols } : {}),
						...(s.notes !== undefined ? { notes: s.notes } : {}),
						...(s.verifiedSha !== undefined ? { verifiedSha: s.verifiedSha } : {}),
						...(check.stale ? { stale: true } : {}),
					};
				}
				const page = await deps.store.upsertFeature(
					{
						slug: args.slug,
						title: args.title,
						summary: args.summary,
						kind: args.kind,
						...(args.tags ? { tags: args.tags } : {}),
						...(args.dependsOn ? { dependsOn: args.dependsOn } : {}),
						repos: reposOut,
						...(args.pinned ? { pinned: args.pinned } : {}),
						body: args.body,
					},
					{
						source: "mcp",
						actor,
						...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
						...(args.force !== undefined ? { force: args.force } : {}),
						...(args.replacePins !== undefined ? { replacePins: args.replacePins } : {}),
						...(args.replaceRepos !== undefined ? { replaceRepos: args.replaceRepos } : {}),
						...(args.removeRepos !== undefined ? { removeRepos: args.removeRepos } : {}),
					},
				);
				return textResult(JSON.stringify({ ok: true, slug: page.slug, revision: page.revision, notes }, null, 2));
			},
		}),

		defineMcpTool({
			name: "atlas_upsert_glossary",
			description: "Upsert or delete entries in the Atlas domain glossary.",
			schema: z.object({
				upsert: z
					.array(
						z.object({
							term: z.string().trim().min(1).max(120),
							aliases: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
							meaning: z.string().trim().min(1).max(1000),
							features: z.array(SlugSchema).max(20).optional(),
							refs: z.array(GlossaryRefSchema).max(20).optional(),
							pinned: z.boolean().optional(),
						}),
					)
					.max(50)
					.default([]),
				delete: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
				author: z.string().trim().min(1).max(120).optional(),
			}),
			run: async (args, actor) => {
				const refRepos = args.upsert.flatMap((u) => (u.refs ?? []).map((r) => r.repo));
				await checkNotOptedOut([...new Set(refRepos)]);
				const all = await deps.store.upsertGlossary(
					args.upsert.map((u) => ({
						term: u.term,
						aliases: u.aliases ?? [],
						meaning: u.meaning,
						features: u.features ?? [],
						refs: (u.refs ?? []).map(toGlossaryRef),
						pinned: u.pinned ?? false,
					})),
					{ source: "mcp", actor, deleteTerms: args.delete },
				);
				return textResult(JSON.stringify({ ok: true, totalTerms: all.length }, null, 2));
			},
		}),
	];
}

export function createAtlasHttpApp(deps: AtlasHttpDeps): Hono {
	const app = new Hono();
	const tools = buildTools(deps);
	const toolMap = new Map(tools.map((t) => [t.name, t]));
	const allowedHostSet = buildAllowedHosts(deps);

	const resolveActor = (c: Context, argAuthor?: unknown): string => {
		if (deps.userHeader) {
			const hdr = c.req.header(deps.userHeader)?.trim();
			if (hdr) return hdr.slice(0, 120);
		}
		if (typeof argAuthor === "string" && argAuthor.trim()) return argAuthor.trim().slice(0, 120);
		return "mcp-user";
	};

	app.use("*", async (c, next) => {
		const origin = c.req.header("origin");
		if (origin !== undefined && !deps.allowedOrigins.includes(origin)) {
			return c.json({ error: "origin not allowed" }, 403);
		}
		const rawHost =
			c.req.header("host") ??
			(() => {
				try {
					return new URL(c.req.url).host;
				} catch {
					return "";
				}
			})();
		const hostname = rawHost ? extractHostname(rawHost) : "";
		if (!hostname || !allowedHostSet.has(hostname)) {
			return c.json({ error: "host not allowed" }, 403);
		}
		await next();
		return undefined;
	});

	const guardPost = async (c: Context, next: () => Promise<void>) => {
		const ct = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
		if (ct !== "application/json") {
			return c.json({ error: "Content-Type must be application/json" }, 415);
		}
		await next();
		return undefined;
	};

	app.get("/healthz", async (c) => {
		try {
			const [features, glossary] = await Promise.all([deps.query.list(), deps.query.glossary()]);
			return c.json({
				ok: true,
				features: features.length,
				glossary: glossary.length,
				paused: deps.isPaused?.() ?? false,
			});
		} catch (e: unknown) {
			log.error({ err: serializeError(e) }, "atlas healthz check failed");
			captureError(e, { component: "atlas.mcp", tags: { route: "/healthz" } });
			return c.json({ ok: false, error: "storage unavailable", paused: deps.isPaused?.() ?? false }, 503);
		}
	});

	app.get("/mcp", (c) => c.text("Method Not Allowed", 405));
	app.delete("/mcp", (c) => c.text("Method Not Allowed", 405));

	app.post(
		"/mcp",
		guardPost,
		bodyLimit({
			maxSize: ATLAS_DEFAULTS.mcpBodyMaxBytes,
			onError: (c) => c.json(rpcError(null, -32600, "payload too large"), 413),
		}),
		async (c) => {
			let raw: unknown;
			try {
				raw = await c.req.json();
			} catch {
				return c.json(rpcError(null, -32700, "Parse error"), 400);
			}
			if (Array.isArray(raw)) {
				return c.json(rpcError(null, -32600, "Invalid Request: batch requests are not supported"), 400);
			}
			const parsedReq = JsonRpcRequestSchema.safeParse(raw);
			if (!parsedReq.success) {
				return c.json(rpcError(null, -32600, "Invalid Request"), 400);
			}
			const req = parsedReq.data;
			const id = req.id === undefined ? null : req.id;
			const params = isRecord(req.params) ? req.params : {};

			const hdrVer = c.req.header("mcp-protocol-version")?.trim();
			const metaVer =
				isRecord(params._meta) && typeof params._meta.protocolVersion === "string"
					? params._meta.protocolVersion.trim()
					: undefined;

			if (hdrVer && !SUPPORTED_VERSIONS.has(hdrVer)) {
				return c.json(
					rpcError(id, -32602, "UnsupportedProtocolVersionError", {
						supported: [...SUPPORTED_VERSIONS],
						got: hdrVer,
					}),
					400,
				);
			}
			if (metaVer && !SUPPORTED_VERSIONS.has(metaVer)) {
				return c.json(
					rpcError(id, -32602, "UnsupportedProtocolVersionError", {
						supported: [...SUPPORTED_VERSIONS],
						got: metaVer,
					}),
					400,
				);
			}
			if (req.method !== "initialize" && hdrVer && metaVer && hdrVer !== metaVer) {
				return c.json(
					rpcError(id, -32602, "UnsupportedProtocolVersionError: header and _meta disagree", {
						header: hdrVer,
						meta: metaVer,
					}),
					400,
				);
			}

			const proto = hdrVer ?? metaVer ?? DEFAULT_UNSPECIFIED_PROTOCOL;
			c.header("MCP-Protocol-Version", proto);

			if (req.id === undefined) {
				return c.body(null, 202);
			}

			switch (req.method) {
				case "initialize": {
					const requested = typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : "";
					const negotiated = SUPPORTED_VERSIONS.has(requested) ? requested : DEFAULT_NEGOTIATED_VERSION;
					c.header("MCP-Protocol-Version", negotiated);
					return c.json(
						rpcResult(id, {
							protocolVersion: negotiated,
							capabilities: { tools: {}, resources: {} },
							serverInfo: { name: "bumblebee-atlas", version: "1.0.0" },
						}),
					);
				}

				case "server/discover": {
					c.header("MCP-Protocol-Version", "2026-07-28");
					return c.json(
						rpcResult(id, {
							protocolVersion: "2026-07-28",
							capabilities: { tools: {}, resources: {} },
							serverInfo: { name: "bumblebee-atlas", version: "1.0.0" },
						}),
					);
				}

				case "ping":
					return c.json(rpcResult(id, {}));

				case "tools/list":
					return c.json(
						rpcResult(id, {
							tools: tools.map((t) => ({
								name: t.name,
								description: t.description,
								inputSchema: toMcpInputSchema(t.schema),
							})),
						}),
					);

				case "tools/call": {
					const name = typeof params.name === "string" ? params.name : "";
					if (!name) return c.json(rpcError(id, -32602, "missing tool name"));
					const tool = toolMap.get(name);
					if (!tool) return c.json(rpcError(id, -32602, `Unknown tool: ${name}`));
					const argObj = isRecord(params.arguments)
						? params.arguments
						: params.arguments === undefined
							? {}
							: undefined;
					if (!argObj) return c.json(rpcError(id, -32602, "tool arguments must be an object"));
					const validated = tool.schema.safeParse(argObj);
					if (!validated.success) {
						return c.json(
							rpcError(
								id,
								-32602,
								`Invalid arguments for ${name}: ${validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
							),
						);
					}
					const actor = resolveActor(c, argObj.author);
					try {
						const out = await tool.run(validated.data, actor);
						return c.json(rpcResult(id, out));
					} catch (e: unknown) {
						if (!isExpectedError(e)) {
							log.error({ tool: name, err: serializeError(e) }, "atlas mcp tool failed");
							captureError(e, { component: "atlas.mcp", tags: { tool: name } });
						}
						return c.json(rpcResult(id, textResult(redactSecrets(errorMessage(e)), true)));
					}
				}

				case "resources/list": {
					const features = await deps.query.list();
					return c.json(
						rpcResult(id, {
							resources: [
								{ uri: "atlas://index", name: "Atlas Feature Index", mimeType: "application/json" },
								{ uri: "atlas://glossary", name: "Atlas Domain Glossary", mimeType: "application/json" },
								{ uri: "atlas://suggestions", name: "Pending Feature Suggestions", mimeType: "application/json" },
								...features.map((f) => ({
									uri: `atlas://features/${f.slug}`,
									name: f.title,
									description: f.summary,
									mimeType: "application/json",
								})),
							],
						}),
					);
				}

				case "resources/read": {
					const uri = typeof params.uri === "string" ? params.uri : "";
					if (!uri) return c.json(rpcError(id, -32602, "missing resource uri"));
					if (uri === "atlas://index") {
						const items = await deps.query.list();
						return c.json(
							rpcResult(id, {
								contents: [{ uri, mimeType: "application/json", text: JSON.stringify(items, null, 2) }],
							}),
						);
					}
					if (uri === "atlas://glossary") {
						const terms = await deps.query.glossary({ limit: 200 });
						return c.json(
							rpcResult(id, {
								contents: [{ uri, mimeType: "application/json", text: JSON.stringify(terms, null, 2) }],
							}),
						);
					}
					if (uri === "atlas://suggestions") {
						const suggestions = await deps.store.listSuggestions();
						return c.json(
							rpcResult(id, {
								contents: [{ uri, mimeType: "application/json", text: JSON.stringify(suggestions, null, 2) }],
							}),
						);
					}
					if (uri.startsWith("atlas://features/")) {
						const slug = uri.slice("atlas://features/".length);
						const parsedSlug = SlugSchema.safeParse(slug);
						if (!parsedSlug.success) return c.json(rpcError(id, -32602, `Invalid feature slug: ${slug}`));
						const detail = await deps.query.get(parsedSlug.data);
						if (!detail) return c.json(rpcError(id, -32602, `Feature not found: ${slug}`));
						return c.json(
							rpcResult(id, {
								contents: [{ uri, mimeType: "application/json", text: JSON.stringify(detail, null, 2) }],
							}),
						);
					}
					return c.json(rpcError(id, -32602, `Unknown resource uri: ${uri}`));
				}

				default:
					return c.json(rpcError(id, -32601, `Method not found: ${req.method}`));
			}
		},
	);

	app.get("/atlas/bundle", async (c) => {
		const [visible, glossary] = await Promise.all([deps.query.list(), deps.query.glossary({ limit: 1000 })]);
		const features = [];
		for (const item of visible) {
			const d = await deps.query.get(item.slug);
			if (d) features.push(d.page);
		}
		const bundle: AtlasBundle = { version: 1, features, glossary };
		return c.json(bundle);
	});

	app.post(
		"/atlas/bundle",
		guardPost,
		bodyLimit({
			maxSize: ATLAS_DEFAULTS.bundleBodyMaxBytes,
			onError: (c) => c.json({ error: "bundle payload too large" }, 413),
		}),
		async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "invalid JSON" }, 400);
			}
			const EnvelopeSchema = z.object({
				bundle: AtlasBundleSchema,
				expectedRevisions: z.record(z.string(), z.number().int().min(0)).optional(),
				force: z.boolean().optional(),
				replacePins: z.boolean().optional(),
				replaceRepos: z.boolean().optional(),
				author: z.string().optional(),
			});
			const envParsed = isRecord(body) && "bundle" in body ? EnvelopeSchema.safeParse(body) : undefined;
			const rawBundle = envParsed
				? envParsed.success
					? envParsed.data.bundle
					: undefined
				: AtlasBundleSchema.safeParse(body);
			if (envParsed && !envParsed.success) {
				return c.json({ error: envParsed.error.message }, 400);
			}
			if (rawBundle && "success" in rawBundle && !rawBundle.success) {
				return c.json({ error: rawBundle.error.message }, 400);
			}
			const parsedBundle = envParsed?.success
				? toAtlasBundle(envParsed.data.bundle)
				: rawBundle && "success" in rawBundle && rawBundle.success
					? toAtlasBundle(rawBundle.data)
					: undefined;
			if (!parsedBundle) return c.json({ error: "invalid bundle payload" }, 400);

			const checked = validateBundle(parsedBundle);
			if (checked.errors.length > 0) {
				return c.json({ error: checked.errors.join("; "), errors: checked.errors, warnings: checked.warnings }, 400);
			}

			const repoSet = new Set<string>();
			for (const f of parsedBundle.features) for (const r of Object.keys(f.repos)) repoSet.add(r);
			for (const g of parsedBundle.glossary) for (const r of g.refs) repoSet.add(r.repo);
			if (deps.isRepoOptedOut) {
				for (const r of repoSet) {
					if (await deps.isRepoOptedOut(r)) {
						return c.json({ error: `Repository "${r}" has opted out of Atlas in .bumblebee/config.yml.` }, 403);
					}
				}
			}

			const notes: string[] = [];
			const adjustedFeatures = [];
			for (const f of parsedBundle.features) {
				const repos: typeof f.repos = {};
				for (const [repo, slice] of Object.entries(f.repos)) {
					if (slice.verifiedSha && deps.checkRepoSha) {
						const st = await deps.checkRepoSha(repo, slice.verifiedSha).catch(() => ({
							known: false,
							reachable: true,
							behindCursor: false,
						}));
						if (st.known && !st.reachable) {
							repos[repo] = { ...slice, stale: true };
							notes.push(
								`${f.slug}/${repo}: verifiedSha ${slice.verifiedSha.slice(0, 7)} not reachable from default branch; marked stale`,
							);
							continue;
						}
						if (st.known && st.behindCursor) {
							await deps.triggerRefresh?.(repo).catch(() => undefined);
							repos[repo] = { ...slice, stale: true };
							notes.push(
								`${f.slug}/${repo}: verifiedSha ${slice.verifiedSha.slice(0, 7)} behind cursor; queued refresh`,
							);
							continue;
						}
					}
					repos[repo] = slice;
				}
				adjustedFeatures.push({ ...f, repos });
			}

			const actor = resolveActor(c, envParsed?.success ? envParsed.data.author : undefined);
			try {
				const counts = await deps.store.importBundle(
					{ version: 1, features: adjustedFeatures, glossary: parsedBundle.glossary },
					{
						actor,
						...(envParsed?.success && envParsed.data.force !== undefined ? { force: envParsed.data.force } : {}),
						...(envParsed?.success && envParsed.data.replacePins !== undefined
							? { replacePins: envParsed.data.replacePins }
							: {}),
						...(envParsed?.success && envParsed.data.replaceRepos !== undefined
							? { replaceRepos: envParsed.data.replaceRepos }
							: {}),
						...(envParsed?.success && envParsed.data.expectedRevisions !== undefined
							? { expectedRevisions: envParsed.data.expectedRevisions }
							: {}),
					},
				);
				return c.json({ ok: true, ...counts, warnings: checked.warnings, notes });
			} catch (e: unknown) {
				if (e instanceof RevisionConflictError) {
					return c.json(
						{
							error: e.message,
							slug: e.slug,
							expectedRevision: e.expectedRevision,
							actualRevision: e.actualRevision,
						},
						409,
					);
				}
				throw e;
			}
		},
	);

	app.get("/atlas/journal", async (c) => {
		const rawLimit = Number(c.req.query("limit") ?? "50");
		const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
		const entries = await deps.store.listJournal(limit);
		return c.json({ entries });
	});

	app.post(
		"/atlas/revert",
		guardPost,
		bodyLimit({
			maxSize: ATLAS_DEFAULTS.mcpBodyMaxBytes,
			onError: (c) => c.json({ error: "payload too large" }, 413),
		}),
		async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "invalid JSON" }, 400);
			}
			const parsed = z
				.object({ entryId: z.string().min(1), author: z.string().optional(), force: z.boolean().optional() })
				.safeParse(body);
			if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
			const actor = resolveActor(c, parsed.data.author);
			try {
				const entry = await deps.store.revertJournalEntry(
					parsed.data.entryId,
					actor,
					parsed.data.force !== undefined ? { force: parsed.data.force } : {},
				);
				return c.json({ ok: true, entry });
			} catch (e: unknown) {
				if (e instanceof RevisionConflictError) {
					return c.json(
						{
							error: e.message,
							slug: e.slug,
							expectedRevision: e.expectedRevision,
							actualRevision: e.actualRevision,
						},
						409,
					);
				}
				if (e instanceof RevertConflictError) {
					return c.json({ error: e.message }, 409);
				}
				if (e instanceof NotFoundError) {
					return c.json({ error: e.message }, 404);
				}
				if (e instanceof ValidationError) {
					return c.json({ error: e.message }, 400);
				}
				throw e;
			}
		},
	);

	app.notFound((c) => c.json({ error: "not found" }, 404));

	app.onError((err, c) => {
		if (err instanceof HTTPException) return err.getResponse();
		if (err instanceof AppError) {
			if (err.reportToSentry) {
				log.error({ path: c.req.path, method: c.req.method, err: serializeError(err) }, "atlas app error");
				captureError(err, {
					component: "atlas.mcp",
					tags: { method: c.req.method },
					extra: { route: c.req.path },
				});
			}
			const status =
				err.status === 400 || err.status === 403 || err.status === 404 || err.status === 409 || err.status === 503
					? err.status
					: 500;
			return c.json({ ...err.details, error: redactSecrets(err.message) }, status);
		}
		log.error({ path: c.req.path, method: c.req.method, err: serializeError(err) }, "unhandled atlas http error");
		const eventId = captureError(err, {
			component: "atlas.mcp",
			tags: { method: c.req.method },
			extra: { route: c.req.path },
		});
		if (c.req.path === "/mcp") {
			return c.json(rpcError(null, -32603, "Internal error", eventId ? { eventId } : undefined), 500);
		}
		return c.json({ error: "internal server error", ...(eventId ? { eventId } : {}) }, 500);
	});

	return app;
}
