/**
 * What a changed file is, by its name: one definition for every place that sorts files (the hunter's batches, the
 * code-owner topics, the report's file counts).
 */
import { basename, extname } from "node:path";

/** Raster images: binary, nothing to read. */
export const RASTER_IMAGE = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|heic)$/i;
/** Images, SVG included (text, but nobody reviews it as code). */
export const IMAGE_FILE = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|heic|svg)$/i;
/** Binary files: nothing for a reviewer to read (raster images, fonts, archives, media). */
export const BINARY_FILE =
	/\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|heic|woff2?|ttf|otf|eot|pdf|zip|gz|mp4|mov|webm|mp3|wav)$/i;

/** A file's kind for a count: its extension (".txt"), or its name when it has none ("Makefile", ".gitignore"). */
export function extLabel(path: string): string {
	const name = basename(path);
	const ext = extname(name).toLowerCase();
	return ext || name;
}
