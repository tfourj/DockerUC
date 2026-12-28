# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine AS build
ARG TARGETOS TARGETARCH TARGETVARIANT
ARG VERSION="dev"
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOARM=${TARGETVARIANT#v} \
  go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /dockeruc-agent ./cmd/dockeruc-agent

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /dockeruc-agent /dockeruc-agent
ENV DOCKERUC_AGENT_MODE=docker \
    DOCKERUC_AGENT_STATE_DIR=/data
VOLUME /data
ENTRYPOINT ["/dockeruc-agent"]
CMD ["serve"]
