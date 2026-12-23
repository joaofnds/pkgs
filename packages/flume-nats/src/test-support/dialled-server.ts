import { Server } from "@nats-io/transport-node";

export function dialledServer(props: {
	readonly reconnects: number;
	readonly didConnect: boolean;
}): Server {
	return {
		hostname: "127.0.0.1",
		port: 4222,
		listen: "127.0.0.1:4222",
		src: "nats://127.0.0.1:4222",
		tlsName: "",
		reconnects: props.reconnects,
		lastConnect: 0,
		gossiped: false,
		didConnect: props.didConnect,
	};
}
