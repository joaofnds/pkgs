import { JetStreamManager } from "@nats-io/jetstream";

type StreamCalls = Pick<
	JetStreamManager["streams"],
	"purge" | "info" | "update"
>;

export function withStreamCalls(
	manager: JetStreamManager,
	calls: Partial<StreamCalls>,
): JetStreamManager {
	const streams = new Proxy(manager.streams, {
		get(target, property) {
			const source = property in calls ? calls : target;
			const value = Reflect.get(source, property);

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
