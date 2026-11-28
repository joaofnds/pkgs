import { Socket } from "node:net";
import {
	NatsConnectionImpl,
	NodeConnectionOptions,
} from "@nats-io/transport-node";

interface Dial {
	readonly result: Promise<NatsConnectionImpl>;
	readonly retired: Promise<void>;
}

export interface NatsDriver {
	startDial(
		options: NodeConnectionOptions,
		signal: AbortSignal,
		budgetMs: number,
	): Dial;
	socketOf(connection: NatsConnectionImpl): Socket | undefined;
	closeConnection(connection: NatsConnectionImpl): Promise<void>;
}

// Both the source suite and the installed package load this exact artifact.
const driver: NatsDriver = require("../dist/nats-driver.cjs");
export const { startDial, socketOf, closeConnection } = driver;
