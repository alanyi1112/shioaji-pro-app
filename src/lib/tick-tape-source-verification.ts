import type { ContractBase } from './types/contract';
import type { Snapshot } from './types/market';
import type { HistoryTicks } from './types/tick';
import { allSessionEligible, orderTapeInputs, tapeKey } from './tick-tape-session';
import { historyTickTapeInputs, normalizeTickTapeDate, normalizeTickTapeTime, type TickTapeEventInput } from './tick-tape-large-trade';

export type TapeCoverageState = 'loading' | 'verified' | 'partial' | 'failed' | 'confirmed_empty';

export interface TapeSourceEvidence {
    snapshotAt?: string;
    allDayVolume?: number;
    rangeVolume?: number;
    postSessionReconciliation?: {
        rawVolume: number;
        matchedVolume: number;
        price: number;
        totalAmount: number;
    };
    snapshotChecks?: Array<number | null>;
    state: Exclude<TapeCoverageState, 'loading' | 'failed'>;
    coverage: string;
    verifiedThrough: string | null;
    gaps: string[];
    allDayCount: number;
    rangeCount: number;
    regularCount: number;
    postSessionCount: number;
    regularVolume: number;
    postSessionVolume: number;
    snapshotTotalVolume: number | null;
    commonPrefixCount?: number;
    regularAuthority?: 'equal' | 'range_tail';
}

export interface VerifiedTickTapeSource {
    inputs: TickTapeEventInput[];
    evidence: TapeSourceEvidence;
}

const columns: (keyof HistoryTicks)[] = ['datetime', 'close', 'volume', 'bid_price', 'bid_volume', 'ask_price', 'ask_volume', 'tick_type'];

function validShape(history: HistoryTicks): boolean {
    if (!Array.isArray(history.datetime)) return false;
    return columns.every(column => Array.isArray(history[column]) && history[column]!.length === history.datetime.length);
}

function rowIdentity(history: HistoryTicks, index: number): string {
    return JSON.stringify(columns.map(column => history[column]![index]));
}

// 盤後定價有時回傳兩份相同撮合。僅限兩份原列完全相同，且
// Snapshot 單筆及全日量、價金都證明只應計一次。一般交易絕不按內容去重。
function reconcileFixedPrice(
    contract: ContractBase, date: string, allDay: HistoryTicks, regular: HistoryTicks,
    outside: number[], regularVolume: number, snapshot?: Snapshot,
): TapeSourceEvidence['postSessionReconciliation'] {
    if (!snapshot || contract.security_type !== 'STK' || !['TSE', 'OTC'].includes(contract.exchange ?? '')
        || snapshot.code !== contract.code || snapshot.exchange !== contract.exchange
        || outside.length !== 2 || !regular.datetime.length) return;
    const [first, second] = outside as [number, number];
    const time = allDay.datetime[first]!;
    if (time.slice(0, 10) !== date || !/^[T ]14:30:00(?:\.0+)?$/u.test(time.slice(10))
        || snapshot.datetime !== time || rowIdentity(allDay, first) !== rowIdentity(allDay, second)
        || columns.some(key => key !== 'datetime' && !Number.isFinite(allDay[key]![first]))
        || allDay.simtrade?.some(Boolean) || allDay.intraday_odd?.some(Boolean)) return;
    const volume = allDay.volume[first]!;
    const price = allDay.close[first]!;
    if (volume !== snapshot.volume || price !== snapshot.close || regularVolume + volume !== snapshot.total_volume) return;
    const turnover = (close: number, lots: number) => {
        const cents = Math.round(close * 100);
        if (cents / 100 !== close || !Number.isSafeInteger(lots)) return NaN;
        return cents * lots * 10;
    };
    const amount = turnover(price, volume);
    const totalAmount = regular.close.reduce((sum, close, i) => sum + turnover(close, regular.volume[i]!), amount);
    if (!Number.isSafeInteger(totalAmount) || amount !== snapshot.amount || totalAmount !== snapshot.total_amount) return;
    return { rawVolume: volume * 2, matchedVolume: volume, price, totalAmount };
}

function inRegularDisplaySession(datetime: string): boolean {
    const time = datetime.trim().split(/[T ]/u, 2)[1] ?? '';
    return time >= '09:00:00' && time < '14:00:00';
}

function validRow(history: HistoryTicks, index: number, date: string): boolean {
    const [rowDate = '', rowTime = ''] = history.datetime[index]!.trim().split(/[T ]/u, 2);
    return normalizeTickTapeDate(rowDate) === date
        && normalizeTickTapeTime(rowTime) !== null
        && Number.isFinite(history.close[index]) && history.close[index]! > 0
        && Number.isFinite(history.volume[index]) && history.volume[index]! > 0
        && Number.isInteger(history.tick_type[index]);
}

