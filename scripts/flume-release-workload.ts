import assert from "node:assert/strict";

interface ClientSettlementEvidence {
	confirmedAttempts: number;
	confirmedPositions: number;
	unconfirmedAttempts: number;
	unconfirmedPositions: number;
	bothOutcomes: number;
	independentlySettledUnconfirmedPositions: number;
	nativeSettledPositions: number;
	hostReceipts: number;
	unresolvedObservedPositions: number;
	causes: Record<string, number>;
}

function verifyClientSettlement(
	proof: ClientSettlementEvidence,
	records: number,
	previous?: ClientSettlementEvidence,
) {
	const counts = [
		proof.confirmedAttempts,
		proof.confirmedPositions,
		proof.unconfirmedAttempts,
		proof.unconfirmedPositions,
		proof.bothOutcomes,
	];
	assert.ok(counts.every((n) => Number.isSafeInteger(n) && n >= 0));
	assert.equal(proof.confirmedAttempts === 0, proof.confirmedPositions === 0);
	assert.equal(
		proof.unconfirmedAttempts === 0,
		proof.unconfirmedPositions === 0,
	);
	assert.ok(proof.confirmedAttempts >= proof.confirmedPositions);
	assert.ok(proof.unconfirmedAttempts >= proof.unconfirmedPositions);
	assert.ok(
		proof.bothOutcomes <=
			Math.min(proof.confirmedPositions, proof.unconfirmedPositions),
	);
	assert.equal(
		proof.confirmedPositions + proof.unconfirmedPositions - proof.bothOutcomes,
		records,
	);
	assert.equal(
		proof.independentlySettledUnconfirmedPositions,
		proof.unconfirmedPositions,
	);
	assert.equal(proof.nativeSettledPositions, records);
	assert.equal(proof.hostReceipts, records);
	assert.equal(proof.unresolvedObservedPositions, 0);
	if (previous) {
		for (const field of [
			"confirmedAttempts",
			"confirmedPositions",
			"unconfirmedAttempts",
			"unconfirmedPositions",
			"bothOutcomes",
		] as const)
			assert.ok(
				proof[field] >= previous[field],
				`lost cumulative client evidence: ${field}`,
			);
		for (const [cause, count] of Object.entries(previous.causes))
			assert.ok(
				proof.causes[cause] >= count,
				"lost cumulative unconfirmed cause",
			);
	}

	const totals = Object.values(proof.causes);
	assert.ok(totals.every((n) => Number.isSafeInteger(n) && n > 0));
	assert.equal(
		totals.reduce((sum, n) => sum + n, 0),
		proof.unconfirmedAttempts,
	);
}

