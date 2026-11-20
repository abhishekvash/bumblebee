/**
 * GitHub App: installation-scoped ports + webhook signature verification.
 * Installation tokens are minted on demand (valid 1h) and never stored.
 */
import { createAppAuth } from "@octokit/auth-app";
import { verify } from "@octokit/webhooks-methods";
import { type GitHubPort, Octokit, OctokitPort } from "./client.ts";

export type AppCredentials = { appId: string; privateKey: string; webhookSecret: string };

export class GitHubApp {
	readonly #creds: AppCredentials;
	readonly #ports = new Map<number, GitHubPort>();
	constructor(creds: AppCredentials) {
		this.#creds = creds;
	}

	get appId(): number {
		return Number(this.#creds.appId);
	}

	verify(rawBody: string, signature: string | undefined): Promise<boolean> {
		if (!signature) return Promise.resolve(false);
		return verify(this.#creds.webhookSecret, rawBody, signature).catch(() => false);
	}

	/** One cached port per installation; auth-app refreshes tokens internally. */
	installation(installationId: number): GitHubPort {
		let port = this.#ports.get(installationId);
		if (port) return port;
		const auth = { appId: this.#creds.appId, privateKey: this.#creds.privateKey, installationId };
		const octo = new Octokit({ authStrategy: createAppAuth, auth });
		const authenticate = createAppAuth(auth);
		// the token handed to git only needs to read contents; API calls use the octokit's own full token
		port = new OctokitPort(
			octo,
			async () => (await authenticate({ type: "installation", permissions: { contents: "read" } })).token,
			this.appId,
		);
		this.#ports.set(installationId, port);
		return port;
	}

	/** App-level client (JWT) for listing installations in the reconciler. */
	async installations(): Promise<{ id: number; account: string }[]> {
		const octo = new Octokit({
			authStrategy: createAppAuth,
			auth: { appId: this.#creds.appId, privateKey: this.#creds.privateKey },
		});
		const all = await octo.paginate(octo.rest.apps.listInstallations, { per_page: 100 });
		// suspended installations are still listed but can't mint tokens
		return all
			.filter((i) => !i.suspended_at)
			.map((i) => ({ id: Number(i.id), account: (i.account as { login?: string } | null)?.login ?? "" }));
	}

	async installationRepos(installationId: number): Promise<{ owner: string; repo: string; defaultBranch: string }[]> {
		const octo = new Octokit({
			authStrategy: createAppAuth,
			auth: { appId: this.#creds.appId, privateKey: this.#creds.privateKey, installationId },
		});
		const all = await octo.paginate(octo.rest.apps.listReposAccessibleToInstallation, { per_page: 100 });
		return (all as unknown as { owner: { login: string }; name: string; default_branch: string; archived: boolean }[])
			.filter((r) => !r.archived)
			.map((r) => ({ owner: r.owner.login, repo: r.name, defaultBranch: r.default_branch }));
	}
}
