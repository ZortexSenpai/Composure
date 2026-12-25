# Two independent S3 servers to back up to, for the end-to-end tests only: MinIO and Garage.
FROM alpine:3.23
RUN apk add --no-cache garage minio minio-client
COPY garage.toml /etc/garage.toml
