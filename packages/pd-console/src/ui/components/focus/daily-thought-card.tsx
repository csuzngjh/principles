import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DAILY_THOUGHTS, getDailyThoughtIndex } from "../../data/daily-thoughts.js";
import { localDateKey } from "../../pages/review/review-session.js";

export function DailyThoughtCard() {
  const { t, i18n } = useTranslation();
  const [{ index, artwork }, setSelection] = useState(() => {
    const index = getDailyThoughtIndex(DAILY_THOUGHTS, localDateKey());
    return { index, artwork: index % 4 };
  });
  const [noteOpen, setNoteOpen] = useState(false);
  const thought = DAILY_THOUGHTS[index];
  if (!thought) return null;

  const content = thought[i18n.resolvedLanguage === "zh-CN" ? "zh" : "en"];

  return (
    <article className="today-artwork" aria-label={t("pages.focus.dailyThought.ariaLabel")}>
      <div className="today-print">
        <img
          className="today-artwork-image"
          src={`/assets/today-art-${artwork + 1}.webp`}
          alt=""
          decoding="async"
        />
      </div>
      <div className="today-artwork-caption">
        <div aria-live="polite" aria-atomic="true">
          <blockquote className="today-artwork-quote">{content.quote}</blockquote>
          <p className="today-artwork-author">
            {thought.sourceUrl ? (
              <a href={thought.sourceUrl} target="_blank" rel="noreferrer">
                {content.author}
              </a>
            ) : content.author}
          </p>
          <div className="today-artwork-tools">
            <button
              type="button"
              onClick={() => setSelection((current) => ({
                index: (current.index + 1) % DAILY_THOUGHTS.length,
                artwork: (current.artwork + 1) % 4,
              }))}
              aria-label={t("pages.focus.dailyThought.nextAriaLabel")}
            >
              {t("pages.focus.dailyThought.next")}
            </button>
            <span aria-hidden="true" className="today-artwork-tool-sep">·</span>
            <button
              type="button"
              aria-expanded={noteOpen}
              onClick={() => setNoteOpen((open) => !open)}
            >
              {noteOpen ? t("pages.today.thoughtHide") : t("pages.today.thought")}
            </button>
          </div>
          {noteOpen && <p className="today-artwork-note-text">{content.note}</p>}
        </div>
      </div>
    </article>
  );
}
