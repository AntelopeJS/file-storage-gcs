import { Logging } from "@antelopejs/interface-core/logging";
import { ImplementInterface } from "@antelopejs/interface-core";
import type { Visibility } from "@antelopejs/interface-file-storage";

import { GcsClient } from "./client";
import {
  applicationDefaultCredentials,
  serviceAccountCredentials,
  type ServiceAccountKey,
} from "./credentials";
import { HttpClient } from "./http";
import { applyStagingLifecycleRule } from "./lifecycle";

const DefaultStorageKey = "default";
const DefaultEndpoint = "https://storage.googleapis.com";
const DefaultIamEndpoint = "https://iamcredentials.googleapis.com";
const DefaultRequestTimeout = 30;
const StagingLifecycleErrorPrefix =
  "[file-storage-gcs] Failed to apply staging lifecycle rule for bucket";

export interface StorageConfig {
  bucket: string;
  attachmentPrivateBucket?: string;
  publicUrl?: string;
  defaultVisibility: Visibility;
  defaultUploadExpiration: number;
  defaultReadExpiration: number;
  /**
   * When set, a bucket lifecycle rule deleting objects under the staging
   * prefix after this many days is applied at bootstrap. Omit to manage the
   * rule as external infrastructure instead.
   */
  stagingExpirationDays?: number;
  /**
   * Service account key that authenticates requests and signs URLs. Omit to
   * use the application default credentials, such as workload identity.
   */
  serviceAccountKey?: ServiceAccountKey;
  /**
   * Service account that the IAM API signs URLs for. Set it when the
   * application default credentials name no service account of their own.
   */
  signingServiceAccount?: string;
  /** Origin of the Cloud Storage API. Defaults to `https://storage.googleapis.com`. */
  endpoint?: string;
  /** Origin of the IAM Credentials API. Defaults to `https://iamcredentials.googleapis.com`. */
  iamEndpoint?: string;
  /** Seconds one try of a request may take, 30 by default. */
  requestTimeout?: number;
}

export interface Config {
  default: StorageConfig;
  storages?: Record<string, StorageConfig>;
}

interface Storage {
  config: StorageConfig;
  client: GcsClient;
}

interface Storages {
  default: Storage;
  named: ReadonlyMap<string, Storage>;
}

let storages: Storages | undefined;

function openStorage(config: StorageConfig): Storage {
  const timeout = config.requestTimeout ?? DefaultRequestTimeout;
  const http = new HttpClient(timeout);
  const credentials = config.serviceAccountKey
    ? serviceAccountCredentials(config.serviceAccountKey, http)
    : applicationDefaultCredentials(
        {
          iamEndpoint: new URL(config.iamEndpoint ?? DefaultIamEndpoint).origin,
          signingServiceAccount: config.signingServiceAccount,
          timeout,
        },
        http,
      );
  const endpoint = new URL(config.endpoint ?? DefaultEndpoint).origin;
  return { config, client: new GcsClient(endpoint, credentials, http) };
}

/** Finds the storage that the `storage` argument of an interface call names. */
export function getStorage(name?: string): Storage {
  if (!storages) throw new Error("Module config is not initialized");
  if (!name) return storages.default;
  const storage = storages.named.get(name);
  if (!storage) throw new Error(`Storage '${name}' not found in configuration`);
  return storage;
}

async function setupStagingLifecycle({
  config,
  client,
}: Storage): Promise<void> {
  const { bucket, attachmentPrivateBucket, stagingExpirationDays } = config;
  if (!stagingExpirationDays || stagingExpirationDays < 0) return;
  const buckets = new Set([bucket, attachmentPrivateBucket ?? bucket]);
  await Promise.all(
    [...buckets].map((name) =>
      applyStagingLifecycleRule(client, name, stagingExpirationDays).catch(
        (error: unknown) => {
          Logging.Warn(StagingLifecycleErrorPrefix, name, error);
        },
      ),
    ),
  );
}

export async function construct(config: Config): Promise<void> {
  const named = new Map(Object.entries(config.storages ?? {}));
  if (named.has(DefaultStorageKey))
    throw new Error("Named storage 'default' is reserved");
  const opened: Storages = {
    default: openStorage(config.default),
    named: new Map(
      [...named].map(([name, storage]) => [name, openStorage(storage)]),
    ),
  };
  storages = opened;
  await Promise.all(
    [opened.default, ...opened.named.values()].map(setupStagingLifecycle),
  );
  const [fileStorageInterface, fileStorageImplementation] = await Promise.all([
    import("@antelopejs/interface-file-storage"),
    import("./implementations/file-storage"),
  ]);
  void ImplementInterface(fileStorageInterface, fileStorageImplementation);
}

export function start(): void {}

export function stop(): void {}

export function destroy(): void {
  if (!storages) return;
  for (const { client } of [storages.default, ...storages.named.values()])
    client.destroy();
  storages = undefined;
}
