import { formatDate } from '../domain/dates';
import { formatInvestMonth, type InvestSchedule } from '../domain/invest';

type DateKey = 'deadline' | 'pointsDate' | 'chargeDate' | 'orderDate' | 'tradeDate' | 'settleDate' | 'paymentDate';

const EVENTS: { key: DateKey; label: string; actual?: 'tradeActual' | 'settleActual' }[] = [
  { key: 'deadline', label: '申込締切' },
  { key: 'pointsDate', label: 'ポイント減算' },
  { key: 'chargeDate', label: 'カード利用' },
  { key: 'orderDate', label: '指定日' },
  { key: 'tradeDate', label: '約定', actual: 'tradeActual' },
  { key: 'settleDate', label: '受渡', actual: 'settleActual' },
  { key: 'paymentDate', label: 'カード引落' },
];

/** 投信のカード積立の日程を、回ごとに縦に並べる。約定・受渡は実績がなければ予定。 */
export function InvestScheduleTable({ schedules }: { schedules: InvestSchedule[] }) {
  const rows = EVENTS.filter((e) => e.key !== 'paymentDate' || schedules.some((s) => s.paymentDate));
  return (
    <div className="scroll-x">
      <table className="plain num">
        <thead>
          <tr>
            <th />
            {schedules.map((s) => (
              <th key={s.month}>{formatInvestMonth(s.month)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => {
            const anyActual = e.actual && schedules.some((s) => s[e.actual!]);
            return (
              <tr key={e.key}>
                <td>{e.actual && !anyActual ? `${e.label}(予定)` : e.label}</td>
                {schedules.map((s) => {
                  const date = s[e.key];
                  return (
                    <td key={s.month}>
                      {date ? formatDate(date) : '-'}
                      {anyActual && (s[e.actual!] ? ' 実績' : ' 予定')}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
