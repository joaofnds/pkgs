export class LostEventsError extends Error {
	constructor(readonly missing: ReadonlyMap<string, readonly string[]>) {
		const lines = [...missing].map(
			([subscription, keys]) =>
				`${subscription} never handled ${keys.join(", ")}`,
		);

		super(`events were lost: ${lines.join("; ")}`);
		this.name = "LostEventsError";
	}
}
