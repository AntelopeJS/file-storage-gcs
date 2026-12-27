# Tests, real account and benchmark

`pnpm test` needs no service and no account. It runs the conformance suite of `@antelopejs/interface-file-storage`, then the module's own tests, against a local stand-in for Cloud Storage in `src/test/gcs/`.

> [!IMPORTANT]
> **The suite has not run on a real account yet.** The stand-in follows Google's documentation, so it shows that the module sends the right requests. Only a real bucket can show that Cloud Storage refuses the overwrites.

## Run the suite on a real account

Two environment variables point the conformance suite and `overwrite.spec.ts` at real buckets. Use buckets that hold nothing else, because the suite creates and deletes files in both.

1. Create a public bucket and a private one:

   ```bash
   gcloud storage buckets create gs://<public-bucket> --uniform-bucket-level-access
   gcloud storage buckets add-iam-policy-binding gs://<public-bucket> --member=allUsers --role=roles/storage.objectViewer
   gcloud storage buckets create gs://<private-bucket> --uniform-bucket-level-access --public-access-prevention
   ```

2. Give a service account the [permissions of the module](README.md#credentials) on both buckets, and `storage.buckets.get` on the private one. Without a key file, it also needs `iam.serviceAccounts.signBlob` on itself.
3. Provide its [application default credentials](https://cloud.google.com/docs/authentication/application-default-credentials), such as a key file named by `GOOGLE_APPLICATION_CREDENTIALS`. The suite signs with the private key of a key file, and through the IAM API with any other credentials.
4. Run the tests:

   ```bash
   GCS_TEST_PUBLIC_BUCKET=<public-bucket> GCS_TEST_PRIVATE_BUCKET=<private-bucket> pnpm test
   ```

These tests of `overwrite.spec.ts` prove the no-overwrite guarantee on the buckets:

- A replayed upload URL is refused and keeps the first bytes.
- Concurrent uploads to one URL have a single winner.
- An upload cannot drop or change its precondition.
- Concurrent server writes to one key have a single winner.
- Concurrent promotions of one file publish it once.

The other tests of that file skip, because they make a request fail or lose a race at a chosen moment. The privacy, signing, transport, and lifecycle tests always use the stand-in.

A signed URL answers on `storage.googleapis.com`. An organization policy that forbids public access makes step 1 fail for the public bucket.

## What the stand-in models

Each behaviour links the page it follows, here and next to its code. The stand-in ignores `If-None-Match` on a write, because Google documents that header [for reads only](https://cloud.google.com/storage/docs/xml-api/reference-headers#ifnonematch).

| Behaviour                                                                                                         | Google's documentation                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A write with generation 0 succeeds only while no live object has the name, and gets 412 otherwise.                | [Request preconditions](https://cloud.google.com/storage/docs/request-preconditions#special-case)                                                                                                                                                                                                                          |
| Concurrent writes are ordered, and a reader sees a whole object or none.                                          | [Consistency](https://cloud.google.com/storage/docs/consistency)                                                                                                                                                                                                                                                           |
| Each write gets a new generation.                                                                                 | [Object metadata](https://cloud.google.com/storage/docs/metadata#generation-number)                                                                                                                                                                                                                                        |
| A V4 signature covers the method, the path, the query, `host`, and every `x-goog-` header.                        | [Canonical requests](https://cloud.google.com/storage/docs/authentication/canonical-requests#required-headers)                                                                                                                                                                                                             |
| A signed URL expires, after seven days at most.                                                                   | [Signatures](https://cloud.google.com/storage/docs/authentication/signatures#active_datetime)                                                                                                                                                                                                                              |
| `x-goog-content-length-range` limits the size of an upload.                                                       | [XML API headers](https://cloud.google.com/storage/docs/xml-api/reference-headers#xgoogcontentlengthrange)                                                                                                                                                                                                                 |
| Enforced public access prevention overrides a grant to `allUsers`.                                                | [Public access prevention](https://cloud.google.com/storage/docs/public-access-prevention)                                                                                                                                                                                                                                 |
| A rewrite copies inside Cloud Storage, checks both generations, and may take several calls.                       | [Rewrite](https://cloud.google.com/storage/docs/json_api/v1/objects/rewrite)                                                                                                                                                                                                                                               |
| A bucket update is refused when the metageneration changed.                                                       | [Bucket patch](https://cloud.google.com/storage/docs/json_api/v1/buckets/patch)                                                                                                                                                                                                                                            |
| Errors carry the status and the shape of the XML API or of the JSON API.                                          | [XML API](https://cloud.google.com/storage/docs/xml-api/reference-status), [JSON API](https://cloud.google.com/storage/docs/json_api/v1/status-codes)                                                                                                                                                                      |
| A signed assertion of a service account buys an access token.                                                     | [OAuth 2.0 for service accounts](https://developers.google.com/identity/protocols/oauth2/service-account#authorizingrequests)                                                                                                                                                                                              |
| Workload identity gets its token from the metadata server or from a token exchange, and signs through `signBlob`. | [Metadata server](https://cloud.google.com/kubernetes-engine/docs/concepts/workload-identity#instance_metadata), [token exchange](https://cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token), [`signBlob`](https://cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/signBlob) |

It models no soft delete, no object versioning, no rate limit, and no expiry of staged files.

## Benchmark

`pnpm run bench` compares the choices behind `src/http.ts`. The stand-in runs in a process of its own, over plain HTTP on the loopback interface. The sides take turns for seven rounds after a dropped one. A failed call, a missing upload, or a missing byte ends the run.

The results below are the median and the range on 4 cores with Node.js 26. They compare the clients with each other. They do not predict the speed of Cloud Storage.

### `node:http` costs the least processor time

| Operation           | Client                  | Client CPU, ms per operation | Operations per second   |
| ------------------- | ----------------------- | ---------------------------- | ----------------------- |
| Metadata            | `node:http`, the module | 0.122 (0.105 to 0.134)       | 9,318 (8,626 to 10,400) |
| Metadata            | `fetch`                 | 0.256 (0.201 to 0.286)       | 5,085 (4,612 to 6,287)  |
| Metadata            | `@google-cloud/storage` | 0.476 (0.422 to 0.537)       | 2,673 (2,465 to 2,890)  |
| Upload of 64 KiB    | `node:http`, the module | 0.174 (0.167 to 0.181)       | 3,035 (2,782 to 3,214)  |
| Upload of 64 KiB    | `fetch`                 | 0.484 (0.444 to 0.530)       | 2,694 (2,545 to 2,938)  |
| Upload of 64 KiB    | `@google-cloud/storage` | 1.110 (1.061 to 1.143)       | 1,160 (1,093 to 1,212)  |
| Download of 256 MiB | `node:http`, the module | 349 (257 to 393)             | 4.9 (4.5 to 5.9)        |
| Download of 256 MiB | `fetch`                 | 449 (407 to 541)             | 4.0 (3.3 to 4.3)        |
| Download of 256 MiB | `@google-cloud/storage` | 383 (361 to 432)             | 4.9 (4.4 to 5.3)        |

Metadata and uploads run with 50 callers, downloads one at a time. Client processor time limits every metadata row. The stand-in limits the upload rate of `node:http` and `fetch`, so compare their processor time. Downloads show no measurable difference between `node:http` and the official client.

`fetch` has a second drawback: it decompresses a file stored with `Content-Encoding: gzip`, so the bytes no longer match the size that `ReadFile` returns. The official client ran without its optional checksum and its resumable session, which would cost more.

### Reused connections cut the time of a call by a third or more

| Callers | Connections        | p50, ms             | Client CPU, ms per operation | New connections |
| ------- | ------------------ | ------------------- | ---------------------------- | --------------- |
| 1       | Reused, the module | 0.20 (0.18 to 0.23) | 0.144 (0.126 to 0.184)       | 0               |
| 1       | One per request    | 0.31 (0.29 to 0.34) | 0.261 (0.253 to 0.296)       | 2,000           |
| 50      | Reused, the module | 4.52 (4.47 to 5.04) | 0.090 (0.086 to 0.120)       | 0               |
| 50      | One per request    | 8.99 (8.80 to 9.40) | 0.180 (0.175 to 0.212)       | 2,000           |

The loopback interface has no round trip and no TLS handshake. Both add to the cost of each new connection to Cloud Storage, so the gap there is larger.

### A cap on connections only makes callers wait

Here the stand-in waits 20 ms before each answer. The cap of 50 is the default of the AWS client that `file-storage-s3` uses.

| Callers | Cap              | p50, ms          | p99, ms          | Operations per second    |
| ------- | ---------------- | ---------------- | ---------------- | ------------------------ |
| 50      | None, the module | 21 (21 to 22)    | 26 (26 to 29)    | 2,217 (2,117 to 2,280)   |
| 50      | 50               | 21 (21 to 22)    | 26 (25 to 27)    | 2,234 (2,171 to 2,270)   |
| 200     | None, the module | 22 (22 to 23)    | 40 (38 to 49)    | 7,537 (7,306 to 7,746)   |
| 200     | 50               | 84 (83 to 85)    | 89 (87 to 93)    | 2,325 (2,295 to 2,337)   |
| 1,000   | None, the module | 84 (68 to 97)    | 175 (139 to 212) | 10,181 (9,133 to 10,906) |
| 1,000   | 50               | 414 (412 to 415) | 424 (420 to 438) | 2,392 (2,378 to 2,403)   |

Up to 50 callers, both behave the same. Above, the cap fixes the rate at 50 calls per round trip. So the module opens as many connections as it has concurrent requests, and keeps up to 256 idle ones.
