import { useState } from 'react';
import { Layers, Radio, UserRound } from 'lucide-react';
import { ScanResult } from '../types';
import { FrequencyMenuPickerModal } from './FrequencyMenuPickerModal';
import { TreatmentSelection } from './FrequencyLoadingModal';
import { ReportSectionsMenu, ReportTab } from './ReportSectionsMenu';

interface FrequencyPageActionsProps {
  onSelectFrequencies: (selections: TreatmentSelection[]) => void;
  onNavigateTab: (tab: string) => void;
  onOpenReportSection: (tab: ReportTab) => void;
  report: ScanResult | null;
  patientName: string;
}

export const FrequencyPageActions: React.FC<FrequencyPageActionsProps> = ({
  onSelectFrequencies,
  onNavigateTab,
  onOpenReportSection,
  report,
  patientName,
}) => {
  const [isFrequencyMenuOpen, setIsFrequencyMenuOpen] = useState(false);
  const [activeReportTab, setActiveReportTab] = useState<ReportTab>('ilimKapi');

  const openReportSection = (tab: ReportTab) => {
    setActiveReportTab(tab);
    onOpenReportSection(tab);
  };

  return (
    <section className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/80 p-3 sm:p-4">
      {report ? (
        <div className="rounded-xl border border-emerald-500/30 bg-slate-950/70 p-3 sm:p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-slate-100">Biyo-Aura & Frekans Analiz Raporu</h2>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-300">
                <span className="inline-flex items-center gap-1.5"><UserRound className="h-3.5 w-3.5 text-emerald-400" />{report.targetName || 'İnsan (Biyo-Aura Alanı)'}</span>
                <span className="inline-flex items-center gap-1.5 font-mono text-indigo-300"><Radio className="h-3.5 w-3.5" />{report.frequencyHz} Hz</span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                Danışan: <strong className="text-slate-200">{patientName}</strong> · {new Date(report.timestamp || Date.now()).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </p>
            </div>
            <button
              type="button"
              onClick={() => openReportSection('ilimKapi')}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:bg-slate-700"
            >
              Raporu Aç
            </button>
          </div>
        </div>
      ) : (
        <p className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-400">Rapor bölümlerini açmak için önce bir frekans taraması yapın.</p>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <ReportSectionsMenu activeTab={activeReportTab} disabled={!report} onSelect={openReportSection} />
        </div>
        <button
          type="button"
          onClick={() => setIsFrequencyMenuOpen(true)}
          className="flex min-h-12 shrink-0 items-center justify-center gap-2 rounded-xl border border-indigo-500/40 bg-indigo-500/15 px-4 py-3 text-sm font-bold text-indigo-200 transition hover:bg-indigo-500/25"
        >
          <Layers className="h-4 w-4" />
          Frekans Seç ve Yükle
        </button>
      </div>
      <FrequencyMenuPickerModal
        isOpen={isFrequencyMenuOpen}
        onClose={() => setIsFrequencyMenuOpen(false)}
        onSelectFrequencies={onSelectFrequencies}
        onNavigateTab={onNavigateTab}
      />
    </section>
  );
};
