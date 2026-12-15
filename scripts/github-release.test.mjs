import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ensureGitHubRelease,
  extractReleaseIntegrity,
  formatReleaseNotes,
  latestDecision,
  readReleaseIntegrity,
  validateReleaseInput,
} from './github-release.mjs';

const REPOSITORY = 'hyeonse-swing/return-review-console';
const PACKAGE_NAME = '@ihyeon/return-review-console';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const TAG_OBJECT_SHA = 'c'.repeat(40);
const INTEGRITY = 'sha512-dGVzdGludGVncml0eWhhc2g==';

const validEnv = (overrides = {}) => ({
  RETURN_RELEASE_VERSION: '0.4.7',
  RETURN_RELEASE_PUBLISHED: 'true',
  GITHUB_SHA: SHA.toUpperCase(),
  GITHUB_REPOSITORY: REPOSITORY,
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/main',
  GH_TOKEN: 'ghs_example_token',
  ...overrides,
});

const validInput = (overrides = {}) => ({
  repository: REPOSITORY,
  version: '0.4.7',
  tag: 'v0.4.7',
  sha: SHA,
  ...overrides,
});

test('validateReleaseInput accepts canonical main push and rejects invalid context', () => {
  assert.deepEqual(validateReleaseInput(validEnv(), '0.4.7'), validInput());

  assert.throws(() => validateReleaseInput(validEnv({ RETURN_RELEASE_VERSION: '0.4.6' }), '0.4.7'), /matching package\.json/);
  assert.throws(() => validateReleaseInput(validEnv({ RETURN_RELEASE_VERSION: '0.4.7-rc.1' }), '0.4.7-rc.1'), /plain X\.Y\.Z/);
  assert.throws(() => validateReleaseInput(validEnv({ GITHUB_SHA: 'not-a-sha' }), '0.4.7'), /commit SHA/);
  assert.throws(() => validateReleaseInput(validEnv({ GITHUB_REPOSITORY: 'other/repo' }), '0.4.7'), /push to main/);
  assert.throws(() => validateReleaseInput(validEnv({ GITHUB_EVENT_NAME: 'pull_request' }), '0.4.7'), /push to main/);
  assert.throws(() => validateReleaseInput(validEnv({ GITHUB_REF: 'refs/heads/feat' }), '0.4.7'), /push to main/);
  assert.throws(() => validateReleaseInput(validEnv({ RETURN_RELEASE_PUBLISHED: 'false' }), '0.4.7'), /publish this version/);
  assert.throws(() => validateReleaseInput(validEnv({ GH_TOKEN: '' }), '0.4.7'), /GH_TOKEN/);
});

test('latestDecision compares stable versions and preserves newer or non-stable latest tags', () => {
  assert.deepEqual(latestDecision('0.4.7', null), { latest: true, reason: 'no existing latest release' });
  assert.deepEqual(latestDecision('0.4.7', 'v0.4.6'), { latest: true, reason: 'newer than the current latest release' });
  assert.deepEqual(latestDecision('0.10.0', 'v0.9.9'), { latest: true, reason: 'newer than the current latest release' });
  assert.deepEqual(latestDecision('0.4.6', 'v0.4.6'), { latest: false, reason: 'current latest release is the same or newer' });
  assert.deepEqual(latestDecision('0.4.5', 'v0.4.6'), { latest: false, reason: 'current latest release is the same or newer' });
  assert.deepEqual(latestDecision('0.4.7', 'v0.5.0-rc.1'), { latest: false, reason: 'existing latest tag is not a stable vX.Y.Z' });
});

test('extractReleaseIntegrity and readReleaseIntegrity validate npm metadata', async () => {
  const registry = {
    name: PACKAGE_NAME,
    versions: {
      '0.4.7': {
        name: PACKAGE_NAME,
        version: '0.4.7',
        dist: { integrity: INTEGRITY },
      },
    },
  };

  assert.equal(extractReleaseIntegrity(registry, '0.4.7'), INTEGRITY);
  assert.equal(await readReleaseIntegrity('0.4.7', async () => ({ ok: true, json: async () => registry })), INTEGRITY);

  assert.throws(() => extractReleaseIntegrity({}, '0.4.7'), /invalid package metadata/);
  assert.throws(() => extractReleaseIntegrity({ name: PACKAGE_NAME, versions: {} }, '0.4.7'), /does not contain/);
  assert.throws(() => extractReleaseIntegrity({
    name: PACKAGE_NAME,
    versions: { '0.4.7': { name: PACKAGE_NAME, version: '0.4.7', dist: { integrity: 'sha256-abc=' } } },
  }, '0.4.7'), /sha512 integrity/);
  await assert.rejects(readReleaseIntegrity('0.4.7', async () => ({ ok: false, status: 503 })), /HTTP 503/);
});

