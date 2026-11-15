import { defineConfig } from "vitest/config";

// Integration tests talk to a real NATS JetStream server (docker compose, port
// 4223). They wait out redelivery / ack_wait, so they need longer timeouts than
// a unit suite. @joaofnds/flume-tck and @joaofnds/flume-test-support ship
// TypeScript source, so vitest must transform them rather than externalize them. Files run one at a time because they
// share that one server and its one "flume" stream, which the reconnect test
// deletes.
export default defineConfig({
	test: {
		environment: "node",
		testTimeout: 20000,
		hookTimeout: 30000,
		fileParallelism: false,
		server: {
			deps: {
				inline: [/@joaofnds\/flume-tck/, /@joaofnds\/flume-test-support/],
			},
		},
	},
});
