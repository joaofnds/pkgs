import { Injectable } from "@nestjs/common";

import { Random } from "./random";

@Injectable()
export class SystemRandom implements Random {
	fraction() {
		return Math.random();
	}
}