function historySubset(history: HistoryTicks, indexes: number[]): HistoryTicks {
    return {
        datetime: indexes.map(index => history.datetime[index]!),
        close: indexes.map(index => history.close[index]!),
        volume: indexes.map(index => history.volume[index]!),
        bid_price: indexes.map(index => history.bid_price[index]!),
        bid_volume: indexes.map(index => history.bid_volume[index]!),
        ask_price: indexes.map(index => history.ask_price[index]!),
        ask_volume: indexes.map(index => history.ask_volume[index]!),
        tick_type: indexes.map(index => history.tick_type[index]!),
        ...(history.intraday_odd ? { intraday_odd: indexes.map(index => history.intraday_odd![index]!) } : {}),
        ...(history.simtrade ? { simtrade: indexes.map(index => history.simtrade![index]!) } : {}),
    };
}

function chronologically(history: HistoryTicks): HistoryTicks {
    return historySubset(history, history.datetime.map((_, index) => index).sort((left, right) =>
        history.datetime[left]!.localeCompare(history.datetime[right]!)));
}

export function verifyTickTapeSource(args: {
    contract: ContractBase;
    date: string;
    allDay: HistoryTicks;
    range: HistoryTicks;
    snapshotTotalVolume: number | null;
    snapshot?: Snapshot;
    snapshotDate?: string | null;
    generation: number;
}): VerifiedTickTapeSource {
    const { contract, date, allDay, range, snapshotTotalVolume, generation } = args;
    if (!validShape(allDay) || !validShape(range)) throw new Error('歷史成交欄位或筆數不一致');
    if (allDay.datetime.length > 500_000 || range.datetime.length > 500_000) throw new Error('歷史成交超過 500,000 筆預算');
    const wrongDate = [...allDay.datetime, ...range.datetime].some(value => !value.startsWith(`${date}T`) && !value.startsWith(`${date} `));
    if (wrongDate) throw new Error('歷史成交回應交易日不符');
    const allRowsValid = allDay.datetime.every((_, index) => validRow(allDay, index, date))
        && range.datetime.every((_, index) => validRow(range, index, date));

    const regularIndexes: number[] = [];
    const postIndexes: number[] = [];
    for (let index = 0; index < allDay.datetime.length; index++) {
        if (inRegularDisplaySession(allDay.datetime[index]!)) regularIndexes.push(index);
        else postIndexes.push(index);
    }
    regularIndexes.sort((left, right) => allDay.datetime[left]!.localeCompare(allDay.datetime[right]!));
    const regular = historySubset(allDay, regularIndexes);
    const orderedRange = chronologically(range);
    let commonPrefixCount = 0;
    const maximumPrefix = Math.min(regular.datetime.length, orderedRange.datetime.length);
    while (commonPrefixCount < maximumPrefix
        && rowIdentity(regular, commonPrefixCount) === rowIdentity(orderedRange, commonPrefixCount)) commonPrefixCount++;
    // AllDay is requested first and RangeTime second. During a live session the
    // latter may therefore contain a strictly newer tail, but neither source
    // may omit or rewrite any row in their shared prefix.
    const rangeMatches = commonPrefixCount === regular.datetime.length
        && orderedRange.datetime.length >= regular.datetime.length
        && (regular.datetime.length > 0 || orderedRange.datetime.length === 0);
    const authoritativeRegular = rangeMatches && orderedRange.datetime.length > regular.datetime.length
        ? orderedRange
        : regular;
    const regularAuthority: TapeSourceEvidence['regularAuthority'] = rangeMatches && orderedRange.datetime.length > regular.datetime.length
        ? 'range_tail'
        : 'equal';
    const regularVolume = authoritativeRegular.volume.reduce((sum, value) => sum + value, 0);
    const postSessionReconciliation = rangeMatches && allRowsValid && regularAuthority === 'equal'
        && args.snapshotDate === date && args.snapshot?.total_volume === snapshotTotalVolume
        && !range.simtrade?.some(Boolean) && !range.intraday_odd?.some(Boolean)
        ? reconcileFixedPrice(contract, date, allDay, regular, postIndexes, regularVolume, args.snapshot)
        : undefined;
    const postSessionVolume = postSessionReconciliation?.matchedVolume ?? postIndexes.reduce((sum, index) => sum + allDay.volume[index]!, 0);
    const allDayVolume = regularVolume + postSessionVolume;
    const snapshotDateMatches = args.snapshotDate === undefined || args.snapshotDate === date;
    const snapshotValid = snapshotDateMatches && snapshotTotalVolume !== null && Number.isFinite(snapshotTotalVolume) && snapshotTotalVolume >= 0;
    const volumeMatches = snapshotValid && snapshotTotalVolume === allDayVolume;
    const gaps: string[] = [];
    if (!rangeMatches) gaps.push('all_day_range_mismatch');
    if (!allRowsValid) gaps.push('invalid_history_row');
    if (!snapshotDateMatches) gaps.push('snapshot_date_mismatch');
    else if (!snapshotValid) gaps.push('snapshot_total_unavailable');
    else if (!volumeMatches) {
        const snapshotMatchesEarlierAllDay = rangeMatches && regularAuthority === 'range_tail'
            && snapshotTotalVolume === regular.volume.reduce((sum, value) => sum + value, 0) + postSessionVolume;
        gaps.push(snapshotMatchesEarlierAllDay ? 'snapshot_behind_range_tail'
            : snapshotTotalVolume! > allDayVolume ? 'snapshot_ahead_of_history' : 'history_exceeds_snapshot');
    }

    const inputs = orderTapeInputs(historyTickTapeInputs(contract, authoritativeRegular, generation, rangeMatches && allRowsValid));
    const verifiedThrough = rangeMatches && allRowsValid && inputs.length
        ? `${inputs.at(-1)!.date}T${inputs.at(-1)!.time}`
        : null;
    const confirmedEmpty = allDay.datetime.length === 0 && range.datetime.length === 0 && snapshotValid && snapshotTotalVolume === 0;
    const state: TapeSourceEvidence['state'] = confirmedEmpty
        ? 'confirmed_empty'
        : gaps.length === 0 ? 'verified' : 'partial';
    const coverage = state === 'confirmed_empty'
        ? '已由 AllDay、RangeTime 與 Snapshot 確認當日無成交'
        : state === 'verified'
            ? regularAuthority === 'equal'
                ? `已核實完整：AllDay／RangeTime ${inputs.length.toLocaleString('en-US')} 筆一致，成交量與 Snapshot 守恆`
                : `已核實完整：AllDay／RangeTime 共同前綴 ${commonPrefixCount.toLocaleString('en-US')} 筆一致，RangeTime 較新尾端補至 ${inputs.length.toLocaleString('en-US')} 筆，成交量與 Snapshot 守恆`
            : `部分資料：${gaps.join('、') || '來源完整性待核實'}`;
    return {
        inputs,
        evidence: {
            state, coverage, verifiedThrough, gaps,
            snapshotAt: args.snapshot?.datetime, postSessionReconciliation,
            allDayVolume: allDay.volume.reduce((sum, value) => sum + value, 0),
            rangeVolume: range.volume.reduce((sum, value) => sum + value, 0),
            allDayCount: allDay.datetime.length,
            rangeCount: range.datetime.length,
            regularCount: inputs.length,
            postSessionCount: postIndexes.length,
            regularVolume, postSessionVolume,
            snapshotTotalVolume: snapshotValid ? snapshotTotalVolume : null,
            commonPrefixCount,
            regularAuthority,
        },
    };
}

