import { useEffect, useMemo, useState } from 'react';
import { Clock, ExternalLink, Film, Languages, LoaderCircle, PlayCircle, X } from 'lucide-react';
import { api } from '../../api';
import { useI18n } from '../../i18n/I18nContext';
import { cn } from '../../utils/format';
import { Cover, FiveStarDisplay } from './AnimeBits';
import {
  displayTitle,
  formatStartDateLabel,
  linksForLanguage,
  lookupLabel,
  translateGenre,
  type AnimeLanguage,
  type SelectedAnime,
} from './animeUtils';

export function AnimeDetailModal({
  selected,
  lang,
  tz,
  locale,
  dateLocale,
  onClose,
}: {
  selected: SelectedAnime;
  lang: AnimeLanguage;
  tz: string;
  locale: string;
  dateLocale: string;
  onClose: () => void;
}) {
  const { t, language: uiLanguage } = useI18n();
  const [bannerFailed, setBannerFailed] = useState(false);
  const [translatedText, setTranslatedText] = useState<string | null>(null);
  const [isTranslated, setIsTranslated] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const { media } = selected;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    setBannerFailed(false);
    setShowOriginal(false);
  }, [media.id]);

  // Translate the English AniList synopsis whenever the top-right UI language is set to German.
  useEffect(() => {
    if (!media.description || uiLanguage !== 'de') {
      setTranslatedText(null);
      setIsTranslated(false);
      setTranslating(false);
      return;
    }

    let cancelled = false;
    setTranslating(true);
    api
      .translateAnimeSynopsis(media.id, 'de', media.description)
      .then((res) => {
        if (cancelled) return;
        setTranslatedText(res.text);
        setIsTranslated(res.translated);
      })
      .catch(() => {
        if (cancelled) return;
        setTranslatedText(null);
        setIsTranslated(false);
      })
      .finally(() => {
        if (!cancelled) setTranslating(false);
      });

    return () => {
      cancelled = true;
    };
  }, [media.id, media.description, uiLanguage]);

  const mainTitle = displayTitle(media, lang);
  const otherTitles = [media.title.romaji, media.title.english, media.title.native].filter(
    (v, idx, arr): v is string => Boolean(v && v !== mainTitle && arr.indexOf(v) === idx),
  );

  const airingInfo = selected.airing ?? media.nextAiring;
  const airingFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(dateLocale, {
        timeZone: tz,
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    [dateLocale, tz],
  );

  const preferredLinks = linksForLanguage(media, lang);
  const allStreamingLinks = useMemo(() => {
    const seen = new Set<string>();
    return media.streamingLinks.filter((l) => {
      const key = `${l.site}|${l.language ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [media.streamingLinks]);
  const linksToShow = preferredLinks.length > 0 ? preferredLinks : allStreamingLinks;

  const formatStr = lookupLabel('anime.formats', media.format, t);
  const statusStr = lookupLabel('anime.statuses', media.status, t);
  const sourceStr = lookupLabel('anime.sources', media.source, t);
  const seasonStr =
    media.season && media.seasonYear ? `${t(`anime.seasons.${media.season}`)} ${media.seasonYear}` : null;
  const startStr = formatStartDateLabel(media, null, dateLocale, tz, t);

  const facts: { label: string; value: string }[] = [];
  if (formatStr) facts.push({ label: t('anime.detail.format'), value: formatStr });
  if (statusStr) facts.push({ label: t('anime.detail.status'), value: statusStr });
  if (media.episodes) {
    const epVal = media.duration
      ? `${media.episodes} · ${t('anime.detail.minutesShort', { minutes: media.duration })}`
      : String(media.episodes);
    facts.push({ label: t('anime.detail.episodes'), value: epVal });
  } else if (media.duration) {
    facts.push({ label: t('anime.detail.duration'), value: t('anime.detail.minutesShort', { minutes: media.duration }) });
  }
  if (media.studio) facts.push({ label: t('anime.detail.studio'), value: media.studio });
  if (sourceStr) facts.push({ label: t('anime.detail.source'), value: sourceStr });
  if (seasonStr) {
    facts.push({ label: t('anime.detail.season'), value: seasonStr });
  } else if (startStr) {
    facts.push({ label: t('anime.detail.startDate'), value: startStr });
  }

  const activeDescription =
    uiLanguage === 'de' && isTranslated && translatedText && !showOriginal ? translatedText : media.description;
  const paragraphs = activeDescription ? activeDescription.split(/\n{2,}/) : [];
  const showBanner = Boolean(media.bannerImage && !bannerFailed);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="anime-detail-title"
        onClick={(e) => e.stopPropagation()}
        className="relative flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.dismiss')}
          className="absolute right-3 top-3 z-30 rounded-lg bg-black/65 p-1.5 text-white/90 backdrop-blur-xs transition-colors hover:bg-black/85 hover:text-white"
        >
          <X className="h-4.5 w-4.5" />
        </button>

        {/* Single scroll container so the overlapping cover is never clipped by a separate scroll boundary */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Banner / Header */}
          <div
            className="relative h-32 w-full overflow-hidden bg-elevated sm:h-40"
            style={
              !showBanner
                ? {
                    background: media.coverColor
                      ? `linear-gradient(135deg, ${media.coverColor}55, transparent)`
                      : undefined,
                  }
                : undefined
            }
          >
            {showBanner && (
              <>
                <img
                  src={media.bannerImage!}
                  alt=""
                  onError={() => setBannerFailed(true)}
                  className="h-full w-full object-cover"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-surface/90 via-surface/25 to-black/25" />
              </>
            )}
          </div>

          <div className="px-5 pb-5">
            {/* Cover + Title row: only the cover pulls up into the banner; title stays cleanly on bg-surface */}
            <div className="flex items-start gap-4 pt-3">
              <div className="relative z-10 -mt-14 shrink-0 sm:-mt-16">
                <Cover media={media} className="h-33 w-22 border-2 border-surface shadow-xl sm:h-36 sm:w-24" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <FiveStarDisplay media={media} locale={locale} />
                  {formatStr && (
                    <span className="rounded-md bg-elevated px-2 py-0.5 text-xs font-medium text-muted">{formatStr}</span>
                  )}
                </div>
                <h2 id="anime-detail-title" className="mt-1.5 text-lg font-bold leading-snug text-fg sm:text-xl">
                  {mainTitle}
                </h2>
                {otherTitles.length > 0 && (
                  <p className="mt-0.5 line-clamp-2 text-xs text-muted" title={otherTitles.join(' · ')}>
                    {otherTitles.join(' · ')}
                  </p>
                )}
              </div>
            </div>

            {/* Airing callout */}
            {airingInfo && (
              <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-accent/40 bg-accent/10 px-3.5 py-2.5 text-xs font-semibold text-fg">
                <Clock className="h-4 w-4 shrink-0 text-accent" />
                <span>
                  {media.episodes
                    ? t('anime.episodeOf', { episode: airingInfo.episode, total: media.episodes })
                    : t('anime.episode', { episode: airingInfo.episode })}
                </span>
                <span className="text-muted">·</span>
                <span className="tabular-nums">{airingFormatter.format(airingInfo.airingAt)}</span>
              </div>
            )}

            {/* Genres */}
            {media.genres.length > 0 && (
              <div className="mt-4 flex flex-wrap gap-1.5">
                {media.genres.map((g) => (
                  <span
                    key={g}
                    className="rounded-full border border-line bg-canvas px-2.5 py-0.5 text-xs font-medium text-muted"
                  >
                    {translateGenre(g, t)}
                  </span>
                ))}
              </div>
            )}

            {/* Synopsis */}
            <div className="mt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">
                  {t('anime.detail.synopsis')}
                </h3>
                {translating ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-muted">
                    <LoaderCircle className="h-3 w-3 animate-spin text-accent" />
                    {t('anime.detail.translating')}
                  </span>
                ) : (
                  uiLanguage === 'de' &&
                  isTranslated && (
                    <button
                      type="button"
                      onClick={() => setShowOriginal((v) => !v)}
                      className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas px-2 py-0.5 text-[11px] font-medium text-muted transition-colors hover:border-accent hover:text-accent"
                    >
                      <Languages className="h-3 w-3" />
                      <span>
                        {showOriginal ? t('anime.detail.showTranslation') : t('anime.detail.autoTranslated')}
                      </span>
                    </button>
                  )
                )}
              </div>
              {paragraphs.length > 0 ? (
                <div className={cn('mt-1.5 space-y-2.5 text-sm leading-relaxed text-fg/90', translating && 'opacity-70')}>
                  {paragraphs.map((p, idx) => (
                    <p key={idx} className="whitespace-pre-line">
                      {p}
                    </p>
                  ))}
                </div>
              ) : (
                <p className="mt-1.5 text-sm italic text-muted">{t('anime.detail.noSynopsis')}</p>
              )}
            </div>

            {/* Facts grid */}
            {facts.length > 0 && (
              <dl className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                {facts.map((f) => (
                  <div key={f.label} className="rounded-lg border border-line bg-canvas/70 px-3 py-2">
                    <dt className="text-[11px] font-medium text-muted">{f.label}</dt>
                    <dd className="mt-0.5 truncate text-xs font-semibold text-fg" title={f.value}>
                      {f.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}

            {/* Streaming & External links */}
            <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
              <div className="flex flex-wrap items-center gap-1.5">
                {linksToShow.map((l) => (
                  <a
                    key={l.site + l.url}
                    href={l.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent/15 px-3 py-1.5 text-xs font-semibold text-accent transition-colors hover:bg-accent/25"
                  >
                    <PlayCircle className="h-3.5 w-3.5" />
                    <span>{l.site}</span>
                    {l.language && preferredLinks.length === 0 && (
                      <span className="text-[10px] opacity-75">({l.language})</span>
                    )}
                  </a>
                ))}
                {media.trailer && (
                  <a
                    href={media.trailer.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-semibold text-fg transition-colors hover:border-accent hover:text-accent"
                  >
                    <Film className="h-3.5 w-3.5" />
                    <span>{t('anime.detail.trailer')}</span>
                  </a>
                )}
              </div>

              <a
                href={media.siteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-semibold text-muted transition-colors hover:border-accent hover:text-fg"
              >
                <span>{t('anime.detail.openAnilist')}</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
