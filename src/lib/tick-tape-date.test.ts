import { describe, expect, it } from 'vitest';
import { createMarketCalendar } from './market-calendar';
import { tickTapeSessionDate } from './tick-tape-date';
const now = new Date('2026-12-13T10:00:00+08:00');
const calendar = createMarketCalendar({verified:true,calendarVersion:'fixture',fetchedAtEpochMs:+now-1000,validUntilEpochMs:+now+86400000,
    days:[{tradeDate:'2026-12-11',TSE:'scheduled_trading',OTC:'scheduled_trading'},
        {tradeDate:'2026-12-12',TSE:'closed',OTC:'closed'},{tradeDate:'2026-12-13',TSE:'closed',OTC:'closed'},
        {tradeDate:'2026-12-14',TSE:'scheduled_trading',OTC:'scheduled_trading'}]},
    {available:true,revision:0,hash:null,entries:[],liveHolds:[]},now);
describe('成交明細交易日',()=>{
    it('休市讀上個有證據的交易日；開盤日仍使用當日',()=>{
        expect(tickTapeSessionDate(calendar,'2026-12-13','TSE',now)).toBe('2026-12-11');
        expect(tickTapeSessionDate(calendar,'2026-12-13','OTC',now)).toBe('2026-12-11');
        expect(tickTapeSessionDate(calendar,'2026-12-14','TSE',now)).toBe('2026-12-14');
    });
    it('過期、缺日及缺證不能以平日推算或空回應代替',()=>{
        expect(()=>tickTapeSessionDate(null,'2026-12-13','TSE',now)).toThrow();
        expect(()=>tickTapeSessionDate(calendar,'2026-12-15','TSE',now)).toThrow();
        expect(()=>tickTapeSessionDate(calendar,'2026-12-13','TSE',new Date(+now+86400000))).toThrow();
    });
});
