# Dev-only fake target fleet for the chaos and load tests. Build context: the repo root.
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY tests/fleet ./tests/fleet
RUN CGO_ENABLED=0 go build -trimpath -o /out/fleet ./tests/fleet

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/fleet /usr/local/bin/fleet
USER nonroot
EXPOSE 8080 4799
ENTRYPOINT ["/usr/local/bin/fleet"]