test('formatReleaseNotes includes npm URL, web demo link, and SHA-512 integrity', () => {
  const notes = formatReleaseNotes({ version: '0.4.7', integrity: INTEGRITY });
  assert.match(notes, /https:\/\/www\.npmjs\.com\/package\/@ihyeon\/return-review-console\/v\/0\.4\.7/);
  assert.match(notes, /https:\/\/return-desk\.hyeonse\.dev/);
  assert.match(notes, new RegExp(INTEGRITY.replace(/[+/=]/g, '\\$&')));
  assert.throws(() => formatReleaseNotes({ version: '0.4.7', integrity: 'sha256-bad' }), /sha512/);
});

test('ensureGitHubRelease creates tag and non-draft release with npm metadata when absent', async () => {
  const calls = [];
  let tagCreated = false;
  const run = args => {
    calls.push(args);
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      if (!tagCreated) return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
      return {
        status: 0,
        stdout: JSON.stringify({ ref: 'refs/tags/v0.4.7', object: { type: 'commit', sha: SHA } }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases?per_page=100`) {
      return { status: 0, stdout: '[]', stderr: '' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/latest`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'POST' && args[3] === `repos/${REPOSITORY}/git/refs`) {
      tagCreated = true;
      return { status: 0, stdout: '{}', stderr: '' };
    }
    if (args[0] === 'release' && args[1] === 'create') {
      return { status: 0, stdout: `https://github.com/${REPOSITORY}/releases/tag/v0.4.7\n`, stderr: '' };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };

  const result = await ensureGitHubRelease(validInput(), {
    run,
    readIntegrity: async version => {
      assert.equal(version, '0.4.7');
      return INTEGRITY;
    },
  });

  assert.deepEqual(result, {
    status: 'created',
    tag: 'v0.4.7',
    latest: true,
    reason: 'no existing latest release',
    integrity: INTEGRITY,
    url: `https://github.com/${REPOSITORY}/releases/tag/v0.4.7`,
  });

  const createCall = calls.find(args => args[0] === 'release' && args[1] === 'create');
  assert.ok(createCall);
  assert.ok(!createCall.includes('--draft'));
  assert.ok(!createCall.includes('--prerelease'));
  assert.ok(createCall.includes('--verify-tag'));
  assert.ok(createCall.includes('--generate-notes'));
  assert.ok(createCall.includes('--latest=true'));
  assert.equal(createCall[createCall.indexOf('--target') + 1], SHA);
  const notes = createCall[createCall.indexOf('--notes') + 1];
  assert.match(notes, /https:\/\/www\.npmjs\.com\/package\/@ihyeon\/return-review-console\/v\/0\.4\.7/);
  assert.match(notes, /https:\/\/return-desk\.hyeonse\.dev/);
  assert.match(notes, new RegExp(INTEGRITY.replace(/[+/=]/g, '\\$&')));
});

test('ensureGitHubRelease skips cleanly when non-draft release matches annotated tag commit', async () => {
  let integrityCalled = false;
  const run = args => {
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({ ref: 'refs/tags/v0.4.7', object: { type: 'tag', sha: TAG_OBJECT_SHA } }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/tags/${TAG_OBJECT_SHA}`) {
      return {
        status: 0,
        stdout: JSON.stringify({ object: { type: 'commit', sha: SHA } }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({
          tag_name: 'v0.4.7',
          draft: false,
          prerelease: false,
          target_commitish: SHA,
          html_url: `https://github.com/${REPOSITORY}/releases/tag/v0.4.7`,
        }),
        stderr: '',
      };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };

  const result = await ensureGitHubRelease(validInput(), {
    run,
    readIntegrity: async () => {
      integrityCalled = true;
      return INTEGRITY;
    },
  });

  assert.equal(integrityCalled, false);
  assert.deepEqual(result, {
    status: 'existing',
    tag: 'v0.4.7',
    latest: null,
    url: `https://github.com/${REPOSITORY}/releases/tag/v0.4.7`,
  });
});