type Pacing = {
	startMs?: number;
	endMs?: number;
	triggerOffsetMs?: number;
	offerOffsetsMs?: number[];
	intervalMs: number;
	catchUpLimit: number;
	planned: number;
	issued: number;
	omitted: number;
	outsideWindow: number;
	lateByInterval: number;
	maxLagMs: number;
	maxEarlyMs: number;
	maxOffersInInterval: number;
	valid: boolean;
};
export interface WorkloadSample {
	limits?: { maxCount: number; maxBytes: number; timeoutMs: number };
	workerLimits?: {
		replicas: number;
		slotsPerReplica: number;
		waitersPerReplica: number;
		maxBytesPerSlot: number;
		niceAboveRunner: number;
	};
	pacingPolicy?: { producerWindowFraction: number; maxEarlyIntervals: number };
	pacing?: Pacing;
	timingCohorts?: {
		confirmedInWindow: number;
		confirmedAfterWindow: number;
		commitsInWindow: number;
		commitsAfterWindow: number;
		inWindowCommitsWithPositiveAck: number;
	};
	profile?: string;
	artifact?: {
		host?: string;
		platform?: string;
		osRelease?: string;
		arch?: string;
		cpu?: string;
		harnessSha256?: string;
		runtime?: { node?: string };
		packages?: Record<string, { version: string; builtTreeSha256?: string }>;
	};
	broker?: {
		broker?: string;
		replicas?: number;
		maxmemory?: string;
		appendfsync?: string;
		appendonly?: string;
		"maxmemory-policy"?: string;
		pressureThreshold?: number;
		replicaConfiguration?: Record<string, string>;
		streams?: {
			name: string;
			replicas: number;
			storage: string;
			maxBytes: number;
		}[];
		reserved?: number;
	};
	storage?: Record<
		string,
		{ fsyncDelayUs: number; shimLoaded: boolean; dataFilesystem: string }
	>;
	seed?: number;
	publishMs?: Record<string, Quantiles>;
	admittedToCommitMs?: Quantiles;
	commitToOracleMs?: Quantiles;
	commitToClientAckMs?: Quantiles;
	clockCalibrationErrorMs?: number[];
	cumulativePeaks?: Record<string, number>;
	resourcesAfterDrain?: {
		harnessAndWorkerTcp: number;
		nodes: Record<string, { diskBytes: number; rssBytes: number }>;
	};
	cumulativeNative?: number;
	cumulativeClientSettlements?: Record<string, ClientSettlementEvidence>;
	afterIngressDrainMs?: number;
	phase?: string;
	seconds?: number;
	settledInWindow?: number;
	settledPerSecond?: number | { min: number; max: number };
	distinctEffects?: [string, number][];
	counts?: {
		offered: number;
		confirmed: number;
		refused: number;
		rejected: number;
		unknown: number;
		unfinishedPublish: number;
	};
	unfinishedEffect?: number;
	unfinishedSettlement?: number;
	recovery?: {
		retainedFrameBytes: number;
		ingressDuringDrain: number;
		workersUnavailableMs: number;
		nativeRecordsAtCut: number;
		firstConfirmedByScopeMs: Record<string, number>;
		fullyDrainedMs: number;
	};
}

