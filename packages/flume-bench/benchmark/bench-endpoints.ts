import assert from "node:assert/strict";

const password = process.env.FLUME_LAB_PASSWORD;
const redis = process.env.FLUME_BENCH_REDIS ?? "";
const nats = process.env.FLUME_BENCH_NATS ?? "";
assert.ok(
	password &&
		/^flume-lab-[a-f0-9-]+$/.test(process.env.COMPOSE_PROJECT_NAME ?? ""),
	"Run through the isolated benchmark target",
);
assert.match(redis, /^127\.0\.0\.1:\d+$/);
assert.match(nats, /^127\.0\.0\.1:\d+$/);

const runtime = process.env.FLUME_BENCH_RUNTIME_PASSWORD;
const bull = process.env.FLUME_BENCH_BULL_PASSWORD;
assert.ok(runtime && bull);
const admin = new URL(`redis://${redis}`);
admin.password = password;
export const redisAdminUrl = admin.href;
const address = new URL(admin.href);
address.username = "runtime";
address.password = runtime;
export const redisUrl = address.href;
export const redisConnection = {
	host: address.hostname,
	port: Number(address.port),
	username: "bull",
	password: bull,
};
export const natsUrl = `nats://${nats}`;
export const natsAdmin = { servers: natsUrl, user: "admin", pass: password };
export const natsRuntime = {
	servers: natsUrl,
	user: "runtime",
	pass: runtime,
	inboxPrefix: "_INBOX.BENCH",
};
