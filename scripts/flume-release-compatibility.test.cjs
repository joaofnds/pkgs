const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("Flume publication accepts only the CI-qualified version, revision, matrix and archive", () => {
	const root = join(__dirname, "..");
	const directory = mkdtempSync(join(tmpdir(), "flume-release-dry-run-"));
	const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
	try {
		const archives = join(directory, "archives");
		mkdirSync(archives);
		const file = join(archives, "flume.tgz");
		execFileSync(
			"bun",
			["pm", "pack", "--ignore-scripts", "--filename", file],
			{ cwd: join(root, "packages/flume"), stdio: "pipe" },
		);
		const exact = readFileSync(file);
		const versions = Object.fromEntries(
			["flume", "flume-redis", "flume-nats", "throughput"].map((name) => {
				const pkg = require(join(root, "packages", name, "package.json"));
				return [pkg.name, pkg.version];
			}),
		);
		const passed = [];
		for (const node of ["24.22.3", "26.13.1"]) {
			passed.push(`${node} packed-quickstart`, `${node} packed-faults`);
			for (const scenario of ["steady", "burst", "backlog"])
				for (const backend of ["redis", "nats"])
					for (const kind of ["jobs", "events"])
						passed.push([node, scenario, backend, kind].join(" "));
		}
		const record = {
			revision: execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: root,
				encoding: "utf8",
			}).trim(),
			run: "isolated-contract-test",
			attempt: "1",
			versions,
			candidates: ["flume"],
			passed,
			archives: Object.entries(versions).map(([name, version]) => ({
				name,
				version,
				digest: hash(exact),
			})),
		};
		const dryRun = (receipt, pin) => {
			const bytes = JSON.stringify(receipt);
			writeFileSync(join(directory, "qualification.json"), bytes);
			return spawnSync(
				"bun",
				[join(__dirname, "flume-release.ts"), "publish", "--dryRun"],
				{
					cwd: root,
					encoding: "utf8",
					env: {
						...process.env,
						GITHUB_RUN_ID: record.run,
						GITHUB_RUN_ATTEMPT: "1",
						NX_DRY_RUN: "true",
						NX_TASK_TARGET_PROJECT: "@joaofnds/flume",
						FLUME_RELEASE_DIRECTORY: directory,
						FLUME_QUALIFICATION_SHA256: pin ?? hash(bytes),
					},
				},
			);
		};
		const rejected = (receipt, reason, pin) => {
			const result = dryRun(receipt, pin);
			assert.equal(result.status, 1, result.stdout);
			assert.match(result.stderr, reason);
		};
		rejected(record, /missing FLUME_QUALIFICATION_SHA256/, "");
		rejected(
			{ ...record, candidates: [] },
			/differs from the CI result/,
			hash(JSON.stringify(record)),
		);
		rejected({ ...record, revision: "stale" }, /stale release revision/);
		rejected({ ...record, attempt: "2" }, /stale qualification attempt/);
		rejected({ ...record, versions: {} }, /stale package versions/);
		rejected(
			{ ...record, passed: passed.slice(0, -1) },
			/incomplete qualification matrix/,
		);
		writeFileSync(file, Buffer.concat([exact, Buffer.from("rebuild")]));
		rejected(record, /qualified archive changed/);
		const contents = join(directory, "package");
		mkdirSync(contents);
		for (const [name, version, reason] of [
			[
				"@joaofnds/other",
				versions["@joaofnds/flume"],
				/archive package name differs/,
			],
			["@joaofnds/flume", "99.0.0", /archive package version differs/],
		]) {
			writeFileSync(
				join(contents, "package.json"),
				JSON.stringify({ name, version }),
			);
			execFileSync("tar", ["-czf", file, "-C", directory, "package"]);
			const alternate = {
				...record,
				archives: record.archives.map((entry) => ({
					...entry,
					digest: hash(readFileSync(file)),
				})),
			};
			rejected(alternate, reason);
		}
		writeFileSync(file, exact);
		const accepted = dryRun(record);
		assert.equal(accepted.status, 0, accepted.stderr);
		assert.match(accepted.stdout, /dry.run/i);
		assert.ok(
			accepted.stdout.includes(
				`@joaofnds/flume@${versions["@joaofnds/flume"]}`,
			),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("qualifying an unrelated release skips brokers and an unpublished Flume or throughput version requires both Node tuples", () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-registry-control-"));
	const root = join(__dirname, "..");
	try {
		const preload = join(directory, "registry.cjs");
		writeFileSync(
			preload,
			`globalThis.fetch = async function(url) {
			const name = decodeURIComponent(new URL(url).pathname.slice(1));
			if (name === "@joaofnds/" + process.env.TEST_UNPUBLISHED) return new Response(null,{status:404});
			const pkg = require(process.cwd()+"/packages/"+name.split("/")[1]+"/package.json");
			return Response.json({name,versions:{[pkg.version]:{dist:{integrity:"unused",tarball:"unused"}}}});
		};`,
		);
		const check = (unpublished) =>
			spawnSync(
				"bun",
				["--preload", preload, "scripts/flume-release.ts", "qualify"],
				{
					cwd: root,
					encoding: "utf8",
					env: {
						...process.env,
						TEST_UNPUBLISHED: unpublished,
						FLUME_QUALIFICATION_NODES: "",
						FLUME_RELEASE_DIRECTORY: directory,
						GITHUB_RUN_ID: "qualification-test",
						GITHUB_RUN_ATTEMPT: "1",
						GITHUB_OUTPUT: join(directory, "output"),
						NODE_AUTH_TOKEN: "fixture",
					},
				},
			);
		const unchanged = check("");
		assert.equal(unchanged.status, 0, unchanged.stderr);
		const receipt = readFileSync(join(directory, "qualification.json"));
		assert.deepEqual(JSON.parse(receipt).candidates, []);
		assert.equal(
			readFileSync(join(directory, "output"), "utf8"),
			`digest=${createHash("sha256").update(receipt).digest("hex")}\n`,
		);
		for (const name of ["flume", "throughput"]) {
			const unpublished = check(name);
			assert.equal(unpublished.status, 1, name);
			assert.match(unpublished.stderr, /missing FLUME_QUALIFICATION_NODES/);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("packed adapters pin the core and throughput versions packed with them, sharing the host's core", () => {
	const root = join(__dirname, "..");
	const directory = mkdtempSync(join(tmpdir(), "flume-pins-"));
	const version = (name) =>
		require(join(root, "packages", name, "package.json")).version;
	const internal = (dependencies = {}) =>
		Object.fromEntries(
			Object.entries(dependencies).filter(([name]) =>
				name.startsWith("@joaofnds/"),
			),
		);
	try {
		const pins = Object.fromEntries(
			["flume-redis", "flume-nats"].map((name) => {
				const file = join(directory, `${name}.tgz`);
				execFileSync(
					"bun",
					["pm", "pack", "--ignore-scripts", "--filename", file],
					{ cwd: join(root, "packages", name), stdio: "pipe" },
				);
				const manifest = JSON.parse(
					execFileSync("tar", ["-xOzf", file, "package/package.json"], {
						encoding: "utf8",
					}),
				);
				return [
					name,
					{
						dependencies: internal(manifest.dependencies),
						peerDependencies: internal(manifest.peerDependencies),
					},
				];
			}),
		);

		const core = { "@joaofnds/flume": version("flume") };
		assert.deepEqual(pins, {
			"flume-redis": {
				dependencies: { "@joaofnds/throughput": version("throughput") },
				peerDependencies: core,
			},
			"flume-nats": { dependencies: {}, peerDependencies: core },
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("an unpublished throughput version is not published without the full matrix", () => {
	const root = join(__dirname, "..");
	const directory = mkdtempSync(join(tmpdir(), "flume-throughput-gate-"));
	try {
		const versions = Object.fromEntries(
			["flume", "flume-redis", "flume-nats", "throughput"].map((name) => {
				const pkg = require(join(root, "packages", name, "package.json"));
				return [pkg.name, pkg.version];
			}),
		);
		const receipt = JSON.stringify({
			revision: execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: root,
				encoding: "utf8",
			}).trim(),
			run: "throughput-gate-test",
			attempt: "1",
			versions,
			candidates: ["throughput"],
			archives: [],
			passed: [],
		});
		writeFileSync(join(directory, "qualification.json"), receipt);

		const result = spawnSync(
			"bun",
			[join(__dirname, "flume-release.ts"), "publish", "--dryRun"],
			{
				cwd: root,
				encoding: "utf8",
				env: {
					...process.env,
					GITHUB_RUN_ID: "throughput-gate-test",
					GITHUB_RUN_ATTEMPT: "1",
					NX_TASK_TARGET_PROJECT: "@joaofnds/throughput",
					FLUME_RELEASE_DIRECTORY: directory,
					FLUME_QUALIFICATION_SHA256: createHash("sha256")
						.update(receipt)
						.digest("hex"),
				},
			},
		);

		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /incomplete qualification matrix/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("every qualified library publishes through the qualification gate", () => {
	const root = join(__dirname, "..");
	const commands = Object.fromEntries(
		["flume", "flume-redis", "flume-nats", "throughput"].map((name) => {
			const project = JSON.parse(
				execFileSync(
					"bun",
					["run", "nx", "show", "project", `@joaofnds/${name}`, "--json"],
					{
						cwd: root,
						encoding: "utf8",
						env: { ...process.env, NX_DAEMON: "false" },
					},
				),
			);
			return [name, project.targets["nx-release-publish"].options.command];
		}),
	);

	assert.deepEqual(commands, {
		flume: "bun scripts/flume-release.ts publish",
		"flume-redis": "bun scripts/flume-release.ts publish",
		"flume-nats": "bun scripts/flume-release.ts publish",
		throughput: "bun scripts/flume-release.ts publish",
	});
});

test("a local qualification with no named gates runs the whole matrix", () => {
	const { matrix, selectedGates } = require("./flume-release-evidence.ts");

	assert.deepEqual(selectedGates([]), matrix());
});

test("a local qualification runs only the named gates, in matrix order", () => {
	const { selectedGates } = require("./flume-release-evidence.ts");

	const gates = selectedGates([
		"26.13.1 steady redis jobs",
		"24.22.3 packed-faults",
	]);

	assert.deepEqual(gates, [
		"24.22.3 packed-faults",
		"26.13.1 steady redis jobs",
	]);
});

test("a local qualification refuses a gate outside the matrix", () => {
	const { selectedGates } = require("./flume-release-evidence.ts");

	assert.throws(
		() =>
			selectedGates(["24.22.3 steady redis jobs", "24.22.3 steady kafka jobs"]),
		{
			name: "AssertionError",
			message: "unknown qualification gates: 24.22.3 steady kafka jobs",
		},
	);
});

test("qualification reads every observation a gate's processes recorded, in each process's order", async () => {
	const { readObservations } = require("./flume-release-evidence.ts");
	const recorder = join(
		__dirname,
		"../packages/flume-bench/qualification/observations.ts",
	);
	const { OBSERVATION_DIRECTORY } = require(recorder);
	const directory = mkdtempSync(join(tmpdir(), "flume-observations-"));
	const record = (...observations) =>
		execFileSync(
			process.execPath,
			[
				"-e",
				"const { recordObservation } = require(process.argv[1]); for (const row of JSON.parse(process.argv[2])) recordObservation(row);",
				recorder,
				JSON.stringify(observations),
			],
			{ env: { ...process.env, [OBSERVATION_DIRECTORY]: directory } },
		);
	try {
		record(
			{ suite: "first", type: "start" },
			{ suite: "first", type: "sample" },
		);
		record({ suite: "second", type: "start" });

		const observations = await readObservations(directory);

		assert.deepEqual(
			{ ...Object.groupBy(observations, (row) => row.suite) },
			{
				first: [
					{ suite: "first", type: "start" },
					{ suite: "first", type: "sample" },
				],
				second: [{ suite: "second", type: "start" }],
			},
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("each Node quickstart has both real adapters, each use case, ambiguity and tuning", () => {
	const { validateObservations } = require("./flume-release-evidence.ts");
	const gate = "24.22.3 packed-quickstart";
	const archives = [
		{ name: "@joaofnds/flume", version: "1.0.0", digest: "archive-under-test" },
	];
	const rows = [{ artifacts: archives }];
	for (const adapter of ["redis", "nats"]) {
		const base = { node: "v24.22.3", adapter };
		for (const useCase of ["job", "service-event", "tuned"]) {
			rows.push({
				...base,
				type: "packed-provision",
				operator:
					adapter === "redis"
						? "RedisTopologyOperator"
						: "NatsTopologyOperator",
				useCase,
				authority: require("node:crypto").randomUUID(),
				generation: require("node:crypto").randomUUID(),
			});
		}
		rows.push(
			{ ...base, publish: "unknown" },
			{ ...base, effects: 1, parked: 1 },
			{ ...base, effects: 2, parked: 2 },
			{
				...base,
				tunedPublishCount: 32,
				transientAttempts: 2,
				customDelayCalls: adapter === "redis" ? 0 : 1,
			},
		);
	}
	validateObservations(gate, archives, rows);
	for (const removed of rows) {
		assert.throws(() =>
			validateObservations(
				gate,
				archives,
				rows.filter((row) => row !== removed),
			),
		);
	}
	assert.throws(() =>
		validateObservations("26.13.1 packed-quickstart", archives, rows),
	);
});

test("a completed workload reports its exact runtime, replicated broker, broker storage and resolved peers", () => {
	const { validateObservations } = require("./flume-release-evidence.ts");
	const gate = "26.13.1 backlog redis events";
	const archives = [
		{ name: "@joaofnds/flume", version: "0.1.0", digest: "archive-under-test" },
	];
	const packages = Object.fromEntries(
		Object.entries({
			"@joaofnds/flume": "0.1.0",
			redis: "6.3.1",
			"@redis/client": "6.3.1",
			"@nats-io/jetstream": "3.4.0",
			"@nats-io/nats-core": "3.4.0",
			"@nats-io/transport-node": "3.4.0",
		}).map(([name, version]) => [name, { version }]),
	);
	const digest = "ab".repeat(32);
	packages["@joaofnds/flume"].builtTreeSha256 = digest;
	const durableRedis = {
		maxmemory: String(1024 ** 3),
		"maxmemory-policy": "noeviction",
		appendonly: "yes",
		appendfsync: "always",
	};
	const {
		storageRecord,
	} = require("../packages/flume-bench/qualification/workload-environment.ts");
	const qualifiedFsyncNode = storageRecord("delay=1000\nshim=1\nfs=tmpfs\n");
	const qualifiedStorage = {
		primary: qualifiedFsyncNode,
		replica: qualifiedFsyncNode,
	};
	const empty = { n: 0, p50: null, p95: null, p99: null };
	const distribution = (n) =>
		n ? { n, p50: 2, p95: 3, p99: 9 } : { ...empty };
	const publish = (count) => ({
		confirmed: distribution(count),
		refused: empty,
		rejected: empty,
		unknown: empty,
	});
	const pacing = (planned, rate) => ({
		planned,
		issued: planned,
		omitted: 0,
		outsideWindow: 0,
		lateByInterval: 0,
		maxLagMs: 2,
		maxEarlyMs: 0,
		maxOffersInInterval: 2,
		intervalMs: 1000 / rate,
		catchUpLimit: 8,
		valid: true,
	});
	const resources = {
		harnessAndWorkerTcp: 16,
		nodes: {
			primary: { rssBytes: 10000, diskBytes: 1000 },
			replica: { rssBytes: 10000, diskBytes: 1000 },
		},
	};
	const peaks = {
		sampledTcpConnections: 16,
		producerCredits: 12,
		producerCreditBytes: 90000,
		producerOutstanding: 12,
		workerDeliveryCredits: 16,
		workerDeliveryBytes: 16 * 65536,
		workerDeliveryWaiters: 4,
		parentHeapBytes: 8000,
		workersHeapBytes: 24000,
		serverMemoryBytes: 5000,
		replicaMemoryBytes: 5000,
		aofBytes: 1000,
		replicaAofBytes: 1000,
		primaryDiskBytes: 1000,
		primaryRssBytes: 10000,
		replicaDiskBytes: 1000,
		replicaRssBytes: 10000,
	};
	const cell = { backend: "redis", kind: "events", scenario: "backlog" };
	const start = {
		...cell,
		type: "start",
		profile: "replicated",
		seed: 370067,
		limits: { maxCount: 64, maxBytes: 2 * 1024 ** 2, timeoutMs: 5000 },
		workerLimits: {
			replicas: 4,
			slotsPerReplica: 4,
			waitersPerReplica: 1,
			maxBytesPerSlot: 65536,
			niceAboveRunner: 0,
		},
		pacingPolicy: { producerWindowFraction: 1 / 8, maxEarlyIntervals: 1 },
		broker: {
			broker: "8.10.3",
			replicas: 1,
			pressureThreshold: 0.75,
			...durableRedis,
			replicaConfiguration: durableRedis,
		},
		storage: qualifiedStorage,
		artifact: {
			host: "test-host",
			platform: "linux",
			osRelease: "6.10",
			arch: "x64",
			cpu: "test-cpu",
			harnessSha256: digest,
			runtime: { node: "26.13.1" },
			packages,
		},
	};
	const done = {
		...cell,
		type: "spread",
		settledPerSecond: { min: 0, max: 0 },
	};
	const settlements = (positions) =>
		Object.fromEntries(
			["ship", "audit"].map((scope) => [
				scope,
				{
					confirmedAttempts: positions,
					confirmedPositions: positions - 1,
					unconfirmedAttempts: 2,
					unconfirmedPositions: 2,
					bothOutcomes: 1,
					causes: { SettlementUnconfirmedError: 2 },
					independentlySettledUnconfirmedPositions: 2,
					nativeSettledPositions: positions,
					hostReceipts: positions,
					unresolvedObservedPositions: 0,
					unconfirmedExamples: [],
				},
			]),
		);
	const sample = {
		...cell,
		type: "sample",
		cumulativeNative: 60000,
		cumulativeClientSettlements: settlements(60000),
		phase: "workers-unavailable",
		pacing: pacing(60000, 200),
		timingCohorts: {
			confirmedInWindow: 59999,
			confirmedAfterWindow: 1,
			commitsInWindow: 0,
			commitsAfterWindow: 120000,
			inWindowCommitsWithPositiveAck: 0,
		},
		publishMs: publish(60000),
		admittedToCommitMs: distribution(119998),
		commitToOracleMs: empty,
		commitToClientAckMs: empty,
		clockCalibrationErrorMs: [0.05, 0.07, 0.03, 0.11],
		resourcesAfterDrain: resources,
		cumulativePeaks: peaks,
		afterIngressDrainMs: 80002,
		seconds: 300,
		settledInWindow: 0,
		settledPerSecond: 0,
		distinctEffects: [
			["ship", 60000],
			["audit", 60000],
		],
		counts: {
			offered: 60000,
			confirmed: 60000,
			refused: 0,
			rejected: 0,
			unknown: 0,
			unfinishedPublish: 0,
		},
		unfinishedEffect: 0,
		unfinishedSettlement: 0,
		recovery: {
			workersUnavailableMs: 300000,
			ingressDuringDrain: 0,
			retainedFrameBytes: 112320000,
			nativeRecordsAtCut: 60000,
			firstConfirmedByScopeMs: { ship: 2, audit: 40 },
			fullyDrainedMs: 80000,
		},
	};
	const verify = (observed, end = done, samples = [sample]) =>
		validateObservations(gate, archives, [
			{ artifacts: archives },
			observed,
			...samples,
			end,
		]);
	verify(start);
	const streams = [
		["live", 384],
		["replay", 192],
		["parking", 127],
		["control", 1],
		["replay", 192],
		["parking", 127],
		["control", 1],
	].map(([role, mb], i) => ({
		name: `flume_v3~fixture~${role}~${i}`,
		replicas: 3,
		storage: "file",
		maxBytes: mb * 1024 ** 2,
	}));
	const nodeNames = ["nats-a", "nats-b", "nats-c"];
	const memoryStore = storageRecord("delay=\nshim=0\nfs=tmpfs\n");
	const natsStart = {
		...start,
		storage: Object.fromEntries(nodeNames.map((n) => [n, memoryStore])),
		workerLimits: { ...start.workerLimits, maxBytesPerSlot: 66048 },
		backend: "nats",
		broker: { broker: "2.15.3", streams, reserved: 1024 ** 3 },
	};
	const natsSample = {
		...sample,
		backend: "nats",
		resourcesAfterDrain: {
			...resources,
			nodes: Object.fromEntries(
				nodeNames.map((n) => [n, { rssBytes: 12000, diskBytes: 900 }]),
			),
		},
		cumulativePeaks: {
			...peaks,
			accountStoreBytes: 1000,
			nativeLiveBytes: 900,
			...Object.fromEntries(
				nodeNames.flatMap((n) => [
					[`${n}DiskBytes`, 1000],
					[`${n}RssBytes`, 12000],
				]),
			),
		},
	};
	const natsGate = (native) =>
		validateObservations("26.13.1 backlog nats events", archives, [
			{ artifacts: archives },
			native,
			natsSample,
			{ ...done, backend: "nats" },
		]);
	natsGate(natsStart);
	for (const change of [
		{ replicas: 1 },
		{ storage: "memory" },
		{ maxBytes: 512 },
	])
		assert.throws(() =>
			natsGate({
				...natsStart,
				broker: {
					...natsStart.broker,
					streams: [{ ...streams[0], ...change }, ...streams.slice(1)],
				},
			}),
		);
	for (const storage of [
		undefined,
		{ "nats-a": memoryStore, "nats-b": memoryStore },
		...nodeNames.flatMap((node) =>
			[
				"delay=\nshim=0\nfs=ext4\n",
				"delay=1000\nshim=0\nfs=tmpfs\n",
				"delay=\nshim=1\nfs=tmpfs\n",
				"delay=1000\nshim=1\nfs=tmpfs\n",
			].map((output) => ({
				...natsStart.storage,
				[node]: storageRecord(output),
			})),
		),
	])
		assert.throws(() => natsGate({ ...natsStart, storage }));

	assert.throws(() =>
		verify(start, { ...done, settledPerSecond: { min: 1, max: 1 } }),
	);
	const steady = { ...cell, scenario: "steady" };
	let running = 0;
	const windows = [15, 60, 60, 60].map((seconds, i) => {
		const count = seconds * 200;
		running += count;
		return {
			...sample,
			...steady,
			phase: i ? `steady-${i}` : "warmup",
			seconds,
			counts: { ...sample.counts, confirmed: count, offered: count },
			cumulativeNative: running,
			pacing: pacing(count, 200),
			timingCohorts: {
				confirmedInWindow: count - 1,
				confirmedAfterWindow: 1,
				commitsInWindow: count * 2 - 40,
				commitsAfterWindow: 40,
				inWindowCommitsWithPositiveAck: count * 2 - 41,
			},
			publishMs: publish(count),
			admittedToCommitMs: distribution(count * 2 - 2),
			commitToOracleMs: distribution(count * 2 - 40),
			commitToClientAckMs: distribution(count * 2 - 41),
			cumulativeClientSettlements: settlements(running),
			distinctEffects: [
				["ship", running],
				["audit", running],
			],
			settledInWindow: count * 2 - 60,
			settledPerSecond: (count * 2 - 60) / seconds,
		};
	});
	const steadyDone = {
		...done,
		...steady,
		settledPerSecond: { min: 399, max: 399 },
	};
	const checkSteady = (samples) =>
		validateObservations("26.13.1 steady redis events", archives, [
			{ artifacts: archives },
			{ ...start, ...steady },
			...samples,
			steadyDone,
		]);
	checkSteady(windows);
	assert.throws(() => checkSteady(windows.slice(1)));
	assert.throws(() =>
		checkSteady([
			...windows.slice(0, 3),
			{
				...windows[3],
				counts: { ...windows[3].counts, confirmed: 1, refused: 11999 },
			},
		]),
	);
	assert.throws(() =>
		checkSteady([
			...windows.slice(0, 3),
			{ ...windows[3], settledInWindow: 15000, settledPerSecond: 250 },
		]),
	);
	for (const mutation of [
		{
			admittedToCommitMs: empty,
			commitToOracleMs: empty,
			commitToClientAckMs: empty,
		},
		{
			timingCohorts: {
				confirmedInWindow: 0,
				confirmedAfterWindow: 12000,
				commitsInWindow: 0,
				commitsAfterWindow: 24000,
				inWindowCommitsWithPositiveAck: 0,
			},
			admittedToCommitMs: empty,
			commitToOracleMs: empty,
			commitToClientAckMs: empty,
		},
		{ cumulativePeaks: { ...peaks, producerCredits: 65 } },
		{ cumulativePeaks: { ...peaks, producerCreditBytes: 2 * 1024 ** 2 + 1 } },
		{ cumulativePeaks: { ...peaks, workerDeliveryCredits: 17 } },
		{ cumulativePeaks: { ...peaks, workerDeliveryWaiters: 5 } },
		{ cumulativePeaks: { ...peaks, workerDeliveryBytes: 16 * 65536 + 1 } },
		{ pacing: { ...windows[3].pacing, maxLagMs: 41 } },
		{
			pacing: {
				...windows[3].pacing,
				maxEarlyMs: windows[3].pacing.intervalMs + 1,
			},
		},
		{ pacing: { ...windows[3].pacing, maxOffersInInterval: 9 } },
		{ pacing: { ...windows[3].pacing, omitted: 1 } },
	])
		assert.throws(() =>
			checkSteady([...windows.slice(0, 3), { ...windows[3], ...mutation }]),
		);
	assert.throws(() =>
		verify({ ...start, limits: { ...start.limits, maxCount: 999 } }),
	);
	const onlyUnknown = Object.fromEntries(
		["ship", "audit"].map((scope) => [
			scope,
			{
				...settlements(60000)[scope],
				confirmedPositions: 0,
				confirmedAttempts: 0,
				unconfirmedAttempts: 60000,
				unconfirmedPositions: 60000,
				bothOutcomes: 0,
				independentlySettledUnconfirmedPositions: 60000,
				causes: { SettlementUnconfirmedError: 60000 },
			},
		]),
	);
	verify(start, done, [
		{ ...sample, cumulativeClientSettlements: onlyUnknown },
	]);
	assert.throws(
		() =>
			checkSteady(
				windows.map((v, i) =>
					i === 2 ? { ...v, commitToClientAckMs: empty } : v,
				),
			),
		/commit-start positive ACK latency cohort|positive replies missing/,
	);
	assert.throws(
		() =>
			checkSteady(
				windows.map((v, i) =>
					i === 2
						? {
								...v,
								cumulativeClientSettlements: {
									...v.cumulativeClientSettlements,
									audit: {
										...v.cumulativeClientSettlements.audit,
										confirmedPositions: v.cumulativeNative,
										unconfirmedPositions: 0,
										unconfirmedAttempts: 0,
										bothOutcomes: 0,
										independentlySettledUnconfirmedPositions: 0,
										causes: {},
									},
								},
							}
						: v,
				),
			),
		/lost cumulative client evidence/,
	);
	const noPositives = windows.map((v) => ({
		...v,
		cumulativeClientSettlements: Object.fromEntries(
			["ship", "audit"].map((scope) => [
				scope,
				{
					...onlyUnknown[scope],
					nativeSettledPositions: v.cumulativeNative,
					hostReceipts: v.cumulativeNative,
					unconfirmedAttempts: v.cumulativeNative,
					unconfirmedPositions: v.cumulativeNative,
					independentlySettledUnconfirmedPositions: v.cumulativeNative,
					causes: { SettlementUnconfirmedError: v.cumulativeNative },
				},
			]),
		),
	}));
	assert.throws(
		() => checkSteady(noPositives),
		/latency requires positive replies/,
	);
	for (const invalid of [
		{ broker: { ...start.broker, replicas: 0, appendonly: "no" } },
		{
			broker: {
				...start.broker,
				replicaConfiguration: { ...durableRedis, appendfsync: "everysec" },
			},
		},
		{ artifact: { ...start.artifact, harnessSha256: undefined } },
		{
			artifact: {
				...start.artifact,
				packages: { ...packages, "@joaofnds/flume": { version: "0.1.0" } },
			},
		},
		{ storage: undefined },
		{ storage: { primary: qualifiedFsyncNode } },
		...["primary", "replica"].flatMap((node) =>
			[
				...[
					"delay=0\nshim=1\nfs=tmpfs\n",
					"delay=500\nshim=1\nfs=tmpfs\n",
					"delay=2000\nshim=1\nfs=tmpfs\n",
					"delay=1000\nshim=0\nfs=tmpfs\n",
					"delay=1000\nshim=1\nfs=ext4\n",
					"shim=1\nfs=tmpfs\n",
					"delay=1000\nfs=tmpfs\n",
				].map((output) => storageRecord(output)),
				{ ...qualifiedFsyncNode, fsyncDelayUs: null },
			].map((observed) => ({
				storage: { ...qualifiedStorage, [node]: observed },
			})),
		),
	])
		assert.throws(() => verify({ ...start, ...invalid }));
	const { niceAboveRunner: _, ...withoutNice } = start.workerLimits;
	for (const workerLimits of [
		{ ...start.workerLimits, niceAboveRunner: 10 },
		withoutNice,
	])
		assert.throws(() => verify({ ...start, workerLimits }), /niceAboveRunner/);
	const { verifyWorkloadStart } = require("./flume-release-workload.ts");
	const startBurst = (niceAboveRunner) =>
		verifyWorkloadStart(
			{
				...start,
				scenario: "burst",
				workerLimits: { ...start.workerLimits, niceAboveRunner },
			},
			"26.13.1",
			"redis",
			"burst",
			"events",
			archives,
		);
	startBurst(10);
	assert.throws(() => startBurst(0), /niceAboveRunner/);
	assert.throws(() => verify(start, done, []));
	for (const observation of [
		{ ...sample, cumulativeClientSettlements: undefined },
		{
			...sample,
			resourcesAfterDrain: {
				...resources,
				nodes: { primary: resources.nodes.primary },
			},
		},
		{ ...sample, clockCalibrationErrorMs: [0.1] },
		{ ...sample, cumulativePeaks: { ...peaks, replicaAofBytes: 0 } },
		{
			...sample,
			publishMs: { ...sample.publishMs, confirmed: distribution(1) },
		},
		{ ...sample, commitToOracleMs: undefined },
		{ ...sample, commitToClientAckMs: { ...empty, p99: 0 } },
		{ ...sample, recovery: { ...sample.recovery, ingressDuringDrain: 100 } },
		{ ...sample, recovery: { ...sample.recovery, retainedFrameBytes: 0 } },
		...[
			{ unresolvedObservedPositions: 1 },
			{ nativeSettledPositions: 59999 },
			{ hostReceipts: 59999 },
			{ bothOutcomes: 0 },
			{ independentlySettledUnconfirmedPositions: 1 },
			{ causes: {} },
		].map((invalid) => ({
			...sample,
			cumulativeClientSettlements: {
				...sample.cumulativeClientSettlements,
				audit: { ...sample.cumulativeClientSettlements.audit, ...invalid },
			},
		})),
		{ ...sample, counts: { ...sample.counts, offered: 59999 } },
		{ ...sample, unfinishedSettlement: 1 },
		{
			...sample,
			recovery: { ...sample.recovery, firstConfirmedByScopeMs: { ship: 2 } },
		},
		{
			...sample,
			recovery: {
				...sample.recovery,
				firstConfirmedByScopeMs: { ship: 2, audit: 60001 },
			},
		},
		{ ...sample, recovery: { ...sample.recovery, nativeRecordsAtCut: 59999 } },
	])
		assert.throws(() => verify(start, done, [observation]));
	assert.throws(() => verify({ ...start, profile: "single-node-test" }));
	assert.throws(() => verify({ ...start, broker: { broker: "8.2" } }));
	assert.throws(() =>
		verify({ ...start, artifact: { runtime: { node: "24.22.3" }, packages } }),
	);
	assert.throws(() =>
		verify({
			...start,
			artifact: {
				...start.artifact,
				packages: { ...packages, redis: { version: "untested" } },
			},
		}),
	);
	assert.throws(() => verify(start, { ...done, scenario: "smoke" }));
});

function deliveryControlProof(adapter, node) {
	const redis = adapter === "redis";
	const position = (n) => (redis ? `9000-${n}` : String(n));
	const eventId = (n) =>
		JSON.stringify([
			"ingress",
			`559b34ff-c063-4649-8072-${String(n).padStart(12, "0")}`,
		]);
	const source = (n, settled = true) => ({
		position: position(n),
		eventId: eventId(n),
		settled,
	});
	const effect = (n, owner, receipt, deliveryCount = 1) => ({
		position: position(n),
		eventId: eventId(n),
		owner,
		receipt,
		deliveryCount,
	});
	const cases = [
		["source-abandon", "healthy", "successor", 2, 2],
		["successor-sentinel", "healthy", "successor", 1, 1],
		["source-abandon", "lost-effect"],
		["successor-sentinel", "healthy", "successor", 3, 1],
		["after-ack", "healthy", "first", 4, 1],
		["after-ack", "later-duplicate", "first", 5, 1],
		["after-stop", "healthy", "successor", 7, 1],
		["after-stop", "missing-stop", "stopped", 8, 1],
		["held-first", "healthy", "first", 10, 1],
		["held-second", "healthy", "second", 9, 1],
		["held-first", "healthy", "first", 11, 1],
		["held-second", "all-to-one", "first", 12, 1],
	];
	return {
		type: "delivery-controls",
		sourceCut: "abandoned",
		dial: {
			dials: redis ? 2 : 1,
			before: redis ? 2 : 1,
			after: 0,
			status: "rejected",
			terminal: "stopped",
		},
		adapter,
		node,
		seed: 17,
		nativeProfile: redis
			? {
					broker: "8.10.3",
					replicas: 1,
					maxmemory: "1073741824",
					"maxmemory-policy": "noeviction",
				}
			: {
					broker: "2.15.3",
					streams: Array.from({ length: 7 }, () => ({
						replicas: 3,
						storage: "file",
					})),
					reserved: 1073741824,
				},
		observations: cases.map(([cut, verdict, owner, receipt, count], i) => {
			const n = i + 1,
				loss = verdict === "lost-effect",
				dup = verdict === "later-duplicate";
			return {
				...source(n),
				id: 17 + n,
				cut,
				verdict,
				detector: loss
					? "LostEventsError"
					: dup
						? "LedgerEvidenceError"
						: "verified",
				effects: loss
					? []
					: dup
						? [
								effect(n, owner, receipt, count),
								effect(n, owner, receipt + 1, count),
							]
						: [effect(n, owner, receipt, count)],
			};
		}),
		shutdown: {
			attempts: [
				{
					fault: "late-prepare",
					prepared: ["complete", "audit"],
					retired: ["audit", "complete"],
					activated: [],
					calls: 0,
					stopCompletions: 2,
				},
				{
					fault: "failed-prepare",
					prepared: ["complete"],
					retired: ["complete"],
					activated: [],
					calls: 0,
					stopCompletions: 0,
				},
			],
			pending: source(13, false),
			recovered: source(13),
			effects: [effect(13, "successor", 13)],
		},
		...(redis && {
			oom: {
				limit: 1048576,
				usedBytes: 2097152,
				policy: "noeviction",
				nativeError: "OOM",
				heldSettled: 41,
				rejected: 42,
				resumed: 43,
				before: 13,
				after: 15,
			},
		}),
	};
}

test("packed faults require native replay custody, delivery control receipts, shutdown and physical pressure on each Node", () => {
	const {
		faults,
		validateObservations,
	} = require("./flume-release-evidence.ts");
	const node = "24.22.3",
		archives = [{ name: "fixture", version: "0.1.0", digest: "test" }];
	const target = JSON.stringify([
		"parking",
		"orders.placed",
		null,
		"ship",
		"competing",
		null,
	]);
	const sibling = JSON.stringify([
		"parking",
		"orders.placed",
		null,
		"audit",
		"competing",
		null,
	]);
	const proof = (adapter) => {
		const redis = adapter === "redis",
			episode = "native-episode",
			requestId = "issued",
			storedAtMs = [100000, 100120, 104200];
		return {
			type: "parking-replay",
			node,
			adapter,
			brokerVersion: redis ? "8.10.3" : "2.15.3",
			replicas: redis ? 2 : 3,
			requestId,
			episode,
			target,
			sibling,
			eventId: JSON.stringify(["checkout", "17"]),
			bodyHash: "a".repeat(64),
			replayId: createHash("sha256")
				.update(JSON.stringify([episode, target, requestId]))
				.digest("hex"),
			originalLivePosition: redis ? "99800-0" : "1",
			originalParkingPosition: redis ? "99900-0" : "1",
			originalLiveAtMs: 99800,
			originalParkingAtMs: 99900,
			sourceRemoval: redis ? "native-xdel" : "native-ttl",
			wireRepliesLost: 2,
			killedRelay: 1,
			scopeWriteRefusals: 2,
			attempts: 3,
			storedAtMs,
			positions: redis ? storedAtMs.map((t) => `${t}-0`) : ["1", "2", "3"],
			siblingLivePositions: 1,
			siblingReplayPositions: 0,
			logicalEffects: 1,
			comparisonWindowMs: 4000,
			nativeDuplicateWindowMs: redis ? null : 4000,
			withinWindowMs: 120,
			afterWindowMs: 4080,
		};
	};
	const redis = proof("redis"),
		nats = proof("nats");
	const recoveries = ["redis", "nats"].flatMap((adapter) =>
		["jobs", "events"].flatMap((kind) =>
			[1, 2].map((repetition) => {
				const isRedis = adapter === "redis";
				const perScope = (value) =>
					Object.fromEntries(
						(kind === "jobs" ? ["complete"] : ["ship", "audit"]).map(
							(scope) => [scope, value],
						),
					);
				const ids = Array.from({ length: 650 }, (_, i) =>
					isRedis && i === 649 ? 700 : i + 1,
				);
				const rate = kind === "jobs" ? 100 : 200;
				const interval = 1000 / rate;
				const timedCount = isRedis ? 699 : 700;
				const offsets = Array.from(
					{ length: timedCount },
					(_, i) => i * interval,
				);
				const triggerOffsetMs = ((isRedis ? 648 : 85) - 0.5) * interval;
				const deathLag = (isRedis ? 1 : 4) * interval;
				const member = (scope) => ({
					live: {
						stream: "live",
						durable: scope,
						leader: "nats-b",
						currentFollowers: ["nats-c", "nats-a"],
						floor: 650,
						pending: 0,
						ackPending: 0,
					},
					replay: {
						stream: `replay-${scope}`,
						durable: scope,
						leader: "nats-c",
						currentFollowers: ["nats-b", "nats-a"],
						floor: 0,
						pending: 0,
						ackPending: 0,
					},
				});
				const members = Object.fromEntries(
					Object.keys(perScope(0)).map((scope) => [scope, member(scope)]),
				);
				const hash = "ab".repeat(32);
				const packages = Object.fromEntries(
					archives.map((a) => [
						a.name,
						{ version: a.version, builtTreeSha256: hash },
					]),
				);
				Object.assign(
					packages,
					Object.fromEntries(
						Object.entries({
							redis: "6.3.1",
							"@redis/client": "6.3.1",
							"@nats-io/jetstream": "3.4.0",
							"@nats-io/nats-core": "3.4.0",
							"@nats-io/transport-node": "3.4.0",
						}).map(([name, version]) => [name, { version }]),
					),
				);
				return {
					type: "workload-failover",
					generation: require("node:crypto").randomUUID(),
					environment: {
						host: "local",
						platform: "linux",
						osRelease: "6",
						arch: "x64",
						cpu: "cpu",
						runtime: { node },
						packages,
						harnessSha256: hash,
					},
					adapter,
					kind,
					node,
					repetition,
					seed: 370067 + repetition,
					offeredRate: kind === "jobs" ? 100 : 200,
					brokerVersion: isRedis ? "8.10.3" : "2.15.3",
					replicas: isRedis ? 2 : 3,
					offered: 700,
					confirmed: 650,
					rejected: 0,
					refused: 43,
					unknown: 7,
					workerReplicas: 4,
					durationMs: 8200,
					pacing: {
						startMs: 0,
						endMs: (timedCount - 0.1) * interval,
						triggerOffsetMs,
						offerOffsetsMs: offsets,
						intervalMs: interval,
						catchUpLimit: 8,
						planned: timedCount,
						issued: timedCount,
						omitted: 0,
						outsideWindow: 0,
						lateByInterval: 0,
						maxLagMs: 0,
						maxEarlyMs: 0,
						maxOffersInInterval: 1,
						valid: true,
					},
					recoveryClock: {
						processDeathDetectedMs: deathLag,
						dependencyAvailableMs: 3200,
						fullyDrainedMs: 7900,
						reader: isRedis
							? { status: "ready-observed", observedMs: 3400 }
							: {
									status: "no-topology-interruption-observed",
									observedMs: null,
								},
					},
					...(!isRedis && {
						frameDigestSha256: hash,
						survivingFrameDigestSha256: hash,
					}),
					...(!isRedis && { nativeFloors: perScope(650) }),
					...(!isRedis &&
						kind === "jobs" &&
						repetition === 1 && {
							readRetry: {
								completedBeforeReadFailure: 8,
								firstRetriedPosition: "1",
								verifiedThrough: "650",
							},
						}),
					physicalRecords: 650,
					nativeLogicalIds: 650,
					outcomesByOrdinal: [
						...Array(isRedis ? 649 : 650).fill("confirmed"),
						...Array(43).fill("refused"),
						...Array(7).fill("unknown"),
						...(isRedis ? ["confirmed"] : []),
					],
					sourcePositions: ids.map((id, i) => [
						isRedis ? `91234-${i}` : String(i + 1),
						id,
					]),
					durableReceiptDigests: perScope(
						createHash("sha256").update(JSON.stringify(ids)).digest("hex"),
					),
					missingConfirmed: 0,
					duplicateEffects: 0,
					effectsByScope: perScope(650),
					nativeSettledByScope: perScope(650),
					firstConfirmedByScopeMs: perScope(7200),
					sentinelsByScope: perScope({
						id: isRedis ? 700 : 600,
						position: isRedis ? "91234-649" : "600",
						hostCommittedMs: 7190,
						nativeObservedMs: 7200,
						elapsedMs: 7200,
					}),
					cut: {
						offersBeforeCut: isRedis ? 648 : 85,
						offersWhileDown: isRedis ? 48 : 605,
						firstPostCutId: isRedis ? 650 : 90,
						exitCode: 137,
						...(isRedis && {
							postRepairSentinelId: 700,
							activePrimary: {
								runId: "b".repeat(40),
								role: "master",
								replicas: 1,
							},
							restoredReplica: {
								runId: "c".repeat(40),
								role: "slave",
								masterLink: "up",
							},
							originalPrimary: {
								runId: "a".repeat(40),
								role: "master",
								replicas: 1,
							},
							primaryAtTrigger: {
								runId: "a".repeat(40),
								role: "master",
								replicas: 0,
							},
							promotedCandidate: { runId: "b".repeat(40), role: "slave" },
							partitionedReplica: { runId: "b".repeat(40), masterLink: "down" },
							atPromotion: { runId: "b".repeat(40), role: "master" },
							oldAof: { runId: "c".repeat(40) },
							primaryVolume: "volume-a",
							promotedVolume: "volume-b",
							oldPrincipalDeniedOnBoth: true,
							restoredReplicaOnline: true,
							freshPrincipal: true,
						}),
						...(!isRedis && {
							quorumObservedMs: 3200,
							settledCohortMs: 7900,
							beforeDurables: members,
							restoredDurables: members,
							oldLeader: "nats-b",
							newLeader: "nats-a",
							beforeHead: 85,
							quorumHead: 85,
							retainedHead: 650,
							restoredHead: 650,
							beforeCurrentReplicas: 2,
							quorumCurrentReplicas: 1,
							restoredCurrentReplicas: 2,
							exitCode: 137,
						}),
					},
					...(isRedis && {
						rpo: {
							primaryOnlyIds: [649],
							recoveredFromOldAofIds: [649],
							oldAofRecords: 649,
							promotedRecordsBeforeRepair: 648,
							oldAofFrontier: "91234-648",
							replicaFrontier: "91234-647",
							missingConfirmedOnPromotion: 1,
							unknownPresentOnPromotion: 0,
						},
					}),
				};
			}),
		),
	);
	const gate = (...evidence) =>
		validateObservations(`${node} packed-faults`, archives, [
			{ artifacts: archives },
			...faults.map((suite) => ({ type: "packed-fault", node, suite })),
			...evidence,
		]);
	const redisControl = deliveryControlProof("redis", node),
		natsControl = deliveryControlProof("nats", node);
	const verify = (...evidence) =>
		gate(...recoveries, redisControl, natsControl, ...evidence);
	verify(redis, nats);
	const failoverGate = (rows) =>
		gate(redisControl, natsControl, redis, nats, ...rows);
	assert.throws(() => failoverGate(recoveries.slice(1)));
	const contradict = (index, fields) =>
		assert.throws(() =>
			failoverGate(
				recoveries.map((row, i) => (i === index ? { ...row, ...fields } : row)),
			),
		);
	const eventCut = recoveries[6].cut;
	contradict(6, {
		cut: {
			...eventCut,
			restoredDurables: {
				...eventCut.restoredDurables,
				ship: eventCut.restoredDurables.audit,
			},
		},
	});
	contradict(0, { environment: undefined });
	contradict(0, {
		environment: {
			...recoveries[0].environment,
			harnessSha256: "cd".repeat(32),
		},
	});
	contradict(0, { pacing: { ...recoveries[0].pacing, triggerOffsetMs: 10 } });
	contradict(0, {
		recoveryClock: { ...recoveries[0].recoveryClock, fullyDrainedMs: 100 },
	});
	contradict(4, { survivingFrameDigestSha256: "a".repeat(64) });
	contradict(4, { cut: { ...recoveries[4].cut, beforeDurables: {} } });

	contradict(1, { ...recoveries[0], repetition: 2 });
	contradict(0, {
		rpo: {
			...recoveries[0].rpo,
			primaryOnlyIds: [700],
			recoveredFromOldAofIds: [700],
		},
	});
	contradict(0, {
		rpo: { ...recoveries[0].rpo, unknownPresentOnPromotion: 2 },
	});
	contradict(0, { cut: { ...recoveries[0].cut, restoredReplica: undefined } });
	contradict(4, { seed: 10 });
	contradict(4, { cut: { ...recoveries[4].cut, newLeader: "unrelated" } });
	contradict(4, {
		sourcePositions: [
			...recoveries[4].sourcePositions.slice(0, -1),
			["662", 650],
		],
	});
	contradict(4, { cut: { ...recoveries[4].cut, restoredDurables: {} } });
	for (const invalid of [
		{ missingConfirmed: 1 },
		{ sourcePositions: recoveries[0].sourcePositions.slice(1) },
		{ durableReceiptDigests: { complete: "missing" } },
		{ cut: { ...recoveries[0].cut, oldPrincipalDeniedOnBoth: false } },
		{
			sentinelsByScope: {
				complete: { id: 1, position: "91234-0", elapsedMs: 7200 },
			},
		},
		{ effectsByScope: { complete: 649 } },
		{ nativeSettledByScope: { complete: 649 } },
		{ firstConfirmedByScopeMs: { complete: 300001 } },
		{ rpo: { ...recoveries[0].rpo, recoveredFromOldAofIds: [] } },
	])
		assert.throws(() =>
			failoverGate([{ ...recoveries[0], ...invalid }, ...recoveries.slice(1)]),
		);
	const progressAfterAvailability = (index, moved, ms) => {
		const row = recoveries[index];
		const shift =
			ms -
			(row.firstConfirmedByScopeMs[moved] -
				row.recoveryClock.dependencyAvailableMs);
		const later = (byScope, move) =>
			Object.fromEntries(
				Object.entries(byScope).map(([scope, value]) => [
					scope,
					scope === moved ? move(value) : value,
				]),
			);
		return recoveries.map((each, i) =>
			i !== index
				? each
				: {
						...each,
						durationMs: each.durationMs + shift,
						recoveryClock: {
							...each.recoveryClock,
							fullyDrainedMs: each.recoveryClock.fullyDrainedMs + shift,
						},
						firstConfirmedByScopeMs: later(
							each.firstConfirmedByScopeMs,
							(value) => value + shift,
						),
						sentinelsByScope: later(each.sentinelsByScope, (sentinel) => ({
							...sentinel,
							hostCommittedMs: sentinel.hostCommittedMs + shift,
							nativeObservedMs: sentinel.nativeObservedMs + shift,
							elapsedMs: sentinel.elapsedMs + shift,
						})),
						cut: {
							...each.cut,
							...(each.cut.settledCohortMs !== undefined && {
								settledCohortMs: each.cut.settledCohortMs + shift,
							}),
						},
					},
		);
	};
	for (const [index, scope] of [
		[0, "complete"],
		[2, "ship"],
		[2, "audit"],
		[4, "complete"],
		[6, "ship"],
		[6, "audit"],
	]) {
		failoverGate(progressAfterAvailability(index, scope, 60000));
		assert.throws(
			() => failoverGate(progressAfterAvailability(index, scope, 60001)),
			new RegExp(`${scope} settled its first effect more than 60 s after`),
		);
	}
	assert.throws(() => gate(...recoveries, redisControl, redis, nats));
	for (const mutate of [
		(row) => {
			row.dial.after = 1;
		},
		(row) => {
			row.seed = 18;
		},
		(row) => {
			row.observations[0].settled = false;
		},
		(row) => {
			row.observations[2].effects = row.observations[1].effects;
		},
		(row) => {
			row.observations[5].effects.pop();
		},
		(row) => {
			row.observations[5].effects[1].receipt =
				row.observations[5].effects[0].receipt;
		},
		(row) => {
			row.observations[5].detector = "verified";
		},
		(row) => {
			row.observations[7].effects[0].owner = "successor";
		},
		(row) => {
			row.observations[9].effects[0].receipt = 999;
		},
		(row) => {
			row.observations[11].eventId = row.observations[10].eventId;
		},
		(row) => {
			row.shutdown.attempts[0].retired.pop();
		},
		(row) => {
			row.shutdown.attempts[0].stopCompletions = 1;
		},
		(row) => {
			row.shutdown.recovered.position = "100";
		},
		(row) => {
			row.oom.nativeError = "NOPERM";
		},
		(row) => {
			row.oom.usedBytes = 10;
		},
		(row) => {
			row.oom.after++;
		},
	]) {
		const changed = structuredClone(redisControl);
		mutate(changed);
		assert.throws(() => gate(...recoveries, changed, natsControl, redis, nats));
	}
	assert.throws(() => verify(redis));
	for (const changed of [
		{ node: "26.13.1" },
		{ brokerVersion: "other" },
		{ replicas: 1 },
		{ sourceRemoval: "mock" },
		{ originalLiveAtMs: 95000 },
		{ originalParkingAtMs: 100001 },
		{ originalLivePosition: "other" },
		{ target: sibling },
		{ requestId: "other" },
		{ wireRepliesLost: 0 },
		{ killedRelay: 0 },
		{ scopeWriteRefusals: 0 },
		{ attempts: 1 },
		{ positions: ["1", "1", "2"] },
		{ storedAtMs: [100000, 104001, 104200] },
		{ siblingLivePositions: 0 },
		{ siblingReplayPositions: 1 },
		{ logicalEffects: 3 },
		{ afterWindowMs: 3999 },
		{ nativeDuplicateWindowMs: null },
	])
		assert.throws(() => verify(redis, { ...nats, ...changed }));
	assert.throws(() =>
		verify({ ...redis, positions: ["1-0", "2-0", "3-0"] }, nats),
	);
});
