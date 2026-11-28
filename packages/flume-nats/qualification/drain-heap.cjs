const assert = require("node:assert/strict");
const { Socket } = require("node:net");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { DeliveryAdmission } = require("@joaofnds/flume");
const { ConsumerDrain } = require("../dist/consumer-drain");
const { PullReplyInbox } = require("../dist/pull-reply-inbox");

const warmup = 50_000;
const sentinel = warmup + 1;
const measured = 250_000;
const last = sentinel + measured;
const limitBytes = 1024 * 1024;

async function retainedHeap() {
	// Weak references stay live through the turn that dereferenced them. Give
	// V8 a turn between full collections so finalizers can also release state.
	for (let i = 0; i < 3; i++) {
		await nextTurn();
		global.gc();
	}
	return process.memoryUsage().heapUsed;
}

async function qualify(mode) {
	assert.ok(mode === "held" || mode === "control");
	const held = mode === "held";
	const admission = new DeliveryAdmission();
	const idle = admission.snapshot();
	const binding = admission.bind("heap", {
		slots: 2,
		handlerTimeoutMs: 30_000,
		settlementTimeoutMs: 1000,
		leaseMs: 120_000,
		frameBytes: 1024,
	});
	const socket = new Socket();
	const inbox = new PullReplyInbox(
		{},
		() => socket,
		async () => {},
	);
	const release = Promise.withResolvers();
	let produced = 0;
	let confirmed = 0;
	let completed = 0;
	let active = 0;
	let deliveryFailure;
	let before;
	let after;

	// JetStream's transport boundary. Generate one finite pull at a time and
	// confirm each sequence in order without retaining messages or receipt IDs.
	const durable = {
		async fetch({ max_messages: count }) {
			assert.ok(count >= 1 && count <= 2);
			if (produced === sentinel || produced === last) {
				await nextTurn();
				if (deliveryFailure) throw deliveryFailure;
				assert.equal(active, Number(held));
				assert.equal(completed, produced - Number(held));
				assert.equal(confirmed, completed);
				assert.equal(count, 2 - Number(held));
				if (produced === sentinel) before = await retainedHeap();
				else {
					after = await retainedHeap();
					drain.stop();
				}
			}
			const boundary = produced < sentinel ? sentinel : last;
			const end = Math.min(produced + count, boundary);
			return {
				stop() {},
				async *status() {},
				async *[Symbol.asyncIterator]() {
					while (produced < end) {
						const seq = ++produced;
						// Real pulls arrive on successive I/O turns.
						if (seq % 256 === 0) await nextTurn();
						yield {
							seq,
							async ackAck() {
								const skipped = held && seq > sentinel ? 1 : 0;
								assert.equal(seq, confirmed + 1 + skipped);
								confirmed++;
								return true;
							},
						};
					}
				},
			};
		},
	};
	const drain = new ConsumerDrain({
		binding,
		slots: 2,
		idleHeartbeat: 15_000,
		inbox,
		durable,
		connection: { connected: true, subscribe: () => () => {} },
		verifiedSocket: async () => socket,
		report(error) {
			deliveryFailure ??= error;
		},
		atPendingLimit: async () => false,
		reportStall() {},
	});
	try {
		await drain.dispatch(async (msg, execution) => {
			execution.assertCanInvoke();
			active++;
			try {
				if (held && msg.seq === sentinel) {
					await release.promise;
					return;
				}
				execution.assertCanSettle();
				assert.equal(await msg.ackAck(), true);
				completed++;
			} finally {
				active--;
			}
		});
	} finally {
		drain.stop();
		release.resolve();
		await nextTurn();
		socket.destroy();
	}
	if (deliveryFailure) throw deliveryFailure;
	assert.deepEqual(admission.snapshot(), idle);
	assert.equal(produced, last);
	assert.equal(completed, last - Number(held));
	const growth = after - before;
	console.log(
		JSON.stringify({
			node: process.version,
			mode,
			warmup,
			measured,
			before,
			after,
			growth,
			limitBytes,
		}),
	);
	assert.ok(growth < limitBytes, `retained heap grew by ${growth} bytes`);
}

const timeout = setTimeout(() => {
	console.error("timed out waiting for drain-heap qualification");
	process.exit(1);
}, 120_000);
qualify(process.argv[2])
	.catch((error) => {
		console.error(error);
		process.exitCode = 1;
	})
	.finally(() => clearTimeout(timeout));
