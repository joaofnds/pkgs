import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	DeploymentJournal,
	GenerationChange,
	GenerationCutover,
	GenerationIntent,
} from "@joaofnds/flume/operator";
import { NatsRegistration } from "@joaofnds/flume-nats";
import { describeFailure } from "./failure-report";
import { LocalJetStreamGeneration } from "./jetstream-generation-domain";
import { JetStreamGenerationJobs } from "./jetstream-generation-jobs";
import { JetStreamGenerationWitness } from "./jetstream-generation-witness";
import { eventually, LocalBrokerLab } from "./local-broker-lab";

interface Fixture {
	root: string;
	project: string;
	endpoint: string;
	password: string;
	change: GenerationChange;
	blue: NatsRegistration;
	green: NatsRegistration;
}

class PartialAdmission extends LocalJetStreamGeneration {
	override async admit(intent: GenerationIntent): Promise<void> {
		await this.reload("nats-a", intent.to, [intent.to]);
		const session = await eventually(() =>
			this.connection("nats-a", `worker-${intent.to}`),
		);
		await session.close();
		process.send?.("first-endpoint-open");
		await once(process, "disconnect");
		throw new Error("controller lost supervisor");
	}
}

async function controller(fixture: Fixture) {
	const local = await LocalBrokerLab.local();
	assert.equal(local.endpoint, fixture.endpoint);
	assert.match(fixture.project, /^flume-lab-[a-f0-9-]+$/);
	const lab = {
		password: fixture.password,
		docker: (...args: string[]) => local.docker(...args),
		compose: (...args: string[]) =>
			local.docker(
				"compose",
				"-p",
				fixture.project,
				"-f",
				"qualification/compose.yaml",
				...args,
			),
	};
	using supervisor = new DatabaseSync(
		join(fixture.root, "infrastructure.sqlite"),
	);
	using effects = new DatabaseSync(join(fixture.root, "host.sqlite"));
	const jobs = new JetStreamGenerationJobs(effects);
	const domain: PartialAdmission = new PartialAdmission(
		lab,
		fixture.root,
		new JetStreamGenerationWitness(supervisor),
		(intent, _fence, read) => jobs.reconcile(domain, intent, read),
		(intent, _fence, reference) => jobs.verify(domain, intent, reference),
	);
	domain.restore("BLUE", fixture.blue);
	domain.restore("GREEN", fixture.green);
	await domain.locate();
	const journal = DeploymentJournal.open(
		join(fixture.root, "authority"),
		"jobs",
	);
	await new GenerationCutover(journal, domain).activate(fixture.change);
	throw new Error("controller unexpectedly completed admission");
}

export async function killPartiallyAdmittedController(fixture: Fixture) {
	const child = fork(
		join(__dirname, "jetstream-generation-controller.ts"),
		["--controller"],
		{
			execArgv: [],
			stdio: ["ignore", "inherit", "inherit", "ipc"],
			timeout: 60000,
			killSignal: "SIGKILL",
		},
	);
	const exited = once(child, "exit");
	try {
		const opened = once(child, "message");
		child.send(fixture);
		const [message] = await Promise.race([
			opened,
			exited.then(() => {
				throw new Error("controller exited before partial admission");
			}),
		]);
		assert.equal(message, "first-endpoint-open");
		assert.ok(child.kill("SIGKILL"));
		assert.deepEqual(await exited, [null, "SIGKILL"]);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
			await exited;
		}
	}
}

if (process.argv[2] === "--controller")
	process.once("message", (fixture: Fixture) => {
		void controller(fixture).catch((error) => {
			console.error(describeFailure(error));
			process.exit(1);
		});
	});
