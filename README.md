<a href="https://github.com/AntelopeJS/antelopejs"><img data-illustration src="./.github/readme/strip.svg" width="100%" alt="PROVIDER · FILE STORAGE GCS: part of AntelopeJS, hexagonal architecture beyond your own code. A glowing button reads Star AntelopeJS."></a>

<div align="center">

# `@antelopejs/file-storage-gcs`

<a href="https://www.npmjs.com/package/@antelopejs/file-storage-gcs"><img data-illustration alt="npm" src="https://img.shields.io/npm/v/@antelopejs/file-storage-gcs?style=for-the-badge&labelColor=000000&color=000000"></a> <a href="./LICENSE"><img data-illustration alt="License" src="https://img.shields.io/npm/l/@antelopejs/file-storage-gcs?style=for-the-badge&labelColor=000000&color=000000"></a> <a href="https://discord.gg/g4pFt6eXqu"><img data-illustration alt="Discord" src="https://img.shields.io/badge/Discord-18181B?logo=discord&style=for-the-badge&color=000000"></a> <a href="https://github.com/AntelopeJS/interface-file-storage/tree/main/docs"><img data-illustration alt="Documentation" src="https://img.shields.io/badge/Docs-18181B?style=for-the-badge&color=000000"></a> <a href="https://github.com/AntelopeJS/antelopejs"><img data-illustration alt="Star AntelopeJS" src="https://img.shields.io/github/stars/AntelopeJS/antelopejs?label=Star%20AntelopeJS&style=for-the-badge&labelColor=000000&color=000000&logo=github"></a>

**The AntelopeJS file storage module for Google Cloud Storage, using V4 signed URLs.**

