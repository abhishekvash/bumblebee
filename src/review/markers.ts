/**
 * Hidden HTML markers and text sanitization shared between rendering, the GitHub outbox, and reply handling.
 */
import { redactSecrets } from "../core/redact.ts";

export const SUMMARY_MARKER = "<!-- bb:summary -->";
export const runMarker = (runId: string) => `<!-- bb:run=${runId} -->`;
export const fpMarker = (fps: readonly string[]) => `<!-- bb:fp=${fps.join(",")} -->`;

/**
 * Fingerprints of a bot comment: only the trailing `<!-- bb:run=… --><!-- bb:fp=… -->` footer written by
 * `renderComment` counts. Model or source text quoted earlier in the body can contain a look-alike marker.
 */
export const parseFps = (body: string): string[] =>
	/<!-- bb:run=[\w.-]+ --><!-- bb:fp=([0-9a-f]{16}(?:,[0-9a-f]{16})*) -->\s*$/.exec(body)?.[1]?.split(",") ?? [];

/** Neutralize marker look-alikes in model/source-controlled text so only our footer parses as a marker. */
const unmark = (text: string) => text.replace(/<!--\s*bb:/g, "<!-- bb\u200b:");

/**
 * A ```suggestion fence in model prose would render as a one-click change that bypasses `suggestionApplies` (it
 * replaces whatever range the comment anchors). Only the suggestion block we add ourselves may be one; any other
 * becomes a plain code block.
 */
const unsuggest = (text: string) => text.replace(/^(\s*(?:`{3,}|~{3,}))\s*suggestion\b/gim, "$1diff");

/** Published text from models, quotes or tools: redact credentials and neutralize markers and suggestion fences. */
export const clean = (text: string) => unsuggest(unmark(redactSecrets(text)));
