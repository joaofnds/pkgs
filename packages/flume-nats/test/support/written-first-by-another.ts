import { JetStreamClient } from "@nats-io/jetstream";

/** Lets another instance write `record` to `subject` just before the first write through this client. */
export function writtenFirstByAnother(
	client: JetStreamClient,
	subject: string,
	record: object,
): JetStreamClient {
	let writes = 0;
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish")
				return async (...args: Parameters<JetStreamClient["publish"]>) => {
					writes += 1;
					if (writes === 1)
						await target.publish(subject, JSON.stringify(record));
					return target.publish(...args);
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
