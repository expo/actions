import { ReserveCacheError } from '@actions/cache';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import os from 'node:os';
import path from 'node:path';

import {
  FingerprintDbManager,
  collectFingerprintActionInput,
  createDbCacheSaveKey,
  restoreDbFromCacheAsync,
  saveDbToCacheAsync,
} from '../index';

let currentRunId = 1001;
let platformInput = '';
const actionState = new Map<string, string>();

mock.module('@actions/github', () => ({
  context: {
    repo: {
      owner: 'test-owner',
      repo: 'test-repo',
    },
    get runId() {
      return currentRunId;
    },
    sha: 'test-sha',
    payload: {
      before: 'test-before-sha',
      pull_request: {
        base: {
          sha: 'test-base-sha',
        },
        head: {
          sha: 'test-head-sha',
        },
      },
    },
    eventName: 'push', // Change to 'pull_request' to test that branch
  },
}));

mock.module('@actions/core', () => ({
  info: mock(),
  warning: mock(),
  getState: mock((name: string) => actionState.get(name) ?? ''),
  saveState: mock((name: string, value: string) => {
    actionState.set(name, String(value));
  }),
  getInput: mock().mockImplementation((name: string) => {
    switch (name) {
      case 'packager':
        return '';
      case 'github-token':
        return '******';
      case 'working-directory':
        return '/path/to/working/dir';
      case 'fingerprint-version':
        return '';
      case 'fingerprint-installation-cache':
        return 'true';
      case 'fingerprint-db-cache-key':
        return '';
      case 'previous-git-commit':
        return '';
      case 'current-git-commit':
        return '';
      case 'saving-db-branch':
        return '';
      case 'platform':
        return platformInput;
      default:
        return '';
    }
  }),
  getBooleanInput: mock().mockReturnValue(true),
}));

describe(collectFingerprintActionInput, () => {
  beforeEach(() => {
    platformInput = '';
  });

  it('returns an object with expected properties', () => {
    const input = collectFingerprintActionInput();
    expect(input).toMatchInlineSnapshot(`
      {
        "currentGitCommitHash": "test-sha",
        "fingerprintDbCacheKey": "",
        "fingerprintDbCachePath": "",
        "fingerprintInstallationCache": true,
        "fingerprintStateOutputFile": "",
        "fingerprintVersion": "latest",
        "githubToken": "******",
        "packager": "yarn",
        "platform": undefined,
        "previousGitCommitHash": "test-before-sha",
        "savingDbBranch": undefined,
        "workingDirectory": "/path/to/working/dir",
      }
    `);
  });

  it('parses android and ios platform inputs', () => {
    platformInput = 'android';
    expect(collectFingerprintActionInput().platform).toBe('android');

    platformInput = 'ios';
    expect(collectFingerprintActionInput().platform).toBe('ios');
  });

  it('rejects unsupported platform inputs', () => {
    platformInput = 'web';
    expect(() => collectFingerprintActionInput()).toThrow('Invalid platform input "web"');
  });
});