test('ensureGitHubRelease reuses existing matching tag and marks older release latest=false', async () => {
  const calls = [];
  const run = args => {
    calls.push(args);
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({ ref: 'refs/tags/v0.4.7', object: { type: 'commit', sha: SHA } }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases?per_page=100`) {
      return { status: 0, stdout: JSON.stringify([{ tag_name: 'v0.5.0', draft: false }]), stderr: '' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/latest`) {
      return { status: 0, stdout: JSON.stringify({ tag_name: 'v0.5.0' }), stderr: '' };
    }
    if (args[0] === 'release' && args[1] === 'create') {
      return { status: 0, stdout: `https://github.com/${REPOSITORY}/releases/tag/v0.4.7\n`, stderr: '' };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };

  const result = await ensureGitHubRelease(validInput(), {
    run,
    readIntegrity: async () => INTEGRITY,
  });

  assert.equal(result.status, 'created');
  assert.equal(result.latest, false);
  assert.equal(calls.some(args => args[2] === 'POST'), false);
  const createCall = calls.find(args => args[0] === 'release' && args[1] === 'create');
  assert.ok(createCall.includes('--latest=false'));
});

test('ensureGitHubRelease fails clearly on draft release discovered via list endpoint', async () => {
  const run = args => {
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases?per_page=100`) {
      return {
        status: 0,
        stdout: JSON.stringify([{ tag_name: 'v0.4.7', draft: true, prerelease: false, target_commitish: SHA }]),
        stderr: '',
      };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };

  await assert.rejects(
    ensureGitHubRelease(validInput(), { run, readIntegrity: async () => INTEGRITY }),
    /draft GitHub release/,
  );
});

test('ensureGitHubRelease fails clearly on wrong tag target, wrong target_commitish, or prerelease', async () => {
  const wrongTagRun = args => {
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({ ref: 'refs/tags/v0.4.7', object: { type: 'commit', sha: OTHER_SHA } }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases?per_page=100`) {
      return { status: 0, stdout: '[]', stderr: '' };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };
  await assert.rejects(
    ensureGitHubRelease(validInput(), { run: wrongTagRun, readIntegrity: async () => INTEGRITY }),
    /different commit/,
  );

  const wrongTargetCommitishRun = args => {
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({ ref: 'refs/tags/v0.4.7', object: { type: 'commit', sha: SHA } }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({ tag_name: 'v0.4.7', draft: false, prerelease: false, target_commitish: OTHER_SHA }),
        stderr: '',
      };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };
  await assert.rejects(
    ensureGitHubRelease(validInput(), { run: wrongTargetCommitishRun, readIntegrity: async () => INTEGRITY }),
    /does not match this stable commit/,
  );

  const prereleaseRun = args => {
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({ ref: 'refs/tags/v0.4.7', object: { type: 'commit', sha: SHA } }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return {
        status: 0,
        stdout: JSON.stringify({ tag_name: 'v0.4.7', draft: false, prerelease: true, target_commitish: SHA }),
        stderr: '',
      };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };
  await assert.rejects(
    ensureGitHubRelease(validInput(), { run: prereleaseRun, readIntegrity: async () => INTEGRITY }),
    /does not match this stable commit/,
  );
});

test('ensureGitHubRelease fails before creating a tag if npm integrity lookup fails', async () => {
  const calls = [];
  const run = args => {
    calls.push(args);
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/git/ref/tags/v0.4.7`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases/tags/v0.4.7`) {
      return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
    }
    if (args[0] === 'api' && args[2] === 'GET' && args[3] === `repos/${REPOSITORY}/releases?per_page=100`) {
      return { status: 0, stdout: '[]', stderr: '' };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  };

  await assert.rejects(
    ensureGitHubRelease(validInput(), {
      run,
      readIntegrity: async () => {
        throw new Error('npm registry unavailable');
      },
    }),
    /npm registry unavailable/,
  );
  assert.equal(calls.some(args => args[2] === 'POST'), false);
});

test('callGh redacts GH_TOKEN from error messages', async () => {
  const previousToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'secret_token_value';
  try {
    const run = () => ({ status: 1, stdout: '', stderr: 'auth failed for secret_token_value' });
    await assert.rejects(
      ensureGitHubRelease(validInput(), { run, readIntegrity: async () => INTEGRITY }),
      error => {
        assert.match(error.message, /\[redacted\]/);
        assert.ok(!error.message.includes('secret_token_value'));
        return true;
      },
    );
  } finally {
    if (previousToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previousToken;
  }
});
