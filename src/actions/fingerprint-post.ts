import { info } from '@actions/core';
import assert from 'node:assert';

import { executeAction } from '../actions';
import { collectFingerprintActionInput, saveDbToCacheAsync } from '../fingerprint';
import { getRepoDefaultBranch, isPushBranchContext } from '../github';
import { installSQLiteAsync } from '../sqlite';
import { retryAsync } from '../utils';

executeAction(runAction);

export async function runAction(input = collectFingerprintActionInput()) {
  const targetBranch = input.savingDbBranch ?? getRepoDefaultBranch();
  assert(targetBranch);
  if (!isPushBranchContext(targetBranch)) {
    return;
  }
  info(`Saving fingerprint database to ${targetBranch} branch.`);
  await installSQLiteAsync(input.packager);

  await retryAsync(
    () => saveDbToCacheAsync(input.fingerprintDbCacheKey, input.fingerprintDbCachePath),
    3
  );
}
