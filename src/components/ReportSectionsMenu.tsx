import { useState } from 'react';
import { ChevronDown } from 'lucide-react';

export type ReportTab =
  | 'ilimKapi'
  | 'overview'
  | 'colorAnalysis'
  | 'emotions'
  | 'auraLayers'
  | 'chakras'
  | 'letaif'
  | 'recommendations'
  | 'allInnovations'
  | 'simulation3d'
  | 'paranormal';

export const REPORT_TABS: { id: ReportTab; label: string }[] = [
  { id: 'ilimKapi', label: '1. İlim Kapı' },
  { id: 'overview', label: '2. Genel Bakış' },
  { id: 'colorAnalysis', label: '3. Detaylı Renk Analizi' },
  { id: 'emotions', label: '4. Duygu Analizi' },
  { id: 'auraLayers', label: '5. 4 Aurik Katman' },
  { id: 'chakras', label: '6. 7 Çakra Rehberi' },
  { id: 'letaif', label: '7. Letaif Nurları' },
  { id: 'recommendations', label: '8. 99 Esma & Frekans Yükle' },
  { id: 'allInnovations', label: '9. Yaşam Koçu Matrisi' },
  { id: 'simulation3d', label: '10. 3D Canlı Aura & Letaif (Öncesi/Sonrası)' },
  { id: 'paranormal', label: '11. PARANORMAL ENERJİ TESPİTİ' },
];

interface ReportSectionsMenuProps {
  activeTab?: ReportTab;
  onSelect: (tab: ReportTab) => void;
  disabled?: boolean;
}

export const ReportSectionsMenu: React.FC<ReportSectionsMenuProps> = ({ activeTab, onSelect, disabled = false }) => {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <nav aria-label="Tarama raporu bölümleri" className="relative z-20 min-w-0 flex-1">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls="report-section-menu"
        onClick={() => setIsOpen((open) => !open)}
        className="w-full flex items-center justify-between gap-3 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3 text-left transition hover:border-emerald-500/50"
      >
        <span className="min-w-0">
          <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">Rapor Bölümleri</span>
          <span className="block truncate text-sm font-semibold text-slate-100">
            {REPORT_TABS.find((tab) => tab.id === activeTab)?.label || 'Bir bölüm seçin'}
          </span>
        </span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-slate-300 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
      </button>
      <div
        id="report-section-menu"
        className={`${isOpen ? 'grid' : 'hidden'} absolute left-0 right-0 mt-2 max-h-72 grid-cols-1 gap-1.5 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 p-2 shadow-xl sm:grid-cols-2 lg:grid-cols-3`}
      >
        {REPORT_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            aria-pressed={activeTab === tab.id}
            disabled={disabled}
            onClick={() => {
              onSelect(tab.id);
              setIsOpen(false);
            }}
            className={`w-full rounded-lg border px-3 py-2.5 text-left text-xs font-semibold transition ${
              disabled
                ? 'cursor-not-allowed border-slate-800 bg-slate-950/70 text-slate-600'
                : activeTab === tab.id
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                  : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-600 hover:bg-slate-800'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>
    </nav>
  );
};
