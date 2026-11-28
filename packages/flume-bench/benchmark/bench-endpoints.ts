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

const address = new URL(`redis://${redis}`);
address.password = password;
export const redisUrl = address.href;
export const redisConnection = {
	host: address.hostname,
	port: Number(address.port),
	password,
};
export const natsUrl = `nats://${nats}`;
export const natsToken = password;
