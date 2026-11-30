import assert from "node:assert/strict";
import { Envelope, TopologyManifest } from "@joaofnds/flume";
import { addressFor, natsReplayAddress } from "@joaofnds/flume-nats";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createClient, RESP_TYPES } from "redis";
import { natsAdmin, redisAdminUrl } from "../benchmark/bench-endpoints";
import type { Deployment } from "../benchmark/bench-topology";

export interface NativeRecord {
	readonly position: string;
	readonly frameBytes: number;
	readonly frameSha256?: string;
	readonly id: number;
}
export interface OracleSample {
	readonly records: number;
	readonly added: NativeRecord[];
	readonly settledThrough: ReadonlyMap<string, (position: string) => boolean>;
	readonly resources: Record<string, number>;
	readonly parked: number;
	readonly replay: number;
}
export interface Oracle {
	readonly profile: unknown;
	sample(): Promise<OracleSample>;
	close(): Promise<void>;
}
function ordinal(data: Uint8Array) {
	const { id } = Envelope.parse(data);
	assert.equal(id.producer, "ingress");
	const n = Number(id.value);
	assert.ok(
		Number.isSafeInteger(n) && n >= 1 && n <= 100000 && String(n) === id.value,
	);
	return n;
}
function decoded(value: number | { id: number; frameSha256: string }) {
	return typeof value === "number" ? { id: value } : value;
}
function compareId(a: string, b: string) {
	const [msA, seqA] = a.split("-").map(Number),
		[msB, seqB] = b.split("-").map(Number);
	return msA - msB || seqA - seqB;
}
function infoFields(info: string) {
	return Object.fromEntries(
		info
			.trim()
			.split(/\r?\n/)
			.filter((line) => line.includes(":"))
			.map((line) => line.split(":", 2)),
	);
}
const page = 128;
export async function openOracle(
	deployment: Deployment,
	replicated: boolean,
	decodeId: (
		data: Uint8Array,
	) => number | { id: number; frameSha256: string } = ordinal,
	natsObserver: Parameters<typeof connect>[0] = natsAdmin,
): Promise<Oracle> {
	const manifest = new TopologyManifest(deployment.declaration);
	const { topic, subscriptions } = manifest.topics[0];
	if (deployment.system === "redis") {
		const client = (url: string) =>
			createClient({
				url,
				RESP: 2,
				socket: { connectTimeout: 2000, reconnectStrategy: false },
			}).on("error", () => {});
		const admin = client(redisAdminUrl);
		let replica: ReturnType<typeof client> | undefined;
		await admin.connect();
		try {
			if (replicated) {
				const endpoint = process.env.FLUME_BENCH_REPLICA;
				assert.ok(endpoint && /^127\.0\.0\.1:\d+$/.test(endpoint));
				const url = new URL(redisAdminUrl);
				url.host = endpoint;
				replica = client(url.href);
				await replica.connect();
			}
			const configFields = [
				"maxmemory",
				"maxmemory-policy",
				"appendfsync",
				"appendonly",
			];
			const cfg = await admin.configGet(configFields);
			const replicaCfg = await replica?.configGet(configFields);
			const identity = infoFields(await admin.info());
			if (replicated) {
				assert.deepEqual(replicaCfg, cfg);
				assert.ok(replica);
				const secondary = infoFields(await replica.info());
				assert.equal(secondary.role, "slave");
				assert.equal(secondary.master_link_status, "up");
				assert.equal(identity.role, "master");
				assert.notEqual(secondary.run_id, identity.run_id);
				assert.equal(cfg.maxmemory, String(1024 ** 3));
				assert.equal(cfg["maxmemory-policy"], "noeviction");
				assert.equal(cfg.appendfsync, "always");
				assert.equal(cfg.appendonly, "yes");
				assert.equal(identity.connected_slaves, "1");
				assert.match(identity.slave0, /state=online/);
			}
			const addr = new RedisAddresses(manifest.generation),
				stream = addr.stream(topic);
			const binary = admin.withTypeMapping({
				[RESP_TYPES.BLOB_STRING]: Buffer,
			});
			let last = "0-0";
			return {
				profile: {
					...cfg,
					replicaConfiguration: replicaCfg,
					pressureThreshold: 0.75,
					broker: identity.redis_version,
					replicas: Number(identity.connected_slaves),
				},
				async sample() {
					// Bound the delivered frontier first. A subsequent PEL query cannot certify an unread entry.
					const groups = await admin.xInfoGroups(stream);
					const [rows, count, info, replicaInfo, routes] = await Promise.all([
						binary.sendCommand<[Buffer, Buffer[]][]>([
							"XRANGE",
							stream,
							`(${last}`,
							"+",
							"COUNT",
							String(page),
						]),
						admin.xLen(stream),
						admin.info(),
						replica?.info(),
						Promise.all(
							subscriptions.map(async (member) => {
								const group = addr.group(member, "");
								const [pel, parked, replay] = await Promise.all([
									admin.sendCommand<[string, string, string, string][]>([
										"XPENDING",
										stream,
										group,
										"-",
										"+",
										"1",
									]),
									admin.xLen(addr.stream(member.parking)),
									admin.xLen(addr.replay(member.parking)),
								]);
								return {
									member,
									group,
									firstPending: pel[0]?.[0],
									parked,
									replay,
								};
							}),
						),
					]);
					const added = rows.map(([pos, fields]) => ({
						position: String(pos),
						...decoded(decodeId(fields[1])),
						frameBytes: fields[1].byteLength,
					}));
					const fields = infoFields(info);
					const secondary = replicaInfo ? infoFields(replicaInfo) : undefined;
					if (replicated) {
						assert.equal(fields.connected_slaves, "1");
						assert.match(fields.slave0, /state=online/);
						assert.equal(secondary?.master_link_status, "up");
					}
					const maxObservedMemoryRatio =
						Number(cfg.maxmemory) > 0
							? Math.max(
									Number(fields.used_memory),
									Number(secondary?.used_memory ?? 0),
								) / Number(cfg.maxmemory)
							: 0;
					const settledThrough = new Map<
						string,
						(position: string) => boolean
					>();
					for (const { member, group, firstPending } of routes) {
						const current = groups.find((row) => row.name === group);
						assert.ok(current);
						const lastDelivered = current["last-delivered-id"];
						settledThrough.set(
							member.name,
							(pos) =>
								compareId(pos, lastDelivered) <= 0 &&
								(!firstPending || compareId(pos, firstPending) < 0),
						);
					}
					if (added.length) last = added[added.length - 1].position;
					return {
						records: count,
						added,
						settledThrough,
						resources: {
							maxObservedMemoryRatio,
							...(secondary && {
								replicaMemoryBytes: Number(secondary.used_memory),
								replicaAofBytes: Number(secondary.aof_current_size),
								onlineReplicas: Number(fields.connected_slaves),
							}),
							serverMemoryBytes: Number(fields.used_memory),
							serverRssBytes: Number(fields.used_memory_rss),
							aofBytes: Number(fields.aof_current_size ?? 0),
							replicationBufferBytes: Number(
								fields.mem_total_replication_buffers ?? 0,
							),
							brokerClients: Number(fields.connected_clients),
						},
						parked: routes.reduce((n, r) => n + r.parked, 0),
						replay: routes.reduce((n, r) => n + r.replay, 0),
					};
				},
				close: async () => {
					try {
						const counters = await admin.info("commandstats");
						const scriptCalls = [
							...counters.matchAll(
								/^cmdstat_(?:eval(?:sha)?(?:_ro)?|fcall(?:_ro)?|function\|(?:load|restore)):calls=(\d+)/gm,
							),
						].reduce((sum, row) => sum + Number(row[1]), 0);
						assert.equal(
							scriptCalls,
							0,
							"Redis profile used server-side scripting",
						);
					} finally {
						await Promise.all([admin.close(), replica?.close()]);
					}
				},
			};
		} catch (error) {
			await Promise.all([admin.close(), replica?.isOpen && replica.close()]);
			throw error;
		}
	}
	const nc = await connect({ ...natsObserver, reconnect: false });
	try {
		const jsm = await jetstreamManager(nc),
			gen = manifest.generation;
		const stream = addressFor(topic, gen).stream.name;
		const registrations = await Promise.all(
			deployment.registration.streams.map(({ stream }) =>
				jsm.streams.info(stream),
			),
		);
		const reserved = registrations.reduce(
			(sum, info) => sum + info.config.max_bytes,
			0,
		);
		if (replicated) {
			for (const info of registrations) {
				assert.equal(info.config.num_replicas, 3);
				assert.equal(
					info.cluster?.replicas?.filter(
						(replica) => replica.current && !replica.offline,
					).length,
					2,
				);
			}
			assert.ok(reserved <= 1024 ** 3);
			assert.equal(deployment.profile.liveBytes, 768 * 1024 ** 2);
			assert.equal(deployment.profile.parkingBytes, 256 * 1024 ** 2);
		}
		let next = 1;
		return {
			profile: {
				broker: nc.info?.version,
				streams: registrations.map(({ config }) => ({
					name: config.name,
					maxBytes: config.max_bytes,
					replicas: config.num_replicas,
					storage: config.storage,
				})),
				reserved,
			},
			async sample() {
				const [live, routes, account] = await Promise.all([
					jsm.streams.info(stream),
					Promise.all(
						subscriptions.map(async (m) => {
							const route = natsReplayAddress(m, gen);
							const [info, park, replay] = await Promise.all([
								jsm.consumers.info(stream, route.durable),
								jsm.streams.info(addressFor(m.parking, gen).stream.name),
								jsm.streams.info(route.stream.name),
							]);
							return {
								scope: m.name,
								floor: info.ack_floor.stream_seq,
								park: park.state.messages,
								replay: replay.state.messages,
							};
						}),
					),
					jsm.getAccountInfo(),
				]);
				const stop = Math.min(next + page, live.state.last_seq + 1);
				const added: NativeRecord[] = [];
				// Bound concurrent administrative requests and their 64 KiB native payloads.
				while (next + added.length < stop) {
					const start = next + added.length;
					const count = Math.min(8, stop - start);
					const batch = await Promise.all(
						Array.from({ length: count }, (_, i) =>
							jsm.streams.getMessage(stream, { seq: start + i }),
						),
					);
					for (const msg of batch) {
						assert.ok(msg && msg.seq === next + added.length);
						added.push({
							position: String(msg.seq),
							frameBytes: msg.data.byteLength,
							...decoded(decodeId(msg.data)),
						});
					}
				}
				next += added.length;
				return {
					records: live.state.messages,
					added,
					settledThrough: new Map(
						routes.map((r) => [
							r.scope,
							(pos: string) => Number(pos) <= r.floor,
						]),
					),
					resources: {
						nativeLiveBytes: live.state.bytes,
						accountStoreBytes: account.storage,
					},
					parked: routes.reduce((n, r) => n + r.park, 0),
					replay: routes.reduce((n, r) => n + r.replay, 0),
				};
			},
			close: () => nc.close(),
		};
	} catch (error) {
		await nc.close();
		throw error;
	}
}
