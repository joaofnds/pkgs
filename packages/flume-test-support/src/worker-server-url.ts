/** The server `scripts/with-services.ts` started for the parallel test worker that `env` describes. */
export function workerServerUrl(
	scheme: "redis" | "nats",
	env: Readonly<Record<string, string | undefined>>,
): string {
	const servers = env.WORKSPACE_TEST_BROKER_URLS?.split(" ") ?? [];
	const worker = Number(env.BUN_TEST_WORKER_ID ?? 1);
	const url = servers[worker - 1];
	if (!url?.startsWith(`${scheme}://`))
		throw new Error(
			`no ${scheme} server was started for test worker ${worker}`,
		);

	return url;
}
