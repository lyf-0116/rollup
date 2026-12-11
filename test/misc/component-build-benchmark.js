#!/usr/bin/env node
/*
 * Reproducible acceptance benchmark for the component-library release shape:
 * two target environments (node/browser) x three output formats (es/cjs/umd).
 *
 * It compares the naive orchestration (one Rollup build per environment, format
 * and component entry, which inlines the shared utilities into every bundle)
 * against the supported orchestration (one multi-entry graph per environment,
 * generating es and cjs from it, plus the single-file UMD build; the two
 * environments run in parallel).
 *
 * Gates from the task: optimized full build target 40s, accepted up to 55s;
 * per-format size ratio against the single-format ESM baseline target 1.1,
 * rejected above 1.3; every canonical utility/dynamic module must be rendered
 * exactly once per format set.
 *
 * Run: node scripts/acceptance/component-library-benchmark.cjs
 * Scale: COMPONENTS=240 HELPERS=40 node scripts/acceptance/...
 */

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const repositoryRoot = path.resolve(__dirname, '../..');
const { rollup } = require(path.join(repositoryRoot, 'dist', 'rollup.js'));

const componentCount = Number(process.env.COMPONENTS || 120);
const helperCount = Number(process.env.HELPERS || 32);
const buildTimeTargetMs = 40_000;
const buildTimeHardLimitMs = 55_000;
const sizeTargetRatio = 1.1;
const sizeHardRatio = 1.3;

const workspaceRoot = path.join(os.tmpdir(), `rollup-component-benchmark-${process.pid}`);
const naiveRoot = path.join(workspaceRoot, 'naive');
const optimizedRoot = path.join(workspaceRoot, 'optimized');

function utilitySource(environment) {
	const tag = environment === 'node' ? 'NODE' : 'BROWSER';
	const lines = [`export const ENV_TAG = '${environment}-v1';`];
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
		'}'
	);
	return `${lines.join('\n')}\n`;
}

