import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	EventId,
	PublishRefusedError,
	PublishUnknownError,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { confirmHeld } from "../test-support/confirm-held";
import { connectedBroker } from "../test-support/connected-broker";
import { dispatcherOptions } from "../test-support/dispatcher-options";
import { heldEventIds } from "../test-support/held-event-ids";
import { rejectionOf } from "../test-support/rejection-of";
import { SlowCodec } from "../test-support/slow-codec";
import { WindowedEmits } from "../test-support/windowed-emits";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { Dispatcher, DispatcherOptions } from "./dispatcher";
import {
	PUBLISH_WINDOW_MAX_BYTES,
	PUBLISH_WINDOW_MAX_COUNT,
} from "./publish-window";

describe(Dispatcher, () => {
	const topic = new Topic("user.created");
	const publishDeadlineMs = 5_000;
	let broker: FakeBroker;
	let clock: FakeClock;
	let probe: FakeProbe;
	let options: DispatcherOptions;

	beforeEach(async () => {
		clock = new FakeClock(new Date("2026-06-18T12:00:00.000Z"));
		broker = await connectedBroker(new FakeServer(), { clock });
		probe = new FakeProbe();
		options = dispatcherOptions(broker, { topic, clock, probe });
	});

	afterEach(() => confirmHeld(broker));

	describe("publish window", () => {
		let windowed: Dispatcher;
		let emits: WindowedEmits;

		beforeEach(() => {
			broker.holdPublishes();
			windowed = new Dispatcher(options);
			emits = new WindowedEmits(windowed, topic);
		});

		it("admits 1,024 publishes or 2 MiB in flight per connection", () => {
			const window = {
				count: PUBLISH_WINDOW_MAX_COUNT,
				bytes: PUBLISH_WINDOW_MAX_BYTES,
			};

			expect(window).toEqual({ count: 1_024, bytes: 2 * 1024 * 1024 });
		});

		it("sends a publish past the count once a held publish settles", async () => {
			void emits.payloads({
				count: PUBLISH_WINDOW_MAX_COUNT + 1,
				payloadBytes: 1024,
			});
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldEventIds(broker).at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends 1 KiB publishes past the count and two 10-byte ones as held publishes settle, refusing none", async () => {
			const sent = [
				...emits.payloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				}),
				windowed.dispatchEncoded(topic, new Uint8Array(10), { id: "small-1" }),
				windowed.dispatchEncoded(topic, new Uint8Array(10), { id: "small-2" }),
			];
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			confirmHeld(broker);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 3);
			confirmHeld(broker);

			expect(await Promise.all(sent)).toHaveLength(
				PUBLISH_WINDOW_MAX_COUNT + 3,
			);
		});

		it("sends a publish past the count once a held publish fails", async () => {
			const sent = emits.payloads({
				count: PUBLISH_WINDOW_MAX_COUNT + 1,
				payloadBytes: 1024,
			});
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			broker.heldPublishes[0].fail(new Error("broker down"));
			await rejectionOf(sent[0]);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldEventIds(broker).at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends a waiting publish that gets room 1 ms before the publish deadline", async () => {
			void emits.payloads({
				count: PUBLISH_WINDOW_MAX_COUNT + 1,
				payloadBytes: 1024,
			});
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			clock.advance(publishDeadlineMs - 1);
			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldEventIds(broker).at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends a frame that exactly fills the remaining bytes", async () => {
			void emits.evenFramesLeavingOne();

			void emits.frame({
				index: PUBLISH_WINDOW_MAX_COUNT - 1,
				frameBytes: WindowedEmits.EVEN_FRAME_BYTES,
			});
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			expect(heldEventIds(broker).at(-1)).toBe(
				`e-${PUBLISH_WINDOW_MAX_COUNT - 1}`,
			);
		});

		it("sends a smaller later publish only after an earlier waiting one", async () => {
			void emits.evenFramesLeavingOne();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT - 1);
			void emits.frame({
				index: PUBLISH_WINDOW_MAX_COUNT - 1,
				frameBytes: WindowedEmits.EVEN_FRAME_BYTES + 1,
			});
			void emits.frame({
				index: PUBLISH_WINDOW_MAX_COUNT,
				frameBytes: WindowedEmits.EMPTY_FRAME_BYTES,
			});

			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldEventIds(broker).slice(-2)).toEqual([
				`e-${PUBLISH_WINDOW_MAX_COUNT - 1}`,
				`e-${PUBLISH_WINDOW_MAX_COUNT}`,
			]);
		});

		describe("when a sent publish is unconfirmed at the publish deadline", () => {
			it("rejects as unknown with reason deadline and the event id", async () => {
				const emitted = emits.frame({
					index: 0,
					frameBytes: WindowedEmits.EVEN_FRAME_BYTES,
				});
				await broker.publishesHeld(1);

				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishUnknownError, {
						reason: "deadline",
						eventId: new EventId({ producer: "test", value: "e-0000" }),
					}),
				);
			});

			it("reports it as unknown with reason deadline", async () => {
				const emitted = emits.frame({
					index: 0,
					frameBytes: WindowedEmits.EVEN_FRAME_BYTES,
				});
				await broker.publishesHeld(1);

				clock.advance(publishDeadlineMs);
				await rejectionOf(emitted);

				expect(probe.publishFailedCalls.map(({ failure }) => failure)).toEqual([
					{
						name: "PublishUnknownError",
						reason: "deadline",
						message: "publish outcome unknown: deadline",
					},
				]);
			});

			it("keeps the publish's window slot charged until the broker settles it", async () => {
				const sent = emits.payloads({
					count: PUBLISH_WINDOW_MAX_COUNT,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);
				clock.advance(publishDeadlineMs);
				await Promise.allSettled(sent);

				const late = emits.frame({
					index: PUBLISH_WINDOW_MAX_COUNT,
					frameBytes: WindowedEmits.EVEN_FRAME_BYTES,
				});
				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(late)).toMatchObject({
					reason: "window-full",
				});
			});
		});

		describe("when a fractional millisecond passes after the emit starts", () => {
			it("refuses at the deadline a publish that waited after a slow encode", async () => {
				windowed = new Dispatcher({
					...options,
					codec: new SlowCodec(clock, 0.5),
				});
				emits = new WindowedEmits(windowed, topic);
				void emits.payloads({
					count: PUBLISH_WINDOW_MAX_COUNT,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				const late = rejectionOf(windowed.dispatch(topic, "late"));
				clock.advance(publishDeadlineMs);

				expect(await late).toMatchObject({
					reason: "window-full",
				});
			});

			it("rejects at the deadline a publish admitted late and left unconfirmed", async () => {
				const sent = emits.payloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				clock.advance(0.5);
				broker.heldPublishes[0].confirm();
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);
				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(sent[PUBLISH_WINDOW_MAX_COUNT])).toMatchObject(
					{ reason: "deadline" },
				);
			});
		});

		describe("when no publish settles before the publish deadline", () => {
			it("refuses a publish past the count as window-full without sending it", async () => {
				const sent = emits.payloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(sent[PUBLISH_WINDOW_MAX_COUNT])).toEqual(
					anError(PublishRefusedError, {
						reason: "window-full",
						eventId: new EventId({
							producer: "test",
							value: `e-${PUBLISH_WINDOW_MAX_COUNT}`,
						}),
					}),
				);
				expect(heldEventIds(broker)).not.toContain(
					`e-${PUBLISH_WINDOW_MAX_COUNT}`,
				);
			});

			it("reports the window-full refusal with its class and cause", async () => {
				const sent = emits.payloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				clock.advance(publishDeadlineMs);
				await rejectionOf(sent[PUBLISH_WINDOW_MAX_COUNT]);

				expect(
					probe.publishFailedCalls.map(({ failure }) => failure),
				).toContainEqual(
					expect.objectContaining({
						name: "PublishRefusedError",
						reason: "window-full",
					}),
				);
			});

			it("refuses a frame one byte larger than the remaining bytes", async () => {
				void emits.evenFramesLeavingOne();
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT - 1);

				const over = emits.frame({
					index: PUBLISH_WINDOW_MAX_COUNT - 1,
					frameBytes: WindowedEmits.EVEN_FRAME_BYTES + 1,
				});
				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(over)).toMatchObject({
					reason: "window-full",
				});
			});

			it.each([100, 10_000])(
				"refuses at a configured deadline of %d ms",
				async (deadlineMs) => {
					emits = new WindowedEmits(
						new Dispatcher({ ...options, publishDeadlineMs: deadlineMs }),
						topic,
					);
					const sent = emits.payloads({
						count: PUBLISH_WINDOW_MAX_COUNT + 1,
						payloadBytes: 1024,
					});
					await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

					clock.advance(deadlineMs);

					expect(
						await rejectionOf(sent[PUBLISH_WINDOW_MAX_COUNT]),
					).toMatchObject({
						reason: "window-full",
					});
				},
			);
		});
	});
});
