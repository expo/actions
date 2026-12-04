import { getInput } from '@actions/core';
import * as github from '@actions/github';
import { type Fingerprint as FingerprintType } from '@expo/fingerprint';
import assert from 'node:assert';

import { executeAction } from '../actions';
import {
  FingerprintDbManager,
  createFingerprintDbManagerAsync,
  loadFingerprintStateAsync,
} from '../fingerprint';

executeAction(runAction);

async function runAction() {
  const fingerprintStateFile = getInput('fingerprint-state-file', { required: true });
  const platform = getInput('platform', { required: true });
  const artifactId = getInput('artifact-id', { required: true });
  const artifactUrl = getInput('artifact-url', { required: true });
  const artifactDigest = getInput('artifact-digest', { required: true });
  const packager = getInput('packager');
  const fingerprintDbCacheKey = getInput('fingerprint-db-cache-key');
  const fingerprintDbCachePath = getInput('fingerprint-db-cache-path');
  const deleteArtifactId = getInput('delete-artifact-id') || undefined;

  const {
    currentFingerprint,
    currentGitCommitHash,
    platform: fingerprintPlatform,
  } = await loadFingerprintStateAsync(fingerprintStateFile);

  const dbManager = await createFingerprintDbManagerAsync(
    packager,
    fingerprintDbCacheKey,
    fingerprintDbCachePath
  );

  try {
    await updateFingerprintDbAsync({
      dbManager,
      fingerprintDbCacheKey,
      gitCommitHash: currentGitCommitHash,
      fingerprint: currentFingerprint,
      fingerprintPlatform,
      deleteArtifactId,
      githubArtifact: {
        artifactId,
        artifactUrl,
        artifactDigest,
        workflowRunId: String(github.context.runId),
        platform,
      },
    });
  } finally {
    await dbManager.closeAsync();
  }
}

async function updateFingerprintDbAsync(params: {
  dbManager: FingerprintDbManager;
  fingerprintDbCacheKey: string;
  gitCommitHash: string;
  fingerprint: FingerprintType;
  fingerprintPlatform?: string;
  deleteArtifactId?: string;
  githubArtifact: {
    artifactId: string;
    artifactUrl: string;
    artifactDigest: string;
    workflowRunId: string;
    platform: string;
  };
}) {
  await params.dbManager.upsertFingerprintByGitCommitHashAsync(params.gitCommitHash, {
    fingerprint: params.fingerprint,
    platform: params.fingerprintPlatform,
  });
  const fingerprintEntity = await params.dbManager.getEntityFromGitCommitHashAsync(
    params.gitCommitHash,
    params.fingerprintPlatform ?? null
  );
  assert(fingerprintEntity, 'Fingerprint entity should exist after upsert');

  const artifactsManager = params.dbManager.getArtifactsManager();
  if (params.deleteArtifactId) {
    await artifactsManager.deleteArtifactByArtifactIdAsync(params.deleteArtifactId);
  }
  await artifactsManager.insertArtifactAsync({
    fingerprintId: fingerprintEntity.id,
    artifactId: params.githubArtifact.artifactId,
    artifactUrl: params.githubArtifact.artifactUrl,
    artifactDigest: params.githubArtifact.artifactDigest,
    workflowRunId: params.githubArtifact.workflowRunId,
    platform: params.githubArtifact.platform,
  });
}
