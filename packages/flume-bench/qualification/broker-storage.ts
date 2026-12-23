import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const REDIS_NODES = ["primary", "replica"];
const NATS_NODES = ["nats-a", "nats-b", "nats-c"];
const REDIS_STORE: StorageRecord = {
	fsyncDelayUs: 1000,
	shimLoaded: true,
	dataFilesystem: "tmpfs",
};
const NATS_STORE: StorageRecord = {
	fsyncDelayUs: 0,
	shimLoaded: false,
	dataFilesystem: "tmpfs",
};
const DESCRIBE_STORAGE = String.raw`printf 'delay=%s\nshim=%s\nfs=%s\n' "$FSYNC_DELAY_US" "$(grep -c fsync-delay.so /proc/1/maps)" "$(awk '$2 == "/data" { print $3 }' /proc/mounts)"`;

interface StorageRecord {
	readonly fsyncDelayUs: number;
	readonly shimLoaded: boolean;
	readonly dataFilesystem: string;
}

/** Reads how each broker of the run stores its data, and fails unless every one of them stores it as the published figures assume. */
export async function qualifiedStorage(): Promise<
	Record<string, StorageRecord>
> {
	const redis = await storageOf(REDIS_NODES);
	const nats = await storageOf(NATS_NODES);

	for (const store of Object.values(redis))
		assert.deepEqual(store, REDIS_STORE, "Redis at a fixed 1 ms fsync");
	for (const store of Object.values(nats))
		assert.deepEqual(store, NATS_STORE, "each JetStream store on tmpfs");

	return { ...redis, ...nats };
}

async function storageOf(
	services: readonly string[],
): Promise<Record<string, StorageRecord>> {
	const nodes = await Promise.all(
		services.map(async (service): Promise<[string, StorageRecord]> => {
			const { stdout } = await exec(
				"docker",
				[
					"compose",
					"exec",
					"-T",
					"--privileged",
					service,
					"sh",
					"-c",
					DESCRIBE_STORAGE,
				],
				{ timeout: 5000 },
			);

			return [service, storageRecord(stdout)];
		}),
	);

	return Object.fromEntries(nodes);
}

function storageRecord(description: string): StorageRecord {
	const field = (name: string) =>
		description.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] ?? "";

	return {
		fsyncDelayUs: Number(field("delay")),
		shimLoaded: Number(field("shim")) > 0,
		dataFilesystem: field("fs"),
	};
}
