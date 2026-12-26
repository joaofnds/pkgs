export class Price {
	constructor(readonly cents: number) {}

	static fromPlain(plain: { cents: number }) {
		return new Price(plain.cents);
	}
}
