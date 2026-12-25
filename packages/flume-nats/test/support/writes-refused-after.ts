import { JetStreamClient } from "@nats-io/jetstream";

export function writesRefusedAfter(
	client: JetStreamClient,
	{ allowed, failure }: { readonly allowed: number; readonly failure: Error },
): JetStreamClient {
	let writes = 0;
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish") {
				return (...args: Parameters<JetStreamClient["publish"]>) => {
					writes += 1;
					return writes <= allowed
						? target.publish(...args)
						: Promise.reject(failure);
				};
			}

			const value = Reflect.get(target, property, target);

			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