export function verifyWorkloadSamples(
	backend: string,
	scenario: string,
	kind: string,
	samples: WorkloadSample[],
	spread: WorkloadSample | undefined,
) {
	const jobs = kind === "jobs";
	const rate = jobs ? 100 : 200;
	const backlogSeconds = jobs ? 900 : 300;
	const expected: [string, number][] =
		scenario === "backlog"
			? [["workers-unavailable", backlogSeconds * rate]]
			: scenario === "burst"
				? [["burst", jobs ? 2500 : 2000]]
				: [
						["warmup", 15 * rate],
						...[1, 2, 3].map((n): [string, number] => [
							`steady-${n}`,
							60 * rate,
						]),
					];
	assert.deepEqual(
		samples.map((row) => row.phase),
		expected.map(([phase]) => phase),
	);
	const scopes = jobs ? ["complete"] : ["audit", "ship"];
	const rates: number[] = [];
	let cumulative = 0,
		sampledPositiveAcks = 0;
	for (const [index, sample] of samples.entries()) {
		const count = expected[index][1];
		const counts = sample.counts;
		assert.ok(counts);
		const offeredRate = scenario === "burst" ? (jobs ? 250 : 400) : rate;
		verifyPacing(sample.pacing, count, offeredRate);
		assert.equal(counts.offered, count);
		const outcomes = [
			counts.confirmed,
			counts.refused,
			counts.rejected,
			counts.unknown,
		];
		assert.ok(outcomes.every((n) => Number.isSafeInteger(n) && n >= 0));
		assert.equal(
			outcomes.reduce((sum, n) => sum + n, 0),
			count,
		);
		assert.equal(
			counts.confirmed,
			count,
			"reference cohort must be fully admitted",
		);
		cumulative += count;
		assert.equal(sample.cumulativeNative, cumulative);
		const settlements = sample.cumulativeClientSettlements;
		assert.ok(settlements);
		assert.deepEqual(Object.keys(settlements).sort(), scopes);
		for (const scope of scopes)
			verifyClientSettlement(
				settlements[scope],
				cumulative,
				samples[index - 1]?.cumulativeClientSettlements?.[scope],
			);
		verifyResources(sample, backend);
		assert.ok(sample.publishMs);
		for (const outcome of [
			"confirmed",
			"refused",
			"rejected",
			"unknown",
		] as const) {
			const n = verifyDistribution(sample.publishMs[outcome], count, true);
			assert.equal(n, counts[outcome], "publish latency uses the offer cohort");
		}
		const cohortEntitlements = count * scopes.length;
		const timed = sample.timingCohorts;
		assert.ok(
			timed &&
				Object.values(timed).every((v) => Number.isSafeInteger(v) && v >= 0),
			"timing endpoint cohorts",
		);
		assert.equal(
			timed.confirmedInWindow + timed.confirmedAfterWindow,
			counts.confirmed,
		);
		assert.ok(
			timed.confirmedAfterWindow <=
				(sample.cumulativePeaks?.producerOutstanding ?? -1),
			"post-window replies exceed outstanding publishes",
		);
		assert.equal(
			timed.commitsInWindow + timed.commitsAfterWindow,
			cohortEntitlements,
		);
		assert.equal(
			verifyDistribution(sample.admittedToCommitMs, cohortEntitlements),
			timed.confirmedInWindow * scopes.length,
			"admission-start latency cohort",
		);
		const commitCount = verifyDistribution(
			sample.commitToOracleMs,
			cohortEntitlements,
		);
		const positiveInWindow = verifyDistribution(
			sample.commitToClientAckMs,
			commitCount,
		);
		assert.equal(
			commitCount,
			timed.commitsInWindow,
			"commit-start oracle latency cohort",
		);
		assert.equal(
			positiveInWindow,
			timed.inWindowCommitsWithPositiveAck,
			"commit-start positive ACK latency cohort",
		);
		const unknownOnly = Object.values(settlements).reduce(
			(n, s) => n + s.unconfirmedPositions - s.bothOutcomes,
			0,
		);
		assert.ok(
			commitCount - positiveInWindow <= unknownOnly,
			"positive replies missing from commit cohort latency",
		);
		sampledPositiveAcks += positiveInWindow;
		assert.ok(
			sampledPositiveAcks <=
				Object.values(settlements).reduce(
					(n, s) => n + s.confirmedPositions,
					0,
				),
			"client ACK latency requires positive replies",
		);
		assert.deepEqual(
			sample.distinctEffects?.slice().sort(([a], [b]) => a.localeCompare(b)),
			scopes.map((scope) => [scope, cumulative]),
		);
		const seconds =
			scenario === "burst"
				? jobs
					? 10
					: 5
				: scenario === "backlog"
					? backlogSeconds
					: sample.phase === "warmup"
						? 15
						: 60;
		assert.ok(
			typeof sample.afterIngressDrainMs === "number" &&
				Number.isFinite(sample.afterIngressDrainMs) &&
				sample.afterIngressDrainMs >= 0,
		);
		const measuredSeconds = sample.seconds;
		assert.ok(
			typeof measuredSeconds === "number" &&
				Math.abs(measuredSeconds - seconds) < 1e-6,
		);
		const settled = sample.settledInWindow;
		assert.ok(
			typeof settled === "number" &&
				Number.isSafeInteger(settled) &&
				settled >= 0 &&
				settled <= count * scopes.length,
		);
		assert.ok(
			settled <= timed.commitsInWindow,
			"end-to-end settlement needs an in-window or earlier host effect for this offer cohort",
		);
		assert.equal(sample.settledPerSecond, settled / measuredSeconds);
		if (sample.phase !== "warmup") rates.push(settled / measuredSeconds);
		if (scenario === "steady" && sample.phase !== "warmup") {
			const incomplete = count * scopes.length - settled;
			assert.ok(
				incomplete <= 64 * scopes.length + 4 * 4,
				"insufficient end-to-end effects observed inside the steady window using the contiguous native settlement frontier",
			);
		}
		assert.equal(counts.unfinishedPublish, 0);
		assert.equal(sample.unfinishedEffect, 0);
		assert.equal(sample.unfinishedSettlement, 0);
		if (scenario !== "backlog") continue;
		const recovery = sample.recovery;
		assert.ok(recovery);
		assert.equal(settled, 0, "workers must stay unavailable during ingress");
		assert.equal(commitCount, 0, "business effects during worker outage");
		assert.equal(recovery.ingressDuringDrain, 0);
		assert.ok(
			Number.isSafeInteger(recovery.retainedFrameBytes) &&
				recovery.retainedFrameBytes >= count * (jobs ? 1024 : 512) &&
				recovery.retainedFrameBytes <= count * 65536,
			"retained backlog frame bytes",
		);
		assert.equal(counts.confirmed, count);
		assert.equal(recovery.nativeRecordsAtCut, count);
		assert.ok(
			Number.isFinite(recovery.workersUnavailableMs) &&
				recovery.workersUnavailableMs >= backlogSeconds * 1000,
		);
		assert.deepEqual(
			Object.keys(recovery.firstConfirmedByScopeMs).sort(),
			scopes,
		);
		assert.ok(Number.isFinite(recovery.fullyDrainedMs));
		for (const ms of Object.values(recovery.firstConfirmedByScopeMs)) {
			assert.ok(
				Number.isFinite(ms) &&
					ms >= 0 &&
					ms <= 60_000 &&
					ms <= recovery.fullyDrainedMs,
			);
		}
	}
	assert.deepEqual(spread?.settledPerSecond, {
		min: Math.min(...rates),
		max: Math.max(...rates),
	});
}

