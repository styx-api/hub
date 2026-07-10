/**
 * "Run on Neurodesk" — turn the current hub config into a runnable notebook on
 * Neurodesk Play (https://play.neurodesk.org), a free public JupyterHub where
 * every neuroimaging tool is already available via CVMFS + lmod.
 *
 * The hub only *generates* code; Neurodesk Play *runs* it. This bridges the two.
 * The hub is the single place that builds the notebook (it has the Styx compiler
 * and the tool's compiled Python invocation). Two delivery paths:
 *   - One-click: post the notebook to the launcher Worker (see
 *     `niwrap-neurodesk-launcher/`), which serves it as a git repo that Play
 *     nbgitpuller-clones. (`buildNeurodeskLaunchUrl`)
 *   - Fallback: download the notebook and drop it into Play by hand.
 *
 * The generated notebook:
 *   1. `%pip install niwrap`
 *   2. `import module; await module.load("<name>")` — put the tool on PATH (lmod)
 *   3. the tool's compiled Python invocation (e.g. `fsl.bet(infile=…)`); niwrap
 *      defaults to the local runner, which finds the lmod-loaded binary on PATH.
 */

/** Neurodesk Play landing page (used as a generic link in the notebook prose).
 *  For launching we pick a regional hub instead — see `NEURODESK_REGION_HUBS`. */
export const NEURODESK_PLAY_URL = 'https://play.neurodesk.org';

/**
 * Base URL of the one-click launcher service — a Cloudflare Worker that serves the
 * built notebook as a throwaway git repo and 302s into Neurodesk Play. Defaults to
 * the deployed instance; override with `VITE_NEURODESK_LAUNCHER_URL` (e.g. a future
 * `launch.niwrap.dev`), or set it empty to force the download-the-notebook flow.
 */
export const NEURODESK_LAUNCHER_URL: string =
	(import.meta.env?.VITE_NEURODESK_LAUNCHER_URL as string | undefined)?.replace(/\/$/, '') ??
	'https://niwrap-neurodesk-launcher.florian-rupprecht.workers.dev';

/**
 * Build the launcher deep-link. `notebookParam` is the gzip+base64 of the built
 * notebook (from `compressString`); the launcher decodes it, serves it as a
 * one-commit git repo, and 302s into Neurodesk Play (which nbgitpuller-clones it).
 *
 * `region` (`us`/`eu`/`au`) forces a Play hub; omit it to let the launcher
 * auto-detect from the visitor's location (the default, one-click path).
 */
export function buildNeurodeskLaunchUrl(
	launcherBase: string,
	notebookParam: string,
	region?: string | null
): string {
	const params = new URLSearchParams({ nb: notebookParam });
	if (region) params.set('region', region);
	return `${launcherBase.replace(/\/$/, '')}/play?${params.toString()}`;
}

/** Neurodesk Play regional hubs. The launcher auto-detects; these back the region
 *  picker and the no-launcher download fallback (there's no working auto-detect
 *  at play.neurodesk.org). */
export const NEURODESK_REGION_HUBS: Record<string, string> = {
	us: 'https://play-america.neurodesk.org',
	eu: 'https://play-europe.neurodesk.org',
	au: 'https://play.neurodesk.cloud.edu.au'
};

export type NeurodeskRegion = keyof typeof NEURODESK_REGION_HUBS;

/** Best-effort region guess from the browser timezone (download flow only). */
export function guessNeurodeskRegion(): NeurodeskRegion {
	const tz =
		(typeof Intl !== 'undefined' && Intl.DateTimeFormat().resolvedOptions().timeZone) || '';
	if (tz.startsWith('Europe/') || tz.startsWith('Africa/')) return 'eu';
	if (tz.startsWith('Australia/') || tz.startsWith('Asia/') || tz.startsWith('Pacific/'))
		return 'au';
	return 'us';
}

/**
 * Map a niwrap package name to its Neurodesk lmod module name. Most match
 * one-to-one; a few upstream projects are packaged under a different module
 * name on Neurodesk. Best-effort — the notebook tells the user how to correct
 * it (`await module.avail(...)`) if a name is wrong, so a miss is recoverable,
 * not fatal.
 */
const MODULE_OVERRIDES: Record<string, string> = {
	workbench: 'connectomeworkbench',
	c3d: 'convert3d',
	mrtrix: 'mrtrix3'
};

export function packageToNeurodeskModule(packageName: string): string {
	const key = packageName.toLowerCase();
	return MODULE_OVERRIDES[key] ?? key;
}

/** Minimal nbformat v4 cell + notebook shapes (only what we emit). */
interface NotebookCell {
	cell_type: 'markdown' | 'code';
	metadata: Record<string, unknown>;
	source: string;
	execution_count?: null;
	outputs?: unknown[];
}

