import { defineConfig } from "vitest/config";

// The Redis integration tests under test/ talk to real Redis (docker compose,
// port 6381): they block on XREADGROUP and wait out reclaim intervals, so they
// need a longer timeout than a pure unit suite.
export default defineConfig({
	test: {
		environment: "node",
		testTimeout: 20000,
		hookTimeout: 30000,
		// @joaofnds/flume-tck and @joaofnds/flume-test-support ship TypeScript
		// source (vitest helpers, never built), so vitest must transform them
		// rather than externalize them.
		server: {
			deps: {
				inline: [/@joaofnds\/flume-tck/, /@joaofnds\/flume-test-support/],
			},
		},
	},
});
