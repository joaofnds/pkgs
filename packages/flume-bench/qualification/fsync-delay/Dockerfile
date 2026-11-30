FROM redis:8.10.3-alpine3.23 AS build
RUN apk add --no-cache gcc musl-dev
COPY fsync-delay.c /src/fsync-delay.c
RUN gcc -shared -fPIC -O2 -Wall -Werror -o /src/fsync-delay.so /src/fsync-delay.c

FROM redis:8.10.3-alpine3.23
COPY --from=build /src/fsync-delay.so /usr/local/lib/fsync-delay.so
