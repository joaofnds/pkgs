import { JetStreamManager } from "@nats-io/jetstream";

export function purgedBy(
	manager: JetStreamManager,
	purge: JetStreamManager["streams"]["purge"],
): JetStreamManager {
	const streams = new Proxy(manager.streams, {
		get(target, property) {
			if (property === "purge") return purge;

			const value = Reflect.get(target, property, target);

			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return new Proxy(manager, {
		get(target, property) {
			if (property === "streams") return streams;

			const value = Reflect.get(target, property, target);

			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
