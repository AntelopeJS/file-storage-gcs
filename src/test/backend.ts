import type { Config, StorageConfig } from "../index";
import { GcsStandIn } from "./gcs/stand-in";
import { StandInBucket } from "./gcs/objects";

const PublicBucketVariable = "GCS_TEST_PUBLIC_BUCKET";
const PrivateBucketVariable = "GCS_TEST_PRIVATE_BUCKET";

export const PublicBucket = "public-bucket";
export const PrivateBucket = "private-bucket";
export const PublicStorage = "public-assets";
export const PrivateStorage = "private-files";

/** The storage the tests run against. */
export interface Backend {
  config: Config;
  /** Absent when the tests run against real buckets. */
  standIn?: GcsStandIn;
  close: () => Promise<void>;
}

interface Buckets {
  public: string;
  private: string;
  origin: string;
}

function configFor(
  buckets: Buckets,
  access: Pick<StorageConfig, "endpoint" | "serviceAccountKey">,
): Config {
  const shared = {
    ...access,
    attachmentPrivateBucket: buckets.private,
    defaultUploadExpiration: 600,
    defaultReadExpiration: 300,
  };
  const publicBucket = {
    ...shared,
    bucket: buckets.public,
    publicUrl: `${buckets.origin}/${buckets.public}`,
  };
  return {
    default: { ...publicBucket, defaultVisibility: "private" },
    storages: {
      [PublicStorage]: { ...publicBucket, defaultVisibility: "public" },
      [PrivateStorage]: {
        ...shared,
        bucket: buckets.private,
        defaultVisibility: "private",
      },
    },
  };
}

/** Starts a stand-in with one public and one private bucket. */
export async function openStandIn(): Promise<
  Backend & { standIn: GcsStandIn }
> {
  const standIn = await GcsStandIn.start();
  standIn.buckets
    .set(PublicBucket, new StandInBucket({ publicRead: true }))
    .set(
      PrivateBucket,
      new StandInBucket({ publicAccessPrevention: "enforced" }),
    );
  const { origin, identity } = standIn;
  return {
    standIn,
    config: configFor(
      { public: PublicBucket, private: PrivateBucket, origin },
      {
        endpoint: origin,
        serviceAccountKey: {
          clientEmail: identity.keyAccount.email,
          privateKey: identity.privateKeyPem,
          tokenUri: `${origin}/token`,
        },
      },
    ),
    close: () => standIn.close(),
  };
}

/**
 * Uses the real buckets that the environment names, with the application
 * default credentials, and the stand-in when it names none.
 */
export async function openBackend(): Promise<Backend> {
  const publicBucket = process.env[PublicBucketVariable];
  const privateBucket = process.env[PrivateBucketVariable];
  if (!publicBucket && !privateBucket) return openStandIn();
  if (!publicBucket || !privateBucket)
    throw new Error(
      `Set both ${PublicBucketVariable} and ${PrivateBucketVariable}`,
    );
  const origin = "https://storage.googleapis.com";
  return {
    config: configFor(
      { public: publicBucket, private: privateBucket, origin },
      {},
    ),
    close: () => Promise.resolve(),
  };
}
