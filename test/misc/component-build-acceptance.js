const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fssync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { rollup } = require('../../dist/rollup');

const repositoryRoot = path.resolve(__dirname, '../..');
const cliEntry = path.join(repositoryRoot, 'dist', 'bin', 'rollup');
const cacheMagic = 'component-library-cache-v1';
const fullBuildTimeLimitMs = 40_000;
const hardBuildTimeLimitMs = 55_000;
const sizeTargetRatio = 1.1;
const sizeHardRatio = 1.3;

let cacheWriteSequence = 0;

function checksum(payload) {
	return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

// Reference persistent cache used by the component-library build orchestrator.
// Cache files are committed atomically (temporary file + rename) and validated
// with a checksum plus a build signature before any payload is reused.
class AtomicBuildCache {
	constructor(cacheDirectory, configKey) {
		this.cacheFile = path.join(cacheDirectory, `cache-${configKey}.json`);
		this.corruptReads = 0;
		this.saves = 0;
		this.lastLoadOutcome = 'missing';
	}

	async readValidEnvelope() {
		let raw;
		try {
			raw = await fs.readFile(this.cacheFile, 'utf8');
		} catch {
			this.lastLoadOutcome = 'missing';
			return null;
		}
		let envelope;
		try {
			envelope = JSON.parse(raw);
		} catch {
			this.corruptReads += 1;
			this.lastLoadOutcome = 'corrupt-json';
			return null;
		}
		if (
			!envelope ||
			envelope.magic !== cacheMagic ||
			typeof envelope.checksum !== 'string' ||
			envelope.payload == null
		) {
			this.corruptReads += 1;
			this.lastLoadOutcome = 'corrupt-shape';
			return null;
		}
		if (checksum(envelope.payload) !== envelope.checksum) {
			this.corruptReads += 1;
			this.lastLoadOutcome = 'corrupt-checksum';
			return null;
		}
		this.lastLoadOutcome = 'valid';
		return envelope.payload;
	}

	async loadForSignature(signature) {
		const payload = await this.readValidEnvelope();
		if (!payload) return null;
		if (payload.signature !== signature) {
			this.lastLoadOutcome = 'stale-signature';
			return null;
		}
		return payload;
	}

	async save(payload) {
		const envelope = { magic: cacheMagic, version: 1, payload, checksum: checksum(payload) };
		const temporaryFile = `${this.cacheFile}.tmp-${process.pid}-${cacheWriteSequence++}-${Math.random()
			.toString(36)
			.slice(2, 10)}`;
		await fs.writeFile(temporaryFile, JSON.stringify(envelope));
		await fs.rename(temporaryFile, this.cacheFile);
		this.saves += 1;
	}

	async writeRaw(contents) {
		await fs.writeFile(this.cacheFile, contents);
	}
}

function utilityVariant(environment, helperCount) {
	const tag = environment === 'node' ? 'NODE' : 'BROWSER';
	const lines = [
		`export const ENV_TAG = '${environment}-v1';`,
		`export const UTILS_VARIANT_TOKEN = 'UTILS_VARIANT_${tag}';`
	];
	for (let index = 0; index < helperCount; index += 1) {
		lines.push(
			`export function helper_${index}(value) {`,
			`  const marker = 'HELPER_${index}_${tag}';`,
			`  return (typeof value === 'number' ? value + ${index} : String(value).length) + marker.length;`,
			'}'
		);
	}
	lines.push(
		'export function formatAmount(amount) {',
		`  const token = 'FORMAT_AMOUNT_CANONICAL_${tag}';`,
		'  return token + ":" + Math.round(amount * 100);',
		'}',
		'export function deepMerge(target, source) {',
		`  const token = 'DEEP_MERGE_CANONICAL_${tag}';`,
		'  const result = { ...target };',
		'  for (const key of Object.keys(source || {})) {',
		"    result[key] = source[key] && typeof source[key] === 'object' ? deepMerge(result[key] || {}, source[key]) : source[key];",
		'  }',
		'  result.__mergeToken = token;',
		'  return result;',
		'}'
	);
	return `${lines.join('\n')}\n`;
}

async function writeComponentLibrary(root, { componentCount = 8, helperCount = 12 } = {}) {
	await fs.mkdir(path.join(root, 'src', 'utils'), { recursive: true });
	await fs.mkdir(path.join(root, 'src', 'widgets'), { recursive: true });
	await fs.mkdir(path.join(root, 'src', 'features'), { recursive: true });
	await fs.mkdir(path.join(root, 'src', 'components'), { recursive: true });
	await fs.writeFile(
		path.join(root, 'package.json'),
		JSON.stringify({ name: 'component-library-acceptance', version: '1.0.0', private: true })
	);
	await fs.writeFile(
		path.join(root, 'src', 'utils', 'utils.node.js'),
		utilityVariant('node', helperCount)
	);
	await fs.writeFile(
		path.join(root, 'src', 'utils', 'utils.browser.js'),
		utilityVariant('browser', helperCount)
	);
	await fs.writeFile(
		path.join(root, 'src', 'widgets', 'SharedWidget.js'),
		[
			"export const WIDGET_TOKEN = 'SHARED_WIDGET_CANONICAL';",
			'export function SharedWidget(label) {',
			'  return { token: WIDGET_TOKEN, label, render() { return `<widget>${label}</widget>`; } };',
			'}',
			''
		].join('\n')
	);
	await fs.writeFile(
		path.join(root, 'src', 'features', 'LazyPanel.js'),
		[
			"import { SharedWidget, WIDGET_TOKEN } from '../widgets/SharedWidget.js';",
			'export default function LazyPanel(title) {',
			'  const widget = SharedWidget(title);',
			'  return { panel: true, token: WIDGET_TOKEN, html: widget.render() };',
			'}',
			''
		].join('\n')
	);

	const input = { index: path.join(root, 'src', 'index.js') };
	const indexLines = [
		"import { ENV_TAG, formatAmount, deepMerge } from '@clib/utils';",
		"import { SharedWidget, WIDGET_TOKEN } from './widgets/SharedWidget.js';",
		'',
		"export const LIBRARY_TOKEN = 'COMPONENT_LIB_ENTRY';",
		'export function createLibrary(amount) {',
		"  return { env: ENV_TAG, widgetToken: WIDGET_TOKEN, amountText: formatAmount(amount), merged: deepMerge({ a: 1 }, { b: { c: 2 } }), widget: SharedWidget('library') };",
		'}',
		'export function loadLazyPanel() { return import("./features/LazyPanel.js"); }',
		''
	];
	for (let index = 0; index < componentCount; index += 1) {
		const componentName = `Component_${String(index).padStart(2, '0')}`;
		const componentFile = path.join(root, 'src', 'components', `${componentName}.js`);
		const helperName = `helper_${index % helperCount}`;
		await fs.writeFile(
			componentFile,
			[
				`import { formatAmount, ${helperName} } from '@clib/utils';`,
				"import { SharedWidget } from '../widgets/SharedWidget.js';",
				`export function ${componentName}(props) {`,
				`  return { name: '${componentName}', amount: formatAmount(props.amount ?? 0), helperValue: ${helperName}(props.seed ?? 1), widget: SharedWidget('${componentName}') };`,
				'}',
				''
			].join('\n')
		);
		indexLines.push(`export { ${componentName} } from './components/${componentName}.js';`);
		input[`component-${String(index).padStart(2, '0')}`] = componentFile;
	}
	await fs.writeFile(path.join(root, 'src', 'index.js'), indexLines.join('\n'));
	return input;
}

function environmentResolver(root, environment) {
	return {
		name: 'component-library-environment-resolver',
		resolveId(source) {
			if (source === '@clib/utils') {
				return path.join(
					root,
					'src',
					'utils',
					environment === 'node' ? 'utils.node.js' : 'utils.browser.js'
				);
			}
			return null;
		}
	};
}

async function collectFiles(directory) {
	const files = [];
	let entries;
	try {
		entries = await fs.readdir(directory, { withFileTypes: true });
	} catch {
		return files;
	}
	for (const entry of entries) {
		const fullPath = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await collectFiles(fullPath)));
		} else {
			files.push(fullPath);
		}
	}
	return files;
}

