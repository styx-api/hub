import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	buildNeurodeskLaunchUrl,
	buildNeurodeskNotebook,
	guessNeurodeskRegion,
	neurodeskNotebookFilename,
	packageToNeurodeskModule
} from './neurodesk';

const betConfig = {
	'@type': 'fsl/bet',
	infile: 'input.nii.gz',
	fractional_intensity: 0.5,
	binary_mask: true
};
const betInvocation = 'from niwrap import fsl\n\nfsl.bet(\n    infile="input.nii.gz",\n)';

const codeCells = (nbJson: string) =>
	JSON.parse(nbJson).cells.filter((c: { cell_type: string }) => c.cell_type === 'code') as {
		source: string;
	}[];

describe('packageToNeurodeskModule', () => {
	it('passes matching names through unchanged (case-insensitive)', () => {
		expect(packageToNeurodeskModule('fsl')).toBe('fsl');
		expect(packageToNeurodeskModule('ANTs')).toBe('ants');
	});

	it('remaps packages whose Neurodesk module name differs', () => {
		expect(packageToNeurodeskModule('workbench')).toBe('connectomeworkbench');
		expect(packageToNeurodeskModule('c3d')).toBe('convert3d');
	});
});

describe('neurodeskNotebookFilename', () => {
	it('builds a safe .ipynb filename', () => {
		expect(neurodeskNotebookFilename('fsl', 'bet')).toBe('niwrap_fsl_bet.ipynb');
	});

	it('sanitizes tool names that are not valid filename stems', () => {
		expect(neurodeskNotebookFilename('afni', '3dcalc')).toBe('niwrap_afni_3dcalc.ipynb');
		expect(neurodeskNotebookFilename('fsl', 'foo/bar')).toBe('niwrap_fsl_foo_bar.ipynb');
	});
});

const loadCellSource = (nbJson: string) =>
	codeCells(nbJson).find((c) => c.source.includes('module.load'))!.source;

describe('buildNeurodeskNotebook', () => {
	it('produces a valid nbformat v4 notebook with a config-less Hub link', () => {
		const nbJson = buildNeurodeskNotebook({
			packageName: 'fsl',
			packageVersion: '6.0.4',
			appName: 'bet',
			config: betConfig
		});
		const nb = JSON.parse(nbJson);
		expect(nb.nbformat).toBe(4);
		expect(nb.metadata.kernelspec.name).toBe('python3');
		expect(nb.metadata.niwrap).toMatchObject({ package: 'fsl', app: 'bet' });
		// Links to the tool on the Hub, WITHOUT the config embedded.
		expect(nbJson).toContain('https://niwrap.dev/?package=fsl&app=bet');
		expect(nbJson).not.toContain('config=');
	});

	it("loads niwrap's neurodeskId, falling back to the best-effort map", () => {
		// Explicit neurodeskId wins.
		expect(
			loadCellSource(
				buildNeurodeskNotebook({
					packageName: 'fsl',
					packageVersion: '6.0.4',
					appName: 'bet',
					config: {},
					neurodeskId: 'fsl'
				})
			)
		).toContain('await module.load("fsl")');
		// Missing neurodeskId → packageToNeurodeskModule fallback.
		expect(
			loadCellSource(
				buildNeurodeskNotebook({
					packageName: 'workbench',
					packageVersion: '6.0.4',
					appName: 'wb_command',
					config: {}
				})
			)
		).toContain('await module.load("connectomeworkbench")');
	});

	it('uses the compiled Python invocation as the run cell when provided', () => {
		const nbJson = buildNeurodeskNotebook({
			packageName: 'fsl',
			packageVersion: '6.0.4',
			appName: 'bet',
			config: betConfig,
			pythonCode: betInvocation
		});
		const runCell = codeCells(nbJson).at(-1)!;
		expect(runCell.source).toBe(betInvocation);
		expect(runCell.source).not.toContain('niwrap.execute');
	});

	it('falls back to niwrap.execute(config) when no invocation is available', () => {
		const nbJson = buildNeurodeskNotebook({
			packageName: 'fsl',
			packageVersion: '6.0.4',
			appName: 'bet',
			config: betConfig,
			pythonCode: null
		});
		const runCell = codeCells(nbJson).at(-1)!;
		expect(runCell.source).toContain('niwrap.execute(config)');
		// The config is embedded as JSON (booleans stay JSON) and round-trips.
		expect(runCell.source).toContain('"binary_mask": true');
		const match = runCell.source.match(/json\.loads\(r"""\n([\s\S]*?)\n"""\)/);
		expect(JSON.parse(match![1])).toEqual(betConfig);
	});

	it('embeds adversarial config values (apostrophes, backslashes) without breaking', () => {
		// A value containing ''' would close an r'''...''' literal; the r"""..."""
		// delimiter is safe because JSON.stringify never emits three consecutive ".
		const tricky = { '@type': 'fsl/bet', note: "it's got ''' and C:\\a\\b and \"quotes\"" };
		const nbJson = buildNeurodeskNotebook({
			packageName: 'fsl',
			packageVersion: '6.0.4',
			appName: 'bet',
			config: tricky
		});
		expect(nbJson).not.toContain("r'''"); // never uses the fragile delimiter
		const runCell = codeCells(nbJson).at(-1)!;
		const match = runCell.source.match(/json\.loads\(r"""\n([\s\S]*?)\n"""\)/);
		expect(match).not.toBeNull();
		expect(JSON.parse(match![1])).toEqual(tricky);
	});
});

describe('buildNeurodeskLaunchUrl', () => {
	it('builds a /play?nb=… deep-link the launcher can decode', () => {
		const url = new URL(buildNeurodeskLaunchUrl('https://launch.niwrap.dev/', 'H4sIAAAA=='));
		expect(url.origin + url.pathname).toBe('https://launch.niwrap.dev/play');
		expect(url.searchParams.get('nb')).toBe('H4sIAAAA==');
		expect(url.searchParams.has('region')).toBe(false); // omitted → launcher auto-detects
	});

	it('passes a region through when given', () => {
		const url = new URL(buildNeurodeskLaunchUrl('https://launch.niwrap.dev', 'abc', 'eu'));
		expect(url.searchParams.get('nb')).toBe('abc');
		expect(url.searchParams.get('region')).toBe('eu');
	});
});

describe('guessNeurodeskRegion', () => {
	afterEach(() => vi.restoreAllMocks());
	const mockTz = (timeZone: string) =>
		vi
			.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
			.mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions);

	it('picks eu for European/African timezones', () => {
		mockTz('Europe/Berlin');
		expect(guessNeurodeskRegion()).toBe('eu');
	});
	it('picks au for Oceania/Asia timezones', () => {
		mockTz('Australia/Sydney');
		expect(guessNeurodeskRegion()).toBe('au');
	});
	it('defaults to us for the Americas', () => {
		mockTz('America/New_York');
		expect(guessNeurodeskRegion()).toBe('us');
	});
});