async function writeFixture() {
	await fs.rm(workspaceRoot, { recursive: true, force: true });
	await fs.mkdir(path.join(workspaceRoot, 'src', 'utils'), { recursive: true });
	await fs.mkdir(path.join(workspaceRoot, 'src', 'widgets'), { recursive: true });
	await fs.mkdir(path.join(workspaceRoot, 'src', 'features'), { recursive: true });
	await fs.mkdir(path.join(workspaceRoot, 'src', 'components'), { recursive: true });
	await fs.writeFile(
		path.join(workspaceRoot, 'package.json'),
		JSON.stringify({ name: 'component-library-benchmark', version: '1.0.0', private: true })
	);
	await fs.writeFile(
		path.join(workspaceRoot, 'src', 'utils', 'utils.node.js'),
		utilitySource('node')
	);
	await fs.writeFile(
		path.join(workspaceRoot, 'src', 'utils', 'utils.browser.js'),
		utilitySource('browser')
	);
	await fs.writeFile(
		path.join(workspaceRoot, 'src', 'widgets', 'SharedWidget.js'),
		[
			"export const WIDGET_TOKEN = 'SHARED_WIDGET_CANONICAL';",
			'export function SharedWidget(label) {',
			'  return { token: WIDGET_TOKEN, label, render() { return `<widget>${label}</widget>`; } };',
			'}',
			''
		].join('\n')
	);
	await fs.writeFile(
		path.join(workspaceRoot, 'src', 'features', 'LazyPanel.js'),
		[
			"import { SharedWidget, WIDGET_TOKEN } from '../widgets/SharedWidget.js';",
			'export default function LazyPanel(title) {',
			'  const widget = SharedWidget(title);',
			'  return { panel: true, token: WIDGET_TOKEN, html: widget.render() };',
			'}',
			''
		].join('\n')
	);

	const input = { index: path.join(workspaceRoot, 'src', 'index.js') };
	const indexLines = [
		"import { ENV_TAG, formatAmount } from '@clib/utils';",
		"import { SharedWidget, WIDGET_TOKEN } from './widgets/SharedWidget.js';",
		"export const LIBRARY_TOKEN = 'COMPONENT_LIB_ENTRY';",
		'export function createLibrary(amount) {',
		"  return { env: ENV_TAG, widgetToken: WIDGET_TOKEN, amountText: formatAmount(amount), widget: SharedWidget('library') };",
		'}',
		'export function loadLazyPanel() { return import("./features/LazyPanel.js"); }',
		''
	];
	for (let index = 0; index < componentCount; index += 1) {
		const componentName = `Component_${String(index).padStart(2, '0')}`;
		const componentFile = path.join(workspaceRoot, 'src', 'components', `${componentName}.js`);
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
	await fs.writeFile(path.join(workspaceRoot, 'src', 'index.js'), indexLines.join('\n'));
	return input;
}

function environmentResolver(environment) {
	return {
		name: 'benchmark-environment-resolver',
		resolveId(source) {
			if (source === '@clib/utils') {
				return path.join(
					workspaceRoot,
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
		if (entry.isDirectory()) files.push(...(await collectFiles(fullPath)));
		else files.push(fullPath);
	}
	return files;
}

async function directorySize(directory) {
	const files = await collectFiles(directory);
	let total = 0;
	for (const file of files) total += (await fs.stat(file)).size;
	return { total, fileCount: files.length };
}

async function countToken(directory, token) {
	const files = await collectFiles(directory);
	let count = 0;
	for (const file of files) {
		if (!/\.(mjs|cjs|js)$/.test(file)) continue;
		const code = await fs.readFile(file, 'utf8');
		count += code.split(token).length - 1;
	}
	return count;
}

async function runNaiveMatrix() {
	const startedAt = performance.now();
	let buildCount = 0;
	for (const environment of ['node', 'browser']) {
		for (const format of ['es', 'cjs', 'umd']) {
			for (let index = 0; index < componentCount; index += 1) {
				const componentName = `Component_${String(index).padStart(2, '0')}`;
				const inputFile = path.join(workspaceRoot, 'src', 'components', `${componentName}.js`);
				const outputDirectory = path.join(naiveRoot, environment, format, componentName);
				const extension = format === 'es' ? 'mjs' : 'cjs';
				const bundle = await rollup({
					input: inputFile,
					plugins: [environmentResolver(environment)]
				});
				await bundle.write(
					format === 'umd'
						? {
								format,
								file: path.join(outputDirectory, `index.${extension}`),
								name: componentName,
								exports: 'named'
							}
						: { format, file: path.join(outputDirectory, `index.${extension}`) }
				);
				await bundle.close();
				buildCount += 1;
			}
		}
	}
	return { elapsedMs: performance.now() - startedAt, buildCount };
}

async function runOptimizedEnvironment(environment, input) {
	const environmentDirectory = path.join(optimizedRoot, environment);
	const bundle = await rollup({ input, plugins: [environmentResolver(environment)] });
	await bundle.write({
		format: 'es',
		dir: path.join(environmentDirectory, 'es'),
		entryFileNames: '[name].mjs',
		chunkFileNames: 'chunks/[name]-[hash].mjs'
	});
	await bundle.write({
		format: 'cjs',
		dir: path.join(environmentDirectory, 'cjs'),
		entryFileNames: '[name].cjs',
		chunkFileNames: 'chunks/[name]-[hash].cjs'
	});
	await bundle.close();

	const umdBundle = await rollup({
		input: path.join(workspaceRoot, 'src', 'index.js'),
		plugins: [environmentResolver(environment)]
	});
	await umdBundle.write({
		format: 'umd',
		file: path.join(environmentDirectory, 'umd', 'index.umd.cjs'),
		name: 'ComponentLibrary',
		exports: 'named',
		inlineDynamicImports: true
	});
	await umdBundle.close();
}

async function main() {
	const input = await writeFixture();
	console.log(
		`Component library benchmark: ${componentCount} component entries, ${helperCount} helpers`
	);
	console.log(`Workspace: ${workspaceRoot}`);

	console.log('\n[baseline] naive orchestration: one build per environment x format x component');
	const naive = await runNaiveMatrix();
	const naiveSize = await directorySize(naiveRoot);
	const naiveNodeCopies = await countToken(naiveRoot, 'FORMAT_AMOUNT_CANONICAL_NODE');
	console.log(
		`  builds=${naive.buildCount} time=${naive.elapsedMs.toFixed(0)}ms bytes=${naiveSize.total} files=${naiveSize.fileCount}`
	);
	console.log(
		`  canonical utility copies in node outputs=${naiveNodeCopies} (expected ${componentCount * 3})`
	);

	console.log('\n[optimized] one graph per environment, three formats, both configs in parallel');
	const parallelStartedAt = performance.now();
	await Promise.all([
		runOptimizedEnvironment('node', input),
		runOptimizedEnvironment('browser', input)
	]);
	const parallelElapsedMs = performance.now() - parallelStartedAt;
	const serialStartedAt = performance.now();
	await runOptimizedEnvironment('node', input);
	await runOptimizedEnvironment('browser', input);
	const serialElapsedMs = performance.now() - serialStartedAt;
	const optimizedSize = await directorySize(optimizedRoot);
	console.log(
		`  parallel full build=${parallelElapsedMs.toFixed(0)}ms; serial=${serialElapsedMs.toFixed(0)}ms`
	);
	console.log(`  total bytes=${optimizedSize.total} files=${optimizedSize.fileCount}`);

	const baselineEsSize = (await directorySize(path.join(optimizedRoot, 'node', 'es'))).total;
	const ratios = {};
	for (const environment of ['node', 'browser']) {
		ratios[`${environment}-es`] =
			(await directorySize(path.join(optimizedRoot, environment, 'es'))).total / baselineEsSize;
		ratios[`${environment}-cjs`] =
			(await directorySize(path.join(optimizedRoot, environment, 'cjs'))).total / baselineEsSize;
		ratios[`${environment}-umd`] =
			(await fs.stat(path.join(optimizedRoot, environment, 'umd', 'index.umd.cjs'))).size /
			baselineEsSize;
		for (const [format, directory, token] of [
			[
				'es',
				path.join(optimizedRoot, environment, 'es'),
				`FORMAT_AMOUNT_CANONICAL_${environment.toUpperCase()}`
			],
			[
				'cjs',
				path.join(optimizedRoot, environment, 'cjs'),
				`FORMAT_AMOUNT_CANONICAL_${environment.toUpperCase()}`
			],
			[
				'umd',
				path.join(optimizedRoot, environment, 'umd'),
				`FORMAT_AMOUNT_CANONICAL_${environment.toUpperCase()}`
			]
		]) {
			console.log(
				`  ${environment}/${format}: ratio=${ratios[`${environment}-${format}`]?.toFixed(3) ?? 'n/a'} copies=${await countToken(directory, token)}`
			);
		}
	}
	const maxRatio = Math.max(...Object.values(ratios));
	const optimizedNodeCopies = await countToken(optimizedRoot, 'FORMAT_AMOUNT_CANONICAL_NODE');
	const duplicationFactor = naiveSize.total / optimizedSize.total;

	console.log('\n[gates]');
	console.log(
		`  build time: ${parallelElapsedMs.toFixed(0)}ms (target <= ${buildTimeTargetMs}ms, accepted <= ${buildTimeHardLimitMs}ms)`
	);
	console.log(
		`  size ratio max=${maxRatio.toFixed(3)} (target <= ${sizeTargetRatio}, rejected > ${sizeHardRatio})`
	);
	console.log(
		`  naive/optimized total size factor=${duplicationFactor.toFixed(2)} (naive duplicates the shared utility per component/format)`
	);
	console.log(
		`  optimized node canonical copies across format sets=${optimizedNodeCopies} (expected 3: one per format)`
	);

	const failures = [];
	if (parallelElapsedMs > buildTimeHardLimitMs) {
		failures.push(
			`optimized full build took ${parallelElapsedMs.toFixed(0)}ms, over the ${buildTimeHardLimitMs}ms acceptance line`
		);
	}
	if (maxRatio > sizeHardRatio) {
		failures.push(
			`maximum per-format size ratio ${maxRatio.toFixed(3)} exceeds the ${sizeHardRatio} rejection line`
		);
	}
	if (naiveNodeCopies !== componentCount * 3) {
		failures.push(
			`naive baseline reproduced ${naiveNodeCopies} utility copies, expected ${componentCount * 3}`
		);
	}
	if (optimizedNodeCopies !== 3) {
		failures.push(
			`optimized build rendered the node utility ${optimizedNodeCopies} times across formats, expected 3`
		);
	}
	if (process.env.KEEP_WORKSPACE !== '1') {
		await fs.rm(workspaceRoot, { recursive: true, force: true });
	}
	if (failures.length > 0) {
		console.error(`\nBENCHMARK_FAILED\n- ${failures.join('\n- ')}`);
		process.exit(1);
	}
	console.log('\nBENCHMARK_OK');
}

main().catch(error => {
	console.error('BENCHMARK_ERROR', error);
	process.exit(1);
});
