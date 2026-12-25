import { FakeApp } from "./fake-app";

export class FakeApps {
	private readonly apps: FakeApp[] = [];

	withOwnStreams() {
		const app = FakeApp.withOwnStreams();

		this.apps.push(app);

		return app;
	}

	async stopNow() {
		await Promise.all(this.apps.splice(0).map((app) => app.stopNow()));
	}
}
