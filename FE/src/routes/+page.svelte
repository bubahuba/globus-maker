<script lang="ts">
	import { tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import MapSelector from '@lib/components/MapSelector.svelte';
	import MapLayerControls from '@lib/components/MapLayerControls.svelte';
	import PlaceSearch from '@lib/components/PlaceSearch.svelte';
	import UploadedMapPreview from '@lib/components/UploadedMapPreview.svelte';
	import JobCard from '@lib/components/JobCard.svelte';
	import JobOutputs from '@lib/components/JobOutputs.svelte';
	import { cancelJob, createJob, estimateJob, getJob, pollJob } from '@lib/api/jobs';
	import {
		placeLabelFromDisplayName,
		reverseGeocode,
		type GeocodeResult
	} from '@lib/api/geocode';
	import type {
		CreateJobResponse,
		EstimateResponse,
		GlobeDownloadFormat,
		JobMode,
		JobRequest,
		JobResponse,
		JobStatus,
		LatLng,
		OutputFormat,
		StepUnit
	} from '@lib/types';
	import { loadMapLayers, saveMapLayers } from '@lib/map/layers-storage';
	import {
		MIN_SIDE_METERS,
		nominatimZoomFromSideMeters,
		sideToSlider,
		sliderToSide
	} from '@lib/map/selection-size';
	import { getBaseFillColor, getMapCanvasColor, validateMapLayers } from '@shared/map-style';
	import {
		clampTileZoom,
		formatStripePrintSizeCm,
		MAX_SIDE_METERS,
		stripeHeightPx,
		stripeWidthPx
	} from '@shared/tile-constants';
	import SeoHead from '@lib/components/SeoHead.svelte';
	import { trackModeEvent } from '@lib/analytics';
	import { HOME_DESCRIPTION, HOME_OG_IMAGES, SITE_NAME } from '@lib/seo';
	const MIN_SQUARE_SIDE_PX = 500;
	const MAX_SQUARE_SIDE_PX = 10000;
	const DEFAULT_SQUARE_SIDE_PX = 4000;
	const UPLOAD_ACCEPT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
	const UPLOAD_MAX_BYTES = 40 * 1024 * 1024;

	function formatSideMeters(meters: number): string {
		if (meters >= 1_000_000) return `${(meters / 1_000_000).toFixed(1)} Mm`;
		if (meters >= 10_000) return `${Math.round(meters / 1000).toLocaleString()} km`;
		if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
		return `${meters.toLocaleString()} m`;
	}

	function roundCm1(value: number): number {
		return Math.round(Number(value) * 10) / 10;
	}

	function circumferenceFromDiameter(diameter: number): number {
		return roundCm1(Number(diameter) * Math.PI);
	}

	function diameterFromCircumference(circumference: number): number {
		const next = roundCm1(Number(circumference) / Math.PI);
		if (!Number.isFinite(next)) return diameterCm;
		return Math.min(60, Math.max(10, next));
	}

	function globeStripeHeightPx(diameter: number): number {
		return stripeHeightPx(roundCm1(diameter));
	}

	function globeStripeWidthPx(heightPx: number, stripeCount: number): number {
		return stripeWidthPx(heightPx, stripeCount);
	}

	let center = $state<LatLng | null>(null);
	let placeName = $state<string | null>(null);
	let sideMeters = $state(2500);
	let mode = $state<JobMode>('map');
	/** Actual mode of the open job (UI `mode` can switch for globe preview). */
	let jobMode = $state<JobMode | null>(null);
	let squareSidePx = $state(DEFAULT_SQUARE_SIDE_PX);
	let stripes = $state(12);
	let diameterCm = $state(25);
	let outputFormat = $state<OutputFormat>('jpg');
	/** Globe paid download: zip of files or single-page PDF contact sheet. */
	let globeDownloadFormat = $state<GlobeDownloadFormat>('zip');
	let mapLayers = $state(loadMapLayers());
	let downloadFilename = $state<string | null>(null);

	let estimate = $state<EstimateResponse | null>(null);
	let estimateError = $state<string | null>(null);
	let estimateLoading = $state(false);

	let estimateSeq = 0;
	let estimateTimer: ReturnType<typeof setTimeout> | undefined;

	let reverseSeq = 0;
	let reverseTimer: ReturnType<typeof setTimeout> | undefined;
	/** Dedupe reverse lookups for the same pin + detail level. */
	let lastReverseKey = '';

	let jobId = $state<string | null>(null);
	let jobStatus = $state<JobStatus | null>(null);
	let jobProgress = $state(0);
	let jobError = $state<string | null>(null);
	let jobFiles = $state<string[]>([]);
	let artifactsAvailable = $state(true);
	let jobPaid = $state(false);
	let jobFreeMode = $state(false);
	let jobUpdatedAt = $state<string | null>(null);
	let jobManifest = $state<CreateJobResponse['manifest'] | null>(null);
	let jobStepCurrent = $state<number | undefined>(undefined);
	let jobStepTotal = $state<number | undefined>(undefined);
	let jobStepUnit = $state<StepUnit | undefined>(undefined);
	let jobQueuePosition = $state<number | undefined>(undefined);
	let jobQueueLength = $state<number | undefined>(undefined);
	let submitting = $state(false);
	let openingJob = $state(false);
	let uploadedMapFile = $state<File | null>(null);
	let uploadedMapUrl = $state<string | null>(null);
	let uploadFileInput: HTMLInputElement | undefined = $state();
	let jobSectionEl: HTMLElement | undefined = $state();

	/** Bumps to abort an in-flight poll when switching jobs. */
	let pollEpoch = 0;
	/** Apply `?mode=&latlng=&sideMeters=&placeName=` at most once (job URL wins). */
	let selectionUrlApplied = false;

	function parseLatLngParam(raw: string | null): LatLng | null {
		if (!raw) return null;
		const parts = raw.split(',').map((part) => part.trim());
		if (parts.length !== 2) return null;
		const lat = Number(parts[0]);
		const lng = Number(parts[1]);
		if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
		if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
		return { lat, lng };
	}

	function applySelectionFromUrl(params: URLSearchParams) {
		const modeParam = params.get('mode')?.trim().toLowerCase();
		if (modeParam === 'map' || modeParam === 'globe') mode = modeParam;

		const sideRaw = params.get('sideMeters');
		if (sideRaw != null && sideRaw !== '') {
			const side = Number(sideRaw);
			if (Number.isFinite(side) && side > 0) {
				sideMeters = Math.round(Math.min(MAX_SIDE_METERS, Math.max(MIN_SIDE_METERS, side)));
			}
		}

		const name = params.get('placeName')?.trim() || params.get('name')?.trim() || '';
		if (name) placeName = name.slice(0, 120);

		const nextCenter = parseLatLngParam(params.get('latlng'));
		if (!nextCenter) return;

		center = nextCenter;
		clearUploadedMap();
		if (name) {
			lastReverseKey = `${nextCenter.lat.toFixed(5)},${nextCenter.lng.toFixed(5)},${nominatimZoomFromSideMeters(sideMeters)}`;
		} else {
			scheduleReversePlaceName(nextCenter, nominatimZoomFromSideMeters(sideMeters));
		}
	}

	const jobActive = $derived(
		!!jobId && jobStatus != null && jobStatus !== 'complete' && jobStatus !== 'failed'
	);

	const generateButtonLabel = $derived(
		submitting
			? 'Generating…'
			: !center && !uploadedMapUrl
				? 'Select a place first'
				: mode === 'map'
					? 'Generate map'
					: 'Generate globe stripes'
	);

	function setJobInUrl(id: string | null) {
		const url = new URL(page.url);
		if (id) url.searchParams.set('job', id);
		else url.searchParams.delete('job');
		const next = `${url.pathname}${url.search}${url.hash}`;
		const current = `${page.url.pathname}${page.url.search}${page.url.hash}`;
		if (next === current) return;
		void goto(next, { replaceState: true, keepFocus: true, noScroll: true });
	}

	function applyJobSnapshot(job: JobResponse, options?: { syncMode?: boolean }) {
		jobId = job.id;
		jobStatus = job.status;
		jobProgress = job.progress;
		jobError = job.error ?? null;
		jobStepCurrent = job.stepCurrent;
		jobStepTotal = job.stepTotal;
		jobStepUnit = job.stepUnit;
		jobQueuePosition = job.queuePosition;
		jobQueueLength = job.queueLength;
		jobFiles = job.files ?? [];
		artifactsAvailable = job.artifactsAvailable !== false;
		jobPaid = job.paid === true;
		jobFreeMode = job.freeMode === true;
		if (job.updatedAt) jobUpdatedAt = job.updatedAt;
		if (job.downloadFilename) downloadFilename = job.downloadFilename;
		else if (job.status === 'complete' && !artifactsAvailable) downloadFilename = null;

		if (job.mode === 'map' || job.mode === 'globe') {
			jobMode = job.mode;
			// Sync UI mode when opening a job; skip on poll so Map→Globe preview works.
			if (options?.syncMode) mode = job.mode;
		}
		if (job.squareSidePx != null) squareSidePx = job.squareSidePx;
		if (job.stripeCount != null) stripes = job.stripeCount;
		if (job.stripes != null) stripes = job.stripes;
		if (job.diameterCm != null) diameterCm = job.diameterCm;
		if (job.outputFormat === 'jpg' || job.outputFormat === 'svg') outputFormat = job.outputFormat;
		// Selection (center / side / placeName) only when opening a job — never on poll.
		// Polls were snapping the pin/search back to the job location after a new place pick.
		if (options?.syncMode) {
			clearTimeout(reverseTimer);
			reverseSeq += 1;
			lastReverseKey = '';
			if (job.sideMeters != null) sideMeters = job.sideMeters;
			if (job.center) center = job.center;
			placeName = job.placeName?.trim() || null;
			mapLayers = validateMapLayers(job.mapLayers);
		}

		if (job.mode === 'map') {
			jobManifest = {
				zoom: estimate?.zoom ?? 14,
				tileCount: estimate?.tileCount ?? 0,
				outputSizePx:
					estimate?.targetOutputPx ?? job.squareSidePx ?? DEFAULT_SQUARE_SIDE_PX,
				stripeHeightPx: 0,
				stripeWidthPx: 0
			};
		} else if (job.stripeHeightPx != null && job.stripeWidthPx != null) {
			jobManifest = {
				zoom: estimate?.zoom ?? 14,
				tileCount: estimate?.tileCount ?? 0,
				outputSizePx: estimate?.targetOutputPx ?? job.stripeHeightPx,
				stripeHeightPx: job.stripeHeightPx,
				stripeWidthPx: job.stripeWidthPx
			};
		}
	}

	async function openJob(id: string, options?: { scroll?: boolean }) {
		const jobKey = id.trim();
		if (!jobKey) return;

		const epoch = ++pollEpoch;
		openingJob = true;
		jobError = null;
		setJobInUrl(jobKey);

		try {
			const job = await getJob(jobKey);
			if (epoch !== pollEpoch) return;
			applyJobSnapshot(job, { syncMode: true });
			if (options?.scroll !== false) {
				if (job.files?.length) void scrollToJobOutputs();
				else void scrollToJobSection();
			}

			if (job.status !== 'complete' && job.status !== 'failed') {
				submitting = true;
				try {
					await pollJob(
						jobKey,
						(update) => {
							if (epoch !== pollEpoch) return;
							const prevFileCount = jobFiles.length;
							applyJobSnapshot(update);
							if (prevFileCount === 0 && (update.files?.length ?? 0) > 0) {
								void scrollToJobOutputs();
							}
						},
						400
					);
				} finally {
					if (epoch === pollEpoch) submitting = false;
				}
			}
		} catch (error) {
			if (epoch !== pollEpoch) return;
			jobId = jobKey;
			jobStatus = 'failed';
			jobError = error instanceof Error ? error.message : 'Job not found';
			jobManifest = jobManifest ?? {
				zoom: 14,
				tileCount: 0,
				outputSizePx: 0,
				stripeHeightPx: 0,
				stripeWidthPx: 0
			};
		} finally {
			if (epoch === pollEpoch) openingJob = false;
		}
	}

	function estimateToManifest(): CreateJobResponse['manifest'] | null {
		if (!estimate) return null;
		return {
			zoom: clampTileZoom(estimate.zoom),
			tileCount: estimate.tileCount,
			outputSizePx: estimate.targetOutputPx,
			stripeHeightPx: mode === 'globe' ? estimate.stripeHeightPx : 0,
			stripeWidthPx: mode === 'globe' ? estimate.stripeWidthPx : 0
		};
	}

	async function scrollToJobSection() {
		await tick();
		jobSectionEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
	}

	async function scrollToJobOutputs() {
		await tick();
		document.getElementById('job-outputs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
	}

	function syntheticUploadedEstimate(): EstimateResponse {
		const stripeHeight = globeStripeHeightPx(diameterCm);
		const stripeWidth = globeStripeWidthPx(stripeHeight, stripes);
		return {
			zoom: 0,
			tileCount: 0,
			outputSizePx: stripeHeight,
			targetOutputPx: stripeHeight,
			stripeHeightPx: stripeHeight,
			stripeWidthPx: stripeWidth,
			bounds: { north: 0, south: 0, east: 0, west: 0 }
		};
	}

	async function refreshEstimate() {
		if (uploadedMapUrl) {
			estimate = syntheticUploadedEstimate();
			estimateError = null;
			estimateLoading = false;
			return;
		}

		if (!center) {
			estimate = null;
			estimateError = null;
			estimateLoading = false;
			return;
		}

		const seq = ++estimateSeq;
		const request = currentRequest();
		estimateLoading = true;
		estimateError = null;

		try {
			const result = await estimateJob(request);
			if (seq !== estimateSeq) return;
			estimate = result;
		} catch (error) {
			if (seq !== estimateSeq) return;
			estimate = null;
			estimateError = error instanceof Error ? error.message : 'Could not estimate selection';
		} finally {
			if (seq === estimateSeq) estimateLoading = false;
		}
	}

	function scheduleEstimate() {
		clearTimeout(estimateTimer);
		estimateTimer = setTimeout(() => {
			void refreshEstimate();
		}, 200);
	}

	async function refreshPlaceFromCenter(next: LatLng, zoom: number) {
		if (uploadedMapUrl) return;

		const seq = ++reverseSeq;
		try {
			const result = await reverseGeocode(next.lat, next.lng, zoom);
			if (seq !== reverseSeq) return;
			if (!result) return;
			placeName = placeLabelFromDisplayName(result.displayName, result.label);
		} catch {
			// Keep previous place name if reverse geocoding fails.
		}
	}

	function scheduleReversePlaceName(next: LatLng, zoom: number) {
		if (uploadedMapUrl) return;
		const key = `${next.lat.toFixed(5)},${next.lng.toFixed(5)},${zoom}`;
		if (key === lastReverseKey) return;
		clearTimeout(reverseTimer);
		reverseTimer = setTimeout(() => {
			lastReverseKey = key;
			void refreshPlaceFromCenter(next, zoom);
		}, 400);
	}

	function currentRequest(): JobRequest {
		const base: JobRequest = {
			center: center ?? { lat: 0, lng: 0 },
			sideMeters,
			mode,
			...(placeName ? { placeName } : {}),
			mapLayers
		};
		if (mode === 'map') {
			return {
				...base,
				squareSidePx: Math.round(Number(squareSidePx)),
				outputFormat
			};
		}
		return {
			...base,
			stripes: Math.round(Number(stripes)),
			diameterCm: roundCm1(diameterCm),
			outputFormat: 'jpg'
		};
	}

	function onSelectionChange(selection: { center: LatLng; sideMeters: number }) {
		const prevCenter = center;
		const centerChanged =
			!prevCenter ||
			Math.abs(prevCenter.lat - selection.center.lat) > 0.000001 ||
			Math.abs(prevCenter.lng - selection.center.lng) > 0.000001;

		// Avoid reassigning center when only side-meters changed — that retriggers estimate.
		if (centerChanged) center = selection.center;

		scheduleReversePlaceName(
			selection.center,
			nominatimZoomFromSideMeters(selection.sideMeters)
		);
	}

	function onPlaceSelect(result: GeocodeResult) {
		// Cancel reverse from prior pin moves; keep the searched name until the user moves the pin.
		clearTimeout(reverseTimer);
		reverseSeq += 1;
		const label = placeLabelFromDisplayName(result.displayName, result.label);
		const next = { lat: result.lat, lng: result.lng };
		lastReverseKey = `${next.lat.toFixed(5)},${next.lng.toFixed(5)},${nominatimZoomFromSideMeters(sideMeters)}`;
		center = next;
		placeName = label;
	}

	function clearUploadedMap() {
		if (uploadedMapUrl) URL.revokeObjectURL(uploadedMapUrl);
		uploadedMapFile = null;
		uploadedMapUrl = null;
		if (uploadFileInput) uploadFileInput.value = '';
	}

	function onUploadMapSelected(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;

		const typeOk = UPLOAD_ACCEPT_TYPES.includes(
			file.type as (typeof UPLOAD_ACCEPT_TYPES)[number]
		);
		const extOk = /\.(jpe?g|png|webp)$/i.test(file.name);
		if (!(typeOk || (!file.type && extOk))) {
			estimateError = 'Please choose a JPEG, PNG, or WebP image.';
			input.value = '';
			return;
		}
		if (file.size > UPLOAD_MAX_BYTES) {
			estimateError = 'Image must be 40 MB or smaller.';
			input.value = '';
			return;
		}

		if (uploadedMapUrl) URL.revokeObjectURL(uploadedMapUrl);
		uploadedMapFile = file;
		uploadedMapUrl = URL.createObjectURL(file);
		if (!placeName) {
			placeName = file.name.replace(/\.[^.]+$/, '').trim() || null;
		}
		estimateError = null;
	}

	$effect(() => {
		center?.lat;
		center?.lng;
		sideMeters;
		mode;
		uploadedMapUrl;
		if (mode === 'map') {
			squareSidePx;
		} else {
			stripes;
			diameterCm;
		}
		scheduleEstimate();
	});

	$effect(() => {
		if (mode === 'map') clearUploadedMap();
	});

	$effect(() => {
		saveMapLayers(mapLayers);
	});

	$effect(() => {
		if (!jobActive || !jobId) return;
		const activeJobId = jobId;

		const onPageHide = () => {
			cancelJob(activeJobId);
		};
		const onBeforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = '';
		};

		window.addEventListener('pagehide', onPageHide);
		window.addEventListener('beforeunload', onBeforeUnload);
		return () => {
			window.removeEventListener('pagehide', onPageHide);
			window.removeEventListener('beforeunload', onBeforeUnload);
		};
	});

	// Restore job from ?job=<id> (once per distinct id in the URL).
	$effect(() => {
		const fromUrl = page.url.searchParams.get('job')?.trim() ?? '';
		if (!fromUrl || fromUrl === jobId || openingJob || submitting) return;
		void openJob(fromUrl);
	});

	// Prefill mode / pin / square size from recreate links (skipped when ?job= is present).
	$effect(() => {
		if (selectionUrlApplied) return;
		const params = page.url.searchParams;
		if (params.get('job')?.trim()) {
			selectionUrlApplied = true;
			return;
		}
		const hasSelection =
			params.has('mode') ||
			params.has('latlng') ||
			params.has('sideMeters') ||
			params.has('placeName') ||
			params.has('name');
		selectionUrlApplied = true;
		if (!hasSelection) return;
		applySelectionFromUrl(params);
	});

	async function generateStripes() {
		if (!center && !uploadedMapFile) return;

		if (mode === 'map') {
			trackModeEvent('generate', 'map', {
				city: placeName,
				squareSidePx: Math.round(Number(squareSidePx))
			});
		} else {
			trackModeEvent('generate', 'globe', {
				city: placeName,
				diameterCm: roundCm1(diameterCm),
				stripes: Math.round(Number(stripes))
			});
		}

		if (jobId && jobStatus && jobStatus !== 'complete' && jobStatus !== 'failed') {
			cancelJob(jobId);
		}

		const epoch = ++pollEpoch;
		submitting = true;
		jobError = null;
		jobStatus = 'queued';
		jobProgress = 0;
		jobId = null;
		jobFiles = [];
		jobMode = mode;
		artifactsAvailable = true;
		jobPaid = false;
		jobFreeMode = false;
		jobUpdatedAt = null;
		downloadFilename = null;
		jobManifest = estimateToManifest();
		jobStepCurrent = undefined;
		jobStepTotal = undefined;
		jobStepUnit = undefined;
		jobQueuePosition = undefined;
		jobQueueLength = undefined;
		void scrollToJobSection();

		try {
			const created = await createJob(currentRequest(), uploadedMapFile);
			if (epoch !== pollEpoch) return;
			jobId = created.jobId;
			jobStatus = created.status;
			jobManifest = created.manifest;
			setJobInUrl(created.jobId);

			await pollJob(
				created.jobId,
				(job) => {
					if (epoch !== pollEpoch) return;
					const prevFileCount = jobFiles.length;
					applyJobSnapshot(job);
					if (prevFileCount === 0 && (job.files?.length ?? 0) > 0) {
						void scrollToJobOutputs();
					}
				},
				400
			);
		} catch (error) {
			if (epoch !== pollEpoch) return;
			jobError = error instanceof Error ? error.message : 'Failed to start job';
			jobStatus = 'failed';
		} finally {
			if (epoch === pollEpoch) submitting = false;
		}
	}
</script>

<SeoHead title={SITE_NAME} description={HOME_DESCRIPTION} images={HOME_OG_IMAGES} />
<main class="mx-auto flex min-h-screen max-w-6xl flex-col gap-6 px-4 py-8">
	<header class="space-y-2">
		<p class="text-sm font-medium tracking-wide text-accent-ink uppercase">Globe Maker</p>
		<h1 class="text-3xl font-semibold text-ink">Map a region, or print globe stripes</h1>
		<p class="max-w-2xl text-ink-secondary">
			Search for any place or click the map to choose a square region. Export a square map, or
			generate meridian stripes for your globe.
		</p>
	</header>

	<div class="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
		<div class="lg:sticky lg:top-20 lg:self-start">
			<section class="space-y-3 rounded-2xl bg-panel p-3 shadow-sm ring-1 ring-line">
				{#if !uploadedMapUrl}
					<PlaceSearch value={placeName} onselect={onPlaceSelect} />
				{/if}
				{#if uploadedMapUrl}
					<UploadedMapPreview
						src={uploadedMapUrl}
						filename={uploadedMapFile?.name}
						onclear={clearUploadedMap}
					/>
				{:else}
					<div
						class="aspect-square w-full overflow-hidden rounded-xl border border-line-strong shadow-inner"
					>
						<MapSelector
							{center}
							bind:sideMeters
							{mapLayers}
							onchange={onSelectionChange}
						/>
					</div>
				{/if}

				{#if jobStatus && jobManifest}
					<div bind:this={jobSectionEl}>
						<JobCard
							{jobId}
							status={jobStatus}
							progress={jobProgress}
							manifest={jobManifest}
							mode={jobMode ?? mode}
							stripeCount={(jobMode ?? mode) === 'globe' ? stripes : 0}
							error={jobError}
							stepCurrent={jobStepCurrent}
							stepTotal={jobStepTotal}
							stepUnit={jobStepUnit}
							queuePosition={jobQueuePosition}
							queueLength={jobQueueLength}
							{downloadFilename}
							{globeDownloadFormat}
							diameterCm={(jobMode ?? mode) === 'globe' ? diameterCm : undefined}
							squareSidePx={(jobMode ?? mode) === 'map' ? squareSidePx : undefined}
							placeName={placeName}
							{artifactsAvailable}
							paid={jobPaid || jobFreeMode}
							onpaid={() => {
								jobPaid = true;
							}}
							ondownloaded={() => {
								artifactsAvailable = false;
								jobPaid = false;
								jobFiles = [];
								downloadFilename = null;
							}}
						/>
					</div>
				{/if}
			</section>
		</div>

		<aside class="space-y-4">
			<div class="rounded-2xl bg-panel p-5 shadow-sm ring-1 ring-line">
				<h2 class="mb-4 text-lg font-medium text-ink">Settings</h2>

				<fieldset class="mb-4 space-y-2">
					<legend class="text-sm text-ink-secondary">Mode</legend>
					<div class="grid grid-cols-2 gap-2">
						<label class="cursor-pointer">
							<input
								type="radio"
								name="jobMode"
								value="map"
								bind:group={mode}
								class="peer sr-only"
							/>
							<span
								class="flex items-center justify-center rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink-secondary transition peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent-ink"
							>
								Map
							</span>
						</label>
						<label class="cursor-pointer">
							<input
								type="radio"
								name="jobMode"
								value="globe"
								bind:group={mode}
								class="peer sr-only"
							/>
							<span
								class="flex items-center justify-center rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink-secondary transition peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent-ink"
							>
								Globe
							</span>
						</label>
					</div>
				</fieldset>

				{#if mode === 'globe'}
					<div class="mb-4 space-y-2">
						<input
							bind:this={uploadFileInput}
							type="file"
							accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
							class="hidden"
							onchange={onUploadMapSelected}
						/>
						<button
							type="button"
							onclick={() => uploadFileInput?.click()}
							class="w-full rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink-secondary transition hover:border-accent hover:bg-accent-soft hover:text-accent-ink"
						>
							Upload map
						</button>
						<span class="block text-xs text-ink-subtle">
							Use your own square map instead of OpenStreetMap — handy if you already designed one.
						</span>
					</div>
				{/if}

				{#if !uploadedMapUrl}
					<label class="mb-4 block space-y-2">
						<span class="text-sm text-ink-secondary">Square side map</span>
						<input
							type="range"
							min="0"
							max="100"
							step="0.5"
							value={sideToSlider(sideMeters)}
							oninput={(event) => {
								sideMeters = sliderToSide(Number(event.currentTarget.value));
							}}
							class="w-full accent-accent"
						/>
						<span class="text-sm font-medium text-ink">{formatSideMeters(sideMeters)}</span>
						<span class="block text-xs text-ink-subtle">
							{formatSideMeters(MIN_SIDE_METERS)} – {formatSideMeters(MAX_SIDE_METERS)}
						</span>
					</label>
				{/if}

				{#if mode === 'map'}
					<label class="mb-4 block space-y-2">
						<span class="text-sm text-ink-secondary">Square side output</span>
						<input
							type="range"
							min={MIN_SQUARE_SIDE_PX}
							max={MAX_SQUARE_SIDE_PX}
							step="100"
							bind:value={squareSidePx}
							class="w-full accent-accent"
						/>
						<span class="text-sm font-medium text-ink"
							>{Math.round(Number(squareSidePx)).toLocaleString()} px</span
						>
						<span class="block text-xs text-ink-subtle">
							{MIN_SQUARE_SIDE_PX.toLocaleString()} – {MAX_SQUARE_SIDE_PX.toLocaleString()} px
						</span>
					</label>

					<fieldset class="mb-4 space-y-2">
						<legend class="text-sm text-ink-secondary">Output format</legend>
						<div class="grid grid-cols-2 gap-2">
							<label class="cursor-pointer">
								<input
									type="radio"
									name="outputFormat"
									value="jpg"
									bind:group={outputFormat}
									class="peer sr-only"
								/>
								<span
									class="flex items-center justify-center rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink-secondary transition peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent-ink"
								>
									JPEG
								</span>
							</label>
							<label class="cursor-pointer">
								<input
									type="radio"
									name="outputFormat"
									value="svg"
									bind:group={outputFormat}
									class="peer sr-only"
								/>
								<span
									class="flex items-center justify-center rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink-secondary transition peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent-ink"
								>
									SVG
								</span>
							</label>
						</div>
					</fieldset>
				{:else}
					<label class="mb-4 block space-y-2">
						<span class="text-sm text-ink-secondary">Stripes</span>
						<input
							type="number"
							min="4"
							max="36"
							bind:value={stripes}
							class="w-full rounded-lg border border-line-strong px-3 py-2"
						/>
					</label>

					<label class="mb-4 block space-y-2">
						<span class="text-sm text-ink-secondary">Globe diameter (cm)</span>
						<input
							type="number"
							min="10"
							max="60"
							step="0.1"
							bind:value={diameterCm}
							class="w-full rounded-lg border border-line-strong px-3 py-2"
						/>
					</label>

					<label class="mb-4 block space-y-2">
						<span class="text-sm text-ink-secondary">Circumference (cm)</span>
						<input
							type="number"
							min={circumferenceFromDiameter(10)}
							max={circumferenceFromDiameter(60)}
							step="0.1"
							value={circumferenceFromDiameter(diameterCm)}
							oninput={(event) => {
								diameterCm = diameterFromCircumference(
									Number(event.currentTarget.value)
								);
							}}
							class="w-full rounded-lg border border-line-strong px-3 py-2"
						/>
						<span class="block text-xs text-ink-subtle">
							π × diameter — informational; editing updates diameter
						</span>
					</label>

					<fieldset class="mb-4 space-y-2">
						<legend class="text-sm text-ink-secondary">Download format</legend>
						<div class="grid grid-cols-2 gap-2">
							<label class="cursor-pointer">
								<input
									type="radio"
									name="globeDownloadFormat"
									value="zip"
									bind:group={globeDownloadFormat}
									class="peer sr-only"
								/>
								<span
									class="flex items-center justify-center rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink-secondary transition peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent-ink"
								>
									ZIP
								</span>
							</label>
							<label class="cursor-pointer">
								<input
									type="radio"
									name="globeDownloadFormat"
									value="pdf"
									bind:group={globeDownloadFormat}
									class="peer sr-only"
								/>
								<span
									class="flex items-center justify-center rounded-lg border border-line-strong px-3 py-2 text-sm font-medium text-ink-secondary transition peer-checked:border-accent peer-checked:bg-accent-soft peer-checked:text-accent-ink"
								>
									PDF
								</span>
							</label>
						</div>
						<span class="block text-xs text-ink-subtle">
							ZIP — separate files plus a README. PDF — everything on one page for printing.
						</span>
					</fieldset>
				{/if}

				<button
					type="button"
					onclick={generateStripes}
					disabled={submitting || !!estimateError || (!center && !uploadedMapUrl)}
					class="w-full rounded-xl bg-accent px-4 py-3 text-sm font-semibold text-accent-contrast transition hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-btn-disabled"
				>
					{generateButtonLabel}
				</button>
			</div>

			<div class="rounded-2xl bg-btn p-5 text-btn-ink shadow-sm">
				<h2 class="mb-3 text-lg font-medium">Preview</h2>
				{#if uploadedMapUrl}
					{#if estimateError}
						<p class="text-sm text-red-400">{estimateError}</p>
					{:else if estimate}
						<dl class="space-y-2 text-sm">
							<div class="flex justify-between gap-4">
								<dt class="text-btn-ink/55">Source</dt>
								<dd class="truncate text-right">{uploadedMapFile?.name ?? 'Uploaded map'}</dd>
							</div>
							<div class="flex justify-between gap-4">
								<dt class="text-btn-ink/55">Map image</dt>
								<dd>~{estimate.targetOutputPx.toLocaleString()}px square</dd>
							</div>
							{#if mode === 'globe'}
								<div class="flex justify-between gap-4">
									<dt class="text-btn-ink/55">Strip size</dt>
									<dd class="text-right">
										{formatStripePrintSizeCm(estimate.stripeWidthPx, estimate.stripeHeightPx) ??
											`${estimate.stripeWidthPx} × ${estimate.stripeHeightPx} px`}
									</dd>
								</div>
							{/if}
						</dl>
					{:else}
						<p class="text-sm text-btn-ink/55">Uploaded map</p>
					{/if}
				{:else if !center}
					<p class="text-sm text-btn-ink/55">Choose a location to see tile estimates.</p>
				{:else if estimateError}
					<p class="text-sm text-red-400">{estimateError}</p>
				{:else if estimateLoading && !estimate}
					<p class="text-sm text-btn-ink/55">Calculating…</p>
				{:else if estimate}
					<dl class="space-y-2 text-sm">
						<div class="flex justify-between gap-4">
							<dt class="text-btn-ink/55">Location</dt>
							<dd class="text-right">{center.lat.toFixed(4)}, {center.lng.toFixed(4)}</dd>
						</div>
						<div class="flex justify-between gap-4">
							<dt class="text-btn-ink/55">Tile zoom</dt>
							<dd>{clampTileZoom(estimate.zoom)} (auto)</dd>
						</div>
						<div class="flex justify-between gap-4">
							<dt class="text-btn-ink/55">Tiles</dt>
							<dd>{estimate.tileCount}</dd>
						</div>
						<div class="flex justify-between gap-4">
							<dt class="text-btn-ink/55">Map image</dt>
							<dd>
								~{(mode === 'map'
									? Math.round(Number(squareSidePx))
									: estimate.targetOutputPx
								).toLocaleString()}px square
							</dd>
						</div>
						{#if mode === 'globe'}
							<div class="flex justify-between gap-4">
								<dt class="text-btn-ink/55">Strip size</dt>
								<dd class="text-right">
									{formatStripePrintSizeCm(estimate.stripeWidthPx, estimate.stripeHeightPx) ??
										`${estimate.stripeWidthPx} × ${estimate.stripeHeightPx} px`}
								</dd>
							</div>
						{/if}
					</dl>
				{:else}
					<p class="text-sm text-btn-ink/55">Calculating…</p>
				{/if}
			</div>

			<div class="rounded-2xl bg-panel p-5 shadow-sm ring-1 ring-line">
				<MapLayerControls bind:value={mapLayers} emptyFillOnly={!!uploadedMapUrl} />
			</div>
		</aside>
	</div>

	{#if jobId && (jobStatus === 'stitching' || jobStatus === 'projecting' || jobStatus === 'packaging' || jobStatus === 'complete' || jobFiles.length > 0)}
		<JobOutputs
			jobId={jobId}
			files={jobFiles}
			{mode}
			stripeCount={mode === 'globe' ? stripes : 0}
			stripeWidthPx={estimate?.stripeWidthPx ?? jobManifest?.stripeWidthPx ?? 0}
			stripeHeightPx={estimate?.stripeHeightPx ?? jobManifest?.stripeHeightPx ?? 0}
			status={jobStatus}
			revision={jobUpdatedAt}
			{artifactsAvailable}
			{outputFormat}
			mapCanvasColor={getMapCanvasColor(mapLayers)}
			visible={true}
		/>
	{/if}
</main>