interface Quantiles {
	n: number;
	p50: number | null;
	p95: number | null;
	p99: number | null;
}
function verifyDistribution(
	stats: Quantiles | undefined,
	maximum: number,
	nonnegative = false,
) {
	assert.ok(
		stats &&
			Number.isSafeInteger(stats.n) &&
			stats.n >= 0 &&
			stats.n <= maximum,
		"distribution observation count",
	);
	const { p50, p95, p99 } = stats;
	if (!stats.n) assert.deepEqual([p50, p95, p99], [null, null, null]);
	else {
		assert.ok(
			typeof p50 === "number" &&
				Number.isFinite(p50) &&
				typeof p95 === "number" &&
				Number.isFinite(p95) &&
				typeof p99 === "number" &&
				Number.isFinite(p99) &&
				p50 <= p95 &&
				p95 <= p99,
			"measured quantiles",
		);
		if (nonnegative) assert.ok(p50 >= 0);
	}
	return stats.n;
}

export function verifyMeasuredEnvironment(
	a: WorkloadSample["artifact"],
	node: string,
	archives: { name: string; version: string }[],
) {
	assert.ok(a);
	assert.equal(a.runtime?.node, node);
	for (const field of [a.host, a.platform, a.osRelease, a.arch, a.cpu])
		assert.ok(typeof field === "string" && field.trim());
	const hash = /^[a-f0-9]{64}$/;
	assert.match(a.harnessSha256 ?? "", hash);
	for (const dep of archives) {
		const installed: { version: string; builtTreeSha256?: string } | undefined =
			a.packages?.[dep.name];
		assert.equal(installed?.version, dep.version);
		assert.match(installed?.builtTreeSha256 ?? "", hash);
	}
	for (const [name, version] of Object.entries({
		redis: "6.3.1",
		"@redis/client": "6.3.1",
		"@nats-io/jetstream": "3.4.0",
		"@nats-io/nats-core": "3.4.0",
		"@nats-io/transport-node": "3.4.0",
	}))
		assert.equal(a.packages?.[name]?.version, version);
}

