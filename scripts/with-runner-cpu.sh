#!/usr/bin/env bash
set -euo pipefail

samples="$(mktemp)"
vmstat -n -t 1 > "$samples" &
sampler=$!

report() {
	kill "$sampler" 2> /dev/null || echo "::warning::vmstat stopped before the command finished"
	echo "::group::runner CPU once a second"
	cat "$samples"
	echo "::endgroup::"
	rm -f "$samples"
}
trap report EXIT

"$@"
