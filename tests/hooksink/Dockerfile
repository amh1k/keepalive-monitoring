# Dev-only receiver for the local stack's alert tests (M4 D68). Build context: the repo root.
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY tests/hooksink ./tests/hooksink
RUN CGO_ENABLED=0 go build -trimpath -o /out/hooksink ./tests/hooksink

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/hooksink /usr/local/bin/hooksink
USER nonroot
EXPOSE 8090
ENTRYPOINT ["/usr/local/bin/hooksink"]
