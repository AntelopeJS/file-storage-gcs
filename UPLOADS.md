# Create-only uploads and promotion

This page details what the module guarantees for uploads, promotions, private files, and metadata, and what it leaves to the application or to the operator.

## No write replaces an object

`CreateUploadUrl` allocates a UUID key and signs the header `x-goog-if-generation-match: 0`, for staged uploads too. With the value 0, Cloud Storage accepts the write only while no live object has that name, and answers 412 otherwise. The [request preconditions](https://cloud.google.com/storage/docs/request-preconditions#special-case) page documents it. A client that drops or changes the header invalidates the signature. The module never uses `If-None-Match` for a write, because Google documents that header for reads only.

A replayed upload URL, with the same bytes or others, gets a 412 and leaves the object as it was. Of two concurrent uploads to one URL, one wins. After a lost answer, a 412 does not prove that the intended upload succeeded. Check the final object before you attach it to a record.

`WriteFile` sends one `PUT` with the same precondition. A 412 throws `FileConflictError`. When an earlier try lost its answer, the module compares the MD5 hash of the stored object with the bytes it sent, and reports a success when they match.

The protection lasts while the object exists. After a deletion, an expiry, or a promotion, an upload URL that has not expired can create the source again. A writer with its own credentials can always replace an object.

> [!IMPORTANT]
> The tests show these guarantees against a local stand-in, not on a real bucket. Run [the suite on a real account](TESTING.md#run-the-suite-on-a-real-account) before you rely on them.

## The upload carries the declared type and size

The signature covers `Content-Type`. It also covers `x-goog-content-length-range` with the declared size as both bounds, so Cloud Storage refuses a body of any other size with a 400. `Content-Length` is part of the returned headers but not of the signature.

## Promotion copies inside Cloud Storage

`PromoteFile` removes the staging prefix and publishes the file with one [rewrite](https://cloud.google.com/storage/docs/json_api/v1/objects/rewrite), so no byte passes through the application. The rewrite carries two preconditions: no live object at the destination, and a source that did not change since the module read it. Data, properties, and provenance appear together. The module deletes the source only after the answer shows the published object.

The provenance is a digest of the bucket, the source key, and the destination key, stored in the metadata field `antelope-promotion-origin`. Upload requests cannot set a field that starts with `antelope-promotion-`: the module removes it and signs a fixed value instead, and Cloud Storage refuses a signed upload with an unsigned `x-goog-` header.

| State when `PromoteFile` runs                      | Result                                       |
| -------------------------------------------------- | -------------------------------------------- |
| The destination holds the digest of this promotion | Succeeds, even when the source is gone.      |
| The destination holds anything else                | Throws `FileConflictError`, changes nothing. |
| Neither the source nor the destination exists      | Throws `FileNotFoundError`.                  |
| The call fails with an unknown outcome             | Throws. Call it again with the same key.     |

The digest is not a secret, and it proves nothing against a writer with its own credentials. `MoveFile` is a plain move that replaces its destination.

A rewrite inside one bucket completes in one call, unless the default storage class of the bucket changed since the upload. The module then follows the rewrite token until the copy is done.

## Private files

A file is private when its upload requests `visibility: "private"`, or when it sets no visibility and the storage has `defaultVisibility: "private"`. The `path` never decides: an upload throws when its path makes the key name the other visibility. The configuration decides where it goes:

| Upload                                             | With `attachmentPrivateBucket`                             | Without it                             |
| -------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------- |
| Requests `visibility: "private"`                   | `attachmentPrivateBucket`, under `__visibility__/private/` | Throws.                                |
| Sets no visibility, and the default is `"private"` | `attachmentPrivateBucket`, under `__visibility__/private/` | `bucket`, under a key without a prefix |

The file stays in its bucket through staging and promotion. `MoveFile` throws when the source and the destination belong to different buckets, unless the source does not exist: then it does nothing.

Before it first stores a private file in a bucket, the module checks that [public access prevention](https://cloud.google.com/storage/docs/public-access-prevention) is `enforced` on that bucket. It checks each bucket once per process, and `attachmentPrivateBucket` before reads too. The value `inherited` is refused, even when an organization policy enforces the prevention, because the bucket does not report that policy. Enforce it on the bucket itself:

```bash
gcloud storage buckets update gs://app-private-files --public-access-prevention
```

A key without a visibility prefix always belongs to `bucket`. When you add `attachmentPrivateBucket` later, the files already in `bucket` stay there, and the module still reads, promotes, moves, and deletes them without checking `bucket`. They are only as private as `bucket` is. Enforce public access prevention on it, or upload these files again and delete the old ones.

A signed read URL works until it expires, whoever holds it.

## Expiry of staged files

`stagingExpirationDays` adds a lifecycle rule that deletes objects under `__staging__/` after that many days. The module replaces its own rule, the `Delete` rule whose only conditions are an age and that prefix, and keeps the others. When it cannot apply the rule, it logs a warning and starts. Google may take [up to 24 hours](https://cloud.google.com/storage/docs/lifecycle) to apply a change.

Buckets have [soft delete](https://cloud.google.com/storage/docs/soft-delete) by default, so a deleted object is kept and billed for the retention period. That includes the source of each promotion. Consider turning it off on a bucket with many staged uploads.

## Metadata

Uploads send metadata as `x-goog-meta-` headers, whose names ignore case. The module lowercases the keys, and throws when two keys then collide or when a key cannot be part of a header name.

HTTP headers hold ASCII text only. The module stores any other value, such as the filename `résumé.pdf`, as an RFC 2047 encoded word, and decodes it in `GetFileMetadata`. Other tools show the encoded form, such as `=?UTF-8?B?csOpc3Vtw6kucGRm?=`.

`ReadFile` returns the bytes as stored. It asks Cloud Storage not to decompress a file uploaded with `Content-Encoding: gzip`, so the size matches the bytes. Google documents [one exception](https://cloud.google.com/storage/docs/transcoding): a file stored with both `Content-Encoding: gzip` and a compressed `Content-Type`, such as `application/gzip`, loses its outer gzip layer anyway, unless its `Cache-Control` holds `no-transform`. `ReadFile` then reports a size of 0. The module never stores a file that way.

## CORS for browser uploads

Each bucket that clients upload to must allow the origin of the application, the `PUT` method, and each header the client sends. List every custom metadata key that your uploads use:

```json
[
  {
    "origin": ["https://app.example.com"],
    "method": ["GET", "PUT"],
    "responseHeader": [
      "Content-Type",
      "x-goog-if-generation-match",
      "x-goog-content-length-range",
      "x-goog-meta-filename",
      "x-goog-meta-antelope-promotion-origin"
    ],
    "maxAgeSeconds": 3600
  }
]
```

```bash
gcloud storage buckets update gs://app-files gs://app-private-files --cors-file=cors.json
```

The browser sets `Content-Length` itself.

## Slow and failing requests

One try of a request takes `requestTimeout` seconds at most, plus one second for each 256 KiB it uploads. The module tries again after a network error, a timeout, or a 408, 429, or 5xx answer, as Google [recommends](https://cloud.google.com/storage/docs/retry-strategy). After three tries, it throws the last error.

A call that reaches a bucket that does not exist throws the 404 of Cloud Storage. It never reports a missing file. Signing a URL reaches no bucket, so it does not notice.

The body that `ReadFile` returns fails when nothing arrives for one to two timeouts while the reader waits. A slow reader may take any time.