[Documentation](https://github.com/AntelopeJS/interface-file-storage/tree/main/docs) · [Interfaces](#interfaces) · [All interfaces and providers](https://github.com/AntelopeJS/antelopejs#ecosystem)

</div>

The AntelopeJS file storage module for Google Cloud Storage. Clients upload and read files directly from the bucket through signed URLs. The module authenticates with a service account key or with workload identity.

> [!IMPORTANT]
> The tests run against a local stand-in that follows Google's documentation. **The guarantee that no write replaces an object still has to be proven on a real bucket.** [TESTING.md](TESTING.md#run-the-suite-on-a-real-account) shows how to run the same suite on one.

## Interfaces

| Interface                                                                                    | Documentation                                                                       |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`@antelopejs/interface-file-storage`](https://github.com/AntelopeJS/interface-file-storage) | [File storage](https://github.com/AntelopeJS/interface-file-storage/tree/main/docs) |

The interface pages document uploads, reads, visibility, metadata, staging, and promotion.

## Install

```bash
ajs project modules add @antelopejs/file-storage-gcs
```

The module ships no default configuration, so add a `config` block with a `default` storage before you start the project.

## Configuration

```typescript [antelope.config.ts]
import { defineConfig } from "@antelopejs/interface-core/config";

export default defineConfig({
  name: "my-project",
  modules: {
    "file-storage-gcs": {
      source: {
        type: "package",
        package: "@antelopejs/file-storage-gcs",
        version: "~0.1.0",
      },
      config: {
        default: {
          bucket: "app-files",
          attachmentPrivateBucket: "app-private-files",
          publicUrl: "https://storage.googleapis.com/app-files",
          defaultVisibility: "private",
          defaultUploadExpiration: 3600,
          defaultReadExpiration: 300,
          stagingExpirationDays: 1,
          serviceAccountKey: {
            clientEmail: "files@my-project.iam.gserviceaccount.com",
            privateKey: "<private-key>",
          },
        },
        storages: {
          media: {
            bucket: "app-media",
            publicUrl: "https://media.example.com",
            defaultVisibility: "public",
            defaultUploadExpiration: 3600,
            defaultReadExpiration: 300,
          },
        },
      },
    },
  },
  envOverrides: {
    GCS_PRIVATE_KEY:
      "modules.file-storage-gcs.config.default.serviceAccountKey.privateKey",
  },
});
```

In this example, `app-files` is public and holds only the files uploaded with `visibility: "public"`. Every other file of the default storage goes to `app-private-files`.

| Key                       | Description                                                                                                                                                                                                                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bucket`                  | Bucket that holds the public files, and the private ones when the storage has no `attachmentPrivateBucket`.                                                                                                                                                                                              |
| `attachmentPrivateBucket` | Optional bucket for private files, kept apart from a public `bucket`. It takes the uploads that request `visibility: "private"`, and those that set no visibility when `defaultVisibility` is `"private"`. Without it, a request for `"private"` throws, and a file private by default goes to `bucket`. |
| `publicUrl`               | Optional public origin of `bucket`. A public file is read from `<publicUrl>/<resourceKey>`. Without `publicUrl`, it is read through a signed URL.                                                                                                                                                        |
| `defaultVisibility`       | Visibility of a file uploaded without one, `"public"` or `"private"`. With `"private"`, set `attachmentPrivateBucket` or enforce public access prevention on `bucket`. Otherwise, an upload without a visibility throws.                                                                                 |
| `defaultUploadExpiration` | Lifetime of an upload URL, in whole seconds, from 1 to 604,800 (7 days).                                                                                                                                                                                                                                 |
| `defaultReadExpiration`   | Lifetime of a private read URL, in seconds, when the caller sets none. The same limits apply.                                                                                                                                                                                                            |
| `stagingExpirationDays`   | Optional. At startup, the module puts a lifecycle rule on `bucket` and `attachmentPrivateBucket` that deletes staged files after this many days. Omit it when your infrastructure manages lifecycle rules.                                                                                               |
| `serviceAccountKey`       | Optional `clientEmail` and `privateKey` of a service account key. Without it, the module uses the [credentials of its environment](#credentials).                                                                                                                                                        |
| `signingServiceAccount`   | Optional email of the service account that signs URLs, for credentials that name none.                                                                                                                                                                                                                   |
| `requestTimeout`          | Optional, 30 by default. Seconds that one try of a request may take. A request is tried three times at most. Google asks for at least 30 when a promotion has to copy data.                                                                                                                              |
| `endpoint`, `iamEndpoint` | Optional origins of the Cloud Storage API and of the IAM Service Account Credentials API, for a private endpoint or a local stand-in.                                                                                                                                                                    |

Every key except the optional ones is required. `default` holds the main storage. `storages` adds named storages with the same keys, and the `storage` argument of the interface functions selects one. The name `default` is reserved in `storages`, and the module refuses to start with it.

## Credentials

With `serviceAccountKey`, copy `client_email` and `private_key` from the JSON key file. The private key needs its real line breaks, not the `\n` of the JSON text. The module signs URLs locally.

Without `serviceAccountKey`, the module uses the [application default credentials](https://cloud.google.com/docs/authentication/application-default-credentials). They cover workload identity on GKE, an attached service account, and a federated identity. No private key is at hand there, so the `signBlob` method of the IAM API signs each URL, which adds one API call per URL. The module signs as the account the credentials belong to. Set `signingServiceAccount` when they name none, as with a federated identity that impersonates no service account.

The account needs these permissions:

| Permission                                                                | Needed for                                                                             |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `storage.objects.create`, `storage.objects.get`, `storage.objects.delete` | Every file operation. The role `roles/storage.objectUser` holds them.                  |
| `storage.buckets.get`                                                     | `attachmentPrivateBucket`, `defaultVisibility: "private"` and `stagingExpirationDays`. |
| `storage.buckets.update`                                                  | `stagingExpirationDays`.                                                               |
| `iam.serviceAccounts.signBlob` on the signing account                     | Signing without a key. Grant `roles/iam.serviceAccountTokenCreator`.                   |

## Quick start

In the module that handles uploads, add the interface:

```bash
pnpm add @antelopejs/interface-file-storage
```

```typescript
import {
  CreateReadUrl,
  CreateUploadUrl,
} from "@antelopejs/interface-file-storage";

const upload = await CreateUploadUrl(
  { filename: "avatar.png", size: 52_000, mimetype: "image/png" },
  { maxSize: 1_000_000, allowedMimetypes: ["image/png", "image/jpeg"] },
);

const read = await CreateReadUrl(upload.resourceKey);
```

The client sends the file with `PUT upload.uploadUrl` and every header of `upload.headers`, unchanged, then fetches it from `read.url`.

## Before deploying

- Upload URLs sign the header `x-goog-if-generation-match: 0`, so an upload never replaces an existing object. The CORS rules of each bucket that clients upload to must allow every header of `upload.headers`.
- The module stores a private file only in a bucket that itself enforces public access prevention. This applies to `attachmentPrivateBucket`, and to `bucket` when it takes the files that are private by default.
- A file is served with the MIME type that its upload declared. Serve `publicUrl` from a domain of its own, outside the site of the application, and pass `allowedMimetypes` with only the types that you expect.
- Uploads store metadata keys in lowercase, so `GetFileMetadata` returns `tenantid` for an upload sent with `tenantId`. Two keys that differ only by case make the upload throw.

[UPLOADS.md](UPLOADS.md) details these guarantees. It covers create-only uploads, promotion, privacy and expiry, metadata, and CORS.

## Documentation

- [File storage](https://github.com/AntelopeJS/interface-file-storage/tree/main/docs) documents the `@antelopejs/interface-file-storage` contract that this module implements.
- [Configuration](https://framework.antelopejs.com/docs/concepts/configuration) covers module sources, `config` blocks, and config variables in `antelope.config.ts`.

## Compatibility

<!-- antelopejs-docs-compat:start -->

| Package                              | Supported | Tested with |
| ------------------------------------ | --------- | ----------- |
| `@antelopejs/interface-core`         | `~0.5.1`  | `0.5.5`     |
| `@antelopejs/interface-file-storage` | `~0.2.0`  | `0.2.0`     |

<!-- antelopejs-docs-compat:end -->

`.nvmrc` names the Node.js release for development.

## Contributing

The tests need no service: they start their own stand-in for Cloud Storage.

```bash
pnpm install
pnpm lint
pnpm format:check
pnpm knip
pnpm test           # build, the shared conformance suite, then the module's own tests
```

[TESTING.md](TESTING.md) describes the stand-in, the run on a real account and the benchmark. Read the [contribution guidelines](https://github.com/AntelopeJS/.github/blob/main/CONTRIBUTING.md) before opening a pull request.

## Part of AntelopeJS

This package belongs to [AntelopeJS](https://github.com/AntelopeJS/antelopejs), the TypeScript framework where modules depend on contracts and the application chooses the provider. The open-source back office [AntelopeJS DMS](https://github.com/AntelopeJS/dms) is built on it.

<!-- antelopejs-framework-modules:start -->

| Area         | Contracts                                                                                                                                                                                                                                                                                                                                                                                                                  | Providers                                                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API          | [`interface-api`](https://github.com/AntelopeJS/interface-api) · [`interface-api-util`](https://github.com/AntelopeJS/interface-api-util) · [`interface-data-api`](https://github.com/AntelopeJS/interface-data-api)                                                                                                                                                                                                       | [`api`](https://github.com/AntelopeJS/api)                                                                                                                                                                                                          |
| Auth         | [`interface-auth`](https://github.com/AntelopeJS/interface-auth)                                                                                                                                                                                                                                                                                                                                                           | [`auth-jwt`](https://github.com/AntelopeJS/auth-jwt)                                                                                                                                                                                                |
| Database     | [`interface-database`](https://github.com/AntelopeJS/interface-database) · [`interface-database-decorators`](https://github.com/AntelopeJS/interface-database-decorators) · [`interface-database-catalog`](https://github.com/AntelopeJS/interface-database-catalog) · [`interface-mongodb`](https://github.com/AntelopeJS/interface-mongodb) · [`interface-rethinkdb`](https://github.com/AntelopeJS/interface-rethinkdb) | [`postgres`](https://github.com/AntelopeJS/postgres) · [`mysql`](https://github.com/AntelopeJS/mysql) · [`mongodb`](https://github.com/AntelopeJS/mongodb) · [`rethinkdb`](https://github.com/AntelopeJS/rethinkdb)                                 |
| Redis        | [`interface-redis`](https://github.com/AntelopeJS/interface-redis) · [`interface-redis-scheduler`](https://github.com/AntelopeJS/interface-redis-scheduler)                                                                                                                                                                                                                                                                | [`redis`](https://github.com/AntelopeJS/redis)                                                                                                                                                                                                      |
| Email        | [`interface-email`](https://github.com/AntelopeJS/interface-email)                                                                                                                                                                                                                                                                                                                                                         | [`nodemailer`](https://github.com/AntelopeJS/nodemailer) · [`brevo`](https://github.com/AntelopeJS/brevo)                                                                                                                                           |
| File storage | [`interface-file-storage`](https://github.com/AntelopeJS/interface-file-storage)                                                                                                                                                                                                                                                                                                                                           | [`file-storage-local`](https://github.com/AntelopeJS/file-storage-local) · [`file-storage-s3`](https://github.com/AntelopeJS/file-storage-s3)                                                                                                       |
| Payments     | [`interface-payment`](https://github.com/AntelopeJS/interface-payment) · [`interface-subscriptions`](https://github.com/AntelopeJS/interface-subscriptions) · [`interface-stripe`](https://github.com/AntelopeJS/interface-stripe)                                                                                                                                                                                         | [`stripe`](https://github.com/AntelopeJS/stripe) · [`mollie`](https://github.com/AntelopeJS/mollie) · [`checkout-com`](https://github.com/AntelopeJS/checkout-com) · [`payment-subscriptions`](https://github.com/AntelopeJS/payment-subscriptions) |

<!-- antelopejs-framework-modules:end -->

## License

[Apache-2.0](LICENSE)
