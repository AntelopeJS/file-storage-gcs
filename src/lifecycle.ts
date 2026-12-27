import { STAGING_PREFIX } from "@antelopejs/interface-file-storage";

import type { GcsClient } from "./client";
import { hasStatus } from "./http";
import type { JsonObject } from "./json";

const DeleteAction = "Delete";
const PreconditionFailed = 412;
const StagingConditions = ["age", "matchesPrefix"];
const MaxAttempts = 5;

function isStagingRule(rule: JsonObject): boolean {
  const condition = rule.object("condition");
  const prefixes = condition?.strings("matchesPrefix") ?? [];
  const conditions = [...(condition?.fields.keys() ?? [])];
  return (
    rule.object("action")?.string("type") === DeleteAction &&
    conditions.every((name) => StagingConditions.includes(name)) &&
    prefixes.length === 1 &&
    prefixes[0] === STAGING_PREFIX
  );
}

/**
 * Makes the bucket delete staged objects after `expirationDays` and keeps its
 * other rules. Starts over when another process changes the bucket meanwhile.
 *
 * @see https://cloud.google.com/storage/docs/lifecycle
 */
export async function applyStagingLifecycleRule(
  client: GcsClient,
  name: string,
  expirationDays: number,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const bucket = await client.bucket(name);
    const rules = bucket.object("lifecycle")?.objects("rule") ?? [];
    const [current, ...duplicates] = rules.filter(isStagingRule);
    const age = current?.object("condition")?.number("age");
    if (age === expirationDays && duplicates.length === 0) return;
    try {
      await client.setLifecycle(name, bucket.requiredString("metageneration"), [
        ...rules.filter((rule) => !isStagingRule(rule)),
        {
          action: { type: DeleteAction },
          condition: { age: expirationDays, matchesPrefix: [STAGING_PREFIX] },
        },
      ]);
      return;
    } catch (error) {
      if (attempt === MaxAttempts || !hasStatus(error, PreconditionFailed))
        throw error;
    }
  }
}
