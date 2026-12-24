export interface Framed {
	readonly length: number;
}

export interface ReadFrame<F extends Framed> {
	readonly frame: F;
	readonly bytes: Buffer;
}

export class FrameReader<F extends Framed> {
	private unread = Buffer.alloc(0);

	constructor(
		private readonly maybeFrameAt: (bytes: Buffer) => F | undefined,
	) {}

	read(chunk: Buffer): ReadFrame<F>[] {
		this.unread = Buffer.concat([this.unread, chunk]);

		const frames: ReadFrame<F>[] = [];

		for (
			let frame = this.maybeFrameAt(this.unread);
			frame;
			frame = this.maybeFrameAt(this.unread)
		) {
			frames.push({ frame, bytes: this.unread.subarray(0, frame.length) });
			this.unread = this.unread.subarray(frame.length);
		}

		return frames;
	}
}
