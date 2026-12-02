const healthcheckVerdict = "Healthcheck failed";

export function restartEvidence(log: string): string[] {
	const reported = log.split("\n").filter((line) => !line.includes("[INF]"));
	const verdicts = reported.filter((line) => line.includes(healthcheckVerdict));
	const events = reported.filter((line) => !line.includes(healthcheckVerdict));

	return [...events.slice(-10), ...verdicts.slice(-1)];
}