// 只有同商品、同日、收盤後核實且累計量連續的整段歷史可跨重整沿用。
export function verifiedClosedTape(contract: ContractBase, date: string, today: string, cached: {
    inputs: TickTapeEventInput[];
    metadata: { fetchedAt: number; evidence: TapeSourceEvidence };
}) {
    const { inputs, metadata: { fetchedAt, evidence: e } } = cached;
    if (date >= today || contract.security_type !== 'STK' || !Number.isFinite(fetchedAt)
        || fetchedAt < Date.parse(`${date}T14:30:00+08:00`) || fetchedAt > Date.now()
        || e.state !== 'verified' || e.gaps.length || e.snapshotAt?.slice(0, 10) !== date
        || e.regularCount !== inputs.length || !inputs.length
        || e.regularVolume + e.postSessionVolume !== e.snapshotTotalVolume) return false;
    const key = tapeKey(contract);
    let total = 0;
    for (const input of inputs) {
        total += input.volume;
        if (input.date !== date || tapeKey(input.contract) !== key || input.sourceCumulativeVolume !== total) return false;
    }
    return total === e.regularVolume;
}

export function inspectTapeContinuity(inputs: TickTapeEventInput[]) {
    const ordered = orderTapeInputs(inputs);
    let cumulative = 0;
    for (const input of ordered) {
        if (!Number.isFinite(input.sourceCumulativeVolume) || input.sourceCumulativeVolume! <= 0) {
            return { continuous: false, through: null as string | null, cumulative, reason: 'missing_source_cumulative_volume' };
        }
        cumulative += input.volume;
        if (input.sourceCumulativeVolume !== cumulative) {
            return { continuous: false, through: null as string | null, cumulative, reason: 'source_cumulative_volume_gap' };
        }
    }
    return { continuous: true, through: ordered.length ? `${ordered.at(-1)!.date}T${ordered.at(-1)!.time}` : null, cumulative, reason: null };
}

export type TapeContinuity = ReturnType<typeof inspectTapeContinuity>;

// The caller has already appended a strictly later trade. Rechecking the
// entire day's tape on every live event turns busy symbols into O(n²) work.
// A broken prefix stays broken until an authoritative history merge repairs it.
export function extendTapeContinuity(previous: TapeContinuity, input: TickTapeEventInput): TapeContinuity {
    if (!previous.continuous) return previous;
    if (!Number.isFinite(input.sourceCumulativeVolume) || input.sourceCumulativeVolume! <= 0) {
        return { ...previous, continuous: false, through: null, reason: 'missing_source_cumulative_volume' };
    }
    const cumulative = previous.cumulative + input.volume;
    if (input.sourceCumulativeVolume !== cumulative) {
        return { ...previous, continuous: false, through: null, cumulative, reason: 'source_cumulative_volume_gap' };
    }
    return { continuous: true, through: `${input.date}T${input.time}`, cumulative, reason: null };
}
