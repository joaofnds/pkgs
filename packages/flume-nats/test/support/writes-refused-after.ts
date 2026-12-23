import { JetStreamClient } from "@nats-io/jetstream";

/** Lets the first `allowed` writes through, and refuses every later one as a sweep that lost its connection would. */
export function writesRefusedAfter(
	client: JetStreamClient,
	allowed: number,
): JetStreamClient {
	let writes = 0;
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish")
				return (...args: Parameters<JetStreamClient["publish"]>) => {
					writes += 1;
					return writes <= allowed
						? target.publish(...args)
						: Promise.reject(new Error("the sweep lost its connection"));
				};

			const value = Reflect.get(target, property, target);

			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
