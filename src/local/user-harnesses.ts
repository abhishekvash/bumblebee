/**
 * Edits the user's `~/.config/bumblebee/harnesses.yml` in place, keeping their comments and any settings not touched.
 * `loadHarnessesConfig` reads it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type Document, parseDocument } from "yaml";
import type { ThinkingLevel } from "../config/constants.ts";
import { isRecord } from "../core/errors.ts";
import { HARNESS_KINDS, type HarnessKind, ROLE_NAMES, type RoleName } from "../harnesses/types.ts";

const HEADER = `# Your Bumblebee settings, laid over the checkout's harnesses.yml. Managed by \`bumblebee setup\`; safe to edit.
#
# use: the subscriptions you have, preferred first. Roles assigned to any other one move to the first
#   (the two reviewers get different ones when they can).
# roles: the stages you picked a model for. The others follow the recommended models as they improve.
`;

export type RoleChoice = { readonly harness: HarnessKind; readonly model: string; readonly effort: ThinkingLevel };

const read = (path: string) => parseDocument(existsSync(path) ? readFileSync(path, "utf8") : HEADER);

function save(path: string, doc: Document): void {
	const { roles } = view(doc);
	if (roles && Object.keys(roles).length === 0) doc.delete("roles");
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, doc.toString());
}

function view(doc: Document): { use?: unknown[]; roles?: Record<string, unknown> } {
	const raw: unknown = doc.toJS();
	if (!isRecord(raw)) return {};
	return {
		...(Array.isArray(raw.use) ? { use: raw.use } : {}),
		...(isRecord(raw.roles) ? { roles: raw.roles } : {}),
	};
}

export function chosenHarnesses(path: string): HarnessKind[] | undefined {
	const { use } = view(read(path));
	// in the file's order: the first one is preferred
	return use?.flatMap((u) => HARNESS_KINDS.filter((k) => k === u));
}

/** Roles the user pinned to a model. */
export function pinnedRoles(path: string): RoleName[] {
	const { roles } = view(read(path));
	return ROLE_NAMES.filter((r) => roles && r in roles);
}

/** Set the subscriptions. Pins to one that's no longer used are dropped, and returned. */
export function chooseHarnesses(path: string, use: readonly HarnessKind[]): RoleName[] {
	const doc = read(path);
	doc.set("use", [...use]);
	const { roles = {} } = view(doc);
	const dropped = ROLE_NAMES.filter((r) => {
		const pin = roles[r];
		return isRecord(pin) && !use.some((k) => k === pin.harness);
	});
	for (const r of dropped) doc.deleteIn(["roles", r]);
	save(path, doc);
	return dropped;
}

export function pinRoles(path: string, pins: ReadonlyMap<RoleName, RoleChoice>): void {
	const doc = read(path);
	for (const [role, pin] of pins) {
		for (const [key, value] of Object.entries(pin)) doc.setIn(["roles", role, key], value);
	}
	save(path, doc);
}

export function unpinRoles(path: string, roles: readonly RoleName[]): void {
	const doc = read(path);
	for (const r of roles) if (doc.hasIn(["roles", r])) doc.deleteIn(["roles", r]);
	save(path, doc);
}
