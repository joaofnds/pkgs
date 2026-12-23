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

const admin = new URL(`redis://${redis}`);

admin.password = password;

export const redisAdminUrl = admin.href;
export const natsAdmin = {
	servers: `nats://${nats}`,
	user: "admin",
	pass: password,
};
