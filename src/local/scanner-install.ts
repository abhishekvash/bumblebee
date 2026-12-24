/**
 * Installs the pinned scanner binaries a local review needs into the checkout's `.tools/`.
 *
 *   for (const r of await installScanners(dir, log)) if (r.status === "failed") …
 *
 * Callers never see platforms, archives, checksums or versions. A binary the user put in place themselves (on PATH, or
 * in the tools dir without our stamp) is left alone; one we installed is replaced when its pin below changes.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { hostProcessEnv } from "../config/env.ts";
import { findBin } from "../core/bin.ts";
import { errorMessage } from "../core/errors.ts";

const run = promisify(execFile);

type Asset = { readonly url: string; readonly sha256: string };
type Platform = "darwin-arm64" | "darwin-x64" | "linux-arm64" | "linux-x64";
type Pin = {
	readonly name: string;
	readonly version: string;
	readonly assets: Readonly<Record<Platform, Asset>>;
};

const BETTERLEAKS = "https://github.com/betterleaks/betterleaks/releases/download/v1.10.1/betterleaks_1.10.1";
const OSV = "https://github.com/google/osv-scanner/releases/download/v2.7.1/osv-scanner";
const OPENGREP = "https://github.com/opengrep/opengrep/releases/download/v2.0.0/opengrep";
const ZIZMOR = "https://github.com/zizmorcore/zizmor/releases/download/v1.32.0/zizmor";

/** Keep versions and Linux checksums in step with the Dockerfile. */
const PINS: readonly Pin[] = [
	{
		name: "betterleaks",
		version: "1.10.1",
		assets: {
			"darwin-arm64": {
				url: `${BETTERLEAKS}_darwin_arm64.tar.gz`,
				sha256: "ca91eb3b006f15478411f235b5e2712fb15cea74f6701ebadc2364efe0af1403",
			},
			"darwin-x64": {
				url: `${BETTERLEAKS}_darwin_x64.tar.gz`,
				sha256: "1ae2e3885d161918d8ad2e911e205e73f0d9ffba52c85b38126586c52d355ef4",
			},
			"linux-arm64": {
				url: `${BETTERLEAKS}_linux_arm64.tar.gz`,
				sha256: "62a63199f9f61a6b5e5a6f58f048493db20fbc8c770014f4d903a4d97886e1bf",
			},
			"linux-x64": {
				url: `${BETTERLEAKS}_linux_x64.tar.gz`,
				sha256: "c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e",
			},
		},
	},
	{
		name: "osv-scanner",
		version: "2.7.1",
		assets: {
			"darwin-arm64": {
				url: `${OSV}_darwin_arm64`,
				sha256: "b22c02877a811c8f78956e8643efa554932b7378f590d13f8e97d4e9448a29f3",
			},
			"darwin-x64": {
				url: `${OSV}_darwin_amd64`,
				sha256: "b8420d5485ba792626315f1bf9a5a2046e971d38eea75bf9090c38852dbc3b1b",
			},
			"linux-arm64": {
				url: `${OSV}_linux_arm64`,
				sha256: "983d22fbad9724514e3fcc6acc83b5fa64c5ffa6b0d9f510028f22c1b223ff81",
			},
			"linux-x64": {
				url: `${OSV}_linux_amd64`,
				sha256: "fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8",
			},
		},
	},
	{
		name: "opengrep",
		version: "2.0.0",
		assets: {
			"darwin-arm64": {
				url: `${OPENGREP}_osx_arm64`,
				sha256: "b51b3d83f165a2e0934497b8f1b08abb1c3041ef20ef911c97e04cb39af1ad55",
			},
			"darwin-x64": {
				url: `${OPENGREP}_osx_x86`,
				sha256: "51d2f918d7aad0afc1426bb4fbf56e32fc70c3ffd5ddb78e32e7d61e51c029a2",
			},
			"linux-arm64": {
				url: `${OPENGREP}_linux_aarch64`,
				sha256: "6257b65423a744b704af2ff9beeb8f222c2f6925236af386b56b031d4c06d6d8",
			},
			"linux-x64": {
				url: `${OPENGREP}_linux_x86`,
				sha256: "37e93f4da5fd04a18c5c1febbdd12f7e98dfccd4d0c9cf2593bcb25eeb462da0",
			},
		},
	},
	{
		name: "zizmor",
		version: "1.32.0",
		assets: {
			"darwin-arm64": {
				url: `${ZIZMOR}-aarch64-apple-darwin.tar.gz`,
				sha256: "6efed18c4539a663fd3c851a2be9533fd8456c4e646d9416206da059154a0d3c",
			},
			"darwin-x64": {
				url: `${ZIZMOR}-x86_64-apple-darwin.tar.gz`,
				sha256: "6983143c719ada6845a69cc4dd2bacc215f971662fecd8bbd2678388e5ce5969",
			},
			"linux-arm64": {
				url: `${ZIZMOR}-aarch64-unknown-linux-gnu.tar.gz`,
				sha256: "cb152b207f815116d7fa1c1ee4614f61578803351395052908095e79adfd9fd0",
			},
			"linux-x64": {
				url: `${ZIZMOR}-x86_64-unknown-linux-gnu.tar.gz`,
				sha256: "bb110cc765eca9cd7efb2e284a956be5974c60027b0970f16397d86208a9957b",
			},
		},
	},
];

