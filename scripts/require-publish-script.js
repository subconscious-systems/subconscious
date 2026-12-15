#!/usr/bin/env node

if (process.env.SUBCONSCIOUS_RELEASE_AUTOMATION !== '1') {
  console.error(
    'Direct npm publishing is disabled. subconscious-cli is published by the npm-publish workflow when the release automation tags a release merged to main.',
  );
  process.exit(1);
}
