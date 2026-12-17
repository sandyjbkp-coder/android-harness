import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeZipName,
  shouldExcludeFromProjectZip,
} from './projectZipService';

test('sanitizeZipName normalizes filenames safely and defaults to mahesh', () => {
  assert.equal(sanitizeZipName(), 'mahesh');
  assert.equal(sanitizeZipName(''), 'mahesh');
  assert.equal(sanitizeZipName('mahesh.zip'), 'mahesh');
  assert.equal(sanitizeZipName('Mahesh Project!!'), 'Mahesh-Project');
  assert.equal(sanitizeZipName('../../etc/passwd'), 'etc-passwd');
});

test('shouldExcludeFromProjectZip excludes build, git, secrets, and archives while keeping source files', () => {
  assert.equal(shouldExcludeFromProjectZip('node_modules/react/index.js'), true);
  assert.equal(shouldExcludeFromProjectZip('.git/HEAD'), true);
  assert.equal(shouldExcludeFromProjectZip('dist/index.html'), true);
  assert.equal(shouldExcludeFromProjectZip('.playwright-cli/shot.png'), true);
  assert.equal(shouldExcludeFromProjectZip('.aistudio/artifacts/out.txt'), true);
  assert.equal(shouldExcludeFromProjectZip('.env'), true);
  assert.equal(shouldExcludeFromProjectZip('.env.local'), true);
  assert.equal(shouldExcludeFromProjectZip('.env.production'), true);
  assert.equal(shouldExcludeFromProjectZip('mahesh.zip'), true);

  assert.equal(shouldExcludeFromProjectZip('.env.example'), false);
  assert.equal(shouldExcludeFromProjectZip('package.json'), false);
  assert.equal(shouldExcludeFromProjectZip('server.ts'), false);
  assert.equal(shouldExcludeFromProjectZip('src/App.tsx'), false);
  assert.equal(shouldExcludeFromProjectZip('.github/workflows/build.yml'), false);
});
