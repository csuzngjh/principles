/**
 * PainPerceptionSection — Settings page wrapper for Pain Perception controls
 * (SPEC-PD-PAIN-DETECTION-UPGRADE-001 R3 / TD §3).
 *
 * Reuses PainFlowStatusPanel (without duplicating control logic) so Owner can
 * pause/resume perception, explicitly grant WorkBuddy disclosure consent, or
 * revoke consent & purge directly from /settings.
 */
import { useTranslation } from 'react-i18next';
import { SectionTitle } from '../../components/layout/section-title.js';
import { PainFlowStatusPanel } from '../ingestion-status/PainFlowStatusPanel.js';

export function PainPerceptionSection() {
  const { t } = useTranslation();

  return (
    <section className="space-y-4">
      <SectionTitle>{t('pages.painPerception.settingsSectionTitle')}</SectionTitle>
      <PainFlowStatusPanel showFlowSummary={false} />
    </section>
  );
}
