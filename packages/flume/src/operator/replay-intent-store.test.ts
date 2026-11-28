import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Envelope } from "../application/envelope";
import { EventId } from "../domain/event-id";
import { type ReplayRequest, replayBodyHash } from "./replay-intent";
import { ReplayIntentStore } from "./replay-intent-store";

const eventId = new EventId({ producer: "orders", value: "42" });
const body = new Envelope({
	id: eventId,
	dispatchedAt: new Date(0),
	payload: Uint8Array.of(3),
}).toBytes();
function request(requestId: string): ReplayRequest {
	return {
		requestId,
		episode: "initial/42",
		destination: "orders/ship",
		eventId: eventId.key(),
		bodyHash: replayBodyHash(body),
	};
}
it("recovers accepted bytes and rejects conflicting content after the parking source disappears", () => {
	const dir = mkdtempSync(join(tmpdir(), "flume-replay-"));
	try {
		const store = ReplayIntentStore.open(dir);
		const input = request("retry");
		const accepted = store.accept(input, body);
		const reopened = ReplayIntentStore.open(dir);
		expect(reopened.resume(input)?.id).toBe(accepted.id);
		expect(reopened.get(accepted.id)?.body).toEqual(Uint8Array.from(body));
		expect(() =>
			reopened.resume({ ...input, bodyHash: "a".repeat(64) }),
		).toThrow(/conflict/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

import { type ReplayAttempt, type ReplayOutcome } from "./replay-intent";
import { type ReplayOptions } from "./replay-policy";

function fixture(options?: ReplayOptions) {
	const directory = mkdtempSync(join(tmpdir(), "flume-replay-"));
	const clock = {
		time: 100000,
		sample: 0,
		now() {
			return this.time;
		},
		random() {
			return this.sample;
		},
	};
	const store = ReplayIntentStore.open(directory, options, clock);
	return {
		directory,
		clock,
		store,
		[Symbol.dispose]() {
			rmSync(directory, { recursive: true, force: true });
		},
	};
}
function retainedIntent(store: ReplayIntentStore, id: string) {
	const row = store.get(id);
	if (!row) throw new Error(`expected retained replay intent ${id}`);
	return row;
}
function completes(outcome: ReplayOutcome) {
	return (attempt: ReplayAttempt) =>
		attempt.submit(() => ({
			outcome: Promise.resolve(outcome),
			retired: Promise.resolve(),
		}));
}
it("reopens the same deadline and eligibility, retaining possible publication through a later refusal", async () => {
	using run = fixture({ maxAttempts: 2 });
	const { store, clock } = run;
	const { id, deadline } = store.accept(request("persist"), body);
	await store.relay(completes("unknown"));
	const first = retainedIntent(store, id);
	expect(first.nextEligibleAt - clock.time).toBe(500);
	expect(first.possiblePublication).toBe(true);
	const reopened = ReplayIntentStore.open(run.directory, undefined, clock);
	clock.time = first.nextEligibleAt - 1;
	expect(await reopened.relay(completes("confirmed"))).toBe(0);
	clock.time++;
	await reopened.relay(completes("refused"));
	expect(reopened.get(id)).toMatchObject({
		id,
		deadline,
		attempts: 2,
		state: "exhausted",
		possiblePublication: true,
		lastOutcome: "refused",
	});
	expect(reopened.get(id)?.body).toEqual(Uint8Array.from(body));
	expect(await store.relay(completes("confirmed"))).toBe(0);
});
it("bounds retained receipts, reclaims only the requested page and never recreates an expired resume", async () => {
	using run = fixture({ maxRecords: 3, maxPending: 2, receiptHorizonMs: 1000 });
	const { store, clock } = run;
	for (const id of ["one", "two", "three"]) {
		store.accept(request(id), body);
		await store.relay(completes("confirmed"));
	}
	expect(() => store.accept(request("four"), body)).toThrow(/capacity/);
	const first = store.page("", 1);
	expect(first).toHaveLength(1);
	expect(store.page(first[0].id, 2)).toHaveLength(2);
	expect(store.get(first[0].id)?.body).toBeUndefined();
	clock.time += 1000;
	expect(store.resume(request("one"))).toBeUndefined();
	expect(store.prune(1)).toBe(1);
	expect(store.prune(1)).toBe(1);
	expect(store.prune(2)).toBe(1);
	expect(await store.relay(completes("confirmed"), first[0].id)).toBe(0);
});
for (const terminal of ["confirmed", "discarded"] as const) {
	it(
		"retains the " +
			terminal +
			" receipt when the clock moves back during a send",
		async () => {
			using run = fixture({ receiptHorizonMs: 50, maxAttempts: 1 });
			const { store, clock } = run;
			const issuedAt = clock.time;
			const input = request(store.newRequestId());
			const { id } = store.acceptParkingRequest(input, body);

			await store.relay(async (attempt) => {
				await attempt.submit(() => {
					clock.time -= 100;
					return {
						outcome: Promise.resolve(
							terminal === "confirmed" ? "confirmed" : "refused",
						),
						retired: Promise.resolve(),
					};
				});
			});
			if (terminal === "discarded") expect(store.discard(id)).toBe(true);
			clock.time = issuedAt;

			expect(store.prune()).toBe(0);
			expect(store.acceptParkingRequest(input, body).state).toBe(terminal);
		},
	);
}
it("preserves the terminal receipt when recording its pruning watermark fails", async () => {
	using run = fixture({ receiptHorizonMs: 50 });
	const { store, clock } = run;
	const input = request(store.newRequestId());
	store.acceptParkingRequest(input, body);
	await store.relay(completes("confirmed"));
	using db = new DatabaseSync(store.statePath);
	db.exec(
		"CREATE TRIGGER fail_watermark BEFORE UPDATE ON relay_pruning BEGIN SELECT RAISE(ABORT,'injected write failure'); END",
	);

	clock.time += 50;
	expect(() => store.prune()).toThrow("injected write failure");
	clock.time -= 50;

	expect(store.acceptParkingRequest(input, body).state).toBe("confirmed");
});

it("admits fresh parking requests after a clock rollback while fencing a previously pruned ID", async () => {
	using run = fixture({ receiptHorizonMs: 50 });
	const { store, clock } = run;
	const original = request(store.newRequestId());
	store.acceptParkingRequest(original, body);
	await store.relay(completes("confirmed"));
	clock.time += 50;
	expect(store.prune()).toBe(1);
	clock.time -= 1000;

	const fresh = request(store.newRequestId());
	const accepted = store.acceptParkingRequest(fresh, body);
	await store.relay(completes("confirmed"));

	expect(store.get(accepted.id)?.state).toBe("confirmed");
	expect(() => store.acceptParkingRequest(original, body)).toThrow(/expired/);
});

it("continues charging retained request metadata until the receipt is pruned", async () => {
	const first = request("first");
	const maxBytes = body.length + Buffer.byteLength(JSON.stringify(first)) + 128;
	using run = fixture({ maxBytes, receiptHorizonMs: 50 });
	run.store.accept(first, body);
	await run.store.relay(completes("confirmed"));

	expect(() => run.store.accept(request("other"), body)).toThrow(/capacity/);
	run.clock.time += 50;
	expect(run.store.prune()).toBe(1);
	expect(run.store.accept(request("other"), body).state).toBe("pending");
});

it("keeps an exhausted intent charged until explicit discard and rolls back failed business writes", async () => {
	using run = fixture({ maxAttempts: 1, maxPending: 1 });
	const { store } = run;
	const prior = store.accept(request("one"), body);
	await store.relay(completes("refused"));
	expect(() => store.accept(request("two"), body)).toThrow(/capacity/);
	expect(store.discard(prior.id)).toBe(true);
	expect(store.get(prior.id)).toMatchObject({
		state: "discarded",
		lastOutcome: "refused",
		possiblePublication: false,
	});
	expect(() =>
		store.accept(request("two"), body, (db) => {
			db.exec("CREATE TABLE business_write(id INTEGER)");
			throw new Error("business rejected");
		}),
	).toThrow("business rejected");
	expect(store.resume(request("two"))).toBeUndefined();
	store.accept(request("two"), body, (db) =>
		db.exec("CREATE TABLE business_write(id INTEGER)"),
	);
});
it("preserves two native slots and their process lock through caller timeout and late replies", async () => {
	using run = fixture({ activeSends: 2, attemptDeadlineMs: 100 });
	const { store, clock } = run;
	const a = store.accept(request("A"), body),
		b = store.accept(request("B"), body),
		c = store.accept(request("C"), body);
	const other = ReplayIntentStore.open(run.directory, undefined, clock);
	const late = Promise.withResolvers<ReplayOutcome>();
	const physical = Promise.withResolvers<void>();
	const first = store.relay(
		(r) =>
			r.submit(() => ({ outcome: late.promise, retired: physical.promise })),
		a.id,
	);
	const independentlyHeld = Promise.withResolvers<void>();
	const second = store.relay(
		(r) =>
			r.submit(() => ({
				outcome: Promise.resolve("confirmed"),
				retired: independentlyHeld.promise,
			})),
		b.id,
	);
	try {
		expect(await store.relay(completes("confirmed"), c.id)).toBe(0);
		independentlyHeld.resolve();
		await second;
		expect(await store.relay(completes("confirmed"), c.id)).toBe(1);
		await Bun.sleep(120);
		expect(store.get(a.id)?.lastOutcome).toBe("unknown");
		clock.time += 1000;
		expect(await other.relay(completes("confirmed"), a.id)).toBe(0);
		expect(await store.relay(completes("confirmed"), a.id)).toBe(0);
		late.resolve("confirmed");
		physical.resolve();
		await first;
		expect(store.get(a.id)?.lastOutcome).toBe("unknown");
		await store.waitForRetirement();
		expect(await other.relay(completes("confirmed"), a.id)).toBe(1);
	} finally {
		physical.resolve();
		independentlyHeld.resolve();
		late.resolve("unknown");
		await Promise.all([first, second]);
	}
});
it("ends a relay call at its attempt deadline while a stalled sender still holds its physical slot", async () => {
	using run = fixture({ activeSends: 1, attemptDeadlineMs: 100 });
	const a = run.store.accept(request("slow"), body);
	const b = run.store.accept(request("other"), body);
	const resumed = Promise.withResolvers<void>();
	const retired = Promise.withResolvers<void>();
	let sends = 0;
	const call = run.store.relay(async (attempt) => {
		try {
			await resumed.promise;
			await attempt.submit(() => {
				sends++;
				return {
					outcome: Promise.resolve("confirmed"),
					retired: Promise.resolve(),
				};
			});
		} finally {
			retired.resolve();
		}
	}, a.id);
	try {
		expect(await Promise.race([call, Bun.sleep(500).then(() => "stuck")])).toBe(
			1,
		);
		expect(run.store.get(a.id)).toMatchObject({
			attempts: 1,
			lastOutcome: "refused",
			possiblePublication: false,
		});
		expect(await run.store.relay(completes("confirmed"), b.id)).toBe(0);
	} finally {
		resumed.resolve();
		await retired.promise;
		await run.store.waitForRetirement();
		await call.catch(() => {});
	}
	expect(sends).toBe(0);
});
it("refuses native submissions after a suspended handoff crosses its deadline or the wall clock moves back", async () => {
	using run = fixture({ maxAttempts: 2, episodeMs: 1000 });
	const { store, clock } = run;
	const a = store.accept(request("suspended"), body);
	let physical = 0;
	const step = (delta: number) => (r: ReplayAttempt) => {
		clock.time += delta;
		return r.submit(() => {
			physical++;
			return {
				outcome: Promise.resolve("confirmed"),
				retired: Promise.resolve(),
			};
		});
	};
	await store.relay(step(-1));
	expect(store.get(a.id)).toMatchObject({
		attempts: 1,
		lastOutcome: "refused",
		possiblePublication: false,
	});
	clock.time = retainedIntent(store, a.id).nextEligibleAt;
	await store.relay(step(1000));
	expect(physical).toBe(0);
	expect(store.get(a.id)).toMatchObject({
		attempts: 2,
		state: "exhausted",
		possiblePublication: false,
	});
});
it("samples the configured capped curve on each durable reservation and charges the exact budget", async () => {
	using run = fixture({
		maxAttempts: 5,
		retryDelay: {
			initialMs: 8,
			maximumMs: 12,
			multiplier: 3,
			jitterLowerFraction: 0.25,
		},
	});
	const { store, clock } = run;
	const intent = store.accept(request("curve"), body);
	const waits = [];
	for (const sample of [0, 0.999999, 0, 0.999999, 0]) {
		clock.sample = sample;
		expect(await store.relay(completes("rejected"))).toBe(1);
		const next = retainedIntent(store, intent.id).nextEligibleAt;
		waits.push(next - clock.time);
		clock.time = next;
	}
	expect(waits).toEqual([2, 12, 3, 12, 3]);
	expect(await store.relay(completes("confirmed"))).toBe(0);
	expect(store.get(intent.id)).toMatchObject({
		attempts: 5,
		state: "exhausted",
		possiblePublication: false,
	});
});

import { readFileSync, writeFileSync } from "node:fs";

const faultProcess = `
const {ReplayIntentStore} = require(process.argv[1]);
const {readFileSync,appendFileSync,writeSync} = require("node:fs");
const {join} = require("node:path");
const [directory, id, mode] = process.argv.slice(2);
const clock = {now: () => Number(readFileSync(join(directory,"clock"),"utf8")),random:()=>0};
const store = ReplayIntentStore.open(directory, undefined, clock);
async function waitHere() {
	writeSync(1, "ready");
	await Bun.stdin.text();
}
await store.relay(async attempt=>{
	if(mode==="reserved") await waitHere();
	return attempt.submit(()=>{
		appendFileSync(join(directory,"native"),attempt.id+"\\n");
		if(mode==="submitted") return {outcome:waitHere().then(()=>"confirmed"),retired:Promise.resolve()};
		return {outcome:Promise.resolve(mode==="retry"?"unknown":"confirmed"),retired:Promise.resolve()};
	});
},id);
if(mode==="retry" || mode==="success") await waitHere();
`;
function childRelay(directory: string, id: string, phase: string) {
	return Bun.spawn(
		[
			process.execPath,
			"-e",
			faultProcess,
			join(__dirname, "replay-intent-store.ts"),
			directory,
			id,
			phase,
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
	);
}
async function checkpoint(child: ReturnType<typeof childRelay>) {
	const reader = child.stdout.getReader();
	try {
		const message = await reader.read();
		expect(new TextDecoder().decode(message.value)).toBe("ready");
	} finally {
		reader.releaseLock();
	}
}
async function killAtCheckpoint(child: ReturnType<typeof childRelay>) {
	child.kill("SIGKILL");
	await child.exited;
}
it("recovers consumed reservations across repeated real process loss before submission, after admission, and after recording retry eligibility", async () => {
	using run = fixture({ maxAttempts: 4 });
	const { store, clock, directory } = run;
	const accepted = store.accept(request("process-loss"), body);
	const clockPath = join(directory, "clock");
	const nativePath = join(directory, "native");
	writeFileSync(nativePath, "");
	for (const [index, phase] of [
		"reserved",
		"submitted",
		"retry",
		"success",
	].entries()) {
		writeFileSync(clockPath, String(clock.time));
		const child = childRelay(directory, accepted.id, phase);
		try {
			await checkpoint(child);
			if (phase === "reserved" || phase === "submitted") {
				process.kill(child.pid, "SIGSTOP");
				const late = ReplayIntentStore.open(directory, undefined, {
					now: () => accepted.deadline + 10000,
					random: () => 0,
				});
				expect(await late.relay(completes("confirmed"))).toBe(0);
			}
		} finally {
			await killAtCheckpoint(child);
		}
		const durable = retainedIntent(store, accepted.id);
		expect(durable.attempts).toBe(index + 1);
		expect(durable.deadline).toBe(accepted.deadline);
		expect(durable.possiblePublication).toBe(index > 0);
		expect(
			readFileSync(nativePath, "utf8").split("\n").filter(Boolean),
		).toEqual(Array(index).fill(accepted.id));
		clock.time = durable.nextEligibleAt - 1;
		expect(await store.relay(completes("confirmed"))).toBe(0);
		clock.time++;
	}
	expect(store.get(accepted.id)).toMatchObject({
		attempts: 4,
		state: "confirmed",
		lastOutcome: "confirmed",
	});
	expect(await store.relay(completes("confirmed"))).toBe(0);
});
it("refuses a paused process at actual handoff after wall time crosses the stored episode", async () => {
	using run = fixture({ episodeMs: 1000 });
	const { store, directory, clock } = run;
	const intent = store.accept(request("stop"), body);
	writeFileSync(join(directory, "clock"), String(clock.time));
	writeFileSync(join(directory, "native"), "");
	const child = childRelay(directory, intent.id, "reserved");
	try {
		await checkpoint(child);
		process.kill(child.pid, "SIGSTOP");
		writeFileSync(join(directory, "clock"), String(intent.deadline));
		child.stdin.end();
		process.kill(child.pid, "SIGCONT");
		expect(await child.exited).toBe(0);
		expect(readFileSync(join(directory, "native"), "utf8")).toBe("");
		expect(store.get(intent.id)).toMatchObject({
			state: "exhausted",
			lastOutcome: "refused",
			possiblePublication: false,
		});
	} finally {
		if (child.exitCode === null) await killAtCheckpoint(child);
	}
});

it("allows provisioning after rejecting an invalid relay policy", () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-relay-policy-"));
	try {
		expect(() => ReplayIntentStore.open(directory, { activeSends: 5 })).toThrow(
			/activeSends/,
		);
		const store = ReplayIntentStore.open(directory, { activeSends: 1 });
		expect(store.policy.activeSends).toBe(1);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

import { DatabaseSync } from "node:sqlite";

const admissionProcess = `
const {ReplayIntentStore} = require(process.argv[1]);
const {writeSync} = require("node:fs");
const [directory, input, bytes, crash] = process.argv.slice(2);
const store=ReplayIntentStore.open(directory);
writeSync(1,"ready");
await Bun.stdin.text();
const request=JSON.parse(input);
try {
	store.accept(request,Buffer.from(bytes,"hex"), db=>{
		db.prepare("INSERT INTO business VALUES(?)").run(request.requestId);
		if(crash==="before") process.exit(81);
	});
	if(crash==="after") process.exit(82);
} catch(e) {
	if(!String(e.message).includes("capacity")) throw e;
	process.exitCode=2;
}
`;

function admitInProcess(
	directory: string,
	input: ReplayRequest,
	crash = "normal",
) {
	return Bun.spawn(
		[
			process.execPath,
			"-e",
			admissionProcess,
			join(__dirname, "replay-intent-store.ts"),
			directory,
			JSON.stringify(input),
			Buffer.from(body).toString("hex"),
			crash,
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
	);
}
it.each(["count", "bytes", "duplicate"] as const)(
	"serializes simultaneous %s admission and business state",
	async (mode) => {
		const input = request("first");
		const charge = body.length + Buffer.byteLength(JSON.stringify(input)) + 128;
		using run = fixture(
			mode === "bytes" ? { maxBytes: charge } : { maxPending: 1 },
		);
		using db = new DatabaseSync(run.store.statePath);
		db.exec("CREATE TABLE business(id TEXT PRIMARY KEY) STRICT");
		const contenders = [
			admitInProcess(run.directory, input),
			admitInProcess(
				run.directory,
				mode === "duplicate" ? input : request("other"),
			),
		];
		try {
			await Promise.all(contenders.map(checkpoint));
			for (const child of contenders) child.stdin.end();
			const exits = await Promise.all(contenders.map((child) => child.exited));
			expect(exits.toSorted()).toEqual(mode === "duplicate" ? [0, 0] : [0, 2]);
			const rows = db.prepare("SELECT id FROM business").all();
			expect(rows).toHaveLength(1);
			expect(run.store.page().map((row) => row.requestId)).toEqual(
				rows.map((row) => String(row.id)),
			);
		} finally {
			await Promise.all(
				contenders
					.filter((child) => child.exitCode === null)
					.map(killAtCheckpoint),
			);
		}
	},
);
it("recovers exactly the committed business transaction when its process exits on either side of commit", async () => {
	using run = fixture();
	using db = new DatabaseSync(run.store.statePath);
	db.exec("CREATE TABLE business(id TEXT PRIMARY KEY) STRICT");
	for (const phase of ["before", "after"]) {
		const child = admitInProcess(run.directory, request(phase), phase);
		try {
			await checkpoint(child);
			child.stdin.end();
			expect(await child.exited).toBe(phase === "before" ? 81 : 82);
		} finally {
			if (child.exitCode === null) await killAtCheckpoint(child);
		}
	}
	expect(run.store.page().map((intent) => intent.requestId)).toEqual(["after"]);
	expect(
		db
			.prepare("SELECT id FROM business")
			.all()
			.map((row) => row.id),
	).toEqual(["after"]);
});
