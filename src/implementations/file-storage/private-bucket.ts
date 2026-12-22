import type { GcsClient } from "../../client";

const Enforced = "enforced";
const verifiedBuckets = new WeakMap<GcsClient, Set<string>>();

/**
 * Ensures a bucket is safe to hold private objects, once per client and bucket:
 * its own public access prevention must be enforced, which overrides every
 * public ACL and IAM grant.
 *
 * @see https://cloud.google.com/storage/docs/public-access-prevention
 */
export async function assertPrivateBucket(
  client: GcsClient,
  name: string,
): Promise<void> {
  const verified = verifiedBuckets.get(client) ?? new Set<string>();
  verifiedBuckets.set(client, verified);
  if (verified.has(name)) return;
  const bucket = await client.bucket(name);
  const access = bucket.object("iamConfiguration");
  if (access?.string("publicAccessPrevention") !== Enforced)
    throw new Error(`Bucket '${name}' must enforce public access prevention`);
  verified.add(name);
}