export function verifyWorkloadStart(
	start: WorkloadSample,
	node: string,
	backend: string,
	scenario: string,
	kind: string,
	archives: { name: string; version: string }[],
) {
	assert.equal(start.profile, "replicated");
	assert.deepEqual(start.limits, {
		maxCount: 64,
		maxBytes: 2 * 1024 ** 2,
		timeoutMs: 5000,
	});
	assert.deepEqual(start.workerLimits, {
		replicas: 4,
		slotsPerReplica: 4,
		waitersPerReplica: 1,
		maxBytesPerSlot: backend === "redis" ? 65536 : 66048,
		niceAboveRunner: scenario === "burst" ? 10 : 0,
	});
	assert.deepEqual(start.pacingPolicy, {
		producerWindowFraction: 1 / 8,
		maxEarlyIntervals: 1,
	});
	assert.ok(
		typeof start.seed === "number" &&
			Number.isSafeInteger(start.seed) &&
			start.seed >= 0 &&
			start.seed <= 0xffffffff,
		"workload seed",
	);
	verifyMeasuredEnvironment(start.artifact, node, archives);
	const profile = start.broker;
	assert.ok(profile);
	if (backend === "redis") {
		assert.equal(profile.broker, "8.10.3");
		assert.equal(profile.replicas, 1);
		assert.equal(profile.pressureThreshold, 0.75);
		const expected = {
			"maxmemory-policy": "noeviction",
			maxmemory: String(1024 ** 3),
			appendonly: "yes",
			appendfsync: "always",
		};
		assert.deepEqual(profile.replicaConfiguration, expected);
		for (const key of Object.keys(expected) as (keyof typeof expected)[])
			assert.equal(profile[key], expected[key]);
		const qualifiedFsync = {
			fsyncDelayUs: 1000,
			shimLoaded: true,
			dataFilesystem: "tmpfs",
		};
		assert.deepEqual(
			start.storage,
			{ primary: qualifiedFsync, replica: qualifiedFsync },
			"Redis capacity runs on the qualified 1 ms fsync storage",
		);
		return;
	}
	assert.equal(profile.broker, "2.15.3");
	const memoryStore = {
		fsyncDelayUs: 0,
		shimLoaded: false,
		dataFilesystem: "tmpfs",
	};
	assert.deepEqual(
		start.storage,
		{ "nats-a": memoryStore, "nats-b": memoryStore, "nats-c": memoryStore },
		"JetStream capacity runs with every server's store on tmpfs",
	);
	const streams = profile.streams;
	assert.ok(streams);
	const members = kind === "jobs" ? 1 : 2;
	assert.equal(streams.length, 1 + 3 * members);
	assert.equal(new Set(streams.map((s) => s.name)).size, streams.length);
	const roleBytes: Record<string, number> = {
		live: 0,
		replay: 0,
		parking: 0,
		control: 0,
	};
	const roles: string[] = [];
	for (const stream of streams) {
		assert.equal(stream.replicas, 3);
		assert.equal(stream.storage, "file");
		assert.ok(Number.isSafeInteger(stream.maxBytes) && stream.maxBytes > 0);
		const role = stream.name.split("~")[2];
		assert.ok(Object.hasOwn(roleBytes, role));
		roles.push(role);
		roleBytes[role] += stream.maxBytes;
	}
	assert.deepEqual(
		roles.sort(),
		[
			"live",
			...Array.from({ length: members }, () => [
				"replay",
				"parking",
				"control",
			]).flat(),
		].sort(),
	);
	assert.equal(roleBytes.live + roleBytes.replay, 768 * 1024 ** 2);
	assert.equal(roleBytes.parking + roleBytes.control, 256 * 1024 ** 2);
	assert.equal(profile.reserved, 1024 ** 3);
}

