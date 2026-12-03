import { useState } from 'react';
import { Layers } from 'lucide-react';
import { FrequencyMenuPickerModal } from './FrequencyMenuPickerModal';
import { TreatmentSelection } from './FrequencyLoadingModal';
import { ReportSectionsMenu, ReportTab } from './ReportSectionsMenu';

interface FrequencyPageActionsProps {
  onSelectFrequencies: (selections: TreatmentSelection[]) => void;
  onNavigateTab: (tab: string) => void;
  onOpenReportSection: (tab: ReportTab) => void;
  hasReport: boolean;
}

export const FrequencyPageActions: React.FC<FrequencyPageActionsProps> = ({
  onSelectFrequencies,
  onNavigateTab,
  onOpenReportSection,
  hasReport,
}) => {
  const [isFrequencyMenuOpen, setIsFrequencyMenuOpen] = useState(false);

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900/80 p-3 sm:flex-row sm:items-start">
      <div className="min-w-0 flex-1">
        <ReportSectionsMenu
          disabled={!hasReport}
          onSelect={onOpenReportSection}
        />
        {!hasReport && <p className="mt-2 px-1 text-xs text-slate-400">Rapor bölümlerini açmak için önce bir frekans taraması yapın.</p>}
      </div>
      <button
        type="button"
        onClick={() => setIsFrequencyMenuOpen(true)}
        className="flex min-h-12 shrink-0 items-center justify-center gap-2 rounded-xl border border-indigo-500/40 bg-indigo-500/15 px-4 py-3 text-sm font-bold text-indigo-200 transition hover:bg-indigo-500/25"
      >
        <Layers className="h-4 w-4" />
        Frekans Seç ve Yükle
      </button>
      <FrequencyMenuPickerModal
        isOpen={isFrequencyMenuOpen}
        onClose={() => setIsFrequencyMenuOpen(false)}
        onSelectFrequencies={onSelectFrequencies}
        onNavigateTab={onNavigateTab}
      />
    </div>
  );
};
