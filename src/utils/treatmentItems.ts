import type { TreatmentFrequencyItem } from '../types';
import type { TreatmentSelection } from '../components/FrequencyLoadingModal';

const FALLBACK_BENEFIT = 'Bu frekans için detaylı fayda bilgisi kayıtlı değil.';
export const DEFAULT_TREATMENT_ITEM_SECONDS = 30;

export function summarizeTreatmentItem(selection: TreatmentSelection): TreatmentFrequencyItem {
  const details = selection.details || {};
  const benefit =
    selection.benefits ||
    details.benefits ||
    details.healingBenefits ||
    details.benefit ||
    details.spiritualMeaning ||
    details.meaning ||
    details.description ||
    details.sub ||
    details.category ||
    selection.description ||
    FALLBACK_BENEFIT;

  return {
    name: selection.name,
    frequencyHz: selection.frequencyHz,
    benefits: String(benefit),
    durationSeconds: selection.durationSeconds,
  };
}

export function createMultiTreatmentSelection(selections: TreatmentSelection[]): TreatmentSelection {
  const items = selections.map(summarizeTreatmentItem);
  const totalSeconds = getTreatmentItemsTotalSeconds(items);
  return {
    name: `Çoklu Frekans Yüklemesi (${items.length})`,
    type: 'multi',
    frequencyHz: items[0].frequencyHz,
    description: `${items.length} frekans sırayla yüklenecek`,
    items,
    durationSeconds: totalSeconds,
  };
}

function hasItemDurations(items: TreatmentFrequencyItem[]): boolean {
  return items.length > 0 && items.every((item) => (item.durationSeconds ?? 0) > 0);
}

function getTreatmentItemsTotalSeconds(items: TreatmentFrequencyItem[]): number | undefined {
  return hasItemDurations(items)
    ? items.reduce((sum, item) => sum + (item.durationSeconds ?? 0), 0)
    : undefined;
}

export function getTreatmentTotalSeconds(selection: TreatmentSelection): number | undefined {
  if (selection.items && selection.items.length > 0) {
    return getTreatmentItemsTotalSeconds(selection.items) ?? selection.durationSeconds;
  }
  return selection.durationSeconds;
}

export function getTreatmentItemIndexAt(
  items: TreatmentFrequencyItem[],
  elapsedMs: number,
  totalMs: number
): number {
  if (!hasItemDurations(items)) {
    const slotMs = totalMs / items.length;
    return Math.min(items.length - 1, Math.floor(elapsedMs / slotMs));
  }
  let cursorMs = 0;
  for (let index = 0; index < items.length; index++) {
    cursorMs += (items[index].durationSeconds ?? 0) * 1000;
    if (elapsedMs < cursorMs) return index;
  }
  return items.length - 1;
}

export function formatTreatmentDuration(seconds: number): string {
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} dk`;
  return `${seconds} sn`;
}