describe('rotating fingerprint DB cache lifecycle', () => {
  let createdFiles: string[];
  let cacheEntries: { key: string; bytes: Uint8Array }[];

  function makeTempFile(name: string): string {
    const filePath = path.join(
      os.tmpdir(),
      `fingerprint-cache-${Date.now()}-${Math.random().toString(36).slice(2)}-${name}`
    );
    createdFiles.push(filePath);
    return filePath;
  }

  beforeEach(() => {
    createdFiles = [];
    cacheEntries = [];
    actionState.clear();
    currentRunId = 1001;

    // Simulates an immutable cache backend (GitHub Actions / Blacksmith):
    // saving an existing key throws ReserveCacheError, and prefix restoreKeys return newest first.
    mock.module('@actions/cache', () => ({
      ReserveCacheError,
      isFeatureAvailable: () => true,
      saveCache: async (paths: string[], key: string) => {
        if (cacheEntries.some((entry) => entry.key === key)) {
          throw new ReserveCacheError(`Unable to reserve cache with key ${key}`);
        }
        cacheEntries.push({ key, bytes: await Bun.file(paths[0]).bytes() });
        return cacheEntries.length;
      },
      restoreCache: async (
        paths: string[],
        primaryKey: string,
        restoreKeys: string[] = [],
        options?: { lookupOnly?: boolean }
      ) => {
        const candidates = [primaryKey, ...restoreKeys];
        for (const candidate of candidates) {
          const exact = cacheEntries.find((e) => e.key === candidate);
          if (exact) {
            if (!options?.lookupOnly) {
              await Bun.write(paths[0], exact.bytes);
            }
            return exact.key;
          }
          for (let i = cacheEntries.length - 1; i >= 0; i--) {
            if (cacheEntries[i].key.startsWith(candidate)) {
              if (!options?.lookupOnly) {
                await Bun.write(paths[0], cacheEntries[i].bytes);
              }
              return cacheEntries[i].key;
            }
          }
        }
        return undefined;
      },
    }));
  });

  afterEach(async () => {
    for (const filePath of createdFiles) {
      const file = Bun.file(filePath);
      if (await file.exists()) {
        await file.delete();
      }
    }
  });

  it('persists and restores latest DB across runs without ReserveCacheError', async () => {
    const db1Path = makeTempFile('run1.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db-android', db1Path)).toBeNull();

    const db1 = new FingerprintDbManager(db1Path);
    await db1.initAsync();
    await db1.upsertFingerprintByGitCommitHashAsync('commit-a', {
      fingerprint: { sources: [], hash: 'hash-1' },
      platform: 'android',
    });
    const fp1 = await db1.getEntityFromGitCommitHashAsync('commit-a', 'android');
    await db1.getArtifactsManager().insertArtifactAsync({
      fingerprintId: fp1!.id,
      artifactId: 'art-1',
      artifactUrl: 'https://example.com/1',
      artifactDigest: 'sha256:1',
      workflowRunId: '1001',
      platform: 'android',
    });
    await db1.closeAsync();
    await saveDbToCacheAsync('fingerprint-db-android', db1Path);

    // Run 2 (PR with same hash) restores Run 1's DB and finds art-1.
    const db2Path = makeTempFile('run2.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db-android', db2Path)).toBe(db2Path);
    const db2 = new FingerprintDbManager(db2Path);
    await db2.initAsync();
    expect(
      (await db2.getEntityFromGitCommitHashAsync('commit-a', 'android'))?.fingerprintHash
    ).toBe('hash-1');
    expect((await db2.getLatestGitHubArtifactAsync('hash-1', 'android'))?.artifactId).toBe('art-1');
    await db2.closeAsync();

    // Run 3 (new main run with a new native hash) appends commit-b + art-2 and saves under a fresh key.
    currentRunId = 1002;
    const db3Path = makeTempFile('run3.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db-android', db3Path)).toBe(db3Path);
    const db3 = new FingerprintDbManager(db3Path);
    await db3.initAsync();
    await db3.upsertFingerprintByGitCommitHashAsync('commit-b', {
      fingerprint: { sources: [], hash: 'hash-2' },
      platform: 'android',
    });
    const fp2 = await db3.getEntityFromGitCommitHashAsync('commit-b', 'android');
    await db3.getArtifactsManager().insertArtifactAsync({
      fingerprintId: fp2!.id,
      artifactId: 'art-2',
      artifactUrl: 'https://example.com/2',
      artifactDigest: 'sha256:2',
      workflowRunId: '1002',
      platform: 'android',
    });
    await db3.closeAsync();
    await saveDbToCacheAsync('fingerprint-db-android', db3Path);

    // Run 4 restores Run 3's DB and resolves both previous and new hashes.
    const db4Path = makeTempFile('run4.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db-android', db4Path)).toBe(db4Path);
    const db4 = new FingerprintDbManager(db4Path);
    await db4.initAsync();
    expect((await db4.getLatestGitHubArtifactAsync('hash-1', 'android'))?.artifactId).toBe('art-1');
    expect((await db4.getLatestGitHubArtifactAsync('hash-2', 'android'))?.artifactId).toBe('art-2');
    await db4.closeAsync();
  });

  it('isolates default fingerprint-db prefix from platform-specific keys', async () => {
    const androidDb = makeTempFile('android.db');
    await Bun.write(androidDb, 'android-db-bytes');
    await saveDbToCacheAsync('fingerprint-db-android', androidDb);

    const defaultDb = makeTempFile('default.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db', defaultDb)).toBeNull();
  });

  it('ignores stale legacy unversioned cache keys', async () => {
    cacheEntries.push({ key: 'fingerprint-db', bytes: Buffer.from('stale-legacy-db') });
    const restoredPath = makeTempFile('legacy.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db', restoredPath)).toBeNull();
  });

  it('merges overlapping parallel jobs sharing the same cache key without losing rows', async () => {
    // Seed initial snapshot with commit-0.
    const seedPath = makeTempFile('seed.db');
    const seedDb = new FingerprintDbManager(seedPath);
    await seedDb.initAsync();
    await seedDb.upsertFingerprintByGitCommitHashAsync('commit-0', {
      fingerprint: { sources: [], hash: 'hash-0' },
      platform: undefined,
    });
    await seedDb.closeAsync();
    await saveDbToCacheAsync('fingerprint-db', seedPath);
    const seedKey = cacheEntries[cacheEntries.length - 1].key;

    // Both ios-build and android-build restore the same initial snapshot.
    const iosPath = makeTempFile('ios.db');
    const androidPath = makeTempFile('android.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db', iosPath)).toBe(iosPath);
    expect(await restoreDbFromCacheAsync('fingerprint-db', androidPath)).toBe(androidPath);

    // ios-build finishes first and saves its commit-1 ios row + artifact.
    currentRunId = 2001;
    const iosDb = new FingerprintDbManager(iosPath);
    await iosDb.initAsync();
    await iosDb.upsertFingerprintByGitCommitHashAsync('commit-1', {
      fingerprint: { sources: [], hash: 'hash-ios-1' },
      platform: 'ios',
    });
    const iosFp = await iosDb.getEntityFromGitCommitHashAsync('commit-1', 'ios');
    await iosDb.getArtifactsManager().insertArtifactAsync({
      fingerprintId: iosFp!.id,
      artifactId: 'art-ios-1',
      artifactUrl: 'https://example.com/ios-1',
      artifactDigest: 'sha256:ios-1',
      workflowRunId: '2001',
      platform: 'ios',
    });
    await iosDb.closeAsync();
    await saveDbToCacheAsync('fingerprint-db', iosPath, { initialRestoredKey: seedKey });

    // android-build finishes second from the older snapshot; save must merge ios-build's rows.
    currentRunId = 2002;
    const androidDb = new FingerprintDbManager(androidPath);
    await androidDb.initAsync();
    await androidDb.upsertFingerprintByGitCommitHashAsync('commit-1', {
      fingerprint: { sources: [], hash: 'hash-android-1' },
      platform: 'android',
    });
    const androidFp = await androidDb.getEntityFromGitCommitHashAsync('commit-1', 'android');
    await androidDb.getArtifactsManager().insertArtifactAsync({
      fingerprintId: androidFp!.id,
      artifactId: 'art-android-1',
      artifactUrl: 'https://example.com/android-1',
      artifactDigest: 'sha256:android-1',
      workflowRunId: '2002',
      platform: 'android',
    });
    await androidDb.closeAsync();
    await saveDbToCacheAsync('fingerprint-db', androidPath, { initialRestoredKey: seedKey });

    // Next run restores the merged snapshot and sees both platforms' rows and artifacts.
    const verifyPath = makeTempFile('verify.db');
    expect(await restoreDbFromCacheAsync('fingerprint-db', verifyPath)).toBe(verifyPath);
    const verifyDb = new FingerprintDbManager(verifyPath);
    await verifyDb.initAsync();
    expect(
      (await verifyDb.getEntityFromGitCommitHashAsync('commit-0', null))?.fingerprintHash
    ).toBe('hash-0');
    expect((await verifyDb.getLatestGitHubArtifactAsync('hash-ios-1', 'ios'))?.artifactId).toBe(
      'art-ios-1'
    );
    expect(
      (await verifyDb.getLatestGitHubArtifactAsync('hash-android-1', 'android'))?.artifactId
    ).toBe('art-android-1');
    await verifyDb.closeAsync();
  });

  it('retries merge when a concurrent job publishes a newer snapshot mid-merge', async () => {
    const db1Path = makeTempFile('mid-1.db');
    const db1 = new FingerprintDbManager(db1Path);
    await db1.initAsync();
    await db1.upsertFingerprintByGitCommitHashAsync('commit-1', {
      fingerprint: { sources: [], hash: 'hash-1' },
      platform: 'ios',
    });
    await db1.closeAsync();
    await saveDbToCacheAsync('fingerprint-db', db1Path);
    const key1 = cacheEntries[cacheEntries.length - 1].key;

    // Prepare a snapshot saved concurrently by a 3rd job (commit-2) mid-merge.
    const db2Path = makeTempFile('mid-2.db');
    await restoreDbFromCacheAsync('fingerprint-db', db2Path);
    const db2 = new FingerprintDbManager(db2Path);
    await db2.initAsync();
    await db2.upsertFingerprintByGitCommitHashAsync('commit-2', {
      fingerprint: { sources: [], hash: 'hash-2' },
      platform: 'ios',
    });
    await db2.closeAsync();
    const db2Bytes = await Bun.file(db2Path).bytes();

    // Job B starts from empty snapshot, adds commit-3 (android).
    const db3Path = makeTempFile('mid-3.db');
    const db3 = new FingerprintDbManager(db3Path);
    await db3.initAsync();
    await db3.upsertFingerprintByGitCommitHashAsync('commit-3', {
      fingerprint: { sources: [], hash: 'hash-3' },
      platform: 'android',
    });
    await db3.closeAsync();

    // Intercept restoreCache so that right after the first post-merge lookupOnly, a newer cache appears.
    let lookupCalls = 0;
    let injected = false;
    mock.module('@actions/cache', () => ({
      ReserveCacheError,
      isFeatureAvailable: () => true,
      saveCache: async (paths: string[], key: string) => {
        cacheEntries.push({ key, bytes: await Bun.file(paths[0]).bytes() });
        return cacheEntries.length;
      },
      restoreCache: async (
        paths: string[],
        primaryKey: string,
        restoreKeys: string[] = [],
        options?: { lookupOnly?: boolean }
      ) => {
        if (options?.lookupOnly) {
          lookupCalls++;
          if (lookupCalls === 2 && !injected) {
            injected = true;
            cacheEntries.push({
              key: 'fingerprint-db-run-9999-1-999999',
              bytes: db2Bytes,
            });
          }
        }
        const candidates = [primaryKey, ...restoreKeys];
        for (const candidate of candidates) {
          for (let i = cacheEntries.length - 1; i >= 0; i--) {
            if (cacheEntries[i].key.startsWith(candidate)) {
              if (!options?.lookupOnly) {
                await Bun.write(paths[0], cacheEntries[i].bytes);
              }
              return cacheEntries[i].key;
            }
          }
        }
        return undefined;
      },
    }));

    expect(key1).toBeTruthy();
    await saveDbToCacheAsync('fingerprint-db', db3Path, { initialRestoredKey: undefined });
    expect(injected).toBe(true);

    const verifyPath = makeTempFile('mid-verify.db');
    await restoreDbFromCacheAsync('fingerprint-db', verifyPath);
    const verifyDb = new FingerprintDbManager(verifyPath);
    await verifyDb.initAsync();
    expect(
      (await verifyDb.getEntityFromGitCommitHashAsync('commit-1', 'ios'))?.fingerprintHash
    ).toBe('hash-1');
    expect(
      (await verifyDb.getEntityFromGitCommitHashAsync('commit-2', 'ios'))?.fingerprintHash
    ).toBe('hash-2');
    expect(
      (await verifyDb.getEntityFromGitCommitHashAsync('commit-3', 'android'))?.fingerprintHash
    ).toBe('hash-3');
    await verifyDb.closeAsync();
  });

  it('formats unique rotating save keys', () => {
    expect(createDbCacheSaveKey('fingerprint-db-android', 123456)).toBe(
      'fingerprint-db-android-run-1001-1-123456'
    );
  });
});
