import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { construct, destroy } from "../index";
import { openStandIn, PrivateBucket, PublicBucket } from "./backend";
import { StandInBucket } from "./gcs/objects";

interface LifecycleRule {
  action: { type: string; storageClass?: string };
  condition: { age: number; matchesPrefix: string[]; matchesSuffix?: string[] };
}

const OwnRule = {
  action: { type: "SetStorageClass", storageClass: "NEARLINE" },
  condition: { age: 30, matchesPrefix: ["archive/"] },
};
const OldStagingRule = {
  action: { type: "Delete" },
  condition: { age: 7, matchesPrefix: ["__staging__/"] },
};
const StagingRule = {
  action: { type: "Delete" },
  condition: { age: 2, matchesPrefix: ["__staging__/"] },
};

let backend: Awaited<ReturnType<typeof openStandIn>>;

beforeEach(async () => {
  backend = await openStandIn();
});
afterEach(async () => {
  destroy();
  await backend.close();
});

function configure(): Promise<void> {
  const { default: storage } = backend.config;
  return construct({ default: { ...storage, stagingExpirationDays: 2 } });
}

function assertRules(bucket: string, ...rule: LifecycleRule[]): void {
  const { lifecycle } = backend.standIn.bucket(bucket);
  assert.equal(JSON.stringify(lifecycle), JSON.stringify({ rule }));
}

function patches(): number {
  return backend.standIn.requests.filter((line) => line.startsWith("PATCH"))
    .length;
}

function publicBucketWith(...rule: LifecycleRule[]): void {
  backend.standIn.buckets.set(
    PublicBucket,
    new StandInBucket({ lifecycle: JSON.stringify({ rule }) }),
  );
}

void test("adds the staging rule to both buckets, once", async () => {
  await configure();
  assertRules(PublicBucket, StagingRule);
  assertRules(PrivateBucket, StagingRule);
  assert.equal(patches(), 2);
  destroy();
  await configure();
  assert.equal(patches(), 2);
});

void test("replaces its former rule and keeps the others whole", async () => {
  publicBucketWith(OldStagingRule, OwnRule);
  await configure();
  assertRules(PublicBucket, OwnRule, StagingRule);
});

void test("keeps a narrower staging rule and still adds its own", async () => {
  for (const age of [2, 9]) {
    const narrower = {
      action: { type: "Delete" },
      condition: {
        age,
        matchesPrefix: ["__staging__/"],
        matchesSuffix: [".tmp"],
      },
    };
    publicBucketWith(narrower);
    await configure();
    assertRules(PublicBucket, narrower, StagingRule);
    destroy();
  }
});

void test("keeps a rule that another process adds meanwhile", async () => {
  let isAdded = false;
  backend.standIn.fault = ({ method, path }) => {
    if (method === "PATCH" && path.endsWith(PublicBucket) && !isAdded) {
      isAdded = true;
      const { metageneration } = backend.standIn.bucket(PublicBucket);
      publicBucketWith(OwnRule);
      backend.standIn.bucket(PublicBucket).metageneration = metageneration + 1;
    }
    return undefined;
  };
  await configure();
  assertRules(PublicBucket, OwnRule, StagingRule);
});

void test("starts even when the rule cannot be applied", async () => {
  backend.standIn.fault = ({ method }) =>
    method === "PATCH" ? 403 : undefined;
  await assert.doesNotReject(configure());
  assert.equal(backend.standIn.bucket(PublicBucket).lifecycle, undefined);
});
