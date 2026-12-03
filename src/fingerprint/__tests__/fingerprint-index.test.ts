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
      restoreCache: async (paths: string[], primaryKey: string, restoreKeys: string[] = []) => {
        const candidates = [primaryKey, ...restoreKeys];
        for (const candidate of candidates) {
          const exact = cacheEntries.find((e) => e.key === candidate);
          if (exact) {
            await Bun.write(paths[0], exact.bytes);
            return exact.key;
          }
          for (let i = cacheEntries.length - 1; i >= 0; i--) {
            if (cacheEntries[i].key.startsWith(candidate)) {
              await Bun.write(paths[0], cacheEntries[i].bytes);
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

  it('formats unique rotating save keys', () => {
    expect(createDbCacheSaveKey('fingerprint-db-android', 123456)).toBe(
      'fingerprint-db-android-run-1001-1-123456'
    );
  });
});
