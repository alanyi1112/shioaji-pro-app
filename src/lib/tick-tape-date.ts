import { adjacentMarketDate, marketCalendarDay, type MarketCalendar } from './market-calendar';

/** 只依已驗證交易日曆選擇休市前一交易日；不以空回應猜測休市。 */
export function tickTapeSessionDate(calendar: MarketCalendar | null, date: string, exchange: string, now = new Date()): string {
    if (!calendar || !['TSE', 'OTC'].includes(exchange)) throw new Error('成交明細交易日曆無法核對');
    const market = exchange as 'TSE' | 'OTC';
    const day = marketCalendarDay(calendar, date, market, now);
    if (day.state === 'scheduled') return date;
    if (day.state === 'unknown') throw new Error(`成交明細交易日未確認：${day.reason}`);
    const previous = adjacentMarketDate(calendar, date, 'previous', [market], now);
    if (!previous.date) throw new Error(`成交明細上一交易日未確認：${previous.reason}`);
    return previous.date;
}
