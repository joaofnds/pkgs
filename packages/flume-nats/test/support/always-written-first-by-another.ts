import { JetStreamClient } from "@nats-io/jetstream";

/** Lets another instance write `subject` just before every write through this client, so each write finds the record changed. */
export function alwaysWrittenFirstByAnother(
	client: JetStreamClient,
	subject: string,
): JetStreamClient {
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish")
				return async (...args: Parameters<JetStreamClient["publish"]>) => {
					await target.publish(subject, JSON.stringify({}));
					return target.publish(...args);
				};

			const value = Reflect.get(target, property, target);

			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
