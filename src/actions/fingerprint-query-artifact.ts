import { getInput, info, setOutput } from '@actions/core';

import { executeAction } from '../actions';
import { createFingerprintDbManagerAsync, loadFingerprintStateAsync } from '../fingerprint';

executeAction(runAction);

async function runAction() {
  const fingerprintStateFile = getInput('fingerprint-state-file', { required: true });
  const platform = getInput('platform', { required: true });
  const packager = getInput('packager');
  const fingerprintDbCacheKey = getInput('fingerprint-db-cache-key');
  const fingerprintDbCachePath = getInput('fingerprint-db-cache-path');

  const { currentFingerprint, diff } = await loadFingerprintStateAsync(fingerprintStateFile);
  const dbManager = await createFingerprintDbManagerAsync(
    packager,
    fingerprintDbCacheKey,
    fingerprintDbCachePath
  );
  try {
    const githubArtifact = await dbManager.getLatestGitHubArtifactAsync(
      currentFingerprint.hash,
      platform
    );
    info(
      `Querying artifact - platform[${platform}] hash[${currentFingerprint.hash}] isEmptyDiff[${diff.length === 0}] githubArtifact[${githubArtifact?.artifactUrl ?? ''}]`
    );

    if (githubArtifact) {
      setOutput('artifact-id', githubArtifact.artifactId);
      setOutput('artifact-url', githubArtifact.artifactUrl);
      setOutput('run-id', githubArtifact.workflowRunId);
    } else {
      setOutput('artifact-id', '');
      setOutput('artifact-url', '');
      setOutput('run-id', '');
    }
  } finally {
    await dbManager.closeAsync();
  }
}
