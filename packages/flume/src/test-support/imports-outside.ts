import { dirname, join, normalize, relative } from "node:path";

import { coreSources, SourceFile } from "./core-sources";

const IMPORT = /(?:from |import |import\()"(\.[^"]+)"/g;

function importedLayers(file: SourceFile): string[] {
	return Array.from(file.text.matchAll(IMPORT)).map(([, specifier = ""]) => {
		const target = normalize(join(dirname(file.path), specifier));
		const path = relative(".", target);

		return path.includes("/") ? path.split("/")[0] : ".";
	});
}

export function importsOutside(
	layer: string,
	allowed: readonly string[],
): string[] {
	return coreSources()
		.filter((file) => file.layer === layer)
		.flatMap((file) =>
			importedLayers(file)
				.filter((target) => !allowed.includes(target))
				.map((target) => `${file.path} imports ${target}/`),
		);
}
