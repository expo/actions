import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { fs, vol } from 'memfs';
import nodeFs from 'node:fs';
import nodeFsPromises from 'node:fs/promises';
import path from 'node:path';

import { determineSourceAppPathAsync, pathExistsAsync } from '../repackUtils';

const realFs = { ...nodeFs, promises: { ...nodeFsPromises } };
const realFsPromises = { ...nodeFsPromises };

beforeAll(() => {
  mock.module('node:fs', () => ({ default: fs }));
  mock.module('node:fs/promises', () => ({ default: fs.promises }));
  mock.module('glob', () => ({
    glob: async (pattern: string, options: { cwd: string; absolute: boolean }) => {
      const result = await vol.promises.glob(pattern, { cwd: options.cwd });
      if (options.absolute) {
        return result.map((file) => path.join(options.cwd, file));
      }
      return result;
    },
  }));
});

afterAll(() => {
  mock.module('node:fs', () => ({ default: realFs }));
  mock.module('node:fs/promises', () => ({ default: realFsPromises }));
});

describe('determineSourceAppPathAsync', () => {
  const tempDir = '/tmp/test';

  beforeEach(() => {
    vol.reset();
    vol.mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    vol.reset();
  });

  it('should return the absolute path when given a file path', async () => {
    const apkPath = path.join(tempDir, 'app.apk');
    await fs.promises.writeFile(apkPath, '');

    const result = await determineSourceAppPathAsync(apkPath);
    expect(result).toBe(apkPath);
  });

  it('should rename to .app when given directory is an iOS app directory', async () => {
    vol.fromJSON({
      [`${tempDir}/Info.plist`]: '',
      [`${tempDir}/Frameworks/hermesvm.framework/hermesvm`]: '',
      [`${tempDir}/Frameworks/hermesvm.framework/Info.plist`]: '',
    });
    const expectedPath = '/tmp/test.app';
    const result = await determineSourceAppPathAsync(tempDir);
    expect(result).toBe(expectedPath);
    expect(fs.existsSync(expectedPath)).toBe(true);
    expect(fs.existsSync(path.join(expectedPath, 'Info.plist'))).toBe(true);
  });

  it('should find apk file in directory', async () => {
    const apkPath = path.join(tempDir, 'app.apk');
    await fs.promises.writeFile(apkPath, '');

    const result = await determineSourceAppPathAsync(tempDir);
    expect(result).toBe(apkPath);
  });

  it('should find aab file in directory', async () => {
    const aabPath = path.join(tempDir, 'app.aab');
    await fs.promises.writeFile(aabPath, '');

    const result = await determineSourceAppPathAsync(tempDir);
    expect(result).toBe(aabPath);
  });

  it('should find ipa file in directory', async () => {
    const ipaPath = path.join(tempDir, 'app.ipa');
    await fs.promises.writeFile(ipaPath, '');

    const result = await determineSourceAppPathAsync(tempDir);
    expect(result).toBe(ipaPath);
  });

  it('should throw error when source app file does not exist', async () => {
    const nonExistentPath = path.join(tempDir, 'nonexistent.apk');

    await expect(determineSourceAppPathAsync(nonExistentPath)).rejects.toThrow(
      `The source app file does not exist: ${nonExistentPath}`
    );
  });

  it('should throw error when no app files found in directory', async () => {
    await expect(determineSourceAppPathAsync(tempDir)).rejects.toThrow(
      `No app files found in the directory: ${tempDir}`
    );
  });

  it('should throw error when multiple app files found in directory', async () => {
    await fs.promises.writeFile(path.join(tempDir, 'app1.apk'), '');
    await fs.promises.writeFile(path.join(tempDir, 'app2.apk'), '');

    await expect(determineSourceAppPathAsync(tempDir)).rejects.toThrow(
      `Multiple app files found in the directory: ${tempDir}`
    );
  });

  it('should ignore non-app files in directory', async () => {
    const apkPath = path.join(tempDir, 'app.apk');
    await fs.promises.writeFile(apkPath, '');
    await fs.promises.writeFile(path.join(tempDir, 'README.md'), '');
    await fs.promises.writeFile(path.join(tempDir, 'config.json'), '');

    const result = await determineSourceAppPathAsync(tempDir);
    expect(result).toBe(apkPath);
  });
});

describe(pathExistsAsync, () => {
  afterEach(() => {
    vol.reset();
  });

  it('should return false when nothing exists', async () => {
    expect(await pathExistsAsync('/app')).toBe(false);
    expect(await pathExistsAsync('/app/Info.plist')).toBe(false);
  });

  it('should return true when dir exists', async () => {
    vol.mkdirSync('/app', { recursive: true });
    expect(await pathExistsAsync('/app')).toBe(true);
  });

  it('should return true when file exists', async () => {
    vol.fromJSON({
      '/app/Info.plist': '',
    });
    expect(await pathExistsAsync('/app/Info.plist')).toBe(true);
  });
});