function verifyResources(sample: WorkloadSample, backend: string) {
	const calibration = sample.clockCalibrationErrorMs;
	assert.ok(
		calibration?.length === 4 &&
			calibration.every((n) => Number.isFinite(n) && n >= 0),
		"four worker clock calibrations",
	);
	const resources = sample.resourcesAfterDrain,
		peaks = sample.cumulativePeaks;
	assert.ok(resources && peaks);
	for (const [key, max] of [
		["producerCredits", 64],
		["producerCreditBytes", 2 * 1024 ** 2],
		["workerDeliveryCredits", 16],
		["workerDeliveryWaiters", 4],
		["workerDeliveryBytes", 16 * (backend === "redis" ? 65536 : 66048)],
	] as const)
		assert.ok(
			Number.isSafeInteger(peaks[key]) && peaks[key] >= 0 && peaks[key] <= max,
			key,
		);
	assert.ok(peaks.producerCredits > 0 && peaks.producerCreditBytes > 0);
	assert.ok(
		peaks.workerDeliveryCredits > 0 && peaks.workerDeliveryBytes > 0,
		"worker delivery observations",
	);
	assert.ok(
		Number.isSafeInteger(peaks.producerOutstanding) &&
			peaks.producerOutstanding >= peaks.producerCredits,
	);
	// Successful cohorts have no rejected offers. Only a bounded timer catch-up group
	// can have immediately completed API calls awaiting their promise callbacks.
	assert.ok(peaks.producerOutstanding <= 64 + 8, "outstanding producer calls");
	assert.ok(
		peaks.workerDeliveryBytes >= peaks.workerDeliveryCredits * 65536 &&
			peaks.workerDeliveryBytes <=
				peaks.workerDeliveryCredits * (backend === "redis" ? 65536 : 66048),
	);
	const nodes =
		backend === "redis"
			? ["primary", "replica"]
			: ["nats-a", "nats-b", "nats-c"];
	assert.deepEqual(Object.keys(resources.nodes).sort(), nodes);
	assert.ok(
		Number.isSafeInteger(resources.harnessAndWorkerTcp) &&
			resources.harnessAndWorkerTcp > 0,
	);
	assert.ok(
		peaks.sampledTcpConnections >= resources.harnessAndWorkerTcp &&
			Number.isSafeInteger(peaks.sampledTcpConnections),
	);
	for (const key of [
		"parentHeapBytes",
		"workersHeapBytes",
		...(backend === "redis"
			? [
					"aofBytes",
					"replicaAofBytes",
					"serverMemoryBytes",
					"replicaMemoryBytes",
				]
			: ["nativeLiveBytes", "accountStoreBytes"]),
	])
		assert.ok(Number.isSafeInteger(peaks[key]) && peaks[key] > 0, key);
	for (const node of nodes) {
		const usage: { diskBytes: number; rssBytes: number } =
			resources.nodes[node];
		for (const [metric, actual] of [
			["Disk", usage.diskBytes],
			["Rss", usage.rssBytes],
		] as const) {
			const peak: number = peaks[`${node}${metric}Bytes`];
			assert.ok(
				Number.isSafeInteger(actual) &&
					actual >= (metric === "Rss" ? 1 : 0) &&
					Number.isSafeInteger(peak) &&
					peak >= actual,
				`${node} ${metric}`,
			);
		}
	}
}

function verifyPacing(p: Pacing | undefined, planned: number, rate: number) {
	const label = "invalid offered workload: ingress timing";
	assert.ok(p, label);
	assert.equal(p.planned, planned, label);
	assert.equal(p.issued, planned, label);
	assert.equal(p.omitted, 0, label);
	assert.equal(p.outsideWindow, 0, label);
	assert.equal(p.intervalMs, 1000 / rate, label);
	assert.equal(p.catchUpLimit, 8, label);
	assert.ok(
		Number.isSafeInteger(p.lateByInterval) &&
			p.lateByInterval >= 0 &&
			p.lateByInterval <= planned,
		label,
	);
	assert.ok(
		Number.isFinite(p.maxLagMs) &&
			p.maxLagMs >= 0 &&
			p.maxLagMs <= 8 * p.intervalMs,
		label,
	);
	assert.ok(
		Number.isFinite(p.maxEarlyMs) &&
			p.maxEarlyMs >= 0 &&
			p.maxEarlyMs <= p.intervalMs,
		label,
	);
	assert.ok(
		Number.isSafeInteger(p.maxOffersInInterval) &&
			p.maxOffersInInterval >= 1 &&
			p.maxOffersInInterval <= 8,
		label,
	);
	assert.equal(p.valid, true, label);
}