async function countToken(directory, token) {
	const files = await collectFiles(directory);
	let count = 0;
	const hits = [];
	for (const file of files) {
		if (!/\.(mjs|cjs|js)$/.test(file)) continue;
		const code = await fs.readFile(file, 'utf8');
		const occurrences = code.split(token).length - 1;
		if (occurrences > 0) {
			count += occurrences;
			hits.push(`${path.relative(directory, file)}:${occurrences}`);
		}
	}
	return { count, hits };
}

async function directorySize(directory) {
	const files = await collectFiles(directory);
	let total = 0;
	for (const file of files) {
		total += (await fs.stat(file)).size;
	}
	return total;
}

async function sourceSignature(root) {
	const files = (await collectFiles(path.join(root, 'src'))).sort();
	const hash = crypto.createHash('sha256');
	for (const file of files) {
		hash.update(path.relative(root, file));
		hash.update(await fs.readFile(file));
	}
	return hash.digest('hex');
}

async function buildEnvironment(root, environment, input, { failFormat } = {}) {
	const plugins = [environmentResolver(root, environment)];
	if (failFormat) {
		plugins.push({
			name: 'injected-hook-failure',
			renderChunk(_code, chunk, outputOptions) {
				if (outputOptions.format === failFormat && chunk.isEntry) {
					throw new Error(`INJECTED_HOOK_FAILURE_${failFormat}`);
				}
			}
		});
	}

	const environmentDirectory = path.join(root, 'output', environment);
	const esOptions = {
		format: 'es',
		dir: path.join(environmentDirectory, 'es'),
		entryFileNames: '[name].mjs',
		chunkFileNames: 'chunks/[name]-[hash].mjs'
	};
	const cjsOptions = {
		format: 'cjs',
		dir: path.join(environmentDirectory, 'cjs'),
		entryFileNames: '[name].cjs',
		chunkFileNames: 'chunks/[name]-[hash].cjs'
	};

	const bundle = await rollup({ input, plugins });
	let esOutput;
	let cjsOutput;
	try {
		esOutput = (await bundle.write(esOptions)).output;
		cjsOutput = (await bundle.write(cjsOptions)).output;
	} finally {
		await bundle.close().catch(() => {});
	}

	// UMD is a single-file format and forbids multiple inputs together with
	// inlineDynamicImports, so its single-entry graph is built separately while
	// reusing the same resolved environment sources.
	const umdFile = path.join(environmentDirectory, 'umd', 'index.umd.cjs');
	const umdBundle = await rollup({
		input: path.join(root, 'src', 'index.js'),
		plugins: [environmentResolver(root, environment)]
	});
	try {
		await umdBundle.write({
			format: 'umd',
			file: umdFile,
			name: 'ComponentLibrary',
			exports: 'named',
			inlineDynamicImports: true
		});
	} finally {
		await umdBundle.close().catch(() => {});
	}

	return { esOutput, cjsOutput, esDirectory: esOptions.dir, cjsDirectory: cjsOptions.dir, umdFile };
}

