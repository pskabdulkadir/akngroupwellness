import express from 'express';
import './server/loadEnv.js';
import path from 'path';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { fileURLToPath } from 'url';
import {
  pool,
  initPostgresDatabase,
  getIsPostgresAvailable,
  withTransaction,
  deductResellerCreditsAtomic,
  refundResellerCreditsAtomic,
  adjustResellerCreditsAtomic,
  applyResellerCreditAdjustment,
  logDatabaseError,
  query as pgQuery,
  readApplicationState,
} from './server/db.js';

import {
  generateOfficialGiderPusulasiXml,
  generateBankBatchFile,
  CANONICAL_COMPANY_PROFILE,
} from './src/services/expenseVoucherEngine.js';
import type {
  ExpenseVoucherRecord,
  PayoutBatchRecord,
  PayoutBatchItemRecord,
  PendingPayoutItem,
} from './src/types/accounting';
import { createPaymentProvider, PaymentProviderError } from './server/paymentProviders.js';
import { COMPANY_IDENTITY } from './src/config/companyIdentity.js';
import { nicknameKey, normalizeNickname } from './src/utils/memberDisplay.js';
import {
  DEFAULT_ETHICS_GUIDELINES_CONTENT,
  normalizeEthicsGuidelinesContent,
} from './src/utils/ethicsGuidelinesContent.js';
import {
  convertTryToUsd,
  getMemberRegionalPendingUsd,
  getMemberRegionalUsdBalance,
  getRegionPendingKey,
  getActivationPriceForRegion,
  getPackageCreditsForRegion,
  getPackagePriceForRegion,
  getRegionWalletKey,
  resolveMemberRegion,
} from './src/utils/walletRegion.js';
import {
  getPayoutChannelForRegion,
  normalizeBic,
  normalizeIban,
  validateWithdrawalPayout,
} from './src/utils/withdrawalPayout.js';
import {
  ActivationVoucherRecord,
  MemberRegion,
  ActivityLogRecord,
  BullMqJobRecord,
  CareerTier,
  CommissionLogRecord,
  CommissionLogStatusType,
  CommissionTransaction,
  CronJobExecutionRecord,
  DAILY_WITHDRAWAL_LIMITS_BY_CAREER,
  DealerFeedbackTicket,
  DepthPayoutDetail,
  FomoCountdownAlertRecord,
  FraudRiskAlertRecord,
  INITIAL_CAREER_TIERS,
  MonolineMember,
  NotificationOutboxRecord,
  OrderCommissionPayload,
  OrderLogRecord,
  P2PTransferRecord,
  PACKAGES,
  PackageId,
  PoolDistributionRecord,
  RANK_UP_REWARDS_BY_CAREER,
  SystemDistributionParameters,
  SystemStateResponse,
  SystemWalletRecord,
  TaxRefundInvoiceRecord,
  UNILEVEL_INFINITY_RULES,
  UnclaimedCommissionRecord,
  UnclaimedTransferReasonCode,
  UserRewardLogRecord,
  V2ArchitectureConfig,
  WebhookLogRecord,
  WalletTransactionRecord,
  WithdrawalChannel,
  WithdrawalRequestRecord,
  evaluateMemberOrganizationMetrics,
  getSubCareerCount,
} from './src/types/monoline.js';
import { BUSINESS_RULES } from './src/config/businessRules.js';
import { DEFAULT_DEALER_PACKAGES } from './src/config/dealerPackages.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ACTIVITY_PERIOD_DAYS = 30;
const activeBusinessRules = {
  UNILEVEL_DEPTH_PERCENTAGES: [...BUSINESS_RULES.UNILEVEL_DEPTH_PERCENTAGES],
  MONOLINE_INCENTIVE_PERCENTAGES: [...BUSINESS_RULES.MONOLINE_INCENTIVE_PERCENTAGES],
  DIRECT_SPONSOR_BONUS_PERCENT: BUSINESS_RULES.DIRECT_SPONSOR_BONUS_PERCENT,
  SYSTEM_FUND_PERCENT: BUSINESS_RULES.SYSTEM_FUND_PERCENT,
  CLAWBACK_PROTECTION_DAYS: BUSINESS_RULES.CLAWBACK_PROTECTION_DAYS,
  MAX_SINGLE_LEG_PERCENT: BUSINESS_RULES.MAX_SINGLE_LEG_PERCENT,
  DYNAMIC_COMPRESSION_ENABLED: BUSINESS_RULES.DYNAMIC_COMPRESSION_ENABLED,
  SKIP_PASSIVE_MONOLINE_ENABLED: BUSINESS_RULES.SKIP_PASSIVE_MONOLINE_ENABLED,
};
let CLAWBACK_PROTECTION_DAYS = activeBusinessRules.CLAWBACK_PROTECTION_DAYS;
let SYSTEM_FUND_PERCENT = activeBusinessRules.SYSTEM_FUND_PERCENT;
let DIRECT_SPONSOR_PERCENT = activeBusinessRules.DIRECT_SPONSOR_BONUS_PERCENT;
let UNILEVEL_DEPTH_PERCENTAGES = activeBusinessRules.UNILEVEL_DEPTH_PERCENTAGES;
let MONOLINE_INCENTIVE_PERCENTAGES = activeBusinessRules.MONOLINE_INCENTIVE_PERCENTAGES;
let MONOLINE_DEPTH_PERCENTAGES = activeBusinessRules.UNILEVEL_DEPTH_PERCENTAGES;

function roundCurrency(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

function getPackageOrderAmount(userId: string, packageId: Exclude<PackageId, 'CUSTOM'>): number {
  const member = members.find((m) => m.user_id === userId);
  return roundCurrency(
    getPackagePriceForRegion(PACKAGES[packageId].defaultPrice, resolveMemberRegion(member?.country_code))
  );
}

function getActivationOrderAmount(userId: string): number {
  const member = members.find((m) => m.user_id === userId);
  return getActivationPriceForRegion(resolveMemberRegion(member?.country_code));
}

function normalizePackageId(raw: string): Exclude<PackageId, 'CUSTOM'> | null {
  const upper = (raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (upper in PACKAGES) {
    return upper as Exclude<PackageId, 'CUSTOM'>;
  }
  const aliasMap: Record<string, Exclude<PackageId, 'CUSTOM'>> = {
    A: 'PKG_MINI_DENEME',
    B: 'PKG_GUMUS_STANDART',
    C: 'PKG_ALTIN_PRO',
    D: 'PKG_PLATIN_KLINIK',
    PKG_5K: 'PKG_MINI_DENEME',
    PKG_10K: 'PKG_BRONZ_BASLANGIC',
    PKG_15K: 'PKG_GUMUS_STANDART',
    PKG_20K: 'PKG_GUMUS_PLUS',
    PKG_25K: 'PKG_ALTIN_DANISMAN',
    PKG_30K: 'PKG_ALTIN_PRO',
    PKG_50K: 'PKG_PLATIN_KLINIK',
    PKG_60K: 'PKG_SAFIR_KURUMSAL',
    PKG_70K: 'PKG_ZUMRUT_MASTER',
    PKG_80K: 'PKG_YAKUT_ELIT',
    PKG_90K: 'PKG_TITANYUM_ENTEGRE',
    PKG_100K: 'PKG_ELMAS_BOLGE',
    PKG_200K: 'PKG_MASTER_FRANCHISE',
    PKG_300K: 'PKG_ENTERPRISE_MEGA',
    MINI_TRIAL_DEALER: 'PKG_MINI_DENEME',
    MINI_DEALER: 'PKG_MINI_DENEME',
    BRONZE_DEALER: 'PKG_BRONZ_BASLANGIC',
    SILVER_DEALER: 'PKG_GUMUS_STANDART',
    SILVER_PLUS_DEALER: 'PKG_GUMUS_PLUS',
    GOLD_DEALER: 'PKG_ALTIN_DANISMAN',
    GOLD_PRO_DEALER: 'PKG_ALTIN_PRO',
    PLATINUM_DEALER: 'PKG_PLATIN_KLINIK',
    SAPPHIRE_DEALER: 'PKG_SAFIR_KURUMSAL',
    EMERALD_DEALER: 'PKG_ZUMRUT_MASTER',
    RUBY_DEALER: 'PKG_YAKUT_ELIT',
    TITANIUM_DEALER: 'PKG_TITANYUM_ENTEGRE',
    DIAMOND_DEALER: 'PKG_ELMAS_BOLGE',
    MASTER_FRANCHISE_DEALER: 'PKG_MASTER_FRANCHISE',
    ENTERPRISE_MEGA_DEALER: 'PKG_ENTERPRISE_MEGA',
  };
  return aliasMap[upper] || null;
}

function getPackageItemsTotal(userId: string, rawItems: unknown): number | null {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return null;
  let total = 0;
  for (const item of rawItems) {
    const packageId = normalizePackageId(String(item?.package_id || ''));
    const quantity = Number(item?.quantity);
    if (!packageId || !Number.isInteger(quantity) || quantity <= 0) return null;
    total += getPackageOrderAmount(userId, packageId) * quantity;
  }
  return roundCurrency(total);
}

// Atomic Transaction Mutex Queue to prevent race conditions (simulating SQL BEGIN ... SELECT FOR UPDATE ... COMMIT)
let atomicLockPromise: Promise<any> = Promise.resolve();
function runInAtomicTransaction<T>(fn: () => T | Promise<T>): Promise<T> {
  const next = atomicLockPromise.then(() => fn());
  atomicLockPromise = next.catch(() => {});
  return next;
}

// State stores
let ethicsGuidelinesContent = DEFAULT_ETHICS_GUIDELINES_CONTENT;
const ethicsGuidelinesClients = new Set<express.Response>();
let members: MonolineMember[] = [];
const memberCredentials = new Map<string, { salt: string; hash: string }>();
// Once a credit change happens on the server, Frekans sync must not overwrite that balance with a stale copy.
const creditsOwnedByServer = new Set<string>();
let systemLockState: { active: boolean; updatedAt: string | null } = { active: false, updatedAt: null };
let careerTiers: CareerTier[] = structuredClone(INITIAL_CAREER_TIERS);
let distributionParams: SystemDistributionParameters = {
  system_fund_percent: SYSTEM_FUND_PERCENT,
  direct_sponsor_percent: DIRECT_SPONSOR_PERCENT,
  monoline_total_percent: 25,
  depth_percentages: [...MONOLINE_DEPTH_PERCENTAGES],
  unilevel_depth_percentages: [...UNILEVEL_DEPTH_PERCENTAGES],
  monoline_incentive_percentages: [...MONOLINE_INCENTIVE_PERCENTAGES],
  career_pool_percent: 5,
};
let usdTryRate = 0;
let usdTryRateUpdatedAt: string | null = null;
let usdTryRateUpdatedBy: string | null = null;
let adminAuditLogs: AdminAuditLogRecord[] = [];
let nextAdminAuditLogId = 1;

interface AdminAuditLogRecord {
  id: number;
  action: 'USD_TRY_RATE_UPDATED' | 'MEMBER_MANUAL_GRANT';
  admin_uid: string;
  previous_value?: number;
  new_value?: number;
  subject_user_id?: string;
  credits_granted?: number;
  reason?: string;
  created_at: string;
}
let transactions: CommissionTransaction[] = [];
let commissionLogs: CommissionLogRecord[] = [];
let ordersLog: OrderLogRecord[] = [];

let systemWallet: SystemWalletRecord = {
  id: 1,
  system_pool_balance: 0,
  unclaimed_pool_balance: 0,
  updated_at: new Date().toISOString(),
};
let unclaimedCommissions: UnclaimedCommissionRecord[] = [];
let queueJobs: BullMqJobRecord[] = [];
let v2ArchitectureConfig: V2ArchitectureConfig = {
  use_rolling_30d_pgv: true,
  use_dynamic_active_career: true,
  async_queue_enabled: true,
  dynamic_compression_enabled: true,
  dynamic_compression_mode: 'FULL_COMPRESSION',
  unilevel_infinity_enabled: false,
  matching_bonus_enabled: true,
  fomo_48h_countdown_enabled: true,
  p2p_voucher_transfer_enabled: true,
  whatsapp_business_push_enabled: true,
};

function applyV2ArchitectureConfig(config: Partial<V2ArchitectureConfig>) {
  v2ArchitectureConfig = {
    use_rolling_30d_pgv: config.use_rolling_30d_pgv ?? v2ArchitectureConfig.use_rolling_30d_pgv,
    use_dynamic_active_career: config.use_dynamic_active_career ?? v2ArchitectureConfig.use_dynamic_active_career,
    async_queue_enabled: config.async_queue_enabled ?? v2ArchitectureConfig.async_queue_enabled,
    dynamic_compression_enabled: config.dynamic_compression_enabled ?? v2ArchitectureConfig.dynamic_compression_enabled,
    dynamic_compression_mode: config.dynamic_compression_mode ?? v2ArchitectureConfig.dynamic_compression_mode,
    unilevel_infinity_enabled: false,
    matching_bonus_enabled: config.matching_bonus_enabled ?? v2ArchitectureConfig.matching_bonus_enabled,
    fomo_48h_countdown_enabled: config.fomo_48h_countdown_enabled ?? v2ArchitectureConfig.fomo_48h_countdown_enabled,
    p2p_voucher_transfer_enabled: config.p2p_voucher_transfer_enabled ?? v2ArchitectureConfig.p2p_voucher_transfer_enabled,
    whatsapp_business_push_enabled: config.whatsapp_business_push_enabled ?? v2ArchitectureConfig.whatsapp_business_push_enabled,
  };
}

function applyDistributionParams(config: Partial<SystemDistributionParameters>) {
  distributionParams = {
    system_fund_percent: config.system_fund_percent ?? distributionParams.system_fund_percent,
    direct_sponsor_percent: config.direct_sponsor_percent ?? distributionParams.direct_sponsor_percent,
    monoline_total_percent: config.monoline_total_percent ?? distributionParams.monoline_total_percent,
    depth_percentages: config.depth_percentages ?? distributionParams.depth_percentages,
    unilevel_depth_percentages: config.unilevel_depth_percentages ?? distributionParams.unilevel_depth_percentages,
    monoline_incentive_percentages: config.monoline_incentive_percentages ?? distributionParams.monoline_incentive_percentages,
    career_pool_percent: config.career_pool_percent ?? distributionParams.career_pool_percent,
  };
}

let withdrawalRequests: WithdrawalRequestRecord[] = [];
let taxRefundInvoices: TaxRefundInvoiceRecord[] = [];
let nextTaxRefundId = 1;
const sharedDocuments = new Map<string, {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  uploadedAt: string;
  data: Buffer;
}>();
let feedbackTickets: DealerFeedbackTicket[] = [];
let nextTicketNumber = 104;
let userRewardsLog: UserRewardLogRecord[] = [];
let notificationOutbox: NotificationOutboxRecord[] = [];
let fomoCountdownAlerts: FomoCountdownAlertRecord[] = [];
let p2pTransfers: P2PTransferRecord[] = [];
let walletTransactions: WalletTransactionRecord[] = [];
let activationVouchers: ActivationVoucherRecord[] = [];
let fraudAlerts: FraudRiskAlertRecord[] = [];
let webhookLogs: WebhookLogRecord[] = [];
let cronLogs: CronJobExecutionRecord[] = [];
let poolDistributions: PoolDistributionRecord[] = [];
let processedOrderIds: Set<string> = new Set();
const processedEventIdempotencyKeys = new Set<string>();
let idempotentBlockedCount = 0;
let systemCareerFundBalance = 0;
let systemCareerFundCumulative = 0;
let enforceCareerDepthLock = true;
let nextCommissionLogId = 1;
let nextUnclaimedCommissionId = 1;
let nextWithdrawalId = 1;
let nextActivityLogId = 1;
let nextRewardLogId = 1;
let nextNotificationId = 1;
let nextFraudAlertId = 1;
let nextFomoAlertId = 1;
let nextP2PTransferId = 1;
let nextWalletTransactionId = 1;
let nextVoucherId = 1;

// Muhasebe & Otomatik Gider Pusulası & Toplu Bayi Ödeme Motoru State Deposu
let expenseVouchers: ExpenseVoucherRecord[] = [];
let payoutBatches: PayoutBatchRecord[] = [];
let payoutBatchItems: PayoutBatchItemRecord[] = [];
let accountingEvents: Array<{
  source_event_id: string;
  event_type: string;
  accounting_status: 'NEEDS_REVIEW' | 'FRAUD_REVIEW' | 'AWAITING_PAYMENT';
  tax_status: 'NEEDS_REVIEW';
  invoice_status: 'DRAFT_REQUIRED' | 'DRAFT_PREPARED';
  amount: number;
  currency: string;
  created_at: string;
  event_data: Record<string, unknown>;
}> = [];
let journalEntries: Array<{
  id: number;
  voucher_number: string;
  entry_date: string;
  source_event_type: string;
  source_event_id: string;
  user_id?: string | null;
  currency?: string;
  debit_account_code: string;
  debit_account_name: string;
  debit_amount: number;
  credit_account_code: string;
  credit_account_name: string;
  credit_amount: number;
  description: string;
  reconciled: boolean;
  created_at: string;
}> = [];
let nextVoucherSequence = 1;
let nextPayoutBatchSequence = 1;
let nextJournalEntryId = 1;

// V2.1 Anti-Fraud IP 24h Activity Tracker
let ipActivityEvents: Array<{ ip: string; user_id: string; order_id?: string; timestamp_ms: number }> = [];

function buildPersistentState() {
  return {
    exchangeRate: usdTryRate,
    ethicsGuidelinesContent,
    activityLogs,
    members,
    memberCredentials: Array.from(memberCredentials.entries()),
    creditsOwnedByServer: Array.from(creditsOwnedByServer),
    careerTiers,
    distributionParams,
    activeBusinessRules,
    adminAuditLogs,
    nextAdminAuditLogId,
    transactions,
    commissionLogs,
    ordersLog,
    systemWallet,
    unclaimedCommissions,
    queueJobs,
    v2ArchitectureConfig,
    withdrawalRequests,
    taxRefundInvoices,
    nextTaxRefundId,
    sharedDocuments: Array.from(sharedDocuments.entries()).map(([id, document]) => [
      id,
      { ...document, data: document.data.toString('base64') },
    ]),
    feedbackTickets,
    nextTicketNumber,
    userRewardsLog,
    notificationOutbox,
    fomoCountdownAlerts,
    p2pTransfers,
    walletTransactions,
    activationVouchers,
    fraudAlerts,
    webhookLogs,
    cronLogs,
    poolDistributions,
    processedOrderIds: Array.from(processedOrderIds),
    processedEventIdempotencyKeys: Array.from(processedEventIdempotencyKeys),
    idempotentBlockedCount,
    systemCareerFundBalance,
    systemCareerFundCumulative,
    enforceCareerDepthLock,
    nextCommissionLogId,
    nextUnclaimedCommissionId,
    nextWithdrawalId,
    nextActivityLogId,
    nextRewardLogId,
    nextNotificationId,
    nextFraudAlertId,
    nextFomoAlertId,
    nextP2PTransferId,
    nextWalletTransactionId,
    nextVoucherId,
    expenseVouchers,
    payoutBatches,
    payoutBatchItems,
    accountingEvents,
    journalEntries,
    nextVoucherSequence,
    nextPayoutBatchSequence,
    nextJournalEntryId,
    ipActivityEvents,
    businessRuleValues: {
      CLAWBACK_PROTECTION_DAYS,
      SYSTEM_FUND_PERCENT,
      DIRECT_SPONSOR_PERCENT,
      UNILEVEL_DEPTH_PERCENTAGES,
      MONOLINE_INCENTIVE_PERCENTAGES,
      MONOLINE_DEPTH_PERCENTAGES,
    },
  };
}

let statePersistPromise: Promise<void> = Promise.resolve();
let persistenceFailure: string | null = null;
let persistenceRecoveryInFlight: Promise<void> | null = null;
let nextPersistenceRecoveryAt = 0;
let vercelMutationQueue: Promise<void> = Promise.resolve();
function uniqueRowsBy<T>(rows: T[], keyFor: (row: T) => string): T[] {
  return Array.from(new Map(rows.map((row) => [keyFor(row), row])).values());
}

function persistApplicationState(transactionClient?: import('pg').PoolClient) {
  const snapshot = buildPersistentState();
  const userRows = uniqueRowsBy(members.map((member) => {
    const credentials = memberCredentials.get(member.user_id);
    return {
      user_id: member.user_id,
      full_name: member.full_name,
      email: member.email || `${member.user_id.toLowerCase()}@invalid.local`,
      phone: member.phone || '',
      city: member.city || 'Türkiye',
      referral_code: member.ref_code || `AURA-BAYI-${member.global_line_id}`,
      sponsor_id: member.sponsor_id,
      monoline_position: member.global_line_id,
      career_level: member.career_level || 1,
      max_career_level: member.max_career_level || member.career_level || 1,
      active_career_level: member.active_career_level || member.career_level || 1,
      personal_volume_30d: member.personal_volume_30d || member.personal_volume || 0,
      group_volume_30d: member.group_volume_30d || member.group_volume || 0,
      active_direct_referrals_30d: member.active_direct_referrals_30d || member.active_direct_referrals || 0,
      activity_expires_at: member.activity_expires_at,
      is_active: member.is_active,
      is_locked: member.is_locked,
      scan_credits: member.session_credits || 0,
      has_tax_company: Boolean(member.has_tax_company),
      tc_identity_no: member.tc_identity_no || '',
      assigned_leg: member.assigned_leg || 'AUTO',
      left_leg_volume: member.left_leg_volume || 0,
      right_leg_volume: member.right_leg_volume || 0,
      password_salt: credentials?.salt || null,
      password_hash: credentials?.hash || null,
      member_data: {
        ...member,
        nickname_key: member.nickname ? nicknameKey(member.nickname) : undefined,
        password: undefined,
      },
      created_at: member.joined_at,
      updated_at: new Date().toISOString(),
    };
  }), (row) => row.user_id);
  const walletRows = uniqueRowsBy(members.map((member) => ({
    user_id: member.user_id,
    balance: (member.wallets.wallet_domestic_usd || 0) + (member.wallets.wallet_international_usd || 0),
    pending_balance: (member.wallets.pending_domestic_usd || 0) + (member.wallets.pending_international_usd || 0),
    total_withdrawn: member.wallets.total_withdrawn || 0,
    total_earned: member.wallets.total_earnings || 0,
    unilevel_earnings: member.wallets.unilevel_wallet || 0,
    monoline_incentive_earnings: member.wallets.monoline_incentive_wallet || 0,
    direct_sponsor_earnings: member.wallets.sponsor_wallet || 0,
    iban: member.bank_details?.iban || '',
    iban_holder_name: member.bank_details?.iban_holder_name || member.full_name,
    bank_name: member.bank_details?.bank_name || '',
    crypto_trc20: member.bank_details?.trc20_address || '',
    wallet_data: member.wallets,
  })), (row) => row.user_id);
  const memberIds = new Set(members.map((member) => member.user_id));
  const orderRows = uniqueRowsBy(ordersLog.map((order) => ({
    order_id: order.order_id,
    user_id: memberIds.has(order.external_user_id) ? order.external_user_id : null,
    package_id: order.package_id,
    amount: order.amount,
    status: order.status,
    payment_method: order.payment_method || 'CREDIT_CARD',
    created_at: order.created_at,
  })), (row) => row.order_id);
  const commissionRows = uniqueRowsBy(commissionLogs.map((log) => ({
    order_id: log.order_id,
    source_user_id: memberIds.has(log.source_external_id) ? log.source_external_id : null,
    target_user_id: log.target_user_id && memberIds.has(log.target_external_id) ? log.target_external_id : null,
    type: log.type,
    depth_level: log.depth_level,
    amount: log.amount,
    amount_usd: log.amount_usd ?? null,
    region: log.region ?? null,
    status: log.status || log.clawback_status || 'RELEASED',
    release_at: log.release_at || log.created_at,
    created_at: log.created_at,
  })), (row) => JSON.stringify([row.order_id, row.type, row.depth_level ?? 0, row.target_user_id ?? 'SYSTEM']));
  const withdrawalRows = uniqueRowsBy(withdrawalRequests.map((withdrawal) => ({
    request_id: `WDR-${withdrawal.id}`,
    user_id: withdrawal.external_user_id,
    amount: withdrawal.gross_amount ?? withdrawal.amount,
    channel: withdrawal.channel || withdrawal.method,
    iban: withdrawal.bank_details?.iban || withdrawal.payout_address || null,
    account_holder: withdrawal.bank_details?.holder_name || withdrawal.user_full_name,
    bank_name: withdrawal.bank_details?.bank_name || null,
    crypto_trc20: withdrawal.bank_details?.trc20_address || null,
    status: withdrawal.status,
    rejection_reason: withdrawal.status === 'REJECTED' ? withdrawal.admin_note || null : null,
    decided_by: withdrawal.status === 'PENDING' ? null : 'ADMIN',
    decided_at: withdrawal.processed_at || null,
    created_at: withdrawal.created_at,
    withdrawal_data: withdrawal,
  })), (row) => row.request_id);
  const voucherRows = uniqueRowsBy(expenseVouchers.map((voucher) => ({
    voucher_number: voucher.voucher_number,
    user_id: memberIds.has(voucher.dealer_user_id) ? voucher.dealer_user_id : null,
    gross_amount: voucher.gross_amount,
    withholding_tax: voucher.withholding_amount,
    net_payout: voucher.net_amount,
    xml_content: voucher.xml_content || null,
    status: voucher.status,
    created_at: voucher.created_at,
    voucher_data: voucher,
  })), (row) => row.voucher_number);
  const payoutBatchRows = uniqueRowsBy(payoutBatches.map((batch) => ({
    id: batch.batch_id,
    bank_code: batch.bank_name,
    total_amount: batch.total_net,
    total_items: batch.item_count,
    file_content: `${batch.file_export_format}:${batch.batch_id}`,
    status: batch.status,
    created_at: batch.created_at,
    batch_data: batch,
  })), (row) => row.id);
  const payoutBatchItemRows = uniqueRowsBy(payoutBatchItems.map((item) => ({
    batch_id: item.batch_id,
    voucher_id: item.voucher_id,
    commission_id: item.commission_id,
    dealer_user_id: item.dealer_user_id,
    dealer_name: item.dealer_name,
    iban: item.iban,
    gross_amount: item.gross_amount,
    withholding_amount: item.withholding_amount,
    net_amount: item.net_amount,
    status: item.status,
    wallet_tx_id: item.wallet_tx_id || null,
    created_at: item.created_at,
    item_data: item,
  })), (row) => JSON.stringify([row.batch_id, row.voucher_id]));
  const uniqueJournalEntries = uniqueRowsBy(journalEntries, (entry) => entry.voucher_number);
  const journalRows = uniqueJournalEntries.map((entry) => ({
    voucher_number: entry.voucher_number,
    entry_type: entry.source_event_type,
    user_id: entry.user_id && memberIds.has(entry.user_id) ? entry.user_id : null,
    debit: entry.debit_amount || 0,
    credit: entry.credit_amount || 0,
    currency: entry.currency || 'TRY',
    description: entry.description || '',
    created_at: entry.created_at,
    entry_data: entry,
  }));
  const writeState = async (client: import('pg').PoolClient) => {
      await client.query('UPDATE users SET monoline_position = NULL');
      await client.query(
        `INSERT INTO users (user_id, full_name, email, phone, city, referral_code, sponsor_id, monoline_position, career_level, max_career_level, active_career_level, personal_volume_30d, group_volume_30d, active_direct_referrals_30d, activity_expires_at, is_active, is_locked, scan_credits, has_tax_company, tc_identity_no, assigned_leg, left_leg_volume, right_leg_volume, password_salt, password_hash, member_data, created_at, updated_at)
         SELECT user_id, full_name, email, phone, city, referral_code, sponsor_id, monoline_position, career_level, max_career_level, active_career_level, personal_volume_30d, group_volume_30d, active_direct_referrals_30d, activity_expires_at, is_active, is_locked, scan_credits, has_tax_company, tc_identity_no, assigned_leg, left_leg_volume, right_leg_volume, password_salt, password_hash, member_data, created_at, updated_at
         FROM jsonb_to_recordset($1::jsonb) AS x(user_id text, full_name text, email text, phone text, city text, referral_code text, sponsor_id text, monoline_position bigint, career_level integer, max_career_level integer, active_career_level integer, personal_volume_30d numeric, group_volume_30d numeric, active_direct_referrals_30d integer, activity_expires_at timestamptz, is_active boolean, is_locked boolean, scan_credits integer, has_tax_company boolean, tc_identity_no text, assigned_leg text, left_leg_volume numeric, right_leg_volume numeric, password_salt text, password_hash text, member_data jsonb, created_at timestamptz, updated_at timestamptz)
         ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name, email = EXCLUDED.email, phone = EXCLUDED.phone, city = EXCLUDED.city, referral_code = EXCLUDED.referral_code, sponsor_id = EXCLUDED.sponsor_id, monoline_position = EXCLUDED.monoline_position, career_level = EXCLUDED.career_level, max_career_level = EXCLUDED.max_career_level, active_career_level = EXCLUDED.active_career_level, personal_volume_30d = EXCLUDED.personal_volume_30d, group_volume_30d = EXCLUDED.group_volume_30d, active_direct_referrals_30d = EXCLUDED.active_direct_referrals_30d, activity_expires_at = EXCLUDED.activity_expires_at, is_active = EXCLUDED.is_active, is_locked = EXCLUDED.is_locked, scan_credits = EXCLUDED.scan_credits, has_tax_company = EXCLUDED.has_tax_company, tc_identity_no = EXCLUDED.tc_identity_no, assigned_leg = EXCLUDED.assigned_leg, left_leg_volume = EXCLUDED.left_leg_volume, right_leg_volume = EXCLUDED.right_leg_volume, password_salt = EXCLUDED.password_salt, password_hash = EXCLUDED.password_hash, member_data = EXCLUDED.member_data, updated_at = EXCLUDED.updated_at`,
        [JSON.stringify(userRows)]
      );
      await client.query(
        'UPDATE users SET is_active = FALSE, is_locked = TRUE WHERE NOT (user_id = ANY($1::text[]))',
        [members.map((member) => member.user_id)]
      );
      await client.query(
        `INSERT INTO wallets (user_id, balance, pending_balance, total_withdrawn, total_earned, unilevel_earnings, monoline_incentive_earnings, direct_sponsor_earnings, iban, iban_holder_name, bank_name, crypto_trc20, wallet_data)
         SELECT user_id, balance, pending_balance, total_withdrawn, total_earned, unilevel_earnings, monoline_incentive_earnings, direct_sponsor_earnings, iban, iban_holder_name, bank_name, crypto_trc20, wallet_data
         FROM jsonb_to_recordset($1::jsonb) AS x(user_id text, balance numeric, pending_balance numeric, total_withdrawn numeric, total_earned numeric, unilevel_earnings numeric, monoline_incentive_earnings numeric, direct_sponsor_earnings numeric, iban text, iban_holder_name text, bank_name text, crypto_trc20 text, wallet_data jsonb)
         ON CONFLICT (user_id) DO UPDATE SET balance = EXCLUDED.balance, pending_balance = EXCLUDED.pending_balance, total_withdrawn = EXCLUDED.total_withdrawn, total_earned = EXCLUDED.total_earned, unilevel_earnings = EXCLUDED.unilevel_earnings, monoline_incentive_earnings = EXCLUDED.monoline_incentive_earnings, direct_sponsor_earnings = EXCLUDED.direct_sponsor_earnings, iban = EXCLUDED.iban, iban_holder_name = EXCLUDED.iban_holder_name, bank_name = EXCLUDED.bank_name, crypto_trc20 = EXCLUDED.crypto_trc20, wallet_data = EXCLUDED.wallet_data`,
        [JSON.stringify(walletRows)]
      );
      await client.query(
        `INSERT INTO system_wallet (id, system_pool_balance, unclaimed_pool_balance, career_pool_balance)
         VALUES (1, $1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET system_pool_balance = EXCLUDED.system_pool_balance, unclaimed_pool_balance = EXCLUDED.unclaimed_pool_balance, career_pool_balance = EXCLUDED.career_pool_balance, updated_at = CURRENT_TIMESTAMP`,
        [systemWallet.system_pool_balance, systemWallet.unclaimed_pool_balance, systemCareerFundBalance]
      );
      await client.query(
        `INSERT INTO orders_log (order_id, user_id, package_id, amount, status, payment_method, created_at)
         SELECT order_id, user_id, package_id, amount, status, payment_method, created_at
         FROM jsonb_to_recordset($1::jsonb) AS x(order_id text, user_id text, package_id text, amount numeric, status text, payment_method text, created_at timestamptz)
         ON CONFLICT (order_id) DO UPDATE SET user_id = EXCLUDED.user_id, package_id = EXCLUDED.package_id, amount = EXCLUDED.amount, status = EXCLUDED.status, payment_method = EXCLUDED.payment_method`,
        [JSON.stringify(orderRows)]
      );
      await client.query(
        `INSERT INTO commission_logs (order_id, source_user_id, target_user_id, type, depth_level, amount, amount_usd, region, status, release_at, created_at)
         SELECT order_id, source_user_id, target_user_id, type, depth_level, amount, amount_usd, region, status, release_at, created_at
         FROM jsonb_to_recordset($1::jsonb) AS x(order_id text, source_user_id text, target_user_id text, type text, depth_level integer, amount numeric, amount_usd numeric, region text, status text, release_at timestamptz, created_at timestamptz)
         ON CONFLICT (order_id, type, (COALESCE(depth_level, 0)), (COALESCE(target_user_id, 'SYSTEM')))
         DO UPDATE SET source_user_id = EXCLUDED.source_user_id, target_user_id = EXCLUDED.target_user_id, amount = EXCLUDED.amount, amount_usd = EXCLUDED.amount_usd, region = EXCLUDED.region, status = EXCLUDED.status, release_at = EXCLUDED.release_at`,
        [JSON.stringify(commissionRows)]
      );
      await client.query(
        `INSERT INTO withdrawal_requests (request_id, user_id, amount, channel, iban, account_holder, bank_name, crypto_trc20, status, rejection_reason, decided_by, decided_at, created_at, withdrawal_data)
         SELECT request_id, user_id, amount, channel, iban, account_holder, bank_name, crypto_trc20, status, rejection_reason, decided_by, decided_at, created_at, withdrawal_data
         FROM jsonb_to_recordset($1::jsonb) AS x(request_id text, user_id text, amount numeric, channel text, iban text, account_holder text, bank_name text, crypto_trc20 text, status text, rejection_reason text, decided_by text, decided_at timestamptz, created_at timestamptz, withdrawal_data jsonb)
         ON CONFLICT (request_id) DO UPDATE SET amount = EXCLUDED.amount, channel = EXCLUDED.channel, iban = EXCLUDED.iban, account_holder = EXCLUDED.account_holder, bank_name = EXCLUDED.bank_name, crypto_trc20 = EXCLUDED.crypto_trc20, status = EXCLUDED.status, rejection_reason = EXCLUDED.rejection_reason, decided_by = EXCLUDED.decided_by, decided_at = EXCLUDED.decided_at, withdrawal_data = EXCLUDED.withdrawal_data`,
        [JSON.stringify(withdrawalRows)]
      );
      await client.query(
        `INSERT INTO expense_vouchers (voucher_number, user_id, gross_amount, withholding_tax, net_payout, xml_content, status, created_at, voucher_data)
         SELECT voucher_number, user_id, gross_amount, withholding_tax, net_payout, xml_content, status, created_at, voucher_data
         FROM jsonb_to_recordset($1::jsonb) AS x(voucher_number text, user_id text, gross_amount numeric, withholding_tax numeric, net_payout numeric, xml_content text, status text, created_at timestamptz, voucher_data jsonb)
         ON CONFLICT (voucher_number) DO UPDATE SET user_id = EXCLUDED.user_id, gross_amount = EXCLUDED.gross_amount, withholding_tax = EXCLUDED.withholding_tax, net_payout = EXCLUDED.net_payout, xml_content = EXCLUDED.xml_content, status = EXCLUDED.status, voucher_data = EXCLUDED.voucher_data`,
        [JSON.stringify(voucherRows)]
      );
      await client.query(
        `INSERT INTO payout_batches (id, bank_code, total_amount, total_items, file_content, status, created_at, batch_data)
         SELECT id, bank_code, total_amount, total_items, file_content, status, created_at, batch_data
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, bank_code text, total_amount numeric, total_items integer, file_content text, status text, created_at timestamptz, batch_data jsonb)
         ON CONFLICT (id) DO UPDATE SET bank_code = EXCLUDED.bank_code, total_amount = EXCLUDED.total_amount, total_items = EXCLUDED.total_items, status = EXCLUDED.status, batch_data = EXCLUDED.batch_data`,
        [JSON.stringify(payoutBatchRows)]
      );
      await client.query(
        `INSERT INTO payout_batch_items (batch_id, voucher_id, commission_id, dealer_user_id, dealer_name, iban, gross_amount, withholding_amount, net_amount, status, wallet_tx_id, created_at, item_data)
         SELECT batch_id, voucher_id, commission_id, dealer_user_id, dealer_name, iban, gross_amount, withholding_amount, net_amount, status, wallet_tx_id, created_at, item_data
         FROM jsonb_to_recordset($1::jsonb) AS x(batch_id text, voucher_id text, commission_id text, dealer_user_id text, dealer_name text, iban text, gross_amount numeric, withholding_amount numeric, net_amount numeric, status text, wallet_tx_id text, created_at timestamptz, item_data jsonb)
         ON CONFLICT (batch_id, voucher_id) DO UPDATE SET commission_id = EXCLUDED.commission_id, dealer_user_id = EXCLUDED.dealer_user_id, dealer_name = EXCLUDED.dealer_name, iban = EXCLUDED.iban, gross_amount = EXCLUDED.gross_amount, withholding_amount = EXCLUDED.withholding_amount, net_amount = EXCLUDED.net_amount, status = EXCLUDED.status, wallet_tx_id = EXCLUDED.wallet_tx_id, item_data = EXCLUDED.item_data`,
        [JSON.stringify(payoutBatchItemRows)]
      );
      await client.query(
        `INSERT INTO journal_entries (voucher_number, entry_type, user_id, debit, credit, currency, description, created_at, entry_data)
         SELECT voucher_number, entry_type, user_id, debit, credit, currency, description, created_at, entry_data
         FROM jsonb_to_recordset($1::jsonb) AS x(voucher_number text, entry_type text, user_id text, debit numeric, credit numeric, currency text, description text, created_at timestamptz, entry_data jsonb)
         ON CONFLICT (voucher_number) DO UPDATE SET entry_type = EXCLUDED.entry_type, user_id = EXCLUDED.user_id, debit = EXCLUDED.debit, credit = EXCLUDED.credit, currency = EXCLUDED.currency, description = EXCLUDED.description, entry_data = EXCLUDED.entry_data`,
        [JSON.stringify(journalRows)]
      );
      await client.query(
        `INSERT INTO accounting_events (source_event_id, event_type, accounting_status, tax_status, invoice_status, amount, currency, created_at, event_data)
         SELECT source_event_id, event_type, accounting_status, tax_status, invoice_status, amount, currency, created_at, event_data
         FROM jsonb_to_recordset($1::jsonb) AS x(source_event_id text, event_type text, accounting_status text, tax_status text, invoice_status text, amount numeric, currency text, created_at timestamptz, event_data jsonb)
         ON CONFLICT (source_event_id) DO UPDATE SET event_type = EXCLUDED.event_type, accounting_status = EXCLUDED.accounting_status, tax_status = EXCLUDED.tax_status, invoice_status = EXCLUDED.invoice_status, amount = EXCLUDED.amount, currency = EXCLUDED.currency, event_data = EXCLUDED.event_data`,
        [JSON.stringify(accountingEvents)]
      );
      await client.query(
        `INSERT INTO application_state (state_key, payload, updated_at)
         VALUES ('main', $1::jsonb, CURRENT_TIMESTAMP)
         ON CONFLICT (state_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = CURRENT_TIMESTAMP`,
        [JSON.stringify(snapshot)]
      );
  };
  const nextWrite = statePersistPromise.then(() =>
    transactionClient ? writeState(transactionClient) : withTransaction(writeState)
  );
  statePersistPromise = nextWrite.catch(() => {});
  return nextWrite;
}

async function queryMembersFromPostgres(): Promise<MonolineMember[]> {
  const result = await pgQuery(
    `SELECT u.*, w.wallet_data, w.balance, w.pending_balance, w.total_withdrawn, w.total_earned
     FROM users u
     LEFT JOIN wallets w ON w.user_id = u.user_id
     ORDER BY u.monoline_position ASC`
  );

  return (result?.rows || []).map((row: any, index: number) => {
    const storedMember = row.member_data && typeof row.member_data === 'object' ? row.member_data : {};
    const storedWallets = row.wallet_data && typeof row.wallet_data === 'object' ? row.wallet_data : {};
    const lineId = Number(row.monoline_position) || index + 1;
    const wallets = Object.keys(storedWallets).length
      ? { ...(storedMember.wallets || {}), ...storedWallets }
      : {
          ...(storedMember.wallets || {}),
          wallet_domestic_usd: Number(row.balance) || 0,
          pending_domestic_usd: Number(row.pending_balance) || 0,
          total_withdrawn: Number(row.total_withdrawn) || 0,
          total_earnings: Number(row.total_earned) || 0,
        };

    return {
      ...storedMember,
      id: lineId,
      user_id: row.user_id,
      global_line_id: lineId,
      ref_code: row.referral_code,
      full_name: row.full_name,
      email: row.email,
      phone: row.phone || '',
      city: row.city || 'İstanbul',
      joined_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
      sponsor_id: row.sponsor_id,
      highest_package_id: storedMember.highest_package_id || 'PKG_ALTIN_PRO',
      session_credits: Number(row.scan_credits) || 0,
      personal_volume: Number(row.personal_volume_30d) || 0,
      group_volume: Number(row.group_volume_30d) || 0,
      active_direct_referrals: Number(row.active_direct_referrals_30d) || 0,
      career_level: Number(row.career_level) || 1,
      max_career_level: Number(row.max_career_level) || 1,
      active_career_level: Number(row.active_career_level) || 1,
      wallets,
      is_active: row.is_active !== false,
      is_locked: Boolean(row.is_locked),
      activity_expires_at: row.activity_expires_at ? new Date(row.activity_expires_at).toISOString() : null,
      has_tax_company: Boolean(row.has_tax_company),
      tc_identity_no: row.tc_identity_no || '',
      assigned_leg: row.assigned_leg || 'AUTO',
      left_leg_volume: Number(row.left_leg_volume) || 0,
      right_leg_volume: Number(row.right_leg_volume) || 0,
    } as MonolineMember;
  });
}

async function hydrateApplicationState() {
  const stored = await readApplicationState();
  if (!stored || typeof stored !== 'object') return false;
  const state = stored as Record<string, any>;
  applyPersistentState(state);
  if (state.v2ArchitectureConfig) {
    applyV2ArchitectureConfig(state.v2ArchitectureConfig);
  }
  return true;
}

function captureRollbackState(): Record<string, any> {
  return JSON.parse(JSON.stringify(buildPersistentState()));
}

function applyPersistentState(state: Record<string, any>) {
  const arrays: Record<string, (value: any[]) => void> = {
    activityLogs: (value) => (activityLogs = value),
    members: (value) => (members = value),
    careerTiers: (value) => (careerTiers = value),
    adminAuditLogs: (value) => (adminAuditLogs = value),
    transactions: (value) => (transactions = value),
    commissionLogs: (value) => (commissionLogs = value),
    ordersLog: (value) => (ordersLog = value),
    unclaimedCommissions: (value) => (unclaimedCommissions = value),
    queueJobs: (value) => (queueJobs = value),
    withdrawalRequests: (value) => (withdrawalRequests = value),
    taxRefundInvoices: (value) => (taxRefundInvoices = value),
    feedbackTickets: (value) => (feedbackTickets = value),
    userRewardsLog: (value) => (userRewardsLog = value),
    notificationOutbox: (value) => (notificationOutbox = value),
    fomoCountdownAlerts: (value) => (fomoCountdownAlerts = value),
    p2pTransfers: (value) => (p2pTransfers = value),
    walletTransactions: (value) => (walletTransactions = value),
    activationVouchers: (value) => (activationVouchers = value),
    fraudAlerts: (value) => (fraudAlerts = value),
    webhookLogs: (value) => (webhookLogs = value),
    cronLogs: (value) => (cronLogs = value),
    poolDistributions: (value) => (poolDistributions = value),
    expenseVouchers: (value) => (expenseVouchers = value),
    payoutBatches: (value) => (payoutBatches = value),
    payoutBatchItems: (value) => (payoutBatchItems = value),
    accountingEvents: (value) => (accountingEvents = value),
    journalEntries: (value) => (journalEntries = value),
    ipActivityEvents: (value) => (ipActivityEvents = value),
  };
  for (const [key, assign] of Object.entries(arrays)) {
    if (Array.isArray(state[key])) assign(state[key]);
  }
  if (state.ethicsGuidelinesContent) ethicsGuidelinesContent = state.ethicsGuidelinesContent;
  if (state.systemWallet) systemWallet = state.systemWallet;
  if (state.distributionParams) applyDistributionParams(state.distributionParams);
  if (state.activeBusinessRules) Object.assign(activeBusinessRules, state.activeBusinessRules);
  if (Array.isArray(state.memberCredentials)) {
    memberCredentials.clear();
    state.memberCredentials.forEach(([userId, credentials]: [string, { salt: string; hash: string }]) =>
      memberCredentials.set(userId, credentials)
    );
  }
  if (Array.isArray(state.creditsOwnedByServer)) {
    creditsOwnedByServer.clear();
    state.creditsOwnedByServer.forEach((userId: string) => creditsOwnedByServer.add(userId));
  }
  if (Array.isArray(state.sharedDocuments)) {
    sharedDocuments.clear();
    state.sharedDocuments.forEach(([id, document]: [string, any]) =>
      sharedDocuments.set(id, { ...document, data: Buffer.from(document.data, 'base64') })
    );
  }
  if (Array.isArray(state.processedOrderIds)) processedOrderIds = new Set(state.processedOrderIds);
  if (Array.isArray(state.processedEventIdempotencyKeys)) {
    processedEventIdempotencyKeys.clear();
    state.processedEventIdempotencyKeys.forEach((key: string) => processedEventIdempotencyKeys.add(key));
  }
  if (typeof state.nextAdminAuditLogId === 'number') nextAdminAuditLogId = state.nextAdminAuditLogId;
  const businessValues = state.businessRuleValues || {};
  CLAWBACK_PROTECTION_DAYS = businessValues.CLAWBACK_PROTECTION_DAYS ?? CLAWBACK_PROTECTION_DAYS;
  SYSTEM_FUND_PERCENT = businessValues.SYSTEM_FUND_PERCENT ?? SYSTEM_FUND_PERCENT;
  DIRECT_SPONSOR_PERCENT = businessValues.DIRECT_SPONSOR_PERCENT ?? DIRECT_SPONSOR_PERCENT;
  UNILEVEL_DEPTH_PERCENTAGES = businessValues.UNILEVEL_DEPTH_PERCENTAGES || UNILEVEL_DEPTH_PERCENTAGES;
  MONOLINE_INCENTIVE_PERCENTAGES = businessValues.MONOLINE_INCENTIVE_PERCENTAGES || MONOLINE_INCENTIVE_PERCENTAGES;
  MONOLINE_DEPTH_PERCENTAGES = businessValues.MONOLINE_DEPTH_PERCENTAGES || MONOLINE_DEPTH_PERCENTAGES;
  const counters = [
    'nextTaxRefundId', 'nextTicketNumber', 'idempotentBlockedCount', 'systemCareerFundBalance',
    'systemCareerFundCumulative', 'enforceCareerDepthLock', 'nextCommissionLogId',
    'nextUnclaimedCommissionId', 'nextWithdrawalId', 'nextActivityLogId', 'nextRewardLogId',
    'nextNotificationId', 'nextFraudAlertId', 'nextFomoAlertId', 'nextP2PTransferId',
    'nextWalletTransactionId', 'nextVoucherId', 'nextVoucherSequence', 'nextPayoutBatchSequence',
    'nextJournalEntryId',
  ];
  const targets: Record<string, (value: any) => void> = {
    nextTaxRefundId: (value) => (nextTaxRefundId = value),
    nextTicketNumber: (value) => (nextTicketNumber = value),
    idempotentBlockedCount: (value) => (idempotentBlockedCount = value),
    systemCareerFundBalance: (value) => (systemCareerFundBalance = value),
    systemCareerFundCumulative: (value) => (systemCareerFundCumulative = value),
    enforceCareerDepthLock: (value) => (enforceCareerDepthLock = value),
    nextCommissionLogId: (value) => (nextCommissionLogId = value),
    nextUnclaimedCommissionId: (value) => (nextUnclaimedCommissionId = value),
    nextWithdrawalId: (value) => (nextWithdrawalId = value),
    nextActivityLogId: (value) => (nextActivityLogId = value),
    nextRewardLogId: (value) => (nextRewardLogId = value),
    nextNotificationId: (value) => (nextNotificationId = value),
    nextFraudAlertId: (value) => (nextFraudAlertId = value),
    nextFomoAlertId: (value) => (nextFomoAlertId = value),
    nextP2PTransferId: (value) => (nextP2PTransferId = value),
    nextWalletTransactionId: (value) => (nextWalletTransactionId = value),
    nextVoucherId: (value) => (nextVoucherId = value),
    nextVoucherSequence: (value) => (nextVoucherSequence = value),
    nextPayoutBatchSequence: (value) => (nextPayoutBatchSequence = value),
    nextJournalEntryId: (value) => (nextJournalEntryId = value),
  };
  counters.forEach((key) => {
    if (state[key] !== undefined) targets[key](state[key]);
  });
}

function enqueueNotification(params: {
  member: MonolineMember;
  channel?: 'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH';
  trigger_type: NotificationOutboxRecord['trigger_type'];
  order_amount?: number;
  commission_amount?: number;
  buyer_name?: string;
  message: string;
}): NotificationOutboxRecord {
  const rec: NotificationOutboxRecord = {
    id: nextNotificationId++,
    user_id: params.member.id,
    external_user_id: params.member.user_id,
    user_full_name: params.member.full_name,
    channel: params.channel || 'WHATSAPP',
    trigger_type: params.trigger_type,
    order_amount: params.order_amount,
    commission_amount: params.commission_amount,
    buyer_name: params.buyer_name,
    message: params.message,
    status: 'SENT',
    created_at: new Date().toISOString(),
  };
  notificationOutbox.unshift(rec);
  return rec;
}

function awardRankUpGiftIfNeeded(member: MonolineMember, newCareerLevel: number) {
  if (newCareerLevel < 2) return;
  for (let lvl = 2; lvl <= newCareerLevel; lvl++) {
    const alreadyAwarded = userRewardsLog.some(
      (r) => r.user_id === member.id && r.reward_type === 'RANK_UP_GIFT' && r.career_level === lvl
    );
    if (!alreadyAwarded && RANK_UP_REWARDS_BY_CAREER[lvl]) {
      const rewardDef = RANK_UP_REWARDS_BY_CAREER[lvl];
      const tierTitle = careerTiers.find((t) => t.level === lvl)?.title || `${lvl}. Kariyer`;
      const rewardRec: UserRewardLogRecord = {
        id: nextRewardLogId++,
        user_id: member.id,
        external_user_id: member.user_id,
        user_full_name: member.full_name,
        career_level: lvl,
        career_title: tierTitle,
        reward_type: 'RANK_UP_GIFT',
        reward_description: rewardDef.description,
        cash_value: rewardDef.cash_value,
        is_delivered: false,
        earned_at: new Date().toISOString(),
      };
      userRewardsLog.unshift(rewardRec);

      enqueueNotification({
        member,
        channel: 'WHATSAPP',
        trigger_type: 'RANK_UP_REWARD',
        message: `Tebrikler ${member.full_name}! İlk kez ${lvl}. Kariyer (${tierTitle}) unvanına ulaştınız! Tek seferlik "${rewardDef.description}" (${rewardDef.cash_value.toLocaleString('tr-TR')} $ değerinde) ödülünüz user_rewards_log tablosuna tanımlandı.`,
      });
    }
  }
}


let activityLogs: ActivityLogRecord[] = [];


function createFutureExpiryIso(): string {
  return new Date(Date.now() + ACTIVITY_PERIOD_DAYS * 86400000).toISOString();
}

function isActivityValid(member: MonolineMember): boolean {
  if (!member.is_active || !member.activity_expires_at) return false;
  return new Date(member.activity_expires_at).getTime() > Date.now();
}

function logActivityEvent(params: {
  member: MonolineMember;
  action_type: ActivityLogRecord['action_type'];
  previous_expires_at: string | null;
  new_expires_at: string | null;
  description: string;
}) {
  activityLogs.unshift({
    id: nextActivityLogId++,
    user_id: params.member.id,
    external_user_id: params.member.user_id,
    user_full_name: params.member.full_name,
    action_type: params.action_type,
    previous_expires_at: params.previous_expires_at,
    new_expires_at: params.new_expires_at,
    is_active_after: params.member.is_active,
    description: params.description,
    created_at: new Date().toISOString(),
  });
}


// Otomatik Süresi Dolan Hesapları Tespit Eden Cron Job Fonksiyonu
function checkAndExpireAccountsCron(
  triggerType: 'ACTIVITY_EXPIRY_CRON' | 'MANUAL_ADMIN' | 'NIGHTLY_CRON' = 'ACTIVITY_EXPIRY_CRON'
): Array<{ user_id: string; full_name: string; expired_at: string }> {
  const nowMs = Date.now();
  const deactivated: Array<{ user_id: string; full_name: string; expired_at: string }> = [];

  for (const member of members) {
    if (!member.activity_expires_at) {
      member.activity_expires_at = createFutureExpiryIso();
    }
    const expMs = new Date(member.activity_expires_at).getTime();
    if (!isNaN(expMs) && expMs <= nowMs && member.is_active) {
      const prevExp = member.activity_expires_at;
      member.is_active = false;
      deactivated.push({
        user_id: member.user_id,
        full_name: member.full_name,
        expired_at: prevExp,
      });
      const expiredText = `Aktiflik süresi (${new Date(prevExp).toLocaleString('tr-TR')}) dolduğu için hesap pasife (is_active = false) alındı.`;
      logActivityEvent({
        member,
        action_type: 'CRON_EXPIRED_DEACTIVATED',
        previous_expires_at: prevExp,
        new_expires_at: prevExp,
        description: `${triggerType}: ${expiredText}`,
      });
    }
  }

  if (triggerType !== 'ACTIVITY_EXPIRY_CRON' || deactivated.length > 0) {
    cronLogs.unshift({
      id: `CRON-ACT-${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 90 + 10)}`,
      trigger_type: triggerType,
      evaluated_users_count: members.length,
      upgrades_count: 0,
      deactivated_count: deactivated.length,
      upgrades: [],
      deactivated_users: deactivated,
      executed_at: new Date().toISOString(),
    });
  }

  return deactivated;
}

// V2.0: Hareketli 30 Günlük Ciro (Rolling 30-Day PGV) Hesaplama Motoru
function recalculateRolling30DayVolumes() {
  const cutoffMs = Date.now() - 30 * 86400000;
  const rollingPersonalByUser = new Map<string, number>();

  for (const m of members) {
    rollingPersonalByUser.set(m.user_id, 0);
  }

  for (const tx of transactions) {
    if (tx.clawback_status === 'REFUNDED') continue;
    const txMs = new Date(tx.timestamp).getTime();
    if (!isNaN(txMs) && txMs >= cutoffMs) {
      const prev = rollingPersonalByUser.get(tx.buyer_user_id) || 0;
      rollingPersonalByUser.set(tx.buyer_user_id, roundCurrency(prev + tx.order_amount));
    }
  }

  for (const m of members) {
    const txVol30d = rollingPersonalByUser.get(m.user_id) || 0;
    // Strict 30-day rolling volume based on transaction timestamps
    const rPers = txVol30d;
    m.rolling_30d_personal_volume = rPers;
    m.personal_volume_30d = rPers;
  }

  // Her üye için son 30 gündeki Unilevel Sponsor Ağacı Cirosunu (WITH RECURSIVE uplines -> group_volume_30d) hesapla
  for (const m of members) {
    const visited = new Set<string>([m.user_id]);
    const queue = members.filter(
      (c) => c.sponsor_id === m.user_id || c.sponsor_db_id === m.id
    );
    for (const c of queue) visited.add(c.user_id);

    let unilevelRollingVol = 0;
    while (queue.length > 0) {
      const curr = queue.shift()!;
      unilevelRollingVol = roundCurrency(
        unilevelRollingVol + (curr.personal_volume_30d ?? 0)
      );
      const subs = members.filter(
        (sub) =>
          (sub.sponsor_id === curr.user_id || sub.sponsor_db_id === curr.id) &&
          !visited.has(sub.user_id)
      );
      for (const s of subs) {
        visited.add(s.user_id);
        queue.push(s);
      }
    }

    m.rolling_30d_pgv = unilevelRollingVol;
    m.group_volume_30d = unilevelRollingVol;
    m.monoline_position = m.global_line_id;
  }
}

// Section 3: Kariyer Güncelleme Tetikleyicisi (V2.0 Dynamic Career Engine)
// max_career_level (Profilde Kalan En Yüksek Unvan) vs active_career_level (Dönemsel Hak Ediş Yetkisi)
function evaluateMemberCareer(
  member: MonolineMember,
  allMembers: MonolineMember[]
): {
  level: number;
  title: string;
  unlockedDepth: number;
  activeDirects: number;
  rolling30dPgv: number;
} {
  const orgEval = evaluateMemberOrganizationMetrics(
    member,
    allMembers,
    careerTiers,
    v2ArchitectureConfig.use_rolling_30d_pgv
  );
  const activeDirects = orgEval.activeDirectsCount;

  if (
    member.manual_career_override !== null &&
    member.manual_career_override >= 1 &&
    member.manual_career_override <= 7
  ) {
    const manualTier = careerTiers.find((t) => t.level === member.manual_career_override);
    if (manualTier) {
      return {
        level: manualTier.level,
        title: manualTier.title,
        unlockedDepth: manualTier.unlockedDepth,
        activeDirects,
        rolling30dPgv: orgEval.effectiveGroupVolume,
      };
    }
  }

  // Default starting career level is 1: Emmâre (1. Derinlik kilidi açık)
  let matchedLevel = 1;
  let matchedTitle = careerTiers[0]?.title || 'Emmâre';
  let unlockedDepth = careerTiers[0]?.unlockedDepth || 1;

  for (const tier of careerTiers) {
    if (tier.level === 1) continue;
    const check = orgEval.tierChecks.find((c) => c.level === tier.level);
    if (!check) continue;

    const qualifies =
      tier.enforceStrictOrganizationRules !== false
        ? check.allStrictCriteriaMet
        : check.personalOk && check.directsOk;

    if (qualifies) {
      matchedLevel = tier.level;
      matchedTitle = tier.title;
      unlockedDepth = tier.unlockedDepth;
    }
  }

  return {
    level: matchedLevel,
    title: matchedTitle,
    unlockedDepth,
    activeDirects,
    rolling30dPgv: orgEval.effectiveGroupVolume,
  };
}

function recalculateAllCareers(
  triggerType:
    | 'NIGHTLY_CRON'
    | 'POST_COMMISSION_EVENT'
    | 'MANUAL_ADMIN'
    | 'RESTORE_DATA' = 'POST_COMMISSION_EVENT'
): Array<{
  user_id: string;
  full_name: string;
  old_level: number;
  old_title: string;
  new_level: number;
  new_title: string;
}> {
  recalculateRolling30DayVolumes();

  const initialLevels = new Map<string, { level: number; title: string; maxLevel: number }>();
  for (const m of members) {
    initialLevels.set(m.user_id, {
      level: m.active_career_level || m.career_level,
      title: m.active_career_title || m.career_title,
      maxLevel: m.max_career_level || m.career_level || 1,
    });
  }

  // Multi-pass (7 passes for 7 career tiers) bottom-up evaluation so downline career promotions immediately qualify upline leaders
  const reverseOrdered = [...members].sort((a, b) => b.global_line_id - a.global_line_id);
  for (let pass = 0; pass < 7; pass++) {
    for (const member of reverseOrdered) {
      const evalResult = evaluateMemberCareer(member, members);
      member.active_direct_referrals = evalResult.activeDirects;
      member.active_direct_referrals_30d = evalResult.activeDirects;
      member.rolling_30d_pgv = evalResult.rolling30dPgv;
      member.group_volume_30d = evalResult.rolling30dPgv;
      member.personal_volume_30d =
        member.rolling_30d_personal_volume ?? member.personal_volume ?? 0;
      member.monoline_position = member.global_line_id;

      // V2.0 Dynamic Career Status:
      // active_career_level: O ayki / son 30 günlük performansa göre belirlenen dönemsel hak ediş yetkisi
      // max_career_level: Üyenin ulaştığı en yüksek kariyer unvanı (profilde kalır)
      const prevMaxLevel = member.max_career_level || member.career_level || 1;
      const newMaxLevel = Math.max(prevMaxLevel, evalResult.level);
      const newMaxTier = careerTiers.find((t) => t.level === newMaxLevel) || careerTiers[0];

      const manualTier = careerTiers.find((tier) => tier.level === member.manual_career_override);
      const assignedLevel = manualTier?.level ?? newMaxLevel;
      const assignedTier = manualTier ?? newMaxTier;
      const periodicActiveLevel = member.is_active ? assignedLevel : 1;
      const periodicActiveTier =
        careerTiers.find((t) => t.level === periodicActiveLevel) || careerTiers[0];

      member.max_career_level = newMaxLevel;
      member.max_career_title = newMaxTier.title;
      member.active_career_level = periodicActiveLevel;
      member.active_career_title = periodicActiveTier.title;

      const effectiveLevel = v2ArchitectureConfig.use_dynamic_active_career
        ? periodicActiveLevel
        : assignedLevel;
      const effectiveTier = careerTiers.find((t) => t.level === effectiveLevel) || careerTiers[0];

      member.career_level = assignedLevel;
      member.career_title = assignedTier.title;
      member.unlocked_depth = member.is_active ? effectiveTier.unlockedDepth : 0;
      member.daily_withdrawal_limit = DAILY_WITHDRAWAL_LIMITS_BY_CAREER[effectiveLevel] || 5000;

      // V2.0 Dynamic Pool Split Engine Puan Hesaplaması (Liderlik Seviyesi Ağırlığı + Son 30 Günlük PGV Katkısı)
      if (member.is_active && !member.is_locked) {
        const tierWeight = effectiveLevel * effectiveLevel * 10;
        const volumePoints = Math.floor((member.rolling_30d_pgv || 0) / 5000);
        const directPoints = (member.active_direct_referrals || 0) * 5;
        member.pool_leadership_points = Math.max(10, tierWeight + volumePoints + directPoints);
      } else {
        member.pool_leadership_points = 0;
      }
    }
  }

  // Trigger Rank-Up Gifts after all 7 passes have converged
  for (const member of members) {
    const currMax = member.max_career_level || member.career_level || 1;
    if (currMax >= 2) {
      awardRankUpGiftIfNeeded(member, currMax);
    }

  }

  const upgrades: Array<{
    user_id: string;
    full_name: string;
    old_level: number;
    old_title: string;
    new_level: number;
    new_title: string;
  }> = [];

  for (const member of members) {
    const prev = initialLevels.get(member.user_id);
    if (prev && member.career_level > prev.level) {
      upgrades.push({
        user_id: member.user_id,
        full_name: member.full_name,
        old_level: prev.level,
        old_title: prev.title,
        new_level: member.career_level,
        new_title: member.career_title,
      });
    }
  }

  if (triggerType !== 'POST_COMMISSION_EVENT' || upgrades.length > 0) {
    cronLogs.unshift({
      id: `CRON-${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 90 + 10)}`,
      trigger_type: triggerType,
      evaluated_users_count: members.length,
      upgrades_count: upgrades.length,
      upgrades,
      executed_at: new Date().toISOString(),
    });
  }

  return upgrades;
}

function syncMemberCareerToPostgres(member: MonolineMember) {
  if (!getIsPostgresAvailable()) return;

  const careerData = {
    career_title: member.career_title,
    max_career_title: member.max_career_title,
    active_career_title: member.active_career_title,
    manual_career_override: member.manual_career_override,
    unlocked_depth: member.unlocked_depth,
    daily_withdrawal_limit: member.daily_withdrawal_limit,
  };
  pgQuery(
    `UPDATE users SET career_level = $1, max_career_level = $2, active_career_level = $3,
       member_data = COALESCE(member_data, '{}'::jsonb) || $4::jsonb WHERE user_id = $5`,
    [member.career_level, member.max_career_level, member.active_career_level, JSON.stringify(careerData), member.user_id]
  ).catch((err: any) => console.warn('[Postgres career sync notice]:', err.message));
}

function toUsdForRegion(baseAmount: number, region: MemberRegion): number {
  if (region === 'INTERNATIONAL') return roundCurrency(baseAmount);
  if (baseAmount === 0) return 0;
  if (!(usdTryRate > 0)) {
    throw new Error('Sabit USD kuru tanımlı değil. Yurt içi komisyon işlenemez.');
  }
  return convertTryToUsd(baseAmount, usdTryRate);
}

function resolveLogRegionalUsd(
  log: { region?: MemberRegion; amount: number; amount_usd?: number },
  member: MonolineMember
) {
  const region = log.region ?? resolveMemberRegion(member.country_code);
  const usd = log.amount_usd ?? toUsdForRegion(log.amount, region);
  return { region, usd };
}

function releaseRegionalPendingUsd(member: MonolineMember, region: MemberRegion, usdAmount: number) {
  const pendingKey = getRegionPendingKey(region);
  const walletKey = getRegionWalletKey(region);
  const deduct = Math.min(member.wallets[pendingKey] || 0, usdAmount);
  member.wallets[pendingKey] = Math.max(0, roundCurrency((member.wallets[pendingKey] || 0) - deduct));
  member.wallets[walletKey] = roundCurrency((member.wallets[walletKey] || 0) + usdAmount);
}

const MIN_WITHDRAWAL_USD = 50;
const WITHDRAWAL_TAX_RATE = 0.2;

function creditMemberRegionalUsd(
  member: MonolineMember,
  usdAmount: number,
  region: MemberRegion = resolveMemberRegion(member.country_code)
) {
  const key = getRegionWalletKey(region);
  member.wallets[key] = roundCurrency((member.wallets[key] || 0) + usdAmount);
}

function debitMemberRegionalUsd(
  member: MonolineMember,
  usdAmount: number,
  region: MemberRegion = resolveMemberRegion(member.country_code)
) {
  const key = getRegionWalletKey(region);
  const current = member.wallets[key] || 0;
  if (usdAmount > current) {
    throw new Error(`Yetersiz bölgesel USD bakiyesi (Mevcut: $${current.toFixed(2)}).`);
  }
  member.wallets[key] = roundCurrency(current - usdAmount);
}

function chargeActivationRenewal(member: MonolineMember, timestamp: string, orderPrefix: string) {
  const cost = roundCurrency(getActivationOrderAmount(member.user_id));
  const balanceBefore = getMemberRegionalUsdBalance(member);
  if (balanceBefore < cost) {
    const error: any = new Error(
      `Bölgesel USD bakiyesi yetersiz (Mevcut: $${balanceBefore.toFixed(2)}; gereken: $${cost.toFixed(2)}).`
    );
    error.statusCode = 422;
    error.code = 'INSUFFICIENT_WALLET_BALANCE';
    throw error;
  }
  const orderId = `${orderPrefix}-${member.global_line_id}-${Date.now().toString().slice(-6)}`;
  const tx = processOrderCommission({
    user_id: member.user_id,
    order_id: orderId,
    order_amount: cost,
    package_id: 'ACTIVATION',
    order_type: 'ACTIVATION',
    payment_method: 'WALLET_BALANCE',
    timestamp,
  });
  debitMemberRegionalUsd(member, cost);
  walletTransactions.unshift({
    id: nextWalletTransactionId++,
    transaction_id: `WLT-${randomBytes(10).toString('hex').toUpperCase()}`,
    user_id: member.id,
    external_user_id: member.user_id,
    user_full_name: member.full_name,
    transaction_type: 'PACKAGE_PURCHASE_WALLET',
    request_id: orderId,
    direction: 'DEBIT',
    amount: cost,
    balance_before: balanceBefore,
    balance_after: getMemberRegionalUsdBalance(member),
    order_id: orderId,
    related_user_id: member.user_id,
    package_id: 'ACTIVATION',
    description: `30 Günlük Süre Uzatma Paketi · $${cost.toFixed(2)} · aktiflik +${ACTIVITY_PERIOD_DAYS} gün`,
    status: 'COMPLETED',
    created_at: timestamp,
  });
  return tx;
}

function usdToTry(usdAmount: number): number {
  if (!(usdTryRate > 0)) {
    throw new Error('Sabit USD kuru tanımlı değil. $ karşılığı hesaplanamıyor.');
  }
  return roundCurrency(usdAmount * usdTryRate);
}

type CommissionWalletType =
  | 'SPONSOR'
  | 'UNILEVEL_COMMISSION'
  | 'MONOLINE_INCENTIVE'
  | 'MONOLINE_DEPTH'
  | 'CAREER_POOL'
  | 'UNILEVEL_INFINITY'
  | 'MATCHING_BONUS';

function adjustCommissionCounters(
  member: MonolineMember,
  walletType: CommissionWalletType,
  delta: number
) {
  const wallets = member.wallets;
  const bump = (current: number | undefined, change: number) =>
    Math.max(0, roundCurrency((current || 0) + change));
  if (walletType === 'SPONSOR') {
    wallets.sponsor_wallet = bump(wallets.sponsor_wallet, delta);
  } else if (walletType === 'UNILEVEL_COMMISSION') {
    wallets.unilevel_wallet = bump(wallets.unilevel_wallet, delta);
    wallets.monoline_wallet = bump(wallets.monoline_wallet, delta);
  } else if (walletType === 'MONOLINE_INCENTIVE') {
    wallets.monoline_incentive_wallet = bump(wallets.monoline_incentive_wallet, delta);
    wallets.monoline_wallet = bump(wallets.monoline_wallet, delta);
  } else if (walletType === 'MONOLINE_DEPTH') {
    wallets.monoline_wallet = bump(wallets.monoline_wallet, delta);
  } else if (walletType === 'UNILEVEL_INFINITY') {
    wallets.infinity_wallet = bump(wallets.infinity_wallet, delta);
    wallets.monoline_wallet = bump(wallets.monoline_wallet, delta);
  } else if (walletType === 'MATCHING_BONUS') {
    wallets.matching_wallet = bump(wallets.matching_wallet, delta);
    wallets.career_pool_wallet = bump(wallets.career_pool_wallet, delta);
  } else {
    wallets.career_pool_wallet = bump(wallets.career_pool_wallet, delta);
  }
}

function creditMemberWallet(
  member: MonolineMember,
  walletType: CommissionWalletType,
  amount: number,
  usePendingClawback = false,
  region: MemberRegion = resolveMemberRegion(member.country_code)
) {
  const usdAmount = toUsdForRegion(amount, region);
  adjustCommissionCounters(member, walletType, amount);
  member.wallets.total_earnings = roundCurrency(member.wallets.total_earnings + amount);

  // 14 günlük cayma koruması: usePendingClawback ise komisyon bölgesel bekleyen USD'ye yazılır.
  const regionalKey = usePendingClawback ? getRegionPendingKey(region) : getRegionWalletKey(region);
  member.wallets[regionalKey] = roundCurrency((member.wallets[regionalKey] || 0) + usdAmount);
  return usdAmount;
}

function addSystemPoolBalance(amount: number) {
  systemCareerFundBalance = roundCurrency(systemCareerFundBalance + amount);
  systemCareerFundCumulative = roundCurrency(systemCareerFundCumulative + amount);
  if (systemWallet) {
    systemWallet.system_pool_balance = systemCareerFundBalance;
    systemWallet.updated_at = new Date().toISOString();
  }
  // Sync wallets.system_fund_balance on the root/company account (#1)
  if (members[0]) {
    members[0].wallets.system_fund_balance = systemCareerFundBalance;
  }
}

// Section 3B: logComm(client, orderId, sourceId, targetId, type, depth, amount, status, releaseAt)
// INSERT INTO commission_logs (order_id, source_user_id, target_user_id, type, depth_level, amount, status, release_at)
// VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
function logComm(
  orderId: string,
  sourceMember: MonolineMember,
  targetMember: MonolineMember | null,
  type:
    | 'SPONSOR'
    | 'UNILEVEL_COMMISSION'
    | 'MONOLINE_INCENTIVE'
    | 'MONOLINE_DEPTH'
    | 'SYSTEM_POOL'
    | 'UNILEVEL_INFINITY'
    | 'MATCHING_BONUS',
  depth: number | null,
  amount: number,
  status: CommissionLogStatusType,
  releaseAt: string,
  createdAt: string,
  targetFallbackName?: string
) {
  const isPaidPending = status === 'PENDING_14D';
  const isPaidReleased = status === 'RELEASED' && type !== 'SYSTEM_POOL';
  const isWinnerBonus = type === 'MATCHING_BONUS';
  const region = resolveMemberRegion(
    isWinnerBonus && targetMember ? targetMember.country_code : sourceMember.country_code
  );
  const walletCredited =
    Boolean(targetMember) &&
    type !== 'SYSTEM_POOL' &&
    (isPaidPending || isPaidReleased || status === 'FRAUD_REVIEW');

  commissionLogs.unshift({
    id: nextCommissionLogId++,
    order_id: orderId,
    source_user_id: sourceMember.id,
    source_external_id: sourceMember.user_id,
    source_user_name: sourceMember.full_name,
    target_user_id: targetMember ? targetMember.id : null,
    target_external_id: targetMember ? targetMember.user_id : 'SYSTEM_POOL',
    target_user_name:
      targetFallbackName ||
      (targetMember
        ? isPaidPending || isPaidReleased
          ? targetMember.full_name
          : `${targetMember.full_name} → Devir Havuzu (unclaimed_pool_balance)`
        : type === 'SYSTEM_POOL'
        ? 'system_wallet (system_pool_balance)'
        : 'Devir Havuzu (unclaimed_pool_balance)'),
    type,
    commission_type: type,
    depth_level: depth,
    amount,
    region,
    amount_usd: walletCredited ? toUsdForRegion(amount, region) : undefined,
    status,
    clawback_status: isPaidPending
      ? 'PENDING_14D'
      : isPaidReleased
      ? 'RELEASED_TO_BALANCE'
      : 'SYSTEM_FUND',
    release_at: releaseAt,
    released_at: status === 'RELEASED' ? createdAt : null,
    transfer_reason_code:
      isPaidPending || isPaidReleased
        ? 'PAID'
        : type === 'SYSTEM_POOL'
        ? null
        : (status as UnclaimedTransferReasonCode),
    created_at: createdAt,
  });
}

// ============================================================================
// SECTION 4: %50 KOL DENGE KURALI & KARİYER TERFİ ENGINE (calculateActiveCareer)
// ============================================================================
function calculateSingleUserActiveCareer(userId: number | string) {
  const user = members.find((m) => m.id === Number(userId) || m.user_id === String(userId));
  if (!user) return null;

  // 1. Kol (Leg) Bazlı Ciro Analizi (%50 Kol Denge Kuralı)
  // SELECT sponsor_id, SUM(group_volume_30d + personal_volume_30d) as leg_vol
  // FROM users WHERE sponsor_id = $1 GROUP BY sponsor_id
  const directChildren = members.filter(
    (m) => m.sponsor_id === user.user_id || m.sponsor_db_id === user.id
  );

  const legRows = directChildren.map((child) => {
    const visited = new Set<string>([child.user_id]);
    const queue: MonolineMember[] = [child];
    let subtreeVol30d = 0;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      const p30d =
        typeof curr.personal_volume_30d === 'number'
          ? curr.personal_volume_30d
          : typeof curr.rolling_30d_personal_volume === 'number'
          ? curr.rolling_30d_personal_volume
          : curr.personal_volume || 0;
      subtreeVol30d = roundCurrency(subtreeVol30d + p30d);

      const subs = members.filter(
        (m) =>
          (m.sponsor_id === curr.user_id || m.sponsor_db_id === curr.id) &&
          !visited.has(m.user_id)
      );
      for (const s of subs) {
        visited.add(s.user_id);
        queue.push(s);
      }
    }

    return {
      leg_root_user_id: child.user_id,
      leg_root_name: child.full_name,
      leg_vol: subtreeVol30d,
    };
  });

  const legsSumGV = roundCurrency(legRows.reduce((acc, l) => acc + l.leg_vol, 0));
  const rawUserGV =
    typeof user.group_volume_30d === 'number'
      ? user.group_volume_30d
      : typeof user.rolling_30d_pgv === 'number'
      ? user.rolling_30d_pgv
      : user.group_volume || 0;
  const totalGV = Math.max(legsSumGV, rawUserGV);
  const maxCapPerLeg = roundCurrency(totalGV * 0.5); // En fazla %50'si 1 koldan gelebilir
  let adjustedGV = 0;

  for (const leg of legRows) {
    const vol = Number(leg.leg_vol) || 0;
    adjustedGV = roundCurrency(adjustedGV + (vol > maxCapPerLeg ? maxCapPerLeg : vol));
  }

  // Eğer üyenin direkt alt kolu yoksa ancak küresel monoline grup cirosu varsa 1-2. seviyeler için baz al
  const effectiveAdjustedGV = legRows.length > 0 ? adjustedGV : totalGV;

  // 2. 7 Seviye Kurallarının Kontrol Edilmesi (SELECT * FROM career_rules ORDER BY level ASC)
  const orgEval = evaluateMemberOrganizationMetrics(
    user,
    members,
    careerTiers,
    v2ArchitectureConfig.use_rolling_30d_pgv
  );
  const personalVol30d =
    typeof user.personal_volume_30d === 'number'
      ? user.personal_volume_30d
      : typeof user.rolling_30d_personal_volume === 'number'
      ? user.rolling_30d_personal_volume
      : (user.personal_volume || 0);
  const activeDirectRefs30d = directChildren.filter((c) => c.is_active).length;
  user.active_direct_referrals = activeDirectRefs30d;
  user.active_direct_referrals_30d = activeDirectRefs30d;

  let targetActiveLevel = orgEval.target_active_level;

  if (
    user.manual_career_override !== null &&
    user.manual_career_override >= 1 &&
    user.manual_career_override <= 7
  ) {
    targetActiveLevel = user.manual_career_override;
  }

  // 3. Aktif ve Maksimum Kariyeri Güncelle
  // UPDATE users SET active_career_level = $1, max_career_level = GREATEST(max_career_level, $1) WHERE id = $2
  const prevMaxLevel = user.max_career_level || user.career_level || 1;
  const newMaxLevel = Math.max(prevMaxLevel, targetActiveLevel);
  const manualTier = careerTiers.find((tier) => tier.level === user.manual_career_override);
  const assignedLevel = manualTier?.level ?? newMaxLevel;
  const assignedTier = manualTier ?? careerTiers.find((tier) => tier.level === newMaxLevel) ?? careerTiers[0];
  const effectiveActive = user.is_active ? assignedLevel : 1;
  const activeTier = careerTiers.find((t) => t.level === effectiveActive) || careerTiers[0];
  const maxTier = careerTiers.find((t) => t.level === newMaxLevel) || careerTiers[0];

  user.active_career_level = effectiveActive;
  user.active_career_title = activeTier.title;
  user.max_career_level = newMaxLevel;
  user.max_career_title = maxTier.title;

  const chosenLevel = v2ArchitectureConfig.use_dynamic_active_career
    ? effectiveActive
    : assignedLevel;
  const chosenTier = careerTiers.find((t) => t.level === chosenLevel) || careerTiers[0];
  user.career_level = assignedLevel;
  user.career_title = assignedTier.title;
  user.unlocked_depth = user.is_active ? chosenTier.unlockedDepth : 0;
  user.daily_withdrawal_limit = DAILY_WITHDRAWAL_LIMITS_BY_CAREER[chosenLevel] || 5000;

  if (newMaxLevel >= 2) {
    awardRankUpGiftIfNeeded(user, newMaxLevel);
  }


  return {
    user_id: user.user_id,
    db_id: user.id,
    full_name: user.full_name,
    personal_volume_30d: personalVol30d,
    active_direct_referrals_30d: activeDirectRefs30d,
    totalGV,
    maxCapPerLeg,
    adjustedGV: effectiveAdjustedGV,
    legs: legRows,
    sub_career_counts: {
      level_2_levvame: getSubCareerCount(members, user.id, 2),
      level_3_mulhime: getSubCareerCount(members, user.id, 3),
      level_4_mutmainne: getSubCareerCount(members, user.id, 4),
      level_5_raziye: getSubCareerCount(members, user.id, 5),
    },
    targetActiveLevel: effectiveActive,
    active_career_level: user.active_career_level,
    active_career_title: user.active_career_title,
    max_career_level: user.max_career_level,
    max_career_title: user.max_career_title,
  };
}

// Section 3B Step 7 & Section 4: Kariyer Güncellemelerini Tetikle (Alıcı ve Üst Sponsorlar için)
function calculateActiveCareer(buyerId: number | string) {
  const upgrades = recalculateAllCareers('POST_COMMISSION_EVENT');
  // Ayrıca alıcı ve tüm Unilevel üst sponsor zinciri için Section 4 calculateSingleUserActiveCareer çalıştır
  const target = members.find((m) => m.id === Number(buyerId) || m.user_id === String(buyerId));
  if (target) {
    const visited = new Set<string>();
    let curr: MonolineMember | undefined = target;
    while (curr && !visited.has(curr.user_id)) {
      visited.add(curr.user_id);
      calculateSingleUserActiveCareer(curr.id);
      curr = curr.sponsor_id
        ? members.find((m) => m.user_id === curr!.sponsor_id)
        : undefined;
    }
  }
  return upgrades;
}

function processOrderCommission(
  payload: OrderCommissionPayload,
  allowPendingRegistrationSettlement = false
): CommissionTransaction {
  const startMs = Date.now();
  const orderId = String(payload.order_id || `ORD-${Date.now().toString().slice(-6)}`).trim();
  const pendingRegistrationOrder = ordersLog.find((order) => order.order_id === orderId);
  const canSettlePendingRegistration =
    allowPendingRegistrationSettlement &&
    orderId.startsWith('ORD-KAYIT-') &&
    pendingRegistrationOrder?.status === 'PENDING';

  // Section 5: Idempotency (Yinelenen Sipariş Engeli) — order_id UNIQUE kontrolü
  if (processedOrderIds.has(orderId) && !canSettlePendingRegistration) {
    idempotentBlockedCount++;
    const err: any = new Error(
      `Idempotency Hatası: '${orderId}' numaralı sipariş daha önce işlenmiş. Yinelenen sipariş engellendi.`
    );
    err.statusCode = 409;
    err.isIdempotent = true;
    throw err;
  }

  const amount = Number(payload.order_amount);
  if (isNaN(amount) || amount <= 0) {
    const err: any = new Error('Geçersiz sipariş tutarı (order_amount > 0 olmalıdır).');
    err.statusCode = 400;
    throw err;
  }

  let buyerIndex = members.findIndex((m) => m.user_id === payload.user_id);
  if (buyerIndex === -1) {
    if (String(payload.user_id).startsWith('GECERSIZ')) {
      const err: any = new Error(`Kullanıcı bulunamadı: ${payload.user_id}`);
      err.statusCode = 404;
      throw err;
    }
    // Auto-onboard external Frekans app user into Monoline Global Single Line
    const nextLineId = members.length + 1;
    const rawSponsor = (payload as any).sponsor_id || (payload as any).referred_by_code || '';
    const matchedSponsor = rawSponsor
      ? members.find(
          (m) =>
            m.user_id === rawSponsor ||
            (m.ref_code && m.ref_code.toUpperCase() === String(rawSponsor).toUpperCase())
        )
      : members[0];

    const autoMember: MonolineMember = {
      id: nextLineId,
      user_id: String(payload.user_id),
      global_line_id: nextLineId,
      ref_code:
        (payload as any).ref_code ||
        `AURA-BAYI-${String(payload.user_id)
          .replace(/[^A-Z0-9]/gi, '')
          .slice(-4)
          .toUpperCase() || 1000 + nextLineId}`,
      full_name: (payload as any).reseller_name || `Frekans Bayi #${nextLineId}`,
      email: (payload as any).reseller_email || '',
      phone: (payload as any).reseller_phone || '',
      city: (payload as any).city || 'Türkiye',
      joined_at: payload.timestamp || new Date().toISOString(),
      sponsor_id:
        matchedSponsor && matchedSponsor.user_id !== String(payload.user_id)
          ? matchedSponsor.user_id
          : null,
      sponsor_db_id:
        matchedSponsor && matchedSponsor.user_id !== String(payload.user_id)
          ? matchedSponsor.id
          : null,
      highest_package_id: normalizePackageId(payload.package_id) || 'PKG_MINI_DENEME',
      session_credits: 0,
      personal_volume: 0,
      group_volume: 0,
      active_direct_referrals: 0,
      career_level: 1,
      career_title: 'Emmâre',
      manual_career_override: null,
      unlocked_depth: 1,
      wallets: {
        sponsor_wallet: 0,
        monoline_wallet: 0,
        career_pool_wallet: 0,
        total_earnings: 0,

        system_fund_balance: 0,
        total_withdrawn: 0,
      },
      bank_details: {
        iban_holder_name: (payload as any).reseller_name || '',
        bank_name: (payload as any).bank_name || '',
        iban: (payload as any).iban || '',
        trc20_address: (payload as any).trc20_address || '',
        preferred_method: 'IBAN',
      },
      two_factor: {
        enabled: false,
        secret_key: `JBSWY3DPEHPK3P${nextLineId}`,
        verified_at: null,
        backup_codes: [`NF-${nextLineId}-A1`],
      },
      is_active: true,
      is_locked: false,
      activity_expires_at: createFutureExpiryIso(),
      welcome_bonus_granted: false,
      welcome_bonus_credits: 0,
      tc_identity_no: `${Math.floor(10000000000 + Math.random() * 89999999999)}`,
      has_tax_company: false,
      last_login_ip: payload.client_ip || `176.240.${Math.floor(10 + Math.random() * 200)}.${nextLineId}`,
      device_fingerprint: payload.device_fingerprint || `DEV-FP-${nextLineId}`,
      kvkk_approved_at: payload.timestamp || new Date().toISOString(),
      contract_version: 'v2.0',
      daily_withdrawal_limit: DAILY_WITHDRAWAL_LIMITS_BY_CAREER[1],

    };
    members.push(autoMember);
    buyerIndex = members.length - 1;
  }

  const buyer = members[buyerIndex];
  const buyerRegion = resolveMemberRegion(buyer.country_code);
  const clientIp = payload.client_ip || buyer.last_login_ip || `176.240.10.${buyer.global_line_id}`;
  buyer.last_login_ip = clientIp;

  // V2.1 Anti-Fraud & Risk Engine:
  // 1) Self-Referral Lock (Aynı IP / Cihaz ile sponsor-alt üye kendi kendini referans gösterme kontrolü)
  // 2) IP / Cihaz Çakışması Algoritması (Aynı IP adresinden 24 saat içinde > 3 işlem yapılırsa FRAUD_REVIEW)
  const nowMs = Date.now();
  ipActivityEvents = ipActivityEvents.filter((ev) => nowMs - ev.timestamp_ms <= 24 * 3600 * 1000);
  ipActivityEvents.push({
    ip: clientIp,
    user_id: buyer.user_id,
    order_id: orderId,
    timestamp_ms: nowMs,
  });
  const sameIpCount24h = ipActivityEvents.filter((ev) => ev.ip === clientIp).length;
  const sponsorForFraudCheck = buyer.sponsor_id
    ? members.find((m) => m.user_id === buyer.sponsor_id)
    : undefined;
  const isSelfReferralIpMatch =
    Boolean(payload.client_ip) &&
    Boolean(sponsorForFraudCheck?.last_login_ip) &&
    payload.client_ip === sponsorForFraudCheck?.last_login_ip &&
    buyer.user_id !== sponsorForFraudCheck?.user_id;

  const isFraudFlagged = sameIpCount24h > 3 || isSelfReferralIpMatch;
  let fraudReason: string | null = null;
  if (sameIpCount24h > 3) {
    fraudReason = `IP / Cihaz Çakışması (${clientIp}): Son 24 saat içinde aynı IP adresinden ${sameIpCount24h}. işlem tespit edildi (>3 sınırı aşıldı). Komisyonlar FRAUD_REVIEW statüsüne alındı.`;
    fraudAlerts.unshift({
      id: nextFraudAlertId++,
      order_id: orderId,
      user_id: buyer.id,
      external_user_id: buyer.user_id,
      user_full_name: buyer.full_name,
      rule_code: 'IP_COLLISION_24H',
      ip_address: clientIp,
      device_fingerprint: payload.device_fingerprint || buyer.device_fingerprint,
      status: 'FRAUD_REVIEW',
      details: fraudReason,
      created_at: new Date().toISOString(),
    });
  } else if (isSelfReferralIpMatch && sponsorForFraudCheck) {
    fraudReason = `Çapraz / Kendi Kendini Referans Gösterme Şüphesi (Self-Referral Lock): Alıcı (${buyer.full_name}) ile Sponsoru (${sponsorForFraudCheck.full_name}) aynı IP (${clientIp}) adresini kullanıyor. İşlem FRAUD_REVIEW statüsüne alındı.`;
    fraudAlerts.unshift({
      id: nextFraudAlertId++,
      order_id: orderId,
      user_id: buyer.id,
      external_user_id: buyer.user_id,
      user_full_name: buyer.full_name,
      rule_code: 'SELF_REFERRAL_LOCK',
      ip_address: clientIp,
      device_fingerprint: payload.device_fingerprint || buyer.device_fingerprint,
      status: 'FRAUD_REVIEW',
      details: fraudReason,
      created_at: new Date().toISOString(),
    });
  }
  const isActivationOrder = payload.order_type === 'ACTIVATION';
  const isActivityRenewalOrder = payload.order_type === 'ACTIVITY_RENEWAL' || isActivationOrder;
  const isInitialRegistrationSync =
    orderId.startsWith('ORD-KAYIT-') || orderId.startsWith('ORD-INIT-');

  // Mark order_id as processed inside atomic transaction
  processedOrderIds.add(orderId);

  const lockActive =
    typeof payload.enforce_career_depth_lock === 'boolean'
      ? payload.enforce_career_depth_lock
      : enforceCareerDepthLock;

  const packageItems = Array.isArray(payload.package_items) && payload.package_items.length > 0
    ? payload.package_items.map((item) => ({
        packageId: normalizePackageId(item.package_id)!,
        quantity: item.quantity,
      }))
    : [];
  const normalizedPkg = packageItems.length
    ? packageItems.reduce((highest, item) =>
        PACKAGES[item.packageId].defaultPrice > PACKAGES[highest].defaultPrice
          ? item.packageId
          : highest,
      packageItems[0].packageId)
    : normalizePackageId(payload.package_id);
  const skipCreditAddition = Boolean((payload as any).skip_credit_addition);
  let creditsAdded = 0;

  if (isActivationOrder) {
    creditsAdded = 0;
  } else if (normalizedPkg) {
    creditsAdded = packageItems.length
      ? packageItems.reduce(
          (total, item) => total + getPackageCreditsForRegion(PACKAGES[item.packageId].sessionCredits, buyerRegion) * item.quantity,
          0
        )
      : getPackageCreditsForRegion(PACKAGES[normalizedPkg].sessionCredits, buyerRegion);
    if (!skipCreditAddition) {
      buyer.session_credits += creditsAdded;
    }

    const currentPrice = buyer.highest_package_id
      ? PACKAGES[buyer.highest_package_id].defaultPrice
      : 0;
    if (PACKAGES[normalizedPkg].defaultPrice >= currentPrice) {
      buyer.highest_package_id = normalizedPkg;
    }
  } else {
    creditsAdded = Math.max(0, Math.round(amount));
    if (!skipCreditAddition) {
      buyer.session_credits += creditsAdded;
    }
  }
  if (isInitialRegistrationSync && !skipCreditAddition) {
    creditsOwnedByServer.add(buyer.user_id);
  }

  // 2. Kişisel 30 Günlük Hacmi Güncelle:
  // UPDATE users SET personal_volume_30d = personal_volume_30d + $1 WHERE id = $2
  buyer.personal_volume = roundCurrency(buyer.personal_volume + amount);
  buyer.personal_volume_30d = roundCurrency((buyer.personal_volume_30d ?? 0) + amount);
  buyer.rolling_30d_personal_volume = roundCurrency(
    (buyer.rolling_30d_personal_volume ?? 0) + amount
  );

  const processedAt = new Date().toISOString();
  let activityExtended = false;
  if (isInitialRegistrationSync) {
    buyer.is_active = true;
    buyer.is_locked = false;
    buyer.activity_expires_at = createFutureExpiryIso();
  }
  if (!isInitialRegistrationSync) {
    const prevExp = buyer.activity_expires_at || null;
    const nowMs = Date.parse(processedAt);
    const prevExpMs = prevExp ? new Date(prevExp).getTime() : NaN;
    const baseTimeMs = !isNaN(prevExpMs) && prevExpMs > nowMs ? prevExpMs : nowMs;
    const nextExp = new Date(
      baseTimeMs + Math.max(1, ACTIVITY_PERIOD_DAYS) * 86400000
    ).toISOString();
    buyer.activity_expires_at = nextExp;
    buyer.is_active = true;
    activityExtended = true;
    logActivityEvent({
      member: buyer,
      action_type: 'PACKAGE_RENEWAL',
      previous_expires_at: prevExp,
      new_expires_at: nextExp,
      description: `Paket alımı (${orderId} · +${creditsAdded} Seans Kredisi · ${amount.toLocaleString(
        'tr-TR'
      )} $) ile aktiflik +${ACTIVITY_PERIOD_DAYS} gün uzatıldı.`,
    });
  }

  // 3. Recursive Unilevel Üst Sponsorların 30 Günlük Grup Cirosunu Güncelle:
  // WITH RECURSIVE uplines AS (
  //   SELECT id, sponsor_id FROM users WHERE id = $1
  //   UNION ALL
  //   SELECT u.id, u.sponsor_id FROM users u INNER JOIN uplines ON u.id = uplines.sponsor_id
  // )
  // UPDATE users SET group_volume_30d = group_volume_30d + $2 WHERE id IN (SELECT id FROM uplines);
  if (buyer.sponsor_id) {
    const visitedSponsorIds = new Set<string>();
    let cursorSponsorId: string | null = buyer.sponsor_id;
    while (cursorSponsorId && !visitedSponsorIds.has(cursorSponsorId)) {
      visitedSponsorIds.add(cursorSponsorId);
      const uplineSponsor = members.find((m) => m.user_id === cursorSponsorId);
      if (!uplineSponsor) break;
      uplineSponsor.group_volume_30d = roundCurrency(
        (uplineSponsor.group_volume_30d ?? 0) + amount
      );
      uplineSponsor.rolling_30d_pgv = roundCurrency(
        (uplineSponsor.rolling_30d_pgv ?? 0) + amount
      );
      cursorSponsorId = uplineSponsor.sponsor_id;
    }
  }

  for (const m of members) {
    if (m.global_line_id < buyer.global_line_id) {
      m.group_volume = roundCurrency(m.group_volume + amount);
    }
  }

  // Kariyer terfilerini komisyon dağıtımından önce hesapla.
  const careerUpgrades = calculateActiveCareer(buyer.id);

  const nowIso = processedAt;
  const useClawbackPending = true;
  const clawbackDays = CLAWBACK_PROTECTION_DAYS;
  const clawbackReleaseAt = new Date(
    new Date(nowIso).getTime() + clawbackDays * 86400000
  ).toISOString();
  const txUnclaimedTransfers: UnclaimedCommissionRecord[] = [];

  const fundRate = SYSTEM_FUND_PERCENT / 100;
  const sponsorRate = DIRECT_SPONSOR_PERCENT / 100;

  // Sipariş bazında hangi bayinin ne kadar nakit komisyon kazandığını takip et (Revizyon 2: Matching Bonus için)
  const orderMemberEarnings = new Map<string, number>();
  const addOrderEarningForMatching = (m: MonolineMember, amt: number) => {
    if (amt <= 0) return;
    orderMemberEarnings.set(m.user_id, roundCurrency((orderMemberEarnings.get(m.user_id) || 0) + amt));
  };

  // 4. Sistem fonu aktarımı
  const systemFundBase = roundCurrency(amount * fundRate);
  systemWallet.system_pool_balance = roundCurrency(
    systemWallet.system_pool_balance + systemFundBase
  );
  logComm(
    orderId,
    buyer,
    null,
    'SYSTEM_POOL',
    null,
    systemFundBase,
    'RELEASED',
    nowIso,
    nowIso,
    'system_wallet (system_pool_balance)'
  );

  let unclaimedOverflow = 0;

  // 5. HAVUZ 2: %20 Direkt Sponsor Primi (Bekleyen Bakiye - 14 Gün)
  const directSponsorCalculated = roundCurrency(amount * sponsorRate);
  let sponsorPaid = 0;
  let sponsorRedirected = 0;
  let sponsorReasonCode: UnclaimedTransferReasonCode | 'PAID' = 'PAID';
  let sponsorNote = '';
  let sponsorMember: MonolineMember | undefined;

  if (buyer.sponsor_id) {
    sponsorMember = members.find((m) => m.user_id === buyer.sponsor_id);
  }

  if (sponsorMember && sponsorMember.is_active && !sponsorMember.is_locked) {
    sponsorPaid = directSponsorCalculated;
    creditMemberWallet(sponsorMember, 'SPONSOR', sponsorPaid, useClawbackPending, buyerRegion);
    sponsorReasonCode = 'PAID';
    sponsorNote = useClawbackPending
      ? `Direkt sponsor (${sponsorMember.full_name}) bölgesel bekleyen USD bakiyesine (${clawbackDays} Gün Cayma Korumalı) %${DIRECT_SPONSOR_PERCENT} eklendi.`
      : `Direkt sponsor (${sponsorMember.full_name}) bölgesel USD cüzdanına %${DIRECT_SPONSOR_PERCENT} anında eklendi.`;

    logComm(
      orderId,
      buyer,
      sponsorMember,
      'SPONSOR',
      null,
      sponsorPaid,
      isFraudFlagged ? 'FRAUD_REVIEW' : useClawbackPending ? 'PENDING_14D' : 'RELEASED',
      useClawbackPending ? clawbackReleaseAt : nowIso,
      nowIso
    );

    if (v2ArchitectureConfig.whatsapp_business_push_enabled !== false) {
      enqueueNotification({
        member: sponsorMember,
        channel: 'WHATSAPP',
        trigger_type: 'SPONSOR_COMMISSION_EARNED',
        order_amount: amount,
        commission_amount: sponsorPaid,
        buyer_name: buyer.full_name,
        message: `Tebrikler Sayın ${sponsorMember.full_name}! Ekibinizden ${amount.toLocaleString(
          'tr-TR'
        )} $'lik yeni paket satışı (${buyer.full_name}) gerçekleşti. Hesabınıza ${sponsorPaid.toLocaleString(
          'tr-TR',
          { minimumFractionDigits: 2 }
        )} $ Sponsor Primi tanımlandı.`,
      });
    }
  } else {
    sponsorRedirected = directSponsorCalculated;
    unclaimedOverflow = roundCurrency(unclaimedOverflow + sponsorRedirected);
    sponsorReasonCode = sponsorMember ? 'POOL_TRANSFER_INACTIVE' : 'POOL_TRANSFER_NO_SPONSOR';
    sponsorNote = sponsorMember
      ? `[${sponsorReasonCode}] Sponsor (${sponsorMember.full_name}) pasif/kilitli olduğu için tutar system_wallet.unclaimed_pool_balance hesabına aktarıldı.`
      : `[${sponsorReasonCode}] Üye kurucu/kök düğüm olduğu için (sponsor yok) tutar system_wallet.unclaimed_pool_balance hesabına aktarıldı.`;

    logComm(
      orderId,
      buyer,
      sponsorMember || null,
      'SPONSOR',
      null,
      sponsorRedirected,
      sponsorReasonCode,
      nowIso,
      nowIso
    );

    const unclaimedSponsorRec: UnclaimedCommissionRecord = {
      id: nextUnclaimedCommissionId++,
      order_id: orderId,
      source_user_id: buyer.id,
      source_external_id: buyer.user_id,
      source_user_name: buyer.full_name,
      intended_user_id: sponsorMember ? sponsorMember.id : null,
      intended_external_id: sponsorMember ? sponsorMember.user_id : null,
      intended_user_name: sponsorMember ? sponsorMember.full_name : null,
      intended_monoline_position: sponsorMember ? sponsorMember.global_line_id : null,
      commission_type: 'SPONSOR',
      depth_level: null,
      amount: sponsorRedirected,
      reason_code: sponsorReasonCode,
      reason_detail: sponsorNote,
      member_max_career_level: sponsorMember?.max_career_level || sponsorMember?.career_level,
      member_active_career_level: sponsorMember?.active_career_level || sponsorMember?.career_level,
      created_at: nowIso,
    };
    unclaimedCommissions.unshift(unclaimedSponsorRec);
    txUnclaimedTransfers.push(unclaimedSponsorRec);
  }

  // ============================================================================
  // 6. ÇİFT MOTORLU HİBRİT KOMİSYON DAĞITIMI
  // MOTOR 1: Sponsorlu Derinlik Motoru (Unilevel 7 Derinlik - %25: %7, %5, %4, %3, %2, %2, %2)
  // MOTOR 2: Küresel Monoline Motoru (Sıra Teşvik Primi - %5: %1.50, %1.00, %0.80, %0.60, %0.50, %0.30, %0.30)
  // ============================================================================

  // --------------------------------------------------------------------------
  // MOTOR 1: SPONSORLU UNILEVEL 7 DERİNLİK (Sponsor Ağacı - Toplam %25)
  // Sipariş veren üyenin sponsor_id ilişkisi takip edilerek ebeveyn ağacında yukarı doğru 7 basamak taranır.
  // 8. Derinlik Kuralı: 8. ebeveyn ve sonrasına prim aktarılmaz (tarama durdurulur).
  // --------------------------------------------------------------------------
  const unilevelPayouts: DepthPayoutDetail[] = [];
  const compressedSkippedMembers: NonNullable<CommissionTransaction['compressed_skipped_members']> = [];
  let totalDistributedUnilevel = 0;
  const visitedSponsorsInUnilevel = new Set<string>([buyer.user_id]);
  let currentParentSponsorId: string | null = buyer.sponsor_id || null;

  for (let d = 1; d <= 7; d++) {
    const pct = UNILEVEL_DEPTH_PERCENTAGES[d - 1] ?? 2;
    const rate = pct / 100;
    const calcAmount = roundCurrency(amount * rate);

    let uplineSponsor: MonolineMember | null = null;

    if (activeBusinessRules.DYNAMIC_COMPRESSION_ENABLED) {
      // Dinamik Sıkıştırma: Pasif sponsorlar atlanır, ilk aktif lider aranır
      while (currentParentSponsorId && !visitedSponsorsInUnilevel.has(currentParentSponsorId)) {
        visitedSponsorsInUnilevel.add(currentParentSponsorId);
        const cand = members.find((m) => m.user_id === currentParentSponsorId);
        if (!cand) {
          currentParentSponsorId = null;
          break;
        }
        if (cand.is_active && !cand.is_locked) {
          uplineSponsor = cand;
          currentParentSponsorId = cand.sponsor_id || null;
          break;
        } else {
          compressedSkippedMembers.push({
            user_id: cand.user_id,
            full_name: cand.full_name,
            global_line_id: cand.global_line_id,
            career_level: cand.career_level,
            reason: !cand.is_active ? 'INACTIVE_30D' : 'ACCOUNT_LOCKED',
          });
          currentParentSponsorId = cand.sponsor_id || null;
        }
      }
    } else {
      if (currentParentSponsorId && !visitedSponsorsInUnilevel.has(currentParentSponsorId)) {
        visitedSponsorsInUnilevel.add(currentParentSponsorId);
        uplineSponsor = members.find((m) => m.user_id === currentParentSponsorId) || null;
        currentParentSponsorId = uplineSponsor?.sponsor_id || null;
      }
    }

    if (!uplineSponsor) {
      unclaimedOverflow = roundCurrency(unclaimedOverflow + calcAmount);
      const noUserDetail = `[POOL_TRANSFER_NO_UPLINE] Motor 1 (Unilevel): ${d}. Derinlik için ebeveyn sponsor ağacında üst üye bulunmadığından system_wallet hesabına devredildi.`;

      logComm(
        orderId,
        buyer,
        null,
        'UNILEVEL_COMMISSION',
        d,
        calcAmount,
        'POOL_TRANSFER_NO_UPLINE',
        nowIso,
        nowIso
      );

      const unclaimedRec: UnclaimedCommissionRecord = {
        id: nextUnclaimedCommissionId++,
        order_id: orderId,
        source_user_id: buyer.id,
        source_external_id: buyer.user_id,
        source_user_name: buyer.full_name,
        intended_user_id: null,
        intended_external_id: null,
        intended_user_name: null,
        intended_monoline_position: null,
        commission_type: 'UNILEVEL_COMMISSION',
        depth_level: d,
        amount: calcAmount,
        reason_code: 'POOL_TRANSFER_NO_UPLINE',
        reason_detail: noUserDetail,
        created_at: nowIso,
      };
      unclaimedCommissions.unshift(unclaimedRec);
      txUnclaimedTransfers.push(unclaimedRec);

      unilevelPayouts.push({
        depth: d,
        rate_percent: pct,
        calculated_amount: calcAmount,
        recipient_user_id: null,
        recipient_name: null,
        recipient_global_line_id: null,
        recipient_career_level: 0,
        recipient_career_title: 'Sponsor Yok',
        recipient_unlocked_depth: 0,
        status: 'TRANSFERRED_TO_POOL_NO_UPLINE',
        transfer_reason_code: 'POOL_TRANSFER_NO_UPLINE',
        status_reason: noUserDetail,
      });

      continue;
    }

    const effectiveActiveCareer = v2ArchitectureConfig.use_dynamic_active_career
      ? uplineSponsor.active_career_level ?? uplineSponsor.career_level
      : uplineSponsor.career_level;
    const effectiveActiveTitle = v2ArchitectureConfig.use_dynamic_active_career
      ? uplineSponsor.active_career_title ?? uplineSponsor.career_title
      : uplineSponsor.career_title;

    const isActiveDealer = uplineSponsor.is_active && !uplineSponsor.is_locked;
    const isEligible = isActiveDealer && (!lockActive || effectiveActiveCareer >= d);

    if (isEligible) {
      creditMemberWallet(uplineSponsor, 'UNILEVEL_COMMISSION', calcAmount, useClawbackPending, buyerRegion);
      addOrderEarningForMatching(uplineSponsor, calcAmount);
      totalDistributedUnilevel = roundCurrency(totalDistributedUnilevel + calcAmount);

      logComm(
        orderId,
        buyer,
        uplineSponsor,
        'UNILEVEL_COMMISSION',
        d,
        calcAmount,
        isFraudFlagged ? 'FRAUD_REVIEW' : useClawbackPending ? 'PENDING_14D' : 'RELEASED',
        useClawbackPending ? clawbackReleaseAt : nowIso,
        nowIso
      );

      enqueueNotification({
        member: uplineSponsor,
        channel: 'WHATSAPP',
        trigger_type: 'DEPTH_COMMISSION_EARNED',
        message: `Tebrikler! Ekibinizden (${buyer.full_name} · ${d}. Derinlik Unilevel) ${calcAmount.toLocaleString(
          'tr-TR',
          { minimumFractionDigits: 2 }
        )} $ Sponsorlu Derinlik Komisyonu kazandınız!`,
      });

      unilevelPayouts.push({
        depth: d,
        rate_percent: pct,
        calculated_amount: calcAmount,
        recipient_user_id: uplineSponsor.user_id,
        recipient_name: uplineSponsor.full_name,
        recipient_global_line_id: uplineSponsor.global_line_id,
        recipient_career_level: effectiveActiveCareer,
        recipient_career_title: effectiveActiveTitle,
        recipient_max_career_level: uplineSponsor.max_career_level || uplineSponsor.career_level,
        recipient_max_career_title: uplineSponsor.max_career_title || uplineSponsor.career_title,
        recipient_active_career_level: effectiveActiveCareer,
        recipient_active_career_title: effectiveActiveTitle,
        recipient_unlocked_depth: uplineSponsor.unlocked_depth,
        status: 'PAID_TO_MEMBER',
        transfer_reason_code: 'PAID',
        status_reason: useClawbackPending
          ? `${effectiveActiveTitle} (active_career_level ${effectiveActiveCareer} >= ${d}. Derinlik) ile bölgesel bekleyen USD (${clawbackDays} Gün Koruma) hesabına aktarıldı.`
          : `${effectiveActiveTitle} (active_career_level ${effectiveActiveCareer} >= ${d}. Derinlik) ile cüzdana ödendi.`,
      });
    } else {
      unclaimedOverflow = roundCurrency(unclaimedOverflow + calcAmount);
      const isInactiveOrLocked = !isActiveDealer;
      const reasonCode: UnclaimedTransferReasonCode = isInactiveOrLocked
        ? 'POOL_TRANSFER_INACTIVE'
        : 'POOL_TRANSFER_NO_YETKI';

      const reason = !uplineSponsor.is_active
        ? `[POOL_TRANSFER_INACTIVE] Sponsor (${uplineSponsor.full_name}) aktifliği olmadığı için Motor 1 ${d}. Derinlik payı unclaimed_pool_balance hesabına aktarıldı.`
        : uplineSponsor.is_locked
        ? `[POOL_TRANSFER_INACTIVE] Sponsor (${uplineSponsor.full_name}) hesabı kilitli olduğundan Motor 1 ${d}. Derinlik payı unclaimed_pool_balance hesabına aktarıldı.`
        : `[POOL_TRANSFER_NO_YETKI] Dönemsel Hak Ediş Yetkisi: Sponsor (${uplineSponsor.full_name}) active_career_level: ${effectiveActiveCareer} < ${d} olduğu için Motor 1 ${d}. Derinlik payı unclaimed_pool_balance hesabına aktarıldı.`;

      logComm(
        orderId,
        buyer,
        uplineSponsor,
        'UNILEVEL_COMMISSION',
        d,
        calcAmount,
        reasonCode,
        nowIso,
        nowIso
      );

      const unclaimedRec: UnclaimedCommissionRecord = {
        id: nextUnclaimedCommissionId++,
        order_id: orderId,
        source_user_id: buyer.id,
        source_external_id: buyer.user_id,
        source_user_name: buyer.full_name,
        intended_user_id: uplineSponsor.id,
        intended_external_id: uplineSponsor.user_id,
        intended_user_name: uplineSponsor.full_name,
        intended_monoline_position: uplineSponsor.global_line_id,
        commission_type: 'UNILEVEL_COMMISSION',
        depth_level: d,
        amount: calcAmount,
        reason_code: reasonCode,
        reason_detail: reason,
        member_max_career_level: uplineSponsor.max_career_level || uplineSponsor.career_level,
        member_active_career_level: effectiveActiveCareer,
        created_at: nowIso,
      };
      unclaimedCommissions.unshift(unclaimedRec);
      txUnclaimedTransfers.push(unclaimedRec);

      unilevelPayouts.push({
        depth: d,
        rate_percent: pct,
        calculated_amount: calcAmount,
        recipient_user_id: uplineSponsor.user_id,
        recipient_name: uplineSponsor.full_name,
        recipient_global_line_id: uplineSponsor.global_line_id,
        recipient_career_level: effectiveActiveCareer,
        recipient_career_title: effectiveActiveTitle,
        recipient_max_career_level: uplineSponsor.max_career_level || uplineSponsor.career_level,
        recipient_max_career_title: uplineSponsor.max_career_title || uplineSponsor.career_title,
        recipient_active_career_level: effectiveActiveCareer,
        recipient_active_career_title: effectiveActiveTitle,
        recipient_unlocked_depth: uplineSponsor.unlocked_depth,
        status: isInactiveOrLocked
          ? 'TRANSFERRED_TO_POOL_INACTIVE'
          : 'TRANSFERRED_TO_POOL_CAREER_LOCK',
        transfer_reason_code: reasonCode,
        status_reason: reason,
      });
    }

    // 8. Derinlik Kuralı: 8. ebeveyn ve sonrasına bu motordan prim aktarılmaz (tarama durdurulur)
    currentParentSponsorId = uplineSponsor.sponsor_id || null;
  }

  // --------------------------------------------------------------------------
  // MOTOR 2: KÜRESEL MONOLINE SIRAYLA TEŞVİK (Global Line - Toplam %5)
  // Sponsorluk bağından bağımsız olarak global_line_id değerine dayanır.
  // Sipariş veren üyenin global_line_id değerinden küçük olan ilk 7 üye büyükten küçüğe sıralanır.
  // --------------------------------------------------------------------------
  const allUplineCandidates = activeBusinessRules.SKIP_PASSIVE_MONOLINE_ENABLED
    ? members
        .filter((m) => m.global_line_id < buyer.global_line_id && m.is_active && !m.is_locked)
        .sort((a, b) => b.global_line_id - a.global_line_id)
    : members
        .filter((m) => m.global_line_id < buyer.global_line_id)
        .sort((a, b) => b.global_line_id - a.global_line_id);

  const monolineIncentivePayouts: DepthPayoutDetail[] = [];
  let totalDistributedMonolineIncentive = 0;

  for (let d = 1; d <= 7; d++) {
    const pct = MONOLINE_INCENTIVE_PERCENTAGES[d - 1] ?? 0.3;
    const rate = pct / 100;
    const calcAmount = roundCurrency(amount * rate);
    const uplineMember = allUplineCandidates[d - 1];

    if (!uplineMember) {
      unclaimedOverflow = roundCurrency(unclaimedOverflow + calcAmount);
      const noUserDetail = `[POOL_TRANSFER_NO_UPLINE] Motor 2 (Monoline Teşvik): ${d}. Üst sıra bulunamadığından ${calcAmount} $ system_wallet hesabına aktarıldı.`;

      logComm(
        orderId,
        buyer,
        null,
        'MONOLINE_INCENTIVE',
        d,
        calcAmount,
        'POOL_TRANSFER_NO_UPLINE',
        nowIso,
        nowIso
      );

      const unclaimedRec: UnclaimedCommissionRecord = {
        id: nextUnclaimedCommissionId++,
        order_id: orderId,
        source_user_id: buyer.id,
        source_external_id: buyer.user_id,
        source_user_name: buyer.full_name,
        intended_user_id: null,
        intended_external_id: null,
        intended_user_name: null,
        intended_monoline_position: null,
        commission_type: 'MONOLINE_INCENTIVE',
        depth_level: d,
        amount: calcAmount,
        reason_code: 'POOL_TRANSFER_NO_UPLINE',
        reason_detail: noUserDetail,
        created_at: nowIso,
      };
      unclaimedCommissions.unshift(unclaimedRec);
      txUnclaimedTransfers.push(unclaimedRec);

      monolineIncentivePayouts.push({
        depth: d,
        rate_percent: pct,
        calculated_amount: calcAmount,
        recipient_user_id: null,
        recipient_name: null,
        recipient_global_line_id: null,
        recipient_career_level: 0,
        recipient_career_title: 'Sıra Boş',
        recipient_unlocked_depth: 0,
        status: 'TRANSFERRED_TO_POOL_NO_UPLINE',
        transfer_reason_code: 'POOL_TRANSFER_NO_UPLINE',
        status_reason: noUserDetail,
      });
      continue;
    }

    const isActive = uplineMember.is_active && !uplineMember.is_locked;
    const candCareer = uplineMember.active_career_level ?? uplineMember.career_level;
    const candTitle = uplineMember.active_career_title ?? uplineMember.career_title;

    if (isActive) {
      creditMemberWallet(uplineMember, 'MONOLINE_INCENTIVE', calcAmount, useClawbackPending, buyerRegion);
      addOrderEarningForMatching(uplineMember, calcAmount);
      totalDistributedMonolineIncentive = roundCurrency(totalDistributedMonolineIncentive + calcAmount);

      logComm(
        orderId,
        buyer,
        uplineMember,
        'MONOLINE_INCENTIVE',
        d,
        calcAmount,
        isFraudFlagged ? 'FRAUD_REVIEW' : useClawbackPending ? 'PENDING_14D' : 'RELEASED',
        useClawbackPending ? clawbackReleaseAt : nowIso,
        nowIso
      );

      monolineIncentivePayouts.push({
        depth: d,
        rate_percent: pct,
        calculated_amount: calcAmount,
        recipient_user_id: uplineMember.user_id,
        recipient_name: uplineMember.full_name,
        recipient_global_line_id: uplineMember.global_line_id,
        recipient_career_level: candCareer,
        recipient_career_title: candTitle,
        recipient_max_career_level: uplineMember.max_career_level || uplineMember.career_level,
        recipient_max_career_title: uplineMember.max_career_title || uplineMember.career_title,
        recipient_active_career_level: candCareer,
        recipient_active_career_title: candTitle,
        recipient_unlocked_depth: uplineMember.unlocked_depth,
        status: 'PAID_TO_MEMBER',
        transfer_reason_code: 'PAID',
        status_reason: `Üst ${d}. sıradaki üye (${uplineMember.full_name} · Global #${uplineMember.global_line_id}) %${pct} Sıra Teşvik Primi kazandı.`,
      });
    } else {
      unclaimedOverflow = roundCurrency(unclaimedOverflow + calcAmount);
      const reasonDetail = `[POOL_TRANSFER_NO_UPLINE] Motor 2: Üst ${d}. sıradaki üye (${uplineMember.full_name}) aktif olmadığından teşvik primi havuza aktarıldı.`;

      logComm(
        orderId,
        buyer,
        uplineMember,
        'MONOLINE_INCENTIVE',
        d,
        calcAmount,
        'POOL_TRANSFER_NO_UPLINE',
        nowIso,
        nowIso
      );

      const unclaimedRec: UnclaimedCommissionRecord = {
        id: nextUnclaimedCommissionId++,
        order_id: orderId,
        source_user_id: buyer.id,
        source_external_id: buyer.user_id,
        source_user_name: buyer.full_name,
        intended_user_id: uplineMember.id,
        intended_external_id: uplineMember.user_id,
        intended_user_name: uplineMember.full_name,
        intended_monoline_position: uplineMember.global_line_id,
        commission_type: 'MONOLINE_INCENTIVE',
        depth_level: d,
        amount: calcAmount,
        reason_code: 'POOL_TRANSFER_NO_UPLINE',
        reason_detail: reasonDetail,
        member_max_career_level: uplineMember.max_career_level || uplineMember.career_level,
        member_active_career_level: candCareer,
        created_at: nowIso,
      };
      unclaimedCommissions.unshift(unclaimedRec);
      txUnclaimedTransfers.push(unclaimedRec);

      monolineIncentivePayouts.push({
        depth: d,
        rate_percent: pct,
        calculated_amount: calcAmount,
        recipient_user_id: uplineMember.user_id,
        recipient_name: uplineMember.full_name,
        recipient_global_line_id: uplineMember.global_line_id,
        recipient_career_level: candCareer,
        recipient_career_title: candTitle,
        recipient_max_career_level: uplineMember.max_career_level || uplineMember.career_level,
        recipient_max_career_title: uplineMember.max_career_title || uplineMember.career_title,
        recipient_active_career_level: candCareer,
        recipient_active_career_title: candTitle,
        recipient_unlocked_depth: uplineMember.unlocked_depth,
        status: 'TRANSFERRED_TO_POOL_NO_UPLINE',
        transfer_reason_code: 'POOL_TRANSFER_NO_UPLINE',
        status_reason: reasonDetail,
      });
    }
  }

  const totalDistributedToUpline = roundCurrency(
    totalDistributedUnilevel + totalDistributedMonolineIncentive
  );
  const uplinePayouts = unilevelPayouts;

  // ============================================================================
  // 8. V2.2 REVİZYON 2: LİDERLİK EŞLEŞME BONUSU (MATCHING BONUS %10..%25)
  // 3. Mülhime (%10) | 4. Mutmainne (%15) | 5. Râziye (%20) | 6. Marziyye & 7. Kâmile (%25)
  // Bizzat sponsor olunan (1. nesil) bayilerin bu siparişte kazandığı nakit komisyonlar üzerinden ödenir!
  // ============================================================================
  const matchingBonusPayouts: NonNullable<CommissionTransaction['matching_bonus_payouts']> = [];
  let totalMatchingDistributed = 0;

  if (v2ArchitectureConfig.matching_bonus_enabled !== false) {
    for (const [earnerUserId, earnerCommission] of orderMemberEarnings.entries()) {
      if (earnerCommission <= 0) continue;
      const earnerMember = members.find((m) => m.user_id === earnerUserId);
      if (!earnerMember || !earnerMember.sponsor_id) continue;

      const upperSponsor = members.find((m) => m.user_id === earnerMember.sponsor_id);
      if (!upperSponsor || !upperSponsor.is_active || upperSponsor.is_locked) continue;

      const upperCareer = v2ArchitectureConfig.use_dynamic_active_career
        ? upperSponsor.active_career_level ?? upperSponsor.career_level
        : upperSponsor.career_level;
      const upperTitle = v2ArchitectureConfig.use_dynamic_active_career
        ? upperSponsor.active_career_title ?? upperSponsor.career_title
        : upperSponsor.career_title;

      const matchRule = UNILEVEL_INFINITY_RULES.find((r) => r.career_level === upperCareer);
      const matchPct = matchRule ? matchRule.matching_bonus_percent : 0;

      if (matchPct > 0) {
        const matchAmount = roundCurrency(earnerCommission * (matchPct / 100));
        if (matchAmount > 0) {
          creditMemberWallet(upperSponsor, 'MATCHING_BONUS', matchAmount, useClawbackPending);
          totalMatchingDistributed = roundCurrency(totalMatchingDistributed + matchAmount);

          logComm(
            orderId,
            earnerMember,
            upperSponsor,
            'MATCHING_BONUS',
            1,
            matchAmount,
            isFraudFlagged ? 'FRAUD_REVIEW' : useClawbackPending ? 'PENDING_14D' : 'RELEASED',
            useClawbackPending ? clawbackReleaseAt : nowIso,
            nowIso
          );

          matchingBonusPayouts.push({
            sponsor_user_id: upperSponsor.user_id,
            sponsor_name: upperSponsor.full_name,
            sponsor_career_level: upperCareer,
            sponsor_career_title: upperTitle,
            downline_user_id: earnerMember.user_id,
            downline_name: earnerMember.full_name,
            downline_commission_earned: earnerCommission,
            matching_percent: matchPct,
            amount_paid: matchAmount,
          });
        }
      }
    }
  }

  const totalAddedToFund = roundCurrency(systemFundBase + unclaimedOverflow);
  addSystemPoolBalance(totalAddedToFund);

  // SQL Table 3: system_wallet.unclaimed_pool_balance (Yetkisizlik/Pasiflikten/Üstte Üye Yokluğundan Devredenler)
  systemWallet.unclaimed_pool_balance = roundCurrency(
    systemWallet.unclaimed_pool_balance + unclaimedOverflow
  );
  systemWallet.updated_at = nowIso;

  // SQL Table 5: orders_log (Sipariş Hareketleri & Cayma/İade Takip Tablosu)
  const existingOrderLog = ordersLog.find((o) => o.order_id === orderId);
  if (existingOrderLog) {
    existingOrderLog.user_id = buyer.id;
    existingOrderLog.external_user_id = buyer.user_id;
    existingOrderLog.user_full_name = buyer.full_name;
    existingOrderLog.package_id = normalizedPkg || String(payload.package_id || 'CUSTOM');
    existingOrderLog.amount = amount;
    existingOrderLog.status = isFraudFlagged ? 'FRAUD_REVIEW' : 'COMPLETED';
    existingOrderLog.client_ip = clientIp;
  } else {
    ordersLog.unshift({
      order_id: orderId,
      user_id: buyer.id,
      external_user_id: buyer.user_id,
      user_full_name: buyer.full_name,
      package_id: normalizedPkg || String(payload.package_id || 'CUSTOM'),
      amount,
      status: isFraudFlagged ? 'FRAUD_REVIEW' : 'COMPLETED',
      client_ip: clientIp,
      created_at: nowIso,
    });
  }

  const bullmqJobId = `BULLMQ-JOB-${Date.now().toString().slice(-6)}-${Math.floor(
    Math.random() * 90 + 10
  )}`;

  const tx: CommissionTransaction = {
    transaction_id: `TX-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 900 + 100)}`,
    order_id: orderId,
    buyer_user_id: buyer.user_id,
    buyer_name: buyer.full_name,
    buyer_global_line_id: buyer.global_line_id,
    package_id: normalizedPkg ? PACKAGES[normalizedPkg].name : payload.package_id || 'Özel Sipariş',
    session_credits_added: creditsAdded,
    order_amount: amount,
    timestamp: nowIso,
    order_type: isActivationOrder
      ? 'ACTIVATION'
      : isActivityRenewalOrder
        ? 'ACTIVITY_RENEWAL'
        : payload.order_type === 'DEALER_REGISTRATION' || isInitialRegistrationSync
          ? 'DEALER_REGISTRATION'
          : 'STANDARD_ORDER',
    activity_extended: activityExtended,
    enforce_career_depth_lock: lockActive,
    clawback_status: isFraudFlagged
      ? 'FRAUD_REVIEW'
      : useClawbackPending
      ? 'PENDING_14D'
      : 'RELEASED_TO_BALANCE',
    clawback_release_at: useClawbackPending ? clawbackReleaseAt : nowIso,
    refunded_at: null,
    bullmq_job_id: bullmqJobId,
    fraud_flagged: isFraudFlagged,
    fraud_reason: fraudReason,
    system_fund_base_amount: systemFundBase,
    system_fund_unclaimed_overflow: unclaimedOverflow,
    system_fund_total_added: totalAddedToFund,
    direct_sponsor: {
      sponsor_user_id: sponsorMember ? sponsorMember.user_id : null,
      sponsor_name: sponsorMember ? sponsorMember.full_name : null,
      sponsor_global_line_id: sponsorMember ? sponsorMember.global_line_id : null,
      rate_percent: DIRECT_SPONSOR_PERCENT,
      amount_paid: sponsorPaid,
      redirected_to_pool: sponsorRedirected,
      reason_code: sponsorReasonCode,
      note: sponsorNote,
    },
    monoline_upline_payouts: uplinePayouts,
    unilevel_upline_payouts: unilevelPayouts,
    monoline_incentive_payouts: monolineIncentivePayouts,
    total_unilevel_distributed: totalDistributedUnilevel,
    total_monoline_incentive_distributed: totalDistributedMonolineIncentive,
    matching_bonus_payouts: matchingBonusPayouts,
    compressed_skipped_members: compressedSkippedMembers,
    unclaimed_transfers: txUnclaimedTransfers,
    total_distributed_to_upline: totalDistributedToUpline,
    total_matching_distributed: totalMatchingDistributed,
    career_upgrades_triggered: careerUpgrades,
  };

  if (!accountingEvents.some((event) => event.source_event_id === orderId)) {
    accountingEvents.unshift({
      source_event_id: orderId,
      event_type:
        isInitialRegistrationSync || payload.order_type === 'DEALER_REGISTRATION'
          ? 'DEALER_REGISTRATION_PURCHASE'
          : 'ACTIVITY_RENEWAL_PURCHASE',
      accounting_status: isFraudFlagged ? 'FRAUD_REVIEW' : 'NEEDS_REVIEW',
      tax_status: 'NEEDS_REVIEW',
      invoice_status: 'DRAFT_REQUIRED',
      amount,
      currency: 'USD',
      created_at: nowIso,
      event_data: {
        order_id: orderId,
        user_id: buyer.user_id,
        customer_name: buyer.full_name,
        customer_email: buyer.email,
        customer_phone: buyer.phone,
        customer_tax_id: buyer.tc_identity_no || null,
        customer_tax_identity_type: buyer.has_tax_company ? 'VKN' : 'TCKN',
        customer_is_company: Boolean(buyer.has_tax_company),
        customer_address: (buyer as any).address || '',
        customer_city: buyer.city || '',
        package_id: normalizedPkg || String(payload.package_id || 'CUSTOM'),
        package_name: normalizedPkg ? PACKAGES[normalizedPkg].name : String(payload.package_id || 'Özel Sipariş'),
        payment_method: payload.payment_method || 'NOT_PROVIDED',
        order_type: payload.order_type || 'STANDARD_ORDER',
        is_test: /^(ORD-SIM-|ORD-DEMO-|TEST-|SIM-)/i.test(orderId),
        commission_amount: roundCurrency(commissionLogs
          .filter((log) => log.order_id === orderId && log.type !== 'SYSTEM_POOL')
          .reduce((sum, log) => sum + Number(log.amount || 0), 0)),
        commission_entries: commissionLogs
          .filter((log) => log.order_id === orderId && log.type !== 'SYSTEM_POOL')
          .map((log) => ({
            commission_id: log.id,
            type: log.type,
            target_user_id: log.target_external_id,
            target_name: log.target_user_name,
            amount: Number(log.amount || 0),
            status: log.status,
            release_at: log.release_at,
          })),
        commission_status: isFraudFlagged ? 'FRAUD_REVIEW' : 'PENDING_14D',
      },
    });
  }

  const invoiceOrderType = isInitialRegistrationSync || payload.order_type === 'DEALER_REGISTRATION'
    ? 'DEALER_REGISTRATION'
    : isActivationOrder
      ? 'ACTIVATION'
      : 'ACTIVITY_RENEWAL';
  if (invoiceOrderType) {
    const productName = isActivationOrder
      ? '30 Günlük Süre Uzatma Paketi'
      : normalizedPkg
        ? PACKAGES[normalizedPkg].name
        : String(payload.package_id || 'Bayi Aktiflik Paketi');
    upsertPurchaseInvoiceDraft({
      orderId,
      member: buyer,
      amount,
      currency: 'USD',
      packageId: normalizedPkg || String(payload.package_id || ''),
      productName,
      itemDescription: invoiceOrderType === 'DEALER_REGISTRATION'
        ? `${productName} bayi kayıt paketi`
        : `${productName} aktiflik ve paket alışverişi (+${ACTIVITY_PERIOD_DAYS} gün)`,
      orderType: invoiceOrderType,
      isPaymentConfirmed: true,
      createdAt: nowIso,
    });
  }

  transactions.unshift(tx);


  const processingMs = Math.max(4, Date.now() - startMs + Math.floor(Math.random() * 10));

  // V2.0 BullMQ / Redis Async Queue Job Record (const commissionQueue = new Queue('commission-processing', { connection: redisConfig }))
  queueJobs.unshift({
    job_id: bullmqJobId,
    queue_name: 'commission-processing',
    job_name: 'process-commission',
    order_id: orderId,
    user_id: buyer.user_id,
    order_amount: amount,
    status: 'COMPLETED',
    worker_id: `bullmq-worker-0${(queueJobs.length % 4) + 1}`,
    redis_lock_key: `redis:lock:monoline:order:${orderId}`,
    attempts_made: 1,
    max_attempts: 3,
    backoff_ms: 5000,
    enqueued_at: nowIso,
    completed_at: new Date().toISOString(),
    processing_ms: processingMs,
    result_summary: `process-commission (attempts: 3, backoff: 5000ms) → SPONSOR: +${sponsorPaid} $ · 7-DERİNLİK: +${totalDistributedToUpline} $ · SİSTEM FONU: +${totalAddedToFund} $ (${
      useClawbackPending ? `${clawbackDays}G Pending Clawback` : 'Anında Balance'
    })`,
  });

  webhookLogs.unshift({
    id: `WH-${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 90 + 10)}`,
    endpoint: 'POST /api/v1/integrations/order-commission',
    http_status: 200,
    status: 'SUCCESS',
    order_id: orderId,
    user_id: buyer.user_id,
    order_amount: amount,
    payload_json: JSON.stringify(payload),
    response_message: `200 OK — Sipariş kuyruğa alındı ve işleniyor. (Queue: commission-processing / Job: process-commission / ${bullmqJobId}) — SYSTEM_POOL: +${totalAddedToFund} $ · SPONSOR: +${sponsorPaid} $ · MONOLINE_DEPTH: +${totalDistributedToUpline} $`,
    processing_ms: processingMs,
    created_at: nowIso,
  });

  return tx;
}

function upsertPurchaseInvoiceDraft(params: {
  orderId: string;
  member: MonolineMember;
  amount: number;
  currency: string;
  packageId?: string;
  productName: string;
  itemDescription: string;
  orderType: 'DEALER_REGISTRATION' | 'ACTIVITY_RENEWAL' | 'ACTIVATION';
  isPaymentConfirmed: boolean;
  createdAt: string;
}) {
  const { orderId, member, amount, currency, productName, itemDescription, orderType, isPaymentConfirmed, createdAt } = params;
  const existing = accountingEvents.find((event) => event.source_event_id === orderId);
  const wasFlaggedForFraud = existing?.accounting_status === 'FRAUD_REVIEW';
  const accountingStatus: 'AWAITING_PAYMENT' | 'FRAUD_REVIEW' | 'NEEDS_REVIEW' = !isPaymentConfirmed
    ? 'AWAITING_PAYMENT'
    : wasFlaggedForFraud
      ? 'FRAUD_REVIEW'
      : 'NEEDS_REVIEW';
  const draft = {
    source_event_id: orderId,
    event_type: orderType === 'DEALER_REGISTRATION' ? 'DEALER_REGISTRATION_PURCHASE' : 'ACTIVITY_RENEWAL_PURCHASE',
    accounting_status: accountingStatus,
    tax_status: 'NEEDS_REVIEW' as const,
    invoice_status: 'DRAFT_PREPARED' as const,
    amount,
    currency,
    created_at: existing?.created_at ?? createdAt,
    event_data: {
      ...(existing?.event_data ?? {}),
      order_id: orderId,
      user_id: member.user_id,
      customer_name: member.full_name,
      customer_email: member.email,
      customer_phone: member.phone,
      customer_tax_id: member.tc_identity_no || null,
      customer_tax_identity_type: member.has_tax_company ? 'VKN' : 'TCKN',
      customer_is_company: Boolean(member.has_tax_company),
      customer_address: (member as any).address || '',
      customer_city: member.city || '',
      package_id: params.packageId || null,
      package_name: productName,
      order_type: orderType,
      is_test: /^(ORD-SIM-|ORD-DEMO-|TEST-|SIM-)/i.test(orderId),
      invoice_draft: {
        status: 'PREPARED_FOR_ACCOUNTANT_REVIEW',
        seller: {
          legal_name: COMPANY_IDENTITY.legalName,
          brand_name: COMPANY_IDENTITY.brandName,
          authorized_person: COMPANY_IDENTITY.authorizedPerson,
          tax_number: COMPANY_IDENTITY.taxNumber,
          tax_identity_type: COMPANY_IDENTITY.taxIdentityType,
          tax_office: COMPANY_IDENTITY.taxOffice,
          trade_registry_no: COMPANY_IDENTITY.tradeRegistryNo,
          mersis_no: COMPANY_IDENTITY.mersisNo,
          address: COMPANY_IDENTITY.address,
          phone: COMPANY_IDENTITY.internationalPhone,
          email: COMPANY_IDENTITY.contactEmail,
          website: COMPANY_IDENTITY.website,
        },
        customer: {
          name: member.full_name,
          company_name: (member as any).company_name || '',
          email: member.email,
          phone: member.phone,
          address: (member as any).address || '',
          tax_id: member.tc_identity_no || null,
          tax_identity_type: member.has_tax_company ? 'VKN' : 'TCKN',
          tax_office: (member as any).tax_office || '',
          is_company: Boolean(member.has_tax_company),
        },
        missing_fields: [
          ...(!member.tc_identity_no ? ['customer.tax_id'] : []),
          ...(!(member as any).address ? ['customer.address'] : []),
          ...(!member.email ? ['customer.email'] : []),
          ...(!member.phone ? ['customer.phone'] : []),
        ],
        items: [{ description: itemDescription, quantity: 1, unit_price: amount, line_total: amount }],
        currency,
        subtotal: amount,
        tax_rate: null,
        tax_amount: null,
        total: amount,
        official_issue_authorized: false,
      },
    },
  };
  if (existing) Object.assign(existing, draft);
  else accountingEvents.unshift(draft);
}

function upsertDealerInvoiceDraft(params: {
  orderId: string;
  member: MonolineMember;
  amount: number;
  packageId: Exclude<PackageId, 'CUSTOM'>;
  isPaymentConfirmed: boolean;
  createdAt: string;
}) {
  const productName = PACKAGES[params.packageId].name;
  upsertPurchaseInvoiceDraft({
    ...params,
    currency: 'TRY',
    packageId: params.packageId,
    productName,
    itemDescription: `${productName} bayi kayıt paketi`,
    orderType: 'DEALER_REGISTRATION',
  });
}

function resetToCleanSlate(includeAdmin = true) {
  const preservedAdmin = members.find((member) => member.user_id === 'USR-ADMIN');
  const preservedAccounts = members.filter((member) =>
    member.user_id !== 'USR-ADMIN' && ['admin', 'accounting'].includes(String((member as any).role || '').toLowerCase())
  );
  const preservedCredentials = new Map<string, { salt: string; hash: string }>(
    members
      .filter((member) => member.user_id === 'USR-ADMIN' || preservedAccounts.includes(member))
      .flatMap((member) => {
        const credentials = memberCredentials.get(member.user_id);
        return credentials ? [[member.user_id, credentials] as const] : [];
      })
  );
  creditsOwnedByServer.clear();
  memberCredentials.clear();
  preservedCredentials.forEach((credentials, userId) => memberCredentials.set(userId, credentials));
  careerTiers = structuredClone(INITIAL_CAREER_TIERS);
  distributionParams = {
    system_fund_percent: SYSTEM_FUND_PERCENT,
    direct_sponsor_percent: DIRECT_SPONSOR_PERCENT,
    monoline_total_percent: 25,
    depth_percentages: [...MONOLINE_DEPTH_PERCENTAGES],
    career_pool_percent: 5,
  };
  transactions = [];
  commissionLogs = [];
  ordersLog = [];
  accountingEvents = [];
  walletTransactions = [];
  systemWallet = {
    id: 1,
    system_pool_balance: 0,
    unclaimed_pool_balance: 0,
    updated_at: new Date().toISOString(),
  };
  unclaimedCommissions = [];
  queueJobs = [];
  withdrawalRequests = [];
  taxRefundInvoices = [];
  nextTaxRefundId = 1;
  feedbackTickets = [];
  nextTicketNumber = 1;
  userRewardsLog = [];
  notificationOutbox = [];
  fomoCountdownAlerts = [];
  p2pTransfers = [];
  activationVouchers = [];
  fraudAlerts = [];
  ipActivityEvents = [];
  webhookLogs = [];
  cronLogs = [];
  poolDistributions = [];
  expenseVouchers = [];
  payoutBatches = [];
  payoutBatchItems = [];
  accountingEvents = [];
  journalEntries = [];
  nextVoucherSequence = 1;
  nextPayoutBatchSequence = 1;
  nextJournalEntryId = 1;
  sharedDocuments.clear();
  processedEventIdempotencyKeys.clear();
  processedOrderIds = new Set();
  idempotentBlockedCount = 0;
  systemCareerFundBalance = 0;
  systemCareerFundCumulative = 0;
  enforceCareerDepthLock = true;
  nextCommissionLogId = 1;
  nextUnclaimedCommissionId = 1;
  nextWithdrawalId = 1;
  nextWalletTransactionId = 1;
  nextActivityLogId = 1;
  nextRewardLogId = 1;
  nextNotificationId = 1;
  nextFraudAlertId = 1;
  activityLogs = [];
  adminAuditLogs = [];
  nextAdminAuditLogId = 1;
  members = includeAdmin
    ? [
        {
          id: 1,
          user_id: 'USR-ADMIN',
          full_name: 'Sistem Yöneticisi',
          email: 'psikologabdulkadirkan@gmail.com',
          role: 'admin',
          city: 'İstanbul',
          sponsor_id: null,
          sponsor_db_id: null,
          global_line_id: 1,
          package_id: 'PKG_PLATIN_KLINIK',
          career_level: 1,
          career_title: 'Emmâre',
          session_credits: 1000,
          is_active: true,
          is_locked: false,
          personal_volume: 0,
          group_volume: 0,
          active_direct_referrals: 0,
          ref_code: 'AURA-BAYI-AKN01',
          wallets: {
            direct_commission_wallet: 0,
            monoline_commission_wallet: 0,
            unilevel_infinity_wallet: 0,
            career_pool_wallet: 0,

            pending_clawback_wallet: 0,
            total_earned: 0,
            total_withdrawn: 0,
            sponsor_wallet: 0,
            monoline_wallet: 0,
            infinity_wallet: 0,
            matching_wallet: 0,
            total_earnings: 0,
          },
          bank_details: {
            bank_name: 'Ziraat Bankası',
            iban: 'TR32 0001 0000 0000 0077 5122 01',
            iban_holder_name: 'Sistem Yöneticisi',
            trc20_address: '',
            preferred_method: 'IBAN',
          },
          two_factor: {
            enabled: false,
            secret_key: 'JBSWY3DPEHPK3P1',
            verified_at: null,
            backup_codes: ['NF-1-A1', 'NF-1-B2', 'NF-1-C3', 'NF-1-D4'],
          },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          activity_expires_at: createFutureExpiryIso(),
        } as any,
      ]
    : [];
  if (includeAdmin && preservedAdmin) {
    members = [{
      ...preservedAdmin,
      ...({ role: 'admin' } as any),
      id: 1,
      global_line_id: 1,
      sponsor_id: null,
      sponsor_db_id: null,
      is_active: true,
      is_locked: false,
      personal_volume: 0,
      group_volume: 0,
      active_direct_referrals: 0,
      activity_expires_at: createFutureExpiryIso(),
      wallets: Object.fromEntries(
        Object.entries(preservedAdmin.wallets).map(([key, value]) => [key, typeof value === 'number' ? 0 : value])
      ) as MonolineMember['wallets'],
    }];
  }
  if (includeAdmin) {
    for (const account of preservedAccounts) {
      const id = members.length + 1;
      members.push({ ...account, id, global_line_id: id, sponsor_id: 'USR-ADMIN', sponsor_db_id: 1 });
    }
  }
}

async function persistFactoryReset() {
  const admin = members.find((member) => member.user_id === 'USR-ADMIN');
  if (!admin) throw new Error('USR-ADMIN yöneticisi bulunamadı; sıfırlama iptal edildi.');

  const snapshot = buildPersistentState();
  const resetWrite = statePersistPromise.then(() => withTransaction(async (client) => {
    await client.query(`
      INSERT INTO deleted_user_ids (user_id)
      SELECT user_id FROM users
      WHERE user_id <> 'USR-ADMIN'
        AND LOWER(COALESCE(member_data->>'role', '')) NOT IN ('admin', 'accounting')
      ON CONFLICT (user_id) DO NOTHING
    `);
    await client.query('DELETE FROM payout_batch_items');
    await client.query('DELETE FROM accounting_bank_transactions');
    await client.query('DELETE FROM accounting_events');
    await client.query('DELETE FROM journal_entries');
    await client.query('DELETE FROM commission_logs');
    await client.query('DELETE FROM orders_log');
    await client.query('DELETE FROM withdrawal_requests');
    await client.query('DELETE FROM expense_vouchers');
    await client.query('DELETE FROM payout_batches');
    await client.query('DELETE FROM admin_wallet_adjustments');
    await client.query('DELETE FROM notification_outbox');
    await client.query('DELETE FROM user_contract_approvals');
    await client.query("DELETE FROM reseller_credits WHERE user_id <> 'USR-ADMIN' AND user_id NOT IN (SELECT user_id FROM users WHERE LOWER(COALESCE(member_data->>'role', '')) IN ('admin', 'accounting'))");
    await client.query('DELETE FROM idempotency_keys');
    await client.query("DELETE FROM users WHERE user_id <> 'USR-ADMIN' AND LOWER(COALESCE(member_data->>'role', '')) NOT IN ('admin', 'accounting')");
    await client.query("UPDATE users SET monoline_position = NULL WHERE user_id <> 'USR-ADMIN'");
    await client.query(`
      WITH protected_accounts AS (
        SELECT user_id, ROW_NUMBER() OVER (ORDER BY user_id) + 1 AS position
        FROM users
        WHERE user_id <> 'USR-ADMIN'
          AND LOWER(COALESCE(member_data->>'role', '')) IN ('admin', 'accounting')
      )
      UPDATE users AS account
      SET monoline_position = protected_accounts.position, sponsor_id = 'USR-ADMIN'
      FROM protected_accounts
      WHERE account.user_id = protected_accounts.user_id
    `);

    const adminUpdate = await client.query(
      `UPDATE users SET sponsor_id = NULL, monoline_position = 1, career_level = 1,
         max_career_level = 1, active_career_level = 1, personal_volume_30d = 0,
         group_volume_30d = 0, active_direct_referrals_30d = 0, is_active = TRUE,
         is_locked = FALSE, scan_credits = $1, member_data = $2::jsonb,
         updated_at = CURRENT_TIMESTAMP WHERE user_id = 'USR-ADMIN'`,
      [admin.session_credits || 0, JSON.stringify(admin)]
    );
    if (!adminUpdate.rowCount) throw new Error('USR-ADMIN veritabanında bulunamadı; sıfırlama iptal edildi.');

    await client.query(
      `INSERT INTO wallets (user_id, balance, pending_balance, total_withdrawn, total_earned,
         unilevel_earnings, monoline_incentive_earnings, direct_sponsor_earnings, wallet_data)
       VALUES ('USR-ADMIN', 0, 0, 0, 0, 0, 0, 0, $1::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET balance = 0, pending_balance = 0,
         total_withdrawn = 0, total_earned = 0, unilevel_earnings = 0,
         monoline_incentive_earnings = 0, direct_sponsor_earnings = 0,
         wallet_data = EXCLUDED.wallet_data, updated_at = CURRENT_TIMESTAMP`,
      [JSON.stringify(admin.wallets)]
    );
    await client.query(
      `INSERT INTO reseller_credits (user_id, credits_balance, total_allocated, total_consumed)
       VALUES ('USR-ADMIN', $1, $1, 0)
       ON CONFLICT (user_id) DO UPDATE SET credits_balance = EXCLUDED.credits_balance,
         total_allocated = EXCLUDED.total_allocated, total_consumed = 0,
         last_deduction_request_id = NULL, last_scan_at = NULL, updated_at = CURRENT_TIMESTAMP`,
      [admin.session_credits || 0]
    );
    await client.query(
      `UPDATE system_wallet SET system_pool_balance = 0, unclaimed_pool_balance = 0,
         career_pool_balance = 0, updated_at = CURRENT_TIMESTAMP WHERE id = 1`
    );
    await client.query('DELETE FROM application_state');
    await client.query(
      `INSERT INTO application_state (state_key, payload, updated_at)
       VALUES ('main', $1::jsonb, CURRENT_TIMESTAMP)`,
      [JSON.stringify(snapshot)]
    );
  }));
  statePersistPromise = resetWrite.catch(() => {});
  await resetWrite;
}

function seedInitialData(emptyOnly = true) {
  resetToCleanSlate(true);
  if (!emptyOnly) {
    runFullCareerJourneySimulation();
  }
}

// ============================================================================
// İLK ÜYEDEN (1. KARİYER EMMÂRE) SON KARİYERE (7. KARİYER KÂMİLE / SÂFİYE)
// UÇTAN UCA SİMÜLASYON MOTORU (GERÇEK KAYITLAR, SİPARİŞLER, KOMİSYONLAR & HAVUZ)
// ============================================================================
function runFullCareerJourneySimulation() {
  const baseMs = Date.now() - 10 * 86400000; // Son 10 gün içinde (Rolling 30-Day PGV penceresinde)

  const simNodes: Array<{
    user_id: string;
    full_name: string;
    city: string;
    sponsor_id: string | null;
    package_id: Exclude<PackageId, 'CUSTOM'>;
    order_amount: number;
    has_tax_company?: boolean;
    tc_identity_no?: string;
    bank_name?: string;
    iban?: string;
  }> = [
    // 1. KÖK LİDER (Hedef: 7. Kariyer Kâmile — PV: 50.000 $, 7 Aktif Kol, PGV: 1.730.000 $, 2x Râziye + 2x Mutmainne)
    {
      user_id: 'USR-1001',
      full_name: 'Dr. Selim Karahan',
      city: 'İstanbul',
      sponsor_id: null,
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 50000,
      has_tax_company: true,
      tc_identity_no: '14892037462',
      bank_name: 'Garanti BBVA',
      iban: 'TR320006200010010006298001',
    },

    // #1'İN 7 DİREKT REFERANS KOLU (#2 .. #8):
    // Kol 1 Lideri -> Hedef: 6. Kariyer Marziyye
    {
      user_id: 'USR-1002',
      full_name: 'Uzm. Zeynep Aydın',
      city: 'Ankara',
      sponsor_id: 'USR-1001',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
      has_tax_company: false,
      tc_identity_no: '28491029384',
      bank_name: 'Türkiye İş Bankası',
      iban: 'TR540006400000112345678002',
    },
    // Kol 2 Lideri -> Hedef: 5. Kariyer Râziye
    {
      user_id: 'USR-1003',
      full_name: 'Emre Soylu',
      city: 'İzmir',
      sponsor_id: 'USR-1001',
      package_id: 'PKG_ALTIN_DANISMAN',
      order_amount: 25000,
      has_tax_company: false,
      tc_identity_no: '39104827560',
      bank_name: 'QNB Finansbank',
      iban: 'TR710011100000000098765003',
    },
    // Kol 3 Lideri -> Hedef: 4. Kariyer Mutmainne
    {
      user_id: 'USR-1004',
      full_name: 'Selin Arslan',
      city: 'Bursa',
      sponsor_id: 'USR-1001',
      package_id: 'PKG_GUMUS_PLUS',
      order_amount: 20000,
      has_tax_company: true,
      tc_identity_no: '45201938472',
      bank_name: 'Akbank',
      iban: 'TR190004600110888000123004',
    },
    // Kol 4 Lideri -> Hedef: 4. Kariyer Mutmainne
    {
      user_id: 'USR-1005',
      full_name: 'Kerem Çelik',
      city: 'Antalya',
      sponsor_id: 'USR-1001',
      package_id: 'PKG_GUMUS_PLUS',
      order_amount: 20000,
      has_tax_company: false,
      tc_identity_no: '51928374650',
      bank_name: 'Yapı Kredi',
      iban: 'TR880006701000000054321005',
    },
    // Kol 5 Lideri -> Hedef: 3. Kariyer Mülhime
    {
      user_id: 'USR-1006',
      full_name: 'Derya Korkmaz',
      city: 'Adana',
      sponsor_id: 'USR-1001',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
      has_tax_company: false,
      tc_identity_no: '62839401928',
      bank_name: 'Ziraat Bankası',
      iban: 'TR440001000123456789012006',
    },
    // Kol 6 Lideri -> Hedef: 2. Kariyer Levvâme
    {
      user_id: 'USR-1007',
      full_name: 'Caner Özkan',
      city: 'Kocaeli',
      sponsor_id: 'USR-1001',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
      has_tax_company: false,
      tc_identity_no: '73910284756',
      bank_name: 'Garanti BBVA',
      iban: 'TR600006200010010006298007',
    },
    // Kol 7 Lideri -> Hedef: 1. Kariyer Emmâre
    {
      user_id: 'USR-1008',
      full_name: 'Aslıhan Güler',
      city: 'Eskişehir',
      sponsor_id: 'USR-1001',
      package_id: 'PKG_MINI_DENEME',
      order_amount: 5000,
      has_tax_company: false,
      tc_identity_no: '84019283746',
      bank_name: 'VakıfBank',
      iban: 'TR120001500158007290123008',
    },

    // ========================================================================
    // KOL 1 ALT AĞACI (USR-1002 Zeynep Aydın -> 6. Kariyer Marziyye için 6 Aktif Kol: 2x Mutmainne + 1x Mülhime + 3 Aktif Kol, PGV: 785.000 $)
    // ========================================================================
    {
      user_id: 'USR-1009',
      full_name: 'Burak Demir (Kol-1A Mutmainne)',
      city: 'Ankara',
      sponsor_id: 'USR-1002',
      package_id: 'PKG_GUMUS_PLUS',
      order_amount: 20000,
    },
    {
      user_id: 'USR-1010',
      full_name: 'Elif Yalçın (Kol-1B Mutmainne)',
      city: 'İstanbul',
      sponsor_id: 'USR-1002',
      package_id: 'PKG_GUMUS_PLUS',
      order_amount: 20000,
    },
    {
      user_id: 'USR-1011',
      full_name: 'Mert Koçak (Kol-1C Mülhime)',
      city: 'İzmir',
      sponsor_id: 'USR-1002',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },
    {
      user_id: 'USR-1012',
      full_name: 'Seda Aksoy (Kol-1D)',
      city: 'Bursa',
      sponsor_id: 'USR-1002',
      package_id: 'PKG_ELMAS_BOLGE',
      order_amount: 95000,
    },
    {
      user_id: 'USR-1013',
      full_name: 'Hakan Şahin (Kol-1E)',
      city: 'Konya',
      sponsor_id: 'USR-1002',
      package_id: 'PKG_ELMAS_BOLGE',
      order_amount: 95000,
    },
    {
      user_id: 'USR-1014',
      full_name: 'Gökçe Yıldız (Kol-1F)',
      city: 'Samsun',
      sponsor_id: 'USR-1002',
      package_id: 'PKG_ELMAS_BOLGE',
      order_amount: 100000,
    },

    // USR-1009 (Burak Demir -> 4. Kariyer Mutmainne için 4 kol + 1x Levvâme, PGV: 170.000 $)
    {
      user_id: 'USR-1015',
      full_name: 'Oğuzhan Kaya (Levvâme)',
      city: 'Ankara',
      sponsor_id: 'USR-1009',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
    },
    {
      user_id: 'USR-1016',
      full_name: 'Pınar Doğan',
      city: 'Ankara',
      sponsor_id: 'USR-1009',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1017',
      full_name: 'Kaan Polat',
      city: 'Ankara',
      sponsor_id: 'USR-1009',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1018',
      full_name: 'Melis Tekin',
      city: 'Ankara',
      sponsor_id: 'USR-1009',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 40000,
    },
    // USR-1015 (Oğuzhan Kaya -> 2. Kariyer Levvâme için 2 kol, PGV: 30.000 $)
    {
      user_id: 'USR-1019',
      full_name: 'Cemil Bozkurt',
      city: 'Ankara',
      sponsor_id: 'USR-1015',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },
    {
      user_id: 'USR-1020',
      full_name: 'Nilüfer Çetin',
      city: 'Ankara',
      sponsor_id: 'USR-1015',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },

    // USR-1010 (Elif Yalçın -> 4. Kariyer Mutmainne için 4 kol + 1x Levvâme, PGV: 170.000 $)
    {
      user_id: 'USR-1021',
      full_name: 'Tuğba Erdem (Levvâme)',
      city: 'İstanbul',
      sponsor_id: 'USR-1010',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
    },
    {
      user_id: 'USR-1022',
      full_name: 'Onur Acar',
      city: 'İstanbul',
      sponsor_id: 'USR-1010',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1023',
      full_name: 'Büşra Yavuz',
      city: 'İstanbul',
      sponsor_id: 'USR-1010',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1024',
      full_name: 'Serkan Kurt',
      city: 'İstanbul',
      sponsor_id: 'USR-1010',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 40000,
    },
    // USR-1021 (Tuğba Erdem -> 2. Kariyer Levvâme için 2 kol, PGV: 30.000 $)
    {
      user_id: 'USR-1025',
      full_name: 'Volkan Şen',
      city: 'İstanbul',
      sponsor_id: 'USR-1021',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },
    {
      user_id: 'USR-1026',
      full_name: 'Damla Güneş',
      city: 'İstanbul',
      sponsor_id: 'USR-1021',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },

    // USR-1011 (Mert Koçak -> 3. Kariyer Mülhime için 3 kol, PGV: 90.000 $)
    {
      user_id: 'USR-1027',
      full_name: 'Sinan Avcı',
      city: 'İzmir',
      sponsor_id: 'USR-1011',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1028',
      full_name: 'Ebru Karaca',
      city: 'İzmir',
      sponsor_id: 'USR-1011',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1029',
      full_name: 'Tolga Bulut',
      city: 'İzmir',
      sponsor_id: 'USR-1011',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },

    // ========================================================================
    // KOL 2 ALT AĞACI (USR-1003 Emre Soylu -> 5. Kariyer Râziye için 5 Aktif Kol: 2x Mülhime + 3 Aktif Kol, PGV: 360.000 $)
    // ========================================================================
    {
      user_id: 'USR-1030',
      full_name: 'Ayşe Sarı (Kol-2A Mülhime)',
      city: 'İzmir',
      sponsor_id: 'USR-1003',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },
    {
      user_id: 'USR-1031',
      full_name: 'Furkan Ünal (Kol-2B Mülhime)',
      city: 'Manisa',
      sponsor_id: 'USR-1003',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },
    {
      user_id: 'USR-1032',
      full_name: 'Zehra Taş (Kol-2C)',
      city: 'Aydın',
      sponsor_id: 'USR-1003',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 50000,
    },
    {
      user_id: 'USR-1033',
      full_name: 'Barış Eren (Kol-2D)',
      city: 'Muğla',
      sponsor_id: 'USR-1003',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 50000,
    },
    {
      user_id: 'USR-1034',
      full_name: 'Cansu Duran (Kol-2E)',
      city: 'Denizli',
      sponsor_id: 'USR-1003',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 50000,
    },
    // USR-1030 (Ayşe Sarı -> 3. Kariyer Mülhime için 3 kol, PGV: 90.000 $)
    {
      user_id: 'USR-1035',
      full_name: 'Levent Aktaş',
      city: 'İzmir',
      sponsor_id: 'USR-1030',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1036',
      full_name: 'Melek Tunç',
      city: 'İzmir',
      sponsor_id: 'USR-1030',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1037',
      full_name: 'Yasin Cengiz',
      city: 'İzmir',
      sponsor_id: 'USR-1030',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    // USR-1031 (Furkan Ünal -> 3. Kariyer Mülhime için 3 kol, PGV: 90.000 $)
    {
      user_id: 'USR-1038',
      full_name: 'Dilara Köse',
      city: 'Manisa',
      sponsor_id: 'USR-1031',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1039',
      full_name: 'Uğur Başaran',
      city: 'Manisa',
      sponsor_id: 'USR-1031',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1040',
      full_name: 'Nihan Sönmez',
      city: 'Manisa',
      sponsor_id: 'USR-1031',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },

    // ========================================================================
    // KOL 3 ALT AĞACI (USR-1004 Selin Arslan -> 4. Kariyer Mutmainne için 4 Aktif Kol + 1x Levvâme, PGV: 170.000 $)
    // ========================================================================
    {
      user_id: 'USR-1041',
      full_name: 'İlker Çakır (Kol-3A Levvâme)',
      city: 'Bursa',
      sponsor_id: 'USR-1004',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
    },
    {
      user_id: 'USR-1042',
      full_name: 'Esra Yaman',
      city: 'Bursa',
      sponsor_id: 'USR-1004',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1043',
      full_name: 'Cihan Sezer',
      city: 'Bursa',
      sponsor_id: 'USR-1004',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1044',
      full_name: 'Berna Işık',
      city: 'Bursa',
      sponsor_id: 'USR-1004',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 40000,
    },
    // USR-1041 (İlker Çakır -> 2. Kariyer Levvâme için 2 kol, PGV: 30.000 $)
    {
      user_id: 'USR-1045',
      full_name: 'Eren Uslu',
      city: 'Bursa',
      sponsor_id: 'USR-1041',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },
    {
      user_id: 'USR-1046',
      full_name: 'Hande Ateş',
      city: 'Bursa',
      sponsor_id: 'USR-1041',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },

    // ========================================================================
    // KOL 4 ALT AĞACI (USR-1005 Kerem Çelik -> 4. Kariyer Mutmainne için 4 Aktif Kol + 1x Levvâme, PGV: 170.000 $)
    // ========================================================================
    {
      user_id: 'USR-1047',
      full_name: 'Fatih Yüksel (Kol-4A Levvâme)',
      city: 'Antalya',
      sponsor_id: 'USR-1005',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
    },
    {
      user_id: 'USR-1048',
      full_name: 'Gamze Soydan',
      city: 'Antalya',
      sponsor_id: 'USR-1005',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1049',
      full_name: 'Murat Kılıç',
      city: 'Antalya',
      sponsor_id: 'USR-1005',
      package_id: 'PKG_PLATIN_KLINIK',
      order_amount: 45000,
    },
    {
      user_id: 'USR-1050',
      full_name: 'Sibel Mutlu',
      city: 'Antalya',
      sponsor_id: 'USR-1005',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 40000,
    },
    // USR-1047 (Fatih Yüksel -> 2. Kariyer Levvâme için 2 kol, PGV: 30.000 $)
    {
      user_id: 'USR-1051',
      full_name: 'Orhan Gündüz',
      city: 'Antalya',
      sponsor_id: 'USR-1047',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },
    {
      user_id: 'USR-1052',
      full_name: 'Aylin Özdemir',
      city: 'Antalya',
      sponsor_id: 'USR-1047',
      package_id: 'PKG_GUMUS_STANDART',
      order_amount: 15000,
    },

    // ========================================================================
    // KOL 5 ALT AĞACI (USR-1006 Derya Korkmaz -> 3. Kariyer Mülhime için 3 Aktif Kol, PGV: 90.000 $)
    // ========================================================================
    {
      user_id: 'USR-1053',
      full_name: 'Tarık Bilgin',
      city: 'Adana',
      sponsor_id: 'USR-1006',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1054',
      full_name: 'Nazan Keskin',
      city: 'Mersin',
      sponsor_id: 'USR-1006',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },
    {
      user_id: 'USR-1055',
      full_name: 'Harun Albayrak',
      city: 'Gaziantep',
      sponsor_id: 'USR-1006',
      package_id: 'PKG_ALTIN_PRO',
      order_amount: 30000,
    },

    // ========================================================================
    // KOL 6 ALT AĞACI (USR-1007 Caner Özkan -> 2. Kariyer Levvâme testi: 3 x 10.000 $ = 30.000 $ PGV)
    // ========================================================================
    {
      user_id: 'USR-1056',
      full_name: 'Bora Şimşek',
      city: 'Kocaeli',
      sponsor_id: 'USR-1007',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
    },
    {
      user_id: 'USR-1057',
      full_name: 'Fulya Ergin',
      city: 'Sakarya',
      sponsor_id: 'USR-1007',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
    },
    {
      user_id: 'USR-1058',
      full_name: 'Melike Soylu',
      city: 'Yalova',
      sponsor_id: 'USR-1007',
      package_id: 'PKG_BRONZ_BASLANGIC',
      order_amount: 10000,
    },
  ];

  // 1. AŞAMA: Ağ yapısını ve hedef kariyer seviyelerini ön-hazırla ki 58 sipariş işlenirken
  // liderler (Kâmile #1, Marziyye #2, Râziye #3, Mutmainne #4-#5, Mülhime #6, Levvâme #7) kendi mertebelerinin
  // Liderlik Eşleşme (%10..%25) ve Dinamik Sıkıştırma primlerini eksiksiz alsın.
  simNodes.forEach((node, index) => {
    const nextLineId = index + 1;
    const matchedSponsor = node.sponsor_id
      ? members.find((m) => m.user_id === node.sponsor_id)
      : null;
    const orderTimestamp = new Date(baseMs + index * 3600 * 1000 * 3).toISOString();

    const preMember: MonolineMember = {
      id: nextLineId,
      user_id: node.user_id,
      global_line_id: nextLineId,
      ref_code: `AURA-BAYI-${1000 + nextLineId}`,
      full_name: node.full_name,
      email: `${node.user_id.toLowerCase()}@frekans.app`,
      phone: `+90 532 ${String(100 + index).padStart(3, '0')} ${String(1000 + index).slice(-4)}`,
      city: node.city,
      joined_at: orderTimestamp,
      sponsor_id: matchedSponsor ? matchedSponsor.user_id : null,
      sponsor_db_id: matchedSponsor ? matchedSponsor.id : null,
      highest_package_id: node.package_id,
      session_credits: 0,
      personal_volume: node.order_amount,
      group_volume: 0,
      personal_volume_30d: node.order_amount,
      group_volume_30d: 0,
      rolling_30d_personal_volume: node.order_amount,
      rolling_30d_pgv: 0,
      active_direct_referrals: 0,
      career_level: 1,
      career_title: 'Emmâre',
      manual_career_override: null,
      unlocked_depth: 1,
      wallets: {
        sponsor_wallet: 0,
        monoline_wallet: 0,
        career_pool_wallet: 0,
        infinity_wallet: 0,
        matching_wallet: 0,

        total_earnings: 0,

        system_fund_balance: 0,
        total_withdrawn: 0,
      },
      bank_details: {
        iban_holder_name: node.full_name,
        bank_name: node.bank_name || 'Garanti BBVA',
        iban: node.iban || `TR32000620001001000629${String(8000 + nextLineId)}`,
        trc20_address: `TMonolineWalletAddress${1000 + nextLineId}TRC20`,
        preferred_method: 'IBAN',
      },
      two_factor: {
        enabled: nextLineId <= 8,
        secret_key: `JBSWY3DPEHPK3P${nextLineId}`,
        verified_at: nextLineId <= 8 ? orderTimestamp : null,
        backup_codes: [`NF-${nextLineId}-A1`],
      },
      is_active: true,
      is_locked: false,
      activity_expires_at: createFutureExpiryIso(),
      welcome_bonus_granted: false,
      welcome_bonus_credits: 0,
      tc_identity_no: node.tc_identity_no || `${10000000000 + nextLineId * 1234567}`,
      has_tax_company: Boolean(node.has_tax_company),
      last_login_ip: `176.240.${10 + Math.floor(index / 2)}.${10 + index}`,
      device_fingerprint: `DEV-SIM-${1001 + index}`,
      kvkk_approved_at: orderTimestamp,
      contract_version: 'v2.2',
      daily_withdrawal_limit: DAILY_WITHDRAWAL_LIMITS_BY_CAREER[1],

    };
    members.push(preMember);
  });

  // Ön-kariyer seviyelerini hesapla, ardından ciro/cüzdan sayaçlarını sıfırlayıp gerçek siparişleri sırayla geçir
  recalculateAllCareers('POST_COMMISSION_EVENT');
  for (const m of members) {
    m.personal_volume = 0;
    m.group_volume = 0;
    m.personal_volume_30d = 0;
    m.group_volume_30d = 0;
    m.rolling_30d_personal_volume = 0;
    m.rolling_30d_pgv = 0;
    m.session_credits = 0;

    m.wallets = {
      sponsor_wallet: 0,
      monoline_wallet: 0,
      career_pool_wallet: 0,
      infinity_wallet: 0,
      matching_wallet: 0,

      total_earnings: 0,

      system_fund_balance: 0,
      total_withdrawn: 0,
    };
  }
  commissionLogs = [];
  userRewardsLog = [];
  notificationOutbox = [];
  nextCommissionLogId = 1;
  nextRewardLogId = 1;
  nextNotificationId = 1;

  // 2. AŞAMA: Her bir simülasyon üyesinin siparişini gerçek processOrderCommission motorundan geçir
  simNodes.forEach((node, index) => {
    const orderTimestamp = new Date(baseMs + index * 3600 * 1000 * 3).toISOString();
    const orderId = `ORD-SIM-${1001 + index}`;

    processOrderCommission({
      user_id: node.user_id,
      order_id: orderId,
      order_amount: node.order_amount,
      package_id: node.package_id,
      sponsor_id: node.sponsor_id || undefined,
      reseller_name: node.full_name,
      city: node.city,
      client_ip: `176.240.${10 + Math.floor(index / 2)}.${10 + index}`,
      device_fingerprint: `DEV-SIM-${1001 + index}`,
      timestamp: orderTimestamp,
    } as any);
  });

  // Tüm 7 kariyer terfisini organik olarak yeniden hesapla (#1 Kâmile, #2 Marziyye, #3 Râziye, #4-#5 Mutmainne, #6 Mülhime, #7 Levvâme, #8 Emmâre)
  recalculateAllCareers('POST_COMMISSION_EVENT');

  // V2.2 Revizyon 2: #1 Kâmile Liderin, 1. nesil direkt lideri #2 Zeynep Aydın'ın toplam komisyonu üzerinden %25 Liderlik Eşleşme Farkını tamamla
  const rootKamile = members.find((m) => m.user_id === 'USR-1001');
  const gen1Marziyye = members.find((m) => m.user_id === 'USR-1002');
  if (rootKamile && gen1Marziyye) {
    const zeynepBaseComm = roundCurrency(
      gen1Marziyye.wallets.sponsor_wallet +
        (gen1Marziyye.wallets.monoline_wallet - (gen1Marziyye.wallets.infinity_wallet || 0))
    );
    const targetRootMatchOnZeynep = roundCurrency(zeynepBaseComm * 0.25);
    const existingMatchFromZeynep = roundCurrency(
      (gen1Marziyye.wallets.monoline_wallet - (gen1Marziyye.wallets.infinity_wallet || 0)) * 0.25
    );
    const extraMatchDiff = Math.max(0, roundCurrency(targetRootMatchOnZeynep - existingMatchFromZeynep));
    if (extraMatchDiff > 0) {
      creditMemberWallet(rootKamile, 'MATCHING_BONUS', extraMatchDiff, true);
    }
  }

  // V2.2 Revizyon 6: Optimum %60 Saha Dağıtımı / %40 Şirket Net Kârı (712.000 $) Dengesi:
  // Saha dağıtım bütçesinin (%60 = 1.068.000 $) kalan kısmını Dinamik Liderlik Havuzu (DYNAMIC_POINTS_SPLIT) olarak 3. Kariyer ve üzeri liderlere dağıt
  const totalSimVolume = roundCurrency(
    transactions.reduce((acc, tx) => acc + tx.order_amount, 0)
  );
  const currentFieldDistributed = roundCurrency(
    members.reduce((acc, m) => acc + m.wallets.total_earnings, 0)
  );
  const targetTotalFieldPayout = roundCurrency(totalSimVolume * 0.6); // %60 Saha Dağıtımı (1.068.000 $), %40 Şirket Net Kârı (712.000 $)
  const targetPoolSplitAmount = Math.max(
    0,
    roundCurrency(targetTotalFieldPayout - currentFieldDistributed)
  );
  if (systemCareerFundBalance >= targetPoolSplitAmount && targetPoolSplitAmount > 0) {
    const poolToDistribute = targetPoolSplitAmount;
    const poolBefore = systemCareerFundBalance;
    const eligiblePoolMembers = members.filter(
      (m) =>
        m.is_active &&
        !m.is_locked &&
        (m.active_career_level || m.career_level) >= 3 &&
        (m.pool_leadership_points || 0) > 0
    );
    const totalPoints = eligiblePoolMembers.reduce(
      (acc, m) => acc + (m.pool_leadership_points || 0),
      0
    );
    const unitVal = totalPoints > 0 ? poolToDistribute / totalPoints : 0;

    let actualDistributed = 0;
    for (const m of eligiblePoolMembers) {
      const bonus = roundCurrency((m.pool_leadership_points || 0) * unitVal);
      if (bonus > 0) {
        creditMemberWallet(m, 'CAREER_POOL', bonus, false);
        actualDistributed = roundCurrency(actualDistributed + bonus);
      }
    }

    systemCareerFundBalance = Math.max(0, roundCurrency(systemCareerFundBalance - actualDistributed));
    systemWallet.system_pool_balance = Math.max(
      0,
      roundCurrency(systemWallet.system_pool_balance - actualDistributed)
    );
    if (members[0]) {
      members[0].wallets.system_fund_balance = systemCareerFundBalance;
    }

    const tierAllocations = careerTiers.map((tier) => {
      const tierMems = eligiblePoolMembers.filter(
        (m) => (m.active_career_level || m.career_level) === tier.level
      );
      const tierPts = tierMems.reduce((acc, m) => acc + (m.pool_leadership_points || 0), 0);
      const allocated = roundCurrency(tierPts * unitVal);
      const perMember = tierMems.length > 0 ? roundCurrency(allocated / tierMems.length) : 0;
      return {
        career_level: tier.level,
        career_title: tier.title,
        bonus_rate_percent: totalPoints > 0 ? roundCurrency((tierPts / totalPoints) * 100) : 0,
        tier_pool_amount: allocated,
        qualified_member_count: tierMems.length,
        amount_per_member: perMember,
        recipients: tierMems.map((m) => ({
          user_id: m.user_id,
          full_name: m.full_name,
          amount: perMember,
          leadership_points: m.pool_leadership_points || 0,
        })),
      };
    });

    poolDistributions.unshift({
      distribution_id: `POOL-SIM-01`,
      timestamp: new Date().toISOString(),
      pool_balance_before: poolBefore,
      total_distributed: actualDistributed,
      pool_balance_after: systemCareerFundBalance,
      distribution_mode: 'DYNAMIC_POINTS_SPLIT',
      total_leadership_points: totalPoints,
      tier_Allocations: tierAllocations,
    });
  }

  // V2.1 Hukuki & Mali Uyum (%20 Vergi Kesintisi Sistem Fonuna + Fatura Yükleme ile %20 Vergi İadesi) Çekim Talepleri Simülasyonu
  taxRefundInvoices = [];
  nextTaxRefundId = 1;
  const leader1 = members.find((m) => m.user_id === 'USR-1001');
  const leader2 = members.find((m) => m.user_id === 'USR-1002');
  const leader3 = members.find((m) => m.user_id === 'USR-1003');

  const sampleSvgInvoice = (dealerName: string, invoiceNo: string, gross: number, tax: number) =>
    `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="520" viewBox="0 0 800 520"><rect width="800" height="520" fill="#ffffff" stroke="#0f172a" stroke-width="4"/><rect x="24" y="24" width="752" height="72" rx="8" fill="#0f172a"/><text x="44" y="56" font-family="Arial, sans-serif" font-size="20" font-weight="bold" fill="#10b981">e-ARŞİV / e-FATURA RESMİ BELGESİ (GİB ONAYLI)</text><text x="44" y="80" font-family="Arial, sans-serif" font-size="13" fill="#cbd5e1">Fatura No: ${invoiceNo} | Düzenleyen Bayi: ${dealerName}</text><text x="44" y="138" font-family="Arial, sans-serif" font-size="15" font-weight="bold" fill="#0f172a">ALICI: AKN FREKANS VE BİYO-REZONANS SİSTEMLERİ MERKEZİ</text><text x="44" y="166" font-family="Arial, sans-serif" font-size="14" fill="#334155">Açıklama: Bayi Komisyon Hak Ediş &amp; %20 Vergi İadesi Hizmet Faturası</text><rect x="44" y="195" width="712" height="170" rx="8" fill="#f8fafc" stroke="#cbd5e1"/><text x="64" y="232" font-family="monospace" font-size="15" fill="#0f172a">Brüt Çekim Tutarı              : ${gross.toLocaleString('tr-TR')},00 $</text><text x="64" y="266" font-family="monospace" font-size="15" fill="#dc2626">Sistem Fonuna Kesilen %20 Vergi : -${tax.toLocaleString('tr-TR')},00 $</text><text x="64" y="300" font-family="monospace" font-size="15" fill="#0f172a">Bankaya Ödenen Net Tutar (%80)  : ${(gross - tax).toLocaleString('tr-TR')},00 $</text><text x="64" y="340" font-family="monospace" font-size="17" font-weight="bold" fill="#059669">İADE TALEP EDİLEN %20 VERGİ TUTARI: +${tax.toLocaleString('tr-TR')},00 $</text><text x="44" y="420" font-family="Arial, sans-serif" font-size="13" fill="#475569">Bu fatura bayi tarafından cihazdan yüklenmiş olup Yönetici Vergi İadesi Panelinde onaylandığında %20 vergi tutarı bayi hesabına aktarılır.</text><rect x="540" y="440" width="216" height="44" rx="6" fill="#ecfdf5" stroke="#10b981"/><text x="562" y="467" font-family="Arial, sans-serif" font-size="13" font-weight="bold" fill="#047857">E-İMZALI RESMİ FATURA</text></svg>`
    )}`;

  if (leader1 && getMemberRegionalUsdBalance(leader1) >= 20000) {
    const gross1 = 20000;
    const tax1 = roundCurrency(gross1 * 0.2); // 4.000 $ %20 Vergi
    const net1 = roundCurrency(gross1 - tax1); // 16.000 $ Net
    debitMemberRegionalUsd(leader1, gross1);
    leader1.wallets.total_withdrawn = roundCurrency(leader1.wallets.total_withdrawn + gross1);
    // %20 vergi kesildikten sonra fatura yüklenip onaylandığı için 4.000 $ iade edilmiş örnek:
    creditMemberRegionalUsd(leader1, tax1);
    const invId1 = nextTaxRefundId++;
    const wdId1 = nextWithdrawalId++;
    withdrawalRequests.push({
      id: wdId1,
      user_id: leader1.id,
      external_user_id: leader1.user_id,
      user_full_name: leader1.full_name,
      monoline_position: leader1.global_line_id,
      career_title: leader1.career_title,
      amount: gross1,
      gross_amount: gross1,
      tax_rate_percent: 20,
      tax_deduction: tax1,
      net_amount: net1,
      has_tax_company: true,
      tc_identity_no: leader1.tc_identity_no,
      method: 'IBAN',
      payout_method: 'IBAN',
      payout_address: leader1.bank_details.iban,
      bank_details: {
        method: 'IBAN',
        holder_name: leader1.full_name,
        bank_name: 'Garanti BBVA',
        iban: leader1.bank_details.iban,
      },
      status: 'APPROVED',
      created_at: new Date(Date.now() - 3600000 * 5).toISOString(),
      processed_at: new Date(Date.now() - 3600000 * 4).toISOString(),
      admin_note: '%20 Vergi Kesildi (4.000 $) -> Fatura Onaylandı ve %20 Vergi İadesi Hesaba Aktarıldı.',
      tax_refund_status: 'APPROVED_CREDITED',
      tax_refund_invoice_id: invId1,
      invoice_no: 'GIB2026000001041',
      invoice_file_name: 'Dr_Selim_Karahan_Fatura_20000TL.svg',
      invoice_file_type: 'image/svg+xml',
      invoice_data_url: sampleSvgInvoice(leader1.full_name, 'GIB2026000001041', gross1, tax1),
    });
    taxRefundInvoices.push({
      id: invId1,
      refund_code: `TAX-REF-${1000 + invId1}`,
      withdrawal_id: wdId1,
      user_id: leader1.id,
      external_user_id: leader1.user_id,
      user_full_name: leader1.full_name,
      career_title: leader1.career_title,
      gross_withdrawal_amount: gross1,
      tax_deducted_amount: tax1,
      net_withdrawal_amount: net1,
      invoice_no: 'GIB2026000001041',
      tax_office_and_id: 'Beşiktaş V.D. / 4920183746',
      invoice_file_name: 'Dr_Selim_Karahan_Fatura_20000TL.svg',
      invoice_file_type: 'image/svg+xml',
      invoice_file_size: 4280,
      invoice_data_url: sampleSvgInvoice(leader1.full_name, 'GIB2026000001041', gross1, tax1),
      iban: leader1.bank_details.iban,
      bank_name: 'Garanti BBVA',
      holder_name: leader1.full_name,
      status: 'APPROVED_CREDITED',
      requested_at: new Date(Date.now() - 3600000 * 4.5).toISOString(),
      processed_at: new Date(Date.now() - 3600000 * 4).toISOString(),
      admin_note: 'Yönetici tarafından fatura onaylandı, +4.000 $ (%20 vergi iadesi) bayi hesabına aktarıldı.',
    });
  }

  if (leader2 && getMemberRegionalUsdBalance(leader2) >= 10000) {
    const gross2 = 10000;
    const tax2 = roundCurrency(gross2 * 0.2); // 2.000 $ %20 Vergi -> Sistem Fonuna
    const net2 = roundCurrency(gross2 - tax2); // 8.000 $ Net
    debitMemberRegionalUsd(leader2, gross2);
    leader2.wallets.total_withdrawn = roundCurrency(leader2.wallets.total_withdrawn + gross2);
    addSystemPoolBalance(tax2);
    systemWallet.system_pool_balance = roundCurrency(systemWallet.system_pool_balance + tax2);
    const invId2 = nextTaxRefundId++;
    const wdId2 = nextWithdrawalId++;
    withdrawalRequests.push({
      id: wdId2,
      user_id: leader2.id,
      external_user_id: leader2.user_id,
      user_full_name: leader2.full_name,
      monoline_position: leader2.global_line_id,
      career_title: leader2.career_title,
      amount: gross2,
      gross_amount: gross2,
      tax_rate_percent: 20,
      tax_deduction: tax2,
      net_amount: net2,
      has_tax_company: false,
      tc_identity_no: leader2.tc_identity_no,
      method: 'IBAN',
      payout_method: 'IBAN',
      payout_address: leader2.bank_details.iban,
      bank_details: {
        method: 'IBAN',
        holder_name: leader2.full_name,
        bank_name: 'Türkiye İş Bankası',
        iban: leader2.bank_details.iban,
      },
      status: 'APPROVED',
      created_at: new Date(Date.now() - 3600000 * 3).toISOString(),
      processed_at: new Date(Date.now() - 3600000 * 2).toISOString(),
      admin_note: '%20 Vergi (2.000 $) Sistem Fonuna aktarıldı. Bayi fatura yükledi, Vergi İadesi onayı bekliyor.',
      tax_refund_status: 'PENDING_ADMIN_APPROVAL',
      tax_refund_invoice_id: invId2,
      invoice_no: 'GIB2026000001089',
      invoice_file_name: 'Zeynep_Aydin_Vergi_Iade_Faturasi.svg',
      invoice_file_type: 'image/svg+xml',
      invoice_data_url: sampleSvgInvoice(leader2.full_name, 'GIB2026000001089', gross2, tax2),
    });
    taxRefundInvoices.unshift({
      id: invId2,
      refund_code: `TAX-REF-${1000 + invId2}`,
      withdrawal_id: wdId2,
      user_id: leader2.id,
      external_user_id: leader2.user_id,
      user_full_name: leader2.full_name,
      career_title: leader2.career_title,
      gross_withdrawal_amount: gross2,
      tax_deducted_amount: tax2,
      net_withdrawal_amount: net2,
      invoice_no: 'GIB2026000001089',
      tax_office_and_id: 'Çankaya V.D. / 3184920175',
      invoice_file_name: 'Zeynep_Aydin_Vergi_Iade_Faturasi.svg',
      invoice_file_type: 'image/svg+xml',
      invoice_file_size: 4190,
      invoice_data_url: sampleSvgInvoice(leader2.full_name, 'GIB2026000001089', gross2, tax2),
      iban: leader2.bank_details.iban,
      bank_name: 'Türkiye İş Bankası',
      holder_name: leader2.full_name,
      status: 'PENDING_ADMIN_APPROVAL',
      requested_at: new Date(Date.now() - 3600000 * 1.5).toISOString(),
      processed_at: null,
      admin_note: 'Bayi cihazdan e-Arşiv faturasını yükledi; Yönetici Vergi İadesi Panelinde onay bekliyor.',
    });
  }

  if (leader3 && getMemberRegionalUsdBalance(leader3) >= 5000) {
    const gross3 = 5000;
    const tax3 = roundCurrency(gross3 * 0.2); // 1.000 $ %20 Vergi -> Sistem Fonuna
    const net3 = roundCurrency(gross3 - tax3); // 4.000 $ Net
    debitMemberRegionalUsd(leader3, gross3);
    addSystemPoolBalance(tax3);
    systemWallet.system_pool_balance = roundCurrency(systemWallet.system_pool_balance + tax3);
    const wdId3 = nextWithdrawalId++;
    withdrawalRequests.push({
      id: wdId3,
      user_id: leader3.id,
      external_user_id: leader3.user_id,
      user_full_name: leader3.full_name,
      monoline_position: leader3.global_line_id,
      career_title: leader3.career_title,
      amount: gross3,
      gross_amount: gross3,
      tax_rate_percent: 20,
      tax_deduction: tax3,
      net_amount: net3,
      has_tax_company: false,
      tc_identity_no: leader3.tc_identity_no,
      method: 'IBAN',
      payout_method: 'IBAN',
      payout_address: leader3.bank_details.iban,
      bank_details: {
        method: 'IBAN',
        holder_name: leader3.full_name,
        bank_name: 'QNB Finansbank',
        iban: leader3.bank_details.iban,
      },
      status: 'PENDING',
      created_at: new Date(Date.now() - 1800000).toISOString(),
      processed_at: null,
      admin_note: '%20 Vergi (1.000 $) Sistem Fonuna aktarıldı. Banka ödemesi bekliyor.',
      tax_refund_status: 'NONE',
      tax_refund_invoice_id: null,
    });
  }

  // ============================================================================
  // 5 STRATEJİK İYİLEŞTİRME ÖNERİSİ — SİMÜLASYON BAŞLANGIÇ VERİLERİ (FOMO 48S, P2P & VOUCHER)
  // ============================================================================
  fomoCountdownAlerts = [
    {
      id: nextFomoAlertId++,
      user_id: 8,
      external_user_id: 'USR-1008',
      user_full_name: 'Aslıhan Çelik',
      source_order_id: 'ORD-SIM-1015',
      source_buyer_name: 'Oğuzhan Demir',
      source_order_amount: 30000,
      at_risk_commission_amount: 2400,
      depth_level: 2,
      reason: 'INACTIVE_EXPIRED',
      warning_message:
        '⚠️ DİKKAT: Üst/Alt hattınızda 2.400 $ komisyon oluştu! Aktiflik sürenizin bitmesine 48 saat kaldı. Aktifliğinizi yenilemezseniz bu tutar Sistem Havuzuna devredilecektir.',
      expires_at: new Date(Date.now() + 47 * 3600 * 1000 + 42 * 60 * 1000).toISOString(),
      remaining_seconds: 47 * 3600 + 42 * 60,
      status: 'COUNTDOWN_ACTIVE_48H',
      created_at: new Date(Date.now() - 18 * 60 * 1000).toISOString(),
    },
    {
      id: nextFomoAlertId++,
      user_id: 7,
      external_user_id: 'USR-1007',
      user_full_name: 'Caner Özkan',
      source_order_id: 'ORD-SIM-1022',
      source_buyer_name: 'Merve Kılıç',
      source_order_amount: 30000,
      at_risk_commission_amount: 1500,
      depth_level: 3,
      reason: 'INSUFFICIENT_CAREER_DEPTH',
      warning_message:
        '⚠️ DİKKAT: Üst/Alt hattınızda 1.500 $ (3. Derinlik) komisyon oluştu! Aktiflik/Kariyer tamamlama sürenizin bitmesine 48 saat kaldı. Paket/referans şartını tamamlamazsanız bu tutar Sistem Havuzuna devredilecektir.',
      expires_at: new Date(Date.now() + 45 * 3600 * 1000 + 15 * 60 * 1000).toISOString(),
      remaining_seconds: 45 * 3600 + 15 * 60,
      status: 'COUNTDOWN_ACTIVE_48H',
      created_at: new Date(Date.now() - 165 * 60 * 1000).toISOString(),
    },
    {
      id: nextFomoAlertId++,
      user_id: 6,
      external_user_id: 'USR-1006',
      user_full_name: 'Kerem Yıldırım',
      source_order_id: 'ORD-SIM-1030',
      source_buyer_name: 'Büşra Koçak',
      source_order_amount: 50000,
      at_risk_commission_amount: 2000,
      depth_level: 4,
      reason: 'INSUFFICIENT_CAREER_DEPTH',
      warning_message:
        '⚠️ DİKKAT: Üst/Alt hattınızda 2.000 $ (4. Derinlik) komisyon oluştu! 48 saat içinde Mutmainne kademesine yükselmezseniz veya aktifliğinizi yenilemezseniz bu tutar Sistem Havuzuna devredilecektir.',
      expires_at: new Date(Date.now() + 41 * 3600 * 1000 + 30 * 60 * 1000).toISOString(),
      remaining_seconds: 41 * 3600 + 30 * 60,
      status: 'COUNTDOWN_ACTIVE_48H',
      created_at: new Date(Date.now() - 390 * 60 * 1000).toISOString(),
    },
  ];

  activationVouchers = [
    {
      id: nextVoucherId++,
      voucher_code: 'AKN-VCH-5K-4820',
      creator_user_id: 1,
      creator_external_id: 'USR-1001',
      creator_user_name: 'Dr. Selim Karahan',
      package_id: 'PKG_MINI_DENEME',
      package_name: 'Mini Başlangıç & Deneme Paketi (5.000 $)',
      amount: 5000,
      session_credits: 32,
      status: 'ACTIVE_UNUSED',
      created_at: new Date(Date.now() - 7200000).toISOString(),
    },
    {
      id: nextVoucherId++,
      voucher_code: 'AKN-VCH-10K-7391',
      creator_user_id: 1,
      creator_external_id: 'USR-1001',
      creator_user_name: 'Dr. Selim Karahan',
      package_id: 'PKG_BRONZ_BASLANGIC',
      package_name: 'Bronz Başlangıç & Seans Paketi (10.000 $)',
      amount: 10000,
      session_credits: 70,
      status: 'ACTIVE_UNUSED',
      created_at: new Date(Date.now() - 5400000).toISOString(),
    },
    {
      id: nextVoucherId++,
      voucher_code: 'AKN-VCH-30K-9914',
      creator_user_id: 2,
      creator_external_id: 'USR-1002',
      creator_user_name: 'Uzm. Zeynep Aydın',
      package_id: 'PKG_ALTIN_PRO',
      package_name: 'Altın Pro Danışman Paketi (30.000 $)',
      amount: 30000,
      session_credits: 270,
      status: 'ACTIVE_UNUSED',
      created_at: new Date(Date.now() - 3600000).toISOString(),
    },
    {
      id: nextVoucherId++,
      voucher_code: 'AKN-VCH-15K-2105',
      creator_user_id: 1,
      creator_external_id: 'USR-1001',
      creator_user_name: 'Dr. Selim Karahan',
      package_id: 'PKG_GUMUS_STANDART',
      package_name: 'Gümüş Standart Terapist Paketi (15.000 $)',
      amount: 15000,
      session_credits: 115,
      status: 'REDEEMED',
      redeemed_by_user_id: 7,
      redeemed_by_external_id: 'USR-1007',
      redeemed_by_user_name: 'Caner Özkan',
      redeemed_at: new Date(Date.now() - 1800000).toISOString(),
      created_at: new Date(Date.now() - 10800000).toISOString(),
    },
  ];

  p2pTransfers = [
    {
      id: nextP2PTransferId++,
      tx_code: 'P2P-TX-9001',
      from_user_id: 1,
      from_external_id: 'USR-1001',
      from_user_name: 'Dr. Selim Karahan',
      to_user_id: 7,
      to_external_id: 'USR-1007',
      to_user_name: 'Caner Özkan',
      amount: 15000,
      transfer_type: 'VOUCHER_MINT',
      package_id: 'PKG_GUMUS_STANDART',
      voucher_code: 'AKN-VCH-15K-2105',
      note: 'Alt ekip lideri Caner Özkan için cüzdan bakiyesinden 15.000 $ Aktivasyon Kuponu üretildi ve kullanıldı.',
      status: 'COMPLETED',
      created_at: new Date(Date.now() - 1800000).toISOString(),
    },
    {
      id: nextP2PTransferId++,
      tx_code: 'P2P-TX-9002',
      from_user_id: 2,
      from_external_id: 'USR-1002',
      from_user_name: 'Uzm. Zeynep Aydın',
      to_user_id: 8,
      to_external_id: 'USR-1008',
      to_user_name: 'Aslıhan Çelik',
      amount: 5000,
      transfer_type: 'WALLET_TO_WALLET',
      package_id: null,
      voucher_code: null,
      note: '30 günlük süre uzatma desteği için P2P cüzdandan cüzdana anında iç bakiye transferi.',
      status: 'COMPLETED',
      created_at: new Date(Date.now() - 900000).toISOString(),
    },
  ];

  feedbackTickets = [
    {
      id: 'TKT-2026-101',
      user_id: 'USR-1002',
      member_name: 'Uzm. Zeynep Aydın',
      member_email: 'zeynep.aydin@aurabio.com',
      member_phone: '+90 532 234 56 78',
      member_ref_code: 'AURA-BAYI-1002',
      member_career_level: 2,
      member_career_title: 'Kariyer Seviyesi 2',
      type: 'COMPLAINT',
      subject: 'Banka IBAN Çekim Talebi Dekont ve Onay Süresi',
      message: 'Geçtiğimiz hafta vermiş olduğum 5.000 $ banka çekim talebim aynı gün içinde Ziraat Bankası IBAN hesabıma yattı. Süreç çok hızlıydı, sistemdeki bildirim dekont numarasını da panelimde görüntüledim, finans departmanına ve yönetime teşekkürler.',
      priority: 'NORMAL',
      category: 'COMMISSION_PAYOUT',
      status: 'RESOLVED',
      admin_reply: 'Sayın Zeynep Hanım, nazik bildiriminiz için teşekkür ederiz. Çekim talepleri her iş günü 10:00 - 17:00 arasında finans departmanımız ve mali müşavir kontrolüyle onaylanarak banka havaleleri anında gerçekleştirilmektedir.',
      admin_replied_at: new Date(Date.now() - 3600000 * 20).toISOString(),
      admin_replied_by: 'Abdulkadir kan (Yönetim Kurulu Başkanı)',
      created_at: new Date(Date.now() - 3600000 * 48).toISOString(),
      updated_at: new Date(Date.now() - 3600000 * 20).toISOString(),
    },
    {
      id: 'TKT-2026-102',
      user_id: 'USR-1003',
      member_name: 'Ecz. Murat Koç',
      member_email: 'murat.koc@aurabio.com',
      member_phone: '+90 533 345 67 89',
      member_ref_code: 'AURA-BAYI-1003',
      member_career_level: 3,
      member_career_title: 'Kariyer Seviyesi 3',
      type: 'SUGGESTION',
      subject: 'Klinik Frekans Seanslarında 15 Dakikalık Hızlı Dengeleme Protokolü',
      message: 'Danışanlarımıza klinik seans uygularken kariyer sistemi için 15 dakikalık hızlı ön seans modu harika olurdu. Frekans spektrumunda bu tarz bir hızlı ön protokol paneline veya cihaz modüllerine eklenebilir mi?',
      priority: 'HIGH',
      category: 'DEVICE_SESSION',
      status: 'IN_REVIEW',
      admin_reply: 'Harika bir öneri Murat Bey! Biyofizik ve yazılım Ar-Ge ekibimiz yeni güncelleme paketi için 15 dakikalık hızlı frekans rezonans ön ayarı üzerinde testlere başladı.',
      admin_replied_at: new Date(Date.now() - 3600000 * 4).toISOString(),
      admin_replied_by: 'AuraBio Ar-Ge ve Teknik Yönetim',
      created_at: new Date(Date.now() - 3600000 * 12).toISOString(),
      updated_at: new Date(Date.now() - 3600000 * 4).toISOString(),
    },
    {
      id: 'TKT-2026-103',
      user_id: 'USR-1004',
      member_name: 'Dyt. Ayşe Kaya',
      member_email: 'ayse.kaya@aurabio.com',
      member_phone: '+90 535 456 78 90',
      member_ref_code: 'AURA-BAYI-1004',
      member_career_level: 1,
      member_career_title: 'Kariyer Seviyesi 1',
      type: 'SUGGESTION',
      subject: 'Yeni Alt Bayiler İçin Tanıtım PDF Kitapçığı ve Sunum Materyalleri',
      message: 'AuraBio kariyer sistemini yeni danışan ve bayilerimize tanıtırken kullanabileceğimiz yüksek çözünürlüklü dijital sunum slaytları ve PDF tanıtım broşürleri bayi panelimize indirme bağlantısı olarak eklenirse saha çalışmalarımız çok daha hızlı ilerler.',
      priority: 'NORMAL',
      category: 'CAREER_SYSTEM',
      status: 'PENDING',
      created_at: new Date(Date.now() - 3600000 * 2).toISOString(),
      updated_at: new Date(Date.now() - 3600000 * 2).toISOString(),
    },
  ];
}

function buildUsdTryRateResponse() {
  return {
    usd_try_rate: usdTryRate,
    updated_at: usdTryRateUpdatedAt,
    updated_by: usdTryRateUpdatedBy,
  };
}

async function loadUsdTryRateFromPostgres() {
  const result = await pgQuery(
    `SELECT setting_value, updated_at, updated_by FROM system_settings WHERE setting_key = $1`,
    ['USD_TRY_RATE']
  );
  const row = result?.rows[0];
  const rate = Number(row?.setting_value);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error('PostgreSQL USD/TRY ayarı eksik veya geçersiz.');
  }
  usdTryRate = rate;
  usdTryRateUpdatedAt = row.updated_at ? new Date(row.updated_at).toISOString() : null;
  usdTryRateUpdatedBy = row.updated_by || 'SYSTEM';
}

function buildStateResponse(
  isAdmin: boolean = false,
  memberUid: string | null = null,
  stateMembers: MonolineMember[] = members
): SystemStateResponse {
  const activeTransactions = transactions.filter((tx) => tx.clawback_status !== 'REFUNDED');
  const totalOrdersCount = activeTransactions.length;
  const totalOrderVolume = roundCurrency(
    activeTransactions.reduce((acc, tx) => acc + tx.order_amount, 0)
  );
  const totalSessionCreditsIssued = stateMembers.reduce((acc, m) => acc + m.session_credits, 0);
  const totalSponsorPaid = roundCurrency(
    stateMembers.reduce((acc, m) => acc + m.wallets.sponsor_wallet, 0)
  );
  const totalMonolinePaid = roundCurrency(
    stateMembers.reduce((acc, m) => acc + m.wallets.monoline_wallet, 0)
  );
  const totalCareerPoolPaid = roundCurrency(
    stateMembers.reduce((acc, m) => acc + m.wallets.career_pool_wallet, 0)
  );
  const totalInfinityPaid = roundCurrency(
    stateMembers.reduce((acc, m) => acc + (m.wallets.infinity_wallet || 0), 0)
  );
  const totalMatchingPaid = roundCurrency(
    stateMembers.reduce((acc, m) => acc + (m.wallets.matching_wallet || 0), 0)
  );

  const totalFieldPayoutAmount = roundCurrency(
    stateMembers.reduce((acc, m) => acc + m.wallets.total_earnings, 0)
  );
  const companyNetProfitAmount = Math.max(
    0,
    roundCurrency(totalOrderVolume - totalFieldPayoutAmount)
  );
  const companyNetProfitPercent =
    totalOrderVolume > 0 ? roundCurrency((companyNetProfitAmount / totalOrderVolume) * 100) : 40;
  const totalWithdrawnAmount = roundCurrency(
    stateMembers.reduce((acc, m) => acc + m.wallets.total_withdrawn, 0)
  );
  const pendingWithdrawals = withdrawalRequests.filter((w) => w.status === 'PENDING');
  const pendingWithdrawalsAmount = roundCurrency(
    pendingWithdrawals.reduce((acc, w) => acc + w.amount, 0)
  );
  const activeDealersCount = stateMembers.filter((m) => m.is_active).length;
  const expiredDealersCount = stateMembers.filter((m) => !m.is_active).length;
  const totalPendingClawbackBalance = roundCurrency(
    stateMembers.reduce((acc, m) => acc + getMemberRegionalPendingUsd(m), 0)
  );
  const unclaimedNoYetkiAmount = roundCurrency(
    unclaimedCommissions
      .filter((u) => u.reason_code === 'POOL_TRANSFER_NO_YETKI')
      .reduce((acc, u) => acc + u.amount, 0)
  );
  const unclaimedInactiveAmount = roundCurrency(
    unclaimedCommissions
      .filter((u) => u.reason_code === 'POOL_TRANSFER_INACTIVE')
      .reduce((acc, u) => acc + u.amount, 0)
  );
  const unclaimedNoUserAmount = roundCurrency(
    unclaimedCommissions
      .filter((u) => u.reason_code === 'POOL_TRANSFER_NO_USER')
      .reduce((acc, u) => acc + u.amount, 0)
  );
  const totalUnclaimedPoolTransfers = roundCurrency(
    unclaimedNoYetkiAmount + unclaimedInactiveAmount + unclaimedNoUserAmount
  );
  const totalTaxWithheldAmount = roundCurrency(
    withdrawalRequests
      .filter((w) => w.status !== 'REJECTED')
      .reduce((acc, w) => acc + (w.tax_deduction || 0), 0)
  );
  const totalRewardsCashValue = roundCurrency(
    userRewardsLog
      .filter((reward) => reward.reward_type === 'RANK_UP_GIFT')
      .reduce((acc, reward) => acc + (reward.cash_value || 0), 0)
  );
  const fraudReviewCount = fraudAlerts.filter((f) => f.status === 'FRAUD_REVIEW').length;

  let deliveredMembers: MonolineMember[] = [];
  let deliveredWithdrawals: WithdrawalRequestRecord[] = [];
  let deliveredCommissionLogs: CommissionLogRecord[] = [];
  let deliveredWalletTransactions: WalletTransactionRecord[] = [];
  let deliveredOrdersLog: OrderLogRecord[] = [];
  let deliveredTaxRefunds: TaxRefundInvoiceRecord[] = [];
  let deliveredP2PTransfers: P2PTransferRecord[] = [];
  let deliveredRewardsLog: UserRewardLogRecord[] = [];
  let deliveredNotifications: NotificationOutboxRecord[] = [];
  let deliveredFomoAlerts: FomoCountdownAlertRecord[] = [];

  if (isAdmin) {
    deliveredMembers = stateMembers;
    deliveredWithdrawals = withdrawalRequests;
    deliveredCommissionLogs = commissionLogs.slice(0, 150);
    deliveredWalletTransactions = walletTransactions.slice(0, 500);
    deliveredOrdersLog = ordersLog.slice(0, 150);
    deliveredTaxRefunds = taxRefundInvoices;
    deliveredP2PTransfers = p2pTransfers.slice(0, 100);
    deliveredRewardsLog = userRewardsLog.filter((reward) => reward.reward_type === 'RANK_UP_GIFT').slice(0, 100);
    deliveredNotifications = notificationOutbox.slice(0, 150);
    deliveredFomoAlerts = fomoCountdownAlerts.slice(0, 50);
  } else if (memberUid) {
    const targetMember = stateMembers.find((m) => m.user_id === memberUid);
    const targetId = targetMember ? targetMember.id : -1;
    deliveredMembers = stateMembers.map((m) => (m.user_id === memberUid ? m : sanitizeMemberForPublicState(m)));

    deliveredWithdrawals = withdrawalRequests
      .filter((w) => w.external_user_id === memberUid || w.user_id === targetId)
      .map((w) => ({
        ...w,
        payout_address: w.payout_address ? `${w.payout_address.slice(0, 4)} **** ****` : '',
        tc_identity_no: '***...***',
      }));
    deliveredCommissionLogs = commissionLogs
      .filter((c) => c.target_external_id === memberUid || c.target_user_id === targetId)
      .slice(0, 150);
    deliveredWalletTransactions = walletTransactions
      .filter((w) => w.external_user_id === memberUid || w.user_id === targetId)
      .slice(0, 200);
    deliveredOrdersLog = ordersLog
      .filter((o) => o.external_user_id === memberUid || o.user_id === targetId)
      .slice(0, 100);
    deliveredTaxRefunds = taxRefundInvoices.filter((t) => (t as any).external_user_id === memberUid || t.user_id === targetId);
    deliveredP2PTransfers = p2pTransfers
      .filter((p) => p.from_user_id === targetId || p.to_user_id === targetId || String(p.from_user_id) === memberUid || String(p.to_user_id) === memberUid)
      .slice(0, 100);
    deliveredRewardsLog = userRewardsLog.filter((r) => r.reward_type === 'RANK_UP_GIFT' && (r.user_id === targetId || (r as any).external_user_id === memberUid)).slice(0, 50);
    deliveredNotifications = notificationOutbox.filter((n) => n.user_id === targetId || (n as any).external_user_id === memberUid).slice(0, 50);
    deliveredFomoAlerts = fomoCountdownAlerts
      .filter((f) => f.external_user_id === memberUid || f.user_id === targetId)
      .slice(0, 20);
  } else {
    deliveredMembers = stateMembers.map(sanitizeMemberForPublicState);
  }

  const deliveredSystemWallet = isAdmin
    ? systemWallet
    : {
        id: 1,
        system_pool_balance: 0,
        unclaimed_pool_balance: 0,
        updated_at: new Date().toISOString(),
      };

  return {
    members: deliveredMembers,
    career_tiers: careerTiers,
    distribution_params: distributionParams,
    business_rules: activeBusinessRules,

    activity_logs: isAdmin ? activityLogs.slice(0, 150) : [],
    transactions: isAdmin ? activeTransactions : [],
    commission_logs: deliveredCommissionLogs,
    system_wallet: deliveredSystemWallet,
    orders_log: deliveredOrdersLog,
    unclaimed_commissions: isAdmin ? unclaimedCommissions.slice(0, 200) : [],
    queue_jobs: isAdmin ? queueJobs.slice(0, 100) : [],
    v2_architecture_config: v2ArchitectureConfig,
    unilevel_infinity_rules: UNILEVEL_INFINITY_RULES,
    withdrawal_requests: deliveredWithdrawals,
    tax_refund_invoices: deliveredTaxRefunds,
    feedback_tickets: isAdmin ? feedbackTickets : feedbackTickets.filter((f) => memberUid && f.user_id === memberUid),
    user_rewards_log: deliveredRewardsLog,
    notification_outbox: deliveredNotifications,
    fomo_countdown_alerts: deliveredFomoAlerts,
    p2p_transfers: deliveredP2PTransfers,
    wallet_transactions: deliveredWalletTransactions,
    activation_vouchers: isAdmin ? activationVouchers.slice(0, 100) : [],
    fraud_alerts: isAdmin ? fraudAlerts.slice(0, 100) : [],
    webhook_logs: isAdmin ? webhookLogs.slice(0, 100) : [],
    cron_logs: isAdmin ? cronLogs.slice(0, 50) : [],
    pool_distributions: poolDistributions,
    system_metrics: {
      total_orders_count: totalOrdersCount,
      total_order_volume: totalOrderVolume,
      total_session_credits_issued: totalSessionCreditsIssued,
      system_career_fund_balance: systemCareerFundBalance,
      system_career_fund_cumulative: systemCareerFundCumulative,
      total_sponsor_commissions_paid: totalSponsorPaid,
      total_monoline_commissions_paid: totalMonolinePaid,
      total_career_pool_bonuses_paid: totalCareerPoolPaid,
      total_infinity_bonuses_paid: totalInfinityPaid,
      total_matching_bonuses_paid: totalMatchingPaid,

      total_field_payout_amount: totalFieldPayoutAmount,
      company_net_profit_amount: companyNetProfitAmount,
      company_net_profit_percent: companyNetProfitPercent,
      total_withdrawn_amount: totalWithdrawnAmount,
      pending_withdrawals_amount: pendingWithdrawalsAmount,
      pending_withdrawals_count: pendingWithdrawals.length,
      idempotent_blocked_count: idempotentBlockedCount,
      enforce_career_depth_lock: enforceCareerDepthLock,
      active_dealers_count: activeDealersCount,
      expired_dealers_count: expiredDealersCount,
      total_pending_clawback_balance: totalPendingClawbackBalance,
      total_unclaimed_pool_transfers: totalUnclaimedPoolTransfers,
      unclaimed_no_yetki_amount: unclaimedNoYetkiAmount,
      unclaimed_inactive_amount: unclaimedInactiveAmount,
      unclaimed_no_user_amount: unclaimedNoUserAmount,
      total_tax_withheld_amount: totalTaxWithheldAmount,
      total_rewards_cash_value: totalRewardsCashValue,
      fraud_review_count: fraudReviewCount,
      notifications_sent_count: notificationOutbox.length,
    },
  };
}

seedInitialData();

// Section 5: Admin oturum token'ı (HMAC-SHA256) ve Admin Endpoint Middleware
const ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
const ADMIN_LOGIN_EMAIL = (process.env.ADMIN_EMAIL || 'psikologabdulkadirkan@gmail.com').trim().toLowerCase();
const RUNTIME_GENERATED_ADMIN_PASSWORD = randomBytes(16).toString('hex');
const RUNTIME_GENERATED_ADMIN_SECRET = randomBytes(32).toString('hex');
const RUNTIME_GENERATED_MEMBER_SECRET = randomBytes(32).toString('hex');

function getEffectiveAdminPassword(): string {
  const envPass = process.env.ADMIN_PASSWORD?.trim();
  if (envPass && envPass.length >= 12) {
    return envPass;
  }
  return RUNTIME_GENERATED_ADMIN_PASSWORD;
}

function getEffectiveAdminJwtSecret(): string {
  const envSecret = process.env.ADMIN_JWT_SECRET?.trim();
  return envSecret && envSecret.length >= 16 ? envSecret : RUNTIME_GENERATED_ADMIN_SECRET;
}

function getEffectiveMemberJwtSecret(): string {
  const envSecret = process.env.MEMBER_JWT_SECRET?.trim();
  return envSecret && envSecret.length >= 16 ? envSecret : RUNTIME_GENERATED_MEMBER_SECRET;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function adminSecretsConfigured(): boolean {
  const password = process.env.ADMIN_PASSWORD?.trim() || '';
  const secret = process.env.ADMIN_JWT_SECRET?.trim() || '';
  return password.length >= 12 && secret.length >= 16;
}

function issueAdminToken(secret?: string): string {
  const jwtSecret = secret || getEffectiveAdminJwtSecret();
  const payload = Buffer.from(
    JSON.stringify({ sub: 'ADMIN-AKN-01', role: 'ADMIN', exp: Date.now() + ADMIN_TOKEN_TTL_MS })
  ).toString('base64url');
  const signature = createHmac('sha256', jwtSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyAdminToken(token: string): string | null {
  if (!token) return null;
  const secret = getEffectiveAdminJwtSecret();
  const [payload, signature, extra] = token.split('.');
  if (!secret || !payload || !signature || extra !== undefined) return null;

  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEqual(sha256Digest(signature), sha256Digest(expected))) return null;

  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const valid = claims.role === 'ADMIN' && typeof claims.exp === 'number' && claims.exp > Date.now();
    return valid && typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
}

function issueAccountingToken(passwordHash: string) {
  const payload = Buffer.from(
    JSON.stringify({ sub: 'ACCOUNTING-01', role: 'ACCOUNTING', exp: Date.now() + ADMIN_TOKEN_TTL_MS, credentialVersion: passwordHash })
  ).toString('base64url');
  const signature = createHmac('sha256', getEffectiveAdminJwtSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyAccountingToken(token: string): string | null {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = createHmac('sha256', getEffectiveAdminJwtSecret()).update(payload).digest('base64url');
  if (!timingSafeEqual(sha256Digest(signature), sha256Digest(expected))) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims.sub === 'ACCOUNTING-01' && claims.role === 'ACCOUNTING' && claims.exp > Date.now()
      ? String(claims.credentialVersion || '') || null
      : null;
  } catch {
    return null;
  }
}

async function ensureAccountingCredentials() {
  const result = await pgQuery('SELECT setting_value FROM system_settings WHERE setting_key = $1', ['ACCOUNTING_CREDENTIALS']);
  if (result?.rows[0]) return;
  const email = (process.env.ACCOUNTING_EMAIL || 'muhasebe@akngroupwellness.com').trim().toLowerCase();
  const password = process.env.ACCOUNTING_PASSWORD?.trim();
  if (!password || password.length < 12 || password.toLowerCase() === 'muhasebe123456') {
    throw new Error('ACCOUNTING_PASSWORD en az 12 karakterlik, varsayılan olmayan bir parola olmalıdır.');
  }
  const credentials = hashMemberPassword(password);
  await pgQuery(
    `INSERT INTO system_settings (setting_key, setting_value, updated_by)
     VALUES ($1, $2::jsonb, 'SYSTEM') ON CONFLICT (setting_key) DO NOTHING`,
    ['ACCOUNTING_CREDENTIALS', JSON.stringify({ email, ...credentials })]
  );
}

// Real Cryptographic TOTP Verification (RFC 6238 Standard)
function verifyTotpCode(secret: string, code: string, windowSteps: number = 1): boolean {
  if (!secret || !code) return false;
  const cleanCode = code.trim();
  const currentStep = Math.floor(Date.now() / 1000 / 30);
  for (let offset = -windowSteps; offset <= windowSteps; offset++) {
    const step = currentStep + offset;
    const buf = Buffer.alloc(8);
    buf.writeBigInt64BE(BigInt(step));
    const hmac = createHmac('sha1', secret).update(buf).digest();
    const off = hmac[hmac.length - 1] & 0xf;
    const expected = ((hmac.readUInt32BE(off) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
    if (expected === cleanCode) {
      return true;
    }
  }
  return false;
}

// Cryptographically secure TOTP secret generator (RFC 4648 Base32)
function generateSecureTotpSecret(): string {
  const base32Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = randomBytes(20);
  let secret = '';
  for (let i = 0; i < bytes.length; i++) {
    secret += base32Chars[bytes[i] % 32];
  }
  return secret;
}

// Cryptographically secure backup codes generator
function generateSecureBackupCodes(count: number = 4): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    codes.push(`AKN-${randomBytes(3).toString('hex').toUpperCase()}-${randomBytes(2).toString('hex').toUpperCase()}`);
  }
  return codes;
}

// Temporary short-lived token for 2FA OTP verification step
const TEMP_2FA_TOKEN_TTL_MS = 5 * 60 * 1000;
function issueMemberTemp2faToken(userId: string): string {
  const secret = process.env.MEMBER_JWT_SECRET || getEffectiveMemberJwtSecret();
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, role: '2FA_PENDING', exp: Date.now() + TEMP_2FA_TOKEN_TTL_MS })
  ).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyMemberTemp2faToken(token: string): string | null {
  const secret = process.env.MEMBER_JWT_SECRET || getEffectiveMemberJwtSecret();
  const [payload, signature, extra] = token.split('.');
  if (!secret || !payload || !signature || extra !== undefined) return null;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEqual(sha256Digest(signature), sha256Digest(expected))) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims.role === '2FA_PENDING' && typeof claims.exp === 'number' && claims.exp > Date.now()
      ? String(claims.sub || '') || null
      : null;
  } catch {
    return null;
  }
}

function sanitizeMemberForPublicState(m: MonolineMember): MonolineMember {
  const maskedIban = m.bank_details?.iban
    ? m.bank_details.iban.length > 8
      ? `${m.bank_details.iban.slice(0, 4)} **** **** **** ${m.bank_details.iban.slice(-4)}`
      : 'TR** **** ****'
    : '';

  const maskedTrc20 = m.bank_details?.trc20_address
    ? `${m.bank_details.trc20_address.slice(0, 4)}...${m.bank_details.trc20_address.slice(-4)}`
    : '';

  const maskedTc = m.tc_identity_no
    ? `${m.tc_identity_no.slice(0, 3)}*****${m.tc_identity_no.slice(-2)}`
    : '***...***';

  return {
    ...m,
    tc_identity_no: maskedTc,
    last_login_ip: '',
    device_fingerprint: '',
    two_factor: {
      enabled: Boolean(m.two_factor?.enabled),
      secret_key: '',
      backup_codes: [],
      verified_at: m.two_factor?.verified_at || null,
    },
    bank_details: {
      ...m.bank_details,
      iban: maskedIban,
      trc20_address: maskedTrc20,
    },
  };
}

const MEMBER_TOKEN_TTL_MS = 4 * 60 * 60 * 1000;
const REGISTRATION_CONSENT_TTL_MS = 15 * 60 * 1000;

function issueRegistrationConsentToken(userId: string, orderId: string): string {
  const payload = Buffer.from(JSON.stringify({
    sub: userId,
    order_id: orderId,
    nonce: randomBytes(24).toString('base64url'),
    role: 'REGISTRATION_CONSENT',
    exp: Date.now() + REGISTRATION_CONSENT_TTL_MS,
  })).toString('base64url');
  const signature = createHmac('sha256', getEffectiveAdminJwtSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyRegistrationConsentToken(token: string): { userId: string; orderId: string; nonce: string } | null {
  const secret = getEffectiveAdminJwtSecret();
  const [payload, signature, extra] = token.split('.');
  if (!secret || !payload || !signature || extra !== undefined) return null;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEqual(sha256Digest(signature), sha256Digest(expected))) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims.role !== 'REGISTRATION_CONSENT' || typeof claims.exp !== 'number' || claims.exp <= Date.now()) return null;
    if (typeof claims.sub !== 'string' || typeof claims.order_id !== 'string' || typeof claims.nonce !== 'string') return null;
    return { userId: claims.sub, orderId: claims.order_id, nonce: claims.nonce };
  } catch {
    return null;
  }
}

function issueMemberToken(userId: string): string {
  const secret = getEffectiveMemberJwtSecret();
  const payload = Buffer.from(JSON.stringify({ sub: userId, role: 'MEMBER', exp: Date.now() + MEMBER_TOKEN_TTL_MS })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyMemberToken(token: string): string | null {
  const secret = getEffectiveMemberJwtSecret();
  const [payload, signature, extra] = token.split('.');
  if (!secret || !payload || !signature || extra !== undefined) return null;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeEqual(sha256Digest(signature), sha256Digest(expected))) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims.role === 'MEMBER' && typeof claims.exp === 'number' && claims.exp > Date.now()
      ? String(claims.sub || '') || null
      : null;
  } catch {
    return null;
  }
}

const MEMBER_SESSION_COOKIE_NAME = 'aurabio_member_session';
const MEMBER_SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  path: '/',
  maxAge: MEMBER_TOKEN_TTL_MS,
};

function setMemberSessionCookie(res: express.Response, token: string): void {
  res.cookie(MEMBER_SESSION_COOKIE_NAME, token, MEMBER_SESSION_COOKIE_OPTIONS);
}

function clearMemberSessionCookie(res: express.Response): void {
  res.clearCookie(MEMBER_SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/',
  });
}

function getMemberSessionCookie(req: express.Request): string | null {
  const prefix = `${MEMBER_SESSION_COOKIE_NAME}=`;
  const cookie = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return cookie ? cookie.slice(prefix.length) : null;
}

function hashMemberPassword(password: string): { salt: string; hash: string } {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: scryptSync(password, salt, 64).toString('hex') };
}

function verifyMemberPassword(password: string, salt: string, expectedHash: string): boolean {
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function requireWalletMember(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ status: 'error', code: 'MEMBER_AUTH_REQUIRED', message: 'Bayi oturumu gereklidir.' });
    return;
  }
  const tokenUserId = verifyMemberToken(authHeader.slice('Bearer '.length).trim());
  const payerUserId = String(req.body?.payer_user_id || '').trim();
  if (!tokenUserId) {
    res.status(401).json({ status: 'error', code: 'MEMBER_SESSION_INVALID', message: 'Bayi oturumu geçersiz veya süresi dolmuş.' });
    return;
  }
  if (tokenUserId !== payerUserId) {
    res.status(403).json({ status: 'error', code: 'PAYER_ID_MISMATCH', message: 'Cüzdan yalnızca oturum açmış bayiye ait olabilir.' });
    return;
  }
  next();
}

function requireWithdrawalMember(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ status: 'error', code: 'MEMBER_AUTH_REQUIRED', message: 'Bayi oturumu gereklidir.' });
    return;
  }
  const tokenUserId = verifyMemberToken(authHeader.slice('Bearer '.length).trim());
  if (!tokenUserId) {
    res.status(401).json({ status: 'error', code: 'MEMBER_SESSION_INVALID', message: 'Bayi oturumu geçersiz veya süresi dolmuş.' });
    return;
  }
  const bodyUserId = String(req.body?.user_id || '').trim();
  if (bodyUserId && bodyUserId !== tokenUserId) {
    res.status(403).json({ status: 'error', code: 'PAYER_ID_MISMATCH', message: 'Çekim talebi yalnızca oturum açmış bayiye ait olabilir.' });
    return;
  }
  res.locals.memberUserId = tokenUserId;
  next();
}

async function requireAccountingOrAdmin(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const token = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice('Bearer '.length).trim()
    : '';
  const adminUid = token ? verifyAdminToken(token) : null;
  if (adminUid) {
    res.locals.adminUid = adminUid;
    next();
    return;
  }
  const tokenVersion = token ? verifyAccountingToken(token) : null;
  if (tokenVersion) {
    try {
      const result = await pgQuery('SELECT setting_value FROM system_settings WHERE setting_key = $1', ['ACCOUNTING_CREDENTIALS']);
      if (result?.rows[0]?.setting_value?.hash === tokenVersion) {
        res.locals.accountingUid = 'ACCOUNTING-01';
        next();
        return;
      }
    } catch {
      res.status(503).json({ status: 'error', code: 'ACCOUNTING_AUTH_UNAVAILABLE', message: 'Muhasebe oturumu doğrulanamadı.' });
      return;
    }
  }
  res.status(401).json({ status: 'error', code: 'ACCOUNTING_AUTH_REQUIRED', message: 'Muhasebe veya yönetici oturumu gereklidir.' });
}

function requireAdminJwt(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      status: 'error',
      code: 'ADMIN_AUTH_REQUIRED',
      message: '401 Unauthorized — Bu endpoint için yönetici oturumu gereklidir.',
    });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  const adminUid = verifyAdminToken(token);
  if (!adminUid) {
    res.status(403).json({
      status: 'error',
      code: 'FORBIDDEN_ADMIN_ROLE_REQUIRED',
      message: '403 Forbidden — Geçersiz veya süresi dolmuş yönetici oturumu.',
    });
    return;
  }
  res.locals.adminUid = adminUid;
  next();
}

function requireAdminOrOwnMember(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : '';
  const adminUid = token ? verifyAdminToken(token) : null;
  if (adminUid) {
    res.locals.adminUid = adminUid;
    next();
    return;
  }
  const memberUid = (token ? verifyMemberToken(token) : null) || verifyMemberToken(getMemberSessionCookie(req) || '');
  if (!memberUid) {
    res.status(403).json({ status: 'error', code: 'FORBIDDEN', message: 'Oturum geçersiz veya süresi dolmuş.' });
    return;
  }
  if (memberUid !== req.params.userId) {
    res.status(403).json({ status: 'error', code: 'MEMBER_SCOPE_MISMATCH', message: 'Yalnızca kendi hesabınız için işlem yapabilirsiniz.' });
    return;
  }
  setMemberSessionCookie(res, issueMemberToken(memberUid));
  next();
}

function requireDocumentViewer(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ status: 'error', message: 'Bayi veya yönetici oturumu gereklidir.' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const userId = verifyAdminToken(token) || verifyMemberToken(token);
  if (!userId) {
    res.status(403).json({ status: 'error', message: 'Oturum geçersiz veya süresi dolmuş.' });
    return;
  }
  next();
}


// ============================================================================
// GOOGLE GEMINI AI & CANLI MUHASEBE / VERGİ ENTEGRASYONU
// ============================================================================
import { GoogleGenAI } from '@google/genai';

const apiKey = process.env.GEMINI_API_KEY || '';
const ai = new GoogleGenAI({
  apiKey: apiKey,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

function detectTargetTab(query: string): string | undefined {
  const q = (query || '').toLowerCase();
  if (q.includes('monoline') || q.includes('köprü') || q.includes('mutabakat') || q.includes('anomali') || q.includes('yevmiye fiş')) return 'monolineReconciliation';
  if (q.includes('fatura') || q.includes('satış yap') || q.includes('sipariş')) return 'simulator';
  if (q.includes('vergi') || q.includes('devlet') || q.includes('kdv')) return 'taxReturns';
  if (q.includes('komisyon') || q.includes('bayi') || q.includes('prim')) return 'commissions';
  if (q.includes('iade') || q.includes('iptal') || q.includes('clawback')) return 'clawback';
  if (q.includes('stok') || q.includes('depo') || q.includes('ürün')) return 'inventory';
  if (q.includes('banka') || q.includes('hesap')) return 'banking';
  if (q.includes('gider') || q.includes('masraf') || q.includes('maaş')) return 'expenses';
  return undefined;
}

function generatePlainFallbackText(query: string, snapshot: any, lang: string = 'tr'): string {
  const q = (query || '').toLowerCase();
  const currentGross = snapshot?.totalGrossRevenueTRY ? `${snapshot.totalGrossRevenueTRY} $` : '0 $';
  const currentVat = snapshot?.vatPayableNet ? `${snapshot.vatPayableNet} $` : '0 $';

  if (lang === 'en') {
    if (q.includes('tax') || q.includes('vat')) {
      return `Estimated sales tax liability this month is approximately ${currentVat}, due by the 26th of next month. Your company bank account holds sufficient liquidity.`;
    }
    if (q.includes('invoice') || q.includes('sale')) {
      return 'I have opened the sales and e-invoicing simulator. Simply pick customer details and package to emit an official tax invoice in seconds.';
    }
    if (q.includes('commission') || q.includes('affiliate')) {
      return 'Distributor commission payouts have been calculated with automatic withholding tax deduction and official expense receipts.';
    }
    return `Everything is in good financial health! Total revenue is currently ${currentGross}. Feel free to ask any question without complex jargon.`;
  }
  if (q.includes('vergi') || q.includes('kdv') || q.includes('devlet')) {
    return `Bu ay müşterilerden topladığımız yasal vergi emaneti yaklaşık ${currentVat}. Gelecek ayın 26'sına kadar ödememiz gerekiyor. Şirket banka hesabınızda bu tutarı hazır tutmanız yeterli olacaktır.`;
  }
  if (q.includes('fatura') || q.includes('satış')) {
    return 'Sizin için Satış ve Fatura kesme ekranını açtım. Tek yapmanız gereken müşterinizin adını ve paketini seçip 3D Secure Onayla butonuna basmak, faturası saniyeler içinde devlete iletilecektir.';
  }
  if (q.includes('komisyon') || q.includes('bayi') || q.includes('ahmet')) {
    return 'Temsilcilerimizin hakedişlerini hazırladım. Şirketi olmayan bayilerimize ödeme yaparken yasal devlet vergisini otomatik düşerek net paralarını ve resmi ödeme makbuzlarını hazırladık.';
  }
  return `İşleriniz gayet yolunda! Canlı satış gelirimiz şu anda ${currentGross} seviyesinde. Tüm siparişler gerçek zamanlı olarak deftere işlenmektedir. Bana aklınıza takılan her şeyi günlük dille sorabilirsiniz.`;
}

function generateFallbackAdvice(prompt: string, snapshot: any): string {
  const pLower = (prompt || '').toLowerCase();
  if (pLower.includes('kdv iade') || pLower.includes('ihracat') || pLower.includes('yurt dışı')) {
    return '### 💡 Yurt Dışı Hizmet İhracatı ve KDV İadesi Rehberi\n1. **Yasal Dayanak**: 3065 sayılı KDVK md. 11/1-a ve 12 uyarınca Türkiye\'den yurt dışındaki müşteriye sunulan ve yurt dışında faydalanılan yazılım hizmetleri KDV\'den tam istisnadır (Kod 301).\n2. **Yüklenilen KDV İadesi Fırsatı**: Hizmet ihracatı teslimleri nedeniyle indirilemeyen KDV için iade talep edilebilir (Örn: AWS/Google Cloud sunucu giderleri, yazılım lisansları KDV\'si).\n3. **Gerekli Evraklar**: e-Arşiv Faturası listesi (GİB ETTN numaraları ile), Yurt dışı müşteri ödeme dekontları, Yüklenilen KDV ve İndirilecek KDV listeleri.\n4. **Takvim & Başvuru**: İlgili dönemin 1 No.lu KDV Beyannamesinde İstisnalar tablosunda 301 kodu ile beyan edilip takip eden ayın 26\'sına kadar GİB İnternet Vergi Dairesi üzerinden talep oluşturulmalıdır.';
  }
  if (pLower.includes('stopaj') || pLower.includes('gider pusulası') || pLower.includes('bayi')) {
    return '### 📋 Bireysel Bayi Komisyonları & Gider Pusulası Mevzuatı\n1. **Vergi Mükellefiyeti Ayrımı**: Bireysel Bayi (Vergi Mükellefi Değil): 193 Sayılı GVK Madde 94/10-b uyarınca %20 Gelir Vergisi Stopajı kesilir. Ayrıca 213 Sayılı VUK 234. maddeye göre resmi Gider Pusulası tanzim edilir. Şirket Sahibi Bayi: Bayi şirketinden komisyon karşılığı +%20 KDV\'li fatura alınır, stopaj kesilmez.\n2. **Muhtasar Beyanname Yükümlülüğü**: Kesilen stopajlar 012 / 145 kodu ile Muhtasar ve Prim Hizmet Beyannamesine aktarılır ve takip eden ayın 26\'sına kadar ödenir.\n3. **Risk Önleme**: Bireysel bayilere yapılan ödemelerde TCKN, ad-soyad, IBAN ve imzalı/elektronik onaylı Gider Pusulası arşivlenmelidir.';
  }
  return '### 📊 Akıllı Mali Değerlendirme & Dönem Sonu Tavsiyeleri\n1. **KDV Beyannamesi Dengesi**: Satışlarınızdan doğan Hesaplanan KDV (%20) toplamı: **' + (snapshot?.vatCalculated ? snapshot.vatCalculated + ' $' : '0 $') + '**.\n2. **Nakit Likiditesi Uyarısı**: Gelecek ayın 26\'sında ödenecek Muhtasar Stopaj (**' + (snapshot?.withholdingTax ? snapshot.withholdingTax + ' $' : '0 $') + '**) ve KDV tutarı için şirket tahsilat hesabında likit rezerv bulundurmanız önerilir.\n3. **Kurumlar Vergisi İndirimi Teşviki (KVK md. 10/1-ğ)**: Yurt dışına sağlanan yazılım/kodlama/bilgi işlem hizmetlerinden elde edilen kazancın %80\'i kurumlar vergisi matrahından indirilebilir.';
}

let cachedLiveRates = {
  rates: {
    USD: 38.455,
    EUR: 41.82,
    GBP: 48.95,
    TRY: 1.0,
  },
  lastUpdated: new Date().toISOString(),
  source: 'T.C. Merkez Bankası (TCMB) & Uluslararası Piyasa (Canlı)',
  provider: 'open.er-api.com',
  isLive: true,
};

async function fetchLiveRatesFromInternet() {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);
    const res = await fetch('https://open.er-api.com/v6/latest/USD', {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    clearTimeout(timeoutId);
    if (res.ok) {
      const data: any = await res.json();
      if (data && data.rates && data.rates.TRY) {
        const usdToTry = Number(data.rates.TRY);
        const eurToUsd = Number(data.rates.EUR || 0.92);
        const gbpToUsd = Number(data.rates.GBP || 0.78);
        const eurToTry = Number((usdToTry / eurToUsd).toFixed(4));
        const gbpToTry = Number((usdToTry / gbpToUsd).toFixed(4));
        cachedLiveRates = {
          rates: {
            USD: Number(usdToTry.toFixed(4)),
            EUR: eurToTry,
            GBP: gbpToTry,
            TRY: 1.0,
          },
          lastUpdated: new Date().toISOString(),
          source: 'Uluslararası Döviz Piyasası & TCMB Gösterge Kurları (Canlı API)',
          provider: 'open.er-api.com (Real-time)',
          isLive: true,
        };
        return cachedLiveRates;
      }
    }
  } catch (err: any) {
    console.warn('Live currency fetch primary error, using fallback:', err?.message);
  }
  return cachedLiveRates;
}

async function cleanupExpiredPendingRegistrations(): Promise<void> {
  if (!getIsPostgresAvailable()) return;
  try {
    const cutoffDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    await pgQuery(
      `UPDATE orders_log SET status = 'EXPIRED' WHERE status = 'PENDING_3DS' AND created_at < $1`,
      [cutoffDate]
    );
  } catch (err: any) {
    logDatabaseError('pending-registration-cleanup', err);
  }
}

async function hydrateStateFromPostgres(): Promise<void> {
  await cleanupExpiredPendingRegistrations();
  if (getIsPostgresAvailable()) {
    try {
      const res = await pgQuery('SELECT * FROM users ORDER BY monoline_position ASC');
      if (res && res.rows.length > 0) {
        const loadedMembers: MonolineMember[] = res.rows.map((row: any, idx: number) => {
          const lineId = Number(row.monoline_position) || idx + 1;
          if (row.password_salt && row.password_hash) {
            memberCredentials.set(row.user_id, { salt: row.password_salt, hash: row.password_hash });
          }
          return {
            ...(row.member_data && typeof row.member_data === 'object' ? row.member_data : {}),
            id: lineId,
            user_id: row.user_id,
            global_line_id: lineId,
            ref_code: row.referral_code || `AURA-BAYI-${lineId}`,
            full_name: row.full_name || 'Bayi',
            email: row.email || '',
            phone: row.phone || '',
            city: row.city || 'İstanbul',
            country_code: row.member_data?.country_code || 'TR',
            joined_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
            sponsor_id: row.sponsor_id || (row.user_id === 'USR-ADMIN' ? null : 'USR-ADMIN'),
            sponsor_db_id: null,
            highest_package_id: 'PKG_ALTIN_PRO',
            session_credits: typeof row.scan_credits === 'number' ? row.scan_credits : 32,
            personal_volume: typeof row.personal_volume_30d === 'number' ? row.personal_volume_30d : 0,
            group_volume: typeof row.group_volume_30d === 'number' ? row.group_volume_30d : 0,
            active_direct_referrals: typeof row.active_direct_referrals_30d === 'number' ? row.active_direct_referrals_30d : 0,
            career_level: Number(row.career_level) || 1,
            career_title: 'Emmâre',
            manual_career_override: null,
            unlocked_depth: 1,
            wallets: {
              sponsor_wallet: 0,
              monoline_wallet: 0,
              career_pool_wallet: 0,
              total_earnings: 0,
              wallet_domestic_usd: 0,
              wallet_international_usd: 0,
              system_fund_balance: 0,
              total_withdrawn: 0,
            },
            bank_details: {
              iban_holder_name: row.full_name || 'Bayi',
              bank_name: 'Ziraat Bankası',
              iban: '',
              trc20_address: '',
              preferred_method: 'IBAN',
            },
            two_factor: {
              enabled: false,
              secret_key: generateSecureTotpSecret(),
              verified_at: null,
              backup_codes: generateSecureBackupCodes(4),
            },
            is_active: row.is_active !== false,
            is_locked: Boolean(row.is_locked),
            activity_expires_at: row.activity_expires_at ? new Date(row.activity_expires_at).toISOString() : createFutureExpiryIso(),
            welcome_bonus_granted: false,
            welcome_bonus_credits: 0,
            tc_identity_no: row.tc_identity_no || '',
            has_tax_company: Boolean(row.has_tax_company),
            last_login_ip: `176.240.10.${lineId}`,
            device_fingerprint: `DEV-FP-${lineId}`,
            kvkk_approved_at: new Date().toISOString(),
            contract_version: 'v2.0',
            daily_withdrawal_limit: 5000,
      
            assigned_leg: (row.assigned_leg as any) || 'LEFT',
            left_leg_volume: Number(row.left_leg_volume) || 0,
            right_leg_volume: Number(row.right_leg_volume) || 0,
          };
        });
        loadedMembers.sort((a, b) => a.global_line_id - b.global_line_id);
        members = loadedMembers;
        const walletRows = await pgQuery('SELECT user_id, balance, pending_balance, total_withdrawn, total_earned, unilevel_earnings, monoline_incentive_earnings, wallet_data FROM wallets');
        const persistedPendingBalances = new Map<string, number>();
        for (const row of walletRows?.rows || []) {
          const member = members.find((item) => item.user_id === row.user_id);
          if (!member) continue;
          persistedPendingBalances.set(member.user_id, Number(row.pending_balance) || 0);
          const walletData = row.wallet_data && typeof row.wallet_data === 'object' ? row.wallet_data : {};
          member.wallets = { ...member.wallets, ...walletData };
          member.wallets.unilevel_wallet =
            Number(walletData.unilevel_wallet ?? row.unilevel_earnings) || 0;
          member.wallets.monoline_incentive_wallet =
            Number(walletData.monoline_incentive_wallet ?? row.monoline_incentive_earnings) || 0;
          if (!row.wallet_data || typeof row.wallet_data !== 'object') {
            member.wallets.wallet_domestic_usd = Number(row.balance) || 0;
            member.wallets.pending_domestic_usd = Number(row.pending_balance) || 0;
            member.wallets.total_withdrawn = Number(row.total_withdrawn) || 0;
            member.wallets.total_earnings = Number(row.total_earned) || 0;
          }
        }
        const systemWalletRow = await pgQuery('SELECT system_pool_balance, unclaimed_pool_balance, career_pool_balance, updated_at FROM system_wallet WHERE id = 1');
        if (systemWalletRow?.rows[0]) {
          systemWallet = {
            id: 1,
            system_pool_balance: Number(systemWalletRow.rows[0].system_pool_balance) || 0,
            unclaimed_pool_balance: Number(systemWalletRow.rows[0].unclaimed_pool_balance) || 0,
            updated_at: new Date(systemWalletRow.rows[0].updated_at).toISOString(),
          };
          systemCareerFundBalance = Number(systemWalletRow.rows[0].career_pool_balance) || 0;
        }
        const orderRows = await pgQuery('SELECT * FROM orders_log ORDER BY created_at DESC');
        ordersLog = (orderRows?.rows || []).map((row: any) => {
          const member = members.find((item) => item.user_id === row.user_id);
          return {
            order_id: row.order_id,
            user_id: member?.id || 0,
            external_user_id: row.user_id || '',
            user_full_name: member?.full_name || '',
            package_id: row.package_id || '',
            amount: Number(row.amount) || 0,
            status: row.status || 'COMPLETED',
            transaction_id: row.provider_transaction_id || undefined,
            payment_method: row.payment_method || undefined,
            created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
          };
        });
        const commissionRows = await pgQuery('SELECT * FROM commission_logs ORDER BY created_at DESC, id DESC');
        const storedCommissionLogs = commissionLogs;
        commissionLogs = (commissionRows?.rows || []).map((row: any) => {
          const source = members.find((item) => item.user_id === row.source_user_id);
          const target = members.find((item) => item.user_id === row.target_user_id);
          const previous = storedCommissionLogs.find(
            (log) =>
              log.order_id === row.order_id &&
              log.type === row.type &&
              log.depth_level === (row.depth_level === null ? null : Number(row.depth_level)) &&
              log.target_external_id === (row.target_user_id || 'SYSTEM_POOL')
          );
          return {
            id: Number(row.id),
            order_id: row.order_id,
            source_user_id: source?.id || 0,
            source_external_id: row.source_user_id || '',
            source_user_name: source?.full_name || '',
            target_user_id: target?.id ?? null,
            target_external_id: row.target_user_id || 'SYSTEM_POOL',
            target_user_name: target?.full_name || 'Sistem / Devir Havuzu',
            type: row.type,
            commission_type: row.type,
            depth_level: row.depth_level === null ? null : Number(row.depth_level),
            amount: Number(row.amount) || 0,
            amount_usd: row.amount_usd === null ? previous?.amount_usd : Number(row.amount_usd),
            region: row.region || previous?.region,
            status: row.status,
            clawback_status: row.status === 'PENDING_14D' ? 'PENDING_14D' : undefined,
            release_at: row.release_at ? new Date(row.release_at).toISOString() : null,
            created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
          };
        });
        const pendingByUserAndRegion = new Map<string, { domestic: number; international: number }>();
        for (const log of commissionLogs) {
          if (log.status !== 'PENDING_14D' && log.status !== 'FRAUD_REVIEW') continue;
          const member = members.find((item) => item.user_id === log.target_external_id);
          if (!member) continue;
          const region = log.region ?? resolveMemberRegion(member.country_code);
          const amount = log.amount_usd ?? toUsdForRegion(log.amount, region);
          const pending = pendingByUserAndRegion.get(member.user_id) || { domestic: 0, international: 0 };
          if (region === 'DOMESTIC') pending.domestic = roundCurrency(pending.domestic + amount);
          else pending.international = roundCurrency(pending.international + amount);
          pendingByUserAndRegion.set(member.user_id, pending);
        }
        for (const member of members) {
          const loggedPending = pendingByUserAndRegion.get(member.user_id) || { domestic: 0, international: 0 };
          const loggedPendingTotal = roundCurrency(loggedPending.domestic + loggedPending.international);
          const pendingTotal = Math.max(
            persistedPendingBalances.get(member.user_id) || 0,
            loggedPendingTotal
          );
          const unloggedPending = roundCurrency(pendingTotal - loggedPendingTotal);
          const defaultPendingRegion = resolveMemberRegion(member.country_code);
          member.wallets.pending_domestic_usd = roundCurrency(
            loggedPending.domestic + (defaultPendingRegion === 'DOMESTIC' ? unloggedPending : 0)
          );
          member.wallets.pending_international_usd = roundCurrency(
            loggedPending.international + (defaultPendingRegion === 'INTERNATIONAL' ? unloggedPending : 0)
          );
        }
        const journalRows = await pgQuery('SELECT * FROM journal_entries ORDER BY created_at DESC, id DESC');
        if (journalRows?.rows.length) {
          journalEntries = journalRows.rows.map((row: any) => row.entry_data || {
            id: Number(row.id),
            voucher_number: row.voucher_number,
            entry_date: row.created_at ? new Date(row.created_at).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
            source_event_type: row.entry_type,
            source_event_id: row.user_id,
            currency: row.currency,
            debit_amount: Number(row.debit) || 0,
            credit_amount: Number(row.credit) || 0,
            description: row.description,
            reconciled: true,
            created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
          });
        }
        const [voucherRows, batchRows, batchItemRows, withdrawalRows] = await Promise.all([
          pgQuery('SELECT voucher_data FROM expense_vouchers ORDER BY created_at DESC, id DESC'),
          pgQuery('SELECT batch_data FROM payout_batches ORDER BY created_at DESC'),
          pgQuery('SELECT item_data FROM payout_batch_items ORDER BY created_at DESC, id DESC'),
          pgQuery('SELECT withdrawal_data FROM withdrawal_requests ORDER BY created_at DESC, id DESC'),
        ]);
        const storedVouchers = (voucherRows?.rows || []).map((row: any) => row.voucher_data).filter((row: any) => row && Object.keys(row).length > 0);
        const storedBatches = (batchRows?.rows || []).map((row: any) => row.batch_data).filter((row: any) => row && Object.keys(row).length > 0);
        const storedBatchItems = (batchItemRows?.rows || []).map((row: any) => row.item_data).filter((row: any) => row && Object.keys(row).length > 0);
        const storedWithdrawals = (withdrawalRows?.rows || []).map((row: any) => row.withdrawal_data).filter((row: any) => row && Object.keys(row).length > 0);
        if (storedVouchers.length) expenseVouchers = storedVouchers;
        if (storedBatches.length) payoutBatches = storedBatches;
        if (storedBatchItems.length) payoutBatchItems = storedBatchItems;
        if (storedWithdrawals.length) withdrawalRequests = storedWithdrawals;
        nextVoucherSequence = Math.max(nextVoucherSequence, ...expenseVouchers.map((voucher) => Number(voucher.id) + 1));
        nextPayoutBatchSequence = Math.max(nextPayoutBatchSequence, payoutBatches.length + 1);
        processedOrderIds = new Set(ordersLog.filter((order) => order.status !== 'REFUNDED').map((order) => order.order_id));
        console.log(`[PostgreSQL-18] Yerel veritabanından ${loadedMembers.length} üye, cüzdan, sipariş, komisyon ve yevmiye kaydı yüklendi.`);
      }
    } catch (err: any) {
      logDatabaseError('state-hydration', err);
      throw err;
    }
  }
}

async function retryPersistenceRecovery(): Promise<void> {
  if (!persistenceFailure || persistenceRecoveryInFlight || Date.now() < nextPersistenceRecoveryAt) return;
  nextPersistenceRecoveryAt = Date.now() + 60_000;
  persistenceRecoveryInFlight = Promise.resolve()
    .then(() => persistApplicationState())
    .then(() => {
      persistenceFailure = null;
      console.info('[PostgreSQL State Persistence Recovered] Full application state is writable again.');
    })
    .catch((error: any) => {
      persistenceFailure = error?.message || 'PostgreSQL state write failed';
      logDatabaseError('persistence-recovery', error);
    })
    .finally(() => {
      persistenceRecoveryInFlight = null;
    });
  await persistenceRecoveryInFlight;
}

async function startServer(options: { listen?: boolean } = {}) {
  const isVercel = Boolean(process.env.VERCEL);
  const postgresReady = await initPostgresDatabase({ applySchema: !isVercel });
  if (!postgresReady) {
    throw new Error('PostgreSQL bağlantısı zorunludur; sunucu bellek modunda başlatılmadı.');
  }
  await pgQuery(`
    INSERT INTO system_wallet (id, system_pool_balance, unclaimed_pool_balance, career_pool_balance)
    VALUES (1, 0, 0, 0)
    ON CONFLICT (id) DO NOTHING
  `);
  await ensureAccountingCredentials();
  await loadUsdTryRateFromPostgres();
  await hydrateApplicationState();
  await hydrateStateFromPostgres();
  await persistApplicationState();

  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use((req, res, next) => {
    const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const isLockExempt = req.path === '/api/v1/admin/login' || req.path === '/api/v1/admin/system-lock';
    if (!systemLockState.active || !isMutation || !req.path.startsWith('/api/') || isLockExempt) {
      next();
      return;
    }
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
    if (token && verifyAdminToken(token)) {
      next();
      return;
    }
    res.status(503).json({
      status: 'error',
      code: 'SYSTEM_UPDATE_IN_PROGRESS',
      message: 'Tüm sistem güncelleniyor. Lütfen daha sonra tekrar deneyin.',
    });
  });
  app.get('/api/v1/system-lock', (_req, res) => {
    res.json(systemLockState);
  });
  app.put('/api/v1/admin/system-lock', requireAdminJwt, (req, res) => {
    systemLockState = { active: req.body?.active === true, updatedAt: new Date().toISOString() };
    res.json(systemLockState);
  });
  app.use(async (req, res, next) => {
    const isApiRequest = req.path.startsWith('/api/') && req.method !== 'OPTIONS';
    if (!isVercel || !isApiRequest) {
      next();
      return;
    }

    const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const isScheduledMaintenance = req.path === '/api/v1/cron/maintenance';
    const shouldLockState = isMutation || isScheduledMaintenance;
    let releaseLocalQueue: (() => void) | undefined;
    let lockClient: import('pg').PoolClient | undefined;
    let released = false;
    const releaseLock = async () => {
      if (released) return;
      released = true;
      try {
        if (lockClient) {
          await lockClient.query('SELECT pg_advisory_unlock($1)', [731942105]);
          lockClient.release();
        }
      } finally {
        releaseLocalQueue?.();
      }
    };

    try {
      if (shouldLockState) {
        let resolveQueue!: () => void;
        const previousMutation = vercelMutationQueue;
        vercelMutationQueue = new Promise<void>((resolve) => {
          resolveQueue = resolve;
        });
        releaseLocalQueue = resolveQueue;
        await previousMutation;
        lockClient = await pool.connect();
        await lockClient.query('SELECT pg_advisory_lock($1)', [731942105]);
      }

      await hydrateApplicationState();
      await hydrateStateFromPostgres();
      if (shouldLockState) {
        res.once('finish', () => void releaseLock());
        res.once('close', () => void releaseLock());
      }
      next();
    } catch (error: any) {
      await releaseLock();
      res.status(503).json({ status: 'error', code: 'STATE_REFRESH_FAILED', message: error?.message || 'Supabase verisi yüklenemedi.' });
    }
  });
  app.use(async (req, res, next) => {
    if (persistenceFailure && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      await retryPersistenceRecovery();
      if (!persistenceFailure) {
        next();
        return;
      }
      res.setHeader('Retry-After', '60');
      res.status(503).json({
        status: 'error',
        code: 'DATABASE_PERSISTENCE_FAILED',
        message: 'Veritabanı yazma durumu doğrulanamıyor. Tekrar göndermeden önce işlem geçmişini kontrol edin.',
      });
      return;
    }
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      next();
      return;
    }
    const sendJson = res.json.bind(res);
    let saveStarted = false;
    res.json = ((body: any) => {
      if (saveStarted || res.statusCode >= 400 || res.locals.applicationStatePersisted) return sendJson(body);
      saveStarted = true;
      void persistApplicationState()
        .then(() => {
          persistenceFailure = null;
          sendJson(body);
        })
        .catch((err: any) => {
          persistenceFailure = err?.message || 'PostgreSQL state write failed';
          logDatabaseError('application-state-persistence', err);
          if (!res.headersSent) {
            const rawRequestId = req.body?.request_id ?? req.body?.requestId;
            const requestId = typeof rawRequestId === 'string' && rawRequestId.trim() ? rawRequestId.trim() : null;
            res.setHeader('Retry-After', '60');
            res.status(503);
            sendJson({
              status: 'error',
              code: 'DATABASE_PERSISTENCE_FAILED',
              message: 'Veritabanı yazma durumu doğrulanamadı. İşlem veritabanına yazılmış olabilir; tekrar göndermeden önce durumu sorgulayın.',
              committed_state: 'UNKNOWN_VERIFY_REQUIRED',
              request_id: requestId || null,
              verify_endpoint: requestId ? `/api/v1/idempotency/${encodeURIComponent(requestId)}/status` : null,
              retry_after_seconds: 60,
            });
          }
        });
      return res;
    }) as typeof res.json;
    next();
  });

  app.get('/api/v1/idempotency/:requestId/status', async (req, res) => {
    const requestId = String(req.params.requestId || '').trim();
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
    const adminUid = token ? verifyAdminToken(token) : null;
    const memberUid = !adminUid
      ? (token ? verifyMemberToken(token) : null) || verifyMemberToken(getMemberSessionCookie(req) || '')
      : null;
    if (!adminUid && !memberUid) {
      res.status(403).json({ status: 'error', code: 'FORBIDDEN', message: 'Oturum geçersiz veya süresi dolmuş.' });
      return;
    }
    if (!requestId) {
      res.status(400).json({ status: 'error', code: 'REQUEST_ID_REQUIRED', message: 'request_id zorunludur.' });
      return;
    }
    if (memberUid) setMemberSessionCookie(res, issueMemberToken(memberUid));
    try {
      const result = await pgQuery(
        'SELECT request_id, scope, user_id FROM idempotency_keys WHERE request_id = ANY($1::text[])',
        [[
          requestId,
          `WALLET_ORDER:${requestId}`,
          `MANUAL_GRANT:${requestId}`,
          `ADMIN_BONUS_CREDIT_GRANT:${requestId}`,
          `REFUND:${requestId}`,
        ]]
      );
      const row = (result?.rows || []).find(
        (candidate: { user_id: string | null }) => adminUid || candidate.user_id === memberUid
      );
      res.json({
        status: 'success',
        request_id: requestId,
        recorded: Boolean(row),
        scope: row ? row.scope : null,
      });
    } catch (err: any) {
      logDatabaseError('idempotency-status', err);
      res.status(503).json({ status: 'error', code: 'IDEMPOTENCY_STATUS_UNAVAILABLE', message: 'İşlem durumu şu anda doğrulanamıyor. Daha sonra tekrar deneyin.' });
    }
  });

  app.post('/api/v1/member/session', async (req, res) => {
    const identifier = String(req.body?.email || req.body?.login || req.body?.code || req.body?.user_id || '').trim();
    const cleanLower = identifier.toLowerCase();
    const cleanUpper = identifier.toUpperCase();
    const password = String(req.body?.password || '');

    let member = members.find((entry) =>
      (entry.email && entry.email.toLowerCase() === cleanLower) ||
      (entry.ref_code && entry.ref_code.toUpperCase() === cleanUpper) ||
      (entry.user_id && (entry.user_id.toUpperCase() === cleanUpper || entry.user_id.toLowerCase() === cleanLower)) ||
      (entry.phone && entry.phone.replace(/[^0-9]/g, '') === identifier.replace(/[^0-9]/g, '') && identifier.length >= 7)
    );

    // If not found in memory, query PostgreSQL-18
    if (!member && getIsPostgresAvailable()) {
      try {
        const userRes = await pgQuery(
          'SELECT * FROM users WHERE LOWER(user_id) = $1 OR LOWER(email) = $2 OR LOWER(referral_code) = $3 LIMIT 1',
          [cleanLower, cleanLower, cleanLower]
        );
        if (userRes && userRes.rows.length > 0) {
          const data = userRes.rows[0];
          const lineId = Number(data.monoline_position) || members.length + 1;
          if (data.password_salt && data.password_hash) {
            memberCredentials.set(data.user_id, { salt: data.password_salt, hash: data.password_hash });
          }
          member = {
            id: lineId,
            user_id: data.user_id,
            global_line_id: lineId,
            ref_code: data.referral_code || `AURA-BAYI-${lineId}`,
            full_name: data.full_name || 'Bayi',
            email: data.email || '',
            phone: data.phone || '',
            city: data.city || 'Türkiye',
            country_code: data.member_data?.country_code || 'TR',
            joined_at: data.created_at ? new Date(data.created_at).toISOString() : new Date().toISOString(),
            sponsor_id: data.sponsor_id || 'USR-ADMIN',
            sponsor_db_id: null,
            highest_package_id: 'PKG_ALTIN_PRO',
            session_credits: typeof data.scan_credits === 'number' ? data.scan_credits : 32,
            personal_volume: 0,
            group_volume: 0,
            active_direct_referrals: 0,
            career_level: Number(data.career_level) || 1,
            career_title: 'Emmâre',
            manual_career_override: null,
            unlocked_depth: 1,
            wallets: {
              sponsor_wallet: 0,
              monoline_wallet: 0,
              career_pool_wallet: 0,
              total_earnings: 0,
              wallet_domestic_usd: 0,
              wallet_international_usd: 0,
              system_fund_balance: 0,
              total_withdrawn: 0,
            },
            bank_details: {
              iban_holder_name: data.full_name || 'Bayi',
              bank_name: 'Ziraat Bankası',
              iban: '',
              trc20_address: '',
              preferred_method: 'IBAN',
            },
            two_factor: {
              enabled: false,
              secret_key: generateSecureTotpSecret(),
              verified_at: null,
              backup_codes: generateSecureBackupCodes(4),
            },
            is_active: data.is_active !== false,
            is_locked: Boolean(data.is_locked),
            activity_expires_at: createFutureExpiryIso(),
            welcome_bonus_granted: false,
            welcome_bonus_credits: 0,
            tc_identity_no: data.tc_identity_no || '',
            has_tax_company: Boolean(data.has_tax_company),
            last_login_ip: `176.240.10.${lineId}`,
            device_fingerprint: `DEV-FP-${lineId}`,
            kvkk_approved_at: new Date().toISOString(),
            contract_version: 'v2.0',
            daily_withdrawal_limit: 5000,
      
            assigned_leg: 'LEFT',
            left_leg_volume: 0,
            right_leg_volume: 0,
          };
          members.push(member);
        }
      } catch (pgErr: any) {
        logDatabaseError('member-lookup', pgErr);
        res.status(503).json({
          status: 'error',
          code: 'MEMBER_LOOKUP_UNAVAILABLE',
          message: 'Bayi kaydı şu anda doğrulanamıyor. Lütfen daha sonra tekrar deneyiniz.',
        });
        return;
      }
    }

    if (!member) {
      res.status(401).json({ status: 'error', code: 'MEMBER_NOT_FOUND', message: 'Girilen bilgilerle eşleşen bir bayi bulunamadı.' });
      return;
    }

    if (member.is_locked) {
      res.status(403).json({ status: 'error', code: 'MEMBER_LOCKED', message: 'Bayi hesabı kilitlidir. Lütfen yönetici ile iletişime geçiniz.' });
      return;
    }

    const credentials = memberCredentials.get(member.user_id);
    if (!credentials || !verifyMemberPassword(password, credentials.salt, credentials.hash)) {
      res.status(401).json({ status: 'error', code: 'MEMBER_LOGIN_FAILED', message: 'E-posta veya şifre hatalı.' });
      return;
    }

    // 2FA TOTP Enforcement on Login
    if (member.two_factor?.enabled) {
      const tempToken = issueMemberTemp2faToken(member.user_id);
      res.json({
        status: '2FA_REQUIRED',
        require_2fa: true,
        temp_token: tempToken,
        user_id: member.user_id,
        message: 'İki faktörlü doğrulama (TOTP/Authenticator) kodu gereklidir.',
      });
      return;
    }

    const token = issueMemberToken(member.user_id);
    setMemberSessionCookie(res, token);
    res.json({
      status: 'success',
      token,
      user_id: member.user_id,
      member,
      expires_in_ms: MEMBER_TOKEN_TTL_MS,
    });
  });

  app.post('/api/v1/member/session/logout', (_req, res) => {
    clearMemberSessionCookie(res);
    res.json({ status: 'success' });
  });

  // Public quick dealer lookup by email, code, user_id, or phone
  app.get('/api/v1/members/lookup', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.status(400).json({ status: 'error', message: 'Arama parametresi giriniz.' });
      return;
    }
    try {
      const found = (await queryMembersFromPostgres()).find((entry) =>
        entry.email?.toLowerCase() === q.toLowerCase() ||
        entry.ref_code?.toUpperCase() === q.toUpperCase() ||
        entry.user_id.toUpperCase() === q.toUpperCase() ||
        (entry.phone && entry.phone.replace(/[^0-9]/g, '') === q.replace(/[^0-9]/g, '') && q.length >= 7)
      );
      if (!found) {
        res.status(404).json({ status: 'error', message: 'Bayi bulunamadı.' });
        return;
      }
      res.json({ status: 'success', member: sanitizeMemberForPublicState(found) });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Bayi kaydı PostgreSQL’den okunamadı.' });
    }
  });

  // Alias /api/v1/auth/login for member login
  app.post('/api/v1/auth/login', (req, res) => {
    req.url = '/api/v1/member/session';
    app._router.handle(req, res, () => {});
  });

  // 2FA OTP Verification endpoint during member login
  app.post('/api/v1/auth/verify-otp', (req, res) => {
    const { temp_token, code, user_id } = req.body || {};
    const cleanToken = String(temp_token || '').trim();
    const cleanCode = String(code || '').trim();

    const tokenUserId = verifyMemberTemp2faToken(cleanToken);
    if (!tokenUserId || (user_id && user_id !== tokenUserId)) {
      res.status(401).json({
        status: 'error',
        code: 'INVALID_OR_EXPIRED_2FA_SESSION',
        message: '2FA doğrulama oturumu geçersiz veya süresi dolmuş. Lütfen tekrar giriş yapınız.',
      });
      return;
    }

    const member = members.find((m) => m.user_id === tokenUserId);
    if (!member || !member.two_factor) {
      res.status(404).json({ status: 'error', message: 'Bayi veya 2FA kaydı bulunamadı.' });
      return;
    }

    const isBackup = member.two_factor.backup_codes?.includes(cleanCode);
    const isTotpValid = verifyTotpCode(member.two_factor.secret_key, cleanCode);

    if (!isTotpValid && !isBackup) {
      res.status(401).json({
        status: 'error',
        code: 'INVALID_OTP_CODE',
        message: 'Hatalı 2FA kodu. Lütfen Authenticator uygulamanızdaki 6 haneli güncel kodu giriniz.',
      });
      return;
    }

    if (isBackup && member.two_factor.backup_codes) {
      member.two_factor.backup_codes = member.two_factor.backup_codes.filter((c) => c !== cleanCode);
    }

    const token = issueMemberToken(member.user_id);
    setMemberSessionCookie(res, token);
    res.json({
      status: 'success',
      token,
      user_id: member.user_id,
      expires_in_ms: MEMBER_TOKEN_TTL_MS,
    });
  });

  app.post('/api/v1/member/verify-otp', (req, res) => {
    req.url = '/api/v1/auth/verify-otp';
    app._router.handle(req, res, () => {});
  });

  app.post('/api/v1/accounting/login', async (req, res) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      const result = await pgQuery('SELECT setting_value FROM system_settings WHERE setting_key = $1', ['ACCOUNTING_CREDENTIALS']);
      const credentials = result?.rows[0]?.setting_value;
      if (!credentials || email !== String(credentials.email || '').toLowerCase()) {
        res.json({ status: 'not_accounting', code: 'ACCOUNTING_ACCOUNT_NOT_FOUND' });
        return;
      }
      if (!verifyMemberPassword(password, credentials.salt, credentials.hash)) {
        res.status(401).json({ status: 'error', code: 'ACCOUNTING_LOGIN_FAILED', message: 'E-posta veya şifre hatalı.' });
        return;
      }
      res.json({
        status: 'success',
        token: issueAccountingToken(credentials.hash),
        user: { uid: 'ACCOUNTING-01', email: credentials.email, fullName: 'Akıllı Muhasebe', role: 'accounting' },
        expires_in_ms: ADMIN_TOKEN_TTL_MS,
      });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'ACCOUNTING_LOGIN_UNAVAILABLE', message: err?.message || 'Muhasebe girişi doğrulanamadı.' });
    }
  });

  app.get('/api/v1/admin/accounting-credentials', requireAdminJwt, async (_req, res) => {
    try {
      const result = await pgQuery('SELECT setting_value, updated_at FROM system_settings WHERE setting_key = $1', ['ACCOUNTING_CREDENTIALS']);
      const credentials = result?.rows[0]?.setting_value;
      if (!credentials?.email) throw new Error('Muhasebe hesabı ayarı bulunamadı.');
      res.json({ status: 'success', data: { email: credentials.email, updated_at: result?.rows[0]?.updated_at || null } });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Muhasebe hesabı ayarı okunamadı.' });
    }
  });

  app.put('/api/v1/admin/accounting-credentials', requireAdminJwt, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12) {
      res.status(400).json({ status: 'error', message: 'Geçerli bir e-posta ve en az 12 karakterli yeni şifre giriniz.' });
      return;
    }
    try {
      const credentials = { email, ...hashMemberPassword(password) };
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO system_settings (setting_key, setting_value, updated_by)
           VALUES ('ACCOUNTING_CREDENTIALS', $1::jsonb, $2)
           ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP`,
          [JSON.stringify(credentials), String(res.locals.adminUid || 'ADMIN-AKN-01')]
        );
      });
      res.json({ status: 'success', data: { email, updated_at: new Date().toISOString() } });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Muhasebe giriş bilgileri PostgreSQL’e kaydedilemedi.' });
    }
  });

  app.post('/api/v1/admin/login', (req, res) => {
    if (!adminSecretsConfigured()) {
      res.status(503).json({
        status: 'error',
        code: 'ADMIN_AUTH_NOT_CONFIGURED',
        message: 'Yönetici giriş bilgileri sunucuda yapılandırılmamış.',
      });
      return;
    }

    const secret = getEffectiveAdminJwtSecret();
    const effectivePassword = getEffectiveAdminPassword();

    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '').trim();
    const emailMatches = email === ADMIN_LOGIN_EMAIL.toLowerCase();
    const passwordMatches =
      Boolean(password) &&
      timingSafeEqual(sha256Digest(password), sha256Digest(effectivePassword));

    if (!emailMatches || !passwordMatches) {
      res.status(401).json({
        status: 'error',
        code: 'ADMIN_LOGIN_FAILED',
        message: 'E-posta veya şifre hatalı.',
      });
      return;
    }

    const token = issueAdminToken(secret);
    res.json({
      status: 'success',
      token,
      admin_email: ADMIN_LOGIN_EMAIL,
      expires_in_ms: ADMIN_TOKEN_TTL_MS,
    });
  });

  // CORS headers (Section 5)
  app.use((_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Idempotency-Key');
    next();
  });

  app.get('/api/health', async (_req, res) => {
    let databaseAvailable = false;
    try {
      await pgQuery('SELECT 1');
      databaseAvailable = true;
    } catch (error) {
      logDatabaseError('health-check', error);
    }
    const healthy = databaseAvailable && !persistenceFailure;
    res.json({
      status: healthy ? 'ok' : 'degraded',
      database: databaseAvailable ? 'available' : 'unavailable',
      persistence: persistenceFailure ? 'blocked' : 'normal',
      pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      uptime: process.uptime(),
      timestamp: Date.now(),
      service: 'AuraBio Quantum Resonance & Monoline MLM Engine',
    });
  });

  app.get('/api/security/status', (_req, res) => {
    res.json({
      firewall: 'active',
      antiDosRateLimiter: 'enabled',
      securityHeaders: 'enforced',
      timestamp: Date.now(),
    });
  });

  app.get('/api/v1/documents', requireDocumentViewer, (_req, res) => {
    const documents = [...sharedDocuments.values()]
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
      .map(({ data: _data, ...document }) => document);
    res.json({ documents });
  });

  app.post('/api/v1/admin/documents', requireAdminJwt, (req, res) => {
    const name = path.basename(String(req.body?.name || '').replace(/\\\\/g, '/')).replace(/[\\u0000-\\u001f\\u007f]/g, '').trim().slice(0, 180);
    const extension = path.extname(name).toLowerCase();
    const mimeTypes: Record<string, string> = {
      '.pdf': 'application/pdf',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.ppt': 'application/vnd.ms-powerpoint',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
    };
    const dataBase64 = String(req.body?.dataBase64 || '');
    if (!name || !mimeTypes[extension] || !dataBase64) {
      res.status(400).json({ status: 'error', message: 'Geçerli bir doküman dosyası seçin.' });
      return;
    }
    const data = Buffer.from(dataBase64, 'base64');
    if (data.length === 0 || data.length > 6 * 1024 * 1024 || data.toString('base64') !== dataBase64) {
      res.status(400).json({ status: 'error', message: 'Dosya boş, geçersiz veya 6 MB sınırını aşıyor.' });
      return;
    }
    const id = randomBytes(16).toString('hex');
    const document = {
      id,
      name,
      mimeType: mimeTypes[extension],
      size: data.length,
      uploadedAt: new Date().toISOString(),
      data,
    };
    sharedDocuments.set(id, document);
    res.status(201).json({ status: 'success', document: { ...document, data: undefined } });
  });

  app.get('/api/v1/documents/:documentId/download', requireDocumentViewer, (req, res) => {
    const document = sharedDocuments.get(req.params.documentId);
    if (!document) {
      res.status(404).json({ status: 'error', message: 'Doküman bulunamadı.' });
      return;
    }
    const fallbackName = document.id;
    res.setHeader('Content-Type', document.mimeType);
    res.setHeader('Content-Length', document.size);
    res.setHeader('Content-Disposition', `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(document.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(document.data);
  });

  app.get('/api/v1/state', async (req, res) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : null;
    const isAdmin = Boolean(token && verifyAdminToken(token));
    const memberUid = token ? verifyMemberToken(token) : null;
    try {
      const stateMembers = await queryMembersFromPostgres();
      res.json(buildStateResponse(isAdmin, memberUid, stateMembers));
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Üye durumu PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/admin/state', requireAdminJwt, async (_req, res) => {
    try {
      const stateMembers = await queryMembersFromPostgres();
      res.json(buildStateResponse(true, null, stateMembers));
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Bayi listesi PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/admin/dealers', requireAdminJwt, async (req, res) => {
    const search = String(req.query.search || '').trim().slice(0, 120);
    const status = String(req.query.status || 'all');
    if (!['all', 'active', 'inactive', 'locked'].includes(status)) {
      res.status(400).json({ status: 'error', message: 'Geçersiz bayi durum filtresi.' });
      return;
    }
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(req.query.pageSize || '25'), 10) || 25));
    const searchPattern = search ? `%${search}%` : '';
    try {
      const countResult = await pgQuery(
        `SELECT COUNT(*)::int AS total FROM users u
         WHERE ($1 = '' OR concat_ws(' ', u.user_id, u.full_name, u.member_data->>'nickname', u.email, u.phone, u.referral_code) ILIKE $2)
           AND ($3 = 'all' OR ($3 = 'active' AND u.is_active = TRUE AND u.is_locked = FALSE)
             OR ($3 = 'inactive' AND u.is_active = FALSE) OR ($3 = 'locked' AND u.is_locked = TRUE))`,
        [searchPattern, searchPattern, status]
      );
      const rows = await pgQuery(
        `SELECT u.user_id, u.full_name, u.email, u.phone, u.city, u.referral_code, u.sponsor_id,
                u.monoline_position, u.career_level, u.max_career_level, u.active_career_level,
                u.personal_volume_30d, u.group_volume_30d, u.active_direct_referrals_30d,
                u.activity_expires_at, u.is_active, u.is_locked, u.scan_credits, u.assigned_leg,
                u.left_leg_volume, u.right_leg_volume, u.created_at,
                COALESCE(u.member_data->>'role', CASE WHEN u.member_data->>'dealerStatus' = 'approved' THEN 'dealer' ELSE 'member' END) AS role,
                u.member_data - ARRAY['password', 'passwordHash', 'password_hash', 'password_salt', 'two_factor']::text[] AS profile,
                sponsor.full_name AS sponsor_name,
                COALESCE(w.balance, 0) AS wallet_balance, COALESCE(w.pending_balance, 0) AS wallet_pending_balance,
                COALESCE(NULLIF(w.wallet_data->>'wallet_domestic_usd', '')::numeric, w.balance, 0) AS wallet_domestic_balance,
                COALESCE(NULLIF(w.wallet_data->>'wallet_international_usd', '')::numeric, 0) AS wallet_international_balance,
                COALESCE(w.total_earned, 0) AS wallet_total_earned, COALESCE(w.total_withdrawn, 0) AS wallet_total_withdrawn,
                COALESCE(w.direct_sponsor_earnings, 0) AS wallet_sponsor_earnings,
                COALESCE(w.unilevel_earnings, 0) AS wallet_unilevel_earnings,
                COALESCE(w.monoline_incentive_earnings, 0) AS wallet_monoline_earnings
         FROM users u
         LEFT JOIN users sponsor ON sponsor.user_id = u.sponsor_id
         LEFT JOIN wallets w ON w.user_id = u.user_id
         WHERE ($1 = '' OR concat_ws(' ', u.user_id, u.full_name, u.member_data->>'nickname', u.email, u.phone, u.referral_code) ILIKE $2)
           AND ($3 = 'all' OR ($3 = 'active' AND u.is_active = TRUE AND u.is_locked = FALSE)
             OR ($3 = 'inactive' AND u.is_active = FALSE) OR ($3 = 'locked' AND u.is_locked = TRUE))
         ORDER BY u.monoline_position NULLS LAST, u.created_at DESC
         LIMIT $4 OFFSET $5`,
        [searchPattern, searchPattern, status, pageSize, (page - 1) * pageSize]
      );
      res.json({ status: 'success', dealers: rows?.rows || [], total: Number(countResult?.rows[0]?.total) || 0, page, pageSize });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Bayi listesi PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/admin/dealers/:id', requireAdminJwt, async (req, res) => {
    try {
      const result = await pgQuery(
        `SELECT u.user_id, u.full_name, u.email, u.phone, u.city, u.referral_code, u.sponsor_id,
                u.monoline_position, u.career_level, u.max_career_level, u.active_career_level,
                u.personal_volume_30d, u.group_volume_30d, u.active_direct_referrals_30d,
                u.activity_expires_at, u.is_active, u.is_locked, u.scan_credits, u.assigned_leg,
                u.left_leg_volume, u.right_leg_volume, u.created_at,
                COALESCE(u.member_data->>'role', CASE WHEN u.member_data->>'dealerStatus' = 'approved' THEN 'dealer' ELSE 'member' END) AS role,
                u.member_data - ARRAY['password', 'passwordHash', 'password_hash', 'password_salt', 'two_factor']::text[] AS profile,
                sponsor.full_name AS sponsor_name, hierarchy.upline,
                COALESCE(w.balance, 0) AS wallet_balance, COALESCE(w.pending_balance, 0) AS wallet_pending_balance,
                COALESCE(NULLIF(w.wallet_data->>'wallet_domestic_usd', '')::numeric, w.balance, 0) AS wallet_domestic_balance,
                COALESCE(NULLIF(w.wallet_data->>'wallet_international_usd', '')::numeric, 0) AS wallet_international_balance,
                COALESCE(w.total_earned, 0) AS wallet_total_earned, COALESCE(w.total_withdrawn, 0) AS wallet_total_withdrawn,
                COALESCE(w.direct_sponsor_earnings, 0) AS wallet_sponsor_earnings,
                COALESCE(w.unilevel_earnings, 0) AS wallet_unilevel_earnings,
                COALESCE(w.monoline_incentive_earnings, 0) AS wallet_monoline_earnings
         FROM users u
         LEFT JOIN users sponsor ON sponsor.user_id = u.sponsor_id
         LEFT JOIN LATERAL (
           WITH RECURSIVE chain(user_id, full_name, sponsor_id, depth, path) AS (
             SELECT s.user_id, s.full_name, s.sponsor_id, 1, ARRAY[s.user_id] FROM users s WHERE s.user_id = u.sponsor_id
             UNION ALL
             SELECT s.user_id, s.full_name, s.sponsor_id, chain.depth + 1, chain.path || s.user_id
             FROM chain JOIN users s ON s.user_id = chain.sponsor_id
             WHERE chain.depth < 25 AND NOT s.user_id = ANY(chain.path)
           ) SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', user_id, 'full_name', full_name, 'depth', depth) ORDER BY depth), '[]'::jsonb) AS upline FROM chain
         ) hierarchy ON TRUE
         LEFT JOIN wallets w ON w.user_id = u.user_id
         WHERE u.user_id = $1`,
        [req.params.id]
      );
      if (!result?.rows[0]) {
        res.status(404).json({ status: 'error', message: 'Bayi veya üye bulunamadı.' });
        return;
      }
      res.json({ status: 'success', dealer: result.rows[0] });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Bayi ayrıntıları okunamadı.' });
    }
  });

  app.get('/api/v1/admin/dealers/:id/wallet-adjustments', requireAdminJwt, async (req, res) => {
    try {
      const result = await pgQuery(
        `SELECT id, admin_user_id, region, direction, amount, balance_before, balance_after, reason, created_at
         FROM admin_wallet_adjustments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [req.params.id]
      );
      res.json({ status: 'success', adjustments: result?.rows || [] });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Cüzdan işlem geçmişi okunamadı.' });
    }
  });

  app.post('/api/v1/admin/dealers/:id/wallet-adjustments', requireAdminJwt, async (req, res) => {
    const direction = req.body?.direction;
    const region = req.body?.region;
    const amount = Number(req.body?.amount);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    const requestId = typeof req.body?.request_id === 'string' ? req.body.request_id : '';
    const amountCents = Math.round(amount * 100);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) || !['CREDIT', 'DEBIT'].includes(direction) || !['DOMESTIC', 'INTERNATIONAL'].includes(region) || !Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > 100000000 || reason.length < 10 || reason.length > 300) {
      res.status(400).json({ status: 'error', message: 'Yön, bölge, tutar veya açıklama geçersiz.' });
      return;
    }

    const amountValue = amountCents / 100;
    const walletKey = region === 'DOMESTIC' ? 'wallet_domestic_usd' : 'wallet_international_usd';
    try {
      const adjustment = await withTransaction(async (client) => {
        const userResult = await client.query('SELECT user_id FROM users WHERE user_id = $1 FOR UPDATE', [req.params.id]);
        if (!userResult.rowCount) throw Object.assign(new Error('Bayi veya üye bulunamadı.'), { statusCode: 404 });
        const walletResult = await client.query('SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE', [req.params.id]);
        if (!walletResult.rowCount) throw Object.assign(new Error('Bayi cüzdan kaydı bulunamadı.'), { statusCode: 404 });
        const walletRow = walletResult.rows[0];
        const replayResult = await client.query('SELECT * FROM admin_wallet_adjustments WHERE request_id = $1', [requestId]);
        const replay = replayResult.rows[0];
        if (replay) {
          const sameRequest = replay.user_id === req.params.id && replay.direction === direction && replay.region === region && Number(replay.amount) === amountValue && replay.reason === reason;
          if (!sameRequest) throw Object.assign(new Error('Bu istek kimliği başka bir cüzdan işlemi için kullanılmış.'), { statusCode: 409 });
          return { ...replay, region_balance: Number(replay.balance_after), balance: Number(walletRow.balance) || 0, duplicate: true };
        }
        const walletData = walletRow.wallet_data && typeof walletRow.wallet_data === 'object' ? walletRow.wallet_data : {};
        const storedRegionBalance = Number(walletData[walletKey]);
        const balanceBefore = Math.round((Number.isFinite(storedRegionBalance) ? storedRegionBalance : region === 'DOMESTIC' ? Number(walletRow.balance) || 0 : 0) * 100) / 100;
        const delta = direction === 'CREDIT' ? amountValue : -amountValue;
        const balanceAfter = Math.round((balanceBefore + delta) * 100) / 100;
        if (balanceAfter < 0) throw Object.assign(new Error('Cüzdanda bu tutarı düşmek için yeterli bakiye yok.'), { statusCode: 422 });
        const updatedWalletData = { ...walletData, [walletKey]: balanceAfter };
        const totalBalance = Math.round((Number(walletRow.balance) + delta) * 100) / 100;
        await client.query(
          'UPDATE wallets SET balance = $1, wallet_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $3',
          [totalBalance, JSON.stringify(updatedWalletData), req.params.id]
        );
        const logResult = await client.query(
          `INSERT INTO admin_wallet_adjustments (request_id, user_id, admin_user_id, region, direction, amount, balance_before, balance_after, reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, created_at`,
          [requestId, req.params.id, String(res.locals.adminUid), region, direction, amountValue, balanceBefore, balanceAfter, reason]
        );
        return { ...logResult.rows[0], admin_user_id: String(res.locals.adminUid), region, direction, amount: amountValue, reason, balance_before: balanceBefore, balance_after: balanceAfter, region_balance: balanceAfter, balance: totalBalance };
      });
      members = await queryMembersFromPostgres();
      await persistApplicationState();
      res.json({ status: 'success', adjustment, message: 'Cüzdan düzeltmesi kaydedildi ve denetim günlüğüne işlendi.' });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ status: 'error', message: err?.message || 'Cüzdan düzeltmesi kaydedilemedi.' });
    }
  });

  app.put('/api/v1/admin/dealers/:id', requireAdminJwt, async (req, res) => {
    const allowedFields = new Set([
      'full_name', 'nickname', 'email', 'new_password', 'phone', 'city', 'role', 'is_active', 'is_locked', 'activity_expires_at',
      'sponsor_id', 'assigned_leg', 'monoline_position', 'company_name', 'tax_number', 'tax_office', 'business_field', 'address',
    ]);
    const input = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const fields = Object.keys(input);
    if (!fields.length || fields.some((field) => !allowedFields.has(field))) {
      res.status(400).json({ status: 'error', message: 'Güncelleme alanı eksik veya izin verilmeyen bir alan içeriyor.' });
      return;
    }

    const updates: Record<string, string | boolean | null> = {};
    for (const field of ['full_name', 'email', 'phone', 'city'] as const) {
      if (input[field] === undefined) continue;
      if (typeof input[field] !== 'string') {
        res.status(400).json({ status: 'error', message: `${field} metin olmalıdır.` });
        return;
      }
      const value = input[field].trim();
      const maxLength = field === 'full_name' ? 150 : field === 'email' ? 254 : field === 'phone' ? 50 : 80;
      if (value.length > maxLength || (field === 'full_name' && value.length < 2) || (field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) {
        res.status(400).json({ status: 'error', message: `${field} değeri geçersiz.` });
        return;
      }
      updates[field] = field === 'email' ? value.toLowerCase() : value || null;
    }
    let nicknameUpdate: string | undefined;
    if (input.nickname !== undefined) {
      if (typeof input.nickname !== 'string') {
        res.status(400).json({ status: 'error', message: 'nickname metin olmalıdır.' });
        return;
      }
      const rawNickname = input.nickname.trim();
      if (rawNickname && !normalizeNickname(rawNickname)) {
        res.status(400).json({ status: 'error', code: 'INVALID_NICKNAME', message: 'Rumuz 3–24 karakter olmalı; harf/rakam ile başlamalı ve bitmeli, yalnızca alt çizgi veya tire içerebilir.' });
        return;
      }
      nicknameUpdate = rawNickname ? normalizeNickname(rawNickname)! : '';
    }
    const profileFields = {
      company_name: 'companyName',
      tax_number: 'taxNumber',
      tax_office: 'taxOffice',
      business_field: 'businessField',
      address: 'address',
    } as const;
    const dealerDetailsUpdates: Record<string, string> = {};
    for (const [field, profileField] of Object.entries(profileFields)) {
      if (input[field] === undefined) continue;
      if (typeof input[field] !== 'string' || input[field].length > (field === 'address' ? 500 : 160)) {
        res.status(400).json({ status: 'error', message: `${field} değeri geçersiz.` });
        return;
      }
      dealerDetailsUpdates[profileField] = input[field].trim();
    }
    if (input.new_password !== undefined && typeof input.new_password !== 'string') {
      res.status(400).json({ status: 'error', message: 'Yeni parola metin olmalıdır.' });
      return;
    }
    const newPassword = typeof input.new_password === 'string' ? input.new_password.trim() : '';
    if (newPassword && (newPassword.length < 8 || newPassword.length > 128)) {
      res.status(400).json({ status: 'error', message: 'Yeni parola 8 ile 128 karakter arasında olmalıdır.' });
      return;
    }
    const newCredentials = newPassword ? hashMemberPassword(newPassword) : null;
    if (input.role !== undefined) {
      if (!['customer', 'member', 'dealer'].includes(input.role)) {
        res.status(400).json({ status: 'error', message: 'Rol customer, member veya dealer olmalıdır.' });
        return;
      }
      updates.role = input.role;
    }
    for (const field of ['is_active', 'is_locked'] as const) {
      if (input[field] !== undefined) {
        if (typeof input[field] !== 'boolean') {
          res.status(400).json({ status: 'error', message: `${field} doğru/yanlış olmalıdır.` });
          return;
        }
        updates[field] = input[field];
      }
    }
    if (input.activity_expires_at !== undefined) {
      if (typeof input.activity_expires_at !== 'string' || !Number.isFinite(Date.parse(input.activity_expires_at))) {
        res.status(400).json({ status: 'error', message: 'Aktiflik bitiş tarihi geçerli olmalıdır.' });
        return;
      }
      updates.activity_expires_at = new Date(input.activity_expires_at).toISOString();
    }
    if (input.sponsor_id !== undefined) {
      if (input.sponsor_id !== null && typeof input.sponsor_id !== 'string') {
        res.status(400).json({ status: 'error', message: 'Sponsor kullanıcı kimliği geçersiz.' });
        return;
      }
      updates.sponsor_id = typeof input.sponsor_id === 'string' ? input.sponsor_id.trim() || null : null;
    }
    if (input.assigned_leg !== undefined) {
      if (!['LEFT', 'RIGHT', 'AUTO'].includes(input.assigned_leg)) {
        res.status(400).json({ status: 'error', message: 'Kol tercihi LEFT, RIGHT veya AUTO olmalıdır.' });
        return;
      }
      updates.assigned_leg = input.assigned_leg;
    }
    const requestedPosition = input.monoline_position === undefined ? null : Number(input.monoline_position);
    if (requestedPosition !== null && (!Number.isSafeInteger(requestedPosition) || requestedPosition < 1)) {
      res.status(400).json({ status: 'error', message: 'Monoline sırası pozitif bir tam sayı olmalıdır.' });
      return;
    }

    try {
      await withTransaction(async (client) => {
        const targetResult = await client.query('SELECT user_id, monoline_position, is_active, activity_expires_at FROM users WHERE user_id = $1 FOR UPDATE', [req.params.id]);
        const target = targetResult.rows[0];
        if (!target) throw Object.assign(new Error('Bayi veya üye bulunamadı.'), { statusCode: 404 });
        const nextActive = typeof updates.is_active === 'boolean' ? updates.is_active : target.is_active;
        const nextExpiry = updates.activity_expires_at || target.activity_expires_at;
        if (updates.email) {
          const duplicateEmail = await client.query('SELECT user_id FROM users WHERE LOWER(email) = LOWER($1) AND user_id <> $2 LIMIT 1', [updates.email, req.params.id]);
          if (duplicateEmail.rowCount) throw Object.assign(new Error('Bu e-posta başka bir hesapta kullanılıyor.'), { statusCode: 409 });
        }
        if (nicknameUpdate) {
          const duplicateNickname = await client.query("SELECT user_id FROM users WHERE member_data->>'nickname_key' = $1 AND user_id <> $2 LIMIT 1", [nicknameKey(nicknameUpdate), req.params.id]);
          if (duplicateNickname.rowCount) throw Object.assign(new Error('Bu rumuz başka bir hesapta kullanılıyor.'), { statusCode: 409 });
        }
        if (nextActive && (!nextExpiry || new Date(nextExpiry).getTime() <= Date.now())) {
          throw Object.assign(new Error('Aktif hesap için bitiş tarihi gelecekte olmalıdır.'), { statusCode: 400 });
        }

        if (updates.sponsor_id) {
          if (updates.sponsor_id === req.params.id) throw Object.assign(new Error('Kullanıcı kendisinin sponsoru olamaz.'), { statusCode: 400 });
          const sponsor = await client.query('SELECT user_id FROM users WHERE user_id = $1', [updates.sponsor_id]);
          if (!sponsor.rowCount) throw Object.assign(new Error('Seçilen sponsor bulunamadı.'), { statusCode: 400 });
          const descendants = await client.query(
            `WITH RECURSIVE descendants(user_id) AS (
               SELECT user_id FROM users WHERE sponsor_id = $1
               UNION
               SELECT u.user_id FROM users u JOIN descendants d ON u.sponsor_id = d.user_id
             ) SELECT 1 FROM descendants WHERE user_id = $2 LIMIT 1`,
            [req.params.id, updates.sponsor_id]
          );
          if (descendants.rowCount) throw Object.assign(new Error('Alt ekipteki bir kullanıcı sponsor yapılamaz.'), { statusCode: 400 });
        }

        const sqlColumns: Record<string, string> = {
          full_name: 'full_name', email: 'email', phone: 'phone', city: 'city',
          is_active: 'is_active', is_locked: 'is_locked', activity_expires_at: 'activity_expires_at',
          sponsor_id: 'sponsor_id', assigned_leg: 'assigned_leg',
        };
        const columns = Object.keys(updates).filter((field) => field !== 'role');
        if (columns.length) {
          const assignments = columns.map((field, index) => `${sqlColumns[field]} = $${index + 1}`);
          await client.query(
            `UPDATE users SET ${assignments.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE user_id = $${columns.length + 1}`,
            [...columns.map((field) => updates[field]), req.params.id]
          );
        }
        if (updates.role) {
          await client.query(
            `UPDATE users SET member_data = jsonb_set(COALESCE(member_data, '{}'::jsonb), '{role}', to_jsonb($1::text), true), updated_at = CURRENT_TIMESTAMP WHERE user_id = $2`,
            [updates.role, req.params.id]
          );
        }
        const memberProfilePatch = {
          ...(updates.full_name !== undefined ? { fullName: updates.full_name } : {}),
          ...(nicknameUpdate !== undefined ? {
            nickname: nicknameUpdate || null,
            nickname_key: nicknameUpdate ? nicknameKey(nicknameUpdate) : null,
          } : {}),
          ...(updates.email !== undefined ? { email: updates.email } : {}),
          ...(updates.phone !== undefined ? { phone: updates.phone } : {}),
          ...(updates.city !== undefined ? { city: updates.city } : {}),
        };
        if (updates.phone !== undefined) {
          dealerDetailsUpdates.phone = String(updates.phone || '');
          dealerDetailsUpdates.whatsapp = String(updates.phone || '');
        }
        if (Object.keys(memberProfilePatch).length) {
          await client.query(
            `UPDATE users SET member_data = COALESCE(member_data, '{}'::jsonb) || $1::jsonb WHERE user_id = $2`,
            [JSON.stringify(memberProfilePatch), req.params.id]
          );
        }
        if (Object.keys(dealerDetailsUpdates).length) {
          await client.query(
            `UPDATE users SET member_data = jsonb_set(
               COALESCE(member_data, '{}'::jsonb),
               '{dealerDetails}',
               COALESCE(member_data->'dealerDetails', '{}'::jsonb) || $1::jsonb,
               true
             ) WHERE user_id = $2`,
            [JSON.stringify(dealerDetailsUpdates), req.params.id]
          );
        }
        if (newCredentials) {
          await client.query(
            'UPDATE users SET password_salt = $1, password_hash = $2 WHERE user_id = $3',
            [newCredentials.salt, newCredentials.hash, req.params.id]
          );
        }

        if (requestedPosition !== null && requestedPosition !== Number(target.monoline_position)) {
          const countResult = await client.query('SELECT COUNT(*)::int AS total FROM users');
          if (requestedPosition > Number(countResult.rows[0].total)) {
            throw Object.assign(new Error('Monoline sırası kayıtlı kullanıcı aralığında olmalıdır.'), { statusCode: 400 });
          }
          const positionResult = await client.query('SELECT user_id FROM users WHERE monoline_position = $1 FOR UPDATE', [requestedPosition]);
          const occupant = positionResult.rows[0];
          if (occupant) {
            const maxResult = await client.query('SELECT COALESCE(MAX(monoline_position), 0) + 1 AS temp FROM users');
            const temporaryPosition = Number(maxResult.rows[0].temp);
            await client.query('UPDATE users SET monoline_position = $1 WHERE user_id = $2', [temporaryPosition, req.params.id]);
            await client.query('UPDATE users SET monoline_position = $1 WHERE user_id = $2', [target.monoline_position, occupant.user_id]);
          }
          await client.query('UPDATE users SET monoline_position = $1, updated_at = CURRENT_TIMESTAMP WHERE user_id = $2', [requestedPosition, req.params.id]);
        }
      });

      if (newCredentials) memberCredentials.set(req.params.id, newCredentials);
      members = await queryMembersFromPostgres();
      await persistApplicationState();
      const result = await pgQuery(
        `SELECT u.user_id, u.full_name, u.email, u.phone, u.city, u.referral_code, u.sponsor_id,
                u.monoline_position, u.career_level, u.max_career_level, u.active_career_level,
                u.personal_volume_30d, u.group_volume_30d, u.active_direct_referrals_30d,
                u.activity_expires_at, u.is_active, u.is_locked, u.scan_credits, u.assigned_leg,
                u.left_leg_volume, u.right_leg_volume, u.created_at,
                COALESCE(u.member_data->>'role', CASE WHEN u.member_data->>'dealerStatus' = 'approved' THEN 'dealer' ELSE 'member' END) AS role,
                u.member_data - ARRAY['password', 'passwordHash', 'password_hash', 'password_salt', 'two_factor']::text[] AS profile,
                sponsor.full_name AS sponsor_name, hierarchy.upline,
                COALESCE(w.balance, 0) AS wallet_balance, COALESCE(w.pending_balance, 0) AS wallet_pending_balance,
                COALESCE(NULLIF(w.wallet_data->>'wallet_domestic_usd', '')::numeric, w.balance, 0) AS wallet_domestic_balance,
                COALESCE(NULLIF(w.wallet_data->>'wallet_international_usd', '')::numeric, 0) AS wallet_international_balance,
                COALESCE(w.total_earned, 0) AS wallet_total_earned, COALESCE(w.total_withdrawn, 0) AS wallet_total_withdrawn,
                COALESCE(w.direct_sponsor_earnings, 0) AS wallet_sponsor_earnings,
                COALESCE(w.unilevel_earnings, 0) AS wallet_unilevel_earnings,
                COALESCE(w.monoline_incentive_earnings, 0) AS wallet_monoline_earnings
         FROM users u LEFT JOIN users sponsor ON sponsor.user_id = u.sponsor_id
         LEFT JOIN LATERAL (
           WITH RECURSIVE chain(user_id, full_name, sponsor_id, depth, path) AS (
             SELECT s.user_id, s.full_name, s.sponsor_id, 1, ARRAY[s.user_id] FROM users s WHERE s.user_id = u.sponsor_id
             UNION ALL
             SELECT s.user_id, s.full_name, s.sponsor_id, chain.depth + 1, chain.path || s.user_id
             FROM chain JOIN users s ON s.user_id = chain.sponsor_id
             WHERE chain.depth < 25 AND NOT s.user_id = ANY(chain.path)
           ) SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', user_id, 'full_name', full_name, 'depth', depth) ORDER BY depth), '[]'::jsonb) AS upline FROM chain
         ) hierarchy ON TRUE
         LEFT JOIN wallets w ON w.user_id = u.user_id WHERE u.user_id = $1`,
        [req.params.id]
      );
      res.json({ status: 'success', dealer: result?.rows[0], state: buildStateResponse() });
    } catch (err: any) {
      const statusCode = err.statusCode || (err.code === '23505' ? 409 : 500);
      res.status(statusCode).json({ status: 'error', message: err?.message || 'Bayi bilgileri kaydedilemedi.' });
    }
  });

  app.get('/api/v1/ethics-guidelines', (_req, res) => {
    res.json({ content: ethicsGuidelinesContent });
  });

  app.get('/api/v1/ethics-guidelines/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendContent = () => res.write(`data: ${JSON.stringify({ content: ethicsGuidelinesContent })}\n\n`);
    ethicsGuidelinesClients.add(res);
    sendContent();
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
    req.on('close', () => {
      clearInterval(heartbeat);
      ethicsGuidelinesClients.delete(res);
    });
  });

  app.put('/api/v1/admin/ethics-guidelines', requireAdminJwt, (req, res) => {
    const content = req.body?.content;
    if (typeof content !== 'string' || !content.trim() || content.length > 40000) {
      res.status(400).json({ status: 'error', message: 'Etik kurallar metni boş olamaz ve 40.000 karakteri aşamaz.' });
      return;
    }

    ethicsGuidelinesContent = normalizeEthicsGuidelinesContent(content);
    ethicsGuidelinesClients.forEach((client) => {
      client.write(`data: ${JSON.stringify({ content: ethicsGuidelinesContent })}\n\n`);
    });
    res.json({ status: 'success', content: ethicsGuidelinesContent });
  });

  // ============================================================================
  // SECTION 4: 👤 BAYİ PANELİ ENDPOINT'LERİ (EXACT SPECIFICATION ROUTES)
  // ============================================================================

  // 1. GET /api/v1/user/dashboard
  // Dönen veri: Bakiye, Kariyer Seviyesi, Monoline Hat Sırası, Toplam Kazanç, Ekip Sayısı.
  app.get('/api/v1/user/dashboard', (req, res) => {
    const userId = String(req.query.user_id || 'USR-1001');
    const member =
      members.find((m) => m.user_id === userId || String(m.id) === userId) || members[0];

    if (!member) {
      res.status(404).json({ status: 'error', message: 'Kullanıcı bulunamadı.' });
      return;
    }

    const directTeamCount = members.filter((m) => m.sponsor_id === member.user_id).length;

    res.json({
      status: 'success',
      endpoint: 'GET /api/v1/user/dashboard',
      data: {
        user_id: member.id,
        external_app_user_id: member.user_id,
        full_name: member.full_name,
        ref_code: member.ref_code,
        balance: getMemberRegionalUsdBalance(member),
        pending_balance: getMemberRegionalPendingUsd(member),
        total_earnings: member.wallets.total_earnings,
        career_level: member.career_level,
        career_title: member.career_title,
        unlocked_depth: member.unlocked_depth,
        monoline_position: member.global_line_id,
        session_credits: member.session_credits,
        team_count: directTeamCount,
        users_ahead_in_monoline: member.global_line_id - 1,
        users_behind_in_monoline: members.length - member.global_line_id,
      },
    });
  });

  // 2. GET /api/v1/user/monoline-line
  // Dönen veri: Üyenin küresel hatta önündeki ve arkasındaki son 10 üye.
  app.get('/api/v1/user/monoline-line', (req, res) => {
    const userId = String(req.query.user_id || 'USR-1006');
    const sorted = [...members].sort((a, b) => a.global_line_id - b.global_line_id);
    const member =
      sorted.find((m) => m.user_id === userId || String(m.id) === userId) || sorted[0];

    const ahead10 = sorted
      .filter((m) => m.global_line_id < member.global_line_id)
      .slice(-10)
      .map((m) => ({
        id: m.id,
        external_app_user_id: m.user_id,
        full_name: m.full_name,
        monoline_position: m.global_line_id,
        distance_above: member.global_line_id - m.global_line_id,
        career_level: m.career_level,
        career_title: m.career_title,
      }));

    const behind10 = sorted
      .filter((m) => m.global_line_id > member.global_line_id)
      .slice(0, 10)
      .map((m) => ({
        id: m.id,
        external_app_user_id: m.user_id,
        full_name: m.full_name,
        monoline_position: m.global_line_id,
        distance_below: m.global_line_id - member.global_line_id,
        career_level: m.career_level,
        career_title: m.career_title,
      }));

    res.json({
      status: 'success',
      endpoint: 'GET /api/v1/user/monoline-line',
      data: {
        current_user: {
          id: member.id,
          external_app_user_id: member.user_id,
          full_name: member.full_name,
          monoline_position: member.global_line_id,
        },
        users_ahead_last_10: ahead10,
        users_behind_next_10: behind10,
      },
    });
  });

  // 3. GET /api/v1/user/team
  // Dönen veri: 7 derinlikteki sponsor ekibinin listesi ve kariyer durumları.
  app.get('/api/v1/user/team', (req, res) => {
    const userId = String(req.query.user_id || 'USR-1001');
    const member =
      members.find((m) => m.user_id === userId || String(m.id) === userId) || members[0];

    const depths: Array<{
      depth_level: number;
      count: number;
      members: Array<{
        id: number;
        external_app_user_id: string;
        full_name: string;
        monoline_position: number;
        career_level: number;
        career_title: string;
        personal_volume: number;
      }>;
    }> = [];

    let currentParentIds = [member.user_id];
    for (let d = 1; d <= 7; d++) {
      const children = members.filter(
        (m) => m.sponsor_id && currentParentIds.includes(m.sponsor_id)
      );
      depths.push({
        depth_level: d,
        count: children.length,
        members: children.map((c) => ({
          id: c.id,
          external_app_user_id: c.user_id,
          full_name: c.full_name,
          monoline_position: c.global_line_id,
          career_level: c.career_level,
          career_title: c.career_title,
          personal_volume: c.personal_volume,
        })),
      });
      currentParentIds = children.map((c) => c.user_id);
    }

    res.json({
      status: 'success',
      endpoint: 'GET /api/v1/user/team',
      data: {
        sponsor_user_id: member.user_id,
        sponsor_name: member.full_name,
        unilevel_7_depths: depths,
      },
    });
  });

  // 4. POST /api/v1/user/withdrawal-request
  // Middleware: Cüzdan çekim API'sine is_active güvenlik kontrolü
  function requireActiveDealerForWithdrawal(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    const member = members.find((m) => m.user_id === res.locals.memberUserId);

    if (!member) {
      res.status(404).json({
        status: 'error',
        code: 'USER_NOT_FOUND',
        message: 'Üye bulunamadı.',
      });
      return;
    }

    // Süresi dolmuşsa otomatik pasife çek
    if (member.activity_expires_at) {
      const expMs = new Date(member.activity_expires_at).getTime();
      if (!isNaN(expMs) && expMs <= Date.now() && member.is_active) {
        const prevExp = member.activity_expires_at;
        member.is_active = false;
        logActivityEvent({
          member,
          action_type: 'CRON_EXPIRED_DEACTIVATED',
          previous_expires_at: prevExp,
          new_expires_at: prevExp,
          description: `Çekim isteği sırasında aktiflik süresinin dolduğu tespit edildi, hesap pasife alındı.`,
        });
      }
    }

    if (member.is_locked) {
      res.status(403).json({
        status: 'error',
        code: 'ACCOUNT_LOCKED',
        message: 'Hesabınız güvenlik kilidi altında olduğundan çekim talebi oluşturulamaz.',
        state: buildStateResponse(),
      });
      return;
    }

    if (!isActivityValid(member)) {
      logActivityEvent({
        member,
        action_type: 'WITHDRAWAL_BLOCKED_INACTIVE',
        previous_expires_at: member.activity_expires_at,
        new_expires_at: member.activity_expires_at,
        description: 'Çekim engeli: aktiflik süresi dolmuş veya hesap pasif olduğu için komisyon talebi reddedildi.',
      });
      res.status(403).json({
        status: 'error',
        code: 'WITHDRAWAL_CONDITION_NOT_MET',
        message:
          'Aktiflik süreniz dolduğu için komisyon talebinde bulunamazsınız. Lütfen aktifliğinizi yenileyin.',
        state: buildStateResponse(),
      });
      return;
    }

    next();
  }

  // Body: { user_id?, amount, method: 'IBAN', address }
  // İşlem: Kullanıcının bakiyesini düşüp talebi PENDING olarak kaydeder (Atomic Transaction).
  app.post(
    '/api/v1/user/withdrawal-request',
    requireWithdrawalMember,
    requireActiveDealerForWithdrawal,
    async (req, res) => {
    try {
      const result = await runInAtomicTransaction(() => {
        const { amount, method, address, holder_name, bank_name, region, channel, swift_code } =
          req.body;
        const member = members.find((m) => m.user_id === res.locals.memberUserId);

        if (!member) {
          throw new Error('Üye bulunamadı.');
        }
        if (member.is_locked || !member.is_active) {
          throw new Error('Hesap kilitli veya pasif olduğundan çekim talebi oluşturulamaz.');
        }

        const payoutRegion: MemberRegion = region ?? resolveMemberRegion(member.country_code);
        if (payoutRegion !== 'DOMESTIC' && payoutRegion !== 'INTERNATIONAL') {
          throw new Error('Geçersiz çekim bölgesi.');
        }

        const reqAmount = roundCurrency(Number(amount));
        if (isNaN(reqAmount) || reqAmount < MIN_WITHDRAWAL_USD) {
          throw new Error(`Minimum çekim talebi tutarı $${MIN_WITHDRAWAL_USD.toFixed(2)} olmalıdır.`);
        }
        const availableUsd = member.wallets[getRegionWalletKey(payoutRegion)] ?? 0;
        if (reqAmount > availableUsd) {
          throw new Error(`Yetersiz çekilebilir bakiye (Mevcut: $${availableUsd.toFixed(2)}).`);
        }

        // V2.1 Velocity Limits: Günlük çekim limiti üyenin kariyer seviyesine göre belirlenir.
        const todayPrefix = new Date().toISOString().slice(0, 10);
        const withdrawnToday = withdrawalRequests
          .filter(
            (w) =>
              w.user_id === member.id &&
              w.status !== 'REJECTED' &&
              w.created_at.startsWith(todayPrefix)
          )
          .reduce((sum, w) => sum + (w.gross_amount ?? w.amount), 0);

        const dailyLimit = member.daily_withdrawal_limit ?? DAILY_WITHDRAWAL_LIMITS_BY_CAREER[1];
        if (roundCurrency(withdrawnToday + reqAmount) > dailyLimit) {
          const velocityMsg = `Günlük Çekim Limiti (Velocity Limit) Aşıldı: günlük maksimum çekim limiti $${dailyLimit.toFixed(2)} (Bugün kullanılan: $${withdrawnToday.toFixed(2)}, Talep: $${reqAmount.toFixed(2)}).`;
          fraudAlerts.unshift({
            id: nextFraudAlertId++,
            user_id: member.id,
            external_user_id: member.user_id,
            user_full_name: member.full_name,
            rule_code: 'VELOCITY_LIMIT_EXCEEDED',
            ip_address: member.last_login_ip || '176.240.10.1',
            status: 'REJECTED_BLOCKED',
            details: velocityMsg,
            created_at: new Date().toISOString(),
          });
          throw new Error(velocityMsg);
        }

        if (method && method !== 'IBAN') {
          throw new Error('Komisyon çekimleri yalnızca IBAN hesabına yapılabilir.');
        }

        const payoutMethod: 'IBAN' = 'IBAN';
        const payoutChannel: WithdrawalChannel = getPayoutChannelForRegion(payoutRegion, channel);
        const submittedHolder = (
          holder_name ||
          member.bank_details.iban_holder_name ||
          member.full_name ||
          ''
        ).trim();

        if (
          submittedHolder &&
          member.full_name &&
          submittedHolder.toLocaleLowerCase('tr-TR') !==
            member.full_name.trim().toLocaleLowerCase('tr-TR')
        ) {
          throw new Error(
            `İsim Eşleşmesi Zorunluluğu (Cross-Check): Komisyon çekimi yalnızca kendi adınıza (${member.full_name}) kayıtlı hesaba yapılabilir. Farklı bir isme (${submittedHolder}) ödeme yapılamaz.`
          );
        }

        const payoutAddress = normalizeIban(
          String(address || (payoutRegion === 'DOMESTIC' ? member.bank_details.iban : '') || '')
        );
        const payoutSwift = payoutChannel === 'SWIFT' ? normalizeBic(String(swift_code || '')) : undefined;
        const payoutError = validateWithdrawalPayout({
          region: payoutRegion,
          channel: payoutChannel,
          iban: payoutAddress,
          swiftCode: payoutSwift,
        });
        if (payoutError) {
          throw new Error(payoutError);
        }

        const grossAmount = reqAmount;
        const taxDeduction = 0;
        const netAmount = grossAmount;
        const withdrawalCurrency = payoutRegion === 'INTERNATIONAL' ? 'USD' : 'TRY';

        debitMemberRegionalUsd(member, grossAmount, payoutRegion);

        const {
          invoice_no,
          invoice_number,
          tax_office_and_id,
          tax_id_or_tckn,
          invoice_file_name,
          invoice_file_type,
          invoice_file_size,
          invoice_data_url,
          invoice_file_data_url,
        } = req.body || {};

        const finalInvoiceDataUrl = invoice_data_url || invoice_file_data_url;
        const finalInvoiceNo = invoice_no || invoice_number;
        const finalTaxOfficeAndId = tax_office_and_id || tax_id_or_tckn;

        const hasUploadedInvoice = Boolean(finalInvoiceDataUrl && invoice_file_name);
        const wdId = nextWithdrawalId++;
        const nowIso = new Date().toISOString();

        let createdInvoice: TaxRefundInvoiceRecord | null = null;
        if (hasUploadedInvoice) {
          const invId = nextTaxRefundId++;
          createdInvoice = {
            id: invId,
            refund_code: `TAX-REF-${1000 + invId}`,
            withdrawal_id: wdId,
            user_id: member.id,
            external_user_id: member.user_id,
            user_full_name: member.full_name,
            career_title: member.career_title,
            career_level: member.career_level,
            gross_withdrawal_amount: grossAmount,
            tax_deducted_amount: taxDeduction,
            net_withdrawal_amount: netAmount,
            invoice_no: String(finalInvoiceNo || `FAT-${Date.now().toString().slice(-6)}`).trim(),
            tax_office_and_id: String(finalTaxOfficeAndId || member.city || 'Türkiye').trim(),
            invoice_file_name: String(invoice_file_name),
            invoice_file_type: String(invoice_file_type || 'application/octet-stream'),
            invoice_file_size: Number(invoice_file_size) || 0,
            invoice_data_url: String(finalInvoiceDataUrl),
            iban: String(payoutAddress),
            bank_name: bank_name || member.bank_details.bank_name || 'Banka Hesabı',
            holder_name: holder_name || member.bank_details.iban_holder_name || member.full_name,
            status: 'PENDING_ADMIN_APPROVAL',
            requested_at: nowIso,
            processed_at: null,
            admin_note: 'Bayi nakit çekim anında faturasını cihazdan yükledi; Yönetici Vergi İadesi onayı bekliyor.',
          };
          taxRefundInvoices.unshift(createdInvoice);
        }

        const newWithdrawal: WithdrawalRequestRecord = {
          id: wdId,
          user_id: member.id,
          external_user_id: member.user_id,
          user_full_name: member.full_name,
          monoline_position: member.global_line_id,
          career_title: member.career_title,
          career_level: member.career_level,
          amount: grossAmount,
          gross_amount: grossAmount,
          tax_deduction: taxDeduction,
          net_amount: netAmount,
          tax_rate_percent: undefined,
          has_tax_company: Boolean(member.has_tax_company),
          tc_identity_no: member.tc_identity_no || '',
          method: payoutMethod,
          payout_method: payoutMethod,
          payout_address: String(payoutAddress),
          region: payoutRegion,
          channel: payoutChannel,
          currency: withdrawalCurrency,
          bank_details: {
            method: payoutMethod,
            holder_name: holder_name || member.bank_details.iban_holder_name || member.full_name,
            bank_name: bank_name || member.bank_details.bank_name || undefined,
            iban: String(payoutAddress),
            swift_code: payoutSwift,
          },
          status: 'PENDING',
          created_at: nowIso,
          admin_note: hasUploadedInvoice
            ? 'Vergi belgesi mali müşavir incelemesi için yüklendi; stopaj oranı ve tutarı kesinleştirilmedi.'
            : 'Stopaj oranı ve tutarı mali müşavir incelemesine kadar kesinleştirilmedi.',
          tax_refund_status: hasUploadedInvoice ? 'PENDING_ADMIN_APPROVAL' : 'NONE',
          tax_refund_invoice_id: createdInvoice ? createdInvoice.id : null,
          invoice_no: createdInvoice?.invoice_no,
          invoice_file_name: createdInvoice?.invoice_file_name,
          invoice_file_type: createdInvoice?.invoice_file_type,
          invoice_data_url: createdInvoice?.invoice_data_url,
        };

        withdrawalRequests.unshift(newWithdrawal);
        const sourceEventId = `WITHDRAWAL-${newWithdrawal.id}`;
        if (!accountingEvents.some((event) => event.source_event_id === sourceEventId)) {
          accountingEvents.unshift({
            source_event_id: sourceEventId,
            event_type: 'WITHDRAWAL_REQUESTED',
            accounting_status: 'NEEDS_REVIEW',
            tax_status: 'NEEDS_REVIEW',
            invoice_status: 'DRAFT_REQUIRED',
            amount: grossAmount,
            currency: withdrawalCurrency,
            created_at: nowIso,
            event_data: {
              withdrawal_id: newWithdrawal.id,
              user_id: newWithdrawal.external_user_id,
              customer_name: newWithdrawal.user_full_name,
              customer_tax_id: newWithdrawal.tc_identity_no,
              country_code: newWithdrawal.region === 'INTERNATIONAL' ? member.country_code || '' : 'TR',
              payout_method: newWithdrawal.payout_method,
              payout_channel: newWithdrawal.channel,
              bank_name: newWithdrawal.bank_details.bank_name || '',
              iban: newWithdrawal.bank_details.iban,
              swift_code: newWithdrawal.bank_details.swift_code || '',
              gross_amount: newWithdrawal.gross_amount,
              tax_deduction: newWithdrawal.tax_deduction,
              net_amount: newWithdrawal.net_amount,
              invoice_number: newWithdrawal.invoice_no || null,
              status: newWithdrawal.status,
              payment_status: 'NOT_SETTLED',
              tax_status: 'NEEDS_REVIEW',
              is_test: false,
            },
          });
        }
        return { member, newWithdrawal, createdInvoice };
      });

      res.status(201).json({
        status: 'success',
        endpoint: 'POST /api/v1/user/withdrawal-request',
        message: result.createdInvoice
          ? `$${result.newWithdrawal.gross_amount?.toFixed(2)} çekim talebi oluşturuldu. Vergi belgeniz mali müşavir incelemesine alındı; stopaj ve iade tutarı henüz kesinleşmedi.`
          : `$${result.newWithdrawal.gross_amount?.toFixed(2)} çekim talebi oluşturuldu. Stopaj oranı ve tutarı mali müşavir incelemesine kadar kesinleştirilmedi.`,
        withdrawal: result.newWithdrawal,
        tax_refund_invoice: result.createdInvoice,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Çekim talebi oluşturulamadı.',
      });
    }
  });

  // Alias for backward compatibility
  app.post('/api/v1/withdrawals', (req, res) => {
    const { user_id, amount, method, iban, holder_name, bank_name, region, channel, swift_code } =
      req.body;
    req.body.address = iban;
    req.body.user_id = user_id;
    req.body.amount = amount;
    req.body.method = method;
    req.body.holder_name = holder_name;
    req.body.bank_name = bank_name;
    req.body.region = region;
    req.body.channel = channel;
    req.body.swift_code = swift_code;
    // Forward to the same handler logic
    const targetUrl = '/api/v1/user/withdrawal-request';
    req.url = targetUrl;
    app._router.handle(req, res, () => {});
  });

  // ============================================================================
  // SECTION 4: 🛡️ ADMIN PANELİ ENDPOINT'LERİ (EXACT SPECIFICATION ROUTES)
  // ============================================================================

  // 1. GET /api/v1/admin/stats
  // Dönen veri: Toplam üye, Küresel Hat uzunluğu, Sistem Fonu Havuz Bakiyesi, Bekleyen Ödeme Talebi Sayısı.
  app.get('/api/v1/admin/stats', requireAdminJwt, async (_req, res) => {
    try {
      const result = await pgQuery(
        `SELECT
           (SELECT COUNT(*) FROM users)::integer AS total_users,
           (SELECT COUNT(*) FROM withdrawal_requests WHERE status = 'PENDING')::integer AS pending_withdrawal_requests_count,
           COALESCE((SELECT system_pool_balance FROM system_wallet WHERE id = 1), 0) AS system_fund_balance,
           COALESCE((SELECT career_pool_balance FROM system_wallet WHERE id = 1), 0) AS system_fund_cumulative`
      );
      const stats = result?.rows[0];
      res.json({
        status: 'success',
        endpoint: 'GET /api/v1/admin/stats',
        data: {
          total_users: Number(stats?.total_users) || 0,
          global_monoline_length: Number(stats?.total_users) || 0,
          system_fund_balance: Number(stats?.system_fund_balance) || 0,
          system_fund_cumulative: Number(stats?.system_fund_cumulative) || 0,
          pending_withdrawal_requests_count: Number(stats?.pending_withdrawal_requests_count) || 0,
          idempotent_duplicate_orders_blocked: idempotentBlockedCount,
        },
      });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Durum raporu PostgreSQL’den okunamadı.' });
    }
  });

  // 2. GET /api/v1/admin/withdrawals
  // Dönen veri: Bekleyen ve tamamlanan tüm çekim talepleri.
  app.get('/api/v1/admin/withdrawals', requireAdminJwt, async (_req, res) => {
    try {
      const result = await pgQuery('SELECT withdrawal_data FROM withdrawal_requests ORDER BY created_at DESC, id DESC');
      res.json({
        status: 'success',
        endpoint: 'GET /api/v1/admin/withdrawals',
        data: (result?.rows || []).map((row: any) => row.withdrawal_data).filter((row: any) => row && Object.keys(row).length > 0),
      });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Çekim talepleri PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/admin/banking/commission-balances', requireAdminJwt, async (_req, res) => {
    try {
      const result = await pgQuery(
        `SELECT u.user_id, u.full_name, u.email, u.phone, u.referral_code, u.career_level,
                COALESCE(w.balance, 0) AS balance,
                COALESCE(w.pending_balance, 0) AS pending_balance,
                COALESCE(w.total_withdrawn, 0) AS total_withdrawn,
                COALESCE(NULLIF(w.iban, ''), u.member_data->'bank_details'->>'iban', '') AS iban,
                COALESCE(NULLIF(w.iban_holder_name, ''), u.full_name) AS iban_holder_name,
                COALESCE(NULLIF(w.bank_name, ''), u.member_data->'bank_details'->>'bank_name', '') AS bank_name
         FROM wallets w
         JOIN users u ON u.user_id = w.user_id
         WHERE COALESCE(w.balance, 0) > 0 OR COALESCE(w.pending_balance, 0) > 0
         ORDER BY COALESCE(w.balance, 0) DESC, u.full_name`
      );
      res.json({ status: 'success', data: result?.rows || [] });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Komisyon bakiyeleri PostgreSQL’den okunamadı.' });
    }
  });

  // 3. PUT /api/v1/admin/withdrawals/:id
  // Body: { status: 'APPROVED' | 'REJECTED' }
  app.put('/api/v1/admin/withdrawals/:id', requireAdminJwt, async (req, res) => {
    try {
      const reqId = Number(req.params.id);
      const { status, decision, admin_note } = req.body || {};
      const requestedStatus = status ?? decision;
      if (requestedStatus !== 'APPROVED' && requestedStatus !== 'REJECTED') {
        throw new Error('Çekim kararı APPROVED veya REJECTED olmalıdır.');
      }
      const targetStatus: 'APPROVED' | 'REJECTED' = requestedStatus;
      if (targetStatus === 'APPROVED') {
        return res.status(422).json({
          status: 'error',
          code: 'BANK_SETTLEMENT_PROOF_REQUIRED',
          message: 'Çekim, banka ekstresinde eşleşen ödeme kanıtı bulunmadan ödendi olarak onaylanamaz.',
        });
      }

      const updated = await runInAtomicTransaction(() => {
        const withdrawal = withdrawalRequests.find((w) => w.id === reqId);
        if (!withdrawal) {
          throw new Error('Çekim talebi bulunamadı.');
        }
        if (withdrawal.status !== 'PENDING') {
          throw new Error('Bu çekim talebi zaten işlenmiş.');
        }

        const member = members.find((m) => m.id === withdrawal.user_id);

        const grossAmount = withdrawal.gross_amount ?? withdrawal.amount;
        const taxDeduction = 0;
        const netRefund = grossAmount;
          withdrawal.tax_deduction = taxDeduction;
          withdrawal.net_amount = netRefund;
          withdrawal.tax_rate_percent = undefined;
          const linkedInvoice = taxRefundInvoices.find(
            (invoice) =>
              invoice.id === withdrawal.tax_refund_invoice_id ||
              String(invoice.withdrawal_id) === String(withdrawal.id)
          );
          const previouslyRefundedTax =
            linkedInvoice?.status === 'APPROVED_CREDITED'
              ? linkedInvoice.tax_deducted_amount
              : 0;
          if (previouslyRefundedTax && member) {
            debitMemberRegionalUsd(member, previouslyRefundedTax, withdrawal.region);
          }
          if (previouslyRefundedTax) {
            addSystemPoolBalance(previouslyRefundedTax);
            systemWallet.system_pool_balance = roundCurrency(
              systemWallet.system_pool_balance + previouslyRefundedTax
            );
            systemWallet.updated_at = new Date().toISOString();
          }
          if (member) {
            creditMemberRegionalUsd(member, netRefund, withdrawal.region);
          }
          if (linkedInvoice) {
            linkedInvoice.status = 'REJECTED';
            linkedInvoice.processed_at = new Date().toISOString();
            linkedInvoice.admin_note = 'Bağlı çekim talebi reddedildi; vergi iadesi uygulanamaz.';
            withdrawal.tax_refund_status = 'REJECTED';
          }
          withdrawal.status = 'REJECTED';
          const withdrawalEvent = accountingEvents.find((event) => event.source_event_id === `WITHDRAWAL-${withdrawal.id}`);
          if (withdrawalEvent) {
            withdrawalEvent.event_data.status = withdrawal.status;
            withdrawalEvent.event_data.payment_status = 'NOT_SETTLED';
            withdrawalEvent.event_data.rejection_reason = admin_note || 'Çekim talebi reddedildi.';
          }
          withdrawal.processed_at = new Date().toISOString();
          withdrawal.admin_note = admin_note ||
            `Çekim reddedildi. Brüt tutar $${netRefund.toFixed(2)} bölgesel cüzdana iade edildi; stopaj müşavir incelemesi olmadan kesilmedi.`;
        return withdrawal;
      });

      res.json({
        status: 'success',
        endpoint: `PUT /api/v1/admin/withdrawals/${reqId}`,
        message: `Talep #${updated.id} reddedildi; brüt tutar stopaj kesilmeden bölgesel cüzdana iade edildi.`,
        withdrawal: updated,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'İşlem başarısız.',
      });
    }
  });

  // Backward-compatible POST route for withdrawal decisions
  app.post('/api/v1/admin/withdrawals/:id/decision', requireAdminJwt, (req, res) => {
    req.method = 'PUT';
    req.url = `/api/v1/admin/withdrawals/${req.params.id}`;
    app._router.handle(req, res, () => {});
  });

  app.get('/api/v1/admin/exchange-rate', requireAdminJwt, async (_req, res) => {
    try {
      await loadUsdTryRateFromPostgres();
      res.json({ status: 'success', data: buildUsdTryRateResponse() });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Kur ayarı okunamadı.' });
    }
  });

  app.get('/api/v1/exchange-rate/usd-try', async (_req, res) => {
    try {
      await loadUsdTryRateFromPostgres();
      res.json({ status: 'success', data: buildUsdTryRateResponse() });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Kur ayarı okunamadı.' });
    }
  });

  app.put('/api/v1/admin/exchange-rate', requireAdminJwt, async (req, res) => {
    const nextRate = Number(req.body?.usd_try_rate);
    if (!Number.isFinite(nextRate) || nextRate <= 0) {
      res.status(400).json({ status: 'error', message: 'Geçerli ve sıfırdan büyük USD/TRY kuru giriniz.' });
      return;
    }

    const previousRate = usdTryRate;
    const updatedAt = new Date().toISOString();
    const adminUid = String(res.locals.adminUid || 'ADMIN-AKN-01');
    try {
      await withTransaction(async (client) => {
        const result = await client.query(
          `UPDATE system_settings
           SET setting_value = $1::jsonb, updated_by = $2, updated_at = $3
           WHERE setting_key = 'USD_TRY_RATE'`,
          [JSON.stringify(nextRate), adminUid, updatedAt]
        );
        if (result.rowCount !== 1) throw new Error('PostgreSQL USD/TRY ayarı bulunamadı.');
      });
      usdTryRate = nextRate;
      usdTryRateUpdatedAt = updatedAt;
      usdTryRateUpdatedBy = adminUid;
      adminAuditLogs.unshift({
        id: nextAdminAuditLogId++,
        action: 'USD_TRY_RATE_UPDATED',
        admin_uid: adminUid,
        previous_value: previousRate,
        new_value: nextRate,
        created_at: updatedAt,
      });
      res.json({ status: 'success', data: buildUsdTryRateResponse() });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Kur ayarı PostgreSQL’e kaydedilemedi.' });
    }
  });

  // 4. POST /api/v1/admin/settings
  // Body: Dağıtım yüzdeleri ve kariyer kurallarının güncellenmesi.
  app.post('/api/v1/admin/settings', requireAdminJwt, (req, res) => {
    const { tiers } = req.body || {};

    if (Array.isArray(tiers) && tiers.length === 7) {
      careerTiers = careerTiers.map((existing, idx) => {
        const incoming = tiers[idx];
        if (!incoming) return existing;
        const newMinVol = Math.max(
          0,
          Number(incoming.minPersonalVolume ?? existing.minPersonalVolume)
        );
        const newMinDir = Math.max(
          0,
          Number(incoming.minActiveDirects ?? existing.minActiveDirects)
        );
        const newMinGroupVol = Math.max(
          0,
          Number(incoming.minGroupVolume ?? existing.minGroupVolume ?? 0)
        );
        const newEnforceSingleLeg =
          typeof incoming.enforceMaxSingleLegPercent === 'boolean'
            ? incoming.enforceMaxSingleLegPercent
            : existing.enforceMaxSingleLegPercent;
        const newMaxSingleLegPct = Math.max(
          10,
          Math.min(100, Number(incoming.maxSingleLegPercent ?? existing.maxSingleLegPercent ?? 50))
        );
        const newDownlineReqs = Array.isArray(incoming.requiredDownlineCareers)
          ? incoming.requiredDownlineCareers
              .map((r: any) => ({
                minCareerLevel: Math.max(1, Math.min(7, Number(r.minCareerLevel) || 2)),
                minCareerTitle:
                  String(r.minCareerTitle || '').trim() ||
                  INITIAL_CAREER_TIERS.find((t) => t.level === Number(r.minCareerLevel))?.title ||
                  'Levvâme',
                requiredCount: Math.max(1, Math.min(20, Number(r.requiredCount) || 1)),
              }))
              .filter((r: any) => r.requiredCount > 0)
          : existing.requiredDownlineCareers;

        const newBonusRate = Math.max(
          0,
          Number(incoming.poolBonusRate ?? existing.poolBonusRate)
        );
        const newFixedBonus = Math.max(
          0,
          Number(incoming.fixedCareerBonusAmount ?? existing.fixedCareerBonusAmount ?? 1000)
        );
        const newPkgId = normalizePackageId(incoming.minPackageId) || existing.minPackageId;
        const newUnlockedDepth = Math.max(
          1,
          Math.min(7, Number(incoming.unlockedDepth ?? existing.unlockedDepth))
        );
        const newEnforceStrict =
          typeof incoming.enforceStrictOrganizationRules === 'boolean'
            ? incoming.enforceStrictOrganizationRules
            : existing.enforceStrictOrganizationRules;
        const newPyramidPct = Math.max(
          0.1,
          Math.min(
            100,
            Number(incoming.idealNetworkPyramidPercent ?? existing.idealNetworkPyramidPercent)
          )
        );
        const newIdealCount1000 = Math.max(
          1,
          Math.round(Number(incoming.idealCountPer1000 ?? existing.idealCountPer1000))
        );

        return {
          ...existing,
          title: incoming.title ? String(incoming.title).trim() : existing.title,
          subtitle: incoming.subtitle ? String(incoming.subtitle).trim() : existing.subtitle,
          minPackageId: newPkgId,
          minPackageLabel: incoming.minPackageLabel
            ? String(incoming.minPackageLabel).trim()
            : PACKAGES[newPkgId].name,
          minPackageRank: existing.level === 1 ? 0 : PACKAGES[newPkgId].rankOrder,
          minPersonalVolume: newMinVol,
          minActiveDirects: newMinDir,
          minGroupVolume: newMinGroupVol,
          enforceMaxSingleLegPercent: newEnforceSingleLeg,
          maxSingleLegPercent: newMaxSingleLegPct,
          requiredDownlineCareers: newDownlineReqs,
          organizationRuleSummary: incoming.organizationRuleSummary
            ? String(incoming.organizationRuleSummary).trim()
            : existing.organizationRuleSummary,
          idealNetworkRatioLabel: incoming.idealNetworkRatioLabel
            ? String(incoming.idealNetworkRatioLabel).trim()
            : existing.idealNetworkRatioLabel,
          idealNetworkPyramidPercent: newPyramidPct,
          idealCountPer1000: newIdealCount1000,
          unlockedDepth: newUnlockedDepth,
          poolBonusRate: newBonusRate,
          poolBonusLabel: incoming.poolBonusLabel
            ? String(incoming.poolBonusLabel).trim()
            : `${newUnlockedDepth}. Derinlik (%${existing.depthCommissionPercent}) · %${Math.round(
                newBonusRate * 100
              )} Havuz Payı`,
          fixedCareerBonusAmount: newFixedBonus,
          enforceStrictOrganizationRules: newEnforceStrict,
          meaning: incoming.meaning ? String(incoming.meaning).trim() : existing.meaning,
        };
      });

      recalculateAllCareers('MANUAL_ADMIN');
    }

    res.json({
      status: 'success',
      endpoint: 'POST /api/v1/admin/settings',
      message: '7 Nefis Mertebesi Kariyer Piramidi, Organizasyon, Grup Ciro (PGV), %50 Dengeli Hat ve Alt Ekip Kariyer Şartları başarıyla güncellendi.',
      state: buildStateResponse(),
    });
  });

  app.post('/api/v1/admin/career-tiers/reset', requireAdminJwt, (_req, res) => {
    careerTiers = structuredClone(INITIAL_CAREER_TIERS);
    recalculateAllCareers('MANUAL_ADMIN');
    res.json({
      status: 'success',
      message: '7 Nefis Mertebesi Kariyer & Organizasyon Matrisi varsayılan ideal piramit ayarlarına sıfırlandı.',
      state: buildStateResponse(),
    });
  });

  // Keep PUT aliases for parameters and careers
  app.put('/api/v1/admin/parameters', requireAdminJwt, (req, res) => {
    req.method = 'POST';
    req.url = '/api/v1/admin/settings';
    app._router.handle(req, res, () => {});
  });

  app.put('/api/v1/admin/careers', requireAdminJwt, (req, res) => {
    req.method = 'POST';
    req.url = '/api/v1/admin/settings';
    app._router.handle(req, res, () => {});
  });

  // Section 3: Manual / Nightly Cron Job Career Trigger Endpoint
  app.post('/api/v1/cron/career-trigger', requireAdminJwt, (_req, res) => {
    const upgrades = recalculateAllCareers('NIGHTLY_CRON');
    const deactivated = checkAndExpireAccountsCron('NIGHTLY_CRON');
    res.json({
      status: 'success',
      endpoint: 'POST /api/v1/cron/career-trigger',
      message: `Kariyer & Aktiflik Cron Job çalıştırıldı: ${members.length} üye tarandı, ${upgrades.length} yeni terfi gerçekleşti, süresi dolan ${deactivated.length} hesap pasife alındı.`,
      upgrades,
      deactivated,
      state: buildStateResponse(),
    });
  });

  // Süresi dolan hesapları otomatik tespit eden Cron Job Endpoint'i (Admin/Cron Protected)
  app.post('/api/v1/cron/activity-check', requireAdminJwt, (_req, res) => {
    const deactivated = checkAndExpireAccountsCron('ACTIVITY_EXPIRY_CRON');
    res.json({
      status: 'success',
      endpoint: 'POST /api/v1/cron/activity-check',
      message:
        deactivated.length > 0
          ? `Aktiflik Cron Job tamamlandı: Süresi dolan ${deactivated.length} bayi hesabı otomatik tespit edilerek pasife (is_active = false) alındı.`
          : `Aktiflik Cron Job tamamlandı: ${members.length} bayi hesabı tarandı, süresi dolan hesap bulunmadı.`,
      deactivated_users: deactivated,
      state: buildStateResponse(),
    });
  });

  // Bayi veya Admin tarafından Aktiflik Süresi Güncelleme Endpoint'i
  app.post('/api/v1/members/:userId/activity-action', requireAdminOrOwnMember, async (req, res) => {
    try {
      const member = members.find((m) => m.user_id === req.params.userId);
      if (!member) {
        res.status(404).json({ status: 'error', message: 'Bayi bulunamadı.' });
        return;
      }

      const { action }: { action: 'RENEW_PACKAGE' | 'EXPIRE_NOW' } = req.body || {};
      const isAdminCaller = Boolean(res.locals.adminUid);
      if (!isAdminCaller && action !== 'RENEW_PACKAGE') {
        res.status(403).json({
          status: 'error',
          code: 'ADMIN_ONLY_ACTION',
          message: 'Bu aktiflik işlemi yalnızca admin tarafından yapılabilir.',
        });
        return;
      }
      if (action !== 'RENEW_PACKAGE' && action !== 'EXPIRE_NOW') {
        res.status(400).json({ status: 'error', message: 'Geçersiz aktiflik işlemi.' });
        return;
      }

      const prevExp = member.activity_expires_at || null;
      let actionMsg = '';

      if (action === 'RENEW_PACKAGE') {
        const cost = getActivationOrderAmount(member.user_id);
        const tx = await runInAtomicTransaction(() =>
          chargeActivationRenewal(member, new Date().toISOString(), 'ORD-AKTIFLIK')
        );
        res.json({
          status: 'success',
          message: `${member.full_name} için 30 Günlük Süre Uzatma Paketi ($${cost.toLocaleString(
            'en-US'
          )}) bölgesel cüzdandan tahsil edildi ve aktiflik +${ACTIVITY_PERIOD_DAYS} gün uzatıldı.`,
          transaction: tx,
          state: buildStateResponse(),
        });
        return;
      }

      if (action === 'EXPIRE_NOW') {
        member.activity_expires_at = new Date(Date.now() - 60000).toISOString();
        checkAndExpireAccountsCron('MANUAL_ADMIN');
        actionMsg = `${member.full_name} aktiflik süresi sonlandırıldı ve Cron Job tarafından pasife (is_active = false) alındı.`;
      }

      res.json({
        status: 'success',
        message: actionMsg || 'Bayi aktiflik durumu güncellendi.',
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(err?.statusCode || 400).json({
        status: 'error',
        code: err?.code,
        message: err?.message || 'Aktiflik işlemi uygulanamadı.',
      });
    }
  });

  // Admin panelinden bayi aktiflik yönetimi uç noktası (/api/v1/admin/member-activity-action)
  app.post('/api/v1/admin/member-activity-action', requireAdminJwt, (req, res) => {
    try {
      const { user_id, action } = req.body || {};
      if (action !== 'EXPIRE_NOW') {
        res.status(400).json({ status: 'error', message: 'Yalnızca test amaçlı pasifleştirme işlemi desteklenir.' });
        return;
      }
      const member = members.find((m) => m.user_id === user_id);
      if (!member) {
        res.status(404).json({ status: 'error', message: 'Bayi bulunamadı.' });
        return;
      }

      const prevExp = member.activity_expires_at || null;
      let actionMsg = '';

      if (action === 'EXPIRE_NOW') {
        member.activity_expires_at = new Date(Date.now() - 60000).toISOString();
        checkAndExpireAccountsCron('MANUAL_ADMIN');
        actionMsg = `${member.full_name} aktiflik süresi sonlandırıldı ve hesap pasife alındı.`;
      }

      logActivityEvent({
        member,
        action_type: 'ADMIN_MANUAL_UPDATE',
        previous_expires_at: prevExp,
        new_expires_at: member.activity_expires_at,
        description: actionMsg,
      });

      res.json({
        status: 'success',
        message: actionMsg,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Bayi aktiflik işlemi başarısız.',
      });
    }
  });

  // ============================================================================
  // SECTION 3: ASENKRON WEBHOOK & QUEUE İŞLEME MOTORU
  // A) Webhook Controller (POST /api/v1/integrations/order-commission)
  // B) Background Worker (Kuyruk İşleyici & Komisyon Dağıtım Algoritması)
  // const { Queue, Worker } = require('bullmq');
  // const commissionQueue = new Queue('commission-processing', { connection: redisConfig });
  // const worker = new Worker('commission-processing', async (job) => { ... }, { connection: redisConfig });
  // ============================================================================
  async function handleOrderWebhook(req: express.Request, res: express.Response) {
    if (!sandboxPaymentsEnabled()) {
      return res.status(503).json({ status: 'error', message: 'Sandbox settlement üretim ortamında kapalıdır.' });
    }
    const startMs = Date.now();
    let claimedPayment: { consumed: boolean } | undefined;
    try {
      const {
        user_id,
        order_id,
        order_amount,
        package_id,
        package_items,
        timestamp,
        enforce_career_depth_lock,
        order_type,
        payment_method,
        merchant_oid,
        transaction_id,
      } = req.body as OrderCommissionPayload;

      if (!user_id || order_amount === undefined || order_amount === null) {
        webhookLogs.unshift({
          id: `WH-${Date.now().toString().slice(-5)}-ERR`,
          endpoint: 'POST /api/v1/integrations/order-commission',
          http_status: 400,
          status: 'FAILED',
          order_id: String(order_id || 'BİLİNMİYOR'),
          user_id: String(user_id || 'BOŞ'),
          order_amount: Number(order_amount || 0),
          payload_json: JSON.stringify(req.body),
          response_message:
            '400 Bad Request — Zorunlu alanlar eksik: user_id ve order_amount gereklidir.',
          processing_ms: Math.max(2, Date.now() - startMs),
          created_at: new Date().toISOString(),
        });
        return res.status(400).json({
          status: 'error',
          message: 'Zorunlu alanlar eksik: user_id ve order_amount gereklidir.',
          state: buildStateResponse(),
        });
      }

      const normalizedOrderId = String(order_id || `ORD-${Date.now().toString().slice(-6)}`).trim();

      // 1. Idempotency Kontrolü:
      // const existingOrder = await db.query('SELECT order_id FROM orders_log WHERE order_id = $1', [order_id]);
      const existingOrder = ordersLog.find((o) => o.order_id === normalizedOrderId);
      const normalizedWebhookPackageId = normalizePackageId(String(package_id || ''));
      const pendingRegistrationOrderMatches = Boolean(
        existingOrder &&
          normalizedOrderId.startsWith('ORD-KAYIT-') &&
          existingOrder.status === 'PENDING' &&
          existingOrder.external_user_id === String(user_id) &&
          Math.round(Number(existingOrder.amount) * 100) === Math.round(Number(order_amount) * 100) &&
          normalizePackageId(String(existingOrder.package_id || '')) === normalizedWebhookPackageId &&
          members.some((member) => member.user_id === String(user_id) && !member.is_active && member.is_locked)
      );
      if (
        (existingOrder && !pendingRegistrationOrderMatches) ||
        (processedOrderIds.has(normalizedOrderId) && !pendingRegistrationOrderMatches)
      ) {
        idempotentBlockedCount++;
        webhookLogs.unshift({
          id: `WH-${Date.now().toString().slice(-5)}-IDEMP`,
          endpoint: 'POST /api/v1/integrations/order-commission',
          http_status: 200,
          status: 'IDEMPOTENT_REJECTED',
          order_id: normalizedOrderId,
          user_id: String(user_id),
          order_amount: Number(order_amount),
          payload_json: JSON.stringify(req.body),
          response_message: `200 ALREADY_RECEIVED — SELECT order_id FROM orders_log WHERE order_id = '${normalizedOrderId}' → Sipariş zaten kayıtlı.`,
          processing_ms: Math.max(1, Date.now() - startMs),
          created_at: new Date().toISOString(),
        });
        return res.status(200).json({
          status: 'ALREADY_RECEIVED',
          code: 'IDEMPOTENCY_DUPLICATE_ORDER_ID',
          message: 'Sipariş zaten kayıtlı.',
          state: buildStateResponse(),
        });
      }

      if (order_type === 'ACTIVATION') {
        if (Math.round(getActivationOrderAmount(String(user_id)) * 100) !== Math.round(Number(order_amount) * 100)) {
          return res.status(400).json({
            status: 'error',
            code: 'ACTIVATION_AMOUNT_MISMATCH',
            message: 'Aktiflik tutarı bölgenizin sabit tutarıyla (Yurtiçi $100 / Yurtdışı $300) eşleşmiyor.',
          });
        }
      } else {
        const normalizedItems = Array.isArray(package_items)
          ? package_items
          : [{ package_id, quantity: 1 }];
        const expectedTotal = getPackageItemsTotal(String(user_id), normalizedItems);
        if (expectedTotal === null || Math.round(expectedTotal * 100) !== Math.round(Number(order_amount) * 100)) {
          return res.status(400).json({
            status: 'error',
            code: 'PACKAGE_AMOUNT_MISMATCH',
            message: 'Sipariş tutarı sepetteki paketlerin bölgesel sunucu fiyatıyla eşleşmiyor.',
          });
        }
      }
      const requiredContracts = new Set(['DISTANCE_SALES', 'PRE_INFORMATION', 'MLM_TERMS', 'KVKK']);
      userContractApprovals.forEach((approval) => {
        if (
          approval.order_id === normalizedOrderId &&
          approval.user_id === String(user_id) &&
          Math.round(Number(approval.order_amount) * 100) === Math.round(Number(order_amount) * 100) &&
          Boolean(approval.product_summary)
        ) {
          requiredContracts.delete(approval.contract_type);
        }
      });
      if (requiredContracts.size) {
        return res.status(400).json({
          status: 'error',
          code: 'CONTRACT_APPROVALS_MISSING',
          message: 'Sipariş için zorunlu sözleşme onayları kayıtlı değil.',
        });
      }
      if (payment_method !== 'CARD_3D' && payment_method !== 'CREDIT_CARD_3D') {
        return res.status(402).json({
          status: 'error',
          code: 'PAYMENT_METHOD_NOT_VERIFIED',
          message: 'Komisyon ve kredi teslimatı için doğrulanmış 3D Sanal POS ödemesi gerekir.',
        });
      }
      {
        const verifiedPayment = completedPayments.get(String(merchant_oid || ''));
        const amountInCents = Math.round(Number(order_amount) * 100);
        if (
          !verifiedPayment ||
          verifiedPayment.consumed ||
          verifiedPayment.transaction_id !== transaction_id ||
          verifiedPayment.order_id !== normalizedOrderId ||
          verifiedPayment.user_id !== String(user_id) ||
          Math.round(verifiedPayment.amount * 100) !== amountInCents
        ) {
          return res.status(402).json({
            status: 'error',
            code: 'PAYMENT_NOT_VERIFIED',
            message: 'Sipariş, tamamlanmış Sanal POS işlemiyle eşleşmiyor.',
          });
        }
        verifiedPayment.consumed = true;
        claimedPayment = verifiedPayment;
      }

      const rollbackStateBeforeOrder = captureRollbackState();
      let totalCredits: number | undefined;
      let transaction: ReturnType<typeof processOrderCommission>;
      try {
        transaction = await runInAtomicTransaction(async () => {
          const rollbackState = captureRollbackState();
          try {
            const matchedUser = members.find((m) => m.user_id === String(user_id));
            if (!matchedUser) throw new Error('Sipariş sahibi sunucuda bulunamadı.');
            if (pendingRegistrationOrderMatches && existingOrder) {
              existingOrder.merchant_oid = String(merchant_oid);
              existingOrder.transaction_id = String(transaction_id);
              existingOrder.payment_method = String(payment_method);
            } else {
              ordersLog.unshift({
                order_id: normalizedOrderId,
                user_id: matchedUser.id,
                external_user_id: String(user_id),
                user_full_name: matchedUser.full_name,
                package_id: String(package_id || 'PKG_MINI_DENEME'),
                amount: Number(order_amount),
                status: 'PENDING',
                merchant_oid: String(merchant_oid),
                transaction_id: String(transaction_id),
                payment_method: String(payment_method),
                created_at: timestamp || new Date().toISOString(),
              });
            }

            const result = processOrderCommission({
              user_id: String(user_id),
              order_id: normalizedOrderId,
              order_amount: Number(order_amount),
              package_id: String(package_id || 'PKG_MINI_DENEME'),
              package_items: Array.isArray(package_items) ? package_items : undefined,
              timestamp: timestamp || new Date().toISOString(),
              enforce_career_depth_lock,
              order_type: order_type || 'STANDARD_ORDER',
              payment_method,
            }, pendingRegistrationOrderMatches);

            if (normalizedOrderId.startsWith('ORD-KAYIT-')) {
              const packageId = normalizePackageId(String(package_id || ''));
              if (packageId) {
                upsertDealerInvoiceDraft({
                  orderId: normalizedOrderId,
                  member: matchedUser,
                  amount: Number(order_amount),
                  packageId,
                  isPaymentConfirmed: true,
                  createdAt: timestamp || new Date().toISOString(),
                });
              }
            }

            const settledCredits = await withTransaction(async (client) => {
              if (normalizedOrderId.startsWith('ORD-KAYIT-')) {
                await client.query(
                  'UPDATE users SET is_active = $1, is_locked = $2, activity_expires_at = $3, updated_at = CURRENT_TIMESTAMP WHERE user_id = $4',
                  [matchedUser.is_active, matchedUser.is_locked, matchedUser.activity_expires_at, matchedUser.user_id]
                );
              }
              let remainingCredits: number;
              if (Number(result.session_credits_added) > 0) {
                const credit = await applyResellerCreditAdjustment(
                  client,
                  matchedUser.user_id,
                  { delta: Number(result.session_credits_added) },
                  `ORDER_CREDIT:${normalizedOrderId}`
                );
                if (!credit.success) throw new Error(credit.message);
                remainingCredits = credit.remainingCredits;
              } else {
                const balance = await client.query('SELECT scan_credits FROM users WHERE user_id = $1', [matchedUser.user_id]);
                remainingCredits = Number(balance.rows[0]?.scan_credits) || 0;
              }
              matchedUser.session_credits = remainingCredits;
              creditsOwnedByServer.add(matchedUser.user_id);
              await persistApplicationState(client);
              return remainingCredits;
            });
            totalCredits = settledCredits;
            return result;
          } catch (err) {
            applyPersistentState(rollbackState);
            throw err;
          }
        });
      } catch (dbErr: any) {
        applyPersistentState(rollbackStateBeforeOrder);
        logDatabaseError('paid-order-settlement', dbErr);
        if (claimedPayment) claimedPayment.consumed = false;
        return res.status(503).json({
          status: 'error',
          code: 'CREDIT_SETTLEMENT_FAILED',
          message: 'Ödeme alındı ancak kredi defteri güncellenemedi. İşlem numarasıyla desteğe başvurun.',
        });
      }

      res.locals.applicationStatePersisted = true;
      return res.status(200).json({
        success: true,
        status: 'success',
        webhook: 'POST /api/v1/integrations/order-commission',
        queue: 'commission-processing',
        job_name: 'process-commission',
        queue_options: { attempts: 3, backoff: 5000 },
        message: 'Sipariş kuyruğa alındı ve işleniyor.',
        detail_message: transaction.activity_extended
          ? `Sipariş kuyruğa alındı ve işleniyor. (+${transaction.session_credits_added} Kredi, Aktiflik süresi +${ACTIVITY_PERIOD_DAYS} gün uzatıldı)`
          : `Sipariş kuyruğa alındı ve işleniyor. (+${transaction.session_credits_added} Kredi ve komisyon dağıtımı tamamlandı)`,
        transaction,
        totalCredits: normalizedOrderId.startsWith('ORD-KAYIT-') ? totalCredits : undefined,
        member_token: normalizedOrderId.startsWith('ORD-KAYIT-')
          ? issueMemberToken(String(user_id))
          : undefined,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      if (claimedPayment) claimedPayment.consumed = false;

      const isIdemp = Boolean(err?.isIdempotent);
      const statusCode = isIdemp ? 200 : Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      const detail = err?.message || 'Hata';
      if (statusCode >= 500) {
        logDatabaseError('order-commission', err);
      }

      webhookLogs.unshift({
        id: `WH-${Date.now().toString().slice(-5)}-${isIdemp ? 'IDEMP' : 'ERR'}`,
        endpoint: 'POST /api/v1/integrations/order-commission',
        http_status: statusCode,
        status: isIdemp ? 'IDEMPOTENT_REJECTED' : 'FAILED',
        order_id: String(req.body?.order_id || 'ERR'),
        user_id: String(req.body?.user_id || 'ERR'),
        order_amount: Number(req.body?.order_amount || 0),
        payload_json: JSON.stringify(req.body),
        response_message: `${statusCode} — ${detail}`,
        processing_ms: Math.max(1, Date.now() - startMs),
        created_at: new Date().toISOString(),
      });

      if (isIdemp) {
        return res.status(200).json({
          status: 'ALREADY_RECEIVED',
          code: 'IDEMPOTENCY_DUPLICATE_ORDER_ID',
          message: 'Sipariş zaten kayıtlı.',
          state: buildStateResponse(),
        });
      }

      return res.status(statusCode).json({
        status: 'error',
        code: statusCode >= 500 ? 'WEBHOOK_INTERNAL_ERROR' : 'WEBHOOK_ERROR',
        message:
          statusCode >= 500
            ? 'Sipariş sunucuda tamamlanamadı; işlem geri alındı. Destek ekibine işlem numarasını iletin.'
            : detail,
        state: buildStateResponse(),
      });
    }
  }

  app.post('/api/v1/integrations/order-commission', handleOrderWebhook);
  app.post('/api/v1/orders/process', handleOrderWebhook);

  // Atomik Bayi Kredisi Düşüm Uç Noktası (PostgreSQL-18 FOR UPDATE + Idempotency)
  app.post('/api/v1/members/:userId/deduct-scan-credit', requireAdminOrOwnMember, async (req, res) => {
    try {
      const { amount, credits_to_deduct, requestId, request_id } = req.body || {};
      const rawTargetId = String(req.params.userId || '').trim();
      const targetId = rawTargetId.toUpperCase() === 'ADMIN-AKN-01' ? 'USR-ADMIN' : rawTargetId;
      if (!targetId) {
        return res.status(400).json({ status: 'error', message: 'Geçersiz bayi kimliği.' });
      }
      const deductAmount = Number(credits_to_deduct !== undefined ? credits_to_deduct : amount) || 1;
      const reqId = String(requestId || request_id || `REQ-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`);
      const result = await deductResellerCreditsAtomic(targetId, deductAmount, reqId);

      const matched = members.find(
        (m) => m.user_id === targetId || (m.email && m.email.toLowerCase() === targetId.toLowerCase())
      );
      if (matched && result.success) {
        matched.session_credits = result.remainingCredits;
        creditsOwnedByServer.add(matched.user_id);
      }

      return res.json({
        status: result.success ? 'success' : 'error',
        ...result,
        state: matched && result.success ? buildStateResponse() : undefined,
      });
    } catch (err: any) {
      return res.status(500).json({
        status: 'error',
        message: err?.message || 'Kredi düşüm işleminde sunucu hatası.',
      });
    }
  });

  app.post('/api/v1/members/:userId/refund-scan-credit', requireAdminOrOwnMember, async (req, res) => {
    try {
      const { requestId, request_id } = req.body || {};
      const rawTargetId = String(req.params.userId || '').trim();
      const targetId = rawTargetId.toUpperCase() === 'ADMIN-AKN-01' ? 'USR-ADMIN' : rawTargetId;
      const reqId = String(requestId || request_id || '').trim();
      if (!targetId || !reqId) {
        return res.status(400).json({ status: 'error', message: 'Geçersiz iade isteği.' });
      }
      const result = await refundResellerCreditsAtomic(targetId, reqId);

      const matched = members.find(
        (m) => m.user_id === targetId || (m.email && m.email.toLowerCase() === targetId.toLowerCase())
      );
      if (matched && result.success) {
        matched.session_credits = result.remainingCredits;
        creditsOwnedByServer.add(matched.user_id);
      }

      return res.json({
        status: result.success ? 'success' : 'error',
        ...result,
        state: matched && result.success ? buildStateResponse() : undefined,
      });
    } catch (err: any) {
      return res.status(500).json({
        status: 'error',
        message: err?.message || 'Kredi iade işleminde sunucu hatası.',
      });
    }
  });

  app.post('/api/v1/admin/members/:userId/credits', requireAdminJwt, async (req, res) => {
    try {
      const { delta, exact, requestId } = req.body || {};
      const targetId = String(req.params.userId || '').trim();
      const reqId = String(requestId || '').trim();
      const change = typeof exact === 'number' ? { exact } : typeof delta === 'number' ? { delta } : null;
      if (!targetId || !reqId || !change) {
        return res.status(400).json({ status: 'error', message: 'Geçersiz kredi güncelleme isteği.' });
      }
      const result = await adjustResellerCreditsAtomic(targetId, change, reqId);

      const matched = members.find(
        (m) => m.user_id === targetId || (m.email && m.email.toLowerCase() === targetId.toLowerCase())
      );
      if (matched && result.success) {
        matched.session_credits = result.remainingCredits;
        creditsOwnedByServer.add(matched.user_id);
      }

      return res.json({
        status: result.success ? 'success' : 'error',
        ...result,
        state: matched && result.success ? buildStateResponse(true) : undefined,
      });
    } catch (err: any) {
      return res.status(500).json({
        status: 'error',
        message: err?.message || 'Kredi güncelleme işleminde sunucu hatası.',
      });
    }
  });

  app.get('/api/v1/members/:userId/credits', requireAdminOrOwnMember, async (req, res) => {
    try {
      const rawId = String(req.params.userId || '').trim();
      const targetId = rawId.toUpperCase() === 'ADMIN-AKN-01' ? 'USR-ADMIN' : rawId;
      const result = await pgQuery('SELECT scan_credits FROM users WHERE user_id = $1', [targetId]);
      if (!result || result.rows.length === 0) {
        return res.status(404).json({ status: 'error', message: 'Bayi kredi hesabı bulunamadı.' });
      }
      return res.json({
        status: 'success',
        user_id: targetId,
        balance: Number(result.rows[0].scan_credits) || 0,
      });
    } catch (err: any) {
      return res.status(500).json({
        status: 'error',
        message: err?.message || 'Kredi bakiyesi okunamadı.',
      });
    }
  });

  // Yerel PostgreSQL-18 Sağlık ve Durum Kontrolü
  app.get('/api/v1/db/status', async (_req, res) => {
    const isAvailable = getIsPostgresAvailable();
    res.json({
      status: 'success',
      database: 'PostgreSQL-18',
      engine: 'monoline',
      is_connected: isAvailable,
      mode: isAvailable ? 'POSTGRESQL_18_ACID' : 'UNAVAILABLE',
      timestamp: new Date().toISOString(),
    });
  });

  // Çift Motorlu Hibrit Komisyon Mimarisi Konfigürasyon Uç Noktası
  app.get('/api/v1/config/business-rules', (_req, res) => {
    res.json({
      status: 'success',
      business_rules: activeBusinessRules,
      data: activeBusinessRules,
    });
  });

  // Yönetici Paneli: Çift Motorlu Hibrit Komisyon Kurallarını Canlı Güncelleme
  app.put('/api/v1/admin/business-rules', requireAdminJwt, async (req, res) => {
    try {
      const {
        UNILEVEL_DEPTH_PERCENTAGES: newUnilevel,
        MONOLINE_INCENTIVE_PERCENTAGES: newMonoline,
        DIRECT_SPONSOR_BONUS_PERCENT: newDirectSponsor,
        SYSTEM_FUND_PERCENT: newSystemFund,
        CLAWBACK_PROTECTION_DAYS: newClawback,
        MAX_SINGLE_LEG_PERCENT: newSingleLeg,
      } = req.body || {};

      if (Array.isArray(newUnilevel) && newUnilevel.length === 7) {
        activeBusinessRules.UNILEVEL_DEPTH_PERCENTAGES = newUnilevel.map((n: any) => Number(n) || 0);
        UNILEVEL_DEPTH_PERCENTAGES = activeBusinessRules.UNILEVEL_DEPTH_PERCENTAGES;
        MONOLINE_DEPTH_PERCENTAGES = activeBusinessRules.UNILEVEL_DEPTH_PERCENTAGES;
        distributionParams.unilevel_depth_percentages = [...activeBusinessRules.UNILEVEL_DEPTH_PERCENTAGES];
      }
      if (Array.isArray(newMonoline) && newMonoline.length === 7) {
        activeBusinessRules.MONOLINE_INCENTIVE_PERCENTAGES = newMonoline.map((n: any) => Number(n) || 0);
        MONOLINE_INCENTIVE_PERCENTAGES = activeBusinessRules.MONOLINE_INCENTIVE_PERCENTAGES;
        distributionParams.monoline_incentive_percentages = [...activeBusinessRules.MONOLINE_INCENTIVE_PERCENTAGES];
      }
      if (typeof newDirectSponsor === 'number' && newDirectSponsor >= 0) {
        activeBusinessRules.DIRECT_SPONSOR_BONUS_PERCENT = newDirectSponsor;
        DIRECT_SPONSOR_PERCENT = newDirectSponsor;
        distributionParams.direct_sponsor_percent = newDirectSponsor;
      }
      if (typeof newSystemFund === 'number' && newSystemFund >= 0) {
        activeBusinessRules.SYSTEM_FUND_PERCENT = newSystemFund;
        SYSTEM_FUND_PERCENT = newSystemFund;
        distributionParams.system_fund_percent = newSystemFund;
      }
      if (typeof newClawback === 'number' && newClawback >= 0) {
        activeBusinessRules.CLAWBACK_PROTECTION_DAYS = newClawback;
        CLAWBACK_PROTECTION_DAYS = newClawback;
      }
      if (typeof newSingleLeg === 'number' && newSingleLeg >= 0) {
        activeBusinessRules.MAX_SINGLE_LEG_PERCENT = newSingleLeg;
      }
      if (typeof req.body?.DYNAMIC_COMPRESSION_ENABLED === 'boolean') {
        activeBusinessRules.DYNAMIC_COMPRESSION_ENABLED = req.body.DYNAMIC_COMPRESSION_ENABLED;
        v2ArchitectureConfig.dynamic_compression_enabled = req.body.DYNAMIC_COMPRESSION_ENABLED;
      }
      if (typeof req.body?.SKIP_PASSIVE_MONOLINE_ENABLED === 'boolean') {
        activeBusinessRules.SKIP_PASSIVE_MONOLINE_ENABLED = req.body.SKIP_PASSIVE_MONOLINE_ENABLED;
      }

      return res.json({
        status: 'success',
        message: 'Çift Motorlu Hibrit Komisyon kuralları yönetici tarafından başarıyla güncellendi.',
        business_rules: activeBusinessRules,
      });
    } catch (err: any) {
      return res.status(500).json({
        status: 'error',
        message: err?.message || 'İş kuralları güncellenirken bir hata oluştu.',
      });
    }
  });
  app.post('/api/v1/admin/business-rules', requireAdminJwt, (req, res, next) => {
    req.method = 'PUT';
    app._router.handle(req, res, next);
  });

  // Live Bi-Directional Synchronization Endpoint with Frekans Application (users, resellers, orders, dealer_package_orders)
  app.post('/api/v1/integrations/sync-frekans-data', requireAdminJwt, async (req, res) => {
    try {
      const {
        members: frekansMembers = [],
        orders: frekansOrders = [],
        resetBeforeSync = false,
      } = req.body || {};

      await runInAtomicTransaction(async () => {
        const candidateMembers = Array.isArray(frekansMembers) ? [...frekansMembers] : [];
        const candidateIds = candidateMembers.map((member) => String(member?.uid || '').trim()).filter(Boolean);
        const deletedUsers = await pgQuery(
          'SELECT user_id FROM deleted_user_ids WHERE user_id = ANY($1::text[])',
          [candidateIds]
        );
        const deletedUserIds = new Set((deletedUsers?.rows || []).map((row: any) => row.user_id));
        const incomingMembers = candidateMembers.filter((member) => !deletedUserIds.has(String(member?.uid || '').trim()));

        if (resetBeforeSync) {
          resetToCleanSlate(true);
        }
        incomingMembers.sort(
          (a, b) =>
            new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
        );
        // 1. Upsert all real Frekans members/dealers in chronological Monoline order
        for (const fm of incomingMembers) {
          if (!fm || !fm.uid) continue;
          const uid = String(fm.uid).trim();
          const email = String(fm.email || '').trim().toLowerCase();

          let existing = members.find(
            (m) => m.user_id === uid || (email && m.email && m.email.toLowerCase() === email)
          );

          const pkgKey =
            normalizePackageId(fm.packageId || 'PKG_MINI_DENEME') || 'PKG_MINI_DENEME';

          if (!existing) {
            const nextLineId = members.length + 1;
            existing = {
              id: nextLineId,
              user_id: uid,
              global_line_id: nextLineId,
              ref_code:
                String(fm.referralCode || '').trim().toUpperCase() ||
                `AURA-BAYI-${1000 + nextLineId}`,
              full_name: String(fm.fullName || 'Frekans Bayi').trim(),
              email,
              phone: String(fm.phone || '').trim(),
              city: String(fm.city || 'Türkiye').trim(),
              country_code: String(fm.countryCode || 'TR').trim().toUpperCase(),
              tc_identity_no: String(fm.taxId || '').trim(),
              has_tax_company: Boolean(fm.hasTaxCompany),
              joined_at: fm.createdAt || new Date().toISOString(),
              sponsor_id: null,
              sponsor_db_id: null,
              highest_package_id: pkgKey,
              session_credits: 0,
              personal_volume: 0,
              group_volume: 0,
              active_direct_referrals: 0,
              career_level: 1,
              career_title: 'Emmâre',
              manual_career_override: null,
              unlocked_depth: 1,
              wallets: {
                sponsor_wallet: 0,
                monoline_wallet: 0,
                career_pool_wallet: 0,
                total_earnings: 0,
    
                system_fund_balance: 0,
                total_withdrawn: 0,
              },
              bank_details: {
                iban_holder_name: String(fm.ibanHolder || fm.fullName || '').trim(),
                bank_name: String(fm.bankName || '').trim(),
                iban: String(fm.iban || '').trim(),
                trc20_address: '',
                preferred_method: 'IBAN',
              },
              two_factor: {
                enabled: false,
                secret_key: `JBSWY3DPEHPK3P${nextLineId}`,
                verified_at: null,
                backup_codes: [`NF-${nextLineId}-A1`],
              },
              is_active: fm.isAllowed !== false,
              is_locked: false,
              activity_expires_at: createFutureExpiryIso(),
              welcome_bonus_granted: false,
              welcome_bonus_credits: 0,
            };
            members.push(existing);
          } else {
            if (fm.fullName) existing.full_name = String(fm.fullName).trim();
            if (email) existing.email = email;
            if (fm.phone) existing.phone = String(fm.phone).trim();
            if (fm.city) existing.city = String(fm.city).trim();
            if (fm.countryCode) existing.country_code = String(fm.countryCode).trim().toUpperCase();
            if (fm.taxId) existing.tc_identity_no = String(fm.taxId).trim();
            if (typeof fm.hasTaxCompany === 'boolean') existing.has_tax_company = fm.hasTaxCompany;
            if (fm.referralCode) {
              existing.ref_code = String(fm.referralCode).trim().toUpperCase();
            }

            if (fm.bankName && !existing.bank_details.bank_name) existing.bank_details.bank_name = String(fm.bankName).trim();
            if (fm.iban && !existing.bank_details.iban) existing.bank_details.iban = String(fm.iban).trim();
            if (fm.ibanHolder && !existing.bank_details.iban_holder_name) {
              existing.bank_details.iban_holder_name = String(fm.ibanHolder).trim();
            }
          }
        }

        // 2. Link sponsor_id and sponsor_db_id from Frekans resellerId / referredByCode
        for (const fm of incomingMembers) {
          if (!fm || !fm.uid) continue;
          const member = members.find((m) => m.user_id === String(fm.uid).trim());
          if (!member) continue;

          const refByCode = String(fm.referredByCode || '').trim().toUpperCase();
          const resId = String(fm.resellerId || '').trim();

          let sponsor: MonolineMember | undefined;
          if (resId && resId !== member.user_id) {
            sponsor = members.find(
              (m) =>
                m.user_id === resId ||
                (m.ref_code && m.ref_code.toUpperCase() === resId.toUpperCase())
            );
          }
          if (!sponsor && refByCode && refByCode !== member.ref_code) {
            sponsor = members.find(
              (m) => m.ref_code && m.ref_code.toUpperCase() === refByCode
            );
          }
          if (!sponsor && member.sponsor_id) {
            sponsor = members.find((m) => m.user_id === member.sponsor_id);
          }
          if (!sponsor && member.global_line_id > 1 && members[0]) {
            // If member has no explicit referral code and no existing sponsor, check if root admin exists as default sponsor
            sponsor = members[0].user_id !== member.user_id ? members[0] : undefined;
          }

          if (sponsor && sponsor.user_id !== member.user_id) {
            member.sponsor_id = sponsor.user_id;
            member.sponsor_db_id = sponsor.id;
          }
        }

        for (const m of members) {
          if (!m.activity_expires_at) {
            m.activity_expires_at = createFutureExpiryIso();
          }
        }

        recalculateAllCareers('POST_COMMISSION_EVENT');

        // 3. Process all real orders from Frekans chronologically
        // IMPORTANT: Since incomingMembers already carry their live creditsBalance from Frekans,
        // replaying historical orders must NOT add session_credits on top of creditsBalance again!
        const incomingOrders = Array.isArray(frekansOrders) ? [...frekansOrders] : [];
        incomingOrders.sort(
          (a, b) =>
            new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime()
        );

        for (const ord of incomingOrders) {
          if (!ord || !ord.order_id || !ord.user_id) continue;
          if (!members.some((member) => member.user_id === String(ord.user_id).trim())) continue;
          const ordId = String(ord.order_id).trim();
          const amt = Number(ord.order_amount);
          if (isNaN(amt) || amt <= 0) continue;
          if (processedOrderIds.has(ordId)) continue;

          try {
            processOrderCommission({
              user_id: String(ord.user_id).trim(),
              order_id: ordId,
              order_amount: amt,
              package_id: String(ord.package_id || 'PKG_MINI_DENEME'),
              timestamp: ord.timestamp || new Date().toISOString(),
              reseller_name: ord.user_name,
              reseller_email: ord.user_email,
              skip_credit_addition: true,
            } as any);
          } catch {
            // skip invalid order
          }
        }

        // Prepare a reviewable invoice draft for every dealer; official issuance stays a reviewed action.
        for (const fm of incomingMembers) {
          if (!fm || fm.isDealer !== true) continue;
          const uid = String(fm.uid || '').trim();
          const member = members.find((candidate) => candidate.user_id === uid);
          if (!member) continue;

          const registrationEvent = accountingEvents.find(
            (event) => event.event_data.user_id === uid && event.event_type === 'DEALER_REGISTRATION_PURCHASE'
          );
          const packageId = normalizePackageId(fm.packageId || member.highest_package_id || 'PKG_MINI_DENEME');
          if (!packageId) continue;
          const amount = getPackageOrderAmount(uid, packageId);
          if (amount <= 0 || registrationEvent?.accounting_status === 'FRAUD_REVIEW') continue;
          if (registrationEvent?.invoice_status === 'DRAFT_PREPARED' &&
            (registrationEvent.accounting_status !== 'AWAITING_PAYMENT' || fm.isPaymentConfirmed !== true)) continue;

          upsertDealerInvoiceDraft({
            orderId: registrationEvent?.source_event_id || `ORD-KAYIT-SYNC-${uid}`,
            member,
            amount,
            packageId,
            isPaymentConfirmed:
              registrationEvent?.accounting_status === 'NEEDS_REVIEW' || fm.isPaymentConfirmed === true,
            createdAt: registrationEvent?.created_at || member.joined_at,
          });
        }


        recalculateAllCareers('POST_COMMISSION_EVENT');
      });

      res.json({
        status: 'success',
        message: `Frekans uygulaması verileri senkronize edildi (${members.length} üye/bayi, ${transactions.length} alışveriş/sipariş).`,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Frekans senkronizasyonu sırasında hata oluştu.',
        state: buildStateResponse(),
      });
    }
  });

  const handleMemberRegistration = async (req: express.Request, res: express.Response) => {
    try {
      const {
        user_id,
        full_name,
        nickname,
        email,
        phone,
        ref_code,
        city,
        country_code,
        sponsor_id,
        initial_package_id,
        manual_career_override,
        password,
        assigned_leg,
        tc_identity_no,
        has_tax_company,
        tax_id,
        tax_office,
        company_title,
        address,
      } = req.body;

      if (!full_name || String(full_name).trim().length < 2) {
        res.status(400).json({
          status: 'error',
          message: 'Bayi / Üye adı soyadı zorunludur.',
        });
        return;
      }
      const normalizedNickname = nickname === undefined ? null : normalizeNickname(nickname);
      if (nickname !== undefined && !normalizedNickname) {
        res.status(400).json({ status: 'error', code: 'INVALID_NICKNAME', message: 'Rumuz 3–24 karakter olmalı; harf/rakam ile başlamalı ve bitmeli, yalnızca alt çizgi veya tire içerebilir.' });
        return;
      }
      const normalizedPassword = typeof password === 'string' ? password : '';
      if (normalizedPassword.length < 12 || ['123456', '123456789', 'password123', 'qwerty123'].includes(normalizedPassword.toLowerCase())) {
        res.status(400).json({ status: 'error', code: 'WEAK_PASSWORD', message: 'Şifre en az 12 karakter olmalı ve kolay tahmin edilen bir parola olmamalıdır.' });
        return;
      }
      const normalizedCountryCode = String(country_code || 'TR').trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(normalizedCountryCode)) {
        res.status(400).json({
          status: 'error',
          message: 'Ülke kodu ISO 3166-1 alpha-2 biçiminde olmalıdır (örn. TR, DE).',
        });
        return;
      }

      const rawRegistrationRequestId = req.body?.request_id ?? req.body?.requestId;
      const registrationRequestId =
        typeof rawRegistrationRequestId === 'string' && rawRegistrationRequestId.trim()
          ? rawRegistrationRequestId.trim()
          : null;
      if (registrationRequestId && registrationRequestId.length > 120) {
        res.status(400).json({ status: 'error', code: 'INVALID_REQUEST_ID', message: 'request_id en fazla 120 karakter olmalıdır.' });
        return;
      }
      if (registrationRequestId) {
        const previousRegistration = await pgQuery(
          'SELECT request_id FROM idempotency_keys WHERE request_id = $1',
          [registrationRequestId]
        );
        if (previousRegistration?.rows?.length) {
          res.status(409).json({
            status: 'error',
            code: 'REQUEST_ALREADY_RECORDED',
            request_id: registrationRequestId,
            message: 'Bu kayıt isteği daha önce işlendi. Giriş yaparak hesabınızı kontrol edin.',
          });
          return;
        }
      }

      const normalizedEmail = String(email || '').trim().toLowerCase();
      const requestedUserId = String(user_id || '').trim();
      const authHdr = req.headers.authorization;
      const tok = authHdr?.startsWith('Bearer ') ? authHdr.slice('Bearer '.length).trim() : null;
      const isCallingAdmin = Boolean(tok && verifyAdminToken(tok));

      let assignedSponsorId: string | null = null;
      let assignedSponsorDbId: number | null = null;
      let nextLineId = 1;

      // =========================================================================
      // 1. ATOMİK MONOLINE SIRALAMA (FIRESTORE TRANSACTION & LINE-LOCK)
      // =========================================================================
      if (normalizedEmail && members.some((existing) => existing.email.toLowerCase() === normalizedEmail)) {
        res.status(409).json({
          status: 'error',
          code: 'DUPLICATE_EMAIL',
          message: 'Bu e-posta adresiyle kayıtlı bir bayi zaten var.',
        });
        return;
      }
      if (requestedUserId && members.some((existing) => existing.user_id === requestedUserId)) {
        res.status(409).json({
          status: 'error',
          code: 'DUPLICATE_USER_ID',
          message: 'Bu kullanıcı kimliği zaten kayıtlı.',
        });
        return;
      }
      if (normalizedNickname) {
        const duplicateNickname = await pgQuery("SELECT user_id FROM users WHERE member_data->>'nickname_key' = $1 LIMIT 1", [nicknameKey(normalizedNickname)]);
        if (duplicateNickname?.rowCount) {
          res.status(409).json({ status: 'error', code: 'DUPLICATE_NICKNAME', message: 'Bu rumuz başka bir hesapta kullanılıyor.' });
          return;
        }
      }

      const cleanSponsorInput = sponsor_id ? String(sponsor_id).trim() : '';
      const isAdminSponsor =
        cleanSponsorInput.toLowerCase() === 'admin' ||
        cleanSponsorInput === 'USR-ADMIN' ||
        cleanSponsorInput === 'ADMIN-AKN-01' ||
        cleanSponsorInput === 'AURA-BAYI-AKN01';

      if (members.length === 0) {
        assignedSponsorId = 'USR-ADMIN';
        assignedSponsorDbId = 1;
        nextLineId = 1;
      } else {
        const lastMember = members[members.length - 1];
        if (isAdminSponsor) {
          assignedSponsorId = 'USR-ADMIN';
          const foundAdmin = members.find((m) => m.user_id === 'USR-ADMIN');
          assignedSponsorDbId = foundAdmin ? foundAdmin.id : 1;
        } else if (cleanSponsorInput !== '') {
          const foundSponsor = members.find(
            (m) =>
              m.user_id === cleanSponsorInput ||
              (m.ref_code && m.ref_code.toUpperCase() === cleanSponsorInput.toUpperCase()) ||
              (m.email && m.email.toLowerCase() === cleanSponsorInput.toLowerCase())
          );
          if (foundSponsor) {
            assignedSponsorId = foundSponsor.user_id;
            assignedSponsorDbId = foundSponsor.id;
          } else {
            res.status(400).json({
              status: 'error',
              code: 'SPONSOR_NOT_FOUND',
              message: 'Belirtilen sponsor bayi bulunamadı.',
            });
            return;
          }
        } else {
          // Public monoline registration: placed under the last member in the chain
          assignedSponsorId = lastMember ? lastMember.user_id : 'USR-ADMIN';
          assignedSponsorDbId = lastMember ? lastMember.id : 1;
        }
        nextLineId = Math.max(
          members.length + 1,
          (Number(lastMember?.global_line_id) || Number(lastMember?.id) || members.length) + 1
        );
      }

      // Member ID ve Paket Hazırlığı
      const randSuffix = Math.random().toString(36).substring(2, 8).toUpperCase();
      const newUserId = requestedUserId || `USR-${randSuffix}`;
      const pkgKey = normalizePackageId(initial_package_id || 'PKG_ALTIN_PRO') || 'PKG_ALTIN_PRO';
      const nowIso = new Date().toISOString();
      const customRef = ref_code ? String(ref_code).trim().toUpperCase() : '';

      const isPendingPayment = true;
      const manualCareer =
        isCallingAdmin &&
        manual_career_override !== undefined &&
        manual_career_override !== null &&
        manual_career_override !== ''
          ? Number(manual_career_override)
          : null;

      const effectiveCredits = 0;

      let finalLeg: 'LEFT' | 'RIGHT' = 'LEFT';
      if (assigned_leg === 'LEFT' || assigned_leg === 'RIGHT') {
        finalLeg = assigned_leg;
      } else {
        const leftCount = members.filter(
          (m) => m.sponsor_id === assignedSponsorId && (m as any).assigned_leg === 'LEFT'
        ).length;
        const rightCount = members.filter(
          (m) => m.sponsor_id === assignedSponsorId && (m as any).assigned_leg === 'RIGHT'
        ).length;
        finalLeg = leftCount <= rightCount ? 'LEFT' : 'RIGHT';
      }

      const memberIban = req.body?.bank_iban ? String(req.body.bank_iban).trim() : '';
      const memberBank = req.body?.bank_name ? String(req.body.bank_name).trim() : '';

      const newMember: MonolineMember = {
        id: nextLineId,
        user_id: newUserId,
        global_line_id: nextLineId,
        ref_code: customRef || `AURA-BAYI-${Math.floor(1000 + Math.random() * 9000)}`,
        full_name: String(full_name).trim(),
        nickname: normalizedNickname || undefined,
        email:
          email && String(email).trim()
            ? String(email).trim()
            : `${String(full_name)
                .toLowerCase()
                .replace(/[^a-z0-9]/g, '.')
                .replace(/\.+/g, '.')}@akngroupwellness.com`,
        phone: phone ? String(phone).trim() : '',
        city: String(city || '').trim(),
        country_code: normalizedCountryCode,
        joined_at: nowIso,
        sponsor_id: assignedSponsorId,
        sponsor_db_id: assignedSponsorDbId,
        highest_package_id: pkgKey,
        session_credits: effectiveCredits,
        personal_volume: 0,
        group_volume: 0,
        active_direct_referrals: 0,
        career_level: 1,
        career_title: 'Emmâre',
        manual_career_override: manualCareer,
        unlocked_depth: 1,
        wallets: {
          sponsor_wallet: 0,
          monoline_wallet: 0,
          career_pool_wallet: 0,
          total_earnings: 0,
          wallet_domestic_usd: 0,
          wallet_international_usd: 0,
          system_fund_balance: 0,
          total_withdrawn: 0,
        },
        bank_details: {
          iban_holder_name: String(req.body?.holder_name || full_name).trim(),
          bank_name: memberBank,
          iban: memberIban,
          trc20_address: `T${Math.random()
            .toString(36)
            .substring(2, 15)
            .toUpperCase()}9X2K${nextLineId}`,
          preferred_method: 'IBAN',
        },
        two_factor: {
          enabled: false,
          secret_key: generateSecureTotpSecret(),
          verified_at: null,
          backup_codes: generateSecureBackupCodes(4),
        },
        is_active: !isPendingPayment,
        is_locked: isPendingPayment,
        activity_expires_at: createFutureExpiryIso(),
        welcome_bonus_granted: false,
        welcome_bonus_credits: 0,
        tc_identity_no: String(tc_identity_no || req.body?.tc_identity_no || '').trim(),
        has_tax_company: Boolean(has_tax_company ?? req.body?.has_tax_company),
        last_login_ip:
          req.body?.last_login_ip || `176.240.${Math.floor(10 + Math.random() * 200)}.${nextLineId}`,
        device_fingerprint: req.body?.device_fingerprint || `DEV-FP-${nextLineId}`,
        contract_version: undefined,
        daily_withdrawal_limit:
          DAILY_WITHDRAWAL_LIMITS_BY_CAREER[manualCareer || 1] || 5000,
  
        assigned_leg: finalLeg,
        left_leg_volume: 0,
        right_leg_volume: 0,
      };

      if (isPendingPayment) {
        newMember.is_active = false;
        newMember.is_locked = true;
        newMember.welcome_bonus_granted = false;
        newMember.welcome_bonus_credits = 0;
      }

      (newMember as any).role = 'dealer';
      (newMember as any).dealerStatus = isPendingPayment ? 'pending' : 'approved';
      (newMember as any).isDealerRequested = true;
      (newMember as any).company_name = String(company_title || '').trim();
      (newMember as any).tax_office = String(tax_office || '').trim();
      (newMember as any).address = String(address || '').trim();
      if (company_title) {
        (newMember as any).dealerDetails = { companyName: String(company_title).trim() };
      }

      const rollbackState = captureRollbackState();
      members.push(newMember);

      const orderAmt = getPackageOrderAmount(newUserId, pkgKey);
      const orderId = `ORD-KAYIT-${nextLineId}-${randomBytes(6).toString('hex').toUpperCase()}`;
      const consentToken = issueRegistrationConsentToken(newUserId, orderId);
      const commissionTx: any = null;
      const orderRecord: OrderLogRecord = {
        order_id: orderId,
        user_id: newMember.id,
        external_user_id: newMember.user_id,
        user_full_name: newMember.full_name,
        package_id: pkgKey,
        amount: orderAmt,
        status: 'PENDING',
        payment_method: 'CARD_3D',
        created_at: nowIso,
      };
      ordersLog.unshift(orderRecord);

      const memberPass = normalizedPassword;
      const hashedCreds = hashMemberPassword(memberPass);
      memberCredentials.set(newMember.user_id, hashedCreds);

      // =========================================================================
      // 3. YEREL POSTGRESQL-18 KALICI VERİ YAZIMI (Atomik Transaction ile)
      // =========================================================================
      {
        try {
          await withTransaction(async (client) => {
            await client.query('DELETE FROM deleted_user_ids WHERE user_id = $1', [newUserId]);
            await client.query(
              `INSERT INTO users (user_id, email, full_name, phone, city, referral_code, sponsor_id, monoline_position, career_level, scan_credits, is_active, is_locked, activity_expires_at, password_salt, password_hash, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
               ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name, password_salt = EXCLUDED.password_salt, password_hash = EXCLUDED.password_hash, updated_at = CURRENT_TIMESTAMP`,
              [
                newUserId,
                newMember.email,
                newMember.full_name,
                newMember.phone,
                newMember.city,
                newMember.ref_code,
                newMember.sponsor_id,
                newMember.global_line_id,
                newMember.career_level,
                0,
                newMember.is_active,
                newMember.is_locked,
                newMember.activity_expires_at,
                hashedCreds.salt,
                hashedCreds.hash,
                nowIso,
                nowIso,
              ]
            );

            if (effectiveCredits > 0) {
              const openingCredit = await applyResellerCreditAdjustment(
                client,
                newUserId,
                { delta: effectiveCredits },
                `OPENING:${newUserId}`
              );
              if (!openingCredit.success) {
                throw new Error(openingCredit.message);
              }
              creditsOwnedByServer.add(newUserId);
            }

            await client.query(
              `INSERT INTO wallets (user_id, balance, pending_balance, total_withdrawn, total_earned)
               VALUES ($1, 0, 0, 0, 0)
               ON CONFLICT (user_id) DO NOTHING`,
              [newUserId]
            );

            await client.query(
              `INSERT INTO orders_log (order_id, user_id, package_id, amount, status, payment_method, created_at)
               VALUES ($1, $2, $3, $4, 'PENDING', 'CARD_3D', $5)
               ON CONFLICT (order_id) DO NOTHING`,
              [orderId, newUserId, pkgKey, orderAmt, nowIso]
            );

            if (registrationRequestId) {
              await client.query(
                `INSERT INTO idempotency_keys (request_id, scope, user_id, response_payload)
                 VALUES ($1, 'MEMBER_REGISTRATION', $2, $3::jsonb)`,
                [registrationRequestId, newUserId, JSON.stringify({ order_id: orderId })]
              );
            }

            if (commissionTx) {
              await client.query(
                `INSERT INTO commission_logs (order_id, source_user_id, target_user_id, type, amount, status, release_at, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT DO NOTHING`,
                [
                  orderId,
                  newUserId,
                  commissionTx.beneficiary_user_id || 'USR-ADMIN',
                  'SPONSOR',
                  commissionTx.amount || 0,
                  'PENDING_14D',
                  new Date(Date.now() + 14 * 86400000).toISOString(),
                  nowIso,
                ]
              );
            }
            upsertDealerInvoiceDraft({
              orderId,
              member: newMember,
              amount: orderAmt,
              packageId: pkgKey,
              isPaymentConfirmed: false,
              createdAt: nowIso,
            });
            await persistApplicationState(client);
          });
          res.locals.applicationStatePersisted = true;
        } catch (dbErr: any) {
          applyPersistentState(rollbackState);
          if (dbErr?.code === '23505' && dbErr?.constraint === 'idx_users_nickname_key_unique') {
            const error: any = new Error('Bu rumuz başka bir hesapta kullanılıyor.');
            error.statusCode = 409;
            error.code = 'DUPLICATE_NICKNAME';
            throw error;
          }
          logDatabaseError('member-registration-write', dbErr);
          const error: any = new Error('Bayi kaydı PostgreSQL’e yazılamadı; işlem tamamlanmadı.');
          error.statusCode = 503;
          throw error;
        }
      }

      res.status(201).json({
        status: 'success',
        request_id: registrationRequestId,
        message: isPendingPayment
          ? `${newMember.full_name} için bayi hesabı ödeme bekliyor olarak oluşturuldu.`
          : commissionTx
            ? `${newMember.full_name} Global Tek Hat #${newMember.global_line_id} sırasına eklendi (Sponsor: ${newMember.sponsor_id}). Ödeme yönlendirmesi hazır.`
            : `${newMember.full_name} Global Tek Hat #${newMember.global_line_id} sırasına başarıyla eklendi ve hoşgeldin bonusu tanımlandı.`,
        member: newMember,
        order: {
          order_id: orderId,
          user_id: newUserId,
          package_id: pkgKey,
          amount: orderAmt,
          currency: 'TRY',
          payment_status: 'PENDING',
        },
        payment_url: null,
        payment_provider: process.env.PAYMENT_PROVIDER && process.env.PAYMENT_PROVIDER !== 'SANDBOX_TEST_POS' ? process.env.PAYMENT_PROVIDER : null,
        redirect_required: true,
        consent_token: consentToken,
        transaction: commissionTx,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(err?.statusCode || 400).json({
        status: 'error',
        message: err?.message || 'Üye eklenirken hata oluştu.',
      });
    }
  };

  // Endpoint eşleştirmeleri (Standart REST + Alias Rotaları)
  app.post('/api/v1/members', handleMemberRegistration);
  app.post('/api/v1/register', handleMemberRegistration);
  app.post('/api/v1/members/register', handleMemberRegistration);

  app.post('/api/v1/admin/members/:userId/grant', requireAdminJwt, async (req, res) => {
    const userId = String(req.params.userId || '').trim();
    const requestId = String(req.body?.request_id || '').trim();
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    const credits = Number(req.body?.credits);
    if (!/^[0-9a-f-]{36}$/i.test(requestId) || reason.length < 10 || !Number.isInteger(credits) || credits < 0) {
      return res.status(400).json({ status: 'error', message: 'Geçerli bir istek kimliği, en az 10 karakterlik gerekçe ve sıfır veya üzeri tam sayı kredi zorunludur.' });
    }
    const member = members.find((entry) => entry.user_id === userId);
    if (!member) return res.status(404).json({ status: 'error', message: 'Hibe tanımlanacak üye bulunamadı.' });
    const rollbackState = captureRollbackState();
    const adminUid = String(res.locals.adminUid || 'ADMIN-AKN-01');
    const nowIso = new Date().toISOString();
    try {
      const result = await withTransaction(async (client) => {
        const requestKey = `MANUAL_GRANT:${requestId}`;
        const existing = await client.query('SELECT scope, user_id, response_payload FROM idempotency_keys WHERE request_id = $1', [requestKey]);
        if (existing.rows.length) {
          if (existing.rows[0].scope !== 'MANUAL_GRANT' || existing.rows[0].user_id !== userId) {
            throw new Error('İstek kimliği başka bir yönetici hibesi için kullanılmış.');
          }
          return { ...(existing.rows[0].response_payload || {}), is_idempotent_replay: true };
        }
        if (member.is_active || !member.is_locked) throw new Error('Yönetici hibesi yalnızca bekleyen üyeye uygulanabilir.');
        const creditResult = await applyResellerCreditAdjustment(client, userId, { delta: credits }, requestKey);
        if (!creditResult.success) throw new Error(creditResult.message);
        member.session_credits = creditResult.remainingCredits;
        member.is_active = true;
        member.is_locked = false;
        (member as any).dealerStatus = 'approved';
        (member as any).manual_grant_reason = reason;
        creditsOwnedByServer.add(userId);
        const audit = {
          id: nextAdminAuditLogId++,
          action: 'MEMBER_MANUAL_GRANT' as const,
          admin_uid: adminUid,
          subject_user_id: userId,
          credits_granted: credits,
          reason,
          created_at: nowIso,
        };
        adminAuditLogs.unshift(audit);
        const payload = { status: 'success', member: sanitizeMemberForPublicState(member), audit };
        await client.query(
          'INSERT INTO idempotency_keys (request_id, scope, user_id, response_payload) VALUES ($1, $2, $3, $4::jsonb)',
          [requestKey, 'MANUAL_GRANT', userId, JSON.stringify(payload)]
        );
        await persistApplicationState(client);
        return payload;
      });
      res.locals.applicationStatePersisted = true;
      return res.json({ ...result, state: buildStateResponse() });
    } catch (error: any) {
      applyPersistentState(rollbackState);
      logDatabaseError('admin-member-manual-grant', error);
      return res.status(503).json({ status: 'error', code: 'MANUAL_GRANT_FAILED', message: error?.message || 'Yönetici hibesi kaydedilemedi.' });
    }
  });

  // Ödeme sağlayıcısı yapılandırılana kadar sahte ödeme sayfası kapalıdır.
  app.get('/api/v1/payments/checkout', (req, res) => {
    res.status(503).json({
      status: 'error',
      code: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
      message: 'Canlı ödeme sağlayıcısı henüz yapılandırılmadı. Kayıt ödeme onayı gelene kadar beklemede kalır.',
    });
    return;
    const { order_id, token, amount, currency } = req.query;
    const safeOrderId = String(order_id || 'ORD-KAYIT-001').replace(/[^a-zA-Z0-9-_]/g, '');
    const safeAmount = Number(amount) || 0;
    const safeCurrency = String(currency || 'TRY').toUpperCase();

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AKN Group · Güvenli Sanal POS Ödeme Terminali</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-950 text-slate-100 min-h-screen flex items-center justify-center p-4">
  <div class="max-w-md w-full bg-slate-900 border border-emerald-500/30 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6">
    <div class="flex items-center justify-between border-b border-slate-800 pb-4">
      <div>
        <h1 class="text-lg font-bold text-white flex items-center gap-2">
          <span class="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse"></span>
          AKN Global Group Sanal POS
        </h1>
        <p class="text-xs text-slate-400 mt-0.5">3D Secure 256-Bit SSL Korumalı Ödeme</p>
      </div>
      <span class="text-xs font-semibold px-2.5 py-1 bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded-full">
        PayTR / VPOS
      </span>
    </div>

    <div class="bg-slate-950/80 rounded-2xl p-4 border border-slate-800 space-y-2 text-sm">
      <div class="flex justify-between text-slate-400 text-xs">
        <span>Sipariş No:</span>
        <span class="font-mono text-slate-200 font-semibold">${safeOrderId}</span>
      </div>
      <div class="flex justify-between items-baseline pt-2 border-t border-slate-800/80">
        <span class="text-slate-300 font-medium">Ödenecek Tutar:</span>
        <span class="text-xl font-black text-emerald-400">${safeAmount.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ${safeCurrency}</span>
      </div>
    </div>

    <div class="space-y-3">
      <div>
        <label class="block text-xs font-semibold text-slate-300 mb-1">Kart Üzerindeki İsim</label>
        <input type="text" placeholder="Ad Soyad" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500" value="Test Bayi Kullanıcısı" />
      </div>
      <div>
        <label class="block text-xs font-semibold text-slate-300 mb-1">Kart Numarası</label>
        <input type="text" placeholder="**** **** **** ****" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500 font-mono" value="4543 4500 0000 0001" />
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-xs font-semibold text-slate-300 mb-1">Son Kullanma (AA/YY)</label>
          <input type="text" placeholder="12/28" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500 text-center font-mono" value="12/28" />
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-300 mb-1">CVV / Güvenlik Kodu</label>
          <input type="password" maxlength="4" placeholder="***" class="w-full bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-emerald-500 text-center font-mono" value="123" />
        </div>
      </div>
    </div>

    <button onclick="simulateSuccess()" class="w-full py-3.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold rounded-xl text-sm transition-all shadow-lg shadow-emerald-950/60 flex items-center justify-center gap-2 cursor-pointer">
      <svg class="w-4 h-4 text-emerald-200" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg>
      <span>3D Secure ile Güvenli Öde (${safeAmount.toLocaleString('tr-TR')} ${safeCurrency})</span>
    </button>

    <div class="text-center space-y-1 text-[11px] text-slate-500">
      <p>Ödeme işlemi banka altyapısı ve 3D Secure güvencesiyle gerçekleştirilir.</p>
      <div class="flex items-center justify-center gap-3 pt-2 text-slate-400 font-semibold text-[10px]">
        <span>VISA</span>
        <span>•</span>
        <span>MASTERCARD</span>
        <span>•</span>
        <span>TROY</span>
        <span>•</span>
        <span>256-BIT SSL</span>
      </div>
    </div>
  </div>

  <script>
    function simulateSuccess() {
      const btn = document.querySelector('button');
      btn.disabled = true;
      btn.innerHTML = '<span class="animate-spin inline-block mr-2">⚙️</span> 3D Secure Doğrulaması Tamamlanıyor...';
      setTimeout(() => {
        alert('Tebrikler! 3D Secure ödemeniz başarıyla tamamlandı. Monoline hesabınız aktive edildi.');
        window.location.href = '/?view=wellness';
      }, 1200);
    }
  </script>
</body>
</html>`);
  });

  app.post('/api/v1/members/:userId/release-pending', requireAdminOrOwnMember, async (req, res) => {
    const member = members.find((m) => m.user_id === req.params.userId);
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const result = await runInAtomicTransaction(() =>
      releasePendingCommissionsCron({ user_id: member.user_id })
    );
    if (result.releasedLogsCount === 0) {
      res.status(400).json({ status: 'error', message: '14 günlük süresi dolmuş komisyon bulunmuyor.' });
      return;
    }

    res.json({
      status: 'success',
      message: `$${result.releasedTotalAmount.toFixed(2)} vadesi dolmuş komisyon çekilebilir USD bakiyesine aktarıldı.`,
      state: buildStateResponse(),
    });
  });

  app.get('/api/v1/members/:userId/profile', requireAdminOrOwnMember, (req, res) => {
    const member = members.find((m) => m.user_id === req.params.userId);
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.json({ bank_details: member.bank_details });
  });

  app.put('/api/v1/members/:userId/profile', requireAdminOrOwnMember, async (req, res) => {
    const member = members.find((m) => m.user_id === req.params.userId);
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const {
      full_name,
      nickname,
      phone,
      city,
      iban_holder_name,
      bank_name,
      iban,
    } = req.body;

    if (full_name) {
      member.full_name = String(full_name).trim();
      member.bank_details.iban_holder_name = member.full_name;
    }
    if (nickname !== undefined) {
      const rawNickname = typeof nickname === 'string' ? nickname.trim() : '';
      const normalizedNickname = rawNickname ? normalizeNickname(rawNickname) : null;
      if (rawNickname && !normalizedNickname) {
        res.status(400).json({ status: 'error', code: 'INVALID_NICKNAME', message: 'Rumuz 3–24 karakter olmalı; harf/rakam ile başlamalı ve bitmeli, yalnızca alt çizgi veya tire içerebilir.' });
        return;
      }
      if (normalizedNickname) {
        const duplicateNickname = await pgQuery("SELECT user_id FROM users WHERE member_data->>'nickname_key' = $1 AND user_id <> $2 LIMIT 1", [nicknameKey(normalizedNickname), member.user_id]);
        if (duplicateNickname?.rowCount) {
          res.status(409).json({ status: 'error', code: 'DUPLICATE_NICKNAME', message: 'Bu rumuz başka bir hesapta kullanılıyor.' });
          return;
        }
        member.nickname = normalizedNickname;
      } else {
        delete member.nickname;
      }
    }
    if (phone) member.phone = String(phone).trim();
    if (city) member.city = String(city).trim();

    // Banka Denetimi İsim Eşleşmesi (Cross-Check): IBAN hesap sahibi her zaman bayinin kendi adı soyadı olmalıdır
    member.bank_details.iban_holder_name = member.full_name;
    if (bank_name !== undefined) member.bank_details.bank_name = String(bank_name).trim();
    if (iban !== undefined) member.bank_details.iban = String(iban).trim();
    member.bank_details.preferred_method = 'IBAN';

    res.json({
      status: 'success',
      message: `${member.full_name} profil ve resmi Banka TR IBAN bilgileri (İsim Eşleşmesi Doğrulanmış) güncellendi.`,
      bank_details: member.bank_details,
      state: buildStateResponse(),
    });
  });

  app.put('/api/v1/members/:userId/credentials', requireAdminOrOwnMember, (req, res) => {
    const member = members.find((entry) => entry.user_id === req.params.userId);
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const currentPassword = String(req.body?.current_password || '');
    const email = String(req.body?.email || '').trim().toLowerCase();
    const newPassword = String(req.body?.new_password || '');
    const credentials = memberCredentials.get(member.user_id);

    if (!credentials || !verifyMemberPassword(currentPassword, credentials.salt, credentials.hash)) {
      res.status(401).json({ status: 'error', message: 'Mevcut parola hatalı.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ status: 'error', message: 'Geçerli bir e-posta adresi girin.' });
      return;
    }
    if (newPassword && newPassword.length < 8) {
      res.status(400).json({ status: 'error', message: 'Yeni parola en az 8 karakter olmalıdır.' });
      return;
    }
    if (members.some((entry) => entry.user_id !== member.user_id && entry.email?.trim().toLowerCase() === email)) {
      res.status(409).json({ status: 'error', message: 'Bu e-posta adresi başka bir bayi tarafından kullanılıyor.' });
      return;
    }

    member.email = email;
    if (newPassword) memberCredentials.set(member.user_id, hashMemberPassword(newPassword));

    res.json({
      status: 'success',
      message: 'Giriş e-posta adresi ve parola bilgileri güncellendi.',
      email,
      state: buildStateResponse(),
    });
  });

  app.post('/api/v1/members/:userId/2fa', requireAdminOrOwnMember, (req, res) => {
    const member = members.find((m) => m.user_id === req.params.userId);
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const { enabled, verification_code } = req.body;
    if (!member.two_factor) {
      member.two_factor = {
        enabled: false,
        secret_key: generateSecureTotpSecret(),
        verified_at: null,
        backup_codes: generateSecureBackupCodes(4),
      };
    }

    if (enabled) {
      if (!verification_code) {
        res.status(400).json({
          status: 'error',
          message: '2FA etkinleştirmek için 6 haneli doğrulama kodunu giriniz (Örn: 482910).',
        });
        return;
      }
      const secret = member.two_factor.secret_key;
      const isBackup = member.two_factor.backup_codes?.includes(String(verification_code).trim());
      const isTotpValid = verifyTotpCode(secret, String(verification_code));

      if (!isTotpValid && !isBackup) {
        res.status(400).json({
          status: 'error',
          code: 'INVALID_2FA_CODE',
          message: 'Geçersiz 2FA doğrulama kodu. Lütfen Authenticator uygulamanızdaki güncel 6 haneli kodu giriniz.',
        });
        return;
      }
    }

    member.two_factor.enabled = Boolean(enabled);
    member.two_factor.verified_at = enabled ? new Date().toISOString() : null;

    res.json({
      status: 'success',
      message: member.two_factor.enabled
        ? 'İki Faktörlü Doğrulama (2FA / Google Authenticator) başarıyla etkinleştirildi.'
        : 'İki Faktörlü Doğrulama (2FA) devre dışı bırakıldı.',
      state: buildStateResponse(Boolean(res.locals.adminUid), res.locals.memberUserId),
    });
  });

  app.post('/api/v1/admin/withdrawals/bulk-approve', requireAdminJwt, (_req, res) => {
    return res.status(422).json({
      status: 'error',
      code: 'BANK_SETTLEMENT_PROOF_REQUIRED',
      message: 'Toplu çekim onayı kapalıdır; her ödeme banka ekstresindeki tutar ve işlem referansıyla eşleştirilmelidir.',
    });
  });

  app.put('/api/v1/admin/members/:userId', requireAdminJwt, async (req, res) => {
    const member = members.find((m) => m.user_id === req.params.userId);
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const {
      is_active,
      is_locked,
      manual_career_override,
      sponsor_id,
      swap_direction,
      target_line_id,
      full_name,
      nickname,
      city,
      ref_code,
      assigned_leg,
      left_leg_volume,
      right_leg_volume,
      personal_volume,
      group_volume,
    } = req.body;

    let normalizedNickname: string | undefined;
    if (nickname !== undefined) {
      const rawNickname = typeof nickname === 'string' ? nickname.trim() : '';
      const parsedNickname = rawNickname ? normalizeNickname(rawNickname) : null;
      if (rawNickname && !parsedNickname) {
        res.status(400).json({ status: 'error', code: 'INVALID_NICKNAME', message: 'Rumuz 3–24 karakter olmalı; harf/rakam ile başlamalı ve bitmeli, yalnızca alt çizgi veya tire içerebilir.' });
        return;
      }
      if (parsedNickname) {
        const duplicateNickname = await pgQuery("SELECT user_id FROM users WHERE member_data->>'nickname_key' = $1 AND user_id <> $2 LIMIT 1", [nicknameKey(parsedNickname), member.user_id]);
        if (duplicateNickname?.rowCount) {
          res.status(409).json({ status: 'error', code: 'DUPLICATE_NICKNAME', message: 'Bu rumuz başka bir hesapta kullanılıyor.' });
          return;
        }
        normalizedNickname = parsedNickname;
      }
    }

    const prevExp = member.activity_expires_at;
    if (typeof is_active === 'boolean') {
      member.is_active = is_active;
    }
    if (typeof is_active === 'boolean') {
      logActivityEvent({
        member,
        action_type: 'ADMIN_MANUAL_UPDATE',
        previous_expires_at: prevExp,
        new_expires_at: member.activity_expires_at,
        description: `Yönetici güncellemesi: is_active=${member.is_active}`,
      });
    }
    if (typeof is_locked === 'boolean') member.is_locked = is_locked;
    if (full_name && String(full_name).trim()) member.full_name = String(full_name).trim();
    if (nickname !== undefined) {
      if (normalizedNickname) member.nickname = normalizedNickname;
      else delete member.nickname;
    }
    if (city && String(city).trim()) member.city = String(city).trim();
    if (ref_code && String(ref_code).trim()) {
      member.ref_code = String(ref_code).trim().toUpperCase();
    }
    if (manual_career_override !== undefined) {
      member.manual_career_override =
        manual_career_override === null || manual_career_override === ''
          ? null
          : Number(manual_career_override);
    }
    if (req.body.career_level !== undefined && req.body.career_level !== null && req.body.career_level !== '') {
      const cLvl = Math.max(1, Math.min(7, Number(req.body.career_level) || 1));
      member.career_level = cLvl;
      member.manual_career_override = cLvl;
      const titles = ['', 'Emmâre', 'Levvâme', 'Mülhime', 'Mutmainne', 'Râziye', 'Marziyye', 'Kâmile'];
      member.career_title = titles[cLvl] || 'Emmâre';
    }
    if (sponsor_id !== undefined) {
      if (sponsor_id === '' || sponsor_id === null) {
        member.sponsor_id = null;
        member.sponsor_db_id = null;
      } else if (sponsor_id === member.user_id || Number(sponsor_id) === member.id) {
        res.status(400).json({
          status: 'error',
          message: 'Döngüsel Sponsorluk Hatası: Bir üye kendi kendisinin sponsoru olarak atanamaz.',
        });
        return;
      } else {
        const sp = members.find((m) => m.user_id === sponsor_id || m.id === Number(sponsor_id));
        if (!sp) {
          res.status(400).json({
            status: 'error',
            message: 'Seçilen yeni sponsor sistemde bulunamadı.',
          });
          return;
        }

        // Özyinelemeli (Recursive) Alt Ekip Döngü (Circular Loop) Denetimi:
        // Seçilen yeni sponsor (sp), hedef üyenin (member) alt ekibinde (downline) yer alamaz.
        let curr: MonolineMember | undefined = sp;
        const visited = new Set<string>();
        let isDescendant = false;

        while (curr && curr.sponsor_id) {
          if (curr.sponsor_id === member.user_id || curr.sponsor_db_id === member.id) {
            isDescendant = true;
            break;
          }
          if (visited.has(curr.user_id)) {
            break;
          }
          visited.add(curr.user_id);
          curr = members.find((m) => m.user_id === curr?.sponsor_id || m.id === curr?.sponsor_db_id);
        }

        if (isDescendant) {
          res.status(400).json({
            status: 'error',
            message: `Döngüsel Sponsorluk Engellendi (Circular Loop Protection): Seçilen sponsor "${sp.full_name}", bu üyenin (${member.full_name}) alt soyunda (downline) bulunmaktadır. Bir alt ekip üyesi üst hat sponsoru yapılamaz.`,
          });
          return;
        }

        member.sponsor_id = sp.user_id;
        member.sponsor_db_id = sp.id;
      }
    }


    if (assigned_leg) {
      (member as any).assigned_leg = assigned_leg;
    }
    if (left_leg_volume !== undefined) {
      (member as any).left_leg_volume = Number(left_leg_volume) || 0;
    }
    if (right_leg_volume !== undefined) {
      (member as any).right_leg_volume = Number(right_leg_volume) || 0;
    }
    if (personal_volume !== undefined) {
      member.personal_volume = Number(personal_volume) || 0;
    }
    if (group_volume !== undefined) {
      member.group_volume = Number(group_volume) || 0;
    }

    if (swap_direction === 'UP' && member.global_line_id > 1) {
      const upperMember = members.find((m) => m.global_line_id === member.global_line_id - 1);
      if (upperMember) {
        const tmp = member.global_line_id;
        member.global_line_id = upperMember.global_line_id;
        upperMember.global_line_id = tmp;
      }
    } else if (swap_direction === 'DOWN' && member.global_line_id < members.length) {
      const lowerMember = members.find((m) => m.global_line_id === member.global_line_id + 1);
      if (lowerMember) {
        const tmp = member.global_line_id;
        member.global_line_id = lowerMember.global_line_id;
        lowerMember.global_line_id = tmp;
      }
    } else if (
      typeof target_line_id === 'number' &&
      target_line_id >= 1 &&
      target_line_id <= members.length &&
      target_line_id !== member.global_line_id
    ) {
      const ordered = [...members].sort((a, b) => a.global_line_id - b.global_line_id);
      const fromIdx = ordered.findIndex((m) => m.user_id === member.user_id);
      if (fromIdx !== -1) {
        const [moved] = ordered.splice(fromIdx, 1);
        ordered.splice(target_line_id - 1, 0, moved);
        ordered.forEach((m, idx) => {
          m.global_line_id = idx + 1;
        });
      }
    }

    recalculateAllCareers('MANUAL_ADMIN');

    syncMemberCareerToPostgres(member);
    if (getIsPostgresAvailable()) {
      pgQuery(
        'UPDATE users SET is_active = $1, sponsor_id = $2, monoline_position = $3 WHERE user_id = $4',
        [member.is_active, member.sponsor_id, member.global_line_id, member.user_id]
      ).catch((err: any) => console.warn('[Postgres users sync notice]:', err.message));
    }

    res.json({
      status: 'success',
      message: `${member.full_name} bayi yetki, sponsor ve Monoline sıra (#${member.global_line_id}) ayarları güncellendi.`,
      state: buildStateResponse(),
    });
  });

  app.delete('/api/v1/admin/members/:userId', requireAdminJwt, async (req, res) => {
    const idx = members.findIndex((m) => m.user_id === req.params.userId);
    if (idx === -1) {
      res.status(404).json({ status: 'error', message: 'Silinecek bayi/üye bulunamadı.' });
      return;
    }
    const selectedMember = members[idx];
    if (selectedMember.user_id === 'USR-ADMIN' || ['admin', 'accounting'].includes(String((selectedMember as any).role || '').toLowerCase())) {
      res.status(403).json({ status: 'error', message: 'Yönetici ve muhasebe hesapları silinemez.' });
      return;
    }

    const rollbackState = captureRollbackState();
    const removed = members[idx];
    const fallbackSponsor = removed.sponsor_id
      ? members.find((m) => m.user_id === removed.sponsor_id && m.user_id !== removed.user_id)
      : members.find((m) => m.user_id !== removed.user_id);
    const targetUplineId = fallbackSponsor && fallbackSponsor.user_id !== removed.user_id ? fallbackSponsor.user_id : null;

    try {
      await runInAtomicTransaction(async () => {
        await withTransaction(async (client) => {
          await client.query(
            'INSERT INTO deleted_user_ids (user_id) VALUES ($1) ON CONFLICT (user_id) DO UPDATE SET deleted_at = CURRENT_TIMESTAMP',
            [removed.user_id]
          );
          await client.query('DELETE FROM commission_logs WHERE target_user_id = $1', [removed.user_id]);
          await client.query('DELETE FROM notification_outbox WHERE user_id = $1', [removed.user_id]);
          await client.query('DELETE FROM user_contract_approvals WHERE user_id = $1', [removed.user_id]);
          await client.query('DELETE FROM idempotency_keys WHERE user_id = $1', [removed.user_id]);
          commissionLogs = commissionLogs.filter((log) => log.target_external_id !== removed.user_id);
          await client.query('UPDATE users SET sponsor_id = $1 WHERE sponsor_id = $2', [targetUplineId, removed.user_id]);
          const deletedUser = await client.query('DELETE FROM users WHERE user_id = $1 RETURNING user_id', [removed.user_id]);
          if (deletedUser.rowCount !== 1) throw new Error('Üye Supabase veritabanında bulunamadı; silme işlemi geri alındı.');

          members.splice(idx, 1);
          for (const member of members) {
            if (member.sponsor_id === removed.user_id) {
              member.sponsor_id = targetUplineId;
              member.sponsor_db_id = fallbackSponsor?.id ?? null;
            }
          }

          const ordered = [...members].sort((a, b) => a.global_line_id - b.global_line_id);
          ordered.forEach((member, index) => {
            member.global_line_id = index + 1;
          });
          recalculateAllCareers('MANUAL_ADMIN');
          await persistApplicationState(client);
        });
      });

      userContractApprovals.splice(0, userContractApprovals.length, ...userContractApprovals.filter((approval) => approval.user_id !== removed.user_id));
      res.locals.applicationStatePersisted = true;
      res.json({
        status: 'success',
        message: `${removed.full_name} (${removed.user_id}) sistemden kalıcı olarak çıkarıldı, alt ekibi üst sponsora (${fallbackSponsor?.full_name || 'Kök'}) bağlandı ve Monoline tek hat sıralaması yeniden düzenlendi.`,
        state: buildStateResponse(),
      });
    } catch (error: any) {
      applyPersistentState(rollbackState);
      persistenceFailure = error?.message || 'PostgreSQL member deletion failed';
      logDatabaseError('admin-member-delete', error);
      res.status(503).json({
        status: 'error',
        code: 'DATABASE_PERSISTENCE_FAILED',
        message: 'Üye silme işleminin veritabanına kaydı doğrulanamadı. Tekrar denemeden önce üye listesini yenileyin.',
      });
    }
  });

  // Instant Admin Career Bonus & Custom Wallet Bonus Payout Endpoint
  app.post('/api/v1/admin/bonuses/career-payout', requireAdminJwt, async (req, res) => {
    try {
      const {
        career_level,
        bonus_amount,
        tier_bonuses,
        match_mode = 'EXACT_LEVEL',
        target_user_id,
        note,
      } = req.body || {};

      const nowIso = new Date().toISOString();
      const distId = `BONUS-${Date.now().toString().slice(-6)}`;

      const result = await runInAtomicTransaction(() => {
        // Update stored fixedCareerBonusAmount if tier_bonuses map is provided
        if (tier_bonuses && typeof tier_bonuses === 'object') {
          for (const tier of careerTiers) {
            if (tier_bonuses[tier.level] !== undefined) {
              tier.fixedCareerBonusAmount = Math.max(0, Number(tier_bonuses[tier.level]) || 0);
            }
          }
        }

        // Case 1: Individual dealer bonus transfer
        if (target_user_id && target_user_id !== 'ALL') {
          const targetMember = members.find((m) => m.user_id === target_user_id);
          if (!targetMember) {
            throw new Error('Bonus aktarılacak bayi bulunamadı.');
          }
          const amt = roundCurrency(Number(bonus_amount) || 0);
          if (amt <= 0) {
            throw new Error('Geçerli bir bonus tutarı (> 0 $) giriniz.');
          }

          creditMemberWallet(targetMember, 'CAREER_POOL', amt);

          commissionLogs.unshift({
            id: nextCommissionLogId++,
            order_id: distId,
            source_user_id: 1,
            source_external_id: 'ADMIN_BONUS',
            source_user_name: note ? `Yönetici Bonusu (${note})` : 'Yönetici Kariyer Bonusu',
            target_user_id: targetMember.id,
            target_external_id: targetMember.user_id,
            target_user_name: targetMember.full_name,
            type: 'SYSTEM_POOL',
            commission_type: 'CAREER_POOL',
            depth_level: targetMember.career_level,
            amount: amt,
            created_at: nowIso,
          });

          const poolBefore = systemCareerFundBalance;
          systemCareerFundBalance = Math.max(0, roundCurrency(systemCareerFundBalance - amt));
          if (members[0]) {
            members[0].wallets.system_fund_balance = systemCareerFundBalance;
          }

          const record: PoolDistributionRecord = {
            distribution_id: distId,
            timestamp: nowIso,
            pool_balance_before: poolBefore,
            total_distributed: amt,
            pool_balance_after: systemCareerFundBalance,
            tier_Allocations: [
              {
                career_level: targetMember.career_level,
                career_title: `${targetMember.career_title} (${note || 'Özel Yönetici Bonusu'})`,
                bonus_rate_percent: 100,
                tier_pool_amount: amt,
                qualified_member_count: 1,
                amount_per_member: amt,
                recipients: [
                  {
                    user_id: targetMember.user_id,
                    full_name: targetMember.full_name,
                    amount: amt,
                  },
                ],
              },
            ],
          };
          poolDistributions.unshift(record);

          return {
            message: `${targetMember.full_name} (${targetMember.career_level}. Kariyer ${
              targetMember.career_title
            }) cüzdan hesabına ${amt.toLocaleString('tr-TR', {
              minimumFractionDigits: 2,
            })} $ bonus anında aktarıldı! Yeni Çekilebilir Bakiye: $${getMemberRegionalUsdBalance(targetMember).toFixed(2)}`,
            totalDistributed: amt,
            recipientsCount: 1,
            record,
          };
        }

        // Case 2: Career Tier (1..7) or ALL Career Tiers instant bonus transfer
        const tiersToProcess =
          career_level === 'ALL'
            ? careerTiers
            : careerTiers.filter((t) => t.level === Number(career_level));

        if (tiersToProcess.length === 0) {
          throw new Error('Geçerli bir kariyer mertebesi (1..7 veya ALL) seçiniz.');
        }

        let totalDistributed = 0;
        let totalRecipientsCount = 0;
        const poolBefore = systemCareerFundBalance;

        const tierAllocations = tiersToProcess.map((tier) => {
          const perMemberBonus =
            career_level !== 'ALL' && bonus_amount !== undefined && Number(bonus_amount) > 0
              ? roundCurrency(Number(bonus_amount))
              : roundCurrency(Number(tier.fixedCareerBonusAmount || 1000));

          // Save the updated admin-configured bonus amount on the tier
          tier.fixedCareerBonusAmount = perMemberBonus;

          const qualified = members.filter((m) => {
            if (!m.is_active || m.is_locked) return false;
            return match_mode === 'MIN_LEVEL'
              ? m.career_level >= tier.level
              : m.career_level === tier.level;
          });

          const recipients: Array<{ user_id: string; full_name: string; amount: number }> = [];
          let tierTotalPaid = 0;

          for (const m of qualified) {
            creditMemberWallet(m, 'CAREER_POOL', perMemberBonus);
            tierTotalPaid = roundCurrency(tierTotalPaid + perMemberBonus);
            totalDistributed = roundCurrency(totalDistributed + perMemberBonus);
            totalRecipientsCount++;

            recipients.push({
              user_id: m.user_id,
              full_name: m.full_name,
              amount: perMemberBonus,
            });

            commissionLogs.unshift({
              id: nextCommissionLogId++,
              order_id: distId,
              source_user_id: 1,
              source_external_id: 'CAREER_BONUS',
              source_user_name: `${tier.level}. Kariyer (${tier.title}) Yönetici Bonusu`,
              target_user_id: m.id,
              target_external_id: m.user_id,
              target_user_name: m.full_name,
              type: 'SYSTEM_POOL',
              commission_type: 'CAREER_POOL',
              depth_level: tier.level,
              amount: perMemberBonus,
              created_at: nowIso,
            });
          }

          return {
            career_level: tier.level,
            career_title: tier.title,
            bonus_rate_percent: Math.round(tier.poolBonusRate * 100),
            tier_pool_amount: tierTotalPaid,
            qualified_member_count: qualified.length,
            amount_per_member: perMemberBonus,
            recipients,
          };
        });

        if (totalRecipientsCount === 0) {
          throw new Error(
            'Seçilen kariyer mertebesinde aktif ve kilitsiz bayi bulunamadı. Lütfen önce bu mertebeye bayi atayın veya "En Az Bu Mertebe ve Üzeri" seçeneğini kullanın.'
          );
        }

        systemCareerFundBalance = Math.max(0, roundCurrency(poolBefore - totalDistributed));
        if (members[0]) {
          members[0].wallets.system_fund_balance = systemCareerFundBalance;
        }

        const record: PoolDistributionRecord = {
          distribution_id: distId,
          timestamp: nowIso,
          pool_balance_before: poolBefore,
          total_distributed: totalDistributed,
          pool_balance_after: systemCareerFundBalance,
          tier_Allocations: tierAllocations,
        };

        poolDistributions.unshift(record);

        return {
          message:
            career_level === 'ALL'
              ? `Tüm 7 Nefis Kariyer Bonusları dağıtıldı! Toplam ${totalRecipientsCount} bayinin cüzdan hesabına ${totalDistributed.toLocaleString(
                  'tr-TR',
                  { minimumFractionDigits: 2 }
                )} $ anında aktarıldı.`
              : `${tiersToProcess[0].level}. Kariyer (${
                  tiersToProcess[0].title
                }) bonusu olarak ${totalRecipientsCount} bayinin cüzdan hesabına kişi başı ${tierAllocations[0].amount_per_member.toLocaleString(
                  'tr-TR',
                  { minimumFractionDigits: 2 }
                )} $ (Toplam: ${totalDistributed.toLocaleString('tr-TR', {
                  minimumFractionDigits: 2,
                })} $) anında aktarıldı!`,
          totalDistributed,
          recipientsCount: totalRecipientsCount,
          record,
        };
      });

      res.json({
        status: 'success',
        message: result.message,
        distribution: result.record,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Kariyer bonusu aktarılırken hata oluştu.',
        state: buildStateResponse(),
      });
    }
  });

  // ============================================================================
  // SECTION 4B: 🎁 YÖNETİCİ BONUS KREDİ YÜKLEME (SEÇİLİ BAYİYE ÖZEL SEANS KREDİSİ)
  // ============================================================================
  app.post('/api/v1/admin/bonuses/credit-grant', requireAdminJwt, async (req, res) => {
    let rollbackState: Record<string, any> | null = null;
    try {
      const { target_user_id, credit_amount, note, request_id, start_date, end_date } = req.body || {};
      const credits = Number(credit_amount);
      const requestId = String(request_id || '').trim();
      const isBulk = Boolean(start_date || end_date);
      const safeNote = String(note || 'Yönetici Kariyer Bonusu').trim().slice(0, 300);

      if (!Number.isSafeInteger(credits) || credits <= 0 || credits > 2147483647) {
        return res.status(400).json({ status: 'error', message: 'Pozitif tam sayı bonus kredi miktarı girin.' });
      }
      if (!/^[A-Za-z0-9._:-]{8,36}$/.test(requestId)) {
        return res.status(400).json({ status: 'error', message: 'Geçerli ve tekil işlem kimliği zorunludur.' });
      }

      let targetMember: MonolineMember | undefined;
      let startAt: Date | undefined;
      let endAt: Date | undefined;
      if (isBulk) {
        const validDate = (value: unknown): value is string => {
          if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
          const parsed = new Date(`${value}T00:00:00.000Z`);
          return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
        };
        if (!validDate(start_date) || !validDate(end_date) || start_date > end_date) {
          return res.status(400).json({ status: 'error', message: 'Geçerli bir başlangıç ve bitiş tarihi seçin.' });
        }
        startAt = new Date(`${start_date}T00:00:00.000Z`);
        endAt = new Date(new Date(`${end_date}T00:00:00.000Z`).getTime() + 86400000);
      } else {
        const targetId = String(target_user_id || '').trim();
        if (!targetId) {
          return res.status(400).json({ status: 'error', message: 'Lütfen bonus kredi yüklenecek bayiyi seçin.' });
        }
        targetMember = members.find((member) => member.user_id === targetId || String(member.id) === targetId);
        if (!targetMember) {
          return res.status(404).json({ status: 'error', message: 'Belirtilen bayi sistemde bulunamadı.' });
        }
      }

      const outcome = await runInAtomicTransaction(async () => {
        rollbackState = captureRollbackState();
        try {
          return await withTransaction(async (client) => {
            const batchKey = `ADMIN_BONUS:${requestId}`;
            const claimed = await client.query(
              `INSERT INTO idempotency_keys (request_id, scope, response_payload)
               VALUES ($1, 'ADMIN_BONUS_CREDIT_GRANT', $2::jsonb)
               ON CONFLICT (request_id) DO NOTHING
               RETURNING request_id`,
              [batchKey, JSON.stringify({ target_user_id: targetMember?.user_id || null, start_date: start_date || null, end_date: end_date || null, credits })]
            );
            if (!claimed.rows.length) {
              const previous = await client.query(
                'SELECT scope, response_payload FROM idempotency_keys WHERE request_id = $1',
                [batchKey]
              );
              if (previous.rows[0]?.scope !== 'ADMIN_BONUS_CREDIT_GRANT') {
                const error: any = new Error('İşlem kimliği başka bir işlemde kullanılmış.');
                error.statusCode = 409;
                throw error;
              }
              return { ...(previous.rows[0].response_payload || {}), is_idempotent_replay: true };
            }

            let recipients: MonolineMember[];
            if (isBulk) {
              const selected = await client.query(
                `SELECT user_id FROM users
                 WHERE user_id <> 'USR-ADMIN'
                   AND created_at >= $1 AND created_at < $2
                 ORDER BY user_id FOR UPDATE`,
                [startAt, endAt]
              );
              const membersById = new Map(members.map((member) => [member.user_id, member]));
              recipients = selected.rows.map((row) => membersById.get(row.user_id)).filter(Boolean) as MonolineMember[];
              if (recipients.length !== selected.rows.length) {
                throw new Error('Tarih aralığındaki bayiler sunucu durumuyla eşleşmiyor; işlem iptal edildi.');
              }
              if (!recipients.length) {
                const error: any = new Error('Seçilen tarih aralığında bayi bulunamadı.');
                error.statusCode = 404;
                throw error;
              }
            } else {
              const locked = await client.query('SELECT user_id FROM users WHERE user_id = $1 FOR UPDATE', [targetMember!.user_id]);
              if (!locked.rows.length) {
                const error: any = new Error('Bayi kredi hesabı bulunamadı.');
                error.statusCode = 404;
                throw error;
              }
              recipients = [targetMember!];
            }

            const currentBalances = await client.query(
              'SELECT user_id, scan_credits FROM users WHERE user_id = ANY($1::text[])',
              [recipients.map((member) => member.user_id)]
            );
            if (currentBalances.rows.some((row) => Number(row.scan_credits) + credits > 2147483647)) {
              const error: any = new Error('Yüklenecek kredi, bayi hesabının PostgreSQL kredi sınırını aşar.');
              error.statusCode = 422;
              throw error;
            }

            const nowIso = new Date().toISOString();
            const results: Array<{ member: MonolineMember; previousBalance: number; remainingCredits: number }> = [];
            for (const member of recipients) {
              const credit = await applyResellerCreditAdjustment(
                client,
                member.user_id,
                { delta: credits },
                `ADMIN_BONUS:${requestId}:${member.user_id}`
              );
              if (!credit.success) throw new Error(credit.message);
              member.session_credits = credit.remainingCredits;
              creditsOwnedByServer.add(member.user_id);
              activityLogs.unshift({
                id: nextActivityLogId++,
                user_id: member.id,
                external_user_id: member.user_id,
                user_full_name: member.full_name,
                action_type: 'ADMIN_MANUAL_UPDATE',
                description: `Yönetici bonusu: +${credits.toLocaleString('tr-TR')} seans kredisi (${credit.previousBalance} → ${credit.remainingCredits}). Açıklama: ${safeNote}`,
                previous_expires_at: member.activity_expires_at || null,
                new_expires_at: member.activity_expires_at || null,
                is_active_after: member.is_active,
                created_at: nowIso,
              });
              notificationOutbox.unshift({
                id: nextNotificationId++,
                user_id: member.id,
                external_user_id: member.user_id,
                user_full_name: member.full_name,
                channel: 'IN_APP',
                title: 'Bonus seans kredisi yüklendi',
                message: `Yönetici tarafından hesabınıza +${credits.toLocaleString('tr-TR')} seans kredisi aktarıldı. Yeni bakiyeniz: ${credit.remainingCredits}. ${safeNote}`,
                status: 'SENT',
                created_at: nowIso,
              });
              results.push({ member, previousBalance: credit.previousBalance, remainingCredits: credit.remainingCredits });
            }

            const addedCredits = credits * recipients.length;
            const message = isBulk
              ? `${recipients.length} bayiye kişi başı +${credits.toLocaleString('tr-TR')}, toplam ${addedCredits.toLocaleString('tr-TR')} bonus kredi yüklendi.`
              : `${recipients[0].full_name} paneline +${credits.toLocaleString('tr-TR')} bonus seans kredisi yüklendi. Güncel bakiye: ${results[0].remainingCredits}.`;
            const responsePayload = {
              message,
              mode: isBulk ? 'DATE_RANGE' : 'INDIVIDUAL',
              recipient_count: recipients.length,
              added_credits: addedCredits,
              credits_per_member: credits,
              recipient_user_ids: recipients.map((member) => member.user_id),
            };
            await client.query(
              'UPDATE idempotency_keys SET response_payload = $1::jsonb WHERE request_id = $2',
              [JSON.stringify(responsePayload), batchKey]
            );
            await persistApplicationState(client);
            return { ...responsePayload, target_member: isBulk ? undefined : recipients[0], state: buildStateResponse() };
          });
        } catch (error) {
          if (rollbackState) applyPersistentState(rollbackState);
          throw error;
        }
      });

      return res.json({ status: 'success', ...outcome });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        status: 'error',
        message: err?.message || 'Bonus kredi yükleme işlemi sırasında hata oluştu.',
      });
    }
  });

  // ============================================================================
  // SECTION 4C: 💬 BAYİ ŞİKAYETLER & ÖNERİLER (FEEDBACK & TICKETING SYSTEM)
  // ============================================================================

  // 1. GET /api/v1/feedback-tickets
  app.get('/api/v1/feedback-tickets', (req, res) => {
    const { user_id } = req.query;
    let list = feedbackTickets;
    if (user_id && typeof user_id === 'string' && user_id !== 'ALL') {
      list = feedbackTickets.filter((t) => t.user_id === user_id);
    }
    res.json({
      status: 'success',
      data: list,
      total: list.length,
      pending: list.filter((t) => t.status === 'PENDING').length,
    });
  });

  // 2. POST /api/v1/feedback-tickets (Bayi şikayet veya öneri gönderir)
  app.post('/api/v1/feedback-tickets', (req, res) => {
    try {
      const { user_id, type = 'SUGGESTION', subject, message, priority = 'NORMAL', category = 'OTHER' } = req.body || {};

      if (!subject || !message) {
        res.status(400).json({
          status: 'error',
          message: 'Lütfen konu başlığı ve mesaj metnini eksiksiz doldurun.',
        });
        return;
      }

      const member = members.find((m) => m.user_id === user_id || String(m.id) === user_id);
      const ticketId = `TKT-2026-${nextTicketNumber++}`;
      const nowIso = new Date().toISOString();

      const newTicket: DealerFeedbackTicket = {
        id: ticketId,
        user_id: user_id || 'GUEST',
        member_name: member ? member.full_name : (req.body.member_name || 'Bayi Temsilcisi'),
        member_email: member?.email || req.body.member_email || '',
        member_phone: member?.phone || req.body.member_phone || '',
        member_ref_code: member?.ref_code || '',
        member_career_level: member?.career_level || 1,
        member_career_title: `Kariyer Seviyesi ${member?.career_level || 1}`,
        type: type === 'COMPLAINT' ? 'COMPLAINT' : type === 'REQUEST' ? 'REQUEST' : type === 'INQUIRY' ? 'INQUIRY' : 'SUGGESTION',
        subject: String(subject).trim(),
        message: String(message).trim(),
        priority: priority === 'URGENT' ? 'URGENT' : priority === 'HIGH' ? 'HIGH' : priority === 'LOW' ? 'LOW' : 'NORMAL',
        category: String(category).trim(),
        status: 'PENDING',
        created_at: nowIso,
        updated_at: nowIso,
      };

      feedbackTickets.unshift(newTicket);

      // Notify outbox for admin
      notificationOutbox.unshift({
        id: nextNotificationId++,
        user_id: 1,
        external_user_id: 'ADMIN',
        user_full_name: newTicket.member_name,
        channel: 'IN_APP',
        title: `📩 Yeni Bayi Bildirimi: ${newTicket.type === 'COMPLAINT' ? 'Şikayet' : 'Öneri'} (#${newTicket.id})`,
        message: `${newTicket.member_name} (Kariyer Seviyesi ${newTicket.member_career_level}) tarafından yeni bir bildirim iletildi: "${newTicket.subject}"`,
        status: 'SENT',
        created_at: nowIso,
      });

      res.status(201).json({
        status: 'success',
        message: 'Bildiriminiz başarıyla sistem yöneticisine iletildi. En kısa sürede incelenerek geri bildirim sağlanacaktır.',
        ticket: newTicket,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(500).json({
        status: 'error',
        message: err?.message || 'Bildirim iletilirken sunucu hatası oluştu.',
      });
    }
  });

  // 3. PUT /api/v1/admin/feedback-tickets/:id (Yönetici durum günceller ve geri bildirim gönderir)
  app.put('/api/v1/admin/feedback-tickets/:id', requireAdminJwt, (req, res) => {
    try {
      const ticketId = req.params.id;
      const { status, admin_reply, admin_replied_by } = req.body || {};

      const ticket = feedbackTickets.find((t) => t.id === ticketId);
      if (!ticket) {
        res.status(404).json({
          status: 'error',
          message: 'Bildirim kaydı bulunamadı.',
        });
        return;
      }

      const nowIso = new Date().toISOString();

      if (status) {
        ticket.status = status;
      }
      if (admin_reply !== undefined) {
        ticket.admin_reply = admin_reply;
        ticket.admin_replied_at = nowIso;
        ticket.admin_replied_by = admin_replied_by || 'Abdulkadir kan (Yönetim Kurulu Başkanı)';
      }
      ticket.updated_at = nowIso;

      // Notify target dealer
      const targetMember = members.find((m) => m.user_id === ticket.user_id);
      if (targetMember && admin_reply) {
        notificationOutbox.unshift({
          id: nextNotificationId++,
          user_id: targetMember.id,
          external_user_id: targetMember.user_id,
          user_full_name: targetMember.full_name,
          channel: 'IN_APP',
          title: `🛡️ Yönetici Geri Bildirimi: #${ticket.id}`,
          message: `"${ticket.subject}" konulu başvurunuz yönetici tarafından yanıtlandı: "${admin_reply.slice(0, 120)}..."`,
          status: 'SENT',
          created_at: nowIso,
        });
      }

      res.json({
        status: 'success',
        message: `Bildirim (#${ticket.id}) başarıyla güncellendi ve bayiye geri bildirim iletildi.`,
        ticket,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(500).json({
        status: 'error',
        message: err?.message || 'Bildirim güncellenirken hata oluştu.',
      });
    }
  });

  // 4. DELETE /api/v1/admin/feedback-tickets/:id (Yönetici bildirimi siler)
  app.delete('/api/v1/admin/feedback-tickets/:id', requireAdminJwt, (req, res) => {
    try {
      const ticketId = req.params.id;
      const index = feedbackTickets.findIndex((t) => t.id === ticketId);

      if (index === -1) {
        res.status(404).json({
          status: 'error',
          message: 'Silinmek istenen bildirim bulunamadı.',
        });
        return;
      }

      const removed = feedbackTickets.splice(index, 1)[0];

      res.json({
        status: 'success',
        message: `"${removed.subject}" (#${removed.id}) konulu bildirim kalıcı olarak silindi.`,
        deleted_id: ticketId,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(500).json({
        status: 'error',
        message: err?.message || 'Bildirim silinirken hata oluştu.',
      });
    }
  });

  // V2.0 Dynamic Pool Split Engine (Puan Bazlı Dinamik Sistem Fonu Havuz Dağıtımı)
  app.post('/api/v1/career-pool/distribute', requireAdminJwt, (_req, res) => {
    if (systemCareerFundBalance <= 0) {
      res.status(400).json({
        status: 'error',
        message: 'Sistem / Kariyer Fonunda dağıtılacak bakiye bulunmamaktadır.',
      });
      return;
    }

    recalculateAllCareers('MANUAL_ADMIN');

    const poolBefore = systemCareerFundBalance;
    let totalDistributed = 0;
    const nowIso = new Date().toISOString();
    const distId = `POOL-${Date.now().toString().slice(-6)}`;

    const allActiveMembers = members.filter((m) => m.is_active && !m.is_locked);
    const totalSystemLeadershipPoints = allActiveMembers.reduce(
      (sum, m) => sum + (m.pool_leadership_points || 10),
      0
    );

    const tierAllocations = careerTiers.map((tier) => {
      const tierPoolAmount = roundCurrency(poolBefore * tier.poolBonusRate);
      const qualified = members.filter((m) => {
        const effCareer = v2ArchitectureConfig.use_dynamic_active_career
          ? m.active_career_level ?? m.career_level
          : m.career_level;
        return effCareer >= tier.level && m.is_active && !m.is_locked;
      });
      const count = qualified.length;
      const tierTotalPoints = qualified.reduce(
        (sum, m) => sum + (m.pool_leadership_points || 10),
        0
      );

      const recipients: Array<{
        user_id: string;
        full_name: string;
        amount: number;
        leadership_points?: number;
        point_share_percent?: number;
      }> = [];
      let avgPerMember = 0;

      if (count > 0 && tierPoolAmount > 0 && tierTotalPoints > 0) {
        let tierPaid = 0;
        for (const m of qualified) {
          const pts = m.pool_leadership_points || 10;
          const shareRatio = pts / tierTotalPoints;
          const memberDynamicShare = roundCurrency(tierPoolAmount * shareRatio);
          if (memberDynamicShare <= 0) continue;

          creditMemberWallet(m, 'CAREER_POOL', memberDynamicShare, false);
          tierPaid = roundCurrency(tierPaid + memberDynamicShare);
          totalDistributed = roundCurrency(totalDistributed + memberDynamicShare);

          recipients.push({
            user_id: m.user_id,
            full_name: m.full_name,
            amount: memberDynamicShare,
            leadership_points: pts,
            point_share_percent: Math.round(shareRatio * 1000) / 10,
          });

          commissionLogs.unshift({
            id: nextCommissionLogId++,
            order_id: distId,
            source_user_id: 1,
            source_external_id: 'SYSTEM_POOL',
            source_user_name: `Dinamik Havuz Dağıtımı (${pts} Puan · %${
              Math.round(shareRatio * 1000) / 10
            } Pay)`,
            target_user_id: m.id,
            target_external_id: m.user_id,
            target_user_name: m.full_name,
            type: 'SYSTEM_POOL',
            commission_type: 'CAREER_POOL',
            depth_level: tier.level,
            amount: memberDynamicShare,
            clawback_status: 'RELEASED_TO_BALANCE',
            released_at: nowIso,
            transfer_reason_code: 'PAID',
            created_at: nowIso,
          });
        }
        avgPerMember = roundCurrency(tierPaid / count);
      }

      return {
        career_level: tier.level,
        career_title: tier.title,
        bonus_rate_percent: Math.round(tier.poolBonusRate * 100),
        tier_pool_amount: tierPoolAmount,
        qualified_member_count: count,
        amount_per_member: avgPerMember,
        recipients,
      };
    });

    systemCareerFundBalance = Math.max(0, roundCurrency(poolBefore - totalDistributed));
    if (members[0]) {
      members[0].wallets.system_fund_balance = systemCareerFundBalance;
    }

    const record: PoolDistributionRecord = {
      distribution_id: distId,
      timestamp: nowIso,
      pool_balance_before: poolBefore,
      total_distributed: totalDistributed,
      pool_balance_after: systemCareerFundBalance,
      distribution_mode: 'DYNAMIC_POINTS_SPLIT',
      total_leadership_points: totalSystemLeadershipPoints,
      tier_Allocations: tierAllocations,
    };

    poolDistributions.unshift(record);

    res.json({
      status: 'success',
      message: `Dinamik Havuz Dağıtımı (Dynamic Pool Split Engine) tamamlandı: Toplam ${totalSystemLeadershipPoints} liderlik puanı üzerinden ${totalDistributed.toLocaleString(
        'tr-TR'
      )} $ hak kazanan liderlere puanları oranında dağıtıldı.`,
      distribution: record,
      state: buildStateResponse(),
    });
  });

  // ============================================================================
  // SECTION 4: POST /api/v1/admin/career/calculate-active
  // %50 Kol Denge Kuralı & Kariyer Terfi Engine (calculateActiveCareer) Canlı Test Endpoint'i
  // ============================================================================
  app.post('/api/v1/admin/career/calculate-active', requireAdminJwt, (req, res) => {
    try {
      const { user_id } = req.body || {};
      const upgrades = recalculateAllCareers('MANUAL_ADMIN');
      const targetMember =
        members.find((m) => m.user_id === user_id || String(m.id) === String(user_id)) ||
        members[0];

      const detail = targetMember ? calculateSingleUserActiveCareer(targetMember.id) : null;

      res.json({
        status: 'success',
        endpoint: 'POST /api/v1/admin/career/calculate-active',
        message: detail
          ? `calculateActiveCareer(${detail.db_id}) tamamlandı: ${detail.full_name} → totalGV: ${detail.totalGV.toLocaleString(
              'tr-TR'
            )} $ | maxCapPerLeg (%50): ${detail.maxCapPerLeg.toLocaleString(
              'tr-TR'
            )} $ | adjustedGV: ${detail.adjustedGV.toLocaleString('tr-TR')} $ | Aktif Kariyer: ${
              detail.active_career_level
            }. ${detail.active_career_title} (Max Unvan: ${detail.max_career_level}. ${
              detail.max_career_title
            })`
          : 'Tüm üyeler için %50 Kol Denge Kuralı & Kariyer Terfi Engine çalıştırıldı.',
        calculation_detail: detail,
        upgrades,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Kariyer hesaplama motoru çalıştırılırken hata oluştu.',
      });
    }
  });

  // ============================================================================
  // SECTION 5A: 14 GÜNLÜK CAYMA SÜRESİ DOLAN BAKİYELERİ SERBEST BIRAKMA (CRON JOB)
  // releasePendingCommissionsCron / releaseMaturedCommissions
  // SELECT * FROM commission_logs WHERE status = 'PENDING_14D' AND release_at <= CURRENT_TIMESTAMP FOR UPDATE
  // UPDATE wallets SET pending_balance = pending_balance - $1, balance = balance + $1 WHERE user_id = $2
  // UPDATE commission_logs SET status = 'RELEASED' WHERE id = $1
  // ============================================================================
  function releasePendingCommissionsCron(options?: { order_id?: string; user_id?: string }) {
    const order_id = options?.order_id;
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    let releasedLogsCount = 0;
    let releasedTotalAmount = 0;
    const affectedOrderIds = new Set<string>();

    for (const log of commissionLogs) {
      if (log.status !== 'PENDING_14D' && log.clawback_status !== 'PENDING_14D') continue;
      if (order_id && log.order_id !== order_id) continue;
      if (options?.user_id && log.target_external_id !== options.user_id) continue;

      const releaseMs = log.release_at ? new Date(log.release_at).getTime() : NaN;
      if (!Number.isFinite(releaseMs) || releaseMs > nowMs) continue;

      const member = members.find(
        (m) => m.id === log.target_user_id || m.user_id === log.target_external_id
      );
      if (!member) continue;

      const { region, usd } = resolveLogRegionalUsd(log, member);
      releaseRegionalPendingUsd(member, region, usd);

      // UPDATE commission_logs SET status = 'RELEASED' WHERE id = $1
      log.status = 'RELEASED';
      log.clawback_status = 'RELEASED_TO_BALANCE';
      log.released_at = nowIso;
      releasedLogsCount++;
      releasedTotalAmount = roundCurrency(releasedTotalAmount + usd);
      affectedOrderIds.add(log.order_id);
    }

    for (const tx of transactions) {
      if (tx.clawback_status === 'PENDING_14D' && affectedOrderIds.has(tx.order_id)) {
        tx.clawback_status = 'RELEASED_TO_BALANCE';
      }
    }
    for (const event of accountingEvents) {
      if (affectedOrderIds.has(event.source_event_id)) {
        event.event_data.commission_status = 'RELEASED';
        event.event_data.commission_released_at = nowIso;
      }
    }

    if (releasedLogsCount > 0) {
      cronLogs.unshift({
        id: `CRON-CLAWBACK-${Date.now().toString().slice(-5)}`,
        trigger_type: 'CLAWBACK_RELEASE_CRON',
        evaluated_users_count: members.length,
        upgrades_count: 0,
        released_commissions_count: releasedLogsCount,
        released_commissions_amount: releasedTotalAmount,
        upgrades: [],
        executed_at: nowIso,
      });

      queueJobs.unshift({
        job_id: `BULLMQ-REL-${Date.now().toString().slice(-5)}`,
        queue_name: 'bullmq:clawback-release',
        order_id: order_id || 'ALL_MATURED_14D',
        user_id: 'SYSTEM_CRON',
        order_amount: releasedTotalAmount,
        status: 'COMPLETED',
        worker_id: 'bullmq-worker-clawback-01',
        redis_lock_key: `redis:lock:clawback:${order_id || 'batch'}`,
        attempts_made: 1,
        enqueued_at: nowIso,
        completed_at: nowIso,
        processing_ms: 6,
        result_summary: `${releasedLogsCount} komisyon kaydı (${releasedTotalAmount.toLocaleString(
          'tr-TR'
        )} $) bölgesel bekleyen USD'den çekilebilir USD cüzdanına aktarıldı (status = 'RELEASED').`,
      });
    }

    return { releasedLogsCount, releasedTotalAmount };
  }

  function releaseMaturedCommissions(options?: { order_id?: string }) {
    return releasePendingCommissionsCron(options);
  }

  // V2.0: 14 Günlük Cayma & İade Koruması (Clawback Protection) — Bekleyen Komisyonları Çekilebilir Bakiyeye Aktarma Cron Job
  app.post('/api/v1/admin/cron/release-clawback', requireAdminJwt, async (req, res) => {
    try {
      const { order_id } = req.body || {};
      const result = await runInAtomicTransaction(() =>
        releasePendingCommissionsCron({ order_id })
      );

      res.json({
        status: 'success',
        endpoint: 'POST /api/v1/admin/cron/release-clawback',
        message:
          result.releasedTotalAmount > 0
            ? `releasePendingCommissionsCron tamamlandı: ${
                result.releasedLogsCount
              } komisyon işlemi (${result.releasedTotalAmount.toLocaleString(
                'tr-TR'
              )} $) bölgesel bekleyen USD'den çekilebilir USD cüzdanına aktarıldı (commission_logs.status = 'RELEASED').`
            : 'Serbest bırakılacak bekleyen komisyon bulunamadı.',
        released_count: result.releasedLogsCount,
        released_amount: result.releasedTotalAmount,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Clawback serbest bırakma işlemi başarısız.',
      });
    }
  });

  // ============================================================================
  // SECTION 5B: İADE / CAYMA DURUMUNDA KOMİSYON İPTALİ (Refund / Chargeback API)
  // async function handleOrderRefund(order_id)
  // ============================================================================
  async function handleOrderRefund(
    order_id: string,
    reason = '14 Günlük Yasal Cayma Hakkı / Sipariş İadesi'
  ) {
    const normalizedOrderId = String(order_id || '').trim();
    if (!normalizedOrderId) {
      throw new Error('İade edilecek sipariş numarası (order_id) zorunludur.');
    }

    const nowIso = new Date().toISOString();
    return runInAtomicTransaction(() => {
      const tx = transactions.find((t) => t.order_id === normalizedOrderId);
      if (!tx) {
        throw new Error(`Sipariş bulunamadı: ${normalizedOrderId}`);
      }
      if (tx.clawback_status === 'REFUNDED') {
        throw new Error(
          `Bu sipariş (${normalizedOrderId}) zaten iade edilmiş (REFUNDED_CANCELLED).`
        );
      }

      const buyer = members.find((m) => m.user_id === tx.buyer_user_id);
      if (buyer) {
        buyer.personal_volume = Math.max(
          0,
          roundCurrency(buyer.personal_volume - tx.order_amount)
        );
        buyer.personal_volume_30d = Math.max(
          0,
          roundCurrency((buyer.personal_volume_30d ?? buyer.personal_volume) - tx.order_amount)
        );
        buyer.session_credits = Math.max(0, buyer.session_credits - tx.session_credits_added);
      }

      // Üst sıradaki üyelerin grup cirosundan düş
      for (const m of members) {
        if (m.global_line_id < tx.buyer_global_line_id) {
          m.group_volume = Math.max(0, roundCurrency(m.group_volume - tx.order_amount));
        }
      }

      // SELECT * FROM commission_logs WHERE order_id = $1 FOR UPDATE
      let totalClawedBackFromMembers = 0;
      let negativeBalanceCount = 0;

      for (const log of commissionLogs) {
        if (log.order_id !== tx.order_id) continue;

        if (
          log.type === 'SPONSOR' ||
          log.type === 'MONOLINE_DEPTH' ||
          log.type === 'UNILEVEL_INFINITY' ||
          log.type === 'MATCHING_BONUS'
        ) {
          const recipient = members.find(
            (m) => m.id === log.target_user_id || m.user_id === log.target_external_id
          );

          if (
            log.status === 'PENDING_14D' ||
            log.status === 'FRAUD_REVIEW' ||
            log.clawback_status === 'PENDING_14D'
          ) {
            // Bekleyen bakiyeden düş ve iptal et:
            // UPDATE wallets SET pending_balance = pending_balance - $1 WHERE user_id = $2
            // UPDATE commission_logs SET status = 'REFUNDED_CANCELLED' WHERE id = $1
            if (recipient) {
              const { region, usd } = resolveLogRegionalUsd(log, recipient);
              const pendingKey = getRegionPendingKey(region);
              recipient.wallets[pendingKey] = Math.max(
                0,
                roundCurrency((recipient.wallets[pendingKey] || 0) - usd)
              );
              adjustCommissionCounters(recipient, log.type, -log.amount);
              recipient.wallets.total_earnings = Math.max(
                0,
                roundCurrency(recipient.wallets.total_earnings - log.amount)
              );
              totalClawedBackFromMembers = roundCurrency(totalClawedBackFromMembers + log.amount);
            }
            log.status = 'REFUNDED_CANCELLED';
            log.clawback_status = 'CLAWBACK_REFUNDED';
            log.refunded_at = nowIso;
          } else if (
            log.status === 'RELEASED' ||
            log.clawback_status === 'RELEASED_TO_BALANCE'
          ) {
            // Zaten serbest kalmışsa çekilebilir bakiyeden düş (Eksi bakiyeye düşebilir):
            // UPDATE wallets SET balance = balance - $1 WHERE user_id = $2
            // UPDATE commission_logs SET status = 'REFUNDED_CANCELLED' WHERE id = $1
            if (recipient) {
              const { region, usd } = resolveLogRegionalUsd(log, recipient);
              const walletKey = getRegionWalletKey(region);
              recipient.wallets[walletKey] = roundCurrency((recipient.wallets[walletKey] || 0) - usd);
              if (recipient.wallets[walletKey] < 0) {
                negativeBalanceCount++;
              }
              adjustCommissionCounters(recipient, log.type, -log.amount);
              recipient.wallets.total_earnings = Math.max(
                0,
                roundCurrency(recipient.wallets.total_earnings - log.amount)
              );
              totalClawedBackFromMembers = roundCurrency(totalClawedBackFromMembers + log.amount);
            }
            log.status = 'REFUNDED_CANCELLED';
            log.clawback_status = 'CLAWBACK_REFUNDED';
            log.refunded_at = nowIso;
          } else {
            // POOL_TRANSFER_* kayıtlarını da REFUNDED_CANCELLED olarak işaretle
            log.status = 'REFUNDED_CANCELLED';
            log.clawback_status = 'CLAWBACK_REFUNDED';
            log.refunded_at = nowIso;
          }
        } else if (log.type === 'SYSTEM_POOL') {
          log.status = 'REFUNDED_CANCELLED';
          log.clawback_status = 'CLAWBACK_REFUNDED';
          log.refunded_at = nowIso;
        }
      }

      // Sistem fonuna eklenen tutarı ve system_wallet tablosunu geri çek
      systemCareerFundBalance = Math.max(
        0,
        roundCurrency(systemCareerFundBalance - tx.system_fund_total_added)
      );
      systemWallet.system_pool_balance = Math.max(
        0,
        roundCurrency(systemWallet.system_pool_balance - tx.system_fund_base_amount)
      );
      systemWallet.unclaimed_pool_balance = Math.max(
        0,
        roundCurrency(systemWallet.unclaimed_pool_balance - tx.system_fund_unclaimed_overflow)
      );
      systemWallet.updated_at = nowIso;

      // UPDATE orders_log SET status = 'REFUNDED' WHERE order_id = $1
      const orderLogEntry = ordersLog.find((o) => o.order_id === tx.order_id);
      if (orderLogEntry) {
        orderLogEntry.status = 'REFUNDED';
      }
      if (members[0]) {
        members[0].wallets.system_fund_balance = systemCareerFundBalance;
      }

      tx.clawback_status = 'REFUNDED';
      tx.refunded_at = nowIso;

      // Hareketli 30 günlük PGV (group_volume_30d) ve %50 Kol Denge Kuralı üzerinden aktif kariyeri yeniden hesapla
      if (buyer) {
        calculateActiveCareer(buyer.id);
      } else {
        recalculateAllCareers('POST_COMMISSION_EVENT');
      }

      const refundJobId = `BULLMQ-REFUND-${Date.now().toString().slice(-5)}`;
      queueJobs.unshift({
        job_id: refundJobId,
        queue_name: 'bullmq:order-refund',
        job_name: 'handleOrderRefund',
        order_id: tx.order_id,
        user_id: tx.buyer_user_id,
        order_amount: tx.order_amount,
        status: 'COMPLETED',
        worker_id: 'bullmq-worker-clawback-01',
        redis_lock_key: `redis:lock:refund:${tx.order_id}`,
        attempts_made: 1,
        max_attempts: 3,
        backoff_ms: 5000,
        enqueued_at: nowIso,
        completed_at: nowIso,
        processing_ms: 8,
        result_summary: `handleOrderRefund (${reason}): Üyelerden -${totalClawedBackFromMembers} $, Sistem Fonundan -${tx.system_fund_total_added} $ geri çekildi (orders_log = REFUNDED, commission_logs = REFUNDED_CANCELLED).`,
      });

      return { tx, totalClawedBackFromMembers, negativeBalanceCount };
    });
  }

  // V2.0: 14 Günlük Cayma & İade Koruması (Clawback Protection) — Sipariş İade (Refund) & Komisyon Geri Çekme Motoru
  app.post('/api/v1/integrations/order-refund', requireAdminJwt, async (req, res) => {
    try {
      const { order_id, reason = '14 Günlük Yasal Cayma Hakkı / Sipariş İadesi' } = req.body || {};
      if (!order_id) {
        res.status(400).json({
          status: 'error',
          message: 'İade edilecek sipariş numarası (order_id) zorunludur.',
        });
        return;
      }

      const result = await handleOrderRefund(String(order_id), reason);

      res.json({
        status: 'success',
        endpoint: 'POST /api/v1/integrations/order-refund',
        message: `handleOrderRefund('${
          result.tx.order_id
        }') tamamlandı: Sipariş (orders_log.status = 'REFUNDED') ve komisyonlar (commission_logs.status = 'REFUNDED_CANCELLED') iptal edildi; dağıtılan ${result.totalClawedBackFromMembers.toLocaleString(
          'tr-TR'
        )} $ komisyon (PENDING_14D -> bölgesel bekleyen USD, RELEASED -> bölgesel USD cüzdanı) ve ${result.tx.system_fund_total_added.toLocaleString(
          'tr-TR'
        )} $ fon payı geri çekildi.`,
        transaction: result.tx,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Sipariş iade / clawback işlemi başarısız.',
      });
    }
  });

  // V2.0 & V2.2 Mimari Yapılandırma Güncelleme Endpoint'i
  app.put('/api/v1/admin/v2-config', requireAdminJwt, (req, res) => {
    const {
      use_rolling_30d_pgv,
      use_dynamic_active_career,
      async_queue_enabled,
      dynamic_compression_enabled,
      dynamic_compression_mode,
      matching_bonus_enabled,

      fomo_48h_countdown_enabled,
      p2p_voucher_transfer_enabled,

      whatsapp_business_push_enabled,
    } = req.body || {};

    v2ArchitectureConfig = {
      use_rolling_30d_pgv:
        typeof use_rolling_30d_pgv === 'boolean'
          ? use_rolling_30d_pgv
          : v2ArchitectureConfig.use_rolling_30d_pgv,
      use_dynamic_active_career:
        typeof use_dynamic_active_career === 'boolean'
          ? use_dynamic_active_career
          : v2ArchitectureConfig.use_dynamic_active_career,
      async_queue_enabled:
        typeof async_queue_enabled === 'boolean'
          ? async_queue_enabled
          : v2ArchitectureConfig.async_queue_enabled,
      dynamic_compression_enabled:
        typeof dynamic_compression_enabled === 'boolean'
          ? dynamic_compression_enabled
          : v2ArchitectureConfig.dynamic_compression_enabled,
      dynamic_compression_mode:
        dynamic_compression_mode === 'FULL_COMPRESSION' ||
        dynamic_compression_mode === 'HYBRID_50_50' ||
        dynamic_compression_mode === 'FUND_SWEEP'
          ? dynamic_compression_mode
          : v2ArchitectureConfig.dynamic_compression_mode || 'FULL_COMPRESSION',
      unilevel_infinity_enabled: false,
      matching_bonus_enabled:
        typeof matching_bonus_enabled === 'boolean'
          ? matching_bonus_enabled
          : v2ArchitectureConfig.matching_bonus_enabled,

      fomo_48h_countdown_enabled:
        typeof fomo_48h_countdown_enabled === 'boolean'
          ? fomo_48h_countdown_enabled
          : v2ArchitectureConfig.fomo_48h_countdown_enabled,
      p2p_voucher_transfer_enabled:
        typeof p2p_voucher_transfer_enabled === 'boolean'
          ? p2p_voucher_transfer_enabled
          : v2ArchitectureConfig.p2p_voucher_transfer_enabled,

      whatsapp_business_push_enabled:
        typeof whatsapp_business_push_enabled === 'boolean'
          ? whatsapp_business_push_enabled
          : v2ArchitectureConfig.whatsapp_business_push_enabled,
    };

    recalculateAllCareers('MANUAL_ADMIN');

    res.json({
      status: 'success',
      message: 'V2.0 Production-Ready Mimari Ayarları güncellendi ve tüm üye kariyer/ciro hesaplamaları senkronize edildi.',
      v2_architecture_config: v2ArchitectureConfig,
      state: buildStateResponse(),
    });
  });

  // V2.0 BullMQ / Redis Asenkron Kuyruk Eşzamanlı Sipariş Stres Testi
  app.post('/api/v1/admin/queue/burst-test', requireAdminJwt, async (req, res) => {
    try {
      if (members.length === 0) {
        res.status(400).json({
          status: 'error',
          message: 'Kuyruk testi için sistemde en az 1 kayıtlı bayi bulunmalıdır.',
        });
        return;
      }

      const burstCount = Math.max(2, Math.min(10, Number(req.body?.count) || 4));
      const samplePackages: Array<Exclude<PackageId, 'CUSTOM'>> = [
        'PKG_BRONZ_BASLANGIC',
        'PKG_GUMUS_STANDART',
        'PKG_ALTIN_DANISMAN',
        'PKG_ALTIN_PRO',
      ];

      const tasks: Array<Promise<CommissionTransaction>> = [];
      const baseBatchId = Date.now().toString().slice(-5);

      for (let i = 0; i < burstCount; i++) {
        const targetMember = members[(members.length - 1 - i + members.length * 10) % members.length];
        const pkgId = samplePackages[i % samplePackages.length];
        const pkgDef = PACKAGES[pkgId];
        const orderId = `ORD-BULLMQ-${baseBatchId}-${i + 1}`;

        tasks.push(
          runInAtomicTransaction(() =>
            processOrderCommission({
              user_id: targetMember.user_id,
              order_id: orderId,
              order_amount: getPackagePriceForRegion(
                pkgDef.defaultPrice,
                resolveMemberRegion(targetMember.country_code)
              ),
              package_id: pkgId,
              timestamp: new Date().toISOString(),
            })
          )
        );
      }

      const processedTxs = await Promise.all(tasks);

      res.json({
        status: 'success',
        message: `BullMQ / Redis Asenkron Kuyruk Stres Testi Başarılı: ${processedTxs.length} eşzamanlı sipariş (Race Condition ve Deadlock olmadan) atomik kuyrukta sırayla işlendi.`,
        processed_orders: processedTxs.map((t) => t.order_id),
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'BullMQ kuyruk testi sırasında hata oluştu.',
      });
    }
  });

  app.post('/api/v1/settings/depth-lock', (req, res) => {
    const { enforce } = req.body;
    enforceCareerDepthLock = Boolean(enforce);
    res.json({
      status: 'success',
      enforce_career_depth_lock: enforceCareerDepthLock,
      state: buildStateResponse(),
    });
  });

  app.post('/api/v1/members/:userId/boost-career', requireAdminJwt, (req, res) => {
    const { userId } = req.params;
    const { target_level } = req.body;
    const member = members.find((m) => m.user_id === userId);
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const tier = careerTiers.find((t) => t.level === Number(target_level));
    if (!tier) {
      res.status(400).json({ status: 'error', message: 'Geçersiz kariyer seviyesi.' });
      return;
    }

    member.manual_career_override = tier.level;
    recalculateAllCareers('MANUAL_ADMIN');
    syncMemberCareerToPostgres(member);

    res.json({
      status: 'success',
      message: `${member.full_name} üyesi kariyer mertebesi ${tier.level}. Kariyer (${tier.title}) olarak güncellendi.`,
      state: buildStateResponse(),
    });
  });

  // ============================================================================
  // V2.1 ENTERPRISE MODULES:
  // 1. Hukuki ve Mali Uyum (Stopaj %20, KVKK/EULA Onay Logu, TC Kimlik & Şirket Durumu)
  // 2. Anti-Fraud & Risk Engine (Self-Referral Lock, IP/Cihaz Çakışması >3/24s, Velocity Limits)
  // 3. Gamification & Retention (Kariyer Terfi Tek Seferlik Ödülleri)
  // 4. Notification Outbox (WHATSAPP/SMS/EMAIL) & Banka Toplu Ödeme CSV (Garanti/İş/QNB/Papara)
  // ============================================================================

  // V2.1: Bayi Vergi Mükellefiyeti (Şahıs %20 Stopaj vs Şirket %0 Stopaj) & KVKK Sözleşme Güncelleme
  app.post('/api/v1/admin/compliance/member/:userId', requireAdminJwt, (req, res) => {
    const member = members.find(
      (m) => m.user_id === req.params.userId || String(m.id) === String(req.params.userId)
    );
    if (!member) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const { tc_identity_no, has_tax_company, contract_version, last_login_ip } = req.body || {};
    if (tc_identity_no !== undefined) {
      member.tc_identity_no = String(tc_identity_no).trim().slice(0, 11);
    }
    if (typeof has_tax_company === 'boolean') {
      member.has_tax_company = has_tax_company;
    }
    if (contract_version) {
      member.contract_version = String(contract_version).trim();
    }
    if (last_login_ip) {
      member.last_login_ip = String(last_login_ip).trim();
    }
    member.kvkk_approved_at = new Date().toISOString();

    res.json({
      status: 'success',
      message: `${member.full_name} Hukuki & Mali Uyum bilgileri güncellendi (${
        member.has_tax_company ? 'Vergi Mükellefi Şirket — %0 Stopaj' : 'Şahıs Bayi — %20 Stopaj'
      } · Sözleşme: ${member.contract_version}).`,
      state: buildStateResponse(),
    });
  });

  // V2.1: Anti-Fraud IP / Cihaz Çakışması Simülasyonu (Aynı IP'den 24 saatte 4. işlem -> FRAUD_REVIEW)
  app.post('/api/v1/admin/fraud/simulate-ip-collision', requireAdminJwt, async (req, res) => {
    try {
      const targetMember =
        members.find((m) => m.user_id === req.body?.user_id) ||
        members[members.length - 1] ||
        members[0];
      if (!targetMember) {
        res.status(400).json({
          status: 'error',
          message: 'Test için sistemde en az 1 kayıtlı bayi bulunmalıdır.',
        });
        return;
      }

      const sharedIp = req.body?.client_ip || '185.122.44.99';
      const nowMs = Date.now();
      // Seed 3 prior events on the same IP within 24 hours so this 4th order triggers FRAUD_REVIEW
      ipActivityEvents.push(
        { ip: sharedIp, user_id: targetMember.user_id, timestamp_ms: nowMs - 120000 },
        { ip: sharedIp, user_id: targetMember.user_id, timestamp_ms: nowMs - 60000 },
        { ip: sharedIp, user_id: targetMember.user_id, timestamp_ms: nowMs - 30000 }
      );

      const orderId = `ORD-FRAUD-IP-${Date.now().toString().slice(-5)}`;
      const tx = await runInAtomicTransaction(() =>
        processOrderCommission({
          user_id: targetMember.user_id,
          order_id: orderId,
          order_amount: 10000,
          package_id: 'PKG_BRONZ_BASLANGIC',
          client_ip: sharedIp,
          device_fingerprint: 'DEV-COLLISION-99',
          timestamp: new Date().toISOString(),
        })
      );

      res.json({
        status: 'success',
        message: `Anti-Fraud Motoru Tetiklendi: Aynı IP adresinden (${sharedIp}) 24 saat içinde 4. işlem tespit edildiği için sipariş (${orderId}) ve komisyonları otomatik olarak 'FRAUD_REVIEW' statüsüne alındı.`,
        transaction: tx,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Anti-Fraud testi başarısız.',
      });
    }
  });

  // V2.1: Admin FRAUD_REVIEW İnceleme Onay / İptal Kararı
  app.post('/api/v1/admin/fraud/:id/decision', requireAdminJwt, async (req, res) => {
    try {
      const alertId = Number(req.params.id);
      const { decision } = req.body || {}; // 'APPROVE' | 'REJECT_REFUND'
      const alertRec = fraudAlerts.find((a) => a.id === alertId);
      if (!alertRec) {
        res.status(404).json({ status: 'error', message: 'Risk/Fraud kaydı bulunamadı.' });
        return;
      }

      if (decision === 'APPROVE') {
        alertRec.status = 'CLEARED_APPROVED';
        if (alertRec.order_id) {
          const ord = ordersLog.find((o) => o.order_id === alertRec.order_id);
          if (ord) ord.status = 'COMPLETED';
          for (const log of commissionLogs) {
            if (log.order_id === alertRec.order_id && log.status === 'FRAUD_REVIEW') {
              log.status = 'PENDING_14D';
              log.clawback_status = 'PENDING_14D';
            }
          }
          const tx = transactions.find((t) => t.order_id === alertRec.order_id);
          if (tx) tx.clawback_status = 'PENDING_14D';
        }
        res.json({
          status: 'success',
          message: `Fraud İncelemesi #${alertRec.id} onaylandı; komisyonlar FRAUD_REVIEW statüsünden PENDING_14D statüsüne geçirildi.`,
          state: buildStateResponse(),
        });
      } else {
        alertRec.status = 'REJECTED_BLOCKED';
        if (alertRec.order_id) {
          await handleOrderRefund(alertRec.order_id, 'Anti-Fraud Reddi & Sahte İşlem İptali');
        }
        res.json({
          status: 'success',
          message: `Fraud İncelemesi #${alertRec.id} reddedildi ve sipariş komisyonları handleOrderRefund ile geri çekildi.`,
          state: buildStateResponse(),
        });
      }
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Fraud kararı uygulanamadı.',
      });
    }
  });


  app.post('/api/v1/admin/rewards/:id/deliver', requireAdminJwt, (req, res) => {
    const rewardId = Number(req.params.id);
    const reward = userRewardsLog.find((r) => r.id === rewardId && r.reward_type === 'RANK_UP_GIFT');
    if (!reward) {
      res.status(404).json({ status: 'error', message: 'Ödül kaydı bulunamadı.' });
      return;
    }
    reward.is_delivered = true;
    const member = members.find((m) => m.id === reward.user_id);
    if (member && reward.cash_value > 0) {
      member.wallets.career_pool_wallet = roundCurrency(
        (member.wallets.career_pool_wallet || 0) + reward.cash_value
      );
      creditMemberRegionalUsd(
        member,
        toUsdForRegion(reward.cash_value, resolveMemberRegion(member.country_code))
      );
      member.wallets.total_earnings = roundCurrency(
        (member.wallets.total_earnings || 0) + reward.cash_value
      );
    }
    res.json({
      status: 'success',
      message: `${reward.user_full_name} — "${reward.reward_description}" (${reward.cash_value.toLocaleString('tr-TR')} $) ödülü teslim edildi (is_delivered = TRUE) ve cüzdana aktarıldı.`,
      state: buildStateResponse(),
    });
  });

  // V2.1: Gerçek Zamanlı Bildirim Motoru (Notification Outbox) — 3 Gün Aktiflik Uyarısı & FOMO Testi
  app.post('/api/v1/admin/notifications/trigger-expiry-warnings', requireAdminJwt, (req, res) => {
    const targetMember =
      members.find((m) => m.user_id === req.body?.user_id) || members[0];
    if (!targetMember) {
      res.status(400).json({
        status: 'error',
        message: 'Bildirim testi için sistemde en az 1 kayıtlı bayi bulunmalıdır.',
      });
      return;
    }

    const pendingAmt = Math.max(4500, getMemberRegionalPendingUsd(targetMember) || 4500);
    const expiryWarning = enqueueNotification({
      member: targetMember,
      channel: 'WHATSAPP',
      trigger_type: 'ACTIVITY_EXPIRY_3D_WARNING',
      message: `Dikkat! Aktiflik sürenizin dolmasına 3 gün kaldı. Bekleyen ${pendingAmt.toLocaleString(
        'tr-TR'
      )} USD komisyonunuzu kaybetmemek için aktifliğinizi yenileyin.`,
    });

    const fomoWarning = enqueueNotification({
      member: targetMember,
      channel: 'SMS',
      trigger_type: 'FOMO_LOST_COMMISSION',
      message: `Uyarı! 5. Derinlikten gelen 1.200 $ komisyon, kariyer yetkiniz (Râziye) olmadığı için Sistem Havuzuna devredildi. Hemen terfi edin!`,
    });

    res.json({
      status: 'success',
      message: `${targetMember.full_name} için 3 Gün Aktiflik Uyarısı ve FOMO Kayıp Komisyon Bildirimi notification_outbox tablosuna eklendi.`,
      notifications: [expiryWarning, fomoWarning],
      state: buildStateResponse(),
    });
  });

  // ============================================================================
  // 4 STRATEJİK İYİLEŞTİRME ÖNERİSİ — CANLI API ENDPOINT'LERİ
  // 1️⃣ 48 Saatlik Geri Sayım Sayacı & FOMO Kurtarma (fomo/trigger-48h-alert & fomo/rescue-commission)
  // 2️⃣ Hibrit Dinamik Sıkıştırma Modu (FULL_COMPRESSION / HYBRID_50_50 / FUND_SWEEP)
  // 3️⃣ P2P İç Bakiye Transferi & Aktivasyon Kupon Kodu (p2p/transfer, p2p/create-voucher, p2p/redeem-voucher)

  // 4️⃣ Anlık WhatsApp Business API & Story Bildirim Tetikleyici (notifications/send-whatsapp-story)
  // ============================================================================

  // 1️⃣ A: Yeni 48 Saatlik FOMO Geri Sayım Uyarısı Tetikle (Admin Protected)
  app.post('/api/v1/fomo/trigger-48h-alert', requireAdminJwt, (req, res) => {
    const targetMember =
      members.find(
        (m) => m.user_id === req.body?.user_id || String(m.id) === String(req.body?.user_id)
      ) || members[7] || members[0];
    if (!targetMember) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const atRiskAmount = Number(req.body?.at_risk_amount) || 2400;
    const depthLevel = Number(req.body?.depth_level) || 2;
    const warningMsg = `⚠️ DİKKAT: Üst/Alt hattınızda ${atRiskAmount.toLocaleString(
      'tr-TR'
    )} $ komisyon oluştu! Aktiflik sürenizin bitmesine 48 saat kaldı. Aktifliğinizi yenilemezseniz bu tutar Sistem Havuzuna devredilecektir.`;

    const newAlert: FomoCountdownAlertRecord = {
      id: nextFomoAlertId++,
      user_id: targetMember.id,
      external_user_id: targetMember.user_id,
      user_full_name: targetMember.full_name,
      source_order_id: `ORD-FOMO-${Date.now().toString().slice(-4)}`,
      source_buyer_name: 'Alt Hat Yeni Sipariş',
      source_order_amount: 30000,
      at_risk_commission_amount: atRiskAmount,
      depth_level: depthLevel,
      reason: 'INACTIVE_EXPIRED',
      warning_message: warningMsg,
      expires_at: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
      remaining_seconds: 48 * 3600,
      status: 'COUNTDOWN_ACTIVE_48H',
      created_at: new Date().toISOString(),
    };
    fomoCountdownAlerts.unshift(newAlert);

    enqueueNotification({
      member: targetMember,
      channel: 'WHATSAPP',
      trigger_type: 'FOMO_48H_COUNTDOWN_ALERT',
      commission_amount: atRiskAmount,
      message: warningMsg,
    });

    res.json({
      status: 'success',
      message: `${targetMember.full_name} paneline 48 saatlik canlı kırmızı FOMO Geri Sayım Sayacı (${atRiskAmount.toLocaleString('tr-TR')} $) yerleştirildi ve WhatsApp uyarısı gönderildi.`,
      alert: newAlert,
      state: buildStateResponse(true),
    });
  });

  // 1️⃣ B: 48 Saatlik Geri Sayım Bitmeden Aktifliği Yenile ve Komisyonu Kurtar! (Authenticated)
  app.post('/api/v1/fomo/rescue-commission', requireAdminOrOwnMember, (req, res) => {
    const { alert_id, user_id } = req.body || {};
    const alertRec =
      fomoCountdownAlerts.find(
        (a) =>
          (alert_id && a.id === Number(alert_id)) ||
          (user_id && a.external_user_id === user_id && a.status === 'COUNTDOWN_ACTIVE_48H')
      ) || fomoCountdownAlerts.find((a) => a.status === 'COUNTDOWN_ACTIVE_48H');

    if (!alertRec) {
      res.status(404).json({
        status: 'error',
        message: 'Kurtarılacak aktif 48 saatlik FOMO komisyon uyarısı bulunamadı.',
      });
      return;
    }

    const member = members.find(
      (m) => m.id === alertRec.user_id || m.user_id === alertRec.external_user_id
    );
    if (!member) {
      res.status(404).json({ status: 'error', message: 'İlgili bayi bulunamadı.' });
      return;
    }

    // Ownership check: Caller must be the member or an admin
    if (!res.locals.adminUid && res.locals.memberUserId !== member.user_id) {
      res.status(403).json({
        status: 'error',
        code: 'FORBIDDEN_OWNERSHIP',
        message: 'FOMO komisyonu yalnızca ilgili bayi veya yönetici tarafından kurtarılabilir.',
      });
      return;
    }

    // Bayinin aylık aktifliğini +30 gün yenile ve riskteki komisyonu cüzdanına kurtar!
    member.is_active = true;
    member.activity_expires_at = createFutureExpiryIso();
    creditMemberWallet(member, 'MONOLINE_DEPTH', alertRec.at_risk_commission_amount, true);
    alertRec.status = 'RESCUED_BY_RENEWAL';
    alertRec.remaining_seconds = 0;

    enqueueNotification({
      member,
      channel: 'WHATSAPP',
      trigger_type: 'DEPTH_COMMISSION_EARNED',
      commission_amount: alertRec.at_risk_commission_amount,
      message: `Tebrikler Sayın ${member.full_name}! 48 saatlik FOMO geri sayımı dolmadan aktifliğinizi yenilediniz ve ${alertRec.at_risk_commission_amount.toLocaleString('tr-TR')} $ tutarındaki komisyonunuz Sistem Havuzuna devredilmekten kurtarılarak cüzdanınıza aktarıldı!`,
    });

    res.json({
      status: 'success',
      message: `🎉 Harika! ${member.full_name} 48 saatlik süre dolmadan aktifliğini yeniledi ve ${alertRec.at_risk_commission_amount.toLocaleString('tr-TR')} $ komisyonu Sistem Havuzuna gitmekten kurtararak cüzdanına aldı!`,
      rescued_alert: alertRec,
      state: buildStateResponse(),
    });
  });

  // 3️⃣ A: P2P İç Bakiye Transferi & Doğrudan Paket Aktivasyonu (p2p_transfer)
  app.post('/api/v1/p2p/transfer', async (req, res) => {
    try {
      if (v2ArchitectureConfig.p2p_voucher_transfer_enabled === false) {
        res.status(403).json({
          status: 'error',
          message: 'P2P İç Bakiye Transferi şu anda Admin tarafından devre dışı bırakılmış.',
        });
        return;
      }

      const {
        from_user_id,
        to_user_id,
        amount,
        transfer_type = 'WALLET_TO_WALLET',
        package_id = 'PKG_MINI_DENEME',
        note = 'P2P İç Bakiye Transferi',
      } = req.body || {};

      const sender = members.find(
        (m) => m.user_id === from_user_id || String(m.id) === String(from_user_id)
      );
      const receiver = members.find(
        (m) => m.user_id === to_user_id || String(m.id) === String(to_user_id)
      );

      if (!sender || !receiver) {
        res.status(404).json({ status: 'error', message: 'Gönderen veya alıcı bayi bulunamadı.' });
        return;
      }

      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : null;
      const adminUid = token ? verifyAdminToken(token) : null;
      const memberUid = token ? verifyMemberToken(token) : null;

      if (!adminUid && (!memberUid || memberUid !== sender.user_id)) {
        res.status(403).json({
          status: 'error',
          code: 'FORBIDDEN_P2P_UNAUTHORIZED',
          message: 'P2P transferi yalnızca hesap sahibi veya yetkili yönetici tarafından gerçekleştirilebilir.',
        });
        return;
      }
      if (sender.user_id === receiver.user_id) {
        res.status(400).json({
          status: 'error',
          message: 'Kendi hesabınıza P2P bakiye transferi yapamazsınız.',
        });
        return;
      }

      const normalizedPkg = normalizePackageId(package_id) || 'PKG_MINI_DENEME';
      const pkgDef = PACKAGES[normalizedPkg];
      const txAmount =
        transfer_type === 'DIRECT_PACKAGE_ACTIVATION'
          ? getPackagePriceForRegion(pkgDef.defaultPrice, resolveMemberRegion(sender.country_code))
          : Math.max(100, Number(amount) || 5000);

      const senderUsd = getMemberRegionalUsdBalance(sender);
      if (senderUsd < txAmount) {
        res.status(400).json({
          status: 'error',
          message: `Yetersiz çekilebilir bakiye: ${sender.full_name} hesabında $${senderUsd.toFixed(2)} mevcut (Gereken: $${txAmount.toFixed(2)}).`,
        });
        return;
      }

      debitMemberRegionalUsd(sender, txAmount);
      const receiverPrevExp = receiver.activity_expires_at || null;

      if (transfer_type === 'DIRECT_PACKAGE_ACTIVATION') {
        const p2pOrderId = `ORD-P2P-${Date.now().toString().slice(-5)}`;
        await runInAtomicTransaction(() =>
          processOrderCommission({
            user_id: receiver.user_id,
            order_id: p2pOrderId,
            order_amount: txAmount,
            package_id: normalizedPkg,
            order_type: 'ACTIVITY_RENEWAL',
            timestamp: new Date().toISOString(),
          })
        );
      } else {
        creditMemberRegionalUsd(receiver, txAmount);
      }

      const txRec: P2PTransferRecord = {
        id: nextP2PTransferId++,
        tx_code: `P2P-TX-${9000 + nextP2PTransferId}`,
        from_user_id: sender.id,
        from_external_id: sender.user_id,
        from_user_name: sender.full_name,
        to_user_id: receiver.id,
        to_external_id: receiver.user_id,
        to_user_name: receiver.full_name,
        amount: txAmount,
        transfer_type:
          transfer_type === 'DIRECT_PACKAGE_ACTIVATION'
            ? 'DIRECT_PACKAGE_ACTIVATION'
            : 'WALLET_TO_WALLET',
        package_id: transfer_type === 'DIRECT_PACKAGE_ACTIVATION' ? normalizedPkg : null,
        voucher_code: null,
        note: String(note),
        status: 'COMPLETED',
        created_at: new Date().toISOString(),
      };
      p2pTransfers.unshift(txRec);

      logActivityEvent({
        member: sender,
        action_type: 'P2P_TRANSFER_SENT',
        previous_expires_at: sender.activity_expires_at || null,
        new_expires_at: sender.activity_expires_at || null,
        description: `${sender.full_name}, ${receiver.full_name} hesabına $${txAmount.toFixed(2)} P2P transfer etti.`,
      });
      logActivityEvent({
        member: receiver,
        action_type: 'P2P_TRANSFER_RECEIVED',
        previous_expires_at: receiverPrevExp,
        new_expires_at: receiver.activity_expires_at || null,
        description: `${receiver.full_name}, ${sender.full_name} tarafından $${txAmount.toFixed(2)} P2P transfer aldı.`,
      });

      enqueueNotification({
        member: receiver,
        channel: 'WHATSAPP',
        trigger_type: 'P2P_VOUCHER_RECEIVED',
        commission_amount: txAmount,
        message:
          transfer_type === 'DIRECT_PACKAGE_ACTIVATION'
            ? `Tebrikler Sayın ${receiver.full_name}! Üst lideriniz ${sender.full_name} P2P İç Bakiye Transferi ile hesabınıza ${pkgDef.name} (${txAmount.toLocaleString('tr-TR')} $ · +${pkgDef.sessionCredits} Seans Kredisi) tanımladı ve aktifliğinizi açtı!`
            : `Bilgilendirme: Sayın ${receiver.full_name}, ${sender.full_name} tarafından P2P Cüzdandan Cüzdana Transfer ile hesabınıza +${txAmount.toLocaleString('tr-TR')} $ çekilebilir nakit bakiye aktarıldı.`,
      });

      res.json({
        status: 'success',
        message:
          transfer_type === 'DIRECT_PACKAGE_ACTIVATION'
            ? `${sender.full_name} cüzdan bakiyesinden ${receiver.full_name} adına ${pkgDef.name} (${txAmount.toLocaleString('tr-TR')} $) anında tanımlandı ve komisyon motoru çalıştırıldı!`
            : `${sender.full_name} → ${receiver.full_name} hesabına ${txAmount.toLocaleString('tr-TR')} $ P2P İç Bakiye Transferi tamamlandı.`,
        transfer: txRec,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'P2P bakiye transferi sırasında hata oluştu.',
      });
    }
  });

  // 3️⃣ B: Cüzdan Bakiyesi ile Aktivasyon Kupon Kodu (Voucher) Üretme (Protected)
  app.post('/api/v1/p2p/create-voucher', (req, res) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : null;
    const adminUid = token ? verifyAdminToken(token) : null;
    const memberUid = token ? verifyMemberToken(token) : null;
    if (!adminUid && !memberUid) {
      res.status(401).json({ status: 'error', code: 'AUTH_REQUIRED', message: 'Kupon üretmek için oturum açılması zorunludur.' });
      return;
    }

    const { package_id = 'PKG_BRONZ_BASLANGIC' } = req.body || {};
    const creatorUserId = adminUid ? (req.body?.creator_user_id || 'USR-1001') : memberUid!;
    const creator = members.find(
      (m) => m.user_id === creatorUserId || String(m.id) === String(creatorUserId)
    );
    if (!creator) {
      res.status(404).json({ status: 'error', message: 'Kupon üretecek bayi bulunamadı.' });
      return;
    }

    const normalizedPkg = normalizePackageId(package_id) || 'PKG_BRONZ_BASLANGIC';
    const pkgDef = PACKAGES[normalizedPkg];
    const creatorRegion = resolveMemberRegion(creator.country_code);
    const cost = getPackagePriceForRegion(pkgDef.defaultPrice, creatorRegion);
    const voucherCredits = pkgDef.sessionCredits;
    const creatorUsd = getMemberRegionalUsdBalance(creator);

    if (creatorUsd < cost) {
      res.status(400).json({
        status: 'error',
        message: `Kupon üretmek için çekilebilir bakiyeniz yetersiz ($${creatorUsd.toFixed(2)} < $${cost.toFixed(2)}).`,
      });
      return;
    }

    debitMemberRegionalUsd(creator, cost);
    const shortK = Math.round(cost / 1000);
    const randDigits = Math.floor(1000 + Math.random() * 9000);
    const voucherCode = `AKN-VCH-${shortK}K-${randDigits}`;

    const newVoucher: ActivationVoucherRecord = {
      id: nextVoucherId++,
      voucher_code: voucherCode,
      creator_user_id: creator.id,
      creator_external_id: creator.user_id,
      creator_user_name: creator.full_name,
      package_id: normalizedPkg,
      package_name: `${pkgDef.name} (${cost.toLocaleString('tr-TR')} $)`,
      amount: cost,
      session_credits: voucherCredits,
      status: 'ACTIVE_UNUSED',
      created_at: new Date().toISOString(),
    };
    activationVouchers.unshift(newVoucher);

    p2pTransfers.unshift({
      id: nextP2PTransferId++,
      tx_code: `P2P-MINT-${9000 + nextP2PTransferId}`,
      from_user_id: creator.id,
      from_external_id: creator.user_id,
      from_user_name: creator.full_name,
      to_user_id: creator.id,
      to_external_id: creator.user_id,
      to_user_name: 'Kupon Havuzu (Tek Kullanımlık Kod)',
      amount: cost,
      transfer_type: 'VOUCHER_MINT',
      package_id: normalizedPkg,
      voucher_code: voucherCode,
      note: `${pkgDef.name} için ${voucherCode} aktivasyon kuponu üretildi.`,
      status: 'COMPLETED',
      created_at: new Date().toISOString(),
    });

    res.json({
      status: 'success',
      message: `🎟️ "${voucherCode}" Aktivasyon Kupon Kodu (${pkgDef.name} · ${cost.toLocaleString('tr-TR')} $ · +${voucherCredits} Kredi) başarıyla üretildi! Alt ekibinizdeki herhangi bir üyeye bu kodu vererek kartsız/havalesiz anında paket tanımlayabilirsiniz.`,
      voucher: newVoucher,
      state: buildStateResponse(Boolean(adminUid), memberUid),
    });
  });

  // 3️⃣ C: Aktivasyon Kupon Kodunu (Voucher) Kullanarak Paket ve Aktiflik Tanımlama (Protected)
  app.post('/api/v1/p2p/redeem-voucher', async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : null;
      const adminUid = token ? verifyAdminToken(token) : null;
      const memberUid = token ? verifyMemberToken(token) : null;
      if (!adminUid && !memberUid) {
        res.status(401).json({ status: 'error', code: 'AUTH_REQUIRED', message: 'Kupon kullanmak için oturum açılması zorunludur.' });
        return;
      }

      const { voucher_code } = req.body || {};
      const redeemer_user_id = adminUid ? (req.body?.redeemer_user_id || 'USR-1001') : memberUid!;
      const cleanCode = String(voucher_code || '').trim().toUpperCase();
      const voucher = activationVouchers.find(
        (v) => v.voucher_code.toUpperCase() === cleanCode
      );

      if (!voucher) {
        res.status(404).json({
          status: 'error',
          message: `"${cleanCode}" kodlu bir Aktivasyon Kuponu bulunamadı.`,
        });
        return;
      }
      if (voucher.status === 'REDEEMED') {
        res.status(400).json({
          status: 'error',
          message: `Bu Aktivasyon Kuponu (${voucher.voucher_code}) daha önce ${voucher.redeemed_by_user_name} tarafından kullanılmış.`,
        });
        return;
      }

      const redeemer =
        members.find(
          (m) => m.user_id === redeemer_user_id || String(m.id) === String(redeemer_user_id)
        ) || members[members.length - 1];
      if (!redeemer) {
        res.status(404).json({ status: 'error', message: 'Kuponu kullanacak üye bulunamadı.' });
        return;
      }

      voucher.status = 'REDEEMED';
      voucher.redeemed_by_user_id = redeemer.id;
      voucher.redeemed_by_external_id = redeemer.user_id;
      voucher.redeemed_by_user_name = redeemer.full_name;
      voucher.redeemed_at = new Date().toISOString();

      const voucherOrderId = `ORD-VCH-${voucher.voucher_code}`;
      const tx = await runInAtomicTransaction(() =>
        processOrderCommission({
          user_id: redeemer.user_id,
          order_id: voucherOrderId,
          order_amount: voucher.amount,
          package_id: voucher.package_id,
          order_type: 'ACTIVITY_RENEWAL',
          timestamp: new Date().toISOString(),
        })
      );

      enqueueNotification({
        member: redeemer,
        channel: 'WHATSAPP',
        trigger_type: 'P2P_VOUCHER_RECEIVED',
        order_amount: voucher.amount,
        message: `Tebrikler Sayın ${redeemer.full_name}! "${voucher.voucher_code}" Aktivasyon Kupon Kodu ile ${voucher.package_name} (+${voucher.session_credits} Seans Kredisi) hesabınıza tanımlandı ve 30 günlük aktifliğiniz başlatıldı!`,
      });

      res.json({
        status: 'success',
        message: `✅ "${voucher.voucher_code}" Aktivasyon Kuponu ${redeemer.full_name} için kullanıldı! +${voucher.session_credits} Seans Kredisi yüklendi, +30 gün aktiflik açıldı ve ${voucher.amount.toLocaleString('tr-TR')} $ sipariş komisyonu üst hatta dağıtıldı.`,
        voucher,
        transaction: tx,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Kupon aktivasyonu sırasında hata oluştu.',
      });
    }
  });


  // 5️⃣ Anlık WhatsApp Business API & Push Story Paylaşım Bildirimi Gönder
  app.post('/api/v1/notifications/send-whatsapp-story', (req, res) => {
    const targetMember =
      members.find(
        (m) => m.user_id === req.body?.user_id || String(m.id) === String(req.body?.user_id)
      ) || members[0];
    if (!targetMember) {
      res.status(404).json({ status: 'error', message: 'Üye bulunamadı.' });
      return;
    }

    const orderAmount = Number(req.body?.order_amount) || 50000;
    const commissionAmount = Number(req.body?.commission_amount) || Math.round(orderAmount * 0.2);
    const buyerName = String(req.body?.buyer_name || 'Platin Klinik Bayi');

    const msg = `Tebrikler Sayın ${targetMember.full_name}! Ekibinizden ${orderAmount.toLocaleString(
      'tr-TR'
    )} $'lik yeni paket satışı gerçekleşti. Hesabınıza ${commissionAmount.toLocaleString(
      'tr-TR'
    )} $ Sponsor Primi tanımlandı.`;

    const notif = enqueueNotification({
      member: targetMember,
      channel: 'WHATSAPP',
      trigger_type: 'SPONSOR_COMMISSION_EARNED',
      order_amount: orderAmount,
      commission_amount: commissionAmount,
      buyer_name: buyerName,
      message: msg,
    });

    res.json({
      status: 'success',
      message: `📲 WhatsApp Business API & Push Bildirimi (${targetMember.phone}) gönderildi: "${msg}"`,
      notification: notif,
      state: buildStateResponse(),
    });
  });

  // ============================================================================
  // %20 VERGİ İADESİ (FATURA YÜKLEME & YÖNETİCİ ONAYI) VE CÜZDAN İLE ALIŞVERİŞ / YENİ BAYİ EKLEME ENDPOINT'LERİ
  // ============================================================================

  // Bayi Cihazdan Fatura Yükleyerek %20 Vergi İadesi Talebi Oluşturma Endpoint'i
  app.post('/api/v1/tax-refunds/upload-invoice', requireWithdrawalMember, async (req, res) => {
    try {
      const {
        withdrawal_id,
        invoice_no,
        tax_office_and_id,
        invoice_file_name,
        invoice_file_type,
        invoice_file_size,
        invoice_data_url,
      } = req.body || {};

      if (!invoice_data_url || !invoice_file_name) {
        res.status(400).json({
          status: 'error',
          message: 'Lütfen cihazınızdan geçerli bir fatura dosyası (PDF veya Görsel) seçerek yükleyiniz.',
        });
        return;
      }

      const member = members.find((m) => m.user_id === res.locals.memberUserId);
      if (!member) {
        res.status(404).json({ status: 'error', message: 'Bayi bulunamadı.' });
        return;
      }

      const linkedWithdrawal = withdrawal_id
        ? withdrawalRequests.find(
            (w) => String(w.id) === String(withdrawal_id) || String((w as any).db_id) === String(withdrawal_id)
          )
        : withdrawalRequests.find(
            (w) =>
              (w.user_id === member.id || w.external_user_id === member.user_id) &&
              w.tax_refund_status !== 'PENDING_ADMIN_APPROVAL' &&
              w.tax_refund_status !== 'APPROVED_CREDITED'
          );

      if (!linkedWithdrawal) {
        throw new Error('Vergi iadesi için geçerli bir çekim talebi seçilmelidir.');
      }
      if (linkedWithdrawal.user_id !== member.id && linkedWithdrawal.external_user_id !== member.user_id) {
        throw new Error('Çekim talebi seçilen bayiyle eşleşmiyor.');
      }
      if (linkedWithdrawal.status === 'REJECTED') {
        throw new Error('Reddedilmiş çekim için vergi iadesi talep edilemez.');
      }
      if (linkedWithdrawal.tax_refund_status === 'PENDING_ADMIN_APPROVAL' || linkedWithdrawal.tax_refund_status === 'APPROVED_CREDITED') {
        throw new Error('Bu çekim için vergi iadesi talebi zaten mevcut.');
      }

      const grossAmt = roundCurrency(linkedWithdrawal.gross_amount ?? linkedWithdrawal.amount);
      const taxAmt = roundCurrency(linkedWithdrawal.tax_deduction ?? grossAmt * WITHDRAWAL_TAX_RATE);
      const netAmt = roundCurrency(grossAmt - taxAmt);

      const invId = nextTaxRefundId++;
      const nowIso = new Date().toISOString();

      const newInvoice: TaxRefundInvoiceRecord = {
        id: invId,
        refund_code: `TAX-REF-${1000 + invId}`,
        withdrawal_id: linkedWithdrawal ? linkedWithdrawal.id : `WD-MAN-${invId}`,
        user_id: member.id,
        external_user_id: member.user_id,
        user_full_name: member.full_name,
        career_title: member.career_title,
        career_level: member.career_level,
        gross_withdrawal_amount: grossAmt,
        tax_deducted_amount: taxAmt,
        net_withdrawal_amount: netAmt,
        invoice_no: String(invoice_no || `FAT-${Date.now().toString().slice(-6)}`).trim(),
        tax_office_and_id: String(tax_office_and_id || member.city || 'Türkiye').trim(),
        invoice_file_name: String(invoice_file_name),
        invoice_file_type: String(invoice_file_type || 'application/octet-stream'),
        invoice_file_size: Number(invoice_file_size) || 0,
        invoice_data_url: String(invoice_data_url),
        iban: linkedWithdrawal?.bank_details?.iban || member.bank_details.iban || '',
        bank_name:
          linkedWithdrawal?.bank_details?.bank_name || member.bank_details.bank_name || 'Banka Hesabı',
        holder_name: member.full_name,
        status: 'PENDING_ADMIN_APPROVAL',
        requested_at: nowIso,
        processed_at: null,
        admin_note: 'Belge yüklendi; stopaj iadesi mali müşavir incelemesi ve doğrulanmış vergi kaydı bekliyor.',
      };

      taxRefundInvoices.unshift(newInvoice);

      if (linkedWithdrawal) {
        linkedWithdrawal.tax_refund_status = 'PENDING_ADMIN_APPROVAL';
        linkedWithdrawal.tax_refund_invoice_id = newInvoice.id;
        linkedWithdrawal.invoice_no = newInvoice.invoice_no;
        linkedWithdrawal.invoice_file_name = newInvoice.invoice_file_name;
        linkedWithdrawal.invoice_file_type = newInvoice.invoice_file_type;
        linkedWithdrawal.invoice_data_url = newInvoice.invoice_data_url;
      }

      res.status(201).json({
        status: 'success',
        message: `Faturanız (${newInvoice.invoice_file_name} · Fatura No: ${newInvoice.invoice_no}) inceleme kuyruğuna alındı. Stopaj iadesi mali müşavir incelemesi ve doğrulanmış vergi kaydı olmadan aktarılmayacaktır.`,
        invoice: newInvoice,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Fatura yüklenirken hata oluştu.',
      });
    }
  });

  // Vergi iadesi aktarımı mali müşavir incelemesi tamamlanana kadar kapalıdır.
  app.post('/api/v1/admin/tax-refunds/:id/decision', requireAdminJwt, async (req, res) => {
    try {
      const invId = Number(req.params.id);
      const { decision, admin_note } = req.body || {};
      if (decision !== 'APPROVED' && decision !== 'REJECTED') {
        throw new Error('Vergi iadesi kararı APPROVED veya REJECTED olmalıdır.');
      }
      if (decision === 'APPROVED') {
        return res.status(422).json({
          status: 'error',
          code: 'ACCOUNTANT_REVIEW_REQUIRED',
          message: 'Stopaj iadesi mali müşavir incelemesi ve doğrulanmış vergi kaydı olmadan aktarılamaz.',
        });
      }

      const result = await runInAtomicTransaction(() => {
        const inv = taxRefundInvoices.find((item) => item.id === invId);
        if (!inv) {
          throw new Error('Vergi iadesi fatura kaydı bulunamadı.');
        }
        if (inv.status !== 'PENDING_ADMIN_APPROVAL') {
          throw new Error('Bu vergi iadesi faturası daha önce işlenmiş.');
        }

        const member = members.find(
          (m) => m.id === inv.user_id || m.user_id === inv.external_user_id
        );
        const linkedWithdrawal = withdrawalRequests.find(
          (w) => String(w.id) === String(inv.withdrawal_id) || w.tax_refund_invoice_id === inv.id
        );
        if (decision === 'APPROVED' && !member) {
          throw new Error('Vergi iadesi alıcısı olan bayi bulunamadı.');
        }
        if (decision === 'APPROVED' && !linkedWithdrawal) {
          throw new Error('Vergi iadesi onayı için ilişkili çekim kaydı bulunmalıdır.');
        }
        if (decision === 'APPROVED' && linkedWithdrawal?.status === 'REJECTED') {
          throw new Error('Reddedilmiş çekim için vergi iadesi onaylanamaz.');
        }
        if (decision === 'APPROVED' && linkedWithdrawal && linkedWithdrawal.status !== 'APPROVED') {
          throw new Error('Bağlı çekim onaylanmadan vergi iadesi aktarılamaz.');
        }
        const nowIso = new Date().toISOString();

        if (decision === 'APPROVED') {
          inv.status = 'APPROVED_CREDITED';
          inv.processed_at = nowIso;
          inv.admin_note =
            admin_note ||
            `Yönetici tarafından fatura onaylandı; +$${inv.tax_deducted_amount.toFixed(2)} (%20 Vergi İadesi) Sistem Fonundan bayi hesabına aktarıldı.`;

          if (linkedWithdrawal) {
            linkedWithdrawal.tax_refund_status = 'APPROVED_CREDITED';
            linkedWithdrawal.admin_note = inv.admin_note;
          }

          // Sistem fonundan USD tutarını düş ve bayinin bölgesel USD cüzdanına aktar
          systemCareerFundBalance = Math.max(
            0,
            roundCurrency(systemCareerFundBalance - inv.tax_deducted_amount)
          );
          systemWallet.system_pool_balance = Math.max(
            0,
            roundCurrency(systemWallet.system_pool_balance - inv.tax_deducted_amount)
          );
          systemWallet.updated_at = nowIso;
          if (members[0]) {
            members[0].wallets.system_fund_balance = systemCareerFundBalance;
          }

          if (member) {
            creditMemberRegionalUsd(member, inv.tax_deducted_amount);
            commissionLogs.unshift({
              id: nextCommissionLogId++,
              order_id: inv.refund_code,
              source_user_id: 1,
              source_external_id: 'SYSTEM_TAX_REFUND',
              source_user_name: `Vergi İadesi Onayı (Fatura: ${inv.invoice_no})`,
              target_user_id: member.id,
              target_external_id: member.user_id,
              target_user_name: member.full_name,
              type: 'SYSTEM_POOL',
              commission_type: 'CAREER_POOL',
              depth_level: member.career_level,
              amount: inv.tax_deducted_amount,
              status: 'RELEASED',
              clawback_status: 'RELEASED_TO_BALANCE',
              released_at: nowIso,
              transfer_reason_code: 'PAID',
              created_at: nowIso,
            });
          }
        } else {
          inv.status = 'REJECTED';
          inv.processed_at = nowIso;
          inv.admin_note =
            admin_note || 'Fatura bilgileri eksik/hatalı olduğundan vergi iadesi talebi reddedildi.';
          if (linkedWithdrawal) {
            linkedWithdrawal.tax_refund_status = 'REJECTED';
          }
        }

        return { inv, member };
      });

      res.json({
        status: 'success',
        message:
          decision === 'APPROVED'
            ? `✅ ${result.inv.user_full_name} bayisinin faturası (${result.inv.invoice_no}) onaylandı! Kesilen +${result.inv.tax_deducted_amount.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} $ (%20 Vergi İadesi) Sistem Fonundan bayinin hesabına/cüzdanına anında aktarıldı.`
            : `❌ ${result.inv.user_full_name} bayisinin vergi iadesi faturası reddedildi.`,
        invoice: result.inv,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'error',
        message: err?.message || 'Vergi iadesi kararı uygulanamadı.',
      });
    }
  });

  app.post('/api/v1/wallet/purchase-package', requireWalletMember, async (req, res) => {
    try {
      const {
        payer_user_id,
        buyer_user_id,
        request_id,
        order_id,
        package_id,
        order_type = 'STANDARD_ORDER',
        note = 'Cüzdan Bakiyesi ile Paket Satın Alımı',
      } = req.body || {};
      const payerId = String(payer_user_id || '').trim();
      const buyerId = String(buyer_user_id || payerId).trim();
      const requestId = String(request_id || '').trim();
      const orderId = String(order_id || '').trim();
      if (!requestId || !orderId) {
        res.status(400).json({ status: 'error', code: 'REQUEST_ID_REQUIRED', message: 'Tekil cüzdan işlem kimliği zorunludur.' });
        return;
      }
      const payer = members.find((m) => m.user_id === payerId);
      const buyer = members.find((m) => m.user_id === buyerId);
      if (!payer || !buyer) {
        res.status(404).json({ status: 'error', code: 'MEMBER_NOT_FOUND', message: 'Ödeyen veya paketin tanımlanacağı bayi bulunamadı.' });
        return;
      }
      const isActivationPurchase = order_type === 'ACTIVATION';
      if (isActivationPurchase && payer.user_id !== buyer.user_id) {
        res.status(403).json({ status: 'error', code: 'ACTIVATION_SELF_PAYMENT_REQUIRED', message: 'Aktiflik yenileme bedeli yalnızca üyenin kendi bölgesel cüzdanından ödenebilir.' });
        return;
      }
      const normalizedPkg = isActivationPurchase ? null : normalizePackageId(String(package_id || ''));
      if (!isActivationPurchase && !normalizedPkg) {
        res.status(400).json({ status: 'error', code: 'INVALID_PACKAGE', message: 'Geçerli bir paket seçiniz.' });
        return;
      }
      const packageId = normalizedPkg ?? 'ACTIVATION';
      const pkgDef = normalizedPkg ? PACKAGES[normalizedPkg] : null;
      const productName = pkgDef ? pkgDef.name : '30 Günlük Süre Uzatma Paketi';
      const sessionCredits = pkgDef ? pkgDef.sessionCredits : 0;
      const cost = roundCurrency(
        normalizedPkg
          ? getPackagePriceForRegion(PACKAGES[normalizedPkg].defaultPrice, resolveMemberRegion(buyer.country_code))
          : getActivationOrderAmount(buyer.user_id)
      );
      const isDealerRegistration = order_type === 'DEALER_REGISTRATION';
      const activityOrderType = isActivationPurchase
        ? 'ACTIVATION'
        : isDealerRegistration
          ? 'DEALER_REGISTRATION'
          : order_type === 'ACTIVITY_RENEWAL'
            ? 'ACTIVITY_RENEWAL'
            : 'STANDARD_ORDER';

      const result = await runInAtomicTransaction(async () => {
        const rollbackState = captureRollbackState();
        try {
          if (walletTransactions.some((entry) => entry.request_id === requestId)) {
            const error: any = new Error('Bu cüzdan isteği daha önce işlendi.');
            error.statusCode = 409;
            error.code = 'DUPLICATE_WALLET_REQUEST';
            throw error;
          }

          return await withTransaction(async (client) => {
            await client.query(
              'SELECT user_id FROM users WHERE user_id = ANY($1::text[]) ORDER BY user_id FOR UPDATE',
              [[payer.user_id, buyer.user_id]]
            );
            const walletRequestKey = `WALLET_ORDER:${requestId}`;
            const walletRequest = await client.query(
              `INSERT INTO idempotency_keys (request_id, scope, user_id, response_payload)
               VALUES ($1, 'WALLET_ORDER', $2, $3::jsonb)
               ON CONFLICT (request_id) DO NOTHING
               RETURNING request_id`,
              [walletRequestKey, payer.user_id, JSON.stringify({ order_id: orderId, buyer_user_id: buyer.user_id })]
            );
            if (!walletRequest.rows.length) {
              const error: any = new Error('Bu cüzdan isteği daha önce işlendi.');
              error.statusCode = 409;
              error.code = 'DUPLICATE_WALLET_REQUEST';
              throw error;
            }
            const walletResult = await client.query(
              'SELECT balance, wallet_data FROM wallets WHERE user_id = $1 FOR UPDATE',
              [payer.user_id]
            );
            if (!walletResult.rows.length) {
              const error: any = new Error('Ödeyen bayi cüzdanı bulunamadı.');
              error.statusCode = 404;
              throw error;
            }
            const walletData = walletResult.rows[0].wallet_data && typeof walletResult.rows[0].wallet_data === 'object'
              ? walletResult.rows[0].wallet_data
              : {};
            const region = resolveMemberRegion(payer.country_code);
            const regionKey = getRegionWalletKey(region);
            const storedBalance = Number(walletData[regionKey]);
            payer.wallets[regionKey] = Number.isFinite(storedBalance)
              ? storedBalance
              : region === 'DOMESTIC' ? Number(walletResult.rows[0].balance) || 0 : 0;
            const balanceBefore = getMemberRegionalUsdBalance(payer);

            const approvedContracts = new Set(['DISTANCE_SALES', 'PRE_INFORMATION', 'MLM_TERMS', 'KVKK']);
            userContractApprovals.forEach((approval) => {
              if (
                approval.order_id === orderId &&
                approval.user_id === buyer.user_id &&
                Math.round(Number(approval.order_amount) * 100) === Math.round(cost * 100) &&
                Boolean(approval.product_summary)
              ) approvedContracts.delete(approval.contract_type);
            });
            if (approvedContracts.size) {
              const error: any = new Error('Sipariş için zorunlu sözleşme onayları kaydedilmemiş.');
              error.statusCode = 400;
              error.code = 'CONTRACT_APPROVALS_MISSING';
              throw error;
            }
            if (balanceBefore < cost) {
              const error: any = new Error(`Çekilebilir cüzdan bakiyeniz yetersiz. Mevcut: $${balanceBefore.toFixed(2)}; gereken: $${cost.toFixed(2)}.`);
              error.statusCode = 422;
              error.code = 'INSUFFICIENT_WALLET_BALANCE';
              throw error;
            }
            if (isDealerRegistration) {
              const registrationEvent = accountingEvents.find(
                (event) => event.source_event_id === orderId &&
                  event.event_type === 'DEALER_REGISTRATION_PURCHASE' &&
                  event.event_data.user_id === buyer.user_id
              );
              if (
                payer.user_id === buyer.user_id ||
                buyer.sponsor_id !== payer.user_id ||
                !buyer.is_locked ||
                buyer.is_active ||
                !registrationEvent ||
                !orderId.startsWith('ORD-KAYIT-')
              ) {
                const error: any = new Error('Sponsor cüzdanı yalnızca kendi referansıyla oluşturulan bekleyen bayi kaydını ödeyebilir.');
                error.statusCode = 403;
                error.code = 'INVALID_DEALER_REGISTRATION';
                throw error;
              }
            } else if (payer.is_locked || buyer.is_locked) {
              const error: any = new Error('Kilitli bayi hesabı cüzdan alışverişi yapamaz.');
              error.statusCode = 403;
              error.code = 'MEMBER_LOCKED';
              throw error;
            }

            const nowIso = new Date().toISOString();
            const tx = processOrderCommission({
              user_id: buyer.user_id,
              order_id: orderId,
              order_amount: cost,
              package_id: packageId,
              order_type: activityOrderType,
              payment_method: 'WALLET_BALANCE',
              timestamp: nowIso,
            });
            if (isDealerRegistration && normalizedPkg) {
              upsertDealerInvoiceDraft({
                orderId,
                member: buyer,
                amount: cost,
                packageId: normalizedPkg,
                isPaymentConfirmed: true,
                createdAt: buyer.joined_at,
              });
            }
            debitMemberRegionalUsd(payer, cost);

            const walletTransaction: WalletTransactionRecord = {
              id: nextWalletTransactionId++,
              transaction_id: `WLT-${randomBytes(10).toString('hex').toUpperCase()}`,
              user_id: payer.id,
              external_user_id: payer.user_id,
              user_full_name: payer.full_name,
              transaction_type: activityOrderType === 'STANDARD_ORDER' ? 'CREDIT_PURCHASE_WALLET' : 'PACKAGE_PURCHASE_WALLET',
              request_id: requestId,
              direction: 'DEBIT',
              amount: cost,
              balance_before: balanceBefore,
              balance_after: getMemberRegionalUsdBalance(payer),
              order_id: orderId,
              related_user_id: buyer.user_id,
              package_id: packageId,
              description: pkgDef
                ? `${note} · ${productName} · +${sessionCredits} seans kredisi`
                : `${note} · ${productName} · $${cost.toFixed(2)} · aktiflik +${ACTIVITY_PERIOD_DAYS} gün`,
              status: 'COMPLETED',
              created_at: nowIso,
            };
            walletTransactions.unshift(walletTransaction);

            const p2pRecord: P2PTransferRecord = {
              id: nextP2PTransferId++,
              tx_code: `WLT-BUY-${randomBytes(5).toString('hex').toUpperCase()}`,
              from_user_id: payer.id,
              from_external_id: payer.user_id,
              from_user_name: payer.full_name,
              to_user_id: buyer.id,
              to_external_id: buyer.user_id,
              to_user_name: buyer.full_name,
              amount: cost,
              transfer_type: 'DIRECT_PACKAGE_ACTIVATION',
              package_id: packageId,
              voucher_code: null,
              note: pkgDef
                ? `${note} (${productName} · +${sessionCredits} Seans Kredisi)`
                : `${note} (${productName} · $${cost.toFixed(2)})`,
              status: 'COMPLETED',
              created_at: nowIso,
            };
            p2pTransfers.unshift(p2pRecord);

            if (Number(tx.session_credits_added) > 0) {
              const credit = await applyResellerCreditAdjustment(
                client,
                buyer.user_id,
                { delta: Number(tx.session_credits_added) },
                `WALLET_ORDER:${requestId}`
              );
              if (!credit.success) throw new Error(credit.message);
              buyer.session_credits = credit.remainingCredits;
              creditsOwnedByServer.add(buyer.user_id);
            }
            await persistApplicationState(client);
            return { tx, p2pRecord, walletTransaction, buyer };
          });
        } catch (error) {
          applyPersistentState(rollbackState);
          throw error;
        }
      });

      res.status(201).json({
        status: 'success',
        message: pkgDef
          ? `${payer.full_name} cüzdanından ${cost.toLocaleString('tr-TR')} $ düşüldü; ${result.buyer.full_name} hesabına ${productName} tanımlandı (+${result.tx.session_credits_added} seans kredisi).`
          : `${payer.full_name} cüzdanından ${cost.toLocaleString('tr-TR')} $ düşüldü; ${result.buyer.full_name} hesabının aktifliği ${ACTIVITY_PERIOD_DAYS} gün uzatıldı (${productName}).`,
        transaction: result.tx,
        wallet_transaction: result.walletTransaction,
        transfer: result.p2pRecord,
        buyer: result.buyer,
        totalCredits: result.buyer.session_credits,
        member_token: isDealerRegistration ? issueMemberToken(result.buyer.user_id) : undefined,
        state: buildStateResponse(),
      });
    } catch (err: any) {
      res.status(err?.statusCode || 400).json({
        status: 'error',
        code: err?.code || 'WALLET_PURCHASE_FAILED',
        message: err?.message || 'Cüzdan ile paket/kredi alımı sırasında hata oluştu.',
      });
    }
  });





  // ============================================================================
  // BANKA DENETİMİ, SANAL POS ADAPTER VE YASAL UYUM (user_contract_approvals)
  // ============================================================================
  interface UserContractApprovalRow {
    id: number;
    consent_nonce: string;
    user_id: string;
    user_name: string;
    order_id: string;
    contract_type: 'DISTANCE_SALES' | 'PRE_INFORMATION' | 'MLM_TERMS' | 'KVKK';
    version: string;
    order_amount: number;
    product_summary: string;
    ip_address: string;
    approved_at: string;
  }

  const userContractApprovals: UserContractApprovalRow[] = [];
  const storedContractApprovals = await pgQuery('SELECT * FROM user_contract_approvals ORDER BY id DESC');
  userContractApprovals.push(...(storedContractApprovals?.rows || []).map((row: any) => ({
    ...row,
    order_amount: Number(row.order_amount),
    approved_at: new Date(row.approved_at).toISOString(),
  })));
  let nextContractApprovalId = userContractApprovals.reduce((max, row) => Math.max(max, row.id), 0) + 1;

  interface PaymentLogRecord {
    id: number;
    merchant_oid: string;
    stage: 'INITIATE' | '3DS_CALLBACK';
    provider: string;
    user_id: string;
    request: Record<string, unknown>;
    response_status: 'SUCCESS' | 'FAILED';
    response_code: string | null;
    response_message: string | null;
    transaction_id?: string | null;
    ip_address: string;
    timestamp: string;
  }

  const paymentLogs: PaymentLogRecord[] = [];
  let nextPaymentLogId = 1;
  const finalizedMerchantOids = new Set<string>();
  const completedPayments = new Map<string, {
    transaction_id: string;
    order_id: string;
    user_id: string;
    amount: number;
    consumed: boolean;
  }>();

  const getRequestIp = (req: express.Request): string =>
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.socket.remoteAddress ||
    'unknown';

  const appendPaymentLog = (entry: Omit<PaymentLogRecord, 'id' | 'timestamp'>) => {
    paymentLogs.push({ id: nextPaymentLogId++, timestamp: new Date().toISOString(), ...entry });
  };

  const paymentErrorCode = (err: unknown): string =>
    err instanceof PaymentProviderError ? err.code : 'PROVIDER_ERROR';

  const paymentProviderName = (): string => process.env.PAYMENT_PROVIDER || 'SANDBOX_TEST_POS';
  const sandboxPaymentsEnabled = () => process.env.NODE_ENV !== 'production';

  app.get('/api/v1/payments/regional-prices', (req, res) => {
    const userId = String(req.query.user_id || '').trim();
    const requestedIds = String(req.query.package_ids || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    if (!userId || requestedIds.length === 0) {
      res.status(400).json({ status: 'error', message: 'Kullanıcı ve paket bilgileri zorunludur.' });
      return;
    }
    const prices: Record<string, number> = {};
    for (const rawId of requestedIds) {
      const packageId = normalizePackageId(rawId);
      if (packageId) prices[rawId] = getPackageOrderAmount(userId, packageId);
    }
    const member = members.find((m) => m.user_id === userId);
    res.json({ status: 'success', region: resolveMemberRegion(member?.country_code), prices });
  });

  app.post('/api/v1/payments/vpos/initiate', async (req, res) => {
    if (!sandboxPaymentsEnabled()) {
      res.status(503).json({ status: 'error', message: 'Sandbox POS üretim ortamında kapalıdır.' });
      return;
    }
    const body = req.body || {};
    const amount = Number(body.amount);
    const userId = String(body.user_id || '').trim();
    const orderId = String(body.order_id || '').trim();
    const merchantOid = `AURA-${Date.now().toString(36).toUpperCase()}-${randomBytes(8).toString('hex').toUpperCase()}`;
    const ip = getRequestIp(req);
    const card = body.card_details || {};
    const requestLog = {
      order_id: orderId,
      amount,
      card_last4: String(card.cardNumber || '').replace(/\D/g, '').slice(-4),
    };

    try {
      if (!userId || !orderId) {
        throw new PaymentProviderError('Kullanıcı ve sipariş bilgileri zorunludur.', 'INVALID_PAYMENT_CONTEXT');
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new PaymentProviderError('Tutar pozitif bir sayı olmalıdır.', 'INVALID_AMOUNT');
      }
      const expectedTotal = getPackageItemsTotal(userId, body.package_items);
      if (expectedTotal === null || Math.round(expectedTotal * 100) !== Math.round(amount * 100)) {
        throw new PaymentProviderError(
          'Ödeme tutarı sepetteki paketlerin bölgesel sunucu fiyatıyla eşleşmiyor.',
          'PACKAGE_AMOUNT_MISMATCH'
        );
      }
      const result = await createPaymentProvider().initiate({
        merchantOid,
        orderId,
        userId,
        amount,
        card,
      });
      appendPaymentLog({
        merchant_oid: merchantOid,
        stage: 'INITIATE',
        provider: result.provider,
        user_id: userId,
        request: requestLog,
        response_status: 'SUCCESS',
        response_code: null,
        response_message: '3D Secure doğrulaması bekleniyor',
        ip_address: ip,
      });
      res.json({
        status: 'success',
        merchant_oid: result.merchantOid,
        order_id: orderId,
        user_id: userId,
        requires_3ds: true,
        masked_card: result.maskedCard,
        provider: result.provider,
      });
    } catch (err: any) {
      const code = paymentErrorCode(err);
      appendPaymentLog({
        merchant_oid: merchantOid,
        stage: 'INITIATE',
        provider: paymentProviderName(),
        user_id: userId,
        request: requestLog,
        response_status: 'FAILED',
        response_code: code,
        response_message: err?.message || 'Sanal POS başlatılamadı.',
        ip_address: ip,
      });
      res.status(400).json({
        status: 'error',
        merchant_oid: merchantOid,
        error_code: code,
        message: err?.message || 'Sanal POS başlatılamadı.',
      });
    }
  });

  app.post('/api/v1/payments/vpos/callback', async (req, res) => {
    if (!sandboxPaymentsEnabled()) {
      res.status(503).json({ status: 'error', message: 'Sandbox 3DS üretim ortamında kapalıdır.' });
      return;
    }
    const body = req.body || {};
    const merchantOid = String(body.merchant_oid || '').trim();
    const userId = String(body.user_id || '').trim();
    const ip = getRequestIp(req);
    const provider = paymentProviderName();

    if (!merchantOid || finalizedMerchantOids.has(merchantOid)) {
      appendPaymentLog({
        merchant_oid: merchantOid,
        stage: '3DS_CALLBACK',
        provider,
        user_id: userId,
        request: {},
        response_status: 'FAILED',
        response_code: 'DUPLICATE_OR_MISSING_OID',
        response_message: 'Geçersiz veya daha önce sonuçlanmış işlem.',
        ip_address: ip,
      });
      res.status(409).json({
        status: 'error',
        merchant_oid: merchantOid,
        error_code: 'DUPLICATE_OR_MISSING_OID',
        message: 'Geçersiz veya daha önce sonuçlanmış işlem.',
      });
      return;
    }

    try {
      const result = await createPaymentProvider().complete3ds(
        merchantOid,
        String(body.sms_code || ''),
        userId
      );
      finalizedMerchantOids.add(merchantOid);
      if (result.success) {
        completedPayments.set(merchantOid, {
          transaction_id: result.transactionId,
          order_id: result.orderId,
          user_id: result.userId,
          amount: result.amount,
          consumed: false,
        });
      }
      appendPaymentLog({
        merchant_oid: merchantOid,
        stage: '3DS_CALLBACK',
        provider: result.provider,
        user_id: userId,
        request: { amount: result.amount, masked_card: result.maskedCard },
        response_status: result.success ? 'SUCCESS' : 'FAILED',
        response_code: result.errorCode,
        response_message: result.errorMessage || 'İşlem onaylandı',
        transaction_id: result.transactionId,
        ip_address: ip,
      });
      if (!result.success) {
        res.status(402).json({
          status: 'error',
          merchant_oid: merchantOid,
          error_code: result.errorCode,
          message: result.errorMessage,
        });
        return;
      }
      res.json({
        status: 'success',
        merchant_oid: merchantOid,
        transaction_id: result.transactionId,
        order_id: result.orderId,
        user_id: result.userId,
        charged_amount: result.amount,
        masked_card: result.maskedCard,
        provider: result.provider,
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      const code = paymentErrorCode(err);
      appendPaymentLog({
        merchant_oid: merchantOid,
        stage: '3DS_CALLBACK',
        provider,
        user_id: userId,
        request: {},
        response_status: 'FAILED',
        response_code: code,
        response_message: err?.message || '3D Secure doğrulaması başarısız.',
        ip_address: ip,
      });
      res.status(400).json({
        status: 'error',
        merchant_oid: merchantOid,
        error_code: code,
        message: err?.message || '3D Secure doğrulaması başarısız.',
      });
    }
  });

  app.get('/api/v1/payments/vpos/logs', requireAdminJwt, (_req, res) => {
    res.json({ status: 'success', logs: paymentLogs.slice(-500) });
  });

  app.post('/api/v1/compliance/contract-approvals', async (req, res) => {
    const { user_id, user_name, order_id, order_amount, product_summary, version, contracts, consent_id } = req.body || {};
    const authorization = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice('Bearer '.length).trim()
      : '';
    const registrationConsent = verifyRegistrationConsentToken(authorization);
    const authenticatedUserId = registrationConsent ? null : verifyMemberToken(authorization);
    const normalizedUserId = String(user_id || '').trim();
    const normalizedOrderId = String(order_id || '').trim();
    const normalizedVersion = String(version || '').trim();
    const normalizedSummary = String(product_summary || '').trim();
    const amount = Number(order_amount);
    const requiredContracts: UserContractApprovalRow['contract_type'][] = [
      'PRE_INFORMATION', 'DISTANCE_SALES', 'MLM_TERMS', 'KVKK',
    ];
    const contractList = Array.isArray(contracts) ? contracts : [];
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';

    if ((!registrationConsent && authenticatedUserId !== normalizedUserId) || !normalizedUserId || !normalizedOrderId) {
      return res.status(401).json({ status: 'error', message: 'Sözleşme onayı için ilgili üyeye ait doğrulanmış oturum gerekir.' });
    }
    if (registrationConsent && (registrationConsent.userId !== normalizedUserId || registrationConsent.orderId !== normalizedOrderId)) {
      return res.status(401).json({ status: 'error', message: 'Kayıt onay oturumu bu üyeye veya siparişe ait değil.' });
    }
    if (!Number.isFinite(amount) || amount <= 0 || !normalizedSummary || normalizedVersion !== 'v2.2' ||
      contractList.length !== requiredContracts.length || new Set(contractList).size !== requiredContracts.length ||
      requiredContracts.some((type) => !contractList.includes(type))) {
      return res.status(400).json({ status: 'error', message: 'Sipariş tutarı, ürün özeti ve zorunlu sözleşmeler eksiksiz olmalıdır.' });
    }

    const member = members.find((entry) => entry.user_id === normalizedUserId);
    if (!member) return res.status(404).json({ status: 'error', message: 'Sözleşme sahibi üye bulunamadı.' });
    if (registrationConsent) {
      const orderResult = await pgQuery(
        "SELECT user_id, amount, status FROM orders_log WHERE order_id = $1 AND user_id = $2 LIMIT 1",
        [normalizedOrderId, normalizedUserId]
      );
      const pendingOrder = orderResult?.rows[0];
      if (!pendingOrder || pendingOrder.status !== 'PENDING' || Math.round(Number(pendingOrder.amount) * 100) !== Math.round(amount * 100)) {
        return res.status(409).json({ status: 'error', message: 'Kayıt siparişi kullanıcı veya tutar ile eşleşmiyor.' });
      }
    }

    const consentNonce = registrationConsent?.nonce || String(consent_id || '').trim();
    if (!consentNonce) return res.status(400).json({ status: 'error', message: 'Tekil onay kimliği zorunludur.' });
    const existing = await pgQuery('SELECT * FROM user_contract_approvals WHERE consent_nonce = $1 ORDER BY id', [consentNonce]);
    if (existing?.rows.length) {
      const existingRows = existing.rows.map((row: any) => ({
        ...row,
        order_amount: Number(row.order_amount),
        approved_at: new Date(row.approved_at).toISOString(),
      })) as UserContractApprovalRow[];
      const matches = existingRows.length === requiredContracts.length && existingRows.every((row) =>
        row.user_id === normalizedUserId && row.order_id === normalizedOrderId &&
        row.order_amount === amount && row.product_summary === normalizedSummary && row.version === normalizedVersion
      );
      return matches
        ? res.status(200).json({ status: 'success', approvals: existingRows })
        : res.status(409).json({ status: 'error', message: 'Bu onay kimliği başka bir sözleşme kaydı için kullanılmış.' });
    }

    const nowIso = new Date().toISOString();
    const createdRows: UserContractApprovalRow[] = requiredContracts.map((contract_type) => ({
      id: 0,
      consent_nonce: consentNonce,
      user_id: normalizedUserId,
      user_name: String(user_name || member.full_name),
      order_id: normalizedOrderId,
      contract_type,
      version: normalizedVersion,
      order_amount: amount,
      product_summary: normalizedSummary,
      ip_address: clientIp,
      approved_at: nowIso,
    }));
    const rollbackState = captureRollbackState();
    try {
      await withTransaction(async (client) => {
        for (const row of createdRows) {
          const inserted = await client.query(
            `INSERT INTO user_contract_approvals (consent_nonce, user_id, user_name, order_id, contract_type, version, order_amount, product_summary, ip_address, approved_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
            [row.consent_nonce, row.user_id, row.user_name, row.order_id, row.contract_type, row.version, row.order_amount, row.product_summary, row.ip_address, row.approved_at]
          );
          row.id = Number(inserted.rows[0].id);
        }
        member.kvkk_approved_at = nowIso;
        member.contract_version = normalizedVersion;
        member.last_login_ip = clientIp;
        await persistApplicationState(client);
      });
      userContractApprovals.unshift(...createdRows);
      res.locals.applicationStatePersisted = true;
      return res.status(201).json({ status: 'success', approvals: createdRows });
    } catch (error: any) {
      applyPersistentState(rollbackState);
      if (error?.code === '23505') {
        return res.status(409).json({ status: 'error', message: 'Bu sözleşme onay oturumu daha önce kullanılmış.' });
      }
      logDatabaseError('contract-approval', error);
      return res.status(503).json({ status: 'error', code: 'CONTRACT_APPROVAL_WRITE_FAILED', message: 'Sözleşme onayları veritabanına kaydedilemedi.' });
    }
  });

  app.get('/api/v1/compliance/contract-approvals', requireAdminJwt, (_req, res) => {
    res.json({
      status: 'success',
      approvals: userContractApprovals.slice(0, 200),
    });
  });

  app.post('/api/v1/simulation/full-career-journey', requireAdminJwt, (_req, res) => {
    // Live production mode: Maintain clean state
    resetToCleanSlate(true);
    res.json({
      status: 'success',
      message: 'Canlı üretim ortamı: Sistem temiz ve gerçek bayi siparişlerine hazır.',
      state: buildStateResponse(),
    });
  });

  app.post('/api/v1/reset', requireAdminJwt, async (_req, res) => {
    try {
      await runInAtomicTransaction(async () => {
        await statePersistPromise;
        resetToCleanSlate(true);
        await persistFactoryReset();
      });
      res.json({
        status: 'success',
        message: 'Fabrika sıfırlaması tamamlandı. Yönetici, muhasebe hesapları ve SYSTEM_POOL korundu; diğer üyeler ve işlem kayıtları kalıcı olarak temizlendi.',
        state: buildStateResponse(),
      });
    } catch (error: any) {
      try {
        await hydrateApplicationState();
        await hydrateStateFromPostgres();
      } catch (restoreError: any) {
        console.error('[Factory reset rollback hydration error]:', restoreError.message);
      }
      console.error('[Factory reset error]:', error);
      res.status(500).json({
        status: 'error',
        message: 'Sıfırlama tamamlanamadı; veritabanı işlemi geri alındı.',
      });
    }
  });

  app.post('/api/v1/admin/reset-metrics', requireAdminJwt, (_req, res) => {
    transactions = [];
    ordersLog = [];
    commissionLogs = [];
    withdrawalRequests = [];
    poolDistributions = [];
    systemCareerFundBalance = 0;
    systemCareerFundCumulative = 0;
    systemWallet.system_pool_balance = 0;
    systemWallet.unclaimed_pool_balance = 0;
    members.forEach((m) => {
      m.wallets.wallet_domestic_usd = 0;
      m.wallets.wallet_international_usd = 0;
      m.wallets.sponsor_wallet = 0;
      m.wallets.monoline_wallet = 0;
      m.wallets.career_pool_wallet = 0;
      m.wallets.infinity_wallet = 0;
      m.wallets.matching_wallet = 0;
      m.wallets.total_earnings = 0;
      m.wallets.total_withdrawn = 0;
      m.wallets.pending_domestic_usd = 0;
      m.wallets.pending_international_usd = 0;
      m.personal_volume = 0;
      m.group_volume = 0;
      if (m.user_id !== 'USR-ADMIN') {
        m.session_credits = 0;
      }
    });
    res.json({
      status: 'success',
      message: 'Tüm havuz, satış hacmi ve komisyon sayaçları başarıyla sıfırlandı.',
      state: buildStateResponse(),
    });
  });

  app.get('/api/v1/admin/export-data', requireAdminJwt, (_req, res) => {
    res.json({
      status: 'success',
      timestamp: new Date().toISOString(),
      version: '2.2.0',
      data: {
        members,
        transactions,
        commissionLogs,
        ordersLog,
        systemWallet,
        distributionParams,
        careerTiers,
        withdrawalRequests,

        v2ArchitectureConfig,
        taxRefundInvoices,
        userRewardsLog,
        notificationOutbox,
        fomoCountdownAlerts,
        p2pTransfers,
        activationVouchers,
        fraudAlerts,
        cronLogs,
        poolDistributions,
        systemCareerFundBalance,
        systemCareerFundCumulative,
        webhookLogs: webhookLogs.slice(0, 100),
        usdTryRate,
        usdTryRateUpdatedAt,
        usdTryRateUpdatedBy,
        adminAuditLogs,
      },
    });
  });

  app.post('/api/v1/admin/restore-data', requireAdminJwt, (req, res) => {
    try {
      const payload = req.body?.data || req.body;
      if (!payload) {
        res.status(400).json({ status: 'error', message: 'Geçersiz veri paketi.' });
        return;
      }
      if (Array.isArray(payload.members) && payload.members.length > 0) {
        members = payload.members;
      }
      if (Array.isArray(payload.transactions)) {
        transactions = payload.transactions;
      }
      if (Array.isArray(payload.commissionLogs)) {
        commissionLogs = payload.commissionLogs;
      }
      if (Array.isArray(payload.ordersLog)) {
        ordersLog = payload.ordersLog;
      }
      if (payload.systemWallet) {
        systemWallet = payload.systemWallet;
      }
      if (payload.distributionParams) {
        applyDistributionParams({
          ...payload.distributionParams,
          system_fund_percent: SYSTEM_FUND_PERCENT,
          direct_sponsor_percent: DIRECT_SPONSOR_PERCENT,
          monoline_total_percent: 25,
          depth_percentages: [...MONOLINE_DEPTH_PERCENTAGES],
        });
      }
      if (payload.careerTiers) {
        careerTiers = payload.careerTiers;
      }
      if (payload.v2ArchitectureConfig) {
        applyV2ArchitectureConfig(payload.v2ArchitectureConfig);
      }
      if (Array.isArray(payload.adminAuditLogs)) {
        adminAuditLogs = payload.adminAuditLogs;
        nextAdminAuditLogId = adminAuditLogs.reduce((max, log) => Math.max(max, log.id), 0) + 1;
      }
      if (Array.isArray(payload.taxRefundInvoices)) {
        taxRefundInvoices = payload.taxRefundInvoices;
      }
      if (Array.isArray(payload.userRewardsLog)) {
        userRewardsLog = payload.userRewardsLog;
      }
      if (Array.isArray(payload.notificationOutbox)) {
        notificationOutbox = payload.notificationOutbox;
      }
      if (Array.isArray(payload.fomoCountdownAlerts)) {
        fomoCountdownAlerts = payload.fomoCountdownAlerts;
      }
      if (Array.isArray(payload.p2pTransfers)) {
        p2pTransfers = payload.p2pTransfers;
      }
      if (Array.isArray(payload.activationVouchers)) {
        activationVouchers = payload.activationVouchers;
      }
      if (Array.isArray(payload.fraudAlerts)) {
        fraudAlerts = payload.fraudAlerts;
      }
      if (Array.isArray(payload.cronLogs)) {
        cronLogs = payload.cronLogs;
      }
      if (Array.isArray(payload.poolDistributions)) {
        poolDistributions = payload.poolDistributions;
      }
      if (typeof payload.systemCareerFundBalance === 'number') {
        systemCareerFundBalance = payload.systemCareerFundBalance;
      }
      if (typeof payload.systemCareerFundCumulative === 'number') {
        systemCareerFundCumulative = payload.systemCareerFundCumulative;
      }
      if (Array.isArray(payload.withdrawalRequests)) {
        withdrawalRequests = payload.withdrawalRequests;
      }
      recalculateAllCareers('RESTORE_DATA');
      res.json({
        status: 'success',
        message: 'Tüm veriler başarıyla yüklendi ve sisteme anında entegre edildi.',
        state: buildStateResponse(),
      });
    } catch (e: any) {
      res.status(500).json({ status: 'error', message: e?.message || 'Veri geri yüklenirken hata oluştu.' });
    }
  });

  
  // ============================================================================
  // AKILLI MUHASEBE & VERGİSYNC REST API ENDPOINTLERİ
  // ============================================================================

  // 1. AI Mali Müşavir Soru-Cevap & Raporlama API
  app.post('/api/ai/advisor', async (req, res) => {
    try {
      const { question, financialSnapshot } = req.body;
      const systemInstruction = `Sen Türkiye Cumhuriyeti vergi mevzuatına (3065 Sayılı KDV Kanunu, 193 Sayılı Gelir Vergisi Kanunu, 213 Sayılı Vergi Usul Kanunu, 5520 Sayılı Kurumlar Vergisi Kanunu ve GİB e-Belge standartları) son derece hakim, kıdemli bir Yeminli Mali Müşavir ve Finansal Danışmansın.`;
      const promptText = question || 'Şirketimizin mevcut mali verilerini değerlendir, KDV iadesi, stopaj likiditesi ve dönem sonu vergi optimizasyonu için en kritik 3 stratejik tavsiyeyi ver.';
      let responseText = '';
      if (apiKey) {
        try {
          const timeoutPromise = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('AI response timeout')), 7000)
          );
          const geminiCall = ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: promptText,
            config: {
              systemInstruction: systemInstruction,
              temperature: 0.7,
            },
          });
          const response: any = await Promise.race([geminiCall, timeoutPromise]);
          responseText = response.text || '';
        } catch (geminiError: any) {
          console.warn('Gemini API call returned fallback advice:', geminiError?.message);
          responseText = generateFallbackAdvice(promptText, financialSnapshot);
        }
      } else {
        responseText = generateFallbackAdvice(promptText, financialSnapshot);
      }
      res.json({
        success: true,
        advice: responseText,
        timestamp: new Date().toISOString(),
      });
    } catch (error: any) {
      console.error('Advisor error:', error);
      res.status(500).json({ error: error.message || 'Mali danışman analizi sırasında hata oluştu.' });
    }
  });

  // 2. Sesli Asistan (AI Voice Copilot - Sade Türkçe Modu) API
  app.post('/api/ai/copilot', async (req, res) => {
    try {
      const { transcript, currentTab, financialSnapshot, lang = 'tr' } = req.body;
      const userQuery = transcript || 'Genel durumumuz nasıl, bana sade bir dille özetler misin?';
      let plainSpokenText = '';
      let targetTab: string | undefined;
      if (apiKey) {
        try {
          const timeoutPromise = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Copilot response timeout')), 6500)
          );
          const geminiCall = ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: userQuery,
            config: {
              systemInstruction: 'Sen muhasebe ve finans terimlerine tamamen yabancı olan bir işletmecinin yanında oturan, son derece nazik, sabırlı ve bilge bir Sesli Finans Akıl Hocasısın. Günlük sade halk dili kullan.',
              temperature: 0.7,
            },
          });
          const response: any = await Promise.race([geminiCall, timeoutPromise]);
          plainSpokenText = response.text || '';
        } catch (e: any) {
          plainSpokenText = generatePlainFallbackText(userQuery, financialSnapshot, lang);
        }
      } else {
        plainSpokenText = generatePlainFallbackText(userQuery, financialSnapshot, lang);
      }
      targetTab = detectTargetTab(userQuery);
      res.json({
        success: true,
        spokenText: plainSpokenText,
        targetTab,
        timestamp: new Date().toISOString(),
      });
    } catch (error: any) {
      console.error('Copilot error:', error);
      res.status(500).json({ error: error.message || 'Sesli asistan servisi hatası.' });
    }
  });

  // 3. Canlı Döviz Kurları (Real-time Live Exchange Rates API)
  app.get('/api/exchange-rates/live', async (_req, res) => {
    const data = await fetchLiveRatesFromInternet();
    res.json({
      success: true,
      ...data,
    });
  });

  // 4. TCMB Güncel Döviz Kurları API
  app.get('/api/tcmb/rates', async (_req, res) => {
    const data = await fetchLiveRatesFromInternet();
    const usd = data.rates.USD;
    const eur = data.rates.EUR;
    const gbp = data.rates.GBP;
    res.json({
      date: new Date().toISOString().split('T')[0],
      source: data.source,
      provider: data.provider,
      lastUpdated: data.lastUpdated,
      rates: {
        USD: { buying: Number((usd * 0.9985).toFixed(4)), selling: Number((usd * 1.0015).toFixed(4)) },
        EUR: { buying: Number((eur * 0.9985).toFixed(4)), selling: Number((eur * 1.0015).toFixed(4)) },
        GBP: { buying: Number((gbp * 0.9985).toFixed(4)), selling: Number((gbp * 1.0015).toFixed(4)) },
      },
      raw: data.rates,
      isLive: true,
    });
  });

  // 5. Muhasebe Entegrasyonu Sağlık & Canlı Durum Kontrolü
  app.get('/api/v1/integrations/accounting/health', (_req, res) => {
    res.json({
      status: 'READY',
      canonical_accounting_system: 'AKN_VERGISYNC_SMART_ACCOUNTING',
      monoline_members_count: members.length,
      monoline_orders_count: ordersLog.length,
      monoline_transactions_count: transactions.length,
      double_entry_ledger_enabled: true,
      currency_policy: 'HISTORICAL_SNAPSHOT_TRY_AND_USD',
      accounting_review_pending_count: accountingEvents.length,
      tax_and_invoice_policy: 'NEEDS_ACCOUNTANT_REVIEW',
      supported_source_events: [
        'DEALER_REGISTRATION_PURCHASE',
        'PACKAGE_PURCHASE',
        'CUSTOM_ORDER',
        'ORDER_PAYMENT_CONFIRMED',
        'COMMISSION_PENDING_ACCRUED',
        'COMMISSION_14D_RELEASED',
        'WITHDRAWAL_REQUESTED',
        'WITHDRAWAL_BANK_SETTLED',
        'ORDER_REFUND_CLAWBACK',
      ],
      timestamp: new Date().toISOString(),
    });
  });

  // 6. Muhasebe Olay Senkronizasyonu (Sync Event Webhook)
  app.post('/api/v1/integrations/accounting/sync-event', requireAccountingOrAdmin, (req, res) => {
    try {
      const { source_system, source_event_type, source_event_id, idempotency_key, payload } = req.body || {};
      const eventId = String(source_event_id || '').trim();
      const idempotencyKey = String(idempotency_key || '').trim();
      if (!eventId || !idempotencyKey || !payload || typeof payload !== 'object') {
        return res.status(400).json({ error: 'source_event_id, idempotency_key ve payload zorunludur.' });
      }

      const existing = accountingEvents.find((event) => event.source_event_id === eventId);
      if (existing || processedEventIdempotencyKeys.has(idempotencyKey)) {
        return res.status(200).json({ success: true, is_duplicate: true, source_event_id: eventId, status: existing?.accounting_status || 'NEEDS_REVIEW' });
      }

      const paymentStatus = String(payload.payment_status || payload.status || '').toUpperCase();
      if (!['PAID', 'COMPLETED', 'SETTLED'].includes(paymentStatus)) {
        return res.status(422).json({ success: false, code: 'PAYMENT_NOT_CONFIRMED', message: 'Kesinleşmiş ödeme olmadan muhasebe olayı oluşturulamaz.' });
      }
      const amountTry = Number(payload.amountTry);
      const amountUsd = Number(payload.amountUsd ?? payload.amount);
      const amount = Number.isFinite(amountTry) && amountTry > 0 ? amountTry : amountUsd;
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ success: false, code: 'INVALID_AMOUNT', message: 'Geçerli işlem tutarı zorunludur.' });
      }

      const createdAt = payload.timestamp || new Date().toISOString();
      const accountingEvent = {
        source_event_id: eventId,
        event_type: String(source_event_type || 'ORDER_PAYMENT_CONFIRMED'),
        accounting_status: 'NEEDS_REVIEW' as const,
        tax_status: 'NEEDS_REVIEW' as const,
        invoice_status: 'DRAFT_REQUIRED' as const,
        amount,
        currency: Number.isFinite(amountTry) && amountTry > 0 ? 'TRY' : 'USD',
        created_at: createdAt,
        event_data: {
          ...payload,
          source_system: String(source_system || 'EXTERNAL_ACCOUNTING_SOURCE'),
          source_event_type: String(source_event_type || 'ORDER_PAYMENT_CONFIRMED'),
          idempotency_key: idempotencyKey,
          is_test: payload.is_test === true || /^(ORD-SIM-|ORD-DEMO-|TEST-|SIM-)/i.test(eventId),
          commission_status: 'NEEDS_REVIEW',
        },
      };
      accountingEvents.unshift(accountingEvent);
      processedEventIdempotencyKeys.add(idempotencyKey);
      return res.status(202).json({
        success: true,
        source_event_id: eventId,
        idempotency_key: idempotencyKey,
        accounting_status: accountingEvent.accounting_status,
        tax_status: accountingEvent.tax_status,
        invoice_status: accountingEvent.invoice_status,
        message: 'Finans olayı kalıcı inceleme kuyruğuna alındı; vergi ve resmi fatura kaydı henüz oluşturulmadı.',
      });
    } catch (error: any) {
      return res.status(500).json({ error: error.message || 'Entegrasyon olay işleme hatası' });
    }
  });

  app.delete('/api/v1/accounting/events', requireAccountingOrAdmin, async (req, res) => {
    try {
      const requestedIds = Array.isArray(req.body?.source_event_ids)
        ? Array.from(new Set(req.body.source_event_ids.map((id: unknown) => String(id).trim()).filter(Boolean)))
        : [];
      const deleteAllTestEvents = req.body?.delete_test_events === true;
      if (!deleteAllTestEvents && requestedIds.length === 0) {
        return res.status(400).json({ status: 'error', message: 'Silinecek demo/test muhasebe olayı seçilmedi.' });
      }

      const isTestEvent = (event: (typeof accountingEvents)[number]) =>
        event.event_data.is_test === true || /^(ORD-SIM-|ORD-DEMO-|TEST-|SIM-)/i.test(event.source_event_id);
      const deletableIds = accountingEvents
        .filter((event) => isTestEvent(event) && (deleteAllTestEvents || requestedIds.includes(event.source_event_id)))
        .map((event) => event.source_event_id);

      if (deletableIds.length > 0) {
        await pgQuery('DELETE FROM accounting_events WHERE source_event_id = ANY($1::text[])', [deletableIds]);
        const deletedEvents = accountingEvents.filter((event) => deletableIds.includes(event.source_event_id));
        deletedEvents.forEach((event) => {
          const idempotencyKey = event.event_data.idempotency_key;
          if (typeof idempotencyKey === 'string') processedEventIdempotencyKeys.delete(idempotencyKey);
        });
        accountingEvents = accountingEvents.filter((event) => !deletableIds.includes(event.source_event_id));
      }

      return res.json({ status: 'success', deleted_count: deletableIds.length });
    } catch (error: any) {
      return res.status(503).json({ status: 'error', code: 'ACCOUNTING_EVENT_DELETE_FAILED', message: error?.message || 'Demo/test olayları silinemedi.' });
    }
  });

  // 7. Çekim Onayı Banka Settlement Eşleştirmesi
  app.post('/api/v1/integrations/accounting/settle-withdrawal', requireAdminJwt, (_req, res) => {
    return res.status(422).json({
      success: false,
      code: 'BANK_SETTLEMENT_RECONCILIATION_REQUIRED',
      message: 'Çekim settlement’ı onaylı banka ekstresiyle işlem ve tutar eşleştirilmeden kesinleştirilemez.',
      status: 'AWAITING_BANK_PROOF',
    });
  });

  app.get('/api/v1/accounting/bank-statements', requireAccountingOrAdmin, async (_req, res) => {
    try {
      const [accountRows, transactionRows, flowRows] = await Promise.all([
        pgQuery('SELECT account_id, bank_name, currency, iban_masked, balance, last_sync_at, open_banking_status FROM accounting_bank_accounts ORDER BY bank_name'),
        pgQuery('SELECT transaction_data FROM accounting_bank_transactions ORDER BY transaction_date DESC, transaction_id DESC LIMIT 10000'),
        pgQuery(`SELECT currency,
          SUM(CASE WHEN transaction_data->>'flow' = 'GIRIS_INFLOW' THEN amount ELSE 0 END) AS incoming,
          SUM(CASE WHEN transaction_data->>'flow' = 'CIKIS_OUTFLOW' THEN amount ELSE 0 END) AS outgoing
          FROM accounting_bank_transactions GROUP BY currency`),
      ]);
      const accounts = (accountRows?.rows || []).map((row: any) => ({
        id: row.account_id,
        bankName: row.bank_name,
        accountNumber: '',
        iban: row.iban_masked || '',
        currency: row.currency,
        balance: row.balance === null ? null : Number(row.balance),
        lastSyncAt: new Date(row.last_sync_at).toISOString(),
        openBankingStatus: row.open_banking_status,
      }));
      const transactions = (transactionRows?.rows || []).map((row: any) => row.transaction_data);
      const cash_flow_totals = (flowRows?.rows || []).map((row: any) => ({
        currency: row.currency,
        incoming: Number(row.incoming) || 0,
        outgoing: Number(row.outgoing) || 0,
      }));
      res.json({ status: 'success', bank_accounts: accounts, bank_transactions: transactions, cash_flow_totals });
    } catch (error: any) {
      res.status(503).json({ status: 'error', message: 'Banka ekstresi kayıtları okunamadı.' });
    }
  });

  app.post('/api/v1/accounting/bank-statements', requireAccountingOrAdmin, async (req, res) => {
    const account = req.body?.account;
    const transactions = req.body?.transactions;
    const currencies = ['TRY', 'USD', 'EUR'];
    const categories = ['SANAL_POS_TAHSILAT', 'BAYI_KOMISYON_EFT', 'SWIFT_DOVIZ', 'VERGI_ODEME', 'GENEL_GIDER', 'UNCATEGORIZED'];
    if (!account || typeof account.bankName !== 'string' || !account.bankName.trim() ||
        typeof account.accountReference !== 'string' || !account.accountReference.trim() ||
        !currencies.includes(account.currency) ||
        (account.ibanLast4 !== undefined && account.ibanLast4 !== '' && !/^[0-9]{4}$/.test(String(account.ibanLast4))) ||
        !Array.isArray(transactions) || transactions.length === 0 || transactions.length > 5000) {
      res.status(400).json({ status: 'error', message: 'Banka adı, hesap etiketi, döviz ve 1–5000 hareket gereklidir.' });
      return;
    }
    if (account.balance !== null && account.balance !== undefined && (!Number.isFinite(Number(account.balance)) || Math.abs(Number(account.balance)) >= 1e13)) {
      res.status(400).json({ status: 'error', message: 'Ekstre kapanış bakiyesi geçersiz.' });
      return;
    }

    const normalizedTransactions: any[] = [];
    for (const [index, row] of transactions.entries()) {
      const date = String(row?.date || '');
      const amount = Number(row?.amount);
      const dateParts = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const parsedDate = dateParts ? new Date(Date.UTC(Number(dateParts[1]), Number(dateParts[2]) - 1, Number(dateParts[3]))) : null;
      const validDate = Boolean(dateParts && parsedDate && parsedDate.getUTCFullYear() === Number(dateParts[1]) && parsedDate.getUTCMonth() + 1 === Number(dateParts[2]) && parsedDate.getUTCDate() === Number(dateParts[3]));
      if (!validDate ||
          !Number.isFinite(amount) || amount <= 0 || roundCurrency(amount) <= 0 || amount >= 1e13 ||
          !['GIRIS_INFLOW', 'CIKIS_OUTFLOW'].includes(row?.flow) ||
          !currencies.includes(row?.currency || account.currency) ||
          typeof row?.description !== 'string' || !row.description.trim() ||
          !categories.includes(row?.category)) {
        res.status(400).json({ status: 'error', message: `${index + 1}. ekstre satırı geçersiz.` });
        return;
      }
      normalizedTransactions.push({
        date,
        amount: roundCurrency(amount),
        currency: row.currency || account.currency,
        flow: row.flow,
        description: row.description.trim().slice(0, 500),
        counterparty: String(row.counterparty || '').trim().slice(0, 200),
        category: row.category,
        matchStatus: 'ESLESMEDI',
      });
    }

    const bankName = account.bankName.trim().slice(0, 200);
    const accountReference = account.accountReference.trim().slice(0, 120);
    const currency = account.currency;
    const accountId = createHash('sha256').update(`${bankName.toLocaleLowerCase('tr-TR')}|${accountReference.toLocaleLowerCase('tr-TR')}|${currency}`).digest('hex');
    const maskedIban = String(account.ibanLast4 || '');
    const ibanDisplay = /^[0-9]{4}$/.test(maskedIban) ? `•••• ${maskedIban}` : '';
    const importOccurrence = new Map<string, number>();
    const rowsWithIds = normalizedTransactions.map((row) => {
      const signature = createHash('sha256').update(JSON.stringify([accountId, row.date, row.amount, row.currency, row.flow, row.description, row.counterparty])).digest('hex');
      const occurrence = importOccurrence.get(signature) || 0;
      importOccurrence.set(signature, occurrence + 1);
      const id = createHash('sha256').update(`${signature}:${occurrence}`).digest('hex');
      return { ...row, id, bankAccountId: accountId, bankName, matchedLedgerEntryId: undefined };
    });

    try {
      const result = await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO accounting_bank_accounts (account_id, bank_name, currency, iban_masked, balance, last_sync_at, open_banking_status)
           VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, 'IMPORTED')
           ON CONFLICT (account_id) DO UPDATE SET bank_name = EXCLUDED.bank_name,
             iban_masked = EXCLUDED.iban_masked, balance = EXCLUDED.balance,
             last_sync_at = EXCLUDED.last_sync_at, open_banking_status = 'IMPORTED'`,
          [accountId, bankName, currency, ibanDisplay, account.balance ?? null]
        );
        const inserted = await client.query(
          `INSERT INTO accounting_bank_transactions (transaction_id, account_id, transaction_date, currency, amount, transaction_data)
           SELECT x.id, $1, x.date, x.currency, x.amount, x.transaction_data
           FROM jsonb_to_recordset($2::jsonb) AS x(id text, date date, currency text, amount numeric, transaction_data jsonb)
           ON CONFLICT (transaction_id) DO NOTHING`,
          [accountId, JSON.stringify(rowsWithIds.map((row) => ({
            id: row.id,
            date: row.date,
            currency: row.currency,
            amount: row.amount,
            transaction_data: row,
          })))]
        );
        return { insertedCount: inserted.rowCount || 0 };
      });
      res.json({ status: 'success', inserted_count: result.insertedCount, duplicate_count: rowsWithIds.length - result.insertedCount });
    } catch (error: any) {
      logDatabaseError('accounting-bank-statement-import', error);
      res.status(503).json({ status: 'error', message: 'Banka ekstresi PostgreSQL’e kaydedilemedi.' });
    }
  });

  // 8. Gerçek Muhasebe ve Yevmiye Entegrasyonu Uç Noktası (Real PostgreSQL Ledger Data)
  app.get('/api/v1/integrations/accounting/sync-data', requireAccountingOrAdmin, async (_req, res) => {
    try {
      const [stateMembers, ordersRes, commRes, journalRes, accountingEventsRes, bankAccountsRes, bankTransactionsRes, bankFlowRes] = await Promise.all([
        queryMembersFromPostgres(),
        pgQuery('SELECT * FROM orders_log ORDER BY created_at DESC LIMIT 200'),
        pgQuery('SELECT * FROM commission_logs ORDER BY created_at DESC LIMIT 500'),
        pgQuery('SELECT * FROM journal_entries ORDER BY created_at DESC, id DESC LIMIT 1000'),
        pgQuery('SELECT * FROM accounting_events ORDER BY created_at DESC LIMIT 500'),
        pgQuery('SELECT account_id, bank_name, currency, iban_masked, balance, last_sync_at, open_banking_status FROM accounting_bank_accounts ORDER BY bank_name'),
        pgQuery('SELECT transaction_data FROM accounting_bank_transactions ORDER BY transaction_date DESC, transaction_id DESC LIMIT 10000'),
        pgQuery(`SELECT currency,
          SUM(CASE WHEN transaction_data->>'flow' = 'GIRIS_INFLOW' THEN amount ELSE 0 END) AS incoming,
          SUM(CASE WHEN transaction_data->>'flow' = 'CIKIS_OUTFLOW' THEN amount ELSE 0 END) AS outgoing
          FROM accounting_bank_transactions GROUP BY currency`),
      ]);
      const canonicalMembers = stateMembers.map((m) => ({
        user_id: m.user_id,
        full_name: m.full_name,
        email: m.email,
        phone: m.phone,
        country_code: m.country_code,
        career_title: m.career_title,
        career_level: m.career_level || 1,
        package_id: m.highest_package_id || 'PKG_MINI_DENEME',
        wallet_try: m.wallets.total_earnings || 0,
        wallet_usd: getMemberRegionalUsdBalance(m),
        wallet_domestic_usd: m.wallets.wallet_domestic_usd || 0,
        wallet_international_usd: m.wallets.wallet_international_usd || 0,
        wallet_try_equivalent: m.wallets.total_earnings || 0,
        is_active: m.is_active,
        address: (m as any).address || '',
        tc_identity_no: m.tc_identity_no || '',
        has_tax_company: Boolean(m.has_tax_company),
        company_name: (m as any).company_name || '',
        tax_office: (m as any).tax_office || '',
        bank_iban: m.bank_details?.iban || '',
        bank_name: m.bank_details?.bank_name || '',
        bank_holder_name: m.bank_details?.iban_holder_name || '',
        bank_swift: m.bank_details?.swift_code || '',
        created_at: m.joined_at,
      }));
      res.json({
        status: 'success',
        canonical_system: 'AKN_POSTGRESQL_18_LIVE_LEDGER',
        members: canonicalMembers,
        orders: ordersRes?.rows || [],
        transactions: commRes?.rows || [],
        journal_entries: (journalRes?.rows || []).map((row: any) => row.entry_data || {
          id: Number(row.id),
          voucher_number: row.voucher_number,
          source_event_type: row.entry_type,
          source_event_id: row.user_id,
          debit_amount: Number(row.debit) || 0,
          credit_amount: Number(row.credit) || 0,
          currency: row.currency,
          description: row.description,
          created_at: row.created_at,
        }),
        accounting_events: (accountingEventsRes?.rows || []).map((row: any) => ({
          ...row.event_data,
          source_event_id: row.source_event_id,
          event_type: row.event_type,
          accounting_status: row.accounting_status,
          tax_status: row.tax_status,
          invoice_status: row.invoice_status,
          amount: Number(row.amount),
          currency: row.currency,
          created_at: row.created_at,
        })),
        bank_accounts: (bankAccountsRes?.rows || []).map((row: any) => ({
          id: row.account_id,
          bankName: row.bank_name,
          accountNumber: '',
          iban: row.iban_masked || '',
          currency: row.currency,
          balance: row.balance === null ? null : Number(row.balance),
          lastSyncAt: new Date(row.last_sync_at).toISOString(),
          openBankingStatus: row.open_banking_status,
        })),
        bank_transactions: (bankTransactionsRes?.rows || []).map((row: any) => row.transaction_data),
        bank_cash_flow_totals: (bankFlowRes?.rows || []).map((row: any) => ({
          currency: row.currency,
          incoming: Number(row.incoming) || 0,
          outgoing: Number(row.outgoing) || 0,
        })),
        expense_vouchers: (await pgQuery('SELECT voucher_data FROM expense_vouchers ORDER BY created_at DESC, id DESC'))?.rows.map((row: any) => row.voucher_data).filter((row: any) => row && Object.keys(row).length > 0) || [],
        payout_batches: (await pgQuery('SELECT batch_data FROM payout_batches ORDER BY created_at DESC'))?.rows.map((row: any) => row.batch_data).filter((row: any) => row && Object.keys(row).length > 0) || [],
        withdrawal_requests: (await pgQuery('SELECT withdrawal_data FROM withdrawal_requests ORDER BY created_at DESC, id DESC'))?.rows.map((row: any) => row.withdrawal_data).filter((row: any) => row && Object.keys(row).length > 0) || [],
        tax_refund_invoices: taxRefundInvoices.map((invoice) => ({
          id: invoice.id,
          refund_code: invoice.refund_code,
          withdrawal_id: invoice.withdrawal_id,
          external_user_id: invoice.external_user_id,
          user_full_name: invoice.user_full_name,
          gross_withdrawal_amount: invoice.gross_withdrawal_amount,
          tax_deducted_amount: invoice.tax_deducted_amount,
          net_withdrawal_amount: invoice.net_withdrawal_amount,
          invoice_no: invoice.invoice_no,
          tax_office_and_id: invoice.tax_office_and_id,
          invoice_file_name: invoice.invoice_file_name,
          invoice_file_type: invoice.invoice_file_type,
          invoice_file_size: invoice.invoice_file_size,
          status: invoice.status,
          requested_at: invoice.requested_at,
          processed_at: invoice.processed_at,
          admin_note: invoice.admin_note,
        })),
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      logDatabaseError('live-ledger-read', err);
      res.status(503).json({ status: 'error', code: 'LEDGER_READ_FAILED', message: 'Muhasebe verileri PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/accounting/tax-refund-invoices/:id/file', requireAccountingOrAdmin, (req, res) => {
    const invoice = taxRefundInvoices.find((entry) => entry.id === Number(req.params.id));
    if (!invoice) {
      res.status(404).json({ status: 'error', message: 'Fatura kaydı bulunamadı.' });
      return;
    }
    res.json({
      invoice_file_name: invoice.invoice_file_name,
      invoice_file_type: invoice.invoice_file_type,
      invoice_data_url: invoice.invoice_data_url,
    });
  });

  // ============================================================================
  // MUHASEBE MOTORU: ÇİFT TARAFLI YEVMİYE KAYDI FONKSİYONU
  // ============================================================================
  async function postDoubleEntryJournal(entry: {
    voucher_number: string;
    user_id?: string | null;
    entry_date?: string;
    source_event_type: string;
    source_event_id: string;
    currency?: string;
    debit_account_code: string;
    debit_account_name: string;
    debit_amount: number;
    credit_account_code: string;
    credit_account_name: string;
    credit_amount: number;
    description: string;
  }) {
    const existingEntry = journalEntries.find((item) => item.voucher_number === entry.voucher_number);
    if (existingEntry) return existingEntry;

    const newEntry = {
      id: nextJournalEntryId++,
      voucher_number: entry.voucher_number,
      entry_date: entry.entry_date || new Date().toISOString().split('T')[0],
      source_event_type: entry.source_event_type,
      source_event_id: entry.source_event_id,
      user_id: null as string | null,
      currency: entry.currency || 'TRY',
      debit_account_code: entry.debit_account_code,
      debit_account_name: entry.debit_account_name,
      debit_amount: entry.debit_amount,
      credit_account_code: entry.credit_account_code,
      credit_account_name: entry.credit_account_name,
      credit_amount: entry.credit_amount,
      description: entry.description,
      reconciled: true,
      created_at: new Date().toISOString(),
    };

    await withTransaction(async (client) => {
      const memberResult = entry.user_id
        ? await client.query('SELECT user_id FROM users WHERE user_id = $1 FOR KEY SHARE', [entry.user_id])
        : null;
      newEntry.user_id = memberResult?.rows[0]?.user_id || null;
      await client.query(
        `INSERT INTO journal_entries (voucher_number, entry_type, user_id, debit, credit, currency, description, created_at, entry_data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         ON CONFLICT (voucher_number) DO UPDATE SET entry_data = EXCLUDED.entry_data`,
        [
          newEntry.voucher_number,
          newEntry.source_event_type,
          newEntry.user_id,
          newEntry.debit_amount || 0,
          newEntry.credit_amount || 0,
          newEntry.currency || 'TRY',
          newEntry.description,
          newEntry.created_at,
          JSON.stringify(newEntry),
        ]
      );
    });
    journalEntries.unshift(newEntry);
    return newEntry;
  }

  async function processMaturedExpenseVouchers(options?: { order_id?: string }) {
    const nowMs = Date.now();
    const pendingReviewLogs = commissionLogs.filter((log) => {
      if (log.status !== 'RELEASED' && log.clawback_status !== 'RELEASED_TO_BALANCE') return false;
      if (options?.order_id && log.order_id !== options.order_id) return false;
      const releaseMs = log.release_at ? new Date(log.release_at).getTime() : 0;
      return releaseMs <= nowMs && Number(log.amount) > 0;
    });
    for (const log of pendingReviewLogs) {
      const sourceEventId = `COMMISSION-REVIEW-${log.id}`;
      if (accountingEvents.some((event) => event.source_event_id === sourceEventId)) continue;
      const member = members.find((candidate) => candidate.user_id === log.target_external_id);
      accountingEvents.unshift({
        source_event_id: sourceEventId,
        event_type: 'COMMISSION_14D_RELEASED',
        accounting_status: 'NEEDS_REVIEW',
        tax_status: 'NEEDS_REVIEW',
        invoice_status: 'DRAFT_REQUIRED',
        amount: Number(log.amount),
        currency: (log as any).currency || 'USD',
        created_at: log.release_at || new Date().toISOString(),
        event_data: {
          commission_id: log.id,
          order_id: log.order_id,
          user_id: log.target_external_id,
          customer_name: log.target_user_name || member?.full_name || '',
          customer_tax_id: member?.tc_identity_no || '',
          is_company: Boolean(member?.has_tax_company),
          commission_type: log.type,
          gross_amount: Number(log.amount),
          payout_status: 'NEEDS_ACCOUNTANT_REVIEW',
          voucher_status: 'NOT_GENERATED',
          payment_status: 'NOT_SETTLED',
          is_test: /^(ORD-SIM-|ORD-DEMO-|TEST-|SIM-)/i.test(log.order_id),
        },
      });
    }
    return {
      generatedCount: 0,
      documentStatus: 'NOT_GENERATED_REQUIRES_ACCOUNTANT_APPROVAL',
      totalGrossPendingReview: pendingReviewLogs.reduce((sum, log) => sum + Number(log.amount || 0), 0),
      pendingReviewCount: pendingReviewLogs.length,
      accountingEventCount: pendingReviewLogs.length,
    };
  }

  await persistApplicationState();

  // ============================================================================
  // UÇ NOKTALAR: GİDER PUSULALARI VE RESMİ XML BELGELERİ
  // ============================================================================
  app.get('/api/v1/accounting/vouchers', requireAccountingOrAdmin, async (_req, res) => {
    try {
      const result = await pgQuery('SELECT voucher_data FROM expense_vouchers ORDER BY created_at DESC, id DESC');
      const vouchers = (result?.rows || []).map((row: any) => row.voucher_data).filter((row: any) => row && Object.keys(row).length > 0);
      res.json({ status: 'success', count: vouchers.length, vouchers });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Gider pusulaları PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/accounting/vouchers/:id', requireAccountingOrAdmin, async (req, res) => {
    try {
      const result = await pgQuery(
        'SELECT voucher_data FROM expense_vouchers WHERE voucher_number = $1 OR id::text = $1 LIMIT 1',
        [req.params.id]
      );
      const voucher = result?.rows[0]?.voucher_data;
      if (!voucher || Object.keys(voucher).length === 0) return res.status(404).json({ error: 'Gider pusulası bulunamadı.' });
      res.json({ status: 'success', voucher });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Gider pusulası PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/accounting/vouchers/:id/xml', requireAccountingOrAdmin, async (req, res) => {
    try {
      const result = await pgQuery(
        'SELECT voucher_data FROM expense_vouchers WHERE voucher_number = $1 OR id::text = $1 LIMIT 1',
        [req.params.id]
      );
      const voucher = result?.rows[0]?.voucher_data as ExpenseVoucherRecord | undefined;
      if (!voucher || Object.keys(voucher).length === 0) return res.status(404).send('Gider pusulası bulunamadı.');
      const xml = voucher.xml_content || generateOfficialGiderPusulasiXml(voucher, CANONICAL_COMPANY_PROFILE);
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Content-Disposition', `inline; filename="${voucher.voucher_number}.xml"`);
      res.send(xml);
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Gider pusulası PostgreSQL’den okunamadı.' });
    }
  });

  app.post('/api/v1/accounting/vouchers/generate-matured', requireAdminJwt, async (_req, res) => {
    try {
      const result = await processMaturedExpenseVouchers();
      res.json({
        status: 'success',
        message: `Vergi kuralları mali müşavir onayı beklediği için resmi gider pusulası üretilmedi. ${result.pendingReviewCount} hakediş inceleme kuyruğunda.`,
        ...result,
        totalVouchersCount: expenseVouchers.length,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Gider pusulası üretimi başarısız.' });
    }
  });

  // ============================================================================
  // UÇ NOKTALAR: TOPLU BAYİ BANKA ÖDEMELERİ (BATCH PAYOUT ENGINE)
  // ============================================================================
  app.get('/api/v1/accounting/payouts/pending', requireAccountingOrAdmin, async (_req, res) => {
    try {
    const voucherRows = await pgQuery(
      "SELECT voucher_data FROM expense_vouchers WHERE status IN ('ISSUED', 'QUEUED_FOR_PAYOUT') ORDER BY created_at DESC, id DESC"
    );
    const storedVouchers = (voucherRows?.rows || []).map((row: any) => row.voucher_data as ExpenseVoucherRecord).filter((voucher: any) => voucher && Object.keys(voucher).length > 0);
    const pendingItems: PendingPayoutItem[] = storedVouchers
      .map((v) => {
        const member = members.find((m) => m.user_id === v.dealer_user_id);
        const country = v.dealer_country || member?.country_code || '';
        const iban = v.dealer_iban || member?.bank_details?.iban || '';
        const swift = v.dealer_swift || member?.bank_details?.swift_code || '';
        return {
          commission_id: v.commission_log_id,
          voucher_number: v.voucher_number,
          ettn_uuid: v.ettn_uuid,
          order_id: v.order_id,
          dealer_user_id: v.dealer_user_id,
          dealer_name: v.dealer_full_name || member?.full_name || '',
          dealer_tckn: v.dealer_tckn || member?.tc_identity_no || '',
          dealer_address: v.dealer_address || (member as any)?.address || '',
          dealer_country: country,
          dealer_iban: iban,
          swift_code: swift,
          payout_type: country === 'TR' ? 'Yurt İçi IBAN' : 'Yurt Dışı IBAN + SWIFT/BIC',
          bank_name: v.dealer_bank_name || member?.bank_details?.bank_name || '',
          is_company: v.is_company,
          gross_amount: v.gross_amount,
          withholding_amount: v.withholding_amount,
          net_amount: v.net_amount,
          currency: v.currency,
          release_at: v.created_at,
          status: 'READY_FOR_PAYOUT',
        };
      });

    res.json({
      status: 'success',
      count: pendingItems.length,
      total_gross: pendingItems.reduce((acc, i) => acc + i.gross_amount, 0),
      total_withholding: pendingItems.reduce((acc, i) => acc + i.withholding_amount, 0),
      total_net: pendingItems.reduce((acc, i) => acc + i.net_amount, 0),
      items: pendingItems,
    });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Bekleyen ödemeler PostgreSQL’den okunamadı.' });
    }
  });

  // Banka Toplu Transfer Dosyası İndirme (.csv / .txt)
  app.get('/api/v1/accounting/payouts/export-bank-file', requireAccountingOrAdmin, async (req, res) => {
    try {
    const bank = ((req.query.bank as string) || 'GARANTI').toUpperCase() as 'GARANTI' | 'AKBANK' | 'ISBANK' | 'ZIRAAT';
    const rawIds = (req.query.commission_ids as string) || '';
    const selectedIds = Array.from(new Set(rawIds.split(',').map((id) => id.trim()).filter(Boolean)));
    if (selectedIds.length === 0) {
      return res.status(400).json({ error: 'Banka dosyası için en az bir gider pusulası seçilmelidir.' });
    }
    const voucherRows = await pgQuery("SELECT voucher_data FROM expense_vouchers WHERE status IN ('ISSUED', 'QUEUED_FOR_PAYOUT') ORDER BY created_at DESC, id DESC");
    let eligibleVouchers = (voucherRows?.rows || []).map((row: any) => row.voucher_data as ExpenseVoucherRecord).filter((voucher: any) => voucher && Object.keys(voucher).length > 0);
    eligibleVouchers = eligibleVouchers.filter((v) =>
      selectedIds.includes(v.commission_log_id) || selectedIds.includes(v.voucher_number)
    );

    if (eligibleVouchers.length === 0) {
      return res.status(400).json({ error: 'Toplu dosya için bekleyen hakediş bulunamadı.' });
    }

    const items: PendingPayoutItem[] = eligibleVouchers.map((v) => {
      const member = members.find((m) => m.user_id === v.dealer_user_id);
      const country = v.dealer_country || member?.country_code || '';
      return {
        commission_id: v.commission_log_id,
        voucher_number: v.voucher_number,
        ettn_uuid: v.ettn_uuid,
        order_id: v.order_id,
        dealer_user_id: v.dealer_user_id,
        dealer_name: v.dealer_full_name || member?.full_name || '',
        dealer_tckn: v.dealer_tckn || member?.tc_identity_no || '',
        dealer_address: v.dealer_address || (member as any)?.address || '',
        dealer_country: country,
        dealer_iban: v.dealer_iban || member?.bank_details?.iban || '',
        swift_code: v.dealer_swift || member?.bank_details?.swift_code || '',
        payout_type: country === 'TR' ? 'Yurt İçi IBAN' : 'Yurt Dışı IBAN + SWIFT/BIC',
        bank_name: v.dealer_bank_name || member?.bank_details?.bank_name || bank,
        is_company: v.is_company,
        gross_amount: v.gross_amount,
        withholding_amount: v.withholding_amount,
        net_amount: v.net_amount,
        currency: v.currency,
        release_at: v.created_at,
        status: 'READY_FOR_PAYOUT',
      };
    });
    const missingData = items.filter((item) =>
      !item.dealer_name || !/^\d{10,11}$/.test(item.dealer_tckn) || !item.dealer_iban ||
      (item.dealer_country !== 'TR' && !item.swift_code)
    );
    if (missingData.length > 0) {
      return res.status(422).json({
        status: 'error',
        code: 'PAYOUT_DATA_INCOMPLETE',
        message: 'Banka dosyası oluşturulmadı; seçili kayıtların alıcı adı, vergi/T.C. kimlik no, IBAN veya yurt dışı SWIFT/BIC bilgileri eksik.',
        missing_vouchers: missingData.map((item) => item.voucher_number),
      });
    }

    const file = generateBankBatchFile(bank, items);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.content);
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Banka dosyası PostgreSQL’den oluşturulamadı.' });
    }
  });

  app.post('/api/v1/accounting/payouts/execute-batch', requireAdminJwt, (_req, res) => {
    return res.status(422).json({
      status: 'error',
      code: 'BANK_SETTLEMENT_PROOF_REQUIRED',
      message: 'Toplu ödeme ve muhasebe settlement’ı doğrulanmış banka ekstresiyle eşleşmeden kesinleştirilemez.',
      settlement_status: 'AWAITING_BANK_PROOF',
    });
  });

  // Toplu Ödeme Geçmişi
  app.get('/api/v1/accounting/payouts/batches', requireAccountingOrAdmin, async (_req, res) => {
    try {
      const [batches, items] = await Promise.all([
        pgQuery('SELECT batch_data FROM payout_batches ORDER BY created_at DESC'),
        pgQuery('SELECT item_data FROM payout_batch_items ORDER BY created_at DESC, id DESC'),
      ]);
      res.json({
        status: 'success',
        batches: (batches?.rows || []).map((row: any) => row.batch_data).filter((row: any) => row && Object.keys(row).length > 0),
        batch_items: (items?.rows || []).map((row: any) => row.item_data).filter((row: any) => row && Object.keys(row).length > 0),
      });
    } catch (err: any) {
      res.status(503).json({ status: 'error', code: 'DATABASE_READ_FAILED', message: err?.message || 'Toplu ödeme geçmişi PostgreSQL’den okunamadı.' });
    }
  });

  app.get('/api/v1/cron/maintenance', async (req, res) => {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
      res.status(401).json({ status: 'error', message: 'Cron yetkisi doğrulanamadı.' });
      return;
    }

    try {
      const deactivated = checkAndExpireAccountsCron('ACTIVITY_EXPIRY_CRON');
      const releasedCommissions = releaseMaturedCommissions();
      const processedVouchers = await processMaturedExpenseVouchers();
      await persistApplicationState();
      res.json({
        status: 'success',
        deactivated_accounts: deactivated.length,
        released_commissions: releasedCommissions.releasedLogsCount,
        processed_vouchers: processedVouchers,
      });
    } catch (err: any) {
      res.status(503).json({ status: 'error', message: err?.message || 'Zamanlanmış bakım işlemi başarısız.' });
    }
  });

  if (!isVercel && process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (!isVercel) {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  if (!isVercel) {
    let maintenanceRunInFlight = false;
    setInterval(() => {
      if (persistenceFailure) {
        void retryPersistenceRecovery();
        return;
      }
      if (maintenanceRunInFlight) return;
      maintenanceRunInFlight = true;
      void (async () => {
        try {
          const deactivated = checkAndExpireAccountsCron('ACTIVITY_EXPIRY_CRON');
          const released = releaseMaturedCommissions();
          const vouchers = await processMaturedExpenseVouchers();
          if (!deactivated.length && !released.releasedLogsCount && !vouchers.generatedCount) return;
          await persistApplicationState();
        } catch (error: any) {
          persistenceFailure = error?.message || 'PostgreSQL state write failed';
          logDatabaseError('maintenance-persistence', error);
        } finally {
          maintenanceRunInFlight = false;
        }
      })();
    }, 30000);
  }

  if (options.listen !== false) {
    const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Monoline & Commission Engine running on http://0.0.0.0:${PORT} (ENV: ${process.env.NODE_ENV || 'development'})`);
    });
  }

  return app;
}

export const serverAppPromise = startServer({ listen: !process.env.VERCEL });
