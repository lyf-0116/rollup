const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fssync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rollup } = require('../../dist/rollup');

async function createTemporaryDirectory(prefix) {
	return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('atomic output writes', () => {
	it('writes each output to a temporary file and renames it into place', async () => {
		const directory = await createTemporaryDirectory('rollup-atomic-write-');
		try {
			const inputFile = path.join(directory, 'input.js');
			await fs.writeFile(inputFile, 'export const answer = 42;\n');
			const targetFile = path.join(directory, 'out', 'bundle.js');
			const operations = [];
			const fileSystem = {
				...fs,
				writeFile: async (fileName, data, options) => {
					operations.push(['writeFile', fileName]);
					return fs.writeFile(fileName, data, options);
				},
				rename: async (source, destination) => {
					operations.push(['rename', source, destination]);
					return fs.rename(source, destination);
				}
			};

			const bundle = await rollup({ input: inputFile, fs: fileSystem });
			await bundle.write({ file: targetFile, format: 'es' });
			await bundle.close();

			const code = await fs.readFile(targetFile, 'utf8');
			assert.match(code, /answer = 42/);

			const writeOperation = operations.find(([operation]) => operation === 'writeFile');
			const renameOperation = operations.find(([operation]) => operation === 'rename');
			assert.ok(writeOperation, 'writeFile should be called');
			assert.match(
				writeOperation[1],
				/\.tmp-\d+-[a-z0-9]+$/,
				'data should be written to a unique temporary path'
			);
			assert.notEqual(writeOperation[1], targetFile);
			assert.ok(renameOperation, 'rename should be called');
			assert.equal(
				renameOperation[1],
				writeOperation[1],
				'rename source should be the temporary file'
			);
			assert.equal(
				renameOperation[2],
				targetFile,
				'the temporary file should be renamed to the final path'
			);

			const outputEntries = await fs.readdir(path.join(directory, 'out'));
			assert.deepEqual(outputEntries, ['bundle.js']);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it('removes the temporary file and does not create the final output when the rename fails', async () => {
		const directory = await createTemporaryDirectory('rollup-atomic-write-fail-');
		try {
			const inputFile = path.join(directory, 'input.js');
			await fs.writeFile(inputFile, 'export const answer = 42;\n');
			const targetFile = path.join(directory, 'out', 'bundle.js');
			const fileSystem = {
				...fs,
				rename: async () => {
					throw new Error('INJECTED_RENAME_FAILURE');
				}
			};

			const bundle = await rollup({ input: inputFile, fs: fileSystem });
			await assert.rejects(
				() => bundle.write({ file: targetFile, format: 'es' }),
				/INJECTED_RENAME_FAILURE/
			);
			await bundle.close().catch(() => {});

			assert.equal(fssync.existsSync(targetFile), false);
			const outputEntries = await fs.readdir(path.join(directory, 'out'));
			assert.deepEqual(
				outputEntries.filter(name => name.includes('.tmp-')),
				[]
			);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});