function assertChunkGraphIsAcyclic(chunks) {
	const byFileName = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
	const visitState = new Map();
	const visit = fileName => {
		const state = visitState.get(fileName) || 'unvisited';
		if (state === 'visiting') {
			throw new Error(`cyclic chunk dependency detected at ${fileName}`);
		}
		if (state === 'visited') return;
		visitState.set(fileName, 'visiting');
		const chunk = byFileName.get(fileName);
		for (const imported of chunk?.imports || []) {
			if (byFileName.has(imported)) visit(imported);
		}
		visitState.set(fileName, 'visited');
	};
	for (const chunk of chunks) visit(chunk.fileName);
}

describe('component library multi-format and parallel build acceptance', function () {
	this.timeout(60_000);
	const roots = [];

	afterEach(async () => {
		await Promise.all(roots.map(root => fs.rm(root, { recursive: true, force: true })));
		roots.length = 0;
	});

	async function createRoot() {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rollup-component-accept-'));
		roots.push(root);
		return root;
	}

	it('shares utility and dynamic modules in one chunk per format with an acyclic graph', async () => {
		const root = await createRoot();
		const input = await writeComponentLibrary(root, { componentCount: 10, helperCount: 20 });
		const build = await buildEnvironment(root, 'node', input);
		const chunks = build.esOutput.filter(outputFile => outputFile.type === 'chunk');

		for (const moduleSuffix of ['src/utils/utils.node.js', 'src/widgets/SharedWidget.js']) {
			const owners = chunks.filter(chunk =>
				Object.keys(chunk.modules || {}).some(id => id.replaceAll('\\', '/').endsWith(moduleSuffix))
			);
			assert.equal(owners.length, 1, `${moduleSuffix} must belong to exactly one chunk`);
		}

		assertChunkGraphIsAcyclic(chunks);

		const entryChunk = chunks.find(chunk => chunk.isEntry && chunk.fileName === 'index.mjs');
		const sharedChunk = chunks.find(chunk =>
			Object.keys(chunk.modules || {}).some(id => id.endsWith('SharedWidget.js'))
		);
		const lazyChunk = chunks.find(chunk =>
			Object.keys(chunk.modules || {}).some(id => id.endsWith('LazyPanel.js'))
		);
		assert.ok(entryChunk && sharedChunk && lazyChunk, 'entry, shared and lazy chunks exist');
		assert.ok(entryChunk.dynamicImports.includes(lazyChunk.fileName));
		assert.ok(lazyChunk.imports.includes(sharedChunk.fileName));
		assert.ok(entryChunk.imports.includes(sharedChunk.fileName));

		const esToken = await countToken(build.esDirectory, 'FORMAT_AMOUNT_CANONICAL_NODE');
		assert.equal(
			esToken.count,
			1,
			`canonical utility rendered once per ESM set: ${JSON.stringify(esToken.hits)}`
		);
		const widgetToken = await countToken(build.esDirectory, 'SHARED_WIDGET_CANONICAL');
		assert.equal(widgetToken.count, 1);
		const browserToken = await countToken(build.esDirectory, 'FORMAT_AMOUNT_CANONICAL_BROWSER');
		assert.equal(browserToken.count, 0);
		const cjsToken = await countToken(build.cjsDirectory, 'FORMAT_AMOUNT_CANONICAL_NODE');
		assert.equal(cjsToken.count, 1, 'canonical utility rendered once per CJS set');

		const esModule = await import(pathToFileURL(path.join(build.esDirectory, 'index.mjs')).href);
		assert.equal(esModule.createLibrary(1).env, 'node-v1');
		const lazyModule = await esModule.loadLazyPanel();
		assert.equal(lazyModule.default('acceptance').token, 'SHARED_WIDGET_CANONICAL');

		delete require.cache[require.resolve(path.join(build.cjsDirectory, 'index.cjs'))];
		const cjsModule = require(path.join(build.cjsDirectory, 'index.cjs'));
		assert.equal(cjsModule.createLibrary(2).env, 'node-v1');
		const cjsLazy = await cjsModule.loadLazyPanel();
		assert.equal(cjsLazy.default('cjs').token, 'SHARED_WIDGET_CANONICAL');

		const umdModule = require(build.umdFile);
		assert.equal(umdModule.createLibrary(3).env, 'node-v1');
		const umdLazy = await umdModule.loadLazyPanel();
		assert.equal((await umdLazy).default('umd').token, 'SHARED_WIDGET_CANONICAL');

		const esSize = await directorySize(build.esDirectory);
		const cjsSize = await directorySize(build.cjsDirectory);
		const umdSize = (await fs.stat(build.umdFile)).size;
		const cjsRatio = cjsSize / esSize;
		const umdRatio = umdSize / esSize;
		console.log(
			`[acceptance] single-format ESM baseline=${esSize}B CJS ratio=${cjsRatio.toFixed(3)} ` +
				`UMD ratio=${umdRatio.toFixed(3)} (target <= ${sizeTargetRatio}, hard reject > ${sizeHardRatio})`
		);
		assert.ok(
			cjsRatio <= sizeHardRatio,
			`CJS size ratio ${cjsRatio} exceeds hard limit ${sizeHardRatio}`
		);
		assert.ok(
			umdRatio <= sizeHardRatio,
			`UMD size ratio ${umdRatio} exceeds hard limit ${sizeHardRatio}`
		);
	});

	it('builds both target configurations in parallel over one cache directory without mixing code', async () => {
		const root = await createRoot();
		const input = await writeComponentLibrary(root, { componentCount: 12, helperCount: 16 });
		const cacheDirectory = path.join(root, 'cache');
		await fs.mkdir(cacheDirectory, { recursive: true });
		const nodeCache = new AtomicBuildCache(cacheDirectory, 'node');
		const browserCache = new AtomicBuildCache(cacheDirectory, 'browser');
		const signature = await sourceSignature(root);
		assert.equal(await nodeCache.loadForSignature(signature), null);
		assert.equal(await browserCache.loadForSignature(signature), null);

		const startedAt = Date.now();
		const [nodeBuild, browserBuild] = await Promise.all([
			buildEnvironment(root, 'node', input),
			buildEnvironment(root, 'browser', input)
		]);
		const elapsedMs = Date.now() - startedAt;
		console.log(
			`[acceptance] parallel two-configuration full build: ${elapsedMs}ms (limit ${fullBuildTimeLimitMs}ms, grace ${hardBuildTimeLimitMs}ms)`
		);
		assert.ok(
			elapsedMs < fullBuildTimeLimitMs,
			`full build took ${elapsedMs}ms, above ${fullBuildTimeLimitMs}ms`
		);
		assert.ok(elapsedMs < hardBuildTimeLimitMs);

		await nodeCache.save({
			signature,
			configuration: 'node',
			artifactCount: nodeBuild.esOutput.length
		});
		await browserCache.save({
			signature,
			configuration: 'browser',
			artifactCount: browserBuild.esOutput.length
		});

		for (const [environment, build, cache] of [
			['node', nodeBuild, nodeCache],
			['browser', browserBuild, browserCache]
		]) {
			const ownToken = await countToken(
				build.esDirectory,
				`FORMAT_AMOUNT_CANONICAL_${environment.toUpperCase()}`
			);
			const otherToken = await countToken(
				build.esDirectory,
				`FORMAT_AMOUNT_CANONICAL_${environment === 'node' ? 'BROWSER' : 'NODE'}`
			);
			assert.equal(ownToken.count, 1);
			assert.equal(
				otherToken.count,
				0,
				`${environment} output must not contain the other environment code`
			);
			const payload = await cache.loadForSignature(signature);
			assert.ok(payload && payload.configuration === environment);
		}

		for (let round = 0; round < 4; round += 1) {
			const [nodeAgain, browserAgain] = await Promise.all([
				buildEnvironment(root, 'node', input),
				buildEnvironment(root, 'browser', input)
			]);
			assert.equal(
				(await countToken(nodeAgain.esDirectory, 'FORMAT_AMOUNT_CANONICAL_NODE')).count,
				1
			);
			assert.equal(
				(await countToken(browserAgain.esDirectory, 'FORMAT_AMOUNT_CANONICAL_BROWSER')).count,
				1
			);
			const nodePayload = await nodeCache.loadForSignature(signature);
			const browserPayload = await browserCache.loadForSignature(signature);
			assert.ok(nodePayload && nodePayload.configuration === 'node');
			assert.ok(browserPayload && browserPayload.configuration === 'browser');
		}
	});

	it('rejects a hook failure without partial output and rebuilds instead of reusing a bad cache', async () => {
		const root = await createRoot();
		const input = await writeComponentLibrary(root, { componentCount: 6, helperCount: 10 });

		await assert.rejects(
			() => buildEnvironment(root, 'node', input, { failFormat: 'cjs' }),
			/INJECTED_HOOK_FAILURE_cjs/
		);
		const failedCjsDirectory = path.join(root, 'output', 'node', 'cjs');
		const failedCjsFiles = await collectFiles(failedCjsDirectory);
		assert.deepEqual(failedCjsFiles, [], 'failed format must not leave written output files');
		assert.equal(fssync.existsSync(path.join(failedCjsDirectory, 'index.cjs')), false);

		const cacheDirectory = path.join(root, 'cache');
		await fs.mkdir(cacheDirectory, { recursive: true });
		const cache = new AtomicBuildCache(cacheDirectory, 'node');
		const signature = await sourceSignature(root);

		await cache.writeRaw('{half-written cache file');
		assert.equal(await cache.loadForSignature(signature), null);
		assert.equal(cache.corruptReads, 1);
		assert.equal(cache.lastLoadOutcome, 'corrupt-json');

		const tamperedPayload = { signature, configuration: 'node', artifactCount: 1 };
		await cache.save(tamperedPayload);
		await cache.writeRaw(
			`${JSON.stringify({ magic: cacheMagic, payload: tamperedPayload, checksum: 'deadbeef' })}`
		);
		assert.equal(await cache.loadForSignature(signature), null);
		assert.equal(cache.corruptReads, 2);

		const rebuild = await buildEnvironment(root, 'node', input);
		await cache.save({ signature, configuration: 'node', artifactCount: rebuild.esOutput.length });
		const reused = await cache.loadForSignature(signature);
		assert.ok(reused && reused.configuration === 'node');
		const rebuiltToken = await countToken(rebuild.esDirectory, 'FORMAT_AMOUNT_CANONICAL_NODE');
		assert.equal(rebuiltToken.count, 1);
	});

	it('keeps a shared cache file valid when concurrent writers commit atomically', async () => {
		const root = await createRoot();
		const cacheDirectory = path.join(root, 'cache');
		await fs.mkdir(cacheDirectory, { recursive: true });
		const cache = new AtomicBuildCache(cacheDirectory, 'shared');
		await Promise.all(
			Array.from({ length: 16 }, (_, index) =>
				cache.save({ round: index, padding: 'x'.repeat(64) })
			)
		);
		const payload = await cache.readValidEnvelope();
		assert.ok(payload && Number.isInteger(payload.round));
		const entries = await fs.readdir(cacheDirectory);
		assert.deepEqual(
			entries.filter(name => name.includes('.tmp-')),
			[]
		);
	});

	it('makes the CLI report a hook failure after settling sibling outputs without torn files', () => {
		return (async () => {
			const root = await createRoot();
			await writeComponentLibrary(root, { componentCount: 4, helperCount: 8 });
			const configFile = path.join(root, 'rollup.config.mjs');
			await fs.writeFile(
				configFile,
				[
					'export default {',
					`  input: ${JSON.stringify(path.join(root, 'src', 'index.js'))},`,
					'  plugins: [{',
					"    name: 'cli-injected-failure',",
					'    renderChunk(_code, chunk, outputOptions) {',
					"      if (outputOptions.format === 'cjs' && chunk.isEntry) {",
					"        throw new Error('INJECTED_CLI_HOOK_FAILURE');",
					'      }',
					'    }',
					'  }],',
					'  output: [',
					`    { format: 'es', dir: ${JSON.stringify(path.join(root, 'cli-output', 'es'))}, entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' },`,
					`    { format: 'cjs', dir: ${JSON.stringify(path.join(root, 'cli-output', 'cjs'))}, entryFileNames: '[name].cjs', chunkFileNames: 'chunks/[name]-[hash].cjs' },`,
					`    { format: 'umd', file: ${JSON.stringify(path.join(root, 'cli-output', 'umd', 'index.umd.cjs'))}, name: 'CliComponentLibrary', exports: 'named', inlineDynamicImports: true }`,
					'  ]',
					'};',
					''
				].join('\n')
			);

			const result = spawnSync(process.execPath, [cliEntry, '--config', configFile], {
				cwd: root,
				encoding: 'utf8',
				timeout: 30_000,
				env: { ...process.env, FORCE_COLOR: '0' }
			});
			assert.notEqual(result.status, 0, 'CLI must exit non-zero when a hook throws');
			assert.match(`${result.stdout}\n${result.stderr}`, /INJECTED_CLI_HOOK_FAILURE/);
			assert.equal(
				fssync.existsSync(path.join(root, 'cli-output', 'cjs', 'index.cjs')),
				false,
				'the failed CJS output must not contain a final entry file'
			);
		})();
	});
});
