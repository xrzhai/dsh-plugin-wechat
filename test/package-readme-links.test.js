import assert from 'node:assert/strict'
import { test } from 'node:test'
import { missingPackageReadmeLinks } from '../bin/lib/package-readme-links.mjs'

const readme = 'package/README.md'
const files = [readme, 'package/README.en.md', 'package/assets/file name.png', 'package/LICENSE']

test('accepts packed files, directories, fragments, and external links', () => {
  const markdown = [
    '[English](./README.en.md#intro)',
    '[license](LICENSE?view=1)',
    '[assets](assets/)',
    '![icon](<assets/file name.png> "Icon")',
    '![icon](assets/file%20name.png)',
    '[section](#install)',
    '[hosted docs](https://example.com/docs/missing.md)',
  ].join('\n')
  assert.deepEqual(missingPackageReadmeLinks(markdown, readme, files), [])
})

test('reports missing inline links once, ignoring Markdown examples in code', () => {
  const markdown = [
    '[security](docs/security.md#scope)',
    '[security](docs/security.md#scope)',
    '![image](missing.png)',
    '[escape](../LICENSE)',
    '`[example](inline-example.md)`',
    '~~~md',
    '[example](fenced-example.md)',
    '~~~',
  ].join('\n')
  assert.deepEqual(missingPackageReadmeLinks(markdown, readme, files), [
    'docs/security.md#scope',
    'missing.png',
    '../LICENSE',
  ])
})
