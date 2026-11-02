<script lang="ts">
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import type { PathnameWithSearchOrHash } from '$app/types';
	import { onMount } from 'svelte';
	import { languageFromLocale, languages, sourceLanguage, type Language } from '@lib/languages';
	import {
		onDownloadProgress,
		primeTranslator,
		translatePage,
		translatorSupported
	} from '@lib/page-translate';

	let choices = $state<Language[]>([]);
	let optimistic = $state<string | null>(null);
	let busy = $state(false);
	let needsGesture = $state(false);
	let download = $state<number | null>(null);
	let open = $state(false);
	let request = 0;
	let runningTag: string | null = null;
	let rootEl = $state<HTMLDivElement | null>(null);

	function currentUrl() {
		return page.url;
	}

	const showProgressRing = $derived(busy && download !== null);

	const active = $derived.by(() => {
		const locale = optimistic ?? currentUrl().searchParams.get('lang');
		const match = languageFromLocale(locale);
		if (choices.length > 0 && !choices.some((language) => language.locale === match.locale)) {
			return sourceLanguage;
		}
		return match;
	});

	function choiceFrom(locale: string | null): Language {
		const match = languageFromLocale(locale);
		if (!choices.some((language) => language.locale === match.locale)) return sourceLanguage;
		return match;
	}

	async function run(language: Language, gesture: boolean) {
		const id = ++request;
		runningTag = language.tag;
		busy = language.tag !== 'en';
		download = language.tag === 'en' ? null : 0;
		const result = await translatePage(language, gesture);
		if (id !== request) return;
		runningTag = null;
		busy = false;
		download = null;
		needsGesture = result === 'needs-gesture';
	}

	function selectLanguage(locale: string) {
		const next = choiceFrom(locale);
		optimistic = next.locale;
		needsGesture = false;
		download = null;
		open = false;
		if (next.tag !== 'en') primeTranslator(next.tag, true);
		const url = new URL(currentUrl().href);
		if (url.searchParams.get('lang') !== next.locale) {
			url.searchParams.set('lang', next.locale);
			const href = `${url.pathname}${url.search}${url.hash}` as PathnameWithSearchOrHash;
			void goto(resolve(href), { replaceState: true, keepFocus: true, noScroll: true });
		}
		void run(next, true);
	}

	function onTriggerClick() {
		if (active.tag !== 'en' && (needsGesture || busy)) {
			download = 0;
			primeTranslator(active.tag, true);
			void run(active, true);
			return;
		}
		open = !open;
	}

	beforeNavigate((nav) => {
		if (nav.type === 'popstate' || nav.willUnload || !nav.to) return;
		const lang = optimistic ?? currentUrl().searchParams.get('lang');
		if (!lang || nav.to.url.searchParams.has('lang')) return;
		nav.to.url.searchParams.set('lang', lang);
	});

	afterNavigate(() => {
		optimistic = null;
		if (choices.length === 0) return;
		const language = choiceFrom(currentUrl().searchParams.get('lang'));
		if (runningTag === language.tag) return;
		void run(language, false);
	});

	onMount(() => {
		if (!translatorSupported()) return;
		choices = [...languages];
		const stopProgress = onDownloadProgress((ratio) => {
			download = ratio;
		});
		if (currentUrl().searchParams.has('lang')) {
			void run(choiceFrom(currentUrl().searchParams.get('lang')), false);
		}

		function onDocPointerDown(event: PointerEvent) {
			if (!open || !rootEl) return;
			if (event.target instanceof Node && rootEl.contains(event.target)) return;
			open = false;
		}

		document.addEventListener('pointerdown', onDocPointerDown);
		return () => {
			stopProgress();
			document.removeEventListener('pointerdown', onDocPointerDown);
		};
	});
</script>

{#if choices.length > 0}
	<div bind:this={rootEl} class="notranslate relative" dir="ltr" translate="no">
		<button
			type="button"
			class="lang-progress-trigger inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm font-medium text-ink-secondary transition hover:bg-panel-muted hover:text-ink"
			aria-label={needsGesture
				? `Translate page to ${active.label}`
				: busy && download !== null
					? `Translating page, ${Math.round(download * 100)} percent`
					: `Language: ${active.label}`}
			aria-busy={busy}
			aria-expanded={open}
			aria-haspopup="listbox"
			title={needsGesture ? `Translate this page to ${active.label}` : undefined}
			onclick={onTriggerClick}
		>
			<span
				class="lang-progress {showProgressRing ? '' : 'lang-progress--idle'} {busy &&
				download === null
					? 'lang-progress--pulse'
					: ''}"
				style="--lang-progress: {download ?? 0}"
			>
				<span class="lang-progress__label tracking-wide">{active.label}</span>
			</span>
			<svg
				class="size-3.5 opacity-70 transition {open ? 'rotate-180' : ''}"
				viewBox="0 0 20 20"
				fill="currentColor"
				aria-hidden="true"
			>
				<path
					fill-rule="evenodd"
					d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
					clip-rule="evenodd"
				/>
			</svg>
		</button>

		{#if open}
			<ul
				class="notranslate absolute right-0 z-50 mt-1 max-h-80 min-w-24 overflow-y-auto rounded-lg border border-line bg-panel p-1 text-ink shadow-lg ring-1 ring-line/80"
				role="listbox"
				aria-label="Page language"
				translate="no"
			>
				{#each choices as language (language.locale)}
					<li role="presentation">
						<button
							type="button"
							role="option"
							aria-selected={language.locale === active.locale}
							class="flex w-full cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm outline-none transition hover:bg-panel-muted {language.locale ===
							active.locale
								? 'font-semibold text-accent-ink-strong'
								: 'text-ink-secondary'}"
							onclick={() => selectLanguage(language.locale)}
						>
							<span class="w-6">{language.label}</span>
							{#if language.locale === active.locale}
								<svg class="size-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
									<path
										fill-rule="evenodd"
										d="M16.704 4.153a.75.75 0 01.143 1.052l-8 10.5a.75.75 0 01-1.127.075l-4.5-4.5a.75.75 0 011.06-1.06l3.894 3.893 7.48-9.817a.75.75 0 011.05-.143z"
										clip-rule="evenodd"
									/>
								</svg>
							{/if}
						</button>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
{/if}