export type ScannerInstall = {
	readonly name: string;
	readonly status: "present" | "installed" | "failed";
	readonly detail: string;
};

/** Which versions we installed ourselves, so an update replaces those and never the user's own. */
const STAMP = ".installed.json";
const StampSchema = z.record(z.string(), z.string());

async function readStamp(dir: string): Promise<Record<string, string>> {
	try {
		return StampSchema.parse(JSON.parse(await fs.readFile(join(dir, STAMP), "utf8")));
	} catch {
		return {};
	}
}

async function download(asset: Asset, dest: string): Promise<void> {
	const res = await fetch(asset.url, { signal: AbortSignal.timeout(15 * 60_000) });
	if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} from ${asset.url}`);
	const hash = createHash("sha256");
	const tee = new Transform({
		transform(chunk: Uint8Array, _enc, done) {
			hash.update(chunk);
			done(null, chunk);
		},
	});
	await pipeline(res.body, tee, createWriteStream(dest));
	const got = hash.digest("hex");
	if (got !== asset.sha256) throw new Error(`checksum mismatch for ${asset.url}: got ${got}`);
}

async function install(pin: Pin, asset: Asset, dir: string): Promise<void> {
	// staged inside `dir`, so the final rename is atomic (same filesystem)
	const staging = await fs.mkdtemp(join(dir, ".download-"));
	try {
		const file = join(staging, "asset");
		await download(asset, file);
		let bin = file;
		if (asset.url.endsWith(".tar.gz")) {
			await run("tar", ["-xzf", file, "-C", staging, pin.name]);
			bin = join(staging, pin.name);
		}
		await fs.chmod(bin, 0o755);
		await run(bin, ["--help"], { timeout: 60_000, maxBuffer: 16 << 20 });
		await fs.rename(bin, join(dir, pin.name));
	} finally {
		await fs.rm(staging, { recursive: true, force: true });
	}
}

export async function installScanners(
	dir: string,
	onProgress: (line: string) => void = () => undefined,
): Promise<ScannerInstall[]> {
	await fs.mkdir(dir, { recursive: true });
	const stamp = await readStamp(dir);
	const platform = `${process.platform}-${process.arch}`;
	const searchPath = hostProcessEnv().sanitizedPath;
	const out: ScannerInstall[] = [];
	for (const pin of PINS) {
		const found = findBin(pin.name, dir, searchPath);
		const ours = stamp[pin.name];
		if (found && (ours === undefined || ours === pin.version)) {
			out.push({ name: pin.name, status: "present", detail: found });
			continue;
		}
		const asset = Object.entries(pin.assets).find(([p]) => p === platform)?.[1];
		if (!asset) {
			out.push({ name: pin.name, status: "failed", detail: `no pinned binary for ${platform}: install it on PATH` });
			continue;
		}
		onProgress(`downloading ${pin.name} ${pin.version}…`);
		try {
			await install(pin, asset, dir);
			stamp[pin.name] = pin.version;
			await fs.writeFile(join(dir, STAMP), `${JSON.stringify(stamp, null, 2)}\n`);
			out.push({ name: pin.name, status: "installed", detail: pin.version });
		} catch (e: unknown) {
			out.push({ name: pin.name, status: "failed", detail: errorMessage(e) });
		}
	}
	return out;
}
