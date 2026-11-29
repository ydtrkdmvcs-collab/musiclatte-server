FROM golang:1.26.0-bookworm@sha256:2a0ba12e116687098780d3ce700f9ce3cb340783779646aafbabed748fa6677c AS build
WORKDIR /src
COPY deploy/playlist-guard/*.go ./
RUN go test *.go && CGO_ENABLED=0 go build -trimpath -o /playlist-guard main.go

FROM scratch
COPY --from=build /playlist-guard /playlist-guard
ENTRYPOINT ["/playlist-guard"]