function markdownCell(source: string): NotebookCell {
	return { cell_type: 'markdown', metadata: {}, source };
}

function codeCell(source: string): NotebookCell {
	return { cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source };
}

export interface NeurodeskNotebookInput {
	/** niwrap package, e.g. `"fsl"`. */
	packageName: string;
	/** niwrap package version. */
	packageVersion: string;
	/** Tool/app name, e.g. `"bet"`. */
	appName: string;
	/** The descriptor config (self-identifying via `@type`) as shown in the JSON tab. */
	config: object;
	/** The tool's compiled typed Python invocation (the hub's Python tab). Optional. */
	pythonCode?: string | null;
	/** The package's Neurodesk lmod module id from niwrap metadata (e.g. `"fsl"`). */
	neurodeskId?: string | null;
}

/**
 * Build a self-contained `.ipynb` (nbformat v4.5) that runs this config on
 * Neurodesk. Returned as a pretty-printed JSON string ready to download.
 *
 * Pure and DOM-free so it is unit-testable; the download/open side effects live
 * in the caller.
 */
export function buildNeurodeskNotebook(input: NeurodeskNotebookInput): string {
	const { packageName, packageVersion, appName, config, pythonCode, neurodeskId } = input;
	// Prefer niwrap's own Neurodesk module id; fall back to the best-effort map.
	const moduleName = neurodeskId || packageToNeurodeskModule(packageName);
	const hubUrl = `https://niwrap.dev/?${new URLSearchParams({ package: packageName, app: appName })}`;

	// The run cell is the tool's compiled Python invocation (the same typed call
	// the hub's Python tab shows, e.g. `fsl.bet(infile=…)`). If the compiler
	// couldn't render it, fall back to the config-driven `niwrap.execute` — the
	// config self-identifies via its `@type`. The JSON is parsed at runtime so we
	// never translate JSON true/false/null into Python literals. We use a raw
	// triple-DOUBLE-quoted string: `JSON.stringify` never emits three consecutive
	// `"` (string delimiters always pair up, separated by `:`/`,`), so the literal
	// can't be closed early — whereas apostrophes CAN appear in JSON, which would
	// break a `'''` delimiter.
	const runCell =
		pythonCode && pythonCode.trim()
			? pythonCode.trimEnd()
			: 'import json\n' +
				'import niwrap\n' +
				'\n' +
				`config = json.loads(r"""\n${JSON.stringify(config, null, 2)}\n""")\n` +
				'\n' +
				'niwrap.execute(config)';

	const cells: NotebookCell[] = [
		markdownCell(
			`# ${packageName} ${appName} on Neurodesk\n` +
				'\n' +
				'This notebook runs your [niwrap.dev](https://niwrap.dev) configuration for ' +
				`${packageName} \`${appName}\` on [Neurodesk Play](${NEURODESK_PLAY_URL}). Run the cells top to bottom.\n` +
				'\n' +
				`[View ${packageName} ${appName} on the Hub](${hubUrl})`
		),
		markdownCell('Install NiWrap.'),
		codeCell('%pip install --quiet niwrap'),
		markdownCell(
			`Load ${packageName}. Neurodesk provides it as a versioned module, so you can run ` +
				`\`await module.avail("${moduleName}")\` to see which versions are available.`
		),
		codeCell(
			'import module\n' +
				`await module.load("${moduleName}")  # or pin a version, e.g. "${moduleName}/${packageVersion}"`
		),
		markdownCell(
			'Run the tool. To try different data, point it at your own file or an ' +
				'OpenNeuro dataset under `/data/openneuro`, for example ' +
				'`/data/openneuro/ds002790/sub-0111/anat/sub-0111_T1w.nii.gz`.'
		),
		codeCell(runCell)
	];

	const notebook = {
		cells,
		metadata: {
			kernelspec: {
				display_name: 'Python 3',
				language: 'python',
				name: 'python3'
			},
			language_info: { name: 'python' },
			// Provenance so a saved notebook is traceable back to its tool (no config).
			niwrap: { package: packageName, app: appName, source: hubUrl }
		},
		nbformat: 4,
		nbformat_minor: 5
	};

	return JSON.stringify(notebook, null, 1);
}

/** A safe download filename for the generated notebook, e.g. `niwrap_fsl_bet.ipynb`. */
export function neurodeskNotebookFilename(packageName: string, appName: string): string {
	const stem = `niwrap_${packageName}_${appName}`.replace(/[^a-zA-Z0-9._-]/g, '_');
	return `${stem}.ipynb`;
}
